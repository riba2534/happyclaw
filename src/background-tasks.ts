import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { StreamEvent } from './stream-event.types.js';
import { isMessageDeliveryTool } from './workspace-interaction-runtime.js';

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
  subagentTextTotalBytes?: number;
  subagentTextTruncated?: boolean;
  subagentFinalTotalBytes?: number;
  subagentFinalTruncated?: boolean;
  fromPriorRunner?: boolean;
  sdkBindingRetired?: boolean;
  outputFileRetired?: boolean;
  ownerQueryRunId?: string;
  runnerEpoch?: number;
  /** Prompt-derived fallback title shown only in non-proactive workspaces. */
  promptTitle?: string;
  /** True when `title` was derived from the shell/Monitor command text. */
  titleFromCommand?: boolean;
  /** Execution mode that produced this task (prevents reading container paths on host). */
  originExecutionMode?: 'host' | 'container';
}

export interface BackgroundTaskVisibilityPolicy {
  proactive?: boolean;
  progressOnly?: boolean;
  includeThinking?: boolean;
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
// Per-session runner epoch incremented whenever a runner/query closes so warm
// turns within the same runner share an epoch while prior runners are fenced.
const sessionRunnerEpoch = new Map<string, number>();
const sessionQueryRunEpochs = new Map<string, Map<string, number>>();
const MAX_TRACKED_RUN_EPOCHS_PER_SESSION = 64;

function currentRunnerEpoch(runtimeJid: string): number {
  return sessionRunnerEpoch.get(runtimeJid) ?? 0;
}

export function registerSessionBackgroundTaskRun(
  runtimeJid: string,
  queryRunId: string | undefined,
): void {
  if (!queryRunId) return;
  let epochs = sessionQueryRunEpochs.get(runtimeJid);
  if (!epochs) {
    epochs = new Map();
    sessionQueryRunEpochs.set(runtimeJid, epochs);
  } else {
    // Refresh LRU order on the outer session map.
    sessionQueryRunEpochs.delete(runtimeJid);
    sessionQueryRunEpochs.set(runtimeJid, epochs);
  }
  const epoch = currentRunnerEpoch(runtimeJid);
  epochs.delete(queryRunId);
  epochs.set(queryRunId, epoch);
  while (epochs.size > MAX_TRACKED_RUN_EPOCHS_PER_SESSION) {
    const oldest = epochs.keys().next().value;
    if (oldest === undefined) break;
    epochs.delete(oldest);
  }
  if (sessionQueryRunEpochs.size > MAX_TRACKED_SESSIONS) {
    pruneTrackedSessions(runtimeJid);
  }
}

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
    event.isPrivateBackground === true ||
    event.isBackground === true ||
    (event.isNested === true && isTaskLifecycleEvent(event)) ||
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
  const stripPatchOutputFile = Boolean(
    event.taskPatch &&
    typeof event.taskPatch === 'object' &&
    'output_file' in event.taskPatch,
  );
  if (
    !stripInput &&
    !stripPatchOutputFile &&
    event.outputFile === undefined &&
    event.sdkTaskId === undefined &&
    event.taskResult === undefined &&
    event.taskResultTotalBytes === undefined &&
    event.taskResultTruncated === undefined &&
    event.isPrivateBackground === undefined
  )
    return event;
  const {
    outputFile: _file,
    sdkTaskId: _sdk,
    taskResult: _result,
    taskResultTotalBytes: _resultBytes,
    taskResultTruncated: _resultTrunc,
    isPrivateBackground: _privateBg,
    ...shared
  } = event;
  if (stripInput) delete shared.toolInput;
  if (stripPatchOutputFile && shared.taskPatch) {
    const { output_file: _patchFile, ...cleanPatch } =
      shared.taskPatch as Record<string, unknown>;
    shared.taskPatch = cleanPatch as StreamEvent['taskPatch'];
  }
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

function canonicalOutputFileKey(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return '';
  try {
    return fs.realpathSync(trimmed);
  } catch {
    let cur = path.resolve(trimmed);
    const tail: string[] = [];
    for (let i = 0; i < 16; i++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // Keep walking up to the nearest existing ancestor.
      }
    }
    return path.resolve(trimmed);
  }
}

function sameOutputFile(
  a: string | undefined,
  bKey: string | undefined,
): boolean {
  if (!a || !bKey) return false;
  return a === bKey || canonicalOutputFileKey(a) === bKey;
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
      sessionRunnerEpoch.delete(jid);
      sessionQueryRunEpochs.delete(jid);
    }
  }
  for (const jid of sessionPrivateBackgroundTaskIds.keys()) {
    if (sessionPrivateBackgroundTaskIds.size <= MAX_TRACKED_SESSIONS) break;
    if (idle(jid)) sessionPrivateBackgroundTaskIds.delete(jid);
  }
  for (const jid of sessionQueryRunEpochs.keys()) {
    if (sessionQueryRunEpochs.size <= MAX_TRACKED_SESSIONS) break;
    if (idle(jid)) {
      sessionQueryRunEpochs.delete(jid);
      if (!sessionTasks.has(jid)) sessionRunnerEpoch.delete(jid);
    }
  }
  for (const jid of sessionRunnerEpoch.keys()) {
    if (sessionRunnerEpoch.size <= MAX_TRACKED_SESSIONS) break;
    if (idle(jid)) {
      sessionRunnerEpoch.delete(jid);
      sessionQueryRunEpochs.delete(jid);
    }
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
  policy: BackgroundTaskVisibilityPolicy = {},
): boolean {
  if (!trace) return false;
  if (policy.progressOnly) return false;
  if (policy.proactive) {
    return (
      trace.activeTools.length > 0 ||
      trace.recentTools.length > 0 ||
      (policy.includeThinking === true && trace.thinkingTail.length > 0)
    );
  }
  return (
    trace.activeTools.length > 0 ||
    trace.recentTools.length > 0 ||
    trace.thinkingTail.length > 0 ||
    trace.textTail.length > 0 ||
    Boolean(trace.finalResult)
  );
}

function isGenericTaskTitle(title: string): boolean {
  return (
    title === '后台命令' ||
    title === '后台任务' ||
    title === '后台子代理' ||
    title === '后台 MCP 任务' ||
    title === '监视器' ||
    title === '工作流' ||
    title === 'Task'
  );
}

function genericTitleForType(taskType: string): string {
  if (taskType.startsWith('mcp_')) return '后台 MCP 任务';
  if (taskType === 'local_bash') return '后台命令';
  if (taskType === 'monitor' || taskType.startsWith('monitor_'))
    return '监视器';
  if (taskType === 'local_workflow') return '工作流';
  if (isSubagentTaskType(taskType)) return '后台子代理';
  return '后台任务';
}

function toPublic(
  task: InternalBackgroundTask,
  policy: BackgroundTaskVisibilityPolicy = {},
): PublicBackgroundTask {
  const proactive = policy.proactive === true;
  const hasLiveOutput =
    !proactive &&
    Boolean(task.sdkTaskId) &&
    supportsLiveSdkTaskOutput(task.taskType);
  const hasSubagentTrace =
    isSubagentTaskType(task.taskType) &&
    traceHasContent(task.subagentTrace, policy);
  const title = proactive
    ? task.titleFromCommand
      ? genericTitleForType(task.taskType)
      : task.title
    : isGenericTaskTitle(task.title) && task.promptTitle
      ? task.promptTitle
      : task.title;
  return {
    id: task.id,
    taskType: task.taskType,
    ...(task.subagentType ? { subagentType: task.subagentType } : {}),
    title,
    ...(!proactive && task.command ? { command: task.command } : {}),
    status: task.status,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...(!proactive && task.summary ? { summary: task.summary } : {}),
    hasOutputFile:
      !proactive &&
      Boolean(task.outputFile) &&
      task.originExecutionMode !== 'container',
    ...(hasLiveOutput ? { hasLiveOutput: true } : {}),
    ...(hasSubagentTrace ? { hasSubagentTrace: true } : {}),
    ...(task.lastToolName ? { lastToolName: task.lastToolName } : {}),
    ...(task.usage ? { usage: task.usage } : {}),
  };
}

function sortTasks(
  map: Map<string, InternalBackgroundTask>,
  policy: BackgroundTaskVisibilityPolicy = {},
): PublicBackgroundTask[] {
  if (policy.progressOnly) return [];
  const running: InternalBackgroundTask[] = [];
  const ended: InternalBackgroundTask[] = [];
  for (const task of map.values()) {
    if (isRunning(task.status)) running.push(task);
    else ended.push(task);
  }
  running.sort((a, b) => a.startedAt - b.startedAt);
  ended.sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt));
  return [...running, ...ended].map((task) => toPublic(task, policy));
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

function defaultTitleWithSource(
  taskType: string,
  command: string | undefined,
  event: StreamEvent,
): { title: string; fromCommand: boolean } {
  const explicit = clip(
    event.taskDescription || event.workflowName || event.toolInputSummary,
    MAX_TITLE_CHARS,
  );
  if (explicit && explicit !== 'Task')
    return { title: explicit, fromCommand: false };
  if (command) {
    const firstLine = command.split(/\r?\n/, 1)[0]?.trim();
    if (firstLine) {
      return {
        title: clip(firstLine, MAX_TITLE_CHARS) || '后台命令',
        fromCommand: true,
      };
    }
  }
  return { title: genericTitleForType(taskType), fromCommand: false };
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
  policy: BackgroundTaskVisibilityPolicy = {},
): PublicBackgroundTask[] {
  if (policy.progressOnly) return [];
  const map = sessionTasks.get(runtimeJid);
  if (!map || map.size === 0) return [];
  return sortTasks(map, policy);
}

export function hasSessionBackgroundTask(
  runtimeJid: string,
  taskId: string,
): boolean {
  return Boolean(sessionTasks.get(runtimeJid)?.has(taskId));
}

export function matchesSessionBackgroundTaskRun(
  runtimeJid: string,
  taskId: string,
  queryRunId: string | undefined,
): boolean {
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task || task.fromPriorRunner) return false;
  if (task.runnerEpoch !== undefined && queryRunId) {
    const incomingEpoch = sessionQueryRunEpochs
      .get(runtimeJid)
      ?.get(queryRunId);
    if (incomingEpoch !== undefined) {
      return incomingEpoch === task.runnerEpoch;
    }
  }
  if (task.ownerQueryRunId) {
    return Boolean(queryRunId) && task.ownerQueryRunId === queryRunId;
  }
  return true;
}

export function matchesSessionBackgroundSdkTaskRun(
  runtimeJid: string,
  sdkTaskId: string,
  queryRunId: string | undefined,
): boolean {
  const map = sessionTasks.get(runtimeJid);
  if (!map || !sdkTaskId) return false;
  const incomingEpoch = queryRunId
    ? sessionQueryRunEpochs.get(runtimeJid)?.get(queryRunId)
    : undefined;
  for (const task of map.values()) {
    if (task.fromPriorRunner || task.sdkTaskId !== sdkTaskId) continue;
    if (task.runnerEpoch !== undefined && incomingEpoch !== undefined) {
      if (incomingEpoch === task.runnerEpoch) return true;
      continue;
    }
    if (task.ownerQueryRunId) {
      if (Boolean(queryRunId) && task.ownerQueryRunId === queryRunId) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

export function getSessionBackgroundTaskInternal(
  runtimeJid: string,
  taskId: string,
): {
  id: string;
  taskType: string;
  status: BackgroundTaskStatus;
  startedAt: number;
  outputFile?: string;
  sdkTaskId?: string;
  ownerQueryRunId?: string;
  runnerEpoch?: number;
  originExecutionMode?: 'host' | 'container';
  hasSubagentTrace: boolean;
} | null {
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task) return null;
  return {
    id: task.id,
    taskType: task.taskType,
    status: task.status,
    startedAt: task.startedAt,
    ...(task.outputFile ? { outputFile: task.outputFile } : {}),
    ...(task.sdkTaskId ? { sdkTaskId: task.sdkTaskId } : {}),
    ...(task.ownerQueryRunId ? { ownerQueryRunId: task.ownerQueryRunId } : {}),
    ...(task.runnerEpoch !== undefined
      ? { runnerEpoch: task.runnerEpoch }
      : {}),
    ...(task.originExecutionMode
      ? { originExecutionMode: task.originExecutionMode }
      : {}),
    hasSubagentTrace: traceHasContent(task.subagentTrace),
  };
}

export function readBackgroundTaskSubagentOutput(
  runtimeJid: string,
  taskId: string,
  policy: BackgroundTaskVisibilityPolicy = {},
): BackgroundTaskOutputTail | null {
  if (policy.progressOnly) return null;
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task || !isSubagentTaskType(task.taskType)) return null;
  const trace = cloneSubagentTrace(task.subagentTrace);
  if (policy.proactive) {
    delete trace.finalResult;
    trace.textTail = '';
    if (!policy.includeThinking) {
      trace.thinkingTail = '';
    }
    trace.activeTools = trace.activeTools.map((tool) => {
      if (!isMessageDeliveryTool(tool.toolName)) return tool;
      const { toolInputSummary: _redacted, ...rest } = tool;
      return rest;
    });
    return {
      text: '',
      truncated: false,
      totalBytes: 0,
      subagentTrace: trace,
    };
  }
  const usingFinal = Boolean(trace.finalResult);
  const text = trace.finalResult || trace.textTail || '';
  const totalBytes = usingFinal
    ? (task.subagentFinalTotalBytes ?? Buffer.byteLength(text, 'utf8'))
    : (task.subagentTextTotalBytes ?? Buffer.byteLength(text, 'utf8'));
  const truncated = usingFinal
    ? task.subagentFinalTruncated === true
    : task.subagentTextTruncated === true;
  return {
    text,
    truncated,
    totalBytes,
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
  if (
    !task ||
    (task.taskType !== 'unknown' && !isSubagentTaskType(task.taskType)) ||
    task.status !== 'running'
  )
    return false;

  const trace = ensureSubagentTrace(task);
  if (event.eventType === 'text_delta' && event.text) {
    const combined = trace.textTail + event.text;
    task.subagentTextTotalBytes =
      (task.subagentTextTotalBytes ?? 0) +
      Buffer.byteLength(event.text, 'utf8');
    if (combined.length > MAX_SUBAGENT_TEXT_TAIL) {
      task.subagentTextTruncated = true;
    }
    trace.textTail = tailText(combined, MAX_SUBAGENT_TEXT_TAIL);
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
    const redactSummary = isMessageDeliveryTool(event.toolName);
    const visibleSummary = redactSummary ? undefined : event.toolInputSummary;
    const nextTool: BackgroundTaskSubagentTool = {
      toolUseId,
      toolName,
      ...(event.skillName ? { skillName: event.skillName } : {}),
      ...(visibleSummary
        ? { toolInputSummary: clip(visibleSummary, MAX_SUMMARY_CHARS) }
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
    const label = `${event.skillName ? `技能 ${event.skillName}` : `工具 ${toolName}`}${visibleSummary ? ` (${visibleSummary})` : ''}`;
    const recentId = `start:${toolUseId}`;
    const recentEntry = {
      id: recentId,
      kind: (event.skillName ? 'skill' : 'tool') as 'tool' | 'skill',
      text: label.slice(0, MAX_SUMMARY_CHARS),
    };
    const recentIdx = trace.recentTools.findIndex((r) => r.id === recentId);
    if (recentIdx >= 0) {
      trace.recentTools[recentIdx] = recentEntry;
    } else {
      trace.recentTools = [
        ...trace.recentTools.slice(-(MAX_SUBAGENT_RECENT_TOOLS - 1)),
        recentEntry,
      ];
    }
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
      const endId = `end:${event.toolUseId}`;
      if (trace.recentTools.some((r) => r.id === endId)) {
        if (!ended) return false;
      } else {
        const label = ended?.toolName || event.toolName || event.toolUseId;
        trace.recentTools = [
          ...trace.recentTools.slice(-(MAX_SUBAGENT_RECENT_TOOLS - 1)),
          {
            id: endId,
            kind: 'tool',
            text: `✓ ${label}`,
          },
        ];
      }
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
            ...(event.toolInputSummary &&
            !isMessageDeliveryTool(t.toolName) &&
            !isMessageDeliveryTool(event.toolName)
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
  options: { executionMode?: 'host' | 'container' } = {},
): { changed: boolean; tasks: PublicBackgroundTask[] } {
  // Provisional privacy on an unclassified task_progress / task_updated /
  // tool_use_end (before task_started confirms foreground vs background)
  // protects that frame itself without permanently poisoning the ID as private
  // if task_started later confirms foreground visibility.
  const isProvisionalPrivateFrame =
    (event.eventType === 'task_progress' ||
      event.eventType === 'task_updated' ||
      event.eventType === 'tool_use_end' ||
      (event.eventType === 'task_notification' &&
        event.isSynthetic === true)) &&
    event.isPrivateBackground === true &&
    event.isBackground !== true &&
    event.isNested !== true &&
    event.taskPatch?.is_backgrounded !== true;
  if (
    !isProvisionalPrivateFrame &&
    isPrivateBackgroundStreamEvent(runtimeJid, event)
  ) {
    rememberPrivateIds(runtimeJid, event);
  }
  // Capture live subagent text/thinking/tool deltas into the tracked task's
  // bounded trace. Broadcast `background_tasks_updated` only when a task first
  // gains visible trace content (`hasSubagentTrace: false -> true`), never per token.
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
      const task = map.get(event.parentToolUseId);
      const hadTrace = task ? traceHasContent(task.subagentTrace) : false;
      const hadProactiveAct = task
        ? traceHasContent(task.subagentTrace, { proactive: true })
        : false;
      const hadProactiveFull = task
        ? traceHasContent(task.subagentTrace, {
            proactive: true,
            includeThinking: true,
          })
        : false;
      if (recordSubagentStreamEvent(map, event, now) && task) {
        const gainedTrace =
          (!hadTrace && traceHasContent(task.subagentTrace)) ||
          (!hadProactiveAct &&
            traceHasContent(task.subagentTrace, { proactive: true })) ||
          (!hadProactiveFull &&
            traceHasContent(task.subagentTrace, {
              proactive: true,
              includeThinking: true,
            }));
        if (gainedTrace) {
          return { changed: true, tasks: sortTasks(map) };
        }
      }
    }
    return { changed: false, tasks: [] };
  }

  if (!isTaskLifecycleEvent(event)) {
    return { changed: false, tasks: [] };
  }

  const taskId = event.taskId || event.toolUseId;
  const existingMap = sessionTasks.get(runtimeJid);
  let detachedReusedLiveBinding = false;
  // Invalidate prior live-output sdkTaskId bindings whenever an authoritative
  // SDK task_start or update-first background launch reuses an SDK task ID
  // under a different public ID — even if the replacement is foreground,
  // nested, or hidden and excluded from the list below.
  const isSdkIdRebindEvent =
    event.eventType === 'task_start' ||
    (event.eventType === 'task_updated' &&
      event.taskPatch?.is_backgrounded === true &&
      !(
        event.taskPatch?.status &&
        TERMINAL_TASK_STATUSES.has(event.taskPatch.status)
      ));
  if (
    isSdkIdRebindEvent &&
    typeof event.sdkTaskId === 'string' &&
    SAFE_SDK_TASK_ID_RE.test(event.sdkTaskId.trim()) &&
    existingMap
  ) {
    const reusedSdkId = event.sdkTaskId.trim();
    for (const [otherId, other] of existingMap) {
      const sameRowPriorRunner =
        otherId === taskId &&
        other.fromPriorRunner &&
        event.eventType === 'task_start';
      if (
        (otherId !== taskId || sameRowPriorRunner) &&
        other.sdkTaskId === reusedSdkId
      ) {
        const { sdkTaskId: _detached, ...rest } = other;
        existingMap.set(otherId, { ...rest, sdkBindingRetired: true });
        if (supportsLiveSdkTaskOutput(other.taskType)) {
          detachedReusedLiveBinding = true;
        }
      }
    }
  }
  const existingForOutputCheck = taskId ? existingMap?.get(taskId) : undefined;
  const isContainerOrigin =
    options.executionMode === 'container' ||
    existingForOutputCheck?.originExecutionMode === 'container';
  const incomingOutputFile =
    !isContainerOrigin &&
    typeof event.outputFile === 'string' &&
    event.outputFile.trim()
      ? event.outputFile.trim()
      : undefined;
  const incomingOutputFileKey = incomingOutputFile
    ? canonicalOutputFileKey(incomingOutputFile)
    : undefined;
  const canClaimOutputFile =
    Boolean(incomingOutputFile) &&
    (isSdkIdRebindEvent ||
      ((!existingForOutputCheck ||
        existingForOutputCheck.status === 'running') &&
        !existingForOutputCheck?.fromPriorRunner &&
        !existingForOutputCheck?.outputFileRetired));
  // Only an authoritative launch or active running row may claim an outputFile
  // path and retire it from older rows; delayed terminal/progress events for a
  // retired row must never reclaim a path now belonging to a newer task.
  if (canClaimOutputFile && incomingOutputFileKey && existingMap) {
    for (const [otherId, other] of existingMap) {
      const sameRowPriorRunner =
        otherId === taskId &&
        other.fromPriorRunner &&
        event.eventType === 'task_start';
      if (
        (otherId !== taskId || sameRowPriorRunner) &&
        sameOutputFile(other.outputFile, incomingOutputFileKey)
      ) {
        const { outputFile: _detachedFile, ...rest } = other;
        existingMap.set(otherId, {
          ...rest,
          hasOutputFile: false,
          outputFileRetired: true,
        });
        detachedReusedLiveBinding = true;
      }
    }
  }
  if (event.isNested === true) {
    let removedProvisional = false;
    if (
      taskId &&
      existingMap &&
      (event.eventType === 'task_start' ||
        event.eventType === 'task_updated' ||
        event.eventType === 'task_notification') &&
      Boolean(event.sdkTaskId) &&
      existingMap.get(taskId)?.status === 'running'
    ) {
      existingMap.delete(taskId);
      removedProvisional = true;
    }
    return (detachedReusedLiveBinding || removedProvisional) && existingMap
      ? { changed: true, tasks: sortTasks(existingMap) }
      : { changed: false, tasks: [] };
  }
  if (!taskId) {
    return {
      changed: detachedReusedLiveBinding,
      tasks: listSessionBackgroundTasks(runtimeJid),
    };
  }
  let existing = existingMap?.get(taskId);

  // If a resumed task in a new runner instance reuses a tool_use_id retained
  // from an exited runner (via task_start — background or foreground — or an
  // authoritative background-launch task_updated), archive the prior runner's
  // row (without sdkTaskId) so subsequent foreground or background events
  // cannot mutate or collide with the retained history row.
  const isAuthoritativeLaunch =
    event.eventType === 'task_start' ||
    (event.eventType === 'task_updated' &&
      event.taskPatch?.is_backgrounded === true &&
      !(
        event.taskPatch?.status &&
        TERMINAL_TASK_STATUSES.has(event.taskPatch.status)
      ));
  if (
    existing &&
    existing.fromPriorRunner &&
    isAuthoritativeLaunch &&
    existingMap
  ) {
    const {
      sdkTaskId: _detached,
      outputFile: existingOutputFile,
      ...priorRest
    } = existing;
    const reuseOutputFile = sameOutputFile(
      existingOutputFile,
      incomingOutputFileKey,
    );
    const archivedId = `${taskId}:prior:${++recentToolSeq}`;
    existingMap.set(archivedId, {
      ...priorRest,
      ...(existingOutputFile && !reuseOutputFile
        ? { outputFile: existingOutputFile }
        : { hasOutputFile: false, outputFileRetired: true }),
      id: archivedId,
      sdkBindingRetired: true,
    });
    existingMap.delete(taskId);
    existing = undefined;
    detachedReusedLiveBinding = true;
  }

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
        (terminal || event.taskPatch?.is_backgrounded !== true)) ||
      (event.eventType === 'task_notification' && event.isBackground !== true)
    ) {
      return {
        changed: detachedReusedLiveBinding,
        tasks: listSessionBackgroundTasks(runtimeJid),
      };
    }
  } else if (
    existing.status === 'running' &&
    (event.eventType === 'task_start' || event.eventType === 'task_updated') &&
    event.isBackground === false &&
    event.isPrivateBackground === true &&
    Boolean(event.sdkTaskId) &&
    existingMap
  ) {
    existingMap.delete(taskId);
    return { changed: true, tasks: sortTasks(existingMap) };
  } else if (
    event.eventType === 'task_start' &&
    (existing.status !== 'running' || event.isBackground === false)
  ) {
    return {
      changed: detachedReusedLiveBinding,
      tasks: listSessionBackgroundTasks(runtimeJid),
    };
  }

  let map = existingMap;
  if (!map) {
    map = new Map();
    sessionTasks.set(runtimeJid, map);
  }

  const command = extractCommand(event) ?? existing?.command;
  const taskType = event.taskType || existing?.taskType || 'unknown';
  const outputFileClaimedByOther =
    Boolean(
      incomingOutputFileKey && existing && existing.status !== 'running',
    ) &&
    [...map.values()].some(
      (other) =>
        other.id !== taskId &&
        sameOutputFile(other.outputFile, incomingOutputFileKey),
    );
  const canBindIncomingOutputFile =
    Boolean(incomingOutputFile) &&
    !existing?.fromPriorRunner &&
    !existing?.outputFileRetired &&
    !outputFileClaimedByOther;
  const outputFile =
    (canBindIncomingOutputFile ? incomingOutputFile : undefined) ??
    existing?.outputFile;
  const incomingSdkTaskId =
    typeof event.sdkTaskId === 'string' &&
    SAFE_SDK_TASK_ID_RE.test(event.sdkTaskId.trim())
      ? event.sdkTaskId.trim()
      : undefined;
  const incomingClaimedByOther =
    Boolean(incomingSdkTaskId && existing && existing.status !== 'running') &&
    [...map.values()].some(
      (other) => other.id !== taskId && other.sdkTaskId === incomingSdkTaskId,
    );
  const canBindIncomingSdkId =
    Boolean(incomingSdkTaskId) &&
    !existing?.fromPriorRunner &&
    !existing?.sdkBindingRetired &&
    !incomingClaimedByOther;
  const sdkTaskId =
    (canBindIncomingSdkId ? incomingSdkTaskId : undefined) ??
    existing?.sdkTaskId;

  let task: InternalBackgroundTask;
  if (existing) {
    task = { ...existing, updatedAt: now };
  } else {
    const initialTitle = defaultTitleWithSource(taskType, command, event);
    task = {
      id: taskId,
      taskType,
      ...(event.subagentType ? { subagentType: event.subagentType } : {}),
      title: initialTitle.title,
      ...(initialTitle.fromCommand ? { titleFromCommand: true } : {}),
      ...(command ? { command } : {}),
      status: 'running',
      startedAt: now,
      updatedAt: now,
      hasOutputFile: Boolean(outputFile),
      ...(outputFile ? { outputFile } : {}),
      ...(sdkTaskId ? { sdkTaskId } : {}),
      ...(event.queryRunId ? { ownerQueryRunId: event.queryRunId } : {}),
      runnerEpoch: currentRunnerEpoch(runtimeJid),
      ...(options.executionMode
        ? { originExecutionMode: options.executionMode }
        : {}),
    };
  }

  if (options.executionMode && !task.originExecutionMode) {
    task.originExecutionMode = options.executionMode;
  }

  if (event.queryRunId) {
    if (!task.ownerQueryRunId) task.ownerQueryRunId = event.queryRunId;
    if (
      !task.fromPriorRunner &&
      !sessionQueryRunEpochs.get(runtimeJid)?.has(event.queryRunId)
    ) {
      registerSessionBackgroundTaskRun(runtimeJid, event.queryRunId);
    }
  }

  if (event.taskType && (!existing || existing.taskType === 'unknown')) {
    task.taskType = event.taskType;
    if (!isSubagentTaskType(task.taskType) && task.subagentTrace) {
      delete task.subagentTrace;
      delete task.subagentTextTotalBytes;
      delete task.subagentTextTruncated;
    }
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
  if (event.eventType === 'task_start' && !task.promptTitle) {
    const promptTitle = clip(event.detail, MAX_TITLE_CHARS);
    if (promptTitle) task.promptTitle = promptTitle;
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
    task.titleFromCommand = false;
  } else if (
    command &&
    (task.title === '后台命令' || task.title === '后台任务')
  ) {
    const derived = defaultTitleWithSource(task.taskType, command, event);
    task.title = derived.title;
    task.titleFromCommand = derived.fromCommand;
  }
  if (event.lastToolName) {
    task.lastToolName = event.lastToolName;
  }
  if (event.sdkTaskUsage) {
    task.usage = event.sdkTaskUsage;
  }

  const applyCapturedFinalResult = () => {
    if (
      isSubagentTaskType(task.taskType) &&
      typeof event.taskResult === 'string' &&
      event.taskResult.trim()
    ) {
      const trimmedResult = event.taskResult.trim();
      const trace = ensureSubagentTrace(task);
      trace.activeTools = [];
      const rawBytes = Buffer.byteLength(trimmedResult, 'utf8');
      task.subagentFinalTotalBytes =
        typeof event.taskResultTotalBytes === 'number' &&
        Number.isFinite(event.taskResultTotalBytes) &&
        event.taskResultTotalBytes >= rawBytes
          ? event.taskResultTotalBytes
          : rawBytes;
      task.subagentFinalTruncated =
        event.taskResultTruncated === true ||
        trimmedResult.length > MAX_SUBAGENT_FINAL_RESULT;
      trace.finalResult = trimmedResult.slice(0, MAX_SUBAGENT_FINAL_RESULT);
    }
  };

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
      applyCapturedFinalResult();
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
    applyCapturedFinalResult();
  }

  rememberPrivateIds(runtimeJid, event);
  if (task.sdkTaskId && task.status === 'running') {
    // Reassigning an SDK task ID to a new running row invalidates any prior
    // run's live-output binding so the retired row cannot read the new run.
    for (const [otherId, other] of map) {
      if (otherId !== taskId && other.sdkTaskId === task.sdkTaskId) {
        const { sdkTaskId: _detached, ...rest } = other;
        map.set(otherId, { ...rest, sdkBindingRetired: true });
      }
    }
  }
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
  if (!map || map.size === 0) {
    sessionRunnerEpoch.delete(runtimeJid);
    sessionQueryRunEpochs.delete(runtimeJid);
    return { changed: false, tasks: [] };
  }
  sessionRunnerEpoch.set(runtimeJid, currentRunnerEpoch(runtimeJid) + 1);
  let changed = false;
  for (const [id, task] of map) {
    const hadLiveBinding =
      Boolean(task.sdkTaskId) && supportsLiveSdkTaskOutput(task.taskType);
    const { sdkTaskId: _detached, ...rest } = task;
    if (task.status === 'running') {
      if (task.subagentTrace) task.subagentTrace.activeTools = [];
      map.set(id, {
        ...rest,
        status: 'stopped',
        updatedAt: now,
        endedAt: now,
        summary: task.summary || '运行进程已退出',
        fromPriorRunner: true,
        sdkBindingRetired: true,
      });
      changed = true;
    } else if (
      !task.fromPriorRunner ||
      !task.sdkBindingRetired ||
      task.sdkTaskId !== undefined
    ) {
      map.set(id, { ...rest, fromPriorRunner: true, sdkBindingRetired: true });
      if (hadLiveBinding) changed = true;
    }
  }
  pruneTrackedSessions();
  return { changed, tasks: sortTasks(map) };
}

export function clearSessionBackgroundTasks(runtimeJid: string): boolean {
  sessionPrivateBackgroundTaskIds.delete(runtimeJid);
  sessionRunnerEpoch.delete(runtimeJid);
  sessionQueryRunEpochs.delete(runtimeJid);
  return sessionTasks.delete(runtimeJid);
}

/** Clear all in-memory background tasks belonging to a workspace (e.g. on execution mode switch). */
export function clearWorkspaceBackgroundTasks(workspaceJid: string): void {
  const prefix = `${workspaceJid}#agent:`;
  for (const key of [...sessionTasks.keys()]) {
    if (key === workspaceJid || key.startsWith(prefix)) {
      sessionTasks.delete(key);
    }
  }
  for (const key of [...sessionPrivateBackgroundTaskIds.keys()]) {
    if (key === workspaceJid || key.startsWith(prefix)) {
      sessionPrivateBackgroundTaskIds.delete(key);
    }
  }
  for (const key of [...sessionRunnerEpoch.keys()]) {
    if (key === workspaceJid || key.startsWith(prefix)) {
      sessionRunnerEpoch.delete(key);
    }
  }
  for (const key of [...sessionQueryRunEpochs.keys()]) {
    if (key === workspaceJid || key.startsWith(prefix)) {
      sessionQueryRunEpochs.delete(key);
    }
  }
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
  sessionRunnerEpoch.clear();
  sessionQueryRunEpochs.clear();
  recentToolSeq = 0;
}
