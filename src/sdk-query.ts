/**
 * Lightweight Claude Agent SDK wrapper for simple text-in → text-out queries.
 * Replaces all `claude --print` CLI calls so authentication uses the
 * provider configured in the settings page (ANTHROPIC_API_KEY / OAuth / Base URL).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  query,
  type ModelUsage,
  type SDKAssistantMessage,
  type SDKPartialAssistantMessage,
  type SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  buildClaudeAiOauthPayload,
  buildClaudeEnvLines,
  clearInheritedClaudeProviderEnv,
  getClaudeProviderConfig,
  getGlobalProvider,
  getProviderById,
  providerOAuthGrantIdIfCurrent,
  providerToConfig,
  type ClaudeProviderConfig,
} from './runtime-config.js';
import { normalizeKabooTokenUsage } from './kaboo-pricing.js';
import type { UsagePayload } from './usage-service.js';
import { logger } from './logger.js';
import {
  CodexGatewayRunnerLease,
  applyCodexGatewayNoProxy,
  resolveCodexGatewayLaunchConfig,
} from './codex-gateway/runner-tokens.js';

interface TextQueryOptions {
  /** Only the selected connection's environment is trusted on the host. */
  customEnv?: Record<string, string>;
  model?: string;
  effort?: 'low' | 'medium';
  maxTurns?: number;
}

interface MeteredQueryOptions extends TextQueryOptions {
  providerId?: string;
  providerConfig?: ClaudeProviderConfig;
  timeout?: number;
  /** Accepted for compatibility but never forwarded, including custom headers. */
  workspaceCustomEnv?: Record<string, string>;
}

function textQuery(
  prompt: string,
  storedConfig: ClaudeProviderConfig,
  lease: CodexGatewayRunnerLease,
  abortController: AbortController,
  options: TextQueryOptions & { dir?: string },
) {
  const config = resolveCodexGatewayLaunchConfig(storedConfig, 'host', lease);
  const envLines = buildClaudeEnvLines(config, options.customEnv);
  const env: Record<string, string | undefined> = { ...process.env };
  clearInheritedClaudeProviderEnv(env);
  for (const line of envLines) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  if (config !== storedConfig) applyCodexGatewayNoProxy(env, 'host');
  // A provider-wide effort default must not override a short call's effort.
  delete env.CLAUDE_CODE_EFFORT_LEVEL;
  const { dir } = options;
  if (dir) {
    env.CLAUDE_CONFIG_DIR = dir;
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR = dir;
    delete env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN;
  }
  const model = options.model || config.anthropicModel;
  return query({
    prompt,
    options: {
      ...(model && { model }),
      ...(dir && {
        cwd: dir,
        strictMcpConfig: true,
        includePartialMessages: true,
      }),
      env,
      maxTurns: options.maxTurns ?? 2,
      // allowedTools controls permission prompts, not tool visibility.
      tools: [],
      skills: [],
      settingSources: [],
      allowedTools: [],
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      persistSession: false,
      thinking: { type: 'disabled' },
      effort: options.effort ?? 'low',
      abortController,
    },
  });
}

/**
 * Send a prompt to Claude and return the plain-text response.
 * Uses the provider configured in the web settings (not a separate CLI install).
 *
 * @param prompt  The user prompt text
 * @param opts.model   Override model (defaults to the global connection's
 *                     background model, else its model)
 * @param opts.timeout Timeout in ms (default 60 000)
 * @returns The assistant's text response, or null on failure
 */
export async function sdkQuery(
  prompt: string,
  opts?: { model?: string; timeout?: number },
): Promise<string | null> {
  const timeout = opts?.timeout ?? 60_000;

  // 构造隔离的 env 副本传给 SDK（options.env 是子进程 env 的权威来源）。
  // 不再突变全局 process.env、也无需 mutex 串行化，因此多个 sdkQuery（/recall、
  // 自动标题、bug 上报、task 解析等）可并发执行、凭据互不串扰。
  // Without a model of the caller's, these short calls run on the global
  // connection's background model (its small-fast role) when it names one,
  // the way Claude Code's own background calls do; else on its model.
  const globalConfig = getClaudeProviderConfig();
  const smallFast = opts?.model ? undefined : globalConfig.roles?.smallFast;
  const storedConfig = smallFast
    ? { ...globalConfig, anthropicModel: smallFast }
    : globalConfig;
  // A Codex provider gets a gateway token scoped to this one query.
  const codexGatewayLease = new CodexGatewayRunnerLease({
    kind: 'sdk-query',
  });
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeout);

  try {
    let result = '';
    const conversation = textQuery(
      prompt,
      storedConfig,
      codexGatewayLease,
      abortController,
      { model: opts?.model },
    );

    for await (const event of conversation) {
      // A success result with is_error carries the API error text in
      // `result`; it must not be returned as generated content.
      if (
        event.type === 'result' &&
        event.subtype === 'success' &&
        !event.is_error
      ) {
        result = event.result;
      }
    }

    return result.trim() || null;
  } catch (err) {
    logger.warn(
      { err: (err as Error).message?.slice(0, 200) },
      'sdkQuery failed',
    );
    return null;
  } finally {
    clearTimeout(timer);
    codexGatewayLease.revoke();
  }
}

interface AssistantUsage {
  model: string;
  usage: SDKAssistantMessage['message']['usage'];
  main: boolean;
}

interface StreamUsage {
  starts: number;
  id?: string;
  final?: Extract<
    SDKPartialAssistantMessage['event'],
    { type: 'message_delta' }
  >['usage'];
}
type SdkCounters = Partial<ModelUsage> &
  Partial<AssistantUsage['usage']> & {
    // ChatGPT gateway's Messages API extension.
    output_tokens_details?: { thinking_tokens?: number };
  };

// SDK totals can use the requested model while the reply names the model
// the gateway served. Only relabel a single row covering exactly that call.
function meteredModelRows(
  result: SDKResultMessage | undefined,
  assistant: Map<string, AssistantUsage>,
  model: string | null,
  stream: StreamUsage,
) {
  const rows = Object.entries(result?.modelUsage ?? {});
  if (
    rows.length !== 1 ||
    assistant.size !== 1 ||
    (result?.num_turns ?? 1) !== 1 ||
    stream.starts > 1 ||
    (stream.id && !assistant.has(stream.id))
  ) {
    return rows;
  }
  const [name, row] = rows[0];
  const [reply] = assistant.values();
  const served = typeof reply.model === 'string' ? reply.model.trim() : '';
  const main = result?.usage ?? reply.usage;
  const created = row?.cacheCreationInputTokens ?? 0;
  if (
    !row ||
    !reply.main ||
    !served ||
    served === 'unknown' ||
    served === '<synthetic>' ||
    (name !== model && name !== served) ||
    row.inputTokens !== main.input_tokens ||
    row.outputTokens !== main.output_tokens ||
    (row.cacheReadInputTokens ?? 0) !== (main.cache_read_input_tokens ?? 0) ||
    created !== (main.cache_creation_input_tokens ?? 0)
  ) {
    return rows;
  }

  // SDK 0.3.358 keeps the start estimate alongside the final cache hit for
  // a fully cached prompt. A zero alone can be a placeholder, not evidence.
  const final = stream.final;
  const fullyCached =
    final?.input_tokens === 0 &&
    row.cacheReadInputTokens > 0 &&
    final.cache_read_input_tokens === row.cacheReadInputTokens &&
    (final.cache_creation_input_tokens ?? 0) === created &&
    final.output_tokens === row.outputTokens &&
    reply.usage.input_tokens === row.inputTokens &&
    !reply.usage.cache_read_input_tokens &&
    !reply.usage.cache_creation_input_tokens;
  rows[0] = [served, fullyCached ? { ...row, inputTokens: 0 } : row];
  return rows;
}

function queryUsage(
  result: SDKResultMessage | undefined,
  assistant: Map<string, AssistantUsage>,
  model: string | null,
  stream: StreamUsage,
): UsagePayload | null {
  const empty = () => ({ ...normalizeKabooTokenUsage({}), costUSD: 0 });
  const total = empty();
  const modelUsage: Record<string, typeof total> = Object.create(null);
  const add = (name: string, raw: SdkCounters, cost = raw.costUSD) => {
    const tokens = normalizeKabooTokenUsage({
      inputTokens: raw.inputTokens ?? raw.input_tokens,
      outputTokens: raw.outputTokens ?? raw.output_tokens,
      cacheReadInputTokens:
        raw.cacheReadInputTokens ?? raw.cache_read_input_tokens ?? 0,
      cacheCreationInputTokens:
        raw.cacheCreationInputTokens ?? raw.cache_creation_input_tokens ?? 0,
      reasoningTokens:
        raw.thinkingTokens ?? raw.output_tokens_details?.thinking_tokens,
    });
    // SDK output includes thinking. Our quota and pricing add separate buckets.
    tokens.reasoningTokens = Math.min(
      tokens.reasoningTokens,
      tokens.outputTokens,
    );
    tokens.outputTokens -= tokens.reasoningTokens;
    if (!Object.values(tokens).some(Boolean)) return;
    const row = (modelUsage[name] ??= empty());
    for (const target of [row, total]) {
      target.inputTokens += tokens.inputTokens;
      target.outputTokens += tokens.outputTokens;
      target.cacheReadInputTokens += tokens.cacheReadInputTokens;
      target.cacheCreationInputTokens += tokens.cacheCreationInputTokens;
      target.reasoningTokens += tokens.reasoningTokens;
      if (cost && Number.isFinite(cost) && cost > 0) target.costUSD += cost;
    }
  };

  // A one-shot query has one authoritative total. Never add its overlapping
  // model, main-loop and assistant counters together or infer model aliases.
  const rows = meteredModelRows(result, assistant, model, stream);
  for (const [name, row] of rows) {
    if (row) add(name, row);
  }
  if (!Object.keys(modelUsage).length && result?.usage) {
    add(model || 'unknown', result.usage, result.total_cost_usd);
  }
  if (!Object.keys(modelUsage).length) {
    for (const message of assistant.values()) {
      add(message.model || model || 'unknown', message.usage);
    }
  }
  if (!Object.keys(modelUsage).length) return null;
  return {
    ...total,
    costUSD: result?.total_cost_usd ?? total.costUSD,
    durationMs: result?.duration_ms ?? 0,
    numTurns: result?.num_turns ?? (assistant.size || 1),
    modelUsage,
  };
}

/** A short call never owns a refresh token, credentials file or Keychain item. */
async function oauthAccessToken(
  config: ClaudeProviderConfig,
  providerId?: string,
) {
  const current = buildClaudeAiOauthPayload(config);
  if (
    !current?.refreshToken ||
    !providerId ||
    config.anthropicBaseUrl ||
    config.anthropicApiKey ||
    config.anthropicAuthToken
  ) {
    return null;
  }
  const grant = providerOAuthGrantIdIfCurrent(providerId, current);
  if (grant === undefined) return null;
  const { refreshClaudeProviderOAuth } =
    await import('./claude-oauth-refresh.js');
  const outcome = await refreshClaudeProviderOAuth(providerId);
  if (outcome.status !== 'not_due' && outcome.status !== 'refreshed') {
    return null;
  }
  const active = outcome.status === 'refreshed' ? outcome.credentials : current;
  if (
    !active.accessToken?.trim() ||
    !Number.isFinite(active.expiresAt) ||
    active.expiresAt <= Date.now() ||
    providerOAuthGrantIdIfCurrent(providerId, active) !== grant
  ) {
    return null;
  }
  return active.accessToken;
}

/** Isolated, metered one-shot query for the workspace's selected connection. */
export async function sdkQueryWithUsage(
  prompt: string,
  opts: MeteredQueryOptions = {},
): Promise<{
  text: string | null;
  usage: UsagePayload | null;
  model: string | null;
  timedOut?: boolean;
}> {
  const lease = new CodexGatewayRunnerLease({ kind: 'sdk-query' });
  const controller = new AbortController();
  const assistant = new Map<string, AssistantUsage>();
  const stream: StreamUsage = { starts: 0 };
  let result: SDKResultMessage | undefined;
  let model = opts.model || null;
  let dir: string | undefined;

  async function run() {
    const provider = opts.providerConfig
      ? null
      : opts.providerId
        ? getProviderById(opts.providerId)
        : getGlobalProvider();
    if (opts.providerId && !opts.providerConfig && !provider) return null;
    const selected =
      opts.providerConfig ??
      (provider ? providerToConfig(provider) : getClaudeProviderConfig());
    model =
      opts.model ||
      selected.roles?.smallFast ||
      selected.anthropicModel ||
      null;
    const config = { ...selected, anthropicModel: model || '' };
    const customEnv = opts.customEnv ?? provider?.customEnv ?? {};
    if (selected.claudeOAuthCredentials) {
      const token = await oauthAccessToken(
        selected,
        opts.providerId ?? provider?.id,
      );
      if (!token) {
        logger.warn('sdkQueryWithUsage: bound OAuth credentials unavailable');
        return null;
      }
      config.claudeOAuthCredentials = null;
      config.claudeCodeOauthToken = token;
    }
    // The host's shared refresh may finish after this caller's deadline.
    if (controller.signal.aborted) return null;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-sdk-query-'));
    const conversation = textQuery(prompt, config, lease, controller, {
      dir: fs.realpathSync(dir),
      customEnv,
      effort: opts.effort,
      maxTurns: opts.maxTurns,
    });
    for await (const event of conversation) {
      if (controller.signal.aborted) return null;
      if (event.type === 'result') result = event;
      if (event.type === 'stream_event' && !event.parent_tool_use_id) {
        const part = event.event;
        if (part.type === 'message_start') {
          stream.starts++;
          stream.id = part.message.id;
        } else if (part.type === 'message_delta' && part.delta.stop_reason) {
          stream.final = part.usage;
        }
      }
      if (event.type === 'assistant' && event.message.usage) {
        // Several content blocks can carry snapshots of the same message.
        const { id, model, usage } = event.message;
        const main = !event.parent_tool_use_id && !event.error;
        assistant.set(id || event.uuid, { model, usage, main });
      }
    }
    return result?.subtype === 'success' && !result.is_error
      ? result.result.trim() || null
      : null;
  }

  const timeout = opts.timeout ?? 60_000;
  if (timeout <= 0) return { text: null, model, usage: null, timedOut: true };
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve(null);
    }, timeout);
  });
  let text: string | null = null;
  try {
    text = await Promise.race([run(), deadline]);
  } catch {
    // Upstream errors may contain request data or authentication headers.
    if (!controller.signal.aborted) logger.warn('sdkQueryWithUsage failed');
  } finally {
    clearTimeout(timer);
    lease.revoke();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        logger.warn('sdkQueryWithUsage temporary directory cleanup failed');
      }
    }
  }
  return {
    text,
    model,
    usage: queryUsage(result, assistant, model, stream),
    ...(timedOut ? { timedOut: true } : {}),
  };
}
