import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { StreamEvent } from './stream-event.types.js';
import type { InteractionMode } from './types.js';
import type { TurnTraceExposure } from './turn-trace.js';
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

interface InternalBackgroundTask extends Omit<
  PublicBackgroundTask,
  'hasOutputFile' | 'hasLiveOutput' | 'hasSubagentTrace'
> {
  toolUseId?: string;
  lastPublishedAt?: number;
  leftLevel?: boolean;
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
  /** True when `title` was derived from the shell/Monitor command text. */
  titleFromCommand?: boolean;
  /** Execution mode that produced this task (prevents reading container paths on host). */
  originExecutionMode?: 'host' | 'container';
  /** Actual mode of the launching turn; later callbacks can be from another turn. */
  originProactive?: boolean;
}

export interface BackgroundTaskVisibilityPolicy extends Partial<TurnTraceExposure> {
  proactiveOverride?: TurnTraceExposure;
}

function taskExposure(
  task: InternalBackgroundTask,
  policy: BackgroundTaskVisibilityPolicy,
): BackgroundTaskVisibilityPolicy {
  if (policy.progressOnly || policy.proactive || !task.originProactive)
    return policy;
  return policy.proactiveOverride ?? { progressOnly: true };
}

export interface BackgroundTaskOutputTail {
  text: string;
  truncated: boolean;
  totalBytes: number;
  missing?: boolean;
  binary?: boolean;
  waiting?: boolean;
  unavailable?: boolean;
  unavailableReason?: TaskOutputHostUnavailableReason;
  liveSource?: 'file' | 'sdk_control';
  subagentTrace?: BackgroundTaskSubagentTrace;
}

const MAX_TASKS_PER_SESSION = 30;
const MAX_TRACKED_SESSIONS = 200;
const PROGRESS_BROADCAST_INTERVAL_MS = 1_000;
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

export function isTaskLifecycleEvent(event: StreamEvent): boolean {
  return (
    event.eventType === 'task_start' ||
    event.eventType === 'task_progress' ||
    event.eventType === 'task_updated' ||
    event.eventType === 'task_notification'
  );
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
  // A system alias of the temp root is OK (e.g. /tmp -> /private/tmp),
  // but a symlink inside the task tree must not redirect an established
  // session/task slot to a different file elsewhere under the same root.
  for (const root of [os.tmpdir(), '/tmp', '/private/tmp']) {
    if (!isPathInsideDir(filePath, root)) continue;
    try {
      const expected = path.join(
        fs.realpathSync(root),
        path.relative(root, filePath),
      );
      if (real === expected) return { real, stat: lstat };
    } catch {
      /* temp root not present */
    }
  }
  return null;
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
      sessionRunnerEpoch.delete(jid);
      sessionQueryRunEpochs.delete(jid);
    }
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
  const title =
    proactive && task.titleFromCommand
      ? genericTitleForType(task.taskType)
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

/** null suppresses a hidden update; [] is an actual list clear. */
export function projectSessionBackgroundTasks(
  runtimeJid: string,
  policy: BackgroundTaskVisibilityPolicy,
): PublicBackgroundTask[] | null {
  if (policy.progressOnly) return null;
  const map = sessionTasks.get(runtimeJid);
  if (!map?.size) return [];
  const running: PublicBackgroundTask[] = [];
  const ended: PublicBackgroundTask[] = [];
  for (const task of map.values()) {
    const exposure = taskExposure(task, policy);
    if (exposure.progressOnly) continue;
    const rows = isRunning(task.status) ? running : ended;
    rows.push(toPublic(task, exposure));
  }
  if (!running.length && !ended.length) return null;
  running.sort((a, b) => a.startedAt - b.startedAt);
  ended.sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt));
  return [...running, ...ended];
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
  return projectSessionBackgroundTasks(runtimeJid, policy) ?? [];
}

export function matchesSessionBackgroundTaskRun(
  runtimeJid: string,
  taskId: string,
  queryRunId: string | undefined,
): boolean {
  const map = sessionTasks.get(runtimeJid);
  const task = map && findTask(map, taskId);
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

// A level can arrive before task_started supplies a tool ID. Keep the initial
// public ID stable, but correlate child events using the tool ID once known.
function findTask(
  map: Map<string, InternalBackgroundTask>,
  id: string,
): InternalBackgroundTask | undefined {
  const direct = map.get(id);
  if (direct?.status === 'running') return direct;
  for (const task of map.values()) {
    if (task.status === 'running' && task.toolUseId === id) return task;
  }
  return direct;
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
  originProactive?: boolean;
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
    originProactive: task.originProactive,
    hasSubagentTrace: traceHasContent(task.subagentTrace),
  };
}

export function readBackgroundTaskSubagentOutput(
  runtimeJid: string,
  taskId: string,
  policy: BackgroundTaskVisibilityPolicy = {},
): BackgroundTaskOutputTail | null {
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task || !isSubagentTaskType(task.taskType)) return null;
  const exposure = taskExposure(task, policy);
  if (exposure.progressOnly) return null;
  const trace = cloneSubagentTrace(task.subagentTrace);
  if (exposure.proactive) {
    delete trace.finalResult;
    trace.textTail = '';
    if (!exposure.includeThinking) {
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

/** Resolve output for an authorized session. A missing source is not a
 * missing task: callers can distinguish waiting, missing and unsupported. */
export async function readSessionBackgroundTaskOutput(
  runtimeJid: string,
  taskId: string,
  {
    exposure,
    canReadHostFile,
    ipcRootDir,
  }: {
    exposure: BackgroundTaskVisibilityPolicy;
    canReadHostFile: boolean;
    ipcRootDir: string;
  },
): Promise<BackgroundTaskOutputTail | null> {
  if (exposure.progressOnly) return null;
  const task = getSessionBackgroundTaskInternal(runtimeJid, taskId);
  if (!task) return null;
  if (isSubagentTaskType(task.taskType)) {
    return readBackgroundTaskSubagentOutput(runtimeJid, taskId, exposure);
  }
  if (exposure.proactive || task.originProactive) return null;

  const hasHostFile = (
    row: Pick<InternalBackgroundTask, 'originExecutionMode' | 'outputFile'>,
  ) =>
    canReadHostFile &&
    row.originExecutionMode !== 'container' &&
    !!row.outputFile;
  const file = hasHostFile(task)
    ? readBackgroundTaskOutputTail(runtimeJid, taskId)
    : null;
  if (file && !file.missing) return file;

  const empty = { text: '', truncated: false, totalBytes: 0 };
  const supportsLive = supportsLiveSdkTaskOutput(task.taskType);
  if (!task.sdkTaskId || !supportsLive) {
    if (supportsLive && task.status === 'running')
      return { ...empty, waiting: true };
    return hasHostFile(task) ? { ...empty, missing: true } : null;
  }

  const live = await requestBackgroundTaskLiveOutputWithStatus(
    ipcRootDir,
    task.sdkTaskId,
  );
  // A task ID can be reused while IPC is pending. Never return the replacement
  // row's output. A retired binding may still have its own Host file.
  const current = getSessionBackgroundTaskInternal(runtimeJid, taskId);
  if (
    !current ||
    current.startedAt !== task.startedAt ||
    current.runnerEpoch !== task.runnerEpoch ||
    current.ownerQueryRunId !== task.ownerQueryRunId
  )
    return null;
  if (current.sdkTaskId !== task.sdkTaskId) {
    if (!hasHostFile(current)) return null;
    return (
      readBackgroundTaskOutputTail(runtimeJid, taskId) ?? {
        ...empty,
        missing: true,
      }
    );
  }
  if (live.ok) return live.output;
  const failed = { ...empty, unavailableReason: live.reason };
  if (live.reason === 'unsupported') return { ...failed, unavailable: true };
  if (current.status === 'running') return { ...failed, waiting: true };
  return hasHostFile(current)
    ? { ...failed, missing: true }
    : { ...failed, unavailable: true };
}

function recordSubagentStreamEvent(
  task: InternalBackgroundTask,
  event: StreamEvent,
  now: number,
): boolean {
  if (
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
 * and sub-agents (`isBackground === false`). Return true when a new list
 * should be published. Only the broadcaster knows which fields are visible.
 */
export function recordBackgroundTaskEvent(
  runtimeJid: string,
  event: StreamEvent,
  now = Date.now(),
  options: {
    executionMode?: 'host' | 'container';
    interactionMode?: InteractionMode;
  } = {},
): boolean {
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
      const task = findTask(map, event.parentToolUseId);
      if (!task) return false;
      const hadTrace = traceHasContent(task.subagentTrace);
      const hadProactiveAct = traceHasContent(task.subagentTrace, {
        proactive: true,
      });
      const hadProactiveFull = traceHasContent(task.subagentTrace, {
        proactive: true,
        includeThinking: true,
      });
      if (recordSubagentStreamEvent(task, event, now)) {
        const gainedTrace =
          (!hadTrace && traceHasContent(task.subagentTrace)) ||
          (!hadProactiveAct &&
            traceHasContent(task.subagentTrace, { proactive: true })) ||
          (!hadProactiveFull &&
            traceHasContent(task.subagentTrace, {
              proactive: true,
              includeThinking: true,
            }));
        return gainedTrace;
      }
    }
    return false;
  }

  if (!isTaskLifecycleEvent(event)) {
    return false;
  }

  const taskId = event.taskId || event.toolUseId;
  if (!taskId) return false;
  const existingMap = sessionTasks.get(runtimeJid);
  const incomingSdkTaskId =
    event.sdkTaskId && SAFE_SDK_TASK_ID_RE.test(event.sdkTaskId)
      ? event.sdkTaskId
      : undefined;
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
  if (isSdkIdRebindEvent && incomingSdkTaskId && existingMap) {
    for (const [otherId, other] of existingMap) {
      if (otherId !== taskId && other.sdkTaskId === incomingSdkTaskId) {
        const { sdkTaskId: _detached, outputFile: _oldPath, ...rest } = other;
        existingMap.set(otherId, {
          ...rest,
          sdkBindingRetired: true,
          outputFileRetired: true,
          ...(other.status === 'running'
            ? { status: 'stopped', endedAt: now, updatedAt: now }
            : {}),
        });
        detachedReusedLiveBinding = true;
      }
    }
  }
  const existingForOutputCheck = existingMap?.get(taskId);
  // The SDK session, task ID and file slot must agree, even when a Host
  // Runner sends an unexpected path. Container paths never reach the FS.
  const incomingOutputFile =
    options.executionMode !== 'container' &&
    existingForOutputCheck?.originExecutionMode !== 'container' &&
    incomingSdkTaskId &&
    event.sessionId &&
    SAFE_SDK_TASK_ID_RE.test(event.sessionId) &&
    event.taskType === 'local_bash' &&
    event.outputFile &&
    path.isAbsolute(event.outputFile) &&
    path.normalize(event.outputFile) === event.outputFile &&
    event.outputFile.endsWith(
      `/${event.sessionId}/tasks/${incomingSdkTaskId}.output`,
    )
      ? event.outputFile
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
      Boolean(event.sdkTaskId) &&
      existingMap.get(taskId)?.status === 'running'
    ) {
      existingMap.delete(taskId);
      removedProvisional = true;
    }
    return detachedReusedLiveBinding || removedProvisional;
  }
  let existing = existingMap?.get(taskId);

  // If a resumed task in a new runner instance reuses a tool_use_id retained
  // from an exited runner (via task_start — background or foreground — or an
  // authoritative background-launch task_updated), archive the prior runner's
  // row (without sdkTaskId) so subsequent foreground or background events
  // cannot mutate or collide with the retained history row.
  if (existing?.fromPriorRunner && isSdkIdRebindEvent && existingMap) {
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
        : { outputFileRetired: true }),
      id: archivedId,
      sdkBindingRetired: true,
    });
    existingMap.delete(taskId);
    existing = undefined;
    detachedReusedLiveBinding = true;
  }

  // Only the Runner observer decides whether a task was launched in the
  // background. A delayed notification or progress sample cannot create a row.
  if (
    (!existing && (!isSdkIdRebindEvent || event.isBackground !== true)) ||
    (existing &&
      event.eventType === 'task_start' &&
      (existing.status !== 'running' || event.isBackground === false))
  ) {
    return detachedReusedLiveBinding;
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
      ...(event.queryRunId ? { ownerQueryRunId: event.queryRunId } : {}),
      runnerEpoch: currentRunnerEpoch(runtimeJid),
      originProactive: options.interactionMode === 'proactive',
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
    // The host may announce a warm run before the previous query closes.
    // Bind its first accepted task to the actual epoch. Never move a known
    // run to a newer epoch merely because a late progress/terminal frame came.
    const epoch = sessionQueryRunEpochs.get(runtimeJid)?.get(event.queryRunId);
    if (
      !task.fromPriorRunner &&
      (epoch === undefined || (!existing && epoch !== task.runnerEpoch))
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
  if (event.toolUseId) task.toolUseId = event.toolUseId;
  if (event.subagentType && !task.subagentType) {
    task.subagentType = event.subagentType;
  }
  if (command && !task.command) {
    task.command = command;
  }
  if (outputFile) task.outputFile = outputFile;
  if (sdkTaskId) task.sdkTaskId = sdkTaskId;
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
      // The Runner adds a display ellipsis *after* clipping. The original
      // may exceed the retained prefix by fewer than the ellipsis's 3 bytes.
      const rawBytes = Buffer.byteLength(
        event.taskResultTruncated && trimmedResult.endsWith('…')
          ? trimmedResult.slice(0, -1)
          : trimmedResult,
        'utf8',
      );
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
    if (event.backgroundListed === false && task.status === 'running') {
      task.status = 'stopped';
      task.leftLevel = true;
      task.endedAt = now;
    } else if (event.backgroundListed === true && task.leftLevel) {
      task.status = 'running';
      delete task.leftLevel;
      delete task.endedAt;
    } else if (patch?.status && TERMINAL_TASK_STATUSES.has(patch.status)) {
      delete task.leftLevel;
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
    task.endedAt = task.leftLevel ? now : (task.endedAt ?? now);
    delete task.leftLevel;
    const summary = clip(event.taskSummary || event.summary, MAX_SUMMARY_CHARS);
    if (summary) task.summary = summary;
    if (task.subagentTrace) task.subagentTrace.activeTools = [];
    applyCapturedFinalResult();
  }

  // Keep GET current even during bursts. Avoid sorting, projecting and sending
  // the full list on every progress/metadata sample; lifecycle edges bypass it.
  const sample =
    existing &&
    !detachedReusedLiveBinding &&
    task.status === existing.status &&
    task.outputFile === existing.outputFile &&
    task.sdkTaskId === existing.sdkTaskId &&
    task.taskType === existing.taskType &&
    task.command === existing.command &&
    (event.eventType === 'task_progress' ||
      (event.eventType === 'task_updated' && !event.taskPatch?.status));
  if (
    sample &&
    now - (task.lastPublishedAt ?? task.startedAt) <
      PROGRESS_BROADCAST_INTERVAL_MS
  ) {
    map.set(taskId, task);
    return false;
  }
  task.lastPublishedAt = now;
  map.set(taskId, task);
  pruneSessionMap(map);
  pruneTrackedSessions();
  return true;
}

/**
 * Mark any still-running background tasks in `runtimeJid` as stopped when the
 * underlying runner process exits (no background command can outlive a closed
 * runner).
 */
export function markSessionBackgroundTasksEndedOnRunnerExit(
  runtimeJid: string,
  now = Date.now(),
): boolean {
  const map = sessionTasks.get(runtimeJid);
  if (!map || map.size === 0) {
    sessionRunnerEpoch.delete(runtimeJid);
    sessionQueryRunEpochs.delete(runtimeJid);
    return false;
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
  return changed;
}

export function clearSessionBackgroundTasks(runtimeJid: string): boolean {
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
  sessionTasks.clear();
  sessionRunnerEpoch.clear();
  sessionQueryRunEpochs.clear();
  recentToolSeq = 0;
}
