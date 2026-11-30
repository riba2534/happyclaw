/**
 * Pre-route slash commands, unified unbound /break semantics, and auth/group
 * gate ordering across WeCom, DingTalk, and WeChat.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import https from 'node:https';

/* ─── WeCom mock ─── */
const wecomSdk = vi.hoisted(() => {
  type Listener = (...args: any[]) => void;
  class MockWSClient {
    static instances: MockWSClient[] = [];
    readonly listeners = new Map<string, Listener[]>();
    connect = vi.fn(() => this);
    disconnect = vi.fn();
    sendMessage = vi.fn(async () => ({ errcode: 0, headers: { req_id: 'm' } }));
    replyStream = vi.fn(async () => ({ errcode: 0, headers: { req_id: 's' } }));
    uploadMedia = vi.fn();
    sendMediaMessage = vi.fn();
    constructor(public options: Record<string, unknown>) {
      MockWSClient.instances.push(this);
    }
    on(event: string, listener: Listener): this {
      const listeners = this.listeners.get(event) ?? [];
      listeners.push(listener);
      this.listeners.set(event, listeners);
      return this;
    }
    emit(event: string, ...args: any[]): void {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }
  }
  return { MockWSClient, req: 0 };
});

vi.mock('@wecom/aibot-node-sdk', () => ({
  WSClient: wecomSdk.MockWSClient,
  generateReqId: (prefix: string) => `${prefix}-${++wecomSdk.req}`,
}));

/* ─── DingTalk mock ─── */
const dtSdk = vi.hoisted(() => {
  class MockDWClient {
    static instances: MockDWClient[] = [];
    listener:
      | ((downstream: {
          headers?: { messageId?: string };
          data: string;
        }) => Promise<void> | void)
      | null = null;
    registerCallbackListener = vi.fn(
      (
        _topic: string,
        listener: (downstream: {
          headers?: { messageId?: string };
          data: string;
        }) => Promise<void> | void,
      ) => {
        this.listener = listener;
        return this;
      },
    );
    socketCallBackResponse = vi.fn();
    connect = vi.fn(async () => undefined);
    disconnect = vi.fn();
    constructor(public options: Record<string, unknown>) {
      MockDWClient.instances.push(this);
    }
  }
  return { MockDWClient };
});

vi.mock('dingtalk-stream', () => ({
  DWClient: dtSdk.MockDWClient,
  TOPIC_ROBOT: '/v1.0/im/bot/messages/get',
}));

const db = vi.hoisted(() => ({
  getMessage: vi.fn(() => null),
  getMessagePayload: vi.fn(() => null),
  sequenceInboundTimestampAfterChatTail: vi.fn((_c: string, ts: string) => ts),
  storeMessageDirect: vi.fn(),
  storeChatMetadata: vi.fn(),
  updateChatName: vi.fn(),
  getRegisteredGroup: vi.fn(),
  isDatabaseInitialized: vi.fn(() => false),
  listWeChatContextTokens: vi.fn(() => []),
}));
vi.mock('../src/db.js', () => db);
vi.mock('../src/message-notifier.js', () => ({ notifyNewImMessage: vi.fn() }));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { createWeComConnection } = await import('../src/wecom.js');
const { createDingTalkConnection } = await import('../src/dingtalk.js');
const { createWeChatConnection } = await import('../src/wechat.js');
const { logger } = await import('../src/logger.js');

function wecomFrame(
  content: string,
  reqId: string,
  extra: {
    chattype?: 'single' | 'group';
    chatid?: string;
    userid?: string;
  } = {},
) {
  const chattype = extra.chattype ?? 'single';
  return {
    headers: { req_id: reqId },
    body: {
      msgid: reqId,
      aibotid: 'bot-1',
      chattype,
      chatid: chattype === 'group' ? (extra.chatid ?? 'group-1') : undefined,
      from: { userid: extra.userid ?? 'user-1' },
      create_time: Math.floor(Date.now() / 1000),
      msgtype: 'text',
      text: { content },
    },
  } as any;
}

function stubHttpsWebhook(postedBodies: string[]) {
  return vi.spyOn(https, 'request').mockImplementation(((
    _opts: any,
    cb?: any,
  ) => {
    const req = new EventEmitter() as any;
    let body = '';
    req.write = (chunk: unknown) => {
      body += String(chunk);
    };
    req.end = () => {
      if (body) postedBodies.push(body);
      queueMicrotask(() => {
        const res = new EventEmitter() as any;
        res.statusCode = 200;
        cb?.(res);
        res.emit(
          'data',
          Buffer.from(
            JSON.stringify({ errcode: 0, access_token: 't', expires_in: 7200 }),
          ),
        );
        res.emit('end');
      });
    };
    req.setTimeout = () => undefined;
    req.destroy = () => undefined;
    return req;
  }) as any);
}

describe('Pre-route commands, unbound /break, and gate order across WeCom, DingTalk, WeChat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wecomSdk.MockWSClient.instances.length = 0;
    dtSdk.MockDWClient.instances.length = 0;
    db.storeMessageDirect.mockImplementation(() => 'stored');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('WeCom: paired-unbound /new and /break reply; plain drops; unauthorized/disabled/non-allowlist rejected before onCommand', async () => {
    const onCommand = vi.fn(async (_j: string, cmd: string) => `ok:${cmd}`);
    const onSessionBreak = vi.fn(async () => 'wecom-unbound-break');
    const resolveEffectiveChatJid = vi.fn(() => null);
    let authorized = true;
    let activationMode: string | undefined;
    let allowedInGroup = true;

    const connection = createWeComConnection({
      botId: 'bot-1',
      secret: 'secret-1',
      channelAccountId: 'account-1',
      authTimeoutMs: 1000,
    });
    const pending = connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => authorized,
      isSenderAllowedInGroup: () => allowedInGroup,
      resolveRegisteredGroup: () => ({
        activation_mode: activationMode,
        owner_im_id: 'owner-1',
      }),
      resolveEffectiveChatJid,
      onCommand,
      onSessionBreak,
      onMessagePersisted: vi.fn(),
    });
    const client = wecomSdk.MockWSClient.instances.at(-1)!;
    client.emit('authenticated');
    await pending;

    try {
      // 1) Paired-unbound /new reaches onCommand and replies without route lookup.
      client.emit('message.text', wecomFrame('/new', 'wc-new'));
      await vi.waitFor(() =>
        expect(client.replyStream).toHaveBeenCalledTimes(1),
      );
      expect(onCommand).toHaveBeenCalledWith(
        'wecom:c2c:user-1',
        'new',
        'user-1',
      );
      expect(client.replyStream.mock.calls[0][2]).toBe('ok:new');
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

      // 2) Paired-unbound /break reports targetJid: undefined and replies.
      client.emit('message.text', wecomFrame('/break', 'wc-break'));
      await vi.waitFor(() =>
        expect(client.replyStream).toHaveBeenCalledTimes(2),
      );
      expect(onSessionBreak).toHaveBeenCalledWith({
        sourceJid: 'wecom:c2c:user-1',
        targetJid: undefined,
        senderImId: 'user-1',
        chatType: 'p2p',
      });
      expect(client.replyStream.mock.calls[1][2]).toBe('wecom-unbound-break');

      // 3) Plain message drops at route gate.
      client.emit('message.text', wecomFrame('hello', 'wc-plain'));
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());
      expect(db.storeMessageDirect).not.toHaveBeenCalled();

      // 4) Auth, disabled, and non-allowlist gates all block BEFORE onCommand.
      onCommand.mockClear();
      resolveEffectiveChatJid.mockClear();

      authorized = false;
      client.emit('message.text', wecomFrame('/new', 'wc-unauth'));
      await vi.waitFor(() =>
        expect(client.replyStream).toHaveBeenCalledTimes(3),
      );
      expect(onCommand).not.toHaveBeenCalled();
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

      authorized = true;
      activationMode = 'disabled';
      client.emit(
        'message.text',
        wecomFrame('/new', 'wc-disabled', { chattype: 'group' }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(onCommand).not.toHaveBeenCalled();
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

      activationMode = 'when_mentioned';
      allowedInGroup = false;
      client.emit(
        'message.text',
        wecomFrame('/new', 'wc-non-allow', { chattype: 'group' }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(onCommand).not.toHaveBeenCalled();
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();
    } finally {
      await connection.disconnect();
    }
  });

  test('DingTalk: text & text-only richText run pre-route; image richText requires route; gates block before onCommand', async () => {
    const postedBodies: string[] = [];
    stubHttpsWebhook(postedBodies);

    const onCommand = vi.fn(async (_j: string, cmd: string) => `ok:${cmd}`);
    const onSessionBreak = vi.fn(async () => 'dt-unbound-break');
    const resolveEffectiveChatJid = vi.fn(() => null);
    let authorized = true;
    let activationMode: string | undefined;
    let allowedInGroup = true;

    const connection = createDingTalkConnection({
      clientId: 'ding-client',
      clientSecret: 'ding-secret',
    });
    await connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => authorized,
      isSenderAllowedInGroup: () => allowedInGroup,
      resolveRegisteredGroup: () => ({
        activation_mode: activationMode,
        owner_im_id: 'owner-1',
      }),
      resolveEffectiveChatJid,
      onCommand,
      onSessionBreak,
      onMessagePersisted: vi.fn(),
    });
    const client = dtSdk.MockDWClient.instances.at(-1)!;

    const msg = (payload: Record<string, unknown>, messageId: string) => ({
      headers: { messageId },
      data: JSON.stringify({
        conversationId: 'staff-1',
        conversationType: '1',
        msgId: messageId,
        senderId: 'staff-1',
        senderNick: '钉钉用户',
        senderStaffId: 'staff-1',
        createAt: Date.now(),
        sessionWebhook: 'https://example.test/hook',
        ...payload,
      }),
    });

    try {
      // 1) Plain text /new reaches onCommand without route lookup and replies.
      await client.listener!(
        msg({ msgtype: 'text', text: { content: '/new' } }, 'dt-new'),
      );
      expect(onCommand).toHaveBeenNthCalledWith(
        1,
        'dingtalk:c2c:staff-1',
        'new',
        'staff-1',
        [],
      );
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

      // 2) Text-only richText /bind reaches onCommand pre-route and replies.
      await client.listener!(
        msg(
          {
            msgtype: 'richText',
            content: { richText: [{ text: '/bind ' }, { text: 'web:w1' }] },
          },
          'dt-rt-bind',
        ),
      );
      expect(onCommand).toHaveBeenNthCalledWith(
        2,
        'dingtalk:c2c:staff-1',
        'bind web:w1',
        'staff-1',
        [],
      );
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

      // 3) Text-only richText /break gets unbound hint.
      await client.listener!(
        msg(
          {
            msgtype: 'richText',
            content: { richText: [{ text: '/break' }] },
          },
          'dt-rt-break',
        ),
      );
      expect(onSessionBreak).toHaveBeenCalledWith({
        sourceJid: 'dingtalk:c2c:staff-1',
        targetJid: undefined,
        senderImId: 'staff-1',
        chatType: 'p2p',
      });
      expect(postedBodies.some((b) => b.includes('ok:new'))).toBe(true);
      expect(postedBodies.some((b) => b.includes('ok:bind web:w1'))).toBe(true);
      expect(postedBodies.some((b) => b.includes('dt-unbound-break'))).toBe(
        true,
      );

      // 4) richText WITH picture must NOT run pre-route command; drops at route.
      await client.listener!(
        msg(
          {
            msgtype: 'richText',
            content: {
              richText: [
                { text: '/new' },
                { type: 'picture', downloadCode: 'img-1' },
              ],
            },
          },
          'dt-rt-pic',
        ),
      );
      expect(onCommand).toHaveBeenCalledTimes(2);
      expect(db.storeMessageDirect).not.toHaveBeenCalled();

      // 5) Auth, disabled, and non-allowlist gates reject before onCommand.
      onCommand.mockClear();
      resolveEffectiveChatJid.mockClear();

      authorized = false;
      await client.listener!(
        msg({ msgtype: 'text', text: { content: '/new' } }, 'dt-unauth'),
      );
      expect(onCommand).not.toHaveBeenCalled();
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

      authorized = true;
      activationMode = 'disabled';
      await client.listener!(
        msg(
          {
            conversationType: '2',
            conversationId: 'g-1',
            isInAtList: true,
            msgtype: 'text',
            text: { content: '/new' },
          },
          'dt-disabled',
        ),
      );
      expect(onCommand).not.toHaveBeenCalled();
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

      activationMode = 'when_mentioned';
      allowedInGroup = false;
      await client.listener!(
        msg(
          {
            conversationType: '2',
            conversationId: 'g-1',
            isInAtList: true,
            msgtype: 'text',
            text: { content: '/new' },
          },
          'dt-non-allow',
        ),
      );
      expect(onCommand).not.toHaveBeenCalled();
      expect(resolveEffectiveChatJid).not.toHaveBeenCalled();
    } finally {
      await connection.disconnect();
    }
  });

  test('DingTalk: unknown text or text-only richText slash on bound chat calls onCommand only once', async () => {
    const onCommand = vi.fn(async () => null);
    const connection = createDingTalkConnection({
      clientId: 'ding-client',
      clientSecret: 'ding-secret',
    });
    await connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      resolveEffectiveChatJid: (jid: string) => ({
        effectiveJid: `${jid}#agent:a1`,
        agentId: 'a1',
      }),
      onCommand,
      onMessagePersisted: vi.fn(),
    });
    const client = dtSdk.MockDWClient.instances.at(-1)!;

    try {
      await client.listener!({
        headers: { messageId: 'dt-unk-1' },
        data: JSON.stringify({
          conversationId: 'staff-1',
          conversationType: '1',
          msgId: 'dt-unk-1',
          senderId: 'staff-1',
          senderNick: '钉钉用户',
          createAt: Date.now(),
          msgtype: 'text',
          text: { content: '/unknown_text' },
          sessionWebhook: 'https://example.test/hook',
        }),
      });
      await client.listener!({
        headers: { messageId: 'dt-unk-2' },
        data: JSON.stringify({
          conversationId: 'staff-1',
          conversationType: '1',
          msgId: 'dt-unk-2',
          senderId: 'staff-1',
          senderNick: '钉钉用户',
          createAt: Date.now(),
          msgtype: 'richText',
          content: { richText: [{ text: '/unknown_rt' }] },
          sessionWebhook: 'https://example.test/hook',
        }),
      });

      expect(db.storeMessageDirect).toHaveBeenCalledTimes(2);
      expect(onCommand).toHaveBeenCalledTimes(2);
      expect(onCommand).toHaveBeenNthCalledWith(
        1,
        'dingtalk:c2c:staff-1',
        'unknown_text',
        'staff-1',
        [],
      );
      expect(onCommand).toHaveBeenNthCalledWith(
        2,
        'dingtalk:c2c:staff-1',
        'unknown_rt',
        'staff-1',
        [],
      );
    } finally {
      await connection.disconnect();
    }
  });

  test('WeChat: paired-unbound /new and /break reply; plain drops; unauthorized rejected before onCommand', async () => {
    const onCommand = vi.fn(async (_j: string, cmd: string) => `ok:${cmd}`);
    const onSessionBreak = vi.fn(async () => 'wx-unbound-break');
    const resolveEffectiveChatJid = vi.fn(() => null);
    const onNewChat = vi.fn();
    const sentTexts: string[] = [];

    const batches = [
      [
        {
          from_user_id: 'wx-unauth',
          create_time_ms: Date.now(),
          message_id: 1000,
          seq: 1,
          context_token: 'ctx-0',
          message_type: 1,
          item_list: [{ type: 1, text_item: { text: '/new' } }],
        },
        {
          from_user_id: 'wx-user-1',
          create_time_ms: Date.now(),
          message_id: 1001,
          seq: 2,
          context_token: 'ctx-1',
          message_type: 1,
          item_list: [{ type: 1, text_item: { text: '/new' } }],
        },
        {
          from_user_id: 'wx-user-1',
          create_time_ms: Date.now(),
          message_id: 1002,
          seq: 3,
          context_token: 'ctx-2',
          message_type: 1,
          item_list: [{ type: 1, text_item: { text: '/break' } }],
        },
        {
          from_user_id: 'wx-user-1',
          create_time_ms: Date.now(),
          message_id: 1003,
          seq: 4,
          context_token: 'ctx-3',
          message_type: 1,
          item_list: [{ type: 1, text_item: { text: 'hello' } }],
        },
      ],
    ];

    let round = 0;
    const fetchMock = vi.fn(
      async (
        input: any,
        init?: { body?: unknown; signal?: AbortSignal | null },
      ) => {
        const url = String(input);
        if (url.includes('getupdates')) {
          if (round < batches.length) {
            const msgs = batches[round++];
            return Response.json({ get_updates_buf: `cursor-${round}`, msgs });
          }
          return new Promise<Response>((_resolve, reject) => {
            const abort = () =>
              reject(
                Object.assign(new Error('aborted'), { name: 'AbortError' }),
              );
            if (init?.signal?.aborted) return abort();
            init?.signal?.addEventListener('abort', abort, { once: true });
          });
        }
        if (url.includes('sendmessage')) {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          const text = parsed?.msg?.item_list?.[0]?.text_item?.text;
          if (typeof text === 'string') sentTexts.push(text);
          return Response.json({ ret: 0 });
        }
        return Response.json({ ret: 0 });
      },
    );

    const connection = createWeChatConnection(
      { botToken: 'secret-token', ilinkBotId: 'bot-identity@example' },
      {
        fetch: fetchMock as typeof fetch,
        createDispatcher: () =>
          ({ close: vi.fn(async () => undefined) }) as any,
        contextTokenStore: null,
      },
    );

    try {
      await connection.connect({
        onNewChat,
        isChatAuthorized: (jid: string) => jid === 'wechat:wx-user-1',
        resolveEffectiveChatJid,
        onCommand,
        onSessionBreak,
        onMessagePersisted: vi.fn(),
      });

      await vi.waitFor(() =>
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ jid: 'wechat:wx-user-1' }),
          expect.stringContaining('binding resolver rejected route'),
        ),
      );

      expect(onCommand).toHaveBeenCalledOnce();
      expect(onCommand).toHaveBeenCalledWith(
        'wechat:wx-user-1',
        'new',
        'wx-user-1',
      );
      expect(onSessionBreak).toHaveBeenCalledWith({
        sourceJid: 'wechat:wx-user-1',
        targetJid: undefined,
        senderImId: 'wx-user-1',
        chatType: 'p2p',
      });
      expect(sentTexts).toContain('ok:new');
      expect(sentTexts).toContain('wx-unbound-break');
      expect(onNewChat).not.toHaveBeenCalled();
      expect(db.storeMessageDirect).not.toHaveBeenCalled();
    } finally {
      await connection.disconnect();
    }
  });
});
