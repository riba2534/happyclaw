// @vitest-environment happy-dom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, test, vi } from 'vitest';

import type { AgentInfo, GroupInfo } from '../types';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { getState, navigate, createSession, openWorkspaceSession } = vi.hoisted(
  () => ({
    getState: vi.fn(),
    navigate: vi.fn(),
    createSession: vi.fn(),
    openWorkspaceSession: vi.fn(),
  }),
);
vi.mock('../stores/chat', () => ({ useChatStore: { getState } }));
vi.mock('../stores/shell', () => ({
  useShellStore: (select: (state: unknown) => unknown) =>
    select({ requestComposerFocus: vi.fn() }),
}));
vi.mock('./useSessionActions', () => ({
  useSessionActions: () => ({ createSession, creatingSession: false }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
vi.mock('../lib/chat-navigation', () => ({ openWorkspaceSession }));

const { newConversationWorkspace, reusableEmptySession, useNewConversation } =
  await import('./useNewConversation');

const group = (folder: string, over: Partial<GroupInfo> = {}): GroupInfo => ({
  name: folder,
  folder,
  added_at: '2026-01-01T00:00:00.000Z',
  interaction_mode: 'assistant',
  can_modify: true,
  ...over,
});

const groups: Record<string, GroupInfo> = {
  'web:home': group('home', { is_my_home: true }),
  'web:work': group('work'),
  'web:shared': group('shared', { can_modify: false }),
};

/** A session as the server lists it. */
const session = (id: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  id,
  name: id,
  prompt: '',
  status: 'idle',
  kind: 'conversation',
  created_at: '2026-01-01T00:00:00.000Z',
  source_kind: 'manual',
  latest_message: null,
  linked_im_groups: [],
  worktree: null,
  ...over,
});

describe('where a new conversation goes', () => {
  test('the workspace open in the chat, or a named one', () => {
    expect(newConversationWorkspace(groups, 'current', 'work')).toBe(
      'web:work',
    );
    expect(newConversationWorkspace(groups, { jid: 'web:work' }, null)).toBe(
      'web:work',
    );
  });

  test('Home when asked for, when none is open, or when the user may not write there', () => {
    expect(newConversationWorkspace(groups, 'home', 'work')).toBe('web:home');
    expect(newConversationWorkspace(groups, 'current', null)).toBe('web:home');
    expect(newConversationWorkspace(groups, 'current', 'shared')).toBe(
      'web:home',
    );
    expect(newConversationWorkspace(groups, { jid: 'web:gone' }, null)).toBe(
      'web:home',
    );
  });
});

describe('reusing a session nobody has written in', () => {
  const written = session('written', {
    latest_message: { content: '你好', timestamp: '2026-01-01T00:01:00.000Z' },
  });

  test('only one with no message, of its own or loaded, that only the Web uses', () => {
    const sessions: AgentInfo[] = [
      written,
      session('loaded'),
      session('automation', { automation_id: 'a1' }),
      session('topic', { source_kind: 'feishu_thread' }),
      session('chat', {
        linked_im_groups: [{ jid: 'feishu:oc_1', name: '研发群' }],
      }),
      session('spawn', { kind: 'spawn' }),
      session('router', { source_kind: 'team_router' }),
      session('worker', { source_kind: 'work_item' }),
      session('worktree', {
        worktree: {
          branch: 'happyclaw/worktree',
          base_commit: 'abc',
          status: 'active',
          broken_reason: null,
        },
      }),
      // Added by a status update: none of the server's fields.
      {
        id: 'announced',
        name: '',
        prompt: '',
        status: 'running',
        kind: 'conversation',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ];
    expect(
      reusableEmptySession(sessions, undefined, { loaded: [{}] }),
    ).toBeNull();
    expect(
      reusableEmptySession([...sessions, session('blank')], undefined, {
        loaded: [{}],
      })?.id,
    ).toBe('blank');
  });

  test('the open one first', () => {
    const sessions = [session('first'), session('open')];
    expect(reusableEmptySession(sessions, 'open', {})?.id).toBe('open');
    expect(reusableEmptySession(sessions, 'written', {})?.id).toBe('first');
  });
});

describe('starting a new conversation', () => {
  test('reuses a blank session from the list the server gives now', async () => {
    const state = {
      groups,
      // Blank when it was listed; written in since, from another device.
      agents: { 'web:work': [session('stale')] } as Record<string, AgentInfo[]>,
      activeAgentTab: {},
      agentMessages: {},
      loadAgents: vi.fn(async () => {
        state.agents = {
          'web:work': [
            session('stale', {
              latest_message: {
                content: '你好',
                timestamp: '2026-01-01T00:01:00.000Z',
              },
            }),
            session('blank'),
          ],
        };
      }),
    };
    getState.mockReturnValue(state);
    let start!: ReturnType<typeof useNewConversation>['startNewConversation'];
    function Probe() {
      start = useNewConversation().startNewConversation;
      return null;
    }
    await act(async () => {
      createRoot(document.createElement('div')).render(createElement(Probe));
    });

    expect(await start({ target: { jid: 'web:work' } })).toBe(true);
    expect(state.loadAgents).toHaveBeenCalledWith('web:work', { force: true });
    expect(createSession).not.toHaveBeenCalled();
    expect(openWorkspaceSession).toHaveBeenCalledWith(
      navigate,
      { jid: 'web:work', folder: 'work' },
      'blank',
      { replace: false },
    );
  });

  test('gives up, creating and opening nothing, once it is no longer wanted', async () => {
    const state = {
      groups,
      agents: {} as Record<string, AgentInfo[]>,
      activeAgentTab: {},
      agentMessages: {},
      loadAgents: vi.fn(async () => {
        state.agents = { 'web:work': [] };
      }),
    };
    getState.mockReturnValue(state);
    let start!: ReturnType<typeof useNewConversation>['startNewConversation'];
    function Probe() {
      start = useNewConversation().startNewConversation;
      return null;
    }
    await act(async () => {
      createRoot(document.createElement('div')).render(createElement(Probe));
    });
    createSession.mockClear();
    openWorkspaceSession.mockClear();

    // Left while the list loaded.
    expect(
      await start({ target: { jid: 'web:work' }, wanted: () => false }),
    ).toBe(false);
    expect(createSession).not.toHaveBeenCalled();

    // Left while the session was being created: it is kept, not opened.
    let wanted = true;
    createSession.mockImplementationOnce(async () => {
      wanted = false;
      return session('made');
    });
    expect(
      await start({ target: { jid: 'web:work' }, wanted: () => wanted }),
    ).toBe(false);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(openWorkspaceSession).not.toHaveBeenCalled();
  });
});
