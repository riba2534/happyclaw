// Authentication routes

import fs from 'fs';
import { readFile } from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Variables } from '../web-context.js';
import {
  authMiddleware,
  getVerifiedSessionTokens,
} from '../middleware/auth.js';
import { getClientIp } from '../utils.js';
import { DATA_DIR } from '../config.js';
import {
  avatarUploadBodyLimit,
  AVATAR_MAX_FILE_BYTES,
} from '../http-upload-policy.js';
import {
  LoginSchema,
  LoginSecondFactorSchema,
  RegisterSchema,
  ProfileUpdateSchema,
  ChangePasswordSchema,
  PairCodeCreateSchema,
  PairCodeRedeemSchema,
  TwoFactorCodeSchema,
  TwoFactorDisableSchema,
  TwoFactorEnableSchema,
} from '../schemas.js';
import { isTotpEnabled } from '../auth-factor-store.js';
import {
  dropPairingCodeForUser,
  issuePairingCode,
  PAIR_CODE_TTL_MS,
  redeemPairingCode,
  resolvePairingOrigin,
} from '../auth-pair-codes.js';
import {
  confirmTotpEnrolment,
  createMfaChallenge,
  credentialStamp,
  failMfaChallenge,
  mfaChallengeIsCurrent,
  peekMfaChallenge,
  regenerateRecoveryCodes,
  removeTwoFactor,
  spendMfaChallenge,
  startTotpEnrolment,
  TotpSecretUnreadableError,
  twoFactorStatus,
  verifySecondFactor,
} from '../auth-mfa.js';
import {
  getUserByUsername,
  getUserById,
  createInitialAdminUser,
  createUserSession,
  deleteUserSession,
  updateUserFields,
  getSessionWithUser,
  getUserSessions,
  getUserCount,
  registerUserWithInvite,
  registerUserWithoutInvite,
  logAuthEvent,
  ensureUserHomeGroup,
  replaceUserSessions,
} from '../db.js';
import {
  getRegistrationConfig,
  getProviders,
  getFeishuProviderConfigWithSource,
  getAppearanceConfig,
} from '../runtime-config.js';
import {
  verifyPassword,
  hashPassword,
  generateSessionToken,
  signSessionToken,
  sessionCookieHeaders,
  clearedSessionCookieHeaders,
  sessionExpiresAt,
  checkLoginRateLimit,
  reserveLoginAttempt,
  settleLoginAttempt,
  ipBucketKey,
  validateUsername,
  validatePassword,
  generateUserId,
} from '../auth.js';
import { PasswordHashBusyError } from '../password-hash-worker.js';
import {
  onPasswordHashBusy,
  passwordHashBusyResponse,
} from '../password-hash-busy.js';
import type { AuthUser, User, UserPublic } from '../types.js';
import { logger } from '../logger.js';
import { GUEST_READ_ONLY_ERROR } from '../guest-access.js';
import { getGuestAccountState } from '../guest-accounts.js';
import {
  invalidateSessionCache,
  invalidateUserSessions,
} from '../web-context.js';
import { getSystemSettings, saveSystemSettingKeys } from '../runtime-config.js';
import {
  getDeploymentMode,
  getDeploymentModeResolution,
  isSingleUserHost,
  parseDeploymentMode,
} from '../deployment-mode.js';
import {
  AvatarImageError,
  normalizeAvatarImage,
  type NormalizedAvatar,
} from '../avatar-image.js';

const authRoutes = new Hono<{ Variables: Variables }>();
authRoutes.onError(onPasswordHashBusy);

// The unauthenticated JSON endpoints (setup / login / register) buffer the
// whole request body before any auth or login rate limit runs. Cap them per
// route (64KB, same budget as /api/memory) rather than router-wide, so the
// authenticated /avatar multipart upload keeps its own larger limit.
const authJsonBodyLimit = bodyLimit({
  maxSize: 64 * 1024,
  onError: (c) => c.json({ error: 'Payload too large' }, 413),
});

export const INVALID_REQUEST = {
  error: 'Invalid request',
  code: 'INVALID_REQUEST',
};
const MFA_INVALID = { error: 'Invalid verification code', code: 'MFA_INVALID' };

/**
 * Check and count a login attempt in one synchronous step, under the
 * system's login rate limit (see reserveLoginAttempt).
 */
function reserveAttempt(username: string, ip: string) {
  const { maxLoginAttempts, loginLockoutMinutes } = getSystemSettings();
  return reserveLoginAttempt(
    username,
    ip,
    maxLoginAttempts,
    loginLockoutMinutes,
  );
}

/**
 * The 429 of a reserved attempt that hit the limit, for the login steps and
 * the re-checks alike: `code` lets the Web client say it in the user's
 * words, `Retry-After` says when to try again.
 */
function tooManyAttemptsResponse(
  c: Context<{ Variables: Variables }>,
  retryAfterSeconds: number | undefined,
  what = 'attempts',
): Response {
  if (retryAfterSeconds) c.header('Retry-After', String(retryAfterSeconds));
  return c.json(
    {
      error: `Too many ${what}. Try again in ${retryAfterSeconds}s`,
      code: 'TOO_MANY_ATTEMPTS',
      retry_after_seconds: retryAfterSeconds,
    },
    429,
  );
}

const NATIVE_CLIENT_VALUES = new Set(['native', 'ios', 'macos', 'android']);

/**
 * Whether a browser sent the request, by headers a page's script can neither
 * set nor remove. Browsers leave Sec-Fetch-Site out on a plain HTTP address
 * but still name the Origin of every POST and PUT. A passkey login needs an
 * Origin from native clients too; browsers offer passkeys only where they
 * also send Sec-Fetch-Site. (Not Sec-Fetch-Mode: Node's fetch sends it.)
 */
function isBrowserRequest(c: Context<{ Variables: Variables }>): boolean {
  if (c.req.header('sec-fetch-site')) return true;
  return (
    !!c.req.header('origin') && !c.req.path.endsWith('/auth/passkey/login')
  );
}

/**
 * Native clients (iOS / macOS / Android) opt in to receiving the HMAC-signed
 * session token in the JSON response body so they can persist it in Keychain
 * and authenticate HTTP + WebSocket requests with `Authorization: Bearer`; a
 * request that already did so needs no opt-in. A browser never gets it, even
 * when a page's script asks: its session stays in HttpOnly cookies.
 */
function wantsNativeSessionToken(
  c: Context<{ Variables: Variables }>,
): boolean {
  if (isBrowserRequest(c)) return false;
  if (c.get('sessionSource') === 'bearer') return true;
  const client = c.req.header('x-happyclaw-client')?.trim().toLowerCase();
  return !!client && NATIVE_CLIENT_VALUES.has(client);
}

function sessionTokenField(
  c: Context<{ Variables: Variables }>,
  token: string,
): { session_token?: string } {
  return wantsNativeSessionToken(c)
    ? { session_token: signSessionToken(token) }
    : {};
}

/**
 * The answer to a user changing their own password: every session ended, so
 * it hands over the one that replaces this request's. A Bearer request gets
 * it in the body only; cookies it may also carry can be another user's and
 * are left alone.
 */
export function replacedSessionResponse(
  c: Context<{ Variables: Variables }>,
  user: User,
  token: string,
): Response {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
  };
  return new Response(
    JSON.stringify({
      success: true,
      user: toUserPublic(user),
      ...sessionTokenField(c, token),
    }),
    {
      status: 200,
      headers:
        c.get('sessionSource') === 'bearer'
          ? headers
          : sessionCookieHeaders(c, token, headers),
    },
  );
}

// --- Helper Functions ---

export function isUsernameConflictError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes('UNIQUE constraint failed: users.username')
  );
}

export function toUserPublic(u: User): UserPublic {
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    role: u.role,
    status: u.status,
    permissions: u.permissions,
    must_change_password: u.must_change_password,
    disable_reason: u.disable_reason,
    notes: u.notes,
    avatar_emoji: u.avatar_emoji ?? null,
    avatar_color: u.avatar_color ?? null,
    avatar_url: u.avatar_url ?? null,
    ai_name: u.ai_name ?? null,
    ai_avatar_emoji: u.ai_avatar_emoji ?? null,
    ai_avatar_color: u.ai_avatar_color ?? null,
    ai_avatar_url: u.ai_avatar_url ?? null,
    default_require_mention: u.default_require_mention,
    guest_owner_id: u.guest_owner_id,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
    last_active_at: null,
    deleted_at: u.deleted_at,
  };
}

function buildSetupStatus() {
  // Check every connection, not just the first one: V3→V4 migration can
  // produce empty providers that sort before real ones.
  const providers = getProviders();
  const claudeConfigured = providers.some((p) => {
    const hasOfficial =
      !!p.claudeCodeOauthToken?.trim() ||
      !!p.claudeOAuthCredentials ||
      !!p.anthropicApiKey?.trim();
    const hasThirdParty = !!(
      p.anthropicBaseUrl?.trim() && p.anthropicAuthToken?.trim()
    );
    return hasOfficial || hasThirdParty;
  });
  const { source: feishuSource } = getFeishuProviderConfigWithSource();
  const feishuConfigured = feishuSource !== 'none';

  return {
    needsSetup: !claudeConfigured,
    claudeConfigured,
    feishuConfigured,
  };
}

// --- Routes ---

// Public: check if system is initialized (any user exists). The mode's
// source lets the setup wizard keep a mode the environment already chose.
authRoutes.get('/status', (c) => {
  const initialized = getUserCount(true) > 0;
  const mode = getDeploymentModeResolution();
  return c.json({
    initialized,
    deploymentMode: mode.mode,
    deploymentModeSource: mode.source,
  });
});

// Public: initial admin setup (only when no users exist)
authRoutes.post('/setup', authJsonBodyLimit, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const {
    username: rawUsername,
    password,
    deployment_mode: rawDeploymentMode,
  } = body as {
    username?: string;
    password?: string;
    deployment_mode?: unknown;
  };

  if (!rawUsername || !password) {
    return c.json({ error: 'Username and password are required' }, 400);
  }
  // Absent keeps today's behaviour: nothing is stored.
  const deploymentMode =
    rawDeploymentMode === undefined
      ? null
      : parseDeploymentMode(rawDeploymentMode);
  if (rawDeploymentMode !== undefined && !deploymentMode) {
    return c.json({ error: 'Invalid deployment_mode' }, 400);
  }

  const usernameError = validateUsername(rawUsername);
  if (usernameError) return c.json({ error: usernameError }, 400);
  // 归一化大小写（与 login / register 一致）。
  const username = rawUsername.toLowerCase();

  const passwordError = validatePassword(password);
  if (passwordError) return c.json({ error: passwordError }, 400);

  const now = new Date().toISOString();
  const userId = generateUserId();
  const passwordHash = await hashPassword(password);
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || null;

  const createResult = createInitialAdminUser({
    id: userId,
    username,
    password_hash: passwordHash,
    display_name: username,
    role: 'admin',
    status: 'active',
    must_change_password: false,
    notes: 'Initial admin (setup wizard)',
    created_at: now,
    updated_at: now,
  });
  if (!createResult.ok) {
    if (createResult.reason === 'already_initialized') {
      return c.json({ error: 'System already initialized' }, 403);
    }
    return c.json({ error: 'Username already taken' }, 400);
  }

  logAuthEvent({
    event_type: 'user_created',
    username,
    actor_username: 'system',
    ip_address: ip,
    user_agent: ua,
    details: { source: 'setup_wizard', role: 'admin' },
  });

  // Saved before the home workspace exists, so a single-user host install
  // creates it under that mode. Only this key: every other setting keeps
  // following its environment variable.
  if (deploymentMode) saveSystemSettingKeys({ deploymentMode });

  // Create admin home group (web:main, folder=main, host mode)
  try {
    ensureUserHomeGroup(userId, 'admin', username);
  } catch (err) {
    logger.warn(
      { err, userId },
      'Failed to create admin home group during setup',
    );
  }

  // Auto-login
  const token = generateSessionToken();
  createUserSession({
    id: token,
    user_id: userId,
    ip_address: ip,
    user_agent: ua,
    created_at: now,
    expires_at: sessionExpiresAt(),
    last_active_at: now,
  });

  const newUser = getUserById(userId)!;

  return new Response(
    JSON.stringify({
      success: true,
      user: toUserPublic(newUser),
      setupStatus: buildSetupStatus(),
      ...sessionTokenField(c, token),
    }),
    {
      status: 201,
      headers: sessionCookieHeaders(c, token, {
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
      }),
    },
  );
});

authRoutes.post('/login', authJsonBodyLimit, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const validation = LoginSchema.safeParse(body);
  if (!validation.success) {
    return c.json({ error: 'Invalid credentials' }, 401);
  }

  // Username 归一化（与 register / setup / admin create 保持一致）。
  const username = validation.data.username.toLowerCase();
  const { password } = validation.data;
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || null;

  // Rate limiting: check and count in one synchronous step, before the
  // awaited compare, so concurrent attempts cannot all pass the check.
  const rateCheck = reserveAttempt(username, ip);
  if (!rateCheck.allowed) {
    logAuthEvent({
      event_type: 'login_failed',
      username,
      ip_address: ip,
      user_agent: ua,
      details: { reason: 'rate_limited' },
    });
    return tooManyAttemptsResponse(
      c,
      rateCheck.retryAfterSeconds,
      'login attempts',
    );
  }

  const user = getUserByUsername(username);

  // Constant-time: always run bcrypt compare even if user doesn't exist (prevents timing attacks)
  // 使用运行时生成的合法 bcrypt hash，确保 bcrypt.compare 不会抛异常
  const DUMMY_HASH =
    '$2b$12$GBXvNon/zJbUI4jtleGnP.YX03zXP5eSXjppo7a3vyWEUK/2YwdP.';
  let passwordMatch: boolean;
  try {
    passwordMatch = await verifyPassword(
      password,
      user ? user.password_hash : DUMMY_HASH,
    );
  } catch (err) {
    if (err instanceof PasswordHashBusyError) {
      // Not evaluated: refund the reservation and ask the client to retry.
      settleLoginAttempt(username, ip, 'not_evaluated');
      return passwordHashBusyResponse(c);
    }
    // 如果 hash 格式异常，视为不匹配，不泄漏内部错误
    passwordMatch = false;
  }

  // A guest whose owner is disabled/deleted cannot log in (same answer as a
  // wrong password, so the owner's state is not revealed).
  const guestOwnerInvalid =
    !!user &&
    user.role === 'guest' &&
    !getGuestAccountState(user.id).valid &&
    user.status === 'active';
  if (
    !user ||
    user.status !== 'active' ||
    !passwordMatch ||
    guestOwnerInvalid
  ) {
    // Already counted by reserveLoginAttempt.
    logAuthEvent({
      event_type: 'login_failed',
      username,
      ip_address: ip,
      user_agent: ua,
      details: {
        reason: !user
          ? 'user_not_found'
          : user.status !== 'active'
            ? 'account_inactive'
            : !passwordMatch
              ? 'wrong_password'
              : 'guest_owner_inactive',
      },
    });
    return c.json({ error: 'Invalid credentials' }, 401);
  }

  if (isTotpEnabled(user.id)) {
    // The password was right: refund this attempt but keep earlier failures
    // (the second step's success clears them), then ask for the second
    // factor. No session yet; each code attempt is counted on its own.
    settleLoginAttempt(username, ip, 'verified');
    return c.json({
      mfa_required: true,
      challenge: createMfaChallenge(user, username),
    });
  }

  settleLoginAttempt(username, ip, 'success');
  return issueLoginSession(c, user, username, ip, ua);
});

/**
 * The second step of a 2FA login: the challenge from /login and a TOTP code
 * or a recovery code. Wrong codes count against the same login rate limit
 * as wrong passwords, and a challenge allows five.
 */
authRoutes.post('/login/2fa', authJsonBodyLimit, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const validation = LoginSecondFactorSchema.safeParse(body);
  if (!validation.success) return c.json(MFA_INVALID, 400);
  const { challenge: token, code } = validation.data;
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || null;
  const challenge = peekMfaChallenge(token);
  const user = challenge ? getUserById(challenge.userId) : undefined;
  // Gone, or stale: the password or the 2FA enrolment changed since, or the
  // account was disabled or deleted.
  if (!challenge || !user || !mfaChallengeIsCurrent(challenge, user)) {
    spendMfaChallenge(token);
    return c.json(
      { error: 'Verification expired, log in again', code: 'MFA_EXPIRED' },
      400,
    );
  }
  const { username } = challenge;
  const rateCheck = reserveAttempt(username, ip);
  if (!rateCheck.allowed) {
    logAuthEvent({
      event_type: 'login_failed',
      username,
      ip_address: ip,
      user_agent: ua,
      details: { reason: 'rate_limited', step: 'second_factor' },
    });
    return tooManyAttemptsResponse(
      c,
      rateCheck.retryAfterSeconds,
      'login attempts',
    );
  }
  let method: ReturnType<typeof verifySecondFactor> = null;
  try {
    method = verifySecondFactor(user.id, code);
  } catch (err) {
    if (!(err instanceof TotpSecretUnreadableError)) throw err;
    // Not evaluated: the challenge stays, so a recovery code can follow.
    settleLoginAttempt(username, ip, 'not_evaluated');
    return totpSecretUnreadableResponse(c);
  }
  if (!method) {
    failMfaChallenge(token);
    logAuthEvent({
      event_type: 'login_failed',
      username,
      ip_address: ip,
      user_agent: ua,
      details: { reason: 'mfa_invalid' },
    });
    return c.json(MFA_INVALID, 400);
  }
  spendMfaChallenge(token);
  settleLoginAttempt(username, ip, 'success');
  return issueLoginSession(c, user, username, ip, ua, {
    second_factor: method,
  });
});

/** Create the session of a completed login; returns it with the user. */
function startLoginSession(
  user: User,
  username: string,
  ip: string,
  ua: string | null,
  details?: Record<string, unknown>,
): { token: string; user: User } {
  const token = generateSessionToken();
  const now = new Date().toISOString();
  createUserSession({
    id: token,
    user_id: user.id,
    ip_address: ip,
    user_agent: ua,
    created_at: now,
    expires_at: sessionExpiresAt(),
    last_active_at: now,
  });

  updateUserFields(user.id, { last_login_at: now });

  // Ensure user has a home group (backfill for existing users). Guests are
  // read-only viewers and never get a workspace of their own.
  try {
    if (user.role !== 'guest') {
      ensureUserHomeGroup(user.id, user.role, user.username);
    }
  } catch (err) {
    // Don't block login if home group creation fails
    logger.warn(
      { err, userId: user.id },
      'Failed to ensure home group during login',
    );
  }

  logAuthEvent({
    event_type: 'login_success',
    username,
    ip_address: ip,
    user_agent: ua,
    ...(details ? { details } : {}),
  });
  return { token, user: getUserById(user.id) ?? user };
}

/** Create the session of a completed login and answer with the user. */
export function issueLoginSession(
  c: Context<{ Variables: Variables }>,
  user: User,
  username: string,
  ip: string,
  ua: string | null,
  details?: Record<string, unknown>,
): Response {
  const { token, user: updatedUser } = startLoginSession(
    user,
    username,
    ip,
    ua,
    details,
  );
  const setupStatus =
    updatedUser.role === 'admin' ? buildSetupStatus() : undefined;

  return new Response(
    JSON.stringify({
      success: true,
      user: toUserPublic(updatedUser),
      setupStatus,
      ...sessionTokenField(c, token),
    }),
    {
      status: 200,
      headers: sessionCookieHeaders(c, token, {
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
      }),
    },
  );
}

authRoutes.get('/register/status', (c) => {
  // Before initial admin setup, force users through /setup first.
  if (getUserCount(true) === 0) {
    return c.json({
      allowRegistration: false,
      requireInviteCode: true,
    });
  }
  // Single-user host mode never opens registration; the stored switch stays.
  if (isSingleUserHost()) {
    return c.json({ allowRegistration: false, requireInviteCode: true });
  }

  const config = getRegistrationConfig();
  return c.json({
    allowRegistration: config.allowRegistration,
    requireInviteCode: config.requireInviteCode,
  });
});

authRoutes.post('/register', authJsonBodyLimit, async (c) => {
  if (getUserCount(true) === 0) {
    return c.json({ error: '系统尚未初始化，请先完成管理员设置。' }, 403);
  }
  if (isSingleUserHost()) {
    return c.json({ error: '单人宿主机模式不开放注册。' }, 403);
  }

  // Check registration switch
  const regConfig = getRegistrationConfig();
  if (!regConfig.allowRegistration) {
    return c.json({ error: '注册功能已关闭' }, 403);
  }

  const body = await c.req.json().catch(() => ({}));
  const validation = RegisterSchema.safeParse(body);
  if (!validation.success) {
    return c.json(
      { error: 'Invalid request', details: validation.error.format() },
      400,
    );
  }

  // Username 大小写归一化：避免 'admin' / 'Admin' / 'ADMIN' 是三个独立账号
  // （审计 / 聊天 / 提及视觉混淆）。统一以小写存储，登录、查找、显示都按
  // 小写比较。display_name 仍可保留用户的原始大小写偏好。
  const username = validation.data.username.toLowerCase();
  const { password, display_name, invite_code } = validation.data;

  // If invite code is required but not provided, reject
  if (regConfig.requireInviteCode && !invite_code) {
    return c.json({ error: '需要提供邀请码' }, 400);
  }

  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || null;

  // IP-based rate limiting for register endpoint
  const {
    maxLoginAttempts: regMaxAttempts,
    loginLockoutMinutes: regLockoutMin,
  } = getSystemSettings();
  const registerKey = `register:${ip}`;
  const rateCheck = checkLoginRateLimit(
    registerKey,
    ip,
    regMaxAttempts,
    regLockoutMin,
    { perIp: false },
  );
  if (!rateCheck.allowed) {
    return c.json(
      {
        error: `Too many registration attempts. Try again in ${rateCheck.retryAfterSeconds}s`,
      },
      429,
    );
  }

  // Validate username format
  const usernameError = validateUsername(username);
  if (usernameError) return c.json({ error: usernameError }, 400);

  const passwordError = validatePassword(password);
  if (passwordError) return c.json({ error: passwordError }, 400);

  // Count the attempt (success or failure alike) before the bcrypt await:
  // counting after it let concurrent sign-ups all pass the check above.
  const reservation = reserveLoginAttempt(
    registerKey,
    ip,
    regMaxAttempts,
    regLockoutMin,
    { perIp: false },
  );
  if (!reservation.allowed) {
    return c.json(
      {
        error: `Too many registration attempts. Try again in ${reservation.retryAfterSeconds}s`,
      },
      429,
    );
  }

  const now = new Date().toISOString();
  const userId = generateUserId();
  let passwordHash: string;
  try {
    passwordHash = await hashPassword(password);
  } catch (err) {
    if (err instanceof PasswordHashBusyError) {
      settleLoginAttempt(registerKey, ip, 'not_evaluated', { perIp: false });
    }
    throw err;
  }

  // The mode may have switched while the password was hashing.
  if (isSingleUserHost()) {
    return c.json({ error: '单人宿主机模式不开放注册。' }, 403);
  }

  // Branch: with invite code or without
  const withInvite = !!invite_code;
  const result = withInvite
    ? registerUserWithInvite({
        id: userId,
        username,
        password_hash: passwordHash,
        display_name: display_name || username,
        invite_code: invite_code!,
        created_at: now,
        updated_at: now,
      })
    : registerUserWithoutInvite({
        id: userId,
        username,
        password_hash: passwordHash,
        display_name: display_name || username,
        created_at: now,
        updated_at: now,
      });

  if (!result.ok) {
    if (result.reason === 'username_taken') {
      return c.json(
        { error: 'Registration failed. Username may already be taken.' },
        400,
      );
    }
    return c.json({ error: 'Invalid or expired invite code' }, 400);
  }

  if (withInvite) {
    logAuthEvent({
      event_type: 'invite_used',
      username,
      ip_address: ip,
      user_agent: ua,
      details: { invite_code: invite_code!.slice(0, 8) + '...' },
    });
  }
  logAuthEvent({
    event_type: 'register_success',
    username,
    ip_address: ip,
    user_agent: ua,
    details: { role: result.role, with_invite: withInvite },
  });
  // 注册成功同样计数（上面的 reservation 已计入、不退还）：registerLimit 仅记录
  // 失败时，攻击者可用同 IP 不停换合法 username 无限创建账号（auto-create home
  // group / IM channel 槽位 / 数据库行）。让 maxLoginAttempts 同时约束失败 + 成功。

  // Create home group for new user
  try {
    ensureUserHomeGroup(userId, result.role, username);
  } catch (err) {
    logger.warn(
      { err, userId },
      'Failed to create home group during registration',
    );
  }

  // Auto-login
  const token = generateSessionToken();
  createUserSession({
    id: token,
    user_id: userId,
    ip_address: ip,
    user_agent: ua,
    created_at: now,
    expires_at: sessionExpiresAt(),
    last_active_at: now,
  });

  const newUser = getUserById(userId)!;
  return new Response(
    JSON.stringify({
      success: true,
      user: toUserPublic(newUser),
      ...sessionTokenField(c, token),
    }),
    {
      status: 201,
      headers: sessionCookieHeaders(c, token, {
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
      }),
    },
  );
});

authRoutes.post('/logout', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  // A browser that moved between HTTP and HTTPS can still send a live session
  // under the other cookie name. Expiring the cookies alone would leave that
  // session valid server-side, so end every signed session this client
  // presents for the same user. Sessions on other devices are untouched.
  const sessionIds = new Set<string>([c.get('sessionId')]);
  for (const token of getVerifiedSessionTokens(
    c.req.header('cookie'),
    c.req.header('authorization'),
  )) {
    if (getSessionWithUser(token)?.user_id === user.id) sessionIds.add(token);
  }
  for (const sessionId of sessionIds) {
    deleteUserSession(sessionId);
    invalidateSessionCache(sessionId);
  }
  // Also one minted in another session of theirs.
  dropPairingCodeForUser(user.id);
  logAuthEvent({
    event_type: 'logout',
    username: user.username,
    ip_address: getClientIp(c),
  });

  // Cookies next to a Bearer token can be another user's: leave them.
  if (c.get('sessionSource') === 'bearer') return c.json({ success: true });
  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: clearedSessionCookieHeaders({
      'Content-Type': 'application/json',
    }),
  });
});

authRoutes.get('/me', authMiddleware, (c) => {
  const authUser = c.get('user') as AuthUser;
  const fullUser = getUserById(authUser.id);
  if (!fullUser) return c.json({ error: 'User not found' }, 404);

  const userPublic = toUserPublic(fullUser);
  const appearance = getAppearanceConfig();

  // Per-user identity must never be cached by intermediaries (proxies, CDNs)
  // or browser HTTP cache.  PWA service worker explicitly opts in via its
  // own cache strategy (NetworkFirst + auth-store delete on login/logout).
  c.header('Cache-Control', 'private, no-store');

  const deploymentMode = getDeploymentMode();

  // Admin users get setup status for the onboarding wizard
  if (fullUser.role === 'admin') {
    return c.json({
      user: userPublic,
      appearance,
      deploymentMode,
      setupStatus: buildSetupStatus(),
    });
  }

  return c.json({ user: userPublic, appearance, deploymentMode });
});

authRoutes.put('/profile', authMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const validation = ProfileUpdateSchema.safeParse(body);
  if (!validation.success) {
    return c.json(
      { error: 'Invalid request', details: validation.error.format() },
      400,
    );
  }

  const user = c.get('user') as AuthUser;
  const fullUser = getUserById(user.id);
  if (!fullUser) return c.json({ error: 'User not found' }, 404);

  const updates: Parameters<typeof updateUserFields>[1] = {};
  if (validation.data.username !== undefined) {
    const usernameError = validateUsername(validation.data.username);
    if (usernameError) return c.json({ error: usernameError }, 400);
    // 大小写归一化（与 login / register / setup 一致）。
    const newUsername = validation.data.username.toLowerCase();
    if (newUsername !== fullUser.username) {
      const existed = getUserByUsername(newUsername);
      if (existed && existed.id !== fullUser.id) {
        return c.json({ error: 'Username already taken' }, 409);
      }
    }
    updates.username = newUsername;
  }
  if (validation.data.display_name !== undefined) {
    updates.display_name = validation.data.display_name;
  }
  if (validation.data.avatar_emoji !== undefined) {
    updates.avatar_emoji = validation.data.avatar_emoji;
  }
  if (validation.data.avatar_color !== undefined) {
    updates.avatar_color = validation.data.avatar_color;
  }
  if (validation.data.avatar_url !== undefined) {
    updates.avatar_url = validation.data.avatar_url;
  }
  if (validation.data.ai_name !== undefined) {
    updates.ai_name = validation.data.ai_name;
  }
  if (validation.data.ai_avatar_emoji !== undefined) {
    updates.ai_avatar_emoji = validation.data.ai_avatar_emoji;
  }
  if (validation.data.ai_avatar_color !== undefined) {
    updates.ai_avatar_color = validation.data.ai_avatar_color;
  }
  if (validation.data.ai_avatar_url !== undefined) {
    updates.ai_avatar_url = validation.data.ai_avatar_url;
  }
  if (validation.data.default_require_mention !== undefined) {
    updates.default_require_mention = validation.data.default_require_mention;
  }
  if (Object.keys(updates).length === 0) {
    return c.json({ error: 'No fields to update' }, 400);
  }

  try {
    updateUserFields(user.id, updates);
  } catch (err) {
    if (isUsernameConflictError(err)) {
      return c.json({ error: 'Username already taken' }, 409);
    }
    throw err;
  }
  const updated = getUserById(user.id)!;
  logAuthEvent({
    event_type: 'profile_updated',
    username: updated.username,
    actor_username: fullUser.username,
    ip_address: getClientIp(c),
    details: { fields: Object.keys(updates) },
  });
  return c.json({ success: true, user: toUserPublic(updated) });
});

authRoutes.put('/password', authMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const validation = ChangePasswordSchema.safeParse(body);
  if (!validation.success) {
    return c.json(
      {
        error: '请填写当前密码，新密码 8–128 位',
        details: validation.error.format(),
      },
      400,
    );
  }

  const user = c.get('user') as AuthUser;
  const denied = await checkCurrentPassword(
    c,
    user,
    validation.data.current_password,
  );
  if (denied) return denied;
  if (validation.data.current_password === validation.data.new_password) {
    return c.json(
      { error: '新密码不能与当前密码相同', code: 'PASSWORD_UNCHANGED' },
      400,
    );
  }

  const passwordError = validatePassword(validation.data.new_password);
  if (passwordError) return c.json({ error: passwordError }, 400);

  const newHash = await hashPassword(validation.data.new_password);
  updateUserFields(user.id, {
    password_hash: newHash,
    must_change_password: false,
  });

  // Revoke all existing sessions for this user and give the current request
  // a fresh one; this device keeps its Web Push subscription.
  invalidateUserSessions(user.id);
  const now = new Date().toISOString();
  const ip = getClientIp(c);
  const ua = c.req.header('user-agent') || null;
  const newToken = generateSessionToken();
  replaceUserSessions(user.id, c.get('sessionId'), {
    id: newToken,
    user_id: user.id,
    ip_address: ip,
    user_agent: ua,
    created_at: now,
    expires_at: sessionExpiresAt(),
    last_active_at: now,
  });

  logAuthEvent({
    event_type: 'password_changed',
    username: user.username,
    ip_address: ip,
    details: { cleared_force_change: true, sessions_revoked: true },
  });

  return replacedSessionResponse(c, getUserById(user.id)!, newToken);
});

// --- Re-authentication of a signed-in user ---
//
// Changing the password, the second factor or the passkeys asks again for
// what a stolen session lacks: the password and, for the second factor, a
// code. Each check is counted like a login attempt under the account's
// username, so a session cannot be used to guess either. Refusals are 400,
// not 401: the Web client treats any 401 as a signed-out session, so a
// mistyped password looked like being signed out.

function totpSecretUnreadableResponse(
  c: Context<{ Variables: Variables }>,
): Response {
  return c.json(
    {
      error:
        'The authenticator cannot be checked: the server key changed. Use a recovery code, or ask an administrator to reset two-factor authentication',
      code: 'MFA_SECRET_UNREADABLE',
    },
    500,
  );
}

/**
 * Reserve an attempt of the signed-in user, counted under the account's
 * username; the 429 when the limit is reached.
 */
function reserveAccountAttempt(
  c: Context<{ Variables: Variables }>,
  user: AuthUser,
): { username: string; ip: string } | Response {
  const username = user.username.toLowerCase();
  const ip = getClientIp(c);
  const rateCheck = reserveAttempt(username, ip);
  if (!rateCheck.allowed) {
    return tooManyAttemptsResponse(c, rateCheck.retryAfterSeconds);
  }
  return { username, ip };
}

/**
 * Check the signed-in user's current password; a response when refused. A
 * right one only refunds its attempt: a re-check is no login, so it does not
 * clear earlier failures (see settleLoginAttempt).
 */
export async function checkCurrentPassword(
  c: Context<{ Variables: Variables }>,
  user: AuthUser,
  password: string,
): Promise<Response | null> {
  const fullUser = getUserById(user.id);
  if (!fullUser) return c.json({ error: 'User not found' }, 404);
  const attempt = reserveAccountAttempt(c, user);
  if (attempt instanceof Response) return attempt;
  const { username, ip } = attempt;
  let match: boolean;
  try {
    match = await verifyPassword(password, fullUser.password_hash);
  } catch (err) {
    // Not evaluated (password hashing overloaded): refund the attempt.
    settleLoginAttempt(username, ip, 'not_evaluated');
    throw err;
  }
  if (!match) {
    return c.json(
      { error: '当前密码不正确', code: 'CURRENT_PASSWORD_INCORRECT' },
      400,
    );
  }
  settleLoginAttempt(username, ip, 'verified');
  return null;
}

/** Check a code of the signed-in user; a response when refused. */
function checkAccountCode(
  c: Context<{ Variables: Variables }>,
  user: AuthUser,
  code: string,
  allowRecoveryCode: boolean,
): Response | null {
  const attempt = reserveAccountAttempt(c, user);
  if (attempt instanceof Response) return attempt;
  const { username, ip } = attempt;
  let method: ReturnType<typeof verifySecondFactor>;
  try {
    method = verifySecondFactor(user.id, code, { allowRecoveryCode });
  } catch (err) {
    if (!(err instanceof TotpSecretUnreadableError)) throw err;
    settleLoginAttempt(username, ip, 'not_evaluated');
    return totpSecretUnreadableResponse(c);
  }
  if (!method) return c.json(MFA_INVALID, 400);
  settleLoginAttempt(username, ip, 'verified');
  return null;
}

/**
 * The password and, with two-factor authentication on, a code (or a
 * recovery code): what adding a passkey takes, as a passkey stands in for
 * both at login.
 */
export async function reauthenticate(
  c: Context<{ Variables: Variables }>,
  user: AuthUser,
  password: string,
  code: string | undefined,
): Promise<Response | null> {
  const denied = await checkCurrentPassword(c, user, password);
  if (denied || !isTotpEnabled(user.id)) return denied;
  if (!code) {
    return c.json(
      { error: 'A verification code is required', code: 'MFA_REQUIRED' },
      400,
    );
  }
  return checkAccountCode(c, user, code, true);
}

/** End every session of the user but the current one; returns how many. */
function revokeOtherSessions(userId: string, currentSessionId: string): number {
  let revoked = 0;
  for (const session of getUserSessions(userId)) {
    if (session.id === currentSessionId) continue;
    deleteUserSession(session.id);
    invalidateSessionCache(session.id);
    revoked += 1;
  }
  return revoked;
}

// --- Two-factor authentication (TOTP) ---
//
// Guests are read-only accounts their owner manages; they get no second
// factor (none of these routes is on the guest allowlist).

const MFA_ALREADY_ON = {
  error: 'Two-factor authentication is already on',
  code: 'MFA_ALREADY_ENABLED',
};
const MFA_OFF = {
  error: 'Two-factor authentication is off',
  code: 'MFA_NOT_ENABLED',
};

authRoutes.get('/2fa', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  return c.json(twoFactorStatus(user.id));
});

authRoutes.post('/2fa/setup', authMiddleware, async (c) => {
  const user = c.get('user') as AuthUser;
  const enrolment = await startTotpEnrolment(user.id, user.username);
  if (!enrolment) return c.json(MFA_ALREADY_ON, 409);
  return c.json(enrolment);
});

/**
 * Turning it on takes the password as well as the first code: a session
 * alone must not be able to bind someone else's authenticator and lock the
 * owner out. Every other session of the account ends.
 */
authRoutes.post('/2fa/enable', authMiddleware, authJsonBodyLimit, async (c) => {
  const user = c.get('user') as AuthUser;
  const validation = TwoFactorEnableSchema.safeParse(
    await c.req.json().catch(() => ({})),
  );
  if (!validation.success) return c.json(INVALID_REQUEST, 400);
  if (isTotpEnabled(user.id)) return c.json(MFA_ALREADY_ON, 409);
  const denied = await checkCurrentPassword(c, user, validation.data.password);
  if (denied) return denied;
  // The first code is counted like any other.
  const attempt = reserveAccountAttempt(c, user);
  if (attempt instanceof Response) return attempt;
  let codes: string[] | null;
  try {
    codes = confirmTotpEnrolment(user.id, validation.data.code);
  } catch (err) {
    if (!(err instanceof TotpSecretUnreadableError)) throw err;
    settleLoginAttempt(attempt.username, attempt.ip, 'not_evaluated');
    return totpSecretUnreadableResponse(c);
  }
  if (!codes) return c.json(MFA_INVALID, 400);
  settleLoginAttempt(attempt.username, attempt.ip, 'verified');
  const sessionsRevoked = revokeOtherSessions(user.id, c.get('sessionId'));
  // Dropped here, not only outdated: turning two-factor off again would bring
  // back the credentials a code from before was minted under.
  dropPairingCodeForUser(user.id);
  logAuthEvent({
    event_type: 'mfa_enabled',
    username: user.username,
    ip_address: getClientIp(c),
    user_agent: c.req.header('user-agent') || null,
    details: { sessions_revoked: sessionsRevoked },
  });
  return c.json({
    success: true,
    recovery_codes: codes,
    sessions_revoked: sessionsRevoked,
  });
});

authRoutes.post(
  '/2fa/disable',
  authMiddleware,
  authJsonBodyLimit,
  async (c) => {
    const user = c.get('user') as AuthUser;
    const validation = TwoFactorDisableSchema.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!validation.success) return c.json(INVALID_REQUEST, 400);
    if (!isTotpEnabled(user.id)) return c.json(MFA_OFF, 409);
    const wrongPassword = await checkCurrentPassword(
      c,
      user,
      validation.data.password,
    );
    if (wrongPassword) return wrongPassword;
    const denied = checkAccountCode(c, user, validation.data.code, true);
    if (denied) return denied;
    removeTwoFactor(user.id);
    logAuthEvent({
      event_type: 'mfa_disabled',
      username: user.username,
      ip_address: getClientIp(c),
      user_agent: c.req.header('user-agent') || null,
    });
    return c.json({ success: true });
  },
);

authRoutes.post(
  '/2fa/recovery-codes',
  authMiddleware,
  authJsonBodyLimit,
  async (c) => {
    const user = c.get('user') as AuthUser;
    const validation = TwoFactorCodeSchema.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!validation.success) return c.json(INVALID_REQUEST, 400);
    if (!isTotpEnabled(user.id)) return c.json(MFA_OFF, 409);
    // An authenticator code only: a recovery code cannot mint new ones.
    const denied = checkAccountCode(c, user, validation.data.code, false);
    if (denied) return denied;
    const codes = regenerateRecoveryCodes(user.id);
    logAuthEvent({
      event_type: 'mfa_recovery_codes_regenerated',
      username: user.username,
      ip_address: getClientIp(c),
      user_agent: c.req.header('user-agent') || null,
    });
    return c.json({ success: true, recovery_codes: codes });
  },
);

authRoutes.get('/sessions', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  const currentSessionId = c.get('sessionId');
  const sessions = getUserSessions(user.id);
  return c.json({
    sessions: sessions.map((s) => ({
      shortId: s.id.slice(0, 8),
      ip_address: s.ip_address,
      user_agent: s.user_agent,
      created_at: s.created_at,
      last_active_at: s.last_active_at,
      is_current: s.id === currentSessionId,
    })),
  });
});

authRoutes.delete('/sessions/:id', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  const targetId = c.req.param('id');
  const sessions = getUserSessions(user.id);
  // Support both full token and shortId (first 8 chars) for lookup
  const target = sessions.find(
    (s) => s.id === targetId || s.id.slice(0, 8) === targetId,
  );
  if (!target) return c.json({ error: 'Session not found' }, 404);

  deleteUserSession(target.id);
  invalidateSessionCache(target.id);
  logAuthEvent({
    event_type: 'session_revoked',
    username: user.username,
    ip_address: getClientIp(c),
  });
  return c.json({ success: true });
});

// --- Avatar Upload ---

const AVATARS_DIR = path.join(DATA_DIR, 'avatars');
// Declared types accepted at the door. Stored avatars are always re-encoded
// (see normalizeAvatarImage), so the declared type no longer picks the stored
// extension; the decoded bytes must still be one of these formats.
const ALLOWED_AVATAR_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);
authRoutes.post('/avatar', authMiddleware, avatarUploadBodyLimit, async (c) => {
  const user = c.get('user') as AuthUser;
  const contentType = c.req.header('content-type') || '';

  if (!contentType.includes('multipart/form-data')) {
    return c.json({ error: 'Expected multipart/form-data' }, 400);
  }

  const formData = await c.req.formData();
  const file = formData.get('avatar');
  if (!file || !(file instanceof File)) {
    return c.json({ error: 'No avatar file provided' }, 400);
  }

  if (file.size > AVATAR_MAX_FILE_BYTES) {
    return c.json({ error: 'File too large (max 3MB)' }, 413);
  }

  if (!ALLOWED_AVATAR_TYPES.has(file.type)) {
    return c.json(
      { error: 'Unsupported image type. Use jpg, png, gif or webp' },
      400,
    );
  }

  // Resize/strip before touching the avatars directory so a rejected upload
  // leaves no trace and never reaps the user's current avatar.
  let avatar: NormalizedAvatar;
  try {
    avatar = await normalizeAvatarImage(Buffer.from(await file.arrayBuffer()));
  } catch (err) {
    if (err instanceof AvatarImageError) {
      return c.json({ error: err.message }, 400);
    }
    throw err;
  }

  fs.mkdirSync(AVATARS_DIR, { recursive: true });

  // user vs AI avatar are stored separately; use distinct filename prefixes so
  // uploading one doesn't delete the other (which left the other field's
  // DB url dangling → 404).
  const target = c.req.query('target');
  const field = target === 'user' ? 'avatar_url' : 'ai_avatar_url';
  const prefix = target === 'user' ? `${user.id}-user-` : `${user.id}-ai-`;

  // The file the OTHER avatar field currently points at must be preserved when
  // we reap stale files below — uploading the user avatar must not delete the
  // AI avatar, and vice-versa.
  const current = getUserById(user.id);
  const otherUrl =
    target === 'user' ? current?.ai_avatar_url : current?.avatar_url;
  const otherFilename = otherUrl
    ? otherUrl.replace(/^\/api\/auth\/avatars\//, '')
    : null;

  // A fresh random name per upload: avatars are served `immutable`, so new
  // bytes must never reuse a URL a browser may already have cached.
  const filename = `${prefix}${crypto.randomBytes(4).toString('hex')}${avatar.ext}`;
  const filePath = path.join(AVATARS_DIR, filename);
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, avatar.data);
  fs.renameSync(tmpPath, filePath);

  const avatarUrl = `/api/auth/avatars/${filename}`;

  // Reap this user's stale avatar files: same-target leftovers plus legacy
  // `${user.id}-{hex}` files (uploaded before the user-/ai- split), EXCEPT the
  // file we just wrote and the one the other avatar field still references.
  // The other target's files are skipped STRUCTURALLY (by prefix), not just via
  // otherFilename: a concurrent upload of the other avatar may have already
  // written its file, and that file's DB url isn't visible here yet (we read
  // otherFilename before the async body), so a prefix skip is what prevents
  // reaping a concurrent upload out from under its own dangling url (→ 404).
  try {
    const keep = new Set(
      [filename, otherFilename].filter((x): x is string => !!x),
    );
    const otherPrefix =
      target === 'user' ? `${user.id}-ai-` : `${user.id}-user-`;
    for (const f of fs.readdirSync(AVATARS_DIR)) {
      if (!f.startsWith(`${user.id}-`) || keep.has(f)) continue;
      if (f.startsWith(otherPrefix)) continue;
      fs.unlinkSync(path.join(AVATARS_DIR, f));
    }
  } catch {
    /* ignore */
  }

  updateUserFields(user.id, { [field]: avatarUrl });

  const updated = getUserById(user.id)!;
  return c.json({ success: true, avatarUrl, user: toUserPublic(updated) });
});

// Serve avatar files (public, no auth required)
// Avatars uploaded before server-side resizing are served exactly as stored:
// the URL is `immutable`, so swapping smaller bytes in behind it would be a
// silent content change. They shrink on the owner's next upload (new URL).
authRoutes.get('/avatars/:filename', async (c) => {
  const filename = c.req.param('filename');

  // Security: only allow simple filenames (no path traversal)
  if (!filename || /[/\\]/.test(filename) || filename.includes('..')) {
    return c.json({ error: 'Invalid filename' }, 400);
  }

  const filePath = path.join(AVATARS_DIR, filename);
  if (!fs.existsSync(filePath)) {
    return c.json({ error: 'Avatar not found' }, 404);
  }

  const ext = path.extname(filename).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  const data = await readFile(filePath);

  return new Response(data, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
});

// --- QR pairing of native clients ---

const PAIR_CODE_INVALID = {
  error: '配对码无效或已过期，请在网页端重新生成二维码',
  code: 'PAIR_CODE_INVALID',
};

/**
 * Mint a pairing code. Whoever redeems it gets a session of their own, so
 * minting takes what adding a passkey takes: a stolen session alone must not
 * be able to turn itself into one that outlives it.
 */
authRoutes.post('/pair-codes', authMiddleware, authJsonBodyLimit, async (c) => {
  const user = c.get('user') as AuthUser;
  // Not on the guest allowlist either.
  if (user.role === 'guest') {
    return c.json({ error: GUEST_READ_ONLY_ERROR }, 403);
  }
  const origin = resolvePairingOrigin(
    c.req.header('origin'),
    c.req.header('host'),
  );
  if (!origin) {
    return c.json(
      {
        error:
          'This address is not allowed for pairing; add it to CORS_ALLOWED_ORIGINS',
        code: 'PAIR_ORIGIN_NOT_ALLOWED',
      },
      400,
    );
  }
  const validation = PairCodeCreateSchema.safeParse(
    await c.req.json().catch(() => ({})),
  );
  if (!validation.success) return c.json(INVALID_REQUEST, 400);
  const { password, code, base_path: basePath = '' } = validation.data;
  const fullUser = getUserById(user.id);
  if (!fullUser) return c.json({ error: 'User not found' }, 404);
  // Taken before the awaited check: a password or two-factor change that
  // lands during it leaves the new code already void.
  const credentials = credentialStamp(user.id, fullUser.password_hash);
  const denied = await reauthenticate(c, user, password, code);
  if (denied) return denied;

  const issued = await issuePairingCode(
    { userId: user.id, sessionId: c.get('sessionId'), credentials },
    `${origin}${basePath}`,
  );
  logAuthEvent({
    event_type: 'pair_code_issued',
    username: user.username,
    ip_address: getClientIp(c),
    user_agent: c.req.header('user-agent') || null,
  });
  c.header('Cache-Control', 'private, no-store');
  return c.json({
    code: issued.code,
    pair_url: issued.pairUrl,
    qr_data_url: issued.qrDataUrl,
    expires_at: issued.expiresAt,
    ttl_seconds: PAIR_CODE_TTL_MS / 1000,
  });
});

/**
 * Exchange a pairing code for a session (public). Every refusal reads the
 * same, so nothing tells whether a code existed; the audit log has the
 * reason. Failures are limited per client (IPv6 by /64); clients whose
 * address tells nobody apart share one bucket.
 */
authRoutes.post('/pair-codes/redeem', authJsonBodyLimit, async (c) => {
  const validation = PairCodeRedeemSchema.safeParse(
    await c.req.json().catch(() => ({})),
  );
  const ip = getClientIp(c);
  const client = ipBucketKey(ip) ?? 'unknown';
  // Upper case: login attempts are keyed by lowercased usernames, so none can
  // fill this bucket.
  const attemptKey = `PAIR-CODE:${client}`;
  const { maxLoginAttempts, loginLockoutMinutes } = getSystemSettings();
  const rateCheck = reserveLoginAttempt(
    attemptKey,
    client,
    maxLoginAttempts,
    loginLockoutMinutes,
    { perIp: false },
  );
  if (!rateCheck.allowed) {
    return tooManyAttemptsResponse(c, rateCheck.retryAfterSeconds);
  }

  const deviceName = validation.data?.device_name || undefined;
  const userAgent = c.req.header('user-agent') || null;
  const ua = deviceName
    ? `${deviceName}${userAgent ? ` (${userAgent})` : ''}`
    : userAgent;
  // The token goes out in the body, so a browser gets none here either.
  const redeemed =
    validation.success && !isBrowserRequest(c)
      ? redeemPairingCode(validation.data.code)
      : ({ problem: 'malformed' } as const);
  if ('problem' in redeemed) {
    logAuthEvent({
      event_type: 'login_failed',
      username: ('username' in redeemed && redeemed.username) || '',
      ip_address: ip,
      user_agent: ua,
      details: { method: 'qr_pair_code', reason: redeemed.problem },
    });
    return c.json(PAIR_CODE_INVALID, 400);
  }
  settleLoginAttempt(attemptKey, client, 'success', { perIp: false });
  const { user } = redeemed;
  const { token, user: updated } = startLoginSession(
    user,
    user.username,
    ip,
    ua,
    { method: 'qr_pair_code', device_name: deviceName },
  );
  c.header('Cache-Control', 'private, no-store');
  return c.json({
    success: true,
    session_token: signSessionToken(token),
    user: toUserPublic(updated),
  });
});

export default authRoutes;
