import { beforeEach, describe, expect, test, vi } from 'vitest';

const { warnMock, log } = vi.hoisted(() => {
  const warnMock = vi.fn();
  return {
    warnMock,
    log: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnMock,
      error: vi.fn(),
    },
  };
});
vi.mock('../src/logger.js', () => ({ logger: log }));

import {
  claudeKeychainOwnershipServiceName,
  claudeKeychainServiceName,
  isClearedClaudeAiOauth,
  MacosKeychainCredentialConflictError,
  MacosKeychainCredentialError,
  MacosKeychainCredentialStore,
  mergeClaudeKeychainPayload,
  normalizeClaudeAiOauth,
  type SecurityCommandRunner,
} from '../src/macos-keychain-credentials.js';

const CONFIG_DIR = '/Users/test/data/sessions/main/.claude';
const OAUTH = {
  accessToken: 'sk-ant-oat01-old',
  refreshToken: 'sk-ant-ort01-old',
  expiresAt: 1_800_000_000_000,
  scopes: ['user:profile', 'user:inference'],
  subscriptionType: 'max',
};
const REFRESHED = {
  accessToken: 'sk-ant-oat01-refreshed',
  refreshToken: 'sk-ant-ort01-refreshed',
  expiresAt: 1_800_003_600_000,
  scopes: ['user:inference', 'user:profile'],
  subscriptionType: 'max',
};

// The shape Claude Code leaves behind after an OAuth account is revoked.
const CLEARED_BY_CLAUDE_CODE = {
  accessToken: '',
  refreshToken: '',
  expiresAt: 0,
  scopes: [],
};

type SecurityRequest = Parameters<SecurityCommandRunner>[0];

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

/** A failed `security` run as the default runner reports it. */
function securityError(
  stderr: string,
  exitCode: number | null,
): Error & { stderr: string; exitCode: number | null } {
  return Object.assign(new Error(`security exited with ${exitCode}`), {
    stderr,
    exitCode,
  });
}

class FakeKeychain {
  readonly items = new Map<string, string>();
  readonly requests: SecurityRequest[] = [];
  failReads = false;
  failWrites = false;
  /**
   * Models a HOME without Library/Keychains: `security default-keychain`
   * fails, and `add-generic-password -U` can still update an item it finds in
   * the search list but cannot create one (macOS shows a modal dialog then).
   */
  noDefaultKeychain = false;
  /** Writes that would have created an item with no default Keychain. */
  readonly failedCreates: string[] = [];
  beforeRequest?: (request: SecurityRequest) => Promise<void> | void;

  private setItem(service: string, payload: string): void {
    if (this.noDefaultKeychain && !this.items.has(service)) {
      this.failedCreates.push(service);
      throw securityError(
        'security: SecKeychainItemCreateFromContent (<default>): A default keychain could not be found.',
        1,
      );
    }
    this.items.set(service, payload);
  }

  readonly runner: SecurityCommandRunner = async (request) => {
    this.requests.push(request);
    await this.beforeRequest?.(request);
    if (request.args[0] === 'default-keychain') {
      if (this.noDefaultKeychain) {
        throw securityError(
          'security: SecKeychainCopyDefault: A default keychain could not be found.\n',
          1,
        );
      }
      return {
        stdout: '    "/Users/test-user/Library/Keychains/login.keychain-db"\n',
        stderr: '',
      };
    }
    if (request.args[0] === 'find-generic-password') {
      if (this.failReads) throw new Error('keychain locked');
      const service = request.args[request.args.indexOf('-s') + 1];
      const value = this.items.get(service);
      if (value === undefined) {
        throw securityError(
          'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
          44,
        );
      }
      return { stdout: value, stderr: '' };
    }
    if (this.failWrites) throw new Error('keychain locked');
    // Writes arrive either as `security -i` (command on stdin) or, when the
    // payload would overflow security's 4096-byte stdin line buffer, as a plain
    // argv invocation. Model both, and reproduce the real truncation so a
    // regression cannot pass silently.
    if (request.args[0] === '-i') {
      const line = request.stdin ?? '';
      if (Buffer.byteLength(line, 'utf8') > 4096) {
        throw new Error('security: unknown command (line truncated at 4096)');
      }
      const { service, payload } = parseInteractiveWrite(line);
      this.setItem(service, payload);
      return { stdout: '', stderr: '' };
    }
    expect(request.args[0]).toBe('add-generic-password');
    const service = request.args[request.args.indexOf('-s') + 1];
    const payload = request.args[request.args.indexOf('-w') + 1];
    this.setItem(service, payload);
    return { stdout: '', stderr: '' };
  };

  store(platform: NodeJS.Platform = 'darwin'): MacosKeychainCredentialStore {
    return new MacosKeychainCredentialStore(
      platform,
      () => 'test-user',
      this.runner,
    );
  }
}

describe('Claude Keychain naming and payload normalization', () => {
  test('matches Claude Code service derivation and isolates ownership metadata', () => {
    expect(claudeKeychainServiceName(CONFIG_DIR)).toBe(
      'Claude Code-credentials-e788ff65',
    );
    expect(claudeKeychainOwnershipServiceName(CONFIG_DIR)).toBe(
      'Claude Code-credentials-e788ff65.happyclaw-provider-owner',
    );
  });

  test('normalizes scope ordering and compares every managed OAuth field', () => {
    const existing = JSON.stringify({
      claudeAiOauth: OAUTH,
      mcpOAuth: { keep: { clientId: 'mcp-client' } },
    });
    expect(
      mergeClaudeKeychainPayload(existing, {
        ...OAUTH,
        scopes: [...OAUTH.scopes].reverse(),
      }),
    ).toBeNull();

    for (const changed of [
      { ...OAUTH, refreshToken: 'different-refresh' },
      { ...OAUTH, expiresAt: OAUTH.expiresAt + 1 },
      { ...OAUTH, scopes: ['user:inference'] },
      { ...OAUTH, subscriptionType: 'pro' },
    ]) {
      const merged = mergeClaudeKeychainPayload(existing, changed);
      const parsed = JSON.parse(merged!);
      expect(parsed.claudeAiOauth).toEqual(normalizeClaudeAiOauth(changed));
      expect(parsed.mcpOAuth.keep.clientId).toBe('mcp-client');
    }
  });

  test('fails closed for invalid credential JSON and invalid OAuth shapes', () => {
    expect(() => mergeClaudeKeychainPayload('not-json', OAUTH)).toThrow(
      MacosKeychainCredentialError,
    );
    expect(() => mergeClaudeKeychainPayload('[1,2]', OAUTH)).toThrow(
      MacosKeychainCredentialError,
    );
    expect(() =>
      mergeClaudeKeychainPayload(
        JSON.stringify({ claudeAiOauth: { accessToken: 'partial' } }),
        OAUTH,
      ),
    ).toThrow(MacosKeychainCredentialError);
  });
});

describe('MacosKeychainCredentialStore', () => {
  test.each<NodeJS.Platform>(['linux', 'win32', 'freebsd'])(
    'is a no-op on %s',
    async (platform) => {
      const fake = new FakeKeychain();
      const store = fake.store(platform);
      await expect(
        store.reconcile(CONFIG_DIR, {
          providerId: 'official-a',
          claudeAiOauth: OAUTH,
        }),
      ).resolves.toEqual(normalizeClaudeAiOauth(OAUTH));
      await expect(
        store.remove(CONFIG_DIR, 'gateway-a'),
      ).resolves.toBeUndefined();
      expect(fake.requests).toHaveLength(0);
    },
  );

  test('records ownership when the Claude item is missing and keeps secrets out of argv', async () => {
    const fake = new FakeKeychain();
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });

    expect(fake.items.has(claudeKeychainServiceName(CONFIG_DIR))).toBe(false);
    const ownership = JSON.parse(
      fake.items.get(claudeKeychainOwnershipServiceName(CONFIG_DIR))!,
    );
    expect(ownership).toMatchObject({ version: 1, providerId: 'official-a' });
    const write = fake.requests.find((request) => request.args[0] === '-i')!;
    expect(JSON.stringify(write.args)).not.toContain(OAUTH.accessToken);
    expect(JSON.stringify(write.args)).not.toContain(OAUTH.refreshToken);
    expect(write.stdin).not.toContain(OAUTH.accessToken);
  });

  test('switches providers while preserving MCP OAuth and sends payload only over stdin', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: OAUTH,
        mcpOAuth: { keep: 'mcp-secret' },
      }),
    );
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });

    const other = {
      ...OAUTH,
      accessToken: 'sk-ant-oat01-other-account',
      refreshToken: 'sk-ant-ort01-other-account',
    };
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: other,
    });

    const payload = JSON.parse(fake.items.get(service)!);
    expect(payload.claudeAiOauth).toEqual(normalizeClaudeAiOauth(other));
    expect(payload.mcpOAuth).toEqual({ keep: 'mcp-secret' });
    const mainWrite = [...fake.requests].reverse().find((request) => {
      if (!request.stdin) return false;
      return parseInteractiveWrite(request.stdin).service === service;
    })!;
    expect(JSON.stringify(mainWrite.args)).not.toContain('mcp-secret');
    expect(JSON.stringify(mainWrite.args)).not.toContain(other.accessToken);
    expect(mainWrite.stdin).toContain('mcp-secret');
  });

  test('persists an SDK refresh instead of rolling it back to stale provider credentials', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH, mcpOAuth: {} }),
    );
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED, mcpOAuth: { keep: true } }),
    );
    const persist = vi.fn(() => true);

    const effective = await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
      persistRefreshedCredentials: persist,
    });

    expect(effective).toEqual(normalizeClaudeAiOauth(REFRESHED));
    expect(persist).toHaveBeenCalledWith(
      normalizeClaudeAiOauth(OAUTH),
      normalizeClaudeAiOauth(REFRESHED),
    );
    expect(JSON.parse(fake.items.get(service)!).claudeAiOauth).toEqual(
      REFRESHED,
    );
  });

  test('applies an explicit provider credential update when Keychain stayed at the baseline', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH, mcpOAuth: {} }),
    );
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    const updated = { ...OAUTH, expiresAt: OAUTH.expiresAt + 10_000 };

    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: updated,
    });
    expect(JSON.parse(fake.items.get(service)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(updated),
    );
  });

  // A real Keychain item carrying mcpOAuth for ~10 MCP servers is >5KB, which
  // overflows security's 4096-byte stdin line buffer. Overflow there is
  // silently destructive: security runs the truncated prefix, storing a mangled
  // item, and only then rejects the rest.
  test('writes oversized payloads through argv instead of security -i', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const bulkyMcpOAuth = { blob: 'y'.repeat(6000) };
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH, mcpOAuth: bulkyMcpOAuth }),
    );
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: REFRESHED,
    });

    const stored = JSON.parse(fake.items.get(service)!);
    expect(stored.claudeAiOauth).toEqual(normalizeClaudeAiOauth(REFRESHED));
    expect(stored.mcpOAuth).toEqual(bulkyMcpOAuth);
    expect(
      fake.requests.some((r) => r.args[0] === 'add-generic-password'),
    ).toBe(true);
    // the short ownership item still takes the argv-hiding interactive path
    expect(
      fake.requests.some(
        (r) => r.args[0] === '-i' && r.stdin?.includes('provider-owner'),
      ),
    ).toBe(true);
  });

  // Without an ownership item there is nothing to reconcile against, and a
  // multi-account pool can never satisfy a match check — so adopt the selected
  // provider and record ownership instead of blocking host mode permanently.
  test('adopts the selected provider when ownership is unknown', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: REFRESHED,
        mcpOAuth: { 'some-server': 'keep-me' },
      }),
    );

    const migrated = await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });

    expect(migrated).toEqual(normalizeClaudeAiOauth(OAUTH));
    const stored = JSON.parse(fake.items.get(service)!);
    expect(stored.claudeAiOauth).toEqual(normalizeClaudeAiOauth(OAUTH));
    expect(stored.mcpOAuth).toEqual({ 'some-server': 'keep-me' });
    expect(
      JSON.parse(
        fake.items.get(claudeKeychainOwnershipServiceName(CONFIG_DIR))!,
      ).providerId,
    ).toBe('official-a');
  });

  test('fails closed on concurrent changes and failed persistence', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.clear();
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH }));
    const store = fake.store();
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    fake.items.set(service, JSON.stringify({ claudeAiOauth: REFRESHED }));
    const adminUpdate = { ...OAUTH, expiresAt: OAUTH.expiresAt + 1234 };
    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: adminUpdate,
        persistRefreshedCredentials: () => true,
      }),
    ).rejects.toThrow('changed concurrently');
    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
        persistRefreshedCredentials: () => false,
      }),
    ).rejects.toThrow('changed during Keychain reconciliation');
  });

  test('third-party cleanup removes only Claude OAuth and preserves MCP OAuth', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: OAUTH,
        mcpOAuth: { plugin: { clientSecret: 'preserved' } },
      }),
    );

    await fake.store().remove(CONFIG_DIR, 'gateway-a');
    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      mcpOAuth: { plugin: { clientSecret: 'preserved' } },
    });
    expect(
      JSON.parse(
        fake.items.get(claudeKeychainOwnershipServiceName(CONFIG_DIR))!,
      ),
    ).toMatchObject({ providerId: 'gateway-a', credentialFingerprint: null });
  });

  test.each(['read', 'parse', 'write', 'timeout'] as const)(
    'fails closed on Keychain %s errors',
    async (failure) => {
      const fake = new FakeKeychain();
      const service = claudeKeychainServiceName(CONFIG_DIR);
      if (failure === 'read') fake.failReads = true;
      else if (failure === 'parse') fake.items.set(service, 'not-json');
      else if (failure === 'write') fake.failWrites = true;
      else {
        fake.beforeRequest = () => {
          throw new Error('security command timed out');
        };
      }
      await expect(
        fake.store().reconcile(CONFIG_DIR, {
          providerId: 'official-a',
          claudeAiOauth: OAUTH,
        }),
      ).rejects.toThrow(MacosKeychainCredentialError);
    },
  );

  test('serializes concurrent read/modify/write operations for one service', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH }));
    let releaseFirst!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let reads = 0;
    fake.beforeRequest = async (request) => {
      if (request.args[0] !== 'find-generic-password') return;
      reads += 1;
      if (reads <= 2) await blocked;
    };
    const store = fake.store();
    const first = store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    await vi.waitFor(() => expect(reads).toBe(2));
    const second = store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    await Promise.resolve();
    expect(reads).toBe(2);
    releaseFirst();
    await Promise.all([first, second]);
    expect(reads).toBe(4);
  });
});

describe('Keychain sync without a default Keychain', () => {
  const SERVICE = claudeKeychainServiceName(CONFIG_DIR);
  const OWNER = claudeKeychainOwnershipServiceName(CONFIG_DIR);
  const NO_DEFAULT =
    'security: SecKeychainCopyDefault: A default keychain could not be found.';
  const ITEM_NOT_FOUND =
    'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.';
  const OTHER = {
    ...OAUTH,
    accessToken: 'sk-ant-oat01-other',
    refreshToken: 'sk-ant-ort01-other',
  };

  function kinds(fake: FakeKeychain): string[] {
    return fake.requests.map((request) => request.args[0]);
  }

  /** Synced through a login Keychain that is no longer the default. */
  async function syncedThenNoDefault(): Promise<FakeKeychain> {
    const fake = new FakeKeychain();
    fake.items.set(
      SERVICE,
      JSON.stringify({
        claudeAiOauth: OAUTH,
        mcpOAuth: { keep: { clientId: 'mcp-client' } },
      }),
    );
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    fake.noDefaultKeychain = true;
    fake.requests.length = 0;
    return fake;
  }

  function freshNoDefault(): FakeKeychain {
    const fake = new FakeKeychain();
    fake.noDefaultKeychain = true;
    return fake;
  }

  test('skips only the ownership write when both items are confirmed missing', async () => {
    // Creating the ownership item here makes macOS show a modal "cannot find
    // the keychain" dialog and then fail; Claude Code finds no item either.
    const fake = freshNoDefault();
    const store = fake.store();
    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(OAUTH));
    await expect(
      store.remove(CONFIG_DIR, 'gateway-a'),
    ).resolves.toBeUndefined();
    expect(kinds(fake)).toEqual([
      'find-generic-password',
      'find-generic-password',
      'default-keychain',
      'find-generic-password',
      'find-generic-password',
    ]);
    expect(fake.items.size).toBe(0);
    expect(fake.failedCreates).toEqual([]);
  });

  test('still records ownership when there is a default Keychain', async () => {
    const fake = new FakeKeychain();
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    expect(kinds(fake)).toEqual([
      'find-generic-password',
      'find-generic-password',
      'default-keychain',
      '-i',
    ]);
    expect(JSON.parse(fake.items.get(OWNER)!)).toMatchObject({
      providerId: 'official-a',
    });
  });

  test('third-party cleanup still strips a readable old login', async () => {
    const fake = await syncedThenNoDefault();
    await fake.store().remove(CONFIG_DIR, 'gateway-a');
    const payload = JSON.parse(fake.items.get(SERVICE)!);
    expect(payload).not.toHaveProperty('claudeAiOauth');
    expect(payload.mcpOAuth.keep.clientId).toBe('mcp-client');
    expect(JSON.parse(fake.items.get(OWNER)!)).toMatchObject({
      providerId: 'gateway-a',
      credentialFingerprint: null,
    });
    expect(kinds(fake)).not.toContain('default-keychain');
  });

  test('an official API-key hand-off writes nothing when both items are confirmed missing', async () => {
    const fake = freshNoDefault();
    const load = vi.fn(() => normalizeClaudeAiOauth(OAUTH));
    await expect(
      fake
        .store()
        .remove(
          CONFIG_DIR,
          'official-api-key',
          { loadProviderCredentials: load, persistProviderRefresh: () => true },
          { preserveOnHarvestFailure: true },
        ),
    ).resolves.toBeUndefined();
    expect(kinds(fake)).toEqual([
      'find-generic-password',
      'find-generic-password',
    ]);
    expect(load).not.toHaveBeenCalled();
    expect(fake.items.size).toBe(0);
    expect(fake.failedCreates).toEqual([]);
  });

  test('an official API-key hand-off still strips a readable old login', async () => {
    const fake = await syncedThenNoDefault();
    await fake.store().remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () => normalizeClaudeAiOauth(OAUTH),
        persistProviderRefresh: () => true,
      },
      { preserveOnHarvestFailure: true },
    );
    const payload = JSON.parse(fake.items.get(SERVICE)!);
    expect(payload).not.toHaveProperty('claudeAiOauth');
    expect(payload.mcpOAuth.keep.clientId).toBe('mcp-client');
    expect(JSON.parse(fake.items.get(OWNER)!)).toMatchObject({
      providerId: 'official-api-key',
      credentialFingerprint: null,
    });
    expect(kinds(fake)).not.toContain('default-keychain');
  });

  test('a provider switch still replaces a readable old login', async () => {
    const fake = await syncedThenNoDefault();
    await expect(
      fake.store().reconcile(CONFIG_DIR, {
        providerId: 'official-b',
        claudeAiOauth: OTHER,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(OTHER));
    expect(JSON.parse(fake.items.get(SERVICE)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OTHER),
    );
    expect(JSON.parse(fake.items.get(OWNER)!)).toMatchObject({
      providerId: 'official-b',
    });
    expect(kinds(fake)).not.toContain('default-keychain');
  });

  test('an SDK refresh left in the item is still saved to the provider', async () => {
    const fake = await syncedThenNoDefault();
    fake.items.set(SERVICE, JSON.stringify({ claudeAiOauth: REFRESHED }));
    const persist = vi.fn(() => true);
    await expect(
      fake.store().reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(REFRESHED));
    expect(persist).toHaveBeenCalledOnce();
  });

  test('a conflict still fails closed', async () => {
    const fake = await syncedThenNoDefault();
    fake.items.set(SERVICE, JSON.stringify({ claudeAiOauth: REFRESHED }));
    await expect(
      fake.store().reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: { ...OTHER, expiresAt: REFRESHED.expiresAt + 1 },
        persistRefreshedCredentials: () => true,
      }),
    ).rejects.toBeInstanceOf(MacosKeychainCredentialConflictError);
  });

  test('only the Claude item left: it is still handled and the missing ownership record fails closed', async () => {
    const removing = freshNoDefault();
    removing.items.set(SERVICE, JSON.stringify({ claudeAiOauth: OAUTH }));
    await expect(
      removing.store().remove(CONFIG_DIR, 'gateway-a'),
    ).rejects.toBeInstanceOf(MacosKeychainCredentialError);
    expect(JSON.parse(removing.items.get(SERVICE)!)).not.toHaveProperty(
      'claudeAiOauth',
    );
    expect(removing.failedCreates).toEqual([OWNER]);

    const switching = freshNoDefault();
    switching.items.set(SERVICE, JSON.stringify({ claudeAiOauth: OAUTH }));
    await expect(
      switching.store().reconcile(CONFIG_DIR, {
        providerId: 'official-b',
        claudeAiOauth: OTHER,
      }),
    ).rejects.toBeInstanceOf(MacosKeychainCredentialError);
    expect(switching.failedCreates).toEqual([OWNER]);

    expect(kinds(removing)).not.toContain('default-keychain');
    expect(kinds(switching)).not.toContain('default-keychain');
  });

  test('only the ownership record left: it is still updated in place', async () => {
    const fake = await syncedThenNoDefault();
    fake.items.delete(SERVICE);
    await fake.store().remove(CONFIG_DIR, 'gateway-a');
    expect(JSON.parse(fake.items.get(OWNER)!)).toMatchObject({
      providerId: 'gateway-a',
      credentialFingerprint: null,
    });
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: OTHER,
    });
    expect(JSON.parse(fake.items.get(OWNER)!)).toMatchObject({
      providerId: 'official-b',
      credentialFingerprint: expect.any(String),
    });
    expect(fake.failedCreates).toEqual([]);
    expect(kinds(fake)).not.toContain('default-keychain');
  });

  test.each([
    [
      'another "could not be found" message',
      securityError(
        'security: SecKeychainSearchCopyNext: The specified keychain could not be found.\n',
        1,
      ),
    ],
    [
      'exit code 44 with another message',
      securityError(
        'security: SecKeychainSearchCopyNext: The operation could not be completed.\n',
        44,
      ),
    ],
    [
      'the not-found message without its exit code',
      securityError(ITEM_NOT_FOUND, null),
    ],
    [
      'the not-found message after other output',
      securityError(`security: warning\n${ITEM_NOT_FOUND}\n`, 44),
    ],
  ])(
    'a read without exact not-found evidence keeps the Keychain path: %s',
    async (_label, error) => {
      for (const target of [SERVICE, OWNER]) {
        const fake = freshNoDefault();
        fake.beforeRequest = (request) => {
          if (
            request.args[0] === 'find-generic-password' &&
            request.args.includes(target)
          ) {
            throw error;
          }
        };
        await expect(
          fake.store().remove(CONFIG_DIR, 'gateway-a'),
        ).rejects.toBeInstanceOf(MacosKeychainCredentialError);
        expect(kinds(fake)).not.toContain('default-keychain');
      }
    },
  );

  test.each([
    ['a timeout', securityError('', null)],
    ['a timeout after the no-default message', securityError(NO_DEFAULT, null)],
    [
      'a missing default Keychain file',
      securityError(
        'security: SecKeychainCopyDefault: The specified keychain could not be found.\n',
        1,
      ),
    ],
    [
      'a locked or denied Keychain',
      securityError(
        'security: SecKeychainCopyDefault: User interaction is not allowed.\n',
        1,
      ),
    ],
    ['an unknown exit code', securityError(NO_DEFAULT, 2)],
    [
      'extra output',
      securityError(`${NO_DEFAULT}\nsecurity: something else\n`, 1),
    ],
    ['an error without security output', new Error('spawn EACCES')],
  ])(
    'a default-Keychain probe that fails otherwise keeps the Keychain path: %s',
    async (_label, error) => {
      const fake = freshNoDefault();
      fake.beforeRequest = (request) => {
        if (request.args[0] === 'default-keychain') throw error;
      };
      await expect(
        fake.store().reconcile(CONFIG_DIR, {
          providerId: 'official-a',
          claudeAiOauth: OAUTH,
        }),
      ).rejects.toBeInstanceOf(MacosKeychainCredentialError);
      expect(fake.failedCreates).toEqual([OWNER]);
    },
  );

  test('a failed read still fails closed without probing', async () => {
    const fake = freshNoDefault();
    fake.failReads = true;
    await expect(
      fake.store().remove(CONFIG_DIR, 'gateway-a'),
    ).rejects.toBeInstanceOf(MacosKeychainCredentialError);
    await expect(
      fake.store().reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
      }),
    ).rejects.toBeInstanceOf(MacosKeychainCredentialError);
    expect(kinds(fake)).not.toContain('default-keychain');
  });
});

describe('Keychain claudeAiOauth cleared by Claude Code', () => {
  beforeEach(() => warnMock.mockClear());

  test('recognizes only fully blanked OAuth values as cleared', () => {
    expect(isClearedClaudeAiOauth(CLEARED_BY_CLAUDE_CODE)).toBe(true);
    expect(isClearedClaudeAiOauth({})).toBe(true);
    expect(isClearedClaudeAiOauth({ accessToken: '', refreshToken: '' })).toBe(
      true,
    );
    for (const notCleared of [
      null,
      'cleared',
      [],
      OAUTH,
      { ...CLEARED_BY_CLAUDE_CODE, accessToken: 'sk-ant-oat01-left' },
      { ...CLEARED_BY_CLAUDE_CODE, refreshToken: 'sk-ant-ort01-left' },
      { ...CLEARED_BY_CLAUDE_CODE, expiresAt: OAUTH.expiresAt },
      { ...CLEARED_BY_CLAUDE_CODE, accessToken: null },
      { ...CLEARED_BY_CLAUDE_CODE, expiresAt: '0' },
    ]) {
      expect(isClearedClaudeAiOauth(notCleared)).toBe(false);
    }
  });

  test('replaces a cleared item with the selected provider and preserves MCP OAuth', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
    const mcpOAuth = { plugin: { clientId: 'mcp-client', token: 'mcp-token' } };
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: CLEARED_BY_CLAUDE_CODE, mcpOAuth }),
    );
    // Ownership still points at the revoked account, fingerprinted at the
    // credential HappyClaw last confirmed for it.
    fake.items.set(
      ownershipService,
      JSON.stringify({
        version: 1,
        providerId: 'revoked-account',
        credentialFingerprint: 'f'.repeat(64),
      }),
    );

    const effective = await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: REFRESHED,
      folder: 'main',
    });

    expect(effective).toEqual(normalizeClaudeAiOauth(REFRESHED));
    const stored = JSON.parse(fake.items.get(service)!);
    expect(stored.claudeAiOauth).toEqual(normalizeClaudeAiOauth(REFRESHED));
    expect(stored.mcpOAuth).toEqual(mcpOAuth);
    const ownership = JSON.parse(fake.items.get(ownershipService)!);
    expect(ownership.providerId).toBe('official-b');
    expect(ownership.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(ownership.credentialFingerprint).not.toBe('f'.repeat(64));

    expect(warnMock).toHaveBeenCalledTimes(1);
    const [context, message] = warnMock.mock.calls[0];
    expect(context).toMatchObject({
      folder: 'main',
      previousProviderId: 'revoked-account',
      providerId: 'official-b',
      likelyRevoked: false,
    });
    expect(message).toContain('cleared by Claude Code');
    const logged = JSON.stringify(warnMock.mock.calls);
    expect(logged).not.toContain(REFRESHED.accessToken);
    expect(logged).not.toContain(REFRESHED.refreshToken);
    expect(logged).not.toContain('mcp-token');

    // The next spawn sees a normal, owned credential and stays quiet.
    warnMock.mockClear();
    await expect(
      fake.store().reconcile(CONFIG_DIR, {
        providerId: 'official-b',
        claudeAiOauth: REFRESHED,
        folder: 'main',
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(REFRESHED));
    expect(warnMock).not.toHaveBeenCalled();
  });

  test('replaces a cleared item even when the same provider still owns it', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH }));
    const store = fake.store();
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: CLEARED_BY_CLAUDE_CODE }),
    );

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(OAUTH));
    expect(JSON.parse(fake.items.get(service)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OAUTH),
    );
    // The restored credential is likely the revoked one; say so without tokens.
    expect(warnMock).toHaveBeenCalledTimes(1);
    const [context, message] = warnMock.mock.calls[0];
    expect(context).toMatchObject({
      previousProviderId: 'official-a',
      providerId: 'official-a',
      likelyRevoked: true,
    });
    expect(message).toContain('cleared by Claude Code');
    const logged = JSON.stringify(warnMock.mock.calls);
    expect(logged).not.toContain(OAUTH.accessToken);
    expect(logged).not.toContain(OAUTH.refreshToken);
  });

  test.each([
    ['only the access token blanked', { ...OAUTH, accessToken: '' }],
    ['only the refresh token blanked', { ...OAUTH, refreshToken: '' }],
    [
      'tokens blanked but expiry kept',
      { ...CLEARED_BY_CLAUDE_CODE, expiresAt: OAUTH.expiresAt },
    ],
    [
      'a token left behind',
      { ...CLEARED_BY_CLAUDE_CODE, refreshToken: 'sk-ant-ort01-left' },
    ],
    ['null tokens', { ...CLEARED_BY_CLAUDE_CODE, accessToken: null }],
  ])('still fails closed for partially blanked OAuth: %s', async (_, oauth) => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const original = JSON.stringify({ claudeAiOauth: oauth, mcpOAuth: {} });
    fake.items.set(service, original);

    await expect(
      fake.store().reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
      }),
    ).rejects.toThrow('incomplete or invalid');
    expect(fake.items.get(service)).toBe(original);
    expect(fake.items.has(claudeKeychainOwnershipServiceName(CONFIG_DIR))).toBe(
      false,
    );
  });

  test('still fails closed for corrupt payload or ownership JSON', async () => {
    const corruptPayload = new FakeKeychain();
    corruptPayload.items.set(
      claudeKeychainServiceName(CONFIG_DIR),
      '{"claudeAiOauth":',
    );
    await expect(
      corruptPayload.store().reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
      }),
    ).rejects.toThrow('not valid JSON');

    const corruptOwnership = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const original = JSON.stringify({
      claudeAiOauth: CLEARED_BY_CLAUDE_CODE,
    });
    corruptOwnership.items.set(service, original);
    corruptOwnership.items.set(
      claudeKeychainOwnershipServiceName(CONFIG_DIR),
      '{"version":1,',
    );
    await expect(
      corruptOwnership.store().reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH,
      }),
    ).rejects.toThrow('ownership payload is not valid JSON');
    expect(corruptOwnership.items.get(service)).toBe(original);
  });

  test('valid credentials owned by another provider follow the unchanged switch path', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH, mcpOAuth: { keep: 1 } }),
    );
    await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH,
    });
    const persist = vi.fn(() => true);

    await expect(
      fake.store().reconcile(CONFIG_DIR, {
        providerId: 'official-b',
        claudeAiOauth: REFRESHED,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(REFRESHED));
    expect(persist).not.toHaveBeenCalled();
    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      claudeAiOauth: normalizeClaudeAiOauth(REFRESHED),
      mcpOAuth: { keep: 1 },
    });
    expect(warnMock).not.toHaveBeenCalled();
  });

  test('merge treats a cleared value as absent and keeps other fields', () => {
    const merged = mergeClaudeKeychainPayload(
      JSON.stringify({
        claudeAiOauth: CLEARED_BY_CLAUDE_CODE,
        mcpOAuth: { keep: true },
      }),
      OAUTH,
    );
    expect(JSON.parse(merged!)).toEqual({
      claudeAiOauth: normalizeClaudeAiOauth(OAUTH),
      mcpOAuth: { keep: true },
    });
  });
});

describe('previous-owner Keychain refresh harvest', () => {
  const OAUTH_A = {
    accessToken: 'sk-ant-oat01-a-1',
    refreshToken: 'sk-ant-ort01-a-1',
    expiresAt: 1_900_000_000_000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  };
  const REFRESHED_A = {
    accessToken: 'sk-ant-oat01-a-3',
    refreshToken: 'sk-ant-ort01-a-3',
    expiresAt: 1_900_008_000_000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  };
  const OAUTH_B = {
    accessToken: 'sk-ant-oat01-b-1',
    refreshToken: 'sk-ant-ort01-b-1',
    expiresAt: 1_900_000_000_000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  };

  function harvestStore(initial: Record<string, typeof OAUTH_A>) {
    const providers = new Map(
      Object.entries(initial).map(([id, oauth]) => [
        id,
        normalizeClaudeAiOauth(oauth),
      ]),
    );
    const snap = (oauth: typeof OAUTH_A) =>
      JSON.stringify(normalizeClaudeAiOauth(oauth));
    return {
      providers,
      previousOwner: {
        loadProviderCredentials: (id: string) => providers.get(id) ?? null,
        persistProviderRefresh: (
          id: string,
          expected: typeof OAUTH_A,
          refreshed: typeof OAUTH_A,
        ) => {
          const cur = providers.get(id);
          if (!cur || snap(cur) !== snap(expected)) return false;
          providers.set(id, normalizeClaudeAiOauth(refreshed));
          return true;
        },
      },
    };
  }

  test('A then B then A: harvest saves rotated refresh and logs sanitized info', async () => {
    log.warn.mockClear();
    log.info.mockClear();
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
    const { providers, previousOwner } = harvestStore({
      'official-a': OAUTH_A,
      'official-b': OAUTH_B,
    });

    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner,
    });
    // SDK refreshed A in the Keychain between spawns.
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED_A, mcpOAuth: { keep: true } }),
    );
    const writeTrace: Array<{ service: string; payload: any }> = [];
    fake.beforeRequest = (req) => {
      if (req.args[0] === '-i' && req.stdin) {
        const parsed = parseInteractiveWrite(req.stdin);
        writeTrace.push({
          service: parsed.service,
          payload: JSON.parse(parsed.payload),
        });
      }
    };

    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: OAUTH_B,
      previousOwner,
    });
    expect(providers.get('official-a')).toEqual(
      normalizeClaudeAiOauth(REFRESHED_A),
    );
    expect(JSON.parse(fake.items.get(service)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OAUTH_B),
    );
    expect(JSON.parse(fake.items.get(service)!).mcpOAuth).toEqual({
      keep: true,
    });

    // Ownership fingerprint must be cleared before writing B's token, then
    // updated to B's target fingerprint afterwards.
    expect(writeTrace).toHaveLength(3);
    expect(writeTrace[0]).toEqual({
      service: ownershipService,
      payload: {
        version: 1,
        providerId: 'official-b',
        credentialFingerprint: null,
      },
    });
    expect(writeTrace[1].service).toBe(service);
    expect(writeTrace[1].payload.claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OAUTH_B),
    );
    expect(writeTrace[2].service).toBe(ownershipService);
    expect(writeTrace[2].payload.providerId).toBe('official-b');
    expect(writeTrace[2].payload.credentialFingerprint).toMatch(
      /^[0-9a-f]{64}$/,
    );

    // Sanitized info log emitted without leaking tokens.
    expect(log.info).toHaveBeenCalledTimes(1);
    const infoSerialized = JSON.stringify(log.info.mock.calls);
    expect(infoSerialized).toContain('official-a');
    expect(infoSerialized).not.toContain(REFRESHED_A.accessToken);
    expect(infoSerialized).not.toContain(REFRESHED_A.refreshToken);
    expect(infoSerialized).not.toContain(OAUTH_A.accessToken);
    expect(infoSerialized).not.toContain(OAUTH_A.refreshToken);

    // Third turn: A comes back with the harvested refresh.
    fake.beforeRequest = undefined;
    const persistA = vi.fn(() => true);
    const effective = await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: providers.get('official-a')!,
      persistRefreshedCredentials: persistA,
      previousOwner,
    });
    expect(effective).toEqual(normalizeClaudeAiOauth(REFRESHED_A));
    expect(persistA).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('reconcile clears old ownership fingerprint before Keychain write even if write fails', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
    const { providers, previousOwner } = harvestStore({
      'official-a': OAUTH_A,
      'official-b': OAUTH_B,
    });

    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner,
    });
    fake.items.set(service, JSON.stringify({ claudeAiOauth: REFRESHED_A }));

    fake.beforeRequest = (req) => {
      if (req.args[0] === '-i' && req.stdin) {
        const parsed = parseInteractiveWrite(req.stdin);
        if (parsed.service === service) {
          throw new Error('simulated keychain write failure');
        }
      }
    };

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-b',
        claudeAiOauth: OAUTH_B,
        previousOwner,
      }),
    ).rejects.toThrow();

    // A's refresh was harvested and ownership was cleared before the failed write.
    expect(providers.get('official-a')).toEqual(
      normalizeClaudeAiOauth(REFRESHED_A),
    );
    expect(JSON.parse(fake.items.get(ownershipService)!)).toEqual({
      version: 1,
      providerId: 'official-b',
      credentialFingerprint: null,
    });
  });

  test('after a failed switch write, the next launch of that provider writes its token', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
    const { previousOwner } = harvestStore({
      'official-a': OAUTH_A,
      'official-b': OAUTH_B,
    });
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH_A }));
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner,
    });
    fake.beforeRequest = (req) => {
      if (
        req.args[0] === '-i' &&
        req.stdin &&
        parseInteractiveWrite(req.stdin).service === service
      ) {
        throw new Error('simulated keychain write failure');
      }
    };
    const switchToB = () =>
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-b',
        claudeAiOauth: OAUTH_B,
        previousOwner,
      });
    await expect(switchToB()).rejects.toThrow();
    expect(JSON.parse(fake.items.get(service)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OAUTH_A),
    );

    fake.beforeRequest = undefined;
    await expect(switchToB()).resolves.toEqual(normalizeClaudeAiOauth(OAUTH_B));
    expect(JSON.parse(fake.items.get(service)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OAUTH_B),
    );
    expect(JSON.parse(fake.items.get(ownershipService)!)).toEqual({
      version: 1,
      providerId: 'official-b',
      credentialFingerprint: expect.any(String),
    });
    await expect(switchToB()).resolves.toEqual(normalizeClaudeAiOauth(OAUTH_B));
  });

  test('a provider holding the item unconfirmed adopts an SDK refresh of its own token', async () => {
    const fake = new FakeKeychain();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const refreshedB = {
      ...OAUTH_B,
      accessToken: 'sk-ant-oat01-b-2',
      expiresAt: OAUTH_B.expiresAt + 3_600_000,
    };
    fake.items.set(service, JSON.stringify({ claudeAiOauth: refreshedB }));
    fake.items.set(
      claudeKeychainOwnershipServiceName(CONFIG_DIR),
      JSON.stringify({
        version: 1,
        providerId: 'official-b',
        credentialFingerprint: null,
      }),
    );
    const persist = vi.fn(() => true);
    const effective = await fake.store().reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: OAUTH_B,
      persistRefreshedCredentials: persist,
    });
    expect(effective).toEqual(normalizeClaudeAiOauth(refreshedB));
    expect(persist).toHaveBeenCalledWith(
      normalizeClaudeAiOauth(OAUTH_B),
      normalizeClaudeAiOauth(refreshedB),
    );
    expect(JSON.parse(fake.items.get(service)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(refreshedB),
    );
  });

  test('remove() after A refreshed harvests into A before stripping (cross-provider)', async () => {
    log.warn.mockClear();
    log.info.mockClear();
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const { providers, previousOwner } = harvestStore({
      'official-a': OAUTH_A,
    });

    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner,
    });
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: REFRESHED_A,
        mcpOAuth: { keep: 'mcp' },
      }),
    );

    await store.remove(CONFIG_DIR, 'gateway-custom', previousOwner);
    expect(providers.get('official-a')).toEqual(
      normalizeClaudeAiOauth(REFRESHED_A),
    );
    const payload = JSON.parse(fake.items.get(service)!);
    expect(payload.claudeAiOauth).toBeUndefined();
    expect(payload.mcpOAuth).toEqual({ keep: 'mcp' });
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('remove() with the same providerId still harvests SDK refresh (e.g. API key / baseURL override)', async () => {
    log.warn.mockClear();
    log.info.mockClear();
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const { providers, previousOwner } = harvestStore({
      'official-a': OAUTH_A,
    });

    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner,
    });
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: REFRESHED_A,
        mcpOAuth: { keep: 'same-provider' },
      }),
    );

    await store.remove(CONFIG_DIR, 'official-a', previousOwner);
    expect(providers.get('official-a')).toEqual(
      normalizeClaudeAiOauth(REFRESHED_A),
    );
    const payload = JSON.parse(fake.items.get(service)!);
    expect(payload.claudeAiOauth).toBeUndefined();
    expect(payload.mcpOAuth).toEqual({ keep: 'same-provider' });
    expect(log.info).toHaveBeenCalledTimes(1);
    const infoSerialized = JSON.stringify(log.info.mock.calls);
    expect(infoSerialized).not.toContain(REFRESHED_A.accessToken);
    expect(infoSerialized).not.toContain(REFRESHED_A.refreshToken);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('harvest callback errors are tolerated: warn is logged and reconcile/remove still complete', async () => {
    log.warn.mockClear();
    const fake1 = new FakeKeychain();
    const store1 = fake1.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    await store1.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
    });
    fake1.items.set(service, JSON.stringify({ claudeAiOauth: REFRESHED_A }));

    // loadProviderCredentials throws during cross-provider reconcile
    const effective = await store1.reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: OAUTH_B,
      previousOwner: {
        loadProviderCredentials: () => {
          throw new Error('config file unreadable');
        },
        persistProviderRefresh: vi.fn(() => true),
      },
    });
    expect(effective).toEqual(normalizeClaudeAiOauth(OAUTH_B));
    expect(JSON.parse(fake1.items.get(service)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OAUTH_B),
    );
    expect(log.warn).toHaveBeenCalled();

    // persistProviderRefresh rejects during remove()
    log.warn.mockClear();
    const fake2 = new FakeKeychain();
    const store2 = fake2.store();
    await store2.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
    });
    fake2.items.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED_A, mcpOAuth: { keep: 1 } }),
    );
    await store2.remove(CONFIG_DIR, 'official-a', {
      loadProviderCredentials: () => normalizeClaudeAiOauth(OAUTH_A),
      persistProviderRefresh: async () => {
        throw new Error('disk full');
      },
    });
    const stripped = JSON.parse(fake2.items.get(service)!);
    expect(stripped.claudeAiOauth).toBeUndefined();
    expect(stripped.mcpOAuth).toEqual({ keep: 1 });
    expect(log.warn).toHaveBeenCalled();
  });

  async function pendingRefreshState(grantId?: string | null) {
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH_A, mcpOAuth: { keep: true } }),
    );
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      ...(grantId !== undefined ? { grantId } : {}),
    });
    const ownership = fake.items.get(ownershipService)!;
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: REFRESHED_A,
        mcpOAuth: { keep: true },
      }),
    );
    return { fake, store, service, ownershipService, ownership };
  }

  test.each([undefined, { preserveOnHarvestFailure: true }])(
    'cleanup records no owner when there is no login and no record (%o)',
    async (options) => {
      const service = claudeKeychainServiceName(CONFIG_DIR);
      const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
      const mcpOnly = JSON.stringify({ mcpOAuth: { keep: true } });
      for (const item of [undefined, mcpOnly]) {
        const fake = new FakeKeychain();
        if (item) fake.items.set(service, item);
        // Nothing is written, so a Keychain that refuses writes is no error.
        fake.failWrites = true;
        await fake.store().remove(CONFIG_DIR, 'next', undefined, options);
        expect(fake.items.get(service)).toBe(item);
        expect(fake.items.has(ownershipService)).toBe(false);
      }

      // An unreadable record is not a missing one: it is replaced, or every
      // later OAuth launch would fail on it.
      const fake = new FakeKeychain();
      fake.items.set(service, mcpOnly);
      fake.items.set(ownershipService, '{not-json');
      const run = fake.store().remove(CONFIG_DIR, 'next', undefined, options);
      if (!options) {
        await expect(run).rejects.toThrow(MacosKeychainCredentialError);
        return;
      }
      await run;
      expect(JSON.parse(fake.items.get(ownershipService)!)).toMatchObject({
        providerId: 'next',
        credentialFingerprint: null,
      });
    },
  );

  test.each([
    [
      'load failure',
      () => {
        throw new Error('config file unreadable');
      },
      vi.fn(() => true),
    ],
    [
      'persist failure',
      () => normalizeClaudeAiOauth(OAUTH_A),
      async () => {
        throw new Error('disk full');
      },
    ],
    [
      'persist CAS mismatch',
      () => normalizeClaudeAiOauth(OAUTH_A),
      () => false,
    ],
  ] as const)(
    '%s preserves credentials and ownership for API-key cleanup',
    async (_name, load, persist) => {
      log.warn.mockClear();
      const { fake, store, service, ownershipService, ownership } =
        await pendingRefreshState();

      await store.remove(
        CONFIG_DIR,
        'official-api-key',
        {
          loadProviderCredentials: load,
          persistProviderRefresh: persist,
        },
        { preserveOnHarvestFailure: true },
      );

      expect(JSON.parse(fake.items.get(service)!)).toEqual({
        claudeAiOauth: normalizeClaudeAiOauth(REFRESHED_A),
        mcpOAuth: { keep: true },
      });
      expect(fake.items.get(ownershipService)).toBe(ownership);
      expect(log.warn).toHaveBeenCalled();
    },
  );

  test('unknown ownership is preserved for API-key cleanup', async () => {
    log.warn.mockClear();
    const { fake, store, service, ownershipService } =
      await pendingRefreshState();
    fake.items.set(ownershipService, '{not-json');

    await store.remove(CONFIG_DIR, 'official-api-key', undefined, {
      preserveOnHarvestFailure: true,
    });

    expect(JSON.parse(fake.items.get(service)!)).toMatchObject({
      claudeAiOauth: normalizeClaudeAiOauth(REFRESHED_A),
    });
    expect(fake.items.get(ownershipService)).toBe('{not-json');
    expect(log.warn).toHaveBeenCalled();
  });

  test('Claude Code cleared OAuth is treated as no live credential during API-key cleanup', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH_A, mcpOAuth: { keep: true } }),
    );
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
    });
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: CLEARED_BY_CLAUDE_CODE,
        mcpOAuth: { keep: true },
      }),
    );

    await store.remove(CONFIG_DIR, 'official-api-key', undefined, {
      preserveOnHarvestFailure: true,
    });

    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      mcpOAuth: { keep: true },
    });
    expect(JSON.parse(fake.items.get(ownershipService)!)).toMatchObject({
      providerId: 'official-api-key',
      credentialFingerprint: null,
    });
  });

  test('an unmapped owner is preserved even when the Keychain credential is unchanged', async () => {
    log.warn.mockClear();
    const { fake, store, service, ownershipService, ownership } =
      await pendingRefreshState();
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH_A, mcpOAuth: { keep: true } }),
    );

    await store.remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () => null,
        persistProviderRefresh: () => true,
      },
      { preserveOnHarvestFailure: true },
    );

    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      claudeAiOauth: normalizeClaudeAiOauth(OAUTH_A),
      mcpOAuth: { keep: true },
    });
    expect(fake.items.get(ownershipService)).toBe(ownership);
    expect(log.warn).toHaveBeenCalled();
  });

  test('a known distinct provider login makes an older Keychain credential safe to strip', async () => {
    const { fake, store, service } = await pendingRefreshState('old-grant');
    const newerProviderLogin = {
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-a-new-login',
      refreshToken: 'sk-ant-ort01-a-new-login',
      expiresAt: REFRESHED_A.expiresAt + 3_600_000,
    };

    await store.remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () =>
          normalizeClaudeAiOauth(newerProviderLogin),
        persistProviderRefresh: () => false,
        providerOAuthGrantIdIfCurrent: () => 'new-grant',
      },
      { preserveOnHarvestFailure: true },
    );

    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      mcpOAuth: { keep: true },
    });
  });

  test('an already persisted provider payload is safe to strip even with stale ownership', async () => {
    const { fake, store, service } = await pendingRefreshState();

    await store.remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () => normalizeClaudeAiOauth(REFRESHED_A),
        persistProviderRefresh: () => false,
      },
      { preserveOnHarvestFailure: true },
    );

    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      mcpOAuth: { keep: true },
    });
  });

  test('a newer provider credential supersedes an unchanged Keychain payload', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH_A }));
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
    });
    const newerProviderLogin = {
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-a-new-login-2',
      refreshToken: 'sk-ant-ort01-a-new-login-2',
      expiresAt: OAUTH_A.expiresAt + 3_600_000,
    };

    await store.remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () =>
          normalizeClaudeAiOauth(newerProviderLogin),
        persistProviderRefresh: () => false,
      },
      { preserveOnHarvestFailure: true },
    );

    expect(JSON.parse(fake.items.get(service)!)).toEqual({});
  });

  test('a newer Keychain credential remains for a later OAuth conflict check', async () => {
    const { fake, store, service, ownershipService, ownership } =
      await pendingRefreshState();
    const providerLogin = {
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-a-old-login',
      refreshToken: 'sk-ant-ort01-a-old-login',
      expiresAt: REFRESHED_A.expiresAt - 3_600_000,
    };

    await store.remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () => normalizeClaudeAiOauth(providerLogin),
        persistProviderRefresh: () => false,
      },
      { preserveOnHarvestFailure: true },
    );

    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      claudeAiOauth: normalizeClaudeAiOauth(REFRESHED_A),
      mcpOAuth: { keep: true },
    });
    expect(fake.items.get(ownershipService)).toBe(ownership);
  });

  test('equal-expiry token changes remain when API-key harvest cannot prove persistence', async () => {
    log.warn.mockClear();
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH_A }));
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
    });
    const ownership = fake.items.get(ownershipService)!;
    const equalExpiryRewrite = {
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-a-equal-expiry-rewrite',
      refreshToken: 'sk-ant-ort01-a-equal-expiry-rewrite',
    };
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: equalExpiryRewrite,
        mcpOAuth: { keep: true },
      }),
    );

    await store.remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () => normalizeClaudeAiOauth(OAUTH_A),
        persistProviderRefresh: () => true,
      },
      { preserveOnHarvestFailure: true },
    );

    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      claudeAiOauth: normalizeClaudeAiOauth(equalExpiryRewrite),
      mcpOAuth: { keep: true },
    });
    expect(fake.items.get(ownershipService)).toBe(ownership);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const warned = JSON.stringify(log.warn.mock.calls);
    expect(warned).not.toContain(equalExpiryRewrite.accessToken);
    expect(warned).not.toContain(equalExpiryRewrite.refreshToken);
  });

  test.each([
    ['earlier', OAUTH_A.expiresAt - 1],
    ['equal', OAUTH_A.expiresAt],
    ['zero', 0],
  ] as const)(
    'provider-only update is authoritative with %s expiry',
    async (_label, expiresAt) => {
      log.warn.mockClear();
      const { fake, store, service, ownershipService } =
        await pendingRefreshState('old-grant');
      const providerUpdate = normalizeClaudeAiOauth({
        ...OAUTH_A,
        accessToken: `sk-ant-oat01-a-provider-${_label}`,
        refreshToken: `sk-ant-ort01-a-provider-${_label}`,
        expiresAt,
      });
      fake.items.set(
        service,
        JSON.stringify({ claudeAiOauth: OAUTH_A, mcpOAuth: { keep: true } }),
      );

      await store.remove(
        CONFIG_DIR,
        'official-api-key',
        {
          loadProviderCredentials: () => providerUpdate,
          persistProviderRefresh: vi.fn(() => false),
        },
        { preserveOnHarvestFailure: true },
      );

      expect(JSON.parse(fake.items.get(service)!)).toEqual({
        mcpOAuth: { keep: true },
      });
      expect(JSON.parse(fake.items.get(ownershipService)!)).toMatchObject({
        providerId: 'official-api-key',
        credentialFingerprint: null,
      });
      expect(log.warn).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['earlier', OAUTH_A.expiresAt - 1],
    ['equal', OAUTH_A.expiresAt],
    ['zero', 0],
  ] as const)(
    'Keychain-only update with %s expiry is preserved',
    async (_label, expiresAt) => {
      log.warn.mockClear();
      const { fake, store, service, ownershipService, ownership } =
        await pendingRefreshState('old-grant');
      const keychainUpdate = normalizeClaudeAiOauth({
        ...OAUTH_A,
        accessToken: `sk-ant-oat01-a-keychain-${_label}`,
        refreshToken: `sk-ant-ort01-a-keychain-${_label}`,
        expiresAt,
      });
      fake.items.set(
        service,
        JSON.stringify({
          claudeAiOauth: keychainUpdate,
          mcpOAuth: { keep: true },
        }),
      );
      const persist = vi.fn(() => true);

      await store.remove(
        CONFIG_DIR,
        'official-api-key',
        {
          loadProviderCredentials: () => normalizeClaudeAiOauth(OAUTH_A),
          persistProviderRefresh: persist,
        },
        { preserveOnHarvestFailure: true },
      );

      expect(fake.items.get(service)).toBe(
        JSON.stringify({
          claudeAiOauth: keychainUpdate,
          mcpOAuth: { keep: true },
        }),
      );
      expect(fake.items.get(ownershipService)).toBe(ownership);
      expect(persist).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledTimes(1);
    },
  );

  test('same-generation two-sided changes preserve both stores even when provider expires later', async () => {
    log.warn.mockClear();
    const { fake, store, service, ownershipService, ownership } =
      await pendingRefreshState('same-grant');
    const providerRenewal = normalizeClaudeAiOauth({
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-a-same-grant-renewal',
      refreshToken: 'sk-ant-ort01-a-same-grant-renewal',
      expiresAt: REFRESHED_A.expiresAt + 1_000,
    });
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED_A, mcpOAuth: { keep: true } }),
    );
    const previousOwner = {
      loadProviderCredentials: () => providerRenewal,
      persistProviderRefresh: vi.fn(() => true),
      providerOAuthGrantIdIfCurrent: vi.fn(() => 'same-grant'),
    };

    await store.remove(CONFIG_DIR, 'official-api-key', previousOwner, {
      preserveOnHarvestFailure: true,
    });

    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      claudeAiOauth: normalizeClaudeAiOauth(REFRESHED_A),
      mcpOAuth: { keep: true },
    });
    expect(fake.items.get(ownershipService)).toBe(ownership);
    expect(previousOwner.providerOAuthGrantIdIfCurrent).toHaveBeenCalledWith(
      'official-a',
      providerRenewal,
    );
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['known old marker', 'old-grant', 'old-grant', false],
    ['known null marker', null, null, false],
    ['unknown provider marker', 'old-grant', undefined, false],
    ['unknown ownership marker', undefined, 'new-grant', false],
    ['distinct known markers', 'old-grant', 'new-grant', true],
    ['known null replaced by new marker', null, 'new-grant', true],
  ] as const)(
    'two-sided changes require distinct known grants: %s',
    async (_label, ownershipGrant, providerGrant, shouldStrip) => {
      log.warn.mockClear();
      const { fake, store, service, ownershipService, ownership } =
        await pendingRefreshState(ownershipGrant);
      const providerUpdate = normalizeClaudeAiOauth({
        ...OAUTH_A,
        accessToken: `sk-ant-oat01-a-two-sided-${_label}`,
        refreshToken: `sk-ant-ort01-a-two-sided-${_label}`,
        expiresAt: 0,
      });
      fake.items.set(
        service,
        JSON.stringify({
          claudeAiOauth: REFRESHED_A,
          mcpOAuth: { keep: true },
        }),
      );
      const previousOwner = {
        loadProviderCredentials: () => providerUpdate,
        persistProviderRefresh: vi.fn(() => true),
        providerOAuthGrantIdIfCurrent: vi.fn(() => providerGrant),
      };

      await store.remove(CONFIG_DIR, 'official-api-key', previousOwner, {
        preserveOnHarvestFailure: true,
      });

      if (shouldStrip) {
        expect(JSON.parse(fake.items.get(service)!)).toEqual({
          mcpOAuth: { keep: true },
        });
        expect(log.warn).not.toHaveBeenCalled();
      } else {
        expect(JSON.parse(fake.items.get(service)!)).toEqual({
          claudeAiOauth: normalizeClaudeAiOauth(REFRESHED_A),
          mcpOAuth: { keep: true },
        });
        expect(fake.items.get(ownershipService)).toBe(ownership);
        expect(log.warn).toHaveBeenCalledTimes(1);
      }
    },
  );

  test('an expected-but-stale provider snapshot returns undefined and preserves both stores', async () => {
    log.warn.mockClear();
    const { fake, store, service, ownershipService, ownership } =
      await pendingRefreshState('old-grant');
    const providerUpdate = normalizeClaudeAiOauth({
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-a-stale-snapshot',
      refreshToken: 'sk-ant-ort01-a-stale-snapshot',
      expiresAt: 0,
    });
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: REFRESHED_A, mcpOAuth: { keep: true } }),
    );
    const snapshot = vi.fn(() => undefined);

    await store.remove(
      CONFIG_DIR,
      'official-api-key',
      {
        loadProviderCredentials: () => providerUpdate,
        persistProviderRefresh: vi.fn(() => true),
        providerOAuthGrantIdIfCurrent: snapshot,
      },
      { preserveOnHarvestFailure: true },
    );

    expect(snapshot).toHaveBeenCalledWith('official-a', providerUpdate);
    expect(JSON.parse(fake.items.get(service)!)).toEqual({
      claudeAiOauth: normalizeClaudeAiOauth(REFRESHED_A),
      mcpOAuth: { keep: true },
    });
    expect(fake.items.get(ownershipService)).toBe(ownership);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('Keychain read and write failures still reject API-key cleanup', async () => {
    const readFailure = await pendingRefreshState();
    readFailure.fake.failReads = true;
    await expect(
      readFailure.store.remove(CONFIG_DIR, 'official-api-key', undefined, {
        preserveOnHarvestFailure: true,
      }),
    ).rejects.toThrow(MacosKeychainCredentialError);

    const writeFailure = await pendingRefreshState();
    writeFailure.fake.failWrites = true;
    await expect(
      writeFailure.store.remove(
        CONFIG_DIR,
        'official-api-key',
        {
          loadProviderCredentials: () => normalizeClaudeAiOauth(OAUTH_A),
          persistProviderRefresh: () => true,
        },
        { preserveOnHarvestFailure: true },
      ),
    ).rejects.toThrow(MacosKeychainCredentialError);
  });

  test('CAS mismatch / stale expiresAt: not saved, warned, B still runs', async () => {
    log.warn.mockClear();
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const { providers, previousOwner } = harvestStore({
      'official-a': OAUTH_A,
      'official-b': OAUTH_B,
    });

    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner,
    });
    fake.items.set(service, JSON.stringify({ claudeAiOauth: REFRESHED_A }));
    // Admin updated A's store since ownership was written — CAS must decline.
    providers.set(
      'official-a',
      normalizeClaudeAiOauth({
        ...OAUTH_A,
        accessToken: 'sk-ant-oat01-a-admin-update',
        refreshToken: 'sk-ant-ort01-a-admin-update',
      }),
    );

    const effective = await store.reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: OAUTH_B,
      previousOwner,
    });
    expect(effective).toEqual(normalizeClaudeAiOauth(OAUTH_B));
    expect(providers.get('official-a')!.accessToken).toBe(
      'sk-ant-oat01-a-admin-update',
    );
    expect(log.warn).toHaveBeenCalled();

    // Stale / non-extending rewrite: no harvest, no overwrite of store.
    log.warn.mockClear();
    const { providers: providers2, previousOwner: harvest2 } = harvestStore({
      'official-a': OAUTH_A,
      'official-b': OAUTH_B,
    });
    const fake2 = new FakeKeychain();
    const store2 = fake2.store();
    const service2 = claudeKeychainServiceName(CONFIG_DIR);
    await store2.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner: harvest2,
    });
    const notNewer = {
      ...OAUTH_A,
      accessToken: 'sk-ant-oat01-a-rewritten',
      refreshToken: 'sk-ant-ort01-a-rewritten',
      expiresAt: OAUTH_A.expiresAt, // not later
    };
    fake2.items.set(service2, JSON.stringify({ claudeAiOauth: notNewer }));
    await store2.reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: OAUTH_B,
      previousOwner: harvest2,
    });
    expect(providers2.get('official-a')).toEqual(
      normalizeClaudeAiOauth(OAUTH_A),
    );
    expect(JSON.parse(fake2.items.get(service2)!).claudeAiOauth).toEqual(
      normalizeClaudeAiOauth(OAUTH_B),
    );
    expect(log.warn).toHaveBeenCalled();
  });

  test('sticky same-provider refresh path still persists via persistRefreshedCredentials', async () => {
    log.warn.mockClear();
    const fake = new FakeKeychain();
    const store = fake.store();
    const service = claudeKeychainServiceName(CONFIG_DIR);
    const { previousOwner } = harvestStore({ 'official-a': OAUTH_A });
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      previousOwner,
    });
    fake.items.set(service, JSON.stringify({ claudeAiOauth: REFRESHED_A }));
    const persist = vi.fn(() => true);
    const effective = await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      persistRefreshedCredentials: persist,
      previousOwner,
    });
    expect(effective).toEqual(normalizeClaudeAiOauth(REFRESHED_A));
    expect(persist).toHaveBeenCalledOnce();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

// A conversation on an OAuth connection (A) moves to an API-key connection,
// which neither reconciles nor strips the Keychain item, so A still owns it.
// Claude Code keeps refreshing A's leftover token there during that run. If
// A's stored credentials change meanwhile (a new sign-in), both sides have
// moved since HappyClaw's last confirmed write when the conversation returns
// to A. Which login each side holds (the provider's claudeOAuthGrantId) tells
// a new sign-in apart; expiry times do not.
describe('same-provider Keychain reconcile after both sides changed', () => {
  const HOUR = 3_600_000;
  const GRANT_A1 = 'a1a1a1a1a1a1a1a1';
  const GRANT_A2 = 'a2a2a2a2a2a2a2a2';
  const GRANT_B1 = 'b1b1b1b1b1b1b1b1';
  const OAUTH_A = {
    accessToken: 'sk-ant-oat01-a-login-1',
    refreshToken: 'sk-ant-ort01-a-login-1',
    expiresAt: 1_900_000_000_000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  };
  // Claude Code refreshed A's token in the Keychain during the API-key run.
  const KEYCHAIN_REFRESH_A = {
    ...OAUTH_A,
    accessToken: 'sk-ant-oat01-a-login-1-cli-refresh',
    refreshToken: 'sk-ant-ort01-a-login-1-cli-refresh',
    expiresAt: OAUTH_A.expiresAt + 7 * HOUR,
  };
  // A was signed in again afterwards (HappyClaw's own refresh of the stale
  // stored token was rejected with invalid_grant).
  const RELOGIN_A = {
    ...OAUTH_A,
    accessToken: 'sk-ant-oat01-a-login-2',
    refreshToken: 'sk-ant-ort01-a-login-2',
    expiresAt: OAUTH_A.expiresAt + 9 * HOUR,
  };
  // The host renewed A's first login (same grant) after the CLI refresh.
  const RENEWED_A = {
    ...OAUTH_A,
    accessToken: 'sk-ant-oat01-a-login-1-host-renewal',
    refreshToken: 'sk-ant-ort01-a-login-1-host-renewal',
    expiresAt: OAUTH_A.expiresAt + 9 * HOUR,
  };
  const OAUTH_B = {
    accessToken: 'sk-ant-oat01-b-1',
    refreshToken: 'sk-ant-ort01-b-1',
    expiresAt: 1_900_000_000_000,
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max',
  };
  const ALL_TOKENS = [
    OAUTH_A,
    KEYCHAIN_REFRESH_A,
    RELOGIN_A,
    RENEWED_A,
    OAUTH_B,
  ].flatMap((oauth) => [oauth.accessToken, oauth.refreshToken]);

  const service = claudeKeychainServiceName(CONFIG_DIR);
  const ownershipService = claudeKeychainOwnershipServiceName(CONFIG_DIR);

  function keychainOauth(fake: FakeKeychain): unknown {
    return JSON.parse(fake.items.get(service)!).claudeAiOauth;
  }

  function ownership(fake: FakeKeychain): {
    providerId: string;
    credentialFingerprint: string | null;
    grantId?: string | null;
  } {
    return JSON.parse(fake.items.get(ownershipService)!);
  }

  function writes(fake: FakeKeychain): SecurityRequest[] {
    return fake.requests.filter(
      (request) =>
        request.args[0] !== 'find-generic-password' &&
        request.args[0] !== 'default-keychain',
    );
  }

  /**
   * A launched on A, then a run on an API-key connection refreshed it.
   * Launching without a grantId leaves a record as written before logins
   * were recorded in it.
   */
  async function launchAThenCliRefresh(
    firstLaunch: { grantId?: string | null } = { grantId: GRANT_A1 },
  ) {
    const fake = new FakeKeychain();
    const store = fake.store();
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: OAUTH_A, mcpOAuth: { keep: 'mcp' } }),
    );
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      ...firstLaunch,
    });
    const confirmed = ownership(fake);
    fake.items.set(
      service,
      JSON.stringify({
        claudeAiOauth: KEYCHAIN_REFRESH_A,
        mcpOAuth: { keep: 'mcp' },
      }),
    );
    return { fake, store, confirmed };
  }

  test('normal switch: back to A with nothing refreshed is a no-op', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH_A }));
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
      grantId: GRANT_A1,
    });
    expect(ownership(fake).grantId).toBe(GRANT_A1);
    fake.requests.length = 0;
    const persist = vi.fn(() => true);

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH_A,
        grantId: GRANT_A1,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(OAUTH_A));
    expect(writes(fake)).toHaveLength(0);
    expect(persist).not.toHaveBeenCalled();
  });

  test('refreshed, then back to A: the CLI refresh is saved to A', async () => {
    const { store, fake } = await launchAThenCliRefresh();
    const persist = vi.fn(() => true);

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH_A,
        grantId: GRANT_A1,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(KEYCHAIN_REFRESH_A));
    expect(persist).toHaveBeenCalledWith(
      normalizeClaudeAiOauth(OAUTH_A),
      normalizeClaudeAiOauth(KEYCHAIN_REFRESH_A),
    );
    expect(keychainOauth(fake)).toEqual(KEYCHAIN_REFRESH_A);
    // A renewal keeps the login.
    expect(ownership(fake).grantId).toBe(GRANT_A1);
  });

  test('refreshed, then on to B: the CLI refresh is harvested into A first', async () => {
    const { store, fake } = await launchAThenCliRefresh();
    const stored = new Map([
      ['official-a', normalizeClaudeAiOauth(OAUTH_A)],
      ['official-b', normalizeClaudeAiOauth(OAUTH_B)],
    ]);
    const previousOwner = {
      loadProviderCredentials: (id: string) => stored.get(id) ?? null,
      persistProviderRefresh: (
        id: string,
        expected: typeof OAUTH_A,
        refreshed: typeof OAUTH_A,
      ) => {
        const current = stored.get(id);
        if (
          !current ||
          JSON.stringify(current) !==
            JSON.stringify(normalizeClaudeAiOauth(expected))
        ) {
          return false;
        }
        stored.set(id, normalizeClaudeAiOauth(refreshed));
        return true;
      },
    };

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-b',
        claudeAiOauth: OAUTH_B,
        grantId: GRANT_B1,
        previousOwner,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(OAUTH_B));
    expect(stored.get('official-a')).toEqual(
      normalizeClaudeAiOauth(KEYCHAIN_REFRESH_A),
    );
    expect(keychainOauth(fake)).toEqual(normalizeClaudeAiOauth(OAUTH_B));
    expect(ownership(fake)).toMatchObject({
      providerId: 'official-b',
      grantId: GRANT_B1,
    });
  });

  test('refreshed and signed in again, then back to A: the new sign-in starts', async () => {
    log.warn.mockClear();
    const { store, fake } = await launchAThenCliRefresh();
    const persist = vi.fn(() => true);
    const backToA = () =>
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
        persistRefreshedCredentials: persist,
      });

    await expect(backToA()).resolves.toEqual(normalizeClaudeAiOauth(RELOGIN_A));
    // The Keychain held a refresh of the login the sign-in replaced: it is
    // dropped, never written over the new sign-in.
    expect(persist).not.toHaveBeenCalled();
    expect(keychainOauth(fake)).toEqual(normalizeClaudeAiOauth(RELOGIN_A));
    expect(JSON.parse(fake.items.get(service)!).mcpOAuth).toEqual({
      keep: 'mcp',
    });
    expect(ownership(fake)).toMatchObject({
      providerId: 'official-a',
      grantId: GRANT_A2,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
    const warned = JSON.stringify(log.warn.mock.calls);
    for (const token of ALL_TOKENS) expect(warned).not.toContain(token);

    // Settled: the next launch is a no-op and later CLI refreshes of the new
    // sign-in take the ordinary refresh path again.
    fake.requests.length = 0;
    await expect(backToA()).resolves.toEqual(normalizeClaudeAiOauth(RELOGIN_A));
    expect(writes(fake)).toHaveLength(0);
    const refreshedRelogin = {
      ...RELOGIN_A,
      accessToken: 'sk-ant-oat01-a-login-2-cli-refresh',
      refreshToken: 'sk-ant-ort01-a-login-2-cli-refresh',
      expiresAt: RELOGIN_A.expiresAt + 8 * HOUR,
    };
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: refreshedRelogin }),
    );
    await expect(backToA()).resolves.toEqual(
      normalizeClaudeAiOauth(refreshedRelogin),
    );
    expect(persist).toHaveBeenCalledWith(
      normalizeClaudeAiOauth(RELOGIN_A),
      normalizeClaudeAiOauth(refreshedRelogin),
    );
  });

  test.each([
    ['pasted credentials exported before the CLI refresh', -HOUR],
    ['pasted credentials without an expiry', null],
  ])('a sign-in with %s still starts', async (_label, offsetFromKeychain) => {
    const { store, fake } = await launchAThenCliRefresh();
    // Pasted .credentials.json keeps its exported expiry (0 when missing),
    // which can be earlier than the Keychain refresh.
    const pasted = {
      ...RELOGIN_A,
      expiresAt:
        offsetFromKeychain === null
          ? 0
          : KEYCHAIN_REFRESH_A.expiresAt + offsetFromKeychain,
    };
    const persist = vi.fn(() => true);

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: pasted,
        grantId: GRANT_A2,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(pasted));
    expect(persist).not.toHaveBeenCalled();
    expect(keychainOauth(fake)).toEqual(normalizeClaudeAiOauth(pasted));
    expect(ownership(fake).grantId).toBe(GRANT_A2);
  });

  test('real conflict: the same login changed on both sides fails closed, even when the provider copy expires later', async () => {
    const { store, fake, confirmed } = await launchAThenCliRefresh();
    const persist = vi.fn(() => true);
    fake.requests.length = 0;
    // The provider's copy is a renewal of the same login, and its expiry is
    // later than the Keychain's: still no evidence either one is stale.
    const attempt = () =>
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RENEWED_A,
        grantId: GRANT_A1,
        persistRefreshedCredentials: persist,
      });

    const first = await attempt().catch((err: unknown) => err);
    expect(first).toBeInstanceOf(MacosKeychainCredentialConflictError);
    expect(first).toBeInstanceOf(MacosKeychainCredentialError);
    expect((first as Error).message).toContain('changed concurrently');
    // Deterministic: the same state gives the same answer, nothing written.
    await expect(attempt()).rejects.toBeInstanceOf(
      MacosKeychainCredentialConflictError,
    );
    expect(writes(fake)).toHaveLength(0);
    expect(persist).not.toHaveBeenCalled();
    expect(keychainOauth(fake)).toEqual(KEYCHAIN_REFRESH_A);
    expect(ownership(fake)).toEqual(confirmed);

    // Signing A in again, as the error tells the user, settles it.
    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(RELOGIN_A));
    expect(keychainOauth(fake)).toEqual(normalizeClaudeAiOauth(RELOGIN_A));
  });

  test('an unknown login for the launch credential fails closed', async () => {
    const { store, fake, confirmed } = await launchAThenCliRefresh();
    fake.requests.length = 0;

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        persistRefreshedCredentials: () => true,
      }),
    ).rejects.toBeInstanceOf(MacosKeychainCredentialConflictError);
    expect(writes(fake)).toHaveLength(0);
    expect(keychainOauth(fake)).toEqual(KEYCHAIN_REFRESH_A);
    expect(ownership(fake)).toEqual(confirmed);
  });

  test('a record from before logins were recorded: the conflict notes the current login, and the next sign-in settles it', async () => {
    const { store, fake, confirmed } = await launchAThenCliRefresh({});
    expect(confirmed).not.toHaveProperty('grantId');
    const persist = vi.fn(() => true);
    fake.requests.length = 0;
    // Nothing shows whether A was signed in again after that record.
    const attempt = () =>
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
        persistRefreshedCredentials: persist,
      });

    await expect(attempt()).rejects.toBeInstanceOf(
      MacosKeychainCredentialConflictError,
    );
    expect(keychainOauth(fake)).toEqual(KEYCHAIN_REFRESH_A);
    expect(ownership(fake)).toEqual({ ...confirmed, grantId: GRANT_A2 });
    expect(writes(fake)).toHaveLength(1);

    fake.requests.length = 0;
    await expect(attempt()).rejects.toBeInstanceOf(
      MacosKeychainCredentialConflictError,
    );
    expect(writes(fake)).toHaveLength(0);
    expect(persist).not.toHaveBeenCalled();

    const thirdLogin = {
      ...RELOGIN_A,
      accessToken: 'sk-ant-oat01-a-login-3',
      refreshToken: 'sk-ant-ort01-a-login-3',
    };
    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: thirdLogin,
        grantId: 'a3a3a3a3a3a3a3a3',
        persistRefreshedCredentials: persist,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(thirdLogin));
    expect(keychainOauth(fake)).toEqual(normalizeClaudeAiOauth(thirdLogin));
    expect(ownership(fake).grantId).toBe('a3a3a3a3a3a3a3a3');
  });

  test('a record from before logins were recorded learns the login on the next ordinary launch', async () => {
    const fake = new FakeKeychain();
    const store = fake.store();
    fake.items.set(service, JSON.stringify({ claudeAiOauth: OAUTH_A }));
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: OAUTH_A,
    });
    expect(ownership(fake)).not.toHaveProperty('grantId');
    fake.requests.length = 0;
    const launch = () =>
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH_A,
        grantId: GRANT_A1,
      });

    await launch();
    expect(writes(fake)).toHaveLength(1);
    expect(ownership(fake).grantId).toBe(GRANT_A1);
    fake.requests.length = 0;
    await launch();
    expect(writes(fake)).toHaveLength(0);

    // With the login recorded, a later sign-in replaces a stale refresh.
    fake.items.set(
      service,
      JSON.stringify({ claudeAiOauth: KEYCHAIN_REFRESH_A }),
    );
    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(RELOGIN_A));
  });

  test('a connection stored before logins were tracked (null) is told apart from its next sign-in', async () => {
    const { store, fake, confirmed } = await launchAThenCliRefresh({
      grantId: null,
    });
    expect(confirmed.grantId).toBeNull();

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RENEWED_A,
        grantId: null,
        persistRefreshedCredentials: () => true,
      }),
    ).rejects.toBeInstanceOf(MacosKeychainCredentialConflictError);
    expect(keychainOauth(fake)).toEqual(KEYCHAIN_REFRESH_A);

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
        persistRefreshedCredentials: () => true,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(RELOGIN_A));
    expect(ownership(fake).grantId).toBe(GRANT_A2);
  });

  test('other failures are not reported as a conflict', async () => {
    const fake = new FakeKeychain();
    fake.failReads = true;
    const err = await fake
      .store()
      .reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: OAUTH_A,
        grantId: GRANT_A1,
      })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(MacosKeychainCredentialError);
    expect(err).not.toBeInstanceOf(MacosKeychainCredentialConflictError);

    // A failed write while noting the login is a Keychain failure, not the
    // conflict, and leaves the record as it was.
    const legacy = await launchAThenCliRefresh({});
    legacy.fake.failWrites = true;
    const writeErr = await legacy.store
      .reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
      })
      .catch((error: unknown) => error);
    expect(writeErr).toBeInstanceOf(MacosKeychainCredentialError);
    expect(writeErr).not.toBeInstanceOf(MacosKeychainCredentialConflictError);
    expect(ownership(legacy.fake)).toEqual(legacy.confirmed);

    // So is a failed write of the new sign-in.
    const recorded = await launchAThenCliRefresh();
    recorded.fake.failWrites = true;
    const signInErr = await recorded.store
      .reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
      })
      .catch((error: unknown) => error);
    expect(signInErr).toBeInstanceOf(MacosKeychainCredentialError);
    expect(signInErr).not.toBeInstanceOf(MacosKeychainCredentialConflictError);
    expect(keychainOauth(recorded.fake)).toEqual(KEYCHAIN_REFRESH_A);
  });

  test('a malformed login in the ownership record fails closed', async () => {
    const { store, fake } = await launchAThenCliRefresh();
    fake.items.set(
      ownershipService,
      JSON.stringify({ ...ownership(fake), grantId: 42 }),
    );
    const err = await store
      .reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
      })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(MacosKeychainCredentialError);
    expect(err).not.toBeInstanceOf(MacosKeychainCredentialConflictError);
    expect((err as Error).message).toContain('ownership payload is invalid');
    expect(keychainOauth(fake)).toEqual(KEYCHAIN_REFRESH_A);
  });

  test('back to the original provider after a resolved switch', async () => {
    const { store, fake } = await launchAThenCliRefresh();
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-a',
      claudeAiOauth: RELOGIN_A,
      grantId: GRANT_A2,
      persistRefreshedCredentials: () => true,
    });
    await store.reconcile(CONFIG_DIR, {
      providerId: 'official-b',
      claudeAiOauth: OAUTH_B,
      grantId: GRANT_B1,
    });
    expect(keychainOauth(fake)).toEqual(normalizeClaudeAiOauth(OAUTH_B));

    await expect(
      store.reconcile(CONFIG_DIR, {
        providerId: 'official-a',
        claudeAiOauth: RELOGIN_A,
        grantId: GRANT_A2,
      }),
    ).resolves.toEqual(normalizeClaudeAiOauth(RELOGIN_A));
    expect(keychainOauth(fake)).toEqual(normalizeClaudeAiOauth(RELOGIN_A));
    expect(ownership(fake)).toMatchObject({
      providerId: 'official-a',
      grantId: GRANT_A2,
    });
  });
});
