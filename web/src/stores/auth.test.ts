// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  clearMessageSnapshotCache: vi.fn().mockResolvedValue(undefined),
  resetUsage: vi.fn(),
  releasePushSubscription: vi.fn(),
  order: [] as string[],
}));

vi.mock('../api/client', () => ({
  api: {
    get: mocks.apiGet,
    post: mocks.apiPost,
    put: vi.fn(),
  },
  apiFetch: vi.fn(),
}));

vi.mock('../utils/messageSnapshotCache', () => ({
  clearMessageSnapshotCache: mocks.clearMessageSnapshotCache,
}));
vi.mock('../utils/webPush', () => ({
  releasePushSubscription: mocks.releasePushSubscription,
}));

const { useAuthStore } = await import('./auth');
const { useChatStore } = await import('./chat');
const { useGroupsStore } = await import('./groups');
const { useWorkItemsStore } = await import('./work-items');
const { registerUserScopedReset } = await import('./user-scope');
registerUserScopedReset(mocks.resetUsage);

const registeredUser = {
  id: 'user-1',
  username: 'member',
  display_name: 'Member',
  role: 'member' as const,
  status: 'active' as const,
  permissions: [],
  must_change_password: false,
  disable_reason: null,
  notes: null,
  created_at: '2026-08-15T00:00:00.000Z',
  last_login_at: null,
  last_active_at: null,
  deleted_at: null,
  avatar_emoji: null,
  avatar_color: null,
  avatar_url: null,
  ai_name: null,
  ai_avatar_emoji: null,
  ai_avatar_color: null,
  ai_avatar_url: null,
  default_require_mention: false,
};

const appearance = {
  appName: 'Team Claw',
  aiName: 'HappyClaw',
  aiAvatarEmoji: '🐱',
  aiAvatarColor: '#0d9488',
  aiAvatarUrl: null,
  aiAvatarMode: 'brand' as const,
  brandIconUrl: '/api/config/brand-assets/brand-icon-12345678.png',
  brandBannerUrl: null,
};

beforeEach(() => {
  mocks.apiGet.mockReset().mockResolvedValue(appearance);
  mocks.apiPost.mockReset().mockResolvedValue({
    success: true,
    user: registeredUser,
  });
  mocks.clearMessageSnapshotCache.mockClear();
  mocks.resetUsage.mockClear();
  mocks.order.length = 0;
  mocks.releasePushSubscription.mockReset().mockImplementation(async () => {
    mocks.order.push('release-push');
  });
  useAuthStore.setState({
    authenticated: false,
    user: null,
    setupStatus: null,
    appearance: null,
    initialized: true,
    deploymentMode: 'multi_user',
    deploymentModeSource: null,
    checking: false,
  });
});

describe('auth store public appearance hydration', () => {
  test('hydrates appearance before registration completes', async () => {
    await useAuthStore.getState().register({
      username: 'member',
      password: 'password-123',
    });

    expect(mocks.apiPost).toHaveBeenCalledWith('/api/auth/register', {
      username: 'member',
      password: 'password-123',
    });
    expect(mocks.apiGet).toHaveBeenCalledWith('/api/config/appearance/public');
    expect(useAuthStore.getState()).toMatchObject({
      authenticated: true,
      user: registeredUser,
      appearance,
    });
  });
});

describe('auth store sign-in from a public page', () => {
  test('login leaves no pending check and drops stale page prewarms', async () => {
    // A cold load of /login: checkAuth never ran, so `checking` is still
    // the initial true, and index.html prefetched a 401 for /api/auth/me.
    useAuthStore.setState({ authenticated: false, checking: true });
    const holder = window as {
      __authPrewarm?: unknown;
      __groupsPrewarm?: unknown;
    };
    holder.__authPrewarm = Promise.resolve(new Response(null, { status: 401 }));
    holder.__groupsPrewarm = Promise.resolve(null);

    await useAuthStore.getState().login('member', 'password-123');

    expect(useAuthStore.getState()).toMatchObject({
      authenticated: true,
      checking: false,
    });
    expect(holder.__authPrewarm).toBeUndefined();
    expect(holder.__groupsPrewarm).toBeUndefined();
    // User-scoped stores that were loaded are reset synchronously; auth
    // never has to download them first.
    expect(mocks.resetUsage).toHaveBeenCalledTimes(1);
  });
});

describe('auth store sign-out', () => {
  test('sign-out and login in the same tab discard workspace, conversation and work-item state', async () => {
    useAuthStore.setState({ authenticated: true, user: registeredUser });
    const jid = 'web:team';
    const group = {
      name: 'First workspace',
      folder: 'team',
      added_at: '2026-01-01',
      interaction_mode: 'assistant' as const,
    };
    useChatStore.setState({
      groups: { [jid]: group },
      currentGroup: jid,
      groupsLoaded: true,
      agents: {
        [jid]: [
          {
            id: 'session',
            name: 'First task',
            source_kind: 'work_item',
            work_item_origin: 'delegated',
            status: 'idle',
            kind: 'conversation',
            prompt: '',
            created_at: '2026-01-01',
          },
        ],
      },
      activeAgentTab: { [jid]: 'session' },
      drafts: { [jid]: 'private' },
      unreadReplies: { [jid]: 1 },
    });
    useGroupsStore.setState({
      groups: { [jid]: group },
      runnerStates: { [jid]: 'running' },
    });
    useWorkItemsStore.setState({
      items: { work: { title: 'First task' } as never },
      requested: { [jid]: 'open' },
      loaded: true,
    });

    await useAuthStore.getState().logout();
    expect(useChatStore.getState()).toEqual(useChatStore.getInitialState());
    expect(useGroupsStore.getState()).toEqual(useGroupsStore.getInitialState());
    expect(useWorkItemsStore.getState()).toEqual(
      useWorkItemsStore.getInitialState(),
    );
    mocks.apiPost.mockResolvedValueOnce({
      success: true,
      user: { ...registeredUser, id: 'user-2', role: 'guest' },
    });
    await useAuthStore.getState().login('guest', 'password-123');
    expect(useAuthStore.getState().user?.id).toBe('user-2');
    expect(useChatStore.getState().agents).toEqual({});
    expect(useWorkItemsStore.getState().items).toEqual({});
  });

  test("drops this browser's push subscription while the session still counts", async () => {
    useAuthStore.setState({ authenticated: true, user: registeredUser });
    mocks.apiPost.mockImplementation(async (url: string) => {
      mocks.order.push(url);
      return { success: true };
    });

    await useAuthStore.getState().logout();

    expect(mocks.releasePushSubscription).toHaveBeenCalledTimes(1);
    expect(mocks.order).toEqual(['release-push', '/api/auth/logout']);
    expect(useAuthStore.getState()).toMatchObject({
      authenticated: false,
      user: null,
    });
  });
});

describe('auth store deployment mode', () => {
  test('reads it from /api/auth/status, multi_user when absent', async () => {
    mocks.apiGet.mockResolvedValueOnce({
      initialized: true,
      deploymentMode: 'single_user_host',
      deploymentModeSource: 'env',
    });
    await useAuthStore.getState().checkStatus();
    expect(useAuthStore.getState()).toMatchObject({
      deploymentMode: 'single_user_host',
      deploymentModeSource: 'env',
    });

    mocks.apiGet.mockResolvedValueOnce({ initialized: true });
    await useAuthStore.getState().checkStatus();
    expect(useAuthStore.getState()).toMatchObject({
      deploymentMode: 'multi_user',
      deploymentModeSource: null,
    });
  });

  test('reads it from /api/auth/me', async () => {
    mocks.apiGet.mockResolvedValueOnce({
      user: registeredUser,
      deploymentMode: 'single_user_host',
    });
    await useAuthStore.getState().checkAuth();
    expect(useAuthStore.getState()).toMatchObject({
      authenticated: true,
      deploymentMode: 'single_user_host',
    });
  });

  test('setup sends the chosen mode and applies it', async () => {
    await useAuthStore
      .getState()
      .setupAdmin('admin', 'password-123', 'single_user_host');
    expect(mocks.apiPost).toHaveBeenCalledWith('/api/auth/setup', {
      username: 'admin',
      password: 'password-123',
      deployment_mode: 'single_user_host',
    });
    expect(useAuthStore.getState().deploymentMode).toBe('single_user_host');
  });
});
