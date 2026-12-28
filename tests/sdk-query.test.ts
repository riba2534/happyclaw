import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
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
        stderr: 'could not be found',
      });
      cb?.(err, '', 'could not be found');
    },
  ),
);
const refreshClaudeProviderOAuth = vi.hoisted(() =>
  vi.fn(async () => ({ status: 'not_due' as const })),
);
const notifyClaudeOAuthCredentialsRefreshed = vi.hoisted(() => vi.fn());
const handOffClaudeOAuthRotation = vi.hoisted(() =>
  vi.fn(async () => ({ delivered: 0, failed: 0 })),
);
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
}));
vi.mock('../src/claude-oauth-live-runners.js', () => ({
  handOffClaudeOAuthRotation,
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
  logger: { warn: vi.fn() },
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
        stderr: 'could not be found',
      });
      cb?.(err, '', 'could not be found');
    },
  );
  refreshClaudeProviderOAuth.mockReset();
  refreshClaudeProviderOAuth.mockResolvedValue({ status: 'not_due' });
  notifyClaudeOAuthCredentialsRefreshed.mockReset();
  handOffClaudeOAuthRotation.mockReset();
  handOffClaudeOAuthRotation.mockResolvedValue({ delivered: 0, failed: 0 });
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
    expect(Date.now() - started).toBeLessThan(200);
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
