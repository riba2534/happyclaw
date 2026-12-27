// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { emulatePointer } from '../../ui/overlay-test-utils';
import { useChatStore, type StreamingState } from '../../../stores/chat';
import { useAuthStore } from '../../../stores/auth';
import { useGroupsStore } from '../../../stores/groups';
import { useWorkItemsStore } from '../../../stores/work-items';
import type { AgentInfo } from '../../../types';
import type { GroupEntry } from '../../../utils/group-utils';
import { SessionTreeList } from './SessionTreeList';
import { PhoneWorkspaceList } from './PhoneWorkspaceList';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const group: GroupEntry = {
  jid: 'web:workers',
  name: 'Workers',
  folder: 'workers',
  added_at: '2026-01-01',
  lastMessageTime: '2026-01-01',
  interaction_mode: 'assistant',
  is_my_home: true,
  can_modify: true,
};
let root: Root;
let container: HTMLDivElement;
const ensureWorkspace = vi.fn();
const originalEnsure = useWorkItemsStore.getState().ensureWorkspace;
function seed(
  workers: number,
  manual = 0,
  overrides: Record<string, Partial<AgentInfo>> = {},
) {
  const agents = Array.from({ length: workers + manual }, (_, i): AgentInfo => {
    const isWorker = i < workers;
    const id = isWorker ? 'Worker-' + (i + 1) : 'Manual-' + (i - workers + 1);
    return {
      id,
      name: id,
      prompt: '',
      kind: 'conversation',
      status: 'idle',
      source_kind: isWorker ? 'work_item' : 'manual',
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, -i)).toISOString(),
      ...overrides[id],
    };
  });
  useChatStore.setState({ agents: { [group.jid]: agents } });
}
beforeEach(() => {
  emulatePointer('desktop');
  useWorkItemsStore.setState({
    items: {},
    ensureWorkspace: ensureWorkspace.mockClear(),
  });
  useGroupsStore.setState({ runnerStates: {} });
  useChatStore.setState({
    currentGroup: null,
    activeAgentTab: {},
    activeRuns: {},
    agentStreaming: {},
    agentWaiting: {},
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useWorkItemsStore.setState({ ensureWorkspace: originalEnsure });
  useAuthStore.setState({ user: null });
});
function desktop(activeSessionId: string | null = null) {
  act(() =>
    root.render(
      <MemoryRouter>
        <SessionTreeList
          group={group}
          isCurrent
          activeSessionId={activeSessionId}
          navigate={vi.fn()}
        />
      </MemoryRouter>,
    ),
  );
}
function button(text: string) {
  const result = Array.from(container.querySelectorAll('button')).find((node) =>
    node.textContent?.includes(text),
  );
  if (!result) throw new Error('Missing button ' + text);
  return result;
}
function phone() {
  emulatePointer('phone');
  act(() =>
    root.render(
      <MemoryRouter>
        <PhoneWorkspaceList
          primary={{
            id: 'agent',
            name: 'Primary',
            isDefault: true,
            items: [group],
          }}
          custom={[]}
          actions={{ onClearHistory: vi.fn() }}
        />
      </MemoryRouter>,
    ),
  );
}
const toggle = () => button('工作项');
const click = (node: HTMLElement) => act(() => node.click());
const workerNames = () =>
  Array.from(
    container.querySelectorAll('button'),
    (node) => node.textContent,
  ).filter((name) => name?.startsWith('Worker-'));
const runningCountLabel = () =>
  toggle().querySelector('[data-slot="spinner"]')?.getAttribute('aria-label');

test('collapsed workers leave all eight desktop conversation slots available', () => {
  seed(2, 8);
  desktop();
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  expect(toggle().textContent).toContain('工作项2');
  expect(ensureWorkspace).not.toHaveBeenCalled();
  expect(workerNames()).toHaveLength(0);
  expect(container.textContent).toContain('Manual-8');
  expect(container.textContent).not.toContain('显示更多');
  click(toggle());
  expect(workerNames()).toEqual(['Worker-1', 'Worker-2']);
  click(toggle());
  expect(workerNames()).toHaveLength(0);
});

test('shows the active worker beyond ten, allows collapse and reopens on return', () => {
  seed(25, 1);
  desktop('Worker-15');
  expect(workerNames()).toHaveLength(15);
  expect(workerNames()).toContain('Worker-15');
  click(toggle());
  expect(toggle().dataset.active).toBe('true');
  expect(workerNames()).toHaveLength(0);
  desktop('Worker-16');
  expect(workerNames()).toContain('Worker-16');
  click(toggle());
  desktop('Manual-1');
  desktop('Worker-15');
  click(button('显示更多（10）'));
  expect(workerNames()).toHaveLength(25);
});

test('paginates workers separately from the outer list', () => {
  seed(35, 15);
  desktop();
  click(toggle());
  expect(workerNames()).toHaveLength(10);
  click(button('显示更多（25）'));
  expect(workerNames()).toHaveLength(30);
  click(button('显示更多（5）'));
  expect(workerNames()).toHaveLength(35);
  click(button('显示更多（7）'));
  expect(container.textContent).toContain('Manual-15');
});

test('search expands and shows every matching worker', () => {
  seed(25);
  desktop();
  const input = container.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'worker-1');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(workerNames()).toHaveLength(11);
  expect(workerNames()).toContain('Worker-19');
  expect(container.textContent).not.toContain('显示更多');
});

for (const render of [desktop, phone]) {
  test(`${render.name}: counts active queries, not pinned workers, frozen streams or warm runners`, () => {
    seed(13, 0, {
      'Worker-1': { pinned_at: '2026-02-01', status: 'running' },
      'Worker-2': { status: 'running' },
      'Worker-3': { status: 'running' },
      'Worker-4': { status: 'running' },
      'Worker-13': { status: 'running' },
    });
    const jid = `${group.jid}#agent:Worker-2`;
    useGroupsStore.setState({ runnerStates: { [jid]: 'running' } });
    useChatStore.setState({
      agentWaiting: { 'Worker-1': true },
      agentStreaming: {
        'Worker-3': { interrupted: true } as StreamingState,
        'Worker-4': { settling: true } as StreamingState,
      },
    });
    render();
    expect(workerNames()).toEqual(['Worker-1']);
    expect(toggle().textContent).toContain('工作项12');
    expect(runningCountLabel()).toBeUndefined();
    act(() => useChatStore.getState().handleRunStarted(jid, 'run-2'));
    expect(runningCountLabel()).toBe('1 个工作项运行中');
    // A live stream beyond the group's first ten still counts.
    act(() =>
      useChatStore.setState((state) => ({
        agentStreaming: {
          ...state.agentStreaming,
          'Worker-13': {} as StreamingState,
        },
      })),
    );
    expect(runningCountLabel()).toBe('2 个工作项运行中');
    act(() => useChatStore.getState().handleRunFinished(jid, 'run-2'));
    expect(runningCountLabel()).toBe('1 个工作项运行中');
    act(() => useChatStore.setState({ agentStreaming: {} }));
    expect(runningCountLabel()).toBeUndefined();
    expect(useGroupsStore.getState().runnerStates[jid]).toBe('running');
  });

  test(`${render.name}: old workers without a live detail keep their origin labels`, () => {
    seed(2, 0, {
      'Worker-1': { work_item_origin: 'team' },
      'Worker-2': { work_item_origin: 'delegated' },
    });
    render();
    click(toggle());
    expect(
      Array.from(
        container.querySelectorAll('[data-slot="badge"]'),
        (tag) => tag.textContent,
      ),
    ).toEqual(['工作项', '后台任务']);
    expect(container.querySelector('[aria-label^="打开工作项"]')).toBeNull();
  });

  test(`${render.name}: guests see sessions without requesting work item details`, () => {
    useAuthStore.setState({
      user: { id: 'guest', username: 'guest', role: 'guest' },
    } as never);
    seed(1, 0, { 'Worker-1': { work_item_origin: 'delegated' } });
    render();
    click(toggle());
    expect(workerNames()).toEqual(['Worker-1']);
    expect(container.textContent).not.toContain('后台任务');
    expect(ensureWorkspace).not.toHaveBeenCalled();
  });
}

test('phone reveals the selected worker beyond both pages on return', () => {
  seed(
    15,
    6,
    Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [
        `Manual-${i + 1}`,
        { pinned_at: '2026-02-01' },
      ]),
    ),
  );
  phone();
  expect(container.textContent).not.toContain('工作项');
  act(() =>
    useChatStore.setState({
      currentGroup: group.jid,
      activeAgentTab: { [group.jid]: 'Worker-13' },
    }),
  );
  expect(toggle().getAttribute('aria-expanded')).toBe('true');
  expect(workerNames()).toContain('Worker-13');
});

test('phone keeps five conversations, toggles workers and pages with touch targets', () => {
  seed(15, 5);
  phone();
  expect(container.textContent).toContain('Manual-5');
  expect(workerNames()).toHaveLength(0);
  expect(toggle().classList.contains('h-14')).toBe(true);
  click(toggle());
  expect(workerNames()).toHaveLength(10);
  const more = button('显示更多（5）');
  expect(more.classList.contains('h-12')).toBe(true);
  click(more);
  expect(workerNames()).toHaveLength(15);
  click(toggle());
  expect(workerNames()).toHaveLength(0);
});
