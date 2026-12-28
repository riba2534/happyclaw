/**
 * Shared types for HappyClaw Agent Runner.
 *
 * These types are used across index.ts, stream-processor.ts, and mcp-tools.ts.
 */

// Streaming event types (canonical source: shared/stream-event.ts)
export type { StreamEventType, StreamEvent } from './stream-event.types.js';
import type { ClaudeContextAudit, StreamEvent } from './stream-event.types.js';
import type { TeamRole } from './work-items.js';

export interface ChannelContentLink {
  kind: 'forward_bundle' | 'rapid_topic_bundle';
  bundleId: string;
  role: 'forwarded_content' | 'forwarder_comment';
  relatedMessageId?: string;
}

/**
 * Sanitized, per-input-turn channel identity supplied by the HappyClaw host.
 *
 * This is deliberately a capability context rather than a credential bag:
 * tokens, app secrets and provider client objects must never cross the runner
 * boundary.  All fields describe the message that triggered the current turn
 * and are therefore safe to expose to the Agent and its subagents.
 */
export interface ChannelTurnContext {
  schemaVersion: 1;
  provider: string;
  sourceJid: string;
  channelAccountId?: string | null;
  targetJid?: string;
  workspaceJid?: string;
  sessionAgentId?: string | null;
  bot?: {
    appId?: string;
    openId?: string;
    name?: string;
    avatarUrl?: string;
  };
  chat?: {
    id?: string;
    type?: string;
    name?: string;
    mode?: string;
    groupMessageType?: string;
    isTopicStyle?: boolean;
  };
  message?: {
    id?: string;
    rootId?: string;
    parentId?: string;
    threadId?: string;
    type?: string;
    contentLink?: ChannelContentLink;
  };
  sender?: {
    openId?: string;
    userId?: string;
    unionId?: string;
    name?: string;
    tenantKey?: string;
    type?: string;
  };
  mentions?: Array<{
    key?: string;
    name?: string;
    openId?: string;
    userId?: string;
    unionId?: string;
  }>;
  capabilities?: string[];
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function compactObject<T extends UnknownRecord>(value: T): T | undefined {
  return Object.values(value).some((item) => item !== undefined)
    ? value
    : undefined;
}

function normalizeContentLink(value: unknown): ChannelContentLink | undefined {
  const link = asRecord(value);
  const bundleId = optionalString(link?.bundleId);
  const kind = optionalString(link?.kind);
  const role = optionalString(link?.role);
  if (
    (kind !== 'forward_bundle' && kind !== 'rapid_topic_bundle') ||
    !bundleId ||
    (role !== 'forwarded_content' && role !== 'forwarder_comment')
  ) {
    return undefined;
  }
  const relatedMessageId = optionalString(link?.relatedMessageId);
  return {
    kind,
    bundleId,
    role,
    ...(relatedMessageId ? { relatedMessageId } : {}),
  };
}

/**
 * Enforce the credential-free runner boundary and tolerate older hosts that
 * only send sourceJid. Unknown keys (including token/secret-like data) are
 * intentionally discarded instead of being forwarded to the model.
 */
export function normalizeChannelTurnContext(
  value: unknown,
  fallbackSourceJid?: string,
): ChannelTurnContext | undefined {
  const source = asRecord(value);
  const sourceJid =
    optionalString(source?.sourceJid) || optionalString(fallbackSourceJid);
  if (!sourceJid && !source) return undefined;

  const legacyAccount = asRecord(source?.account);
  const bot = asRecord(source?.bot);
  const chat = asRecord(source?.chat);
  const message = asRecord(source?.message);
  const sender = asRecord(source?.sender);
  const legacyWorkspace = asRecord(source?.workspace);
  const provider =
    optionalString(source?.provider) || sourceJid?.split(':', 1)[0] || 'web';
  const mentions = Array.isArray(source?.mentions)
    ? source.mentions
        .map((mention) => {
          const item = asRecord(mention);
          if (!item) return undefined;
          return compactObject({
            key: optionalString(item.key),
            name: optionalString(item.name),
            openId: optionalString(item.openId),
            userId: optionalString(item.userId),
            unionId: optionalString(item.unionId),
          });
        })
        .filter((mention): mention is NonNullable<typeof mention> => !!mention)
    : undefined;
  const capabilities = Array.isArray(source?.capabilities)
    ? source.capabilities
        .map(optionalString)
        .filter((item): item is string => !!item)
    : undefined;

  return {
    schemaVersion: 1,
    provider,
    sourceJid: sourceJid || `${provider}:unknown`,
    channelAccountId:
      optionalString(source?.channelAccountId) ||
      optionalString(legacyAccount?.id) ||
      null,
    targetJid: optionalString(source?.targetJid),
    workspaceJid:
      optionalString(source?.workspaceJid) ||
      optionalString(legacyWorkspace?.jid),
    sessionAgentId:
      optionalString(source?.sessionAgentId) ||
      optionalString(legacyWorkspace?.sessionAgentId) ||
      null,
    bot: compactObject({
      appId: optionalString(bot?.appId),
      openId: optionalString(bot?.openId),
      name: optionalString(bot?.name),
      avatarUrl: optionalString(bot?.avatarUrl),
    }),
    chat: compactObject({
      id: optionalString(chat?.id),
      type: optionalString(chat?.type),
      name: optionalString(chat?.name),
      mode: optionalString(chat?.mode) || optionalString(chat?.chatMode),
      groupMessageType:
        optionalString(chat?.groupMessageType) ||
        optionalString(chat?.messageType),
      isTopicStyle:
        typeof chat?.isTopicStyle === 'boolean' ? chat.isTopicStyle : undefined,
    }),
    message: compactObject({
      id: optionalString(message?.id),
      rootId: optionalString(message?.rootId),
      parentId: optionalString(message?.parentId),
      threadId: optionalString(message?.threadId),
      type: optionalString(message?.type),
      contentLink: normalizeContentLink(message?.contentLink),
    }),
    sender: compactObject({
      openId: optionalString(sender?.openId),
      userId: optionalString(sender?.userId),
      unionId: optionalString(sender?.unionId),
      name: optionalString(sender?.name),
      tenantKey: optionalString(sender?.tenantKey),
      type: optionalString(sender?.type),
    }),
    mentions: mentions?.length ? mentions : undefined,
    capabilities: capabilities?.length ? capabilities : undefined,
  };
}

export interface ContainerInput {
  prompt: string;
  sessionId?: string;
  /** Host-derived accounting semantics for the selected Codex gateway only. */
  usageAccountingMode?: 'codex';
  /**
   * The effort the host resolved for this launch: Claude Code runs at it, and
   * null means none is sent at all, not even the Agent's own effort as the
   * SDK option. Absent without a connection (the Workspace's own
   * environment) or on a ChatGPT subscription, whose gateway applies it:
   * the Agent's effort then goes as before.
   */
  launchEffort?: string | null;
  /**
   * The Agent's sub-agents resolved by the host for this launch: SDK
   * definitions (models already named for the connection) and the cap.
   */
  subagents?: {
    maxConcurrent?: number;
    agents?: Record<
      string,
      {
        description: string;
        prompt: string;
        tools?: string[];
        model?: string;
        effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      }
    >;
  };
  turnId?: string;
  /** Persisted message IDs already represented by the cold bootstrap prompt. */
  currentBatchMessageIds?: readonly string[];
  /** Exact GroupQueue query attempt for Web stream fencing. */
  queryRunId?: string;
  groupFolder: string;
  chatJid: string;
  /** Workspace-scoped interaction contract for this public Agent turn. */
  interactionMode?: 'assistant' | 'proactive';
  /** Set when the selected connection skips WebFetch's domain check. */
  webFetchPreflightPolicy?: 'skip';
  /**
   * The launch's model is declared to take no effort and not to reason: the
   * run's SDK `thinking` option is `{type: 'disabled'}`.
   */
  thinking?: 'disabled';
  /**
   * The connection turns Claude Code's tool search on: the flag settings pin
   * ENABLE_TOOL_SEARCH=true.
   */
  toolSearch?: true;
  /**
   * The reply limit the host derived from the launch's models: the flag
   * settings pin it as CLAUDE_CODE_MAX_OUTPUT_TOKENS. Absent leaves the key
   * to the settings files and the environment.
   */
  maxOutputTokens?: number;
  /**
   * The shortest silence the host tolerates before it closes the runner: its
   * idle close (the process watchdog is never shorter). While a result is held
   * for background work the Runner sends keepalives well within it
   * (BackgroundHoldKeepalive). Absent from an older host, which gets none.
   */
  hostIdleCloseMs?: number;
  /**
   * Team mode (团队模式): this session is a group's router or a work item's
   * worker. It picks the work tools, the team prompt section and the
   * disallowed tools; absent leaves the session exactly as it is.
   */
  teamRole?: TeamRole;
  /**
   * Multi-task mode (多任务模式): set only for an ordinary conversation of a
   * multi-task workspace, never with a team role. It adds the delegation
   * tools and their background-task guidance; absent leaves the session
   * exactly as it is.
   */
  workMode?: 'multi';
  /** Source JID of the latest message that triggered this run (e.g. `discord:123…`).
   * Used by per-channel MCP tools (discord_*, etc.) to identify the current
   * incoming chat. Undefined when chatJid already encodes the IM source. */
  currentSourceJid?: string;
  /** Sanitized identity/capability context for the message that triggered the
   * current turn. This value is mutable on a warm runner and must be replaced
   * whenever a new IPC input becomes current. */
  channelContext?: ChannelTurnContext;
  /** Whether this is the user's home container (admin or member). */
  isHome?: boolean;
  /** Whether this is the admin's home container (full privileges). */
  isAdminHome?: boolean;
  /**
   * Internal HMAC secret delivered only in the stdin bootstrap. It must remain
   * runner-private and must never be written to IPC, files, env, or prompts.
   */
  workspaceMemoryMutationSigningSecret?: string;
  /** Public identity paired with the runner-private signing secret. */
  workspaceMemoryRunnerInstanceId?: string;
  images?: Array<{ data: string; mimeType?: string }>;
  agentProfile?: {
    id: string;
    name: string;
    version: number;
    /** Host-authoritative marker for the built-in HappyClaw AgentProfile. */
    isDefault: boolean;
    identityHash: string;
    identityPrompt: string;
    includeClaudePreset: boolean;
    /** Opaque host-normalized policy; retained only for runtime provenance. */
    runtimePolicy?: unknown;
  };
  /**
   * True only for an interactive turn in the built-in HappyClaw Home
   * Workspace before the owner-preferred-address memory has been established.
   */
  happyClawBootstrapPending?: boolean;
  /**
   * Initial host-authoritative projection for the actual owner turn. A
   * dedicated IPC read refreshes this before every cold/warm model turn.
   */
  happyClawOwnerProfile?: {
    workspaceJid: string;
    preferredAddress: string | null;
    revision: number | null;
    onboarding: {
      state: 'pending' | 'claimed' | 'completed' | 'skipped';
      revision: number;
      leaseOwner: string | null;
      leaseToken: number | null;
      leaseExpiresAt: string | null;
    };
  };
  /** Structural capability; the host re-authorizes the actual sender on every
   * cold/warm Owner Profile IPC request. */
  happyClawOwnerProfileEnabled?: boolean;
  /** Host-derived capability flag. True only for an interactive session whose
   * effective top-level AgentProfile is the built-in main HappyClaw. */
  agentBuilderEnabled?: boolean;
  agentId?: string;
  agentName?: string;
  /**
   * Claude Code plugins to load for this session, passed straight to
   * SDK `options.plugins`. Each `path` must be an absolute path (already
   * runtime-translated by container-runner: container-internal for Docker,
   * host absolute path for host mode).
   */
  plugins?: Array<{ type: 'local'; path: string }>;
  /** Runtime context audit bootstrap from the host/container launcher. */
  contextAudit?: ClaudeContextAudit;
  /** Canonical effective Skill set resolved by the HappyClaw host. */
  skillManifest?: { hash: string; selectedSkillIds: string[] };
}

export interface ContainerOutput {
  status: 'success' | 'error' | 'stream' | 'closed';
  result: string | null;
  /**
   * Non-empty SDK final text produced under the interactive Proactive contract.
   *
   * Proactive mode keeps `result` null and public interactive hosts must never
   * publish this candidate. It crosses the runner boundary only for internal
   * diagnostics and automation result extraction.
   */
  proactiveFinalCandidate?: string;
  newSessionId?: string;
  error?: string;
  providerFailure?: boolean;
  /**
   * Passive SDK rate-limit observation. `utilization` is the SDK/header
   * fraction (0..1), not the OAuth usage endpoint's 0..100 percentage.
   */
  providerQuotaObservation?: {
    source: 'sdk_rate_limit_event';
    /** Unix epoch milliseconds. */
    observedAt: number;
    status: 'allowed' | 'allowed_warning' | 'rejected';
    rateLimitType?: string;
    utilization?: number;
    /** Unix epoch seconds. */
    resetsAt?: number;
    overageStatus?: 'allowed' | 'allowed_warning' | 'rejected';
    /** Unix epoch seconds. */
    overageResetsAt?: number;
    overageDisabledReason?: string;
    isUsingOverage?: boolean;
    overageInUse?: boolean;
    surpassedThreshold?: number;
    errorCode?: string;
    canUserPurchaseCredits?: boolean;
    hasChargeableSavedPaymentMethod?: boolean;
  };
  /**
   * Upstream `rate_limit_event.resetsAt` for an account-scope rejection. The
   * host quarantines the provider until this instant instead of the flat
   * recovery interval, so a five-hour account limit cannot re-enter rotation
   * every few minutes and burn one turn per cycle.
   */
  providerRateLimitResetsAt?: number;
  /**
   * Upstream limit text captured when a provider failure was raised by a model
   * wall. The host shows it instead of the generic pool notice, but only after
   * every account is exhausted.
   */
  providerFailureNotice?: string;
  /**
   * The upstream's own words for the failure (Claude Code's `API Error: …`
   * text of the assistant error or the error result), capped at 1000
   * characters. The host reads a gateway's usage-limit wording from it.
   */
  providerErrorText?: string;
  /**
   * Whether the rejection walled the whole account or just one model tier.
   * Model-scope walls quarantine the (account, model) pair only: the account's
   * other tiers and every other account's budget for this model stay usable.
   */
  providerRateLimitScope?: 'account' | 'model';
  /** The model that was actually in use when the limit was reported. */
  providerRateLimitModel?: string;
  /**
   * What the failure says about the account, which is what the host's
   * disposition is keyed on:
   *
   * - `account` — a verdict on this profile: quarantine it and let the pool
   *   decide whether another account replays the input.
   * - `transient` — upstream/transport noise: never touch account health, keep
   *   the durable input replayable on the same provider within its budget.
   * - `config` — unserviceable as configured: end visibly without quarantining,
   *   because every account would fail the same way.
   *
   * Absent on outputs from an older runner; the host then falls back to the
   * pre-classification behaviour of treating the failure as `account`.
   */
  providerFailureClass?: 'account' | 'transient' | 'config';
  /**
   * Host-set: arrived as `transient` and was rewritten to `account` once its
   * replay budget was spent and the same input failed transiently again. The
   * runner never sets this; it only ever reports what it observed.
   */
  /**
   * Set by the host after it quarantines the failed provider and checks the
   * remaining pool. The agent runner itself only emits providerFailure.
   */
  providerFailureTerminal?: boolean;
  /** Internal host-control marker: this turn is being retried in-process. */
  providerFailureRetrying?: boolean;
  /**
   * Provider failed during an internal side-query after the durable user turn
   * completed. The host quarantines it without replaying or notifying again.
   */
  providerFailureMaintenance?: boolean;
  /**
   * The SDK stream produced no model response event within the liveness
   * deadline. Always accompanied by `providerFailureClass: 'transient'`, which
   * is what suppresses the quarantine and keeps the input replayable; this flag
   * only distinguishes a silent stall from a reported upstream error so the
   * user-facing wording can name the right cause.
   */
  providerLivenessTimeout?: boolean;
  streamEvent?: StreamEvent;
  /**
   * Immutable identity of the user input turn that produced this output.
   *
   * IPC turns use their durable deliveryId. The cold, non-IPC startup turn
   * falls back to the host-provided ContainerInput.turnId. Unlike the legacy
   * presentation turnId, this value must not rotate while a later steer is
   * merely queued behind the currently executing SDK turn.
   */
  readonly inputTurnId?: string;
  turnId?: string;
  sessionId?: string;
  sdkMessageUuid?: string;
  sourceKind?:
    | 'sdk_final'
    | 'sdk_send_message'
    | 'proactive_sdk_fallback'
    | 'input_rejection_warning'
    | 'provider_fallback_notice'
    | 'interrupt_partial'
    | 'overflow_partial'
    | 'compact_partial'
    | 'legacy'
    | 'auto_continue'
    | 'truncation_continue';
  /** 'truncated'：上游断流截断的 partial（usage 双零指纹，runner 会自动续写） */
  finalizationReason?: 'completed' | 'interrupted' | 'error' | 'truncated';
  /** 本 result 发出时仍未 settle 的后台任务数（异步 Agent / backgrounded Bash）。
   * >0 时主进程应把流式卡片保持在「后台任务运行中」而非定稿，后续 turn 的
   * 内容会继续追加到同一张卡。仅 sdk_final 类 result 携带。 */
  pendingBgTasks?: number;
  /** Liveness only: a result is held for background work and the Runner is
   * alive (BackgroundHoldKeepalive). The host starts its idle close over and
   * does nothing else with it: no output, trace, card or Web frame. */
  backgroundHoldKeepalive?: true;
  /** Emitted when a query attempt closes its SDK query and task-output IPC
   * watcher so the host immediately retires live background task bindings
   * even if the runner stays alive for a subsequent query. */
  backgroundTasksClosed?: true;
  /** Observation only. Never an SDK stream event, result or checkpoint. */
  backgroundTaskEvent?: StreamEvent;
  /** This SDK result durably completed the user-input turn associated with it.
   * False/absent for truncated, background-pending, interrupted, and error paths. */
  inputTurnCompleted?: boolean;
  /** True only when the completed SDK input turn left no accepted steer turns
   * waiting in the same streaming query. Hosts use this—not merely a result—to
   * release the next durable queued follow-up. */
  queryIdle?: boolean;
  ipcReceipts?: Array<{
    deliveryId: string;
    chatJid: string;
    coveredCursors?: Array<{
      timestamp: string;
      id: string;
      sequence?: number;
      sourceJid?: string;
    }>;
    cursor: {
      timestamp: string;
      id: string;
      sequence?: number;
      sourceJid?: string;
    };
  }>;
  /** Exact durable inputs that became the current SDK turn immediately after
   * this completion. Present only while the same streaming query stays busy.
   * Hosts use it to bind provider coalescing to the real current turn rather
   * than to a later IPC message that merely entered the stream. */
  activeIpcReceipts?: Array<{
    deliveryId: string;
    chatJid: string;
    coveredCursors?: Array<{
      timestamp: string;
      id: string;
      sequence?: number;
      sourceJid?: string;
    }>;
    cursor: {
      timestamp: string;
      id: string;
      sequence?: number;
      sourceJid?: string;
    };
  }>;
}

export interface SessionEntry {
  sessionId: string;
  fullPath: string;
  summary: string;
  firstPrompt: string;
}

export interface SessionsIndex {
  entries: SessionEntry[];
}

export type ImageMediaType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/gif'
  | 'image/webp';

export interface SDKUserMessage {
  type: 'user';
  message: {
    role: 'user';
    content:
      | string
      | Array<
          | { type: 'text'; text: string }
          | {
              type: 'image';
              source: {
                type: 'base64';
                media_type: ImageMediaType;
                data: string;
              };
            }
        >;
  };
  parent_tool_use_id: null;
  session_id: string;
  /**
   * When Claude Code reads a message that arrives during a running turn:
   * 'next' (the SDK default) folds it into that turn after its current tool
   * calls, 'later' holds it for a new turn, 'now' interrupts the turn.
   */
  priority?: 'now' | 'next' | 'later';
}

export interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}
