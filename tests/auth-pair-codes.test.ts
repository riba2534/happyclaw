/**
 * QR pairing codes through the real middleware: minting takes the password
 * again, a code is spent once and dies with the credentials and the session
 * it was minted under, redeeming is limited and tells nothing, and the
 * address in the QR code follows the page's own origin.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

vi.hoisted(() => {
  process.env.WEB_SESSION_SECRET = 'pair-codes-test-secret';
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-codes-'));
const dataDir = path.join(tmp, 'install', 'data');
// Runs once, right after a password was compared.
const hook = vi.hoisted(() => ({ afterCompare: null as (() => void) | null }));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: dataDir,
    STORE_DIR: path.join(dataDir, 'db'),
    GROUPS_DIR: path.join(dataDir, 'groups'),
    TRUST_PROXY: true,
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/password-hash-worker.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../src/password-hash-worker.js')>();
  return {
    ...real,
    comparePasswordOffThread: async (password: string, hash: string) => {
      const match = await real.comparePasswordOffThread(password, hash);
      hook.afterCompare?.();
      hook.afterCompare = null;
      return match;
    },
  };
});

const db = await import('../src/db.js');
const { resetLoginAttemptsForTest, signSessionToken } =
  await import('../src/auth.js');
const { PAIR_CODE_TTL_MS, resetPairingCodesForTest } =
  await import('../src/auth-pair-codes.js');
const { isTotpEnabled } = await import('../src/auth-factor-store.js');
const { totpCode, totpStep } = await import('../src/totp.js');
const { saveSystemSettingKeys } = await import('../src/runtime-config.js');
const { isSingleUserHost } = await import('../src/deployment-mode.js');
const { WORKSPACE_ROOT_ENV } = await import('../src/workspace-root.js');
const { guestGuardMiddleware, GUEST_ROUTE_ALLOWLIST } =
  await import('../src/middleware/guest-guard.js');
const authRoutes = (await import('../src/routes/auth.js')).default;
const adminRoutes = (await import('../src/routes/admin.js')).default;

const app = new Hono()
  .use('/api/*', guestGuardMiddleware)
  .route('/api/auth', authRoutes)
  .route('/api/admin', adminRoutes);

const PASSWORD = 'owner-password-1';
const ORIGIN = 'https://claw.example.com';
const HOST = 'claw.example.com';
const INVALID = {
  error: '配对码无效或已过期，请在网页端重新生成二维码',
  code: 'PAIR_CODE_INVALID',
};

/** A request of a browser signed in with `token`. */
function web(
  method: string,
  url: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      cookie: `happyclaw_session=${token}`,
      origin: ORIGIN,
      host: HOST,
      'x-forwarded-for': '198.51.100.10',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Redeem as a native client. */
function redeem(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> | Response {
  return app.request('/api/auth/pair-codes/redeem', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: HOST,
      'x-forwarded-for': '198.51.100.20',
      'user-agent': 'HappyClaw/1.0',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function createUser(
  id: string,
  extra: Partial<Parameters<typeof db.createUser>[0]> = {},
) {
  const now = new Date().toISOString();
  db.createUser({
    id,
    username: id,
    password_hash: bcrypt.hashSync(PASSWORD, 4),
    display_name: id,
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
    must_change_password: false,
    ...extra,
  });
}

function sessionOf(userId: string): string {
  const id = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  db.createUserSession({
    id,
    user_id: userId,
    ip_address: null,
    user_agent: null,
    created_at: now,
    expires_at: '2099-01-01T00:00:00.000Z',
    last_active_at: now,
  });
  return signSessionToken(id);
}

/** A user of their own with one session. */
let users = 0;
function newUser(extra: Parameters<typeof createUser>[1] = {}) {
  const id = `user${(users += 1)}`;
  createUser(id, extra);
  return { id, token: sessionOf(id) };
}

async function mint(token: string, body: Record<string, unknown> = {}) {
  const res = await web('POST', '/api/auth/pair-codes', token, {
    password: PASSWORD,
    ...body,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { code: string; pair_url: string };
}

async function enableTwoFactor(token: string): Promise<string> {
  const setup = await (
    await web('POST', '/api/auth/2fa/setup', token, {})
  ).json();
  const res = await web('POST', '/api/auth/2fa/enable', token, {
    password: PASSWORD,
    code: totpCode(setup.secret, totpStep() - 1),
  });
  expect(res.status).toBe(200);
  return setup.secret;
}

async function disableTwoFactor(token: string, code: string) {
  const res = await web('POST', '/api/auth/2fa/disable', token, {
    password: PASSWORD,
    code,
  });
  expect(res.status).toBe(200);
}

const audits = (type: 'pair_code_issued' | 'login_success' | 'login_failed') =>
  db.queryAuthAuditLogs({ event_type: type }).logs;

let admin = '';

beforeAll(() => {
  process.env[WORKSPACE_ROOT_ENV] = path.join(tmp, 'roots');
  fs.mkdirSync(path.join(dataDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'groups'), { recursive: true });
  db.initDatabase();
  createUser('owner', { role: 'admin' });
  admin = sessionOf('owner');
});

beforeEach(() => {
  resetLoginAttemptsForTest();
  resetPairingCodesForTest();
  hook.afterCompare = null;
});

afterAll(() => {
  delete process.env[WORKSPACE_ROOT_ENV];
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('pairing', () => {
  test('a code signs a native client in, once', async () => {
    const { id, token } = newUser();
    const res = await web('POST', '/api/auth/pair-codes', token, {
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const issued = await res.json();
    expect(issued.pair_url).toBe(
      `happyclaw://pair?server=https%3A%2F%2Fclaw.example.com&code=${issued.code}`,
    );
    expect(issued.qr_data_url).toMatch(/^data:image\/png;base64,/);
    expect(issued.ttl_seconds).toBe(120);
    expect(audits('pair_code_issued')[0]).toMatchObject({ username: id });

    const paired = await redeem({ code: issued.code, device_name: 'iPhone' });
    expect(paired.status).toBe(200);
    expect(paired.headers.get('cache-control')).toBe('private, no-store');
    expect(paired.headers.getSetCookie()).toEqual([]);
    const body = await paired.json();
    expect(body.user.id).toBe(id);
    const me = await app.request('/api/auth/me', {
      headers: { authorization: `Bearer ${body.session_token}` },
    });
    expect((await me.json()).user.id).toBe(id);
    expect(audits('login_success')[0]).toMatchObject({
      username: id,
      ip_address: '198.51.100.20',
      user_agent: 'iPhone (HappyClaw/1.0)',
      details: { method: 'qr_pair_code', device_name: 'iPhone' },
    });

    const replay = await redeem({ code: issued.code });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual(INVALID);
    expect(db.getUserSessions(id)).toHaveLength(2);
  });

  test('of two redeemed at once, one wins', async () => {
    const { token } = newUser();
    const { code } = await mint(token);
    const results = await Promise.all([redeem({ code }), redeem({ code })]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
  });

  test('a new code replaces the previous one', async () => {
    const { token } = newUser();
    const first = await mint(token);
    const second = await mint(token);
    expect((await redeem({ code: first.code })).status).toBe(400);
    expect((await redeem({ code: second.code })).status).toBe(200);
  });
});

describe('minting takes the password again', () => {
  test('refusals are 400 with a code, and count as failed logins', async () => {
    const { id, token } = newUser();
    const attempt = (body: unknown) =>
      web('POST', '/api/auth/pair-codes', token, body);
    const missing = await attempt({});
    expect(missing.status).toBe(400);
    expect((await missing.json()).code).toBe('INVALID_REQUEST');
    for (let i = 0; i < 5; i += 1) {
      const wrong = await attempt({ password: 'not-it' });
      expect(wrong.status).toBe(400);
      expect((await wrong.json()).code).toBe('CURRENT_PASSWORD_INCORRECT');
    }
    const limited = await attempt({ password: PASSWORD });
    expect(limited.status).toBe(429);
    expect((await limited.json()).code).toBe('TOO_MANY_ATTEMPTS');
    const login = await web('POST', '/api/auth/login', '', {
      username: id,
      password: PASSWORD,
    });
    expect(login.status).toBe(429);
  });

  test('with two-factor on it takes a code too', async () => {
    const { token } = newUser();
    const secret = await enableTwoFactor(token);
    const attempt = async (code?: string) => {
      const res = await web('POST', '/api/auth/pair-codes', token, {
        password: PASSWORD,
        code,
      });
      return [res.status, (await res.json()).code];
    };
    expect(await attempt()).toEqual([400, 'MFA_REQUIRED']);
    expect(await attempt('000000')).toEqual([400, 'MFA_INVALID']);
    expect((await attempt(totpCode(secret, totpStep())))[0]).toBe(200);
  });

  test('guests and users who must change their password get none', async () => {
    const guest = newUser({ role: 'guest', guest_owner_id: 'owner' });
    const forced = newUser({ must_change_password: true });
    for (const { token } of [guest, forced]) {
      const res = await web('POST', '/api/auth/pair-codes', token, {
        password: PASSWORD,
      });
      expect(res.status).toBe(403);
    }
    // Even if the allowlist let one through, the handler would not.
    const allowlist = GUEST_ROUTE_ALLOWLIST as Array<
      (typeof GUEST_ROUTE_ALLOWLIST)[number]
    >;
    allowlist.push({
      method: 'POST',
      pattern: /^\/api\/auth\/pair-codes$/,
      note: 'test',
    });
    const direct = await web('POST', '/api/auth/pair-codes', guest.token, {
      password: PASSWORD,
    });
    allowlist.pop();
    expect(direct.status).toBe(403);
  });
});

describe('a code dies with what it was minted under', () => {
  type Ctx = { id: string; token: string; factor: string };
  const adminCall = async (method: string, url: string, body?: unknown) => {
    const res = await web(method, `/api/admin/users/${url}`, admin, body);
    expect(res.status).toBe(200);
  };

  test.each<[string, (ctx: Ctx) => Promise<void>, { twoFactor?: boolean }?]>([
    [
      'the user changes the password',
      async ({ token }) => {
        const res = await web('PUT', '/api/auth/password', token, {
          current_password: PASSWORD,
          new_password: 'owner-password-2',
        });
        expect(res.status).toBe(200);
      },
    ],
    [
      'an admin resets the password',
      ({ id }) => adminCall('PATCH', id, { password: 'owner-password-2' }),
    ],
    [
      // As `npm run reset:admin` does it, from another process.
      'the stored password changes under a live session',
      async ({ id }) =>
        db.updateUserFields(id, {
          password_hash: bcrypt.hashSync('owner-password-2', 4),
        }),
    ],
    [
      'two-factor is turned on',
      async ({ token }) => void (await enableTwoFactor(token)),
    ],
    [
      'two-factor is turned on and off again',
      async ({ token }) =>
        disableTwoFactor(
          token,
          totpCode(await enableTwoFactor(token), totpStep()),
        ),
    ],
    [
      'two-factor is turned off',
      ({ token, factor }) => disableTwoFactor(token, factor),
      { twoFactor: true },
    ],
    [
      'an admin resets two-factor',
      ({ id }) => adminCall('DELETE', `${id}/2fa`),
      { twoFactor: true },
    ],
    [
      'the user logs out',
      async ({ token }) => {
        await web('POST', '/api/auth/logout', token);
      },
    ],
    [
      'the user logs out on another device',
      async ({ id }) => {
        await web('POST', '/api/auth/logout', sessionOf(id));
      },
    ],
    [
      'the minting session is revoked',
      async ({ id, token }) => {
        const res = await web(
          'DELETE',
          `/api/auth/sessions/${token.split('.')[0]}`,
          sessionOf(id),
        );
        expect(res.status).toBe(200);
      },
    ],
    [
      'an admin ends all sessions',
      ({ id }) => adminCall('DELETE', `${id}/sessions`),
    ],
    [
      'the account is disabled',
      ({ id }) => adminCall('PATCH', id, { status: 'disabled' }),
    ],
    [
      'the account is disabled and enabled again',
      async ({ id }) => {
        await adminCall('PATCH', id, { status: 'disabled' });
        await adminCall('PATCH', id, { status: 'active' });
      },
    ],
    [
      'the account is deleted, restored and enabled again',
      async ({ id }) => {
        await adminCall('DELETE', id);
        await adminCall('POST', `${id}/restore`);
        await adminCall('PATCH', id, { status: 'active' });
      },
    ],
  ])('%s', async (_name, change, { twoFactor = false } = {}) => {
    const { id, token } = newUser();
    let factor = '';
    let code: string;
    if (twoFactor) {
      const secret = await enableTwoFactor(token);
      const recovery = await web(
        'POST',
        '/api/auth/2fa/recovery-codes',
        token,
        {
          code: totpCode(secret, totpStep()),
        },
      );
      // A recovery code, as each authenticator step is accepted once.
      const [first, second] = (await recovery.json()).recovery_codes;
      ({ code } = await mint(token, { code: first }));
      expect(isTotpEnabled(id)).toBe(true);
      factor = second;
    } else {
      ({ code } = await mint(token));
    }
    await change({ id, token, factor });
    const before = db.getUserSessions(id).length;
    const res = await redeem({ code });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID);
    expect(db.getUserSessions(id)).toHaveLength(before);
  });

  test('the password changes while it is being checked', async () => {
    const { id, token } = newUser();
    hook.afterCompare = () =>
      db.updateUserFields(id, {
        password_hash: bcrypt.hashSync('owner-password-2', 4),
      });
    const { code } = await mint(token);
    expect((await redeem({ code })).status).toBe(400);
  });
});

describe('redeeming', () => {
  test('every failure answers the same', async () => {
    const { token } = newUser();
    const now = vi.spyOn(Date, 'now');
    try {
      const { code } = await mint(token);
      const start = Date.now();
      now.mockReturnValue(start + PAIR_CODE_TTL_MS + 1);
      const answers = [
        await redeem({ code }),
        await redeem({ code: crypto.randomBytes(24).toString('base64url') }),
        await redeem({ code: 'short' }),
        await redeem('null'),
        await redeem('{'),
      ];
      for (const res of answers) {
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(INVALID);
      }
    } finally {
      now.mockRestore();
    }
    // The audit log tells them apart.
    const reasons = audits('login_failed')
      .slice(0, 5)
      .map((log) => log.details?.reason);
    expect(reasons.sort()).toEqual([
      'expired',
      'malformed',
      'malformed',
      'malformed',
      'unknown',
    ]);
  });

  test('a page gets no token, and does not spend the code', async () => {
    const { token } = newUser();
    const { code } = await mint(token);
    for (const marker of [
      { 'sec-fetch-site': 'same-origin' },
      { origin: ORIGIN },
    ]) {
      const res = await redeem({ code }, marker as Record<string, string>);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(INVALID);
    }
    expect((await redeem({ code })).status).toBe(200);
  });

  test('the body is capped', async () => {
    const res = await redeem({ code: 'x'.repeat(70 * 1024) });
    expect(res.status).toBe(413);
  });

  test('failures are limited per client, whatever its IPv6 suffix', async () => {
    const { token } = newUser();
    const { code } = await mint(token);
    const from = (ip: string, value = 'wrong-code-0123456789') =>
      redeem({ code: value }, { 'x-forwarded-for': ip });
    for (let i = 0; i < 5; i += 1) {
      expect((await from(`2001:db8:1:2::${i + 1}`)).status).toBe(400);
    }
    const failures = audits('login_failed').length;
    const limited = await from('2001:db8:1:2::99', code);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect((await limited.json()).code).toBe('TOO_MANY_ATTEMPTS');
    // Refused ones do not grow the audit log.
    expect(audits('login_failed')).toHaveLength(failures);
    // Another client is not affected, nor are logins.
    expect((await from('2001:db8:1:3::1', code)).status).toBe(200);
    const login = await web(
      'POST',
      '/api/auth/login',
      '',
      { username: 'owner', password: PASSWORD },
      { 'x-forwarded-for': '2001:db8:1:2::1' },
    );
    expect(login.status).toBe(200);
  });

  test('failed logins cannot fill the bucket of a client', async () => {
    const { token } = newUser();
    const { code } = await mint(token);
    for (let i = 0; i < 25; i += 1) {
      await web(
        'POST',
        '/api/auth/login',
        '',
        { username: 'PAIR-CODE:ip:198.51.100.20', password: 'x' },
        { 'x-forwarded-for': `203.0.113.${i}` },
      );
    }
    expect((await redeem({ code })).status).toBe(200);
  });
});

describe('the address in the QR code', () => {
  const serverOf = async (
    headers: Record<string, string>,
    body: Record<string, unknown> = {},
  ) => {
    const { token } = newUser();
    const res = await web(
      'POST',
      '/api/auth/pair-codes',
      token,
      { password: PASSWORD, ...body },
      headers,
    );
    const json = await res.json();
    return res.status === 200
      ? new URL(json.pair_url).searchParams.get('server')
      : [res.status, json.code];
  };
  const refused = [400, 'PAIR_ORIGIN_NOT_ALLOWED'];

  test('is the page, never a forwarded or forged host', async () => {
    expect(
      await serverOf({
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'http',
      }),
    ).toBe(ORIGIN);
    expect(await serverOf({ host: 'evil.example' })).toEqual(refused);
    expect(await serverOf({ origin: 'https://evil.example' })).toEqual(refused);
    expect(await serverOf({ origin: 'null' })).toEqual(refused);
    expect(await serverOf({ origin: '' })).toEqual(refused);
    // A LAN address over plain HTTP is a page of this site too.
    expect(
      await serverOf({
        origin: 'http://192.168.1.5:3000',
        host: '192.168.1.5:3000',
      }),
    ).toBe('http://192.168.1.5:3000');
  });

  test('behind a proxy that rewrites Host it must be listed', async () => {
    const proxied = { host: '127.0.0.1:3000' };
    expect(await serverOf(proxied)).toEqual(refused);
    // '*' switches the WebSocket check off; it vouches for no address.
    vi.stubEnv('CORS_ALLOWED_ORIGINS', '*');
    try {
      expect(await serverOf(proxied)).toEqual(refused);
      vi.stubEnv('CORS_ALLOWED_ORIGINS', ORIGIN);
      expect(await serverOf(proxied)).toBe(ORIGIN);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('includes the sub-path the page is served under', async () => {
    expect(await serverOf({}, { base_path: '/' })).toBe(ORIGIN);
    expect(await serverOf({}, { base_path: '/claw/' })).toBe(`${ORIGIN}/claw`);
    // Never another host.
    for (const base of ['@evil.example/', '.evil.example', '/x?y', '/\\evil']) {
      expect(await serverOf({}, { base_path: base })).toEqual([
        400,
        'INVALID_REQUEST',
      ]);
    }
    expect(
      new URL((await serverOf({}, { base_path: '//evil.example/' })) as string)
        .host,
    ).toBe(HOST);
  });
});

describe('single-user host mode', () => {
  test('pairs like any other mode', async () => {
    saveSystemSettingKeys({ deploymentMode: 'single_user_host' });
    try {
      expect(isSingleUserHost()).toBe(true);
      const { code } = await mint(admin);
      expect((await redeem({ code })).status).toBe(200);
    } finally {
      saveSystemSettingKeys({ deploymentMode: 'multi_user' });
    }
  });
});
