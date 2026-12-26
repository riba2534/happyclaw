/**
 * A host refresh while a runner is mid-query must not end that runner's turn.
 *
 * Everything external is fake: the OAuth grant (FakeClaudeOAuthServer, which
 * retires the previous access token the moment it rotates, as observed in
 * production), the macOS Keychain (`security`), and Claude Code's handling of
 * a refused token (FakeClaudeCode, reduced from Claude Code 2.1.328).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

import type {
  KeychainClaudeAiOauth,
  MacosKeychainCredentialStore,
  SecurityCommandRunner,
} from '../src/macos-keychain-credentials.js';

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-oauth-live-handoff-'),
);

const { log, keychainStore } = vi.hoisted(() => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  keychainStore: { current: null as MacosKeychainCredentialStore | null },
}));

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DATA_DIR: tmpDir,
  STORE_DIR: path.join(tmpDir, 'db'),
  GROUPS_DIR: path.join(tmpDir, 'groups'),
}));
vi.mock('../src/logger.js', () => ({ logger: log }));
// The real reconcile logic on a fake `security`: never the user's Keychain.
vi.mock('../src/macos-keychain-credentials.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../src/macos-keychain-credentials.js')
    >();
  return {
    ...actual,
    syncClaudeKeychainOAuth: (
      configDir: string,
      options: Parameters<typeof actual.syncClaudeKeychainOAuth>[1],
    ) => keychainStore.current!.reconcile(configDir, options),
    removeClaudeKeychainOAuth: async () => undefined,
  };
});

const db = await import('../src/db.js');
const runtimeConfig = await import('../src/runtime-config.js');
const refresh = await import('../src/claude-oauth-refresh.js');
const keychain = await import('../src/macos-keychain-credentials.js');
const { applyHostOAuthRotationVerdict, applyProviderFailureDisposition } =
  await import('../src/container-runner.js');
type ContainerOutput = import('../src/container-runner.js').ContainerOutput;

const originalFetch = globalThis.fetch;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const AUTH_FAILURE =
  'Failed to authenticate: OAuth session expired and could not be refreshed';

// ─── Fakes ─────────────────────────────────────────────────────────

type Tokens = { accessToken: string; refreshToken: string };

/** An OAuth grant that rotates the refresh token and retires the old pair. */
class FakeClaudeOAuthServer {
  private readonly liveAccess = new Set<string>();
  /** refresh token -> the access token issued with it */
  private readonly liveRefresh = new Map<string, string>();
  readonly refusedRefreshTokens: string[] = [];
  private issued = 0;

  seed(tokens: Tokens): void {
    this.liveAccess.add(tokens.accessToken);
    this.liveRefresh.set(tokens.refreshToken, tokens.accessToken);
  }

  accepts(accessToken: string): boolean {
    return this.liveAccess.has(accessToken);
  }

  exchange(refreshToken: string): Tokens | null {
    const previousAccess = this.liveRefresh.get(refreshToken);
    if (previousAccess === undefined) {
      this.refusedRefreshTokens.push(refreshToken);
      return null;
    }
    this.liveRefresh.delete(refreshToken);
    this.liveAccess.delete(previousAccess);
    this.issued++;
    const next = {
      accessToken: `access-${this.issued}`,
      refreshToken: `refresh-${this.issued}`,
    };
    this.seed(next);
    return next;
  }

  readonly fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { refresh_token: string };
    const next = this.exchange(body.refresh_token);
    return next
      ? new Response(
          JSON.stringify({
            access_token: next.accessToken,
            refresh_token: next.refreshToken,
            expires_in: 28_800,
            scope: 'user:inference user:profile',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      : new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
  });
}

type SecurityRequest = Parameters<SecurityCommandRunner>[0];

function securityError(stderr: string, exitCode: number): Error {
  return Object.assign(new Error(`security exited with ${exitCode}`), {
    stderr,
    exitCode,
  });
}

/** In-memory `security` with the commands the credential store uses. */
class FakeKeychain {
  readonly items = new Map<string, string>();
  beforeWrite?: (service: string) => Promise<void> | void;

  readonly runner: SecurityCommandRunner = async (request: SecurityRequest) => {
    const args = request.args;
    if (args[0] === 'default-keychain') {
      return { stdout: '"/Users/test/login.keychain-db"\n', stderr: '' };
    }
    if (args[0] === 'find-generic-password') {
      const value = this.items.get(args[args.indexOf('-s') + 1]);
      if (value === undefined) {
        throw securityError(
          'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
          44,
        );
      }
      return { stdout: value, stderr: '' };
    }
    let words: string[];
    if (args[0] === '-i') {
      words = (
        (request.stdin ?? '').trim().match(/"(?:\\.|[^"\\])*"|\S+/g) ?? []
      ).map((word) =>
        word.startsWith('"') ? (JSON.parse(word) as string) : word,
      );
    } else {
      words = args;
    }
    expect(words).toContain('add-generic-password');
    const service = words[words.indexOf('-s') + 1];
    await this.beforeWrite?.(service);
    this.items.set(service, words[words.indexOf('-w') + 1]);
    return { stdout: '', stderr: '' };
  };

  oauth(configDir: string): KeychainClaudeAiOauth | null {
    const item = this.items.get(keychain.claudeKeychainServiceName(configDir));
    return item ? JSON.parse(item).claudeAiOauth : null;
  }
}

/**
 * What decides the outcome of a refused access token in Claude Code 2.1.328
 * (its 401 handler and refresh under lock): re-read its own store — the
 * Keychain item, or `.credentials.json` when there is no item — and adopt a
 * different access token; otherwise spend the stored refresh token, and when
 * the grant refuses that, look at the store once more before giving up.
 */
class FakeClaudeCode {
  private memory: Tokens;
  ownRefreshes = 0;

  constructor(
    private readonly server: FakeClaudeOAuthServer,
    private readonly keychainItems: FakeKeychain,
    private readonly configDir: string,
    private readonly sessionDir: string,
  ) {
    this.memory = this.readStore();
  }

  private readStore(): Tokens {
    const item = this.keychainItems.oauth(this.configDir);
    if (item) return item;
    return JSON.parse(
      fs.readFileSync(path.join(this.sessionDir, '.credentials.json'), 'utf8'),
    ).claudeAiOauth;
  }

  async request(): Promise<'ok'> {
    if (this.server.accepts(this.memory.accessToken)) return 'ok';
    const refused = this.memory.accessToken;
    let stored = this.readStore();
    if (stored.accessToken === refused) {
      this.ownRefreshes++;
      const rotated = this.server.exchange(stored.refreshToken);
      if (rotated) {
        stored = rotated;
      } else {
        stored = this.readStore();
        if (stored.accessToken === refused) throw new Error(AUTH_FAILURE);
      }
    }
    this.memory = stored;
    if (!this.server.accepts(this.memory.accessToken)) {
      throw new Error(AUTH_FAILURE);
    }
    return 'ok';
  }
}

// ─── Fixtures ──────────────────────────────────────────────────────

let fakeKeychain: FakeKeychain;
let server: FakeClaudeOAuthServer;

function createDueProvider(tokens: Tokens) {
  return runtimeConfig.createProvider({
    name: `Live handoff ${Math.random().toString(36).slice(2, 8)}`,
    type: 'official',
    enabled: false,
    claudeOAuthCredentials: {
      ...tokens,
      // Inside the renewal window (30–60 minutes ahead), far from expiry.
      expiresAt: Date.now() + 20 * MINUTE,
      scopes: ['user:inference', 'user:profile'],
    },
  });
}

function payloadOf(providerId: string): KeychainClaudeAiOauth {
  return runtimeConfig.buildClaudeAiOauthPayload(
    runtimeConfig.providerToConfig(runtimeConfig.getProviderById(providerId)!),
  )!;
}

/**
 * What runHostAgent does for an OAuth launch on macOS: reconcile the
 * session's Keychain item and write its `.credentials.json`. The item is
 * seeded as Claude Code leaves it after an earlier run of the session.
 */
async function launchHostRunner(providerId: string, name: string) {
  const sessionDir = path.join(tmpDir, 'sessions', name, '.claude');
  fs.mkdirSync(sessionDir, { recursive: true });
  const configDir = sessionDir;
  const launchCredentials = payloadOf(providerId);
  fakeKeychain.items.set(
    keychain.claudeKeychainServiceName(configDir),
    JSON.stringify({ claudeAiOauth: launchCredentials }),
  );
  await keychain.syncClaudeKeychainOAuth(configDir, {
    providerId,
    claudeAiOauth: launchCredentials,
    folder: name,
  });
  runtimeConfig.writeCredentialsFile(
    sessionDir,
    runtimeConfig.providerToConfig(runtimeConfig.getProviderById(providerId)!),
  );
  return {
    runner: { providerId, configDir, sessionDir, folder: name, agentId: null },
    launchCredentials,
    claudeCode: new FakeClaudeCode(server, fakeKeychain, configDir, sessionDir),
  };
}

function refreshLog() {
  return log.info.mock.calls.filter(
    ([, message]) => message === 'Refreshed Claude OAuth credentials on host',
  );
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });
  db.initDatabase();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  refresh.resetClaudeOAuthRefreshStateForTest();
  log.info.mockClear();
  log.warn.mockClear();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function useFakes(): void {
  fakeKeychain = new FakeKeychain();
  keychainStore.current = new keychain.MacosKeychainCredentialStore(
    'darwin',
    () => 'test-user',
    fakeKeychain.runner,
  );
  server = new FakeClaudeOAuthServer();
  globalThis.fetch = server.fetch as unknown as typeof fetch;
}

// ─── Tests ─────────────────────────────────────────────────────────

describe('host refresh while a runner is mid-query', () => {
  test('the live runner adopts the rotation instead of spending the old refresh token', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const live = await launchHostRunner(provider.id, 'mid-query');
    const release = refresh.trackLiveClaudeOAuthRunner(
      live.runner,
      live.launchCredentials,
    );
    await expect(live.claudeCode.request()).resolves.toBe('ok');

    // Another launch (or the renewal timer) renews the provider on the host.
    await expect(
      refresh.refreshClaudeProviderOAuth(provider.id),
    ).resolves.toMatchObject({ status: 'refreshed' });
    // The grant retired the token the runner holds in memory.
    expect(server.accepts('access-0')).toBe(false);

    // The runner's next request is refused once, then served.
    await expect(live.claudeCode.request()).resolves.toBe('ok');
    expect(live.claudeCode.ownRefreshes).toBe(0);
    expect(server.refusedRefreshTokens).toEqual([]);
    expect(fakeKeychain.oauth(live.runner.configDir)).toMatchObject({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
    });
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(live.runner.sessionDir, '.credentials.json'),
          'utf8',
        ),
      ).claudeAiOauth.refreshToken,
    ).toBe('refresh-1');

    // One line says how many runners held the provider and what each got.
    expect(refreshLog()).toEqual([
      [
        {
          providerId: provider.id,
          liveRunners: 1,
          handedOff: 1,
          kept: 0,
          failed: 0,
          runners: [
            { folder: 'mid-query', agentId: null, outcome: 'handed_off' },
          ],
        },
        'Refreshed Claude OAuth credentials on host',
      ],
    ]);
    // The hand-off kept the ownership record current: the session's next
    // launch reconciles without a conflict or a provider rewrite.
    const persist = vi.fn(() => true);
    await expect(
      keychain.syncClaudeKeychainOAuth(live.runner.configDir, {
        providerId: provider.id,
        claudeAiOauth: payloadOf(provider.id),
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toMatchObject({ accessToken: 'access-1' });
    expect(persist).not.toHaveBeenCalled();
    release();
  });

  test('a runner the host was not told about fails the way 11:35 did', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const untracked = await launchHostRunner(provider.id, 'untracked');
    await expect(untracked.claudeCode.request()).resolves.toBe('ok');

    await refresh.refreshClaudeProviderOAuth(provider.id);

    await expect(untracked.claudeCode.request()).rejects.toThrow(AUTH_FAILURE);
    expect(untracked.claudeCode.ownRefreshes).toBe(1);
    expect(server.refusedRefreshTokens).toEqual(['refresh-0']);
    expect(refreshLog()[0][0]).toMatchObject({ liveRunners: 0, handedOff: 0 });
  });

  test('hands off to every live runner of the provider, and only those', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const other = createDueProvider({
      accessToken: 'other-access',
      refreshToken: 'other-refresh',
    });
    const a = await launchHostRunner(provider.id, 'main-chat');
    const b = await launchHostRunner(provider.id, 'automation');
    const c = await launchHostRunner(other.id, 'other-provider');
    const releases = [a, b, c].map((live) =>
      refresh.trackLiveClaudeOAuthRunner(live.runner, live.launchCredentials),
    );

    await refresh.refreshClaudeProviderOAuth(provider.id);

    await expect(a.claudeCode.request()).resolves.toBe('ok');
    await expect(b.claudeCode.request()).resolves.toBe('ok');
    expect(fakeKeychain.oauth(c.runner.configDir)).toMatchObject({
      accessToken: 'other-access',
    });
    expect(refreshLog()[0][0]).toMatchObject({
      liveRunners: 2,
      handedOff: 2,
      failed: 0,
    });
    for (const release of releases) release();
  });

  test('a rotation that lands while a runner launches is handed to it at once', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const live = await launchHostRunner(provider.id, 'launching');
    // The launch read access-0; the rotation lands before it registers.
    await refresh.refreshClaudeProviderOAuth(provider.id);
    expect(fakeKeychain.oauth(live.runner.configDir)?.accessToken).toBe(
      'access-0',
    );

    const release = refresh.trackLiveClaudeOAuthRunner(
      live.runner,
      live.launchCredentials,
    );
    await vi.waitFor(() =>
      expect(fakeKeychain.oauth(live.runner.configDir)?.accessToken).toBe(
        'access-1',
      ),
    );
    await expect(live.claudeCode.request()).resolves.toBe('ok');
    expect(live.claudeCode.ownRefreshes).toBe(0);
    release();
  });

  test('a failed Keychain hand-off is counted and does not undo the rotation', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const live = await launchHostRunner(provider.id, 'locked');
    const release = refresh.trackLiveClaudeOAuthRunner(
      live.runner,
      live.launchCredentials,
    );
    fakeKeychain.beforeWrite = () => {
      throw new Error('keychain locked');
    };

    await expect(
      refresh.refreshClaudeProviderOAuth(provider.id),
    ).resolves.toMatchObject({ status: 'refreshed' });

    expect(payloadOf(provider.id).accessToken).toBe('access-1');
    expect(refreshLog()[0][0]).toMatchObject({
      liveRunners: 1,
      handedOff: 0,
      failed: 1,
      runners: [{ folder: 'locked', agentId: null, outcome: 'failed' }],
    });
    // No token in any log line.
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(
      /access-\d|refresh-\d/,
    );
    expect(JSON.stringify(log.info.mock.calls)).not.toMatch(
      /access-\d|refresh-\d/,
    );
    release();
  });
});

describe('an item that belongs to another connection by now', () => {
  test('is left alone by a hand-off', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const live = await launchHostRunner(provider.id, 'moved-on');
    const release = refresh.trackLiveClaudeOAuthRunner(
      live.runner,
      live.launchCredentials,
    );
    // An API-key launch stripped the login and took the item over.
    await keychainStore.current!.remove(live.runner.configDir, 'api-key');
    const before = new Map(fakeKeychain.items);

    await refresh.refreshClaudeProviderOAuth(provider.id);

    expect(fakeKeychain.items).toEqual(before);
    expect(fakeKeychain.oauth(live.runner.configDir)).toBeUndefined();
    expect(refreshLog()[0][0]).toMatchObject({
      liveRunners: 1,
      handedOff: 0,
      kept: 1,
      failed: 0,
    });
    release();
  });
});

describe('a stuck Keychain', () => {
  test('does not hold up the refresh past its wait', async () => {
    useFakes();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const live = await launchHostRunner(provider.id, 'stuck-keychain');
    const release = refresh.trackLiveClaudeOAuthRunner(
      live.runner,
      live.launchCredentials,
    );
    fakeKeychain.beforeWrite = () => new Promise<void>(() => undefined);

    const outcome = refresh.refreshClaudeProviderOAuth(provider.id);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(outcome).resolves.toMatchObject({ status: 'refreshed' });
    expect(refreshLog()).toEqual([
      [
        { providerId: provider.id, handoffPending: true },
        'Refreshed Claude OAuth credentials on host',
      ],
    ]);
    // The runner's own file did not wait for the Keychain.
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(live.runner.sessionDir, '.credentials.json'),
          'utf8',
        ),
      ).claudeAiOauth.accessToken,
    ).toBe('access-1');
    release();
  });
});

describe('a container on the same provider', () => {
  test('has the rotation in its file while a host runner still waits for the Keychain', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const live = await launchHostRunner(provider.id, 'host-side');
    const release = refresh.trackLiveClaudeOAuthRunner(
      live.runner,
      live.launchCredentials,
    );
    // A container is not a live host runner: it only has its session's file.
    const containerDir = path.join(
      tmpDir,
      'sessions',
      'container-side',
      '.claude',
    );
    fs.mkdirSync(containerDir, { recursive: true });
    runtimeConfig.writeCredentialsFile(
      containerDir,
      runtimeConfig.providerToConfig(
        runtimeConfig.getProviderById(provider.id)!,
      ),
    );
    db.setSessionProviderId('container-side', null, provider.id);
    let answer!: () => void;
    const stuck = new Promise<void>((resolve) => (answer = resolve));
    const reached = new Promise<void>((resolve) => {
      fakeKeychain.beforeWrite = () => {
        resolve();
        return stuck;
      };
    });

    const outcome = refresh.refreshClaudeProviderOAuth(provider.id);
    await reached;
    const inContainer = JSON.parse(
      fs.readFileSync(path.join(containerDir, '.credentials.json'), 'utf8'),
    ).claudeAiOauth;
    expect(inContainer).toMatchObject({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
    });

    answer();
    await expect(outcome).resolves.toMatchObject({ status: 'refreshed' });
    expect(refreshLog()[0][0]).toMatchObject({ liveRunners: 1, handedOff: 1 });
    release();
  });
});

describe('renewal while runners hold a provider', () => {
  test('the host renews a held provider on schedule and stops when none is held', async () => {
    useFakes();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const live = await launchHostRunner(provider.id, 'long-run');
    const release = refresh.trackLiveClaudeOAuthRunner(
      live.runner,
      live.launchCredentials,
    );
    expect(server.fetch).not.toHaveBeenCalled();

    vi.advanceTimersByTime(refresh.LIVE_RUNNER_RENEWAL_CHECK_MS);
    await vi.waitFor(() =>
      expect(payloadOf(provider.id).accessToken).toBe('access-1'),
    );
    expect(server.fetch).toHaveBeenCalledOnce();
    await expect(live.claudeCode.request()).resolves.toBe('ok');
    expect(live.claudeCode.ownRefreshes).toBe(0);

    // Renewed for eight hours: the next checks do nothing.
    vi.advanceTimersByTime(3 * refresh.LIVE_RUNNER_RENEWAL_CHECK_MS);
    await Promise.resolve();
    expect(server.fetch).toHaveBeenCalledOnce();

    release();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a refusal that follows a host rotation during the run', () => {
  function authFailure(): ContainerOutput {
    return {
      status: 'success',
      result: null,
      providerFailure: true,
      providerFailureClass: 'account',
      providerErrorText: AUTH_FAILURE,
      ipcReceipts: [
        {
          cursor: { id: `msg-${Math.random().toString(36).slice(2)}` },
        },
      ],
    } as ContainerOutput;
  }

  test('replays the input once instead of ending it', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const launchedAt = Date.now();
    await refresh.refreshClaudeProviderOAuth(provider.id);

    const output = authFailure();
    expect(applyHostOAuthRotationVerdict(output, provider.id, launchedAt)).toBe(
      true,
    );
    expect(output.providerFailureClass).toBe('transient');
    expect(applyProviderFailureDisposition(output, provider.id)).toBe(false);
    expect(output.providerFailureTerminal).toBe(false);

    // The replay fails the same way: the input ends visibly.
    const again = { ...authFailure(), ipcReceipts: output.ipcReceipts };
    applyHostOAuthRotationVerdict(again, provider.id, launchedAt);
    expect(applyProviderFailureDisposition(again, provider.id)).toBe(true);
  });

  test('leaves every other account failure alone', async () => {
    useFakes();
    const start = { accessToken: 'access-0', refreshToken: 'refresh-0' };
    server.seed(start);
    const provider = createDueProvider(start);
    const beforeRotation = Date.now();
    await refresh.refreshClaudeProviderOAuth(provider.id);
    const afterRotation = Date.now() + 1;

    // Launched after the rotation: the runner started from it.
    expect(
      applyHostOAuthRotationVerdict(authFailure(), provider.id, afterRotation),
    ).toBe(false);
    // A usage limit, or a refusal that names no credential.
    expect(
      applyHostOAuthRotationVerdict(
        { ...authFailure(), providerRateLimitResetsAt: Date.now() + HOUR },
        provider.id,
        beforeRotation,
      ),
    ).toBe(false);
    expect(
      applyHostOAuthRotationVerdict(
        {
          ...authFailure(),
          providerErrorText: 'API Error: 403 billing is disabled',
        },
        provider.id,
        beforeRotation,
      ),
    ).toBe(false);
    // Another provider, or no OAuth runner at all.
    expect(
      applyHostOAuthRotationVerdict(authFailure(), 'other', beforeRotation),
    ).toBe(false);
    expect(
      applyHostOAuthRotationVerdict(authFailure(), provider.id, null),
    ).toBe(false);
  });
});

describe('an older credential written back over a handed-off item', () => {
  const CONFIG_DIR = path.join(tmpDir, 'write-back', '.claude');
  const OLD = {
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    expiresAt: 1_800_000_000_000,
    scopes: ['user:inference', 'user:profile'],
  };
  const NEW = {
    accessToken: 'access-new',
    refreshToken: 'refresh-new',
    expiresAt: OLD.expiresAt + 2 * HOUR,
    scopes: ['user:inference', 'user:profile'],
  };

  async function handedOffItem() {
    useFakes();
    const store = keychainStore.current!;
    const service = keychain.claudeKeychainServiceName(CONFIG_DIR);
    fakeKeychain.items.set(service, JSON.stringify({ claudeAiOauth: NEW }));
    await store.reconcile(CONFIG_DIR, {
      providerId: 'p',
      claudeAiOauth: NEW,
    });
    return { store, service };
  }

  test('is replaced by the provider credential, never adopted into it', async () => {
    const { store, service } = await handedOffItem();
    // A Claude Code read-modify-write that straddled the hand-off.
    fakeKeychain.items.set(
      service,
      JSON.stringify({ claudeAiOauth: { ...OLD, subscriptionType: 'max' } }),
    );
    const persist = vi.fn(() => true);

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'p',
        claudeAiOauth: NEW,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toMatchObject({ accessToken: 'access-new' });
    expect(persist).not.toHaveBeenCalled();
    expect(fakeKeychain.oauth(CONFIG_DIR)).toMatchObject({
      accessToken: 'access-new',
    });
  });

  test('a refresh by Claude Code is still adopted', async () => {
    const { store, service } = await handedOffItem();
    const REFRESHED = {
      ...NEW,
      accessToken: 'access-cli',
      refreshToken: 'refresh-cli',
      expiresAt: NEW.expiresAt + HOUR,
    };
    fakeKeychain.items.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED }),
    );
    const persist = vi.fn(() => true);

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'p',
        claudeAiOauth: NEW,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toMatchObject({ accessToken: 'access-cli' });
    expect(persist).toHaveBeenCalledOnce();
  });
});
