import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'crypto';
import { TerminalManager } from './terminal-manager.js';
import { resolveFeishuCliBoundAccountId } from './feishu-cli-runtime.js';
import {
  getWebMessageDedup,
  recordWebMessageDedup,
} from './runtime-state-store.js';

// Web context and shared utilities
import {
  type WebDeps,
  type Variables,
  setWebDeps,
  getWebDeps,
  wsClients,
  lastActiveCache,
  LAST_ACTIVE_DEBOUNCE_MS,
  isHostExecutionGroup,
  hasHostExecutionPermission,
  getCachedSessionWithUser,
  invalidateSessionCache,
} from './web-context.js';
import { canAccessGroup, canModifyGroup } from './group-acl.js';

// Schemas
import {
  MessageCreateSchema,
  TerminalStartSchema,
  TerminalInputSchema,
  TerminalResizeSchema,
  TerminalStopSchema,
} from './schemas.js';

// Middleware
import { authMiddleware, verifySessionFromHeaders } from './middleware/auth.js';
import { guestGuardMiddleware } from './middleware/guest-guard.js';
import {
  GUEST_READ_ONLY_ERROR,
  canViewGroup,
  redactAutomationRunForGuest,
  messageForGuest,
} from './guest-access.js';
import { getGuestAccountState } from './guest-accounts.js';

// Route modules
import authRoutes from './routes/auth.js';
import passkeyRoutes from './routes/passkeys.js';
import groupRoutes from './routes/groups.js';
import memoryRoutes from './routes/memory.js';
import configRoutes, { injectConfigDeps } from './routes/config.js';
import type { AutomationWsEvent } from './automation-contract.js';
import type { WorkItemWsEvent } from './work-items.js';
import { admitDelegatedWorkerInput } from './work-item-service.js';
import tasksRoutes from './routes/tasks.js';
import automationRoutes from './routes/automations.js';
import adminRoutes from './routes/admin.js';
import fileRoutes from './routes/files.js';
import monitorRoutes, { injectMonitorDeps } from './routes/monitor.js';
import skillsRoutes from './routes/skills.js';
import browseRoutes from './routes/browse.js';
import agentRoutes from './routes/agents.js';
import inboxRoutes from './routes/inbox.js';
import mcpServersRoutes from './routes/mcp-servers.js';
import pluginsRoutes from './routes/plugins.js';
import workspaceConfigRoutes from './routes/workspace-config.js';
import agentProfileRoutes from './routes/agent-profiles.js';
import workspaceRoutes from './routes/workspaces.js';
import turnTraceRoutes from './routes/turn-traces.js';
import pushRoutes from './routes/push.js';
import gitReviewRoutes from './routes/git-review.js';
import {
  resolveWorkspaceProjectRoot,
  toSessionWorktreePayload,
} from './session-worktree.js';
import { getSessionWorktree } from './session-worktree-store.js';
import { usage as usageRoutes } from './routes/usage.js';
import billingRoutes from './routes/billing.js';
import bugReportRoutes from './routes/bug-report.js';
import guestRoutes from './routes/guests.js';
import workItemRoutes from './routes/work-items.js';
import { codexGatewayApp } from './codex-gateway/gateway.js';
import { initCodexCatalogSync } from './codex-gateway/model-catalog-sync.js';
import { initModelCatalogSync } from './model-catalog-sync.js';
import { CODEX_GATEWAY_ROUTE } from './codex-gateway/types.js';
import channelAccountRoutes, {
  injectChannelAccountDeps,
} from './routes/channel-accounts.js';
import {
  checkBillingAccess,
  formatBillingAccessDeniedMessage,
} from './billing.js';

// Database and types (only for handleWebUserMessage and broadcast)
import {
  ensureChatExists,
  getRegisteredGroup,
  getChannelMount,
  getJidsByFolder,
  getMessageCursor,
  getMessagesSince,
  getQueuedFollowUp,
  storeMessageDirect,
  deleteUserSession,
  updateSessionLastActive,
  getAgent,
  getUserById,
  updateAgentContextInfo,
  updateChatName,
  listQueuedFollowUps,
  setMessageFollowUp,
} from './db.js';
import {
  getGroupAllowedUserIds,
  getGroupAudience,
  listViewingGuestIds,
} from './group-broadcast-acl.js';
import { onConversationContextCleared } from './context-usage-events.js';
import {
  clearSessionBackgroundTasks,
  isPrivateBackgroundStreamEvent,
  isSessionPrivateBackgroundTask,
  isTaskLifecycleEvent,
  listSessionBackgroundTasks,
  markSessionBackgroundTasksEndedOnRunnerExit,
  matchesSessionBackgroundSdkTaskRun,
  matchesSessionBackgroundTaskRun,
  recordBackgroundTaskEvent,
  registerSessionBackgroundTaskRun,
  type PublicBackgroundTask,
} from './background-tasks.js';
import { resolveTurnTraceExposure } from './turn-trace.js';
import {
  NO_CONTEXT_USAGE,
  readSessionContextUsage,
  type SessionContextUsage,
} from './session-context-usage.js';
import {
  hasBoundWorkspaceReference,
  resolveBoundWorkspaceJid,
} from './workspace-attribution.js';
import { generateAutoTitle } from './session-title.js';
import { agentIdOfJid, stripVirtualJidSuffix } from './utils.js';
import { isSessionExpired } from './auth.js';
import type {
  AgentStatus,
  NewMessage,
  FollowUpMode,
  FollowUpTransition,
  WsMessageOut,
  WsMessageIn,
  AuthUser,
  StreamEvent,
  UserRole,
  MessageCursor,
  RunFinishReason,
  RegisteredGroup,
} from './types.js';
import type { SessionLiveActivity } from './session-inspect-service.js';
import { WEB_PORT, ASSISTANT_NAME } from './config.js';
import { isSingleUserHost } from './deployment-mode.js';
import { workspaceDirOf } from './workspace-dir.js';
import { expandPluginSlashCommandIfNeeded } from './plugin-expander-core.js';
import { makeExpandContext } from './plugin-expander-context.js';
import type { ExpandContext } from './plugin-expander-context.js';
import { PLUGIN_EXPANSION_ATTACHMENT_TYPE } from './plugin-expander-sentinel.js';
import { persistPluginExpansion } from './plugin-expander-store.js';
import { presentAutomationMessage } from './automation-run-ledger.js';
import { logger } from './logger.js';
import { inlineStoredImages, STORED_IMAGE_MARKER } from './attachment-store.js';
import { buildPresentedAttachments } from './attachment-thumbnails.js';
import { createOrderedDispatcher } from './ordered-dispatch.js';
import {
  createWebSocketHeartbeat,
  startWebSocketHeartbeat,
} from './ws-heartbeat.js';
import {
  wsResumeBuffer,
  type BufferedWsFrame,
  type WsFrameScope,
  type WsResumeRequest,
} from './ws-resume-buffer.js';
import { recordRunContextSnapshot } from './run-context-snapshot.js';
import {
  appendTraceEvent,
  capTailAtParagraph,
  isInternalLifecycleStatus,
  ThinkingClock,
  ThinkingTextBuffer,
  type TraceEventRecord,
} from './stream-trace.js';
import { RunStreamFence } from './run-stream-fence.js';
import { sweepStaleStreamingEntries } from './streaming-state-sweep.js';
import {
  createBackpressureTracker,
  createStreamFlowControl,
  type StreamFlowControl,
} from './ws-flow-control.js';
import {
  executeSessionReset,
  executeFreshWindowReset,
  isClearCommand,
  parseFreshCommand,
  SESSION_RESET_FAILURE_MESSAGE,
  SESSION_FRESH_WINDOW_FAILURE_MESSAGE,
} from './commands.js';
import {
  captureWorkspaceSnapshot,
  formatFreshWindowHandoff,
} from './fresh-window.js';
import {
  normalizeImageAttachments,
  toAgentImages,
} from './message-attachments.js';
import { listPendingUsageLimitWaits } from './usage-limit-wait.js';

// --- App Setup ---

const app = new Hono<{ Variables: Variables }>();
const terminalManager = new TerminalManager();
const wsTerminals = new Map<WebSocket, string>(); // ws → groupJid
const terminalOwners = new Map<string, WebSocket>(); // groupJid → ws

function normalizeTerminalSize(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const intValue = Math.floor(value);
  if (intValue < min) return min;
  if (intValue > max) return max;
  return intValue;
}

/**
 * Build an ExpandContext for plugin-command expansion against a registered
 * group. Returns null when the group has no resolvable owner (no plugins to
 * resolve in that case).
 *
 * Host mode honors `resolveWorkspaceProjectRoot(group, { agentId })` so inline
 * `!` commands run against the session's worktree or the user's real repo.
 */
function buildWebExpandContext(
  groupJid: string,
  group: {
    folder: string;
    created_by?: string | null;
    executionMode?: string | null;
    execution_mode?: string | null;
    customCwd?: string | null;
    is_home?: boolean;
  },
  agentId?: string | null,
): ExpandContext | null {
  const deps = getWebDeps();
  // Single-user host mode never runs `docker exec` (see index.ts).
  const containerName = isSingleUserHost()
    ? null
    : (deps?.queue.getActiveContainerName(groupJid) ?? null);
  const rawMode = group.executionMode ?? group.execution_mode;
  const customCwd =
    rawMode === 'host'
      ? resolveWorkspaceProjectRoot(
          {
            folder: group.folder,
            executionMode: 'host',
            customCwd: group.customCwd ?? undefined,
          },
          { agentId },
        )
      : group.customCwd;
  return makeExpandContext({
    chatJid: groupJid,
    groupFolder: group.folder,
    ownerId: group.created_by,
    executionMode: rawMode,
    customCwd,
    workspaceDir: workspaceDirOf(group.folder),
    containerName,
  });
}

/** Output flow control of each running terminal, keyed by group JID. */
const terminalFlows = new Map<string, StreamFlowControl>();

function releaseTerminalOwnership(ws: WebSocket, groupJid: string): void {
  if (terminalOwners.get(groupJid) === ws) {
    terminalFlows.get(groupJid)?.dispose();
    terminalFlows.delete(groupJid);
  }
  if (wsTerminals.get(ws) === groupJid) {
    wsTerminals.delete(ws);
  }
  if (terminalOwners.get(groupJid) === ws) {
    terminalOwners.delete(groupJid);
  }
}

// --- CORS Middleware ---
// 默认空（只放行 localhost / 127.0.0.1）。WebSocket upgrade 已对同源请求放行
// （origin==Host，见 setupWebSocket），公网域名访问无需配置即可用且保留 CSWSH
// 防御。如需放行跨站来源，在 .env 配置 CORS_ALLOWED_ORIGINS 为逗号分隔白名单
// 或 '*'（关闭防御）。
const CORS_ALLOWED_ORIGINS = process.env.CORS_ALLOWED_ORIGINS || '';
const CORS_ALLOW_LOCALHOST = process.env.CORS_ALLOW_LOCALHOST !== 'false'; // default: true

function completeWebOutOfBandMessage(
  webDeps: WebDeps,
  jid: string,
  cursor: MessageCursor,
): void {
  if (webDeps.completeOutOfBandMessage) {
    webDeps.completeOutOfBandMessage(jid, cursor);
    return;
  }
  // Compatibility for focused tests that predate the production chokepoint.
  if (webDeps.hasEarlierPendingMessages(jid, cursor)) {
    webDeps.advanceNextPullCursorOnly(jid, cursor);
  } else {
    webDeps.advanceCursors(jid, cursor);
  }
}

function isAllowedOrigin(origin: string | undefined): string | null {
  if (!origin) return null; // same-origin requests
  // 环境变量设为 '*' 时允许所有来源
  if (CORS_ALLOWED_ORIGINS === '*') return origin;
  // 允许 localhost / 127.0.0.1 的任意端口（开发 & 自托管场景，可通过 CORS_ALLOW_LOCALHOST=false 关闭）
  if (CORS_ALLOW_LOCALHOST) {
    try {
      const url = new URL(origin);
      if (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
        return origin;
    } catch {
      /* invalid origin */
    }
  }
  // 自定义白名单（逗号分隔）
  if (CORS_ALLOWED_ORIGINS) {
    const allowed = CORS_ALLOWED_ORIGINS.split(',').map((s) => s.trim());
    if (allowed.includes(origin)) return origin;
  }
  return null;
}

// Response compression for API JSON and static assets (WebSocket upgrades
// never reach the response path). The 1.74MB entry bundle previously left the
// origin uncompressed on every load; gzip brings it to ~30%. Compressible
// content types and a 1KB threshold are filtered by the middleware itself.
app.use(compress());

app.use(
  '/api/*',
  cors({
    origin: (origin) => isAllowedOrigin(origin),
    credentials: true,
  }),
);

// Read-only guest accounts: default-deny allowlist ahead of every route
// module (see src/middleware/guest-guard.ts). Non-guest requests pass through.
app.use('/api/*', guestGuardMiddleware);

// --- Global State ---

let deps: WebDeps | null = null;

// --- Route Mounting ---

app.route('/api/auth', authRoutes);
app.route('/api/auth', passkeyRoutes);
app.route('/api/groups', groupRoutes);
app.route('/api/groups', fileRoutes); // File routes also under /api/groups
app.route('/api/memory', memoryRoutes);
app.route('/api/config', configRoutes);
app.route('/api/tasks', tasksRoutes);
app.route('/api/automations', automationRoutes);
app.route('/api/skills', skillsRoutes);
app.route('/api/admin', adminRoutes);
app.route('/api/browse', browseRoutes);
app.route('/api/mcp-servers', mcpServersRoutes);
app.route('/api/plugins', pluginsRoutes);
app.route('/api/agent-profiles', agentProfileRoutes);
app.route('/api/workspaces', workspaceRoutes);
app.route('/api/inbox', inboxRoutes);
app.route('/api/groups', agentRoutes); // Workspace session routes; /agents paths remain compatibility aliases
app.route('/api/groups', workspaceConfigRoutes); // Workspace config under /api/groups/:jid/workspace-config
app.route('/api/groups', turnTraceRoutes); // Stored thinking/trace of a finished turn
app.route('/api/groups', gitReviewRoutes); // Read-only git status/diff, worktree support
app.route('/api', monitorRoutes);
app.route('/api/usage', usageRoutes);
app.route('/api/billing', billingRoutes);
app.route('/api/bug-report', bugReportRoutes);
app.route('/api/channel-accounts', channelAccountRoutes);
app.route('/api/guests', guestRoutes);
app.route('/api/push', pushRoutes); // Web Push subscriptions of the signed-in account
app.route('/api', workItemRoutes); // Team mode: /api/workspaces/:jid/team-mounts|work-items|work-decisions, /api/work-items
// 不挂在 /api/* 下：网关用 provider gateway token 鉴权（x-api-key），
// 不是浏览器 Cookie 会话，不需要也不应该套用 /api/* 的 CORS/Cookie 中间件。
app.route(CODEX_GATEWAY_ROUTE, codexGatewayApp);

// --- POST /api/messages ---

app.post('/api/messages', authMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));

  const validation = MessageCreateSchema.safeParse(body);
  if (!validation.success) {
    return c.json(
      { error: 'Invalid request body', details: validation.error.format() },
      400,
    );
  }

  const { chatJid, agentId, content, attachments, followUpBehavior } =
    validation.data;
  const group = getRegisteredGroup(chatJid);
  if (!group) return c.json({ error: 'Group not found' }, 404);
  const authUser = c.get('user') as AuthUser;
  if (!canAccessGroup(authUser, group)) {
    return c.json({ error: 'Access denied' }, 403);
  }
  if (isHostExecutionGroup(group) && !hasHostExecutionPermission(authUser)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  // Every input belongs to a session; a workspace JID alone names none.
  if (!agentId) {
    return c.json({ error: 'Session required', code: 'session_required' }, 400);
  }
  const agent = getAgent(agentId);
  if (!agent || agent.kind !== 'conversation' || agent.chat_jid !== chatJid) {
    return c.json({ error: 'Agent not found' }, 404);
  }

  // /clear and /fresh: reset the session without entering the message
  // pipeline. Owner-only (canModifyGroup), aligned with `reset-session`,
  // since both clear agent session files and stop sibling containers.
  const isClear = isClearCommand(content);
  const freshCommand = isClear ? null : parseFreshCommand(content);
  if (
    (isClear || freshCommand) &&
    !canModifyGroup(
      { id: authUser.id, role: authUser.role },
      { ...group, jid: chatJid },
    )
  ) {
    return c.json(
      {
        error: `Only the workspace owner can run ${isClear ? '/clear' : '/fresh'}`,
      },
      403,
    );
  }

  const trimmedContent = content.trim();
  const send = async (
    idempotency?: WebSendIdempotency,
  ): Promise<WebSendOutcome> => {
    if (isClear || freshCommand) {
      return runSessionResetCommand(
        chatJid,
        group,
        agentId,
        freshCommand,
        idempotency?.clientMessageId,
      );
    }
    const result = await handleAgentConversationMessage(
      chatJid,
      agentId,
      trimmedContent,
      authUser.id,
      authUser.display_name || authUser.username,
      attachments,
      followUpBehavior,
      idempotency,
    );
    if (!result.ok) {
      return { status: result.status, body: { error: result.error } };
    }
    const { ok: _ok, ...accepted } = result;
    return { status: 200, body: { success: true, ...accepted } };
  };

  const { clientMessageId } = validation.data;
  const outcome = clientMessageId
    ? await sendOnce(
        {
          userId: authUser.id,
          chatJid,
          clientMessageId,
          fingerprint: webSendFingerprint(
            agentId,
            trimmedContent,
            attachments,
            followUpBehavior,
          ),
        },
        send,
        (messageId) => requeueStoredWebInput(chatJid, agentId, messageId),
      )
    : await send();
  return c.json(outcome.body, outcome.status);
});

/**
 * Hand a stored Web input whose request failed before it was queued to the
 * queue again, if its session still exists and the input still waits.
 *
 * - A durable follow-up (sent while a run was active) waits for its lane's
 *   dispatcher, which the failed step may never have reached; dispatching is
 *   a no-op while the lane runs, and the run drains the queue when it ends.
 * - Any other input waits behind its lane's pull cursor and the session is
 *   processed again. That only reads what is still pending, and a running
 *   lane is left to finish first.
 */
function requeueStoredWebInput(
  chatJid: string,
  agentId: string,
  messageId: string,
): void {
  if (!deps) return;
  const laneJid = `${chatJid}#agent:${agentId}`;
  const agent = getAgent(agentId);
  if (!agent || agent.kind !== 'conversation' || agent.chat_jid !== chatJid) {
    return;
  }
  if (getQueuedFollowUp(laneJid, messageId)) {
    deps.dispatchQueuedFollowUps?.(laneJid);
    return;
  }
  const pullCursor = deps.getLastAgentTimestamp()[laneJid] ?? {
    timestamp: '',
    id: '',
  };
  const pending = getMessagesSince(laneJid, pullCursor).some(
    (message) => message.id === messageId,
  );
  if (!pending || deps.queue.getActiveQueryId(laneJid)) return;
  deps.queue.enqueueTask(laneJid, `agent-conv:${agentId}:${Date.now()}`, () =>
    deps!.processAgentConversation(chatJid, agentId),
  );
}

/**
 * Store and broadcast a system notice (a failed /clear or /fresh) in a
 * session: the workspace JID is no session's chat, so nobody would see it.
 */
function postSystemNotice(
  chatJid: string,
  agentId: string,
  content: string,
): void {
  const jid = `${chatJid}#agent:${agentId}`;
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  ensureChatExists(jid);
  storeMessageDirect(id, jid, '__system__', 'system', content, timestamp, true);
  broadcastNewMessage(jid, {
    id,
    chat_jid: jid,
    sender: '__system__',
    sender_name: 'system',
    content,
    timestamp,
    is_from_me: true,
  });
}

/** Run `/clear` or `/fresh [notes]`; failures post a system message. */
async function runSessionResetCommand(
  chatJid: string,
  group: RegisteredGroup,
  agentId: string,
  freshCommand: ReturnType<typeof parseFreshCommand>,
  clientMessageId: string | undefined,
): Promise<WebSendOutcome> {
  if (!deps) return { status: 500, body: { error: 'Server not initialized' } };
  const resetDeps = {
    queue: deps.queue,
    // The divider and reset notices carry the command's key, like a message.
    broadcast: (
      jid: string,
      msg: Parameters<typeof broadcastNewMessage>[1],
      ...rest: [agentId?: string, source?: string]
    ) =>
      broadcastNewMessage(
        jid,
        clientMessageId ? { ...msg, client_message_id: clientMessageId } : msg,
        ...rest,
      ),
    setLastAgentTimestamp: deps.setLastAgentTimestamp,
  };
  try {
    if (!freshCommand) {
      await executeSessionReset(chatJid, group.folder, resetDeps, agentId);
      return { status: 200, body: { success: true, cleared: true } };
    }
    const snapshot = await captureWorkspaceSnapshot(
      resolveWorkspaceProjectRoot(group, { agentId }),
    );
    const handoff = formatFreshWindowHandoff({
      notes: freshCommand.notes,
      snapshot,
    });
    await executeFreshWindowReset(chatJid, group.folder, resetDeps, {
      agentId,
      handoff,
    });
    return { status: 200, body: { success: true, cleared: true, fresh: true } };
  } catch (err) {
    logger.error(
      { chatJid, err },
      freshCommand ? '/fresh command failed' : '/clear command failed',
    );
    postSystemNotice(
      chatJid,
      agentId,
      freshCommand
        ? SESSION_FRESH_WINDOW_FAILURE_MESSAGE
        : SESSION_RESET_FAILURE_MESSAGE,
    );
    return {
      status: 500,
      body: { error: freshCommand ? '零摘要换窗失败' : '清除上下文失败' },
    };
  }
}

type WebSendOutcome = {
  status: 200 | 404 | 409 | 500;
  body: Record<string, unknown>;
};

/** Handed to the message handlers when a send carries a clientMessageId. */
interface WebSendIdempotency {
  clientMessageId: string;
  /**
   * Called as soon as the message is stored, before anything that can still
   * fail: from then on a resend must not store it again, even if this
   * request ends in an error.
   */
  onStored(accepted: {
    messageId: string;
    timestamp: string;
    ingestSequence?: number;
  }): void;
}

/** Sends being processed, by idempotency key; a concurrent resend joins it. */
const inFlightWebSends = new Map<
  string,
  { fingerprint: string; done: Promise<unknown> }
>();

/** What a resend must repeat to count as the same send. */
function webSendFingerprint(
  agentId: string | undefined,
  content: string,
  attachments: Array<{ data: string; mimeType?: string }> | undefined,
  followUpBehavior: FollowUpMode,
): string {
  // Field by field with length prefixes: unambiguous, and the (possibly
  // tens of MB of) attachment data is hashed without being copied.
  const hash = crypto.createHash('sha256');
  const field = (value: string) =>
    hash.update(`${value.length}:`).update(value);
  field(agentId ?? '');
  field(followUpBehavior);
  field(content);
  for (const att of attachments ?? []) {
    field(att.mimeType ?? '');
    field(att.data);
  }
  return hash.digest('hex');
}

const DEDUP_CONFLICT: WebSendOutcome = {
  status: 409,
  body: { error: 'clientMessageId was already used for a different message' },
};

/**
 * Run `send` at most once per (user, chat, clientMessageId). A resend of a
 * send that stored its message, or finished, gets the first answer back
 * without doing anything; one that arrives while the first is still running
 * waits for it. A send that failed before storing anything is not
 * remembered, so its resend is processed normally; one that failed after
 * storing answers 500 with `stored: true`, and it and its replays `requeue`
 * the stored input. Callers check access before this, and the user is part
 * of the key.
 */
async function sendOnce(
  key: {
    userId: string;
    chatJid: string;
    clientMessageId: string;
    fingerprint: string;
  },
  send: (idempotency: WebSendIdempotency) => Promise<WebSendOutcome>,
  requeue: (messageId: string) => void,
): Promise<WebSendOutcome> {
  const { userId, chatJid, clientMessageId, fingerprint } = key;
  const mapKey = JSON.stringify([userId, chatJid, clientMessageId]);
  for (;;) {
    const inFlight = inFlightWebSends.get(mapKey);
    if (!inFlight) break;
    if (inFlight.fingerprint !== fingerprint) return DEDUP_CONFLICT;
    // Whatever the first attempt did, look again: it either left a record
    // to answer from or failed, and then this resend is processed.
    await inFlight.done.catch(() => undefined);
  }
  const stored = getWebMessageDedup(userId, chatJid, clientMessageId);
  if (stored) {
    if (stored.fingerprint !== fingerprint) return DEDUP_CONFLICT;
    const { partial, ...response } = stored.response;
    // Stored, but the first attempt failed before finishing: queue it again.
    if (partial && typeof response.messageId === 'string') {
      requeueSafely(() => requeue(response.messageId as string), chatJid);
    }
    return { status: 200, body: { ...response, deduplicated: true } };
  }

  const remember = (response: Record<string, unknown>) => {
    try {
      recordWebMessageDedup({
        userId,
        chatJid,
        clientMessageId,
        fingerprint,
        response,
      });
    } catch (err) {
      // The send went through; failing the request now would only make the
      // client resend it.
      logger.warn(
        { chatJid, clientMessageId, err },
        'Failed to record Web send idempotency key',
      );
    }
  };
  let storedMessageId: string | undefined;
  // Registered before the first await, so no concurrent resend can slip in.
  const done = send({
    clientMessageId,
    onStored: (accepted) => {
      storedMessageId = accepted.messageId;
      remember({ success: true, ...accepted, partial: true });
    },
  });
  inFlightWebSends.set(mapKey, { fingerprint, done });
  try {
    const outcome = await done;
    if (outcome.status === 200) remember(outcome.body);
    return outcome;
  } catch (err) {
    if (storedMessageId === undefined) throw err;
    // The message is stored: tell the client so, and make sure it runs.
    logger.error(
      { chatJid, clientMessageId, messageId: storedMessageId, err },
      'Web send failed after its message was stored',
    );
    const messageId = storedMessageId;
    requeueSafely(() => requeue(messageId), chatJid);
    return {
      status: 500,
      body: {
        error: '消息已保存，但处理失败',
        stored: true,
        messageId: storedMessageId,
      },
    };
  } finally {
    inFlightWebSends.delete(mapKey);
  }
}

function requeueSafely(requeue: () => void, chatJid: string): void {
  try {
    requeue();
  } catch (err) {
    logger.warn({ chatJid, err }, 'Failed to requeue a stored Web input');
  }
}

/** The visible queue as the Web shows it, images included. */
function presentQueuedFollowUps(chatJid: string) {
  return listQueuedFollowUps(chatJid)
    .map(presentAutomationMessage)
    .map((item) => ({
      ...item,
      attachments: inlineStoredImages(item.attachments),
    }));
}

app.get('/api/follow-ups', authMiddleware, async (c) => {
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);
  const chatJid = c.req.query('chatJid')?.trim();
  if (!chatJid) return c.json({ error: 'chatJid is required' }, 400);
  const baseJid = stripVirtualJidSuffix(chatJid);
  const group = getRegisteredGroup(baseJid);
  if (!group) return c.json({ error: 'Group not found' }, 404);
  const authUser = c.get('user') as AuthUser;
  // Read-only: granted guests may see the visible queue, never act on it.
  if (!canViewGroup(authUser, group)) {
    return authUser.role === 'guest'
      ? c.json({ error: 'Group not found' }, 404)
      : c.json({ error: 'Access denied' }, 403);
  }
  return c.json({ items: presentQueuedFollowUps(chatJid) });
});

app.post('/api/follow-ups/:messageId/action', authMiddleware, async (c) => {
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);
  const messageId = c.req.param('messageId');
  const body = (await c.req.json().catch(() => ({}))) as {
    chatJid?: string;
    action?:
      | 'steer'
      | 'cancel'
      | 'edit'
      | 'move_up'
      | 'move_down'
      | 'interrupt_and_run';
    expectedRunId?: string;
    content?: string;
  };
  const chatJid = body.chatJid?.trim();
  if (!chatJid || !body.action) {
    return c.json({ error: 'chatJid and action are required' }, 400);
  }
  const baseJid = stripVirtualJidSuffix(chatJid);
  const group = getRegisteredGroup(baseJid);
  if (!group) return c.json({ error: 'Group not found' }, 404);
  const authUser = c.get('user') as AuthUser;
  if (!canAccessGroup(authUser, group)) {
    return c.json({ error: 'Access denied' }, 403);
  }

  let result;
  if (body.action === 'cancel') {
    result = deps.cancelFollowUp?.(chatJid, messageId);
  } else if (body.action === 'edit') {
    const content = body.content?.trim();
    if (!content || content.length > 64 * 1024) {
      return c.json(
        { error: 'content must be between 1 and 65536 characters' },
        400,
      );
    }
    result = deps.editFollowUp?.(chatJid, messageId, content);
  } else if (body.action === 'move_up' || body.action === 'move_down') {
    result = deps.reorderFollowUp?.(
      chatJid,
      messageId,
      body.action === 'move_up' ? 'up' : 'down',
    );
  } else if (body.action === 'steer') {
    // The run is resolved at click time. A session between queries (a turn
    // just ended, a cold start still queued, a usage-limit wait) has no run
    // to steer, and the client then has no run id either: promoting the
    // input makes it the next turn instead of failing the click. A blank
    // run id is no run id.
    const expectedRunId: unknown = body.expectedRunId;
    if (expectedRunId != null && typeof expectedRunId !== 'string') {
      return c.json({ error: 'expectedRunId must be a string' }, 400);
    }
    const targetRunId =
      deps.queue.getActiveQueryId(chatJid) || expectedRunId?.trim() || null;
    result = await deps.promoteFollowUp?.(chatJid, messageId, targetRunId);
  } else {
    if (
      !canModifyGroup(
        { id: authUser.id, role: authUser.role },
        { ...group, jid: baseJid },
      )
    ) {
      return c.json(
        { error: 'Only the workspace owner can interrupt it' },
        403,
      );
    }
    if (!body.expectedRunId) {
      return c.json({ error: 'expectedRunId is required' }, 400);
    }
    result = deps.interruptAndRunFollowUp?.(
      chatJid,
      messageId,
      body.expectedRunId,
    );
  }
  if (!result) return c.json({ error: 'Follow-up action unavailable' }, 503);
  if (!result.ok) return c.json({ ...result, error: result.message }, 409);
  return c.json(result, 200);
});

// --- Agent Conversation Message Handler ---

async function handleAgentConversationMessage(
  chatJid: string,
  agentId: string,
  content: string,
  userId: string,
  displayName: string,
  attachments?: Array<{ type: 'image'; data: string; mimeType?: string }>,
  followUpBehavior: FollowUpMode = 'queue',
  idempotency?: WebSendIdempotency,
): Promise<
  | {
      ok: true;
      messageId: string;
      timestamp: string;
      ingestSequence?: number;
      disposition: 'started' | 'queued' | 'steered';
      runId?: string;
    }
  | { ok: false; status: 404 | 500; error: string }
> {
  if (!deps) {
    return { ok: false, status: 500, error: 'Server not initialized' };
  }

  const agent = getAgent(agentId);
  if (!agent || agent.kind !== 'conversation' || agent.chat_jid !== chatJid) {
    logger.warn(
      { chatJid, agentId },
      'Agent conversation message rejected: agent not found or not a conversation',
    );
    return { ok: false, status: 404, error: 'Agent not found' };
  }
  const parentGroup =
    deps.getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  const runtimeParentGroup =
    parentGroup && deps.resolveEffectiveGroup
      ? deps.resolveEffectiveGroup(parentGroup).effectiveGroup
      : parentGroup;
  const requiredFeishuCliAccountId =
    runtimeParentGroup &&
    (runtimeParentGroup.executionMode || 'container') === 'container'
      ? resolveFeishuCliBoundAccountId({
          workspaceChannelAccountId: runtimeParentGroup.channel_account_id,
        })
      : null;

  const virtualChatJid = `${chatJid}#agent:${agentId}`;

  // Store message with virtual chat_jid
  const messageId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const normalizedAttachments = normalizeImageAttachments(attachments, {
    onMimeMismatch: ({ declaredMime, detectedMime }) => {
      logger.warn(
        { chatJid, messageId, agentId, declaredMime, detectedMime },
        'Agent conversation attachment MIME mismatch detected, using detected MIME',
      );
    },
  });
  const attachmentsStr =
    normalizedAttachments.length > 0
      ? JSON.stringify(normalizedAttachments)
      : undefined;
  const activeRunId = deps.queue.getActiveQueryId(virtualChatJid);
  const effectiveFollowUpBehavior: FollowUpMode = followUpBehavior;
  // Keep steering durable across the SDK interrupt boundary.
  const queueForLater = !!activeRunId;
  const deliveryStatus = activeRunId ? 'queued' : null;

  ensureChatExists(virtualChatJid);
  storeMessageDirect(
    messageId,
    virtualChatJid,
    userId,
    displayName,
    content,
    timestamp,
    false,
    {
      attachments: attachmentsStr,
      meta: activeRunId
        ? {
            deliveryMode: effectiveFollowUpBehavior,
            deliveryStatus,
            deliveryRunId: activeRunId,
            deliveryUpdatedAt: timestamp,
          }
        : undefined,
    },
  );
  const agentMessageCursor = getMessageCursor(virtualChatJid, messageId) ?? {
    timestamp,
    id: messageId,
  };
  idempotency?.onStored({
    messageId,
    timestamp,
    ingestSequence: agentMessageCursor.sequence,
  });
  updateAgentContextInfo(agentId, { last_active_at: timestamp });

  // Auto-title: show a quick placeholder derived from the first user message.
  // Keep title_source='auto_pending' so processAgentConversation() can upgrade
  // it to an LLM-generated title after the first reply finalizes.
  if (agent.title_source === 'auto_pending') {
    const autoTitle = generateAutoTitle(content);
    if (autoTitle) {
      updateAgentContextInfo(agentId, { name: autoTitle });
      updateChatName(virtualChatJid, autoTitle);
      broadcastAgentStatus(
        chatJid,
        agentId,
        agent.status as AgentStatus,
        autoTitle,
        agent.prompt,
      );
    }
  }

  const ownerId = parentGroup?.created_by;
  const owner = ownerId ? getUserById(ownerId) : undefined;
  const billingAccess =
    ownerId && owner && owner.role !== 'admin'
      ? checkBillingAccess(ownerId, owner.role)
      : null;
  // A worker waiting for an answer handed back its slot. Mark this input
  // queued before publishing it or trying to pipe into an idle runner.
  const parked =
    agent.source_kind === 'work_item' &&
    (!billingAccess || billingAccess.allowed) &&
    !admitDelegatedWorkerInput(
      virtualChatJid,
      [messageId],
      effectiveFollowUpBehavior,
    );

  // Broadcast new_message with agentId so frontend routes to agent tab
  broadcastNewMessage(
    virtualChatJid,
    {
      id: messageId,
      chat_jid: virtualChatJid,
      sender: userId,
      sender_name: displayName,
      content,
      timestamp,
      is_from_me: false,
      attachments: attachmentsStr,
      client_message_id: idempotency?.clientMessageId,
      delivery_mode: queueForLater || parked ? effectiveFollowUpBehavior : null,
      delivery_status: parked ? 'queued' : deliveryStatus,
      delivery_run_id: parked ? null : activeRunId,
      delivery_updated_at: queueForLater || parked ? timestamp : null,
    },
    agentId,
  );

  if (billingAccess && !billingAccess.allowed) {
    if (queueForLater) {
      // The input gets its terminal billing answer now: it belongs in the
      // transcript right before that answer, not in the queue.
      setMessageFollowUp(virtualChatJid, messageId, {
        mode: effectiveFollowUpBehavior,
        status: 'released',
        runId: activeRunId,
      });
      broadcastFollowUpUpdate(virtualChatJid, {
        id: messageId,
        delivery_status: 'released',
        delivery_run_id: activeRunId,
        delivery_updated_at: new Date().toISOString(),
      });
    }
    const sysMsg = formatBillingAccessDeniedMessage(billingAccess);
    const sysMsgId = `sys_quota_${Date.now()}`;
    const sysTimestamp = new Date().toISOString();
    storeMessageDirect(
      sysMsgId,
      virtualChatJid,
      '__billing__',
      ASSISTANT_NAME,
      sysMsg,
      sysTimestamp,
      true,
    );
    broadcastNewMessage(virtualChatJid, {
      id: sysMsgId,
      chat_jid: virtualChatJid,
      sender: '__billing__',
      sender_name: ASSISTANT_NAME,
      content: sysMsg,
      timestamp: sysTimestamp,
      is_from_me: true,
    });
    completeWebOutOfBandMessage(deps, virtualChatJid, agentMessageCursor);
    return {
      ok: true,
      messageId,
      timestamp,
      ingestSequence: agentMessageCursor.sequence,
      disposition: 'started',
    };
  }

  if (queueForLater || parked) {
    broadcastFollowUpUpdate(virtualChatJid);
    if (!parked && effectiveFollowUpBehavior === 'steer') {
      const steerResult = await deps.promoteFollowUp?.(
        virtualChatJid,
        messageId,
        activeRunId!,
      );
      return {
        ok: true,
        messageId,
        timestamp,
        ingestSequence: agentMessageCursor.sequence,
        disposition: steerResult?.ok ? 'steered' : 'queued',
        runId: activeRunId!,
      };
    }
    return {
      ok: true,
      messageId,
      timestamp,
      ingestSequence: agentMessageCursor.sequence,
      disposition: 'queued',
      runId: parked ? undefined : (activeRunId ?? undefined),
    };
  }

  // Plugin command expander (DMI commands).
  //
  // Hybrid strategy (mirrors handleWebUserMessage; #20 P2-4 round 12):
  //   - Active runner: expander runs here. `reply` short-circuits;
  //     `expanded` mutates `agentSendContent`; `miss` passes through.
  //   - Idle: skip expander entirely. Calling expander runs inline `!` as a
  //     side effect, and cold-start (`processAgentConversation` →
  //     `expandMessagesIfNeeded`) would re-expand from the original DB row
  //     → inline double-fire. Cold-start handles all three outcomes.
  let agentSendContent = content;
  const eagerExpandAgentActive =
    !deps.queue.requiresFeishuCliContainerRestart(virtualChatJid, {
      feishuCliAccountId: requiredFeishuCliAccountId,
    }) && deps.queue.hasActiveRunnerForMessage(virtualChatJid);
  if (eagerExpandAgentActive) {
    if (parentGroup) {
      // Use the effective (sibling-resolved) parent group so a non-home parent
      // bound to a home sibling expands plugins via the home's executionMode /
      // customCwd / created_by — otherwise buildWebExpandContext returns null
      // for the agent virtual JID and the active runner receives the raw
      // slash command (#21 round-13 P2-3).
      const expandParent = deps.resolveEffectiveGroup
        ? deps.resolveEffectiveGroup(parentGroup).effectiveGroup
        : parentGroup;
      const expandCtx = buildWebExpandContext(
        virtualChatJid,
        expandParent,
        agentId,
      );
      if (expandCtx) {
        const expansion = await expandPluginSlashCommandIfNeeded(
          expandCtx,
          content,
        );
        if (expansion.kind === 'reply') {
          const sysMsgId = `sys_plugin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const sysTimestamp = new Date().toISOString();
          storeMessageDirect(
            sysMsgId,
            virtualChatJid,
            '__plugin__',
            ASSISTANT_NAME,
            expansion.text,
            sysTimestamp,
            true,
          );
          broadcastNewMessage(
            virtualChatJid,
            {
              id: sysMsgId,
              chat_jid: virtualChatJid,
              sender: '__plugin__',
              sender_name: ASSISTANT_NAME,
              content: expansion.text,
              timestamp: sysTimestamp,
              is_from_me: true,
            },
            agentId,
          );
          // Plugin reply is out-of-band — it does NOT consume an agent turn.
          // Mirror the cold-start cursor logic (#22 round-14 P2): commit
          // both cursors when no earlier pending message exists, otherwise
          // hold lastCommittedCursor so recovery still picks it up.
          //
          // Commit uses lex (timestamp, id) max-merge via `advanceCursors`
          // (#27 round-17 P2-2) — direct overwrite would regress cursor on
          // same-millisecond batches and re-fire the reply.
          const replyCursor = { timestamp, id: messageId };
          completeWebOutOfBandMessage(deps, virtualChatJid, replyCursor);
          return {
            ok: true,
            messageId,
            timestamp,
            ingestSequence: agentMessageCursor.sequence,
            disposition: activeRunId ? 'steered' : 'started',
            runId: activeRunId ?? undefined,
          };
        }
        if (expansion.kind === 'expanded') {
          agentSendContent = expansion.prompt;
          // Crash-safety mirror of handleWebUserMessage (#23 round-15 P1-1):
          // persist the rendered prompt onto the message row BEFORE IPC
          // injection so a runner crash before consume cannot trick the
          // agent-conv cold-start into re-running inline `!` from the
          // original DB content. Sentinel keys on virtualChatJid because
          // that's the storeMessageDirect / read-back JID.
          if (expansion.inlineExecuted) {
            try {
              persistPluginExpansion(messageId, virtualChatJid, {
                type: PLUGIN_EXPANSION_ATTACHMENT_TYPE,
                expanded: true,
                prompt: expansion.prompt,
                expandedAt: new Date().toISOString(),
              });
            } catch (err) {
              logger.warn(
                { err, chatJid, virtualChatJid, agentId, messageId },
                'web eager expand (agent conv): failed to persist expansion sentinel',
              );
            }
          }
        }
        // `miss` → agentSendContent already holds the original.
      }
    }
  }
  // Idle path: skip expander entirely; cold-start owns expansion via
  // `expandMessagesIfNeeded` (handles reply/expanded/miss uniformly).

  // Format for agent
  const formatted = deps.formatMessages([
    {
      id: messageId,
      chat_jid: virtualChatJid,
      sender: userId,
      sender_name: displayName,
      content: agentSendContent,
      timestamp,
    },
  ]);

  // Try to pipe into running agent process
  const agentImages = toAgentImages(normalizedAttachments);
  const finalizeHeld = deps.finalizeHeldCard;
  const updateRoute = deps.updateReplyRoute;
  const preAdmitRoute = deps.preAdmitReplyRoute;
  const agentSendResult = deps.queue.sendMessage(
    virtualChatJid,
    formatted,
    agentImages,
    (receipt) => {
      // Route update owns both the durable warm turn and card rotation. Older
      // embedders without updateReplyRoute retain the legacy finalizer hook.
      if (updateRoute) {
        updateRoute(agent.group_folder, agentId, null, receipt);
      } else {
        finalizeHeld?.(virtualChatJid);
      }
    },
    virtualChatJid,
    {
      chatJid: virtualChatJid,
      coveredCursors: [agentMessageCursor],
      cursor: agentMessageCursor,
    },
    undefined,
    (receipt) =>
      preAdmitRoute?.(agent.group_folder, agentId, null, receipt) ?? false,
    { feishuCliAccountId: requiredFeishuCliAccountId },
  );
  if (agentSendResult === 'sent') {
    deps.advanceNextPullCursorOnly(virtualChatJid, agentMessageCursor);
  }
  if (agentSendResult === 'no_active') {
    if (eagerExpandAgentActive && agentSendContent !== content) {
      // Race: peek said active, but the runner exited before sendMessage.
      // Cold-start re-expands from the original DB row → inline `!` may
      // run twice. Lead-approved edge case; logged for telemetry.
      logger.warn(
        {
          event: 'plugin_expander_race',
          subtype: 'agent_conversation',
          chatJid,
          virtualChatJid,
          userId,
          agentId,
          messageId,
        },
        'Race: eager-expanded agent conv but runner exited before sendMessage; cold-start will re-expand',
      );
    }
    // A runner still on this lane takes no more input, and the cold start
    // below runs only once it exits: ask it to exit after its current query
    // (an idle one now) rather than wait for its idle timeout. Unlike
    // closeStdin, this never interrupts a turn another channel started while
    // plugin expansion awaited.
    deps.queue.retireRunnerAfterQuery(virtualChatJid);
    deps.queue.enqueueTask(
      virtualChatJid,
      `agent-conv:${agentId}:${Date.now()}`,
      () => deps!.processAgentConversation(chatJid, agentId),
    );
  }
  // 'sent' needs no further action
  const startedRunId = deps.queue.getActiveQueryId(virtualChatJid);
  return {
    ok: true,
    messageId,
    timestamp,
    ingestSequence: agentMessageCursor.sequence,
    disposition: activeRunId ? 'steered' : 'started',
    runId: activeRunId ?? startedRunId ?? undefined,
  };
}

// --- Static Files ---

// @hono/node-server 的 serveStatic 不支持条件请求：带 If-None-Match /
// If-Modified-Since 也永远返回 200 全量。中间反代若把响应降级为 no-cache
// （曾在生产实测发生），每次打开就要重下整个前端。这里按文件 stat 生成弱
// ETag，命中即 304 空体，作为缓存链路的兜底。
const STATIC_DIST_ROOT = path.resolve('./web/dist');
function conditionalStatic() {
  return async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    const relPath = decodeURIComponent(c.req.path);
    const filePath = path.resolve(path.join(STATIC_DIST_ROOT, relPath));
    // 防路径穿越：解析后必须仍在 dist 根内
    if (
      filePath.startsWith(STATIC_DIST_ROOT + path.sep) &&
      (c.req.method === 'GET' || c.req.method === 'HEAD')
    ) {
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile()) {
          const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
          const ifNoneMatch = c.req.header('if-none-match');
          const ifModifiedSince = c.req.header('if-modified-since');
          const notModified = ifNoneMatch
            ? ifNoneMatch === etag
            : ifModifiedSince
              ? stat.mtimeMs <= new Date(ifModifiedSince).getTime() + 999
              : false;
          if (notModified) {
            return c.body(null, 304, { ETag: etag });
          }
          await next();
          if (c.res.status === 200) c.res.headers.set('ETag', etag);
          return;
        }
      } catch {
        /* 不存在或不可读：交给 serveStatic 走正常 404 路径 */
      }
    }
    await next();
  };
}

// 带 content hash 的静态资源：长期不可变缓存
app.use(
  '/assets/*',
  async (c, next) => {
    await next();
    if (c.res.status === 200 || c.res.status === 304) {
      c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
  conditionalStatic(),
  serveStatic({ root: './web/dist' }),
);

// 图标：内容事实上不可变（变更时改文件名），缺缓存头曾导致每次打开全量重下。
app.use(
  '/icons/*',
  async (c, next) => {
    await next();
    if (c.res.status === 200 || c.res.status === 304) {
      c.res.headers.set('Cache-Control', 'public, max-age=2592000');
    }
  },
  conditionalStatic(),
  serveStatic({ root: './web/dist' }),
);

// SPA shell、manifest 和旧 Service Worker 清理脚本必须每次走网络。
app.use(
  '/*',
  async (c, next) => {
    await next();
    if (c.res.status === 200) {
      const p = c.req.path;
      // 非文件扩展名路径（SPA fallback → index.html）、SW 脚本、manifest 禁止缓存
      if (
        !p.match(/\.\w+$/) ||
        p === '/index.html' ||
        p === '/sw.js' ||
        p === '/push-sw.js' ||
        p === '/registerSW.js' ||
        p === '/manifest.webmanifest'
      ) {
        c.res.headers.set(
          'Cache-Control',
          'no-cache, no-store, must-revalidate',
        );
      }
    }
  },
  serveStatic({
    root: './web/dist',
    rewriteRequestPath: (p) => {
      // SPA fallback
      if (p.startsWith('/api') || p.startsWith('/ws')) return p;
      if (p.match(/\.\w+$/)) return p; // Has file extension
      return '/index.html';
    },
  }),
);

// --- WebSocket ---

// Origin 被 403 拒绝时，每个 origin 只 warn 一次，避免反复连接刷屏。
// 反向代理 + 公网域名场景下，管理员只能通过日志定位"为什么 WS 连不上"
// （前端只看到 onclose、后端默认静默 destroy socket），没有这行日志运维成本极高。
const warnedRejectedOrigins = new Set<string>();
const MAX_WARNED_REJECTED_ORIGINS = 1_000;

export function evaluateWsSpawnCommandAccess(
  user: { id: string; role: UserRole },
  chatJid: string,
): { dispatched: true } | { dispatched: false; reason: 'access' } {
  const baseJid = stripVirtualJidSuffix(chatJid);
  const row = getRegisteredGroup(baseJid);
  if (!row || !canModifyGroup(user, { ...row, jid: baseJid })) {
    return { dispatched: false, reason: 'access' };
  }
  return { dispatched: true };
}

function setupWebSocket(server: any): WebSocketServer {
  // 8 MiB 上限：覆盖单条消息含 10 张 5MB base64 image 的合法上限（~70MB 是
  // attachments 上限里的极端情形——通过 schema 上的 attachments.max(10) 控制
  // 而不是把 ws frame 单帧打到 100MB），也防止认证用户用单帧 OOM 服务器
  // （ws 库默认 100 MiB；详见 node_modules/ws/lib/websocket-server.js）。
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    // Only negotiated for a resumable client (see the upgrade handler). Small
    // delta and control frames are not worth compressing.
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 1 },
      concurrencyLimit: 10,
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
    },
  });

  // 心跳：保活反代/NAT 会掐掉的空闲 upgraded 连接，并回收 TCP 半开的死连接。
  // 取值与完整背景见 src/ws-heartbeat.ts。
  // 注意：此前死连接是靠反代的读超时（nginx 默认 60s）兜底回收的——调大
  // proxy_read_timeout 必须在心跳上线之后做，否则死连接会堆积到新的超时时长。
  const heartbeat = createWebSocketHeartbeat();
  startWebSocketHeartbeat(wss, heartbeat, (result) => {
    for (const failure of result.failures) {
      const context = { operation: failure.operation, err: failure.error };
      if (failure.operation === 'terminate') {
        logger.error(context, 'WebSocket heartbeat operation failed');
      } else {
        logger.warn(context, 'WebSocket heartbeat operation failed');
      }
    }

    const { terminated } = result;
    if (terminated > 0) {
      logger.info(
        { terminated, maxMissedPongs: heartbeat.maxMissedPongs },
        'WebSocket heartbeat timeout, terminated dead connections',
      );
    }
    sweepWsResumeBuffer();
  });

  server.on('upgrade', (request: any, socket: any, head: any) => {
    let pathname: string;
    let searchParams: URLSearchParams;
    try {
      ({ pathname, searchParams } = new URL(
        request.url,
        `http://${request.headers.host}`,
      ));
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }

    // Origin 校验：CORS 中间件不覆盖 WebSocket，浏览器对 WebSocket 也不发
    // CORS preflight。SameSite=Strict cookie 是当前的主防御，origin 检查
    // 是纵深防御 —— SameSite 实现不严的 UA / future SameSite=Lax 回退会
    // 直接暴露 CSWSH（跨站 WebSocket 劫持）。Origin 缺失（同源、无浏览器
    // origin）放行；同源放行；存在但不在白名单则拒绝。
    const origin = request.headers.origin as string | undefined;
    if (origin) {
      // 同源请求放行：比较 Origin 的 host 与 Host header
      const host = request.headers.host as string | undefined;
      let sameOrigin = false;
      if (host) {
        try {
          const originHost = new URL(origin).host;
          sameOrigin = originHost === host;
        } catch {
          /* invalid origin */
        }
      }
      if (!sameOrigin) {
        const allowed = isAllowedOrigin(origin);
        if (!allowed) {
          if (!warnedRejectedOrigins.has(origin)) {
            // Origin is client-controlled; keep the dedupe set bounded.
            if (warnedRejectedOrigins.size >= MAX_WARNED_REJECTED_ORIGINS) {
              warnedRejectedOrigins.clear();
            }
            warnedRejectedOrigins.add(origin);
            logger.warn(
              {
                origin,
                hint: 'add this origin to CORS_ALLOWED_ORIGINS env var (comma-separated) or set it to "*" to allow all',
              },
              'WebSocket upgrade rejected: Origin not in allowlist (CSWSH defense)',
            );
          }
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }
    }

    // Verify the session of the Bearer token or cookie, resolved as over HTTP
    // (HMAC signature + DB lookup).
    // WebSocket upgrade cannot return Set-Cookie, so legacy cookies are
    // accepted here but upgraded on the next HTTP request instead.
    const cookieHeader = request.headers.cookie as string | undefined;
    // Repeated headers joined, as over HTTP: then none of them counts.
    const authHeader = request.headersDistinct.authorization?.join(', ');
    const verifyResult = verifySessionFromHeaders(cookieHeader, authHeader);
    if (!verifyResult) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const token = verifyResult.token;

    const session = getCachedSessionWithUser(token);
    if (!session) {
      invalidateSessionCache(token);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (isSessionExpired(session.expires_at)) {
      deleteUserSession(token);
      invalidateSessionCache(token);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (session.status !== 'active') {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    // 强制改密码用户不能通过 WebSocket 发指令 / 操作终端，否则 HTTP 中
    // PASSWORD_CHANGE_REQUIRED 形同虚设——admin 重置密码后用户仍能继续与
    // agent 交互、开容器终端。HTTP 仍允许 /api/auth/me / /password / /sessions
    // 完成强制改密流程。
    if (session.must_change_password) {
      socket.write('HTTP/1.1 403 Password Change Required\r\n\r\n');
      socket.destroy();
      return;
    }
    // A guest whose owner is disabled/deleted is cut off like a disabled user.
    if (
      session.role === 'guest' &&
      !getGuestAccountState(session.user_id).valid
    ) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    request.__happyclawSessionId = token;
    request.__happyclawResume = parseWsResumeRequest(searchParams);
    // A client that does not ask to resume gets the plain connection it always
    // had: browsers offer compression on every socket.
    if (!request.__happyclawResume) {
      delete request.headers['sec-websocket-extensions'];
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws, request: any) => {
    const sessionId = request?.__happyclawSessionId as string | undefined;
    const resumeRequest = (request?.__happyclawResume ??
      null) as WsResumeRequest | null;
    logger.info('WebSocket client connected');
    // 心跳状态：浏览器由协议栈自动回 pong，前端无需改动。
    heartbeat.track(ws);
    const connSession = sessionId
      ? getCachedSessionWithUser(sessionId)
      : undefined;
    wsClients.set(ws, {
      sessionId: sessionId || '',
      userId: connSession?.user_id || '',
      role: (connSession?.role || 'member') as UserRole,
      ...(resumeRequest ? { resumable: true } : {}),
    });

    // Push an authoritative logical-run snapshot on every connection. A warm
    // agent process may be active while no query is running, so process
    // lifecycle (`active`) is not sufficient for restoring the composer and
    // stream card after a reconnect. This must precede stream_snapshot so the
    // client can fence each projection against its exact attempt.
    if (connSession && deps) {
      const userId = connSession.user_id;
      const queueStatus = deps.queue.getStatus();
      const runs: Array<{
        chatJid: string;
        runId: string;
        startedAt: string;
        phase: 'preparing' | 'running';
      }> = [];
      const queuedChatJids: string[] = [];
      for (const g of queueStatus.groups) {
        // Idle groups emit nothing below; skip them before the ACL lookup.
        if (!(g.queryInFlight && g.queryId) && !g.pendingMessages) continue;
        const baseJid = stripVirtualJidSuffix(g.jid);
        const jid = normalizeRuntimeJid(g.jid);
        const allowed = getGroupAllowedUserIds(baseJid);
        if (allowed === null || !allowed.has(userId)) continue;
        // A pending message/retry timer has no exact attempt identity yet, so
        // it cannot be a `runs` entry: emitting runId:null would create a wait
        // state that can never receive a matching run_finished terminal. It
        // still has to reach the client, or a reload mid-queue shows an idle
        // composer and invites a duplicate send.
        if (!g.queryInFlight || !g.queryId) {
          if (g.pendingMessages) queuedChatJids.push(jid);
          continue;
        }
        const hasStreamSnapshot =
          streamingSnapshots.has(jid) ||
          (getGroupAudience(baseJid)?.ownerId === userId &&
            !(isHostGroupJid(baseJid) && connSession.role !== 'admin') &&
            ownerStreamingSnapshots.has(jid));
        runs.push({
          chatJid: jid,
          runId: g.queryId,
          startedAt: new Date(g.queryStartedAt ?? Date.now()).toISOString(),
          phase: hasStreamSnapshot ? 'running' : 'preparing',
        });
      }
      const usageLimitWaits = listPendingUsageLimitWaits()
        .map((wait) => {
          const [baseChatJid, agentId] = wait.scopeKey.split('#agent:');
          const allowed = getGroupAllowedUserIds(baseChatJid);
          if (allowed === null || !allowed.has(userId)) return null;
          return {
            chatJid: normalizeHomeJid(baseChatJid),
            ...(agentId ? { agentId } : {}),
            resumeAt: wait.resumeAt,
            waitCount: wait.waitCount,
          };
        })
        .filter((wait) => wait !== null);
      try {
        ws.send(
          JSON.stringify({
            type: 'active_run_snapshot',
            runs,
            queuedChatJids,
            usageLimitWaits,
          } satisfies WsMessageOut),
        );
      } catch {
        /* client not ready */
      }
    }

    // Resume handshake, for a client that asked for it: what it missed, then
    // exactly one ws_resume_ack. All in this tick, so no live frame comes
    // in between.
    if (connSession && resumeRequest) {
      const { frames, ack } = wsResumeBuffer.resume(
        connSession.user_id,
        resumeRequest,
        replayFilterFor(connSession.user_id),
      );
      try {
        for (const frame of frames) ws.send(frame.json);
        ws.send(JSON.stringify(ack satisfies WsMessageOut));
      } catch {
        /* client not ready */
      }
    }

    // Push streaming snapshots for active groups this user can access.
    if (
      connSession &&
      (streamingSnapshots.size > 0 || ownerStreamingSnapshots.size > 0)
    ) {
      const userId = connSession.user_id;
      const snapshotJids = new Set([
        ...streamingSnapshots.keys(),
        ...ownerStreamingSnapshots.keys(),
      ]);
      for (const jid of snapshotJids) {
        const guestSnap = streamingSnapshots.get(jid);
        const ownerSnap = ownerStreamingSnapshots.get(jid);
        const updatedAt = Math.max(
          guestSnap?.updatedAt ?? 0,
          ownerSnap?.updatedAt ?? 0,
        );
        // Skip stale snapshots (> 30 min)
        // Extended from 5 min to 30 min to support long-running sub-agents.
        // See GitHub issue #241.
        if (Date.now() - updatedAt > 30 * 60 * 1000) {
          streamingSnapshots.delete(jid);
          ownerStreamingSnapshots.delete(jid);
          if (!activeLogicalRuns.has(jid)) {
            streamingFullTexts.delete(jid);
            streamingFullTextTurnIds.delete(jid);
          }
          continue;
        }
        // Strip #agent: suffix for ACL lookup (virtual JIDs not in registered_groups)
        const baseJid = stripVirtualJidSuffix(jid);
        const audience = getGroupAudience(baseJid);
        if (!audience) continue;
        const isOwner = audience.ownerId === userId;
        if (isOwner) {
          // A demoted non-admin owner of a Host workspace must not receive
          // Host live broadcasts or the private owner reconnect snapshot.
          if (isHostGroupJid(baseJid) && connSession.role !== 'admin') continue;
        } else if (!audience.guestIds.includes(userId)) {
          continue;
        }
        // Skip empty or unowned snapshots. Every live query projection must
        // have a terminal-capable run identity before it can restore waiting.
        const restorable = buildStreamSnapshot(jid, {
          audience: isOwner ? 'owner' : 'guest',
        });
        if (!restorable) continue;
        try {
          ws.send(
            JSON.stringify({
              type: 'stream_snapshot',
              chatJid: jid,
              runId: restorable.runId,
              snapshot: restorable.snapshot,
            } satisfies WsMessageOut),
          );
        } catch {
          /* client not ready */
        }
      }
    }

    const cleanupTerminalForWs = () => {
      const termJid = wsTerminals.get(ws);
      if (!termJid) return;
      terminalManager.stop(termJid);
      releaseTerminalOwnership(ws, termJid);
    };

    ws.on('message', async (data) => {
      if (!deps) return;

      try {
        if (!sessionId) {
          ws.close(1008, 'Unauthorized');
          return;
        }

        const session = getCachedSessionWithUser(sessionId);
        if (
          !session ||
          isSessionExpired(session.expires_at) ||
          session.status !== 'active'
        ) {
          if (session && isSessionExpired(session.expires_at)) {
            deleteUserSession(sessionId);
          }
          invalidateSessionCache(sessionId);
          ws.close(1008, 'Unauthorized');
          return;
        }
        // 与 upgrade 处一致：管理员重置密码后被强制改密的 session 不能继续
        // 操作 agent / 终端；ws.close(1008) 让前端收到关闭再走改密流程。
        if (session.must_change_password) {
          ws.close(1008, 'Password change required');
          return;
        }

        const now = Date.now();
        const lastUpdate = lastActiveCache.get(sessionId) || 0;
        if (now - lastUpdate > LAST_ACTIVE_DEBOUNCE_MS) {
          lastActiveCache.set(sessionId, now);
          try {
            updateSessionLastActive(sessionId);
          } catch {
            /* best effort */
          }
        }

        const msg: WsMessageIn = JSON.parse(data.toString());

        const sendWsError = (
          error: string,
          chatJid?: string,
          code?: 'session_required',
        ) => {
          const msg: WsMessageOut = {
            type: 'ws_error',
            error,
            chatJid,
            ...(code ? { code } : {}),
          };
          ws.send(JSON.stringify(msg));
        };

        // A liveness probe changes nothing; every socket gets its pong.
        if (msg.type === 'ping') {
          const pong: WsMessageOut = { type: 'pong' };
          ws.send(JSON.stringify(pong));
          return;
        }

        // Where the user is looking; Web Push stays quiet for that
        // conversation. Guests get no push, so their reports are ignored.
        if (msg.type === 'presence') {
          const client = wsClients.get(ws);
          if (client && session.role !== 'guest') {
            const asId = (value: unknown): string | null =>
              typeof value === 'string' && value && value.length <= 256
                ? value
                : null;
            client.presence = {
              visible: msg.visible === true,
              chatJid: asId(msg.chatJid),
              agentId: asId(msg.agentId),
              at: Date.now(),
            };
          }
          return;
        }

        // Guest sockets are receive-only. Every other client message type
        // (send, terminal, and anything added later) is refused before
        // dispatch.
        if (session.role === 'guest') {
          sendWsError(
            GUEST_READ_ONLY_ERROR,
            typeof (msg as { chatJid?: unknown })?.chatJid === 'string'
              ? (msg as { chatJid: string }).chatJid
              : undefined,
          );
          return;
        }

        if (msg.type === 'send_message') {
          const wsValidation = MessageCreateSchema.safeParse({
            chatJid: msg.chatJid,
            content: msg.content,
            attachments: msg.attachments,
            followUpBehavior: msg.followUpBehavior,
          });
          if (!wsValidation.success) {
            sendWsError('消息格式无效', msg.chatJid);
            logger.warn(
              {
                chatJid: msg.chatJid,
                issues: wsValidation.error.issues.map((i) => i.message),
              },
              'WebSocket send_message validation failed',
            );
            return;
          }
          const { chatJid, content, attachments, followUpBehavior } =
            wsValidation.data;
          const agentId = (msg as { agentId?: string }).agentId;
          // Every input belongs to a session; a workspace JID alone names
          // none. Nothing is stored for such a send.
          if (!agentId) {
            sendWsError('请选择会话', chatJid, 'session_required');
            return;
          }

          // 群组访问权限检查
          const targetGroup = getRegisteredGroup(chatJid);
          if (!targetGroup) {
            sendWsError('群组不存在', chatJid);
            return;
          }
          if (
            !canAccessGroup(
              { id: session.user_id, role: session.role },
              targetGroup,
            )
          ) {
            sendWsError('无权访问该群组', chatJid);
            logger.warn(
              { chatJid, userId: session.user_id },
              'WebSocket send_message blocked: access denied',
            );
            return;
          }
          if (isHostExecutionGroup(targetGroup) && session.role !== 'admin') {
            sendWsError('宿主机模式需要管理员权限', chatJid);
            logger.warn(
              { chatJid, userId: session.user_id },
              'WebSocket send_message blocked: host mode requires admin',
            );
            return;
          }
          const targetSession = getAgent(agentId);
          if (
            targetSession?.kind !== 'conversation' ||
            targetSession.chat_jid !== chatJid
          ) {
            sendWsError('Agent not found', chatJid);
            return;
          }
          const sessionJid = `${chatJid}#agent:${agentId}`;

          // ── /sw or /spawn command: a parallel task reporting back to this session ──
          const swMatch = content.trim().match(/^\/(sw|spawn)\s+([\s\S]+)$/i);
          if (swMatch && deps?.handleSpawnCommand) {
            const spawnAccess = evaluateWsSpawnCommandAccess(
              { id: session.user_id, role: session.role },
              chatJid,
            );
            if (!spawnAccess.dispatched) {
              sendWsError('Only the workspace owner can run /sw', chatJid);
              return;
            }

            const spawnMessage = swMatch[2].trim();
            if (spawnMessage) {
              try {
                const effectiveChatJid = sessionJid;
                // Store user's /sw message in the session so it's visible
                const userMsgId = crypto.randomUUID();
                const userMsgTs = new Date().toISOString();
                ensureChatExists(effectiveChatJid);
                storeMessageDirect(
                  userMsgId,
                  effectiveChatJid,
                  session.user_id,
                  session.display_name || session.username,
                  content.trim(),
                  userMsgTs,
                  false,
                  { meta: { sourceKind: 'user_command' } },
                );
                broadcastNewMessage(effectiveChatJid, {
                  id: userMsgId,
                  chat_jid: effectiveChatJid,
                  sender: session.user_id,
                  sender_name: session.display_name || session.username,
                  content: content.trim(),
                  timestamp: userMsgTs,
                  is_from_me: false,
                });
                // The echo is a record, not the session's next input.
                completeWebOutOfBandMessage(
                  deps,
                  effectiveChatJid,
                  getMessageCursor(effectiveChatJid, userMsgId) ?? {
                    timestamp: userMsgTs,
                    id: userMsgId,
                  },
                );

                await deps.handleSpawnCommand(effectiveChatJid, spawnMessage);
              } catch (err) {
                logger.error({ chatJid, err }, '/sw command failed');
              }
            }
            return;
          }

          // ── /clear command: reset the session without entering the message
          // pipeline, instead of delivering it to the agent as plain text.
          // Permission: owner-only (canModifyGroup) — aligned with HTTP /clear
          // and `reset-session` route. /clear has the same destructive effect.
          // Success has no explicit ws_error/ack — the client sees the reset
          // through the broadcastNewMessage(context_reset) push from executeSessionReset.
          if (isClearCommand(content) && deps) {
            if (
              !canModifyGroup(
                { id: session.user_id, role: session.role },
                { ...targetGroup, jid: chatJid },
              )
            ) {
              sendWsError('Only the workspace owner can run /clear', chatJid);
              return;
            }
            try {
              await executeSessionReset(
                chatJid,
                targetGroup.folder,
                {
                  queue: deps.queue,
                  broadcast: broadcastNewMessage,
                  setLastAgentTimestamp: deps.setLastAgentTimestamp,
                },
                agentId,
              );
            } catch (err) {
              logger.error({ chatJid, agentId, err }, '/clear command failed');
              postSystemNotice(chatJid, agentId, SESSION_RESET_FAILURE_MESSAGE);
            }
            return;
          }

          // ── /fresh [notes]: zero-summary window switch ──
          const wsFreshCommand = parseFreshCommand(content);
          if (wsFreshCommand && deps) {
            if (
              !canModifyGroup(
                { id: session.user_id, role: session.role },
                { ...targetGroup, jid: chatJid },
              )
            ) {
              sendWsError('Only the workspace owner can run /fresh', chatJid);
              return;
            }
            try {
              const snapshot = await captureWorkspaceSnapshot(
                resolveWorkspaceProjectRoot(targetGroup, { agentId }),
              );
              const handoff = formatFreshWindowHandoff({
                notes: wsFreshCommand.notes,
                snapshot,
              });
              await executeFreshWindowReset(
                chatJid,
                targetGroup.folder,
                {
                  queue: deps.queue,
                  broadcast: broadcastNewMessage,
                  setLastAgentTimestamp: deps.setLastAgentTimestamp,
                },
                { agentId, handoff },
              );
            } catch (err) {
              logger.error({ chatJid, agentId, err }, '/fresh command failed');
              postSystemNotice(
                chatJid,
                agentId,
                SESSION_FRESH_WINDOW_FAILURE_MESSAGE,
              );
            }
            return;
          }

          const result = await handleAgentConversationMessage(
            chatJid,
            agentId,
            content.trim(),
            session.user_id,
            session.display_name || session.username,
            attachments,
            followUpBehavior,
          );
          if (!result.ok) {
            logger.warn(
              { chatJid, agentId, status: result.status, error: result.error },
              'WebSocket message rejected',
            );
          }
        } else if (msg.type === 'terminal_start') {
          try {
            // Schema 验证
            const startValidation = TerminalStartSchema.safeParse(msg);
            if (!startValidation.success) {
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid: msg.chatJid || '',
                  error: '终端启动参数无效',
                }),
              );
              return;
            }
            const chatJid = startValidation.data.chatJid.trim();
            if (!chatJid) {
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid: '',
                  error: 'chatJid 无效',
                }),
              );
              return;
            }
            // A terminal attaches to one session's container: chatJid is the
            // session's runtime JID `<workspaceJid>#agent:<sessionId>`.
            const workspaceJid = stripVirtualJidSuffix(chatJid);
            const sessionId = agentIdOfJid(chatJid);
            const terminalSession = sessionId ? getAgent(sessionId) : undefined;
            if (
              terminalSession?.kind !== 'conversation' ||
              terminalSession.chat_jid !== workspaceJid
            ) {
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid,
                  error: '请选择会话',
                }),
              );
              return;
            }
            const group =
              deps.getRegisteredGroups()[workspaceJid] ??
              getRegisteredGroup(workspaceJid);
            if (!group) {
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid,
                  error: '工作区不存在',
                }),
              );
              return;
            }
            // Permission: user must be able to access the workspace
            const groupWithJid = { ...group, jid: workspaceJid };
            if (
              !canAccessGroup(
                { id: session.user_id, role: session.role },
                groupWithJid,
              )
            ) {
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid,
                  error: '无权访问该群组终端',
                }),
              );
              return;
            }
            // Single-user host mode never starts a container, whatever mode
            // a leftover row still has.
            const singleUserHost = isSingleUserHost();
            if (
              singleUserHost ||
              (group.executionMode || 'container') === 'host'
            ) {
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid,
                  error: singleUserHost
                    ? '单人宿主机模式暂不支持 Web 终端。'
                    : '宿主机模式不支持终端',
                }),
              );
              return;
            }
            // 查找活跃的容器
            const status = deps.queue.getStatus();
            const groupStatus = status.groups.find((g) => g.jid === chatJid);
            if (!groupStatus || !groupStatus.active) {
              deps.ensureTerminalContainerStarted(chatJid);
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid,
                  error: '工作区启动中，请稍后重试',
                }),
              );
              return;
            }
            if (!groupStatus.containerName) {
              ws.send(
                JSON.stringify({
                  type: 'terminal_error',
                  chatJid,
                  error: '工作区启动中，请稍后重试',
                }),
              );
              return;
            }
            const cols = normalizeTerminalSize(msg.cols, 80, 20, 300);
            const rows = normalizeTerminalSize(msg.rows, 24, 8, 120);
            // 停止该 ws 之前的终端
            const prevJid = wsTerminals.get(ws);
            if (prevJid && prevJid !== chatJid) {
              terminalManager.stop(prevJid);
              releaseTerminalOwnership(ws, prevJid);
            }

            // 若该 group 已被其它 ws 占用，先释放旧 owner，防止后续 close 误杀新会话
            const existingOwner = terminalOwners.get(chatJid);
            if (existingOwner && existingOwner !== ws) {
              terminalManager.stop(chatJid);
              releaseTerminalOwnership(existingOwner, chatJid);
              if (existingOwner.readyState === WebSocket.OPEN) {
                existingOwner.send(
                  JSON.stringify({
                    type: 'terminal_stopped',
                    chatJid,
                    reason: '终端被其他连接接管',
                  }),
                );
              }
            }

            terminalFlows.get(chatJid)?.dispose();
            const flow = createStreamFlowControl({
              getBufferedAmount: () => ws.bufferedAmount,
              pause: () => terminalManager.pause(chatJid),
              resume: () => terminalManager.resume(chatJid),
            });
            terminalFlows.set(chatJid, flow);
            terminalManager.start(
              chatJid,
              groupStatus.containerName,
              cols,
              rows,
              (data) => {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(
                    JSON.stringify({ type: 'terminal_output', chatJid, data }),
                  );
                  // Pause the pty/exec output while this socket is behind
                  // instead of buffering it (or tripping the valve below).
                  flow.afterSend();
                }
              },
              (_exitCode, _signal) => {
                if (terminalOwners.get(chatJid) === ws) {
                  releaseTerminalOwnership(ws, chatJid);
                }
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(
                    JSON.stringify({
                      type: 'terminal_stopped',
                      chatJid,
                      reason: '终端进程已退出',
                    }),
                  );
                }
              },
            );
            wsTerminals.set(ws, chatJid);
            terminalOwners.set(chatJid, ws);
            ws.send(JSON.stringify({ type: 'terminal_started', chatJid }));
          } catch (err) {
            logger.error(
              { err, chatJid: msg.chatJid },
              'Error starting terminal',
            );
            const detail =
              err instanceof Error && err.message
                ? err.message.slice(0, 160)
                : 'unknown';
            ws.send(
              JSON.stringify({
                type: 'terminal_error',
                chatJid: msg.chatJid,
                error: `启动终端失败 (${detail})`,
              }),
            );
          }
        } else if (msg.type === 'terminal_input') {
          const inputValidation = TerminalInputSchema.safeParse(msg);
          if (!inputValidation.success) {
            ws.send(
              JSON.stringify({
                type: 'terminal_error',
                chatJid: msg.chatJid || '',
                error: '终端输入参数无效',
              }),
            );
            return;
          }
          const ownerJid = wsTerminals.get(ws);
          if (
            ownerJid !== inputValidation.data.chatJid ||
            terminalOwners.get(inputValidation.data.chatJid) !== ws
          ) {
            ws.send(
              JSON.stringify({
                type: 'terminal_error',
                chatJid: inputValidation.data.chatJid,
                error: '终端会话已失效',
              }),
            );
            return;
          }
          terminalManager.write(
            inputValidation.data.chatJid,
            inputValidation.data.data,
          );
        } else if (msg.type === 'terminal_resize') {
          const resizeValidation = TerminalResizeSchema.safeParse(msg);
          if (!resizeValidation.success) {
            ws.send(
              JSON.stringify({
                type: 'terminal_error',
                chatJid: msg.chatJid || '',
                error: '终端调整参数无效',
              }),
            );
            return;
          }
          const ownerJid = wsTerminals.get(ws);
          if (
            ownerJid !== resizeValidation.data.chatJid ||
            terminalOwners.get(resizeValidation.data.chatJid) !== ws
          ) {
            ws.send(
              JSON.stringify({
                type: 'terminal_error',
                chatJid: resizeValidation.data.chatJid,
                error: '终端会话已失效',
              }),
            );
            return;
          }
          const cols = normalizeTerminalSize(
            resizeValidation.data.cols,
            80,
            20,
            300,
          );
          const rows = normalizeTerminalSize(
            resizeValidation.data.rows,
            24,
            8,
            120,
          );
          terminalManager.resize(resizeValidation.data.chatJid, cols, rows);
        } else if (msg.type === 'terminal_stop') {
          const stopValidation = TerminalStopSchema.safeParse(msg);
          if (!stopValidation.success) {
            return;
          }
          const ownerJid = wsTerminals.get(ws);
          if (
            ownerJid !== stopValidation.data.chatJid ||
            terminalOwners.get(stopValidation.data.chatJid) !== ws
          ) {
            return;
          }
          terminalManager.stop(stopValidation.data.chatJid);
          releaseTerminalOwnership(ws, stopValidation.data.chatJid);
          ws.send(
            JSON.stringify({
              type: 'terminal_stopped',
              chatJid: stopValidation.data.chatJid,
              reason: '用户关闭终端',
            }),
          );
        }
      } catch (err) {
        logger.error({ err }, 'Error handling WebSocket message');
      }
    });

    ws.on('close', () => {
      logger.info('WebSocket client disconnected');
      wsClients.delete(ws);
      cleanupTerminalForWs();
    });

    ws.on('error', (err) => {
      logger.error({ err }, 'WebSocket error');
      wsClients.delete(ws);
      cleanupTerminalForWs();
    });
  });

  return wss;
}

// --- Broadcast Functions ---

/**
 * A client this far behind on reads is stalled (or on a dead link the
 * heartbeat has not caught yet); buffering every further stream frame for it
 * only grows server memory. It is dropped and resyncs from snapshots on
 * reconnect.
 */
export const MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024;

export function isWsClientBackedUp(client: {
  bufferedAmount: number;
}): boolean {
  return client.bufferedAmount > MAX_WS_BUFFERED_BYTES;
}

/** Drops a client only after it stays over the limit for 10s / 3 checks. */
const wsBackpressure = createBackpressureTracker();

/**
 * Read `resume=1`, `afterSeq` and `streamId` from `/ws?...`; null for a client
 * that does not ask to resume.
 */
function parseWsResumeRequest(params: URLSearchParams): WsResumeRequest | null {
  const rawSeq = params.get('afterSeq');
  if (params.get('resume') !== '1' && rawSeq === null) return null;
  return {
    // An unreadable cursor is still a cursor: -1 is before every frame and
    // belongs to no stream, so it is answered with a gap.
    afterSeq:
      rawSeq === null ? null : /^\d{1,15}$/.test(rawSeq) ? Number(rawSeq) : -1,
    streamId: params.get('streamId'),
  };
}

/** Release the resume streams nobody is connected to, and expired frames. */
export function sweepWsResumeBuffer(now: number = Date.now()): void {
  const connected = new Set<string>();
  for (const client of wsClients.values()) {
    if (client.resumable) connected.add(client.userId);
  }
  wsResumeBuffer.sweep(connected, now);
}

/** The delivery rule of a broadcast (see safeBroadcast) for one user. */
function receivesBroadcast(
  user: { id: string; role: UserRole },
  adminOnly: boolean,
  allowedUserIds: Set<string> | null | undefined,
): boolean {
  // Host-mode workspace events are admin-only, except for a guest whose
  // active grant on this workspace already put it in allowedUserIds.
  if (
    adminOnly &&
    user.role !== 'admin' &&
    !(user.role === 'guest' && allowedUserIds?.has(user.id))
  ) {
    return false;
  }
  // Group isolation: only the workspace owner can see this group's events.
  // allowedUserIds === null means ownership unresolvable → default-deny EVERYONE
  // (including admin). 故意这样：解析失败时宁可不广播也不要意外泄漏。
  return allowedUserIds === undefined || !!allowedUserIds?.has(user.id);
}

/**
 * Whether a buffered frame may be replayed to this user now: the rule of a
 * live broadcast, against today's role, ownership and guest grants. A frame
 * sent before a grant was withdrawn, a workspace changed hands or an admin was
 * demoted does not come back.
 */
function replayFilterFor(userId: string): (frame: BufferedWsFrame) => boolean {
  const role = getUserById(userId)?.role;
  const byScope = new Map<string, boolean>();
  return ({ adminOnly, scope }) => {
    if (!role) return false;
    const user = { id: userId, role };
    if (!scope) return receivesBroadcast(user, adminOnly, undefined);
    const key = `${scope.chatJid} ${!!scope.ownerOnly} ${adminOnly}`;
    let allowed = byScope.get(key);
    if (allowed === undefined) {
      allowed = receivesBroadcast(
        user,
        adminOnly || isHostGroupJid(stripVirtualJidSuffix(scope.chatJid)),
        getGroupAllowedUserIds(scope.chatJid, {
          includeGuests: !scope.ownerOnly,
        }),
      );
      byScope.set(key, allowed);
    }
    return allowed;
  };
}

/**
 * Broadcast to all connected WebSocket clients.
 * If adminOnly is true, only send to clients whose session belongs to an admin user.
 * If ownerUserId is provided, only send to that user and admins (for group isolation).
 */
/**
 * Broadcast a WebSocket message with access control filtering.
 *
 * @param msg - The message to broadcast
 * @param adminOnly - If true, only admin users receive the message
 * @param allowedUserIds - Group access filtering:
 *   - undefined: no user-level filtering (e.g. system-wide admin broadcasts)
 *   - null: ownership unresolvable → default-deny (drop for ALL recipients,
 *     including admin). 这是有意的硬拒绝，不区分角色，避免 ACL 解析失败时
 *     管理员意外看到本不该看的群组事件。注意先前文档说"only admin can see"
 *     与代码不一致，代码 default-deny 更安全所以保留代码、对齐注释。
 *   - Set<string>: only these workspace owners
 * @param scope - The workspace chat the message shows up in (null: none), from
 *   which a replay to a resuming client works out again who may see it
 */
function safeBroadcast(
  msg: WsMessageOut,
  adminOnly: boolean,
  allowedUserIds: Set<string> | null | undefined,
  scope: WsFrameScope | null,
): void {
  const data = JSON.stringify(msg);
  // Users with a resume stream get the frame numbered, connected or not; one
  // seq per user, however many sockets they have. Only a frame the user may
  // receive takes a seq: the client reads a skipped one as a gap.
  const numbered = new Map<string, string>();
  for (const userId of wsResumeBuffer.userIds()) {
    const role = getUserById(userId)?.role;
    if (
      role &&
      receivesBroadcast({ id: userId, role }, adminOnly, allowedUserIds)
    ) {
      numbered.set(
        userId,
        wsResumeBuffer.record(userId, msg, { adminOnly, scope }),
      );
    }
  }

  for (const [client, clientInfo] of wsClients) {
    if (client.readyState !== WebSocket.OPEN) {
      wsClients.delete(client);
      continue;
    }

    if (!clientInfo.sessionId) {
      wsClients.delete(client);
      try {
        client.close(1008, 'Unauthorized');
      } catch {
        /* ignore */
      }
      continue;
    }

    const session = getCachedSessionWithUser(clientInfo.sessionId);
    const expired = !!session && isSessionExpired(session.expires_at);
    const invalid = !session || expired || session.status !== 'active';
    if (invalid) {
      if (expired) {
        deleteUserSession(clientInfo.sessionId);
      }
      invalidateSessionCache(clientInfo.sessionId);
      wsClients.delete(client);
      try {
        client.close(1008, 'Unauthorized');
      } catch {
        /* ignore */
      }
      continue;
    }

    if (
      !receivesBroadcast(
        { id: session.user_id, role: session.role },
        adminOnly,
        allowedUserIds,
      )
    ) {
      continue;
    }

    if (wsBackpressure.observe(client, isWsClientBackedUp(client))) {
      wsClients.delete(client);
      try {
        client.terminate();
      } catch {
        /* ignore */
      }
      continue;
    }

    const frame = clientInfo.resumable ? numbered.get(session.user_id) : data;
    if (frame === undefined) continue;

    try {
      client.send(frame);
    } catch {
      wsClients.delete(client);
    }
  }
}

/**
 * Get the set of user IDs allowed to receive broadcasts for a group.
 * Admin is not automatically included; the account must own the workspace.
 *
 * Returns:
 * - Set<string>: the owner user ID
 * - null: ownership unresolvable → default-deny
 */
/** Check if a chatJid belongs to a host-mode group (for broadcast filtering) */
function isHostGroupJid(chatJid: string): boolean {
  const group = getRegisteredGroup(chatJid);
  return !!group && isHostExecutionGroup(group);
}

/**
 * Normalize chatJid for WebSocket broadcasts.
 *
 * A bound IM chat resolves to the workspace it is actually bound to. The
 * folder scan below is only a fallback for unbound chats: an IM row keeps the
 * `folder`/`created_by` of the channel account owner even after it is bound
 * elsewhere, so scanning by folder would label another workspace's events with
 * the account owner's home JID and surface them in the wrong client.
 */
function normalizeHomeJid(chatJid: string): string {
  if (chatJid.startsWith('web:')) return chatJid;
  const group = getRegisteredGroup(chatJid);
  if (!group) return chatJid;

  const attributionDeps = {
    getRegisteredGroup,
    getAgent,
    getJidsByFolder,
    getChannelMount,
  };
  const boundJid = resolveBoundWorkspaceJid(chatJid, attributionDeps);
  if (boundJid) return boundJid;
  if (hasBoundWorkspaceReference(chatJid, attributionDeps)) return chatJid;

  // Unbound IM chat: fall back to the web: JID sharing this folder (typically
  // the is_home group), which is where its messages are still attributed.
  const jids = getJidsByFolder(group.folder);
  for (const jid of jids) {
    if (jid.startsWith('web:')) {
      return jid;
    }
  }
  return chatJid;
}

/** Normalize the workspace part of a virtual conversation JID without losing
 * its #agent suffix. */
function normalizeRuntimeJid(chatJid: string): string {
  const markerIndex = chatJid.indexOf('#agent:');
  if (markerIndex < 0) return normalizeHomeJid(chatJid);
  const baseJid = chatJid.slice(0, markerIndex);
  return `${normalizeHomeJid(baseJid)}${chatJid.slice(markerIndex)}`;
}

/** What a frame about `chatJid` is about, for a resuming client (WsFrameScope). */
function frameScopeOf(chatJid: string): WsFrameScope {
  const shownIn = normalizeRuntimeJid(chatJid);
  return shownIn === chatJid
    ? { chatJid }
    : { chatJid: shownIn, sourceJid: chatJid };
}

/**
 * Send a chat's event to its owner and, as `guestMsg`, to the guests watching
 * it: the same message by default, a trimmed copy, or nothing (null) for
 * data REST also withholds from guests (token usage and cost, worktree
 * details).
 */
function broadcastToGroupAudience(
  aclJid: string,
  msg: WsMessageOut,
  adminOnly: boolean,
  guestMsg: WsMessageOut | null = msg,
): void {
  const audience = getGroupAudience(aclJid);
  // Unresolvable ownership: nobody, admins included.
  if (!audience) return;
  const { ownerId, guestIds } = audience;
  const scope = frameScopeOf(aclJid);
  if (guestMsg === msg) {
    safeBroadcast(msg, adminOnly, new Set([ownerId, ...guestIds]), scope);
    return;
  }
  safeBroadcast(msg, adminOnly, new Set([ownerId]), {
    ...scope,
    ownerOnly: true,
  });
  if (guestMsg && guestIds.length > 0) {
    safeBroadcast(guestMsg, adminOnly, new Set(guestIds), scope);
  }
}

export function broadcastToWebClients(chatJid: string, text: string): void {
  const timestamp = new Date().toISOString();
  const jid = normalizeHomeJid(chatJid);
  const allowedUserIds = getGroupAllowedUserIds(chatJid);
  safeBroadcast(
    { type: 'agent_reply', chatJid: jid, text, timestamp },
    isHostGroupJid(chatJid),
    allowedUserIds,
    frameScopeOf(chatJid),
  );
}

/**
 * Image attachments above this many base64 chars (~64KB decoded, the
 * thumbnail threshold) are replaced by thumbnails before broadcast.
 */
const BROADCAST_THUMBNAIL_MIN_ATTACHMENT_CHARS = 87_000;
const dispatchMessageBroadcast = createOrderedDispatcher((err, chatJid) => {
  logger.warn({ err, chatJid }, 'Failed to broadcast new message');
});

/**
 * Push a stored message to every client allowed to see the chat.
 *
 * Large images go out as the same 480px thumbnails REST history serves
 * (originals stay fetchable via `hasOriginal`): echoing a 3 MB photo as a
 * 4 MB frame to every open tab used to stall their stream events. Messages
 * of one chat stay in order even when a thumbnail has to be rendered first.
 */
export function broadcastNewMessage(
  chatJid: string,
  msg: NewMessage & { is_from_me?: boolean },
  agentId?: string,
  source?: string,
): void {
  // A row read back from the database names its images instead of holding them.
  const needsThumbnail =
    typeof msg.attachments === 'string' &&
    (msg.attachments.length > BROADCAST_THUMBNAIL_MIN_ATTACHMENT_CHARS ||
      msg.attachments.includes(STORED_IMAGE_MARKER));
  dispatchMessageBroadcast(
    chatJid,
    msg,
    (ready) => deliverNewMessage(chatJid, ready, agentId, source),
    needsThumbnail
      ? async (original) => {
          const attachments = await buildPresentedAttachments(
            original.id,
            original.attachments,
          ).catch(() => original.attachments);
          return attachments === original.attachments
            ? original
            : { ...original, attachments: attachments ?? undefined };
        }
      : undefined,
  );
}

function deliverNewMessage(
  chatJid: string,
  msg: NewMessage & { is_from_me?: boolean },
  agentId?: string,
  source?: string,
): void {
  // WS delivery must use the same durable host-assigned position as REST
  // pagination. Hydrate persisted rows centrally so billing, plugin and
  // system producers cannot accidentally omit the sequence. Ephemeral
  // messages have no matching row and retain the legacy optional field.
  const persistedCursor =
    msg.ingest_sequence === undefined
      ? getMessageCursor(msg.chat_jid, msg.id)
      : null;
  const sequencedMessage =
    persistedCursor?.sequence !== undefined
      ? { ...msg, ingest_sequence: persistedCursor.sequence }
      : msg;
  // For virtual JIDs like "web:xxx#agent:yyy", extract base JID and agentId
  let baseChatJid = chatJid;
  let effectiveAgentId = agentId;
  if (chatJid.includes('#agent:')) {
    const parts = chatJid.split('#agent:');
    baseChatJid = parts[0];
    if (!effectiveAgentId) effectiveAgentId = parts[1];
  }
  const jid = normalizeHomeJid(baseChatJid);
  const message = {
    ...sequencedMessage,
    is_from_me: sequencedMessage.is_from_me ?? false,
  };
  const wsMsg: WsMessageOut = {
    type: 'new_message',
    chatJid: jid,
    message,
    ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
    ...(source ? { source } : {}),
  };
  const guestMessage = messageForGuest(message);
  broadcastToGroupAudience(
    baseChatJid,
    wsMsg,
    isHostGroupJid(baseChatJid),
    guestMessage === message ? wsMsg : { ...wsMsg, message: guestMessage },
  );
}

/** Broadcast one committed message-row deletion by its full composite key. */
export function broadcastMessageDeleted(
  messageChatJid: string,
  messageId: string,
): void {
  const markerIndex = messageChatJid.indexOf('#agent:');
  const baseChatJid =
    markerIndex >= 0 ? messageChatJid.slice(0, markerIndex) : messageChatJid;
  const agentId =
    markerIndex >= 0
      ? messageChatJid.slice(markerIndex + '#agent:'.length)
      : undefined;
  const jid = normalizeHomeJid(baseChatJid);
  const allowedUserIds = getGroupAllowedUserIds(baseChatJid);
  const wsMsg: WsMessageOut = {
    type: 'message_deleted',
    chatJid: jid,
    messageChatJid,
    messageId,
    ...(agentId ? { agentId } : {}),
  };
  safeBroadcast(
    wsMsg,
    isHostGroupJid(jid),
    allowedUserIds,
    frameScopeOf(baseChatJid),
  );
}

/**
 * Announce that the trace of `turnId` is stored and hangs on `messageId`. The
 * message itself was broadcast earlier without `has_trace`.
 */
export function broadcastMessageTrace(
  messageChatJid: string,
  messageId: string,
  turnId: string,
): void {
  const markerIndex = messageChatJid.indexOf('#agent:');
  const baseChatJid =
    markerIndex >= 0 ? messageChatJid.slice(0, markerIndex) : messageChatJid;
  const agentId =
    markerIndex >= 0
      ? messageChatJid.slice(markerIndex + '#agent:'.length)
      : undefined;
  const jid = normalizeHomeJid(baseChatJid);
  const allowedUserIds = getGroupAllowedUserIds(baseChatJid);
  const wsMsg: WsMessageOut = {
    type: 'message_trace',
    chatJid: jid,
    messageChatJid,
    messageId,
    turnId,
    ...(agentId ? { agentId } : {}),
  };
  safeBroadcast(
    wsMsg,
    isHostGroupJid(jid),
    allowedUserIds,
    frameScopeOf(baseChatJid),
  );
}

export function broadcastFollowUpUpdate(
  chatJid: string,
  transition?: FollowUpTransition,
): void {
  // The queue's images are read from their files: not for nobody, which a
  // client that lost its socket and may resume is not.
  if (wsClients.size === 0 && !wsResumeBuffer.active) return;
  let baseChatJid = chatJid;
  let agentId: string | undefined;
  if (chatJid.includes('#agent:')) {
    const parts = chatJid.split('#agent:');
    baseChatJid = parts[0];
    agentId = parts[1];
  }
  const jid = normalizeHomeJid(baseChatJid);
  const allowedUserIds = getGroupAllowedUserIds(baseChatJid);
  const items = presentQueuedFollowUps(chatJid);
  const msg: WsMessageOut = {
    type: 'follow_up_update',
    chatJid: jid,
    items,
    ...(agentId ? { agentId } : {}),
    ...(transition ? { transition } : {}),
  };
  safeBroadcast(
    msg,
    isHostGroupJid(baseChatJid),
    allowedUserIds,
    frameScopeOf(baseChatJid),
  );
}

/** Tell clients a Session's usage-limit wait started (resumeAt) or ended. */
export function broadcastUsageLimitWait(
  laneJid: string,
  wait: { resumeAt: string; waitCount: number } | null,
): void {
  const [baseChatJid, agentId] = laneJid.split('#agent:');
  const msg: WsMessageOut = {
    type: 'usage_limit_wait',
    chatJid: normalizeHomeJid(baseChatJid),
    ...(agentId ? { agentId } : {}),
    resumeAt: wait?.resumeAt ?? null,
    ...(wait ? { waitCount: wait.waitCount } : {}),
  };
  safeBroadcast(
    msg,
    isHostGroupJid(baseChatJid),
    getGroupAllowedUserIds(baseChatJid),
    frameScopeOf(baseChatJid),
  );
}

export function broadcastTyping(chatJid: string, isTyping: boolean): void {
  const jid = normalizeHomeJid(chatJid);
  const allowedUserIds = getGroupAllowedUserIds(chatJid);
  safeBroadcast(
    { type: 'typing', chatJid: jid, isTyping },
    isHostGroupJid(chatJid),
    allowedUserIds,
    frameScopeOf(chatJid),
  );
}

// ─── Streaming Snapshot Accumulation ─────────────────────────────────
// Tracks current streaming state per group so WS reconnects can recover.

/** A running tool as the Web shows it (the Web's StreamingState.activeTools). */
interface SnapshotTool {
  toolName: string;
  toolUseId: string;
  startTime: number;
  elapsedSeconds?: number;
  parentToolUseId?: string | null;
  isNested?: boolean;
  skillName?: string;
  toolInputSummary?: string;
  /** Structured input some tools stream (AskUserQuestion's questions). */
  toolInput?: Record<string, unknown>;
}

// Generated timeline row IDs are distinct from task IDs. Keep the association
// local to the snapshot without adding a field to its JSON representation.
const snapshotSourceId = Symbol('snapshotSourceId');
const snapshotParentId = Symbol('snapshotParentId');
interface SnapshotTimelineEvent {
  [snapshotSourceId]?: string;
  [snapshotParentId]?: string;
  id: string;
  timestamp: number;
  text: string;
  kind:
    | 'tool'
    | 'skill'
    | 'hook'
    | 'status'
    | 'task'
    | 'memory'
    | 'debug'
    | 'permission';
}

interface StreamingSnapshotEntry {
  partialText: string;
  /** The main Agent's reasoning text, bounded to MAX_SNAPSHOT_THINKING. */
  thinking: ThinkingTextBuffer;
  /** Reasoning timing, kept the way the Web keeps it ("已思考 Xs"). */
  clock: ThinkingClock;
  activeTools: SnapshotTool[];
  recentEvents: SnapshotTimelineEvent[];
  traceEvents: TraceEventRecord[];
  taskStates: Record<
    string,
    {
      id: string;
      title: string;
      status: 'running' | 'completed' | 'error' | 'stopped' | 'backgrounded';
      subagentType?: string;
      taskType?: string;
      workflowName?: string;
      workflowRun?: StreamEvent['workflowRun'];
      usage?: StreamEvent['sdkTaskUsage'];
      latestSummary?: string;
      lastToolName?: string;
      thinkingTail: string;
      textTail: string;
      activeTools: SnapshotTool[];
      recentTools: SnapshotTimelineEvent[];
      updatedAt: number;
    }
  >;
  todos?: Array<{ id: string; content: string; status: string }>;
  systemStatus: string | null;
  /** Whether the agent is mid-thinking (no text emitted yet) — kept in the
   *  snapshot so a WS reconnect restores the "思考中" indicator instead of a
   *  blank pause. */
  isThinking?: boolean;
  /** Currently-running hook, if any — restored on reconnect so the hook spinner
   *  survives the reconnect instead of silently disappearing. */
  activeHook?: { hookName: string; hookEvent: string } | null;
  /** The progress statements the Agent sent in this turn, in order. */
  progress?: Array<{ at: number; text: string }>;
  turnId?: string;
  /** Exact GroupQueue attempt that owns this projection. */
  runId?: string;
  updatedAt: number;
}

const streamingSnapshots = new Map<string, StreamingSnapshotEntry>();
// Owner-only streaming snapshot that also retains private background task
// cards, subagent activity, and workflow plans across owner WS reconnects.
const ownerStreamingSnapshots = new Map<string, StreamingSnapshotEntry>();
/** Progress statements a snapshot keeps; the newest win. */
const MAX_SNAPSHOT_PROGRESS = 20;
/** Exact query attempt currently projected for each runtime JID. This is
 * deliberately separate from process lifecycle: a conversation process may
 * stay warm while no query is active. */
const activeLogicalRuns = new Map<
  string,
  { runId: string; startedAt: number }
>();
const streamRunFence = new RunStreamFence();
/** runner idle 后的墓碑标记：阻止迟到 stream 事件重建已清理的快照。
 * key 为完整 normalizedJid（主 jid 或 `web:folder#agent:id` 虚拟 jid），
 * 与 runner/快照同粒度；下一个 run 的 'running' 状态清除。 */
const snapshotTombstones = new Map<string, number>();
const MAX_SNAPSHOT_TOMBSTONES = 500;
/** Accumulates full (non-truncated) text per group for shutdown persistence & disk buffer. */
const streamingFullTexts = new Map<string, string>();
const streamingFullTextTurnIds = new Map<string, string>();
const MAX_SNAPSHOT_TEXT = 4000;
/** A reconnect resync carries the whole reply up to the client's own cap. */
const MAX_SNAPSHOT_RESYNC_TEXT = 200_000;

const SNAPSHOT_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
const SNAPSHOT_LIST_ITEM_PATTERN = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

/**
 * Where `text`'s top-level Markdown blocks start (blank lines outside code
 * fences and `$$` math, unless the next line continues the block). Mirrors
 * splitMarkdownBlocks in web/src/lib/markdown-blocks.ts.
 */
function markdownBlockStarts(text: string): number[] {
  const starts = [0];
  let offset = 0;
  let fence: { char: string; length: number } | null = null;
  let inMath = false;
  let lastContentLine = '';
  let pendingBlank = false;
  let hasContent = false;
  for (const line of text.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1;
    if (fence) {
      const close = SNAPSHOT_FENCE_PATTERN.exec(line);
      if (
        close &&
        close[1][0] === fence.char &&
        close[1].length >= fence.length &&
        line.trim() === close[1]
      ) {
        fence = null;
      }
      continue;
    }
    if (inMath) {
      if (line.trim() === '$$') inMath = false;
      continue;
    }
    if (line.trim() === '') {
      if (hasContent) pendingBlank = true;
      continue;
    }
    if (pendingBlank) {
      const continues =
        /^[ \t]/.test(line) ||
        (SNAPSHOT_LIST_ITEM_PATTERN.test(line) &&
          SNAPSHOT_LIST_ITEM_PATTERN.test(lastContentLine));
      if (!continues) starts.push(lineStart);
      pendingBlank = false;
    }
    hasContent = true;
    const open = SNAPSHOT_FENCE_PATTERN.exec(line);
    if (open) fence = { char: open[1][0], length: open[1].length };
    else if (line.trim() === '$$') inMath = true;
    if (!/^[ \t]/.test(line)) lastContentLine = line;
  }
  return starts;
}

/**
 * The text a reconnecting client restores. It used to be the last 4000 raw
 * characters, cut mid-word or mid-fence, and it replaced the longer text the
 * client already had. Send the whole streamed reply; past the client's cap,
 * cut at a block boundary with the client's `markdownTail` marker.
 */
function snapshotResyncText(
  jid: string,
  tail: string,
  turnId?: string,
): string {
  if (!tail) return '';
  const full = streamingFullTexts.get(jid);
  const fullTurnId = streamingFullTextTurnIds.get(jid);
  if (turnId && fullTurnId && fullTurnId !== turnId) {
    return capSnapshotText(tail);
  }
  return capSnapshotText(full && full.endsWith(tail) ? full : tail);
}

/** `text` up to `max` characters, cut at a block boundary (markdownTail). */
export function capSnapshotText(
  text: string,
  max: number = MAX_SNAPSHOT_RESYNC_TEXT,
): string {
  if (text.length <= max) return text;
  const minStart = text.length - max;
  const start = markdownBlockStarts(text).find((index) => index >= minStart);
  if (start !== undefined) return `…\n\n${text.slice(start)}`;
  // One block longer than the budget: keep its last lines, re-opening the
  // code fence the cut landed in so the tail doesn't render as prose.
  const cut = text.indexOf('\n', minStart);
  const tailStart = cut >= 0 ? cut + 1 : minStart;
  const opener = openFenceLineAt(text, tailStart);
  return `…\n\n${opener ? `${opener}\n` : ''}${text.slice(tailStart)}`;
}

/** The opening line of the code fence `index` lies inside, if any. */
function openFenceLineAt(text: string, index: number): string | null {
  let fence: { char: string; length: number; line: string } | null = null;
  let offset = 0;
  for (const line of text.split('\n')) {
    if (offset >= index) break;
    offset += line.length + 1;
    const marker = SNAPSHOT_FENCE_PATTERN.exec(line)?.[1];
    if (!marker) continue;
    if (!fence) {
      fence = { char: marker[0], length: marker.length, line };
    } else if (
      marker[0] === fence.char &&
      marker.length >= fence.length &&
      line.trim() === marker
    ) {
      fence = null;
    }
  }
  return fence?.line ?? null;
}
/** A reconnect restores this much of the run's reasoning (cut at a paragraph). */
const MAX_SNAPSHOT_THINKING = 32_000;
const MAX_SNAPSHOT_EVENTS = 20;
const MAX_SNAPSHOT_TRACE_EVENTS = 200;
const MAX_SNAPSHOT_TASK_TAIL = 4000;
/** Recent-tool rows kept per sub-agent task (the Web keeps the same). */
const MAX_SNAPSHOT_TASK_RECENT_TOOLS = 30;

/** Push a recent event entry and truncate to MAX_SNAPSHOT_EVENTS. */
function pushRecentEvent(
  snap: StreamingSnapshotEntry,
  event: SnapshotTimelineEvent,
): void {
  snap.recentEvents.push(event);
  if (snap.recentEvents.length > MAX_SNAPSHOT_EVENTS) {
    snap.recentEvents = snap.recentEvents.slice(-MAX_SNAPSHOT_EVENTS);
  }
}

function tailText(text: string, max: number): string {
  return text.length > max ? text.slice(-max) : text;
}

function snapshotTaskId(event: StreamEvent): string | null {
  return (
    event.parentToolUseId ||
    event.taskId ||
    (event.eventType.startsWith('task_') ? event.toolUseId || null : null)
  );
}

function pushTaskRecentTool(
  task: StreamingSnapshotEntry['taskStates'][string],
  kind: SnapshotTimelineEvent['kind'],
  toolUseId: string | undefined,
  text: string,
): void {
  task.recentTools = [
    ...task.recentTools,
    {
      [snapshotSourceId]: toolUseId,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      kind,
      text,
    },
  ].slice(-MAX_SNAPSHOT_TASK_RECENT_TOOLS);
}

function updateSnapshotTask(
  snap: StreamingSnapshotEntry,
  event: StreamEvent,
): void {
  const taskId = snapshotTaskId(event);
  if (!taskId) return;
  const task = snap.taskStates[taskId] || {
    id: taskId,
    title:
      event.taskDescription ||
      event.toolInputSummary ||
      event.summary ||
      'Task',
    status: 'running' as const,
    subagentType: event.subagentType,
    taskType: event.taskType,
    workflowName: event.workflowName,
    workflowRun: event.workflowRun,
    usage: event.sdkTaskUsage,
    thinkingTail: '',
    textTail: '',
    activeTools: [],
    recentTools: [],
    updatedAt: Date.now(),
  };
  task.updatedAt = Date.now();
  if (event.taskDescription && (!task.title || task.title === 'Task'))
    task.title = event.taskDescription;
  if (event.subagentType) task.subagentType = event.subagentType;
  if (event.taskType) task.taskType = event.taskType;
  if (event.workflowName) task.workflowName = event.workflowName;
  if (event.sdkTaskUsage) task.usage = event.sdkTaskUsage;
  if (event.workflowRun) {
    task.workflowRun = {
      ...(task.workflowRun ?? {}),
      ...event.workflowRun,
      phases:
        event.workflowRun.phases.length > 0
          ? event.workflowRun.phases
          : (task.workflowRun?.phases ?? []),
      agents:
        event.workflowRun.agents.length > 0
          ? event.workflowRun.agents
          : (task.workflowRun?.agents ?? []),
    };
  }
  if (event.eventType === 'text_delta') {
    task.textTail = tailText(
      task.textTail + (event.text || ''),
      MAX_SNAPSHOT_TASK_TAIL,
    );
  } else if (event.eventType === 'thinking_delta') {
    task.thinkingTail = tailText(
      task.thinkingTail + (event.text || ''),
      MAX_SNAPSHOT_TASK_TAIL,
    );
  } else if (event.eventType === 'task_progress') {
    task.latestSummary =
      event.summary ||
      event.taskSummary ||
      event.taskDescription ||
      task.latestSummary;
    task.lastToolName = event.lastToolName || task.lastToolName;
    task.status = 'running';
    if (task.workflowRun && event.sdkTaskUsage) {
      task.workflowRun = {
        ...task.workflowRun,
        status: 'running',
        totalTokens: event.sdkTaskUsage.totalTokens,
        totalToolCalls: event.sdkTaskUsage.toolUses,
        durationMs: event.sdkTaskUsage.durationMs,
      };
    }
  } else if (event.eventType === 'task_updated') {
    const patch = event.taskPatch;
    if (patch?.status === 'completed') task.status = 'completed';
    // A stop (the CLI's interrupt kills running sub-agents) is no failure.
    else if (patch?.status === 'killed' || patch?.status === 'stopped')
      task.status = 'stopped';
    else if (patch?.status === 'failed' || patch?.status === 'aborted')
      task.status = 'error';
    else if (patch?.is_backgrounded) task.status = 'backgrounded';
    task.latestSummary =
      event.summary || patch?.description || patch?.error || task.latestSummary;
  } else if (event.eventType === 'task_notification') {
    task.status =
      event.taskStatus === 'completed'
        ? 'completed'
        : event.taskStatus === 'stopped' || event.taskStatus === 'killed'
          ? 'stopped'
          : 'error';
    task.latestSummary =
      event.taskSummary || event.summary || task.latestSummary;
    if (task.workflowRun) {
      task.workflowRun = {
        ...task.workflowRun,
        status:
          task.status === 'completed'
            ? 'completed'
            : task.status === 'stopped'
              ? 'stopped'
              : 'failed',
        completedAt: task.workflowRun.completedAt ?? Date.now(),
      };
    }
  } else if (event.eventType === 'tool_use_start' && event.parentToolUseId) {
    const tool: SnapshotTool = {
      toolName: event.toolName || 'unknown',
      toolUseId: event.toolUseId || '',
      startTime: Date.now(),
      parentToolUseId: event.parentToolUseId,
      isNested: event.isNested,
      skillName: event.skillName,
      toolInputSummary: event.toolInputSummary,
      toolInput: event.toolInput,
    };
    task.activeTools = task.activeTools.some(
      (t) => t.toolUseId === tool.toolUseId && tool.toolUseId,
    )
      ? task.activeTools.map((t) =>
          t.toolUseId === tool.toolUseId ? { ...t, ...tool } : t,
        )
      : [...task.activeTools, tool];
    pushTaskRecentTool(
      task,
      event.skillName ? 'skill' : 'tool',
      event.toolUseId,
      `${event.skillName ? `技能 ${event.skillName}` : `工具 ${event.toolName || 'unknown'}`}${event.toolInputSummary ? ` (${event.toolInputSummary})` : ''}`,
    );
  } else if (event.eventType === 'tool_use_end' && event.parentToolUseId) {
    task.activeTools = task.activeTools.filter(
      (t) => t.toolUseId !== event.toolUseId,
    );
    pushTaskRecentTool(
      task,
      'tool',
      event.toolUseId,
      `✓ ${event.toolName || event.toolUseId || '工具'}`,
    );
  } else if (event.eventType === 'tool_progress' && event.parentToolUseId) {
    task.activeTools = task.activeTools.map((t) =>
      t.toolUseId === event.toolUseId
        ? {
            ...t,
            elapsedSeconds: event.elapsedSeconds,
            toolInputSummary: event.toolInputSummary || t.toolInputSummary,
          }
        : t,
    );
  }
  snap.taskStates[taskId] = task;
}

type StreamSnapshotMessage = Extract<WsMessageOut, { type: 'stream_snapshot' }>;

/**
 * What a client that (re)connects mid-run needs to rebuild the run's card: the
 * stream_snapshot body of one runtime JID, or null when there is nothing to
 * restore (no exact run owns it, or nothing visible happened yet). The
 * reasoning text, timings, running tools, sub-agent states and trace come from
 * the same reducers that feed the live events.
 */
export function buildStreamSnapshot(
  jid: string,
  options?: { audience?: 'owner' | 'guest' },
): { runId: string; snapshot: StreamSnapshotMessage['snapshot'] } | null {
  const snap =
    options?.audience === 'owner'
      ? ownerStreamingSnapshots.get(jid)
      : streamingSnapshots.get(jid);
  if (
    !snap?.runId ||
    (!snap.partialText &&
      !snap.thinking.text &&
      !snap.clock.sawThinking &&
      snap.activeTools.length === 0 &&
      snap.recentEvents.length === 0 &&
      snap.traceEvents.length === 0 &&
      !snap.progress?.length &&
      Object.keys(snap.taskStates).length === 0)
  ) {
    return null;
  }
  return {
    runId: snap.runId,
    snapshot: {
      partialText: snapshotResyncText(jid, snap.partialText, snap.turnId),
      thinkingText: snap.thinking.text,
      activeTools: snap.activeTools,
      recentEvents: snap.recentEvents,
      traceEvents: snap.traceEvents,
      taskStates: snap.taskStates,
      todos: snap.todos,
      systemStatus: snap.systemStatus,
      isThinking: snap.isThinking,
      thinkingStartedAt: snap.clock.startedAt,
      thinkingDurationMs: snap.clock.durationMs || undefined,
      phaseStartedAt: snap.clock.phaseStartedAt,
      awaitingModel: snap.clock.awaitingModel || undefined,
      activeHook: snap.activeHook,
      turnId: snap.turnId,
      ...(snap.progress?.length ? { progress: snap.progress } : {}),
    },
  };
}

/**
 * What a running session is doing right now, read from its stream snapshot for
 * the session inspection tools: the tools in flight, the sub-agents still
 * running, whether it is compacting, and its latest progress statement. Names
 * and short summaries only; no reasoning or reply text. Null when no run owns
 * a snapshot for this runtime JID.
 */
export function getSessionLiveActivity(
  jid: string,
  options?: { audience?: 'owner' | 'guest' },
): SessionLiveActivity | null {
  const snap =
    options?.audience === 'owner'
      ? ownerStreamingSnapshots.get(jid)
      : streamingSnapshots.get(jid);
  if (!snap?.runId) return null;
  const tail = snap.progress?.at(-1);
  return {
    activeTools: snap.activeTools
      .filter((tool) => !tool.isNested)
      .map((tool) => ({
        name: tool.toolName,
        elapsedSeconds: tool.elapsedSeconds ?? null,
        summary: tool.toolInputSummary ?? null,
      })),
    activeSubagents: Object.values(snap.taskStates)
      .filter(
        (task) => task.status === 'running' || task.status === 'backgrounded',
      )
      .map((task) => ({
        title: task.title,
        status: task.status,
        type: task.subagentType ?? task.taskType ?? null,
      })),
    compacting: snap.systemStatus === 'compacting',
    latestProgress: tail ? { at: tail.at, text: tail.text } : null,
    updatedAt: snap.updatedAt,
  };
}

function updateStreamingSnapshot(
  normalizedJid: string,
  event: StreamEvent,
  runId?: string,
  target: Map<string, StreamingSnapshotEntry> = streamingSnapshots,
): void {
  // Context audits are operator diagnostics. They must not enter user-facing
  // WebSocket snapshots, even if this helper is called outside the broadcaster.
  // Live usage totals are owner-only and superseded within seconds; a
  // snapshot is replayed to every viewer, so they stay out of it.
  if (event.eventType === 'context_audit') return;
  if (event.eventType === 'usage_progress') return;

  // turn 干净结束（silent-success）：删除快照而非累积，避免 WS 重连恢复到
  // 「生成中」僵尸快照。前端收到同一 idle 事件后清 waiting/streaming。
  if (event.eventType === 'status' && event.statusText === 'idle') {
    // Legacy stream events do not carry GroupQueue's exact queryId. If another
    // query is already active for this JID, this may be a late idle from the
    // previous attempt and must not clear the new snapshot. The exact
    // run_finished event owns cleanup for the active attempt.
    if (activeLogicalRuns.has(normalizedJid)) return;
    target.delete(normalizedJid);
    if (target === streamingSnapshots) {
      streamingFullTexts.delete(normalizedJid);
      streamingFullTextTurnIds.delete(normalizedJid);
    }
    return;
  }

  // 终态守卫：runner 已 idle（run 结束）后 outputChain 的迟到事件不得重建
  // 快照——重建出的「生成中」快照永远等不到清理，WS 重连/刷新会恢复出僵尸
  // 转圈。下一个 run 启动时 runner_state 'running' 会清掉 tombstone。
  // Web 客户端侧有对称的迟到守卫（chat.ts），此处补齐服务端快照的一侧。
  //
  // 键必须用完整 normalizedJid（含 #agent: 后缀），与 runner/快照同粒度：
  // 主 runner idle 只 tombstone `web:folder`，不会误杀并发 sub-agent /
  // 会话（虚拟 jid）的快照；agent runner idle tombstone 自己的
  // `web:folder#agent:id`，其迟到事件才能被自己的 tombstone 拦住。
  if (snapshotTombstones.has(normalizedJid)) return;

  let snap = target.get(normalizedJid);

  // Reset on new turn
  if (snap?.turnId && event.turnId && snap.turnId !== event.turnId) {
    snap = undefined;
    streamingFullTexts.delete(normalizedJid);
    streamingFullTextTurnIds.delete(normalizedJid);
  }

  if (!snap) {
    snap = {
      partialText: '',
      thinking: new ThinkingTextBuffer((text) =>
        capTailAtParagraph(text, MAX_SNAPSHOT_THINKING),
      ),
      // A burst that arrives whole after silent reasoning started at the
      // model request, or at the run's start for the first one.
      clock: new ThinkingClock(activeLogicalRuns.get(normalizedJid)?.startedAt),
      activeTools: [],
      recentEvents: [],
      traceEvents: [],
      taskStates: {},
      systemStatus: null,
      turnId: event.turnId,
      runId,
      updatedAt: Date.now(),
    };
  }

  snap.updatedAt = Date.now();
  if (event.turnId) snap.turnId = event.turnId;
  if (runId) snap.runId = runId;
  snap.traceEvents = appendTraceEvent(
    snap.traceEvents,
    event,
    MAX_SNAPSHOT_TRACE_EVENTS,
  );
  updateSnapshotTask(snap, event);
  // Reasoning text and timing follow the main Agent's stream; real answer
  // text or a tool call ends the current thinking burst.
  snap.thinking.observe(event);
  snap.clock.observe(event);
  snap.isThinking = snap.clock.isThinking;

  switch (event.eventType) {
    case 'commentary':
      // Only the host writes a progress statement, and only what the Web was
      // sent reaches here: a joining tab gets it back at every level.
      if (event.progress && event.text) {
        snap.progress = [
          ...(snap.progress ?? []),
          { at: Date.now(), text: event.text.slice(0, MAX_SNAPSHOT_TEXT) },
        ].slice(-MAX_SNAPSHOT_PROGRESS);
      }
      break;

    case 'text_delta':
      if (event.text && !event.parentToolUseId) {
        snap.partialText += event.text;
        if (snap.partialText.length > MAX_SNAPSHOT_TEXT) {
          snap.partialText = snap.partialText.slice(-MAX_SNAPSHOT_TEXT);
        }
        // Accumulate full (non-truncated) text for shutdown persistence
        if (target === streamingSnapshots) {
          streamingFullTexts.set(
            normalizedJid,
            (streamingFullTexts.get(normalizedJid) || '') + event.text,
          );
          if (event.turnId) {
            streamingFullTextTurnIds.set(normalizedJid, event.turnId);
          }
        }
      }
      break;

    case 'tool_use_start':
      if (event.toolUseId && event.toolName) {
        const tool: SnapshotTool = {
          toolName: event.toolName,
          toolUseId: event.toolUseId,
          startTime: Date.now(),
          parentToolUseId: event.parentToolUseId,
          isNested: event.isNested,
          skillName: event.skillName,
          toolInputSummary: event.toolInputSummary,
        };
        snap.activeTools = snap.activeTools.some(
          (t) => t.toolUseId === tool.toolUseId,
        )
          ? snap.activeTools.map((t) =>
              t.toolUseId === tool.toolUseId ? { ...t, ...tool } : t,
            )
          : [...snap.activeTools, tool];
        pushRecentEvent(snap, {
          ...(event.parentToolUseId
            ? { [snapshotParentId]: event.parentToolUseId }
            : {}),
          id: event.toolUseId,
          timestamp: Date.now(),
          text: event.skillName || event.toolName,
          kind: event.skillName ? 'skill' : 'tool',
        });
      }
      break;

    case 'tool_use_end':
      if (event.toolUseId) {
        snap.activeTools = snap.activeTools.filter(
          (t) => t.toolUseId !== event.toolUseId,
        );
      }
      break;

    case 'tool_progress':
      if (event.toolUseId) {
        const tool = snap.activeTools.find(
          (t) => t.toolUseId === event.toolUseId,
        );
        if (tool) {
          tool.elapsedSeconds = event.elapsedSeconds ?? tool.elapsedSeconds;
          if (event.skillName) tool.skillName = event.skillName;
          if (event.toolInput) tool.toolInput = event.toolInput;
          if (event.toolInputSummary)
            tool.toolInputSummary = event.toolInputSummary;
        } else {
          // Progress for a tool whose start predates this snapshot.
          snap.activeTools.push({
            toolName: event.toolName || 'unknown',
            toolUseId: event.toolUseId,
            startTime: Date.now(),
            elapsedSeconds: event.elapsedSeconds,
            parentToolUseId: event.parentToolUseId,
            isNested: event.isNested,
            skillName: event.skillName,
            toolInputSummary: event.toolInputSummary,
            toolInput: event.toolInput,
          });
        }
      }
      break;

    case 'task_start':
      pushRecentEvent(snap, {
        [snapshotSourceId]: event.taskId,
        ...(event.parentToolUseId
          ? { [snapshotParentId]: event.parentToolUseId }
          : {}),
        id: event.toolUseId || event.taskId || `task-${Date.now()}`,
        timestamp: Date.now(),
        text: `Task 启动: ${event.taskDescription || event.toolInputSummary || 'Task'}`,
        kind: 'task',
      });
      break;

    case 'task_progress':
      pushRecentEvent(snap, {
        [snapshotSourceId]: event.taskId || event.toolUseId,
        ...(event.parentToolUseId
          ? { [snapshotParentId]: event.parentToolUseId }
          : {}),
        id: `task-progress-${Date.now()}`,
        timestamp: Date.now(),
        text: `${event.lastToolName ? `Task 进度 [${event.lastToolName}]` : 'Task 进度'}: ${event.summary || event.taskDescription || ''}`,
        kind: 'task',
      });
      break;

    case 'task_notification':
      pushRecentEvent(snap, {
        [snapshotSourceId]: event.taskId || event.toolUseId,
        ...(event.parentToolUseId
          ? { [snapshotParentId]: event.parentToolUseId }
          : {}),
        id: `task-done-${event.taskId || Date.now()}`,
        timestamp: Date.now(),
        text: `Task ${event.taskStatus === 'completed' ? '完成' : '结束'}: ${event.taskSummary || event.summary || ''}`,
        kind: 'task',
      });
      break;

    case 'status':
      snap.systemStatus = event.statusText || null;
      if (event.statusText && !isInternalLifecycleStatus(event.statusText)) {
        pushRecentEvent(snap, {
          id: `status-${Date.now()}`,
          timestamp: Date.now(),
          text: event.statusText,
          kind: 'status',
        });
      }
      break;

    case 'hook_started':
      snap.activeHook = {
        hookName: event.hookName || '',
        hookEvent: event.hookEvent || '',
      };
      if (event.hookName) {
        pushRecentEvent(snap, {
          id: `hook-${Date.now()}`,
          timestamp: Date.now(),
          text: `${event.hookName} (${event.hookEvent || ''})`,
          kind: 'hook',
        });
      }
      break;

    case 'hook_progress':
      snap.activeHook = {
        hookName: event.hookName || '',
        hookEvent: event.hookEvent || '',
      };
      break;

    case 'hook_response':
      snap.activeHook = null;
      break;

    case 'memory_recall':
    case 'compact_boundary':
      pushRecentEvent(snap, {
        id: `${event.eventType}-${Date.now()}`,
        timestamp: Date.now(),
        text: event.summary || event.title || event.eventType,
        kind: 'memory',
      });
      break;

    case 'todo_update':
      if (event.todos) {
        snap.todos = event.todos.map((t) => ({
          id: t.id,
          content: t.content,
          status: t.status,
        }));
      }
      break;
  }

  target.set(normalizedJid, snap);
}

const STREAMING_STATE_SWEEP_MS = 10 * 60 * 1000;
let streamingStateSweepTimer: ReturnType<typeof setInterval> | null = null;

/**
 * The reconnect-time staleness check only removed the snapshot and only ran
 * when a client connected, so the full-text accumulator of a run that ended
 * without a terminal event stayed resident (rewritten to the disk buffer
 * every 5s and replayed as an interrupt partial after a restart).
 */
export function sweepStaleStreamingState(now: number = Date.now()): number {
  const sweptShared = sweepStaleStreamingEntries(
    streamingSnapshots,
    streamingFullTexts,
    activeLogicalRuns,
    now,
  );
  for (const key of streamingFullTextTurnIds.keys()) {
    if (!streamingFullTexts.has(key)) streamingFullTextTurnIds.delete(key);
  }
  const sweptOwner = sweepStaleStreamingEntries(
    ownerStreamingSnapshots,
    new Map(),
    activeLogicalRuns,
    now,
  );
  return Math.max(sweptShared, sweptOwner);
}

export function clearStreamingSnapshot(chatJid: string): void {
  const jid = normalizeHomeJid(chatJid);
  streamingSnapshots.delete(jid);
  ownerStreamingSnapshots.delete(jid);
  streamingFullTexts.delete(jid);
  streamingFullTextTurnIds.delete(jid);
}

/**
 * Return all active streaming texts with non-empty content.
 * Uses the full (non-truncated) text accumulator for shutdown persistence & disk buffer.
 */
export function getActiveStreamingTexts(): Map<string, string> {
  const result = new Map<string, string>();
  for (const [jid, fullText] of streamingFullTexts) {
    const text = fullText.trim();
    if (text) {
      result.set(jid, text);
    }
  }
  return result;
}

function observeStreamRun(snapshotJid: string, event: StreamEvent) {
  return event.queryRunId
    ? streamRunFence.observeExact(snapshotJid, event.queryRunId, event.turnId)
    : streamRunFence.observe(snapshotJid, event.turnId);
}

interface PrunedGuestStreamItems {
  tools: Array<{ toolUseId: string; parentToolUseId?: string | null }>;
  taskIds: string[];
}

function prunePrivateIdsFromStreamingSnapshot(
  snapshotJid: string,
  ids: ReadonlyArray<string | null | undefined>,
): PrunedGuestStreamItems {
  const snap = streamingSnapshots.get(snapshotJid);
  if (!snap) return { tools: [], taskIds: [] };
  const matches = (id: string | null | undefined) => !!id && ids.includes(id);
  const keepTool = (tool: SnapshotTool) =>
    !matches(tool.toolUseId) && !matches(tool.parentToolUseId);
  const keepRow = (row: SnapshotTimelineEvent) =>
    !matches(row.id) &&
    !matches(row[snapshotSourceId]) &&
    !matches(row[snapshotParentId]);
  const seenTools = new Set<string>();
  const closedTools: PrunedGuestStreamItems['tools'] = [];
  const collectTool = (tool: SnapshotTool) => {
    if (!tool.toolUseId) return;
    const key = `${tool.parentToolUseId ?? ''}\0${tool.toolUseId}`;
    if (seenTools.has(key)) return;
    seenTools.add(key);
    closedTools.push({
      toolUseId: tool.toolUseId,
      ...(tool.parentToolUseId
        ? { parentToolUseId: tool.parentToolUseId }
        : {}),
    });
  };
  for (const tool of snap.activeTools) {
    if (!keepTool(tool)) collectTool(tool);
  }
  snap.activeTools = snap.activeTools.filter(keepTool);
  snap.recentEvents = snap.recentEvents.filter(keepRow);
  snap.traceEvents = snap.traceEvents.filter(
    (row) =>
      !matches(row.toolUseId) &&
      !matches(row.taskId) &&
      !matches(row.parentToolUseId),
  );
  const closedTaskIds: string[] = [];
  for (const [id, task] of Object.entries(snap.taskStates)) {
    if (matches(id)) {
      for (const tool of task.activeTools) collectTool(tool);
      if (task.status === 'running' || task.status === 'backgrounded') {
        closedTaskIds.push(id);
      }
      delete snap.taskStates[id];
    } else {
      for (const tool of task.activeTools) {
        if (!keepTool(tool)) collectTool(tool);
      }
      task.activeTools = task.activeTools.filter(keepTool);
      task.recentTools = task.recentTools.filter(keepRow);
    }
  }
  return { tools: closedTools, taskIds: closedTaskIds };
}

function broadcastGuestOnlyStreamEvent(
  chatJid: string,
  jid: string,
  agentId: string | undefined,
  runId: string | undefined,
  event: StreamEvent,
): void {
  const audience = getGroupAudience(chatJid);
  if (!audience || audience.guestIds.length === 0) return;
  const msg: WsMessageOut = agentId
    ? { type: 'stream_event', chatJid: jid, event, agentId, runId }
    : { type: 'stream_event', chatJid: jid, event, runId };
  safeBroadcast(
    msg,
    isHostGroupJid(chatJid),
    new Set(audience.guestIds),
    frameScopeOf(chatJid),
  );
}

function recordFencedBackgroundEvent(
  chatJid: string,
  jid: string,
  agentId: string,
  snapshotJid: string,
  event: StreamEvent,
  accepted: boolean,
  runId: string | undefined,
): void {
  if (!accepted) {
    // A detached task may continue reporting outputFile/progress, subagent
    // deltas/tools, or finish after the query that launched it. Admit updates
    // matching the task's originating queryRunId into the background registry
    // without restoring the expired query's stream snapshot.
    const isSubagentDelta =
      Boolean(event.parentToolUseId) &&
      (event.eventType === 'text_delta' ||
        event.eventType === 'thinking_delta' ||
        event.eventType === 'tool_use_start' ||
        event.eventType === 'tool_use_end' ||
        event.eventType === 'tool_progress');
    const id = isSubagentDelta
      ? event.parentToolUseId
      : event.taskId || event.toolUseId;
    const allowedDetachedUpdate =
      isSubagentDelta ||
      event.eventType === 'task_notification' ||
      event.eventType === 'task_updated' ||
      event.eventType === 'task_progress';
    const isSdkBindingInvalidation =
      event.eventType === 'task_updated' &&
      !event.taskId &&
      !event.toolUseId &&
      Boolean(event.sdkTaskId) &&
      event.isBackground === false &&
      event.isPrivateBackground === true;
    if (isSdkBindingInvalidation) {
      if (
        !matchesSessionBackgroundSdkTaskRun(
          snapshotJid,
          event.sdkTaskId!,
          event.queryRunId,
        )
      )
        return;
    } else if (
      !allowedDetachedUpdate ||
      !id ||
      !matchesSessionBackgroundTaskRun(snapshotJid, id, event.queryRunId)
    ) {
      return;
    }
  }
  // An already private ID cannot re-enter the snapshot. Avoid filtering
  // the whole timeline for every token of a running background agent.
  // Only own IDs (toolUseId/taskId) can become private on this event; never
  // include parentToolUseId (e.g. a foreground Skill launching a private child).
  const ownIds = [event.toolUseId, event.taskId];
  const mayHaveSharedRows =
    accepted &&
    streamingSnapshots.has(snapshotJid) &&
    ownIds.some((id) => id && !isSessionPrivateBackgroundTask(snapshotJid, id));
  // Resolve execution mode only on task lifecycle events that can establish a
  // task row, avoiding synchronous SQLite lookups on hot text/thinking deltas.
  const executionMode = isTaskLifecycleEvent(event)
    ? getRegisteredGroup(jid)?.executionMode === 'host'
      ? 'host'
      : 'container'
    : undefined;
  const update = recordBackgroundTaskEvent(
    snapshotJid,
    event,
    Date.now(),
    executionMode ? { executionMode } : undefined,
  );
  if (mayHaveSharedRows && isPrivateBackgroundStreamEvent(snapshotJid, event)) {
    const isTerminalPatch =
      event.eventType === 'task_updated' &&
      typeof event.taskPatch?.status === 'string' &&
      (event.taskPatch.status === 'completed' ||
        event.taskPatch.status === 'failed' ||
        event.taskPatch.status === 'stopped' ||
        event.taskPatch.status === 'killed' ||
        event.taskPatch.status === 'cancelled' ||
        event.taskPatch.status === 'aborted');
    const privateIds = ownIds.filter(
      (id): id is string =>
        !!id &&
        (isSessionPrivateBackgroundTask(snapshotJid, id) ||
          event.eventType === 'tool_use_end' ||
          isTerminalPatch ||
          (event.eventType === 'task_notification' &&
            event.isSynthetic === true)),
    );
    if (privateIds.length > 0) {
      const pruned = prunePrivateIdsFromStreamingSnapshot(
        snapshotJid,
        privateIds,
      );
      for (const tool of pruned.tools) {
        broadcastGuestOnlyStreamEvent(chatJid, jid, agentId, runId, {
          eventType: 'tool_use_end',
          toolUseId: tool.toolUseId,
          ...(tool.parentToolUseId
            ? { parentToolUseId: tool.parentToolUseId }
            : {}),
        });
      }
      for (const taskId of pruned.taskIds) {
        broadcastGuestOnlyStreamEvent(chatJid, jid, agentId, runId, {
          eventType: 'task_notification',
          agentScope: 'task',
          taskId,
          toolUseId: taskId,
          taskStatus: 'completed',
          displayLevel: 'primary',
        });
      }
    }
  }
  if (update.changed)
    broadcastBackgroundTasksUpdate(jid, agentId, update.tasks);
}

/** Capture the raw runner frame before process visibility can drop or redact it. */
export function observeSessionBackgroundTaskStreamEvent(
  chatJid: string,
  event: StreamEvent,
  agentId?: string,
): void {
  if (!agentId) return;
  const jid = normalizeHomeJid(chatJid);
  const snapshotJid = `${jid}#agent:${agentId}`;
  const decision = observeStreamRun(snapshotJid, event);
  recordFencedBackgroundEvent(
    chatJid,
    jid,
    agentId,
    snapshotJid,
    event,
    decision.accepted,
    decision.runId,
  );
}

export function broadcastStreamEvent(
  chatJid: string,
  event: StreamEvent,
  agentId?: string,
  options: { backgroundObserved?: boolean } = {},
): void {
  // Keep runtime context audits on the server side. Sending them over the
  // user WebSocket exposes paths, prompt wiring, and framework terminology.
  if (event.eventType === 'context_audit') {
    if (event.contextAudit) {
      recordRunContextSnapshot({
        chatJid,
        agentId,
        turnId: event.turnId,
        sessionId: event.sessionId,
        audit: event.contextAudit,
      });
    }
    if (event.contextAudit?.warnings?.length) {
      logger.warn(
        { chatJid, warnings: event.contextAudit.warnings },
        'Agent context audit warning',
      );
    }
    return;
  }
  // Keep host-only fields (taskResult, outputFile, sdkTaskId) for the
  // server-side background task registry, and strip them before stream events
  // reach the Web.
  const rawEventForBackground = event;
  const isTaskEvent = isTaskLifecycleEvent(event);
  const suppressNestedTaskNotice =
    event.eventType === 'task_notification' &&
    event.isNested === true &&
    event.isBackground === true;
  const stripPatchOutputFile = Boolean(
    event.taskPatch &&
    typeof event.taskPatch === 'object' &&
    'output_file' in event.taskPatch,
  );
  if (
    event.taskResult !== undefined ||
    event.taskResultTotalBytes !== undefined ||
    event.taskResultTruncated !== undefined ||
    event.outputFile !== undefined ||
    event.sdkTaskId !== undefined ||
    event.isPrivateBackground !== undefined ||
    stripPatchOutputFile ||
    (isTaskEvent && event.toolInput !== undefined) ||
    suppressNestedTaskNotice
  ) {
    event = { ...event };
    delete event.taskResult;
    delete event.taskResultTotalBytes;
    delete event.taskResultTruncated;
    delete event.outputFile;
    delete event.sdkTaskId;
    delete event.isPrivateBackground;
    if (stripPatchOutputFile && event.taskPatch) {
      const { output_file: _patchFile, ...cleanPatch } =
        event.taskPatch as Record<string, unknown>;
      event.taskPatch = cleanPatch as StreamEvent['taskPatch'];
    }
    if (isTaskEvent) delete event.toolInput;
    if (suppressNestedTaskNotice) event.isBackground = false;
  }

  const jid = normalizeHomeJid(chatJid);
  // Agent streams use virtual JID format (jid#agent:agentId) as the exact
  // query-lifecycle key. turnId ownership survives an A→B replacement so a
  // delayed callback from A cannot be relabelled as B.
  const snapshotJid = agentId ? `${jid}#agent:${agentId}` : jid;
  const decision = observeStreamRun(snapshotJid, event);
  if (agentId && !options.backgroundObserved) {
    recordFencedBackgroundEvent(
      chatJid,
      jid,
      agentId,
      snapshotJid,
      rawEventForBackground,
      decision.accepted,
      decision.runId,
    );
  }
  // Host-only SDK binding invalidation frame (no public taskId/toolUseId):
  // already applied by recordFencedBackgroundEvent above, never broadcast.
  if (
    rawEventForBackground.eventType === 'task_updated' &&
    !rawEventForBackground.taskId &&
    !rawEventForBackground.toolUseId &&
    rawEventForBackground.isBackground === false &&
    rawEventForBackground.isPrivateBackground === true
  ) {
    return;
  }
  if (!decision.accepted) {
    logger.debug(
      {
        chatJid: snapshotJid,
        turnId: event.turnId,
        runId: decision.runId,
      },
      'Discarding stream event from superseded query attempt',
    );
    return;
  }
  const msg: WsMessageOut = agentId
    ? {
        type: 'stream_event',
        chatJid: jid,
        event,
        agentId,
        runId: decision.runId,
      }
    : {
        type: 'stream_event',
        chatJid: jid,
        event,
        runId: decision.runId,
      };
  const background = isPrivateBackgroundStreamEvent(
    snapshotJid,
    rawEventForBackground,
  );
  const ownerOnly =
    background ||
    event.eventType === 'usage' ||
    event.eventType === 'usage_progress';
  broadcastToGroupAudience(
    chatJid,
    msg,
    isHostGroupJid(chatJid),
    ownerOnly ? null : msg,
  );

  // Owner snapshot retains all frames (including private background tasks) for
  // owner reconnects; shared snapshot keeps only guest-visible frames.
  updateStreamingSnapshot(
    snapshotJid,
    event,
    decision.runId,
    ownerStreamingSnapshots,
  );
  if (!background) {
    updateStreamingSnapshot(snapshotJid, event, decision.runId);
  } else if (event.turnId) {
    const sharedSnap = streamingSnapshots.get(snapshotJid);
    if (sharedSnap?.turnId && sharedSnap.turnId !== event.turnId) {
      streamingSnapshots.delete(snapshotJid);
      streamingFullTexts.delete(snapshotJid);
      streamingFullTextTurnIds.delete(snapshotJid);
    }
  }
}

export function broadcastGroupCreated(
  jid: string,
  folder: string,
  name: string,
  userId?: string,
): void {
  const allowedUserIds = userId ? new Set([userId]) : undefined;
  safeBroadcast(
    { type: 'group_created', jid, folder, name },
    false,
    allowedUserIds,
    { chatJid: jid },
  );
}

export function broadcastBillingUpdate(
  userId: string,
  usage: import('./types.js').BillingAccessResult,
): void {
  const msg: WsMessageOut = {
    type: 'billing_update',
    userId,
    usage,
  };
  // Send only to the specific user
  const allowedUserIds = new Set([userId]);
  safeBroadcast(msg, false, allowedUserIds, null);
}

/**
 * Automation changes go to the owner's clients and to guests granted the
 * workspace, the latter without pre-run check output (as over REST).
 */
export function broadcastAutomationEvent(event: AutomationWsEvent): void {
  safeBroadcast(event, false, new Set([event.ownerId]), {
    chatJid: event.workspaceJid,
    ownerOnly: true,
  });
  if (getRegisteredGroup(event.workspaceJid)?.created_by !== event.ownerId) {
    return;
  }
  const guests = listViewingGuestIds(event.workspaceJid, event.ownerId);
  if (guests.length === 0) return;
  const guestEvent: AutomationWsEvent =
    event.type === 'automation_run_updated'
      ? { ...event, run: redactAutomationRunForGuest(event.run) }
      : event;
  safeBroadcast(guestEvent, false, new Set(guests), {
    chatJid: event.workspaceJid,
  });
}

/**
 * A work item changed. Only the workspace owner sees team mode; guests get
 * nothing (their allowlist does not include the work item routes either).
 */
export function broadcastWorkItemEvent(event: WorkItemWsEvent): void {
  const ownerId = getRegisteredGroup(event.workspaceJid)?.created_by;
  if (!ownerId) return;
  safeBroadcast(event, false, new Set([ownerId]), {
    chatJid: event.workspaceJid,
    ownerOnly: true,
  });
}

export function broadcastWhatsAppStatus(
  userId: string,
  accountId: string,
  state: {
    status: 'connecting' | 'qr' | 'connected' | 'disconnected' | 'logged_out';
    qr?: string;
    qrDataUrl?: string;
    error?: string;
    meJid?: string;
    meName?: string;
  },
): void {
  const msg: WsMessageOut = {
    type: 'whatsapp_status',
    userId,
    accountId,
    ...state,
  };
  const allowedUserIds = new Set([userId]);
  safeBroadcast(msg, false, allowedUserIds, null);
}

export function broadcastChannelAccountStatus(
  userId: string,
  accountId: string,
  state: {
    transportStatus: import('./types.js').ChannelTransportStatus;
    lastError?: string | null;
    connectedAt?: string | null;
    errorCode?: string;
    consecutiveFailures?: number;
    nextRetryMs?: number;
  },
): void {
  const msg: WsMessageOut = {
    type: 'channel_account_status',
    userId,
    accountId,
    ...state,
  };
  safeBroadcast(msg, false, new Set([userId]), null);
}

export function broadcastAgentStatus(
  chatJid: string,
  agentId: string,
  status: import('./types.js').AgentStatus,
  name: string,
  prompt: string,
  resultSummary?: string,
  kind?: import('./types.js').AgentKind,
  titleGenerating?: boolean,
): void {
  const jid = normalizeHomeJid(chatJid);
  // Even an explicit kind doesn't tell clients which sessions are workers.
  const removed = resultSummary === '__removed__';
  const stored = removed ? undefined : getAgent(agentId);
  const resolvedKind = kind || stored?.kind;
  const spawnedFromJid =
    resolvedKind === 'spawn' ? stored?.spawned_from_jid : undefined;
  // Every tab learns a session's worktree branch from its status updates.
  const worktree = removed
    ? null
    : toSessionWorktreePayload(getSessionWorktree(agentId));
  const msg: WsMessageOut = {
    type: 'agent_status',
    chatJid: jid,
    agentId,
    status,
    kind: resolvedKind,
    name,
    prompt,
    resultSummary,
    titleGenerating,
    ...(stored ? { sourceKind: stored.source_kind ?? null } : {}),
    ...(spawnedFromJid ? { spawnedFromJid } : {}),
    ...(worktree ? { worktree } : {}),
  };
  // Guests see sessions, not their git worktrees (git review is denied).
  const { worktree: _worktree, ...forGuests } = msg;
  broadcastToGroupAudience(
    chatJid,
    msg,
    isHostGroupJid(chatJid),
    worktree ? (forGuests as WsMessageOut) : msg,
  );
}

export function broadcastAgentRemoved(
  chatJid: string,
  agentId: string,
  name: string,
): void {
  broadcastAgentStatus(
    chatJid,
    agentId,
    'error',
    name,
    '',
    '__removed__',
    'conversation',
  );
}

/**
 * Broadcast an `agent_status` message that only flips the `titleGenerating`
 * loading flag — reads `agent.status`/`name`/`prompt` fresh from DB. Used by
 * the LLM title-generation path so callers don't have to pre-fetch the agent
 * and pass undefined positional params just to reach the 8th argument.
 */
export function broadcastTitleGenerating(
  chatJid: string,
  agentId: string,
  generating: boolean,
  overrideName?: string,
): void {
  const agent = getAgent(agentId);
  if (!agent) return;
  broadcastAgentStatus(
    chatJid,
    agentId,
    agent.status as AgentStatus,
    overrideName ?? agent.name,
    agent.prompt,
    undefined,
    undefined,
    generating,
  );
}

export function broadcastRunnerState(
  chatJid: string,
  state: 'idle' | 'running',
): void {
  const baseJid = stripVirtualJidSuffix(chatJid);
  const jid = normalizeRuntimeJid(chatJid);
  const allowedUserIds = getGroupAllowedUserIds(baseJid);
  const msg: WsMessageOut = {
    type: 'runner_state',
    chatJid: jid,
    state,
  };
  safeBroadcast(
    msg,
    isHostGroupJid(baseJid),
    allowedUserIds,
    frameScopeOf(chatJid),
  );
  if (state === 'idle') pruneOrphanedAgentSnapshots(jid);
}

/**
 * Drop sub-agent stream snapshots that no longer have a live run.
 *
 * `broadcastRunFinished` deletes only the exact JID whose runId matched, so a
 * sub-agent run ending without one — dropped before announceQueryStart, or a
 * runId mismatch — leaves its snapshot resident until the 30-minute staleness
 * sweep that runs on the next reconnect. Until then a reconnecting client can
 * restore a zombie "generating" card.
 *
 * Entries still in `activeLogicalRuns` are left alone: those are the live
 * sub-agents that the narrower deletion was introduced to protect.
 */
function pruneOrphanedAgentSnapshots(baseRuntimeJid: string): void {
  const prefix = `${baseRuntimeJid}#agent:`;
  for (const key of [...streamingSnapshots.keys()]) {
    if (!key.startsWith(prefix) || activeLogicalRuns.has(key)) continue;
    streamingSnapshots.delete(key);
    streamingFullTexts.delete(key);
    streamingFullTextTurnIds.delete(key);
  }
  for (const key of [...ownerStreamingSnapshots.keys()]) {
    if (!key.startsWith(prefix) || activeLogicalRuns.has(key)) continue;
    ownerStreamingSnapshots.delete(key);
  }
  for (const key of [...streamingFullTexts.keys()]) {
    if (!key.startsWith(prefix) || activeLogicalRuns.has(key)) continue;
    streamingFullTexts.delete(key);
    streamingFullTextTurnIds.delete(key);
  }
}

export function broadcastRunStarted(
  chatJid: string,
  runId: string,
  startedAt: number,
): void {
  const baseJid = stripVirtualJidSuffix(chatJid);
  const jid = normalizeRuntimeJid(chatJid);
  const allowedUserIds = getGroupAllowedUserIds(baseJid);
  activeLogicalRuns.set(jid, { runId, startedAt });
  streamRunFence.start(jid, runId);
  registerSessionBackgroundTaskRun(jid, runId);
  // New exact attempt supersedes the previous attempt's late-event tombstone.
  snapshotTombstones.delete(jid);
  safeBroadcast(
    {
      type: 'run_started',
      chatJid: jid,
      runId,
      startedAt: new Date(startedAt).toISOString(),
      phase: 'preparing',
    },
    isHostGroupJid(baseJid),
    allowedUserIds,
    frameScopeOf(chatJid),
  );
}

/**
 * Tell the Web chats of a workspace how full one conversation's context is
 * now, read from its transcript unless given (a cleared conversation passes
 * NO_CONTEXT_USAGE). Never throws: the ring is a display.
 */
export async function broadcastContextUsage(
  groupFolder: string,
  agentId: string,
  usage?: SessionContextUsage,
): Promise<void> {
  try {
    const value =
      usage ?? (await readSessionContextUsage(groupFolder, agentId));
    for (const jid of getJidsByFolder(groupFolder)) {
      if (!jid.startsWith('web:')) continue;
      safeBroadcast(
        {
          type: 'context_usage',
          chatJid: jid,
          agentId,
          ...value,
        },
        isHostGroupJid(jid),
        // Token usage; REST denies guests context-usage too.
        getGroupAllowedUserIds(jid, { includeGuests: false }),
        { chatJid: jid, ownerOnly: true },
      );
    }
  } catch (err) {
    logger.warn(
      { err, groupFolder, agentId },
      'Failed to publish conversation context usage',
    );
  }
}

export function broadcastBackgroundTasksUpdate(
  chatJid: string,
  agentId: string,
  tasks: PublicBackgroundTask[],
): void {
  const jid = normalizeHomeJid(chatJid);
  const group = getRegisteredGroup(jid);
  const agent = getAgent(agentId);
  const exposure = group
    ? resolveTurnTraceExposure(group.folder, { agentKind: agent?.kind })
    : null;
  if (exposure?.progressOnly) return;
  const presented = exposure?.proactive
    ? listSessionBackgroundTasks(`${jid}#agent:${agentId}`, exposure)
    : tasks;
  broadcastToGroupAudience(
    chatJid,
    {
      type: 'background_tasks_updated',
      chatJid: jid,
      agentId,
      tasks: presented,
    },
    isHostGroupJid(chatJid),
    null,
  );
}

export function finalizeSessionBackgroundTasksOnRunnerExit(
  runtimeJid: string,
): void {
  const baseJid = stripVirtualJidSuffix(runtimeJid);
  const agentId = agentIdOfJid(runtimeJid);
  if (!agentId) return;
  const normalized = `${normalizeHomeJid(baseJid)}#agent:${agentId}`;
  const res = markSessionBackgroundTasksEndedOnRunnerExit(normalized);
  if (res.changed) {
    broadcastBackgroundTasksUpdate(baseJid, agentId, res.tasks);
  }
}

// A cleared conversation shows an empty ring until its next turn.
onConversationContextCleared((groupFolder, agentId) => {
  void broadcastContextUsage(groupFolder, agentId, NO_CONTEXT_USAGE);
  const jids = getJidsByFolder(groupFolder);
  for (const jid of jids) {
    const normalized = `${normalizeHomeJid(jid)}#agent:${agentId}`;
    if (clearSessionBackgroundTasks(normalized)) {
      broadcastBackgroundTasksUpdate(jid, agentId, []);
    }
  }
});

export function broadcastRunFinished(
  chatJid: string,
  runId: string,
  reason: RunFinishReason,
  finishedAt: number,
): void {
  const baseJid = stripVirtualJidSuffix(chatJid);
  const jid = normalizeRuntimeJid(chatJid);
  const allowedUserIds = getGroupAllowedUserIds(baseJid);
  const current = activeLogicalRuns.get(jid);

  // Always publish the exact terminal event so clients can fence it. Only
  // mutate server-side projection when it still belongs to this attempt.
  safeBroadcast(
    {
      type: 'run_finished',
      chatJid: jid,
      runId,
      reason,
      finishedAt: new Date(finishedAt).toISOString(),
    },
    isHostGroupJid(baseJid),
    allowedUserIds,
    frameScopeOf(chatJid),
  );

  if (current?.runId !== runId) return;
  activeLogicalRuns.delete(jid);
  streamRunFence.finish(jid, runId);
  streamingSnapshots.delete(jid);
  ownerStreamingSnapshots.delete(jid);
  streamingFullTexts.delete(jid);
  streamingFullTextTurnIds.delete(jid);
  snapshotTombstones.set(jid, finishedAt);
  if (snapshotTombstones.size > MAX_SNAPSHOT_TOMBSTONES) {
    for (const key of snapshotTombstones.keys()) {
      if (snapshotTombstones.size <= MAX_SNAPSHOT_TOMBSTONES) break;
      snapshotTombstones.delete(key);
    }
  }
}

export function broadcastDockerPullLog(line: string): void {
  safeBroadcast({ type: 'docker_pull_log', line }, true, undefined, null);
}

export function broadcastDockerPullComplete(
  success: boolean,
  error?: string,
): void {
  safeBroadcast(
    { type: 'docker_pull_complete', success, error },
    true,
    undefined,
    null,
  );
}

// --- Server Startup ---

let httpServer: ReturnType<typeof serve> | null = null;
let wss: WebSocketServer | null = null;

/**
 * Test-only: attach the WebSocket gateway to a caller-owned HTTP server (bind
 * it to an ephemeral loopback port). The caller closes the returned server.
 */
export function attachWebSocketForTest(server: unknown): WebSocketServer {
  return setupWebSocket(server);
}

/**
 * Test-only factory: wires the given `WebDeps` into module + route state and
 * returns the fully-configured Hono `app` (every route is already mounted at
 * module load) so integration tests can exercise HTTP routes via
 * `app.request(...)` — most notably `POST /api/messages` and its `/clear`
 * interception — without starting the HTTP server, WebSocket server, container
 * exit callbacks or other runtime timers.
 *
 * Mirrors the dependency wiring in {@link startWebServer} minus all the
 * runtime side effects. NOT for production use.
 *
 * The supplied `webDeps` must be complete for the routes a test actually
 * drives — this only re-binds deps, it does not validate them, so a route that
 * reaches a `WebDeps` field the stub omits throws at request time (not at
 * construction). The current caller stays within the `/clear` ACL path, which
 * needs only `queue.stopGroup` / `getSessions` / `setLastAgentTimestamp`.
 */
export function createAppForTest(webDeps: WebDeps): typeof app {
  webDeps.broadcastNewMessage = broadcastNewMessage;
  webDeps.broadcastMessageDeleted = broadcastMessageDeleted;
  webDeps.broadcastAgentStatus = broadcastAgentStatus;
  webDeps.broadcastAgentRemoved = broadcastAgentRemoved;
  deps = webDeps;
  setWebDeps(webDeps);
  injectConfigDeps(webDeps);
  injectChannelAccountDeps(webDeps);
  injectMonitorDeps({
    broadcastDockerPullLog,
    broadcastDockerPullComplete,
  });
  return app;
}

export function startWebServer(webDeps: WebDeps): void {
  webDeps.broadcastNewMessage = broadcastNewMessage;
  webDeps.broadcastMessageDeleted = broadcastMessageDeleted;
  webDeps.broadcastAgentStatus = broadcastAgentStatus;
  webDeps.broadcastAgentRemoved = broadcastAgentRemoved;
  deps = webDeps;
  setWebDeps(webDeps);
  injectConfigDeps(webDeps);
  injectChannelAccountDeps(webDeps);
  injectMonitorDeps({
    broadcastDockerPullLog,
    broadcastDockerPullComplete,
  });
  // Codex 模型目录：读磁盘缓存后后台同步上游（永不阻塞启动）。
  initCodexCatalogSync();
  // 第三方连接检测 magpie，magpie 连接定时同步模型目录（启动后延迟执行）。
  initModelCatalogSync();

  httpServer = serve(
    {
      fetch: app.fetch,
      port: WEB_PORT,
      // Node HTTP server 默认 requestTimeout=300s（5min）会掐断慢速的大文件
      // 上传/下载。放宽到 10min，让大文件在一般网络下也能传完。
      // 取舍：requestTimeout 是服务器全局设置、对所有路由生效，且是"整个请求
      // 到达"的硬期限（收到数据也不重置），拉长必然同步放大 slow-POST 的连接
      // 占用窗口（此处 5min→10min，2×）。headersTimeout 仍为 60s，只挡
      // header-slowloris，挡不住慢速 body；暴露在不可信网络时应在前置反向代理
      // 上做 body 限速/超时。10min 是"支持大文件"与"限制 DoS 占用"的折中默认值。
      serverOptions: {
        requestTimeout: 10 * 60 * 1000,
        headersTimeout: 60 * 1000,
      },
    },
    (info) => {
      logger.info({ port: info.port }, 'Web server started');
    },
  );

  wss = setupWebSocket(httpServer);

  // Register container exit callback for terminal cleanup
  webDeps.queue.setOnContainerExit((groupJid: string) => {
    if (terminalManager.has(groupJid)) {
      const ownerWs = terminalOwners.get(groupJid);
      terminalManager.stop(groupJid);
      if (ownerWs) {
        releaseTerminalOwnership(ownerWs, groupJid);
        if (ownerWs.readyState === WebSocket.OPEN) {
          ownerWs.send(
            JSON.stringify({
              type: 'terminal_stopped',
              chatJid: groupJid,
              reason: '工作区已停止',
            }),
          );
        }
      }
    }
  });

  // Register runner state change callback for sidebar indicators
  webDeps.queue.setOnRunnerStateChange(broadcastRunnerState);
  webDeps.queue.setOnQueryStart(broadcastRunStarted);
  webDeps.queue.setOnQueryFinish(broadcastRunFinished);

  if (streamingStateSweepTimer) clearInterval(streamingStateSweepTimer);
  streamingStateSweepTimer = setInterval(
    () => sweepStaleStreamingState(),
    STREAMING_STATE_SWEEP_MS,
  );
  streamingStateSweepTimer.unref();
}

// --- Exports ---

export function shutdownTerminals(): void {
  terminalManager.shutdown();
}

export async function shutdownWebServer(): Promise<void> {
  if (streamingStateSweepTimer) {
    clearInterval(streamingStateSweepTimer);
    streamingStateSweepTimer = null;
  }
  // Close all WebSocket connections
  for (const client of wsClients.keys()) {
    try {
      client.close(1001, 'Server shutting down');
    } catch {
      /* ignore */
    }
  }
  wsClients.clear();
  // Close WebSocket server
  if (wss) {
    wss.close();
    wss = null;
  }
  // Close HTTP server
  if (httpServer) {
    httpServer.close();
    httpServer = null;
  }
}

export type { WebDeps } from './web-context.js';
