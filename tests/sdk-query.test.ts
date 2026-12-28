import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ClaudeProviderConfig } from '../src/runtime-config.js';
import {
  estimateKabooModelCostUSD,
  priceKabooUsageByModel,
} from '../src/kaboo-pricing.js';

const query = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
const providerConfig = vi.hoisted(() => ({
  current: { anthropicModel: 'test-model' } as Record<string, string>,
  providers: [] as Array<Record<string, unknown>>,
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }));
vi.mock('../src/claude-oauth-refresh.js', () => ({
  refreshClaudeProviderOAuth: refresh,
}));
vi.mock('../src/runtime-config.js', async (original) => {
  const actual = await original<typeof import('../src/runtime-config.js')>();
  const getProviderById = (id: string) =>
    providerConfig.providers.find((p) => p.id === id);
  return {
    ...actual,
    buildClaudeEnvLines: (
      config: ClaudeProviderConfig,
      customEnv = {
        TEST_GLOBAL_ONLY: 'global',
        CLAUDE_CODE_EFFORT_LEVEL: 'max',
      },
    ) => actual.buildClaudeEnvLines(config, customEnv),
    getClaudeProviderConfig: () => providerConfig.current,
    getGlobalProvider: () => null,
    getProviders: () => providerConfig.providers,
    getProviderById,
    providerOAuthGrantIdIfCurrent: (id: string, expected: unknown) =>
      JSON.stringify(getProviderById(id)?.claudeOAuthCredentials) ===
      JSON.stringify(expected)
        ? 'grant'
        : undefined,
  };
});
vi.mock('../src/logger.js', () => ({ logger: { warn } }));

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
  refresh.mockReset();
  warn.mockReset();
  providerConfig.current = {
    anthropicModel: 'test-model',
    anthropicApiKey: 'test-key',
  };
  providerConfig.providers = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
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
    expect(
      query.mock.calls[0][0].options.includePartialMessages,
    ).toBeUndefined();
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

  test('a recall model changes only the requested model, not the global environment', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/synthetic/host');
    query.mockReturnValue(successfulConversation('recall'));
    await sdkQuery('recall', { model: 'override' });
    expect(query.mock.calls[0][0].options.env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/synthetic/host',
      ANTHROPIC_MODEL: 'test-model',
      TEST_GLOBAL_ONLY: 'global',
    });
    expect(refresh).not.toHaveBeenCalled();
  });
});

const bound: ClaudeProviderConfig = {
  anthropicModel: 'bound-model',
  anthropicBaseUrl: 'https://gateway.invalid',
  anthropicApiKey: 'bound-key',
  anthropicAuthToken: '',
  claudeCodeOauthToken: '',
  claudeOAuthCredentials: null,
  updatedAt: null,
};

function oauthConfig() {
  const config = {
    ...bound,
    anthropicBaseUrl: '',
    anthropicApiKey: '',
    claudeOAuthCredentials: {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    },
  };
  providerConfig.providers = [{ ...config, id: 'oauth' }];
  return config;
}

const assistant = {
  type: 'assistant',
  message: {
    id: 'msg-1',
    model: 'actual-model',
    usage: {
      input_tokens: 10,
      output_tokens: 15,
      output_tokens_details: { thinking_tokens: 4 },
      cache_read_input_tokens: 7,
    },
  },
};

describe('sdkQueryWithUsage', () => {
  test('uses the selected provider alone and never forwards workspace settings or headers', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/synthetic/host');
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'ambient');
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'X-Host: ambient');
    let dir = '';
    query.mockImplementation(({ options }) => {
      dir = options.env.CLAUDE_CONFIG_DIR;
      expect(options.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(dir);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(dir)).toEqual([]);
      return successfulConversation(' ok ');
    });
    const response = await sdkQueryWithUsage('preview', {
      providerConfig: bound,
      model: 'selected',
      workspaceCustomEnv: {
        HTTPS_PROXY: 'http://override.invalid',
        NODE_OPTIONS: '--require=untrusted',
        ANTHROPIC_API_KEY: 'override',
        ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant: override',
      },
    });
    expect(response).toMatchObject({
      text: 'ok',
      model: 'selected',
      usage: null,
    });
    const { env } = query.mock.calls[0][0].options;
    expect(env).toMatchObject({
      ANTHROPIC_API_KEY: 'bound-key',
      ANTHROPIC_MODEL: 'selected',
      ANTHROPIC_BASE_URL: bound.anthropicBaseUrl,
    });
    expect(env.TEST_GLOBAL_ONLY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(env.NODE_OPTIONS).toBe(process.env.NODE_OPTIONS);
    expect(env.HTTPS_PROXY).toBe(process.env.HTTPS_PROXY);
    expect(fs.existsSync(dir)).toBe(false);
    expect(process.env.CLAUDE_CONFIG_DIR).toBe('/synthetic/host');
  });

  test('uses the host refresh and gives the SDK only the current access token, even on failure', async () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ambient-refresh');
    const config = oauthConfig();
    const credentials = {
      ...config.claudeOAuthCredentials,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
    };
    refresh.mockImplementation(async () => {
      providerConfig.providers[0].claudeOAuthCredentials = credentials;
      return { status: 'refreshed', credentials };
    });
    let files: string[] = [];
    query.mockImplementation(({ options }) => {
      files = fs.readdirSync(options.env.CLAUDE_CONFIG_DIR);
      throw new Error('new-access new-refresh');
    });
    const response = await sdkQueryWithUsage('preview', {
      providerId: 'oauth',
      providerConfig: config,
      customEnv: { CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'connection-refresh' },
    });
    expect(response.text).toBeNull();
    expect(refresh).toHaveBeenCalledWith('oauth');
    expect(query).toHaveBeenCalledOnce();
    const { env } = query.mock.calls[0][0].options;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('new-access');
    expect(env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN).toBeUndefined();
    expect(files).toEqual([]);
    expect(fs.existsSync(env.CLAUDE_CONFIG_DIR)).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /new-access|new-refresh/,
    );
  });

  test('rejects an unbound, superseded, or unavailable OAuth login instead of using host credentials', async () => {
    const provider = oauthConfig();
    refresh.mockResolvedValueOnce({ status: 'failed', terminal: false });
    refresh.mockResolvedValueOnce({ status: 'superseded' });
    for (const providerId of [undefined, 'oauth', 'oauth']) {
      const response = await sdkQueryWithUsage('preview', {
        providerConfig: provider,
        providerId,
      });
      expect(response.text).toBeNull();
      expect(response.timedOut).toBeFalsy();
    }
    expect(query).not.toHaveBeenCalled();
  });

  test('uses a fresh token only while the selected login is still current', async () => {
    const opts = { providerId: 'oauth', providerConfig: oauthConfig() };
    refresh.mockResolvedValueOnce({ status: 'not_due' });
    query.mockReturnValue(successfulConversation('ok'));
    await expect(sdkQueryWithUsage('preview', opts)).resolves.toMatchObject({
      text: 'ok',
    });
    expect(query.mock.calls[0][0].options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(
      'old-access',
    );
    refresh.mockImplementationOnce(async () => {
      providerConfig.providers = [];
      return { status: 'not_due' };
    });
    await expect(sdkQueryWithUsage('preview', opts)).resolves.toMatchObject({
      text: null,
    });
    expect(query).toHaveBeenCalledOnce();
  });

  test('the deadline includes the host refresh and prevents a late SDK launch', async () => {
    vi.useFakeTimers();
    const provider = oauthConfig();
    const ready = Promise.withResolvers<{ status: 'not_due' }>();
    refresh.mockReturnValue(ready.promise);
    const pending = sdkQueryWithUsage('preview', {
      providerConfig: provider,
      providerId: 'oauth',
      timeout: 25,
    });
    await vi.dynamicImportSettled();
    expect(refresh).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({
      text: null,
      usage: null,
      timedOut: true,
    });
    ready.resolve({ status: 'not_due' });
    await vi.advanceTimersByTimeAsync(0);
    expect(query).not.toHaveBeenCalled();
  });

  test('prefers the latest per-model totals over assistant and aggregate counts, splitting thinking once', async () => {
    query.mockReturnValue([
      assistant,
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
        usage: { input_tokens: 20, output_tokens: 100 },
      },
    ]);
    const result = await sdkQueryWithUsage('review', {
      providerConfig: bound,
      customEnv: { ANTHROPIC_CUSTOM_HEADERS: 'X-Provider: selected' },
      model: 'fast',
      effort: 'medium',
      maxTurns: 1,
    });
    expect(result).toMatchObject({
      text: 'ok',
      model: 'fast',
      usage: {
        inputTokens: 9,
        outputTokens: 1,
        reasoningTokens: 2,
        cacheReadInputTokens: 7,
        costUSD: 0.02,
        durationMs: 99,
        numTurns: 1,
        modelUsage: { two: { outputTokens: 1, reasoningTokens: 2 } },
      },
    });
    expect(Object.keys(result.usage!.modelUsage!)).toEqual(['one', 'two']);
    expect(query.mock.calls[0][0].options).toMatchObject({
      model: 'fast',
      effort: 'medium',
      maxTurns: 1,
      env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Provider: selected' },
      tools: [],
      skills: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
    });
  });

  test('a gateway-served model gets the single matching request row and rate, not a second charge', async () => {
    const model = 'claude-haiku-5-5';
    const served = 'claude-opus-5-5';
    const usage = {
      input_tokens: 30,
      output_tokens: 5,
      cache_read_input_tokens: 7,
      cache_creation_input_tokens: 2,
    };
    const row = {
      inputTokens: 30,
      outputTokens: 5,
      cacheReadInputTokens: 7,
      cacheCreationInputTokens: 2,
      thinkingTokens: 2,
      costUSD: 0.01,
    };
    // A live assistant can carry the start estimate rather than the final
    // usage. With no main-loop total we need an exact assistant snapshot.
    for (const includeMainTotal of [true, false]) {
      query.mockReturnValue([
        {
          type: 'assistant',
          message: {
            id: 'reply',
            model: served,
            usage: includeMainTotal
              ? { input_tokens: 400, output_tokens: 1 }
              : usage,
          },
        },
        {
          type: 'result',
          subtype: 'success',
          num_turns: 1,
          result: 'ok',
          modelUsage: { [model]: row },
          usage: includeMainTotal ? usage : undefined,
        },
      ]);
      const result = await sdkQueryWithUsage('preview', {
        providerConfig: bound,
        model,
      });
      expect(result.model).toBe(model);
      const bill = result.usage!;
      expect(Object.keys(bill.modelUsage!)).toEqual([served]);
      const expected = {
        inputTokens: 30,
        outputTokens: 3,
        reasoningTokens: 2,
        cacheReadInputTokens: 7,
        cacheCreationInputTokens: 2,
        costUSD: 0.01,
      };
      expect(bill).toMatchObject(expected);
      expect(bill.modelUsage![served]).toEqual(expected);
      const priced = priceKabooUsageByModel(bill, bill.modelUsage);
      expect(priced.unroundedCostUSD).toBe(
        estimateKabooModelCostUSD(served, expected),
      );
      expect(priced.unroundedCostUSD).not.toBe(
        estimateKabooModelCostUSD(model, expected),
      );
    }
  });

  test('does not relabel unproven gateway usage or auxiliary calls', async () => {
    const model = 'requested';
    const usage = { input_tokens: 30, output_tokens: 5 };
    const row = { inputTokens: 30, outputTokens: 5 };
    const terminal = {
      type: 'result',
      subtype: 'success',
      result: 'ok',
      usage,
      modelUsage: { [model]: row },
    };
    for (const events of [
      [
        assistant,
        { ...terminal, usage: { ...usage, cache_read_input_tokens: 1 } },
      ],
      [assistant, { ...terminal, usage: undefined }],
      [assistant, { ...terminal, modelUsage: { [model]: row, extra: row } }],
      [assistant, { ...terminal, num_turns: 2 }],
      [
        assistant,
        { ...assistant, message: { ...assistant.message, id: 'other' } },
        terminal,
      ],
      [{ ...assistant, parent_tool_use_id: 'child' }, terminal],
      [
        {
          ...assistant,
          message: { ...assistant.message, model: '<synthetic>' },
        },
        terminal,
      ],
    ]) {
      query.mockReturnValue(events);
      const result = await sdkQueryWithUsage('preview', {
        providerConfig: bound,
        model,
      });
      expect(result.usage?.modelUsage?.[model]).toMatchObject(row);
    }
  });

  test('only a confirmed fully cached final delta can replace the SDK start estimate', async () => {
    // SDK 0.3.358 retains the start estimate as fresh input when the
    // terminal delta says zero, even though it also adds the cache hit.
    const model = 'claude-haiku-5-5';
    const served = 'claude-opus-5-5';
    const start = {
      input_tokens: 120,
      output_tokens: 1,
      cache_read_input_tokens: 0,
    };
    const counted = {
      input_tokens: 120,
      output_tokens: 24,
      cache_read_input_tokens: 120,
    };
    const last = { ...counted, input_tokens: 0 };
    const row = {
      inputTokens: 120,
      outputTokens: 24,
      cacheReadInputTokens: 120,
    };
    async function run({
      initial = start,
      delta = last,
      rows = { [model]: row },
      extraStart = false,
    } = {}) {
      const message = { id: 'reply', model: served, usage: initial };
      const begin = {
        type: 'stream_event',
        event: { type: 'message_start', message },
      };
      query.mockReturnValue([
        begin,
        ...(extraStart ? [begin] : []),
        { type: 'assistant', message },
        {
          type: 'stream_event',
          event: {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: delta,
          },
        },
        {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          num_turns: 1,
          usage: counted,
          modelUsage: rows,
        },
      ]);
      const result = await sdkQueryWithUsage('preview', {
        providerConfig: bound,
        model,
      });
      return result.usage!;
    }
    const bill = await run();
    expect(bill).toMatchObject({
      inputTokens: 0,
      cacheReadInputTokens: 120,
      outputTokens: 24,
      modelUsage: { [served]: { ...row, inputTokens: 0 } },
    });
    expect(query.mock.calls[0][0].options.includePartialMessages).toBe(true);
    expect(Object.keys(bill.modelUsage!)).toEqual([served]);
    for (const options of [
      { delta: { ...last, input_tokens: 1 } },
      { delta: { ...last, cache_read_input_tokens: 0 } },
      { delta: { ...last, cache_read_input_tokens: 119 } },
      { initial: { ...start, cache_read_input_tokens: 120 } },
      { initial: { ...start, input_tokens: 119 } },
      { extraStart: true },
      { rows: { [model]: { ...row, inputTokens: 121 } } },
      { rows: { [model]: row, extra: row } },
    ]) {
      const unchanged = await run(options);
      expect(unchanged.inputTokens).toBeGreaterThanOrEqual(120);
    }
  });

  test('keeps aggregate usage but not upstream error text when model totals have no tokens', async () => {
    query.mockReturnValue([
      assistant,
      {
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'API error',
        modelUsage: { ignored: { costUSD: 0.01 } },
        total_cost_usd: 0.01,
        usage: {
          input_tokens: 80,
          output_tokens: 40,
          cache_creation_input_tokens: 3,
          output_tokens_details: { thinking_tokens: 18 },
        },
      },
    ]);
    const response = await sdkQueryWithUsage('preview', {
      providerConfig: bound,
    });
    expect(response).toMatchObject({
      text: null,
      usage: {
        inputTokens: 80,
        outputTokens: 22,
        reasoningTokens: 18,
        cacheCreationInputTokens: 3,
        costUSD: 0.01,
        modelUsage: {
          'bound-model': { outputTokens: 22, reasoningTokens: 18 },
        },
      },
    });
  });

  test('uses only the last snapshot per assistant message if the stream throws, even for prototype-like model ids', async () => {
    query.mockReturnValue(
      (async function* () {
        yield {
          ...assistant,
          message: {
            ...assistant.message,
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        };
        yield assistant;
        yield {
          ...assistant,
          message: {
            id: 'msg-2',
            model: '__proto__',
            usage: { output_tokens: 3 },
          },
        };
        throw new Error('stream interrupted');
      })(),
    );
    const response = await sdkQueryWithUsage('preview', {
      providerConfig: bound,
    });
    expect(response).toMatchObject({
      text: null,
      usage: {
        inputTokens: 10,
        outputTokens: 14,
        reasoningTokens: 4,
        cacheReadInputTokens: 7,
        numTurns: 2,
        modelUsage: {
          'actual-model': { outputTokens: 11, reasoningTokens: 4 },
        },
      },
    });
    expect(response.usage?.modelUsage?.['__proto__']).toMatchObject({
      outputTokens: 3,
    });
  });

  test('the SDK deadline aborts the query, keeps available usage and revokes the gateway token', async () => {
    vi.useFakeTimers();
    providerConfig.providers = [
      {
        id: 'codex',
        anthropicAuthToken: 'stored',
        codexOAuthCredentials: { accessToken: 'stub' },
      },
    ];
    query.mockImplementation(({ options }) =>
      (async function* () {
        yield assistant;
        await new Promise((resolve) =>
          options.abortController.signal.addEventListener('abort', resolve),
        );
        yield { type: 'result', subtype: 'success', result: 'too late' };
      })(),
    );
    const pending = sdkQueryWithUsage('preview', {
      providerConfig: {
        ...bound,
        anthropicApiKey: '',
        anthropicBaseUrl: CODEX_GATEWAY_BASE_URL_PLACEHOLDER,
        anthropicAuthToken: 'stored',
      },
      timeout: 25,
    });
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({
      text: null,
      timedOut: true,
      usage: { outputTokens: 11, reasoningTokens: 4 },
    });
    const { env, abortController } = query.mock.calls[0][0].options;
    expect(abortController.signal.aborted).toBe(true);
    expect(env.NO_PROXY).toContain('127.0.0.1');
    expect(env.ANTHROPIC_API_KEY).toMatch(/^hcgw_/);
    expect(resolveCodexGatewayToken(env.ANTHROPIC_API_KEY)).toBeNull();
    expect(fs.existsSync(env.CLAUDE_CONFIG_DIR)).toBe(false);
  });
});
