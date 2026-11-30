/**
 * Pure utility functions for IM slash commands.
 * Extracted from index.ts to enable unit testing without DB/state dependencies.
 */

import { resolveChannelConversationKind } from './channel-conversation-kind.js';
import { isTrustedOwnerClaimSource } from './workspace-owner-identity.js';

// ─── Types ──────────────────────────────────────────────────────

export interface AgentInfo {
  id: string;
  name: string;
  status: string;
}

export interface WorkspaceInfo {
  jid: string;
  folder: string;
  name: string;
  agents: AgentInfo[];
}

export interface MessageForContext {
  sender: string;
  sender_name: string;
  content: string;
  is_from_me: boolean;
}

// ─── Context Formatting ─────────────────────────────────────────

/**
 * Format recent messages into a compact context summary.
 * Messages should be in chronological order (oldest first).
 *
 * @param messages  Array of messages (oldest first)
 * @param maxLen    Per-message truncation length
 * @returns         Formatted text block, or empty string if no displayable messages
 */
export function formatContextMessages(
  messages: MessageForContext[],
  maxLen = 80,
): string {
  if (messages.length === 0) return '';

  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.sender === '__system__') continue;

    const who = msg.is_from_me ? '🤖' : `👤${msg.sender_name || ''}`;
    let text = msg.content || '';
    if (text.length > maxLen) text = text.slice(0, maxLen) + '…';
    text = text.replace(/\n/g, ' ');
    lines.push(`  ${who}: ${text}`);
  }

  return lines.length > 0 ? '\n\n📋 最近消息:\n' + lines.join('\n') : '';
}

// ─── Workspace / Session Addressing ─────────────────────────────

/**
 * The workspace a `<工作区>` spec names: its folder or its name, ignoring case
 * and surrounding blanks. Shared by `/bind` and the session inspection tools
 * so a workspace is addressed the same way everywhere.
 */
export function findWorkspaceBySpec<T extends { folder: string; name: string }>(
  workspaces: readonly T[],
  spec: string,
): T | undefined {
  const wanted = spec.trim().toLowerCase();
  return workspaces.find(
    (ws) =>
      ws.folder.toLowerCase() === wanted ||
      ws.name.trim().toLowerCase() === wanted,
  );
}

/**
 * The sessions a `<会话>` spec names: those whose id starts with it, or whose
 * name is it (case-insensitive). More than one match is the caller's to
 * report; an empty spec matches nothing.
 */
export function findSessionsBySpec<T extends { id: string; name: string }>(
  sessions: readonly T[],
  spec: string,
): T[] {
  const wanted = spec.trim().toLowerCase();
  if (!wanted) return [];
  return sessions.filter(
    (item) =>
      item.id.toLowerCase().startsWith(wanted) ||
      item.name.trim().toLowerCase() === wanted,
  );
}

// ─── List Formatting ────────────────────────────────────────────

/**
 * Format the workspace list, each workspace's sessions in the given order,
 * marking the workspace and session this chat is bound to.
 */
export function formatWorkspaceList(
  workspaces: WorkspaceInfo[],
  currentFolder: string | null,
  currentAgentId: string | null,
): string {
  if (workspaces.length === 0) return '没有可用的工作区';

  const lines: string[] = ['📂 工作区列表：'];

  for (const ws of workspaces) {
    const isCurrent = ws.folder === currentFolder;
    const marker = isCurrent ? ' ▶' : '';
    lines.push(`${marker} ${ws.name} (${ws.folder})`);

    if (ws.agents.length === 0) lines.push('  · 暂无会话');
    for (const agent of ws.agents) {
      const agentMarker =
        isCurrent && currentAgentId === agent.id ? ' ← 当前' : '';
      const statusIcon = agent.status === 'running' ? '🔄' : '';
      const shortId = agent.id.slice(0, 4);
      lines.push(`  · ${agent.name} [${shortId}] ${statusIcon}${agentMarker}`);
    }
  }

  lines.push('');
  lines.push(
    '💡 /steer <消息> 插队 · /break 停止 · /sw <消息> 并行任务 · /clear 重置 · /fresh [备注] 零摘要换窗',
  );
  return lines.join('\n');
}

// ─── Location Info ────────────────────────────────────────────

export interface LocationInfo {
  locationLine: string;
  /** Folder of the bound workspace; null when the chat is not bound. */
  folder: string | null;
  /** Lane of the bound session; null for a topic container or no binding. */
  sessionJid: string | null;
  replyPolicy: string | null;
}

export interface BoundChatTarget {
  baseChatJid: string;
  targetChatJid: string;
  folder: string;
  agentId: string;
  locationLine: string;
}

export interface RegisteredGroupLike {
  folder: string;
  name: string;
  target_agent_id?: string | null;
  target_main_jid?: string | null;
  binding_mode?: string | null;
  reply_policy?: string | null;
}

export interface AgentLike {
  name: string;
  chat_jid: string;
}

export const UNBOUND_LOCATION = '未绑定';

/**
 * Where a chat is bound, for `/status`, `/where` and `/list`: one session, a
 * workspace whose topics each have their own session, or nothing.
 * Pure function — all state access goes through callbacks.
 */
export function resolveLocationInfo(
  group: RegisteredGroupLike,
  getRegisteredGroup: (jid: string) => RegisteredGroupLike | undefined,
  getAgent: (id: string) => AgentLike | undefined,
  resolveWorkspaceJid: (jid: string) => string | null = (jid) => jid,
): LocationInfo {
  const replyPolicy = group.reply_policy || 'source_only';
  if (group.target_agent_id) {
    const target = resolveSessionTarget(
      group.target_agent_id,
      getRegisteredGroup,
      getAgent,
    );
    if (target) {
      return {
        locationLine: target.locationLine,
        folder: target.folder,
        sessionJid: target.targetChatJid,
        replyPolicy,
      };
    }
  } else if (group.target_main_jid && group.binding_mode === 'thread_map') {
    const workspaceJid = resolveWorkspaceJid(group.target_main_jid);
    const workspace = workspaceJid ? getRegisteredGroup(workspaceJid) : null;
    if (workspace) {
      return {
        locationLine: `${workspace.name || workspace.folder}（每个话题一个会话）`,
        folder: workspace.folder,
        sessionJid: null,
        replyPolicy,
      };
    }
  }
  return {
    locationLine: UNBOUND_LOCATION,
    folder: null,
    sessionJid: null,
    replyPolicy: null,
  };
}

/**
 * The session an IM slash command acts on: the one session the chat is
 * bound to, or null when it is bound to none (unbound, a topic container's
 * workspace binding, or a stale target). Never falls back to anything else.
 */
export function resolveBoundChatTarget(
  group: RegisteredGroupLike,
  getRegisteredGroup: (jid: string) => RegisteredGroupLike | undefined,
  getAgent: (id: string) => AgentLike | undefined,
): BoundChatTarget | null {
  return group.target_agent_id
    ? resolveSessionTarget(group.target_agent_id, getRegisteredGroup, getAgent)
    : null;
}

/** A session and its workspace as a command target, or null when either is gone. */
export function resolveSessionTarget(
  agentId: string,
  getRegisteredGroup: (jid: string) => RegisteredGroupLike | undefined,
  getAgent: (id: string) => AgentLike | undefined,
): BoundChatTarget | null {
  const agent = getAgent(agentId);
  if (!agent?.chat_jid) return null;
  const parent = getRegisteredGroup(agent.chat_jid);
  if (!parent) return null;
  return {
    baseChatJid: agent.chat_jid,
    targetChatJid: `${agent.chat_jid}#agent:${agentId}`,
    folder: parent.folder,
    agentId,
    locationLine: `${parent.name || parent.folder} / ${agent.name || agentId}`,
  };
}

// ─── System Status Formatting ─────────────────────────────────

export interface QueueStatusInfo {
  activeContainerCount: number;
  activeHostProcessCount: number;
  maxContainers: number;
  waitingCount: number;
  waitingGroupJids: string[];
}

/**
 * Format system status output for /status command.
 */
export function formatSystemStatus(
  location: LocationInfo,
  queueStatus: QueueStatusInfo,
  isActive: boolean,
  queuePosition: number | null,
): string {
  const statusText = isActive
    ? '运行中'
    : queuePosition !== null
      ? `排队中 (#${queuePosition})`
      : '空闲';

  const lines = [
    '📊 系统状态',
    '━━━━━━━━━━',
    `📍 位置: ${location.locationLine}`,
    `⚡ 状态: ${statusText}`,
    `📦 负载: ${queueStatus.activeContainerCount}/${queueStatus.maxContainers} 容器, ${queueStatus.activeHostProcessCount} 个宿主机进程（不同会话不设并发上限）`,
    '',
    '💡 /steer <消息> 插队 · /break 停止 · /where 绑定 · /list 全部',
  ];

  return lines.join('\n');
}

// ─── IM Owner Gate ──────────────────────────────────────────────

/**
 * IM commands that mutate workspace state (clear session, change bindings,
 * spawn agents) must be restricted to the workspace owner.
 *
 * Excluded from the gate:
 *   - owner_mention: the only bootstrap path to claim an unowned group;
 *     gating it would lock new groups out forever
 *   - require_mention: shared as a settings toggle by design (its own
 *     guard only applies when activation_mode is 'owner_mentioned')
 *   - allow / disallow / allowlist: already enforce sender === owner_im_id
 *     inside their own handlers
 *   - list / status / where / recall: read-only utilities
 */
export const OWNER_REQUIRED_IM_COMMANDS: ReadonlySet<string> = new Set([
  'clear',
  'fresh',
  'bind',
  'unbind',
  'new',
  'sw',
  'spawn',
  // model changes the bound session's model, and even a bare /model lists
  // the owner's connections and models.
  'model',
  // release_owner is the reclaim path: only the current owner can release;
  // gate handles the "must equal current owner_im_id" check uniformly.
  'release_owner',
]);

/**
 * Commands that cross workspace boundaries, expose owner-wide state, or read
 * bound session history that may include the owner's private Web inputs. In a
 * group chat, an unverified `/owner_mention` self-claim
 * (`owner_claim_source === 'explicit'` or missing provenance) must never
 * unlock these; only a host-verified owner claim (`configured`,
 * `trusted_direct`, `auto_feishu`) or a verified workspace-owner IM identity
 * anchored on Home or this workspace suffices.
 */
export const TRUSTED_OWNER_GROUP_IM_COMMANDS: ReadonlySet<string> = new Set([
  'list',
  'ls',
  'bind',
  'unbind',
  'new',
  'model',
  'recall',
  'rc',
]);

export const TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION =
  '群聊中的跨工作区/账号级命令需要可信的 owner 身份认证，仅通过 /owner_mention 认领不足以授权；请由工作区主人在私聊配对或在 Web 中配置 owner 后执行';

export interface ImOwnerCheckGroup {
  owner_im_id?: string | null;
  owner_claim_source?: string | null;
}

export interface ImOwnerCheckOptions {
  /** True for 1:1 DMs; false for group chats; undefined for legacy callers. */
  isDirect?: boolean;
  /**
   * True when the host verified `senderImId` as the workspace owner via a
   * trusted IM identity anchored on Home or this workspace.
   */
  isVerifiedWorkspaceOwner?: boolean;
}

/**
 * Decide whether an IM slash command should be allowed.
 * `cmd` should already be lowercased (matches the cmd name without `/`).
 * Returns `{ ok: true }` for commands outside the owner-required set or
 * when the caller is the recorded owner; otherwise an error reason that
 * can be sent back to the IM channel verbatim.
 */
export function checkImOwnerCommand(
  cmd: string,
  group: ImOwnerCheckGroup | null | undefined,
  senderImId: string | undefined,
  options?: ImOwnerCheckOptions,
): { ok: true } | { ok: false; reason: string } {
  if (!OWNER_REQUIRED_IM_COMMANDS.has(cmd)) return { ok: true };
  if (!senderImId) {
    return { ok: false, reason: '该通道暂不支持此命令（缺少发送者身份）' };
  }
  if (
    options?.isVerifiedWorkspaceOwner &&
    group &&
    group.owner_claim_source !== 'transfer_reset'
  ) {
    if (cmd === 'release_owner') {
      if (
        group.owner_im_id &&
        (group.owner_im_id === senderImId ||
          group.owner_claim_source === 'explicit')
      ) {
        return { ok: true };
      }
    } else if (
      !group.owner_im_id ||
      group.owner_im_id === senderImId ||
      group.owner_claim_source === 'explicit'
    ) {
      return { ok: true };
    }
  }
  if (!group?.owner_im_id) {
    return {
      ok: false,
      reason:
        '工作区尚未认领 owner，请由 owner 在群内发送 /owner_mention 自我认领（仅记录身份，不会改变群组激活策略）',
    };
  }
  if (senderImId !== group.owner_im_id) {
    return { ok: false, reason: '只有工作区 owner 才能执行此命令' };
  }
  const requiresTrustedOwner =
    TRUSTED_OWNER_GROUP_IM_COMMANDS.has(cmd) &&
    options?.isDirect !== true &&
    !options?.isVerifiedWorkspaceOwner;
  if (
    requiresTrustedOwner &&
    (options?.isDirect === false
      ? !isTrustedOwnerClaimSource(group.owner_claim_source)
      : group.owner_claim_source === 'explicit' ||
        group.owner_claim_source === 'transfer_reset')
  ) {
    return {
      ok: false,
      reason: TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION,
    };
  }
  return { ok: true };
}

/**
 * Decide whether a chat JID is a 1:1 direct message (vs a group chat).
 *
 * Used by the IM owner-gate to auto-claim the sender as owner on the first
 * owner-required command in a DM — in a 1:1 chat the sender is unambiguously
 * the owner, so forcing `/owner_mention` first is pure friction. Group chats
 * must NEVER auto-claim (the first commander isn't necessarily the owner), so
 * the safe default for any ambiguous/unknown JID is `false`.
 *
 * Detection is purely structural (no channel handles needed) because every
 * channel that auto-registers DMs encodes DM-ness in the JID it builds:
 *   - qq:        `qq:c2c:{openid}`            (group → `qq:group:...`)
 *   - dingtalk:  `dingtalk:c2c:{staffId}`     (group → `dingtalk:{cid...}`)
 *   - discord:   `discord:dm:{userId}`        (guild → `discord:{channelId}`)
 *   - whatsapp:  `...@s.whatsapp.net` / `...@lid` / `...@c.us`
 *                (group → `...@g.us`)
 *   - wechat:    `wechat:{userId}`            (1:1 only — no group support)
 *   - telegram:  `telegram:{chatId}`          (private chat id is positive;
 *                groups/supergroups are negative — a stable Bot API guarantee)
 *   - feishu:    cannot be told apart from the JID, but Feishu auto-sets
 *                owner_im_id via the DM owner-learn path, so DM auto-claim is
 *                moot there → treat as non-DM (false).
 *
 * The failure mode is intentionally one-directional: a group can never be
 * misread as a DM (no auto-grant in a group), at worst a real DM is misread as
 * a group and the user falls back to `/owner_mention`.
 */
export function isDirectMessageJid(chatJid: string): boolean {
  // Kept structural-only for the owner gate. Feishu remains false here
  // because this helper intentionally has no metadata parameter.
  return resolveChannelConversationKind(chatJid) === 'direct';
}
