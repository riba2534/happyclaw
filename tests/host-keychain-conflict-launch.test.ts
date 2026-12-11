/**
 * A Keychain/provider OAuth conflict on a host launch cannot be fixed by a
 * retry: the next attempt reads the same state. The launch must end as a
 * deterministic configuration failure (no backoff retries) that tells the user
 * what to do, instead of five silent retries and "已达最大重试次数".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const SHARED_TMP =
  process.env.HAPPYCLAW_HOST_KEYCHAIN_CONFLICT_DIR ??
  (() => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'happyclaw-host-keychain-conflict-'),
    );
    process.env.HAPPYCLAW_HOST_KEYCHAIN_CONFLICT_DIR = dir;
    return dir;
  })();

const spawnedRunners = vi.hoisted(() => ({ count: 0 }));
const keychain = vi.hoisted(() => ({
  failure: 'conflict' as 'conflict' | 'other',
  reconciled: [] as Array<{ providerId: string; grantId?: string | null }>,
}));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  return {
    ...real,
    spawn: ((
      command: string,
      args?: readonly string[] | string,
      options?: object,
    ) => {
      if (
        Array.isArray(args) &&
        typeof args[0] === 'string' &&
        args[0].includes(`${path.sep}agent-runner${path.sep}dist${path.sep}`)
      ) {
        spawnedRunners.count += 1;
      }
      return real.spawn(command, args as string[], options);
    }) as typeof real.spawn,
  };
});

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const root = process.env.HAPPYCLAW_HOST_KEYCHAIN_CONFLICT_DIR!;
  return {
    ...real,
    DATA_DIR: path.join(root, 'data'),
    GROUPS_DIR: path.join(root, 'data', 'groups'),
    STORE_DIR: path.join(root, 'data', 'db'),
    CONTAINER_IMAGE: 'happyclaw-agent:test',
    TIMEZONE: 'UTC',
    MAIN_GROUP_FOLDER: 'main',
  };
});

vi.mock('../src/logger.js', () => ({
  logger: {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    isLevelEnabled: () => false,
  },
}));

vi.mock('../src/agent-capabilities.js', () => ({
  checkHostCapabilities: async () => ({
    available: [],
    missing: [],
    envVars: {},
    resolvedPaths: {},
  }),
  logCapabilityPreflight: () => {},
  resetHostCapabilitiesCache: () => {},
}));

// Never reaches the real Keychain: the store's own branches are covered by
// tests/macos-keychain-credentials.test.ts with a fake `security` runner.
vi.mock('../src/macos-keychain-credentials.js', async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import('../src/macos-keychain-credentials.js')
    >();
  return {
    ...real,
    removeClaudeKeychainOAuth: async () => {},
    syncClaudeKeychainOAuth: async (
      _configDir: string,
      options: { providerId: string; grantId?: string | null },
    ) => {
      keychain.reconciled.push({
        providerId: options.providerId,
        grantId: options.grantId,
      });
      throw keychain.failure === 'conflict'
        ? new real.MacosKeychainCredentialConflictError()
        : new real.MacosKeychainCredentialError(
            'Unable to read macOS Keychain item',
          );
    },
  };
});

const db = await import('../src/db.js');
const runtimeConfig = await import('../src/runtime-config.js');
const { KEYCHAIN_OAUTH_CONFLICT_NOTICE, runHostAgent } =
  await import('../src/container-runner.js');

const FOLDER = 'host-keychain-conflict';
const SESSION = 'session-1';
const DATA_DIR = path.join(SHARED_TMP, 'data');

beforeAll(() => {
  fs.mkdirSync(path.join(DATA_DIR, 'db'), { recursive: true });
  db.initDatabase();
});

afterAll(() => {
  try {
    db.closeDatabase();
  } catch {
    // test-only
  }
  fs.rmSync(SHARED_TMP, { recursive: true, force: true });
});

describe('host launch with a Keychain OAuth conflict', () => {
  const provider = () =>
    runtimeConfig.getProviders().find((p) => p.name === 'Official OAuth') ??
    runtimeConfig.createProvider({
      name: 'Official OAuth',
      type: 'official',
      enabled: true,
      claudeOAuthCredentials: {
        accessToken: 'conflict-access',
        refreshToken: 'conflict-refresh',
        expiresAt: Date.now() + 8 * 60 * 60_000,
        scopes: ['user:inference', 'user:profile'],
      },
    });

  async function launch(): Promise<Awaited<ReturnType<typeof runHostAgent>>> {
    db.setSessionModelSelection(FOLDER, SESSION, provider().id, 'test');
    const existsSync = fs.existsSync.bind(fs);
    const spy = vi.spyOn(fs, 'existsSync').mockImplementation((target) => {
      const value = String(target);
      if (
        value.includes(`${path.sep}agent-runner${path.sep}`) &&
        (value.endsWith(`${path.sep}package.json`) ||
          value.endsWith(`${path.sep}index.js`))
      ) {
        return true;
      }
      return existsSync(target);
    });
    try {
      return await runHostAgent(
        {
          name: 'Host Keychain conflict',
          folder: FOLDER,
          added_at: '2026-12-11T00:00:00.000Z',
          executionMode: 'host',
          is_home: false,
        },
        {
          prompt: 'hello',
          groupFolder: FOLDER,
          chatJid: `web:${FOLDER}#agent:${SESSION}`,
          agentId: SESSION,
        },
        () => {},
      );
    } finally {
      spy.mockRestore();
    }
  }

  test('ends as a configuration failure with a hint, without starting a runner', async () => {
    keychain.failure = 'conflict';
    keychain.reconciled.length = 0;
    const output = await launch();

    expect(output).toMatchObject({
      status: 'error',
      error: `agent_profile_unavailable: ${KEYCHAIN_OAUTH_CONFLICT_NOTICE}`,
    });
    expect(output.result).toContain(KEYCHAIN_OAUTH_CONFLICT_NOTICE);
    expect(KEYCHAIN_OAUTH_CONFLICT_NOTICE).toContain('重新登录');
    expect(JSON.stringify(output)).not.toContain('conflict-refresh');
    expect(spawnedRunners.count).toBe(0);
    // The reconcile is told which sign-in the launch credential is.
    expect(keychain.reconciled).toEqual([
      { providerId: provider().id, grantId: provider().claudeOAuthGrantId },
    ]);
    expect(provider().claudeOAuthGrantId).toMatch(/^[0-9a-f]{16}$/);
  });

  test('other Keychain failures keep their message and stay retryable', async () => {
    keychain.failure = 'other';
    keychain.reconciled.length = 0;
    const output = await launch();

    expect(output).toMatchObject({
      status: 'error',
      error: '无法安全同步 macOS Keychain OAuth 凭据，已阻止启动',
    });
    expect(output.error).not.toMatch(/^agent_profile_unavailable:/);
    expect(keychain.reconciled).toHaveLength(1);
    expect(spawnedRunners.count).toBe(0);
  });
});
