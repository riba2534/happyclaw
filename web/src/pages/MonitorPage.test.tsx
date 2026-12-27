// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import {
  useMonitorStore,
  type MonitorGroupStatus,
  type SystemStatus,
} from '../stores/monitor';
import { MonitorPage } from './MonitorPage';

vi.mock('../api/client', () => ({
  api: { get: vi.fn(async () => ({ feishu: false })) },
}));
vi.mock('../api/ws', () => ({ wsManager: { on: () => () => {} } }));
vi.mock('../stores/auth', () => ({ useAuthStore: () => true }));
vi.mock('../stores/chat', () => ({ useChatStore: vi.fn() }));
vi.mock('../stores/shell', () => ({ useShellStore: vi.fn() }));

const id = '12345678-1234-4567-8901-123456789012';
const processName = 'host-design-' + 'x'.repeat(75);
function lane(
  n: number,
  fields: Partial<MonitorGroupStatus> = {},
): MonitorGroupStatus {
  const sessionId = id.slice(0, -1) + n;
  return {
    jid: `web:${id}#agent:${sessionId}`,
    sessionId,
    workspaceName: '设计组',
    workspaceFolder: 'design',
    sessionName: '评审' + n,
    executionMode: 'host',
    active: false,
    pendingMessages: false,
    pendingTasks: 0,
    displayName: null,
    containerName: null,
    groupFolder: null,
    ownerUsername: 'alice',
    selectedProviderId: 'p1',
    selectedProviderName: 'Example',
    ...fields,
  };
}
const status: SystemStatus = {
  activeContainers: 0,
  activeHostProcesses: 1,
  activeTotal: 1,
  maxConcurrentContainers: 20,
  queueLength: 4,
  uptime: 3600,
  dockerRequired: null,
  dockerImageExists: null,
  groups: [
    lane(0),
    lane(1, { pendingMessages: true }),
    lane(2, { active: true, displayName: processName }),
    lane(3, { pendingTasks: 1 }),
    lane(4, { pendingTasks: 2 }),
    lane(5, { pendingTasks: 1 }),
  ],
};
let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false })),
  );
  el = document.createElement('div');
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  useMonitorStore.setState(useMonitorStore.getInitialState(), true);
  vi.unstubAllGlobals();
});
async function render(data: SystemStatus | null, embedded = true) {
  useMonitorStore.setState({
    status: data,
    loading: !data,
    loadStatus: vi.fn(),
  });
  await act(async () =>
    root.render(
      <MemoryRouter>
        <MonitorPage embedded={embedded} />
      </MemoryRouter>,
    ),
  );
}
function tile(label: string) {
  return Array.from(el.querySelectorAll('h3')).find(
    (h) => h.textContent === label,
  )!.parentElement!.parentElement!;
}
test('skeleton and loaded tiles stretch, host-only load and queue details are readable', async () => {
  await render(null);
  expect(el.querySelector('.grid')?.className).toContain(
    'grid-cols-1 items-stretch gap-3 sm:grid-cols-3',
  );
  await act(async () => {
    useMonitorStore.setState({ status, loading: false });
  });
  const grid = el.querySelector('.grid')!;
  expect(grid.className).toContain(
    'grid-cols-1 items-stretch gap-3 sm:grid-cols-3',
  );
  expect(grid.children.length).toBe(3);
  for (const child of Array.from(grid.children))
    expect(child.classList.contains('h-full')).toBe(true);
  const load = tile('运行负载');
  expect(load.querySelector('p')?.textContent).toBe('1');
  expect(load.textContent).toContain('宿主机进程1');
  expect(load.textContent).not.toMatch(/Docker 容器|0 \/ 20/);
  const queue = tile('队列与待处理');
  expect(queue.textContent).toContain('4 个会话有待处理任务或消息');
  expect(queue.textContent).toContain('设计组 · 评审1');
  expect(queue.querySelectorAll('[title]').length).toBe(3);
  expect(queue.textContent).toContain('还有 1 项');
  expect(queue.textContent).not.toContain('评审5');
  expect(tile('系统与版本').textContent).toContain('未连接');
  expect(el.textContent).toContain('外部状态暂不可达');
  expect(el.querySelector('a[target="_blank"]')?.textContent).toBe('状态页');
});
test('standalone table and mobile cards share sorted sessions, links and truncated identifiers', async () => {
  await render(status, false);
  expect(el.textContent).toContain('运行会话1 运行中 / 共 6');
  expect(el.textContent).not.toContain('web:');
  expect(el.textContent).not.toContain(id);
  expect(el.querySelector('[data-slot="data-table"]')?.className).toContain(
    'table-fixed',
  );
  for (const selector of ['tbody tr', '[role="listitem"]']) {
    const rows = Array.from(el.querySelectorAll(selector));
    expect(rows.map((r) => r.textContent?.match(/评审\d/)?.[0])).toEqual([
      '评审2',
      '评审1',
      '评审3',
      '评审4',
      '评审5',
      '评审0',
    ]);
    const first = rows[0];
    expect(first.querySelector('a')?.getAttribute('href')).toBe(
      '/chat/design?agent=' + id,
    );
    for (const label of [
      '设计组',
      'Host',
      '运行中',
      'alice',
      'Example',
      '任务',
    ])
      expect(first.textContent).toContain(label);
    expect(
      first.querySelector('[title="' + status.groups[2].jid + '"]'),
    ).toBeTruthy();
    const process = first.querySelector('[title="' + processName + '"]');
    expect(process?.className).toContain(
      'max-w-[160px] truncate font-mono text-micro',
    );
  }
});
test('container-only metrics omit hidden host counts and missing names use short IDs', async () => {
  await render({
    ...status,
    dockerRequired: true,
    activeTotal: undefined,
    activeHostProcesses: undefined,
    activeContainers: 3,
    groups: [
      lane(1, {
        workspaceName: null,
        workspaceFolder: null,
        groupFolder: 'fallback',
        sessionName: null,
        executionMode: 'container',
        pendingTasks: 1,
      }),
    ],
  });
  expect(tile('运行负载').querySelector('p')?.textContent).toBe('3');
  expect(tile('运行负载').textContent).not.toContain('宿主机进程');
  expect(tile('运行负载').textContent).toContain('3 / 20');
  expect(tile('队列与待处理').textContent).toContain(
    'fallback · 会话 12345678',
  );
  expect(el.querySelector('tbody a')?.getAttribute('href')).toContain(
    '/chat/fallback?agent=',
  );
  expect(el.querySelector('[role="listitem"]')?.textContent).toContain('容器');
});

test('mixed mode shows real activeTotal instead of 0 / 20 with both host and docker breakdown', async () => {
  await render({
    ...status,
    dockerRequired: true,
    dockerImageExists: true,
    activeTotal: 3,
    activeHostProcesses: 3,
    activeContainers: 0,
    maxConcurrentContainers: 20,
  });
  const load = tile('运行负载');
  expect(load.querySelector('p')?.textContent).toBe('3');
  expect(load.textContent).toContain('宿主机进程3');
  expect(load.textContent).toContain('Docker 容器0 / 20');
  expect(load.querySelector('.bg-success')).toBeTruthy();
});
