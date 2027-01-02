// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ api }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { DelegatedTaskCards } = await import('./DelegatedTaskCards');
const { useAuthStore } = await import('../../stores/auth');
const { useBackgroundTasksStore } =
  await import('../../stores/background-tasks');
const { useConfirmStore } = await import('../../stores/confirm');
const { useWorkItemsStore } = await import('../../stores/work-items');
import type { WorkItemView } from '../../work-items';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WS = 'web:alpha';

function item(
  seq: number,
  overrides: Partial<WorkItemView> = {},
): WorkItemView {
  return {
    id: `wi-${seq}`,
    seq,
    workspaceJid: WS,
    workspaceFolder: 'alpha',
    workspaceName: 'Alpha',
    channelJid: `${WS}#agent:main`,
    channelName: null,
    agentId: `worker-${seq}`,
    title: `任务 ${seq}`,
    sourceMessageId: `delegate:${seq}`,
    sourceRouteJid: `${WS}#agent:main`,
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
    createdAt: '2026-11-01T01:00:00.000Z',
    updatedAt: '2026-11-01T02:00:00.000Z',
    endedAt: null,
    ...overrides,
  } as WorkItemView;
}

const ended = (
  seq: number,
  outcome: WorkItemView['outcome'],
  endedAt = '2026-11-01T05:00:00.000Z',
) =>
  item(seq, {
    status: 'ended',
    stage: 'ended',
    outcome,
    endedAt,
    updatedAt: endedAt,
  });

let root: Root | null = null;

function CurrentPath() {
  return <output data-testid="current-path">{useLocation().pathname}</output>;
}

async function render(items: WorkItemView[], personWroteAt = 0) {
  useWorkItemsStore.setState({
    items: Object.fromEntries(items.map((entry) => [entry.id, entry])),
    requested: { [WS]: 'recent' },
    busy: {},
  });
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <CurrentPath />
        <DelegatedTaskCards
          groupJid={WS}
          sessionId="main"
          personWroteAt={personWroteAt}
        />
      </MemoryRouter>,
    );
  });
}

const dock = () =>
  document.querySelector('[data-testid="background-work-dock"]');
const toggleBtn = () =>
  document.querySelector(
    '[data-testid="background-work-dock-toggle"]',
  ) as HTMLButtonElement | null;
const rows = () => [...document.querySelectorAll('[role="listitem"]')];
const button = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find(
    (entry) => entry.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
  useBackgroundTasksStore.setState({
    tasksBySession: {},
    versionBySession: {},
  });
  useAuthStore.setState({ user: null });
});

describe('delegated task cards (unified background work dock)', () => {
  test('1-2 items expand by default and show number, title, status and latest summary', async () => {
    await render([
      item(1, { lastSummary: '已读完接口定义，正在补示例。' }),
      item(2, {
        stage: 'answer',
        lastReport: 'blocked',
        attention: '要不要覆盖旧文档？',
      }),
    ]);
    expect(dock()?.getAttribute('aria-label')).toBe('后台任务');
    expect(dock()?.getAttribute('data-expanded')).toBe('true');
    expect(dock()?.textContent).toContain('1 个等你处理');
    expect(dock()?.textContent).toContain('1 个进行中');
    // Attention item sorts before ordinary running item.
    expect(rows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('#2 任务 2等你回答要不要覆盖旧文档？'),
      expect.stringContaining('#1 任务 1进行中已读完接口定义，正在补示例。'),
    ]);
    // Read-only dock: no inline followup/steer controls.
    expect(button('引导')).toBeUndefined();
    expect(document.querySelector('input, textarea')).toBeNull();
  });

  test('3+ items collapse by default into a single summary bar and expand on click', async () => {
    await render([
      item(1, { lastSummary: '已读完接口定义，正在补示例。' }),
      item(2, {
        stage: 'answer',
        lastReport: 'blocked',
        attention: '要不要覆盖旧文档？',
      }),
      ended(3, 'completed'),
      ended(4, 'failed'),
      ended(5, 'stopped'),
      item(6, { origin: 'team', originAgentId: null }),
      item(7, { originAgentId: 'other' }),
    ]);
    expect(dock()?.getAttribute('data-expanded')).toBe('false');
    expect(dock()?.getAttribute('data-item-count')).toBe('5');
    expect(rows()).toHaveLength(0);
    expect(dock()?.textContent).toContain('1 个等你处理');
    expect(dock()?.textContent).toContain('1 个失败');
    expect(dock()?.textContent).toContain('1 个进行中');

    await act(async () => toggleBtn()!.click());
    expect(dock()?.getAttribute('data-expanded')).toBe('true');
    expect(rows()).toHaveLength(5);
    // Priority order: attention (#2) -> failed (#4) -> running (#1) -> ended (#3, #5)
    expect(rows()[0].textContent).toContain('#2 任务 2');
    expect(rows()[1].textContent).toContain('#4 任务 4');
    expect(rows()[2].textContent).toContain('#1 任务 1');
  });

  test('ended tasks go once the person writes again; open ones stay', async () => {
    await render(
      [item(1), ended(2, 'completed', '2026-11-01T05:00:00.000Z')],
      Date.parse('2026-11-01T06:00:00.000Z'),
    );
    expect(dock()?.getAttribute('data-expanded')).toBe('true');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('#1 任务 1');
  });

  test('nothing renders when the session delegated nothing', async () => {
    await render([item(6, { origin: 'team', originAgentId: null })]);
    expect(dock()).toBeNull();
  });

  test('查看 opens the worker session and 停止 asks first before posting', async () => {
    api.post.mockResolvedValue({ item: ended(1, 'stopped') });
    api.get.mockResolvedValue({ item: ended(1, 'stopped'), events: [] });
    await render([item(1), ended(2, 'completed')]);
    // Running #1 sorts before ended #2; ended task has no stop button.
    expect(button('停止', rows()[1])).toBeUndefined();

    await act(async () => button('停止', rows()[0])!.click());
    expect(useConfirmStore.getState().pending).toMatchObject({
      title: '停止 #1 任务 1？',
      variant: 'danger',
    });
    await act(async () => useConfirmStore.getState().settle(false));
    expect(api.post).not.toHaveBeenCalled();

    await act(async () => button('停止', rows()[0])!.click());
    await act(async () => useConfirmStore.getState().settle(true));
    expect(api.post).toHaveBeenCalledWith('/api/work-items/wi-1/stop');
    expect(dock()?.textContent).toContain('已停止');

    await act(async () => button('查看', rows()[0])!.click());
    expect(
      document.querySelector('[data-testid="current-path"]')?.textContent,
    ).toBe('/chat/alpha');
  });

  test('guests render nothing and issue zero work-item requests', async () => {
    useAuthStore.setState({
      user: { id: 'g', role: 'guest', permissions: [] },
    } as never);
    useWorkItemsStore.setState({
      items: { 'wi-1': item(1) },
      requested: {},
      busy: {},
    });
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <DelegatedTaskCards
            groupJid={WS}
            sessionId="main"
            personWroteAt={0}
          />
        </MemoryRouter>,
      );
    });
    expect(dock()).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
  });
});
