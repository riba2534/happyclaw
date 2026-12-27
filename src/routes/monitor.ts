import { execFile, spawn } from 'child_process';
import path from 'path';
import readline from 'readline';
import { promisify } from 'util';

import { Hono } from 'hono';
import type { Variables } from '../web-context.js';
import { authMiddleware, systemConfigMiddleware } from '../middleware/auth.js';
import type { AuthUser, RegisteredGroup } from '../types.js';
import {
  isHostExecutionGroup,
  hasHostExecutionPermission,
  getWebDeps,
} from '../web-context.js';
import { canAccessGroup } from '../group-acl.js';
import {
  getAgentsByIds,
  getAllRegisteredGroups,
  getRegisteredGroup,
  getRouterState,
  getUserById,
  hasContainerModeGroups,
} from '../db.js';
import {
  getChannelOutboxItem,
  listUncertainChannelOutbox,
  resolveUncertainChannelOutbox,
} from '../channel-reliability-store.js';
import { CONTAINER_IMAGE } from '../config.js';
import {
  getDeploymentMode,
  isAdminHostOnlyEffective,
  isSingleUserHost,
} from '../deployment-mode.js';
import { getSystemSettings, getProviders } from '../runtime-config.js';
import { logger } from '../logger.js';
import { singleUserHostRefusal } from '../single-user-host-guard.js';
import { agentIdOfJid, stripVirtualJidSuffix } from '../utils.js';
import { createBuildInfoReader } from '../build-info.js';

const execFileAsync = promisify(execFile);

// --- Claude Code version cache ---

interface VersionInfo {
  host: string | null;
  container: string | null;
  latest: string | null;
}

let cachedVersions: {
  info: VersionInfo;
  fetchedAt: number;
  imageId: string | null;
} | null = null;
const VERSION_CACHE_TTL = 60 * 60 * 1000;

// Latest version cache (separate TTL, queried from npm registry)
let cachedLatestVersion: { version: string | null; fetchedAt: number } | null =
  null;
const LATEST_VERSION_CACHE_TTL = 30 * 60 * 1000; // 30min

/** Query latest Claude Code version from npm registry */
async function getLatestClaudeCodeVersion(): Promise<string | null> {
  const now = Date.now();
  if (
    cachedLatestVersion &&
    now - cachedLatestVersion.fetchedAt < LATEST_VERSION_CACHE_TTL
  ) {
    return cachedLatestVersion.version;
  }

  try {
    const { stdout } = await execFileAsync(
      'npm',
      ['view', '@anthropic-ai/claude-code', 'version'],
      { timeout: 15000 },
    );
    const version = stdout.trim() || null;
    cachedLatestVersion = { version, fetchedAt: now };
    return version;
  } catch {
    // Fallback: keep stale cache if available
    if (cachedLatestVersion) return cachedLatestVersion.version;
    cachedLatestVersion = { version: null, fetchedAt: now };
    return null;
  }
}

/** Get host Claude Code version via global `claude --version` CLI */
async function getHostClaudeCodeVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('claude', ['--version'], {
      timeout: 10000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

// /api/status 由前端 10 秒轮询；每次请求都 fork 一个 docker CLI 子进程
// （冷启 50-200ms、生产实测 33-90ms）纯属浪费。镜像 ID 30 秒内视为不变。
const DOCKER_IMAGE_ID_TTL_MS = 30_000;
let cachedDockerImageId: { id: string | null; fetchedAt: number } | null = null;

async function getDockerImageId(): Promise<string | null> {
  // Single-user host mode never runs Docker: no image, so no container
  // version probe either.
  if (isSingleUserHost()) return null;
  const now = Date.now();
  if (
    cachedDockerImageId &&
    now - cachedDockerImageId.fetchedAt < DOCKER_IMAGE_ID_TTL_MS
  ) {
    return cachedDockerImageId.id;
  }
  let id: string | null = null;
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['images', CONTAINER_IMAGE, '--format', '{{.ID}}'],
      { timeout: 10000 },
    );
    id = stdout.trim() || null;
  } catch {
    id = null;
  }
  cachedDockerImageId = { id, fetchedAt: now };
  return id;
}

/** Get container Claude Code version from Docker image */
async function getContainerClaudeCodeVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'docker',
      [
        'run',
        '--rm',
        '--entrypoint',
        '/app/node_modules/.bin/claude',
        CONTAINER_IMAGE,
        '--version',
      ],
      { timeout: 30000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

let versionsInFlight: Promise<VersionInfo> | null = null;

/** Shared across concurrent requests so a cold cache spawns one probe set. */
function getClaudeCodeVersions(): Promise<VersionInfo> {
  versionsInFlight ??= fetchClaudeCodeVersions().finally(() => {
    versionsInFlight = null;
  });
  return versionsInFlight;
}

async function fetchClaudeCodeVersions(): Promise<VersionInfo> {
  const now = Date.now();
  const imageId = await getDockerImageId();

  // Return cached if same image and within TTL
  if (
    cachedVersions &&
    cachedVersions.imageId === imageId &&
    now - cachedVersions.fetchedAt < VERSION_CACHE_TTL
  ) {
    return cachedVersions.info;
  }

  // Fetch all versions concurrently
  const [host, container, latest] = await Promise.all([
    getHostClaudeCodeVersion(),
    imageId ? getContainerClaudeCodeVersion() : Promise.resolve(null),
    getLatestClaudeCodeVersion(),
  ]);
  const info: VersionInfo = { host, container, latest };

  cachedVersions = { info, fetchedAt: now, imageId };
  return info;
}

// --- Docker image pull state ---

let pullState: {
  pulling: boolean;
  startedAt: number | null;
  startedBy: string | null;
  logs: string[];
  result: { success: boolean; error?: string } | null;
} = {
  pulling: false,
  startedAt: null,
  startedBy: null,
  logs: [],
  result: null,
};

// --- Dependency injection (avoid circular imports) ---

let broadcastLog: ((line: string) => void) | null = null;
let broadcastComplete: ((success: boolean, error?: string) => void) | null =
  null;

export function injectMonitorDeps(deps: {
  broadcastDockerPullLog: (line: string) => void;
  broadcastDockerPullComplete: (success: boolean, error?: string) => void;
}) {
  broadcastLog = deps.broadcastDockerPullLog;
  broadcastComplete = deps.broadcastDockerPullComplete;
}

const monitorRoutes = new Hono<{ Variables: Variables }>();

// 与 web.ts 的静态资源根一致（按进程 cwd 解析）。
const buildInfoReader = createBuildInfoReader(path.resolve('./web/dist'));

// GET /api/build - 当前部署的前端构建标识（无认证）
// 已打开的旧页面据此发现「前端已更新」。每次请求都读 dist/build.json 的最新
// 状态，不在启动时固定：本机部署只重建前端、不重启后端。
monitorRoutes.get('/build', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(buildInfoReader.read() ?? { id: null, builtAt: null });
});

// GET /api/health - 健康检查（无认证）
monitorRoutes.get('/health', async (c) => {
  const checks = {
    database: false,
    queue: false,
    uptime: 0,
  };

  let healthy = true;

  // 检查数据库连通性
  try {
    getRouterState('last_timestamp');
    checks.database = true;
  } catch (err) {
    healthy = false;
    logger.warn({ err }, '健康检查：数据库连接失败');
  }

  // 检查队列状态
  try {
    const deps = getWebDeps();
    if (deps && deps.queue) {
      checks.queue = true;
    } else {
      healthy = false;
    }
  } catch (err) {
    healthy = false;
    logger.warn({ err }, '健康检查：队列不可用');
  }

  // 进程运行时间
  checks.uptime = Math.floor(process.uptime());

  const status = healthy ? 'healthy' : 'unhealthy';
  const statusCode = healthy ? 200 : 503;

  return c.json({ status, checks }, statusCode);
});

async function checkDockerImageExists(): Promise<boolean> {
  // Skip Docker check entirely when no groups use container mode
  if (!hasContainerModeGroups()) return false;
  return Boolean(await getDockerImageId());
}

/** Admin diagnostics cover all lanes, but labels and links require workspace access. */
function canReadWorkspace(user: AuthUser, group: RegisteredGroup, jid: string) {
  return (
    (!isHostExecutionGroup(group) || hasHostExecutionPermission(user)) &&
    canAccessGroup(user, { ...group, jid })
  );
}

function canSeeLane(user: AuthUser, laneJid: string): boolean {
  if (hasHostExecutionPermission(user)) return true;
  const jid = stripVirtualJidSuffix(laneJid);
  const group = getRegisteredGroup(jid);
  return !!group && canReadWorkspace(user, group, jid);
}

// Runner identifiers embed the folder between the prefix and the session or
// timestamp. Keep the diagnostic suffix without exposing a chat route.
function monitorProcessName(name: string | null, hiddenFolder?: string | null) {
  if (!name || !hiddenFolder) return name;
  const folder = name.startsWith('happyclaw-')
    ? hiddenFolder.replace(/[^a-zA-Z0-9-]/g, '-')
    : hiddenFolder;
  return name.replace(`-${folder}-`, '-…-');
}

// GET /api/status/groups - 仅返回队列中的运行状态。
// 聊天页恢复运行状态（挂载、WS 重连）只需要这些字段；完整的 /api/status
// 还会做 Docker/版本探测，缓存冷时要数秒，不适合放在聊天路径上。
monitorRoutes.get('/status/groups', authMiddleware, (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);
  const authUser = c.get('user') as AuthUser;
  const groups = deps.queue
    .getStatus()
    .groups.filter((g) => canSeeLane(authUser, g.jid));
  return c.json({
    groups: groups.map((g) => ({
      jid: g.jid,
      active: g.active,
      pendingMessages: g.pendingMessages,
      queryInFlight: g.queryInFlight,
      queryId: g.queryId,
    })),
  });
});

// GET /api/status - 获取系统状态
monitorRoutes.get('/status', authMiddleware, async (c) => {
  const deps = getWebDeps();
  if (!deps) return c.json({ error: 'Server not initialized' }, 500);

  const authUser = c.get('user') as AuthUser;
  const isAdmin = hasHostExecutionPermission(authUser);
  // Single-user host mode runs no Docker probe and reports Docker as n/a.
  const singleUserHost = isSingleUserHost();
  const dockerRequired = singleUserHost ? null : hasContainerModeGroups();
  const dockerImageExists = singleUserHost
    ? null
    : dockerRequired
      ? await checkDockerImageExists()
      : false;
  const claudeCodeVersions = isAdmin
    ? await getClaudeCodeVersions()
    : undefined;
  const systemSettings = getSystemSettings();

  // Take one snapshot after the slow probes. An admin can inspect other users'
  // processes without gaining access to their workspaces or session titles.
  const queueStatus = deps.queue.getStatus();
  const allRegistered = getAllRegisteredGroups();
  const providerNameMap = new Map(getProviders().map((p) => [p.id, p.name]));
  const sessionIds = new Set<string>();
  const creatorIds = new Set<string>();
  const lanes = [];
  for (const g of queueStatus.groups) {
    const baseJid = stripVirtualJidSuffix(g.jid);
    const reg = allRegistered[baseJid];
    const workspace =
      reg && canReadWorkspace(authUser, reg, baseJid) ? reg : null;
    if (!isAdmin && !workspace) continue;
    const sessionId = workspace ? agentIdOfJid(g.jid) : null;
    if (sessionId) sessionIds.add(sessionId);
    if (reg?.created_by) creatorIds.add(reg.created_by);
    lanes.push({ g, baseJid, reg, workspace, sessionId });
  }
  const agents = getAgentsByIds([...sessionIds]);
  const userNameMap = new Map<string, string>();
  for (const uid of creatorIds) {
    const user = getUserById(uid);
    if (user?.username) userNameMap.set(uid, user.username);
  }

  const enrichedGroups = lanes.map(
    ({ g, baseJid, reg, workspace, sessionId }) => {
      const agent = sessionId ? agents.get(sessionId) : undefined;
      const session =
        agent?.kind === 'conversation' &&
        baseJid.startsWith('web:') &&
        agent.chat_jid === baseJid &&
        agent.group_folder === workspace?.folder
          ? agent
          : null;
      const workspaceFolder = session?.group_folder ?? null;
      const processFolder = g.groupFolder ?? reg?.folder;
      const hiddenFolder =
        processFolder === workspaceFolder ? null : processFolder;
      // Prefer the running process when the workspace configuration has changed.
      const host = g.containerName
        ? g.containerName.startsWith('host-')
        : g.displayName?.startsWith('host-') ||
          (reg && isHostExecutionGroup(reg));
      return {
        ...g,
        groupFolder: hiddenFolder ? null : g.groupFolder,
        containerName: monitorProcessName(g.containerName, hiddenFolder),
        displayName: monitorProcessName(g.displayName, hiddenFolder),
        workspaceName: workspace?.name ?? null,
        workspaceFolder,
        sessionId: session?.id ?? null,
        sessionName: session?.name.trim() || null,
        executionMode: host ? 'host' : 'container',
        ownerUsername: reg?.created_by
          ? (userNameMap.get(reg.created_by) ?? null)
          : null,
        selectedProviderName: g.selectedProviderId
          ? (providerNameMap.get(g.selectedProviderId) ?? null)
          : null,
      };
    },
  );

  // Members see only the load from their own container workspaces.
  const activeContainers = isAdmin
    ? queueStatus.activeContainerCount
    : enrichedGroups.filter((g) => g.active && g.executionMode === 'container')
        .length;
  let queueLength = queueStatus.waitingCount;
  if (!isAdmin) {
    const waiting = new Set(queueStatus.waitingGroupJids);
    queueLength = enrichedGroups.filter((g) => waiting.has(g.jid)).length;
  }

  return c.json({
    activeContainers,
    activeHostProcesses: isAdmin
      ? queueStatus.activeHostProcessCount
      : undefined,
    activeTotal: isAdmin ? queueStatus.activeCount : activeContainers,
    maxConcurrentContainers: systemSettings.maxConcurrentContainers,
    queueLength,
    uptime: Math.floor(process.uptime()),
    groups: enrichedGroups,
    dockerImageExists,
    dockerRequired,
    adminHostOnlyMode: isAdmin ? isAdminHostOnlyEffective() : undefined,
    deploymentMode: getDeploymentMode(),
    dockerPullInProgress: singleUserHost ? null : pullState.pulling,
    claudeCodeVersions,
    dockerPullLogs:
      isAdmin && !singleUserHost && pullState.pulling
        ? pullState.logs.slice(-50)
        : undefined,
    dockerPullResult: isAdmin
      ? singleUserHost
        ? null
        : pullState.result
      : undefined,
  });
});

// Provider selection is owned by the top-level Agent. Keep the retired route
// explicit so stale admin pages fail visibly instead of pretending a one-shot
// Workspace override took effect.
monitorRoutes.post(
  '/status/groups/:folder/switch-provider',
  authMiddleware,
  systemConfigMiddleware,
  (c) =>
    c.json(
      {
        error: '工作区不能单独切换模型；请在所属智能体配置中选择模型配置',
      },
      409,
    ),
);

// GET /api/status/channel-outbox/uncertain - 列出待人工确认的投递
//
// An outbox row goes `uncertain` when the send started but its provider ACK
// was lost. That fences the whole turn: a sibling row could duplicate a
// message the provider already accepted. Only a human can inspect the target
// chat and decide, so this pair of endpoints is the fence's release — without
// them the turn can never complete and the row is unreachable.
monitorRoutes.get(
  '/status/channel-outbox/uncertain',
  authMiddleware,
  systemConfigMiddleware,
  async (c) => {
    const limitParam = Number(c.req.query('limit') ?? '100');
    const items = listUncertainChannelOutbox(
      Number.isFinite(limitParam) ? limitParam : 100,
    );
    // Payload is deliberately omitted: it carries user message content, and
    // the operator only needs identity plus routing to reconcile.
    return c.json({
      items: items.map((item) => ({
        id: item.id,
        turnRunId: item.turnRunId,
        kind: item.kind,
        ordinal: item.ordinal,
        revision: item.revision,
        provider: item.provider,
        accountId: item.accountId,
        chatId: item.chatId,
        attempt: item.attempt,
        error: item.error,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
      total: items.length,
    });
  },
);

// POST /api/status/channel-outbox/:id/resolve - 人工裁决一条待确认投递
monitorRoutes.post(
  '/status/channel-outbox/:id/resolve',
  authMiddleware,
  systemConfigMiddleware,
  async (c) => {
    const id = c.req.param('id');
    let body: {
      resolution?: unknown;
      expectedRevision?: unknown;
      providerMessageId?: unknown;
      error?: unknown;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    if (body.resolution !== 'delivered' && body.resolution !== 'failed') {
      return c.json(
        { error: "resolution must be 'delivered' or 'failed'" },
        400,
      );
    }
    const expectedRevision = Number(body.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      return c.json(
        { error: 'expectedRevision (non-negative integer) is required' },
        400,
      );
    }
    if (
      body.resolution === 'delivered' &&
      (typeof body.providerMessageId !== 'string' || !body.providerMessageId)
    ) {
      return c.json(
        {
          error:
            "providerMessageId (string) is required when resolution is 'delivered'",
        },
        400,
      );
    }

    const existing = getChannelOutboxItem(id);
    if (!existing) return c.json({ error: 'Outbox item not found' }, 404);
    if (existing.status !== 'uncertain') {
      return c.json(
        {
          error: `Outbox item is '${existing.status}', not 'uncertain'`,
          status: existing.status,
        },
        409,
      );
    }

    const resolved =
      body.resolution === 'delivered'
        ? resolveUncertainChannelOutbox(id, expectedRevision, {
            resolution: 'delivered',
            providerMessageId: body.providerMessageId as string,
          })
        : resolveUncertainChannelOutbox(id, expectedRevision, {
            resolution: 'failed',
            error:
              typeof body.error === 'string' && body.error
                ? body.error
                : 'Operator marked this delivery as failed',
          });
    if (!resolved) {
      // Lost the compare-and-set: someone else resolved it, or the caller's
      // revision is stale. Never retry blindly — re-read and decide again.
      return c.json(
        {
          error:
            'Outbox item changed since it was read; re-read it and retry with the current revision',
          currentRevision: getChannelOutboxItem(id)?.revision ?? null,
        },
        409,
      );
    }

    const authUser = c.get('user') as AuthUser;
    logger.warn(
      {
        outboxItemId: id,
        turnRunId: existing.turnRunId,
        resolution: body.resolution,
        resolvedBy: authUser.username,
      },
      'Uncertain channel outbox item resolved by operator',
    );
    return c.json({ ok: true, id, resolution: body.resolution });
  },
);

// POST /api/docker/pull - 拉取 GitHub Actions 发布的镜像（仅 admin，异步 + WS 进度）
monitorRoutes.post(
  '/docker/pull',
  authMiddleware,
  systemConfigMiddleware,
  async (c) => {
    if (isSingleUserHost()) {
      return singleUserHostRefusal(c, '单人宿主机模式不使用 Docker。');
    }
    if (pullState.pulling) {
      return c.json(
        {
          error: 'Docker image pull already in progress',
          startedAt: pullState.startedAt,
          startedBy: pullState.startedBy,
        },
        409,
      );
    }

    const authUser = c.get('user') as AuthUser;

    pullState = {
      pulling: true,
      startedAt: Date.now(),
      startedBy: authUser.username,
      logs: [],
      result: null,
    };
    logger.info(
      { image: CONTAINER_IMAGE, startedBy: authUser.username },
      'Docker image pull requested via API',
    );

    // Runtime hosts only consume immutable output from the registry. Image
    // compilation is exclusively owned by .github/workflows/docker-publish.yml.
    const proc = spawn('docker', ['pull', CONTAINER_IMAGE], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;

    const finish = (success: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      pullState.pulling = false;
      pullState.result = { success, error };
      if (success) {
        cachedDockerImageId = null;
        cachedVersions = null;
        logger.info({ image: CONTAINER_IMAGE }, 'Docker image pull completed');
      } else {
        logger.error(
          { image: CONTAINER_IMAGE, error },
          'Docker image pull failed',
        );
      }
      broadcastComplete?.(success, error);
    };

    // 10-minute timeout
    const timeout = setTimeout(
      () => {
        proc.kill('SIGKILL');
        const errMsg = 'Docker image pull timed out after 10 minutes';
        logger.error(errMsg);
        broadcastLog?.(errMsg);
        finish(false, errMsg);
      },
      10 * 60 * 1000,
    );

    const pushLine = (line: string) => {
      pullState.logs.push(line);
      // Keep last 200 lines in memory
      if (pullState.logs.length > 200) {
        pullState.logs = pullState.logs.slice(-200);
      }
      broadcastLog?.(line);
    };

    // Read stdout and stderr line by line
    if (proc.stdout) {
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', pushLine);
    }
    if (proc.stderr) {
      const rl = readline.createInterface({ input: proc.stderr });
      rl.on('line', pushLine);
    }

    proc.on('close', (code) => {
      clearTimeout(timeout);
      const success = code === 0;
      const error = success
        ? undefined
        : `Docker pull exited with code ${code}`;
      finish(success, error);
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      finish(false, err.message);
    });

    // Return immediately with 202 Accepted
    return c.json(
      {
        accepted: true,
        message:
          'Docker image pull started. Progress will be streamed via WebSocket.',
      },
      202,
    );
  },
);

export default monitorRoutes;
