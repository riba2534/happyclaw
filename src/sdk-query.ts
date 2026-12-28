/**
 * Lightweight Claude Agent SDK wrapper for simple text-in → text-out queries.
 * Replaces all `claude --print` CLI calls so authentication uses the
 * provider configured in the settings page (ANTHROPIC_API_KEY / OAuth / Base URL).
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UsagePayload } from './usage-service.js';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  type ClaudeOAuthCredentials,
  type ClaudeProviderConfig,
  buildClaudeAiOauthPayload,
  buildClaudeEnvLines,
  clearInheritedClaudeProviderEnv,
  getClaudeProviderConfig,
  getGlobalProvider,
  getProviderById,
  providerToConfig,
  updateProviderOAuthCredentialsIfCurrent,
  writeCredentialsFile,
} from './runtime-config.js';
import {
  notifyClaudeOAuthCredentialsRefreshed,
  refreshClaudeProviderOAuth,
} from './claude-oauth-refresh.js';
import { handOffClaudeOAuthRotation } from './claude-oauth-live-runners.js';
import { updateProviderSessionCredentials } from './provider-session-credentials.js';
import {
  claudeKeychainServiceName,
  isClearedClaudeAiOauth,
  normalizeClaudeAiOauth,
} from './macos-keychain-credentials.js';

function execSecurity(args: string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      args,
      { encoding: 'utf-8', timeout: KEYCHAIN_CLI_TIMEOUT_MS },
      (err, stdout) => {
        if (err) reject(err);
        else resolve({ stdout: String(stdout ?? '') });
      },
    );
  });
}
import { logger } from './logger.js';
import {
  CodexGatewayRunnerLease,
  applyCodexGatewayNoProxy,
  resolveCodexGatewayLaunchConfig,
} from './codex-gateway/runner-tokens.js';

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
  return (await sdkQueryWithUsage(prompt, opts)).text;
}

const OAUTH_SDK_REFRESH_GUARD_MS = 6 * 60_000;
const KEYCHAIN_CLI_TIMEOUT_MS = 5_000;

export async function sdkQueryWithUsage(
  prompt: string,
  opts?: {
    providerId?: string;
    providerConfig?: ClaudeProviderConfig;
    customEnv?: Record<string, string>;
    model?: string;
    timeout?: number;
    effort?: 'low' | 'medium';
    maxTurns?: number;
  },
): Promise<{
  text: string | null;
  usage: UsagePayload | null;
  model: string | null;
}> {
  let tempConfigDir: string | undefined;
  let isolatedConfigDir: string | undefined;
  let expectedOAuth: ClaudeOAuthCredentials | null = null;
  let usage: UsagePayload | null = null;
  let model: string | undefined;
  const timeout = opts?.timeout ?? 60_000;
  const deadline = Date.now() + timeout;

  // 构造隔离的 env 副本传给 SDK（options.env 是子进程 env 的权威来源）。
  // 不再突变全局 process.env、也无需 mutex 串行化，因此多个 sdkQuery（/recall、
  // 自动标题、bug 上报、task 解析等）可并发执行、凭据互不串扰。
  // Without a model of the caller's, these short calls run on the selected
  // connection's background model (its small-fast role) when it names one,
  // the way Claude Code's own background calls do; else on its model.
  const globalProvider = opts?.providerConfig ? undefined : getGlobalProvider();
  const providerId = opts?.providerId ?? globalProvider?.id;
  let providerConfig = opts?.providerConfig ?? getClaudeProviderConfig();
  if (providerConfig.claudeOAuthCredentials && providerId) {
    // Host-owned pre-refresh keeps isolated SDK queries clear of Claude Code's
    // own 5-minute refresh window and prevents single-use refresh token loss.
    // Bound the wait by the caller's deadline while letting the shared host
    // refresh finish independently in the background.
    const waitMs = Math.max(0, deadline - Date.now());
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = await Promise.race([
      refreshClaudeProviderOAuth(providerId),
      new Promise<'timeout'>((resolve) => {
        refreshTimer = setTimeout(() => resolve('timeout'), waitMs);
      }),
    ]);
    clearTimeout(refreshTimer);
    if (refresh === 'timeout') {
      logger.warn(
        { providerId, timeout },
        'sdkQuery timed out during OAuth refresh',
      );
      return { text: null, usage: null, model: opts?.model ?? null };
    }
    if (
      refresh.status === 'needs_relogin' ||
      refresh.status === 'no_credentials' ||
      (refresh.status === 'failed' && refresh.terminal)
    ) {
      logger.warn(
        { providerId, status: refresh.status },
        'sdkQuery OAuth provider unavailable',
      );
      return { text: null, usage: null, model: opts?.model ?? null };
    }
    const latest = getProviderById(providerId);
    if (!latest?.claudeOAuthCredentials) {
      logger.warn(
        { providerId, status: refresh.status },
        'sdkQuery OAuth provider or credentials missing after refresh',
      );
      return { text: null, usage: null, model: opts?.model ?? null };
    }
    providerConfig = {
      ...providerConfig,
      claudeOAuthCredentials: providerToConfig(latest).claudeOAuthCredentials,
    };
    const expiresAt = providerConfig.claudeOAuthCredentials?.expiresAt;
    if (
      (refresh.status === 'failed' || refresh.status === 'backoff') &&
      typeof expiresAt === 'number' &&
      expiresAt - Date.now() <= OAUTH_SDK_REFRESH_GUARD_MS
    ) {
      logger.warn(
        { providerId, status: refresh.status },
        'sdkQuery blocked to avoid uncoordinated SDK OAuth refresh',
      );
      return { text: null, usage: null, model: opts?.model ?? null };
    }
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    logger.warn({ providerId, timeout }, 'sdkQuery timed out before launch');
    return { text: null, usage: null, model: opts?.model ?? null };
  }
  const smallFast = opts?.model ? undefined : providerConfig.roles?.smallFast;
  const storedConfig = smallFast
    ? { ...providerConfig, anthropicModel: smallFast }
    : providerConfig;
  // A Codex provider gets a gateway token scoped to this one query.
  const codexGatewayLease = new CodexGatewayRunnerLease({
    kind: 'sdk-query',
  });
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), remainingMs);

  try {
    const config = resolveCodexGatewayLaunchConfig(
      storedConfig,
      'host',
      codexGatewayLease,
    );
    const envLines = buildClaudeEnvLines(config, opts?.customEnv);
    const env: Record<string, string | undefined> = { ...process.env };
    clearInheritedClaudeProviderEnv(env);
    for (const line of envLines) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      env[line.slice(0, eq)] = line.slice(eq + 1);
    }
    if (config.claudeOAuthCredentials) {
      expectedOAuth = buildClaudeAiOauthPayload(config);
      tempConfigDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'happyclaw-sdk-query-'),
      );
      fs.chmodSync(tempConfigDir, 0o700);
      writeCredentialsFile(tempConfigDir, config);
      // Claude Code also scopes its macOS Keychain lookup by config path.
      isolatedConfigDir = fs.realpathSync(tempConfigDir);
      env.CLAUDE_CONFIG_DIR = isolatedConfigDir;
      env.CLAUDE_SECURESTORAGE_CONFIG_DIR = isolatedConfigDir;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
    }
    if (config !== storedConfig) applyCodexGatewayNoProxy(env, 'host');
    // Third-party providers default the Agent effort to max. These are short
    // text utilities (titles, recall, task parsing), so the effort below must
    // not be outranked by that provider-wide environment default.
    delete env.CLAUDE_CODE_EFFORT_LEVEL;

    model = opts?.model || config.anthropicModel || undefined;

    let result = '';
    const conversation = query({
      prompt,
      options: {
        ...(model && { model }),
        env,
        maxTurns: opts?.maxTurns ?? 2,
        // sdkQuery is intentionally text-only. allowedTools controls permission
        // prompts, not tool visibility, so isolate both tools and settings/skills.
        tools: [],
        skills: [],
        settingSources: [],
        allowedTools: [],
        permissionMode: 'bypassPermissions' as const,
        allowDangerouslySkipPermissions: true,
        // One-shot utility calls: no transcript in the service user's
        // ~/.claude/projects, no extended thinking, minimal effort.
        persistSession: false,
        thinking: { type: 'disabled' as const },
        effort: opts?.effort ?? 'low',
        abortController,
      },
    });

    for await (const event of conversation) {
      if (event.type === 'result')
        usage = extractUsageFromResult(event, model) ?? usage;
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

    return { text: result.trim() || null, usage, model: model ?? null };
  } catch (err) {
    logger.warn(
      { err: (err as Error).message?.slice(0, 200) },
      'sdkQuery failed',
    );
    return { text: null, usage, model: model ?? null };
  } finally {
    clearTimeout(timer);
    codexGatewayLease.revoke();
    if (tempConfigDir) {
      const targetDir = isolatedConfigDir ?? tempConfigDir;
      let canDeleteTempDir = true;
      if (providerId && expectedOAuth) {
        canDeleteTempDir = await persistAndCleanTempOAuth(
          targetDir,
          providerId,
          expectedOAuth,
        );
      } else if (process.platform === 'darwin') {
        await deleteIsolatedKeychainEntry(targetDir);
      }
      if (canDeleteTempDir) {
        fs.rmSync(tempConfigDir, { recursive: true, force: true });
      }
    }
  }
}

function parseRotatedOAuth(
  raw: string,
  expected: ClaudeOAuthCredentials,
): ClaudeOAuthCredentials | null {
  const parsed = JSON.parse(raw) as { claudeAiOauth?: unknown };
  if (!parsed?.claudeAiOauth || isClearedClaudeAiOauth(parsed.claudeAiOauth)) {
    return null;
  }
  const normalized = normalizeClaudeAiOauth(parsed.claudeAiOauth);
  const rotated =
    normalized.accessToken !== expected.accessToken ||
    normalized.refreshToken !== expected.refreshToken ||
    normalized.expiresAt !== expected.expiresAt;
  if (!rotated) return null;
  return {
    ...normalized,
    scopes: normalized.scopes.length ? normalized.scopes : expected.scopes,
    ...(normalized.subscriptionType
      ? { subscriptionType: normalized.subscriptionType }
      : expected.subscriptionType
        ? { subscriptionType: expected.subscriptionType }
        : {}),
  };
}

function isKeychainItemNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const stderr = String(
    (err as { stderr?: unknown }).stderr ?? '',
  ).toLowerCase();
  return code === 44 || stderr.includes('could not be found');
}

async function readIsolatedKeychainOAuth(
  configDir: string,
  expected: ClaudeOAuthCredentials,
): Promise<{
  rotated: ClaudeOAuthCredentials | null;
  present: boolean;
  readFailed: boolean;
}> {
  if (process.platform !== 'darwin') {
    return { rotated: null, present: false, readFailed: false };
  }
  const service = claudeKeychainServiceName(configDir);
  try {
    const { stdout } = await execSecurity([
      'find-generic-password',
      '-s',
      service,
      '-w',
    ]);
    const raw = stdout.trim();
    if (!raw) return { rotated: null, present: true, readFailed: false };
    return {
      rotated: parseRotatedOAuth(raw, expected),
      present: true,
      readFailed: false,
    };
  } catch (err) {
    if (isKeychainItemNotFound(err)) {
      return { rotated: null, present: false, readFailed: false };
    }
    logger.warn(
      { err: (err as Error).message?.slice(0, 200), service },
      'sdkQuery could not read isolated Keychain OAuth; preserving entry',
    );
    return { rotated: null, present: true, readFailed: true };
  }
}

async function deleteIsolatedKeychainEntry(configDir: string): Promise<void> {
  if (process.platform !== 'darwin') return;
  try {
    await execSecurity([
      'delete-generic-password',
      '-s',
      claudeKeychainServiceName(configDir),
    ]);
  } catch {
    // Entry was never created or already deleted.
  }
}

async function persistAndCleanTempOAuth(
  configDir: string,
  providerId: string,
  expected: ClaudeOAuthCredentials,
): Promise<boolean> {
  let fileRotated: ClaudeOAuthCredentials | null = null;
  let fileReadFailed = false;
  try {
    const raw = fs.readFileSync(
      path.join(configDir, '.credentials.json'),
      'utf-8',
    );
    fileRotated = parseRotatedOAuth(raw, expected);
  } catch (err) {
    fileReadFailed = true;
    logger.warn(
      { err: (err as Error).message?.slice(0, 200), providerId },
      'sdkQuery could not read temporary OAuth credentials',
    );
  }
  const keychain = await readIsolatedKeychainOAuth(configDir, expected);
  const candidate =
    keychain.rotated && fileRotated
      ? keychain.rotated.expiresAt >= fileRotated.expiresAt
        ? keychain.rotated
        : fileRotated
      : (keychain.rotated ?? fileRotated);

  if (candidate) {
    try {
      const persisted = updateProviderOAuthCredentialsIfCurrent(
        providerId,
        expected,
        candidate,
      );
      if (persisted) {
        const updated = getProviderById(providerId);
        if (updated) {
          try {
            updateProviderSessionCredentials(
              providerId,
              providerToConfig(updated),
            );
          } catch (err) {
            logger.warn(
              { err: (err as Error).message?.slice(0, 200), providerId },
              'sdkQuery could not project rotated OAuth credentials to sessions',
            );
          }
        }
        void handOffClaudeOAuthRotation(providerId).catch((err) => {
          logger.warn(
            { err: (err as Error).message?.slice(0, 200), providerId },
            'sdkQuery could not hand off rotated OAuth credentials to live runners',
          );
        });
        notifyClaudeOAuthCredentialsRefreshed(providerId);
      } else {
        const current = getProviderById(providerId)?.claudeOAuthCredentials;
        const confirmedSuperseded =
          Boolean(current) &&
          (current!.accessToken === candidate.accessToken ||
            current!.expiresAt >= candidate.expiresAt);
        if (!confirmedSuperseded) {
          logger.warn(
            { providerId },
            'sdkQuery OAuth CAS returned false without confirmed newer credentials; preserving temp store',
          );
          return false;
        }
      }
    } catch (err) {
      logger.warn(
        { err: (err as Error).message?.slice(0, 200), providerId },
        'sdkQuery could not persist rotated OAuth credentials; preserving temp store',
      );
      return false;
    }
  }

  if (keychain.present && !keychain.readFailed) {
    await deleteIsolatedKeychainEntry(configDir);
  }
  return !fileReadFailed && !keychain.readFailed;
}

const posNum = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

function extractUsageFromResult(
  event: Record<string, unknown>,
  fallbackModel?: string | null,
): UsagePayload | null {
  const modelUsage: NonNullable<UsagePayload['modelUsage']> = {};
  const t = { in: 0, out: 0, cr: 0, cc: 0, think: 0, cost: 0 };

  const rawMap = event.modelUsage;
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [name, raw] of Object.entries(
      rawMap as Record<string, Record<string, unknown>>,
    )) {
      if (!raw || typeof raw !== 'object') continue;
      const e = {
        inputTokens: posNum(raw.inputTokens),
        outputTokens: posNum(raw.outputTokens),
        cacheReadInputTokens: posNum(raw.cacheReadInputTokens),
        cacheCreationInputTokens: posNum(raw.cacheCreationInputTokens),
        reasoningTokens: posNum(raw.thinkingTokens ?? raw.reasoningTokens),
        costUSD: posNum(raw.costUSD),
      };
      if (
        e.inputTokens +
          e.outputTokens +
          e.cacheReadInputTokens +
          e.cacheCreationInputTokens +
          e.reasoningTokens +
          e.costUSD ===
        0
      ) {
        continue;
      }
      modelUsage[name] = e;
      t.in += e.inputTokens;
      t.out += e.outputTokens;
      t.cr += e.cacheReadInputTokens;
      t.cc += e.cacheCreationInputTokens;
      t.think += e.reasoningTokens;
      t.cost += e.costUSD;
    }
  }

  if (Object.keys(modelUsage).length === 0) {
    const raw = event.usage as Record<string, unknown> | undefined;
    if (raw && typeof raw === 'object') {
      t.in = posNum(raw.input_tokens);
      t.out = posNum(raw.output_tokens);
      t.cr = posNum(raw.cache_read_input_tokens);
      t.cc = posNum(raw.cache_creation_input_tokens);
      t.cost = posNum(event.total_cost_usd);
      if (t.in + t.out + t.cr + t.cc + t.cost > 0) {
        modelUsage[fallbackModel?.trim() || 'unknown'] = {
          inputTokens: t.in,
          outputTokens: t.out,
          cacheReadInputTokens: t.cr,
          cacheCreationInputTokens: t.cc,
          reasoningTokens: 0,
          costUSD: t.cost,
        };
      }
    }
  } else if (t.cost === 0) {
    t.cost = posNum(event.total_cost_usd);
  }

  if (t.in + t.out + t.cr + t.cc + t.think + t.cost === 0) return null;
  return {
    inputTokens: t.in,
    outputTokens: t.out,
    cacheReadInputTokens: t.cr,
    cacheCreationInputTokens: t.cc,
    ...(t.think > 0 ? { reasoningTokens: t.think } : {}),
    costUSD: t.cost,
    durationMs: posNum(event.duration_ms),
    numTurns: posNum(event.num_turns),
    modelUsage,
  };
}
