/**
 * Sends while Telegram cannot be reached, with grammY's real HTTP client over
 * real sockets: the connection goes through a local proxy that also answers as
 * the Bot API, so closing the proxy refuses the next connection. The sends
 * take the host's path: durable Outbox row, IM manager, Telegram channel.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-connect-'));
// Keep the real config module from persisting a session secret in the repo.
process.env.WEB_SESSION_SECRET ??= 'telegram-connect-test-secret';

const BOT_TOKEN = '424242:test-bot-token';

vi.mock('grammy', async (importOriginal) => {
  const real = await importOriginal<typeof import('grammy')>();
  class Bot extends real.Bot {
    constructor(
      token: string,
      config?: ConstructorParameters<typeof real.Bot>[1],
    ) {
      // Plain HTTP, so the local proxy can read and answer the requests.
      super(token, {
        ...config,
        client: { apiRoot: 'http://api.telegram.test', ...config?.client },
      });
    }
  }
  return { ...real, Bot };
});

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
const log = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../src/logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/logger.js')>()),
  logger: log,
}));

const { Bot } = await import('grammy');
const { sanitizeLogObject } = await import('../src/logger.js');
const { classifyTelegramSendError } =
  await import('../src/telegram-outbound.js');
const { classifyImSendFailure } =
  await import('../src/im-send-retry-policy.js');
const delivery = await import('../src/channel-outbox-delivery.js');
const { DefinitiveChannelDeliveryError } = delivery;
const { persistUncertainStreamingDelivery } =
  await import('../src/channel-streaming-uncertainty.js');
const db = await import('../src/db.js');
const store = await import('../src/channel-reliability-store.js');
const { IMConnectionManager } = await import('../src/im-manager.js');
const { createTelegramChannel } = await import('../src/im-channel.js');

/** The proxy in front of Telegram, answering as the Bot API. */
const telegram = {
  port: 0,
  server: null as http.Server | null,
  /** Text of every sendMessage that arrived. */
  received: [] as string[],
  /** What to do with a sendMessage once it has arrived. */
  onSend: 'answer' as 'answer' | 'reset' | 'goes-down',

  async up(): Promise<void> {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (part) => (body += part));
      req.on('end', () => {
        const payload = body ? JSON.parse(body) : {};
        const reply = (result: unknown) =>
          res.end(JSON.stringify({ ok: true, result }));
        switch (req.url?.split('/').pop()) {
          case 'getMe':
            return reply({ id: 1, is_bot: true, username: 'connect_bot' });
          case 'getUpdates':
            // An idle long poll stays open; bot.stop()'s call has no timeout.
            if (payload.timeout === undefined) reply([]);
            return;
          case 'sendMessage':
            telegram.received.push(payload.text);
            if (telegram.onSend === 'reset') return void req.socket.destroy();
            if (telegram.onSend === 'goes-down') server.close();
            res.setHeader('connection', 'close');
            return reply({ message_id: telegram.received.length });
          default:
            return reply(true);
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(telegram.port, '127.0.0.1', resolve),
    );
    telegram.port = (server.address() as AddressInfo).port;
    telegram.server = server;
  },

  /** Nothing listens any more: the next connection is refused. */
  async down(): Promise<void> {
    const server = telegram.server;
    telegram.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  },
};

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Telegram sends while it cannot be reached, through the Outbox', () => {
  const owner = 'telegram-connect-owner';
  const accountId = 'telegram-connect-bot';
  const jid = `telegram:424242#account:${accountId}`;
  const route = {
    provider: 'telegram',
    accountId,
    sourceJid: jid,
    chatId: '424242',
    rootId: null,
    threadId: null,
  };
  let manager: InstanceType<typeof IMConnectionManager>;

  beforeAll(async () => {
    fs.mkdirSync(path.join(root, 'db'), { recursive: true });
    fs.mkdirSync(path.join(root, 'groups'), { recursive: true });
    db.initDatabase();
    const now = new Date().toISOString();
    db.createUser({
      id: owner,
      username: owner,
      password_hash: 'test',
      display_name: 'Telegram connect owner',
      role: 'member',
      status: 'active',
      permissions: [],
      created_at: now,
      updated_at: now,
    });
    db.createChannelAccount({
      id: accountId,
      owner_user_id: owner,
      provider: 'telegram',
      name: accountId,
      secret_ref: `channel-account:${accountId}`,
      enabled: true,
      auth_status: 'authorized',
    });
    db.setRegisteredGroup(jid, {
      name: 'Telegram connect chat',
      folder: 'telegram-connect',
      added_at: now,
      created_by: owner,
      channel_account_id: accountId,
    });
    await telegram.up();
    manager = new IMConnectionManager();
    const connected = await manager.connectChannel(
      owner,
      'telegram',
      createTelegramChannel({
        botToken: BOT_TOKEN,
        proxyUrl: `http://127.0.0.1:${telegram.port}`,
      }),
      { onReady: vi.fn(), onNewChat: vi.fn(), isChatAuthorized: () => true },
      accountId,
    );
    expect(connected).toBe(true);
  });

  beforeEach(async () => {
    await telegram.down();
    await telegram.up();
    telegram.received = [];
    telegram.onSend = 'answer';
    for (const fn of Object.values(log)) fn.mockClear();
  });

  afterAll(async () => {
    await telegram.down();
    await telegram.up();
    await manager.disconnectAll();
    await telegram.down();
    db.closeDatabase();
  });

  function startTurn(name: string) {
    return store.createChannelTurnRun({
      ...route,
      idempotencyKey: `telegram-connect:${name}`,
    }).run;
  }

  /** Same shape as the host's scoped delivery of one text. */
  function sendText(turnRunId: string, ordinal: number, text: string) {
    return delivery.deliverChannelOutboxItem({
      ...route,
      turnRunId,
      ordinal,
      kind: 'text',
      payload: { ordinal },
      idempotencyKey: `${turnRunId}:${ordinal}`,
      owner: `telegram-connect-test:${turnRunId}`,
      delivery: {
        mode: 'single',
        send: async ({ item }) => {
          await manager.sendMessage(jid, text, [], {
            deliveryId: item.id,
            chunkIndex: 0,
            physicalOutput: false,
          });
          return { providerMessageId: `ack:${item.id}` };
        },
      },
    });
  }

  test('a refused connection fails the message and lets the turn go on', async () => {
    const run = startTurn('refused');
    await telegram.down();

    const first = await sendText(run.id, 0, 'sent while offline');
    await telegram.up();
    const next = await sendText(run.id, 1, 'sent after the network is back');
    expect([first.status, next.status]).toEqual(['failed', 'delivered']);
    expect(first.error).toContain('ECONNREFUSED');
    expect(telegram.received).toEqual(['sent after the network is back']);
  });

  test('neither the row nor the log shows the bot token', async () => {
    const run = startTurn('no-token');
    await telegram.down();

    const result = await sendText(run.id, 0, 'sent while offline');
    // The transport error quotes the request URL, which holds the token.
    expect(String((result.cause as Error).stack)).not.toContain(BOT_TOKEN);
    const row = store.getChannelOutboxItem(result.itemId);
    expect(row?.error).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(BOT_TOKEN);
    const logged = Object.values(log)
      .flatMap((fn) => fn.mock.calls)
      .map(([fields]) => JSON.stringify(sanitizeLogObject({ fields })));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(BOT_TOKEN);
  });

  test('a reset after Telegram got the message stays uncertain', async () => {
    const run = startTurn('reset');
    telegram.onSend = 'reset';

    const first = await sendText(run.id, 0, 'maybe accepted');
    expect(first.status).toBe('uncertain');
    expect(telegram.received).toEqual(['maybe accepted']);

    telegram.onSend = 'answer';
    const next = await sendText(run.id, 1, 'must stay blocked');
    expect(next).toMatchObject({ status: 'uncertain', itemId: first.itemId });
    expect(telegram.received).toEqual(['maybe accepted']);
  });

  test('a refusal after the first part arrived stays uncertain', async () => {
    const run = startTurn('second-part');
    telegram.onSend = 'goes-down';

    const result = await sendText(run.id, 0, 'x'.repeat(3900));
    expect(telegram.received).toHaveLength(1);
    expect(result.status).toBe('uncertain');
    expect(result.error).toContain('1/2');
    // The second part itself was refused, and must not decide the outcome.
    expect(result.cause).toMatchObject({
      cause: { error: { code: 'ECONNREFUSED' } },
    });
  });

  test('a streamed answer that never left is not fenced as uncertain', async () => {
    const run = startTurn('streamed');
    const session = await manager.createStreamingSession(jid);
    expect(session).toBeDefined();
    await telegram.down();

    const failure = await session!.complete('the answer').then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(DefinitiveChannelDeliveryError);
    // What the host does next: fence only an uncertain outcome, otherwise
    // send the answer as an ordinary message.
    expect(
      await persistUncertainStreamingDelivery({
        scope: { ...route, turnRunId: run.id, owner: 'test', token: 'test' },
        operationKey: 'streamed-final',
        payload: {},
        error: failure,
      }),
    ).toBeNull();
    await telegram.up();
    expect((await sendText(run.id, 1, 'the answer')).status).toBe('delivered');
    expect(telegram.received).toEqual(['the answer']);
  });
});

describe('transport errors as grammY reports them', () => {
  const servers: net.Server[] = [];

  async function listen(onSocket: (socket: net.Socket) => void) {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      onSocket(socket);
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** The error of a real sendMessage to `apiRoot`, as the connector sees it. */
  async function sendFailure(
    apiRoot: string,
    lookup?: net.LookupFunction,
  ): Promise<unknown> {
    const agent = new https.Agent({ family: 4, ...(lookup ? { lookup } : {}) });
    const bot = new Bot(BOT_TOKEN, {
      client: { apiRoot, timeoutSeconds: 1, baseFetchConfig: { agent } },
    });
    return bot.api.sendMessage(424242, 'hello').then(
      () => null,
      (err: unknown) => err,
    );
  }

  const lookupFailing =
    (code: string): net.LookupFunction =>
    (hostname, _options, callback) =>
      callback(
        Object.assign(new Error(`getaddrinfo ${code} ${hostname}`), { code }),
        '',
      );

  test.each(['ENOTFOUND', 'EAI_AGAIN'])(
    'a name lookup ending in %s was never sent',
    async (code) => {
      const failure = classifyTelegramSendError(
        await sendFailure('https://api.telegram.test', lookupFailing(code)),
      );
      expect(failure).toBeInstanceOf(DefinitiveChannelDeliveryError);
      expect((failure as Error).message).toContain(code);
      expect((failure as Error).message).not.toContain(BOT_TOKEN);
    },
  );

  test('a connection closed before TLS was up was never sent', async () => {
    // Half-close, so the client sees an orderly end instead of a reset.
    const apiRoot = await listen((socket) => {
      socket.resume();
      socket.end();
    });
    const raw = await sendFailure(apiRoot);
    expect((raw as { error: Error }).error.message).toContain(
      'before secure TLS connection was established',
    );
    expect(classifyTelegramSendError(raw)).toBeInstanceOf(
      DefinitiveChannelDeliveryError,
    );
  });

  test('a timeout stays untyped and uncertain', async () => {
    const raw = await sendFailure(await listen(() => {}));
    expect((raw as { error: Error }).error.message).toContain('timed out');
    expect(classifyTelegramSendError(raw)).toBe(raw);
    expect(classifyImSendFailure(raw)).toBe('uncertain');
  });

  test('a failed route on an open connection stays untyped', () => {
    // Linux reports a host that became unreachable after the request was
    // written with the same errno as one that never was.
    const raw = Object.assign(
      new Error("Network request for 'sendMessage' failed!"),
      {
        error: Object.assign(new Error('read EHOSTUNREACH'), {
          code: 'EHOSTUNREACH',
        }),
      },
    );
    expect(classifyTelegramSendError(raw)).toBe(raw);
  });
});
