// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { emulatePointer } from '../../ui/overlay-test-utils';
import { useChatStore } from '../../../stores/chat';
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
function seed(workers: number, manual = 0) {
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
    };
  });
  useChatStore.setState({ agents: { [group.jid]: agents } });
}
beforeEach(() => {
  emulatePointer('desktop');
  localStorage.clear();
  useWorkItemsStore.setState({ ensureWorkspace: ensureWorkspace.mockClear() });
  useGroupsStore.setState({ runnerStates: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useWorkItemsStore.setState({ ensureWorkspace: originalEnsure });
  useAuthStore.setState({ user: null });
  localStorage.clear();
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
const toggle = () => button('后台任务');
const click = (node: HTMLElement) => act(() => node.click());
const workerNames = () =>
  Array.from(
    container.querySelectorAll('button'),
    (node) => node.textContent,
  ).filter((name) => name?.startsWith('Worker-'));
function running(...ids: number[]) {
  act(() =>
    useGroupsStore.setState({
      runnerStates: Object.fromEntries(
        ids.map((id) => [
          group.jid + '#agent:Worker-' + id,
          'running' as const,
        ]),
      ),
    }),
  );
}

test('collapsed workers leave all eight desktop conversation slots available', () => {
  seed(2, 8);
  desktop();
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  expect(toggle().textContent).toContain('后台任务2');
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
  expect(toggle().parentElement?.dataset.active).toBe('true');
  expect(workerNames()).toHaveLength(0);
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

test('counts running workers while collapsed', () => {
  seed(3);
  desktop();
  running(2);
  expect(
    container.querySelector(
      '[data-slot="spinner"][aria-label="后台任务运行中"]',
    ),
  ).toBeTruthy();
  running(2, 3);
  expect(
    container.querySelector('[aria-label="2 个后台任务运行中"]'),
  ).toBeTruthy();
});

test('guest expansion shows sessions without requesting work item details', () => {
  useAuthStore.setState({
    user: { id: 'guest', username: 'guest', role: 'guest' },
  } as never);
  seed(1);
  desktop();
  click(toggle());
  expect(workerNames()).toEqual(['Worker-1']);
  expect(ensureWorkspace).not.toHaveBeenCalled();
});

test('phone keeps five conversations, toggles workers and pages with touch targets', () => {
  seed(15, 5);
  running(1);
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
  expect(container.textContent).toContain('Manual-5');
  expect(workerNames()).toHaveLength(0);
  expect(toggle().parentElement?.classList.contains('h-14')).toBe(true);
  expect(container.querySelector('[aria-label="后台任务运行中"]')).toBeTruthy();
  click(toggle());
  expect(workerNames()).toHaveLength(10);
  const more = button('显示更多（5）');
  expect(more.classList.contains('h-12')).toBe(true);
  click(more);
  expect(workerNames()).toHaveLength(15);
  click(toggle());
  expect(workerNames()).toHaveLength(0);
});
