import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-escalation-route-'));
vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: process.env.CHANNEL_TEST_USER || 'owner-a',
      username: 'test',
      role: 'member',
      permissions: [],
    });
    return next();
  },
}));

const db = await import('../src/db.js');
const routeModule = await import('../src/routes/channel-accounts.js');
const channelSecrets = await import('../src/channel-account-secrets.js');
const escalation = await import('../src/escalation-config.js');
const routes = routeModule.default;
routeModule.injectChannelAccountDeps({
  reloadChannelAccount: vi.fn(async () => true),
  disconnectChannelAccount: vi.fn(async () => undefined),
  testChannelAccount: async () => ({ success: true }),
});

const SECRET = 'route-secret-0123456789abcdef';

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  db.initDatabase();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.CHANNEL_TEST_USER;
});

async function create(provider: 'feishu' | 'telegram') {
  const response = await routes.request('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider,
      name: `${provider} ${Math.random().toString(36).slice(2)}`,
      enabled: false,
      credentials:
        provider === 'feishu'
          ? { appId: 'cli_test', appSecret: 'feishu-app-secret' }
          : { botToken: '123456:test-secret-token' },
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as any).account;
}

function put(id: string, body: unknown) {
  return routes.request(`/${id}/escalation`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function storedSecret(account: { id: string }) {
  const row = db.getChannelAccountForUser(account.id, 'owner-a')!;
  return channelSecrets.loadChannelAccountSecret(row.secret_ref)!;
}

describe('PUT /:id/escalation', () => {
  test('saves the settings, hides the secret and keeps the credentials', async () => {
    process.env.CHANNEL_TEST_USER = 'owner-a';
    const account = await create('feishu');
    const response = await put(account.id, {
      enabled: true,
      chatIds: ['oc_a', 'oc_b'],
      buttonLabel: '找人',
      endpoint: 'https://example.com/hook',
      secret: SECRET,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.escalation).toEqual({
      enabled: true,
      chatIds: ['oc_a', 'oc_b'],
      buttonLabel: '找人',
      endpoint: 'https://example.com/hook',
      secretConfigured: true,
    });
    expect(JSON.stringify(body)).not.toContain(SECRET);

    const secret = storedSecret(account);
    expect(secret.appId).toBe('cli_test');
    expect(
      escalation.parseStoredEscalation(
        secret[escalation.ESCALATION_SECRET_KEY],
      ),
    ).toMatchObject({ secret: SECRET, chatIds: ['oc_a', 'oc_b'] });

    const list = (await (await routes.request('/')).json()) as any;
    const listed = list.accounts.find((a: any) => a.id === account.id);
    expect(listed.options.escalation).toMatchObject({
      enabled: true,
      secretConfigured: true,
    });
    expect(JSON.stringify(list)).not.toContain(SECRET);
    const single = await routes.request(`/${account.id}`);
    expect(JSON.stringify(await single.json())).not.toContain(SECRET);
  });

  test('a later save without a secret keeps the stored one', async () => {
    process.env.CHANNEL_TEST_USER = 'owner-a';
    const account = await create('feishu');
    await put(account.id, {
      enabled: true,
      chatIds: ['oc_a'],
      endpoint: 'https://example.com/hook',
      secret: SECRET,
    });
    const response = await put(account.id, { chatIds: ['oc_a', 'oc_c'] });
    expect(response.status).toBe(200);
    expect(
      escalation.parseStoredEscalation(
        storedSecret(account)[escalation.ESCALATION_SECRET_KEY],
      ),
    ).toMatchObject({ secret: SECRET, chatIds: ['oc_a', 'oc_c'] });
  });

  test('a credentials PATCH keeps the settings, and cannot write them', async () => {
    process.env.CHANNEL_TEST_USER = 'owner-a';
    const account = await create('feishu');
    await put(account.id, {
      enabled: true,
      chatIds: ['oc_a'],
      endpoint: 'https://example.com/hook',
      secret: SECRET,
    });
    const patch = (credentials: Record<string, string>) =>
      routes.request(`/${account.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credentials }),
      });
    expect((await patch({ appSecret: 'rotated' })).status).toBe(200);
    expect(
      escalation.parseStoredEscalation(
        storedSecret(account)[escalation.ESCALATION_SECRET_KEY],
      )?.secret,
    ).toBe(SECRET);

    const forged = await patch({
      escalation: JSON.stringify({
        enabled: true,
        chatIds: ['oc_evil'],
        endpoint: 'https://attacker.example.com/',
        secret: 'x'.repeat(32),
      }),
    });
    expect(forged.status).toBe(400);
    expect(
      escalation.parseStoredEscalation(
        storedSecret(account)[escalation.ESCALATION_SECRET_KEY],
      )?.endpoint,
    ).toBe('https://example.com/hook');
  });

  test.each([
    [{ endpoint: 'http://example.com/hook' }],
    [{ chatIds: ['not-a-chat'] }],
    [{ secret: 'short' }],
    [{ enabled: true }],
    [{ buttonLabel: 'x'.repeat(21) }],
  ])('refuses %j and stores nothing', async (body) => {
    process.env.CHANNEL_TEST_USER = 'owner-a';
    const account = await create('feishu');
    const response = await put(account.id, body);
    expect(response.status).toBe(400);
    expect(
      storedSecret(account)[escalation.ESCALATION_SECRET_KEY],
    ).toBeUndefined();
  });

  test('is limited to Feishu accounts and to the owner', async () => {
    process.env.CHANNEL_TEST_USER = 'owner-a';
    const telegram = await create('telegram');
    expect((await put(telegram.id, { chatIds: ['oc_a'] })).status).toBe(400);

    const feishu = await create('feishu');
    process.env.CHANNEL_TEST_USER = 'owner-b';
    expect((await put(feishu.id, { chatIds: ['oc_a'] })).status).toBe(404);
    process.env.CHANNEL_TEST_USER = 'owner-a';
    expect((await put('missing', { chatIds: ['oc_a'] })).status).toBe(404);
  });
});
