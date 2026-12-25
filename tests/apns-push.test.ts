import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  process.env.WEB_SESSION_SECRET = 'apns-push-test-secret';
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-push-test-'));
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
const { signSessionToken, generateSessionToken, sessionExpiresAt } =
  await import('../src/auth.js');
const pushRoutes = (await import('../src/routes/push.js')).default;
const {
  listApnsPushSubscriptions,
  upsertApnsPushSubscription,
  deleteApnsPushSubscription,
} = await import('../src/apns-push-store.js');
const {
  buildApnsJwt,
  deliverApnsToUser,
  resetApnsJwtCacheForTests,
  sendApnsViaRelay,
} = await import('../src/apns-push.js');

const app = new Hono().route('/api/push', pushRoutes);

function makeUserAndCookie(
  username: string,
  id: string,
): {
  cookie: string;
  sessionId: string;
} {
  const now = new Date().toISOString();
  db.createUser({
    id,
    username,
    password_hash: '$2b$12$dummy',
    display_name: username,
    role: 'admin',
    status: 'active',
    must_change_password: false,
    notes: '',
    created_at: now,
    updated_at: now,
  });
  const sessionId = generateSessionToken();
  db.createUserSession({
    id: sessionId,
    user_id: id,
    ip_address: '127.0.0.1',
    user_agent: 'HappyClaw-iOS/0.3',
    created_at: now,
    expires_at: sessionExpiresAt(),
    last_active_at: now,
  });
  return {
    cookie: `happyclaw_session=${signSessionToken(sessionId)}`,
    sessionId,
  };
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  db.initDatabase();
});

beforeEach(() => {
  resetApnsJwtCacheForTests();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('APNs push store, routes, JWT, and delivery', () => {
  const sampleToken = 'a'.repeat(64);

  test('buildApnsJwt produces verifiable ES256 JWT with kid and iss claims', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const jwt = buildApnsJwt(
      { keyPem: pem, keyId: 'KEY1234567', teamId: 'TEAM123456' },
      1700000000,
    );
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(
      Buffer.from(parts[0]!, 'base64url').toString('utf8'),
    ) as { alg: string; kid: string };
    const claims = JSON.parse(
      Buffer.from(parts[1]!, 'base64url').toString('utf8'),
    ) as { iss: string; iat: number };
    expect(header).toMatchObject({ alg: 'ES256', kid: 'KEY1234567' });
    expect(claims).toMatchObject({ iss: 'TEAM123456', iat: 1700000000 });

    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2]!, 'base64url'),
    );
    expect(verified).toBe(true);
  });

  test('APNs routes register, enforce cross-user 409 conflict, list status, and cascade-delete on session end', async () => {
    const alice = makeUserAndCookie('alice_apns', 'u-alice-apns');
    const bob = makeUserAndCookie('bob_apns', 'u-bob-apns');

    const regRes = await app.request(
      'http://happyclaw.test/api/push/apns/register',
      {
        method: 'POST',
        headers: {
          cookie: alice.cookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          device_token: sampleToken.toUpperCase(),
          bundle_id: 'io.happyclaw.ios',
          platform: 'ios',
          environment: 'production',
        }),
      },
    );
    expect(regRes.status).toBe(200);
    expect(listApnsPushSubscriptions('u-alice-apns')).toHaveLength(1);
    expect(listApnsPushSubscriptions('u-alice-apns')[0]?.device_token).toBe(
      sampleToken,
    );

    // Cross-account registration of same token is refused with 409
    const conflictRes = await app.request(
      'http://happyclaw.test/api/push/apns/register',
      {
        method: 'POST',
        headers: {
          cookie: bob.cookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          device_token: sampleToken,
          bundle_id: 'io.happyclaw.ios',
        }),
      },
    );
    expect(conflictRes.status).toBe(409);

    const statusRes = await app.request(
      'http://happyclaw.test/api/push/apns/status',
      {
        method: 'GET',
        headers: { cookie: alice.cookie },
      },
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      device_count: number;
      devices: Array<{ device_token_preview: string }>;
    };
    expect(statusJson.device_count).toBe(1);
    expect(statusJson.devices[0]?.device_token_preview).toContain('…');

    // Deleting Alice's session automatically removes her APNs device row via SQLite trigger
    db.deleteUserSession(alice.sessionId);
    expect(listApnsPushSubscriptions('u-alice-apns')).toHaveLength(0);
  });

  test('deliverApnsToUser removes expired tokens on 410 gone and delivers via relay cleanly', async () => {
    const deadToken = 'b'.repeat(64);
    const liveToken = 'c'.repeat(64);
    const user = makeUserAndCookie('carol_apns', 'u-carol-apns');
    upsertApnsPushSubscription({
      deviceToken: deadToken,
      userId: 'u-carol-apns',
      sessionId: user.sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });
    upsertApnsPushSubscription({
      deviceToken: liveToken,
      userId: 'u-carol-apns',
      sessionId: user.sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });

    const summary = await deliverApnsToUser(
      'u-carol-apns',
      {
        title: 'HappyClaw',
        body: '任务已完成',
        workspaceJid: 'web:main',
        sessionId: 'sess-1',
      },
      {
        resolveConfig: () => ({
          mode: 'relay',
          relayUrl: 'https://relay.example.com/apns',
          relayToken: 'secret',
        }),
        listSubscriptions: listApnsPushSubscriptions,
        sendDirect: vi.fn(),
        sendRelay: async (sub, payload, cfg) =>
          sendApnsViaRelay(sub, payload, cfg, async (_url, init) => {
            const parsed = JSON.parse(String(init?.body)) as {
              device_token: string;
            };
            if (parsed.device_token === deadToken) {
              return new Response('Unregistered', { status: 410 });
            }
            return new Response('{"ok":true}', { status: 200 });
          }),
        deleteSubscription: (token) => void deleteApnsPushSubscription(token),
        markSuccess: vi.fn(),
      },
    );

    expect(summary).toEqual({ attempted: 2, delivered: 1, removed: 1 });
    expect(
      listApnsPushSubscriptions('u-carol-apns').map((r) => r.device_token),
    ).toEqual([liveToken]);
  });

  test('replaceUserSessions keeps current device APNs subscription and revokes other devices', () => {
    const userId = 'u-dave-apns-rot';
    const { sessionId: phoneSession } = makeUserAndCookie('dave_apns', userId);
    const now = new Date().toISOString();
    const ipadSession = generateSessionToken();
    db.createUserSession({
      id: ipadSession,
      user_id: userId,
      ip_address: '127.0.0.1',
      user_agent: 'HappyClaw-iPad/0.3',
      created_at: now,
      expires_at: sessionExpiresAt(),
      last_active_at: now,
    });

    const phoneToken = 'a'.repeat(64);
    const ipadToken = 'b'.repeat(64);
    upsertApnsPushSubscription({
      deviceToken: phoneToken,
      userId,
      sessionId: phoneSession,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });
    upsertApnsPushSubscription({
      deviceToken: ipadToken,
      userId,
      sessionId: ipadSession,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });

    const nextSessionId = generateSessionToken();
    db.replaceUserSessions(userId, phoneSession, {
      id: nextSessionId,
      user_id: userId,
      ip_address: '127.0.0.1',
      user_agent: 'HappyClaw-iOS/0.3',
      created_at: now,
      expires_at: sessionExpiresAt(),
      last_active_at: now,
    });

    const remaining = listApnsPushSubscriptions(userId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      device_token: phoneToken,
      session_id: nextSessionId,
    });

    // Ending the rotated session still removes its moved APNs subscription.
    db.deleteUserSession(nextSessionId);
    expect(listApnsPushSubscriptions(userId)).toEqual([]);
  });

  test('buildApnsJwt re-mints when system clock steps backward', () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const keyPem = privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    const cfg = { keyPem, keyId: 'KEY1234567', teamId: 'TEAM123456' };

    const first = buildApnsJwt(cfg, 1_700_000_000);
    const cached = buildApnsJwt(cfg, 1_700_000_100);
    expect(cached).toBe(first);

    const afterStepBack = buildApnsJwt(cfg, 1_699_999_900);
    expect(afterStepBack).not.toBe(first);
  });
});
