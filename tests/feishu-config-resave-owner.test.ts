import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-resave-owner-'));
vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
  };
});

const loggerWarn = vi.fn();
vi.mock('../src/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: loggerWarn,
    error: vi.fn(),
  },
}));

const db = await import('../src/db.js');
const migration = await import('../src/channel-account-migration.js');
const secrets = await import('../src/channel-account-secrets.js');

type Secret = Record<string, string | undefined>;

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  db.initDatabase();
});

beforeEach(() => {
  loggerWarn.mockClear();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Seed a legacy default Feishu account whose first DM already claimed it. */
function seedClaimedAccount(adminId: string, appId = 'cli_app') {
  const account = migration.ensureLegacyDefaultChannelAccount({
    ownerUserId: adminId,
    provider: 'feishu',
    name: '默认飞书',
    enabled: true,
    secret: { appId, appSecret: 'old-secret' },
  });
  // What onP2pSender persists after the first valid DM.
  secrets.saveChannelAccountSecret(account.secret_ref, {
    ...secrets.loadChannelAccountSecret(account.secret_ref),
    ownerOpenId: 'ou_owner',
  });
  return account;
}

function storedSecret(accountId: string): Secret | null {
  const account = db.getChannelAccount(accountId);
  if (!account) throw new Error(`missing account ${accountId}`);
  return secrets.loadChannelAccountSecret(account.secret_ref);
}

describe('syncDefaultChannelAccountCredentials preserves Feishu ownerOpenId on same appId', () => {
  test('same-appId re-save keeps ownerOpenId (including trimmed match)', () => {
    const account = seedClaimedAccount('admin-same', 'cli_app');
    const saved = migration.syncDefaultChannelAccountCredentials({
      ownerUserId: 'admin-same',
      provider: 'feishu',
      name: '默认飞书',
      enabled: true,
      secret: { appId: ' cli_app ', appSecret: 'rotated-secret' },
    });
    expect(saved.id).toBe(account.id);
    expect(saved.enabled).toBe(true);
    expect(storedSecret(account.id)).toEqual({
      appId: ' cli_app ',
      appSecret: 'rotated-secret',
      ownerOpenId: 'ou_owner',
    });
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  test('enabled:false keeps ownerOpenId', () => {
    const account = seedClaimedAccount('admin-disable');
    const saved = migration.syncDefaultChannelAccountCredentials({
      ownerUserId: 'admin-disable',
      provider: 'feishu',
      name: '默认飞书',
      enabled: false,
      secret: { appId: 'cli_app', appSecret: 'old-secret' },
    });
    expect(saved.id).toBe(account.id);
    expect(saved.enabled).toBe(false);
    expect(storedSecret(account.id)).toEqual({
      appId: 'cli_app',
      appSecret: 'old-secret',
      ownerOpenId: 'ou_owner',
    });
  });

  test('a different appId drops ownerOpenId (open_id is per app)', () => {
    const account = seedClaimedAccount('admin-new-app');
    migration.syncDefaultChannelAccountCredentials({
      ownerUserId: 'admin-new-app',
      provider: 'feishu',
      name: '默认飞书',
      enabled: true,
      secret: { appId: 'cli_other', appSecret: 'other-secret' },
    });
    expect(storedSecret(account.id)).toEqual({
      appId: 'cli_other',
      appSecret: 'other-secret',
    });
  });

  test('blank appId never matches another blank appId to carry ownerOpenId', () => {
    const account = seedClaimedAccount('admin-blank-app', '   ');
    migration.syncDefaultChannelAccountCredentials({
      ownerUserId: 'admin-blank-app',
      provider: 'feishu',
      name: '默认飞书',
      enabled: true,
      secret: { appId: '  ', appSecret: 'new-secret' },
    });
    expect(storedSecret(account.id)).toEqual({
      appId: '  ',
      appSecret: 'new-secret',
    });
  });

  test('explicit incoming ownerOpenId replaces the previously learned ownerOpenId', () => {
    const account = seedClaimedAccount('admin-explicit-owner');
    migration.syncDefaultChannelAccountCredentials({
      ownerUserId: 'admin-explicit-owner',
      provider: 'feishu',
      name: '默认飞书',
      enabled: true,
      secret: {
        appId: 'cli_app',
        appSecret: 'new-secret',
        ownerOpenId: 'ou_new_owner',
      },
    });
    expect(storedSecret(account.id)).toEqual({
      appId: 'cli_app',
      appSecret: 'new-secret',
      ownerOpenId: 'ou_new_owner',
    });
  });

  test('corrupt existing secret file is warned and overwritten cleanly', () => {
    const account = seedClaimedAccount('admin-corrupt');
    const secretFile = path.join(
      tmp,
      'config',
      'channel-accounts',
      `${account.secret_ref.slice('channel-account:'.length)}.json`,
    );
    fs.writeFileSync(secretFile, '{not valid json', 'utf8');

    const saved = migration.syncDefaultChannelAccountCredentials({
      ownerUserId: 'admin-corrupt',
      provider: 'feishu',
      name: '默认飞书',
      enabled: true,
      secret: { appId: 'cli_app', appSecret: 'recovered-secret' },
    });
    expect(saved.id).toBe(account.id);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(storedSecret(account.id)).toEqual({
      appId: 'cli_app',
      appSecret: 'recovered-secret',
    });
  });

  test('no prior account creates legacy default with new secret unchanged', () => {
    const secret = { appId: 'cli_fresh', appSecret: 'fresh-secret' };
    const saved = migration.syncDefaultChannelAccountCredentials({
      ownerUserId: 'admin-fresh',
      provider: 'feishu',
      name: '默认飞书',
      enabled: true,
      secret,
    });
    expect(saved).toMatchObject({
      provider: 'feishu',
      is_legacy_default: true,
      enabled: true,
    });
    expect(storedSecret(saved.id)).toEqual(secret);
  });
});
