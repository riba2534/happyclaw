/**
 * After /pair, QQ mounts can be paired with an account (authorized) before any
 * session/workspace binding exists, so resolveEffectiveChatJid returns null.
 * Slash commands (/new, /bind, /list) must still reach onCommand and reply;
 * /break reports targetJid: undefined so the user gets the unbound hint;
 * plain messages and /steer stay fail-closed at the route gate; and auth /
 * group audience gates always run before onCommand.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const harness = vi.hoisted(() => {
  type Listener = (...args: any[]) => unknown;

  function emitter() {
    const listeners = new Map<string, Listener[]>();
    return {
      on(event: string, listener: Listener) {
        const entries = listeners.get(event) ?? [];
        entries.push(listener);
        listeners.set(event, entries);
        return this;
      },
      emit(event: string, ...args: any[]) {
        return (listeners.get(event) ?? []).map((listener) =>
          listener(...args),
        );
      },
      async emitAsync(event: string, ...args: any[]) {
        await Promise.all(this.emit(event, ...args));
      },
    };
  }

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = FakeWebSocket.OPEN;
    private readonly events = emitter();

    constructor(_url: string) {
      sockets.push(this);
      queueMicrotask(async () => {
        await this.emitAsync('open');
        await this.emitAsync(
          'message',
          Buffer.from(
            JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
          ),
        );
      });
    }

    on(event: string, listener: Listener) {
      this.events.on(event, listener);
      return this;
    }

    send(raw: string) {
      const payload = JSON.parse(raw);
      if (payload.op === 2 || payload.op === 6) {
        queueMicrotask(() =>
          this.emitAsync(
            'message',
            Buffer.from(
              JSON.stringify({
                op: 0,
                t: payload.op === 6 ? 'RESUMED' : 'READY',
                s: 1,
                d: { session_id: 'session-1' },
              }),
            ),
          ),
        );
      }
    }

    close(code = 1000, reason = '') {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this.events.emit('close', code, Buffer.from(reason));
    }

    emitAsync(event: string, ...args: any[]) {
      return this.events.emitAsync(event, ...args);
    }
  }

  const sockets: FakeWebSocket[] = [];
  const apiBodies: Array<{ path: string; body: string }> = [];

  const httpsRequest = vi.fn((options: any, callback: Listener) => {
    const requestEvents = emitter();
    let body = '';
    return {
      on: requestEvents.on.bind(requestEvents),
      setTimeout: vi.fn(),
      write(chunk: unknown) {
        body += String(chunk);
      },
      end() {
        queueMicrotask(() => {
          const reqPath = String(options.path ?? '');
          apiBodies.push({ path: reqPath, body });
          const responseEvents = emitter();
          callback({
            statusCode: 200,
            on: responseEvents.on.bind(responseEvents),
            destroy: vi.fn(),
          });
          const payload =
            options.hostname === 'bots.qq.com'
              ? { access_token: 'token', expires_in: 7200 }
              : reqPath.includes('/gateway')
                ? { url: 'wss://api.sgroup.qq.com/websocket' }
                : { id: 'sent-1' };
          responseEvents.emit('data', Buffer.from(JSON.stringify(payload)));
          responseEvents.emit('end');
        });
      },
      destroy(error?: Error) {
        if (error) requestEvents.emit('error', error);
      },
    };
  });

  return { FakeWebSocket, sockets, httpsRequest, apiBodies };
});

vi.mock('ws', () => ({ default: harness.FakeWebSocket }));
vi.mock('node:https', () => ({
  default: { request: harness.httpsRequest },
  request: harness.httpsRequest,
}));

const db = vi.hoisted(() => ({
  getRegisteredGroup: vi.fn(),
  storeChatMetadata: vi.fn(),
  storeMessageDirect: vi.fn(),
  updateChatName: vi.fn(),
}));
vi.mock('../src/db.js', () => db);
vi.mock('../src/message-notifier.js', () => ({ notifyNewImMessage: vi.fn() }));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { createQQConnection } = await import('../src/qq.js');
const { logger } = await import('../src/logger.js');

function c2cEvent(content: string, id: string) {
  return Buffer.from(
    JSON.stringify({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      s: 2,
      d: {
        id,
        timestamp: new Date().toISOString(),
        author: { id: 'user-1', username: 'Ada', user_openid: 'user-1' },
        content,
      },
    }),
  );
}

function groupEvent(content: string, id: string, member = 'member-1') {
  return Buffer.from(
    JSON.stringify({
      op: 0,
      t: 'GROUP_AT_MESSAGE_CREATE',
      s: 3,
      d: {
        id,
        timestamp: new Date().toISOString(),
        group_openid: 'group-1',
        author: { member_openid: member, username: 'Bob' },
        content,
      },
    }),
  );
}

function sentContents(): string[] {
  return harness.apiBodies
    .filter((entry) => entry.path.includes('/messages'))
    .map((entry) => {
      const parsed = JSON.parse(entry.body);
      return (parsed.markdown?.content ?? parsed.content) as string;
    });
}

describe('QQ slash commands before route resolution', () => {
  let activeConnection: ReturnType<typeof createQQConnection> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    harness.sockets.length = 0;
    harness.apiBodies.length = 0;
  });

  afterEach(async () => {
    await activeConnection?.disconnect();
    activeConnection = null;
  });

  async function connect(opts: Record<string, unknown>) {
    activeConnection = createQQConnection({
      appId: 'app',
      appSecret: 'secret',
    });
    await activeConnection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      ...opts,
    } as any);
    return harness.sockets.at(-1)!;
  }

  test('C2C paired-unbound: /new and /bind reply without routing; /break gets unbound hint; plain drops', async () => {
    const resolveEffectiveChatJid = vi.fn(() => null);
    const onCommand = vi.fn(async (_j: string, cmd: string) => `ok:${cmd}`);
    const onSessionBreak = vi.fn(async () => '当前会话尚未绑定工作区');
    const onMessagePersisted = vi.fn();
    const socket = await connect({
      resolveEffectiveChatJid,
      onCommand,
      onSessionBreak,
      onMessagePersisted,
    });

    await socket.emitAsync('message', c2cEvent('/new', 'c2c-new'));
    await socket.emitAsync('message', c2cEvent('/bind web:w1', 'c2c-bind'));
    // Route resolver must not have been consulted for pre-route commands.
    expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

    await socket.emitAsync('message', c2cEvent('/break', 'c2c-break'));
    await socket.emitAsync('message', c2cEvent('hello', 'c2c-plain'));

    expect(onCommand).toHaveBeenCalledTimes(2);
    expect(onCommand).toHaveBeenNthCalledWith(
      1,
      'qq:c2c:user-1',
      'new',
      'c2c:user-1',
    );
    expect(onCommand).toHaveBeenNthCalledWith(
      2,
      'qq:c2c:user-1',
      'bind web:w1',
      'c2c:user-1',
    );
    expect(onSessionBreak).toHaveBeenCalledWith({
      sourceJid: 'qq:c2c:user-1',
      targetJid: undefined,
      senderImId: 'c2c:user-1',
    });
    expect(sentContents()).toEqual([
      'ok:new',
      'ok:bind web:w1',
      '当前会话尚未绑定工作区',
    ]);
    expect(onMessagePersisted).not.toHaveBeenCalled();
    expect(db.storeMessageDirect).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jid: 'qq:c2c:user-1' }),
      expect.stringContaining('binding resolver rejected route'),
    );
  });

  test('group paired-unbound: /new replies without routing; /break gets unbound hint; plain drops', async () => {
    const resolveEffectiveChatJid = vi.fn(() => null);
    const onCommand = vi.fn(async (_j: string, cmd: string) => `ok:${cmd}`);
    const onSessionBreak = vi.fn(async () => '当前群聊尚未绑定工作区');
    const onMessagePersisted = vi.fn();
    const socket = await connect({
      resolveEffectiveChatJid,
      onCommand,
      onSessionBreak,
      onMessagePersisted,
    });

    await socket.emitAsync('message', groupEvent('/new', 'g-new'));
    expect(resolveEffectiveChatJid).not.toHaveBeenCalled();

    await socket.emitAsync('message', groupEvent('/break', 'g-break'));
    await socket.emitAsync('message', groupEvent('plain group', 'g-plain'));

    expect(onCommand).toHaveBeenCalledOnce();
    expect(onCommand).toHaveBeenCalledWith(
      'qq:group:group-1',
      'new',
      'group:member-1',
      [],
    );
    expect(onSessionBreak).toHaveBeenCalledWith({
      sourceJid: 'qq:group:group-1',
      targetJid: undefined,
      senderImId: 'group:member-1',
    });
    expect(sentContents()).toEqual(['ok:new', '当前群聊尚未绑定工作区']);
    expect(onMessagePersisted).not.toHaveBeenCalled();
    expect(db.storeMessageDirect).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jid: 'qq:group:group-1' }),
      expect.stringContaining('binding resolver rejected route'),
    );
  });

  test('auth and group audience gates reject before onCommand and route resolution', async () => {
    const resolveEffectiveChatJid = vi.fn(() => null);
    const onCommand = vi.fn(async () => 'should-not-run');
    const socket = await connect({
      isChatAuthorized: (jid: string) => jid === 'qq:group:group-1',
      isSenderAllowedInGroup: () => false,
      resolveRegisteredGroup: () => ({ owner_im_id: 'group:owner-1' }),
      resolveEffectiveChatJid,
      onCommand,
    });

    await socket.emitAsync('message', c2cEvent('/new', 'unauth-c2c'));
    await socket.emitAsync(
      'message',
      groupEvent('/new', 'unallowed-group', 'outsider'),
    );

    expect(onCommand).not.toHaveBeenCalled();
    expect(resolveEffectiveChatJid).not.toHaveBeenCalled();
    expect(db.storeMessageDirect).not.toHaveBeenCalled();
  });

  test('already-bound chat: slash, plain, /steer and /break all work', async () => {
    const resolveEffectiveChatJid = vi.fn((jid: string) => ({
      effectiveJid: `${jid}#agent:a1`,
      agentId: 'a1',
    }));
    const onCommand = vi.fn(async (_j: string, cmd: string) => `ok:${cmd}`);
    const onSessionBreak = vi.fn(async () => 'break-ok');
    const onMessagePersisted = vi.fn();
    const socket = await connect({
      resolveEffectiveChatJid,
      onCommand,
      onSessionBreak,
      onMessagePersisted,
    });

    await socket.emitAsync('message', c2cEvent('/status', 'bound-status'));
    await socket.emitAsync('message', c2cEvent('hello bound', 'bound-plain'));
    await socket.emitAsync('message', c2cEvent('/break', 'bound-break'));
    await socket.emitAsync(
      'message',
      c2cEvent('/steer keep going', 'bound-steer'),
    );

    expect(onCommand).toHaveBeenCalledWith(
      'qq:c2c:user-1',
      'status',
      'c2c:user-1',
    );
    expect(onSessionBreak).toHaveBeenCalledWith({
      sourceJid: 'qq:c2c:user-1',
      targetJid: 'qq:c2c:user-1#agent:a1',
      senderImId: 'c2c:user-1',
    });
    expect(sentContents()).toEqual(['ok:status', 'break-ok']);
    expect(
      db.storeMessageDirect.mock.calls.some(
        (call) => call[4] === 'hello bound',
      ),
    ).toBe(true);
    expect(
      db.storeMessageDirect.mock.calls.some((call) => call[4] === 'keep going'),
    ).toBe(true);
    expect(onMessagePersisted).toHaveBeenCalledTimes(2);
  });
});
