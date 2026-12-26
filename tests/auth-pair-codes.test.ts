import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmpDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-qr-pairing-'),
);

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmpDataDir,
    GROUPS_DIR: path.join(tmpDataDir, 'groups'),
    STORE_DIR: path.join(tmpDataDir, 'db'),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

describe('QR pairing codes (/api/auth/pair-codes)', () => {
  let dbMod: typeof import('../src/db.js');
  let authMod: typeof import('../src/auth.js');
  let authRoutes: typeof import('../src/routes/auth.js').default;
  let pairMod: typeof import('../src/auth-pair-codes.js');
  let adminCookie: string;

  beforeAll(async () => {
    fs.mkdirSync(path.join(tmpDataDir, 'db'), { recursive: true });
    fs.mkdirSync(path.join(tmpDataDir, 'groups'), { recursive: true });
    dbMod = await import('../src/db.js');
    dbMod.initDatabase();
    authMod = await import('../src/auth.js');
    pairMod = await import('../src/auth-pair-codes.js');
    authRoutes = (await import('../src/routes/auth.js')).default;

    const now = new Date().toISOString();
    dbMod.createUser({
      id: 'u-qr-admin',
      username: 'qradmin',
      password_hash: await authMod.hashPassword('Password123!'),
      display_name: 'QR Admin',
      role: 'admin',
      status: 'active',
      permissions: [],
      created_at: now,
      updated_at: now,
    });
    const sessionId = authMod.generateSessionToken();
    dbMod.createUserSession({
      id: sessionId,
      user_id: 'u-qr-admin',
      ip_address: '127.0.0.1',
      user_agent: 'Vitest',
      created_at: now,
      expires_at: authMod.sessionExpiresAt(),
      last_active_at: now,
    });
    adminCookie = `happyclaw_session=${authMod.signSessionToken(sessionId)}`;
  });

  beforeEach(() => {
    pairMod.resetPairingCodesForTest();
  });

  afterAll(() => {
    try {
      dbMod.closeDatabase();
    } catch {
      /* ignore */
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  test('issues a 120s single-use QR pairing code, redeems into a signed Bearer token, and rejects replay', async () => {
    const issueRes = await authRoutes.request('/pair-codes', {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        Origin: 'https://claw.example.com',
      },
    });
    expect(issueRes.status).toBe(200);
    const issued = (await issueRes.json()) as {
      code: string;
      pair_url: string;
      qr_data_url: string;
      ttl_seconds: number;
    };
    expect(issued.code.length).toBeGreaterThanOrEqual(24);
    expect(issued.pair_url).toBe(
      `happyclaw://pair?server=https%3A%2F%2Fclaw.example.com&code=${encodeURIComponent(issued.code)}`,
    );
    expect(issued.qr_data_url.startsWith('data:image/png;base64,')).toBe(true);
    expect(issued.ttl_seconds).toBe(120);

    const redeemRes = await authRoutes.request('/pair-codes/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: issued.code,
        device_name: 'iPhone 18 Pro',
      }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as {
      success: boolean;
      session_token: string;
      user: { username: string };
    };
    expect(redeemed.success).toBe(true);
    expect(redeemed.user.username).toBe('qradmin');
    expect(authMod.verifySessionToken(redeemed.session_token)).toBeTruthy();

    // Replay must fail immediately (single-use).
    const replayRes = await authRoutes.request('/pair-codes/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: issued.code }),
    });
    expect(replayRes.status).toBe(400);
    const replayBody = (await replayRes.json()) as { code?: string };
    expect(replayBody.code).toBe('PAIR_CODE_INVALID');
  });

  test('rejects expired pairing codes', async () => {
    const issued = await pairMod.issuePairingCode(
      'u-qr-admin',
      'qradmin',
      'https://claw.example.com',
      1_000_000,
    );
    const expired = pairMod.redeemPairingCode(
      issued.code,
      1_000_000 + pairMod.PAIR_CODE_TTL_MS + 1,
    );
    expect(expired).toEqual({ ok: false, reason: 'expired' });
  });
});
