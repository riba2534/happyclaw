import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Hono } from 'hono';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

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
const { attachWebSocketForTest } = await import('../src/web.js');
const { signSessionToken } = await import('../src/auth.js');

const app = new Hono().route('/api/auth', authRoutes);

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
