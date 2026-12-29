// @vitest-environment happy-dom

import { afterEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

const { useAuthStore } = await import('./auth');
const {
  EMPTY_BACKGROUND_TASKS,
  fetchBackgroundTaskOutputTail,
  useBackgroundTasksStore,
} = await import('./background-tasks');
import type { SessionBackgroundTask } from './background-tasks';
const { resetUserScopedStores } = await import('./user-scope');

function sdkTask(
  id: string,
  overrides: Partial<SessionBackgroundTask> = {},
): SessionBackgroundTask {
  return {
    id,
    taskType: 'local_bash',
    title: `Task ${id}`,
    status: 'running',
    startedAt: 1000,
    updatedAt: 1000,
    hasOutputFile: false,
    hasLiveOutput: true,
    ...overrides,
  };
}

afterEach(() => {
  vi.clearAllMocks();
  resetUserScopedStores();
  useAuthStore.setState({ user: null });
});

describe('useBackgroundTasksStore', () => {
  test('loads tasks for an owner session from the read-only API', async () => {
    const task = sdkTask('t-1');
    api.get.mockResolvedValue({ tasks: [task] });

    await useBackgroundTasksStore.getState().loadTasks('web:alpha', 'sess-1');

    expect(api.get).toHaveBeenCalledWith(
      '/api/groups/web%3Aalpha/agents/sess-1/background-tasks',
    );
    expect(useBackgroundTasksStore.getState().tasksBySession['sess-1']).toEqual(
      [task],
    );
  });

  test('drops a stale HTTP response when a fresher WS setTasks arrived in flight', async () => {
    let resolveGet!: (value: { tasks: SessionBackgroundTask[] }) => void;
    api.get.mockReturnValue(
      new Promise<{ tasks: SessionBackgroundTask[] }>((resolve) => {
        resolveGet = resolve;
      }),
    );

    const pending = useBackgroundTasksStore
      .getState()
      .loadTasks('web:alpha', 'sess-1');
    const wsTask = sdkTask('ws-newer', { status: 'completed', endedAt: 2000 });
    useBackgroundTasksStore.getState().setTasks('sess-1', [wsTask]);

    resolveGet({ tasks: [sdkTask('http-stale')] });
    await pending;

    expect(useBackgroundTasksStore.getState().tasksBySession['sess-1']).toEqual(
      [wsTask],
    );
  });

  test('drops a stale HTTP response if clearSession ran in flight', async () => {
    let resolveGet!: (value: { tasks: SessionBackgroundTask[] }) => void;
    api.get.mockReturnValue(
      new Promise<{ tasks: SessionBackgroundTask[] }>((resolve) => {
        resolveGet = resolve;
      }),
    );
    useBackgroundTasksStore
      .getState()
      .setTasks('sess-1', [sdkTask('before-clear')]);

    const pending = useBackgroundTasksStore
      .getState()
      .loadTasks('web:alpha', 'sess-1');
    useBackgroundTasksStore.getState().clearSession('sess-1');

    resolveGet({ tasks: [sdkTask('stale')] });
    await pending;

    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-1'],
    ).toBeUndefined();
  });

  test('clearWorkspace invalidates all sessions of a workspace and fences stale in-flight fetches', async () => {
    let resolveGet!: (value: { tasks: SessionBackgroundTask[] }) => void;
    api.get.mockReturnValue(
      new Promise<{ tasks: SessionBackgroundTask[] }>((resolve) => {
        resolveGet = resolve;
      }),
    );
    useBackgroundTasksStore
      .getState()
      .setTasks('sess-1', [sdkTask('t-1')], 'web:alpha');
    useBackgroundTasksStore
      .getState()
      .setTasks('sess-2', [sdkTask('t-2')], 'web:alpha');
    useBackgroundTasksStore
      .getState()
      .setTasks('sess-other', [sdkTask('t-other')], 'web:beta');

    const pending = useBackgroundTasksStore
      .getState()
      .loadTasks('web:alpha', 'sess-1');
    useBackgroundTasksStore.getState().clearWorkspace('web:alpha');

    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-1'],
    ).toBeUndefined();
    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-2'],
    ).toBeUndefined();
    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-other'],
    ).toHaveLength(1);

    resolveGet({ tasks: [sdkTask('pre-visibility-change')] });
    await pending;

    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-1'],
    ).toBeUndefined();
  });

  test('lowering workspace process_visibility in useChatStore clears cached background tasks globally', async () => {
    const { useChatStore } = await import('./chat');
    useChatStore.setState({
      groups: {
        'web:alpha': {
          name: 'Alpha',
          folder: 'alpha',
          added_at: '2026-11-01T00:00:00.000Z',
          interaction_mode: 'proactive',
          process_visibility: 'full',
        },
      },
      agents: {},
      activeRuns: {},
    } as never);
    useBackgroundTasksStore
      .getState()
      .setTasks('sess-bg', [sdkTask('t-1')], 'web:alpha');

    // Simulate another tab or groups refresh lowering visibility to hidden
    useChatStore.setState((state) => ({
      groups: {
        ...state.groups,
        'web:alpha': {
          ...state.groups['web:alpha'],
          process_visibility: 'hidden',
        },
      },
    }));

    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-bg'],
    ).toBeUndefined();
  });

  test('guests never issue background-tasks GET requests', async () => {
    useAuthStore.setState({
      user: { id: 'g-1', role: 'guest', permissions: [] },
    } as never);

    await useBackgroundTasksStore.getState().loadTasks('web:alpha', 'sess-1');

    expect(api.get).not.toHaveBeenCalled();
    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-1'],
    ).toBeUndefined();
  });

  test('silently swallows 403/404 and transient errors on loadTasks', async () => {
    api.get.mockRejectedValue({ status: 403, message: 'Forbidden' });
    await expect(
      useBackgroundTasksStore.getState().loadTasks('web:alpha', 'sess-1'),
    ).resolves.toBeUndefined();
    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-1'] ??
        EMPTY_BACKGROUND_TASKS,
    ).toEqual([]);
  });

  test('resets on account switch via registerUserScopedReset', () => {
    useBackgroundTasksStore.getState().setTasks('sess-1', [sdkTask('t-1')]);
    resetUserScopedStores();
    expect(useBackgroundTasksStore.getState().tasksBySession).toEqual({});
  });

  test('fetchBackgroundTaskOutputTail queries the bounded read-only output endpoint', async () => {
    const tail = {
      text: 'hello\n',
      truncated: false,
      totalBytes: 6,
      liveSource: 'sdk_control' as const,
    };
    api.get.mockResolvedValue(tail);

    const result = await fetchBackgroundTaskOutputTail(
      'web:alpha',
      'sess-1',
      'task/1',
    );
    expect(api.get).toHaveBeenCalledWith(
      '/api/groups/web%3Aalpha/agents/sess-1/background-tasks/task%2F1/output',
    );
    expect(result).toEqual(tail);
  });
});
