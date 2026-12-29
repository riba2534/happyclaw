import { beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ api }));
vi.mock('../api/ws', () => ({ wsManager: { on: vi.fn(() => vi.fn()) } }));

const { useWorkItemsStore } = await import('./work-items');
const { resetUserScopedStores } = await import('./user-scope');
import type { WorkItemView } from '../work-items';

const WS = 'web:alpha';
const item = (id: string, status: string, updatedAt: string) =>
  ({ id, workspaceJid: WS, status, updatedAt }) as WorkItemView;

const served: Record<string, WorkItemView[]> = {};
const paths = () => api.get.mock.calls.map(([path]) => path as string);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  api.get.mockReset();
  api.get.mockImplementation(async (path: string) => ({
    items: served[new URL(path, 'http://x').searchParams.get('status')!] ?? [],
  }));
  served.open = [item('a', 'open', '2026-11-01T01:00:00Z')];
  served.ended = [item('b', 'ended', '2026-11-01T02:00:00Z')];
  useWorkItemsStore.setState({
    items: {},
    requested: {},
    loaded: false,
    pageWorkspaces: [],
  });
});

describe('account changes', () => {
  test('late page, workspace, detail and action results cannot repopulate a fresh store', async () => {
    const old = served.open[0];
    api.get.mockImplementation(async (path: string) => {
      if (path.includes('work-decisions'))
        return { decisions: [{ id: 'decision' }] };
      if (path.startsWith('/api/work-items/')) return { item: old, events: [] };
      return { items: [old] };
    });
    api.post.mockResolvedValueOnce({ item: old });
    const store = useWorkItemsStore.getState();
    store.ensureWorkspace(WS);
    const page = store.load([WS]);
    const detail = store.loadDetail('a');
    const stop = store.stop('a');
    resetUserScopedStores();
    const fresh = item('a', 'open', '2026-10-01T00:00:00Z');
    useWorkItemsStore.setState({ items: { a: fresh }, busy: { a: true } });
    const expected = useWorkItemsStore.getState();
    await Promise.all([page, detail, stop]);
    await flush();
    expect(useWorkItemsStore.getState()).toBe(expected);
    // No additional detail lookup caused by the old stop response.
    expect(paths().filter((path) => path === '/api/work-items/a')).toHaveLength(
      1,
    );
    resetUserScopedStores();
    expect(useWorkItemsStore.getState()).toEqual(
      useWorkItemsStore.getInitialState(),
    );
  });

  test('a late 404 and a scheduled detail refresh do not affect the next user', async () => {
    vi.useFakeTimers();
    try {
      const old = served.open[0];
      api.get.mockResolvedValueOnce({ item: old });
      const store = useWorkItemsStore.getState();
      await store.loadDetail('a');
      store.handleUpdated({
        type: 'work_item_updated',
        workspaceJid: WS,
        item: old,
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      api.get.mockRejectedValueOnce({ status: 404 });
      const previous = store.loadDetail('a');
      resetUserScopedStores();
      const fresh = item('a', 'ended', '2026-11-02T00:00:00Z');
      useWorkItemsStore.setState({ items: { a: fresh } });
      await previous;
      await vi.runAllTimersAsync();
      expect(api.get).toHaveBeenCalledTimes(2);
      expect(useWorkItemsStore.getState().items.a).toBe(fresh);
    } finally {
      vi.useRealTimers();
      resetUserScopedStores();
    }
  });
});

test('a complete replay only needs decisions for the loaded page', async () => {
  const { reloadDecisions } = useWorkItemsStore.getState();
  reloadDecisions();
  expect(api.get).not.toHaveBeenCalled();

  const items = { a: served.open[0] };
  useWorkItemsStore.setState({ loaded: true, pageWorkspaces: [WS], items });
  api.get.mockResolvedValueOnce({ decisions: [{ id: 'd1' }] });
  reloadDecisions();
  await flush();
  expect(paths()).toEqual([
    '/api/workspaces/web%3Aalpha/work-decisions?kind=would_accept&limit=20',
  ]);
  expect(useWorkItemsStore.getState().decisions[WS]).toEqual([{ id: 'd1' }]);
  expect(useWorkItemsStore.getState().items).toBe(items);

  api.get.mockResolvedValueOnce({ decisions: [{ id: 'd2' }] });
  reloadDecisions();
  resetUserScopedStores();
  await flush();
  expect(useWorkItemsStore.getState().decisions).toEqual({});
});

describe('fetching a workspace outside the page', () => {
  test('open items once; recent ones add the ended, once', async () => {
    const { ensureWorkspace } = useWorkItemsStore.getState();
    ensureWorkspace(WS);
    ensureWorkspace(WS);
    await flush();
    expect(paths()).toEqual([
      `/api/workspaces/web%3Aalpha/work-items?status=open`,
    ]);
    expect(Object.keys(useWorkItemsStore.getState().items)).toEqual(['a']);

    ensureWorkspace(WS, true);
    ensureWorkspace(WS, true);
    ensureWorkspace(WS);
    await flush();
    expect(paths().slice(1)).toEqual([
      `/api/workspaces/web%3Aalpha/work-items?status=open`,
      `/api/workspaces/web%3Aalpha/work-items?status=ended&limit=20`,
    ]);
    expect(Object.keys(useWorkItemsStore.getState().items).sort()).toEqual([
      'a',
      'b',
    ]);
  });

  test('an update the socket delivered meanwhile is kept', async () => {
    const newer = item('a', 'ended', '2026-11-01T03:00:00Z');
    useWorkItemsStore.setState({ items: { a: newer } });
    useWorkItemsStore.getState().ensureWorkspace(WS, true);
    await flush();
    expect(useWorkItemsStore.getState().items.a).toBe(newer);
  });

  test('a reconnect refetches what was fetched, unless the page reloads it', async () => {
    useWorkItemsStore.getState().ensureWorkspace(WS, true);
    useWorkItemsStore.getState().ensureWorkspace('web:beta');
    await flush();
    api.get.mockClear();

    served.open = [item('a', 'ended', '2026-11-01T04:00:00Z')];
    useWorkItemsStore.getState().reloadRequested();
    await flush();
    expect(paths()).toEqual([
      `/api/workspaces/web%3Aalpha/work-items?status=open`,
      `/api/workspaces/web%3Aalpha/work-items?status=ended&limit=20`,
      `/api/workspaces/web%3Abeta/work-items?status=open`,
    ]);
    expect(useWorkItemsStore.getState().items.a.status).toBe('ended');

    api.get.mockClear();
    useWorkItemsStore.setState({ loaded: true, pageWorkspaces: [WS] });
    useWorkItemsStore.getState().reloadRequested();
    await flush();
    expect(paths()).toEqual([
      `/api/workspaces/web%3Abeta/work-items?status=open`,
    ]);
  });
});
