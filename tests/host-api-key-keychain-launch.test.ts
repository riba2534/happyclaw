/**
 * Host launches use the concrete Keychain reconciliation store with an
 * in-memory security runner. The child runner is an EventEmitter fake: this
 * test never starts Claude Code, agent-runner, or the real security command.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const HARNESS = vi.hoisted(() => ({
  root: '',
  keychain: new Map<string, string>(),
  removeCalls: [] as Array<unknown[]>,
  syncCalls: [] as Array<unknown[]>,
  spawns: [] as Array<{
    env: Record<string, string>;
    cwd: string;
    input: Record<string, unknown>;
  }>,
  oauthRefreshes: [] as Record<string, unknown>[],
  failReads: false,
  failWrites: false,
  harvestFailure: 'none' as 'none' | 'false' | 'throw',
  warnMock: vi.fn(),
  store: undefined as any,
}));

const ROOT = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-host-api-key-'));
  HARNESS.root = dir;
  return dir;
})();
const HOME = path.join(ROOT, 'home');
const DATA_DIR = path.join(ROOT, 'data');
const WORKSPACE = path.join(ROOT, 'workspace');
const HOST_CLAUDE_JSON = path.join(HOME, '.claude.json');
const GLOBAL_CLAUDE_FIXTURE =
  '{"host":"sentinel","oauthAccount":{"accountUuid":"global-account","emailAddress":"global@example.invalid"}}\n';

function decodeInteractiveToken(token: string): string {
  return token.startsWith('"') ? (JSON.parse(token) as string) : token;
}

function parseInteractiveWrite(stdin: string): {
  service: string;
  payload: string;
} {
  const tokens = stdin.trim().match(/"(?:\\.|[^"\\])*"|\S+/g) ?? [];
  const decoded = tokens.map(decodeInteractiveToken);
  return {
    service: decoded[decoded.indexOf('-s') + 1],
    payload: decoded[decoded.indexOf('-w') + 1],
  };
}

function securityRunner(request: {
  args: string[];
  stdin?: string;
}): Promise<{ stdout: string; stderr: string }> {
  if (request.args[0] === 'find-generic-password') {
    if (HARNESS.failReads) throw new Error('keychain read failed');
    const service = request.args[request.args.indexOf('-s') + 1];
    const value = HARNESS.keychain.get(service);
    if (value === undefined) {
      throw Object.assign(new Error('security item not found'), {
        exitCode: 44,
        stderr:
          'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
      });
    }
    return Promise.resolve({ stdout: value, stderr: '' });
  }
  if (request.args[0] === 'default-keychain') {
    return Promise.resolve({ stdout: '"login.keychain-db"\n', stderr: '' });
  }
  if (HARNESS.failWrites) throw new Error('keychain write failed');
  if (request.args[0] === '-i') {
    const { service, payload } = parseInteractiveWrite(request.stdin ?? '');
    HARNESS.keychain.set(service, payload);
  } else {
    const service = request.args[request.args.indexOf('-s') + 1];
    const payload = request.args[request.args.indexOf('-w') + 1];
    HARNESS.keychain.set(service, payload);
  }
  return Promise.resolve({ stdout: '', stderr: '' });
}

function fakeChild(options: { env?: NodeJS.ProcessEnv; cwd?: string }) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (signal?: NodeJS.Signals) => void;
    pid?: number;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = (signal = 'SIGTERM') => {
    child.signalCode = signal;
    child.exitCode = null;
    child.emit('close', null, signal);
  };
  const chunks: Buffer[] = [];
  child.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  child.stdin.on('finish', () => {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
      string,
      unknown
    >;
    const env = (options.env ?? {}) as Record<string, string>;
    HARNESS.spawns.push({
      env,
      cwd: options.cwd ?? '',
      input,
    });

    const refresh = env.ANTHROPIC_API_KEY
      ? undefined
      : HARNESS.oauthRefreshes.shift();
    if (refresh) {
      const configDir = env.CLAUDE_CONFIG_DIR ?? '';
      const service = `Claude Code-credentials-${crypto
        .createHash('sha256')
        .update(configDir)
        .digest('hex')
        .slice(0, 8)}`;
      HARNESS.keychain.set(
        service,
        JSON.stringify({ claudeAiOauth: refresh, mcpOAuth: { keep: true } }),
      );
    }

    setImmediate(() => {
      child.stdout.write(
        [
          '---HAPPYCLAW_OUTPUT_START---',
          JSON.stringify({ status: 'success', result: 'done' }),
          '---HAPPYCLAW_OUTPUT_END---',
          '',
        ].join('\n'),
      );
      child.stdout.end();
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
  });
  return child;
}

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  return {
    ...real,
    spawn: ((
      _command: string,
      args: readonly string[] | string,
      options: { env?: NodeJS.ProcessEnv; cwd?: string },
    ) => {
      if (
        Array.isArray(args) &&
        typeof args[0] === 'string' &&
        args[0].includes(`${path.sep}agent-runner${path.sep}`)
      ) {
        return fakeChild(options);
      }
      throw new Error(`unexpected child spawn: ${String(_command)}`);
    }) as typeof real.spawn,
  };
});

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR,
    GROUPS_DIR: path.join(DATA_DIR, 'groups'),
    STORE_DIR: path.join(DATA_DIR, 'db'),
    CONTAINER_IMAGE: 'happyclaw-agent:test',
    TIMEZONE: 'UTC',
    MAIN_GROUP_FOLDER: 'main',
  };
});

vi.mock('../src/logger.js', () => ({
  logger: {
    debug: () => {},
    info: () => {},
    warn: HARNESS.warnMock,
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

vi.mock('../src/macos-keychain-credentials.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../src/macos-keychain-credentials.js')
    >();
  const store = new actual.MacosKeychainCredentialStore(
    'darwin',
    () => 'test-user',
    securityRunner,
  );
  HARNESS.store = store;
  return {
    ...actual,
    syncClaudeKeychainOAuth: async (
      ...args: Parameters<typeof actual.syncClaudeKeychainOAuth>
    ) => {
      HARNESS.syncCalls.push(args);
      return store.reconcile(...args);
    },
    removeClaudeKeychainOAuth: async (
      ...args: Parameters<typeof actual.removeClaudeKeychainOAuth>
    ) => {
      HARNESS.removeCalls.push(args);
      const [configDir, providerId, previousOwner, options] = args;
      const wrappedPreviousOwner =
        previousOwner && HARNESS.harvestFailure !== 'none'
          ? {
              ...previousOwner,
              persistProviderRefresh: () => {
                if (HARNESS.harvestFailure === 'throw') {
                  throw new Error('simulated provider persistence failure');
                }
                return false;
              },
            }
          : previousOwner;
      return store.remove(configDir, providerId, wrappedPreviousOwner, options);
    },
  };
});

const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(HOME);
const realExistsSync = fs.existsSync.bind(fs);
const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((target) => {
  const value = String(target);
  if (
    value.includes(`${path.sep}agent-runner${path.sep}`) &&
    (value.endsWith(`${path.sep}package.json`) ||
      value.endsWith(`${path.sep}index.js`))
  ) {
    return true;
  }
  return realExistsSync(target);
});
const db = await import('../src/db.js');
const runtimeConfig = await import('../src/runtime-config.js');
const { runHostAgent } = await import('../src/container-runner.js');

const SESSION = 'session-1';

const OAUTH_A = {
  accessToken: 'sk-ant-oat01-host-a-1',
  refreshToken: 'sk-ant-ort01-host-a-1',
  expiresAt: 1_900_000_000_000,
  scopes: ['user:inference', 'user:profile'],
  subscriptionType: 'max',
};
const REFRESHED_A = {
  ...OAUTH_A,
  accessToken: 'sk-ant-oat01-host-a-2',
  refreshToken: 'sk-ant-ort01-host-a-2',
  expiresAt: OAUTH_A.expiresAt + 3_600_000,
};
const REFRESHED_A2 = {
  ...OAUTH_A,
  accessToken: 'sk-ant-oat01-host-a-3',
  refreshToken: 'sk-ant-ort01-host-a-3',
  expiresAt: OAUTH_A.expiresAt + 7_200_000,
};

function sessionDir(folder: string): string {
  return path.join(DATA_DIR, 'sessions', folder, 'agents', SESSION, '.claude');
}

function credentialsPath(folder: string): string {
  return path.join(sessionDir(folder), '.credentials.json');
}

function mainService(configDir: string): string {
  return `Claude Code-credentials-${crypto
    .createHash('sha256')
    .update(configDir)
    .digest('hex')
    .slice(0, 8)}`;
}

function ownershipService(configDir: string): string {
  return `${mainService(configDir)}.happyclaw-provider-owner`;
}

function keychainPayload(configDir: string): Record<string, unknown> {
  const service = mainService(configDir);
  const value = HARNESS.keychain.get(service);
  return value ? JSON.parse(value) : {};
}

async function launch(
  folder: string,
  providerId: string,
  extra: Record<string, unknown> = {},
): Promise<unknown> {
  db.setSessionModelSelection(folder, SESSION, providerId, 'test');
  const result = await runHostAgent(
    {
      name: folder,
      folder,
      added_at: '2026-12-11T00:00:00.000Z',
      executionMode: 'host',
      is_home: false,
    } as never,
    {
      prompt: 'hello',
      groupFolder: folder,
      chatJid: `web:${folder}#agent:${SESSION}`,
      agentId: SESSION,
      ...extra,
    } as never,
    () => {},
  );
  return result;
}

function resetHarness(): void {
  HARNESS.keychain.clear();
  HARNESS.removeCalls.length = 0;
  HARNESS.syncCalls.length = 0;
  HARNESS.spawns.length = 0;
  HARNESS.oauthRefreshes.length = 0;
  HARNESS.failReads = false;
  HARNESS.failWrites = false;
  HARNESS.harvestFailure = 'none';
  HARNESS.warnMock.mockClear();
  for (const provider of runtimeConfig.getProviders()) {
    runtimeConfig.deleteProvider(provider.id);
  }
  fs.rmSync(path.join(DATA_DIR, 'sessions'), { recursive: true, force: true });
  fs.rmSync(path.join(DATA_DIR, 'ipc'), { recursive: true, force: true });
  fs.rmSync(path.join(DATA_DIR, 'logs'), { recursive: true, force: true });
  fs.mkdirSync(WORKSPACE, { recursive: true });
  fs.writeFileSync(HOST_CLAUDE_JSON, GLOBAL_CLAUDE_FIXTURE);
}

beforeAll(() => {
  fs.mkdirSync(path.join(DATA_DIR, 'db'), { recursive: true });
  fs.mkdirSync(WORKSPACE, { recursive: true });
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(HOST_CLAUDE_JSON, GLOBAL_CLAUDE_FIXTURE);
  db.initDatabase();
});

beforeEach(() => {
  resetHarness();
});

afterAll(() => {
  existsSpy.mockRestore();
  homeSpy.mockRestore();
  try {
    db.closeDatabase();
  } catch {
    // test-only
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('official API-key host Keychain cleanup', () => {
  test('switches OAuth to API key and back twice while harvesting CLI refreshes', async () => {
    const folder = 'host-api-key-sequence';
    const oauth = runtimeConfig.createProvider({
      name: 'Official OAuth',
      type: 'official',
      enabled: true,
      claudeOAuthCredentials: OAUTH_A,
    });
    const apiKey = runtimeConfig.createProvider({
      name: 'Official API key',
      type: 'official',
      enabled: true,
      anthropicApiKey: 'sk-ant-api03-host-key',
    });

    HARNESS.oauthRefreshes.push(REFRESHED_A, REFRESHED_A2);
    const first = await launch(folder, oauth.id);
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'success' });
    const configDir = fs.realpathSync(sessionDir(folder));
    expect(
      JSON.parse(fs.readFileSync(credentialsPath(folder), 'utf8'))
        .claudeAiOauth,
    ).toEqual(OAUTH_A);
    expect(HARNESS.spawns[0].env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(
      JSON.parse(HARNESS.keychain.get(ownershipService(configDir))!),
    ).toMatchObject({
      providerId: oauth.id,
      credentialFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    expect(await launch(folder, apiKey.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.spawns[1].env.ANTHROPIC_API_KEY).toBe(
      'sk-ant-api03-host-key',
    );
    expect(HARNESS.spawns[1].env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(fs.existsSync(credentialsPath(folder))).toBe(false);
    expect(keychainPayload(configDir).claudeAiOauth).toBeUndefined();
    expect(
      JSON.parse(HARNESS.keychain.get(ownershipService(configDir))!),
    ).toEqual({
      version: 1,
      providerId: apiKey.id,
      credentialFingerprint: null,
    });
    expect(
      runtimeConfig.getProviderById(oauth.id)?.claudeOAuthCredentials,
    ).toEqual(REFRESHED_A);
    expect(fs.readFileSync(HOST_CLAUDE_JSON, 'utf8')).toBe(
      GLOBAL_CLAUDE_FIXTURE,
    );
    const sessionClaudeJson = JSON.parse(
      fs.readFileSync(path.join(sessionDir(folder), '.claude.json'), 'utf8'),
    );
    expect(sessionClaudeJson).toMatchObject({ host: 'sentinel' });
    expect(sessionClaudeJson.oauthAccount).toBeUndefined();

    expect(await launch(folder, oauth.id)).toMatchObject({ status: 'success' });
    expect(
      JSON.parse(fs.readFileSync(credentialsPath(folder), 'utf8'))
        .claudeAiOauth,
    ).toEqual(REFRESHED_A);
    expect(await launch(folder, apiKey.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.spawns[3].env.ANTHROPIC_API_KEY).toBe(
      'sk-ant-api03-host-key',
    );
    expect(keychainPayload(configDir).claudeAiOauth).toBeUndefined();
    expect(
      JSON.parse(HARNESS.keychain.get(ownershipService(configDir))!),
    ).toEqual({
      version: 1,
      providerId: apiKey.id,
      credentialFingerprint: null,
    });
    expect(
      runtimeConfig.getProviderById(oauth.id)?.claudeOAuthCredentials,
    ).toEqual(REFRESHED_A2);

    expect(await launch(folder, oauth.id)).toMatchObject({ status: 'success' });
    expect(
      JSON.parse(fs.readFileSync(credentialsPath(folder), 'utf8'))
        .claudeAiOauth,
    ).toEqual(REFRESHED_A2);
    expect(
      JSON.parse(HARNESS.keychain.get(ownershipService(configDir))!),
    ).toMatchObject({
      providerId: oauth.id,
      credentialFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(HARNESS.removeCalls).toHaveLength(2);
    expect(HARNESS.removeCalls[0][3]).toEqual({
      preserveOnHarvestFailure: true,
    });
    expect(HARNESS.removeCalls[1][3]).toEqual({
      preserveOnHarvestFailure: true,
    });
  });

  test('preserves a same-generation conflict during API-key handoff until a new login', async () => {
    const folder = 'host-api-key-same-generation-conflict';
    const oauth = runtimeConfig.createProvider({
      name: 'Same-generation OAuth',
      type: 'official',
      enabled: true,
      claudeOAuthCredentials: OAUTH_A,
    });
    const apiKey = runtimeConfig.createProvider({
      name: 'Same-generation API key',
      type: 'official',
      enabled: true,
      anthropicApiKey: 'sk-ant-api03-same-generation',
    });

    expect(await launch(folder, oauth.id)).toMatchObject({ status: 'success' });
    const configDir = fs.realpathSync(sessionDir(folder));
    const service = mainService(configDir);
    const owner = ownershipService(configDir);
    const firstGrant = runtimeConfig.getProviderById(
      oauth.id,
    )?.claudeOAuthGrantId;
    const renewed = {
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-host-same-generation-renewal',
      refreshToken: 'sk-ant-ort01-host-same-generation-renewal',
      expiresAt: OAUTH_A.expiresAt + 7_200_000,
    };
    HARNESS.keychain.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED_A, mcpOAuth: { keep: true } }),
    );
    expect(
      runtimeConfig.updateProviderOAuthCredentialsIfCurrent(
        oauth.id,
        OAUTH_A,
        renewed,
      ),
    ).toBe(true);
    expect(runtimeConfig.getProviderById(oauth.id)?.claudeOAuthGrantId).toBe(
      firstGrant,
    );
    const ownerBefore = HARNESS.keychain.get(owner)!;

    expect(await launch(folder, apiKey.id)).toMatchObject({
      status: 'success',
    });
    expect(JSON.parse(HARNESS.keychain.get(service)!)).toEqual({
      claudeAiOauth: REFRESHED_A,
      mcpOAuth: { keep: true },
    });
    expect(HARNESS.keychain.get(owner)).toBe(ownerBefore);

    const spawnedBeforeConflict = HARNESS.spawns.length;
    const conflict = await launch(folder, oauth.id);
    expect(conflict).toMatchObject({
      status: 'error',
      error: expect.stringContaining('agent_profile_unavailable:'),
    });
    expect(HARNESS.spawns).toHaveLength(spawnedBeforeConflict);
    expect(JSON.parse(HARNESS.keychain.get(service)!)).toEqual({
      claudeAiOauth: REFRESHED_A,
      mcpOAuth: { keep: true },
    });

    const relogin = {
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-host-relogin',
      refreshToken: 'sk-ant-ort01-host-relogin',
      expiresAt: OAUTH_A.expiresAt,
    };
    const updated = runtimeConfig.updateProviderSecrets(oauth.id, {
      claudeOAuthCredentials: relogin,
    });
    expect(updated.claudeOAuthGrantId).toMatch(/^[0-9a-f]{16}$/);
    expect(updated.claudeOAuthGrantId).not.toBe(firstGrant);

    expect(await launch(folder, apiKey.id)).toMatchObject({
      status: 'success',
    });
    expect(JSON.parse(HARNESS.keychain.get(service)!)).toEqual({
      mcpOAuth: { keep: true },
    });
    expect(JSON.parse(HARNESS.keychain.get(owner)!)).toEqual({
      version: 1,
      providerId: apiKey.id,
      credentialFingerprint: null,
    });
  });

  test('preserves an unmapped OAuth owner but still starts the API-key child', async () => {
    const folder = 'host-api-key-harvest-failure';
    const oauth = runtimeConfig.createProvider({
      name: 'Unmapped OAuth',
      type: 'official',
      enabled: true,
      claudeOAuthCredentials: OAUTH_A,
    });
    const apiKey = runtimeConfig.createProvider({
      name: 'API key after missing owner',
      type: 'official',
      enabled: true,
      anthropicApiKey: 'sk-ant-api03-missing-owner',
    });
    expect(await launch(folder, oauth.id)).toMatchObject({ status: 'success' });
    const configDir = fs.realpathSync(sessionDir(folder));
    const service = mainService(configDir);
    HARNESS.keychain.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED_A, mcpOAuth: { keep: true } }),
    );
    runtimeConfig.deleteProvider(oauth.id);

    expect(await launch(folder, apiKey.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.spawns.at(-1)?.env.ANTHROPIC_API_KEY).toBe(
      'sk-ant-api03-missing-owner',
    );
    expect(JSON.parse(HARNESS.keychain.get(service)!)).toMatchObject({
      claudeAiOauth: REFRESHED_A,
      mcpOAuth: { keep: true },
    });
  });

  test.each(['false', 'throw'] as const)(
    'continues an API-key spawn when previous-owner persistence %s',
    async (failure) => {
      const folder = `host-api-key-harvest-${failure}`;
      const oauth = runtimeConfig.createProvider({
        name: `Harvest ${failure} OAuth`,
        type: 'official',
        enabled: true,
        claudeOAuthCredentials: OAUTH_A,
      });
      const apiKey = runtimeConfig.createProvider({
        name: `Harvest ${failure} API key`,
        type: 'official',
        enabled: true,
        anthropicApiKey: `sk-ant-api03-harvest-${failure}`,
      });
      expect(await launch(folder, oauth.id)).toMatchObject({
        status: 'success',
      });
      const configDir = fs.realpathSync(sessionDir(folder));
      const service = mainService(configDir);
      const owner = ownershipService(configDir);
      HARNESS.keychain.set(
        service,
        JSON.stringify({
          claudeAiOauth: REFRESHED_A,
          mcpOAuth: { keep: true },
        }),
      );
      const credentialBefore = HARNESS.keychain.get(service)!;
      const ownerBefore = HARNESS.keychain.get(owner)!;
      HARNESS.harvestFailure = failure;
      HARNESS.warnMock.mockClear();

      const result = await launch(folder, apiKey.id);
      expect(result).toMatchObject({ status: 'success' });
      expect(HARNESS.spawns.at(-1)?.env.ANTHROPIC_API_KEY).toBe(
        `sk-ant-api03-harvest-${failure}`,
      );
      expect(HARNESS.keychain.get(service)).toBe(credentialBefore);
      expect(HARNESS.keychain.get(owner)).toBe(ownerBefore);
      expect(HARNESS.warnMock).toHaveBeenCalledTimes(1);
      const warned = JSON.stringify(HARNESS.warnMock.mock.calls);
      for (const token of [
        OAUTH_A.accessToken,
        OAUTH_A.refreshToken,
        REFRESHED_A.accessToken,
        REFRESHED_A.refreshToken,
      ]) {
        expect(warned).not.toContain(token);
      }
    },
  );

  test.each(['read', 'write'] as const)(
    'starts on the API key after a Keychain cleanup %s failure and keeps the sign-in',
    async (failure) => {
      const folder = `host-api-key-cleanup-${failure}-error`;
      const oauth = runtimeConfig.createProvider({
        name: 'OAuth before cleanup error',
        type: 'official',
        enabled: true,
        claudeOAuthCredentials: OAUTH_A,
      });
      const apiKey = runtimeConfig.createProvider({
        name: 'API key cleanup error',
        type: 'official',
        enabled: true,
        anthropicApiKey: 'sk-ant-api03-cleanup-error',
      });
      expect(await launch(folder, oauth.id)).toMatchObject({
        status: 'success',
      });
      const configDir = fs.realpathSync(sessionDir(folder));
      const service = mainService(configDir);
      HARNESS.keychain.set(
        service,
        JSON.stringify({
          claudeAiOauth: REFRESHED_A,
          mcpOAuth: { keep: true },
        }),
      );
      HARNESS.failReads = failure === 'read';
      HARNESS.failWrites = failure === 'write';
      HARNESS.warnMock.mockClear();

      expect(await launch(folder, apiKey.id)).toMatchObject({
        status: 'success',
      });
      expect(HARNESS.spawns.at(-1)?.env.ANTHROPIC_API_KEY).toBe(
        'sk-ant-api03-cleanup-error',
      );
      expect(HARNESS.warnMock).toHaveBeenCalledWith(
        expect.objectContaining({ folder }),
        'Failed to clean up macOS Keychain OAuth; starting on the official API key anyway',
      );
      expect(JSON.stringify(HARNESS.warnMock.mock.calls)).not.toMatch(
        /sk-ant-o[ar]t01/,
      );
      expect(JSON.parse(HARNESS.keychain.get(service)!)).toMatchObject({
        claudeAiOauth: REFRESHED_A,
      });

      // Once the Keychain works again, the refresh Claude Code made is still
      // there for the OAuth connection.
      HARNESS.failReads = false;
      HARNESS.failWrites = false;
      expect(await launch(folder, oauth.id)).toMatchObject({
        status: 'success',
      });
      expect(
        JSON.parse(fs.readFileSync(credentialsPath(folder), 'utf8'))
          .claudeAiOauth,
      ).toEqual(REFRESHED_A);
      expect(
        runtimeConfig.providerToConfig(runtimeConfig.getProviderById(oauth.id)!)
          .claudeOAuthCredentials,
      ).toMatchObject({ refreshToken: REFRESHED_A.refreshToken });
    },
  );

  test('an API-key session that never held OAuth stores nothing in the Keychain', async () => {
    const folder = 'host-api-key-never-oauth';
    const apiKey = runtimeConfig.createProvider({
      name: 'API key only',
      type: 'official',
      enabled: true,
      anthropicApiKey: 'sk-ant-api03-only',
    });
    HARNESS.failWrites = true;
    expect(await launch(folder, apiKey.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.removeCalls).toHaveLength(1);
    expect(HARNESS.keychain.size).toBe(0);
    // No write was even tried, so there is nothing to warn about.
    expect(HARNESS.warnMock).not.toHaveBeenCalled();
  });

  test('a custom endpoint is still blocked by a Keychain cleanup failure', async () => {
    const folder = 'host-api-key-custom-endpoint-blocked';
    const custom = runtimeConfig.createProvider({
      name: 'Custom endpoint blocked',
      type: 'third_party',
      enabled: true,
      anthropicBaseUrl: 'https://gateway.example.test',
      anthropicAuthToken: 'gateway-token',
      anthropicModel: 'gateway-model',
    });
    HARNESS.failReads = true;
    expect(await launch(folder, custom.id)).toMatchObject({
      status: 'error',
      result:
        '宿主机模式启动失败：无法清理 macOS Keychain OAuth 凭据，已阻止启动',
      error: '无法清理 macOS Keychain OAuth 凭据，已阻止启动',
    });
    expect(HARNESS.spawns).toHaveLength(0);
  });

  test('does not clear Keychain for OAuth, setup-token, or no-credential launches', async () => {
    const oauthFolder = 'host-api-key-non-api-oauth';
    const oauth = runtimeConfig.createProvider({
      name: 'OAuth stays OAuth',
      type: 'official',
      enabled: true,
      claudeOAuthCredentials: OAUTH_A,
    });
    expect(await launch(oauthFolder, oauth.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.removeCalls).toHaveLength(0);

    const setupFolder = 'host-api-key-setup-token';
    const setup = runtimeConfig.createProvider({
      name: 'Setup token',
      type: 'official',
      enabled: true,
      claudeCodeOauthToken: 'sk-ant-sid01-setup-token',
    });
    expect(await launch(setupFolder, setup.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.removeCalls).toHaveLength(0);
    expect(HARNESS.spawns.at(-1)?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(
      'sk-ant-sid01-setup-token',
    );

    const emptyFolder = 'host-api-key-no-credentials';
    const empty = runtimeConfig.createProvider({
      name: 'No credentials',
      type: 'official',
      enabled: true,
    });
    const before = HARNESS.spawns.length;
    await expect(launch(emptyFolder, empty.id)).rejects.toThrow(
      '还没有为主 HappyClaw 选择模型',
    );
    expect(HARNESS.removeCalls).toHaveLength(0);
    expect(HARNESS.spawns).toHaveLength(before);
  });

  test('uses final API-key env mapping to distinguish Bearer-only from x-api-key auth', async () => {
    const bearerFolder = 'host-api-key-bearer-only';
    const bearer = runtimeConfig.createProvider({
      name: 'Official Bearer-only token',
      type: 'official',
      enabled: true,
      anthropicAuthToken: 'Bearer official-bearer-token',
    });
    expect(await launch(bearerFolder, bearer.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.spawns.at(-1)?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(HARNESS.spawns.at(-1)?.env.ANTHROPIC_AUTH_TOKEN).toBe(
      'official-bearer-token',
    );
    expect(HARNESS.removeCalls).toHaveLength(0);

    const apiKeyFolder = 'host-api-key-legacy-x-api-key';
    const legacyApiKey = runtimeConfig.createProvider({
      name: 'Legacy x-api-key',
      type: 'official',
      enabled: true,
      anthropicAuthToken: 'legacy-x-api-key-token',
      anthropicAuthMode: 'x-api-key',
    });
    expect(await launch(apiKeyFolder, legacyApiKey.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.spawns.at(-1)?.env.ANTHROPIC_API_KEY).toBe(
      'legacy-x-api-key-token',
    );
    expect(HARNESS.spawns.at(-1)?.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(HARNESS.removeCalls).toHaveLength(1);
    expect(HARNESS.removeCalls[0][3]).toEqual({
      preserveOnHarvestFailure: true,
    });
  });

  test('keeps the existing strict custom-endpoint cleanup path', async () => {
    const folder = 'host-api-key-custom-endpoint';
    const oauth = runtimeConfig.createProvider({
      name: 'OAuth before custom endpoint',
      type: 'official',
      enabled: true,
      claudeOAuthCredentials: OAUTH_A,
    });
    const custom = runtimeConfig.createProvider({
      name: 'Custom endpoint',
      type: 'third_party',
      enabled: true,
      anthropicBaseUrl: 'https://gateway.example.test',
      anthropicAuthToken: 'gateway-token',
      anthropicModel: 'gateway-model',
    });
    expect(await launch(folder, oauth.id)).toMatchObject({ status: 'success' });
    const configDir = fs.realpathSync(sessionDir(folder));
    const service = mainService(configDir);
    HARNESS.keychain.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED_A, mcpOAuth: { keep: true } }),
    );

    expect(await launch(folder, custom.id)).toMatchObject({
      status: 'success',
    });
    expect(HARNESS.removeCalls.at(-1)?.[3]).toBeUndefined();
    expect(JSON.parse(HARNESS.keychain.get(service)!)).toEqual({
      mcpOAuth: { keep: true },
    });
  });
});
