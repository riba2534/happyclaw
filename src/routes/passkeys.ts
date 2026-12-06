/**
 * Passkey routes, mounted under /api/auth next to the password routes:
 * username-less login (public) and the signed-in user's own passkeys.
 */
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';

import { authMiddleware } from '../middleware/auth.js';
import type { Variables } from '../web-context.js';
import { getClientIp } from '../utils.js';
import { getUserById, logAuthEvent } from '../db.js';
import { ipBucketKey } from '../auth.js';
import { GUEST_READ_ONLY_ERROR } from '../guest-access.js';
import { onPasswordHashBusy } from '../password-hash-busy.js';
import { PasskeyReauthSchema } from '../schemas.js';
import {
  countPasskeys,
  deletePasskey,
  isTotpEnabled,
  listPasskeys,
  renamePasskey,
  type PasskeyRow,
} from '../auth-factor-store.js';
import {
  MAX_PASSKEYS_PER_USER,
  passkeyLoginOptions,
  passkeyRegistrationOptions,
  registerPasskey,
  resolvePasskeyOrigin,
  verifyPasskeyLogin,
  type PasskeyOrigin,
} from '../passkeys.js';
import type { AuthUser } from '../types.js';
import {
  checkCurrentPassword,
  INVALID_REQUEST,
  issueLoginSession,
  reauthenticate,
} from './auth.js';

const passkeyRoutes = new Hono<{ Variables: Variables }>();
passkeyRoutes.onError(onPasswordHashBusy);

const jsonBodyLimit = bodyLimit({
  maxSize: 64 * 1024,
  onError: (c) => c.json({ error: 'Payload too large' }, 413),
});

const NameSchema = z.string().trim().min(1).max(64);
// The browser's JSON as @simplewebauthn/browser returns it; the library
// validates the inside.
const CredentialSchema = z
  .object({
    id: z.string().min(1).max(1024),
    response: z.object({}).passthrough(),
  })
  .passthrough();

const ORIGIN_ERRORS = {
  no_origin: 'This request has no page origin',
  ip_host: 'Passkeys do not work on an IP address; use localhost or a domain',
  insecure: 'Passkeys need HTTPS (or localhost)',
  not_allowed:
    'This address is not allowed for passkeys; add it to CORS_ALLOWED_ORIGINS',
} as const;

/** The ceremony's origin, or an error response explaining why there is none. */
function originOf(
  c: Context<{ Variables: Variables }>,
): PasskeyOrigin | Response {
  const where = resolvePasskeyOrigin(
    c.req.header('origin'),
    c.req.header('host'),
  );
  if ('problem' in where) {
    return c.json(
      {
        error: ORIGIN_ERRORS[where.problem],
        code: `PASSKEY_${where.problem.toUpperCase()}`,
      },
      400,
    );
  }
  return where;
}

function publicPasskey(row: PasskeyRow) {
  return {
    id: row.id,
    name: row.name,
    rp_id: row.rp_id,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
  };
}

// --- Login (public) ---

passkeyRoutes.post('/passkey/login/options', async (c) => {
  const where = originOf(c);
  if (where instanceof Response) return where;
  return c.json(await passkeyLoginOptions(where, ipBucketKey(getClientIp(c))));
});

passkeyRoutes.post('/passkey/login', jsonBodyLimit, async (c) => {
  const where = originOf(c);
  if (where instanceof Response) return where;
  const body = (await c.req.json().catch(() => ({}))) as { response?: unknown };
  const parsed = CredentialSchema.safeParse(body.response);
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || null;
  const result = parsed.success
    ? await verifyPasskeyLogin(where, parsed.data as never)
    : ({ problem: 'invalid' } as const);
  if ('problem' in result && result.problem === 'expired') {
    return c.json(
      { error: 'Passkey sign-in expired, try again', code: 'PASSKEY_EXPIRED' },
      400,
    );
  }
  const user = 'userId' in result ? getUserById(result.userId) : undefined;
  // Guests get no passkeys; refuse one even if it somehow exists.
  const reason = !user
    ? 'passkey_invalid'
    : user.status !== 'active'
      ? 'account_inactive'
      : user.role === 'guest'
        ? 'guest'
        : null;
  if (!user || reason) {
    logAuthEvent({
      event_type: 'login_failed',
      username: user?.username ?? '',
      ip_address: ip,
      user_agent: ua,
      details: { reason, method: 'passkey' },
    });
    return c.json(
      { error: 'Passkey not recognised', code: 'PASSKEY_INVALID' },
      400,
    );
  }
  // A passkey is phishing-resistant and proves possession: it stands in for
  // the password and the second factor both.
  return issueLoginSession(c, user, user.username, ip, ua, {
    method: 'passkey',
  });
});

// --- The signed-in user's passkeys ---
// Not on the guest allowlist: guests get no passkeys, as no second factor.
// The guard already answers 403; the handlers refuse guests too.

async function refuseGuests(
  c: Context<{ Variables: Variables }>,
  next: () => Promise<void>,
) {
  if ((c.get('user') as AuthUser).role === 'guest') {
    return c.json({ error: GUEST_READ_ONLY_ERROR }, 403);
  }
  await next();
}

const TOO_MANY_PASSKEYS = {
  error: 'Too many passkeys',
  code: 'PASSKEY_LIMIT_REACHED',
};

passkeyRoutes.get('/passkeys', authMiddleware, refuseGuests, (c) => {
  const user = c.get('user') as AuthUser;
  const where = resolvePasskeyOrigin(
    c.req.header('origin') ?? originFromReferer(c),
    c.req.header('host'),
  );
  return c.json({
    passkeys: listPasskeys(user.id).map(publicPasskey),
    rp_id: 'problem' in where ? null : where.rpId,
    unavailable_reason: 'problem' in where ? where.problem : null,
    // Adding one then also takes a code (see /passkeys/options).
    two_factor_enabled: isTotpEnabled(user.id),
  });
});

/**
 * Registration options, after re-authentication: a passkey stands in for the
 * password and the second factor at login, so adding one takes the password
 * and, with two-factor on, a code. A stolen session alone must not be able
 * to leave itself a way back in that a password change does not close.
 * Failures count against the login rate limit.
 */
passkeyRoutes.post(
  '/passkeys/options',
  authMiddleware,
  refuseGuests,
  jsonBodyLimit,
  async (c) => {
    const where = originOf(c);
    if (where instanceof Response) return where;
    const user = c.get('user') as AuthUser;
    const body = PasskeyReauthSchema.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!body.success) {
      return c.json(INVALID_REQUEST, 400);
    }
    if (countPasskeys(user.id) >= MAX_PASSKEYS_PER_USER) {
      return c.json(TOO_MANY_PASSKEYS, 409);
    }
    const denied = await reauthenticate(
      c,
      user,
      body.data.password,
      body.data.code,
    );
    if (denied) return denied;
    return c.json(await passkeyRegistrationOptions(user, where));
  },
);

passkeyRoutes.post(
  '/passkeys',
  authMiddleware,
  refuseGuests,
  jsonBodyLimit,
  async (c) => {
    const where = originOf(c);
    if (where instanceof Response) return where;
    const user = c.get('user') as AuthUser;
    const body = (await c.req.json().catch(() => ({}))) as {
      response?: unknown;
      name?: unknown;
    };
    const parsed = CredentialSchema.safeParse(body.response);
    const name = NameSchema.safeParse(body.name ?? '通行密钥');
    if (!parsed.success || !name.success) {
      return c.json(INVALID_REQUEST, 400);
    }
    // Checked again: options issued before the last slot filled are still live.
    if (countPasskeys(user.id) >= MAX_PASSKEYS_PER_USER) {
      return c.json(TOO_MANY_PASSKEYS, 409);
    }
    const row = await registerPasskey(
      user.id,
      where,
      parsed.data as never,
      name.data,
    );
    if (!row) {
      return c.json(
        { error: 'Passkey could not be verified', code: 'PASSKEY_INVALID' },
        400,
      );
    }
    logAuthEvent({
      event_type: 'passkey_added',
      username: user.username,
      ip_address: getClientIp(c),
      user_agent: c.req.header('user-agent') || null,
      details: { rp_id: row.rp_id },
    });
    return c.json({ success: true, passkey: publicPasskey(row) });
  },
);

passkeyRoutes.patch(
  '/passkeys/:id',
  authMiddleware,
  refuseGuests,
  jsonBodyLimit,
  async (c) => {
    const user = c.get('user') as AuthUser;
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const name = NameSchema.safeParse(body.name);
    if (!name.success) return c.json({ error: 'Invalid name' }, 400);
    if (!renamePasskey(user.id, c.req.param('id'), name.data)) {
      return c.json({ error: 'Passkey not found' }, 404);
    }
    return c.json({ success: true });
  },
);

/**
 * Removing a passkey takes the password (counted like a login attempt): a
 * session that was taken over must not be able to strip the owner's way back
 * in. POST, as the client's DELETE carries no body.
 */
passkeyRoutes.post(
  '/passkeys/:id/delete',
  authMiddleware,
  refuseGuests,
  jsonBodyLimit,
  async (c) => {
    const user = c.get('user') as AuthUser;
    const body = (await c.req.json().catch(() => ({}))) as {
      password?: unknown;
    };
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password || password.length > 256) {
      return c.json(
        { error: '当前密码不正确', code: 'CURRENT_PASSWORD_INCORRECT' },
        400,
      );
    }
    const denied = await checkCurrentPassword(c, user, password);
    if (denied) return denied;
    if (!deletePasskey(user.id, c.req.param('id'))) {
      return c.json({ error: 'Passkey not found' }, 404);
    }
    logAuthEvent({
      event_type: 'passkey_removed',
      username: user.username,
      ip_address: getClientIp(c),
      user_agent: c.req.header('user-agent') || null,
    });
    return c.json({ success: true });
  },
);

/** A GET carries no Origin header; the Referer names the same page. */
function originFromReferer(
  c: Context<{ Variables: Variables }>,
): string | undefined {
  const referer = c.req.header('referer');
  if (!referer) return undefined;
  try {
    return new URL(referer).origin;
  } catch {
    return undefined;
  }
}

/**
 * Zero-config Apple Passkey bridge for self-hosted HTTPS domains.
 *
 * Native Apple clients (iOS / iPadOS / macOS) open this page inside Apple's
 * system `ASWebAuthenticationSession(callbackURLScheme: "happyclaw")`. Because
 * the ceremony runs inside Safari's trusted origin context, Passkeys work on
 * ANY self-hosted HTTPS domain without compile-time AASA entitlements. Once
 * verified, this page mints a single-use 120s pairing code and hands it back
 * via `happyclaw://pair?server=...&code=...`.
 */
passkeyRoutes.get('/passkey/apple-bridge', (c) => {
  c.header('Cache-Control', 'no-store');
  const html = `<!doctype html>
<html lang="zh-Hans">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>HappyClaw 通行密钥登录</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
    background: #FBF9F5; color: #1C1917; padding: 24px; box-sizing: border-box;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #141312; color: #F5F2EC; }
    .card { background: #1E1D1B; border-color: rgba(255,255,255,0.12); }
    .sub { color: #A8A29E; }
  }
  .card {
    width: 100%; max-width: 360px; border-radius: 22px; padding: 28px 22px;
    background: #FFFFFF; border: 1px solid rgba(0,0,0,0.08); text-align: center;
    box-shadow: 0 12px 32px rgba(0,0,0,0.08);
  }
  h1 { font-size: 20px; margin: 0 0 8px; }
  .sub { font-size: 13px; color: #57534E; margin: 0 0 20px; line-height: 1.5; }
  .err { font-size: 13px; color: #DC2626; margin: 0 0 16px; line-height: 1.45; display: none; }
  button {
    width: 100%; border: 0; border-radius: 14px; padding: 13px 16px;
    font-size: 15px; font-weight: 600; color: #fff; background: #CC785C; cursor: pointer;
  }
  button:disabled { opacity: 0.55; }
</style>
</head>
<body>
  <main class="card">
    <h1>HappyClaw 通行密钥</h1>
    <p id="status" class="sub">正在准备 Face ID / Touch ID 通行密钥认证…</p>
    <p id="error" class="err"></p>
    <button id="retry" type="button">使用通行密钥登录</button>
  </main>
<script>
const statusEl = document.getElementById('status');
const errorEl = document.getElementById('error');
const retryBtn = document.getElementById('retry');

function b64urlToBuf(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr.buffer;
}
function bufToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}

async function runPasskeyLogin() {
  errorEl.style.display = 'none';
  retryBtn.disabled = true;
  statusEl.textContent = '请在系统弹窗中验证 Face ID / Touch ID…';
  try {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      throw new Error('当前浏览器不支持通行密钥（WebAuthn）');
    }
    const optRes = await fetch('/api/auth/passkey/login/options', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    const opts = await optRes.json();
    if (!optRes.ok) throw new Error(opts.error || '无法获取通行密钥挑战');

    const publicKey = {
      ...opts,
      challenge: b64urlToBuf(opts.challenge),
      allowCredentials: Array.isArray(opts.allowCredentials)
        ? opts.allowCredentials.map((c) => ({ ...c, id: b64urlToBuf(c.id) }))
        : undefined,
    };
    const cred = await navigator.credentials.get({ publicKey });
    if (!cred) throw new Error('未获取到通行密钥凭据');

    statusEl.textContent = '正在校验凭据并生成一次性配对码…';
    const payload = {
      id: cred.id,
      rawId: bufToB64url(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: bufToB64url(cred.response.clientDataJSON),
        authenticatorData: bufToB64url(cred.response.authenticatorData),
        signature: bufToB64url(cred.response.signature),
        userHandle: cred.response.userHandle ? bufToB64url(cred.response.userHandle) : undefined,
      },
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
    };
    const loginRes = await fetch('/api/auth/passkey/login', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response: payload }),
    });
    const loginBody = await loginRes.json();
    if (!loginRes.ok) throw new Error(loginBody.error || '通行密钥校验失败');

    const pairRes = await fetch('/api/auth/pair-codes', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    const pairBody = await pairRes.json();
    if (!pairRes.ok || !pairBody.pair_url) throw new Error(pairBody.error || '无法签发配对码');

    statusEl.textContent = '认证成功，正在返回 HappyClaw…';
    window.location.href = pairBody.pair_url;
  } catch (err) {
    const msg = err && err.name === 'NotAllowedError'
      ? '已取消或未找到本域名保存的通行密钥，请重试。'
      : (err && err.message ? err.message : '通行密钥登录失败');
    errorEl.textContent = msg;
    errorEl.style.display = 'block';
    statusEl.textContent = '点击下方按钮重新验证';
    retryBtn.disabled = false;
  }
}

retryBtn.addEventListener('click', runPasskeyLogin);
window.addEventListener('DOMContentLoaded', () => { setTimeout(runPasskeyLogin, 180); });
</script>
</body>
</html>`;
  return c.html(html, 200);
});

export default passkeyRoutes;
