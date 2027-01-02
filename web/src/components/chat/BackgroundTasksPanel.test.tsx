// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const copyToClipboard = vi.hoisted(() => vi.fn(async () => undefined));
const isPhoneRef = vi.hoisted(() => ({ value: false }));

vi.mock('../../api/client', () => ({ api }));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../utils/clipboard', () => ({ copyToClipboard }));
vi.mock('../layout/phone', () => ({
  useIsPhone: () => isPhoneRef.value,
}));

const { BackgroundTasksPanel } = await import('./BackgroundTasksPanel');
const { BackgroundWorkDock } = await import('./BackgroundWorkDock');
const { useAuthStore } = await import('../../stores/auth');
const { useChatStore } = await import('../../stores/chat');
const { useBackgroundTasksStore } =
  await import('../../stores/background-tasks');
import type { SessionBackgroundTask } from '../../stores/background-tasks';
const { useConfirmStore } = await import('../../stores/confirm');
const { useShellStore } = await import('../../stores/shell');
const { useWorkItemsStore } = await import('../../stores/work-items');
import type { WorkItemView } from '../../work-items';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WS = 'web:alpha';
const SESSION = 'sess-main';

function sdkTask(
  id: string,
  overrides: Partial<SessionBackgroundTask> = {},
): SessionBackgroundTask {
  return {
    id,
    taskType: 'local_bash',
    title: `Command ${id}`,
    command: 'npm test -- --watch',
    status: 'running',
    startedAt: Date.now() - 12_000,
    updatedAt: Date.now() - 1_000,
    hasOutputFile: false,
    hasLiveOutput: true,
    ...overrides,
  };
}

function delegatedItem(
  seq: number,
  overrides: Partial<WorkItemView> = {},
): WorkItemView {
  return {
    id: `wi-${seq}`,
    seq,
    workspaceJid: WS,
    workspaceFolder: 'alpha',
    workspaceName: 'Alpha',
    channelJid: `${WS}#agent:${SESSION}`,
    channelName: null,
    agentId: `worker-${seq}`,
    title: `派发任务 ${seq}`,
    sourceMessageId: `delegate:${seq}`,
    sourceRouteJid: `${WS}#agent:${SESSION}`,
    origin: 'delegated',
    originAgentId: SESSION,
    originInputId: 'in-1',
    originSessionName: '主会话',
    status: 'open',
    outcome: null,
    stage: 'working',
    lastReport: null,
    lastSummary: '正在执行验证',
    attention: null,
    approvedAt: null,
    createdAt: '2026-11-01T01:00:00.000Z',
    updatedAt: '2026-11-01T02:00:00.000Z',
    endedAt: null,
    ...overrides,
  } as WorkItemView;
}

let root: Root | null = null;

function PathProbe() {
  const loc = useLocation();
  return (
    <output data-testid="route-probe">
      {loc.pathname}
      {loc.search}
    </output>
  );
}

async function mount(node: React.ReactNode) {
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <PathProbe />
        {node}
      </MemoryRouter>,
    );
  });
}

const findButton = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find(
    (entry) => entry.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined;

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  isPhoneRef.value = false;
  vi.clearAllMocks();
  useAuthStore.setState({ user: null });
  useBackgroundTasksStore.setState({
    tasksBySession: {},
    versionBySession: {},
  });
  useWorkItemsStore.setState({
    items: {},
    requested: {},
    busy: {},
    details: {},
  });
  useShellStore.setState({ backgroundPanelRequest: null });
  useChatStore.setState({ groups: {}, agentStreaming: {} } as never);
});

describe('BackgroundWorkDock & BackgroundTasksPanel', () => {
  test('dock aggregates SDK tasks and delegated workers and requests panel focus on click', async () => {
    useWorkItemsStore.setState({
      items: { 'wi-1': delegatedItem(1) },
      requested: { [WS]: 'recent' },
      busy: {},
    });
    useBackgroundTasksStore
      .getState()
      .setTasks(SESSION, [sdkTask('bash-1', { title: 'Run dev server' })]);

    await mount(
      <BackgroundWorkDock
        groupJid={WS}
        sessionId={SESSION}
        workMode="multi"
        personWroteAt={0}
      />,
    );

    const dock = document.querySelector('[data-testid="background-work-dock"]');
    expect(dock?.getAttribute('data-expanded')).toBe('true');
    expect(dock?.getAttribute('data-item-count')).toBe('2');
    expect(dock?.textContent).toContain('#1 派发任务 1');
    expect(dock?.textContent).toContain('Run dev server');

    const sdkBtn = findButton('输出', dock!);
    expect(sdkBtn).toBeDefined();
    await act(async () => sdkBtn!.click());

    expect(useShellStore.getState().backgroundPanelRequest).toMatchObject({
      groupJid: WS,
      sessionId: SESSION,
      taskId: 'bash-1',
    });
  });

  test('renders read-only SDK output detail with ANSI cleanup, wrap toggle, copy, and back navigation', async () => {
    const task = sdkTask('bash-1', {
      title: 'Build workspace',
      command: 'npm run build',
      status: 'completed',
      endedAt: Date.now(),
    });
    useBackgroundTasksStore.getState().setTasks(SESSION, [task]);
    api.get.mockResolvedValue({
      text: '\u001b[32mOK\u001b[0m\r\nstep 1\rstep 2\n',
      truncated: true,
      totalBytes: 12000,
      liveSource: 'sdk_control',
    });

    await mount(
      <BackgroundTasksPanel
        groupJid={WS}
        agentId={SESSION}
        workMode="single"
        focusTaskId="bash-1"
      />,
    );

    expect(api.get).toHaveBeenCalledWith(
      '/api/groups/web%3Aalpha/agents/sess-main/background-tasks/bash-1/output',
    );
    const detail = document.querySelector(
      '[data-testid="background-task-detail"]',
    )!;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain('仅显示最后 8 KB 输出');
    expect(detail.textContent).toContain('最后 2 行 · 8 KB');
    const pre = document.querySelector(
      '[data-testid="background-task-output"]',
    )!;
    expect(pre.textContent).toBe('OK\nstep 2\n');
    expect(pre.textContent).not.toContain('\u001b');
    expect(pre.className).toContain('whitespace-pre-wrap');

    // Toggle line wrapping
    const wrapBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="background-output-wrap-toggle"]',
    )!;
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => wrapBtn.click());
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
    expect(pre.className).toContain('whitespace-pre');
    expect(pre.className).not.toContain('whitespace-pre-wrap');

    // Copy sanitized output
    const copyBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="background-output-copy"]',
    )!;
    await act(async () => copyBtn.click());
    expect(copyToClipboard).toHaveBeenCalledWith('OK\nstep 2\n');

    // Return to list via back button
    const backBtn = detail.querySelector<HTMLButtonElement>(
      'button[aria-label="返回列表"]',
    )!;
    await act(async () => backBtn.click());
    expect(
      document.querySelector('[data-testid="background-tasks-panel"]'),
    ).not.toBeNull();
  });

  test('stops polling and shows no toast on 403/404 or unsupported output', async () => {
    vi.useFakeTimers();
    const task = sdkTask('mon-1', {
      taskType: 'monitor',
      title: 'Monitor build',
      status: 'running',
    });
    useBackgroundTasksStore.getState().setTasks(SESSION, [task]);
    api.get.mockRejectedValue({ status: 404, message: 'Not available' });

    await mount(
      <BackgroundTasksPanel
        groupJid={WS}
        agentId={SESSION}
        focusTaskId="mon-1"
      />,
    );

    expect(api.get).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="background-output-unavailable"]')
        ?.textContent,
    ).toContain('该任务暂无可查看的输出');

    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    // Must not loop-retry after 404.
    expect(api.get).toHaveBeenCalledTimes(1);

    // Also verify structured `unavailable: true, unavailableReason: 'unsupported'`
    api.get.mockResolvedValue({
      text: '',
      truncated: false,
      totalBytes: 0,
      unavailable: true,
      unavailableReason: 'unsupported',
    });
    const refreshBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="background-output-refresh"]',
    )!;
    await act(async () => refreshBtn.click());
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(
      document.querySelector('[data-testid="background-output-unavailable"]')
        ?.textContent,
    ).toContain('当前执行器暂不支持实时查看输出');

    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  test('renders subagent retained trace read-only in detail view', async () => {
    const task = sdkTask('sub-1', {
      taskType: 'local_agent',
      subagentType: 'Explore',
      title: 'Inspect repo',
      command: undefined,
      status: 'completed',
      hasLiveOutput: undefined,
      hasSubagentTrace: true,
      endedAt: Date.now(),
    });
    useBackgroundTasksStore.getState().setTasks(SESSION, [task]);
    api.get.mockResolvedValue({
      text: 'Found 3 files',
      truncated: false,
      totalBytes: 13,
      subagentTrace: {
        activeTools: [],
        recentTools: [{ id: 'end:1', kind: 'tool', text: '✓ Grep' }],
        thinkingTail: '',
        textTail: 'Found 3 files',
        finalResult: 'Found 3 files',
      },
    });

    await mount(
      <BackgroundTasksPanel
        groupJid={WS}
        agentId={SESSION}
        focusTaskId="sub-1"
      />,
    );

    const stream = document.querySelector(
      '[data-testid="background-subagent-stream"]',
    );
    expect(stream?.textContent).toContain('✓ Grep');
    expect(stream?.textContent).toContain('Found 3 files');
  });

  test('preserves delegated Worker 查看 and 停止 in panel (desktop and phone) with zero followup forms', async () => {
    useWorkItemsStore.setState({
      items: {
        'wi-1': delegatedItem(1, { lastSummary: '正在跑单测' }),
        'wi-2': delegatedItem(2, {
          status: 'ended',
          stage: 'ended',
          outcome: 'completed',
          endedAt: '2026-11-01T03:00:00.000Z',
        }),
      },
      requested: { [WS]: 'recent' },
      busy: {},
    });
    useBackgroundTasksStore.getState().setTasks(SESSION, []);
    api.post.mockResolvedValue({
      item: delegatedItem(1, {
        status: 'ended',
        stage: 'ended',
        outcome: 'stopped',
        endedAt: '2026-11-01T04:00:00.000Z',
      }),
    });
    api.get.mockResolvedValue({ item: delegatedItem(1), events: [] });

    await mount(
      <BackgroundTasksPanel groupJid={WS} agentId={SESSION} workMode="multi" />,
    );

    expect(document.querySelector('input, textarea')).toBeNull();
    expect(findButton('引导')).toBeUndefined();

    const openRow = document.querySelector('[data-work-item="wi-1"]')!;
    const endedRow = document.querySelector('[data-work-item="wi-2"]')!;
    expect(findButton('停止', endedRow)).toBeUndefined();

    await act(async () => findButton('停止', openRow)!.click());
    expect(useConfirmStore.getState().pending?.title).toBe(
      '停止 #1 派发任务 1？',
    );
    await act(async () => useConfirmStore.getState().settle(true));
    expect(api.post).toHaveBeenCalledWith('/api/work-items/wi-1/stop');

    await act(async () => findButton('查看', endedRow)!.click());
    expect(
      document.querySelector('[data-testid="route-probe"]')?.textContent,
    ).toBe('/chat/alpha?agent=worker-2');

    // Phone layout exposes actions through ResponsiveMenu trigger with accessible label
    await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = '';
    isPhoneRef.value = true;
    await mount(
      <BackgroundTasksPanel groupJid={WS} agentId={SESSION} workMode="multi" />,
    );
    const phoneTrigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="#2 派发任务 2 的操作"]',
    );
    expect(phoneTrigger).not.toBeNull();
  });

  test('guests never mount dock or panel and issue zero requests', async () => {
    useAuthStore.setState({
      user: { id: 'guest-1', role: 'guest', permissions: [] },
    } as never);
    useWorkItemsStore.setState({
      items: { 'wi-1': delegatedItem(1) },
      requested: {},
      busy: {},
    });
    useBackgroundTasksStore.getState().setTasks(SESSION, [sdkTask('bash-1')]);

    await mount(
      <>
        <BackgroundWorkDock
          groupJid={WS}
          sessionId={SESSION}
          workMode="multi"
          personWroteAt={0}
        />
        <BackgroundTasksPanel
          groupJid={WS}
          agentId={SESSION}
          workMode="multi"
          focusTaskId="bash-1"
        />
      </>,
    );

    expect(
      document.querySelector('[data-testid="background-work-dock"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="background-tasks-panel"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="background-task-detail"]'),
    ).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  test('serializes live output polls so requests slower than 2s are not superseded or starved', async () => {
    vi.useFakeTimers();
    const task = sdkTask('bash-slow', {
      title: 'Slow IPC command',
      status: 'running',
    });
    useBackgroundTasksStore.getState().setTasks(SESSION, [task]);

    const pendingResolvers: Array<(value: unknown) => void> = [];
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingResolvers.push(resolve);
        }),
    );

    await mount(
      <BackgroundTasksPanel
        groupJid={WS}
        agentId={SESSION}
        focusTaskId="bash-slow"
      />,
    );

    expect(api.get).toHaveBeenCalledTimes(1);
    // Advance past the 2s poll interval while request #1 is still in flight:
    // no overlapping poll should start.
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(api.get).toHaveBeenCalledTimes(1);

    // Resolve slow request #1 -> output renders cleanly, next poll schedules 2s later.
    await act(async () => {
      pendingResolvers[0]({
        text: 'slow output chunk 1\n',
        truncated: false,
        totalBytes: 20,
        liveSource: 'sdk_control',
      });
    });
    expect(
      document.querySelector('[data-testid="background-task-output"]')
        ?.textContent,
    ).toBe('slow output chunk 1\n');
    expect(api.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  test('respects lowered proactive visibility even when live stream state retains prior reasoning', async () => {
    const task = sdkTask('sub-vis', {
      taskType: 'local_agent',
      title: 'Proactive subagent',
      command: undefined,
      status: 'running',
      hasLiveOutput: undefined,
      hasSubagentTrace: true,
    });
    useChatStore.setState({
      groups: {
        [WS]: {
          name: 'Alpha',
          folder: 'alpha',
          added_at: '2026-11-01T00:00:00.000Z',
          interaction_mode: 'proactive',
          process_visibility: 'full',
        },
      },
      agentStreaming: {
        [SESSION]: {
          partialText: '',
          thinkingText: '',
          isThinking: false,
          activeTools: [],
          activeHook: null,
          systemStatus: null,
          recentEvents: [],
          steps: [],
          taskStates: {
            'sub-vis': {
              id: 'sub-vis',
              title: 'Proactive subagent',
              status: 'running',
              taskType: 'local_agent',
              latestSummary: 'private live summary',
              thinkingTail: 'secret full-only thought',
              textTail: 'private live text',
              activeTools: [],
              recentTools: [
                {
                  id: 'end:1',
                  kind: 'tool',
                  text: '✓ Read',
                  timestamp: Date.now(),
                },
              ],
              updatedAt: Date.now(),
            },
          },
        },
      },
    } as never);
    useBackgroundTasksStore.getState().setTasks(SESSION, [task], WS);
    api.get.mockResolvedValue({
      text: '',
      truncated: false,
      totalBytes: 0,
      subagentTrace: {
        activeTools: [],
        recentTools: [{ id: 'end:1', kind: 'tool', text: '✓ Read' }],
        thinkingTail: '',
        textTail: '',
      },
    });

    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid={WS}
            agentId={SESSION}
            focusTaskId="sub-vis"
          />
        </MemoryRouter>,
      );
    });
    const fullDetail = document.querySelector(
      '[data-testid="background-task-detail"]',
    )!;
    expect(fullDetail.textContent).toContain('secret full-only thought');
    expect(fullDetail.textContent).not.toContain('private live text');
    expect(fullDetail.textContent).not.toContain('private live summary');

    // Lower visibility to activity while liveStreamTask still holds old thinkingTail
    await act(async () => {
      useChatStore.setState((state) => ({
        groups: {
          ...state.groups,
          [WS]: {
            ...state.groups[WS],
            process_visibility: 'activity',
          },
        },
      }));
      // Re-populate task row as if server returned the activity-redacted list
      useBackgroundTasksStore.getState().setTasks(SESSION, [task], WS);
    });
    const activityDetail = document.querySelector(
      '[data-testid="background-task-detail"]',
    )!;
    expect(activityDetail.textContent).toContain('✓ Read');
    expect(activityDetail.textContent).not.toContain(
      'secret full-only thought',
    );
    expect(activityDetail.textContent).not.toContain('private live text');
  });
});
