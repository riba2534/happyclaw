// @vitest-environment happy-dom

import { Storage } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useWorkspaceTree } from '../../../hooks/useWorkspaceTree';
import {
  clearExpandedAgentGroups,
  clearHiddenWorkspaces,
  setWorkspaceHidden,
  workspaceFoldStorageKey,
  workspaceHiddenStorageKey,
} from '../../../lib/sidebar-workspace-fold';
import { ChatPage } from '../../../pages/ChatPage';
import { useAuthStore, type UserPublic } from '../../../stores/auth';
import { useChatStore } from '../../../stores/chat';
import { useGroupsStore } from '../../../stores/groups';
import { useShellStore } from '../../../stores/shell';
import type { AgentInfo } from '../../../types';
import type { GroupEntry } from '../../../utils/group-utils';
import { emulatePointer } from '../../ui/overlay-test-utils';
import { UnifiedSidebar } from '../UnifiedSidebar';
import { PhoneWorkspaceList } from './PhoneWorkspaceList';
import { WorkspaceFilterEmpty } from './WorkspaceTree';

vi.mock('../../chat/ChatView', () => ({ ChatView: () => null }));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const key = workspaceFoldStorageKey('user-a')!;
const hiddenKey = workspaceHiddenStorageKey('user-a')!;
const collapsedKey = 'happyclaw:collapsed-agent-sections';
const initialChat = useChatStore.getState();
const initialShell = useShellStore.getState();

function signIn(id: string) {
  useAuthStore.setState({
    user: { id, username: id, role: 'member' } as UserPublic,
  });
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
  signIn('user-a');
  useGroupsStore.setState({ runnerStates: {} });
  useChatStore.setState({
    currentGroup: null,
    unreadReplies: {},
    loading: false,
    loadAgents: vi.fn(async () => {}),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useChatStore.setState(initialChat);
  useShellStore.setState(initialShell);
  useAuthStore.setState({ user: null });
  useGroupsStore.setState({ runnerStates: {} });
  clearExpandedAgentGroups('user-a');
  clearExpandedAgentGroups('user-b');
  clearHiddenWorkspaces('user-a');
  clearHiddenWorkspaces('user-b');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Phone() {
  const { agentPartitions } = useWorkspaceTree();
  return (
    <PhoneWorkspaceList
      {...agentPartitions}
      actions={{ onClearHistory: vi.fn() }}
    />
  );
}

const layouts = ['desktop', 'narrow', 'phone'] as const;
type Layout = (typeof layouts)[number];

function render(layout: Layout, path = '/chat') {
  emulatePointer(layout === 'phone' ? 'phone' : 'desktop');
  const List = {
    desktop: UnifiedSidebar,
    narrow: ChatPage,
    phone: Phone,
  }[layout];
  act(() =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <List />
      </MemoryRouter>,
    ),
  );
}

function seed(count: number, pinned = 0, extras: GroupEntry[] = []) {
  const items = Array.from(
    { length: count },
    (_, index): GroupEntry => ({
      jid: `web:w${index}`,
      name: `Studio ${index}`,
      folder: `w${index}`,
      added_at: `2026-01-0${index + 1}`,
      interaction_mode: 'assistant',
      agent_profile_id: 'design',
      agent_profile_name: 'Design',
      can_modify: true,
      pinned_at: index < pinned ? '2026-02-01' : undefined,
    }),
  ).concat(extras);
  useChatStore.setState({
    groups: Object.fromEntries(items.map(({ jid, ...group }) => [jid, group])),
  });
  useShellStore.setState({
    expandedWorkspaces: Object.fromEntries(
      items.map(({ jid }) => [jid, false]),
    ),
  });
}

function conversation(lastActive: string): AgentInfo {
  return {
    id: 'session',
    kind: 'conversation',
    name: 'Sketch',
    prompt: '',
    status: 'idle',
    created_at: '2026-01-01',
    last_active_at: lastActive,
  };
}

const toggle = () =>
  container.querySelector<HTMLButtonElement>(
    '[data-hc-agent-fold-toggle="design"]',
  );
const search = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="筛选工作区"]');
const studios = () =>
  Array.from(container.querySelectorAll('button span'))
    .map((span) => span.textContent)
    .filter((name) => name?.startsWith('Studio '))
    .sort();

function click(selector: string) {
  const button = container.querySelector<HTMLButtonElement>(selector)!;
  act(() => button.click());
}

async function openMenu(label: string) {
  const trigger = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}的更多操作"]`,
  )!;
  await act(async () => trigger.click());
}

function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function filter(query: string) {
  await act(async () => {
    typeInto(search()!, query);
    // SearchInput schedules even its zero-delay change.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function escapeFilter() {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    search()!.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
}

describe.each(layouts)('%s workspace navigation', (layout) => {
  test('five rows need no extra controls until the filter is requested', () => {
    seed(5);
    render(layout);
    expect(studios()).toHaveLength(5);
    expect(toggle()).toBeNull();
    expect(search()).toBeNull();
    click('button[aria-label="筛选工作区"]');
    expect(search()).not.toBeNull();
    act(() => signIn('user-b'));
    expect(search()).toBeNull();
  });

  test('the manual filter can be dismissed with a click', async () => {
    seed(5);
    render(layout);
    click('button[aria-label="筛选工作区"]');
    await filter('studio 0');
    const dismiss = Array.from(container.querySelectorAll('button')).find(
      (button) =>
        button.getAttribute('aria-label') === '关闭筛选' ||
        button.textContent === '取消',
    );
    expect(dismiss).toBeDefined();
    act(() => dismiss!.click());
    expect(search()).toBeNull();
    expect(studios()).toHaveLength(5);
  });

  test('navigation only resets a filter when it hides the new selection', async () => {
    seed(8);
    useChatStore.setState({ currentGroup: 'web:w7' });
    render(layout);
    await filter('studio 0');
    expect(studios()).toEqual(['Studio 0']);
    act(() => useChatStore.setState({ currentGroup: 'web:w0' }));
    expect(search()?.value).toBe('studio 0');
    act(() => useChatStore.setState({ currentGroup: 'web:w1' }));
    expect(search()?.value).toBe('');
    expect(studios()).toContain('Studio 1');
    expect(localStorage.getItem(key)).toBeNull();
  });

  test('live conversation activity contributes to the five recent workspaces', () => {
    seed(8);
    render(layout);
    expect(studios()).not.toContain('Studio 0');
    act(() =>
      useChatStore.setState({
        agents: {
          'web:w0': [
            {
              ...conversation('2026-01-01'),
              id: 'pinned',
              pinned_at: '2026-03-01',
            },
            conversation('2026-02-01'),
          ],
        },
      }),
    );
    expect(studios()).toEqual([
      'Studio 0',
      'Studio 4',
      'Studio 5',
      'Studio 6',
      'Studio 7',
    ]);
  });

  test('an open workspace menu survives other workspaces starting or becoming unread', async () => {
    seed(8);
    render(layout);
    const visible = studios();
    await openMenu('Studio 3');
    const menu = document.querySelector('[role="menu"], [role="dialog"]');
    expect(menu).not.toBeNull();
    act(() =>
      useGroupsStore.getState().setRunnerState('web:w0#agent:s', 'running'),
    );
    act(() =>
      useChatStore.setState({
        unreadReplies: { 'web:w1': 1 },
        agents: { 'web:w1': [conversation('2026-02-01')] },
      }),
    );
    expect(studios()).toEqual(['Studio 0', 'Studio 1', ...visible]);
    expect(menu!.isConnected).toBe(true);
  });

  test('opening a menu in an expanded group leaves the collapse control in place', async () => {
    seed(8);
    render(layout);
    act(() => toggle()!.click());
    await openMenu('Studio 3');
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  });

  test('Escape clears, then dismisses the manual filter without reaching page shortcuts', async () => {
    seed(5);
    render(layout);
    const trigger = 'button[aria-label="筛选工作区"]';
    click(trigger);
    const input = search()!;
    await filter('studio 0');
    expect(studios()).toEqual(['Studio 0']);

    // The root listener also detects a missing stopImmediatePropagation.
    const shortcut = vi.fn();
    container.addEventListener('keydown', shortcut);
    document.addEventListener('keydown', shortcut);
    try {
      escapeFilter();
      expect(input.value).toBe('');
      expect(document.activeElement).toBe(input);
      expect(studios()).toHaveLength(5);

      escapeFilter();
      expect(search()).toBeNull();
      await act(async () => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      });
      expect(document.activeElement).toBe(container.querySelector(trigger));
      expect(shortcut).not.toHaveBeenCalled();
    } finally {
      container.removeEventListener('keydown', shortcut);
      document.removeEventListener('keydown', shortcut);
    }
  });

  test('Escape blurs an empty automatic filter, suppresses held repeats, and lets fresh Escape pass after release', () => {
    seed(6);
    render(layout);
    const input = search()!;
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
    const shortcut = vi.fn();
    document.addEventListener('keydown', shortcut);
    try {
      escapeFilter();
      expect(shortcut).not.toHaveBeenCalled();
      expect(search()).toBe(input);
      expect(document.activeElement).not.toBe(input);

      // Holding Escape fires repeated keydowns on body; they must be suppressed.
      const repeated = new KeyboardEvent('keydown', {
        key: 'Escape',
        repeat: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(repeated);
      expect(repeated.defaultPrevented).toBe(true);
      expect(shortcut).not.toHaveBeenCalled();

      // Releasing Escape ends the guard so a deliberate fresh Escape works.
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape' }));
      const fresh = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(fresh);
      expect(fresh.defaultPrevented).toBe(false);
      expect(shortcut).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', shortcut);
    }
  });

  test('Escape during IME composition does not clear or dismiss the filter', async () => {
    seed(5);
    render(layout);
    click('button[aria-label="筛选工作区"]');
    await filter('studio 0');
    expect(studios()).toEqual(['Studio 0']);

    const shortcut = vi.fn();
    document.addEventListener('keydown', shortcut);
    try {
      const composingEscape = new KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        search()!.dispatchEvent(composingEscape);
      });
      expect(composingEscape.defaultPrevented).toBe(false);
      expect(shortcut).not.toHaveBeenCalled();
      expect(search()?.value).toBe('studio 0');
      expect(studios()).toEqual(['Studio 0']);
    } finally {
      document.removeEventListener('keydown', shortcut);
    }
  });

  test('holding Escape when clearing a filter after count drops to 5 suppresses repeats and restores focus', async () => {
    seed(6);
    render(layout);
    await filter('studio 0');
    expect(studios()).toEqual(['Studio 0']);

    // Workspace count drops from 6 to 5 while a query keeps the auto bar open.
    act(() => seed(5));
    expect(search()).not.toBeNull();

    const shortcut = vi.fn();
    document.addEventListener('keydown', shortcut);
    try {
      escapeFilter();
      expect(search()).toBeNull();

      const repeated = new KeyboardEvent('keydown', {
        key: 'Escape',
        repeat: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(repeated);
      expect(repeated.defaultPrevented).toBe(true);
      expect(shortcut).not.toHaveBeenCalled();

      await act(async () => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      });
      expect(document.activeElement).toBe(
        container.querySelector('button[aria-label="筛选工作区"]'),
      );
    } finally {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape' }));
      document.removeEventListener('keydown', shortcut);
    }
  });

  test('expands and collapses in place, persisting only the expanded choice', () => {
    seed(8);
    render(layout);
    expect(search()).not.toBeNull();
    expect(studios()).toHaveLength(5);
    expect(toggle()?.textContent).toBe('展开其余 3 个工作区');
    act(() => toggle()!.click());
    expect(studios()).toHaveLength(8);
    expect(toggle()?.textContent).toBe('收起不活跃工作区');
    expect(localStorage.getItem(key)).toBe('["design"]');
    act(() => toggle()!.click());
    expect(studios()).toHaveLength(5);
    expect(localStorage.getItem(key)).toBeNull();
  });

  test('retains every priority row, updating when unread and running sessions change', () => {
    seed(8, 3);
    useChatStore.setState({
      currentGroup: 'web:w3',
      unreadReplies: { 'web:w4': 1 },
    });
    render(layout);
    expect(studios()).toHaveLength(5);
    act(() =>
      useGroupsStore.setState({
        runnerStates: { 'web:w5#agent:task': 'running' },
      }),
    );
    expect(studios()).toEqual([
      'Studio 0',
      'Studio 1',
      'Studio 2',
      'Studio 3',
      'Studio 4',
      'Studio 5',
    ]);
    expect(toggle()?.textContent).toBe('展开其余 2 个工作区');
    act(() =>
      useChatStore.setState({
        unreadReplies: { 'web:w4': 1, 'web:w6': 1, 'web:w7': 2 },
      }),
    );
    expect(studios()).toHaveLength(8);
    expect(toggle()).toBeNull();
  });

  test('finds folded rows, bypasses the limit for agent matches and resets empty results', async () => {
    seed(8);
    render(layout);
    expect(studios()).not.toContain('Studio 0');
    await filter(' STUDIO 0 ');
    expect(studios()).toEqual(['Studio 0']);
    expect(toggle()).toBeNull();
    await filter('design');
    expect(studios()).toHaveLength(8);
    expect(toggle()).toBeNull();
    await filter('missing');
    const empty = container.querySelector('[data-hc-filter-empty]');
    expect(empty?.textContent).toContain('没有匹配的工作区');
    expect(empty?.querySelector('button')?.textContent).toBe('重置筛选');
    click('[data-hc-filter-empty] button');
    expect(search()?.value).toBe('');
    expect(studios()).toHaveLength(5);
    expect(localStorage.getItem(key)).toBeNull();
  });

  test('switching account resets search and reads only that account’s preference', async () => {
    seed(8);
    render(layout);
    act(() => toggle()!.click());
    await filter('studio 0');
    act(() => signIn('user-b'));
    expect(search()?.value).toBe('');
    expect(studios()).toHaveLength(5);
    act(() => signIn('user-a'));
    expect(studios()).toHaveLength(8);
  });

  test('responds to another tab changing the same preference', () => {
    seed(8);
    render(layout);
    localStorage.setItem(key, '["design"]');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    expect(studios()).toHaveLength(8);
  });
});

test('desktop keeps the stored workspace off the chat route without highlighting it', () => {
  seed(8);
  useChatStore.setState({ currentGroup: 'web:w0' });
  render('desktop', '/settings');
  expect(studios()).toContain('Studio 0');
  expect(
    container.querySelector(
      '[data-hc-agent-group="design"] [aria-current="page"]',
    ),
  ).toBeNull();
});

function renderSessionSearch() {
  seed(8);
  useChatStore.setState({
    agents: {
      'web:w3': Array.from({ length: 8 }, (_, index) => ({
        ...conversation('2026-01-04'),
        id: `sketch-${index}`,
      })),
    },
  });
  useShellStore.setState({ expandedWorkspaces: { 'web:w3': true } });
  render('desktop');
  return container.querySelector<HTMLInputElement>(
    'input[placeholder="搜索 8 个会话…"]',
  )!;
}

test('focused session search keeps the fifth workspace until the empty field blurs', () => {
  const input = renderSessionSearch();
  act(() => input.focus());
  act(() => useChatStore.setState({ unreadReplies: { 'web:w0': 1 } }));
  expect(studios()).toContain('Studio 0');
  expect(document.activeElement).toBe(input);
  expect(input.isConnected).toBe(true);
  act(() => input.blur());
  expect(studios()).not.toContain('Studio 3');
});

test('session search survives keyboard dismissal and a temporary row menu until cleared', async () => {
  const input = renderSessionSearch();
  act(() => input.focus());
  act(() => typeInto(input, 'Sketch'));
  act(() => input.blur());
  await openMenu('Studio 3');
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(document.querySelector('[role="menu"]')).toBeNull();
  act(() => useChatStore.setState({ unreadReplies: { 'web:w0': 1 } }));
  expect(studios()).toContain('Studio 0');
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe('Sketch');
  // Deleting a result can drop the session count below the search threshold.
  act(() =>
    useChatStore.setState((s) => ({
      agents: { 'web:w3': s.agents['web:w3'].slice(1) },
    })),
  );
  expect(input.isConnected).toBe(true);
  act(() => input.focus());
  act(() => typeInto(input, ''));
  expect(input.isConnected).toBe(true);
  act(() => input.blur());
  expect(studios()).not.toContain('Studio 3');
});

test.each(['desktop', 'phone'] as const)(
  '%s keeps the session rename draft through a new reply elsewhere',
  async (layout) => {
    seed(8);
    useChatStore.setState({
      agents: { 'web:w3': [conversation('2026-01-04')] },
    });
    useShellStore.setState({ expandedWorkspaces: { 'web:w3': true } });
    render(layout);
    await openMenu('Sketch');
    const rename = [
      ...document.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="dialog"] button',
      ),
    ].find((item) => item.textContent === '重命名');
    await act(async () => rename!.click());
    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder="输入新名称"]',
    )!;
    act(() => typeInto(input, 'Draft'));
    act(() =>
      useChatStore.setState((s) => ({
        unreadReplies: { 'web:w0': 1 },
        agents: { ...s.agents, 'web:w0': [conversation('2026-03-01')] },
      })),
    );
    expect(studios()).toContain('Studio 0');
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('Draft');
    const cancel = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].find((button) => button.textContent === '取消');
    await act(async () => cancel!.click());
    expect(studios()).toHaveLength(5);
    expect(studios()).not.toContain('Studio 3');
  },
);

test('an unmatched search preserves a manually collapsed active agent until selection changes', async () => {
  seed(8);
  useChatStore.setState({ currentGroup: 'web:w0' });
  render('desktop');
  click('button[aria-label="收起 Design 的工作区"]');
  await filter('missing');
  expect(container.querySelector('[data-hc-agent-group="design"]')).toBeNull();

  click('button[aria-label="清空搜索"]');
  const expand = container.querySelector(
    'button[aria-label="展开 Design 的工作区"]',
  );
  expect(expand?.getAttribute('aria-expanded')).toBe('false');
  expect(studios()).toHaveLength(0);

  // A genuinely different workspace in the same agent should reveal it.
  act(() => useChatStore.setState({ currentGroup: 'web:w1' }));
  expect(studios()).toContain('Studio 1');
  expect(studios()).toHaveLength(5);
});

test('an empty filter without a reset callback has no inert button', () => {
  act(() => root.render(<WorkspaceFilterEmpty />));
  expect(container.textContent).toBe('没有匹配的工作区');
  expect(container.querySelector('button')).toBeNull();
});

test('desktop search temporarily opens a collapsed agent and restores both levels', async () => {
  seed(8);
  localStorage.setItem(collapsedKey, '["design"]');
  render('desktop');
  expect(studios()).toHaveLength(0);
  await filter('studio 0');
  expect(
    container.querySelector('[data-hc-agent-group="design"]')?.textContent,
  ).toContain('Studio 0');
  click('button[aria-label="清空搜索"]');
  expect(localStorage.getItem(collapsedKey)).toBe('["design"]');
  click('button[aria-label="展开 Design 的工作区"]');
  expect(studios()).toHaveLength(5);
  expect(toggle()?.textContent).toBe('展开其余 3 个工作区');
});

test('phone and desktop share expansion in both directions', () => {
  seed(8);
  render('desktop');
  act(() => toggle()!.click());
  render('phone');
  expect(studios()).toHaveLength(8);
  act(() => toggle()!.click());
  render('desktop');
  expect(studios()).toHaveLength(5);
});

const home: GroupEntry = {
  jid: 'web:home',
  name: 'Original home',
  folder: 'main',
  is_my_home: true,
  interaction_mode: 'assistant',
  added_at: '2026-01-01',
};

test('phone keeps direct sections in order and a toggle even when every visible row is pinned', async () => {
  seed(8, 5, [home]);
  render('phone');
  const list = container.querySelector('[data-hc-phone-workspace-list]')!;
  expect(list.querySelector('[data-hc-phone-workspace-search]')?.tagName).toBe(
    'DIV',
  );
  expect(
    Array.from(list.querySelectorAll(':scope > section'), (section) =>
      section.getAttribute('aria-label'),
    ),
  ).toEqual(['已固定', '主智能体', '自定义智能体']);
  expect(
    list.querySelectorAll('[aria-label="已固定"] [data-phone-workspace]'),
  ).toHaveLength(5);
  expect(toggle()?.closest('section')?.getAttribute('aria-label')).toBe(
    '自定义智能体',
  );
  act(() => toggle()!.click());
  expect(studios()).toHaveLength(8);
  await filter('original');
  expect(list.querySelector('[data-phone-workspace="main"]')).not.toBeNull();
  expect(studios()).toHaveLength(0);
});

test('phone identifies the agent and reveals a folded workspace even through a filter', async () => {
  seed(8, 0, [
    {
      ...home,
      is_my_home: false,
      agent_profile_id: 'other',
      agent_profile_name: 'Other',
    },
  ]);
  render('phone');
  expect(toggle()?.textContent).toContain('· Design');
  await filter('other');
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  act(() => useShellStore.getState().revealOnPhoneHome('w0'));
  expect(container.querySelector('[data-phone-workspace="w0"]')).not.toBeNull();
  expect(localStorage.getItem(key)).toBeNull();
  expect(studios()).not.toContain('Studio 1');
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(useShellStore.getState().phoneHomeReveal).toBeNull();
  await act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });
  expect(scroll.mock.contexts).toContain(
    container.querySelector('[data-phone-workspace="w0"]'),
  );
  act(() => useChatStore.setState({ currentGroup: 'web:w1' }));
  expect(studios()).toContain('Studio 1');
  expect(studios()).not.toContain('Studio 0');
});

describe.each(layouts)('%s local hide and recovery', (layout) => {
  const hiddenToggle = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-hc-hidden-workspaces-toggle]',
    );
  const restoreButton = (jid: string) =>
    container.querySelector<HTMLButtonElement>(
      `button[data-hc-restore-workspace="${jid}"]`,
    );

  async function chooseMenuAction(label: string) {
    const item = [
      ...document.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="dialog"] button',
      ),
    ].find((candidate) => candidate.textContent?.trim() === label);
    expect(item).toBeDefined();
    await act(async () => item!.click());
  }

  test('hides a workspace locally, discloses it at the bottom, and restores it cleanly', async () => {
    seed(4, 0, [home]);
    render(layout);
    expect(hiddenToggle()).toBeNull();
    expect(studios()).toHaveLength(4);

    await openMenu('Studio 1');
    await chooseMenuAction('在本机隐藏');

    expect(localStorage.getItem(hiddenKey)).toBe('["web:w1"]');
    expect(studios()).not.toContain('Studio 1');
    expect(hiddenToggle()?.textContent).toContain('本机已隐藏 (1)');
    expect(hiddenToggle()?.getAttribute('aria-expanded')).toBe('false');

    act(() => hiddenToggle()!.click());
    expect(hiddenToggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelector('[data-hc-hidden-workspaces-section]')
        ?.textContent,
    ).toContain('不影响会话、记忆与运行状态');
    expect(studios()).toContain('Studio 1');

    act(() => restoreButton('web:w1')!.click());
    expect(localStorage.getItem(hiddenKey)).toBeNull();
    expect(hiddenToggle()).toBeNull();
    expect(studios()).toHaveLength(4);
  });

  test('protects the home workspace from hiding even when forced in localStorage', async () => {
    seed(2, 0, [{ ...home, can_modify: true }]);
    localStorage.setItem(hiddenKey, JSON.stringify([home.jid]));
    render(layout);

    expect(hiddenToggle()).toBeNull();
    // Primary agent home row displays the primary agent name ("HappyClaw").
    await openMenu('HappyClaw');
    const labels = [
      ...document.querySelectorAll<HTMLElement>(
        '[role="menuitem"], [role="dialog"] button',
      ),
    ].map((item) => item.textContent?.trim());
    expect(labels).not.toContain('在本机隐藏');
  });

  test('search surfaces hidden workspaces with badge, opens them directly, and ignores flow-* folders', async () => {
    seed(6, 0, [
      {
        jid: 'web:secret',
        name: 'Quarterly Plan',
        folder: 'flow-xyz789-abc',
        added_at: '2026-01-09',
        interaction_mode: 'assistant',
        agent_profile_id: 'design',
        agent_profile_name: 'Design',
        can_modify: true,
      },
    ]);
    useChatStore.setState({
      agents: { 'web:secret': [conversation('2026-01-10')] },
    });
    setWorkspaceHidden('user-a', 'web:secret', true);
    render(layout);

    expect(hiddenToggle()?.textContent).toContain('本机已隐藏 (1)');
    expect(container.textContent).not.toContain('Quarterly Plan');

    // Internal flow-* folder id must not match.
    await filter('xyz789');
    expect(container.querySelector('[data-hc-filter-empty]')).not.toBeNull();

    // User-facing name finds the hidden workspace with badge and quick restore.
    await filter('Quarterly');
    expect(hiddenToggle()).toBeNull();
    const row = container.querySelector('[data-hc-hidden-workspace="true"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('Quarterly Plan');
    expect(row?.textContent).toContain('已隐藏');
    expect(restoreButton('web:secret')).not.toBeNull();

    // Clicking the row opens the workspace (or expands its sessions on phone).
    const openBtn = Array.from(row!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Quarterly Plan'),
    )!;
    await act(async () => openBtn.click());
    if (layout === 'phone') {
      expect(row?.textContent).toContain('Sketch');
    } else {
      expect(useChatStore.getState().currentGroup).toBe('web:secret');
    }

    // Clicking quick restore restores immediately while keeping search open.
    act(() => restoreButton('web:secret')!.click());
    expect(localStorage.getItem(hiddenKey)).toBeNull();
    expect(
      container.querySelector('[data-hc-hidden-workspace="true"]'),
    ).toBeNull();
    expect(container.textContent).toContain('Quarterly Plan');
  });

  test('handles active and running hidden workspaces without breaking navigation or bouncing open', async () => {
    seed(4, 0, [home]);
    useChatStore.setState({ currentGroup: 'web:w0' });
    useGroupsStore.setState({
      runnerStates: { 'web:w0#agent:s': 'running' },
    });
    render(layout);

    // Hiding the already-active workspace keeps the hidden drawer collapsed
    // with active and running indicators.
    await openMenu('Studio 0');
    await chooseMenuAction('在本机隐藏');
    expect(hiddenToggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(
      hiddenToggle()?.querySelector('[aria-label="包含当前工作区"]'),
    ).not.toBeNull();
    expect(
      hiddenToggle()?.querySelector('[aria-label="1 个已隐藏工作区运行中"]'),
    ).not.toBeNull();

    // Switching away and navigating back to a hidden workspace auto-expands it.
    act(() => useChatStore.setState({ currentGroup: 'web:w1' }));
    expect(hiddenToggle()?.getAttribute('aria-expanded')).toBe('false');
    act(() => useChatStore.setState({ currentGroup: 'web:w0' }));
    expect(hiddenToggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(studios()).toContain('Studio 0');
  });

  test('isolates hidden workspaces per account, syncs across tabs, and keeps controls when all rows are hidden', () => {
    seed(2);
    setWorkspaceHidden('user-a', 'web:w0', true);
    setWorkspaceHidden('user-a', 'web:w1', true);
    render(layout);

    expect(hiddenToggle()?.textContent).toContain('本机已隐藏 (2)');
    expect(
      container.querySelector('button[aria-label="筛选工作区"]'),
    ).not.toBeNull();

    act(() => signIn('user-b'));
    expect(hiddenToggle()).toBeNull();
    expect(studios()).toHaveLength(2);

    const keyB = workspaceHiddenStorageKey('user-b')!;
    localStorage.setItem(keyB, '["web:w0"]');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: keyB }));
    });
    expect(hiddenToggle()?.textContent).toContain('本机已隐藏 (1)');
    expect(studios()).toEqual(['Studio 1']);
  });
});

test('phone deep-link reveal expands hidden section and scrolls to a locally hidden workspace', async () => {
  seed(4, 0, [home]);
  setWorkspaceHidden('user-a', 'web:w0', true);
  render('phone');

  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  act(() => useShellStore.getState().revealOnPhoneHome('w0'));

  expect(
    container
      .querySelector('[data-hc-hidden-workspaces-toggle]')
      ?.getAttribute('aria-expanded'),
  ).toBe('true');
  expect(container.querySelector('[data-phone-workspace="w0"]')).not.toBeNull();
  expect(useShellStore.getState().phoneHomeReveal).toBeNull();
  await act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  });
  expect(scroll.mock.contexts).toContain(
    container.querySelector('[data-phone-workspace="w0"]'),
  );
});
