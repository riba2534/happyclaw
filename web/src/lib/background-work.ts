import { sessionDelegations } from './multitask';
import { workItemTitle, workStageLabel } from './team-mode';
import type { SessionBackgroundTask } from '../stores/background-tasks';
import type { WorkItemView } from '../work-items';

/**
 * Threshold for the composer-docked background work shelf:
 * - <= 2 items: expanded by default so 1-2 active tasks stay immediately readable
 * - >= 3 items: collapsed into a single summary bar so parallel tasks never
 *   crowd the conversation or push streaming replies out of view.
 */
export const BACKGROUND_DOCK_AUTO_EXPAND_MAX = 2;

export type BackgroundDockBucket = 'empty' | 'compact' | 'many';

export type UnifiedBackgroundKind = 'delegated' | 'sdk';

export type BackgroundItemStatus =
  | 'attention'
  | 'running'
  | 'failed'
  | 'completed'
  | 'stopped';

export interface UnifiedBackgroundItem {
  key: string;
  kind: UnifiedBackgroundKind;
  status: BackgroundItemStatus;
  /** Higher urgency sorts first: 0 = attention, 1 = failed, 2 = running, 3 = ended. */
  priority: number;
  title: string;
  subtitle?: string;
  statusLabel: string;
  startedAtMs: number;
  endedAtMs?: number;
  seq?: number;
  workItem?: WorkItemView;
  sdkTask?: SessionBackgroundTask;
}

export interface UnifiedBackgroundSummary {
  total: number;
  attention: number;
  running: number;
  failed: number;
  completed: number;
  stopped: number;
}

export function backgroundDockBucket(count: number): BackgroundDockBucket {
  if (count <= 0) return 'empty';
  return count <= BACKGROUND_DOCK_AUTO_EXPAND_MAX ? 'compact' : 'many';
}

export function defaultDockExpanded(count: number): boolean {
  return count > 0 && count <= BACKGROUND_DOCK_AUTO_EXPAND_MAX;
}

export interface DockExpandState {
  bucket: BackgroundDockBucket;
  manualOverride: boolean | null;
}

export function createDockExpandState(count: number): DockExpandState {
  return {
    bucket: backgroundDockBucket(count),
    manualOverride: null,
  };
}

/**
 * Reconciles manual expand/collapse toggles against item-count bucket changes.
 * Crossing the `<= 2` / `>= 3` boundary (or emptying out) resets any manual
 * override so the auto-expand / auto-collapse policy re-engages, while staying
 * within the same bucket preserves the user's choice.
 */
export function reconcileDockExpandState(
  state: DockExpandState,
  count: number,
): DockExpandState {
  const nextBucket = backgroundDockBucket(count);
  if (nextBucket === state.bucket) return state;
  return { bucket: nextBucket, manualOverride: null };
}

export function isDockExpanded(state: DockExpandState, count: number): boolean {
  if (count <= 0) return false;
  const reconciled = reconcileDockExpandState(state, count);
  if (reconciled.manualOverride !== null) return reconciled.manualOverride;
  return defaultDockExpanded(count);
}

export function isSubagentTaskType(taskType: string): boolean {
  return (
    taskType === 'local_agent' ||
    taskType === 'remote_agent' ||
    taskType === 'in_process_teammate'
  );
}

export function isShellOrMonitorTaskType(taskType: string): boolean {
  return (
    taskType === 'local_bash' ||
    taskType === 'monitor' ||
    taskType.startsWith('monitor_')
  );
}

function delegatedStatus(item: WorkItemView): {
  status: BackgroundItemStatus;
  priority: number;
} {
  if (item.status === 'open') {
    if (
      item.stage === 'answer' ||
      item.stage === 'approval' ||
      item.stage === 'blocked' ||
      item.lastReport === 'blocked'
    ) {
      return { status: 'attention', priority: 0 };
    }
    if (item.stage === 'failed') {
      return { status: 'failed', priority: 1 };
    }
    return { status: 'running', priority: 2 };
  }
  if (item.outcome === 'failed') return { status: 'failed', priority: 1 };
  if (item.outcome === 'stopped') return { status: 'stopped', priority: 3 };
  return { status: 'completed', priority: 3 };
}

function sdkStatus(task: SessionBackgroundTask): {
  status: BackgroundItemStatus;
  priority: number;
} {
  switch (task.status) {
    case 'running':
      return { status: 'running', priority: 2 };
    case 'failed':
      return { status: 'failed', priority: 1 };
    case 'stopped':
      return { status: 'stopped', priority: 3 };
    case 'completed':
      return { status: 'completed', priority: 3 };
  }
}

export function sdkStatusLabel(
  status: SessionBackgroundTask['status'],
): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'stopped':
      return '已停止';
  }
}

export function sdkKindLabel(taskType: string): string {
  if (taskType.startsWith('mcp_')) return 'MCP 任务';
  if (taskType === 'local_bash') return '命令';
  if (taskType === 'monitor' || taskType.startsWith('monitor_')) {
    return '监视器';
  }
  if (taskType === 'local_workflow') return '工作流';
  if (isSubagentTaskType(taskType)) {
    return '子代理';
  }
  return '后台任务';
}

function parseIsoMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function toUnifiedDelegated(item: WorkItemView): UnifiedBackgroundItem {
  const { status, priority } = delegatedStatus(item);
  const subtitle =
    (item.attention || item.lastSummary || '').trim() || undefined;
  return {
    key: `work:${item.id}`,
    kind: 'delegated',
    status,
    priority,
    title: workItemTitle(item),
    subtitle,
    statusLabel: workStageLabel(item),
    startedAtMs: parseIsoMs(item.createdAt),
    endedAtMs: item.endedAt ? parseIsoMs(item.endedAt) : undefined,
    seq: item.seq,
    workItem: item,
  };
}

function toUnifiedSdk(task: SessionBackgroundTask): UnifiedBackgroundItem {
  const { status, priority } = sdkStatus(task);
  const subtitle =
    (task.summary || task.lastToolName || '').trim() || undefined;
  return {
    key: `sdk:${task.id}`,
    kind: 'sdk',
    status,
    priority,
    title: task.title,
    subtitle,
    statusLabel: sdkStatusLabel(task.status),
    startedAtMs: task.startedAt,
    endedAtMs: task.endedAt,
    sdkTask: task,
  };
}

function compareUnified(
  a: UnifiedBackgroundItem,
  b: UnifiedBackgroundItem,
): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.kind === 'delegated' && b.kind === 'delegated') {
    return (a.seq ?? 0) - (b.seq ?? 0);
  }
  // Ended items show newest first; active items preserve launch order.
  if (a.priority === 3) {
    return (b.endedAtMs ?? b.startedAtMs) - (a.endedAtMs ?? a.startedAtMs);
  }
  return a.startedAtMs - b.startedAtMs;
}

/**
 * Collects the active background work shown in the composer dock for a session:
 * - Delegated work items: open ones always, ended ones until `personWroteAt`
 * - SDK background tasks: running ones always, failed ones until `personWroteAt`
 *   (completed/stopped SDK tasks stay accessible in the detail panel).
 */
export function selectDockBackgroundItems({
  workItems,
  sdkTasks,
  sessionId,
  personWroteAt,
  includeDelegated = true,
}: {
  workItems: Iterable<WorkItemView>;
  sdkTasks: readonly SessionBackgroundTask[];
  sessionId: string;
  personWroteAt: number;
  includeDelegated?: boolean;
}): UnifiedBackgroundItem[] {
  const unified: UnifiedBackgroundItem[] = [];
  if (includeDelegated) {
    const delegated = sessionDelegations(workItems, sessionId, personWroteAt);
    for (const item of delegated) {
      unified.push(toUnifiedDelegated(item));
    }
  }
  for (const task of sdkTasks) {
    if (task.status === 'running') {
      unified.push(toUnifiedSdk(task));
    } else if (
      task.status === 'failed' &&
      (task.endedAt ?? task.updatedAt) > personWroteAt
    ) {
      unified.push(toUnifiedSdk(task));
    }
  }
  return unified.sort(compareUnified);
}

/**
 * Collects all background work for the detail panel (delegated workers
 * belonging to this session — both open and ended — plus all SDK background
 * tasks for this session), split into Attention, Running, and Ended.
 */
export function selectPanelBackgroundSections({
  workItems,
  sdkTasks,
  sessionId,
  includeDelegated = true,
}: {
  workItems: Iterable<WorkItemView>;
  sdkTasks: readonly SessionBackgroundTask[];
  sessionId: string;
  includeDelegated?: boolean;
}): {
  attention: UnifiedBackgroundItem[];
  running: UnifiedBackgroundItem[];
  ended: UnifiedBackgroundItem[];
  all: UnifiedBackgroundItem[];
} {
  const all: UnifiedBackgroundItem[] = [];
  if (includeDelegated) {
    for (const item of workItems) {
      if (item.origin !== 'delegated' || item.originAgentId !== sessionId) {
        continue;
      }
      all.push(toUnifiedDelegated(item));
    }
  }
  for (const task of sdkTasks) {
    all.push(toUnifiedSdk(task));
  }
  all.sort(compareUnified);
  const attention: UnifiedBackgroundItem[] = [];
  const running: UnifiedBackgroundItem[] = [];
  const ended: UnifiedBackgroundItem[] = [];
  for (const entry of all) {
    if (
      entry.status === 'attention' ||
      (entry.workItem?.status === 'open' && entry.status === 'failed')
    ) {
      attention.push(entry);
    } else if (entry.status === 'running') {
      running.push(entry);
    } else {
      ended.push(entry);
    }
  }
  return { attention, running, ended, all };
}

export interface SanitizedTerminalOutput {
  text: string;
  lineCount: number;
}

// Strips common ANSI escape sequences:
// - OSC: ESC ] ... (BEL | ESC \) — window titles, hyperlinks, shell integration
// - DCS / SOS / PM / APC: ESC (P | X | ^ | _) ... ESC \
// - CSI: ESC [ params intermediates final — colors, cursor moves, erase-in-line
// - Charset designation: ESC ( | ) | * | + <char>
// - Two-byte ESC sequences: ESC [@-Z\^_=>]
const ANSI_ESCAPE_RE =
  /\u001b\][\s\S]*?(?:\u0007|\u001b\\)|\u001b[PX^_][\s\S]*?\u001b\\|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[()*+][0-9A-Za-z]|\u001b[@-Z\\^_=>]/g;

// Stray C0/DEL control characters (preserving \t, \n, and \r for line handling).
const STRAY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Strips ANSI CSI/OSC escape codes and stray terminal control characters,
 * normalizes CRLF to LF, collapses bare `\r` progress-bar overwrites within
 * each line to their final segment, and computes an accurate line count (empty
 * string is 0; a single trailing `\n` does not add an extra blank line).
 */
export function sanitizeTerminalOutput(raw: string): SanitizedTerminalOutput {
  if (!raw) return { text: '', lineCount: 0 };
  const stripped = raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(STRAY_CONTROL_RE, '');
  if (!stripped) return { text: '', lineCount: 0 };

  const text = stripped.includes('\r')
    ? stripped
        .split('\n')
        .map((line) => {
          if (!line.includes('\r')) return line;
          const withoutTrailingCr = line.replace(/\r+$/, '');
          if (!withoutTrailingCr) return '';
          const lastCr = withoutTrailingCr.lastIndexOf('\r');
          return lastCr === -1
            ? withoutTrailingCr
            : withoutTrailingCr.slice(lastCr + 1);
        })
        .join('\n')
    : stripped;

  if (!text) return { text: '', lineCount: 0 };
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return { text, lineCount: body.split('\n').length };
}

export const QUIET_OUTPUT_THRESHOLD_MS = 60_000;

/**
 * Formats how long a running task's output has stayed unchanged once it reaches
 * the 60s threshold (e.g. `已静默 5m`, `已静默 2h`, `已静默 1d`).
 */
export function formatQuietDuration(quietMs: number): string | null {
  if (!Number.isFinite(quietMs) || quietMs < QUIET_OUTPUT_THRESHOLD_MS) {
    return null;
  }
  const minutes = Math.floor(quietMs / 60_000);
  if (minutes < 60) return `已静默 ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `已静默 ${hours}h`;
  return `已静默 ${Math.floor(hours / 24)}d`;
}

export function summarizeBackgroundItems(
  items: readonly UnifiedBackgroundItem[],
): UnifiedBackgroundSummary {
  const summary: UnifiedBackgroundSummary = {
    total: items.length,
    attention: 0,
    running: 0,
    failed: 0,
    completed: 0,
    stopped: 0,
  };
  for (const item of items) {
    if (item.status === 'attention') summary.attention++;
    else if (item.status === 'running') summary.running++;
    else if (item.status === 'failed') summary.failed++;
    else if (item.status === 'completed') summary.completed++;
    else if (item.status === 'stopped') summary.stopped++;
  }
  return summary;
}
