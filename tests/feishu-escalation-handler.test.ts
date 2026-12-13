import http from 'node:http';
import type { AddressInfo } from 'node:net';

import Database from 'better-sqlite3';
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

const delivered: Array<{
  turnRunId: string;
  ordinal: number;
  idempotencyKey: string;
  text: string;
  uuid: string;
}> = [];

vi.mock('../src/channel-outbox-delivery.js', () => ({
  deliverChannelOutboxItem: vi.fn(async (input: any) => {
    const item = { id: `item:${input.idempotencyKey}` };
    const sent = await input.delivery.send({ item });
    delivered.push({
      turnRunId: input.turnRunId,
      ordinal: input.ordinal,
      idempotencyKey: input.idempotencyKey,
      text: input.payload.text,
      uuid: sent.providerMessageId,
    });
    return { status: 'delivered' };
  }),
}));

const { createEscalationHandler } = await import('../src/feishu-escalation.js');
const { initEscalationStore, getEscalationRequest } =
  await import('../src/escalation-store.js');
const { signEscalationBody } = await import('../src/escalation-webhook.js');

import type { EscalationSettings } from '../src/escalation-config.js';
import type {
  ChannelTurnRun,
  StreamingCardRecord,
} from '../src/channel-reliability-store.js';

const SECRET = 'handler-secret-0123456789';
const CHAT_ID = 'oc_group';
const CHAT_JID = 'feishu:acc:oc_group';

interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let base = '';
let received: Received[] = [];
let respond: (res: http.ServerResponse) => void = (res) => res.end();
let conn: Database.Database;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      respond(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  conn = new Database(':memory:');
  initEscalationStore(conn);
  received = [];
  delivered.length = 0;
  respond = (res) => res.end();
});

afterEach(() => {
  initEscalationStore(null);
  conn.close();
});

function card(overrides: Partial<StreamingCardRecord> = {}) {
  return {
    id: 'card-1',
    turnRunId: 'turn_1',
    messageId: 'om_card',
    chatId: CHAT_ID,
    sourceJid: CHAT_JID,
    threadId: null,
    status: 'completed',
    ...overrides,
  } as unknown as StreamingCardRecord;
}

function turn(overrides: Partial<ChannelTurnRun> = {}) {
  return {
    id: 'turn_1',
    status: 'completed',
    sourceJid: CHAT_JID,
    chatId: CHAT_ID,
    rootId: null,
    threadId: null,
    correlationId: 'om_question',
    ...overrides,
  } as unknown as ChannelTurnRun;
}

function settings(overrides: Partial<EscalationSettings> = {}) {
  return {
    enabled: true,
    chatIds: [CHAT_ID],
    // The endpoint check lives in the config; the handler posts as given.
    endpoint: `${base}/hook`,
    secret: SECRET,
    ...overrides,
  } satisfies EscalationSettings;
}

function makeHandler(
  overrides: Partial<Parameters<typeof createEscalationHandler>[0]> = {},
) {
  const sendReply = vi.fn(async (_input: any) => ({ messageId: 'om_reply' }));
  const handler = createEscalationHandler({
    accountId: 'acc',
    brand: 'feishu',
    getSettings: () => settings(),
    isTeamModeChat: () => false,
    admitChatJid: (chatId) => (chatId === CHAT_ID ? CHAT_JID : null),
    isSenderAllowed: () => true,
    findCard: (messageId) => (messageId === 'om_card' ? card() : undefined),
    getTurn: (id) => (id === 'turn_1' ? turn() : undefined),
    resolveSource: () => ({
      questionMessageId: 'om_question',
      question: '怎么重置密码？',
      answer: '在设置里重置。',
    }),
    resolveWorkspace: () => ({
      folder: 'support',
      name: '支持',
      chatName: '支持群',
    }),
    resolveContact: async () => ({
      email: 'alice@example.com',
      name: 'Alice',
    }),
    sendReply,
    now: () => new Date('2026-11-06T08:30:00.000Z'),
    ...overrides,
  });
  return { handler, sendReply };
}

const CLICK = {
  cardMessageId: 'om_card',
  cardChatId: CHAT_ID,
  operatorOpenId: 'ou_clicker',
  operatorUnionId: 'on_clicker',
};

describe('a successful click', () => {
  test('answers at once, posts the signed request and replies under the card', async () => {
    respond = (res) =>
      res.end(
        JSON.stringify({ url: 'https://example.com/t/42', message: '已建单' }),
      );
    const { handler, sendReply } = makeHandler();
    const answer = handler.handleClick(CLICK);
    expect(answer.toast.type).toBe('info');
    expect(answer.toast.content).toContain('正在发起');
    await handler.idle();

    expect(received).toHaveLength(1);
    const { headers, body } = received[0];
    expect(headers['x-happyclaw-signature']).toBe(
      signEscalationBody(
        SECRET,
        String(headers['x-happyclaw-timestamp']),
        body,
      ),
    );
    const payload = JSON.parse(body);
    expect(payload).toMatchObject({
      version: 1,
      event: 'escalation.requested',
      idempotency_key: headers['x-happyclaw-idempotency-key'],
      requester: {
        open_id: 'ou_clicker',
        union_id: 'on_clicker',
        email: 'alice@example.com',
        name: 'Alice',
      },
      source: {
        provider: 'feishu',
        chat_id: CHAT_ID,
        chat_name: '支持群',
        question_message_id: 'om_question',
        card_message_id: 'om_card',
        link: expect.stringContaining('openChatId=oc_group'),
      },
      workspace: { folder: 'support', name: '支持' },
      question: '怎么重置密码？',
      answer: '在设置里重置。',
    });
    expect(JSON.stringify(payload)).not.toContain(SECRET);

    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(sendReply.mock.calls[0][0]).toMatchObject({
      cardMessageId: 'om_card',
      text: '已建单\nhttps://example.com/t/42',
      replyInThread: false,
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].turnRunId).toBe('turn_1');
    expect(getEscalationRequest('acc', CHAT_ID, 'turn_1')).toMatchObject({
      status: 'succeeded',
      resultUrl: 'https://example.com/t/42',
    });
  });

  test('a contact lookup failure does not stop the request', async () => {
    const { handler } = makeHandler({ resolveContact: async () => ({}) });
    handler.handleClick(CLICK);
    await handler.idle();
    const payload = JSON.parse(received[0].body);
    expect(payload.requester).toEqual({
      open_id: 'ou_clicker',
      union_id: 'on_clicker',
    });
  });

  test('a card inside a topic replies in the topic', async () => {
    const { handler, sendReply } = makeHandler({
      findCard: () => card({ threadId: 'omt_1' } as any),
    });
    handler.handleClick(CLICK);
    await handler.idle();
    expect(sendReply.mock.calls[0][0].replyInThread).toBe(true);
  });
});

describe('idempotency', () => {
  test('concurrent clicks send one request', async () => {
    const { handler } = makeHandler();
    const first = handler.handleClick(CLICK);
    const second = handler.handleClick({ ...CLICK, operatorOpenId: 'ou_b' });
    expect(first.toast.type).toBe('info');
    expect(second.toast.content).toContain('处理中');
    await handler.idle();
    expect(received).toHaveLength(1);
  });

  test('a clicked-again success replays without a new request', async () => {
    respond = (res) => res.end(JSON.stringify({ message: '已建单' }));
    const { handler, sendReply } = makeHandler();
    handler.handleClick(CLICK);
    await handler.idle();
    const again = handler.handleClick(CLICK);
    expect(again.toast.type).toBe('success');
    await handler.idle();
    expect(received).toHaveLength(1);
    expect(sendReply).toHaveBeenCalledTimes(2);
    expect(sendReply.mock.calls[1][0].text).toBe('已建单');
    // Each reply is its own delivery.
    expect(new Set(delivered.map((d) => d.idempotencyKey)).size).toBe(2);
  });

  test('a failed request is retried with the same key', async () => {
    respond = (res) => {
      res.statusCode = 503;
      res.end();
    };
    const { handler, sendReply } = makeHandler();
    handler.handleClick(CLICK);
    await handler.idle();
    expect(getEscalationRequest('acc', CHAT_ID, 'turn_1')?.status).toBe(
      'unknown',
    );
    expect(sendReply.mock.calls[0][0].text).toContain('结果待确认');

    respond = (res) => res.end(JSON.stringify({ message: '已建单' }));
    handler.handleClick(CLICK);
    await handler.idle();
    expect(received).toHaveLength(2);
    expect(received[1].headers['x-happyclaw-idempotency-key']).toBe(
      received[0].headers['x-happyclaw-idempotency-key'],
    );
    expect(getEscalationRequest('acc', CHAT_ID, 'turn_1')).toMatchObject({
      status: 'succeeded',
      attempts: 2,
    });
  });

  test('a refused request reports the failure and may be retried', async () => {
    respond = (res) => {
      res.statusCode = 403;
      res.end(JSON.stringify({ message: '没有值班权限' }));
    };
    const { handler, sendReply } = makeHandler();
    handler.handleClick(CLICK);
    await handler.idle();
    expect(sendReply.mock.calls[0][0].text).toContain('没有值班权限');
    expect(getEscalationRequest('acc', CHAT_ID, 'turn_1')?.status).toBe(
      'failed',
    );
    expect(handler.handleClick(CLICK).toast.type).toBe('info');
    await handler.idle();
  });
});

describe('clicks that are refused before anything is sent', () => {
  async function refused(
    overrides: Parameters<typeof makeHandler>[0],
    click = CLICK,
  ) {
    const { handler, sendReply } = makeHandler(overrides);
    const answer = handler.handleClick(click);
    await handler.idle();
    expect(answer.toast.type).toBe('warning');
    expect(received).toHaveLength(0);
    expect(sendReply).not.toHaveBeenCalled();
    expect(getEscalationRequest('acc', CHAT_ID, 'turn_1')).toBeUndefined();
    return answer.toast.content;
  }

  test('unknown card', async () => {
    await refused({}, { ...CLICK, cardMessageId: 'om_other' });
  });

  test('a callback whose chat differs from the card', async () => {
    expect(await refused({}, { ...CLICK, cardChatId: 'oc_other' })).toContain(
      '不一致',
    );
  });

  test('a chat outside the whitelist, a disabled or missing setting', async () => {
    await refused({ getSettings: () => settings({ chatIds: ['oc_else'] }) });
    await refused({ getSettings: () => settings({ enabled: false }) });
    await refused({ getSettings: () => settings({ secret: '' }) });
    await refused({ getSettings: () => null });
  });

  test('a chat the account does not serve', async () => {
    await refused({ admitChatJid: () => null });
  });

  test('a team-mode group', async () => {
    expect(await refused({ isTeamModeChat: () => true })).toContain('团队模式');
  });

  test('a sender outside the group audience', async () => {
    expect(await refused({ isSenderAllowed: () => false })).toContain('权限');
  });

  test('a missing operator identity', async () => {
    await refused({}, { ...CLICK, operatorOpenId: '' });
  });

  test('a reply that has not finished', async () => {
    await refused({ findCard: () => card({ status: 'streaming' } as any) });
    await refused({ getTurn: () => turn({ status: 'running' } as any) });
    await refused({ getTurn: () => undefined });
  });

  test('a turn without a findable question or answer', async () => {
    await refused({ resolveSource: () => ({ error: 'missing_question' }) });
  });

  test('a card in a private chat id shape', async () => {
    await refused({ findCard: () => card({ chatId: 'ou_private' } as any) });
  });

  test('the audience is asked with the clicking user', async () => {
    const isSenderAllowed = vi.fn(() => false);
    const { handler } = makeHandler({ isSenderAllowed });
    handler.handleClick(CLICK);
    expect(isSenderAllowed).toHaveBeenCalledWith(CHAT_JID, 'ou_clicker');
  });
});
