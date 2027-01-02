import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiGetMock, apiPostMock, apiPatchMock, apiDeleteMock, notifyMock } =
  vi.hoisted(() => ({
    apiGetMock: vi.fn(
      async (_url?: string): Promise<unknown> => ({
        agents: [],
      }),
    ),
    apiPostMock: vi.fn(),
    apiPatchMock: vi.fn(),
    apiDeleteMock: vi.fn(),
    notifyMock: vi.fn(),
  }));

vi.mock('../api/client', () => ({
  api: {
    get: apiGetMock,
    post: apiPostMock,
    patch: apiPatchMock,
    delete: apiDeleteMock,
  },
  computeUploadTimeoutMs: vi.fn(() => 120_000),
}));

vi.mock('../api/ws', () => ({
  wsManager: {
    send: vi.fn(() => true),
    on: vi.fn(() => vi.fn()),
    connect: vi.fn(),
    disconnect: vi.fn(),
    isConnected: vi.fn(() => true),
  },
}));

vi.mock('./files', () => ({
  useFileStore: { getState: () => ({ loadFiles: vi.fn() }) },
}));

vi.mock('./auth', () => ({
  useAuthStore: {
    getState: () => ({
      user: { id: 'u1', username: 'owner', display_name: '主人' },
    }),
  },
}));

vi.mock('../utils/toast', () => ({
  showToast: vi.fn(),
  notifyIfHidden: notifyMock,
  shouldEmitBackgroundTaskNotice: vi.fn(() => false),
  showNotificationPromptToast: vi.fn(),
}));

vi.mock('../utils/messageSnapshotCache', () => ({
  deleteAgentMessageSnapshot: vi.fn(async () => undefined),
  deleteGroupMessageSnapshots: vi.fn(async () => undefined),
  loadAgentMessageSnapshot: vi.fn(async () => null),
  saveAgentMessageSnapshot: vi.fn(async () => undefined),
}));

const { useChatStore } = await import('./chat');
const { useGroupsStore } = await import('./groups');
const { resetUserScopedStores } = await import('./user-scope');
const initialState = useChatStore.getState();

const JID = 'web:alpha';
const group = {
  name: 'Alpha',
  folder: 'alpha',
  added_at: '2026-01-01T00:00:00.000Z',
  interaction_mode: 'assistant' as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState({ ...initialState, groups: { [JID]: group } }, true);
  useGroupsStore.setState({ groups: { [JID]: group } } as never);
});

describe('work mode (工作方式)', () => {
  it('creates a workspace with the chosen mode, single by default', async () => {
    apiPostMock.mockResolvedValue({
      success: true,
      jid: 'web:new',
      group: { ...group, folder: 'new', work_mode: 'multi' },
    });
    await useChatStore
      .getState()
      .createFlow('新工作区', { work_mode: 'multi' });
    expect(apiPostMock).toHaveBeenLastCalledWith(
      '/api/groups',
      expect.objectContaining({ name: '新工作区', work_mode: 'multi' }),
      undefined,
    );
    expect(useChatStore.getState().groups['web:new'].work_mode).toBe('multi');

    await useChatStore.getState().createFlow('另一个');
    expect(apiPostMock).toHaveBeenLastCalledWith(
      '/api/groups',
      expect.objectContaining({ work_mode: 'single' }),
      undefined,
    );
  });

  it('preserves the server rejection for the current workspace creator', async () => {
    const error = { status: 400, message: '挂载目录不可用' };
    apiPostMock.mockRejectedValueOnce(error);
    await expect(useChatStore.getState().createFlow('新工作区')).rejects.toBe(
      error,
    );
    expect(useChatStore.getState().error).toBe(error.message);
  });

  it('PATCHes the workspace and keeps the mode the server echoes', async () => {
    apiPatchMock.mockResolvedValueOnce({ success: true, work_mode: 'multi' });
    await expect(
      useChatStore.getState().updateWorkMode(JID, 'multi'),
    ).resolves.toBe(true);
    expect(apiPatchMock).toHaveBeenCalledWith(
      `/api/groups/${encodeURIComponent(JID)}`,
      {
        work_mode: 'multi',
      },
    );
    expect(useChatStore.getState().groups[JID].work_mode).toBe('multi');
    expect(useGroupsStore.getState().groups[JID].work_mode).toBe('multi');
  });

  it('reports a failed save and leaves the mode as it was', async () => {
    apiPatchMock.mockRejectedValueOnce(new Error('forbidden'));
    await expect(
      useChatStore.getState().updateWorkMode(JID, 'multi'),
    ).resolves.toBe(false);
    expect(useChatStore.getState().groups[JID].work_mode).toBeUndefined();
  });
});

describe('workspace group memory approval', () => {
  it.each([true, false])(
    'saves %s and updates both group caches',
    async (required) => {
      const sibling = {
        ...group,
        folder: 'other',
        requireGroupMemoryApproval: !required,
      };
      useChatStore.setState({ groups: { [JID]: group, 'web:other': sibling } });
      useGroupsStore.setState({
        groups: { [JID]: group, 'web:other': sibling },
      });
      apiPatchMock.mockResolvedValueOnce({
        success: true,
        requireGroupMemoryApproval: required,
      });

      await expect(
        useChatStore.getState().updateGroupMemoryApproval(JID, required),
      ).resolves.toBe(true);
      expect(apiPatchMock).toHaveBeenCalledWith(
        `/api/groups/${encodeURIComponent(JID)}`,
        { requireGroupMemoryApproval: required },
      );
      expect(
        useChatStore.getState().groups[JID].requireGroupMemoryApproval,
      ).toBe(required);
      expect(
        useGroupsStore.getState().groups[JID].requireGroupMemoryApproval,
      ).toBe(required);
      expect(useChatStore.getState().groups['web:other']).toEqual(sibling);
      expect(useGroupsStore.getState().groups['web:other']).toEqual(sibling);
    },
  );

  it('uses the server value, including false', async () => {
    apiPatchMock.mockResolvedValueOnce({
      success: true,
      requireGroupMemoryApproval: false,
    });
    await useChatStore.getState().updateGroupMemoryApproval(JID, true);
    expect(useChatStore.getState().groups[JID].requireGroupMemoryApproval).toBe(
      false,
    );
    expect(
      useGroupsStore.getState().groups[JID].requireGroupMemoryApproval,
    ).toBe(false);
  });

  it('preserves the saved setting when the server rejects a change', async () => {
    const enabled = { ...group, requireGroupMemoryApproval: true };
    useChatStore.setState({ groups: { [JID]: enabled } });
    useGroupsStore.setState({ groups: { [JID]: enabled } });
    apiPatchMock.mockRejectedValueOnce(new Error('forbidden'));

    await expect(
      useChatStore.getState().updateGroupMemoryApproval(JID, false),
    ).resolves.toBe(false);
    expect(useChatStore.getState().error).toBe('forbidden');
    expect(useChatStore.getState().groups[JID].requireGroupMemoryApproval).toBe(
      true,
    );
    expect(
      useGroupsStore.getState().groups[JID].requireGroupMemoryApproval,
    ).toBe(true);
  });

  it.each([
    ['missing response', undefined],
    ['null response', null],
    ['missing setting', { success: true }],
    ['null setting', { success: true, requireGroupMemoryApproval: null }],
    ['string setting', { success: true, requireGroupMemoryApproval: 'false' }],
    ['number setting', { success: true, requireGroupMemoryApproval: 0 }],
    ['missing confirmation', { requireGroupMemoryApproval: false }],
    ['rejected save', { success: false, requireGroupMemoryApproval: false }],
    [
      'non-boolean confirmation',
      { success: 'true', requireGroupMemoryApproval: false },
    ],
  ])(
    'preserves both caches for a 2xx response with %s',
    async (_name, response) => {
      const enabled = { ...group, requireGroupMemoryApproval: true };
      useChatStore.setState({ groups: { [JID]: enabled } });
      useGroupsStore.setState({ groups: { [JID]: enabled } });
      const chatGroups = useChatStore.getState().groups;
      const groups = useGroupsStore.getState().groups;
      apiPatchMock.mockResolvedValueOnce(response);

      await expect(
        useChatStore.getState().updateGroupMemoryApproval(JID, false),
      ).resolves.toBe(false);
      expect(useChatStore.getState().error).toBe(
        '群聊记忆审批设置保存失败，服务端未确认，请重试',
      );
      expect(useChatStore.getState().groups).toBe(chatGroups);
      expect(useGroupsStore.getState().groups).toBe(groups);
    },
  );

  it('does not publish a response after the signed-in user changes', async () => {
    let resolveSave!: (result: unknown) => void;
    apiPatchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    const pending = useChatStore
      .getState()
      .updateGroupMemoryApproval(JID, true);
    resetUserScopedStores();
    useChatStore.setState({ groups: { [JID]: group } });
    useGroupsStore.setState({ groups: { [JID]: group } });
    resolveSave({ success: true, requireGroupMemoryApproval: true });

    await expect(pending).resolves.toBe(false);
    expect(
      useChatStore.getState().groups[JID].requireGroupMemoryApproval,
    ).toBeUndefined();
    expect(
      useGroupsStore.getState().groups[JID].requireGroupMemoryApproval,
    ).toBeUndefined();
  });
});
