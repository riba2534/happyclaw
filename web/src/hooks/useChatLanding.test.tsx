// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  useParams,
  type NavigateFunction,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentInfo, GroupInfo } from '../types';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { startNewConversation, openWorkspaceSession } = vi.hoisted(() => ({
  startNewConversation: vi.fn(
    async (_options: { wanted: () => boolean }): Promise<boolean> => true,
  ),
  openWorkspaceSession: vi.fn(),
}));

vi.mock('../stores/chat', async () => {
  const { create } = await import('zustand');
  return {
    useChatStore: create(() => ({
      groups: {} as Record<string, GroupInfo>,
      groupsLoaded: false,
      agents: {} as Record<string, AgentInfo[]>,
      loadAgents: vi.fn(async (_jid: string) => undefined),
    })),
  };
});
vi.mock('./useNewConversation', () => ({
  useNewConversation: () => ({ startNewConversation }),
}));
vi.mock('../lib/chat-navigation', () => ({ openWorkspaceSession }));
vi.mock('../utils/workspaceLastAgent', () => ({
  getLastOpenedSession: () => null,
}));

const { useChatStore } = await import('../stores/chat');
const { useChatLanding } = await import('./useChatLanding');

const HOME = 'web:home';
const home: GroupInfo = {
  name: 'Home',
  folder: 'home',
  added_at: '2026-01-01T00:00:00.000Z',
  interaction_mode: 'assistant',
  is_my_home: true,
  can_modify: true,
};
const session = (id: string): AgentInfo => ({
  id,
  name: id,
  prompt: '',
  status: 'idle',
  kind: 'conversation',
  created_at: '2026-01-01T00:00:00.000Z',
  latest_message: null,
});

let root: Root | null = null;
let landed = false;
let navigate!: NavigateFunction;

/** `/chat` lands while no workspace is in the URL, as on a desktop. */
function Probe() {
  const { groupFolder } = useParams<{ groupFolder?: string }>();
  landed = useChatLanding(!groupFolder);
  navigate = useNavigate();
  return null;
}

async function renderAt(path: string) {
  await act(async () => {
    root = createRoot(document.createElement('div'));
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/chat/:groupFolder?" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState({
    groups: {},
    groupsLoaded: false,
    agents: {},
    loadAgents: vi.fn(async () => undefined),
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('opening the app on a desktop', () => {
  test('waits for the workspace list, and with none ends on the welcome screen', async () => {
    await renderAt('/chat');
    expect(landed).toBe(false);

    // Answered empty (a guest granted nothing, or the request failed).
    await act(async () => {
      useChatStore.setState({ groupsLoaded: true });
    });
    expect(landed).toBe(true);
    expect(useChatStore.getState().loadAgents).not.toHaveBeenCalled();
  });

  test('opens Home’s most recent session once the list is there', async () => {
    useChatStore.setState({
      groups: { [HOME]: home },
      groupsLoaded: true,
      agents: { [HOME]: [session('s1')] },
    });
    await renderAt('/chat');
    expect(openWorkspaceSession).toHaveBeenCalledWith(
      expect.any(Function),
      { jid: HOME, folder: 'home' },
      's1',
      { replace: true },
    );
    expect(landed).toBe(true);
  });

  test('gives up when the user opens a workspace while it loads', async () => {
    let answer!: () => void;
    useChatStore.setState({
      groups: { [HOME]: home },
      groupsLoaded: true,
      loadAgents: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            answer = () => {
              useChatStore.setState({ agents: { [HOME]: [session('s1')] } });
              resolve();
            };
          }),
      ),
    });
    await renderAt('/chat');
    await act(async () => {
      navigate('/chat/work');
    });
    await act(async () => answer());
    expect(openWorkspaceSession).not.toHaveBeenCalled();
    expect(startNewConversation).not.toHaveBeenCalled();
  });

  test('a new conversation it starts in Home is no longer wanted once the user leaves', async () => {
    useChatStore.setState({
      groups: { [HOME]: home },
      groupsLoaded: true,
      agents: { [HOME]: [] },
    });
    // It is still creating when the user leaves.
    let wanted!: () => boolean;
    startNewConversation.mockImplementationOnce(
      (options) =>
        new Promise<boolean>(() => {
          wanted = options.wanted;
        }),
    );
    await renderAt('/chat');
    expect(startNewConversation).toHaveBeenCalledWith(
      expect.objectContaining({ target: { jid: HOME }, replace: true }),
    );
    expect(wanted()).toBe(true);
    await act(async () => {
      navigate('/chat/work');
    });
    expect(wanted()).toBe(false);
  });
});
