import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

import { createRuntimeSourceHarness } from './helpers/runtime-source.js';
import { ActiveChannelOutboxScopeRegistry } from '../src/channel-outbox-runtime-scope.js';
import { resolveOutputChannelReplySource } from '../src/channel-reply-source.js';
import {
  ActiveChannelTurnRegistry,
  channelTurnScope,
} from '../src/channel-turn-registry.js';
import type { ChannelTurnContext } from '../src/types.js';
import { ActiveTurnOutputRegistry } from '../src/turn-output-coordinator.js';
import {
  executeFeishuCapability,
  type FeishuCapabilityRequest,
  isFeishuCapabilityMutation,
} from '../src/feishu-capability.js';

const root = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  return mkdtempSync(join(tmpdir(), 'hc-card-projection-'));
});
vi.mock('../src/config.js', async (original) => ({
  ...(await original<typeof import('../src/config.js')>()),
  ASSISTANT_NAME: 'HappyClaw',
  STORE_DIR: root,
  GROUPS_DIR: root + '/groups',
}));
const db = await import('../src/db.js');
const store = await import('../src/channel-reliability-store.js');
const { deliverFeishuCapabilityMutation } =
  await import('../src/feishu-capability-outbox.js');
const {
  feishuCardProjectionTarget,
  flushFeishuCardProjections,
  applyObservedFeishuCardUpdate,
} = await import('../src/feishu-card-projection.js');

beforeAll(() => {
  db.initDatabase();
});
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

function card(status: string) {
  return {
    schema: '2.0',
    header: { template: 'blue', title: { tag: 'plain_text', content: '日报' } },
    body: {
      elements: [
        { tag: 'markdown', content: status },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '确认' },
          disabled: status === '确认完成',
          behaviors: [{ type: 'callback', value: { nonce: 'private-action' } }],
        },
      ],
    },
  };
}

// Exercise the real host IPC branch and its proactive settlement callbacks
// without starting a server or connecting a Feishu account.
function session(
  agentId: string,
  kind: 'topic' | 'group' | 'p2p' = 'topic',
  maxReplies = 20,
) {
  const chatId = kind === 'topic' ? 'oc_shared' : 'oc_' + agentId;
  const rootId = kind === 'topic' ? 'om_root_' + agentId : undefined;
  const threadId = kind === 'topic' ? 'omt_' + agentId : undefined;
  const turnId = 'warm-' + agentId;
  const sourceJid =
    `feishu:${chatId}#account:bot` +
    (rootId ? `#root:${rootId}#thread:${threadId}` : '');
  const route = {
    provider: 'feishu',
    accountId: 'bot',
    chatId,
    sourceJid,
    threadId,
    rootId,
  };
  const jid = 'web:workspace#agent:' + agentId;
  const scope = channelTurnScope('folder', agentId);
  const msgId = 'om_card_' + agentId;
  const run = store.createChannelTurnRun({
    ...route,
    idempotencyKey: agentId,
    agentId,
    sessionId: 'sdk-' + agentId,
    correlationId: 'om_input_' + agentId,
  }).run;
  db.createAgent({
    id: agentId,
    chat_jid: 'web:workspace',
    group_folder: 'folder',
    kind: 'conversation',
    name: agentId,
    status: 'running',
    created_at: run.createdAt,
    prompt: '',
  });
  const activeChannelTurns = new ActiveChannelTurnRegistry();
  const activeChannelOutboxScopes = new ActiveChannelOutboxScopeRegistry();
  activeChannelOutboxScopes.bind(scope, {
    ...route,
    inputTurnId: turnId,
    turnRunId: run.id,
    owner: 'test',
  });
  activeChannelTurns.set(scope, {
    sourceJid,
    correlationId: turnId,
    context: {
      schemaVersion: 1,
      provider: 'feishu',
      channelAccountId: 'bot',
      sourceJid,
      bot: { appId: 'cli_bot' },
      chat: {
        id: chatId,
        type: kind === 'p2p' ? 'p2p' : 'group',
        isTopicStyle: kind === 'topic',
      },
      message: { id: run.correlationId!, rootId, threadId },
    },
  });
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: msgId } }));
  const patch = vi.fn(async () => ({ code: 0 }));
  const get = vi.fn(async () => ({
    code: 0,
    data: {
      items: [
        {
          message_id: msgId,
          chat_id: chatId,
          msg_type: 'interactive',
          sender: { id: 'cli_bot', sender_type: 'app' },
          thread_id: threadId,
          root_id: rootId,
        },
      ],
    },
  }));
  const list = vi.fn();
  const client = { im: { v1: { message: { reply, patch, get, list } } } };
  const broadcast = vi.fn();
  const writeTaskResult = vi.fn();
  const ack = new Map<string, boolean>();
  const activeTurnOutputs = new ActiveTurnOutputRegistry(maxReplies);
  const globals: Record<string, any> = {
    activeChannelTurns,
    activeChannelOutboxScopes,
    activeTurnOutputs,
    channelTurnScope,
    SAFE_REQUEST_ID_RE: /^[\w-]+$/,
    REPLY_LIMIT_REACHED_ERROR: 'reply-limit',
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    isLegacyTaskIpcType: () => false,
    isAutomationIpcType: () => false,
    writeTaskResult,
    isFeishuCapabilityMutation,
    deliverFeishuCapabilityMutation,
    feishuCardProjectionTarget,
    flushFeishuCardProjections,
    broadcastNewMessage: broadcast,
    imManager: {
      executeFeishuCapability: (
        _jid: string,
        context: ChannelTurnContext,
        request: FeishuCapabilityRequest,
      ) =>
        executeFeishuCapability(client as never, context, request, (update) =>
          applyObservedFeishuCardUpdate(route.accountId, update, broadcast),
        ),
    },
    process: { pid: 1 },
    interactionMode: 'proactive',
    resolveOutputChannelReplySource,
    lastProcessed: { id: turnId },
    initialAgentReplySourceImJid: sourceJid,
    admittedWarmAgentInputs: new Map(),
    agentAdmissionKey: scope,
    agentTurnOutputCoordinators: new Map(),
    agentPhysicalDeliveryAckByInput: ack,
    agentReplySentByInput: new Map(),
  };
  const harness = createRuntimeSourceHarness(globals);
  for (const name of [
    'processTaskIpc',
    'canDeliverTurnUtterance',
    'recordTurnUtterance',
  ])
    harness.install(name);
  for (const name of [
    'bindAgentTurnOutputCoordinator',
    'finalizeProactiveAgentOutputCoordinators',
  ])
    harness.install(name, 'processAgentConversation');
  const coordinator = globals.bindAgentTurnOutputCoordinator(turnId);
  async function send(status: string | null, messageId?: string) {
    await globals.processTaskIpc(
      {
        type: 'feishu_capability',
        operation:
          status === null
            ? 'get_history'
            : messageId
              ? 'edit_message'
              : 'send_card',
        requestId: 'request-' + writeTaskResult.mock.calls.length,
        inputTurnId: turnId,
        params:
          status === null
            ? {}
            : { card: card(status), ...(messageId ? { messageId } : {}) },
      },
      'folder',
      false,
      false,
      undefined,
      root,
      agentId,
    );
    return writeTaskResult.mock.calls.at(-1)![3];
  }
  return {
    jid,
    route,
    run,
    turnId,
    send,
    msgId,
    broadcast,
    reply,
    patch,
    get,
    list,
    ack,
    coordinator,
    finish: () =>
      globals.finalizeProactiveAgentOutputCoordinators({ inputTurnId: turnId }),
    rows: () => db.getMessagesPage(jid),
  };
}

test('one confirmed card settles a proactive turn, spending one reply and never entering model recovery', async () => {
  const s = session('only-card', 'topic', 1);
  expect(await s.send('处理中')).toMatchObject({
    success: true,
    data: { messageId: s.msgId },
  });
  expect(s.ack.get(s.turnId)).toBe(true);
  expect(s.coordinator.deliveredUtterances).toBe(1);
  expect(await s.send('额外回复')).toMatchObject({
    success: false,
    error: 'reply-limit',
  });
  s.finish();
  expect(s.reply).toHaveBeenCalledOnce();
  expect(s.broadcast).toHaveBeenCalledOnce();
  const [row] = s.rows();
  expect(row).toMatchObject({
    chat_jid: s.jid,
    turn_id: s.turnId,
    session_id: s.run.sessionId,
    source_jid: s.route.sourceJid,
    is_from_me: true,
    source_kind: 'sdk_send_message',
    content: expect.stringContaining('处理中'),
  });
  expect(JSON.parse(row.attachments!)[0]).toMatchObject({
    messageId: s.msgId,
    revision: 1,
  });
  expect(s.broadcast).toHaveBeenCalledWith(s.jid, row);
  expect(JSON.stringify(row)).not.toMatch(/private-action|behaviors|nonce/);
  expect(db.getConversationHistoryMessagesPage(s.jid, new Set())).toEqual([]);
  expect(db.getMessagesSince(s.jid, { timestamp: '', id: '' })).toEqual([]);
  expect(db.getMessagesPage(s.route.sourceJid)).toEqual([]);
});

test('three PATCHes update one row; replay cannot roll back the latest card or move its sequence', async () => {
  const s = session('edits');
  await s.send('处理中');
  const [initial] = s.rows();
  db.storeMessageDirect(
    'later',
    s.jid,
    'user',
    'User',
    '另一条消息',
    new Date().toISOString(),
    false,
  );
  for (const status of ['处理完成', '等待确认', '确认完成']) {
    expect(await s.send(status, s.msgId)).toMatchObject({ success: true });
  }
  expect(s.coordinator.deliveredUtterances).toBe(1);
  await s.send('处理中');
  await s.send('等待确认', s.msgId);
  expect(s.reply).toHaveBeenCalledOnce();
  expect(s.patch).toHaveBeenCalledTimes(3);
  expect(s.broadcast).toHaveBeenCalledTimes(4);
  expect(s.rows()).toHaveLength(2);
  const latest = s.rows()[1];
  expect(latest).toMatchObject({
    id: initial.id,
    timestamp: initial.timestamp,
    ingest_sequence: initial.ingest_sequence,
    turn_id: initial.turn_id,
    content: expect.stringContaining('确认完成'),
  });
  expect(JSON.parse(latest.attachments!)[0]).toMatchObject({
    revision: 4,
    blocks: [{}, { disabled: true }],
  });
  expect(s.broadcast).toHaveBeenLastCalledWith(s.jid, latest);
  // A second Outbox row with a different body but the same provider ACK
  // cannot overwrite an already-edited message.
  await s.send('另一份首次内容');
  expect(s.reply).toHaveBeenCalledTimes(2);
  expect(s.rows()).toHaveLength(2);
  db.closeDatabase();
  db.initDatabase();
  flushFeishuCardProjections(s.broadcast);
  expect(s.rows()[1]).toEqual(latest);
  expect(s.broadcast).toHaveBeenCalledTimes(4);
});

test('13 cards in six sibling topics, a normal group and a private conversation stay isolated', async () => {
  const topics = Array.from({ length: 6 }, (_, i) => session('topic-' + i));
  for (let i = 0; i < 13; i++) {
    const s = topics[i % topics.length];
    const id = i < topics.length ? s.msgId : s.msgId + '_' + i;
    s.reply.mockResolvedValueOnce({ code: 0, data: { message_id: id } });
    expect(await s.send(s.turnId + '/' + i)).toMatchObject({
      success: true,
      data: { messageId: id },
    });
  }
  db.closeDatabase();
  db.initDatabase();
  expect(topics.map((s) => s.rows().length)).toEqual([3, 2, 2, 2, 2, 2]);
  for (const s of topics) {
    expect(s.broadcast).toHaveBeenCalledTimes(s.rows().length);
    for (const row of s.rows()) {
      expect(row.content).toContain(s.turnId + '/');
      expect(row.source_jid).toBe(s.route.sourceJid);
      expect(s.broadcast).toHaveBeenCalledWith(s.jid, row);
    }
  }
  for (const s of [session('group', 'group'), session('dm', 'p2p')]) {
    await s.send(s.turnId);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0].content).toContain(s.turnId);
    expect(s.broadcast.mock.calls[0][0]).toBe(s.jid);
  }
  const [one, two] = topics;
  expect(await two.send('不应执行', one.msgId)).toMatchObject({
    success: false,
  });
  expect(two.get).not.toHaveBeenCalled();
  expect(two.patch).not.toHaveBeenCalled();
  expect(one.rows()[0].content).not.toContain('不应执行');
});

test('SQLite failure after ACK is recovered on restart without another provider call', async () => {
  const s = session('failure');
  const sql = new Database(path.join(root, 'messages.db'));
  sql.exec(`CREATE TRIGGER block_card BEFORE INSERT ON messages WHEN new.id LIKE 'feishu-card:%'
    BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  try {
    expect(await s.send('等待恢复')).toMatchObject({ success: true });
    expect(s.ack.get(s.turnId)).toBe(true);
    expect(s.rows()).toEqual([]);
    expect(db.pendingFeishuCardProjections()).toHaveLength(1);
    expect(await s.send('已在飞书完成', s.msgId)).toMatchObject({
      success: true,
    });
    expect(db.pendingFeishuCardProjections()).toHaveLength(2);
    expect(s.broadcast).not.toHaveBeenCalled();
  } finally {
    sql.exec('DROP TRIGGER block_card');
    sql.close();
  }
  db.closeDatabase();
  db.initDatabase();
  flushFeishuCardProjections(s.broadcast);
  flushFeishuCardProjections(s.broadcast);
  await s.send('等待恢复');
  expect(s.rows()).toHaveLength(1);
  expect(db.pendingFeishuCardProjections()).toEqual([]);
  expect(s.reply).toHaveBeenCalledOnce();
  expect(s.patch).toHaveBeenCalledOnce();
  expect(s.rows()[0].content).toContain('已在飞书完成');
  expect(s.broadcast).toHaveBeenCalledTimes(2);
});

test.each(['send', 'patch', 'missing-time'])(
  'history uses the Feishu clock even when an external edit precedes the local %s ACK',
  async (mode) => {
    const s = session('clock-' + mode);
    // The host clock is ahead of all provider versions. The edit must survive
    // restart without making a stale pre-PATCH snapshot eligible.
    const created = 1_700_000_000_000;
    const current = created + 1000;
    const receipt = {
      code: 0,
      data: {
        message_id: s.msgId,
        create_time:
          mode === 'missing-time' ? undefined : String(created / 1000),
        update_time: mode === 'send' ? String(current) : undefined,
      },
    };
    s.reply.mockResolvedValueOnce(receipt);
    expect(await s.send('初始')).not.toHaveProperty('cardWatermarkMs');
    expect(JSON.parse(s.rows()[0].attachments!)[0].providerWatermarkMs).toBe(
      mode === 'send' ? current : mode === 'patch' ? created : 0,
    );
    const item = {
      message_id: s.msgId,
      chat_id: s.route.chatId,
      thread_id: s.route.threadId,
      root_id: s.route.rootId,
      msg_type: 'interactive',
      sender: { sender_type: 'app', id: 'cli_bot' },
      updated: true,
      update_time: String(current),
      body: { content: JSON.stringify(card('旧状态')) },
    };
    if (mode === 'patch') {
      s.get.mockResolvedValueOnce({ code: 0, data: { items: [item] } });
      await s.send('本地已更新', s.msgId);
    }
    const before = s.rows()[0];
    db.closeDatabase();
    db.initDatabase();
    const observe = async (update: typeof item) => {
      s.list.mockResolvedValueOnce({ code: 0, data: { items: [update] } });
      expect(await s.send(null)).toMatchObject({ success: true });
    };
    if (mode !== 'missing-time') {
      await observe(item);
      expect(s.rows()[0]).toEqual(before);
    }
    const latest = {
      ...item,
      update_time: String(current + 3),
      body: { content: JSON.stringify(card('外部已更新')) },
    };
    if (mode === 'patch') {
      // A page in flight can show an edit between the ownership GET and
      // our PATCH. Without a version on the ACK, verify the current card.
      const stalePage = { ...item, update_time: String(current + 1) };
      s.get.mockRejectedValueOnce(new Error('read unavailable'));
      await observe(stalePage);
      expect(s.rows()).toEqual([before]);
      s.get.mockResolvedValueOnce({ code: 0, data: { items: [latest] } });
      await observe(stalePage);
    } else {
      await observe(latest);
    }
    const [updated] = s.rows();
    expect(updated).toMatchObject({
      id: before.id,
      timestamp: before.timestamp,
      content: expect.stringContaining('外部已更新'),
    });
    await observe(item);
    expect(s.rows()).toEqual([updated]);
    expect(s.reply).toHaveBeenCalledOnce();
    expect(s.get).toHaveBeenCalledTimes(mode === 'patch' ? 3 : 0);
    expect(s.patch).toHaveBeenCalledTimes(mode === 'patch' ? 1 : 0);
    expect(s.broadcast).toHaveBeenCalledTimes(mode === 'patch' ? 3 : 2);
  },
);

test('a slow version check cannot overwrite another local PATCH', async () => {
  const s = session('version-race');
  await s.send('初始');
  await s.send('第一次更新', s.msgId);
  const candidate = {
    message_id: s.msgId,
    chat_id: s.route.chatId,
    thread_id: s.route.threadId,
    root_id: s.route.rootId,
    msg_type: 'interactive',
    updated: true,
    update_time: '1700000000123',
    sender: { sender_type: 'app', id: 'cli_bot' },
    body: { content: JSON.stringify(card('过时的读取')) },
  };
  s.list.mockResolvedValueOnce({ code: 0, data: { items: [candidate] } });
  s.get.mockImplementationOnce(async () => {
    await s.send('第二次更新', s.msgId);
    return { code: 0, data: { items: [candidate] } };
  });
  await s.send(null);
  expect(s.patch).toHaveBeenCalledTimes(2);
  expect(s.broadcast).toHaveBeenCalledTimes(3);
  expect(s.rows()[0].content).toContain('第二次更新');
});

test('a complete chart fallback updates the whole card but a partial table cannot replace it', async () => {
  const s = session('chart-update');
  await s.send('处理中');
  const observe = async (version: number, status: string, count: number) => {
    const next = card(status);
    const chart = {
      tag: 'chart',
      chart_spec: {
        type: 'bar',
        xField: 'day',
        yField: 'value',
        stack: true,
        percent: true,
        data: {
          values: Array.from({ length: count }, (_, i) => ({
            day: i + 1,
            value: 40,
          })),
        },
      },
    };
    s.list.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            message_id: s.msgId,
            chat_id: s.route.chatId,
            thread_id: s.route.threadId,
            root_id: s.route.rootId,
            msg_type: 'interactive',
            updated: true,
            update_time: String(version),
            sender: { sender_type: 'app', id: 'cli_bot' },
            body: {
              content: JSON.stringify({
                ...next,
                body: { elements: [...next.body.elements, chart] },
              }),
            },
          },
        ],
      },
    });
    await s.send(null);
  };
  await observe(1700000000000, '确认完成', 2);
  const [complete] = s.rows();
  expect(complete.content).toContain('确认完成');
  expect(JSON.parse(complete.attachments!)[0].blocks).toMatchObject([
    { type: 'markdown' },
    { type: 'button', disabled: true },
    { type: 'text' },
    {
      type: 'table',
      rows: [
        ['1', '40'],
        ['2', '40'],
      ],
    },
  ]);
  await observe(1700000000001, '不完整', 101);
  await observe(1700000000002, '缺少数据', 0);
  expect(s.rows()).toEqual([complete]);
  expect(s.broadcast).toHaveBeenCalledTimes(2);
});

test('a newer full Bot card observed in history refreshes its original row without replaying a tool or action', async () => {
  const s = session('observe');
  await s.send('处理中');
  const first = s.rows()[0];
  const now = Date.parse(first.timestamp);
  const observation = {
    message_id: s.msgId,
    chat_id: s.route.chatId,
    thread_id: s.route.threadId,
    root_id: s.route.rootId,
    msg_type: 'interactive',
    updated: true,
    update_time: String(now + 1000),
    sender: { sender_type: 'app', id: 'cli_bot' },
    body: { content: JSON.stringify(card('确认完成')) },
  };
  const history = async (...items: unknown[]) => {
    s.list.mockResolvedValueOnce({ code: 0, data: { items } });
    return s.send(null);
  };
  const result = await history(observation);
  expect(result.success).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/private-action|behaviors|nonce/);
  expect(s.rows()[0]).toMatchObject({
    id: first.id,
    timestamp: first.timestamp,
    content: expect.stringContaining('确认完成'),
  });
  const wrong = {
    ...observation,
    update_time: String(now + 2000),
    body: { content: JSON.stringify(card('错误')) },
  };
  await history(
    { ...wrong, thread_id: 'another' },
    { ...wrong, sender: { sender_type: 'app', id: 'another' } },
    { ...wrong, chat_id: 'another' },
    { ...wrong, updated: false },
    { ...wrong, deleted: true },
    { ...wrong, body: { content: '{bad' } },
    {
      ...wrong,
      body: {
        content: JSON.stringify({
          elements: [[{ tag: 'text', text: '摘要' }]],
        }),
      },
    },
    { ...wrong, update_time: String(now + 500) },
    { ...wrong, message_id: 'unknown' },
  );
  expect(s.rows()).toHaveLength(1);
  expect(s.rows()[0].content).toContain('确认完成');
  expect(s.reply).toHaveBeenCalledOnce();
  expect(s.patch).not.toHaveBeenCalled();
  expect(s.broadcast).toHaveBeenCalledTimes(2);
  expect(s.coordinator.deliveredUtterances).toBe(1);
});

test.each(['failed', 'uncertain'])(
  '%s send cannot populate or acknowledge Chat',
  async (status) => {
    const s = session(status);
    const response = {
      code: status === 'failed' ? 230099 : 0,
      msg: 'rejected callback nonce=private-action',
      data: { message_id: '' },
    };
    s.reply.mockResolvedValueOnce(response);
    const result = await s.send('未送达');
    expect(result).toMatchObject({ success: false });
    expect(JSON.stringify(result)).not.toMatch(/private-action|nonce/);
    expect(s.ack.size).toBe(0);
    expect(s.rows()).toEqual([]);
    expect(s.broadcast).not.toHaveBeenCalled();
    const item =
      status === 'failed'
        ? store.getFailedChannelOutboxForTurn(s.run.id)
        : store.getUncertainChannelOutboxForTurn(s.run.id);
    expect(item?.status).toBe(status);
  },
);
