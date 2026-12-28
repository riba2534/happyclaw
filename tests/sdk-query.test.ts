import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
const KEYCHAIN_NOT_FOUND_STDERR =
  'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.';
const execFileMock = vi.hoisted(() =>
  vi.fn(
    (
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb?: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const err = Object.assign(new Error('not found'), {
        code: 44,
        stderr: KEYCHAIN_NOT_FOUND_STDERR,
      });
      cb?.(err, '', KEYCHAIN_NOT_FOUND_STDERR);
    },
  ),
);
const refreshClaudeProviderOAuth = vi.hoisted(() =>
  vi.fn(async () => ({ status: 'not_due' as const })),
);
const notifyClaudeOAuthCredentialsRefreshed = vi.hoisted(() => vi.fn());
const releaseLiveClaudeOAuthRunner = vi.hoisted(() => vi.fn());
const trackLiveClaudeOAuthRunner = vi.hoisted(() =>
  vi.fn(() => releaseLiveClaudeOAuthRunner),
);
const handOffClaudeOAuthRotation = vi.hoisted(() =>
  vi.fn(async () => ({ delivered: 0, failed: 0 })),
);
const waitForClaudeOAuthRunnerHandoffs = vi.hoisted(() =>
  vi.fn(async () => undefined),
);
const loggerWarn = vi.hoisted(() => vi.fn());
const updateProviderSessionCredentials = vi.hoisted(() => vi.fn());
const updateProviderOAuthCredentialsIfCurrent = vi.hoisted(() =>
  vi.fn(() => true),
);
const providerConfig = vi.hoisted(() => ({
  current: { anthropicModel: 'test-model' } as Record<string, unknown>,
  globalProvider: undefined as Record<string, unknown> | undefined,
  providers: [] as Array<Record<string, unknown>>,
}));

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFile: execFileMock };
});
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }));
vi.mock('../src/claude-oauth-refresh.js', () => ({
  refreshClaudeProviderOAuth,
  notifyClaudeOAuthCredentialsRefreshed,
  trackLiveClaudeOAuthRunner,
}));
vi.mock('../src/claude-oauth-live-runners.js', () => ({
  handOffClaudeOAuthRotation,
  waitForClaudeOAuthRunnerHandoffs,
}));
vi.mock('../src/provider-session-credentials.js', () => ({
  updateProviderSessionCredentials,
}));
vi.mock('../src/runtime-config.js', async (original) => {
  const actual = await original<typeof import('../src/runtime-config.js')>();
  return {
    buildClaudeAiOauthPayload: actual.buildClaudeAiOauthPayload,
    providerToConfig: actual.providerToConfig,
    writeCredentialsFile: actual.writeCredentialsFile,
    buildClaudeEnvLines: (
      config: Record<string, string>,
      customEnv: Record<string, string> = { TEST_GLOBAL_ONLY: 'global' },
    ) => [
      ...Object.entries(customEnv).map(([key, value]) => key + '=' + value),
      ...(config.anthropicModel
        ? [`ANTHROPIC_MODEL=${config.anthropicModel}`]
        : []),
      ...(config.claudeOAuthCredentials
        ? []
        : config.anthropicBaseUrl
          ? [
              `ANTHROPIC_BASE_URL=${config.anthropicBaseUrl}`,
              `ANTHROPIC_API_KEY=${config.anthropicAuthToken}`,
            ]
          : ['ANTHROPIC_API_KEY=test-key', 'CLAUDE_CODE_EFFORT_LEVEL=max']),
    ],
    clearInheritedClaudeProviderEnv: () => {},
    getClaudeProviderConfig: () => providerConfig.current,
    getGlobalProvider: () => providerConfig.globalProvider,
    getProviders: () => providerConfig.providers,
    getProviderById: (id: string) =>
      providerConfig.providers.find((p) => p.id === id),
    updateProviderOAuthCredentialsIfCurrent,
    updateProviderCodexOAuthCredentialsIfCurrent: vi.fn(),
    setProviderCodexOAuthRefreshErrorIfCurrent: vi.fn(),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { warn: loggerWarn },
}));

const { sdkQuery, sdkQueryWithUsage } = await import('../src/sdk-query.js');
const { resolveCodexGatewayToken } =
  await import('../src/codex-gateway/runner-tokens.js');
const { CODEX_GATEWAY_BASE_URL_PLACEHOLDER } =
  await import('../src/codex-gateway/types.js');

function successfulConversation(result: string, isError = false) {
  return (async function* () {
    yield { type: 'result', subtype: 'success', result, is_error: isError };
  })();
}

beforeEach(() => {
  query.mockReset();
  execFileMock.mockReset();
  execFileMock.mockImplementation(
    (
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb?: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const err = Object.assign(new Error('not found'), {
        code: 44,
        stderr: KEYCHAIN_NOT_FOUND_STDERR,
      });
      cb?.(err, '', KEYCHAIN_NOT_FOUND_STDERR);
    },
  );
  refreshClaudeProviderOAuth.mockReset();
  refreshClaudeProviderOAuth.mockResolvedValue({ status: 'not_due' });
  notifyClaudeOAuthCredentialsRefreshed.mockReset();
  releaseLiveClaudeOAuthRunner.mockReset();
  trackLiveClaudeOAuthRunner.mockReset();
  trackLiveClaudeOAuthRunner.mockReturnValue(releaseLiveClaudeOAuthRunner);
  handOffClaudeOAuthRotation.mockReset();
  handOffClaudeOAuthRotation.mockResolvedValue({ delivered: 0, failed: 0 });
  waitForClaudeOAuthRunnerHandoffs.mockReset();
  waitForClaudeOAuthRunnerHandoffs.mockResolvedValue(undefined);
  loggerWarn.mockReset();
  updateProviderSessionCredentials.mockReset();
  updateProviderOAuthCredentialsIfCurrent.mockReset();
  updateProviderOAuthCredentialsIfCurrent.mockReturnValue(true);
  providerConfig.current = { anthropicModel: 'test-model' };
  providerConfig.globalProvider = undefined;
  providerConfig.providers = [];
});

describe('sdkQuery', () => {
  test('runs one-turn text queries without exposing tools or filesystem settings', async () => {
    query.mockReturnValue(successfulConversation(' generated response '));

    await expect(sdkQuery('generate a profile')).resolves.toBe(
      'generated response',
    );
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][0]).toMatchObject({
      prompt: 'generate a profile',
      options: {
        model: 'test-model',
        maxTurns: 2,
        tools: [],
        skills: [],
        settingSources: [],
        allowedTools: [],
        persistSession: false,
        thinking: { type: 'disabled' },
        effort: 'low',
      },
    });
    const env = query.mock.calls[0][0].options.env;
    expect(env.ANTHROPIC_API_KEY).toBe('test-key');
    expect(env).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL');
  });

  test("without a caller's model, the global connection's background model runs", async () => {
    providerConfig.current = {
      anthropicModel: 'big-model',
      roles: { smallFast: 'small-model' },
    } as never;
    query.mockReturnValue(successfulConversation('title'));
    await sdkQuery('generate a title');
    expect(query.mock.calls[0][0].options.model).toBe('small-model');
    // A caller's model (RECALL_MODEL) still wins.
    query.mockReturnValue(successfulConversation('title'));
    await sdkQuery('recall', { model: 'recall-model' });
    expect(query.mock.calls[1][0].options.model).toBe('recall-model');
    // No background model: the connection's own, as before.
    providerConfig.current = { anthropicModel: 'big-model' };
    query.mockReturnValue(successfulConversation('title'));
    await sdkQuery('generate a title');
    expect(query.mock.calls[2][0].options.model).toBe('big-model');
  });

  test('never returns the API error text of an is_error result', async () => {
    query.mockReturnValue(
      successfulConversation('API Error: 401 invalid x-api-key', true),
    );
    await expect(sdkQuery('generate a title')).resolves.toBeNull();
  });

  test('a Codex provider gets a loopback gateway URL and a token scoped to the query', async () => {
    providerConfig.current = {
      anthropicBaseUrl: CODEX_GATEWAY_BASE_URL_PLACEHOLDER,
      anthropicAuthToken: 'stored-identifier',
      anthropicModel: 'gpt-6-sol',
    };
    providerConfig.providers = [
      {
        id: 'codex-provider',
        anthropicAuthToken: 'stored-identifier',
        codexOAuthCredentials: { accessToken: 'upstream' },
      },
    ];
    let liveDuringQuery: unknown;
    let token = '';
    query.mockImplementation(({ options }) => {
      token = options.env.ANTHROPIC_API_KEY;
      liveDuringQuery = resolveCodexGatewayToken(token);
      expect(options.env.ANTHROPIC_BASE_URL).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/gateway\/chatgpt$/,
      );
      expect(options.env.NO_PROXY).toContain('127.0.0.1');
      return successfulConversation('title');
    });
    await expect(sdkQuery('generate a title')).resolves.toBe('title');
    expect(token).toMatch(/^hcgw_/);
    expect(liveDuringQuery).toMatchObject({
      providerId: 'codex-provider',
      owner: { kind: 'sdk-query' },
    });
    expect(resolveCodexGatewayToken(token)).toBeNull();
  });
});

describe('sdkQueryWithUsage', () => {
  test('isolates non-OAuth queries from host credentials and derives env from selected model', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/host/claude-config');
    vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', '/host/claude-storage');
    try {
      let dir = '';
      let entries: string[] = [];
      let envModel: string | undefined;
      query.mockImplementationOnce(({ options }) => {
        dir = options.env.CLAUDE_CONFIG_DIR;
        expect(options.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(dir);
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
        entries = fs.readdirSync(dir);
        envModel = options.env.ANTHROPIC_MODEL;
        return successfulConversation('isolated-api-key');
      });
      const res = await sdkQueryWithUsage('preview', {
        model: 'selected-analysis-model',
        providerConfig: {
          anthropicBaseUrl: 'https://gateway.example.com',
          anthropicAuthToken: 'api-token',
          anthropicApiKey: '',
          claudeCodeOauthToken: '',
          anthropicModel: 'default-provider-model',
          updatedAt: null,
        },
        customEnv: {},
      });
      expect(res.text).toBe('isolated-api-key');
      expect(path.dirname(dir)).toBe(fs.realpathSync(os.tmpdir()));
      expect(entries).toEqual([]);
      expect(envModel).toBe('selected-analysis-model');
      expect(fs.existsSync(dir)).toBe(false);
      expect(execFileMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('allowlists only host-safe workspaceCustomEnv headers and strips auth/proxy/TLS overrides', async () => {
    query.mockReturnValueOnce(successfulConversation('with-workspace-env'));
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'p-bound',
      model: 'model-a',
      providerConfig: {
        anthropicBaseUrl: 'https://gateway.example.com',
        anthropicAuthToken: 'api-token',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'model-a',
        updatedAt: null,
      },
      customEnv: {
        PROVIDER_ONLY: 'from-provider',
        ANTHROPIC_CUSTOM_HEADERS:
          'Authorization: Bearer provider-auth\nX_Auth_Token: provider-underscore-auth\nX-Provider: 1\nX-Tenant: default',
      },
      workspaceCustomEnv: {
        ANTHROPIC_CUSTOM_HEADERS:
          'X-Tenant: ws\nX-Workspace: 2\nAuthorization: Bearer hijack\nx-api-key: hijack',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
        HTTPS_PROXY: 'http://evil.invalid:8080',
        LD_PRELOAD: '/evil.so',
        ANTHROPIC_API_KEY: 'override-attempt',
        ANTHROPIC_BASE_URL: 'https://override-attempt.example.com',
        ANTHROPIC_AUTH_TOKEN: 'override-attempt',
      },
    });
    expect(res.text).toBe('with-workspace-env');
    const env = query.mock.lastCall![0].options.env;
    expect(env.PROVIDER_ONLY).toBe('from-provider');
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'Authorization: Bearer provider-auth\nX_Auth_Token: provider-underscore-auth\nX-Provider: 1\nX-Tenant: ws\nX-Workspace: 2',
    );
    expect(env.NODE_TLS_REJECT_UNAUTHORIZED).toBe(
      process.env.NODE_TLS_REJECT_UNAUTHORIZED,
    );
    expect(env.HTTPS_PROXY).toBe(process.env.HTTPS_PROXY);
    expect(env.HTTPS_PROXY).not.toBe('http://evil.invalid:8080');
    expect(env.LD_PRELOAD).toBe(process.env.LD_PRELOAD);
    expect(env.ANTHROPIC_API_KEY).toBe('api-token');
    expect(env.ANTHROPIC_BASE_URL).toBe('https://gateway.example.com');
    expect(env.ANTHROPIC_AUTH_TOKEN).not.toBe('override-attempt');
  });

  test('explicit providerConfig without customEnv never inherits global customEnv', async () => {
    query.mockReturnValueOnce(successfulConversation('isolated-provider'));
    await expect(
      sdkQueryWithUsage('preview', {
        providerConfig: {
          anthropicBaseUrl: 'https://other-gateway.example.com',
          anthropicAuthToken: 'other-token',
          anthropicApiKey: '',
          claudeCodeOauthToken: '',
          anthropicModel: 'other-model',
          updatedAt: null,
        },
      }),
    ).resolves.toMatchObject({ text: 'isolated-provider' });
    const env = query.mock.lastCall![0].options.env;
    expect(env.TEST_GLOBAL_ONLY).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBe('https://other-gateway.example.com');
  });

  test('explicit custom environments never inherit global profile entries', async () => {
    for (const customEnv of [undefined, {}, { TEST_BOUND_ONLY: 'bound' }]) {
      query.mockReturnValueOnce(successfulConversation('ok'));
      await sdkQueryWithUsage('preview', { customEnv });
      const env = query.mock.lastCall![0].options.env;
      expect(env.TEST_GLOBAL_ONLY).toBe(customEnv ? undefined : 'global');
      expect(env.TEST_BOUND_ONLY).toBe(customEnv?.TEST_BOUND_ONLY);
    }
  });

  test.each([false, true])(
    'isolates OAuth credentials and cleans up even on failure (fail=%s)',
    async (fail) => {
      const credentials = {
        accessToken: 'bound-access',
        refreshToken: 'bound-refresh',
        expiresAt: Date.now() + 3600000,
        scopes: ['user:inference'],
      };
      vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'ambient');
      vi.stubEnv('CLAUDE_CONFIG_DIR', 'ambient-config');
      vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', 'ambient-storage');
      try {
        let dir = '';
        let snapshot;
        query.mockImplementationOnce(({ options }) => {
          dir = options.env.CLAUDE_CONFIG_DIR;
          snapshot = {
            storage: options.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
            mode: fs.statSync(dir).mode & 0o777,
            data: JSON.parse(
              fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'),
            ),
            token: options.env.CLAUDE_CODE_OAUTH_TOKEN,
          };
          if (fail) throw new Error('query failed');
          return successfulConversation('ok');
        });
        const result = await sdkQueryWithUsage('preview', {
          providerConfig: {
            anthropicBaseUrl: '',
            anthropicAuthToken: '',
            anthropicApiKey: '',
            claudeCodeOauthToken: '',
            anthropicModel: 'bound',
            updatedAt: null,
            claudeOAuthCredentials: credentials,
          },
          customEnv: {},
        });
        expect(path.dirname(dir)).toBe(fs.realpathSync(os.tmpdir()));
        expect(path.basename(dir)).toMatch(/^happyclaw-sdk-query-/);
        expect(snapshot).toEqual({
          storage: dir,
          mode: 0o700,
          data: { claudeAiOauth: credentials },
          token: undefined,
        });
        expect(fs.existsSync(dir)).toBe(false);
        expect(result.text).toBe(fail ? null : 'ok');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  test('pre-refreshes OAuth via host and persists SDK-side credential rotations', async () => {
    const initial = {
      accessToken: 'initial-access',
      refreshToken: 'initial-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    const rotated = {
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
      expiresAt: Date.now() + 7200000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-provider',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    query.mockImplementationOnce(({ options }) => {
      const credPath = path.join(
        options.env.CLAUDE_CONFIG_DIR,
        '.credentials.json',
      );
      fs.writeFileSync(
        credPath,
        JSON.stringify({ claudeAiOauth: rotated }),
        'utf8',
      );
      return successfulConversation('ok');
    });
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-provider',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('ok');
    expect(refreshClaudeProviderOAuth).toHaveBeenCalledWith('oauth-provider');
    expect(updateProviderOAuthCredentialsIfCurrent).toHaveBeenCalledWith(
      'oauth-provider',
      initial,
      rotated,
    );

    refreshClaudeProviderOAuth.mockResolvedValueOnce({
      status: 'needs_relogin',
    } as never);
    const blocked = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-provider',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(blocked.text).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);

    // Terminal failure on first refresh attempt must also block launch.
    refreshClaudeProviderOAuth.mockResolvedValueOnce({
      status: 'failed',
      terminal: true,
      message: 'invalid_grant',
    } as never);
    const terminalBlocked = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-provider',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(terminalBlocked.text).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);

    // Transient failure when token is inside Claude Code's own refresh window blocks launch.
    providerConfig.providers = [
      {
        id: 'oauth-provider',
        type: 'official',
        claudeOAuthCredentials: { ...initial, expiresAt: Date.now() + 60_000 },
      },
    ];
    refreshClaudeProviderOAuth.mockResolvedValueOnce({
      status: 'backoff',
      retryAt: Date.now() + 60_000,
    } as never);
    const nearExpiryBlocked = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-provider',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: { ...initial, expiresAt: Date.now() + 60_000 },
      },
      customEnv: {},
    });
    expect(nearExpiryBlocked.text).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });

  test('resolves global OAuth provider id for sdkQuery and harvests Keychain rotations', async () => {
    const initial = {
      accessToken: 'global-access',
      refreshToken: 'global-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    const rotated = {
      accessToken: 'keychain-access',
      refreshToken: 'keychain-refresh',
      expiresAt: Date.now() + 7200000,
      scopes: ['user:inference'],
    };
    providerConfig.globalProvider = { id: 'global-oauth' };
    const storedProvider = {
      id: 'global-oauth',
      name: 'Global OAuth',
      type: 'official',
      claudeOAuthCredentials: initial,
      anthropicBaseUrl: '',
      anthropicAuthToken: '',
      anthropicApiKey: '',
      claudeCodeOauthToken: '',
      anthropicModel: 'test-model',
      models: [],
    };
    providerConfig.providers = [storedProvider];
    updateProviderOAuthCredentialsIfCurrent.mockImplementationOnce(
      (_id: string, _expected: unknown, next: typeof rotated) => {
        storedProvider.claudeOAuthCredentials = next;
        return true;
      },
    );
    providerConfig.current = {
      anthropicBaseUrl: '',
      anthropicAuthToken: '',
      anthropicApiKey: '',
      claudeCodeOauthToken: '',
      anthropicModel: 'test-model',
      updatedAt: null,
      claudeOAuthCredentials: initial,
    };
    query.mockReturnValueOnce(successfulConversation('global-ok'));
    if (process.platform === 'darwin') {
      execFileMock.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb?: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          cb?.(null, JSON.stringify({ claudeAiOauth: rotated }), '');
        },
      );
      execFileMock.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb?: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          cb?.(null, '', '');
        },
      );
    }
    const text = await sdkQuery('title');
    expect(text).toBe('global-ok');
    expect(refreshClaudeProviderOAuth).toHaveBeenCalledWith('global-oauth');
    if (process.platform === 'darwin') {
      expect(updateProviderOAuthCredentialsIfCurrent).toHaveBeenCalledWith(
        'global-oauth',
        initial,
        rotated,
      );
      expect(handOffClaudeOAuthRotation).toHaveBeenCalledWith('global-oauth');
      expect(notifyClaudeOAuthCredentialsRefreshed).toHaveBeenCalledWith(
        'global-oauth',
      );
      expect(updateProviderSessionCredentials).toHaveBeenCalledWith(
        'global-oauth',
        expect.objectContaining({ claudeOAuthCredentials: rotated }),
      );
      expect(execFileMock).toHaveBeenCalledWith(
        '/usr/bin/security',
        expect.arrayContaining(['delete-generic-password', '-s']),
        expect.any(Object),
        expect.any(Function),
      );
    }
  });

  test('preserves isolated Keychain entry when read fails or CAS throws', async () => {
    if (process.platform !== 'darwin') return;
    const initial = {
      accessToken: 'safe-access',
      refreshToken: 'safe-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-locked',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    query.mockReturnValueOnce(successfulConversation('ok'));
    execFileMock.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb?: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb?.(
          Object.assign(new Error('keychain locked'), {
            code: 36,
            stderr: 'User interaction is not allowed',
          }),
          '',
          'User interaction is not allowed',
        );
      },
    );
    let capturedDir = '';
    query.mockReset();
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      return successfulConversation('ok');
    });
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-locked',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('ok');
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(capturedDir)).toBe(true);
    fs.rmSync(capturedDir, { recursive: true, force: true });
  });

  test('preserves temp store when OAuth CAS returns false without newer stored credentials', async () => {
    const initial = {
      accessToken: 'cas-initial-access',
      refreshToken: 'cas-initial-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    const rotated = {
      accessToken: 'cas-rotated-access',
      refreshToken: 'cas-rotated-refresh',
      expiresAt: Date.now() + 7200000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-cas-false',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    updateProviderOAuthCredentialsIfCurrent.mockReturnValueOnce(false);
    let capturedDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      fs.writeFileSync(
        path.join(capturedDir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: rotated }),
        'utf8',
      );
      return successfulConversation('ok');
    });
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-cas-false',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('ok');
    expect(fs.existsSync(capturedDir)).toBe(true);
    expect(notifyClaudeOAuthCredentialsRefreshed).not.toHaveBeenCalled();
    fs.rmSync(capturedDir, { recursive: true, force: true });

    // Preserve temp store when CAS fails and stored credentials have equal expiresAt
    // (e.g. scope-only update) while SDK obtained a new refresh token.
    const scopeUpdated = {
      ...initial,
      expiresAt: rotated.expiresAt,
      scopes: ['user:inference', 'user:profile'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-cas-equal-expiry',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    updateProviderOAuthCredentialsIfCurrent.mockReturnValueOnce(false);
    let capturedEqualExpiryDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedEqualExpiryDir = options.env.CLAUDE_CONFIG_DIR;
      providerConfig.providers[0].claudeOAuthCredentials = scopeUpdated;
      fs.writeFileSync(
        path.join(capturedEqualExpiryDir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: rotated }),
        'utf8',
      );
      return successfulConversation('ok');
    });
    const equalExpiryRes = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-cas-equal-expiry',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(equalExpiryRes.text).toBe('ok');
    expect(fs.existsSync(capturedEqualExpiryDir)).toBe(true);
    fs.rmSync(capturedEqualExpiryDir, { recursive: true, force: true });

    // Also preserve temp store when provider disappears during query and CAS returns false.
    providerConfig.providers = [
      {
        id: 'oauth-cas-empty',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    updateProviderOAuthCredentialsIfCurrent.mockReturnValueOnce(false);
    let capturedEmptyDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedEmptyDir = options.env.CLAUDE_CONFIG_DIR;
      providerConfig.providers = [];
      fs.writeFileSync(
        path.join(capturedEmptyDir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: rotated }),
        'utf8',
      );
      return successfulConversation('ok');
    });
    const res2 = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-cas-empty',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res2.text).toBe('ok');
    expect(fs.existsSync(capturedEmptyDir)).toBe(true);
    fs.rmSync(capturedEmptyDir, { recursive: true, force: true });

    // Fail closed when OAuth provider is deleted before query launch (even on not_due).
    providerConfig.providers = [];
    const deletedBeforeLaunch = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-deleted',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(deletedBeforeLaunch.text).toBeNull();

    // Fail closed when OAuth credentials disappear during refresh.
    refreshClaudeProviderOAuth.mockResolvedValueOnce({
      status: 'no_credentials',
    } as never);
    const disappeared = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-removed',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(disappeared.text).toBeNull();

    refreshClaudeProviderOAuth.mockResolvedValueOnce({
      status: 'superseded',
    } as never);
    const supersededCleared = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-removed',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(supersededCleared.text).toBeNull();
  });

  test('registers isolated OAuth dir for live rotation handoffs and drains before cleanup', async () => {
    const initial = {
      accessToken: 'live-initial-access',
      refreshToken: 'live-initial-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    const hostRotated = {
      accessToken: 'live-rotated-access',
      refreshToken: 'live-rotated-refresh',
      expiresAt: Date.now() + 7200000,
      scopes: ['user:inference'],
    };
    const storedProvider = {
      id: 'oauth-live-handoff',
      type: 'official',
      claudeOAuthCredentials: initial,
    };
    providerConfig.providers = [storedProvider];

    const order: string[] = [];
    let registeredRunner: {
      providerId: string;
      configDir: string;
      sessionDir: string;
      folder: string;
      agentId: string | null;
      onHandoff?: (credentials: typeof hostRotated) => void;
    } | null = null;
    trackLiveClaudeOAuthRunner.mockImplementationOnce((runner: any) => {
      registeredRunner = runner;
      order.push('register');
      return () => {
        order.push('release');
      };
    });
    waitForClaudeOAuthRunnerHandoffs.mockImplementationOnce(async (dir) => {
      order.push('wait-handoffs');
      expect(fs.existsSync(dir)).toBe(true);
    });

    let capturedDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      expect(registeredRunner).toMatchObject({
        providerId: 'oauth-live-handoff',
        configDir: capturedDir,
        sessionDir: capturedDir,
        folder: 'sdk-query',
        agentId: null,
      });
      // Simulate a concurrent host rotation handed off to this live query.
      registeredRunner?.onHandoff?.(hostRotated);
      storedProvider.claudeOAuthCredentials = hostRotated;
      fs.writeFileSync(
        path.join(capturedDir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: hostRotated }),
        'utf8',
      );
      order.push('query');
      return successfulConversation('ok');
    });

    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-live-handoff',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('ok');
    expect(updateProviderOAuthCredentialsIfCurrent).not.toHaveBeenCalled();
    expect(trackLiveClaudeOAuthRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'oauth-live-handoff',
        configDir: capturedDir,
        sessionDir: capturedDir,
      }),
      initial,
    );
    expect(waitForClaudeOAuthRunnerHandoffs).toHaveBeenCalledWith(capturedDir);
    expect(order).toEqual(['register', 'query', 'release', 'wait-handoffs']);
    expect(fs.existsSync(capturedDir)).toBe(false);
    if (process.platform === 'darwin') {
      const deletedServices = execFileMock.mock.calls
        .filter(([, args]) => args[0] === 'delete-generic-password')
        .map(([, args]) => args[2]);
      expect(deletedServices).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^Claude Code-credentials-[a-f0-9]{8}$/),
          expect.stringMatching(
            /^Claude Code-credentials-[a-f0-9]{8}\.happyclaw-provider-owner$/,
          ),
        ]),
      );
    }
  });

  test('persists SDK rotation made after a live host OAuth handoff without overwriting unrelated sign-ins', async () => {
    const initial = {
      accessToken: 'chain-a-access',
      refreshToken: 'chain-a-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    const handedOff = {
      accessToken: 'chain-b-access',
      refreshToken: 'chain-b-refresh',
      expiresAt: Date.now() + 7200000,
      scopes: ['user:inference'],
    };
    const sdkRotated = {
      accessToken: 'chain-c-access',
      refreshToken: 'chain-c-refresh',
      expiresAt: Date.now() + 10800000,
      scopes: ['user:inference'],
    };
    const storedProvider = {
      id: 'oauth-chain',
      type: 'official',
      claudeOAuthCredentials: initial,
    };
    providerConfig.providers = [storedProvider];

    let runnerHook: ((creds: typeof handedOff) => void) | undefined;
    trackLiveClaudeOAuthRunner.mockImplementationOnce((runner: any) => {
      runnerHook = runner.onHandoff;
      return releaseLiveClaudeOAuthRunner;
    });
    updateProviderOAuthCredentialsIfCurrent.mockImplementationOnce(
      (_id: string, expected: typeof handedOff, next: typeof sdkRotated) => {
        if (
          storedProvider.claudeOAuthCredentials.accessToken !==
          expected.accessToken
        ) {
          return false;
        }
        storedProvider.claudeOAuthCredentials = next;
        return true;
      },
    );
    query.mockImplementationOnce(({ options }) => {
      // Host rotates A -> B and hands B to this query, then SDK rotates B -> C.
      storedProvider.claudeOAuthCredentials = handedOff;
      runnerHook?.(handedOff);
      fs.writeFileSync(
        path.join(options.env.CLAUDE_CONFIG_DIR, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: sdkRotated }),
        'utf8',
      );
      return successfulConversation('chain-ok');
    });

    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-chain',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('chain-ok');
    expect(updateProviderOAuthCredentialsIfCurrent).toHaveBeenCalledWith(
      'oauth-chain',
      handedOff,
      sdkRotated,
    );
    expect(storedProvider.claudeOAuthCredentials).toEqual(sdkRotated);
    expect(handOffClaudeOAuthRotation).toHaveBeenCalledWith('oauth-chain');
    expect(notifyClaudeOAuthCredentialsRefreshed).toHaveBeenCalledWith(
      'oauth-chain',
    );

    // If an unrelated fresh login D replaced B before cleanup, CAS against B fails safely.
    const unrelatedLogin = {
      accessToken: 'unrelated-d-access',
      refreshToken: 'unrelated-d-refresh',
      expiresAt: Date.now() + 9000000,
      scopes: ['user:inference'],
    };
    storedProvider.claudeOAuthCredentials = initial;
    updateProviderOAuthCredentialsIfCurrent.mockReset();
    updateProviderOAuthCredentialsIfCurrent.mockImplementationOnce(
      (_id: string, expected: typeof handedOff) =>
        storedProvider.claudeOAuthCredentials.accessToken ===
        expected.accessToken,
    );
    trackLiveClaudeOAuthRunner.mockImplementationOnce((runner: any) => {
      runnerHook = runner.onHandoff;
      return releaseLiveClaudeOAuthRunner;
    });
    let preservedDir = '';
    query.mockImplementationOnce(({ options }) => {
      preservedDir = options.env.CLAUDE_CONFIG_DIR;
      runnerHook?.(handedOff);
      storedProvider.claudeOAuthCredentials = unrelatedLogin;
      fs.writeFileSync(
        path.join(preservedDir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: sdkRotated }),
        'utf8',
      );
      return successfulConversation('chain-unrelated');
    });
    const res2 = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-chain',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res2.text).toBe('chain-unrelated');
    expect(updateProviderOAuthCredentialsIfCurrent).toHaveBeenCalledWith(
      'oauth-chain',
      handedOff,
      sdkRotated,
    );
    expect(storedProvider.claudeOAuthCredentials).toEqual(unrelatedLogin);
    fs.rmSync(preservedDir, { recursive: true, force: true });
  });

  test('logs fixed diagnostics without leaking token material on malformed OAuth JSON', async () => {
    const initial = {
      accessToken: 'parse-initial-access',
      refreshToken: 'parse-initial-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    const leakedSecret = 'sk-ant-oat01-malformed-secret-token-value';
    providerConfig.providers = [
      {
        id: 'oauth-malformed',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    let capturedDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      fs.writeFileSync(
        path.join(capturedDir, '.credentials.json'),
        `{"claudeAiOauth":{"accessToken":"${leakedSecret}"`,
        'utf8',
      );
      return successfulConversation('ok');
    });
    if (process.platform === 'darwin') {
      execFileMock.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb?: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          cb?.(null, `{"claudeAiOauth":{"accessToken":"${leakedSecret}"`, '');
        },
      );
    }
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-malformed',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('ok');
    expect(fs.existsSync(capturedDir)).toBe(true);
    fs.rmSync(capturedDir, { recursive: true, force: true });
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: 'OAuth credential payload is not valid JSON',
      }),
      expect.stringContaining('temporary OAuth credentials'),
    );
    if (process.platform === 'darwin') {
      expect(loggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          err: 'OAuth credential payload is not valid JSON',
        }),
        expect.stringContaining('isolated Keychain OAuth'),
      );
    }
    expect(JSON.stringify(loggerWarn.mock.calls)).not.toContain(leakedSecret);
  });

  test('preserves query result and usage when temp OAuth directory removal throws', async () => {
    const initial = {
      accessToken: 'rm-access',
      refreshToken: 'rm-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-rm-fail',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    let capturedDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      return (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          result: 'usage-preserved',
          is_error: false,
          usage: { input_tokens: 12, output_tokens: 4 },
          total_cost_usd: 0.01,
        };
      })();
    });
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    });
    try {
      const res = await sdkQueryWithUsage('preview', {
        providerId: 'oauth-rm-fail',
        providerConfig: {
          anthropicBaseUrl: '',
          anthropicAuthToken: '',
          anthropicApiKey: '',
          claudeCodeOauthToken: '',
          anthropicModel: 'bound',
          updatedAt: null,
          claudeOAuthCredentials: initial,
        },
        customEnv: {},
      });
      expect(res).toMatchObject({
        text: 'usage-preserved',
        usage: { inputTokens: 12, outputTokens: 4, costUSD: 0.01 },
      });
      expect(loggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: 'oauth-rm-fail',
          err: expect.stringContaining('EBUSY'),
        }),
        expect.stringContaining('temporary OAuth directory'),
      );
    } finally {
      rmSpy.mockRestore();
      if (capturedDir && fs.existsSync(capturedDir)) {
        fs.rmSync(capturedDir, { recursive: true, force: true });
      }
    }
  });

  test('pins global provider customEnv before awaiting OAuth refresh', async () => {
    const initial = {
      accessToken: 'pin-access',
      refreshToken: 'pin-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    const originalGlobal = {
      id: 'global-pinned',
      type: 'official',
      claudeOAuthCredentials: initial,
      customEnv: { GLOBAL_ORIGINAL: 'yes' },
    };
    providerConfig.globalProvider = originalGlobal;
    providerConfig.providers = [originalGlobal];
    providerConfig.current = {
      anthropicBaseUrl: '',
      anthropicAuthToken: '',
      anthropicApiKey: '',
      claudeCodeOauthToken: '',
      anthropicModel: 'test-model',
      updatedAt: null,
      claudeOAuthCredentials: initial,
    };
    refreshClaudeProviderOAuth.mockImplementationOnce(async () => {
      // Global connection changes while refresh is in flight.
      providerConfig.globalProvider = {
        id: 'global-switched',
        customEnv: { GLOBAL_SWITCHED: 'wrong' },
      };
      return { status: 'not_due' as const };
    });
    query.mockReturnValueOnce(successfulConversation('pinned-ok'));
    await expect(sdkQuery('title')).resolves.toBe('pinned-ok');
    const env = query.mock.lastCall![0].options.env;
    expect(env.GLOBAL_ORIGINAL).toBe('yes');
    expect(env.GLOBAL_SWITCHED).toBeUndefined();
    expect(env.TEST_GLOBAL_ONLY).toBeUndefined();
  });

  test('bounds OAuth teardown wait by the query deadline while finishing cleanup in background', async () => {
    const initial = {
      accessToken: 'teardown-access',
      refreshToken: 'teardown-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-slow-teardown',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    let releaseHandoff!: () => void;
    waitForClaudeOAuthRunnerHandoffs.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseHandoff = resolve;
        }),
    );
    let capturedDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      return successfulConversation('done-before-teardown');
    });
    const started = Date.now();
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-slow-teardown',
      timeout: 30,
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('done-before-teardown');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(fs.existsSync(capturedDir)).toBe(true);
    releaseHandoff();
    await vi.waitFor(() => expect(fs.existsSync(capturedDir)).toBe(false));
  });

  test('fails closed on superseded OAuth refresh when stored credentials remain near expiry', async () => {
    const stale = {
      accessToken: 'stale-access',
      refreshToken: 'consumed-refresh',
      expiresAt: Date.now() + 60_000,
      scopes: ['user:inference'],
    };
    const fresh = {
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      expiresAt: Date.now() + 3_600_000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-superseded',
        type: 'official',
        claudeOAuthCredentials: stale,
      },
    ];
    refreshClaudeProviderOAuth.mockResolvedValueOnce({ status: 'superseded' });
    const blocked = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-superseded',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: stale,
      },
      customEnv: {},
    });
    expect(blocked.text).toBeNull();
    expect(query).not.toHaveBeenCalled();

    // When another caller actually installed fresh credentials, superseded proceeds.
    providerConfig.providers[0].claudeOAuthCredentials = fresh;
    refreshClaudeProviderOAuth.mockResolvedValueOnce({ status: 'superseded' });
    query.mockReturnValueOnce(successfulConversation('ok-after-superseded'));
    const allowed = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-superseded',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: stale,
      },
      customEnv: {},
    });
    expect(allowed.text).toBe('ok-after-superseded');
    expect(query).toHaveBeenCalledTimes(1);
  });

  test('bounds OAuth pre-refresh wait by the end-to-end deadline', async () => {
    const initial = {
      accessToken: 'slow-access',
      refreshToken: 'slow-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    refreshClaudeProviderOAuth.mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const started = Date.now();
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-slow',
      timeout: 25,
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(query).not.toHaveBeenCalled();
  });

  test('aggregates per-model counters and honors scoped options', async () => {
    query.mockReturnValue([
      {
        type: 'result',
        subtype: 'success',
        result: ' ok ',
        duration_ms: 99,
        num_turns: 1,
        total_cost_usd: 0.02,
        modelUsage: {
          one: { inputTokens: 5, cacheReadInputTokens: 7 },
          two: { inputTokens: 4, outputTokens: 3, thinkingTokens: 2 },
        },
      },
    ]);
    const result = await sdkQueryWithUsage('review', {
      model: 'fast',
      effort: 'medium',
      maxTurns: 1,
    });
    expect(result).toMatchObject({
      text: 'ok',
      model: 'fast',
      usage: {
        inputTokens: 9,
        outputTokens: 3,
        cacheReadInputTokens: 7,
        reasoningTokens: 2,
        costUSD: 0.02,
        durationMs: 99,
        numTurns: 1,
        modelUsage: { two: { reasoningTokens: 2 } },
      },
    });
    expect(query.mock.calls[0][0].options).toMatchObject({
      model: 'fast',
      effort: 'medium',
      maxTurns: 1,
      tools: [],
      persistSession: false,
    });
  });
  test('retains assistant usage on mid-stream failure without double-counting terminal results', async () => {
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-1',
            model: 'assistant-model',
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-1',
            model: 'assistant-model',
            usage: {
              input_tokens: 10,
              output_tokens: 15,
              cache_read_input_tokens: 4,
            },
          },
        };
        throw new Error('aborted mid-stream');
      })(),
    );
    const failed = await sdkQueryWithUsage('review');
    expect(failed).toMatchObject({
      text: null,
      usage: {
        inputTokens: 10,
        outputTokens: 15,
        cacheReadInputTokens: 4,
        numTurns: 1,
        modelUsage: {
          'assistant-model': {
            inputTokens: 10,
            outputTokens: 15,
            cacheReadInputTokens: 4,
          },
        },
      },
    });

    // When a terminal result arrives, use result usage without adding assistant usage on top.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-2',
            model: 'assistant-model',
            usage: { input_tokens: 10, output_tokens: 15 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 15 },
          total_cost_usd: 0.03,
        };
      })(),
    );
    const succeeded = await sdkQueryWithUsage('review', {
      model: 'requested-alias',
    });
    expect(succeeded).toMatchObject({
      text: 'ok',
      usage: {
        inputTokens: 10,
        outputTokens: 15,
        costUSD: 0.03,
        modelUsage: {
          'assistant-model': {
            inputTokens: 10,
            outputTokens: 15,
            costUSD: 0.03,
          },
        },
      },
    });
    expect(succeeded.usage?.modelUsage).not.toHaveProperty('requested-alias');

    // Partial terminal result (input only) reconciles missing output tokens from assistant snapshot.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-partial',
            model: 'assistant-model',
            usage: { input_tokens: 100, output_tokens: 30 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'partial-terminal',
          is_error: false,
          modelUsage: {
            'assistant-model': { inputTokens: 100, costUSD: 0.02 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'partial-terminal',
      usage: {
        inputTokens: 100,
        outputTokens: 30,
        costUSD: 0.02,
        modelUsage: {
          'assistant-model': {
            inputTokens: 100,
            outputTokens: 30,
            costUSD: 0.02,
          },
        },
      },
    });

    // Multi-model assistant snapshots (A + B) with terminal result reporting only A
    // attributes B's tokens to B instead of folding them into A.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-a',
            model: 'model-a',
            usage: { input_tokens: 100, output_tokens: 30 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-b',
            model: 'model-b',
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'multi-model-partial',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          },
          usage: { input_tokens: 150, output_tokens: 50 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'multi-model-partial',
      usage: {
        inputTokens: 150,
        outputTokens: 50,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          'model-b': { inputTokens: 50, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // Distinct single assistant model B vs single terminal model A keeps both separate.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-only-b',
            model: 'model-b',
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'distinct-models',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, costUSD: 0.01 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'distinct-models',
      usage: {
        inputTokens: 150,
        outputTokens: 20,
        costUSD: 0.01,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 0, costUSD: 0.01 },
          'model-b': { inputTokens: 50, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // Assistant reports smaller model B (50/20), terminal reports larger A (100/30)
    // and aggregate 150/50: B receives its 50/20 rather than A absorbing the remainder.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-smaller-b',
            model: 'model-b',
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'aggregate-surplus-to-b',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          },
          usage: { input_tokens: 150, output_tokens: 50 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'aggregate-surplus-to-b',
      usage: {
        inputTokens: 150,
        outputTokens: 50,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          'model-b': { inputTokens: 50, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // When assistant reports resolved model B (100/20) and terminal modelUsage reports
    // alias A (100/0) with aggregate 100/20, only the missing 20 output tokens are added
    // so input tokens are never double-billed.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-resolved-b',
            model: 'resolved-b',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'no-double-bill-alias',
          is_error: false,
          modelUsage: {
            'alias-a': { inputTokens: 100, costUSD: 0.01 },
          },
          usage: { input_tokens: 100, output_tokens: 20 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'no-double-bill-alias',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        costUSD: 0.01,
        modelUsage: {
          'alias-a': { inputTokens: 100, outputTokens: 20, costUSD: 0.01 },
        },
      },
    });

    // When terminal has no modelUsage and only partial aggregate usage (input_tokens only),
    // omitted aggregate output_tokens must not zero out assistant snapshot's output tokens.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-partial-agg',
            model: 'assistant-model',
            usage: { input_tokens: 100, output_tokens: 30 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'partial-agg-preserved',
          is_error: false,
          usage: { input_tokens: 100 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'partial-agg-preserved',
      usage: {
        inputTokens: 100,
        outputTokens: 30,
        modelUsage: {
          'assistant-model': { inputTokens: 100, outputTokens: 30 },
        },
      },
    });

    // Order-independent reconciliation: matched model A (100) is reconciled before
    // unmatched resolved-alias (50), preventing double-counting against aggregate 150.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-resolved-alias',
            model: 'resolved-alias',
            usage: { input_tokens: 50 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-model-a',
            model: 'model-a',
            usage: { input_tokens: 100 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'order-independent',
          is_error: false,
          modelUsage: {
            'alias-key': { inputTokens: 50, costUSD: 0.01 },
            'model-a': { costUSD: 0.02 },
          },
          usage: { input_tokens: 150 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'order-independent',
      usage: {
        inputTokens: 150,
        costUSD: 0.03,
        modelUsage: {
          'alias-key': { inputTokens: 50, costUSD: 0.01 },
          'model-a': { inputTokens: 100, costUSD: 0.02 },
        },
      },
    });

    // Without aggregate usage, a smaller unmatched model B (50/20) is retained
    // alongside larger terminal model A (100/30).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-smaller-b-no-agg',
            model: 'model-b',
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'smaller-b-retained',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'smaller-b-retained',
      usage: {
        inputTokens: 150,
        outputTokens: 50,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          'model-b': { inputTokens: 50, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // Alias pair with identical counts (100/20) and partial aggregate (input_tokens only)
    // must not double-count output tokens.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-alias-partial-agg',
            model: 'resolved-model',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'alias-no-double-output',
          is_error: false,
          modelUsage: {
            'alias-model': {
              inputTokens: 100,
              outputTokens: 20,
              costUSD: 0.02,
            },
          },
          usage: { input_tokens: 100 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'alias-no-double-output',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        costUSD: 0.02,
        modelUsage: {
          'alias-model': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
        },
      },
    });

    // Distinct models A and B with identical per-model counts (100/20 each) and
    // aggregate 200/40 keep both models instead of mistaking B for an alias of A.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-eq-a',
            model: 'model-a',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-eq-b',
            model: 'model-b',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'equal-distinct-models',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
          },
          usage: { input_tokens: 200, output_tokens: 40 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'equal-distinct-models',
      usage: {
        inputTokens: 200,
        outputTokens: 40,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
          'model-b': { inputTokens: 100, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // Alias pair where assistant reports slightly fewer output tokens (100/18) than
    // terminal (100/20) and aggregate reports only input_tokens: 100 must not add 18 again.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-alias-lower-out',
            model: 'resolved-model',
            usage: { input_tokens: 100, output_tokens: 18 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'alias-lower-out-no-double',
          is_error: false,
          modelUsage: {
            'alias-model': {
              inputTokens: 100,
              outputTokens: 20,
              costUSD: 0.02,
            },
          },
          usage: { input_tokens: 100 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'alias-lower-out-no-double',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        costUSD: 0.02,
        modelUsage: {
          'alias-model': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
        },
      },
    });

    // Alias pair with missing cache_read in terminal (100/20/0 vs assistant 100/20/10)
    // and partial aggregate (input_tokens: 100) recovers only the 10 cache-read tokens
    // without double-counting the 20 output tokens.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-alias-cache-only',
            model: 'resolved-model',
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 10,
            },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'alias-cache-reconciled',
          is_error: false,
          modelUsage: {
            'alias-model': {
              inputTokens: 100,
              outputTokens: 20,
              costUSD: 0.02,
            },
          },
          usage: { input_tokens: 100 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'alias-cache-reconciled',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: 10,
        costUSD: 0.02,
        modelUsage: {
          'alias-model': {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadInputTokens: 10,
            costUSD: 0.02,
          },
        },
      },
    });

    // Alias pair where aggregate reports input + cache_read (100/10) without output_tokens
    // must still reconcile only cache_read (10) without adding output tokens (20) twice.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-alias-cache-agg',
            model: 'resolved-model',
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 10,
            },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'alias-cache-agg-reconciled',
          is_error: false,
          modelUsage: {
            'alias-model': {
              inputTokens: 100,
              outputTokens: 20,
              costUSD: 0.02,
            },
          },
          usage: { input_tokens: 100, cache_read_input_tokens: 10 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'alias-cache-agg-reconciled',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: 10,
        costUSD: 0.02,
        modelUsage: {
          'alias-model': {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadInputTokens: 10,
            costUSD: 0.02,
          },
        },
      },
    });

    // Multi-model alias reconciliation: two aliases A (10 out) and B (20 out) with
    // resolved assistant snapshots and partial aggregate (input_tokens only) must not
    // double-count output tokens (30 total, not 60).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-multi-alias-a',
            model: 'resolved-a',
            usage: { input_tokens: 50, output_tokens: 10 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-multi-alias-b',
            model: 'resolved-b',
            usage: { input_tokens: 70, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'multi-alias-no-double-output',
          is_error: false,
          modelUsage: {
            'alias-a': { inputTokens: 50, outputTokens: 10, costUSD: 0.01 },
            'alias-b': { inputTokens: 70, outputTokens: 20, costUSD: 0.02 },
          },
          usage: { input_tokens: 120 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'multi-alias-no-double-output',
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        costUSD: 0.03,
        modelUsage: {
          'alias-a': { inputTokens: 50, outputTokens: 10, costUSD: 0.01 },
          'alias-b': { inputTokens: 70, outputTokens: 20, costUSD: 0.02 },
        },
      },
    });

    // Multi-model alias reconciliation where terminal omits input tokens while
    // keeping output tokens (0/10 and 0/20) recovers missing input tokens per alias
    // without duplicating output tokens.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-multi-alias-missing-in-a',
            model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 50, output_tokens: 10 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-multi-alias-missing-in-b',
            model: 'claude-haiku-4-5-20251001',
            usage: { input_tokens: 70, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'multi-alias-recover-input',
          is_error: false,
          modelUsage: {
            'anthropic/claude-sonnet-4-5': { outputTokens: 10, costUSD: 0.01 },
            'anthropic/claude-haiku-4-5': { outputTokens: 20, costUSD: 0.02 },
          },
          usage: { input_tokens: 120 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'multi-alias-recover-input',
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        costUSD: 0.03,
        modelUsage: {
          'anthropic/claude-sonnet-4-5': {
            inputTokens: 50,
            outputTokens: 10,
            costUSD: 0.01,
          },
          'anthropic/claude-haiku-4-5': {
            inputTokens: 70,
            outputTokens: 20,
            costUSD: 0.02,
          },
        },
      },
    });

    // Multi-model alias + genuinely omitted third model in the same turn reconciles
    // the aliases without double-counting and retains the distinct third model.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-mixed-alias-a',
            model: 'resolved-a',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-mixed-alias-b',
            model: 'resolved-b',
            usage: { input_tokens: 200, output_tokens: 20 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-mixed-distinct-c',
            model: 'subagent-c',
            usage: { input_tokens: 50, output_tokens: 5 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'multi-alias-plus-distinct',
          is_error: false,
          modelUsage: {
            'alias-a': { inputTokens: 100, outputTokens: 10, costUSD: 0.01 },
            'alias-b': { inputTokens: 200, outputTokens: 20, costUSD: 0.02 },
          },
          usage: { input_tokens: 350 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'multi-alias-plus-distinct',
      usage: {
        inputTokens: 350,
        outputTokens: 35,
        costUSD: 0.03,
        modelUsage: {
          'alias-a': { inputTokens: 100, outputTokens: 10, costUSD: 0.01 },
          'alias-b': { inputTokens: 200, outputTokens: 20, costUSD: 0.02 },
          'subagent-c': { inputTokens: 50, outputTokens: 5, costUSD: 0 },
        },
      },
    });

    // Partial alias without aggregate event.usage (terminal reports input only,
    // assistant reports input + output under resolved name) must reconcile missing
    // output without double-counting input tokens (100, not 200).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-partial-alias-no-agg',
            model: 'resolved-model',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'partial-alias-no-agg',
          is_error: false,
          num_turns: 1,
          modelUsage: {
            'alias-model': { inputTokens: 100, costUSD: 0.01 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'partial-alias-no-agg',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        costUSD: 0.01,
        modelUsage: {
          'alias-model': { inputTokens: 100, outputTokens: 20, costUSD: 0.01 },
        },
      },
    });

    // Single-turn partial assistant snapshot (100/10) vs terminal alias (100/20)
    // without aggregate usage reconciles onto the alias (100/20, not 200/30).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-lagging-alias-no-agg',
            model: 'resolved-model',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'lagging-alias-no-agg',
          is_error: false,
          num_turns: 1,
          modelUsage: {
            'alias-model': {
              inputTokens: 100,
              outputTokens: 20,
              costUSD: 0.02,
            },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'lagging-alias-no-agg',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        costUSD: 0.02,
        modelUsage: {
          'alias-model': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
        },
      },
    });

    // Distinct models with differing prompt inputs (100 vs 50) that happen to share
    // an equal output count (10) without aggregate usage must NOT be collapsed.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-coincidental-out',
            model: 'model-b',
            usage: { input_tokens: 50, output_tokens: 10 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'coincidental-output-distinct',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 10, costUSD: 0.02 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'coincidental-output-distinct',
      usage: {
        inputTokens: 150,
        outputTokens: 20,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 10, costUSD: 0.02 },
          'model-b': { inputTokens: 50, outputTokens: 10, costUSD: 0 },
        },
      },
    });

    // Alias pair with identical counts (100/20) and partial aggregate carrying an
    // unexplained output remainder (output_tokens: 30, input_tokens omitted) must
    // reconcile onto the alias without double-billing input tokens (100/30, not 200/30).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-alias-partial-out-rem',
            model: 'resolved-model',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'alias-partial-out-rem',
          is_error: false,
          modelUsage: {
            'alias-model': {
              inputTokens: 100,
              outputTokens: 20,
              costUSD: 0.02,
            },
          },
          usage: { output_tokens: 30 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'alias-partial-out-rem',
      usage: {
        inputTokens: 100,
        outputTokens: 30,
        costUSD: 0.02,
        modelUsage: {
          'alias-model': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
        },
      },
    });

    // An empty or all-zero aggregate `usage: {}` must be treated as absent so
    // distinct models (100/30 vs 50/20) are not collapsed as aliases.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-empty-agg-b',
            model: 'model-b',
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'empty-agg-retains-both',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          },
          usage: {},
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'empty-agg-retains-both',
      usage: {
        inputTokens: 150,
        outputTokens: 50,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          'model-b': { inputTokens: 50, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // Partial aggregate carrying only an unrelated counter (cache_read_input_tokens: 10)
    // must NOT collapse distinct models whose prompt counts disagree (100/30 vs 50/20).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-unrelated-agg-b',
            model: 'model-b',
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'unrelated-agg-retains-both',
          is_error: false,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          },
          usage: { cache_read_input_tokens: 10 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'unrelated-agg-retains-both',
      usage: {
        inputTokens: 150,
        outputTokens: 50,
        cacheReadInputTokens: 10,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          'model-b': { inputTokens: 50, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // Equivalent model alias pair (provider/base alias vs dated snapshot) where
    // terminal output lags behind assistant output (100/10 vs 100/20) without
    // aggregate usage reconciles to the max counters (100/20, not 200/30).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-terminal-lagging-alias',
            model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'terminal-lagging-alias-no-agg',
          is_error: false,
          modelUsage: {
            'anthropic/claude-sonnet-4-5': {
              inputTokens: 100,
              outputTokens: 10,
              costUSD: 0.02,
            },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'terminal-lagging-alias-no-agg',
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        costUSD: 0.02,
        modelUsage: {
          'anthropic/claude-sonnet-4-5': {
            inputTokens: 100,
            outputTokens: 20,
            costUSD: 0.02,
          },
        },
      },
    });

    // Distinct unrelated models sharing only the same input count (100/10 vs 100/30)
    // without aggregate usage or model-identity evidence must NOT be merged.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-coincidental-in',
            model: 'model-a',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'coincidental-input-distinct',
          is_error: false,
          modelUsage: {
            'model-b': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'coincidental-input-distinct',
      usage: {
        inputTokens: 200,
        outputTokens: 40,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 10, costUSD: 0 },
          'model-b': { inputTokens: 100, outputTokens: 30, costUSD: 0.02 },
        },
      },
    });

    // Distinct model variants sharing a prefix (gpt-5.4 vs gpt-5.4-mini) in a
    // multi-turn response without aggregate usage must remain separate.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-gpt-5-4-mini',
            model: 'gpt-5.4-mini',
            usage: { input_tokens: 100, output_tokens: 15 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'distinct-model-variants',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'gpt-5.4': { inputTokens: 200, outputTokens: 40, costUSD: 0.05 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'distinct-model-variants',
      usage: {
        inputTokens: 300,
        outputTokens: 55,
        costUSD: 0.05,
        modelUsage: {
          'gpt-5.4': { inputTokens: 200, outputTokens: 40, costUSD: 0.05 },
          'gpt-5.4-mini': { inputTokens: 100, outputTokens: 15, costUSD: 0 },
        },
      },
    });

    // Multi-turn query where assistant snapshots emit both the base alias and dated
    // snapshot name (100 input each) while terminal reports 200 under the base alias
    // without aggregate usage reconciles to 200 (not 300).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-multi-turn-alias-1',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-multi-turn-alias-2',
            model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 100, output_tokens: 15 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'multi-turn-equivalent-aliases',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'claude-sonnet-4-5': {
              inputTokens: 200,
              outputTokens: 25,
              costUSD: 0.04,
            },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'multi-turn-equivalent-aliases',
      usage: {
        inputTokens: 200,
        outputTokens: 25,
        costUSD: 0.04,
        modelUsage: {
          'claude-sonnet-4-5': {
            inputTokens: 200,
            outputTokens: 25,
            costUSD: 0.04,
          },
        },
      },
    });

    // Two distinct models in a multi-turn query with equal counters (100/20 each)
    // and no aggregate usage must NOT be collapsed into a single model (200/40).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-two-turn-equal-b',
            model: 'model-b',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'two-turn-equal-distinct-no-agg',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'two-turn-equal-distinct-no-agg',
      usage: {
        inputTokens: 200,
        outputTokens: 40,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
          'model-b': { inputTokens: 100, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // Two explicitly different dated releases of the same model family must NOT
    // be folded together during Pass 1 even though both share the same base name.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-dated-release-2',
            model: 'claude-sonnet-4-5-20251001',
            usage: { input_tokens: 80, output_tokens: 15 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'distinct-dated-releases',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'claude-sonnet-4-5-20250929': {
              inputTokens: 100,
              outputTokens: 20,
              costUSD: 0.03,
            },
          },
          usage: { input_tokens: 180, output_tokens: 35 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'distinct-dated-releases',
      usage: {
        inputTokens: 180,
        outputTokens: 35,
        costUSD: 0.03,
        modelUsage: {
          'claude-sonnet-4-5-20250929': {
            inputTokens: 100,
            outputTokens: 20,
            costUSD: 0.03,
          },
          'claude-sonnet-4-5-20251001': {
            inputTokens: 80,
            outputTokens: 15,
            costUSD: 0,
          },
        },
      },
    });

    // Split terminal aliases: two assistant messages under `claude-sonnet-4-5` (100 in each)
    // while terminal splits the 200 tokens across `claude-sonnet-4-5` (100) and
    // `claude-sonnet-4-5-20250929` (100) must stay at 200 total (not 300).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-split-term-1',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-split-term-2',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 100, output_tokens: 15 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'split-terminal-aliases-no-double',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'claude-sonnet-4-5': {
              inputTokens: 100,
              outputTokens: 10,
              costUSD: 0.02,
            },
            'claude-sonnet-4-5-20250929': {
              inputTokens: 100,
              outputTokens: 15,
              costUSD: 0.02,
            },
          },
          usage: { input_tokens: 200, output_tokens: 25 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'split-terminal-aliases-no-double',
      usage: {
        inputTokens: 200,
        outputTokens: 25,
        costUSD: 0.04,
        modelUsage: {
          'claude-sonnet-4-5': {
            inputTokens: 100,
            outputTokens: 10,
            costUSD: 0.02,
          },
          'claude-sonnet-4-5-20250929': {
            inputTokens: 100,
            outputTokens: 15,
            costUSD: 0.02,
          },
        },
      },
    });

    // Two distinct models in a multi-turn query with equal counters (100/20 each)
    // and an unrelated partial aggregate (cache_read_input_tokens: 10) must NOT
    // be merged as aliases (200/40/10, not 100/20/10).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-two-turn-equal-unrelated-agg',
            model: 'model-b',
            usage: { input_tokens: 100, output_tokens: 20 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'two-turn-equal-unrelated-agg',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'model-a': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
          },
          usage: { cache_read_input_tokens: 10 },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'two-turn-equal-unrelated-agg',
      usage: {
        inputTokens: 200,
        outputTokens: 40,
        cacheReadInputTokens: 10,
        costUSD: 0.02,
        modelUsage: {
          'model-a': { inputTokens: 100, outputTokens: 20, costUSD: 0.02 },
          'model-b': { inputTokens: 100, outputTokens: 20, costUSD: 0 },
        },
      },
    });

    // When the first assistant snapshot for a message omits `model` (falling back
    // to requested model) and a later snapshot for the same ID reports the actual
    // model, an interrupted query must attribute tokens to the actual model.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-late-model',
            usage: { input_tokens: 100 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-late-model',
            model: 'actual-served-model',
            usage: { output_tokens: 25 },
          },
        };
        throw new Error('interrupted after late model arrival');
      })(),
    );
    await expect(
      sdkQueryWithUsage('review', { model: 'requested-fallback-model' }),
    ).resolves.toMatchObject({
      text: null,
      usage: {
        inputTokens: 100,
        outputTokens: 25,
        modelUsage: {
          'actual-served-model': { inputTokens: 100, outputTokens: 25 },
        },
      },
    });

    // Ambiguous undated assistant alias (`claude-sonnet-4-5` at 200/20 total)
    // matching two distinct dated releases in terminal `modelUsage` (100/10 each)
    // without aggregate usage reconciles against their combined 200/20 (not 300/30).
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-ambig-alias-1',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-ambig-alias-2',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'ambiguous-alias-combined-terminal',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'claude-sonnet-4-5-20250929': {
              inputTokens: 100,
              outputTokens: 10,
              costUSD: 0.02,
            },
            'claude-sonnet-4-5-20251001': {
              inputTokens: 100,
              outputTokens: 10,
              costUSD: 0.02,
            },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'ambiguous-alias-combined-terminal',
      usage: {
        inputTokens: 200,
        outputTokens: 20,
        costUSD: 0.04,
        modelUsage: {
          'claude-sonnet-4-5-20250929': {
            inputTokens: 100,
            outputTokens: 10,
            costUSD: 0.02,
          },
          'claude-sonnet-4-5-20251001': {
            inputTokens: 100,
            outputTokens: 10,
            costUSD: 0.02,
          },
        },
      },
    });

    // Ambiguous undated terminal alias alongside two distinct dated releases must
    // reconcile identically regardless of `modelUsage` key insertion order (300, not 400).
    const keyOrders: Array<
      Record<string, { inputTokens: number; costUSD: number }>
    > = [
      {
        'claude-sonnet-4-5-20250929': { inputTokens: 100, costUSD: 0.01 },
        'claude-sonnet-4-5-20251001': { inputTokens: 100, costUSD: 0.01 },
        'claude-sonnet-4-5': { inputTokens: 100, costUSD: 0.01 },
      },
      {
        'claude-sonnet-4-5-20251001': { inputTokens: 100, costUSD: 0.01 },
        'claude-sonnet-4-5-20250929': { inputTokens: 100, costUSD: 0.01 },
        'claude-sonnet-4-5': { inputTokens: 100, costUSD: 0.01 },
      },
      {
        'claude-sonnet-4-5': { inputTokens: 100, costUSD: 0.01 },
        'claude-sonnet-4-5-20250929': { inputTokens: 100, costUSD: 0.01 },
        'claude-sonnet-4-5-20251001': { inputTokens: 100, costUSD: 0.01 },
      },
    ];
    for (const [idx, orderedModelUsage] of keyOrders.entries()) {
      query.mockReturnValueOnce(
        (async function* () {
          yield {
            type: 'assistant',
            message: {
              id: `msg-order-${idx}-a`,
              model: 'claude-sonnet-4-5-20250929',
              usage: { input_tokens: 100 },
            },
          };
          yield {
            type: 'assistant',
            message: {
              id: `msg-order-${idx}-b`,
              model: 'claude-sonnet-4-5-20251001',
              usage: { input_tokens: 200 },
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            result: `ambiguous-terminal-order-${idx}`,
            is_error: false,
            num_turns: 2,
            modelUsage: orderedModelUsage,
            usage: { input_tokens: 300 },
          };
        })(),
      );
      await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
        text: `ambiguous-terminal-order-${idx}`,
        usage: {
          inputTokens: 300,
          costUSD: 0.03,
        },
      });
    }

    // Partially matched dated cluster retains its remaining unused budget (50) for
    // an ambiguous undated alias (150) alongside a second dated cluster (100) -> 200 total, not 250.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-partial-cluster-1',
            model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 50 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-partial-cluster-2',
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 150 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'partial-cluster-remaining-budget',
          is_error: false,
          num_turns: 2,
          modelUsage: {
            'claude-sonnet-4-5-20250929': { inputTokens: 100, costUSD: 0.02 },
            'claude-sonnet-4-5-20251001': { inputTokens: 100, costUSD: 0.02 },
          },
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'partial-cluster-remaining-budget',
      usage: {
        inputTokens: 200,
        costUSD: 0.04,
      },
    });

    // Nested `output_tokens_details.thinking_tokens` (Codex gateway shape) is
    // captured in both aggregate terminal results and assistant fallback snapshots.
    query.mockReturnValueOnce([
      {
        type: 'result',
        subtype: 'success',
        result: 'nested-thinking-aggregate',
        is_error: false,
        usage: {
          input_tokens: 80,
          output_tokens: 40,
          output_tokens_details: { thinking_tokens: 18 },
        },
      },
    ]);
    await expect(
      sdkQueryWithUsage('review', { model: 'gpt-5.4' }),
    ).resolves.toMatchObject({
      text: 'nested-thinking-aggregate',
      usage: {
        inputTokens: 80,
        outputTokens: 40,
        reasoningTokens: 18,
        modelUsage: {
          'gpt-5.4': { inputTokens: 80, outputTokens: 40, reasoningTokens: 18 },
        },
      },
    });

    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-nested-thinking-interrupt',
            model: 'gpt-5.4',
            usage: {
              input_tokens: 60,
              output_tokens: 30,
              output_tokens_details: { thinking_tokens: 12 },
            },
          },
        };
        throw new Error('interrupted after nested thinking');
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: null,
      usage: {
        inputTokens: 60,
        outputTokens: 30,
        reasoningTokens: 12,
        modelUsage: {
          'gpt-5.4': { inputTokens: 60, outputTokens: 30, reasoningTokens: 12 },
        },
      },
    });

    // Repeated assistant events for the same message ID reporting complementary
    // partial counters (input first, output second) merge independently on failure.
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-complementary',
            model: 'claude-sonnet',
            usage: { input_tokens: 100 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'msg-complementary',
            model: 'claude-sonnet',
            usage: { output_tokens: 20 },
          },
        };
        throw new Error('stream interrupted after complementary updates');
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: null,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        modelUsage: {
          'claude-sonnet': { inputTokens: 100, outputTokens: 20 },
        },
      },
    });
  });

  test('does not misclassify no-default-keychain errors as missing Keychain items', async () => {
    if (process.platform !== 'darwin') return;
    const initial = {
      accessToken: 'no-default-access',
      refreshToken: 'no-default-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-no-default-kc',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    let capturedDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      return successfulConversation('ok');
    });
    execFileMock.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb?: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb?.(
          Object.assign(new Error('no default keychain'), { code: 1 }),
          '',
          'security: SecKeychainCopyDefault: A default keychain could not be found.',
        );
      },
    );
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-no-default-kc',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('ok');
    expect(fs.existsSync(capturedDir)).toBe(true);
    fs.rmSync(capturedDir, { recursive: true, force: true });
  });

  test('logs and preserves temp directory when Keychain deletion fails with non-not-found error', async () => {
    if (process.platform !== 'darwin') return;
    const initial = {
      accessToken: 'del-fail-access',
      refreshToken: 'del-fail-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    };
    providerConfig.providers = [
      {
        id: 'oauth-del-fail',
        type: 'official',
        claudeOAuthCredentials: initial,
      },
    ];
    let capturedDir = '';
    query.mockImplementationOnce(({ options }) => {
      capturedDir = options.env.CLAUDE_CONFIG_DIR;
      return successfulConversation('ok');
    });
    // First call: find-generic-password finds existing (unrotated) entry.
    execFileMock.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb?: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb?.(null, JSON.stringify({ claudeAiOauth: initial }), '');
      },
    );
    // Second call: delete-generic-password fails with Keychain locked (code 36).
    execFileMock.mockImplementationOnce(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb?: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb?.(
          Object.assign(new Error('keychain locked'), {
            code: 36,
            stderr: 'User interaction is not allowed',
          }),
          '',
          'User interaction is not allowed',
        );
      },
    );
    const res = await sdkQueryWithUsage('preview', {
      providerId: 'oauth-del-fail',
      providerConfig: {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        anthropicModel: 'bound',
        updatedAt: null,
        claudeOAuthCredentials: initial,
      },
      customEnv: {},
    });
    expect(res.text).toBe('ok');
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        service: expect.stringMatching(/^Claude Code-credentials-[a-f0-9]{8}$/),
      }),
      expect.stringContaining('could not delete isolated Keychain entry'),
    );
    expect(fs.existsSync(capturedDir)).toBe(true);
    fs.rmSync(capturedDir, { recursive: true, force: true });
  });

  test('preserves token counts from aggregate usage or assistant fallback when modelUsage has cost only', async () => {
    query.mockReturnValueOnce([
      {
        type: 'result',
        subtype: 'success',
        result: 'agg-fallback',
        is_error: false,
        modelUsage: { 'cost-only-model': { costUSD: 0.04 } },
        usage: { input_tokens: 40, output_tokens: 12 },
      },
    ]);
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'agg-fallback',
      usage: {
        inputTokens: 40,
        outputTokens: 12,
        costUSD: 0.04,
        modelUsage: {
          'cost-only-model': {
            inputTokens: 40,
            outputTokens: 12,
            costUSD: 0.04,
          },
        },
      },
    });

    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'msg-cost-only',
            model: 'assistant-model',
            usage: { input_tokens: 30, output_tokens: 9 },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'assistant-fallback',
          is_error: false,
          modelUsage: { 'cost-only-model': { costUSD: 0.05 } },
          duration_ms: 88,
          num_turns: 1,
        };
      })(),
    );
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'assistant-fallback',
      usage: {
        inputTokens: 30,
        outputTokens: 9,
        costUSD: 0.05,
        durationMs: 88,
        numTurns: 1,
      },
    });

    // Partial per-model usage (input only) reconciles missing output tokens from aggregate usage.
    query.mockReturnValueOnce([
      {
        type: 'result',
        subtype: 'success',
        result: 'partial-reconciled',
        is_error: false,
        modelUsage: { 'partial-model': { inputTokens: 100 } },
        usage: { input_tokens: 100, output_tokens: 50 },
        total_cost_usd: 0.06,
      },
    ]);
    await expect(sdkQueryWithUsage('review')).resolves.toMatchObject({
      text: 'partial-reconciled',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        costUSD: 0.06,
        modelUsage: {
          'partial-model': {
            inputTokens: 100,
            outputTokens: 50,
            costUSD: 0.06,
          },
        },
      },
    });

    // Multi-model cost-only entries retain aggregate token counts without double-counting.
    query.mockReturnValueOnce([
      {
        type: 'result',
        subtype: 'success',
        result: 'multi-model-reconciled',
        is_error: false,
        modelUsage: {
          'model-a': { costUSD: 0.01 },
          'model-b': { costUSD: 0.02 },
        },
        usage: { input_tokens: 120, output_tokens: 45 },
      },
    ]);
    await expect(
      sdkQueryWithUsage('review', { model: 'model-a' }),
    ).resolves.toMatchObject({
      text: 'multi-model-reconciled',
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        costUSD: 0.03,
        modelUsage: {
          'model-a': { inputTokens: 120, outputTokens: 45, costUSD: 0.01 },
          'model-b': { inputTokens: 0, outputTokens: 0, costUSD: 0.02 },
        },
      },
    });
  });

  test('aggregates prototype-key model names without polluting Object.prototype', async () => {
    query.mockReturnValueOnce(
      (async function* () {
        yield {
          type: 'assistant',
          message: {
            id: 'proto-1',
            model: '__proto__',
            usage: { input_tokens: 7, output_tokens: 3 },
          },
        };
        yield {
          type: 'assistant',
          message: {
            id: 'ctor-1',
            model: 'constructor',
            usage: { input_tokens: 5, output_tokens: 2 },
          },
        };
        throw new Error('aborted');
      })(),
    );
    const res = await sdkQueryWithUsage('review');
    expect(res.usage?.inputTokens).toBe(12);
    expect(res.usage?.outputTokens).toBe(5);
    expect(Object.getPrototypeOf(res.usage?.modelUsage)).toBeNull();
    expect(res.usage?.modelUsage?.['__proto__']).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
    });
    expect(res.usage?.modelUsage?.['constructor']).toMatchObject({
      inputTokens: 5,
      outputTokens: 2,
    });
    expect(
      (Object.prototype as Record<string, unknown>).inputTokens,
    ).toBeUndefined();
  });

  test('retains usage on SDK errors with only aggregate usage', async () => {
    query.mockReturnValue([
      {
        type: 'result',
        subtype: 'error_max_turns',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 3,
        },
        total_cost_usd: 0.01,
      },
    ]);
    expect(await sdkQueryWithUsage('review')).toMatchObject({
      text: null,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheCreationInputTokens: 3,
        modelUsage: { 'test-model': { costUSD: 0.01 } },
      },
    });
  });
});
