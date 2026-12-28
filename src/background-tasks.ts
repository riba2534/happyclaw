import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { StreamEvent } from './stream-event.types.js';

export type BackgroundTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface BackgroundTaskSubagentTool {
  toolUseId: string;
  toolName: string;
  skillName?: string;
  toolInputSummary?: string;
  elapsedSeconds?: number;
}

export interface BackgroundTaskSubagentTrace {
  activeTools: BackgroundTaskSubagentTool[];
  recentTools: Array<{ id: string; text: string; kind: 'tool' | 'skill' }>;
  thinkingTail: string;
  textTail: string;
  finalResult?: string;
}

export interface PublicBackgroundTask {
  id: string;
  taskType: string;
  subagentType?: string;
  title: string;
  command?: string;
  status: BackgroundTaskStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  summary?: string;
  hasOutputFile: boolean;
  hasLiveOutput?: boolean;
  hasSubagentTrace?: boolean;
  lastToolName?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}

interface InternalBackgroundTask extends PublicBackgroundTask {
  outputFile?: string;
  sdkTaskId?: string;
  subagentTrace?: BackgroundTaskSubagentTrace;
}

export interface BackgroundTaskOutputTail {
  text: string;
  truncated: boolean;
  totalBytes: number;
  missing?: boolean;
  binary?: boolean;
  waiting?: boolean;
  liveSource?: 'file' | 'sdk_control';
  subagentTrace?: BackgroundTaskSubagentTrace;
}

const MAX_TASKS_PER_SESSION = 30;
const MAX_TRACKED_SESSIONS = 200;
const MAX_PRIVATE_IDS_PER_SESSION = 2000;
const MAX_COMMAND_CHARS = 4000;
const MAX_SUMMARY_CHARS = 500;
const MAX_TITLE_CHARS = 200;
const DEFAULT_TAIL_BYTES = 65_536;
const MAX_SUBAGENT_TEXT_TAIL = 8_000;
const MAX_SUBAGENT_THINKING_TAIL = 4_000;
const MAX_SUBAGENT_FINAL_RESULT = 16_000;
const MAX_SUBAGENT_ACTIVE_TOOLS = 10;
const MAX_SUBAGENT_RECENT_TOOLS = 20;
const SAFE_SDK_TASK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TASK_OUTPUT_IPC_SUBDIR = 'task-output';

export const TERMINAL_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'killed',
  'stopped',
  'aborted',
]);

const SUBAGENT_TASK_TYPES = new Set([
  'local_agent',
  'remote_agent',
  'in_process_teammate',
]);

const sessionTasks = new Map<string, Map<string, InternalBackgroundTask>>();
// Privacy outlives the bounded list, including late frames after completion.
const sessionPrivateBackgroundTaskIds = new Map<string, Set<string>>();

export function isSessionPrivateBackgroundTask(
  runtimeJid: string,
  taskId: string,
): boolean {
  return sessionPrivateBackgroundTaskIds.get(runtimeJid)?.has(taskId) ?? false;
}

export function isPrivateBackgroundStreamEvent(
  runtimeJid: string,
  event: StreamEvent,
): boolean {
  return (
    event.isBackground === true ||
    event.taskPatch?.is_backgrounded === true ||
    [event.parentToolUseId, event.taskId, event.toolUseId].some(
      (id) => id && isSessionPrivateBackgroundTask(runtimeJid, id),
    )
  );
}

export function isTaskLifecycleEvent(event: StreamEvent): boolean {
  return (
    event.eventType === 'task_start' ||
    event.eventType === 'task_progress' ||
    event.eventType === 'task_updated' ||
    event.eventType === 'task_notification'
  );
}

/** Turn traces are readable by workspace guests, including after reconnect. */
export function streamEventForSharedTrace(
  runtimeJid: string,
  event: StreamEvent,
): StreamEvent | null {
  if (isPrivateBackgroundStreamEvent(runtimeJid, event)) return null;
  const stripInput =
    isTaskLifecycleEvent(event) && event.toolInput !== undefined;
  if (
    !stripInput &&
    event.outputFile === undefined &&
    event.sdkTaskId === undefined &&
    event.taskResult === undefined
  )
    return event;
  const {
    outputFile: _file,
    sdkTaskId: _sdk,
    taskResult: _result,
    ...shared
  } = event;
  if (stripInput) delete shared.toolInput;
  return shared;
}

function rememberPrivateIds(runtimeJid: string, event: StreamEvent): void {
  if (!event.taskId && !event.toolUseId) return;
  let ids = sessionPrivateBackgroundTaskIds.get(runtimeJid);
  if (!ids) {
    ids = new Set();
    sessionPrivateBackgroundTaskIds.set(runtimeJid, ids);
  }
  if (event.taskId) ids.add(event.taskId);
  if (event.toolUseId) ids.add(event.toolUseId);
  if (ids.size > MAX_PRIVATE_IDS_PER_SESSION) {
    const tasks = sessionTasks.get(runtimeJid);
    for (const id of ids) {
      if (tasks?.get(id)?.status !== 'running') ids.delete(id);
      if (ids.size <= MAX_PRIVATE_IDS_PER_SESSION) break;
    }
  }
  // Nested tools can have private IDs without any public task rows.
  if (sessionPrivateBackgroundTaskIds.size > MAX_TRACKED_SESSIONS)
    pruneTrackedSessions(runtimeJid);
}

let recentToolSeq = 0;

export function isSubagentTaskType(taskType: string): boolean {
  return SUBAGENT_TASK_TYPES.has(taskType);
}

export function supportsLiveSdkTaskOutput(taskType: string): boolean {
  return (
    taskType === 'local_bash' ||
    taskType === 'monitor' ||
    taskType.startsWith('monitor_')
  );
}

function allowedOutputTempRoots(): string[] {
  const candidates = [os.tmpdir(), '/tmp', '/private/tmp'];
  const roots = new Set<string>();
  for (const dir of candidates) {
    try {
      roots.add(fs.realpathSync(dir));
    } catch {
      roots.add(path.resolve(dir));
    }
  }
  return [...roots];
}

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveSafeTempOutputFile(
  filePath: string,
): { real: string; stat: fs.Stats } | null {
  if (!path.isAbsolute(filePath) || filePath.includes('\0')) return null;
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
  let real: string;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    return null;
  }
  const roots = allowedOutputTempRoots();
  if (!roots.some((root) => isPathInsideDir(real, root))) return null;
  return { real, stat: lstat };
}

function pruneTrackedSessions(recordingJid?: string): void {
  const idle = (jid: string) =>
    jid !== recordingJid &&
    ![...(sessionTasks.get(jid)?.values() ?? [])].some(
      (task) => task.status === 'running',
    );
  for (const jid of sessionTasks.keys()) {
    if (sessionTasks.size <= MAX_TRACKED_SESSIONS) break;
    if (idle(jid)) {
      sessionTasks.delete(jid);
      sessionPrivateBackgroundTaskIds.delete(jid);
    }
  }
  for (const jid of sessionPrivateBackgroundTaskIds.keys()) {
    if (sessionPrivateBackgroundTaskIds.size <= MAX_TRACKED_SESSIONS) break;
    if (idle(jid)) sessionPrivateBackgroundTaskIds.delete(jid);
  }
}

function isRunning(status: BackgroundTaskStatus): boolean {
  return status === 'running';
}

function mapTerminalStatus(
  status: string | undefined,
): Exclude<BackgroundTaskStatus, 'running'> {
  if (status === 'completed') return 'completed';
  if (status === 'stopped' || status === 'killed') return 'stopped';
  return 'failed';
}

function traceHasContent(
  trace: BackgroundTaskSubagentTrace | undefined,
): boolean {
  if (!trace) return false;
  return (
    trace.activeTools.length > 0 ||
    trace.recentTools.length > 0 ||
    trace.thinkingTail.length > 0 ||
    trace.textTail.length > 0 ||
    Boolean(trace.finalResult)
  );
}

function toPublic(task: InternalBackgroundTask): PublicBackgroundTask {
  const hasLiveOutput =
    Boolean(task.sdkTaskId) && supportsLiveSdkTaskOutput(task.taskType);
  const hasSubagentTrace = traceHasContent(task.subagentTrace);
  return {
    id: task.id,
    taskType: task.taskType,
    ...(task.subagentType ? { subagentType: task.subagentType } : {}),
    title: task.title,
    ...(task.command ? { command: task.command } : {}),
    status: task.status,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...(task.summary ? { summary: task.summary } : {}),
    hasOutputFile: Boolean(task.outputFile),
    ...(hasLiveOutput ? { hasLiveOutput: true } : {}),
    ...(hasSubagentTrace ? { hasSubagentTrace: true } : {}),
    ...(task.lastToolName ? { lastToolName: task.lastToolName } : {}),
    ...(task.usage ? { usage: task.usage } : {}),
  };
}

function sortTasks(
  map: Map<string, InternalBackgroundTask>,
): PublicBackgroundTask[] {
  const running: InternalBackgroundTask[] = [];
  const ended: InternalBackgroundTask[] = [];
  for (const task of map.values()) {
    if (isRunning(task.status)) running.push(task);
    else ended.push(task);
  }
  running.sort((a, b) => a.startedAt - b.startedAt);
  ended.sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt));
  return [...running, ...ended].map(toPublic);
}

function pruneSessionMap(map: Map<string, InternalBackgroundTask>): void {
  if (map.size <= MAX_TASKS_PER_SESSION) return;
  const ended = [...map.values()]
    .filter((t) => !isRunning(t.status))
    .sort((a, b) => (a.endedAt ?? a.updatedAt) - (b.endedAt ?? b.updatedAt));
  for (const task of ended) {
    if (map.size <= MAX_TASKS_PER_SESSION) return;
    map.delete(task.id);
  }
  // If still above cap (extreme case: >30 running), drop oldest running.
  const remaining = [...map.values()].sort((a, b) => a.startedAt - b.startedAt);
  for (const task of remaining) {
    if (map.size <= MAX_TASKS_PER_SESSION) return;
    map.delete(task.id);
  }
}

function extractCommand(event: StreamEvent): string | undefined {
  const raw =
    event.toolInput &&
    typeof event.toolInput === 'object' &&
    typeof (event.toolInput as Record<string, unknown>).command === 'string'
      ? ((event.toolInput as Record<string, unknown>).command as string).trim()
      : '';
  return raw ? raw.slice(0, MAX_COMMAND_CHARS) : undefined;
}

function clip(value: string | undefined, max: number): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : undefined;
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function tailText(value: string, max: number): string {
  return value.length > max ? value.slice(value.length - max) : value;
}

function defaultTitle(
  taskType: string,
  command: string | undefined,
  event: StreamEvent,
): string {
  const explicit = clip(
    event.taskDescription || event.workflowName || event.toolInputSummary,
    MAX_TITLE_CHARS,
  );
  if (explicit && explicit !== 'Task') return explicit;
  if (command) {
    const firstLine = command.split(/\r?\n/, 1)[0]?.trim();
    if (firstLine) return clip(firstLine, MAX_TITLE_CHARS) || '后台命令';
  }
  if (taskType.startsWith('mcp_')) return '后台 MCP 任务';
  if (taskType === 'local_bash') return '后台命令';
  if (taskType === 'monitor' || taskType.startsWith('monitor_'))
    return '监视器';
  if (taskType === 'local_workflow') return '工作流';
  if (isSubagentTaskType(taskType)) return '后台子代理';
  return '后台任务';
}

function ensureSubagentTrace(
  task: InternalBackgroundTask,
): BackgroundTaskSubagentTrace {
  if (!task.subagentTrace) {
    task.subagentTrace = {
      activeTools: [],
      recentTools: [],
      thinkingTail: '',
      textTail: '',
    };
  }
  return task.subagentTrace;
}

function cloneSubagentTrace(
  trace: BackgroundTaskSubagentTrace | undefined,
): BackgroundTaskSubagentTrace {
  if (!trace) {
    return {
      activeTools: [],
      recentTools: [],
      thinkingTail: '',
      textTail: '',
    };
  }
  return {
    activeTools: trace.activeTools.map((t) => ({ ...t })),
    recentTools: trace.recentTools.map((r) => ({ ...r })),
    thinkingTail: trace.thinkingTail,
    textTail: trace.textTail,
    ...(trace.finalResult ? { finalResult: trace.finalResult } : {}),
  };
}

export function listSessionBackgroundTasks(
  runtimeJid: string,
): PublicBackgroundTask[] {
  const map = sessionTasks.get(runtimeJid);
  if (!map || map.size === 0) return [];
  return sortTasks(map);
}

export function hasSessionBackgroundTask(
  runtimeJid: string,
  taskId: string,
): boolean {
  return Boolean(sessionTasks.get(runtimeJid)?.has(taskId));
}

export function getSessionBackgroundTaskInternal(
  runtimeJid: string,
  taskId: string,
): {
  id: string;
  taskType: string;
  status: BackgroundTaskStatus;
  outputFile?: string;
  sdkTaskId?: string;
  hasSubagentTrace: boolean;
} | null {
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task) return null;
  return {
    id: task.id,
    taskType: task.taskType,
    status: task.status,
    ...(task.outputFile ? { outputFile: task.outputFile } : {}),
    ...(task.sdkTaskId ? { sdkTaskId: task.sdkTaskId } : {}),
    hasSubagentTrace: traceHasContent(task.subagentTrace),
  };
}

export function readBackgroundTaskSubagentOutput(
  runtimeJid: string,
  taskId: string,
): BackgroundTaskOutputTail | null {
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task || !isSubagentTaskType(task.taskType)) return null;
  const trace = cloneSubagentTrace(task.subagentTrace);
  const text = trace.finalResult || trace.textTail || '';
  return {
    text,
    truncated: false,
    totalBytes: Buffer.byteLength(text, 'utf8'),
    subagentTrace: trace,
  };
}

function recordSubagentStreamEvent(
  map: Map<string, InternalBackgroundTask>,
  event: StreamEvent,
  now: number,
): boolean {
  const parentId = event.parentToolUseId;
  if (!parentId) return false;
  const task = map.get(parentId);
  if (!task || !isSubagentTaskType(task.taskType) || task.status !== 'running')
    return false;

  const trace = ensureSubagentTrace(task);
  if (event.eventType === 'text_delta' && event.text) {
    trace.textTail = tailText(
      trace.textTail + event.text,
      MAX_SUBAGENT_TEXT_TAIL,
    );
    task.updatedAt = now;
    return true;
  }
  if (event.eventType === 'thinking_delta' && event.text) {
    trace.thinkingTail = tailText(
      trace.thinkingTail + event.text,
      MAX_SUBAGENT_THINKING_TAIL,
    );
    task.updatedAt = now;
    return true;
  }
  if (event.eventType === 'tool_use_start') {
    const toolUseId = event.toolUseId || `subtool-${++recentToolSeq}`;
    const toolName = clip(event.toolName, MAX_TITLE_CHARS) || 'unknown';
    const nextTool: BackgroundTaskSubagentTool = {
      toolUseId,
      toolName,
      ...(event.skillName ? { skillName: event.skillName } : {}),
      ...(event.toolInputSummary
        ? { toolInputSummary: clip(event.toolInputSummary, MAX_SUMMARY_CHARS) }
        : {}),
    };
    const idx = trace.activeTools.findIndex((t) => t.toolUseId === toolUseId);
    if (idx >= 0) {
      trace.activeTools[idx] = { ...trace.activeTools[idx], ...nextTool };
    } else {
      trace.activeTools = [
        ...trace.activeTools.slice(-(MAX_SUBAGENT_ACTIVE_TOOLS - 1)),
        nextTool,
      ];
    }
    const label = `${event.skillName ? `技能 ${event.skillName}` : `工具 ${toolName}`}${event.toolInputSummary ? ` (${event.toolInputSummary})` : ''}`;
    trace.recentTools = [
      ...trace.recentTools.slice(-(MAX_SUBAGENT_RECENT_TOOLS - 1)),
      {
        id: `rt-${++recentToolSeq}`,
        kind: event.skillName ? 'skill' : 'tool',
        text: label.slice(0, MAX_SUMMARY_CHARS),
      },
    ];
    task.lastToolName = toolName;
    task.updatedAt = now;
    return true;
  }
  if (event.eventType === 'tool_use_end') {
    if (event.toolUseId) {
      const ended = trace.activeTools.find(
        (t) => t.toolUseId === event.toolUseId,
      );
      trace.activeTools = trace.activeTools.filter(
        (t) => t.toolUseId !== event.toolUseId,
      );
      const label = ended?.toolName || event.toolName || event.toolUseId;
      trace.recentTools = [
        ...trace.recentTools.slice(-(MAX_SUBAGENT_RECENT_TOOLS - 1)),
        {
          id: `rt-${++recentToolSeq}`,
          kind: 'tool',
          text: `✓ ${label}`,
        },
      ];
    }
    task.updatedAt = now;
    return true;
  }
  if (event.eventType === 'tool_progress' && event.toolUseId) {
    trace.activeTools = trace.activeTools.map((t) =>
      t.toolUseId === event.toolUseId
        ? {
            ...t,
            ...(event.elapsedSeconds !== undefined
              ? { elapsedSeconds: event.elapsedSeconds }
              : {}),
            ...(event.toolInputSummary
              ? {
                  toolInputSummary: clip(
                    event.toolInputSummary,
                    MAX_SUMMARY_CHARS,
                  ),
                }
              : {}),
          }
        : t,
    );
    task.updatedAt = now;
    return true;
  }
  return false;
}

/**
 * Update the per-session background task registry from an agent StreamEvent.
 * Tracks truly background SDK tasks (`task_start`, `task_progress`,
 * `task_updated`, `task_notification`) while ignoring foreground-only commands
 * and sub-agents (`isBackground === false`). Also retains bounded subagent
 * streaming traces silently (without triggering extra WS list broadcasts) so
 * right-sidebar subagent details survive turn completion and page reloads.
 */
export function recordBackgroundTaskEvent(
  runtimeJid: string,
  event: StreamEvent,
  now = Date.now(),
): { changed: boolean; tasks: PublicBackgroundTask[] } {
  if (isPrivateBackgroundStreamEvent(runtimeJid, event))
    rememberPrivateIds(runtimeJid, event);
  // Capture live subagent text/thinking/tool deltas into the tracked task's
  // bounded trace without broadcasting `background_tasks_updated` per token.
  if (
    event.parentToolUseId &&
    (event.eventType === 'text_delta' ||
      event.eventType === 'thinking_delta' ||
      event.eventType === 'tool_use_start' ||
      event.eventType === 'tool_use_end' ||
      event.eventType === 'tool_progress')
  ) {
    const map = sessionTasks.get(runtimeJid);
    if (map) {
      recordSubagentStreamEvent(map, event, now);
    }
    return { changed: false, tasks: [] };
  }

  if (!isTaskLifecycleEvent(event)) {
    return { changed: false, tasks: [] };
  }

  if (event.isNested === true) return { changed: false, tasks: [] };
  const taskId = event.taskId || event.toolUseId;
  if (!taskId) {
    return { changed: false, tasks: listSessionBackgroundTasks(runtimeJid) };
  }

  const existingMap = sessionTasks.get(runtimeJid);
  const existing = existingMap?.get(taskId);

  if (!existing) {
    const type = event.taskType;
    const inherentlyBackground =
      type === 'local_workflow' ||
      type === 'monitor' ||
      type?.startsWith('monitor_');
    const supported = type
      ? inherentlyBackground ||
        type === 'local_bash' ||
        isSubagentTaskType(type) ||
        type.startsWith('mcp_')
      : event.isBackground === true;
    const terminal =
      event.taskPatch?.status &&
      TERMINAL_TASK_STATUSES.has(event.taskPatch.status);
    if (
      !supported ||
      (event.eventType === 'task_start' &&
        !inherentlyBackground &&
        event.isBackground !== true) ||
      event.isBackground === false ||
      event.eventType === 'task_progress' ||
      (event.eventType === 'task_updated' &&
        (terminal ||
          (event.isBackground !== true &&
            event.taskPatch?.is_backgrounded !== true))) ||
      (event.eventType === 'task_notification' && event.isBackground !== true)
    ) {
      return { changed: false, tasks: listSessionBackgroundTasks(runtimeJid) };
    }
  } else if (
    event.eventType === 'task_start' &&
    (existing.status !== 'running' || event.isBackground === false)
  ) {
    return { changed: false, tasks: listSessionBackgroundTasks(runtimeJid) };
  }

  let map = existingMap;
  if (!map) {
    map = new Map();
    sessionTasks.set(runtimeJid, map);
  }

  const command = extractCommand(event) ?? existing?.command;
  const taskType = event.taskType || existing?.taskType || 'unknown';
  const outputFile =
    (typeof event.outputFile === 'string' && event.outputFile.trim()
      ? event.outputFile.trim()
      : undefined) ?? existing?.outputFile;
  const sdkTaskId =
    (typeof event.sdkTaskId === 'string' &&
    SAFE_SDK_TASK_ID_RE.test(event.sdkTaskId.trim())
      ? event.sdkTaskId.trim()
      : undefined) ?? existing?.sdkTaskId;

  let task: InternalBackgroundTask;
  if (existing) {
    task = { ...existing, updatedAt: now };
  } else {
    task = {
      id: taskId,
      taskType,
      ...(event.subagentType ? { subagentType: event.subagentType } : {}),
      title: defaultTitle(taskType, command, event),
      ...(command ? { command } : {}),
      status: 'running',
      startedAt: now,
      updatedAt: now,
      hasOutputFile: Boolean(outputFile),
      ...(outputFile ? { outputFile } : {}),
      ...(sdkTaskId ? { sdkTaskId } : {}),
    };
  }

  if (event.taskType && (!existing || existing.taskType === 'unknown')) {
    task.taskType = event.taskType;
  }
  if (event.subagentType && !task.subagentType) {
    task.subagentType = event.subagentType;
  }
  if (command && !task.command) {
    task.command = command;
  }
  if (outputFile) {
    task.outputFile = outputFile;
    task.hasOutputFile = true;
  }
  if (sdkTaskId) {
    task.sdkTaskId = sdkTaskId;
  }
  const incomingTitle = clip(
    event.taskDescription || event.workflowName,
    MAX_TITLE_CHARS,
  );
  if (
    incomingTitle &&
    incomingTitle !== 'Task' &&
    (!existing ||
      task.title === '后台命令' ||
      task.title === '后台任务' ||
      task.title === '后台子代理' ||
      task.title === '后台 MCP 任务' ||
      task.title === 'Task')
  ) {
    task.title = incomingTitle;
  } else if (
    command &&
    (task.title === '后台命令' || task.title === '后台任务')
  ) {
    task.title = defaultTitle(task.taskType, command, event);
  }
  if (event.lastToolName) {
    task.lastToolName = event.lastToolName;
  }
  if (event.sdkTaskUsage) {
    task.usage = event.sdkTaskUsage;
  }

  if (event.eventType === 'task_start') {
    task.status = 'running';
    task.endedAt = undefined;
    const summary = clip(event.summary, MAX_SUMMARY_CHARS);
    if (summary) task.summary = summary;
  } else if (event.eventType === 'task_progress') {
    if (task.status === 'running') {
      const summary = clip(
        event.taskSummary || event.summary || event.taskDescription,
        MAX_SUMMARY_CHARS,
      );
      if (summary) task.summary = summary;
    }
  } else if (event.eventType === 'task_updated') {
    const patch = event.taskPatch;
    if (patch?.status && TERMINAL_TASK_STATUSES.has(patch.status)) {
      task.status = mapTerminalStatus(patch.status);
      task.endedAt = patch.end_time ?? task.endedAt ?? now;
      if (task.subagentTrace) task.subagentTrace.activeTools = [];
    } else if (
      patch?.is_backgrounded === true &&
      (!existing || task.status === 'running')
    ) {
      task.status = 'running';
    }
    const summary = clip(
      event.summary || patch?.error || patch?.description,
      MAX_SUMMARY_CHARS,
    );
    if (summary) task.summary = summary;
  } else if (event.eventType === 'task_notification') {
    task.status = mapTerminalStatus(event.taskStatus);
    task.endedAt = task.endedAt ?? now;
    const summary = clip(event.taskSummary || event.summary, MAX_SUMMARY_CHARS);
    if (summary) task.summary = summary;
    if (task.subagentTrace) task.subagentTrace.activeTools = [];
    if (
      isSubagentTaskType(task.taskType) &&
      typeof event.taskResult === 'string' &&
      event.taskResult.trim()
    ) {
      const trace = ensureSubagentTrace(task);
      trace.activeTools = [];
      trace.finalResult = event.taskResult
        .trim()
        .slice(0, MAX_SUBAGENT_FINAL_RESULT);
    }
  }

  rememberPrivateIds(runtimeJid, event);
  map.set(taskId, task);
  pruneSessionMap(map);
  pruneTrackedSessions();
  return { changed: true, tasks: sortTasks(map) };
}

/**
 * Mark any still-running background tasks in `runtimeJid` as stopped when the
 * underlying runner process exits (no background command can outlive a closed
 * runner).
 */
export function markSessionBackgroundTasksEndedOnRunnerExit(
  runtimeJid: string,
  now = Date.now(),
): { changed: boolean; tasks: PublicBackgroundTask[] } {
  sessionPrivateBackgroundTaskIds.delete(runtimeJid);
  const map = sessionTasks.get(runtimeJid);
  if (!map || map.size === 0) return { changed: false, tasks: [] };
  let changed = false;
  for (const [id, task] of map) {
    if (task.status === 'running') {
      if (task.subagentTrace) task.subagentTrace.activeTools = [];
      map.set(id, {
        ...task,
        status: 'stopped',
        updatedAt: now,
        endedAt: now,
        summary: task.summary || '运行进程已退出',
      });
      changed = true;
    }
  }
  pruneTrackedSessions();
  return { changed, tasks: sortTasks(map) };
}

export function clearSessionBackgroundTasks(runtimeJid: string): boolean {
  sessionPrivateBackgroundTaskIds.delete(runtimeJid);
  return sessionTasks.delete(runtimeJid);
}

export const MAX_SDK_TASK_OUTPUT_BYTES = 8192;
const unavailableReasons = [
  'invalid_task_id',
  'ipc_unavailable',
  'unsupported',
  'timeout',
  'not_found',
  'task_id_mismatch',
  'closed',
  'error',
] as const;
export type TaskOutputHostUnavailableReason =
  (typeof unavailableReasons)[number];
export type TaskOutputHostResult =
  | { ok: true; output: BackgroundTaskOutputTail }
  | { ok: false; reason: TaskOutputHostUnavailableReason };

function parseLiveResponse(raw: string): TaskOutputHostResult {
  const parsed = JSON.parse(raw);
  if (parsed?.ok !== true) {
    const reason =
      unavailableReasons.find(
        (reason) => reason === parsed?.unavailableReason,
      ) ?? 'error';
    return { ok: false, reason };
  }
  if (
    (parsed.binary !== true && typeof parsed.text !== 'string') ||
    (parsed.totalBytes !== undefined &&
      (!Number.isFinite(parsed.totalBytes) || parsed.totalBytes < 0))
  ) {
    return { ok: false, reason: 'error' };
  }
  const text = typeof parsed.text === 'string' ? parsed.text : '';
  const bytes = Buffer.from(text);
  const binary = parsed.binary === true || text.includes('\0');
  let from = Math.max(0, bytes.length - MAX_SDK_TASK_OUTPUT_BYTES);
  while (from < bytes.length && (bytes[from] & 0xc0) === 0x80) from++;
  return {
    ok: true,
    output: {
      text: binary ? '' : bytes.toString('utf8', from),
      truncated: parsed.truncated === true || (!binary && from > 0),
      totalBytes: parsed.totalBytes ?? bytes.length,
      ...(binary ? { binary: true } : {}),
      liveSource: 'sdk_control',
    },
  };
}

export async function requestBackgroundTaskLiveOutput(
  ipcRootDir: string,
  sdkTaskId: string,
  timeoutMs = 3500,
): Promise<BackgroundTaskOutputTail | null> {
  const result = await requestBackgroundTaskLiveOutputWithStatus(
    ipcRootDir,
    sdkTaskId,
    timeoutMs,
  );
  return result.ok ? result.output : null;
}

/**
 * Request the live tail of a background shell or Monitor task from the running
 * agent-runner via the session's `task-output` IPC directory (backed by Claude
 * Agent SDK's read-only `get_task_output` control request). Works identically
 * for Host and Container workspaces and does not require a host outputFile.
 */
export async function requestBackgroundTaskLiveOutputWithStatus(
  ipcRootDir: string,
  sdkTaskId: string,
  timeoutMs = 3_500,
): Promise<TaskOutputHostResult> {
  if (!SAFE_SDK_TASK_ID_RE.test(sdkTaskId))
    return { ok: false, reason: 'invalid_task_id' };
  const unavailable = { ok: false, reason: 'ipc_unavailable' } as const;
  const dir = path.join(ipcRootDir, TASK_OUTPUT_IPC_SUBDIR);
  try {
    if (!fs.lstatSync(ipcRootDir).isDirectory()) return unavailable;
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) return unavailable;
  } catch {
    return unavailable;
  }

  const requestId = crypto.randomUUID().replace(/-/g, '');
  const reqPath = path.join(dir, `req-${requestId}.json`);
  const tmpPath = `${reqPath}.${process.pid}.tmp`;
  const resPath = path.join(dir, `res-${requestId}.json`);

  const cleanup = () => {
    // Cancel before removing the response. The runner checks this marker
    // again after its atomic rename to cover concurrent timeout.
    try {
      fs.unlinkSync(reqPath);
    } catch {
      /* already consumed */
    }
    for (const file of [resPath, tmpPath]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* already consumed */
      }
    }
  };
  try {
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({ requestId, taskId: sdkTaskId }),
      { flag: 'wx' },
    );
    fs.renameSync(tmpPath, reqPath);
  } catch {
    cleanup();
    return unavailable;
  }
  return new Promise<TaskOutputHostResult>((resolve) => {
    let settled = false;
    let watcher: fs.FSWatcher | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (value: TaskOutputHostResult) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (pollTimer) clearInterval(pollTimer);
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
      cleanup();
      resolve(value);
    };

    const tryReadResponse = () => {
      if (settled || !fs.existsSync(resPath)) return;
      let fd: number | undefined;
      try {
        fd = fs.openSync(
          resPath,
          fs.constants.O_RDONLY |
            fs.constants.O_NOFOLLOW |
            fs.constants.O_NONBLOCK,
        );
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 1024 * 1024)
          return finish({ ok: false, reason: 'error' });
        finish(parseLiveResponse(fs.readFileSync(fd, 'utf8')));
      } catch {
        finish({ ok: false, reason: 'error' });
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };

    try {
      watcher = fs.watch(dir, () => tryReadResponse());
      watcher.on('error', () => {
        try {
          watcher?.close();
        } catch {
          /* ignore */
        }
        watcher = null;
      });
    } catch {
      watcher = null;
    }

    pollTimer = setInterval(tryReadResponse, 80);
    pollTimer.unref?.();
    timeoutTimer = setTimeout(
      () => finish({ ok: false, reason: 'timeout' }),
      timeoutMs,
    );
    timeoutTimer.unref?.();
    tryReadResponse();
  });
}

/**
 * Read the bounded UTF-8 tail of a server-recorded background task output file.
 * Never accepts arbitrary paths from callers — looks up `taskId` strictly in
 * the session's server-side task registry.
 */
export function readBackgroundTaskOutputTail(
  runtimeJid: string,
  taskId: string,
  maxBytes = DEFAULT_TAIL_BYTES,
): BackgroundTaskOutputTail | null {
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task || !task.outputFile) return null;

  const safePath = resolveSafeTempOutputFile(task.outputFile);
  if (!safePath) {
    return { text: '', truncated: false, totalBytes: 0, missing: true };
  }

  let fd: number | null = null;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NONBLOCK ?? 0) |
      (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(safePath.real, flags);
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.dev !== safePath.stat.dev ||
      stat.ino !== safePath.stat.ino
    ) {
      return { text: '', truncated: false, totalBytes: 0, missing: true };
    }
    const totalBytes = stat.size;
    if (totalBytes === 0) {
      return { text: '', truncated: false, totalBytes: 0, liveSource: 'file' };
    }
    const clampedMax = Math.max(
      1,
      Math.min(Math.floor(maxBytes) || DEFAULT_TAIL_BYTES, DEFAULT_TAIL_BYTES),
    );
    const truncated = totalBytes > clampedMax;
    const start = truncated ? totalBytes - clampedMax : 0;
    const length = totalBytes - start;
    const previous = Buffer.alloc(1);
    if (truncated) fs.readSync(fd, previous, 0, 1, start - 1);
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const bytesRead = fs.readSync(
        fd,
        buf,
        offset,
        length - offset,
        start + offset,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      return {
        text: '',
        truncated,
        totalBytes,
        binary: true,
        liveSource: 'file',
      };
    }
    // Trim incomplete leading UTF-8 continuation bytes when reading a suffix.
    let from = 0;
    if (truncated) {
      while (from < slice.length && (slice[from] & 0xc0) === 0x80) {
        from += 1;
      }
    }
    let text = slice.subarray(from).toString('utf8');
    if (truncated && previous[0] !== 10) {
      const nl = text.indexOf('\n');
      if (nl !== -1 && nl < text.length - 1) {
        text = text.slice(nl + 1);
      }
    }
    return { text, truncated, totalBytes, liveSource: 'file' };
  } catch {
    return { text: '', truncated: false, totalBytes: 0, missing: true };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Test-only helper to reset the in-memory registry between unit tests. */
export function _resetBackgroundTasksForTests(): void {
  sessionPrivateBackgroundTaskIds.clear();
  sessionTasks.clear();
  recentToolSeq = 0;
}
