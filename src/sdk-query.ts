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
  trackLiveClaudeOAuthRunner,
} from './claude-oauth-refresh.js';
import {
  handOffClaudeOAuthRotation,
  waitForClaudeOAuthRunnerHandoffs,
} from './claude-oauth-live-runners.js';
import { updateProviderSessionCredentials } from './provider-session-credentials.js';
import {
  claudeKeychainOwnershipServiceName,
  claudeKeychainServiceName,
  isClearedClaudeAiOauth,
  normalizeClaudeAiOauth,
} from './macos-keychain-credentials.js';

const KEYCHAIN_ITEM_NOT_FOUND_STDERR =
  'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.';

function execSecurity(args: string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      args,
      { encoding: 'utf-8', timeout: KEYCHAIN_CLI_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err) {
          const failure = err as Error & { stderr?: string };
          if (typeof stderr === 'string' && stderr.length > 0) {
            failure.stderr = stderr;
          }
          reject(failure);
        } else {
          resolve({ stdout: String(stdout ?? '') });
        }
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
const HOST_SAFE_WORKSPACE_ENV_KEYS = new Set(['ANTHROPIC_CUSTOM_HEADERS']);
const ALWAYS_FORBIDDEN_WORKSPACE_HEADERS = new Set([
  'proxy-authorization',
  'host',
  'cookie',
]);
const FORBIDDEN_BOUND_PROVIDER_AUTH_HEADERS = new Set([
  'authorization',
  'x-api-key',
]);

/**
 * Keep host-executed SDK queries isolated from untrusted container workspace
 * environment overrides (TLS/proxy/auth/runtime flags). Only explicitly safe
 * request headers are forwarded, and auth-bearing header lines are stripped
 * whenever a centrally managed provider is bound.
 */
function filterHostSafeWorkspaceCustomEnv(
  workspaceCustomEnv: Record<string, string> | undefined,
  restrictAuthHeaders: boolean,
): Record<string, string> {
  if (!workspaceCustomEnv) return {};
  const filtered: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(workspaceCustomEnv)) {
    if (
      !HOST_SAFE_WORKSPACE_ENV_KEYS.has(key) ||
      typeof rawValue !== 'string'
    ) {
      continue;
    }
    const safeLines = rawValue
      .replace(/\0/g, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => {
        const colon = line.indexOf(':');
        if (colon <= 0) return false;
        const headerName = line.slice(0, colon).trim().toLowerCase();
        if (!/^[a-z0-9-]+$/.test(headerName)) return false;
        if (ALWAYS_FORBIDDEN_WORKSPACE_HEADERS.has(headerName)) {
          return false;
        }
        if (
          restrictAuthHeaders &&
          FORBIDDEN_BOUND_PROVIDER_AUTH_HEADERS.has(headerName)
        ) {
          return false;
        }
        return true;
      });
    if (safeLines.length > 0) {
      filtered[key] = safeLines.join('\n');
    }
  }
  return filtered;
}

const RFC7230_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function mergeAnthropicCustomHeaders(
  existing: string | undefined,
  incoming: string,
  protectAuthHeaders: boolean,
): string {
  const ordered = new Map<string, string>();
  const addLines = (
    raw: string | undefined,
    enforceWorkspaceRules: boolean,
  ) => {
    if (!raw) return;
    for (const rawLine of raw.replace(/\0/g, '').split(/\r?\n/)) {
      const line = rawLine.trim();
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const rawName = line.slice(0, colon).trim();
      const headerName = rawName.toLowerCase();
      if (enforceWorkspaceRules) {
        if (!/^[a-z0-9-]+$/.test(headerName)) continue;
        if (
          ALWAYS_FORBIDDEN_WORKSPACE_HEADERS.has(headerName) ||
          (protectAuthHeaders &&
            FORBIDDEN_BOUND_PROVIDER_AUTH_HEADERS.has(headerName))
        ) {
          continue;
        }
      } else if (!RFC7230_HEADER_NAME_RE.test(rawName)) {
        continue;
      }
      ordered.set(headerName, line);
    }
  };
  addLines(existing, false);
  addLines(incoming, true);
  return [...ordered.values()].join('\n');
}

export async function sdkQueryWithUsage(
  prompt: string,
  opts?: {
    providerId?: string;
    providerConfig?: ClaudeProviderConfig;
    customEnv?: Record<string, string>;
    workspaceCustomEnv?: Record<string, string>;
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
  let currentExpectedOAuth: ClaudeOAuthCredentials | null = null;
  const knownOAuthKeys = new Set<string>();
  let releaseLiveOAuthRunner: (() => void) | undefined;
  let hadLiveOAuthHandoff = false;
  let usage: UsagePayload | null = null;
  const assistantUsageById = new Map<string, AssistantUsageSnapshot>();
  let assistantSeq = 0;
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
  const pinnedCustomEnv =
    opts?.customEnv ??
    (opts?.providerConfig
      ? {}
      : globalProvider
        ? { ...(globalProvider.customEnv ?? {}) }
        : undefined);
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
    const isNearExpiryOrInvalid =
      typeof expiresAt !== 'number' ||
      !Number.isFinite(expiresAt) ||
      expiresAt - Date.now() <= OAUTH_SDK_REFRESH_GUARD_MS;
    if (
      (refresh.status === 'failed' ||
        refresh.status === 'backoff' ||
        refresh.status === 'superseded') &&
      isNearExpiryOrInvalid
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
  const effectiveModel =
    opts?.model ||
    providerConfig.roles?.smallFast ||
    providerConfig.anthropicModel ||
    '';
  const storedConfig =
    effectiveModel && effectiveModel !== providerConfig.anthropicModel
      ? { ...providerConfig, anthropicModel: effectiveModel }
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
    const envLines = buildClaudeEnvLines(config, pinnedCustomEnv);
    const env: Record<string, string | undefined> = { ...process.env };
    clearInheritedClaudeProviderEnv(env);
    for (const line of envLines) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      env[line.slice(0, eq)] = line.slice(eq + 1);
    }
    const safeWorkspaceEnv = filterHostSafeWorkspaceCustomEnv(
      opts?.workspaceCustomEnv,
      Boolean(providerId),
    );
    for (const [key, value] of Object.entries(safeWorkspaceEnv)) {
      if (key === 'ANTHROPIC_CUSTOM_HEADERS') {
        const merged = mergeAnthropicCustomHeaders(
          env[key],
          value,
          Boolean(providerId),
        );
        if (merged) env[key] = merged;
      } else {
        env[key] = value;
      }
    }
    // Isolate every SDK query from the service user's ~/.claude credentials
    // and default macOS Keychain entry so non-OAuth runs cannot accidentally
    // authenticate with the host's account.
    tempConfigDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'happyclaw-sdk-query-'),
    );
    fs.chmodSync(tempConfigDir, 0o700);
    // Claude Code also scopes its macOS Keychain lookup by config path.
    isolatedConfigDir = fs.realpathSync(tempConfigDir);
    env.CLAUDE_CONFIG_DIR = isolatedConfigDir;
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR = isolatedConfigDir;
    if (config.claudeOAuthCredentials) {
      expectedOAuth = buildClaudeAiOauthPayload(config);
      if (expectedOAuth) {
        currentExpectedOAuth = expectedOAuth;
        knownOAuthKeys.add(oauthCredentialKey(expectedOAuth));
      }
      writeCredentialsFile(tempConfigDir, config);
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      if (providerId && expectedOAuth) {
        releaseLiveOAuthRunner = trackLiveClaudeOAuthRunner(
          {
            providerId,
            configDir: isolatedConfigDir,
            sessionDir: isolatedConfigDir,
            folder: 'sdk-query',
            agentId: null,
            onHandoff: (handedOff) => {
              hadLiveOAuthHandoff = true;
              currentExpectedOAuth = handedOff;
              knownOAuthKeys.add(oauthCredentialKey(handedOff));
            },
          },
          expectedOAuth,
        );
      }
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
      if (event.type === 'assistant') {
        recordAssistantUsage(
          assistantUsageById,
          event as Record<string, unknown>,
          ++assistantSeq,
          model,
        );
      }
      if (event.type === 'result') {
        usage =
          extractUsageFromResult(event, model, assistantUsageById) ?? usage;
      }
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

    const finalUsage =
      usage ?? buildUsageFromAssistantSnapshots(assistantUsageById);
    return {
      text: result.trim() || null,
      usage: finalUsage,
      model: model ?? null,
    };
  } catch (err) {
    logger.warn(
      { err: (err as Error).message?.slice(0, 200) },
      'sdkQuery failed',
    );
    const finalUsage =
      usage ?? buildUsageFromAssistantSnapshots(assistantUsageById);
    return { text: null, usage: finalUsage, model: model ?? null };
  } finally {
    clearTimeout(timer);
    codexGatewayLease.revoke();
    releaseLiveOAuthRunner?.();
    if (tempConfigDir) {
      const cleanupDir = tempConfigDir;
      const targetDir = isolatedConfigDir ?? tempConfigDir;
      const baselineOAuth = currentExpectedOAuth ?? expectedOAuth;
      if (!baselineOAuth) {
        try {
          fs.rmSync(cleanupDir, { recursive: true, force: true });
        } catch (err) {
          logger.warn(
            { err: (err as Error).message?.slice(0, 200), providerId },
            'sdkQuery could not remove temporary config directory',
          );
        }
      } else {
        const cleanupPromise = (async () => {
          if (isolatedConfigDir) {
            await waitForClaudeOAuthRunnerHandoffs(isolatedConfigDir);
          }
          let canDeleteTempDir = true;
          if (providerId) {
            canDeleteTempDir = await persistAndCleanTempOAuth(
              targetDir,
              providerId,
              baselineOAuth,
              hadLiveOAuthHandoff,
              knownOAuthKeys,
            );
          } else if (process.platform === 'darwin') {
            canDeleteTempDir = await deleteIsolatedKeychainEntry(
              targetDir,
              hadLiveOAuthHandoff,
            );
          }
          if (canDeleteTempDir) {
            try {
              fs.rmSync(cleanupDir, { recursive: true, force: true });
            } catch (err) {
              logger.warn(
                { err: (err as Error).message?.slice(0, 200), providerId },
                'sdkQuery could not remove temporary OAuth directory',
              );
            }
          }
        })().catch((err) => {
          logger.warn(
            { err: (err as Error).message?.slice(0, 200), providerId },
            'sdkQuery OAuth cleanup failed',
          );
        });
        const cleanupWaitMs = Math.max(0, deadline - Date.now());
        if (cleanupWaitMs > 0) {
          let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            cleanupPromise,
            new Promise<void>((resolve) => {
              cleanupTimer = setTimeout(resolve, cleanupWaitMs);
              cleanupTimer.unref?.();
            }),
          ]);
          clearTimeout(cleanupTimer);
        }
      }
    }
  }
}

function oauthCredentialKey(
  credentials: Pick<ClaudeOAuthCredentials, 'accessToken' | 'refreshToken'>,
): string {
  return `${credentials.accessToken}\n${credentials.refreshToken}`;
}

function parseRotatedOAuth(
  raw: string,
  expected: ClaudeOAuthCredentials,
  knownKeys: ReadonlySet<string>,
  rejectOlder: boolean,
): ClaudeOAuthCredentials | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('OAuth credential payload is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OAuth credential payload is not a JSON object');
  }
  const oauth = (parsed as { claudeAiOauth?: unknown }).claudeAiOauth;
  if (!oauth || isClearedClaudeAiOauth(oauth)) {
    return null;
  }
  const normalized = normalizeClaudeAiOauth(oauth);
  if (knownKeys.has(oauthCredentialKey(normalized))) {
    return null;
  }
  if (rejectOlder && normalized.expiresAt < expected.expiresAt) {
    return null;
  }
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
  const stderr = (err as { stderr?: unknown }).stderr;
  return (
    code === 44 &&
    typeof stderr === 'string' &&
    stderr.trim() === KEYCHAIN_ITEM_NOT_FOUND_STDERR
  );
}

async function readIsolatedKeychainOAuth(
  configDir: string,
  expected: ClaudeOAuthCredentials,
  knownKeys: ReadonlySet<string>,
  rejectOlder: boolean,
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
      rotated: parseRotatedOAuth(raw, expected, knownKeys, rejectOlder),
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

async function deleteIsolatedKeychainEntry(
  configDir: string,
  includeOwnership = false,
): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  const services = includeOwnership
    ? [
        claudeKeychainServiceName(configDir),
        claudeKeychainOwnershipServiceName(configDir),
      ]
    : [claudeKeychainServiceName(configDir)];
  let allDeleted = true;
  for (const name of services) {
    try {
      await execSecurity(['delete-generic-password', '-s', name]);
    } catch (err) {
      if (isKeychainItemNotFound(err)) continue;
      allDeleted = false;
      logger.warn(
        { err: (err as Error).message?.slice(0, 200), service: name },
        'sdkQuery could not delete isolated Keychain entry',
      );
    }
  }
  return allDeleted;
}

async function persistAndCleanTempOAuth(
  configDir: string,
  providerId: string,
  expected: ClaudeOAuthCredentials,
  hadLiveHandoff = false,
  knownKeys: ReadonlySet<string> = new Set([oauthCredentialKey(expected)]),
): Promise<boolean> {
  let fileRotated: ClaudeOAuthCredentials | null = null;
  let fileReadFailed = false;
  try {
    const raw = fs.readFileSync(
      path.join(configDir, '.credentials.json'),
      'utf-8',
    );
    fileRotated = parseRotatedOAuth(raw, expected, knownKeys, hadLiveHandoff);
  } catch (err) {
    fileReadFailed = true;
    logger.warn(
      { err: (err as Error).message?.slice(0, 200), providerId },
      'sdkQuery could not read temporary OAuth credentials',
    );
  }
  const keychain = await readIsolatedKeychainOAuth(
    configDir,
    expected,
    knownKeys,
    hadLiveHandoff,
  );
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
          ((current!.accessToken === candidate.accessToken &&
            current!.refreshToken === candidate.refreshToken) ||
            (current!.refreshToken !== candidate.refreshToken &&
              current!.refreshToken !== expected.refreshToken &&
              current!.expiresAt > candidate.expiresAt));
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

  let keychainDeleteOk = true;
  if (!keychain.readFailed && (keychain.present || hadLiveHandoff)) {
    keychainDeleteOk = await deleteIsolatedKeychainEntry(
      configDir,
      hadLiveHandoff,
    );
  }
  return !fileReadFailed && !keychain.readFailed && keychainDeleteOk;
}

const posNum = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

function extractReasoningTokens(raw: Record<string, unknown>): unknown {
  const direct =
    raw.thinking_tokens ??
    raw.reasoning_tokens ??
    raw.thinkingTokens ??
    raw.reasoningTokens;
  if (direct !== undefined && direct !== null) return direct;
  const details = (raw.output_tokens_details ?? raw.outputTokensDetails) as
    | Record<string, unknown>
    | undefined;
  if (!details || typeof details !== 'object') return undefined;
  return (
    details.thinking_tokens ??
    details.reasoning_tokens ??
    details.thinkingTokens ??
    details.reasoningTokens
  );
}

interface AssistantUsageSnapshot {
  model: string;
  modelExplicit: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningTokens: number;
  total: number;
}

function recordAssistantUsage(
  byId: Map<string, AssistantUsageSnapshot>,
  event: Record<string, unknown>,
  seq: number,
  fallbackModel?: string | null,
): void {
  const message = event.message as Record<string, unknown> | undefined;
  const raw = message?.usage as Record<string, unknown> | undefined;
  if (!message || !raw || typeof raw !== 'object') return;
  const inputTokens = posNum(raw.input_tokens ?? raw.inputTokens);
  const outputTokens = posNum(raw.output_tokens ?? raw.outputTokens);
  const cacheReadInputTokens = posNum(
    raw.cache_read_input_tokens ?? raw.cacheReadInputTokens,
  );
  const cacheCreationInputTokens = posNum(
    raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens,
  );
  const reasoningTokens = posNum(extractReasoningTokens(raw));
  const total =
    inputTokens +
    outputTokens +
    cacheReadInputTokens +
    cacheCreationInputTokens +
    reasoningTokens;
  if (total === 0) return;
  const id = String(message.id || event.uuid || `assistant-${seq}`).trim();
  const explicitModel =
    typeof message.model === 'string' ? message.model.trim() : '';
  const modelExplicit = Boolean(explicitModel && explicitModel !== 'unknown');
  const model = modelExplicit
    ? explicitModel
    : fallbackModel?.trim() || 'unknown';
  const prev = byId.get(id);
  if (!prev) {
    byId.set(id, {
      model,
      modelExplicit,
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      reasoningTokens,
      total,
    });
  } else {
    const nextIn = Math.max(prev.inputTokens, inputTokens);
    const nextOut = Math.max(prev.outputTokens, outputTokens);
    const nextCr = Math.max(prev.cacheReadInputTokens, cacheReadInputTokens);
    const nextCc = Math.max(
      prev.cacheCreationInputTokens,
      cacheCreationInputTokens,
    );
    const nextThink = Math.max(prev.reasoningTokens, reasoningTokens);
    const useNewModel =
      (modelExplicit && !prev.modelExplicit) ||
      ((!prev.model || prev.model === 'unknown') && model !== 'unknown');
    byId.set(id, {
      model: useNewModel ? model : prev.model,
      modelExplicit: prev.modelExplicit || modelExplicit,
      inputTokens: nextIn,
      outputTokens: nextOut,
      cacheReadInputTokens: nextCr,
      cacheCreationInputTokens: nextCc,
      reasoningTokens: nextThink,
      total: nextIn + nextOut + nextCr + nextCc + nextThink,
    });
  }
}

function extractModelDateSuffix(name: string): string | null {
  const lower = name
    .trim()
    .toLowerCase()
    .replace(/\[1m\]$/i, '');
  const match = lower.match(/(?:-(\d{8})|-(\d{4}-\d{2}-\d{2}))$/);
  if (!match) return null;
  return (match[1] ?? match[2]).replace(/-/g, '');
}

function normalizeModelAlias(name: string): string {
  const lower = name.trim().toLowerCase();
  const afterSlash = lower.includes('/')
    ? lower.slice(lower.lastIndexOf('/') + 1)
    : lower;
  return afterSlash
    .replace(/\[1m\]$/i, '')
    .replace(/(?:-\d{8}|-\d{4}-\d{2}-\d{2}|-latest)$/i, '')
    .replace(/(\d)\.(\d)/g, '$1-$2');
}

function areEquivalentModelNames(a: string, b: string): boolean {
  const dateA = extractModelDateSuffix(a);
  const dateB = extractModelDateSuffix(b);
  if (dateA && dateB && dateA !== dateB) return false;
  const na = normalizeModelAlias(a);
  const nb = normalizeModelAlias(b);
  if (!na || !nb || na === 'unknown' || nb === 'unknown') return false;
  if (na === nb) return true;
  if (
    (na === 'sonnet' || na === 'opus' || na === 'haiku') &&
    (nb === `claude-${na}` || nb.startsWith(`claude-${na}-`))
  ) {
    return true;
  }
  if (
    (nb === 'sonnet' || nb === 'opus' || nb === 'haiku') &&
    (na === `claude-${nb}` || na.startsWith(`claude-${nb}-`))
  ) {
    return true;
  }
  return false;
}

function buildUsageFromAssistantSnapshots(
  byId: ReadonlyMap<string, AssistantUsageSnapshot>,
): UsagePayload | null {
  if (byId.size === 0) return null;
  const modelUsage: NonNullable<UsagePayload['modelUsage']> =
    Object.create(null);
  const t = { in: 0, out: 0, cr: 0, cc: 0, think: 0 };
  for (const snap of byId.values()) {
    const existing = modelUsage[snap.model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningTokens: 0,
      costUSD: 0,
    };
    existing.inputTokens += snap.inputTokens;
    existing.outputTokens += snap.outputTokens;
    existing.cacheReadInputTokens += snap.cacheReadInputTokens;
    existing.cacheCreationInputTokens += snap.cacheCreationInputTokens;
    existing.reasoningTokens =
      (existing.reasoningTokens ?? 0) + snap.reasoningTokens;
    modelUsage[snap.model] = existing;
    t.in += snap.inputTokens;
    t.out += snap.outputTokens;
    t.cr += snap.cacheReadInputTokens;
    t.cc += snap.cacheCreationInputTokens;
    t.think += snap.reasoningTokens;
  }
  if (t.in + t.out + t.cr + t.cc + t.think === 0) return null;
  return {
    inputTokens: t.in,
    outputTokens: t.out,
    cacheReadInputTokens: t.cr,
    cacheCreationInputTokens: t.cc,
    ...(t.think > 0 ? { reasoningTokens: t.think } : {}),
    costUSD: 0,
    durationMs: 0,
    numTurns: byId.size,
    modelUsage,
  };
}

function extractUsageFromResult(
  event: Record<string, unknown>,
  fallbackModel?: string | null,
  assistantById?: ReadonlyMap<string, AssistantUsageSnapshot>,
): UsagePayload | null {
  const modelUsage: NonNullable<UsagePayload['modelUsage']> =
    Object.create(null);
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
        reasoningTokens: posNum(extractReasoningTokens(raw)),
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

  const optPosNum = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  const raw = event.usage as Record<string, unknown> | undefined;
  const rawAgg =
    raw && typeof raw === 'object'
      ? {
          in: optPosNum(raw.input_tokens ?? raw.inputTokens),
          out: optPosNum(raw.output_tokens ?? raw.outputTokens),
          cr: optPosNum(
            raw.cache_read_input_tokens ?? raw.cacheReadInputTokens,
          ),
          cc: optPosNum(
            raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens,
          ),
          think: optPosNum(extractReasoningTokens(raw)),
        }
      : null;
  const agg =
    rawAgg &&
    (rawAgg.in !== null ||
      rawAgg.out !== null ||
      rawAgg.cr !== null ||
      rawAgg.cc !== null ||
      rawAgg.think !== null)
      ? rawAgg
      : null;

  // Reconcile observed per-model assistant snapshots BEFORE allocating any
  // aggregate `event.usage` remainder so multi-model tokens stay attributed
  // to the models that actually produced them without double-counting.
  const assistantUsage = assistantById
    ? buildUsageFromAssistantSnapshots(assistantById)
    : null;
  let observedSingleModel: string | undefined;
  if (assistantUsage?.modelUsage) {
    const assistantEntries = Object.entries(assistantUsage.modelUsage);
    const knownAssistantModels = assistantEntries
      .map(([name]) => name)
      .filter((name) => name && name !== 'unknown');
    if (knownAssistantModels.length === 1) {
      observedSingleModel = knownAssistantModels[0];
    }
    const unmatchedAssistantEntries: Array<
      [string, NonNullable<UsagePayload['modelUsage']>[string]]
    > = [];
    const matchedTerminalKeys = new Set<string>();
    const initialTerminalKeys = Object.keys(modelUsage);
    // Cluster mutually equivalent terminal keys order-independently: dated
    // releases first, then undated keys. An undated terminal alias compatible
    // with multiple distinct dated clusters is tracked as a shared pool so
    // reconciliation never depends on `modelUsage` key order.
    const terminalClusters: string[][] = [];
    const datedTerminalKeys: string[] = [];
    const undatedTerminalKeys: string[] = [];
    for (const termKey of initialTerminalKeys) {
      if (extractModelDateSuffix(termKey)) {
        datedTerminalKeys.push(termKey);
      } else {
        undatedTerminalKeys.push(termKey);
      }
    }
    for (const termKey of datedTerminalKeys) {
      const targetCluster = terminalClusters.find((cluster) =>
        cluster.every((member) => areEquivalentModelNames(member, termKey)),
      );
      if (targetCluster) {
        targetCluster.push(termKey);
      } else {
        terminalClusters.push([termKey]);
      }
    }
    const ambiguousTerminalRemaining = new Map<
      string,
      { in: number; out: number; cr: number; cc: number; think: number }
    >();
    for (const termKey of undatedTerminalKeys) {
      const matchingClusters = terminalClusters.filter((cluster) =>
        cluster.every((member) => areEquivalentModelNames(member, termKey)),
      );
      if (matchingClusters.length === 1) {
        matchingClusters[0].push(termKey);
      } else if (matchingClusters.length > 1) {
        const entry = modelUsage[termKey];
        if (entry) {
          ambiguousTerminalRemaining.set(termKey, {
            in: entry.inputTokens,
            out: entry.outputTokens,
            cr: entry.cacheReadInputTokens,
            cc: entry.cacheCreationInputTokens,
            think: entry.reasoningTokens ?? 0,
          });
        }
      } else {
        terminalClusters.push([termKey]);
      }
    }
    const clusterAssistantTotals = new Map<
      number,
      {
        primaryKey: string;
        in: number;
        out: number;
        cr: number;
        cc: number;
        think: number;
      }
    >();
    const ambiguousAliasEntries: Array<{
      name: string;
      snap: NonNullable<UsagePayload['modelUsage']>[string];
      equivIndices: number[];
    }> = [];
    for (const [name, snap] of assistantEntries) {
      let clusterIdx = terminalClusters.findIndex((cluster) =>
        cluster.includes(name),
      );
      let exactKey: string | null = clusterIdx >= 0 ? name : null;
      if (clusterIdx < 0) {
        const equivIndices: number[] = [];
        for (let idx = 0; idx < terminalClusters.length; idx++) {
          if (
            terminalClusters[idx].every((member) =>
              areEquivalentModelNames(member, name),
            )
          ) {
            equivIndices.push(idx);
          }
        }
        if (equivIndices.length === 1) {
          clusterIdx = equivIndices[0];
        } else if (equivIndices.length > 1) {
          ambiguousAliasEntries.push({ name, snap, equivIndices });
          continue;
        }
      }
      if (clusterIdx < 0) {
        unmatchedAssistantEntries.push([name, snap]);
        continue;
      }
      const existingBucket = clusterAssistantTotals.get(clusterIdx);
      if (!existingBucket) {
        clusterAssistantTotals.set(clusterIdx, {
          primaryKey: exactKey ?? terminalClusters[clusterIdx][0],
          in: snap.inputTokens,
          out: snap.outputTokens,
          cr: snap.cacheReadInputTokens,
          cc: snap.cacheCreationInputTokens,
          think: snap.reasoningTokens ?? 0,
        });
      } else {
        if (exactKey) existingBucket.primaryKey = exactKey;
        existingBucket.in += snap.inputTokens;
        existingBucket.out += snap.outputTokens;
        existingBucket.cr += snap.cacheReadInputTokens;
        existingBucket.cc += snap.cacheCreationInputTokens;
        existingBucket.think += snap.reasoningTokens ?? 0;
      }
    }
    const consumeAmbiguousTerminalBudget = (
      compatibleKeys: string[],
      deficit: {
        in: number;
        out: number;
        cr: number;
        cc: number;
        think: number;
      },
    ) => {
      for (const [ambigKey, pool] of ambiguousTerminalRemaining) {
        if (
          !compatibleKeys.every((member) =>
            areEquivalentModelNames(member, ambigKey),
          )
        ) {
          continue;
        }
        const takeIn = Math.min(deficit.in, pool.in);
        const takeOut = Math.min(deficit.out, pool.out);
        const takeCr = Math.min(deficit.cr, pool.cr);
        const takeCc = Math.min(deficit.cc, pool.cc);
        const takeThink = Math.min(deficit.think, pool.think);
        if (takeIn + takeOut + takeCr + takeCc + takeThink > 0) {
          matchedTerminalKeys.add(ambigKey);
          deficit.in -= takeIn;
          deficit.out -= takeOut;
          deficit.cr -= takeCr;
          deficit.cc -= takeCc;
          deficit.think -= takeThink;
          pool.in -= takeIn;
          pool.out -= takeOut;
          pool.cr -= takeCr;
          pool.cc -= takeCc;
          pool.think -= takeThink;
        }
      }
    };
    const clusterRemaining = terminalClusters.map((cluster) => {
      const sum = { in: 0, out: 0, cr: 0, cc: 0, think: 0 };
      for (const key of cluster) {
        const entry = modelUsage[key];
        if (!entry) continue;
        sum.in += entry.inputTokens;
        sum.out += entry.outputTokens;
        sum.cr += entry.cacheReadInputTokens;
        sum.cc += entry.cacheCreationInputTokens;
        sum.think += entry.reasoningTokens ?? 0;
      }
      return sum;
    });
    // Pass 1: reconcile matched (exact + equivalent alias) terminal clusters first
    // so unmatched snapshots cannot consume aggregate remainder owed to known models.
    for (const [clusterIdx, assistSum] of clusterAssistantTotals) {
      const cluster = terminalClusters[clusterIdx];
      for (const key of cluster) {
        matchedTerminalKeys.add(key);
      }
      const existing = modelUsage[assistSum.primaryKey];
      if (!existing) continue;
      const pool = clusterRemaining[clusterIdx];
      const usedIn = Math.min(assistSum.in, pool.in);
      const usedOut = Math.min(assistSum.out, pool.out);
      const usedCr = Math.min(assistSum.cr, pool.cr);
      const usedCc = Math.min(assistSum.cc, pool.cc);
      const usedThink = Math.min(assistSum.think, pool.think);
      pool.in -= usedIn;
      pool.out -= usedOut;
      pool.cr -= usedCr;
      pool.cc -= usedCc;
      pool.think -= usedThink;
      const deficit = {
        in: Math.max(0, assistSum.in - usedIn),
        out: Math.max(0, assistSum.out - usedOut),
        cr: Math.max(0, assistSum.cr - usedCr),
        cc: Math.max(0, assistSum.cc - usedCc),
        think: Math.max(0, assistSum.think - usedThink),
      };
      consumeAmbiguousTerminalBudget(cluster, deficit);
      const {
        in: addIn,
        out: addOut,
        cr: addCr,
        cc: addCc,
        think: addThink,
      } = deficit;
      if (addIn + addOut + addCr + addCc + addThink > 0) {
        existing.inputTokens += addIn;
        existing.outputTokens += addOut;
        existing.cacheReadInputTokens += addCr;
        existing.cacheCreationInputTokens += addCc;
        existing.reasoningTokens = (existing.reasoningTokens ?? 0) + addThink;
        t.in += addIn;
        t.out += addOut;
        t.cr += addCr;
        t.cc += addCc;
        t.think += addThink;
      }
    }
    // Pass 1b: reconcile ambiguous alias snapshots (e.g. undated `claude-sonnet-4-5`
    // matching multiple distinct dated releases in terminal `modelUsage`) against
    // the remaining unused counters of their compatible terminal clusters and shared pool.
    for (const { name, snap, equivIndices } of ambiguousAliasEntries) {
      const snapThink = snap.reasoningTokens ?? 0;
      const deficit = {
        in: snap.inputTokens,
        out: snap.outputTokens,
        cr: snap.cacheReadInputTokens,
        cc: snap.cacheCreationInputTokens,
        think: snapThink,
      };
      for (const idx of equivIndices) {
        for (const key of terminalClusters[idx]) {
          matchedTerminalKeys.add(key);
        }
        const pool = clusterRemaining[idx];
        const takeIn = Math.min(deficit.in, pool.in);
        const takeOut = Math.min(deficit.out, pool.out);
        const takeCr = Math.min(deficit.cr, pool.cr);
        const takeCc = Math.min(deficit.cc, pool.cc);
        const takeThink = Math.min(deficit.think, pool.think);
        deficit.in -= takeIn;
        deficit.out -= takeOut;
        deficit.cr -= takeCr;
        deficit.cc -= takeCc;
        deficit.think -= takeThink;
        pool.in -= takeIn;
        pool.out -= takeOut;
        pool.cr -= takeCr;
        pool.cc -= takeCc;
        pool.think -= takeThink;
      }
      consumeAmbiguousTerminalBudget([name], deficit);
      const addIn =
        agg !== null && agg.in !== null
          ? Math.min(deficit.in, Math.max(0, agg.in - t.in))
          : deficit.in;
      const addOut =
        agg !== null && agg.out !== null
          ? Math.min(deficit.out, Math.max(0, agg.out - t.out))
          : deficit.out;
      const addCr =
        agg !== null && agg.cr !== null
          ? Math.min(deficit.cr, Math.max(0, agg.cr - t.cr))
          : deficit.cr;
      const addCc =
        agg !== null && agg.cc !== null
          ? Math.min(deficit.cc, Math.max(0, agg.cc - t.cc))
          : deficit.cc;
      const addThink =
        agg !== null && agg.think !== null
          ? Math.min(deficit.think, Math.max(0, agg.think - t.think))
          : deficit.think;
      const primaryKey = terminalClusters[equivIndices[0]]?.[0];
      const existing = primaryKey ? modelUsage[primaryKey] : undefined;
      if (existing && addIn + addOut + addCr + addCc + addThink > 0) {
        existing.inputTokens += addIn;
        existing.outputTokens += addOut;
        existing.cacheReadInputTokens += addCr;
        existing.cacheCreationInputTokens += addCc;
        existing.reasoningTokens = (existing.reasoningTokens ?? 0) + addThink;
        t.in += addIn;
        t.out += addOut;
        t.cr += addCr;
        t.cc += addCc;
        t.think += addThink;
      }
    }
    // Pass 2a: reconcile unmatched assistant snapshots that alias unmatched
    // terminal modelUsage keys (including multi-model turns) before adding
    // remaining unmatched snapshots as distinct models.
    const unmatchedTerminalKeys = Object.keys(modelUsage).filter(
      (key) => !matchedTerminalKeys.has(key),
    );
    const pairedAssistantIndices = new Set<number>();
    if (
      unmatchedTerminalKeys.length > 0 &&
      unmatchedAssistantEntries.length > 0
    ) {
      const remAssist = { in: 0, out: 0, cr: 0, cc: 0, think: 0 };
      for (const [, snap] of unmatchedAssistantEntries) {
        remAssist.in += snap.inputTokens;
        remAssist.out += snap.outputTokens;
        remAssist.cr += snap.cacheReadInputTokens;
        remAssist.cc += snap.cacheCreationInputTokens;
        remAssist.think += snap.reasoningTokens ?? 0;
      }
      const numTurns = posNum(event.num_turns);
      const isSingleTurnSingleModel =
        numTurns === 1 &&
        unmatchedTerminalKeys.length === 1 &&
        assistantEntries.length === 1 &&
        (assistantById?.size ?? 0) === 1;
      const candidates: Array<{
        termKey: string;
        assistIdx: number;
        exactMatch: number;
        hasModelIdentity: boolean;
        matchedPositive: number;
        totalDiff: number;
      }> = [];
      for (const termKey of unmatchedTerminalKeys) {
        const term = modelUsage[termKey];
        const termThink = term.reasoningTokens ?? 0;
        for (let i = 0; i < unmatchedAssistantEntries.length; i++) {
          const [assistName, snap] = unmatchedAssistantEntries[i];
          const snapThink = snap.reasoningTokens ?? 0;
          const exactMatch =
            snap.inputTokens === term.inputTokens &&
            snap.outputTokens === term.outputTokens &&
            snap.cacheReadInputTokens === term.cacheReadInputTokens &&
            snap.cacheCreationInputTokens === term.cacheCreationInputTokens &&
            snapThink === termThink
              ? 1
              : 0;
          let matchedPositive = 0;
          const compareCounter = (termVal: number, snapVal: number) => {
            if (termVal > 0 && snapVal > 0 && termVal === snapVal) {
              matchedPositive++;
            }
          };
          compareCounter(term.inputTokens, snap.inputTokens);
          compareCounter(term.outputTokens, snap.outputTokens);
          compareCounter(term.cacheReadInputTokens, snap.cacheReadInputTokens);
          compareCounter(
            term.cacheCreationInputTokens,
            snap.cacheCreationInputTokens,
          );
          compareCounter(termThink, snapThink);
          const hasModelIdentity =
            areEquivalentModelNames(termKey, assistName) ||
            isSingleTurnSingleModel;
          if (agg === null && !hasModelIdentity) {
            continue;
          }
          const totalDiff =
            Math.abs(term.inputTokens - snap.inputTokens) +
            Math.abs(term.outputTokens - snap.outputTokens) +
            Math.abs(term.cacheReadInputTokens - snap.cacheReadInputTokens) +
            Math.abs(
              term.cacheCreationInputTokens - snap.cacheCreationInputTokens,
            ) +
            Math.abs(termThink - snapThink);
          candidates.push({
            termKey,
            assistIdx: i,
            exactMatch,
            hasModelIdentity,
            matchedPositive,
            totalDiff,
          });
        }
      }
      candidates.sort(
        (a, b) =>
          Number(b.hasModelIdentity) - Number(a.hasModelIdentity) ||
          b.exactMatch - a.exactMatch ||
          b.matchedPositive - a.matchedPositive ||
          a.totalDiff - b.totalDiff,
      );
      const pairedTerminalKeys = new Set<string>();
      for (const cand of candidates) {
        if (
          pairedTerminalKeys.has(cand.termKey) ||
          pairedAssistantIndices.has(cand.assistIdx)
        ) {
          continue;
        }
        const term = modelUsage[cand.termKey];
        const termThink = term.reasoningTokens ?? 0;
        const [, snap] = unmatchedAssistantEntries[cand.assistIdx];
        const snapThink = snap.reasoningTokens ?? 0;
        const missingIn = Math.max(0, snap.inputTokens - term.inputTokens);
        const missingOut = Math.max(0, snap.outputTokens - term.outputTokens);
        const missingCr = Math.max(
          0,
          snap.cacheReadInputTokens - term.cacheReadInputTokens,
        );
        const missingCc = Math.max(
          0,
          snap.cacheCreationInputTokens - term.cacheCreationInputTokens,
        );
        const missingThink = Math.max(0, snapThink - termThink);
        const addIn =
          agg !== null && agg.in !== null
            ? Math.min(missingIn, Math.max(0, agg.in - t.in))
            : missingIn;
        const addOut =
          agg !== null && agg.out !== null
            ? Math.min(missingOut, Math.max(0, agg.out - t.out))
            : missingOut;
        const addCr =
          agg !== null && agg.cr !== null
            ? Math.min(missingCr, Math.max(0, agg.cr - t.cr))
            : missingCr;
        const addCc =
          agg !== null && agg.cc !== null
            ? Math.min(missingCc, Math.max(0, agg.cc - t.cc))
            : missingCc;
        const addThink =
          agg !== null && agg.think !== null
            ? Math.min(missingThink, Math.max(0, agg.think - t.think))
            : missingThink;
        if (agg !== null) {
          const distinctImpossible =
            (agg.in !== null &&
              snap.inputTokens > 0 &&
              t.in + snap.inputTokens > agg.in) ||
            (agg.out !== null &&
              snap.outputTokens > 0 &&
              t.out + snap.outputTokens > agg.out) ||
            (agg.cr !== null &&
              snap.cacheReadInputTokens > 0 &&
              t.cr + snap.cacheReadInputTokens > agg.cr) ||
            (agg.cc !== null &&
              snap.cacheCreationInputTokens > 0 &&
              t.cc + snap.cacheCreationInputTokens > agg.cc) ||
            (agg.think !== null &&
              snapThink > 0 &&
              t.think + snapThink > agg.think);
          if (!cand.hasModelIdentity && !distinctImpossible) continue;
          const conflictsWithAggregate =
            !distinctImpossible &&
            ((agg.in !== null &&
              Math.min(snap.inputTokens, term.inputTokens) > 0 &&
              agg.in >= t.in + snap.inputTokens &&
              t.in + addIn + (remAssist.in - snap.inputTokens) < agg.in) ||
              (agg.out !== null &&
                Math.min(snap.outputTokens, term.outputTokens) > 0 &&
                agg.out >= t.out + snap.outputTokens &&
                t.out + addOut + (remAssist.out - snap.outputTokens) <
                  agg.out) ||
              (agg.cr !== null &&
                Math.min(snap.cacheReadInputTokens, term.cacheReadInputTokens) >
                  0 &&
                agg.cr >= t.cr + snap.cacheReadInputTokens &&
                t.cr + addCr + (remAssist.cr - snap.cacheReadInputTokens) <
                  agg.cr) ||
              (agg.cc !== null &&
                Math.min(
                  snap.cacheCreationInputTokens,
                  term.cacheCreationInputTokens,
                ) > 0 &&
                agg.cc >= t.cc + snap.cacheCreationInputTokens &&
                t.cc + addCc + (remAssist.cc - snap.cacheCreationInputTokens) <
                  agg.cc) ||
              (agg.think !== null &&
                Math.min(snapThink, termThink) > 0 &&
                agg.think >= t.think + snapThink &&
                t.think + addThink + (remAssist.think - snapThink) <
                  agg.think));
          if (conflictsWithAggregate) continue;
        }
        pairedTerminalKeys.add(cand.termKey);
        pairedAssistantIndices.add(cand.assistIdx);
        remAssist.in -= snap.inputTokens;
        remAssist.out -= snap.outputTokens;
        remAssist.cr -= snap.cacheReadInputTokens;
        remAssist.cc -= snap.cacheCreationInputTokens;
        remAssist.think -= snapThink;
        if (addIn + addOut + addCr + addCc + addThink > 0) {
          term.inputTokens += addIn;
          term.outputTokens += addOut;
          term.cacheReadInputTokens += addCr;
          term.cacheCreationInputTokens += addCc;
          term.reasoningTokens = termThink + addThink;
          t.in += addIn;
          t.out += addOut;
          t.cr += addCr;
          t.cc += addCc;
          t.think += addThink;
        }
      }
    }
    // Pass 2b: allocate remaining aggregate counters (or distinct model snapshots
    // when aggregate usage is absent) to genuinely distinct unmatched assistant models.
    for (let i = 0; i < unmatchedAssistantEntries.length; i++) {
      if (pairedAssistantIndices.has(i)) continue;
      const [name, snap] = unmatchedAssistantEntries[i];
      const snapThink = snap.reasoningTokens ?? 0;
      if (agg !== null) {
        const addIn =
          agg.in !== null
            ? Math.min(snap.inputTokens, Math.max(0, agg.in - t.in))
            : snap.inputTokens;
        const addOut =
          agg.out !== null
            ? Math.min(snap.outputTokens, Math.max(0, agg.out - t.out))
            : snap.outputTokens;
        const addCr =
          agg.cr !== null
            ? Math.min(snap.cacheReadInputTokens, Math.max(0, agg.cr - t.cr))
            : snap.cacheReadInputTokens;
        const addCc =
          agg.cc !== null
            ? Math.min(
                snap.cacheCreationInputTokens,
                Math.max(0, agg.cc - t.cc),
              )
            : snap.cacheCreationInputTokens;
        const addThink =
          agg.think !== null
            ? Math.min(snapThink, Math.max(0, agg.think - t.think))
            : snapThink;
        if (addIn + addOut + addCr + addCc + addThink > 0) {
          modelUsage[name] = {
            inputTokens: addIn,
            outputTokens: addOut,
            cacheReadInputTokens: addCr,
            cacheCreationInputTokens: addCc,
            reasoningTokens: addThink,
            costUSD: 0,
          };
          t.in += addIn;
          t.out += addOut;
          t.cr += addCr;
          t.cc += addCc;
          t.think += addThink;
        }
      } else {
        modelUsage[name] = { ...snap };
        t.in += snap.inputTokens;
        t.out += snap.outputTokens;
        t.cr += snap.cacheReadInputTokens;
        t.cc += snap.cacheCreationInputTokens;
        t.think += snap.reasoningTokens ?? 0;
      }
    }
  }

  const existingKeys = Object.keys(modelUsage);
  const effectiveFallbackModel =
    observedSingleModel ?? fallbackModel?.trim() ?? 'unknown';
  if (agg) {
    const remIn = Math.max(0, (agg.in ?? 0) - t.in);
    const remOut = Math.max(0, (agg.out ?? 0) - t.out);
    const remCr = Math.max(0, (agg.cr ?? 0) - t.cr);
    const remCc = Math.max(0, (agg.cc ?? 0) - t.cc);
    const remThink = Math.max(0, (agg.think ?? 0) - t.think);
    if (remIn + remOut + remCr + remCc + remThink > 0) {
      const targetModel =
        existingKeys.length === 1 ? existingKeys[0] : effectiveFallbackModel;
      const existing = modelUsage[targetModel] ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningTokens: 0,
        costUSD: 0,
      };
      existing.inputTokens += remIn;
      existing.outputTokens += remOut;
      existing.cacheReadInputTokens += remCr;
      existing.cacheCreationInputTokens += remCc;
      existing.reasoningTokens = (existing.reasoningTokens ?? 0) + remThink;
      if (t.cost === 0) {
        const aggCost = posNum(event.total_cost_usd);
        if (aggCost > 0) {
          existing.costUSD += aggCost;
          t.cost = aggCost;
        }
      }
      modelUsage[targetModel] = existing;
      t.in += remIn;
      t.out += remOut;
      t.cr += remCr;
      t.cc += remCc;
      t.think += remThink;
    } else if (t.cost === 0) {
      t.cost = posNum(event.total_cost_usd);
      if (t.cost > 0) {
        if (existingKeys.length === 1) {
          modelUsage[existingKeys[0]].costUSD = t.cost;
        } else if (existingKeys.length === 0) {
          modelUsage[effectiveFallbackModel] = {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            reasoningTokens: 0,
            costUSD: t.cost,
          };
        }
      }
    }
  } else if (t.cost === 0) {
    t.cost = posNum(event.total_cost_usd);
    if (t.cost > 0 && existingKeys.length === 1) {
      modelUsage[existingKeys[0]].costUSD = t.cost;
    }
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
