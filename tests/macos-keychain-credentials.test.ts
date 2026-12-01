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

class FakeKeychain {
  readonly items = new Map<string, string>();
  readonly requests: SecurityRequest[] = [];
  failReads = false;
  failWrites = false;
  beforeRequest?: (request: SecurityRequest) => Promise<void> | void;

  readonly runner: SecurityCommandRunner = async (request) => {
    this.requests.push(request);
    await this.beforeRequest?.(request);
    if (request.args[0] === 'find-generic-password') {
      if (this.failReads) throw new Error('keychain locked');
      const service = request.args[request.args.indexOf('-s') + 1];
      const value = this.items.get(service);
      if (value === undefined) {
        const error = new Error('security exit 44') as Error & {
          stderr: string;
        };
        error.stderr =
          'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.';
        throw error;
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
      this.items.set(service, payload);
      return { stdout: '', stderr: '' };
    }
    expect(request.args[0]).toBe('add-generic-password');
    const service = request.args[request.args.indexOf('-s') + 1];
    const payload = request.args[request.args.indexOf('-w') + 1];
    this.items.set(service, payload);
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
