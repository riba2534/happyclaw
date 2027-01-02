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

const snapshots = await import('../utils/messageSnapshotCache');
const { useChatStore } = await import('./chat');
const { useGroupsStore } = await import('./groups');
const { resetUserScopedStores } = await import('./user-scope');
const initialState = useChatStore.getState();

const JID = 'web:sessions';
const session = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  prompt: '',
  status: 'idle' as const,
  kind: 'conversation' as const,
  created_at: '2026-01-01T00:00:00.000Z',
  ...over,
});

const reply = (id: string, agentId: string) => ({
  id,
  chat_jid: `${JID}#agent:${agentId}`,
  sender: 'happyclaw-agent',
  sender_name: 'HappyClaw',
  content: '完成了。',
  timestamp: '2026-01-01T00:01:00.000Z',
  is_from_me: true,
  source_kind: 'sdk_final' as const,
});

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(
    {
      ...initialState,
      groups: {
        [JID]: {
          name: '会话测试',
          folder: 'sessions',
          added_at: '2026-01-01T00:00:00.000Z',
          interaction_mode: 'assistant',
        },
      },
      agents: { [JID]: [session('s1'), session('s2')] },
      agentMessages: { s1: [], s2: [] },
    },
    true,
  );
});

describe('pinning a session', () => {
  it('asks the server for this user, and keeps the time it pinned it at', async () => {
    apiPatchMock.mockResolvedValueOnce({
      success: true,
      pinned_at: '2026-02-01T00:00:00.000Z',
    });
    expect(await useChatStore.getState().pinSession(JID, 's2', true)).toBe(
      true,
    );
    expect(apiPatchMock).toHaveBeenCalledWith(
      '/api/groups/web%3Asessions/sessions/s2',
      { pinned: true },
    );
    const pinned = useChatStore.getState().agents[JID];
    expect(pinned.find((s) => s.id === 's2')?.pinned_at).toBe(
      '2026-02-01T00:00:00.000Z',
    );
    expect(pinned.find((s) => s.id === 's1')?.pinned_at).toBeUndefined();

    apiPatchMock.mockResolvedValueOnce({ success: true, pinned_at: null });
    await useChatStore.getState().pinSession(JID, 's2', false);
    expect(apiPatchMock).toHaveBeenLastCalledWith(
      '/api/groups/web%3Asessions/sessions/s2',
      { pinned: false },
    );
    expect(
      useChatStore.getState().agents[JID].find((s) => s.id === 's2')?.pinned_at,
    ).toBeNull();
  });

  it('leaves the list as it was when the server refuses', async () => {
    apiPatchMock.mockRejectedValueOnce({ status: 403, message: 'denied' });
    expect(await useChatStore.getState().pinSession(JID, 's1', true)).toBe(
      false,
    );
    expect(
      useChatStore.getState().agents[JID].find((s) => s.id === 's1')?.pinned_at,
    ).toBeUndefined();
  });
});

describe('deleting a session', () => {
  it('hands back the bindings a refused delete lists, keeping the session', async () => {
    apiDeleteMock.mockRejectedValueOnce({
      status: 409,
      body: {
        code: 'session_has_bindings',
        linked_im_groups: [{ jid: 'feishu:oc_1', name: '研发群' }],
        thread_bindings: [],
        automations: [],
      },
    });
    const result = await useChatStore.getState().deleteAgentAction(JID, 's1');
    expect(result).toEqual({
      bindings: {
        linkedImGroups: [{ jid: 'feishu:oc_1', name: '研发群' }],
        threadBindings: [],
        automations: [],
      },
    });
    expect(useChatStore.getState().agents[JID].map((s) => s.id)).toEqual([
      's1',
      's2',
    ]);
  });

  it('confirmed with a rebind target: deletes, closes it and reloads the list', async () => {
    useChatStore.setState({ activeAgentTab: { [JID]: 's1' } });
    apiDeleteMock.mockResolvedValueOnce({ success: true });
    const result = await useChatStore
      .getState()
      .deleteAgentAction(JID, 's1', { confirmBindings: true, rebindTo: 's2' });
    expect(result).toBe(true);
    expect(apiDeleteMock).toHaveBeenCalledWith(
      '/api/groups/web%3Asessions/sessions/s1?confirm_bindings=true&rebind_to=s2',
    );
    const state = useChatStore.getState();
    expect(state.activeAgentTab[JID]).toBeUndefined();
    expect(state.agentMessages.s1).toBeUndefined();
    expect(apiGetMock).toHaveBeenCalledWith(
      '/api/groups/web%3Asessions/agents',
    );
  });
});

describe('a workspace whose sessions the server has not listed', () => {
  const OTHER = 'web:other';
  const status = (id: string, resultSummary?: string) =>
    useChatStore
      .getState()
      .handleAgentStatus(
        OTHER,
        id,
        'running',
        id,
        '',
        resultSummary,
        'conversation',
      );

  it('keeps no list made up from status updates, so the first load still asks the server', async () => {
    status('s9');
    status('s8', '__removed__');
    expect(useChatStore.getState().agents[OTHER]).toBeUndefined();

    apiGetMock.mockResolvedValueOnce({
      agents: [session('s7'), session('s8'), session('s9')],
    });
    await useChatStore.getState().loadAgents(OTHER);
    expect(apiGetMock).toHaveBeenCalledWith('/api/groups/web%3Aother/agents');
    expect(useChatStore.getState().agents[OTHER].map((s) => s.id)).toEqual([
      's7',
      's8',
      's9',
    ]);
    // Listed, it follows the updates.
    status('s9');
    expect(
      useChatStore.getState().agents[OTHER].find((s) => s.id === 's9')?.status,
    ).toBe('running');
    status('s8', '__removed__');
    expect(useChatStore.getState().agents[OTHER].map((s) => s.id)).toEqual([
      's7',
      's9',
    ]);
  });

  it('keeps a title being generated across a reload until the title is written', async () => {
    apiGetMock.mockResolvedValueOnce({ agents: [session('s7')] });
    await useChatStore.getState().loadAgents(OTHER);
    useChatStore
      .getState()
      .handleAgentStatus(
        OTHER,
        's7',
        'running',
        session('s7').name,
        '',
        undefined,
        'conversation',
        true,
      );

    apiGetMock.mockResolvedValueOnce({ agents: [session('s7')] });
    await useChatStore.getState().loadAgents(OTHER, { force: true });
    expect(useChatStore.getState().agents[OTHER][0].title_generating).toBe(
      true,
    );

    apiGetMock.mockResolvedValueOnce({
      agents: [session('s7', { name: '整理周报' })],
    });
    await useChatStore.getState().loadAgents(OTHER, { force: true });
    expect(
      useChatStore.getState().agents[OTHER][0].title_generating,
    ).toBeUndefined();
  });

  it('keeps no list made up from a session created, renamed or pinned there', async () => {
    apiPostMock.mockResolvedValueOnce({ session: session('s9') });
    apiPatchMock.mockResolvedValue({ success: true, pinned_at: null });
    expect(
      (await useChatStore.getState().createConversation(OTHER, ''))?.id,
    ).toBe('s9');
    await useChatStore.getState().renameConversation(OTHER, 's9', '新名字');
    await useChatStore.getState().pinSession(OTHER, 's9', true);
    expect(useChatStore.getState().agents[OTHER]).toBeUndefined();

    // A listed workspace takes the new session in.
    apiPostMock.mockResolvedValueOnce({ session: session('s3') });
    await useChatStore.getState().createConversation(JID, '');
    expect(useChatStore.getState().agents[JID].map((s) => s.id)).toEqual([
      's1',
      's2',
      's3',
    ]);
  });
});

describe('a /sw task announced while the page is open', () => {
  it('keeps the session that started it, whose transcript streams it', () => {
    const origin = `${JID}#agent:s1`;
    useChatStore
      .getState()
      .handleAgentStatus(
        JID,
        'task',
        'idle',
        '⚡ 并行任务',
        '',
        undefined,
        'spawn',
        undefined,
        undefined,
        origin,
      );
    useChatStore
      .getState()
      .handleAgentStatus(JID, 'task', 'running', '⚡ 并行任务', '');
    expect(
      useChatStore.getState().agents[JID].find((a) => a.id === 'task'),
    ).toMatchObject({
      kind: 'spawn',
      status: 'running',
      spawned_from_jid: origin,
    });
  });
});

describe('every conversation is a session', () => {
  it('ignores a message or stream event that names no session', () => {
    const before = useChatStore.getState();
    useChatStore
      .getState()
      .handleWsNewMessage(JID, { ...reply('m1', 's1'), chat_jid: JID });
    useChatStore
      .getState()
      .handleStreamEvent(JID, { eventType: 'text_delta', text: 'x' });
    const after = useChatStore.getState();
    expect(after.agentMessages).toBe(before.agentMessages);
    expect(after.agentStreaming).toBe(before.agentStreaming);
  });

  it('counts a finished reply of a session not in view as unread, and notifies', () => {
    useChatStore.setState({
      currentGroup: JID,
      activeAgentTab: { [JID]: 's1' },
    });
    useChatStore.getState().handleWsNewMessage(JID, reply('m1', 's2'), 's2');
    expect(useChatStore.getState().unreadReplies[JID]).toBe(1);
    // The server does not push it: the page notification stays.
    expect(notifyMock).toHaveBeenCalledWith('会话测试', '完成了。', {
      pushCovered: false,
    });

    // The same frame again counts nothing; a reply in view counts nothing.
    useChatStore.getState().handleWsNewMessage(JID, reply('m1', 's2'), 's2');
    useChatStore.getState().handleWsNewMessage(JID, reply('m2', 's1'), 's1');
    expect(useChatStore.getState().unreadReplies[JID]).toBe(1);
  });

  it('a reply the server pushes leaves the notification to the push', () => {
    useChatStore.setState({
      currentGroup: JID,
      activeAgentTab: { [JID]: 's1' },
    });
    useChatStore
      .getState()
      .handleWsNewMessage(JID, { ...reply('m3', 's2'), web_push: true }, 's2');
    expect(notifyMock).toHaveBeenLastCalledWith('会话测试', '完成了。', {
      pushCovered: true,
    });
  });

  it('shows a sent message at once, from the server answer', async () => {
    apiPostMock.mockResolvedValueOnce({
      success: true,
      messageId: 'sent-1',
      timestamp: '2026-01-01T00:02:00.000Z',
      ingestSequence: 7,
      disposition: 'queued',
    });
    expect(
      await useChatStore.getState().sendAgentMessage(JID, 's1', '你好'),
    ).toBe(true);
    expect(apiPostMock.mock.calls[0][1]).toMatchObject({
      chatJid: JID,
      agentId: 's1',
      content: '你好',
    });
    const [sent] = useChatStore.getState().agentMessages.s1;
    expect(sent).toMatchObject({
      id: 'sent-1',
      chat_jid: `${JID}#agent:s1`,
      sender: 'u1',
      content: '你好',
      delivery_status: 'queued',
    });
    // Only rows read over REST move the catch-up cursor.
    expect(sent.ingest_sequence).toBeUndefined();
    expect(useChatStore.getState().agentWaiting.s1).toBe(true);
  });
});

describe('a held reply replaced while its frame was lost', () => {
  // The server moves a reply it replaces in place behind every sequence the
  // page has read, so the catch-up after a reconnect or a return to the tab
  // (`afterSequence`) brings the new text under the same id.
  const held = {
    ...reply('held', 's1'),
    content: '开始跑 CI。\n\n> ⏳ 1 个后台任务运行中，完成后将继续汇总',
    ingest_sequence: 11,
  };
  const followUp = {
    id: 'follow-up',
    chat_jid: `${JID}#agent:s1`,
    sender: 'u1',
    sender_name: '主人',
    content: '进度？',
    timestamp: '2026-01-01T00:02:00.000Z',
    is_from_me: false,
    ingest_sequence: 12,
  };
  const summary = {
    ...held,
    content: 'CI 通过：12/12。',
    timestamp: '2026-01-01T00:05:00.000Z',
    ingest_sequence: 13,
  };
  const shown = () =>
    useChatStore
      .getState()
      .agentMessages.s1?.map((message) => [message.id, message.content]);

  it('the catch-up read replaces the same bubble, in time order', async () => {
    useChatStore.setState({ agentMessages: { s1: [held, followUp] } });
    apiGetMock.mockResolvedValueOnce({ messages: [summary] });
    await useChatStore.getState().refreshAgentMessages(JID, 's1');
    expect(apiGetMock.mock.calls[0][0]).toContain('afterSequence=12');
    expect(shown()).toEqual([
      ['follow-up', '进度？'],
      ['held', 'CI 通过：12/12。'],
    ]);

    // Read again (a replayed write moved it once more): still one bubble.
    apiGetMock.mockResolvedValueOnce({
      messages: [{ ...summary, ingest_sequence: 14 }],
    });
    await useChatStore.getState().refreshAgentMessages(JID, 's1');
    expect(apiGetMock.mock.calls[1][0]).toContain('afterSequence=13');
    expect(shown()).toEqual([
      ['follow-up', '进度？'],
      ['held', 'CI 通过：12/12。'],
    ]);
  });

  it('a page that got the frame reads the moved row once more as the same bubble', async () => {
    useChatStore.setState({ agentMessages: { s1: [held, followUp] } });
    useChatStore.getState().handleWsNewMessage(JID, summary, 's1');
    expect(shown()).toEqual([
      ['follow-up', '进度？'],
      ['held', 'CI 通过：12/12。'],
    ]);
    // The frame's row keeps the sequence the page knew it by.
    apiGetMock.mockResolvedValueOnce({ messages: [summary] });
    await useChatStore.getState().refreshAgentMessages(JID, 's1');
    expect(apiGetMock.mock.calls[0][0]).toContain('afterSequence=12');
    expect(
      useChatStore.getState().agentMessages.s1?.find((m) => m.id === 'held')
        ?.ingest_sequence,
    ).toBe(13);
    expect(shown()).toEqual([
      ['follow-up', '进度？'],
      ['held', 'CI 通过：12/12。'],
    ]);
  });
});

/** The next GET answers when the test says so. */
function deferGet() {
  let answer!: (value: unknown) => void;
  apiGetMock.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  return (value: unknown) => answer(value);
}

describe('Feishu card updates in a session', () => {
  const cardRow = (revision: number, id = 'card-1', agentId = 's1') => ({
    ...reply(id, agentId),
    content: '分析任务',
    ingest_sequence: 3,
    source_kind: 'sdk_send_message' as const,
    attachments: JSON.stringify([
      {
        type: 'feishu_card',
        messageId: `om_${id}`,
        revision,
        title: '分析任务',
        blocks: [
          { type: 'button', label: `状态 ${revision}`, disabled: revision > 1 },
        ],
      },
    ]),
  });

  it('updates one message without duplicate notifications or crossing sessions', () => {
    const chat = useChatStore.getState();
    chat.handleWsNewMessage(JID, cardRow(1), 's1');
    const notificationCount = notifyMock.mock.calls.length;
    chat.handleWsNewMessage(JID, cardRow(2), 's1');
    chat.handleWsNewMessage(JID, cardRow(2), 's1');
    chat.handleWsNewMessage(JID, cardRow(1), 's1');
    chat.handleWsNewMessage(JID, cardRow(1, 'card-2', 's2'), 's2');
    expect(useChatStore.getState().agentMessages.s1).toHaveLength(1);
    expect(useChatStore.getState().agentMessages.s1?.[0]).toMatchObject({
      attachments: cardRow(2).attachments,
      timestamp: cardRow(1).timestamp,
    });
    expect(
      useChatStore.getState().agentMessages.s2?.map((row) => row.id),
    ).toEqual(['card-2']);
    expect(notifyMock).toHaveBeenCalledTimes(notificationCount + 1);
  });

  it('retains a newer WebSocket update when an older history read finishes', async () => {
    const finish = deferGet();
    const loading = useChatStore.getState().loadAgentMessages(JID, 's1');
    useChatStore.getState().handleWsNewMessage(JID, cardRow(3), 's1');
    finish({ messages: [cardRow(1)], hasMore: false });
    await loading;
    expect(useChatStore.getState().agentMessages.s1?.[0].attachments).toBe(
      cardRow(3).attachments,
    );
    expect(useChatStore.getState().agentMessages.s1).toHaveLength(1);
  });

  it('reconciles an old card by id on reconnect and keeps the arrival cursor', async () => {
    const tail = {
      ...reply('recent', 's1'),
      ingest_sequence: 90,
      timestamp: '2026-01-02T00:00:00.000Z',
    };
    useChatStore.setState({ agentMessages: { s1: [cardRow(1), tail] } });
    apiGetMock.mockImplementation(async (url) => {
      const params = new URL(url!, 'https://example.org').searchParams;
      return params.has('messageId')
        ? { messages: [cardRow(4)] }
        : { messages: [], hasMoreAfter: false };
    });
    await useChatStore.getState().refreshAgentMessages(JID, 's1');
    const urls = apiGetMock.mock.calls.map(
      ([url]) => new URL(url!, 'https://example.org').searchParams,
    );
    expect(urls[0].getAll('messageId')).toEqual(['card-1']);
    expect(urls[1].get('afterSequence')).toBe('90');
    expect(useChatStore.getState().agentMessages.s1).toEqual([
      cardRow(4),
      tail,
    ]);
  });

  it('batches old cards into requests of at most 50 ids', async () => {
    useChatStore.setState({
      agentMessages: {
        s1: Array.from({ length: 51 }, (_, index) =>
          cardRow(1, `card-${index}`),
        ),
      },
    });
    apiGetMock.mockResolvedValue({ messages: [], hasMoreAfter: false });
    await useChatStore.getState().refreshAgentMessages(JID, 's1');
    const ids = apiGetMock.mock.calls.map(([url]) =>
      new URL(url!, 'https://example.org').searchParams.getAll('messageId'),
    );
    expect(ids.map((batch) => batch.length)).toEqual([50, 1, 0]);
  });

  it('still receives new text when card reconciliation fails', async () => {
    useChatStore.setState({ agentMessages: { s1: [cardRow(1)] } });
    apiGetMock.mockRejectedValueOnce(new Error('temporary unavailable'));
    apiGetMock.mockResolvedValueOnce({
      messages: [reply('new-text', 's1')],
      hasMoreAfter: false,
    });
    await useChatStore.getState().refreshAgentMessages(JID, 's1');
    expect(
      useChatStore.getState().agentMessages.s1?.map((row) => row.id),
    ).toContain('new-text');
  });
});

describe('session message catch-up', () => {
  const row = (sequence: number) => ({
    ...reply(`m${sequence}`, 's1'),
    timestamp: new Date(sequence * 1000).toISOString(),
    ingest_sequence: sequence,
  });
  const rows = (start: number, count: number) =>
    Array.from({ length: count }, (_, index) => row(start + index));
  const refresh = () => useChatStore.getState().refreshAgentMessages(JID, 's1');
  const cursors = () =>
    apiGetMock.mock.calls.map(([url]) =>
      new URL(url!, 'https://example.org').searchParams.get('afterSequence'),
    );

  beforeEach(() => {
    useChatStore.setState({ agentMessages: { s1: [row(1)] } });
  });

  it.each([false, undefined])(
    'stops after a full page with hasMoreAfter=%s',
    async (flag) => {
      apiGetMock.mockResolvedValueOnce({
        messages: rows(2, 50),
        ...(flag === undefined ? {} : { hasMoreAfter: flag }),
      });
      await refresh();
      expect(cursors()).toEqual(['1']);
      expect(useChatStore.getState().agentMessages.s1).toEqual(rows(1, 51));
    },
  );

  it('fills three pages without jumping to a concurrent live row', async () => {
    const answer = deferGet();
    apiGetMock
      .mockResolvedValueOnce({ messages: rows(52, 50), hasMoreAfter: true })
      .mockResolvedValueOnce({ messages: [row(102)], hasMoreAfter: false });
    const pending = refresh();
    useChatStore.setState({ agentMessages: { s1: [row(1), row(102)] } });
    answer({ messages: rows(2, 50), hasMoreAfter: true });
    await pending;
    expect(cursors()).toEqual(['1', '51', '101']);
    expect(useChatStore.getState().agentMessages.s1).toEqual(rows(1, 102));
  });

  it('upgrades a timestamp cursor to the returned sequence', async () => {
    const old = reply('old', 's1');
    useChatStore.setState({ agentMessages: { s1: [old] } });
    apiGetMock
      .mockResolvedValueOnce({ messages: [row(61)], hasMoreAfter: true })
      .mockResolvedValueOnce({ messages: [row(62)], hasMoreAfter: false });
    await refresh();
    expect(apiGetMock.mock.calls[0][0]).toContain(
      `after=${encodeURIComponent(old.timestamp)}`,
    );
    expect(cursors()).toEqual([null, '61']);
  });

  it('reloads the newest page once when four pages are insufficient', async () => {
    for (let start = 2; start <= 152; start += 50) {
      apiGetMock.mockResolvedValueOnce({
        messages: rows(start, 50),
        hasMoreAfter: true,
      });
    }
    apiGetMock.mockResolvedValueOnce({
      messages: rows(301, 50).reverse(),
      hasMore: true,
    });
    await refresh();
    expect(cursors()).toEqual(['1', '51', '101', '151', null]);
    expect(apiGetMock.mock.calls[4][0]).not.toMatch(/after|before/);
    expect(useChatStore.getState().agentMessages.s1).toEqual(rows(301, 50));
    expect(useChatStore.getState().agentHasMore.s1).toBe(true);
  });

  it.each([
    { reason: 'empty', messages: [] },
    { reason: 'repeated sequence', messages: [row(1)] },
    { reason: 'missing sequence', messages: [reply('missing', 's1')] },
  ])(
    'reloads immediately for a stalled page ($reason)',
    async ({ messages }) => {
      apiGetMock
        .mockResolvedValueOnce({ messages, hasMoreAfter: true })
        .mockResolvedValueOnce({ messages: [row(9)], hasMore: false });
      await refresh();
      expect(cursors()).toEqual(['1', null]);
      expect(useChatStore.getState().agentMessages.s1).toEqual([row(9)]);
    },
  );

  it('discards an in-flight page and blocks new reads during clearing', async () => {
    const answer = deferGet();
    const pending = refresh();
    useChatStore.setState({ clearing: { [JID]: true } });
    answer({ messages: [row(2)], hasMoreAfter: true });
    await pending;
    await refresh();
    expect(cursors()).toEqual(['1']);
    expect(useChatStore.getState().agentMessages.s1).toEqual([row(1)]);
    expect(snapshots.saveAgentMessageSnapshot).not.toHaveBeenCalled();
  });

  it('replays deletions during the second page read', async () => {
    apiGetMock
      .mockResolvedValueOnce({ messages: [row(2)], hasMoreAfter: true })
      .mockImplementationOnce(async () => {
        // Let readHistory register this request before the withdrawal arrives.
        await Promise.resolve();
        await useChatStore
          .getState()
          .handleMessageDeleted(row(3).chat_jid, 'm3');
        return { messages: [row(3), row(4)], hasMoreAfter: false };
      })
      .mockResolvedValueOnce({ agents: [session('s1')] });
    await refresh();
    expect(useChatStore.getState().agentMessages.s1).toEqual([
      row(1),
      row(2),
      row(4),
    ]);
  });

  it('does not restore a list evicted during fallback', async () => {
    apiGetMock.mockResolvedValueOnce({ messages: [], hasMoreAfter: true });
    apiGetMock.mockImplementationOnce(async () => {
      useChatStore.setState({ agentMessages: {} });
      return { messages: [row(9)], hasMore: true };
    });
    await refresh();
    expect(cursors()).toEqual(['1', null]);
    expect(useChatStore.getState().agentMessages.s1).toBeUndefined();
    expect(snapshots.saveAgentMessageSnapshot).not.toHaveBeenCalled();
  });

  it('drops an older page read before the list moved to the newest page', async () => {
    useChatStore.setState({ agentMessages: { s1: [row(100)] } });
    const answerOlder = deferGet();
    const older = useChatStore.getState().loadAgentMessages(JID, 's1', true);
    apiGetMock
      .mockResolvedValueOnce({ messages: [], hasMoreAfter: true })
      .mockResolvedValueOnce({ messages: [row(300)], hasMore: true });
    await refresh();
    answerOlder({ messages: [row(99)], hasMore: false });
    // Joined, it would hide the rows in between from paging for good.
    expect(await older).toBe(false);
    expect(useChatStore.getState().agentMessages.s1).toEqual([row(300)]);
    expect(useChatStore.getState().agentHasMore.s1).toBe(true);
  });

  it('ends a catch-up the list has moved past', async () => {
    const answer = deferGet();
    const slower = refresh();
    apiGetMock
      .mockResolvedValueOnce({ messages: [], hasMoreAfter: true })
      .mockResolvedValueOnce({ messages: [row(300)], hasMore: true });
    await refresh();
    answer({ messages: [row(2)], hasMoreAfter: true });
    await slower;
    expect(cursors()).toEqual(['1', '1', null]);
    expect(useChatStore.getState().agentMessages.s1).toEqual([row(300)]);
  });

  it('reads what was missed before a message sent ahead of the catch-up', async () => {
    apiPostMock.mockResolvedValueOnce({
      success: true,
      messageId: 'm4',
      timestamp: row(4).timestamp,
      ingestSequence: 4,
      disposition: 'queued',
    });
    await useChatStore.getState().sendAgentMessage(JID, 's1', '在吗');
    apiGetMock.mockResolvedValueOnce({
      messages: rows(2, 3),
      hasMoreAfter: false,
    });
    await refresh();
    expect(cursors()).toEqual(['1']);
    expect(useChatStore.getState().agentMessages.s1?.map((m) => m.id)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
    ]);
  });

  it('loads a session opened while its workspace is being cleared', async () => {
    // The clear can still fail, and the session stays open then.
    useChatStore.setState({ agentMessages: {}, clearing: { [JID]: true } });
    apiGetMock.mockResolvedValueOnce({ messages: [row(1)], hasMore: false });
    expect(await useChatStore.getState().loadAgentMessages(JID, 's1')).toBe(
      true,
    );
    expect(useChatStore.getState().agentMessages.s1).toEqual([row(1)]);
  });
});

describe('account changes', () => {
  it('detaches both workspace lists, including pending requests and their cleanup', async () => {
    const group = useChatStore.getState().groups[JID];
    const first = deferGet();
    const oldSidebar = useChatStore.getState().loadGroups();
    await Promise.resolve(); // takeGroupsPrewarm
    const other = deferGet();
    const oldGroups = useGroupsStore.getState().loadGroups();
    resetUserScopedStores();
    const second = deferGet();
    const nextSidebar = useChatStore.getState().loadGroups();
    await Promise.resolve();
    expect(apiGetMock).toHaveBeenCalledTimes(3);
    first({ groups: { [JID]: group }, workspace_root: 'private' });
    other({ groups: { [JID]: group } });
    await Promise.all([oldSidebar, oldGroups]);
    expect(useGroupsStore.getState().groups).toEqual({});
    expect(useChatStore.getState()).toMatchObject({
      groups: {},
      workspaceRoot: null,
      loading: true,
    });
    const duplicate = useChatStore.getState().loadGroups();
    second({ groups: { [JID]: { ...group, name: 'New' } } });
    await Promise.all([nextSidebar, duplicate]);
    expect(apiGetMock).toHaveBeenCalledTimes(3);
    expect(useChatStore.getState().groups[JID].name).toBe('New');
  });

  it('does not cache the old owner’s task list before or over a guest refresh', async () => {
    const owner = deferGet();
    const prior = useChatStore.getState().loadAgents(JID, { force: true });
    resetUserScopedStores();
    const guest = deferGet();
    const fresh = useChatStore.getState().loadAgents(JID);
    expect(apiGetMock).toHaveBeenCalledTimes(2);
    owner({ agents: [session('s1', { work_item_origin: 'delegated' })] });
    await prior;
    expect(useChatStore.getState().agents).toEqual({});
    guest({ agents: [session('s1')] });
    await fresh;
    expect(useChatStore.getState().agents[JID]).toEqual([session('s1')]);
  });

  it('ignores old session, workspace and message updates after switching users', async () => {
    const chat = useChatStore.getState();
    const group = chat.groups[JID];
    useChatStore.setState({ agentMessages: { s1: [] } });
    apiGetMock.mockResolvedValueOnce({ messages: [reply('old', 's1')] });
    const refresh = chat.refreshAgentMessages(JID, 's1');
    apiPostMock.mockResolvedValueOnce({ success: true, jid: 'web:old', group });
    const workspace = chat.createFlow('Private');
    apiPostMock.mockResolvedValueOnce({ session: session('old') });
    const created = chat.createConversation(JID, 'Private');
    apiPatchMock.mockResolvedValue({ success: true });
    const rename = chat.renameConversation(JID, 's1', 'Private');
    const change = chat.renameFlow(JID, 'Private');
    resetUserScopedStores();
    useChatStore.setState({
      groups: { [JID]: group },
      agents: { [JID]: [session('s1')] },
      agentMessages: { s1: [] },
    });
    const expected = useChatStore.getState();
    await expect(workspace).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.all([refresh, created, rename, change]);
    expect(useChatStore.getState()).toBe(expected);
    expect(snapshots.saveAgentMessageSnapshot).not.toHaveBeenCalled();
  });

  it('ignores old history and cached snapshots without losing new announcements', async () => {
    const owner = deferGet();
    const oldPage = useChatStore.getState().loadAgentMessages(JID, 's1');
    vi.mocked(snapshots.loadAgentMessageSnapshot).mockResolvedValueOnce({
      messages: [reply('old-cache', 's1')],
      hasMore: false,
    });
    const hydration = useChatStore.getState().hydrateAgentMessages(JID, 's1');
    resetUserScopedStores();
    const guest = deferGet();
    const newPage = useChatStore.getState().loadAgentMessages(JID, 's1');
    owner({ messages: [reply('old', 's1')], hasMore: false });
    await Promise.all([oldPage, hydration]);
    expect(useChatStore.getState().agentMessages).toEqual({});
    expect(snapshots.saveAgentMessageSnapshot).not.toHaveBeenCalled();
    useChatStore.getState().handleWsNewMessage(JID, reply('new', 's1'), 's1');
    guest({ messages: [], hasMore: false });
    await newPage;
    expect(useChatStore.getState().agentMessages.s1.map((m) => m.id)).toEqual([
      'new',
    ]);
  });
});

describe('a session whose history is not loaded', () => {
  const at = (minute: number) =>
    `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
  const row = (id: string, minute: number) => ({
    ...reply(id, 's3'),
    content: id,
    timestamp: at(minute),
  });
  /** GET …/messages answers newest first, as the server does. */
  const page = (rows: ReturnType<typeof row>[], hasMore = false) => ({
    messages: [...rows].reverse(),
    hasMore,
  });
  const ids = () =>
    useChatStore.getState().agentMessages.s3?.map((message) => message.id);

  beforeEach(() => {
    useChatStore.setState({
      agents: { [JID]: [session('s1'), session('s2'), session('s3')] },
      currentGroup: JID,
      activeAgentTab: { [JID]: 's1' },
    });
  });

  it('stays not loaded when a message arrives in the background, and opening it loads the whole history', async () => {
    useChatStore.getState().handleWsNewMessage(JID, row('m3', 3), 's3');
    const state = useChatStore.getState();
    expect(state.agentMessages.s3).toBeUndefined();
    expect(snapshots.saveAgentMessageSnapshot).not.toHaveBeenCalled();
    // Its row still shows the message, and it counts as unread.
    expect(
      state.agents[JID].find((s) => s.id === 's3')?.latest_message?.content,
    ).toBe('m3');
    expect(state.unreadReplies[JID]).toBe(1);

    apiGetMock.mockResolvedValueOnce(
      page([row('m1', 1), row('m2', 2), row('m3', 3)], true),
    );
    await useChatStore.getState().loadAgentMessages(JID, 's3');
    expect(ids()).toEqual(['m1', 'm2', 'm3']);
    expect(useChatStore.getState().agentHasMore.s3).toBe(true);
    expect(snapshots.saveAgentMessageSnapshot).toHaveBeenLastCalledWith(
      JID,
      's3',
      expect.arrayContaining([expect.objectContaining({ id: 'm1' })]),
      true,
    );
  });

  it('keeps what is announced while its history loads, once and in order', async () => {
    const answer = deferGet();
    const loading = useChatStore.getState().loadAgentMessages(JID, 's3');
    // m2 is in the page too; m4 came after the page was read.
    useChatStore.getState().handleWsNewMessage(JID, row('m4', 4), 's3');
    useChatStore.getState().handleWsNewMessage(JID, row('m2', 2), 's3');
    expect(useChatStore.getState().agentMessages.s3).toBeUndefined();
    answer(page([row('m1', 1), row('m2', 2), row('m3', 3)]));
    await loading;
    expect(ids()).toEqual(['m1', 'm2', 'm3', 'm4']);

    // That load is over: the next one starts from what the server says.
    apiGetMock.mockResolvedValueOnce(page([row('m1', 1)]));
    await useChatStore.getState().loadAgentMessages(JID, 's3');
    expect(ids()).toEqual(['m1']);
  });

  it('a send answered while its history loads joins it', async () => {
    const answer = deferGet();
    const loading = useChatStore.getState().loadAgentMessages(JID, 's3');
    apiPostMock.mockResolvedValueOnce({
      success: true,
      messageId: 'sent-3',
      timestamp: at(5),
      disposition: 'queued',
    });
    await useChatStore.getState().sendAgentMessage(JID, 's3', 'sent-3');
    expect(useChatStore.getState().agentMessages.s3).toBeUndefined();
    answer(page([row('m1', 1)]));
    await loading;
    expect(ids()).toEqual(['m1', 'sent-3']);
  });

  it('a message deleted while its history loads stays deleted', async () => {
    const answer = deferGet();
    const loading = useChatStore.getState().loadAgentMessages(JID, 's3');
    useChatStore.getState().handleWsNewMessage(JID, row('m4', 4), 's3');
    await useChatStore.getState().handleMessageDeleted(`${JID}#agent:s3`, 'm4');
    // The response was prepared before the deletion.
    answer(page([row('m1', 1), row('m4', 4)]));
    await loading;
    expect(ids()).toEqual(['m1']);
  });

  it('refreshing it loads its history instead of only the newest page, unless a load is under way', async () => {
    apiGetMock.mockResolvedValueOnce(page([row('m1', 1), row('m2', 2)], true));
    await useChatStore.getState().refreshAgentMessages(JID, 's4');
    expect(apiGetMock.mock.calls[0][0]).not.toMatch(/after/);
    expect(useChatStore.getState().agentMessages.s4).toHaveLength(2);
    expect(useChatStore.getState().agentHasMore.s4).toBe(true);

    const answer = deferGet();
    const loading = useChatStore.getState().loadAgentMessages(JID, 's3');
    await useChatStore.getState().refreshAgentMessages(JID, 's3');
    expect(apiGetMock).toHaveBeenCalledTimes(2);
    answer(page([row('m1', 1)]));
    await loading;
    expect(ids()).toEqual(['m1']);
  });

  it('a refresh that lands after its list was let go does not rebuild it', async () => {
    useChatStore.setState({ agentMessages: { s3: [row('m1', 1)] } });
    const answer = deferGet();
    const refreshing = useChatStore.getState().refreshAgentMessages(JID, 's3');
    useChatStore.setState({ agentMessages: {} });
    answer({ messages: [row('m2', 2)] });
    await refreshing;
    expect(useChatStore.getState().agentMessages.s3).toBeUndefined();
    expect(snapshots.saveAgentMessageSnapshot).not.toHaveBeenCalled();
  });

  it('a row announced during the load lands as the shown list last had it', async () => {
    // Shown from its snapshot while the page loads.
    useChatStore.setState({ agentMessages: { s3: [row('m1', 1)] } });
    const answer = deferGet();
    const loading = useChatStore.getState().loadAgentMessages(JID, 's3');
    const queued = {
      ...row('q1', 2),
      is_from_me: false,
      delivery_status: 'queued' as const,
    };
    useChatStore.getState().handleWsNewMessage(JID, queued, 's3');
    useChatStore.getState().handleFollowUpUpdate(`${JID}#agent:s3`, [], {
      id: 'q1',
      delivery_status: 'released',
      delivery_updated_at: at(3),
    });
    answer(page([row('m1', 1)]));
    await loading;
    expect(
      useChatStore.getState().agentMessages.s3?.find((m) => m.id === 'q1')
        ?.delivery_status,
    ).toBe('released');
  });
});

describe('session source updates', () => {
  const source = () =>
    useChatStore.getState().agents[JID].find((a) => a.id === 'worker')
      ?.source_kind;
  function update(sourceKind?: 'work_item' | null) {
    useChatStore
      .getState()
      .handleAgentStatus(
        JID,
        'worker',
        'idle',
        'Worker',
        '',
        undefined,
        'conversation',
        undefined,
        undefined,
        undefined,
        sourceKind,
      );
  }

  it('sets the source on arrival, preserves an omitted source and accepts explicit null', () => {
    update('work_item');
    expect(source()).toBe('work_item');
    update();
    expect(source()).toBe('work_item');
    update(null);
    expect(source()).toBeNull();
  });

  it('keeps a concurrent status source when a list lacks it and accepts later server values', async () => {
    const refresh = () =>
      useChatStore.getState().loadAgents(JID, { force: true });
    apiGetMock.mockResolvedValueOnce({ agents: [session('worker')] });
    const pending = refresh();
    update('work_item');
    await pending;
    expect(source()).toBe('work_item');
    for (const source_kind of ['manual', null]) {
      apiGetMock.mockResolvedValueOnce({
        agents: [session('worker', { source_kind })],
      });
      await refresh();
      expect(source()).toBe(source_kind);
    }
  });
});
