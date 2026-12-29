import { describe, expect, test } from 'vitest';
import {
  BACKGROUND_DOCK_AUTO_EXPAND_MAX,
  createDockExpandState,
  formatQuietDuration,
  isDockExpanded,
  reconcileDockExpandState,
  sanitizeTerminalOutput,
  sdkKindLabel,
  sdkStatusLabel,
  selectDockBackgroundItems,
  selectPanelBackgroundSections,
  summarizeBackgroundItems,
} from './background-work';
import type { SessionBackgroundTask } from '../stores/background-tasks';
import type { WorkItemView } from '../work-items';

function workItem(
  seq: number,
  overrides: Partial<WorkItemView> = {},
): WorkItemView {
  return {
    id: `wi-${seq}`,
    seq,
    workspaceJid: 'web:alpha',
    workspaceFolder: 'alpha',
    workspaceName: 'Alpha',
    channelJid: 'web:alpha#agent:main',
    channelName: null,
    agentId: `worker-${seq}`,
    title: `Worker ${seq}`,
    sourceMessageId: `delegate:${seq}`,
    sourceRouteJid: 'web:alpha#agent:main',
    origin: 'delegated',
    originAgentId: 'main',
    originInputId: 'in-1',
    originSessionName: '主会话',
    status: 'open',
    outcome: null,
    stage: 'working',
    lastReport: null,
    lastSummary: null,
    attention: null,
    approvedAt: null,
    createdAt: `2026-11-01T01:0${seq}:00.000Z`,
    updatedAt: `2026-11-01T01:0${seq}:00.000Z`,
    endedAt: null,
    ...overrides,
  } as WorkItemView;
}

function sdkTask(
  id: string,
  overrides: Partial<SessionBackgroundTask> = {},
): SessionBackgroundTask {
  return {
    id,
    taskType: 'local_bash',
    title: `Cmd ${id}`,
    status: 'running',
    startedAt: Date.parse('2026-11-01T01:00:00.000Z'),
    updatedAt: Date.parse('2026-11-01T01:05:00.000Z'),
    hasOutputFile: false,
    hasLiveOutput: true,
    ...overrides,
  };
}

describe('background-work aggregation and dock policy', () => {
  test('auto-expands <=2 items, auto-collapses >=3, and resets manual override across buckets', () => {
    expect(BACKGROUND_DOCK_AUTO_EXPAND_MAX).toBe(2);

    let state = createDockExpandState(2);
    expect(isDockExpanded(state, 2)).toBe(true);

    // User manually collapses while at 2 items; stays collapsed at 1 item (same bucket).
    state = { bucket: 'compact', manualOverride: false };
    expect(isDockExpanded(state, 1)).toBe(false);

    // Growing to 3 items crosses into 'many' bucket -> resets manual override -> collapsed.
    state = reconcileDockExpandState(state, 3);
    expect(isDockExpanded(state, 3)).toBe(false);

    // User expands while in 'many'; stays expanded at 4 items.
    state = { bucket: 'many', manualOverride: true };
    expect(isDockExpanded(state, 4)).toBe(true);

    // Shrinking back to 2 items crosses into 'compact' -> auto-expanded again.
    state = reconcileDockExpandState(state, 2);
    expect(isDockExpanded(state, 2)).toBe(true);
    expect(isDockExpanded(state, 0)).toBe(false);
  });

  test('selectDockBackgroundItems aggregates delegated workers and SDK tasks by priority', () => {
    const personWroteAt = Date.parse('2026-11-01T02:00:00.000Z');
    const items = selectDockBackgroundItems({
      workItems: [
        workItem(1, { lastSummary: 'running worker' }),
        workItem(2, {
          stage: 'answer',
          lastReport: 'blocked',
          attention: 'need choice',
        }),
        workItem(3, {
          status: 'ended',
          stage: 'ended',
          outcome: 'completed',
          endedAt: '2026-11-01T03:00:00.000Z',
        }),
        workItem(4, {
          status: 'ended',
          stage: 'ended',
          outcome: 'completed',
          endedAt: '2026-11-01T01:30:00.000Z', // before personWroteAt -> omitted
        }),
        workItem(5, { origin: 'team', originAgentId: null }),
      ],
      sdkTasks: [
        sdkTask('bash-run', {
          startedAt: Date.parse('2026-11-01T01:02:00.000Z'),
        }),
        sdkTask('bash-fail-new', {
          status: 'failed',
          endedAt: Date.parse('2026-11-01T02:30:00.000Z'),
        }),
        sdkTask('bash-fail-old', {
          status: 'failed',
          endedAt: Date.parse('2026-11-01T01:30:00.000Z'), // before personWroteAt -> omitted
        }),
        sdkTask('bash-done', {
          status: 'completed',
          endedAt: Date.parse('2026-11-01T03:00:00.000Z'), // completed SDK stays in panel only
        }),
      ],
      sessionId: 'main',
      personWroteAt,
      includeDelegated: true,
    });

    expect(items.map((entry) => entry.key)).toEqual([
      'work:wi-2', // attention (priority 0)
      'sdk:bash-fail-new', // failed (priority 1)
      'work:wi-1', // running (priority 2, 01:01)
      'sdk:bash-run', // running (priority 2, 01:02)
      'work:wi-3', // ended after personWroteAt (priority 3)
    ]);

    expect(summarizeBackgroundItems(items)).toEqual({
      total: 5,
      attention: 1,
      running: 2,
      failed: 1,
      completed: 1,
      stopped: 0,
    });
  });

  test('single-task mode omits delegated workers while keeping SDK background tasks', () => {
    const items = selectDockBackgroundItems({
      workItems: [workItem(1)],
      sdkTasks: [sdkTask('mon-1', { taskType: 'monitor', title: 'Watch log' })],
      sessionId: 'main',
      personWroteAt: 0,
      includeDelegated: false,
    });
    expect(items.map((i) => i.key)).toEqual(['sdk:mon-1']);
  });

  test('selectPanelBackgroundSections partitions into attention, running, and ended', () => {
    const sections = selectPanelBackgroundSections({
      workItems: [
        workItem(1, { stage: 'answer', attention: '确认继续？' }),
        workItem(2, { stage: 'working' }),
        workItem(3, {
          status: 'ended',
          stage: 'ended',
          outcome: 'stopped',
          endedAt: '2026-11-01T04:00:00.000Z',
        }),
        workItem(4, { originAgentId: 'other-session' }),
      ],
      sdkTasks: [
        sdkTask('bash-1', { status: 'running' }),
        sdkTask('bash-2', {
          status: 'completed',
          endedAt: Date.parse('2026-11-01T05:00:00.000Z'),
        }),
      ],
      sessionId: 'main',
      includeDelegated: true,
    });

    expect(sections.attention.map((i) => i.key)).toEqual(['work:wi-1']);
    expect(sections.running.map((i) => i.key)).toEqual([
      'sdk:bash-1',
      'work:wi-2',
    ]);
    expect(sections.ended.map((i) => i.key)).toEqual([
      'sdk:bash-2',
      'work:wi-3',
    ]);
  });

  test('sanitizeTerminalOutput strips ANSI/OSC/control codes and collapses progress overwrites', () => {
    const raw =
      '\u001b]0;Window Title\u0007\u001b[32mPASS\u001b[0m line 1\r\n' +
      'progress 10%\rprogress 50%\rprogress 100%\r\n' +
      'clean\u0007\u0008line\n';
    expect(sanitizeTerminalOutput(raw)).toEqual({
      text: 'PASS line 1\nprogress 100%\ncleanline\n',
      lineCount: 3,
    });
    expect(sanitizeTerminalOutput('')).toEqual({ text: '', lineCount: 0 });
    expect(sanitizeTerminalOutput('\u001b[31m\u001b[0m')).toEqual({
      text: '',
      lineCount: 0,
    });
  });

  test('formats quiet durations and SDK labels cleanly', () => {
    expect(formatQuietDuration(59_999)).toBeNull();
    expect(formatQuietDuration(60_000)).toBe('已静默 1m');
    expect(formatQuietDuration(2 * 3600_000)).toBe('已静默 2h');
    expect(formatQuietDuration(25 * 3600_000)).toBe('已静默 1d');

    expect(sdkKindLabel('local_bash')).toBe('命令');
    expect(sdkKindLabel('monitor')).toBe('监视器');
    expect(sdkKindLabel('monitor_file')).toBe('监视器');
    expect(sdkKindLabel('local_agent')).toBe('子代理');
    expect(sdkKindLabel('local_workflow')).toBe('工作流');
    expect(sdkKindLabel('mcp_fetch')).toBe('MCP 任务');

    expect(sdkStatusLabel('running')).toBe('运行中');
    expect(sdkStatusLabel('completed')).toBe('已完成');
    expect(sdkStatusLabel('failed')).toBe('失败');
    expect(sdkStatusLabel('stopped')).toBe('已停止');
  });
});
