import { Hono, type Context } from 'hono';
import type { z } from 'zod';
import type { Variables, WebDeps } from '../web-context.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  hasBoundWorkspaceReference,
  resolveBoundWorkspaceJid,
} from '../workspace-attribution.js';
import {
  type AdditionalMountCreateSchema,
  GroupAgentProfilePatchSchema,
  GroupCreateSchema,
  GroupPatchSchema,
  ContainerEnvSchema,
  SessionModelSelectionSchema,
} from '../schemas.js';
import type {
  AdditionalMount,
  AuthUser,
  ConversationSource,
  RegisteredGroup,
  ExecutionMode,
  InteractionMode,
  NewMessage,
  ProcessVisibility,
} from '../types.js';
import { DEFAULT_WORK_MODE, type WorkMode } from '../work-items.js';
import { checkGroupLimit } from '../billing.js';
import {
  DATA_DIR,
  isDockerAvailable,
  MOUNT_ALLOWLIST_PATH,
} from '../config.js';
import {
  isHostExecutionGroup,
  hasHostExecutionPermission,
  getWebDeps,
  projectWebMessageDeleted,
  projectWebNewMessage,
} from '../web-context.js';
import {
  canAccessGroup,
  canModifyGroup,
  canDeleteGroup,
} from '../group-acl.js';
import { MAX_GROUP_NAME_LEN } from '../group-constants.js';
import { sessionActivityAt, sortSessionsForList } from '../session-order.js';
import {
  parseSessionPageLimit,
  sliceSessionPage,
} from '../session-list-page.js';
import { wsResumeBuffer } from '../ws-resume-buffer.js';
import {
  dirtyWorktreesConflict,
  findDirtySessionWorktrees,
  removeSessionWorktree,
  type DirtyWorktree,
} from '../session-worktree.js';
import { listSessionWorktreesByFolder } from '../session-worktree-store.js';
import {
  canViewGroup,
  canViewHostGroup,
  messageForGuest,
  previewForGuest,
} from '../guest-access.js';
import {
  getRegisteredGroup,
  setRegisteredGroup,
  deleteRegisteredGroup,
  getAllRegisteredGroups,
  getAllChats,
  getJidsByFolder,
  getChannelMount,
  updateChatName,
  deleteWorkspaceSessions,
  deleteChatHistory,
  rebuildWorkspacePersistentState,
  deleteGroupData,
  deleteImGroupRecord,
  ensureChatExists,
  storeMessageDirect,
  getMessagesPage,
  getMessagesAfter,
  getLatestMessagePreviewPerChat,
  listConversationAgentsByJids,
  getAgent,
  listAgentsByJid,
  getGroupsByTargetAgent,
  getGroupsByTargetMainJid,
  listChannelMountsByWorkspace,
  listImContextBindingsByWorkspace,
  getMessage,
  getMessageAttachments,
  deleteMessage,
  getUserPinnedGroups,
  getUserPinnedSessions,
  pinGroup,
  unpinGroup,
  assignWorkspaceAgentProfile,
  deleteWorkspaceAgentProfile,
  getAgentProfileForUser,
  peekAgentProfileForWorkspace,
  getOrCreateDefaultAgentProfile,
  getWorkspaceAgentProfileId,
  getWorkspaceInteractionMode,
  getWorkspaceProcessVisibility,
  setWorkspaceInteractionMode,
  setWorkspaceProcessVisibility,
  getWorkspaceModes,
  getWorkspaceWorkMode,
  setWorkspaceWorkMode,
  setWorkspaceRequireGroupMemoryApproval,
  getUserById,
  listActiveGuestGrantJids,
} from '../db.js';
import { releaseOwner, persistGroupUpdate } from '../group-owner.js';
import { logger } from '../logger.js';
import {
  getWorkspaceRuntimeJids,
  ACCESS_REVOKED_SAFETY_SOURCE,
  quiesceWorkspaceRunnersAroundCommit,
  withAgentProfileLocks,
  WorkspaceRuntimeQuiesceError,
} from '../agent-profile-runtime.js';
import { isAdminHostOnlyEffective } from '../deployment-mode.js';
import {
  getContainerEnvConfig,
  saveContainerEnvConfig,
  toPublicContainerEnvConfig,
} from '../runtime-config.js';
import {
  buildSessionModelOptions,
  buildSessionModelSelectionView,
  checkSessionModelChoice,
  saveSessionModelChoice,
} from '../session-model-service.js';
import { clearTargetAgentBindingsForDeletedAgents } from '../im-context-isolation.js';
import { readSessionContextUsage } from '../session-context-usage.js';
import { getChannelType } from '../im-channel.js';
import { buildUnmountUpdate } from '../channel-mount-service.js';
import {
  AdditionalMountValidationError,
  loadMountAllowlist,
  findAllowedRoot,
  matchesBlockedPattern,
  validateAdditionalMountsStrict,
  validateOwnerAdditionalMounts,
} from '../mount-security.js';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
// SSRF helpers 抽到 ../url-safety.ts；本文件 re-export isPrivateHostname 以保留旧导入路径。
import { getStreamingSession } from '../feishu-streaming-card.js';
import { attachSessionWorkflowRuns } from '../session-workflows.js';
import { clearWorkspaceBackgroundTasks } from '../background-tasks.js';
import {
  markMessagesWithTrace,
  resolveTurnTraceExposure,
} from '../turn-trace.js';
import {
  invalidateThumbnails,
  presentMessagesForWeb,
  readOriginalAttachment,
} from '../attachment-thumbnails.js';
import {
  buildPinnedGitEnvironment,
  startPinnedHttpsProxy,
} from '../safe-git-proxy.js';
import {
  SYSTEM_CAPABILITY_LOCK_KEY,
  withCapabilityScopeLocks,
} from '../capability-lock.js';

const execFileAsync = promisify(execFile);

/**
 * The workspace lost its AgentProfile binding between the PATCH pre-check and
 * the commit. interaction_mode is stored on that row, so the update cannot be
 * persisted — a client-correctable conflict, never a server fault.
 */
class WorkspaceAgentProfileMissingError extends Error {}

/**
 * 409 for a setting stored on the Workspace↔AgentProfile binding the
 * workspace does not have.
 */
function agentProfileMissing(
  c: Context,
  setting: '回复模式' | '过程可见性' | '工作方式' | '群聊记忆审批',
) {
  return c.json(
    {
      error: `该工作区未绑定智能体配置，因此无法修改${setting}。`,
      code: 'WORKSPACE_AGENT_PROFILE_MISSING',
    },
    409,
  );
}
class AdminHostOnlyModeConflictError extends Error {}

/**
 * 检查 hostname 是否为内网地址（SSRF 防护）。
 * 拒绝 127.x, 10.x, 172.16-31.x, 192.168.x, 169.254.x, ::1, fd00::, fe80:: 等。
 *
 * Re-export 自 ../url-safety.ts 以兼容已有调用方；新代码应直接 import 那里的版本。
 */
import {
  assertResolvesToPublicAddress,
  isPrivateHostname,
} from '../url-safety.js';
export { isPrivateHostname };

const groupRoutes = new Hono<{ Variables: Variables }>();

// --- Helper functions ---

type RegisteredGroupWithJid = RegisteredGroup & { jid: string };

/**
 * Resolve the workspace that owns execution for a physical message JID.
 *
 * An IM chat row commonly retains container defaults even when the workspace
 * it is bound to is host-mode, so authorization follows the same binding
 * attribution as broadcasts. A declared but stale binding fails closed: we
 * cannot safely infer which workspace's execution policy applies.
 */
export function resolveMessageExecutionGroup(
  physicalJid: string,
  physicalGroup: RegisteredGroupWithJid,
): RegisteredGroupWithJid | null {
  if (physicalJid.startsWith('web:')) return physicalGroup;

  const attributionDeps = {
    getRegisteredGroup,
    getAgent,
    getJidsByFolder,
    getChannelMount,
  };
  const boundJid = resolveBoundWorkspaceJid(physicalJid, attributionDeps);
  if (boundJid) return getRegisteredGroup(boundJid) ?? null;
  if (hasBoundWorkspaceReference(physicalJid, attributionDeps)) return null;

  // Unbound legacy IM rows have no workspace projection. Preserve their
  // own access/execution contract rather than making historical data undeletable.
  return physicalGroup;
}

function normalizeGroupName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name.trim().slice(0, MAX_GROUP_NAME_LEN);
}

interface WorkspaceDeleteBindingSummary {
  boundSessions: Array<{
    sessionId: string;
    sessionName: string;
    imGroups: Array<{ jid: string; name: string }>;
  }>;
  workspaceImGroups: Array<{ jid: string; name: string }>;
  threadContextBindings: Array<{
    jid: string;
    name: string;
    context_id: string;
  }>;
  /** Channels whose current route must move before the workspace disappears. */
  mountedChannelJids: string[];
  channelBindingCount: number;
  hasChannelBindings: boolean;
}

function collectWorkspaceDeleteBindings(
  jid: string,
  existing: RegisteredGroup,
): WorkspaceDeleteBindingSummary {
  const agents = listAgentsByJid(jid);
  const sessionNameById = new Map(
    agents
      .filter((agent) => agent.kind === 'conversation')
      .map((agent) => [agent.id, agent.name] as const),
  );
  const sessionBindings = new Map<
    string,
    Map<string, { jid: string; name: string }>
  >();
  const workspaceBindings = new Map<string, { jid: string; name: string }>();

  for (const mount of listChannelMountsByWorkspace(jid)) {
    const imGroup = getRegisteredGroup(mount.channel_jid);
    const item = {
      jid: mount.channel_jid,
      name: imGroup?.name ?? mount.channel_jid,
    };
    if (mount.session_id) {
      const items = sessionBindings.get(mount.session_id) ?? new Map();
      items.set(item.jid, item);
      sessionBindings.set(mount.session_id, items);
    } else {
      workspaceBindings.set(item.jid, item);
    }
  }

  for (const agent of agents) {
    if (agent.kind !== 'conversation') continue;
    const items = sessionBindings.get(agent.id) ?? new Map();
    for (const linked of getGroupsByTargetAgent(agent.id)) {
      items.set(linked.jid, { jid: linked.jid, name: linked.group.name });
    }
    if (items.size > 0) sessionBindings.set(agent.id, items);
  }

  const legacyWorkspaceJid = `web:${existing.folder}`;
  const workspaceBoundByJid = getGroupsByTargetMainJid(jid);
  const workspaceBoundByFolder =
    legacyWorkspaceJid !== jid
      ? getGroupsByTargetMainJid(legacyWorkspaceJid)
      : [];
  for (const linked of [...workspaceBoundByJid, ...workspaceBoundByFolder]) {
    workspaceBindings.set(linked.jid, {
      jid: linked.jid,
      name: linked.group.name,
    });
  }

  const boundSessions = Array.from(sessionBindings.entries()).map(
    ([sessionId, imGroups]) => ({
      sessionId,
      sessionName: sessionNameById.get(sessionId) ?? sessionId,
      imGroups: Array.from(imGroups.values()),
    }),
  );
  const workspaceImGroups = Array.from(workspaceBindings.values());
  const threadContextBindings = listImContextBindingsByWorkspace(jid).map(
    (binding) => {
      const imGroup = getRegisteredGroup(binding.source_jid);
      return {
        jid: binding.source_jid,
        name: imGroup?.name ?? binding.source_jid,
        context_id: binding.context_id,
      };
    },
  );
  const mountedChannelJids = Array.from(
    new Set([
      ...workspaceImGroups.map((item) => item.jid),
      ...boundSessions.flatMap((session) =>
        session.imGroups.map((item) => item.jid),
      ),
    ]),
  );
  const allChannelJids = new Set([
    ...mountedChannelJids,
    ...threadContextBindings.map((item) => item.jid),
  ]);

  return {
    boundSessions,
    workspaceImGroups,
    threadContextBindings,
    mountedChannelJids,
    channelBindingCount: allChannelJids.size,
    hasChannelBindings: allChannelJids.size > 0,
  };
}

function workspaceDeleteImpactPayload(
  summary: WorkspaceDeleteBindingSummary,
): Record<string, unknown> {
  return {
    has_channel_bindings: summary.hasChannelBindings,
    channel_binding_count: summary.channelBindingCount,
    bound_sessions: summary.boundSessions,
    // Compatibility for clients that still call conversation sessions Agents.
    bound_agents: summary.boundSessions.map((session) => ({
      agentId: session.sessionId,
      agentName: session.sessionName,
      imGroups: session.imGroups,
    })),
    bound_main_im_groups: summary.workspaceImGroups,
    bound_thread_contexts: summary.threadContextBindings,
  };
}

interface GroupPayloadItem {
  name: string;
  folder: string;
  added_at: string;
  kind: 'home' | 'feishu' | 'web';
  editable: boolean;
  deletable: boolean;
  lastMessage?: string;
  lastMessageTime?: string;
  execution_mode: 'container' | 'host';
  interaction_mode?: InteractionMode;
  process_visibility?: ProcessVisibility;
  work_mode?: WorkMode;
  requireGroupMemoryApproval?: boolean;
  custom_cwd?: string;
  is_home?: boolean;
  is_my_home?: boolean;
  can_modify?: boolean;
  /** Set for read-only guest views of a granted workspace. */
  read_only?: boolean;
  pinned_at?: string;
  activation_mode?:
    | 'auto'
    | 'always'
    | 'when_mentioned'
    | 'owner_mentioned'
    | 'disabled';
  conversation_source?: ConversationSource;
  conversation_nav_mode?: 'horizontal' | 'vertical_threads';
  agent_profile_id?: string;
  agent_profile_name?: string;
  agent_profile_version?: number;
  agent_profile_avatar_emoji?: string | null;
  agent_profile_avatar_color?: string | null;
  agent_profile_avatar_url?: string | null;
}

interface GroupSessionSummaryItem {
  id: string;
  name: string;
  status: string;
  kind: 'conversation';
  created_at: string;
  last_active_at: string | null;
  pinned_at: string | null;
  source_kind: string | null;
  latest_message: { content: string; timestamp: string } | null;
}

/**
 * The registered groups a user sees in the workspace list, in registry order:
 * a guest's granted workspaces, otherwise the user's own workspaces and the
 * IM rows not folded under a home folder. Shared with the inbox routes.
 */
export function listVisibleGroupEntries(
  user: AuthUser,
  groups: ReturnType<typeof getAllRegisteredGroups> = getAllRegisteredGroups(),
): Array<[string, ReturnType<typeof getAllRegisteredGroups>[string]]> {
  const isAdmin = hasHostExecutionPermission(user);
  const homeFolders = new Set(
    Object.entries(groups)
      .filter(([jid, group]) => jid.startsWith('web:') && !!group.is_home)
      .map(([_, group]) => group.folder),
  );

  const isGuest = user.role === 'guest';
  const guestGrants = isGuest
    ? new Set(listActiveGuestGrantJids(user.id))
    : null;

  // 先过滤出要显示的群组 jid
  const visibleEntries: Array<[string, (typeof groups)[string]]> = [];
  for (const [jid, group] of Object.entries(groups)) {
    if (guestGrants) {
      // Guests see exactly the owner's workspaces they were granted
      // (including a host-mode Home), never IM rows.
      if (guestGrants.has(jid)) visibleEntries.push([jid, group]);
      continue;
    }
    const isHome = !!group.is_home;
    const isWeb = jid.startsWith('web:');
    const isHost = isHostExecutionGroup(group);

    // Hide IM channels that belong to a home folder: a chat is not a
    // workspace, it reaches one through its binding.
    if (!isWeb && !isHome && homeFolders.has(group.folder)) continue;

    // Hide other users' home groups from the chat sidebar.
    // Each user only sees their own home container.
    if (isHome && group.created_by !== user.id) continue;

    // Host execution groups require admin unless it's the user's own home group
    if (isHost && !isAdmin && !(isHome && group.created_by === user.id))
      continue;

    // Workspaces are private to their creator. IM rows without created_by use
    // the legacy sibling-home fallback inside canAccessGroup.
    if (!canAccessGroup({ id: user.id, role: user.role }, { ...group, jid }))
      continue;

    visibleEntries.push([jid, group]);
  }

  return visibleEntries;
}

interface GroupSessionsPageInfo {
  total: number;
  limit: number;
  hasMore: boolean;
  /** Continues the list on `GET /api/groups/:jid/sessions`; null on the last page. */
  nextCursor: string | null;
}

function buildGroupsPayload(
  user: AuthUser,
  options?: { includeSessions?: boolean; sessionsLimit?: number | null },
): {
  groups: Record<string, GroupPayloadItem>;
  sessionsByGroup?: Record<string, GroupSessionSummaryItem[]>;
  sessionsPageByGroup?: Record<string, GroupSessionsPageInfo>;
} {
  const groups = getAllRegisteredGroups();
  const chats = new Map(getAllChats().map((chat) => [chat.jid, chat]));
  const isAdmin = hasHostExecutionPermission(user);
  const result: Record<string, GroupPayloadItem> = {};
  const isGuest = user.role === 'guest';
  const visibleEntries = listVisibleGroupEntries(user, groups);

  // A workspace is as recent as its most recent session: the latest message
  // over its sessions and their own activity. An IM row has its own chat.
  const sessionsByWorkspace = listConversationAgentsByJids(
    visibleEntries.map(([jid]) => jid).filter((jid) => jid.startsWith('web:')),
  );
  const sessionsOf = (jid: string) => sessionsByWorkspace.get(jid) ?? [];
  const previewJids = visibleEntries.flatMap(([jid]) =>
    jid.startsWith('web:')
      ? sessionsOf(jid).map((s) => `${jid}#agent:${s.id}`)
      : [jid],
  );
  // 每个 jid 各取最新一条（分区窗口，不再被高频群吃光全局窗口）
  const previewByJid = getLatestMessagePreviewPerChat(previewJids);
  const later = (a: string | undefined, b: string | undefined) =>
    !b || (!!a && Date.parse(a) > Date.parse(b)) ? a : b;
  const latestOf = (jid: string): { content?: string; timestamp?: string } => {
    if (!jid.startsWith('web:')) {
      return (
        previewByJid.get(jid) ?? {
          timestamp: chats.get(jid)?.last_message_time,
        }
      );
    }
    let message: { content: string; timestamp: string } | undefined;
    let activity: string | undefined;
    for (const session of sessionsOf(jid)) {
      const preview = previewByJid.get(`${jid}#agent:${session.id}`);
      if (
        preview &&
        (!message ||
          Date.parse(preview.timestamp) > Date.parse(message.timestamp))
      ) {
        message = preview;
      }
      activity = later(sessionActivityAt(session), activity);
    }
    return {
      content: message?.content,
      timestamp: later(message?.timestamp, activity),
    };
  };

  // Fetch user's pinned groups
  const pins = getUserPinnedGroups(user.id);
  const sessionPins = options?.includeSessions
    ? getUserPinnedSessions(user.id)
    : null;
  const sessionsByGroup: Record<string, GroupSessionSummaryItem[]> | undefined =
    options?.includeSessions ? {} : undefined;
  const sessionsLimit = options?.sessionsLimit ?? null;
  const sessionsPageByGroup: Record<string, GroupSessionsPageInfo> | undefined =
    sessionsByGroup && sessionsLimit !== null ? {} : undefined;

  for (const [jid, group] of visibleEntries) {
    const isHome = !!group.is_home;
    const isWeb = jid.startsWith('web:');

    const latest = latestOf(jid);
    // 只读投影：列表 GET 不允许因为某个工作区绑定缺失而顺手开写事务修复
    // （那属于启动 backfill 和运行时解析的职责）。
    const agentProfile = isWeb
      ? peekAgentProfileForWorkspace(group.folder, group.created_by)
      : undefined;

    result[jid] = {
      name: group.name,
      folder: group.folder,
      added_at: group.added_at,
      kind: isHome ? 'home' : isWeb ? 'web' : 'feishu',
      editable: isWeb && !isGuest,
      deletable: isWeb && !isHome && !isGuest,
      lastMessage:
        isGuest && latest.content
          ? previewForGuest(latest.content)
          : latest.content,
      // A workspace without a session yet is as recent as its creation.
      lastMessageTime: latest.timestamp || group.added_at,
      execution_mode: group.executionMode || 'container',
      ...(isWeb ? getWorkspaceModes(group.folder) : {}),
      custom_cwd: isAdmin ? group.customCwd : undefined,
      is_home: isHome || undefined,
      is_my_home: (isHome && group.created_by === user.id) || undefined,
      can_modify: canModifyGroup(user, { ...group, jid }),
      read_only: isGuest || undefined,
      pinned_at: pins[jid] || undefined,
      activation_mode: group.activation_mode ?? 'auto',
      conversation_source: group.conversation_source ?? 'manual',
      conversation_nav_mode: group.conversation_nav_mode ?? 'horizontal',
      agent_profile_id: agentProfile?.id,
      agent_profile_name: agentProfile?.name,
      agent_profile_version: agentProfile?.version,
      agent_profile_avatar_emoji: agentProfile?.avatar_emoji,
      agent_profile_avatar_color: agentProfile?.avatar_color,
      agent_profile_avatar_url: agentProfile?.avatar_url,
    };

    if (sessionsByGroup && sessionPins && isWeb) {
      const ordered = sortSessionsForList(
        sessionsOf(jid).map((session) => ({
          ...session,
          pinned_at: sessionPins[session.id] ?? null,
        })),
      );
      const page = sliceSessionPage(ordered, {
        limit: sessionsLimit,
        offset: 0,
        after: null,
      });
      if (sessionsPageByGroup && sessionsLimit !== null) {
        sessionsPageByGroup[jid] = {
          total: page.total,
          limit: sessionsLimit,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor ?? null,
        };
      }
      sessionsByGroup[jid] = page.items.map((session) => {
        const preview = previewByJid.get(`${jid}#agent:${session.id}`);
        return {
          id: session.id,
          name: session.name,
          status: session.status,
          kind: 'conversation',
          created_at: session.created_at,
          last_active_at: session.last_active_at ?? null,
          pinned_at: session.pinned_at ?? null,
          source_kind: session.source_kind ?? null,
          latest_message: preview
            ? {
                content: isGuest
                  ? previewForGuest(preview.content)
                  : preview.content,
                timestamp: preview.timestamp,
              }
            : null,
        };
      });
    }
  }

  return { groups: result, sessionsByGroup, sessionsPageByGroup };
}

import { removeFlowArtifacts } from '../file-manager.js';
import {
  assertRecordedWorkdirRemovable,
  assignWorkspaceRootDirIfNew,
  getRecordedWorkdirRecord,
  releaseUnusedWorkdir,
  UnsafeWorkdirError,
  recordedWorkdirLogsDir,
  getWorkspaceRootOccupancy,
  workspaceDirOf,
  workspacePathConflict,
} from '../workspace-dir.js';
import { getRootForNewWorkspaces } from '../workspace-root.js';
import {
  getAutomationService,
  presentAutomationMessage,
} from '../automation-run-ledger.js';
import { executeSessionReset } from '../commands.js';
export { removeFlowArtifacts };

class WorkspaceMissingDuringMigrationError extends Error {
  constructor() {
    super('Workspace no longer exists or changed during migration');
    this.name = 'WorkspaceMissingDuringMigrationError';
  }
}

interface StagedWorkspaceReset {
  commit(): Array<{ path: string; error: unknown }>;
  rollback(): void;
}

class WorkspaceFilesystemRollbackError extends AggregateError {
  constructor(errors: Iterable<unknown>, folder: string) {
    super(
      errors,
      `Failed to stage and roll back workspace filesystem reset for ${folder}`,
    );
    this.name = 'WorkspaceFilesystemRollbackError';
  }
}

/**
 * Remove `dir` if it holds nothing but empty directories (what a rebuild
 * creates); anything with a file in it is left alone.
 */
function removeEmptyTree(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) return;
    removeEmptyTree(path.join(dir, entry.name));
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    /* something appeared in it: leave it */
  }
}

/**
 * Move destructive filesystem targets aside before touching SQLite. A handled
 * database failure can then restore the exact original directories instead of
 * returning 500 after files have already been permanently deleted.
 */
function stageWorkspaceResetForGroup(folder: string): StagedWorkspaceReset {
  const suffix = `.rebuild-backup-${crypto.randomUUID()}`;
  // A recorded directory is moved aside next to itself, in the workspace
  // root, only after it passes the same check as a delete; its logs live in
  // data/logs/<folder> instead of inside it.
  const recordedWorkdir = getRecordedWorkdirRecord(folder);
  if (recordedWorkdir) assertRecordedWorkdirRemovable(recordedWorkdir);
  const groupDir = workspaceDirOf(folder);
  const sessionDir = path.join(DATA_DIR, 'sessions', folder);
  const ipcDir = path.join(DATA_DIR, 'ipc', folder);
  const legacyMemoryDir = path.join(DATA_DIR, 'memory', folder);
  const logsDir = recordedWorkdir ? [recordedWorkdirLogsDir(folder)] : [];
  const targets = [
    groupDir,
    sessionDir,
    ipcDir,
    legacyMemoryDir,
    ...logsDir,
  ].map((targetPath) => ({
    targetPath,
    backupPath: `${targetPath}${suffix}`,
    existed: fs.existsSync(targetPath),
    moved: false,
  }));

  // Only what this rebuild made goes: the fresh directory standing in for a
  // moved original, or one it created where nothing was. An original that
  // could not be moved (EACCES, EBUSY) is still in place and is never
  // touched.
  const rollback = () => {
    const errors: unknown[] = [];
    for (const target of [...targets].reverse()) {
      try {
        if (target.moved) {
          fs.rmSync(target.targetPath, { recursive: true, force: true });
          fs.renameSync(target.backupPath, target.targetPath);
          target.moved = false;
        } else if (!target.existed) {
          removeEmptyTree(target.targetPath);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Failed to roll back staged workspace filesystem reset for ${folder}`,
      );
    }
  };

  try {
    for (const target of targets) {
      if (!fs.existsSync(target.targetPath)) continue;
      fs.renameSync(target.targetPath, target.backupPath);
      target.moved = true;
    }
    fs.mkdirSync(groupDir, { recursive: true });
    fs.mkdirSync(path.join(ipcDir, 'input'), { recursive: true });
    fs.mkdirSync(path.join(ipcDir, 'messages'), { recursive: true });
    fs.mkdirSync(path.join(ipcDir, 'tasks'), { recursive: true });
  } catch (error) {
    try {
      rollback();
    } catch (rollbackError) {
      throw new WorkspaceFilesystemRollbackError(
        [error, rollbackError],
        folder,
      );
    }
    throw error;
  }

  return {
    rollback,
    commit: () => {
      const failures: Array<{ path: string; error: unknown }> = [];
      for (const target of targets) {
        if (!target.moved) continue;
        try {
          fs.rmSync(target.backupPath, { recursive: true, force: true });
          target.moved = false;
        } catch (error) {
          failures.push({ path: target.backupPath, error });
        }
      }
      return failures;
    },
  };
}

type WorkspaceQueue = NonNullable<ReturnType<typeof getWebDeps>>['queue'];

/**
 * Stop a workspace family's runners so nothing writes while what they leave
 * behind is checked again, keeping their queued work (and the inputs a
 * usage-limit wait parked) under the caller's mutation pause: a refused
 * operation then leaves every queue as it was.
 */
async function stopFamilyKeepingWork(
  queue: WorkspaceQueue,
  jids: string[],
): Promise<void> {
  await Promise.all(
    jids.map((j) =>
      queue.stopGroup(j, { force: true, preserveQueuedWork: true }),
    ),
  );
}

/** A rebuild goes ahead: drop the work the stop kept, as a plain stop does. */
async function discardFamilyWork(
  queue: WorkspaceQueue,
  jids: string[],
): Promise<void> {
  await Promise.all(jids.map((j) => queue.stopGroup(j, { force: true })));
}

function unsafeWorkdirConflict(err: UnsafeWorkdirError) {
  return {
    error: err.message,
    code: 'WORKSPACE_DIR_UNSAFE',
    reason: err.reason,
  };
}

class DirtyWorktreesError extends Error {
  constructor(readonly dirty: DirtyWorktree[]) {
    super('Session worktrees have uncommitted changes');
    this.name = 'DirtyWorktreesError';
  }
}

/**
 * The sessions whose at-risk worktrees the caller saw in a 409 and confirmed
 * dropping: `force_worktrees=true&confirmed_worktrees=<id>,<id>`.
 */
function confirmedWorktreeSessions(
  c: Context<{ Variables: Variables }>,
): ReadonlySet<string> {
  if (c.req.query('force_worktrees') !== 'true') return new Set();
  return new Set(
    (c.req.query('confirmed_worktrees') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

/** At-risk worktrees, all of them, when any was not confirmed. */
async function unconfirmedDirtyWorktrees(
  folder: string,
  confirmed: ReadonlySet<string>,
): Promise<DirtyWorktree[]> {
  const records = listSessionWorktreesByFolder(folder);
  if (records.length === 0) return [];
  const dirty = await findDirtySessionWorktrees(records);
  return dirty.some((item) => !confirmed.has(item.agentId)) ? dirty : [];
}

/**
 * Deleting or rebuilding a workspace removes its sessions' worktrees. Work a
 * worktree could lose refuses the operation with 409 until the caller
 * confirms that session; the check runs again once the runners have stopped,
 * so a worktree that became at risk after the caller looked refuses it again.
 */
async function workspaceWorktreeBlock(
  c: Context<{ Variables: Variables }>,
  folder: string,
  confirmed: ReadonlySet<string>,
): Promise<Response | null> {
  try {
    const dirty = await unconfirmedDirtyWorktrees(folder, confirmed);
    return dirty.length > 0 ? c.json(dirtyWorktreesConflict(dirty), 409) : null;
  } catch (error) {
    logger.error({ err: error, folder }, 'Failed to inspect session worktrees');
    return c.json({ error: '无法检查会话 worktree 的改动，操作未执行' }, 500);
  }
}

/** Drop the worktrees of a workspace whose sessions are gone; branches stay. */
async function releaseWorkspaceWorktrees(folder: string): Promise<void> {
  for (const record of listSessionWorktreesByFolder(folder)) {
    try {
      await removeSessionWorktree(record.agent_id, { force: true });
    } catch (error) {
      logger.warn(
        { err: error, folder, worktreePath: record.worktree_path },
        'Failed to remove the worktree of a deleted session',
      );
    }
  }
}

function toPublicContainerEnvForUser(
  config: ReturnType<typeof getContainerEnvConfig>,
  user: AuthUser,
) {
  const base = toPublicContainerEnvConfig(config);
  if (
    user.role === 'admin' ||
    (user.permissions && user.permissions.includes('manage_group_env'))
  ) {
    return base;
  }
  return {
    ...base,
    customEnv: {},
  };
}

// --- Routes ---

// GET /api/groups - 获取群组列表
groupRoutes.get('/', authMiddleware, (c) => {
  const user = c.get('user') as AuthUser;
  const includeSessionsParam = c.req.query('include_sessions');
  const includeSessions =
    includeSessionsParam === '1' || includeSessionsParam === 'true';
  const sessionsLimit = includeSessions
    ? parseSessionPageLimit(c.req.query('sessions_limit'))
    : null;
  const { groups, sessionsByGroup, sessionsPageByGroup } = buildGroupsPayload(
    user,
    { includeSessions, sessionsLimit },
  );
  return c.json({
    groups,
    ...(sessionsByGroup ? { sessions_by_group: sessionsByGroup } : {}),
    ...(sessionsPageByGroup
      ? { sessions_page_by_group: sessionsPageByGroup }
      : {}),
    admin_host_only_mode: user.role === 'admin' && isAdminHostOnlyEffective(),
    // Where a new Host workspace without a custom directory is created;
    // null also when no root is usable (it goes to data/groups/<folder>).
    workspace_root:
      user.role === 'admin'
        ? getRootForNewWorkspaces(getWorkspaceRootOccupancy())
        : null,
  });
});

// POST /api/groups - 创建新群组
groupRoutes.post('/', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const body = await c.req.json().catch(() => ({}));

  const validation = GroupCreateSchema.safeParse(body);
  if (!validation.success) {
    const flattened = validation.error.flatten().fieldErrors;
    const fieldErrors = Object.fromEntries(
      Object.entries(flattened)
        .filter(([, messages]) => messages && messages.length > 0)
        .map(([field, messages]) => [field, messages!.join('; ')]),
    );
    const mountError = validation.error.issues.some(
      (issue) => issue.path[0] === 'additional_mounts',
    );
    return c.json(
      {
        error: 'Invalid request body',
        code: mountError ? 'INVALID_ADDITIONAL_MOUNTS' : 'INVALID_REQUEST_BODY',
        field_errors: fieldErrors,
      },
      400,
    );
  }

  const name = normalizeGroupName(validation.data.name);
  if (!name) {
    return c.json({ error: 'Group name is required' }, 400);
  }

  const authUser = c.get('user') as AuthUser;
  const adminHostOnlyMode =
    authUser.role === 'admin' &&
    authUser.status === 'active' &&
    isAdminHostOnlyEffective();
  if (adminHostOnlyMode && validation.data.execution_mode === 'container') {
    return c.json(
      {
        error: '管理员纯宿主机模式已开启，不能创建 Docker 工作区',
        code: 'ADMIN_HOST_ONLY_MODE_ENABLED',
      },
      409,
    );
  }

  // Members always stay container-isolated. Administrators in hybrid mode
  // retain the existing Docker-availability fallback.
  const executionMode = adminHostOnlyMode
    ? 'host'
    : validation.data.execution_mode ||
      (authUser.role === 'admin' && !(await isDockerAvailable())
        ? 'host'
        : 'container');
  const interactionMode = validation.data.interaction_mode ?? 'assistant';
  // New workspaces show the activity of a proactive turn by default; existing
  // ones stay hidden until their owner opts in.
  const processVisibility = validation.data.process_visibility ?? 'activity';
  const workMode = validation.data.work_mode ?? DEFAULT_WORK_MODE;
  const customCwd = validation.data.custom_cwd; // Schema already trims and converts empty to undefined
  const initSourcePath = validation.data.init_source_path;
  const initGitUrl = validation.data.init_git_url;
  const requestedAdditionalMounts = validation.data.additional_mounts ?? [];
  const agentProfile = validation.data.agent_profile_id
    ? getAgentProfileForUser(validation.data.agent_profile_id, authUser.id)
    : getOrCreateDefaultAgentProfile(authUser.id);
  if (!agentProfile) {
    return c.json({ error: '智能体配置不存在' }, 404);
  }

  // Billing: check group limit
  const groupLimit = checkGroupLimit(authUser.id, authUser.role);
  if (!groupLimit.allowed) {
    return c.json({ error: groupLimit.reason }, 403);
  }

  // Host paths are a privileged server capability. Check authorization and
  // execution mode before touching any submitted path so a member cannot use
  // this endpoint as a host filesystem existence oracle.
  if (requestedAdditionalMounts.length > 0) {
    if (authUser.role !== 'admin' || authUser.status !== 'active') {
      return c.json(
        {
          error:
            'Only an active administrator can add additional mounts (host directories or storage sources) to a workspace',
          code: 'HOST_MOUNT_ADMIN_REQUIRED',
        },
        403,
      );
    }
    if (executionMode !== 'container') {
      return c.json(
        {
          error:
            'Additional mounts (host directories and storage sources) are only valid for container mode',
          code: 'HOST_MOUNT_CONTAINER_ONLY',
        },
        400,
      );
    }
  }

  let validatedAdditionalMounts: ReturnType<
    typeof validateAdditionalMountsStrict
  > = [];
  if (requestedAdditionalMounts.length > 0) {
    try {
      validatedAdditionalMounts = validateAdditionalMountsStrict(
        toAdditionalMounts(requestedAdditionalMounts),
        name,
        false,
      );
    } catch (err) {
      if (err instanceof AdditionalMountValidationError) {
        return additionalMountsInvalid(c, err);
      }
      throw err;
    }
  }

  // 互斥校验：init_source_path 和 init_git_url 不能同时指定
  if (initSourcePath && initGitUrl) {
    return c.json(
      { error: 'init_source_path and init_git_url are mutually exclusive' },
      400,
    );
  }

  // init_source_path / init_git_url 仅 container 模式可用
  if (executionMode === 'host' && (initSourcePath || initGitUrl)) {
    return c.json(
      {
        error:
          'init_source_path and init_git_url are only valid for container mode',
      },
      400,
    );
  }

  if (executionMode === 'host') {
    if (!hasHostExecutionPermission(authUser)) {
      return c.json(
        { error: 'Insufficient permissions for host execution mode' },
        403,
      );
    }
    if (customCwd) {
      if (!path.isAbsolute(customCwd)) {
        return c.json({ error: 'custom_cwd must be an absolute path' }, 400);
      }

      // 检查路径是否存在
      let realPath: string;
      try {
        const stat = fs.statSync(customCwd);
        if (!stat.isDirectory()) {
          return c.json(
            { error: 'custom_cwd must be an existing directory' },
            400,
          );
        }
        realPath = fs.realpathSync(customCwd);
      } catch {
        return c.json({ error: 'custom_cwd directory does not exist' }, 400);
      }
      // Workspace roots hold other workspaces' directories: a custom
      // directory inside one, or around one (like ~), would expose them.
      const conflict = workspacePathConflict(realPath);
      if (conflict) {
        return c.json(
          {
            error: `custom_cwd 不能与工作区根目录或其他工作区的目录 ${conflict} 重叠。`,
          },
          400,
        );
      }

      // 白名单校验：检查路径是否在允许的根目录下，并过滤敏感路径
      // （与 init_source_path 对齐：之前缺少 matchesBlockedPattern，可把
      // .ssh / .aws / .gnupg 等敏感目录挂进容器）
      const allowlist = loadMountAllowlist();
      if (
        allowlist &&
        allowlist.allowedRoots &&
        allowlist.allowedRoots.length > 0
      ) {
        const allowedRoot = findAllowedRoot(realPath, allowlist.allowedRoots);
        if (!allowedRoot) {
          const allowedPaths = allowlist.allowedRoots
            .map((r) => r.path)
            .join(', ');
          return c.json(
            {
              error: `custom_cwd must be under an allowed root. Allowed roots: ${allowedPaths}. Check ${MOUNT_ALLOWLIST_PATH}`,
            },
            403,
          );
        }

        const blockedMatch = matchesBlockedPattern(
          realPath,
          allowlist.blockedPatterns,
        );
        if (blockedMatch) {
          return c.json(
            { error: `custom_cwd matches blocked pattern "${blockedMatch}"` },
            403,
          );
        }
      }
    }
  } else if (customCwd) {
    return c.json({ error: 'custom_cwd is only valid for host mode' }, 400);
  }

  // 验证 init_source_path
  if (initSourcePath) {
    if (!hasHostExecutionPermission(authUser)) {
      return c.json(
        { error: 'Insufficient permissions: init_source_path requires admin' },
        403,
      );
    }
    if (!path.isAbsolute(initSourcePath)) {
      return c.json(
        { error: 'init_source_path must be an absolute path' },
        400,
      );
    }

    let realPath: string;
    try {
      const stat = fs.statSync(initSourcePath);
      if (!stat.isDirectory()) {
        return c.json(
          { error: 'init_source_path must be an existing directory' },
          400,
        );
      }
      realPath = fs.realpathSync(initSourcePath);
    } catch {
      return c.json(
        { error: 'init_source_path directory does not exist' },
        400,
      );
    }
    // Copying from inside or around a workspace root copies other
    // workspaces' files.
    const sourceConflict = workspacePathConflict(realPath);
    if (sourceConflict) {
      return c.json(
        {
          error: `init_source_path 不能与工作区根目录或其他工作区的目录 ${sourceConflict} 重叠。`,
        },
        400,
      );
    }

    // 白名单校验
    const allowlist = loadMountAllowlist();
    if (
      allowlist &&
      allowlist.allowedRoots &&
      allowlist.allowedRoots.length > 0
    ) {
      const allowedRoot = findAllowedRoot(realPath, allowlist.allowedRoots);
      if (!allowedRoot) {
        const allowedPaths = allowlist.allowedRoots
          .map((r) => r.path)
          .join(', ');
        return c.json(
          {
            error: `init_source_path must be under an allowed root. Allowed roots: ${allowedPaths}. Check ${MOUNT_ALLOWLIST_PATH}`,
          },
          403,
        );
      }

      // 敏感路径过滤
      const blockedMatch = matchesBlockedPattern(
        realPath,
        allowlist.blockedPatterns,
      );
      if (blockedMatch) {
        return c.json(
          {
            error: `init_source_path matches blocked pattern "${blockedMatch}"`,
          },
          403,
        );
      }
    }
  }

  // 验证 init_git_url（SSRF 防护 + admin 权限）
  if (initGitUrl) {
    if (!hasHostExecutionPermission(authUser)) {
      return c.json(
        { error: 'Insufficient permissions: init_git_url requires admin' },
        403,
      );
    }
    if (initGitUrl.length > 2000) {
      return c.json(
        { error: 'init_git_url is too long (max 2000 characters)' },
        400,
      );
    }

    let gitUrl: URL;
    try {
      gitUrl = new URL(initGitUrl);
    } catch {
      return c.json({ error: 'init_git_url is not a valid URL' }, 400);
    }

    // 仅允许 https 协议（HTTP 明文传输存在中间人攻击风险）
    if (gitUrl.protocol !== 'https:') {
      return c.json({ error: 'init_git_url must use https protocol' }, 400);
    }

    // 阻止内网地址（字面量 IP/localhost）
    if (isPrivateHostname(gitUrl.hostname)) {
      return c.json(
        { error: 'init_git_url must not point to a private/internal address' },
        400,
      );
    }

    // URL 内嵌凭据会被传给 git 子进程，可能落进进程列表/日志；与
    // skill-import-service.ts 的 importSkillsFromGit 保持一致，直接拒绝。
    if (gitUrl.username || gitUrl.password) {
      return c.json(
        { error: 'init_git_url must not contain credentials' },
        400,
      );
    }

    // Early DNS check gives a fast 400 response. The actual clone is also
    // forced through a connection-time validating proxy below, which pins
    // each socket to the exact public IP it just validated.
    try {
      await assertResolvesToPublicAddress(
        gitUrl.hostname,
        'init_git_url hostname',
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return c.json({ error: errMsg }, 400);
    }
  }

  const jid = `web:${crypto.randomUUID()}`;
  const folder = `flow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();

  const group: RegisteredGroup = {
    name,
    folder,
    added_at: now,
    executionMode: executionMode as ExecutionMode,
    customCwd: executionMode === 'host' ? customCwd : undefined,
    initSourcePath: executionMode !== 'host' ? initSourcePath : undefined,
    initGitUrl: executionMode !== 'host' ? initGitUrl : undefined,
    created_by: authUser.id,
    containerConfig:
      validatedAdditionalMounts.length > 0
        ? {
            version: 1,
            additionalMounts: validatedAdditionalMounts.map(
              (mount) => mount.persisted,
            ),
          }
        : undefined,
  };

  // Initialize private filesystem state before publishing either the
  // registered workspace or its Agent membership. This removes the rollback
  // race entirely: while clone/copy awaits, migration/delete routes cannot see
  // the workspace, and a failure has no DB membership to undo.
  const groupDir = workspaceDirOf(folder);
  try {
    if (initSourcePath) {
      await fsp.mkdir(groupDir, { recursive: true });
      await fsp.cp(initSourcePath, groupDir, { recursive: true });
      logger.info(
        { folder, source: initSourcePath },
        'Workspace initialized from local directory',
      );
    }

    if (initGitUrl) {
      const reGitUrl = new URL(initGitUrl);
      const gitProxy = await startPinnedHttpsProxy(reGitUrl.hostname, {
        expectedPort: reGitUrl.port ? Number(reGitUrl.port) : 443,
      });
      // Hardening flags mirror skill-import-service.ts's importSkillsFromGit:
      // - http.followRedirects=false: an initial 302 to a private/internal
      //   address would otherwise bypass the DNS precheck above entirely.
      // - protocol.file.allow=never: refuse a local-file clone smuggled in
      //   via a redirect or a crafted URL scheme override.
      // - submodule.recurse=false: don't let a malicious repo's submodules
      //   pull from arbitrary, unvalidated URLs.
      // - --no-tags --single-branch: minimize what an untrusted repo can
      //   push into this clone beyond the requested ref.
      // - GIT_TERMINAL_PROMPT=0: never hang waiting for credential input.
      try {
        await execFileAsync(
          'git',
          [
            '-c',
            `http.proxy=${gitProxy.url}`,
            '-c',
            'http.followRedirects=false',
            '-c',
            'protocol.file.allow=never',
            '-c',
            'submodule.recurse=false',
            'clone',
            '--depth',
            '1',
            '--no-tags',
            '--single-branch',
            '--',
            initGitUrl,
            groupDir,
          ],
          {
            timeout: 120_000,
            env: buildPinnedGitEnvironment(gitProxy.url),
          },
        );
      } finally {
        await gitProxy.close();
      }
      logger.info(
        { folder, url: initGitUrl },
        'Workspace initialized from git clone',
      );
    }
  } catch (err) {
    logger.error({ folder, err }, 'Workspace initialization failed');
    fs.rmSync(groupDir, { recursive: true, force: true });
    const errMsg = err instanceof Error ? err.message : String(err);
    return c.json({ error: `Workspace initialization failed: ${errMsg}` }, 500);
  }

  let publishedAgentProfile;
  let hostOnlyPolicyChangedDuringCreate = false;
  try {
    publishedAgentProfile = await withCapabilityScopeLocks(
      [SYSTEM_CAPABILITY_LOCK_KEY],
      async () => {
        const profile = await withAgentProfileLocks([agentProfile.id], () => {
          // The target may have been archived while the request performed its
          // filesystem/network validation. Recheck under the same lock used by
          // Agent DELETE/PATCH and workspace migration.
          const lockedProfile = getAgentProfileForUser(
            agentProfile.id,
            authUser.id,
          );
          if (!lockedProfile) return undefined;
          const currentOwner = getUserById(authUser.id);
          if (
            group.executionMode !== 'host' &&
            currentOwner?.role === 'admin' &&
            currentOwner.status === 'active' &&
            isAdminHostOnlyEffective()
          ) {
            hostOnlyPolicyChangedDuringCreate = true;
            return undefined;
          }

          try {
            // Mapping first and registered-group publication immediately after
            // it occur in one synchronous critical section. Agent PATCH cannot
            // snapshot between them: it holds this same profile lock.
            assignWorkspaceAgentProfile(
              folder,
              lockedProfile.id,
              interactionMode,
              processVisibility,
            );
            if (workMode !== DEFAULT_WORK_MODE) {
              setWorkspaceWorkMode(folder, workMode);
            }
            setRegisteredGroup(jid, group);
            assignWorkspaceRootDirIfNew(jid, group);
            // The file panel works before the first run: an upload into a new
            // workspace must find its directory. A custom directory already
            // exists, and logs wait for the first run as before, so a copied
            // project with a file named logs still creates.
            if (!group.customCwd) {
              fs.mkdirSync(workspaceDirOf(folder), { recursive: true });
            }
            updateChatName(jid, name);
            deps.getRegisteredGroups()[jid] = group;
            return lockedProfile;
          } catch (err) {
            // setRegisteredGroup may fail after the mapping write. Clear both
            // sides before releasing the profile lock so no partial membership
            // can become visible to the next mutation.
            try {
              deleteRegisteredGroup(jid);
            } catch {
              /* best-effort cleanup continues below */
            }
            deleteWorkspaceAgentProfile(folder);
            deleteChatHistory(jid);
            releaseUnusedWorkdir(folder);
            delete deps.getRegisteredGroups()[jid];
            throw err;
          }
        });
        // A workspace has no runner of its own: its sessions start theirs.
        return profile;
      },
    );
  } catch (err) {
    logger.error({ err, jid, folder }, 'Workspace publication failed');
    fs.rmSync(groupDir, { recursive: true, force: true });
    return c.json({ error: 'Workspace publication failed' }, 500);
  }
  if (!publishedAgentProfile) {
    fs.rmSync(groupDir, { recursive: true, force: true });
    if (hostOnlyPolicyChangedDuringCreate) {
      return c.json(
        {
          error: '管理员纯宿主机模式已开启，请按宿主机模式重新创建工作区',
          code: 'ADMIN_HOST_ONLY_MODE_ENABLED',
        },
        409,
      );
    }
    return c.json({ error: '该智能体配置已失效；请选择其他智能体' }, 409);
  }

  // Mirror buildGroupsPayload ACL shape so the frontend doesn't need to
  // refetch /api/groups just to learn the writer can edit Skills/MCP.
  const groupWithJid = { ...group, jid };
  const isAdmin = hasHostExecutionPermission(authUser);
  const responseGroup: GroupPayloadItem = {
    name: group.name,
    folder: group.folder,
    added_at: group.added_at,
    kind: 'web',
    editable: true,
    deletable: true,
    lastMessage: undefined,
    lastMessageTime: now,
    execution_mode: group.executionMode || 'container',
    interaction_mode: interactionMode,
    process_visibility: processVisibility,
    work_mode: workMode,
    requireGroupMemoryApproval: false,
    custom_cwd: isAdmin ? group.customCwd : undefined,
    is_my_home: undefined,
    can_modify: canModifyGroup(authUser, groupWithJid),
    activation_mode: group.activation_mode ?? 'auto',
    conversation_source: group.conversation_source ?? 'manual',
    conversation_nav_mode: group.conversation_nav_mode ?? 'horizontal',
    agent_profile_id: publishedAgentProfile.id,
    agent_profile_name: publishedAgentProfile.name,
    agent_profile_version: publishedAgentProfile.version,
    agent_profile_avatar_emoji: publishedAgentProfile.avatar_emoji,
    agent_profile_avatar_color: publishedAgentProfile.avatar_color,
    agent_profile_avatar_url: publishedAgentProfile.avatar_url,
  };

  return c.json({
    success: true,
    jid,
    group: responseGroup,
  });
});

function toAdditionalMounts(
  mounts: z.infer<typeof AdditionalMountCreateSchema>[],
): AdditionalMount[] {
  return mounts.map((mount) =>
    'source' in mount
      ? {
          source: mount.source,
          ...(mount.sub_path ? { subPath: mount.sub_path } : {}),
          containerPath: mount.container_path,
          readonly: mount.readonly,
        }
      : {
          hostPath: mount.host_path,
          containerPath: mount.container_path,
          readonly: mount.readonly,
        },
  );
}

function additionalMountsInvalid(
  c: Context,
  err: AdditionalMountValidationError,
) {
  return c.json(
    {
      error: err.conflict
        ? 'Additional mount targets conflict'
        : 'Invalid additional mount configuration',
      code: err.conflict ? 'HOST_MOUNT_TARGET_CONFLICT' : err.code,
      field_errors: { additional_mounts: err.issues.join('; ') },
    },
    err.conflict ? 409 : 400,
  );
}

/**
 * PATCH `additional_mounts`: replaces a container workspace's additional
 * mounts. The one workspace setting an administrator may change on someone
 * else's workspace, because its owner may not: a member is only ever given
 * mounts. It is sent alone, so no owner-only field rides along.
 */
async function patchAdditionalMounts(
  c: Context<{ Variables: Variables }>,
  deps: WebDeps,
  jid: string,
  existing: RegisteredGroup,
  body: z.infer<typeof GroupPatchSchema>,
) {
  const authUser = c.get('user') as AuthUser;
  if (authUser.role !== 'admin' || authUser.status !== 'active') {
    // Someone else's workspace stays indistinguishable from a missing one.
    if (!canAccessGroup(authUser, { ...existing, jid })) {
      return c.json({ error: 'Group not found' }, 404);
    }
    return c.json(
      {
        error:
          'Only an active administrator can change the additional mounts of a workspace',
        code: 'HOST_MOUNT_ADMIN_REQUIRED',
      },
      403,
    );
  }
  if (Object.values(body).filter((value) => value !== undefined).length > 1) {
    return c.json(
      { error: 'additional_mounts must be the only field in the request' },
      400,
    );
  }
  if (!jid.startsWith('web:') || isHostExecutionGroup(existing)) {
    return c.json(
      {
        error: 'Additional mounts are only valid for container workspaces',
        code: 'HOST_MOUNT_CONTAINER_ONLY',
      },
      400,
    );
  }

  const requested = toAdditionalMounts(body.additional_mounts ?? []);
  // The owner's rules apply, not the caller's: they are what every launch
  // checks. Run before anything is stopped, and again on the row being written.
  const validateFor = (group: RegisteredGroup) =>
    requested.length > 0
      ? validateOwnerAdditionalMounts(
          requested,
          group,
          group.created_by ? getUserById(group.created_by) : undefined,
        ).map((mount) => mount.persisted)
      : [];
  const reason = `Workspace ${jid} additional mounts changed`;
  try {
    validateFor(existing);
    const { value: mounts, runtimeJids } =
      await quiesceWorkspaceRunnersAroundCommit(
        deps,
        [{ folder: existing.folder, primaryJid: jid }],
        {
          reason,
          revokesAccess: true,
          onPostCommitFailure: (failedRuntimeJids) =>
            deps.queue.blockGroupsForRuntimeSafety(
              failedRuntimeJids,
              `${reason}: post-commit runtime cleanup failed`,
              ACCESS_REVOKED_SAFETY_SOURCE,
            ),
        },
        () => {
          const fresh = getRegisteredGroup(jid);
          if (!fresh || isHostExecutionGroup(fresh)) {
            throw new AdditionalMountValidationError([
              'The workspace was deleted or switched to host mode meanwhile',
            ]);
          }
          const additionalMounts = validateFor(fresh);
          const updated: RegisteredGroup = {
            ...fresh,
            containerConfig: {
              ...fresh.containerConfig,
              version: 1,
              additionalMounts,
            },
            // Replacing the mounts also repairs an unreadable stored config.
            containerConfigError: undefined,
          };
          setRegisteredGroup(jid, updated, { replaceContainerConfig: true });
          deps.getRegisteredGroups()[jid] = updated;
          return additionalMounts;
        },
      );
    deps.queue.unblockGroupsForRuntimeSafety(
      runtimeJids,
      ACCESS_REVOKED_SAFETY_SOURCE,
    );
    logger.info(
      { jid, actor: authUser.id, owner: existing.created_by, mounts },
      'Workspace additional mounts changed by an administrator',
    );
    return c.json({ success: true });
  } catch (err) {
    if (err instanceof AdditionalMountValidationError) {
      return additionalMountsInvalid(c, err);
    }
    if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
    return c.json(
      {
        error: err.persisted
          ? 'Additional mounts changed, but runtime cleanup failed; retry the request'
          : 'Failed to stop the active workspace; additional mounts were not changed',
        persisted: err.persisted,
        retryable: true,
      },
      503,
    );
  }
}

// PATCH /api/groups/:jid - 重命名群组
groupRoutes.patch('/:jid', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const jid = c.req.param('jid');
  const existing = getRegisteredGroup(jid);
  if (!existing) return c.json({ error: 'Group not found' }, 404);

  const authUser = c.get('user') as AuthUser;

  const body = await c.req.json().catch(() => ({}));
  const validation = GroupPatchSchema.safeParse(body);
  if (!validation.success) {
    return c.json({ error: 'Invalid request body' }, 400);
  }

  if (validation.data.additional_mounts !== undefined) {
    return patchAdditionalMounts(c, deps, jid, existing, validation.data);
  }

  const {
    name: rawName,
    is_pinned,
    activation_mode,
    execution_mode,
    interaction_mode,
    process_visibility,
    work_mode,
    requireGroupMemoryApproval,
  } = validation.data;
  const name = rawName ? normalizeGroupName(rawName) : undefined;

  // 至少需要提供一个字段
  if (
    !name &&
    is_pinned === undefined &&
    activation_mode === undefined &&
    execution_mode === undefined &&
    interaction_mode === undefined &&
    process_visibility === undefined &&
    work_mode === undefined &&
    requireGroupMemoryApproval === undefined
  ) {
    return c.json({ error: 'No fields to update' }, 400);
  }

  // 不允许修改 is_home=true 的主容器执行模式（主容器由 loadState 强制管理）
  if (execution_mode !== undefined && existing.is_home) {
    return c.json(
      { error: 'Cannot change execution mode of home containers' },
      403,
    );
  }

  // member 用户不允许使用 host 模式（安全限制）
  if (execution_mode === 'host' && !hasHostExecutionPermission(authUser)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }
  if (
    execution_mode === 'container' &&
    authUser.role === 'admin' &&
    authUser.status === 'active' &&
    isAdminHostOnlyEffective()
  ) {
    return c.json(
      {
        error: '管理员纯宿主机模式已开启，不能切换到 Docker 执行',
        code: 'ADMIN_HOST_ONLY_MODE_ENABLED',
      },
      409,
    );
  }

  // Pin/unpin only requires canAccessGroup (it's a per-user preference)
  const isPinOnly =
    is_pinned !== undefined &&
    !name &&
    activation_mode === undefined &&
    execution_mode === undefined &&
    interaction_mode === undefined &&
    process_visibility === undefined &&
    work_mode === undefined &&
    requireGroupMemoryApproval === undefined;
  if (isPinOnly) {
    if (
      !canAccessGroup(
        { id: authUser.id, role: authUser.role },
        { ...existing, jid },
      )
    ) {
      return c.json({ error: 'Group not found' }, 404);
    }
  } else {
    // Name/skills changes require canModifyGroup (owner only)
    if (
      !canModifyGroup(
        { id: authUser.id, role: authUser.role },
        { ...existing, jid },
      )
    ) {
      return c.json({ error: 'Group not found' }, 404);
    }
    if (!jid.startsWith('web:') && authUser.role !== 'admin') {
      return c.json({ error: 'This group cannot be edited' }, 403);
    }
    if (
      isHostExecutionGroup(existing) &&
      !hasHostExecutionPermission(authUser)
    ) {
      return c.json(
        { error: 'Insufficient permissions for host execution mode' },
        403,
      );
    }
    if (interaction_mode !== undefined && !jid.startsWith('web:')) {
      return c.json(
        { error: 'Only web workspaces can change interaction mode' },
        403,
      );
    }
    if (process_visibility !== undefined && !jid.startsWith('web:')) {
      return c.json(
        { error: 'Only web workspaces can change process visibility' },
        403,
      );
    }
    if (work_mode !== undefined && !jid.startsWith('web:')) {
      return c.json({ error: 'Only web workspaces can change work mode' }, 403);
    }
    if (requireGroupMemoryApproval !== undefined && !jid.startsWith('web:')) {
      return c.json(
        { error: 'Only web workspaces can change group memory approval' },
        403,
      );
    }
    // Session worktrees are host checkouts; a container run would put those
    // sessions back in the shared workspace directory.
    if (
      execution_mode === 'container' &&
      isHostExecutionGroup(existing) &&
      listSessionWorktreesByFolder(existing.folder).length > 0
    ) {
      return c.json(
        {
          error:
            '该工作区有使用独立 worktree 的会话，删除这些会话后才能切换到 Docker 执行',
          code: 'WORKTREE_SESSIONS_EXIST',
        },
        409,
      );
    }
  }

  // interaction_mode lives on the Workspace↔AgentProfile binding row, so a
  // workspace without one cannot store it. The startup backfill only maps
  // web workspaces whose created_by is set, leaving legacy ownerless rows
  // unbound. Refuse up front: throwing inside commitUpdate would surface as a
  // 500 and, on the quiesce path, only after the runtime was already stopped.
  if (
    (interaction_mode !== undefined ||
      process_visibility !== undefined ||
      work_mode !== undefined ||
      requireGroupMemoryApproval !== undefined) &&
    !getWorkspaceAgentProfileId(existing.folder)
  ) {
    return agentProfileMissing(
      c,
      interaction_mode !== undefined
        ? '回复模式'
        : process_visibility !== undefined
          ? '过程可见性'
          : work_mode !== undefined
            ? '工作方式'
            : '群聊记忆审批',
    );
  }

  // Handle pin/unpin (per-user, separate table)
  let pinned_at: string | undefined;
  if (is_pinned === true) {
    pinned_at = pinGroup(authUser.id, jid);
  } else if (is_pinned === false) {
    unpinGroup(authUser.id, jid);
  }

  // Interaction mode is stored on the Workspace↔AgentProfile binding rather
  // than registered_groups. It still shares the execution-mode quiesce
  // boundary so a warm runner can observe only the old or the new contract.
  if (
    name ||
    activation_mode !== undefined ||
    execution_mode !== undefined ||
    interaction_mode !== undefined
  ) {
    // setRegisteredGroup is a full-column UPSERT, so every field on the object
    // it receives is written. The old explicit field list dropped owner_im_id /
    // sender_allowlist / conversation_source / conversation_nav_mode /
    // binding_mode / feishu_chat_mode / feishu_group_message_type on EVERY
    // rename. Spreading the pre-await `existing` snapshot has the same shape
    // of bug under concurrency: this handler reads the row before
    // `await c.req.json()`, and execution/interaction changes yield again
    // inside quiesceWorkspaceRunnersAroundCommit before commitUpdate runs.
    // A name-only PATCH can therefore put back activation_mode / owner_im_id
    // after a concurrent writer committed. Re-read inside the commit and
    // overlay only the keys this request actually changes. Do not change
    // setRegisteredGroup itself — other callers depend on the full upsert.

    const commitUpdate = () => {
      if (
        execution_mode === 'container' &&
        authUser.role === 'admin' &&
        authUser.status === 'active' &&
        isAdminHostOnlyEffective()
      ) {
        throw new AdminHostOnlyModeConflictError();
      }
      if (
        name ||
        activation_mode !== undefined ||
        execution_mode !== undefined
      ) {
        const fresh = getRegisteredGroup(jid);
        if (!fresh) {
          throw new Error(`Group ${jid} not found during update commit`);
        }
        const updated: RegisteredGroup = {
          ...fresh,
          ...(name ? { name } : {}),
          ...(execution_mode !== undefined
            ? { executionMode: execution_mode as ExecutionMode }
            : {}),
          ...(activation_mode !== undefined ? { activation_mode } : {}),
        };
        setRegisteredGroup(jid, updated);
        if (name) updateChatName(jid, name);
        deps.getRegisteredGroups()[jid] = updated;
      }
      if (
        interaction_mode !== undefined &&
        !setWorkspaceInteractionMode(existing.folder, interaction_mode)
      ) {
        // The pre-check above already rejected unbound workspaces, so reaching
        // here means the binding was deleted concurrently. Keep it a typed
        // error so both commit paths answer 409 instead of leaking a 500.
        throw new WorkspaceAgentProfileMissingError(
          `Workspace ${jid} has no AgentProfile binding for interaction mode update`,
        );
      }
      // What an assistant showed of its process, a proactive workspace may not.
      if (interactionModeChanged) wsResumeBuffer.forget(jid);
      if (executionModeChanged || interactionModeChanged) {
        // SDK resume state is environment-bound. Never carry a host session
        // into a container, or an assistant/proactive transcript across output
        // authorities, after the old runner is stopped.
        deleteWorkspaceSessions(existing.folder);
        clearWorkspaceBackgroundTasks(jid);
      }
    };

    const executionModeChanged =
      execution_mode !== undefined &&
      execution_mode !== (existing.executionMode || 'container');
    const interactionModeChanged =
      interaction_mode !== undefined &&
      interaction_mode !== getWorkspaceInteractionMode(existing.folder);
    const runtimeContractFieldProvided =
      execution_mode !== undefined || interaction_mode !== undefined;
    const runtimeWasSafetyBlocked =
      runtimeContractFieldProvided &&
      (deps.queue?.isGroupRuntimeSafetyBlocked?.(jid) ?? false);
    if (
      executionModeChanged ||
      interactionModeChanged ||
      (runtimeContractFieldProvided && runtimeWasSafetyBlocked)
    ) {
      const runtimeJids = getWorkspaceRuntimeJids(deps, existing.folder, jid);
      try {
        await quiesceWorkspaceRunnersAroundCommit(
          deps,
          [{ folder: existing.folder, primaryJid: jid }],
          {
            reason: `Workspace ${jid} runtime interaction contract changed`,
            onPostCommitFailure: (failedRuntimeJids) =>
              deps.queue?.blockGroupsForRuntimeSafety?.(
                failedRuntimeJids,
                `Workspace ${jid} runtime cleanup failed after interaction contract commit`,
              ),
          },
          commitUpdate,
        );
        deps.queue?.unblockGroupsForRuntimeSafety?.(runtimeJids);
      } catch (err) {
        if (err instanceof AdminHostOnlyModeConflictError) {
          return c.json(
            {
              error: '管理员纯宿主机模式已开启，不能切换到 Docker 执行',
              code: 'ADMIN_HOST_ONLY_MODE_ENABLED',
            },
            409,
          );
        }
        if (err instanceof WorkspaceAgentProfileMissingError) {
          deps.queue?.unblockGroupsForRuntimeSafety?.(runtimeJids);
          return agentProfileMissing(c, '回复模式');
        }
        if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
        if (err.persisted) {
          deps.queue?.blockGroupsForRuntimeSafety?.(
            runtimeJids,
            `Workspace ${jid} runtime cleanup failed after interaction contract commit`,
          );
        }
        return c.json(
          {
            error: err.persisted
              ? 'Workspace interaction contract changed, but runtime cleanup failed; retry the request'
              : 'Failed to stop the active workspace; interaction contract was not changed',
            persisted: err.persisted,
            retryable: true,
          },
          503,
        );
      }
    } else {
      try {
        commitUpdate();
      } catch (err) {
        if (err instanceof AdminHostOnlyModeConflictError) {
          return c.json(
            {
              error: '管理员纯宿主机模式已开启，不能切换到 Docker 执行',
              code: 'ADMIN_HOST_ONLY_MODE_ENABLED',
            },
            409,
          );
        }
        if (!(err instanceof WorkspaceAgentProfileMissingError)) throw err;
        return agentProfileMissing(c, '回复模式');
      }
    }
  }

  // The host reads this policy for each memory mutation, including warm turns.
  if (
    requireGroupMemoryApproval !== undefined &&
    !setWorkspaceRequireGroupMemoryApproval(
      existing.folder,
      requireGroupMemoryApproval,
    )
  ) {
    return agentProfileMissing(c, '群聊记忆审批');
  }

  // Process visibility is presentation only: unlike the interaction mode it
  // changes nothing the Agent does, so it neither waits for the runtime to
  // quiesce nor restarts it. A running turn follows the new value on its next
  // event.
  if (process_visibility !== undefined) {
    const changed =
      process_visibility !== getWorkspaceProcessVisibility(existing.folder);
    if (!setWorkspaceProcessVisibility(existing.folder, process_visibility)) {
      return agentProfileMissing(c, '过程可见性');
    }
    if (changed) wsResumeBuffer.forget(jid);
  }

  // The work mode decides the tools and prompt a session's runner starts
  // with. Nothing running is interrupted: each warm runner of the workspace
  // finishes its turn and retires, so the next turn starts under the new mode.
  if (work_mode !== undefined) {
    const changed = work_mode !== getWorkspaceWorkMode(existing.folder);
    if (!setWorkspaceWorkMode(existing.folder, work_mode)) {
      return agentProfileMissing(c, '工作方式');
    }
    if (changed) {
      for (const runtimeJid of getWorkspaceRuntimeJids(
        deps,
        existing.folder,
        jid,
      )) {
        deps.queue.retireRunnerAfterQuery(runtimeJid);
      }
    }
  }

  return c.json({
    success: true,
    pinned_at,
    ...getWorkspaceModes(existing.folder),
  });
});

// PATCH /api/groups/:jid/agent-profile - 切换 workspace 归属的顶层 AgentProfile
groupRoutes.patch('/:jid/agent-profile', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const jid = c.req.param('jid');
  const existing = getRegisteredGroup(jid);
  if (!existing) return c.json({ error: 'Group not found' }, 404);

  const authUser = c.get('user') as AuthUser;
  if (
    !canModifyGroup(
      { id: authUser.id, role: authUser.role },
      { ...existing, jid },
    )
  ) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (!jid.startsWith('web:')) {
    return c.json(
      { error: 'Only web workspaces can switch AgentProfile' },
      403,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const validation = GroupAgentProfilePatchSchema.safeParse(body);
  if (!validation.success) {
    return c.json({ error: 'Invalid request body' }, 400);
  }

  const profile = getAgentProfileForUser(
    validation.data.agent_profile_id,
    authUser.id,
  );
  if (!profile) return c.json({ error: '智能体配置不存在' }, 404);
  if (existing.is_home) {
    const defaultProfile = getOrCreateDefaultAgentProfile(authUser.id);
    if (profile.id !== defaultProfile.id) {
      return c.json(
        {
          error:
            'Home Workspace 始终属于内置 HappyClaw，不能迁移到自定义智能体',
          code: 'HOME_WORKSPACE_AGENT_IMMUTABLE',
        },
        409,
      );
    }
    assignWorkspaceAgentProfile(existing.folder, defaultProfile.id);
    return c.json({
      success: true,
      agent_profile_id: defaultProfile.id,
      agent_profile_name: defaultProfile.name,
      agent_profile_version: defaultProfile.version,
      interaction_mode: getWorkspaceInteractionMode(existing.folder),
      invalidated_runtime_jids: 0,
    });
  }

  let invalidatedRuntimeJids = 0;
  let committedProfile = profile;
  for (;;) {
    const observedOldProfileId =
      getWorkspaceAgentProfileId(existing.folder) ??
      getOrCreateDefaultAgentProfile(authUser.id).id;
    try {
      const outcome = await withAgentProfileLocks(
        [observedOldProfileId, profile.id],
        async () => {
          // DELETE may have archived the target while this request waited for
          // the locks. Never publish a mapping to a no-longer-active Agent.
          const lockedTarget = getAgentProfileForUser(profile.id, authUser.id);
          if (!lockedTarget) return { kind: 'target_missing' as const };

          // This route does not share a lock with workspace DELETE. Re-read the
          // workspace after acquiring the profile locks so a request that was
          // deleted or reassigned while we waited cannot be migrated from a
          // stale entry snapshot.
          const lockedWorkspace = getRegisteredGroup(jid);
          if (
            !lockedWorkspace ||
            lockedWorkspace.folder !== existing.folder ||
            !canModifyGroup(
              { id: authUser.id, role: authUser.role },
              { ...lockedWorkspace, jid },
            )
          ) {
            return { kind: 'workspace_missing' as const };
          }

          const lockedOldProfileId =
            getWorkspaceAgentProfileId(lockedWorkspace.folder) ??
            getOrCreateDefaultAgentProfile(authUser.id).id;
          if (lockedOldProfileId !== observedOldProfileId) {
            return { kind: 'retry' as const };
          }

          const result = await quiesceWorkspaceRunnersAroundCommit(
            deps,
            [{ folder: lockedWorkspace.folder, primaryJid: jid }],
            {
              reason: `Workspace ${jid} switched to Agent profile ${lockedTarget.id}`,
            },
            () => {
              // DELETE can finish while the pre-commit stop awaits. Keep this
              // final check and assignment synchronous so either migration
              // publishes first or deletion wins without an orphan mapping.
              const commitWorkspace = getRegisteredGroup(jid);
              if (
                !commitWorkspace ||
                commitWorkspace.folder !== existing.folder ||
                !canModifyGroup(
                  { id: authUser.id, role: authUser.role },
                  { ...commitWorkspace, jid },
                )
              ) {
                // Throw before any assignment. A false return would be
                // indistinguishable from a successful commit to the generic
                // quiesce helper, causing it to run post-stop and potentially
                // report persisted:true even though nothing was written.
                throw new WorkspaceMissingDuringMigrationError();
              }
              assignWorkspaceAgentProfile(
                commitWorkspace.folder,
                lockedTarget.id,
              );
            },
          );
          return { kind: 'success' as const, result, profile: lockedTarget };
        },
      );
      if (outcome.kind === 'retry') continue;
      if (outcome.kind === 'target_missing') {
        return c.json({ error: '该智能体配置已失效' }, 409);
      }
      if (outcome.kind === 'workspace_missing') {
        return c.json(
          { error: 'Workspace no longer exists or changed during migration' },
          409,
        );
      }
      invalidatedRuntimeJids = outcome.result.runtimeJids.length;
      committedProfile = outcome.profile;
      break;
    } catch (err) {
      if (err instanceof WorkspaceMissingDuringMigrationError) {
        return c.json(
          {
            error: err.message,
            persisted: false,
          },
          409,
        );
      }
      if (!(err instanceof WorkspaceRuntimeQuiesceError)) throw err;
      logger.error(
        {
          err,
          jid,
          folder: existing.folder,
          agentProfileId: profile.id,
          persisted: err.persisted,
        },
        err.persisted
          ? 'Workspace Agent profile persisted but post-commit runtime cleanup failed'
          : 'Workspace Agent profile switch aborted before persistence',
      );
      return c.json(
        {
          error: err.persisted
            ? '工作区智能体配置已更新，但运行时清理失败；请重试相同请求'
            : '无法停止活动运行时；工作区智能体配置未更新',
          persisted: err.persisted,
          retryable: true,
          agent_profile_id: err.persisted ? profile.id : undefined,
        },
        503,
      );
    }
  }

  return c.json({
    success: true,
    agent_profile_id: committedProfile.id,
    agent_profile_name: committedProfile.name,
    agent_profile_version: committedProfile.version,
    interaction_mode: getWorkspaceInteractionMode(existing.folder),
    invalidated_runtime_jids: invalidatedRuntimeJids,
  });
});

// POST /api/groups/:jid/reset-owner — admin break-glass for a stuck IM owner.
// The IM owner-gate keys destructive commands on owner_im_id === sender. If the
// recorded owner leaves the group / switches account, nobody matches and
// /release_owner (owner-only) can't fire either, so owner-only commands lock up
// permanently. A platform admin can force-release here; the next user reclaims
// via /owner_mention (or DM auto-claim).
groupRoutes.post('/:jid/reset-owner', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const authUser = c.get('user') as AuthUser;
  if (authUser.role !== 'admin') {
    return c.json(
      { error: 'Only an admin can reset the workspace owner' },
      403,
    );
  }

  const jid = c.req.param('jid');
  const existing = getRegisteredGroup(jid);
  if (!existing) return c.json({ error: 'Group not found' }, 404);

  // Same transition as /release_owner — clearing the owner anchor + allowlist
  // and downgrading owner_mentioned → when_mentioned is the shared invariant
  // (see group-owner.ts): without the downgrade isGroupOwnerMessage returns
  // false for everyone once owner_im_id is gone and the bot goes silent
  // group-wide.
  const updated = releaseOwner(existing);
  persistGroupUpdate(jid, updated, deps.getRegisteredGroups());
  logger.info(
    { jid, adminId: authUser.id },
    'Workspace owner force-reset by admin (/reset-owner)',
  );
  return c.json({ success: true });
});

// GET /api/groups/:jid/delete-impact - 删除前检查渠道绑定
groupRoutes.get('/:jid/delete-impact', authMiddleware, (c) => {
  const jid = c.req.param('jid');
  const existing = getRegisteredGroup(jid);
  if (!existing) return c.json({ error: 'Group not found' }, 404);

  const authUser = c.get('user') as AuthUser;
  if (!canDeleteGroup({ id: authUser.id, role: authUser.role }, existing)) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (!jid.startsWith('web:')) {
    return c.json({ error: 'This group cannot be deleted here' }, 400);
  }
  if (isHostExecutionGroup(existing) && !hasHostExecutionPermission(authUser)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  return c.json(
    workspaceDeleteImpactPayload(collectWorkspaceDeleteBindings(jid, existing)),
  );
});

// DELETE /api/groups/:jid - 删除群组
groupRoutes.delete('/:jid', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const jid = c.req.param('jid');
  const existing = getRegisteredGroup(jid);
  if (!existing) return c.json({ error: 'Group not found' }, 404);

  const authUser = c.get('user') as AuthUser;
  if (!canDeleteGroup({ id: authUser.id, role: authUser.role }, existing)) {
    return c.json({ error: 'Group not found' }, 404);
  }

  // IM-prefixed groups (feishu:, telegram:, qq:, etc.) follow a separate
  // cleanup path. They share their folder with the owner's home workspace,
  // so we must NOT touch folder-scoped data (sessions, automations) or
  // the workspace directory.
  if (!jid.startsWith('web:')) {
    if (!getChannelType(jid)) {
      return c.json({ error: 'This group cannot be deleted' }, 403);
    }
    // Reuse the shared helper so the manual delete path also resets
    // imSendFailCounts / imHealthCheckFailCounts, matching the auto-cleanup
    // paths (bot removed / health check / send fail).
    if (deps.removeImGroupRecord) {
      deps.removeImGroupRecord(jid, 'Manually deleted via API');
    } else {
      deleteImGroupRecord(jid);
      delete deps.getRegisteredGroups()[jid];
    }
    deps.setLastAgentTimestamp(jid, { timestamp: '', id: '' });
    return c.json({ success: true });
  }

  if (isHostExecutionGroup(existing) && !hasHostExecutionPermission(authUser)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  const confirmedChannelUnbind = c.req.query('unbind_channels') === 'true';
  const initialBindingSummary = collectWorkspaceDeleteBindings(jid, existing);
  if (initialBindingSummary.hasChannelBindings && !confirmedChannelUnbind) {
    return c.json(
      {
        error: '该工作区绑定了 IM 群组，请先解绑后再删除。',
        requires_unbind_confirmation: true,
        ...workspaceDeleteImpactPayload(initialBindingSummary),
      },
      409,
    );
  }
  const confirmedWorktrees = confirmedWorktreeSessions(c);
  const initialWorktreeBlock = await workspaceWorktreeBlock(
    c,
    existing.folder,
    confirmedWorktrees,
  );
  if (initialWorktreeBlock) return initialWorktreeBlock;

  // Wait for container to fully stop before cleaning up its files.
  // Must include sibling JIDs (same folder) AND descendant virtual JIDs —
  // sessions (`{jid}#agent:{id}`) — mirroring clear-history. Otherwise those runners keep executing with their
  // cwd/session dirs deleted out from under them (container/process leak + ENOENT).
  const deleteSiblingJids = getJidsByFolder(existing.folder);
  const deleteDescendantJids = Array.from(
    new Set(deleteSiblingJids.flatMap((j) => deps.queue.listDescendantJids(j))),
  );
  const deleteStopJids = Array.from(
    new Set([jid, ...deleteSiblingJids, ...deleteDescendantJids]),
  );
  // Unlike an Agent identity mutation, deletion is destructive: work accepted
  // after this point must be parked across the entire serialization family and
  // then discarded after the DB/filesystem commit, never resumed against the
  // deleted workspace. The batch pause is intentionally acquired before the
  // first await so new sibling and virtual-descendant work cannot slip between
  // individual stopGroup calls.
  const deletePauseToken = deps.queue.pauseGroupsForMutation(deleteStopJids);
  let deleteCommitted = false;
  try {
    try {
      // Queued work is kept until the checks below pass: a refused delete
      // must leave the workspace's queues and usage-limit waits intact. Once
      // committed, discardGroupsAfterMutation below drops all of it.
      await stopFamilyKeepingWork(deps.queue, deleteStopJids);
    } catch (err) {
      logger.error(
        { jid, stopJids: deleteStopJids, err },
        'Failed to stop container before deleting group',
      );
      return c.json(
        { error: 'Failed to stop container, group not deleted' },
        500,
      );
    }

    // Binding APIs are independent from the message queue and may have changed
    // while runners were stopping. Re-read after the await so an unconfirmed
    // delete never absorbs a newly-created channel binding.
    const freshExisting = getRegisteredGroup(jid);
    if (!freshExisting) {
      return c.json({ error: 'Group not found' }, 404);
    }
    const freshBindingSummary = collectWorkspaceDeleteBindings(
      jid,
      freshExisting,
    );
    if (freshBindingSummary.hasChannelBindings && !confirmedChannelUnbind) {
      return c.json(
        {
          error: '该工作区新增了渠道绑定，请确认解绑后再删除。',
          requires_unbind_confirmation: true,
          ...workspaceDeleteImpactPayload(freshBindingSummary),
        },
        409,
      );
    }
    // Runners were still writing during the first check.
    const freshWorktreeBlock = await workspaceWorktreeBlock(
      c,
      freshExisting.folder,
      confirmedWorktrees,
    );
    if (freshWorktreeBlock) return freshWorktreeBlock;
    // A recorded directory is deleted only when it is exactly the one
    // HappyClaw made; otherwise nothing at all is deleted.
    const recordedWorkdir = getRecordedWorkdirRecord(freshExisting.folder);
    if (recordedWorkdir) {
      try {
        assertRecordedWorkdirRemovable(recordedWorkdir);
      } catch (err) {
        if (err instanceof UnsafeWorkdirError) {
          return c.json(unsafeWorkdirConflict(err), 409);
        }
        throw err;
      }
    }

    const channelUpdates: Array<{ jid: string; group: RegisteredGroup }> = [];
    deleteGroupData(jid, freshExisting.folder, {
      channelUpdates: () => {
        if (!confirmedChannelUnbind) return channelUpdates;
        for (const channelJid of freshBindingSummary.mountedChannelJids) {
          const channelGroup = getRegisteredGroup(channelJid);
          if (channelGroup) {
            channelUpdates.push({
              jid: channelJid,
              group: buildUnmountUpdate(channelGroup),
            });
          }
        }
        return channelUpdates;
      },
    });
    deleteCommitted = true;
    try {
      getAutomationService()?.onWorkspaceDeleted(jid);
    } catch (error) {
      logger.error(
        { jid, error },
        'Failed to drop the automations of a deleted workspace',
      );
    }

    const registeredGroups = deps.getRegisteredGroups();
    for (const update of channelUpdates) {
      if (registeredGroups[update.jid]) {
        registeredGroups[update.jid] = update.group;
      }
    }

    delete registeredGroups[jid];
    deps.setLastAgentTimestamp(jid, { timestamp: '', id: '' });

    removeFlowArtifacts(freshExisting.folder, recordedWorkdir);
    await releaseWorkspaceWorktrees(freshExisting.folder);

    logger.info(
      {
        jid,
        userId: authUser.id,
        channelBindingCount: freshBindingSummary.channelBindingCount,
        reroutedChannels: channelUpdates.length,
      },
      'Workspace deleted with confirmed channel cleanup',
    );

    return c.json({
      success: true,
      unbound_channel_count: channelUpdates.length,
    });
  } finally {
    if (deleteCommitted) {
      deps.queue.discardGroupsAfterMutation(deletePauseToken);
    } else {
      // Stop/DB failure leaves the workspace valid, so accepted work remains
      // legitimate and must drain once the failed delete releases its gate.
      deps.queue.resumeGroupsAfterMutation(deletePauseToken);
    }
  }
});

// POST /api/groups/:jid/stop - 停止当前运行的容器/进程
groupRoutes.post('/:jid/stop', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) return c.json({ error: 'Group not found' }, 404);
  const authUser = c.get('user') as AuthUser;
  if (!canAccessGroup({ id: authUser.id, role: authUser.role }, group)) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (
    !canModifyGroup({ id: authUser.id, role: authUser.role }, { ...group, jid })
  ) {
    return c.json({ error: 'Only the workspace owner can stop it' }, 403);
  }

  try {
    await deps.queue.stopGroup(jid);
    return c.json({ success: true });
  } catch (err) {
    logger.error({ jid, err }, 'Failed to stop group');
    return c.json({ error: 'Failed to stop container' }, 500);
  }
});

// POST /api/groups/:jid/interrupt - 中断当前查询（不杀容器）
groupRoutes.post('/:jid/interrupt', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const rawJid = c.req.param('jid');
  const jid = decodeURIComponent(rawJid);
  // Support virtual JIDs for conversation agents: {jid}#agent:{agentId}
  const agentSep = jid.indexOf('#agent:');
  const baseJid = agentSep >= 0 ? jid.slice(0, agentSep) : jid;
  const group = getRegisteredGroup(baseJid);
  if (!group) return c.json({ error: 'Group not found' }, 404);
  const authUser = c.get('user') as AuthUser;
  if (!canAccessGroup({ id: authUser.id, role: authUser.role }, group)) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (
    !canModifyGroup(
      { id: authUser.id, role: authUser.role },
      { ...group, jid: baseJid },
    )
  ) {
    return c.json({ error: 'Only the workspace owner can interrupt it' }, 403);
  }

  const interrupted = deps.queue.interruptQuery(jid, undefined, 'stop');
  if (interrupted) {
    // ── 立即 abort 飞书流式卡片 ──
    const session = getStreamingSession(jid);
    if (session?.isActive()) {
      session.abort('已停止').catch(() => {});
    }

    // Persist interrupt as a system marker so refresh/state-restore can
    // deterministically clear waiting even when no assistant reply exists.
    const messageId = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    try {
      ensureChatExists(jid);
      storeMessageDirect(
        messageId,
        jid,
        '__system__',
        'system',
        'query_interrupted',
        timestamp,
        true,
      );
      projectWebNewMessage(jid, {
        id: messageId,
        chat_jid: jid,
        sender: '__system__',
        sender_name: 'system',
        content: 'query_interrupted',
        timestamp,
        is_from_me: true,
      });
    } catch (err) {
      logger.warn(
        { jid, err },
        'Interrupt succeeded but failed to append system marker',
      );
    }
  }
  return c.json({ success: true, interrupted });
});

// POST /api/groups/:jid/reset-session - 重置会话上下文
// Body: { agentId: string } — the session to reset
groupRoutes.post('/:jid/reset-session', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) return c.json({ error: 'Group not found' }, 404);
  const authUser = c.get('user') as AuthUser;
  if (
    !canModifyGroup({ id: authUser.id, role: authUser.role }, { ...group, jid })
  ) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (isHostExecutionGroup(group) && !hasHostExecutionPermission(authUser)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as { agentId?: unknown };
  const agentId =
    typeof body?.agentId === 'string' && body.agentId ? body.agentId : null;
  if (!agentId) {
    return c.json({ error: 'Session required', code: 'session_required' }, 400);
  }
  const agent = getAgent(agentId);
  if (!agent || agent.kind !== 'conversation' || agent.chat_jid !== jid) {
    return c.json({ error: 'Agent not found' }, 404);
  }

  // The same reset as /clear: stops the session's runner, ends its queued
  // automation runs, clears its SDK session, writes the divider and moves the
  // cursor past it, then hands kept inputs (delegated reports) back.
  try {
    const { dividerMessageId } = await executeSessionReset(
      jid,
      group.folder,
      {
        queue: deps.queue,
        broadcast: projectWebNewMessage,
        setLastAgentTimestamp: deps.setLastAgentTimestamp,
      },
      agentId,
    );
    return c.json({ success: true, dividerMessageId });
  } catch (err) {
    logger.error(
      { jid, folder: group.folder, agentId, err },
      'Failed to reset session',
    );
    return c.json({ error: 'Failed to reset session' }, 500);
  }
});

// ─── 会话模型选择（聊天输入框的模型选择器） ──────────────────────────
// Session-level pick of a saved model configuration and, optionally, one of
// its models. No selection means the conversation follows the default: the
// Agent's model configuration (and model), else the global default, else the
// automatic pool of enabled configurations.

type ModelChoiceWorkspaceScope =
  | { error: Response }
  | { group: RegisteredGroup };

type SessionModelSelectionScope =
  | { error: Response }
  | { group: RegisteredGroup; agentId: string };

/** The workspace a model choice is read or made in, and the caller's right to. */
function resolveModelChoiceWorkspace(
  c: Context<{ Variables: Variables }>,
  requireModify: boolean,
): ModelChoiceWorkspaceScope {
  const jid = c.req.param('jid');
  const group = jid ? getRegisteredGroup(jid) : undefined;
  if (!jid || !group) {
    return { error: c.json({ error: 'Group not found' }, 404) };
  }
  const authUser = c.get('user') as AuthUser;
  const actor = { id: authUser.id, role: authUser.role };
  if (!canAccessGroup(actor, group)) {
    return { error: c.json({ error: 'Group not found' }, 404) };
  }
  if (requireModify && !canModifyGroup(actor, { ...group, jid })) {
    return {
      error: c.json(
        { error: 'Only the workspace owner can change the model' },
        403,
      ),
    };
  }
  if (isHostExecutionGroup(group) && !hasHostExecutionPermission(authUser)) {
    return {
      error: c.json(
        { error: 'Insufficient permissions for host execution mode' },
        403,
      ),
    };
  }
  return { group };
}

function resolveSessionModelSelectionScope(
  c: Context<{ Variables: Variables }>,
  agentIdInput: string | null | undefined,
  requireModify: boolean,
): SessionModelSelectionScope {
  const workspace = resolveModelChoiceWorkspace(c, requireModify);
  if ('error' in workspace) return workspace;
  // A model pick belongs to a session; a workspace has none.
  if (!agentIdInput) {
    return {
      error: c.json(
        { error: 'Session required', code: 'session_required' },
        400,
      ),
    };
  }
  const agent = getAgent(agentIdInput);
  if (!agent || agent.chat_jid !== c.req.param('jid')) {
    return { error: c.json({ error: 'Agent not found' }, 404) };
  }
  return { group: workspace.group, agentId: agentIdInput };
}

// GET /api/groups/:jid/model-options - 会话可选的模型（还没有会话时，例如新建会话）
groupRoutes.get('/:jid/model-options', authMiddleware, (c) => {
  const workspace = resolveModelChoiceWorkspace(c, false);
  if ('error' in workspace) return workspace.error;
  return c.json(
    buildSessionModelOptions(workspace.group, c.get('user') as AuthUser),
  );
});

// GET /api/groups/:jid/model-selection?agentId= - 读取会话模型选择
groupRoutes.get('/:jid/model-selection', authMiddleware, (c) => {
  const scope = resolveSessionModelSelectionScope(
    c,
    c.req.query('agentId'),
    false,
  );
  if ('error' in scope) return scope.error;
  return c.json(
    buildSessionModelSelectionView(
      scope.group,
      scope.agentId,
      c.get('user') as AuthUser,
    ),
  );
});

// GET /api/groups/:jid/context-usage?agentId= - 会话上下文占用（输入框旁的圆环）
groupRoutes.get('/:jid/context-usage', authMiddleware, async (c) => {
  const scope = resolveSessionModelSelectionScope(
    c,
    c.req.query('agentId'),
    false,
  );
  if ('error' in scope) return scope.error;
  return c.json(
    await readSessionContextUsage(scope.group.folder, scope.agentId),
  );
});

// PUT /api/groups/:jid/model-selection - 切换会话模型/推理档位（null 恢复默认）
groupRoutes.put('/:jid/model-selection', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const body = await c.req.json().catch(() => ({}));
  const parsed = SessionModelSelectionSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body' }, 400);
  }
  const scope = resolveSessionModelSelectionScope(c, parsed.data.agentId, true);
  if ('error' in scope) return scope.error;
  const { group, agentId } = scope;
  const authUser = c.get('user') as AuthUser;
  const checked = checkSessionModelChoice(group, parsed.data, authUser);
  if (!checked.ok) {
    return c.json(
      checked.rejection,
      checked.rejection.code === 'MODEL_CONFIG_NOT_FOUND' ? 404 : 400,
    );
  }
  const { modelConfigId, model, effort } = checked.choice;

  const jid = c.req.param('jid');
  // A warm runner keeps the provider environment it was spawned with; retire
  // it so the next message of this conversation starts on the new selection.
  const { previous, drained, liveUpdated } = saveSessionModelChoice({
    group,
    workspaceJid: jid,
    agentId,
    choice: checked.choice,
    updatedBy: authUser.id,
    runners: deps.queue,
  });
  logger.info(
    {
      jid,
      folder: group.folder,
      agentId,
      previous: previous?.modelConfigId ?? null,
      modelConfigId,
      model,
      effort,
      drained,
      liveUpdated,
    },
    'Session model selection updated',
  );
  return c.json({
    ...buildSessionModelSelectionView(group, agentId, authUser),
    drained,
    liveUpdated,
  });
});

// POST /api/groups/:jid/clear-history - 清除聊天历史
groupRoutes.post('/:jid/clear-history', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) return c.json({ error: 'Group not found' }, 404);
  const authUser = c.get('user') as AuthUser;
  if (
    !canModifyGroup({ id: authUser.id, role: authUser.role }, { ...group, jid })
  ) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (isHostExecutionGroup(group) && !hasHostExecutionPermission(authUser)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  const confirmedWorktrees = confirmedWorktreeSessions(c);
  const worktreeBlock = await workspaceWorktreeBlock(
    c,
    group.folder,
    confirmedWorktrees,
  );
  if (worktreeBlock) return worktreeBlock;

  // Collect all JIDs sharing the same folder (e.g., web:main + feishu groups)
  const siblingJids = getJidsByFolder(group.folder);
  const workspaceJids = siblingJids.filter((candidate) =>
    candidate.startsWith('web:'),
  );

  // Freeze the whole serialization family before the first await. Work arriving
  // during rebuild remains parked and runs against the fresh workspace after
  // the mutation gate is released.
  const descendantJids = Array.from(
    new Set(siblingJids.flatMap((j) => deps.queue.listDescendantJids(j))),
  );
  const stopJids = Array.from(
    new Set([jid, ...siblingJids, ...descendantJids]),
  );
  const pauseToken = deps.queue.pauseGroupsForMutation(stopJids);
  const automations = getAutomationService();
  let suspendedAutomationIds: string[] | null = null;
  let stagedReset: StagedWorkspaceReset | null = null;
  let databaseCommitted = false;
  try {
    // Automations pause first, so none fires into the workspace while it is
    // rebuilt; their queued and running runs end as cancelled before the
    // runners stop and the input rows are wiped. They resume either way.
    suspendedAutomationIds = automations
      ? workspaceJids.flatMap((workspaceJid) =>
          automations.suspendWorkspace(workspaceJid),
        )
      : [];

    // Stop every current Main/Session/Spawn runner before moving files,
    // keeping their queued work until the worktree check below passes.
    await stopFamilyKeepingWork(deps.queue, stopJids);
    // Runners were still writing during the first check.
    const dirty = await unconfirmedDirtyWorktrees(
      group.folder,
      confirmedWorktrees,
    );
    if (dirty.length > 0) throw new DirtyWorktreesError(dirty);
    // Refuse before any queued work is dropped; staging checks again.
    const recordedWorkdir = getRecordedWorkdirRecord(group.folder);
    if (recordedWorkdir) assertRecordedWorkdirRemovable(recordedWorkdir);
    // The rebuild goes ahead: work queued before it is dropped; work that
    // arrives during it stays parked and runs against the fresh workspace.
    await discardFamilyWork(deps.queue, stopJids);

    // Files are moved aside rather than deleted. The SQLite transaction below
    // either commits the whole rebuild or leaves the database untouched, in
    // which case catch restores these exact directories.
    stagedReset = stageWorkspaceResetForGroup(group.folder);
    const result = rebuildWorkspacePersistentState({
      groupFolder: group.folder,
      workspaceJids,
      siblingJids,
    });
    databaseCommitted = true;

    const cleanupFailures = stagedReset.commit();
    stagedReset = null;
    if (cleanupFailures.length > 0) {
      logger.warn(
        { jid, folder: group.folder, cleanupFailures },
        'Workspace rebuild committed but backup cleanup was incomplete',
      );
    }
    await releaseWorkspaceWorktrees(group.folder);
    for (const agentId of result.deletedAgentIds) {
      for (const workspaceJid of workspaceJids) {
        automations?.onSessionDeleted(`${workspaceJid}#agent:${agentId}`);
      }
    }

    // Refresh process-local projections only after the durable commit. A cache
    // refresh failure must not turn a successfully committed rebuild into a
    // misleading 500 response: the authoritative state is already in SQLite.
    try {
      for (const siblingJid of siblingJids) {
        deps.setLastAgentTimestamp(siblingJid, { timestamp: '', id: '' });
      }
      const deletedAgentIds = new Set(result.deletedAgentIds);
      const unboundCount = clearTargetAgentBindingsForDeletedAgents(
        deps.getRegisteredGroups(),
        deletedAgentIds,
        (targetJid, updated) => {
          setRegisteredGroup(targetJid, updated);
          deps.getRegisteredGroups()[targetJid] = updated;
          deps.clearImFailCounts?.(targetJid);
        },
      );
      if (unboundCount > 0) {
        logger.info(
          { jid, folder: group.folder, unboundCount },
          'Cleared IM agent bindings for rebuilt workspace',
        );
      }
    } catch (cacheRefreshError) {
      logger.warn(
        { jid, folder: group.folder, cacheRefreshError },
        'Workspace rebuild committed but process-local cache refresh failed',
      );
    }

    logger.info(
      {
        jid,
        folder: group.folder,
        siblingJids,
        deletedAgentCount: result.deletedAgentIds.length,
      },
      'Rebuilt workspace files, Memory, context and chat history',
    );
    return c.json({ success: true });
  } catch (err) {
    let rollbackError: unknown =
      err instanceof WorkspaceFilesystemRollbackError ? err : undefined;
    if (!databaseCommitted && stagedReset) {
      try {
        stagedReset.rollback();
        stagedReset = null;
      } catch (error) {
        rollbackError = error;
      }
    }
    if (err instanceof DirtyWorktreesError && !rollbackError) {
      return c.json(dirtyWorktreesConflict(err.dirty), 409);
    }
    if (err instanceof UnsafeWorkdirError && !rollbackError) {
      return c.json(unsafeWorkdirConflict(err), 409);
    }
    logger.error(
      {
        jid,
        folder: group.folder,
        stopJids,
        err,
        rollbackError,
      },
      'Workspace rebuild failed',
    );
    return c.json(
      {
        error: rollbackError
          ? 'Workspace rebuild failed and automatic rollback was incomplete'
          : 'Workspace rebuild failed; original data was restored',
      },
      500,
    );
  } finally {
    if (suspendedAutomationIds?.length) {
      try {
        automations?.restoreWorkspace(suspendedAutomationIds);
      } catch (error) {
        logger.error(
          { jid, folder: group.folder, error },
          'Failed to resume automations after workspace rebuild',
        );
      }
    }
    deps.queue.resumeGroupsAfterMutation(pauseToken);
  }
});

/**
 * Thumbnails, and automation inputs without their hidden run context; for a
 * guest also without token usage and cost, and hidden files.
 */
async function presentWebMessages<T extends NewMessage>(
  rows: T[],
  viewer: AuthUser,
): Promise<T[]> {
  const presented = await presentMessagesForWeb(
    rows.map(presentAutomationMessage),
  );
  return viewer.role === 'guest' ? presented.map(messageForGuest) : presented;
}

// GET /api/groups/:jid/messages - 获取消息历史
groupRoutes.get('/:jid/messages', authMiddleware, async (c) => {
  // Messages are per-user sensitive content.  Block intermediary caches and
  // browser HTTP cache; PWA service worker handles its own caching policy
  // explicitly (NetworkFirst with explicit invalidation on clear/delete).
  c.header('Cache-Control', 'private, no-store');

  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) {
    return c.json({ error: 'Group not found' }, 404);
  }

  const authUser = c.get('user') as AuthUser;
  // Read path: owners, plus guests holding an active grant (src/guest-access.ts).
  if (!canViewGroup({ id: authUser.id, role: authUser.role }, group)) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (isHostExecutionGroup(group) && !canViewHostGroup(authUser, group)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  const before = c.req.query('before');
  const after = c.req.query('after');
  const parseSequence = (value: string | undefined): number | undefined => {
    if (value === undefined || !/^\d+$/.test(value)) return undefined;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  };
  const beforeSequence = parseSequence(c.req.query('beforeSequence'));
  const afterSequence = parseSequence(c.req.query('afterSequence'));
  const agentIdParam = c.req.query('agentId');
  const limitRaw = parseInt(c.req.query('limit') || '50', 10);
  const limit = Math.min(
    Number.isFinite(limitRaw) ? Math.max(1, limitRaw) : 50,
    200,
  );

  // A session's history lives under its own address; the workspace JID is
  // no session.
  if (!agentIdParam) {
    return c.json({ error: 'Session required', code: 'session_required' }, 400);
  }
  const agent = getAgent(agentIdParam);
  if (!agent || agent.chat_jid !== jid) {
    return c.json({ error: 'Agent not found' }, 404);
  }

  const virtualJid = `${jid}#agent:${agentIdParam}`;
  const agentExposure = resolveTurnTraceExposure(group.folder, {
    agentKind: agent.kind,
  });
  const present = (rows: ReturnType<typeof getMessagesPage>) =>
    presentWebMessages(
      markMessagesWithTrace(
        attachSessionWorkflowRuns(rows, {
          groupFolder: group.folder,
          agentId: agentIdParam,
        }),
        agentExposure,
      ),
      authUser,
    );
  if (afterSequence !== undefined || after) {
    const rows = getMessagesAfter(virtualJid, after, limit + 1, afterSequence);
    const hasMoreAfter = rows.length > limit;
    const messages = await present(hasMoreAfter ? rows.slice(0, limit) : rows);
    // Older iOS clients detect delta support by the absence of hasMore.
    return c.json({ messages, hasMoreAfter });
  }
  const rows = getMessagesPage(virtualJid, before, limit + 1, beforeSequence);
  const hasMore = rows.length > limit;
  const messages = await present(hasMore ? rows.slice(0, limit) : rows);
  return c.json({ messages, hasMore });
});

// DELETE /api/groups/:jid/messages/:messageId - 删除单条持久聊天记录。
// This does not retract an input already admitted to a running model turn;
// interruption/reset are separate lifecycle operations.
groupRoutes.delete('/:jid/messages/:messageId', authMiddleware, (c) => {
  // Runtime session messages are stored under the virtual chat JID
  // `{workspaceJid}#agent:{sessionId}`, which is not a registered group. The
  // client sends the message's own chat_jid, so resolve the owning workspace
  // before the access check and keep deleting from the virtual JID the row
  // actually lives in.
  const chatJid = c.req.param('jid');
  const messageId = c.req.param('messageId');
  const agentSep = chatJid.indexOf('#agent:');
  const groupJid = agentSep >= 0 ? chatJid.slice(0, agentSep) : chatJid;
  const agentId =
    agentSep >= 0 ? chatJid.slice(agentSep + '#agent:'.length) : null;

  const physicalGroup = getRegisteredGroup(groupJid);
  if (!physicalGroup) {
    return c.json({ error: 'Group not found' }, 404);
  }
  const executionGroup = resolveMessageExecutionGroup(groupJid, physicalGroup);
  if (!executionGroup) return c.json({ error: 'Group not found' }, 404);

  const authUser = c.get('user') as AuthUser;
  if (
    !canAccessGroup({ id: authUser.id, role: authUser.role }, physicalGroup) ||
    !canAccessGroup({ id: authUser.id, role: authUser.role }, executionGroup)
  ) {
    return c.json({ error: 'Group not found' }, 404);
  }
  // Same host-execution gate as GET /:jid/messages and POST /:jid/clear-history:
  // a user who owns a host workspace but is no longer admin can neither read
  // nor bulk-clear its history, so single-message deletes must not stay open.
  if (
    isHostExecutionGroup(executionGroup) &&
    !hasHostExecutionPermission(authUser)
  ) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  if (agentId) {
    const agent = getAgent(agentId);
    if (!agent || agent.chat_jid !== groupJid) {
      return c.json({ error: 'Message not found' }, 404);
    }
  }

  // Ownership check: admin can delete any message, non-admin can only delete their own
  const msg = getMessage(chatJid, messageId);
  if (!msg) {
    return c.json({ error: 'Message not found' }, 404);
  }
  if (authUser.role !== 'admin') {
    // AI messages (is_from_me=1) cannot be deleted by non-admin
    // User messages can only be deleted by the sender
    if (msg.is_from_me === 1 || (msg.sender && msg.sender !== authUser.id)) {
      return c.json({ error: 'Permission denied' }, 403);
    }
  }

  const deleted = deleteMessage(chatJid, messageId);
  if (!deleted) {
    return c.json({ error: 'Message not found' }, 404);
  }

  projectWebMessageDeleted(chatJid, messageId);
  // Thumbnails are keyed by message id alone, so a later message reusing that
  // id would otherwise inherit a deleted message's cached image.
  invalidateThumbnails(messageId);

  return c.json({ success: true });
});

// GET /api/groups/:jid/messages/:messageId/attachments/:index/original
// The message list serves downscaled thumbnails so a page of image-heavy
// history stays small; the viewer pulls full resolution from here on demand.
groupRoutes.get(
  '/:jid/messages/:messageId/attachments/:index/original',
  authMiddleware,
  (c) => {
    // Same virtual-JID resolution as DELETE: runtime-session messages live
    // under `{workspaceJid}#agent:{sessionId}`, which is not a registered group.
    const chatJid = c.req.param('jid');
    const messageId = c.req.param('messageId');
    const indexRaw = c.req.param('index');
    const agentSep = chatJid.indexOf('#agent:');
    const groupJid = agentSep >= 0 ? chatJid.slice(0, agentSep) : chatJid;
    const agentId =
      agentSep >= 0 ? chatJid.slice(agentSep + '#agent:'.length) : null;

    if (!/^\d+$/.test(indexRaw)) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    const index = Number(indexRaw);

    const physicalGroup = getRegisteredGroup(groupJid);
    if (!physicalGroup) return c.json({ error: 'Group not found' }, 404);
    const executionGroup = resolveMessageExecutionGroup(
      groupJid,
      physicalGroup,
    );
    if (!executionGroup) return c.json({ error: 'Group not found' }, 404);

    const authUser = c.get('user') as AuthUser;
    if (
      !canViewGroup({ id: authUser.id, role: authUser.role }, physicalGroup) ||
      !canViewGroup({ id: authUser.id, role: authUser.role }, executionGroup)
    ) {
      return c.json({ error: 'Group not found' }, 404);
    }
    if (
      isHostExecutionGroup(executionGroup) &&
      !canViewHostGroup(authUser, executionGroup)
    ) {
      return c.json(
        { error: 'Insufficient permissions for host execution mode' },
        403,
      );
    }
    if (agentId) {
      const agent = getAgent(agentId);
      if (!agent || agent.chat_jid !== groupJid) {
        return c.json({ error: 'Message not found' }, 404);
      }
    }

    const original = readOriginalAttachment(
      getMessageAttachments(chatJid, messageId),
      index,
    );
    if (!original) return c.json({ error: 'Attachment not found' }, 404);

    // Originals are per-user content, so keep them out of shared caches.
    // A message's attachment never changes once stored, so the browser may
    // keep it for good: reopening the viewer must not re-fetch over the slow
    // public path (VPS + frp).
    c.header('Cache-Control', 'private, max-age=31536000, immutable');
    c.header('Content-Type', original.mimeType);
    return c.body(
      original.buffer.buffer.slice(
        original.buffer.byteOffset,
        original.buffer.byteOffset + original.buffer.byteLength,
      ) as ArrayBuffer,
    );
  },
);

// GET /api/groups/:jid/env - 获取容器环境变量配置
groupRoutes.get('/:jid/env', authMiddleware, (c) => {
  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) return c.json({ error: 'Group not found' }, 404);

  const user = c.get('user') as AuthUser;
  if (!canAccessGroup({ id: user.id, role: user.role }, group)) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (isHostExecutionGroup(group) && !hasHostExecutionPermission(user)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  // Check permissions: 与 PUT 对称收紧为 owner-only。`customEnv` 含
  // 第三方 token（GitHub / 自定义 API key 等），即使 toPublicContainerEnvForUser
  // 把 anthropic/openai 字段做了 mask，customEnv 仍是明文返回；shared
  // workspace 中持有 manage_group_env 的非 owner 不应能读 owner 的私密 env。
  if (
    user.role !== 'admin' &&
    !canModifyGroup({ id: user.id, role: user.role }, { ...group, jid })
  ) {
    return c.json(
      { error: 'Forbidden: only the workspace owner can read env' },
      403,
    );
  }
  if (
    user.role !== 'admin' &&
    (!user.permissions || !user.permissions.includes('manage_group_env'))
  ) {
    return c.json({ error: 'Insufficient permissions' }, 403);
  }

  const config = getContainerEnvConfig(group.folder);
  return c.json(toPublicContainerEnvForUser(config, user));
});

// PUT /api/groups/:jid/env - 更新容器环境变量配置
groupRoutes.put('/:jid/env', authMiddleware, async (c) => {
  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) return c.json({ error: 'Group not found' }, 404);

  const envUser = c.get('user') as AuthUser;
  if (!canAccessGroup({ id: envUser.id, role: envUser.role }, group)) {
    return c.json({ error: 'Group not found' }, 404);
  }
  if (isHostExecutionGroup(group) && !hasHostExecutionPermission(envUser)) {
    return c.json(
      { error: 'Insufficient permissions for host execution mode' },
      403,
    );
  }

  // Check permissions：owner-only。`manage_group_env` 是系统级权限但 envvar
  // 包含 anthropicAuthToken 等会让 agent 全部流量被劫持的字段，跨用户共享
  // 工作区里持有该权限的非 owner 不能改 owner 的 token。Admin 例外。
  if (
    envUser.role !== 'admin' &&
    !canModifyGroup({ id: envUser.id, role: envUser.role }, { ...group, jid })
  ) {
    return c.json(
      { error: 'Forbidden: only the workspace owner can modify env' },
      403,
    );
  }
  if (
    envUser.role !== 'admin' &&
    (!envUser.permissions || !envUser.permissions.includes('manage_group_env'))
  ) {
    return c.json({ error: 'Insufficient permissions' }, 403);
  }

  const body = await c.req.json().catch(() => ({}));
  const validation = ContainerEnvSchema.safeParse(body);
  if (!validation.success) {
    return c.json({ error: 'Invalid request body' }, 400);
  }

  const data = validation.data;

  // Validate customEnv keys/values to prevent env injection
  if (data.customEnv) {
    const envKeyRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
    for (const [key, value] of Object.entries(data.customEnv)) {
      if (!envKeyRe.test(key)) {
        return c.json(
          {
            error: `Invalid env key: "${key}". Keys must match [A-Za-z_][A-Za-z0-9_]*`,
          },
          400,
        );
      }
      if (/[\r\n\0]/.test(value)) {
        return c.json(
          {
            error: `Env value for "${key}" contains invalid control characters`,
          },
          400,
        );
      }
    }
  }

  const current = getContainerEnvConfig(group.folder);

  // Build updated config: only update fields that are explicitly provided
  const updated = { ...current };

  if (data.anthropicBaseUrl !== undefined)
    updated.anthropicBaseUrl = data.anthropicBaseUrl;
  if (data.anthropicAuthToken !== undefined)
    updated.anthropicAuthToken = data.anthropicAuthToken;
  if (data.anthropicApiKey !== undefined)
    updated.anthropicApiKey = data.anthropicApiKey;
  if (data.claudeCodeOauthToken !== undefined)
    updated.claudeCodeOauthToken = data.claudeCodeOauthToken;
  if (data.anthropicModel !== undefined)
    updated.anthropicModel = data.anthropicModel;
  if (data.customEnv !== undefined) updated.customEnv = data.customEnv;

  try {
    saveContainerEnvConfig(group.folder, updated);

    // Restart container so it picks up the new env immediately
    const deps = getWebDeps();
    if (deps) {
      await deps.queue.restartGroup(jid);
      logger.info(
        { jid, folder: group.folder },
        'Restarted container after env config update',
      );
    }

    return c.json(toPublicContainerEnvConfig(updated));
  } catch (err) {
    logger.error({ err }, 'Failed to save container env config');
    return c.json({ error: 'Failed to save config' }, 500);
  }
});

// --- MCP Configuration Routes ---

// GET /api/groups/:jid/mcp - 获取工作区 MCP 配置
groupRoutes.get('/:jid/mcp', authMiddleware, (c) => {
  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) return c.json({ error: 'Group not found' }, 404);

  const authUser = c.get('user') as AuthUser;
  if (!canAccessGroup({ id: authUser.id, role: authUser.role }, group)) {
    return c.json({ error: 'Group not found' }, 404);
  }

  return c.json({
    mcp_mode: group.mcp_mode ?? 'inherit',
    selected_mcps: group.selected_mcps ?? null,
  });
});

// PUT /api/groups/:jid/mcp - 更新工作区 MCP 配置
groupRoutes.put('/:jid/mcp', authMiddleware, async (c) => {
  const jid = c.req.param('jid');
  const group = getRegisteredGroup(jid);
  if (!group) return c.json({ error: 'Group not found' }, 404);

  const authUser = c.get('user') as AuthUser;
  if (!canAccessGroup({ id: authUser.id, role: authUser.role }, group)) {
    return c.json({ error: 'Group not found' }, 404);
  }

  const body = await c.req.json().catch(() => ({}));
  const mcp_mode = body.mcp_mode;
  const selected_mcps = body.selected_mcps;

  // Validate mcp_mode
  if (
    mcp_mode !== undefined &&
    mcp_mode !== 'inherit' &&
    mcp_mode !== 'custom'
  ) {
    return c.json({ error: 'Invalid mcp_mode' }, 400);
  }

  // Validate selected_mcps
  if (selected_mcps !== undefined && selected_mcps !== null) {
    if (!Array.isArray(selected_mcps)) {
      return c.json({ error: 'selected_mcps must be an array' }, 400);
    }
    for (const mcp of selected_mcps) {
      if (typeof mcp !== 'string') {
        return c.json({ error: 'selected_mcps must contain strings' }, 400);
      }
    }
  }

  // Reading the body yielded: write over the row as it is now, for whoever
  // may still change it.
  const fresh = getRegisteredGroup(jid);
  if (!fresh || !canAccessGroup(authUser, fresh)) {
    return c.json({ error: 'Group not found' }, 404);
  }
  const updatedGroup: RegisteredGroup = {
    ...fresh,
    mcp_mode: mcp_mode ?? fresh.mcp_mode ?? 'inherit',
    selected_mcps:
      selected_mcps !== undefined ? selected_mcps : fresh.selected_mcps,
  };

  setRegisteredGroup(jid, updatedGroup);

  return c.json({
    success: true,
    mcp_mode: updatedGroup.mcp_mode,
    selected_mcps: updatedGroup.selected_mcps,
  });
});

export default groupRoutes;
