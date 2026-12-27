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
import { api } from '../api/client';
import { resetUserScopedStores } from '../stores/user-scope';
import { MonitorPage } from './MonitorPage';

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
    queryInFlight: false,
    pendingMessages: !!fields.pendingTasks,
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
  deploymentMode: 'single_user_host',
  activeHostProcesses: 2,
  activeTotal: 2,
  maxConcurrentContainers: 20,
  queueLength: 4,
  uptime: 3600,
  dockerRequired: null,
  dockerImageExists: null,
  groups: [
    lane(0),
    lane(1, { pendingTasks: 1 }),
    lane(2, { active: true, queryInFlight: true, displayName: processName }),
    lane(3, { pendingTasks: 1 }),
    lane(4, { pendingTasks: 2 }),
    lane(5, { pendingTasks: 1 }),
    lane(6, { active: true }),
  ],
};
let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) =>
      url === '/api/channel-accounts/status'
        ? Response.json({ feishu: false })
        : new Response(null, { status: 503 }),
    ),
  );
  el = document.createElement('div');
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  useMonitorStore.setState(useMonitorStore.getInitialState(), true);
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  const load = tile('运行中会话');
  expect(load.querySelector('p')?.textContent).toBe('1');
  expect(load.textContent).toContain('宿主机进程2');
  expect(load.textContent).toContain('保温中会话1');
  expect(load.textContent).not.toMatch(/容器进程|容器并发/);
  expect(tile('系统与版本').textContent).toContain('单人宿主机');
  expect(el.textContent).not.toContain('Docker');
  const queue = tile('有排队任务的会话');
  expect(queue.querySelector('p')?.textContent).toBe('4');
  expect(queue.textContent).toContain('共 5 个任务待处理');
  expect(el.textContent).not.toContain('消息');
  expect(queue.textContent).toContain('设计组 · 评审1');
  expect(queue.querySelectorAll('[title]').length).toBe(3);
  expect(queue.textContent).toContain('还有 1 个会话');
  expect(queue.textContent).not.toContain('评审5');
  expect(tile('系统与版本').textContent).toContain('未连接');
  expect(el.textContent).toContain('外部状态暂不可达');
  expect(el.querySelector('a[target="_blank"]')?.textContent).toBe('状态页');
});
test('standalone table and mobile cards share sorted sessions, links and truncated identifiers', async () => {
  await render(status, false);
  expect(el.textContent).toContain('运行会话1 运行中 / 共 7');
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
      '评审6',
      '评审0',
    ]);
    expect(rows[1].textContent).toContain('排队中');
    expect(rows[5].textContent).toContain('保温中');
    expect(rows[6].textContent).toContain('空闲');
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
      first.querySelector('button[aria-label="查看会话标识"]'),
    ).toBeTruthy();
    const process = first.querySelector('[title="' + processName + '"]');
    expect(process?.className).toContain(
      'max-w-[160px] truncate font-mono text-micro',
    );
  }
});
test('a diagnostic lane never links through groupFolder and retains process and provider details', async () => {
  await render({
    ...status,
    deploymentMode: 'multi_user',
    dockerRequired: true,
    activeHostProcesses: undefined,
    activeContainers: 1,
    activeTotal: 1,
    queueLength: 1,
    groups: [
      lane(1, {
        workspaceName: null,
        workspaceFolder: null,
        groupFolder: 'legacy-folder',
        sessionId: null,
        sessionName: null,
        executionMode: 'container',
        active: true,
        queryInFlight: true,
        displayName: 'docker-process',
        pendingTasks: 1,
      }),
    ],
  });
  expect(tile('运行中会话').textContent).not.toContain('宿主机进程');
  expect(tile('有排队任务的会话').textContent).toContain(
    '工作区 12345678 · 会话 12345678',
  );
  expect(el.innerHTML).not.toContain('legacy-folder');
  for (const row of el.querySelectorAll('tbody tr, [role="listitem"]')) {
    expect(row.querySelector('a')).toBeNull();
    expect(row.textContent).toContain('容器');
    expect(row.textContent).toContain('docker-process');
    expect(row.textContent).toContain('Example');
    expect(row.textContent).toContain('运行中');
    expect(row.textContent).toContain('1 个任务');
  }
});

test('mixed mode separates busy containers from warm processes and host queries', async () => {
  await render({
    ...status,
    deploymentMode: 'multi_user',
    dockerRequired: true,
    dockerImageExists: true,
    activeTotal: 3,
    activeHostProcesses: 1,
    activeContainers: 2,
    queueLength: 0,
    groups: [
      lane(0, { active: true, queryInFlight: true }),
      lane(1, { active: true, executionMode: 'container' }),
      lane(2, {
        active: true,
        executionMode: 'container',
        queryInFlight: true,
      }),
    ],
  });
  const load = tile('运行中会话');
  expect(load.querySelector('p')?.textContent).toBe('2');
  expect(load.textContent).toContain('宿主机进程1');
  expect(load.textContent).toContain('容器进程2');
  expect(load.textContent).toContain('容器并发1 / 20');
  expect(load.querySelector<HTMLElement>('.bg-success')?.style.width).toBe(
    '5%',
  );
  expect(tile('系统与版本').textContent).toContain('多人模式');
});

test('multi-user mode without Docker workspaces still shows a warm host as zero running', async () => {
  await render({
    ...status,
    deploymentMode: 'multi_user',
    adminHostOnlyMode: true,
    dockerRequired: false,
    activeTotal: 1,
    activeHostProcesses: 1,
    queueLength: 0,
    groups: [lane(0, { active: true })],
  });
  expect(tile('系统与版本').textContent).toContain('多人模式');
  expect(el.textContent).toContain('当前工作区无需 Docker');
  expect(tile('运行中会话').querySelector('p')?.textContent).toBe('0');
  expect(el.textContent).toContain('0 运行中 / 共 1');
});

test('long workspace and session names stay readable in the queue, table and mobile list', async () => {
  const workspaceName = '设计' + 'w'.repeat(120);
  const sessionName = '长标题' + 's'.repeat(160);
  await render({
    ...status,
    queueLength: 1,
    groups: [lane(1, { workspaceName, sessionName, pendingTasks: 1 })],
  });
  const label = `${workspaceName} · ${sessionName}`;
  expect(
    tile('有排队任务的会话').querySelector('[title]')?.getAttribute('title'),
  ).toBe(label);
  for (const row of el.querySelectorAll('tbody tr, [role="listitem"]')) {
    expect(row.querySelector('a')?.getAttribute('aria-label')).toBe(label);
    for (const name of [workspaceName, sessionName]) {
      expect(row.querySelector(`[title="${name}"]`)?.className).toContain(
        '[overflow-wrap:anywhere]',
      );
    }
  }
});

test('queue count follows visible tasks even when the scheduler waiting set differs', async () => {
  await render({
    ...status,
    queueLength: 0,
    groups: [
      lane(0, { active: true, queryInFlight: true, pendingTasks: 2 }),
      lane(1, { pendingTasks: 3 }),
      lane(2),
    ],
  });
  const queue = tile('有排队任务的会话');
  expect(queue.querySelector('p')?.textContent).toBe('2');
  expect(queue.textContent).toContain('共 5 个任务待处理');
});

test('a workspace without a conversation never opens an unrelated chat', async () => {
  await render({
    ...status,
    groups: [lane(0, { sessionId: null, sessionName: null })],
  });
  expect(el.querySelector('tbody a, [role="listitem"] a')).toBeNull();
});

test('a tap reveals the full session JID on touch screens', async () => {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => {
    const media = matchMedia(query);
    if (query === '(pointer: coarse)')
      Object.defineProperty(media, 'matches', { value: true });
    return media;
  });
  document.body.appendChild(el);
  await render({ ...status, groups: [lane(2)] });
  const trigger = el.querySelector<HTMLButtonElement>(
    '[role="listitem"] button[aria-label="查看会话标识"]',
  );
  expect(trigger).toBeTruthy();
  await act(async () => trigger!.click());
  expect(
    document.querySelector('[data-slot="popover-content"]')?.textContent,
  ).toContain(lane(2).jid);
});

test.each([
  ['2.9.12', '2.10.1', true],
  ['2.10.1', '2.9.12', false],
  ['3.0.0', '2.99.999', false],
  ['2.1.10', '2.1.9', false],
  ['2.1.9', '2.1.10', true],
  ['2.1.10', '2.1.10', false],
])(
  'installed %s and available %s show the upgrade badge only when newer',
  async (installed, latest, upgrade) => {
    await render({
      ...status,
      groups: [],
      claudeCodeVersions: {
        host: `${installed} (Claude Code)`,
        container: null,
        latest,
      },
    });
    expect(tile('系统与版本').textContent?.includes('可更新')).toBe(upgrade);
  },
);

function delayed<T>(data: T, ms: number) {
  return new Promise<T>((resolve) => setTimeout(() => resolve(data), ms));
}

// Exercise the real apiFetch timeout and cancellation path. Only the network
// is simulated, including rejection when the client's signal fires.
function delayedFetch(data: unknown, ms: number) {
  vi.mocked(fetch).mockImplementationOnce(
    (_url, options) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(data)), ms);
        options?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      }),
  );
}

test('only the full status request survives the default timeout and a cold Docker probe', async () => {
  vi.useFakeTimers();
  delayedFetch(status, 40_000);
  delayedFetch({ groups: [] }, 40_000);
  const pending = useMonitorStore.getState().loadStatus();
  const ordinary = expect(api.get('/api/status/groups')).rejects.toMatchObject({
    status: 408,
  });
  const [[path, request], [, lightweight]] = vi.mocked(fetch).mock.calls;
  expect(path).toBe('/api/status');
  expect(request?.method ?? 'GET').toBe('GET');
  await vi.advanceTimersByTimeAsync(8_000);
  await ordinary;
  expect(lightweight?.signal?.aborted).toBe(true);
  expect(request?.signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(32_000);
  await pending;
  expect(useMonitorStore.getState()).toMatchObject({
    status,
    loading: false,
    error: null,
  });
});

test('the full status request still aborts at 60 seconds', async () => {
  vi.useFakeTimers();
  delayedFetch(status, 61_000);
  const pending = useMonitorStore.getState().loadStatus();
  const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
  await vi.advanceTimersByTimeAsync(59_999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(signal?.aborted).toBe(true);
  expect(useMonitorStore.getState()).toMatchObject({
    status: null,
    loading: false,
    error: 'Request timeout',
  });
});

test('12-second status requests still update the page when a new load starts every 10 seconds', async () => {
  vi.useFakeTimers();
  const { loadStatus } = useMonitorStore.getState();
  for (let i = 0; i < 3; i++) {
    delayedFetch({ ...status, uptime: i }, 12_000);
    void loadStatus();
    await vi.advanceTimersByTimeAsync(10_000);
    if (i > 0) expect(useMonitorStore.getState().status?.uptime).toBe(i - 1);
  }
  await vi.advanceTimersByTimeAsync(2_000);
  expect(useMonitorStore.getState().status?.uptime).toBe(2);
  expect(useMonitorStore.getState().loading).toBe(false);
});

test('an older status response cannot overwrite a newer completed request', async () => {
  vi.useFakeTimers();
  const { loadStatus } = useMonitorStore.getState();
  delayedFetch(status, 12_000);
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ ...status, uptime: 42 }),
  );
  const first = loadStatus();
  await loadStatus();
  await vi.advanceTimersByTimeAsync(12_000);
  await first;
  expect(useMonitorStore.getState().status?.uptime).toBe(42);
});

test('a stale status failure leaves the newer successful snapshot intact', async () => {
  vi.useFakeTimers();
  delayedFetch(status, 61_000);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(status));
  const { loadStatus } = useMonitorStore.getState();
  const first = loadStatus();
  await loadStatus();
  await vi.advanceTimersByTimeAsync(60_000);
  await first;
  expect(useMonitorStore.getState()).toMatchObject({
    status,
    loading: false,
    error: null,
  });
});

test('an older Feishu response cannot overwrite the latest poll', async () => {
  vi.useFakeTimers();
  vi.spyOn(api, 'get')
    .mockReturnValueOnce(delayed({ feishu: false }, 32_000))
    .mockResolvedValueOnce({ feishu: true });
  await render({ ...status, groups: [] });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(tile('系统与版本').textContent).toContain('已连接');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(tile('系统与版本').textContent).toContain('已连接');
});

test('an older Feishu poll may complete while the next poll is still pending', async () => {
  vi.useFakeTimers();
  vi.spyOn(api, 'get')
    .mockReturnValueOnce(delayed({ feishu: true }, 32_000))
    .mockReturnValueOnce(delayed({ feishu: false }, 35_000));
  await render({ ...status, groups: [] });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(32_000);
  });
  expect(tile('系统与版本').textContent).toContain('已连接');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(tile('系统与版本').textContent).toContain('未连接');
});

test('account switch clears cached titles and discards a late status response', async () => {
  useMonitorStore.setState({ status });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(status));
  const pending = useMonitorStore.getState().loadStatus();
  resetUserScopedStores();
  expect(useMonitorStore.getState().status).toBeNull();
  await pending;
  expect(useMonitorStore.getState().status).toBeNull();
});
