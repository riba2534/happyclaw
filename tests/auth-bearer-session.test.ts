import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import WebSocket from 'ws';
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
  process.env.WEB_SESSION_SECRET = 'bearer-session-route-test-secret';
  process.env.ALLOW_LEGACY_UNSIGNED_COOKIE = 'true';
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bearer-session-routes-'));
const storeDir = path.join(tmp, 'db');

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: storeDir,
    GROUPS_DIR: path.join(tmp, 'groups'),
    TRUST_PROXY: true,
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const authRoutes = (await import('../src/routes/auth.js')).default;
const { extractBearerToken, verifySessionFromHeaders } =
  await import('../src/middleware/auth.js');
const { guestGuardMiddleware } =
  await import('../src/middleware/guest-guard.js');
const adminRoutes = (await import('../src/routes/admin.js')).default;
const { attachWebSocketForTest } = await import('../src/web.js');
const { invalidateUserSessions, wsClients } =
  await import('../src/web-context.js');
const { resetLoginAttemptsForTest, signSessionToken } =
  await import('../src/auth.js');
const { confirmTotpEnrolment, startTotpEnrolment } =
  await import('../src/auth-mfa.js');
const { totpCode, totpStep } = await import('../src/totp.js');

const app = new Hono()
  .use('/api/*', guestGuardMiddleware)
  .route('/api/auth', authRoutes)
  .route('/api/admin', adminRoutes)
  // A route without authMiddleware: only the global guard stands before it.
  .get('/api/unguarded', (c) => c.json({ ok: true }));

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  db.initDatabase();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function send(
  method: string,
  url: string,
  options: {
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'x-forwarded-for': '198.51.100.42',
    'x-forwarded-proto': 'https',
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return app.request(`https://happyclaw.test${url}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

describe('Native client Bearer session auth', () => {
  let bearerToken = '';
  let rawToken = '';

  test('extractBearerToken parses valid Bearer headers and rejects malformed values', () => {
    expect(extractBearerToken('Bearer abc.def')).toBe('abc.def');
    expect(extractBearerToken('  bearer   abc.def  ')).toBe('abc.def');
    expect(extractBearerToken('Basic dXNlcjpwYXNz')).toBeNull();
    expect(extractBearerToken('Bearer ')).toBeNull();
    expect(extractBearerToken('Bearer a b')).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });

  test('setup with X-HappyClaw-Client: ios returns a signed session_token', async () => {
    const res = await send('POST', '/api/auth/setup', {
      headers: { 'x-happyclaw-client': 'ios' },
      body: { username: 'admin', password: 'Password123!' },
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const json = (await res.json()) as {
      success: boolean;
      session_token?: string;
    };
    expect(json.success).toBe(true);
    expect(typeof json.session_token).toBe('string');
    expect(json.session_token).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
    bearerToken = json.session_token!;
    rawToken = bearerToken.split('.')[0]!;
  });

  test('login without X-HappyClaw-Client omits session_token for web browsers', async () => {
    const res = await send('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'Password123!' },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.success).toBe(true);
    expect(json.session_token).toBeUndefined();
  });

  test('login with X-HappyClaw-Client: ios returns session_token and authenticates /api/auth/me', async () => {
    const loginRes = await send('POST', '/api/auth/login', {
      headers: { 'x-happyclaw-client': 'ios' },
      body: { username: 'admin', password: 'Password123!' },
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { session_token?: string };
    expect(loginJson.session_token).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
    bearerToken = loginJson.session_token!;
    rawToken = bearerToken.split('.')[0]!;

    const meRes = await send('GET', '/api/auth/me', {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as { user: { username: string } };
    expect(meJson.user.username).toBe('admin');
  });

  test('Bearer rejects unsigned legacy raw token and tampered signatures', async () => {
    // Even with ALLOW_LEGACY_UNSIGNED_COOKIE=true, Bearer must reject raw unsigned tokens.
    expect(
      verifySessionFromHeaders(undefined, `Bearer ${rawToken}`),
    ).toBeNull();

    const rawRes = await send('GET', '/api/auth/me', {
      headers: { authorization: `Bearer ${rawToken}` },
    });
    expect(rawRes.status).toBe(401);

    const tampered = `${rawToken}.${'0'.repeat(64)}`;
    const tamperedRes = await send('GET', '/api/auth/me', {
      headers: { authorization: `Bearer ${tampered}` },
    });
    expect(tamperedRes.status).toBe(401);
  });

  test('WebSocket upgrade accepts valid Bearer token and rejects invalid Bearer token', async () => {
    const server = http.createServer();
    const wss = attachWebSocketForTest(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address() as { port: number };
    const wsUrl = `ws://127.0.0.1:${address.port}/ws`;

    try {
      // Valid signed Bearer succeeds
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          headers: { Authorization: `Bearer ${bearerToken}` },
        });
        ws.once('open', () => {
          ws.close();
          resolve();
        });
        ws.once('error', reject);
      });

      // Invalid Bearer gets 401
      const statusCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          headers: {
            Authorization: `Bearer ${signSessionToken('0'.repeat(64))}`,
          },
        });
        ws.once('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
        });
        ws.once('open', () => {
          ws.close();
          reject(new Error('Expected 401 for unknown session'));
        });
        ws.once('error', () => {
          /* handled by unexpected-response */
        });
      });
      expect(statusCode).toBe(401);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('logout revokes Bearer session token', async () => {
    const logoutRes = await send('POST', '/api/auth/logout', {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    expect(logoutRes.status).toBe(200);

    const afterRes = await send('GET', '/api/auth/me', {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    expect(afterRes.status).toBe(401);
  });
});

describe('Bearer and cookie sessions follow the same rules', () => {
  const PASSWORD = 'user-password-1';
  const NEVER = '2099-01-01T00:00:00.000Z';
  let server: http.Server;
  let wss: ReturnType<typeof attachWebSocketForTest>;
  let wsUrl = '';

  beforeAll(async () => {
    server = http.createServer();
    wss = attachWebSocketForTest(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    wsUrl = `ws://127.0.0.1:${(server.address() as { port: number }).port}/ws`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => resetLoginAttemptsForTest());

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

  /** The signed token of a new session: a Bearer token or a cookie value. */
  function sessionOf(userId: string, expiresAt = NEVER): string {
    const id = crypto.randomUUID().replaceAll('-', '').padEnd(64, '0');
    const now = new Date().toISOString();
    db.createUserSession({
      id,
      user_id: userId,
      ip_address: null,
      user_agent: null,
      created_at: now,
      expires_at: expiresAt,
      last_active_at: now,
    });
    return signSessionToken(id);
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const cookie = (token: string) => ({ cookie: `happyclaw_session=${token}` });

  async function whoami(headers: Record<string, string>) {
    const res = await send('GET', '/api/auth/me', { headers });
    if (res.status !== 200) return res.status;
    return ((await res.json()) as { user: { id: string } }).user.id;
  }

  /** The user a WebSocket acts as, or the status its upgrade was refused with. */
  function wsIdentity(
    headers: Record<string, string | string[]>,
  ): Promise<string | number> {
    return new Promise((resolve, reject) => {
      const known = new Set(wsClients.keys());
      const ws = new WebSocket(wsUrl, { headers });
      ws.once('open', () => {
        const added = [...wsClients].find(([client]) => !known.has(client));
        ws.close();
        resolve(added?.[1].userId ?? 'unknown');
      });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once('error', reject);
    });
  }

  test('a request carrying two identities acts as the Bearer one everywhere', async () => {
    createUser('two-a');
    createUser('two-b');
    const a = sessionOf('two-a');
    const b = sessionOf('two-b');
    const both = { ...bearer(a), ...cookie(b) };
    expect(await whoami(both)).toBe('two-a');
    expect(await wsIdentity(both)).toBe('two-a');

    // Without a valid signature the header says nothing; the cookie counts.
    const forged = {
      ...bearer(`${a.split('.')[0]}.${'0'.repeat(64)}`),
      ...cookie(b),
    };
    expect(await whoami(forged)).toBe('two-b');
    expect(await wsIdentity(forged)).toBe('two-b');

    // Logging out ends the Bearer user's session, not the cookie's, and
    // leaves the cookie in the client.
    const logout = await send('POST', '/api/auth/logout', { headers: both });
    expect(logout.status).toBe(200);
    expect(logout.headers.getSetCookie()).toEqual([]);
    expect(await whoami(cookie(b))).toBe('two-b');

    // An ended Bearer session is refused rather than becoming the cookie user.
    expect(await whoami(both)).toBe(401);
    expect(await wsIdentity(both)).toBe(401);
  });

  test('a repeated Authorization header counts for nothing, everywhere', async () => {
    createUser('twice-a');
    createUser('twice-b');
    const a = `Bearer ${sessionOf('twice-a')}`;
    const b = cookie(sessionOf('twice-b'));
    // HTTP joins repeated headers into one value.
    expect(await whoami({ ...b, authorization: `${a}, ${a}` })).toBe('twice-b');
    expect(await wsIdentity({ ...b, authorization: [a, a] })).toBe('twice-b');
    expect(await wsIdentity({ authorization: [a, a] })).toBe(401);
  });

  test('a password change hands a Bearer client its new token', async () => {
    createUser('change-a');
    createUser('change-b');
    const old = sessionOf('change-a');
    const other = sessionOf('change-b');
    const res = await send('PUT', '/api/auth/password', {
      headers: { ...bearer(old), ...cookie(other) },
      body: { current_password: PASSWORD, new_password: 'user-password-2' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    // The cookie belongs to someone else and must not become this session.
    expect(res.headers.getSetCookie()).toEqual([]);
    const { session_token } = (await res.json()) as { session_token: string };
    expect(await whoami(bearer(old))).toBe(401);
    expect(await whoami(bearer(session_token))).toBe('change-a');
    expect(await whoami(cookie(other))).toBe('change-b');
  });

  test('a forced password change keeps a Bearer client signed in', async () => {
    createUser('forced', { must_change_password: true });
    const login = await send('POST', '/api/auth/login', {
      headers: { 'x-happyclaw-client': 'ios' },
      body: { username: 'forced', password: PASSWORD },
    });
    const first = ((await login.json()) as { session_token: string })
      .session_token;
    const blocked = await send('GET', '/api/auth/2fa', {
      headers: bearer(first),
    });
    expect(blocked.status).toBe(403);
    expect(await wsIdentity(bearer(first))).toBe(403);

    const res = await send('PUT', '/api/auth/password', {
      headers: bearer(first),
      body: { current_password: PASSWORD, new_password: 'user-password-2' },
    });
    const next = ((await res.json()) as { session_token: string })
      .session_token;
    const open = await send('GET', '/api/auth/2fa', { headers: bearer(next) });
    expect(open.status).toBe(200);
    expect(await wsIdentity(bearer(next))).toBe('forced');
  });

  test("an admin's change of their own password does too", async () => {
    createUser('self-admin', { role: 'admin' });
    const old = sessionOf('self-admin');
    const res = await send('PATCH', '/api/admin/users/self-admin', {
      headers: bearer(old),
      body: { password: 'user-password-2', current_password: PASSWORD },
    });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    const { session_token } = (await res.json()) as { session_token: string };
    expect(await whoami(bearer(old))).toBe(401);
    expect(await whoami(bearer(session_token))).toBe('self-admin');
  });

  test.each([
    ['Sec-Fetch-Site', { 'sec-fetch-site': 'same-origin' }],
    // What a page on a plain HTTP address sends instead.
    ['Origin', { origin: 'http://happyclaw.test' }],
    ['a null Origin', { origin: 'null' }],
  ])(
    'a page script cannot read a token (%s)',
    async (name, marker: Record<string, string>) => {
      const id = `page-${name.replaceAll(' ', '-').toLowerCase()}`;
      createUser(id);
      const headers = { 'x-happyclaw-client': 'ios', ...marker };
      const login = await send('POST', '/api/auth/login', {
        headers,
        body: { username: id, password: PASSWORD },
      });
      expect(login.status).toBe(200);
      expect(await login.json()).not.toHaveProperty('session_token');
      expect(login.headers.getSetCookie()).toHaveLength(2);

      const change = await send('PUT', '/api/auth/password', {
        headers: { ...headers, ...cookie(sessionOf(id)) },
        body: { current_password: PASSWORD, new_password: 'user-password-2' },
      });
      expect(change.status).toBe(200);
      expect(await change.json()).not.toHaveProperty('session_token');
      expect(change.headers.getSetCookie()).toHaveLength(2);
    },
  );

  test('the guest guard sees a Bearer guest', async () => {
    createUser('guest-owner', { role: 'admin' });
    createUser('guest-a', { role: 'guest', guest_owner_id: 'guest-owner' });
    const guest = sessionOf('guest-a');
    const member = sessionOf('guest-owner');
    const get = async (headers: Record<string, string>) =>
      (await send('GET', '/api/unguarded', { headers })).status;
    expect(await get(cookie(guest))).toBe(403);
    expect(await get(bearer(guest))).toBe(403);
    // Whichever identity the request acts as is the one the guard judges.
    expect(await get({ ...bearer(guest), ...cookie(member) })).toBe(403);
    expect(await get({ ...bearer(member), ...cookie(guest) })).toBe(200);
  });

  test.each([
    ['cookie', cookie],
    ['bearer', bearer],
  ])('disabled, expired and revoked sessions: %s', async (kind, as) => {
    const id = `ended-${kind}`;
    createUser(id);
    expect(await whoami(as(sessionOf(id, '2020-01-01T00:00:00.000Z')))).toBe(
      401,
    );

    const revoked = sessionOf(id);
    expect(await whoami(as(revoked))).toBe(id);
    const revoke = await send(
      'DELETE',
      `/api/auth/sessions/${revoked.split('.')[0]}`,
      { headers: as(sessionOf(id)) },
    );
    expect(revoke.status).toBe(200);
    expect(await whoami(as(revoked))).toBe(401);
    expect(await wsIdentity(as(revoked))).toBe(401);

    const live = sessionOf(id);
    db.updateUserFields(id, { status: 'disabled' });
    invalidateUserSessions(id);
    expect(await whoami(as(live))).toBe(403);
    expect(await wsIdentity(as(live))).toBe(401);
  });

  test('the WebSocket Origin check comes before a Bearer token', async () => {
    createUser('origin-a');
    const headers = bearer(sessionOf('origin-a'));
    expect(await wsIdentity({ ...headers, origin: 'https://evil.test' })).toBe(
      403,
    );
    expect(await wsIdentity(headers)).toBe('origin-a');
  });

  test('wrong passwords over Bearer count against the login rate limit', async () => {
    createUser('limited');
    const headers = bearer(sessionOf('limited'));
    const attempt = () =>
      send('PUT', '/api/auth/password', {
        headers,
        body: { current_password: 'nope', new_password: 'user-password-2' },
      });
    for (let i = 0; i < 5; i += 1) expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(429);
    const login = await send('POST', '/api/auth/login', {
      headers: { 'x-happyclaw-client': 'ios' },
      body: { username: 'limited', password: PASSWORD },
    });
    expect(login.status).toBe(429);
  });

  test('with two-factor on, only the second step returns a token', async () => {
    createUser('mfa-a');
    const { secret } = (await startTotpEnrolment('mfa-a', 'mfa-a'))!;
    const step = totpStep();
    expect(confirmTotpEnrolment('mfa-a', totpCode(secret, step - 1))).not.toBe(
      null,
    );
    const headers = { 'x-happyclaw-client': 'ios' };
    const login = await send('POST', '/api/auth/login', {
      headers,
      body: { username: 'mfa-a', password: PASSWORD },
    });
    const first = (await login.json()) as { challenge: string };
    expect(first).toEqual({
      mfa_required: true,
      challenge: expect.any(String),
    });
    // The challenge is no session.
    expect(await whoami(bearer(first.challenge))).toBe(401);
    const second = await send('POST', '/api/auth/login/2fa', {
      headers,
      body: { challenge: first.challenge, code: totpCode(secret, step) },
    });
    const { session_token } = (await second.json()) as {
      session_token: string;
    };
    expect(await whoami(bearer(session_token))).toBe('mfa-a');
  });
});
