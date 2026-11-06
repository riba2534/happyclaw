import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'vitest';

import {
  buildEscalationPayload,
  clipText,
  escalationIdempotencyKey,
  escalationReplyText,
  parseEscalationReply,
  postEscalation,
  signEscalationBody,
  ESCALATION_ANSWER_MAX,
  ESCALATION_QUESTION_MAX,
} from '../src/escalation-webhook.js';

const SECRET = 'test-secret-0123456789abcdef';

interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let base = '';
let received: Received[] = [];
/** What the mock receiver answers next. */
let respond: (res: http.ServerResponse) => void = (res) => res.end();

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
  received = [];
  respond = (res) => res.end();
});

function payload(overrides: Record<string, unknown> = {}) {
  return buildEscalationPayload({
    idempotencyKey: 'esc_key',
    requestedAt: new Date('2026-11-06T08:30:00.000Z'),
    requester: { open_id: 'ou_a', email: 'alice@example.com' },
    chatId: 'oc_abc',
    chatName: '支持群',
    questionMessageId: 'om_q',
    cardMessageId: 'om_card',
    link: 'https://applink.example.com/client/chat/open?openChatId=oc_abc',
    workspace: { folder: 'support', name: '支持' },
    question: '怎么重置密码？',
    answer: '在设置里重置。',
    ...overrides,
  });
}

describe('payload', () => {
  test('has the documented shape and drops empty requester fields', () => {
    const body = payload({
      requester: { open_id: 'ou_a', email: '', name: undefined },
    });
    expect(body).toEqual({
      version: 1,
      event: 'escalation.requested',
      idempotency_key: 'esc_key',
      requested_at: '2026-11-06T08:30:00.000Z',
      requester: { open_id: 'ou_a' },
      source: {
        provider: 'feishu',
        chat_id: 'oc_abc',
        chat_name: '支持群',
        question_message_id: 'om_q',
        card_message_id: 'om_card',
        link: 'https://applink.example.com/client/chat/open?openChatId=oc_abc',
      },
      workspace: { folder: 'support', name: '支持' },
      question: '怎么重置密码？',
      answer: '在设置里重置。',
    });
  });

  test('clips question and answer by code points', () => {
    const body = payload({
      question: '问'.repeat(ESCALATION_QUESTION_MAX + 10),
      answer: '😀'.repeat(ESCALATION_ANSWER_MAX + 10),
    });
    expect(Array.from(body.question)).toHaveLength(ESCALATION_QUESTION_MAX);
    expect(body.question.endsWith('…')).toBe(true);
    expect(Array.from(body.answer)).toHaveLength(ESCALATION_ANSWER_MAX);
    expect(clipText('short', 10)).toBe('short');
  });

  test('the idempotency key is stable and scoped', () => {
    const key = escalationIdempotencyKey('acc', 'oc_1', 'turn_1');
    expect(key).toBe(escalationIdempotencyKey('acc', 'oc_1', 'turn_1'));
    expect(key).toMatch(/^esc_[0-9a-f]{40}$/);
    expect(key).not.toBe(escalationIdempotencyKey('acc2', 'oc_1', 'turn_1'));
    expect(key).not.toBe(escalationIdempotencyKey('acc', 'oc_2', 'turn_1'));
    expect(key).not.toBe(escalationIdempotencyKey('acc', 'oc_1', 'turn_2'));
  });
});

describe('signature', () => {
  test('is sha256= HMAC of "<timestamp>.<body>"', () => {
    const expected = crypto
      .createHmac('sha256', SECRET)
      .update('1793953800.{"a":1}')
      .digest('hex');
    expect(signEscalationBody(SECRET, '1793953800', '{"a":1}')).toBe(
      `sha256=${expected}`,
    );
  });

  test('the receiver can verify what was actually sent', async () => {
    const body = payload();
    const outcome = await postEscalation({
      endpoint: `${base}/hook`,
      secret: SECRET,
      payload: body,
      now: () => 1_793_953_800_123,
    });
    expect(outcome.kind).toBe('succeeded');
    expect(received).toHaveLength(1);
    const { headers, body: raw } = received[0];
    expect(headers['content-type']).toBe('application/json; charset=utf-8');
    expect(headers['x-happyclaw-event']).toBe('escalation.requested');
    expect(headers['x-happyclaw-timestamp']).toBe('1793953800');
    expect(headers['x-happyclaw-idempotency-key']).toBe('esc_key');
    expect(headers['x-happyclaw-signature']).toBe(
      signEscalationBody(SECRET, '1793953800', raw),
    );
    expect(JSON.parse(raw)).toEqual(body);
  });
});

describe('response handling', () => {
  test('a JSON object with url, chat_id and message succeeds', async () => {
    respond = (res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          url: 'https://example.com/tickets/42',
          chat_id: 'oc_zzz',
          message: '已创建工单',
        }),
      );
    };
    const outcome = await postEscalation({
      endpoint: base,
      secret: SECRET,
      payload: payload(),
    });
    expect(outcome).toEqual({
      kind: 'succeeded',
      url: 'https://example.com/tickets/42',
      chatId: 'oc_zzz',
      message: '已创建工单',
    });
    expect(escalationReplyText(outcome)).toBe(
      '已创建工单\nhttps://example.com/tickets/42',
    );
  });

  test('an empty 2xx body succeeds with the default text', async () => {
    respond = (res) => {
      res.statusCode = 204;
      res.end();
    };
    const outcome = await postEscalation({
      endpoint: base,
      secret: SECRET,
      payload: payload(),
    });
    expect(outcome).toEqual({ kind: 'succeeded' });
    expect(escalationReplyText(outcome)).toBe('已发起处理。');
  });

  test.each([
    ['not json', 'oops'],
    ['an array', '[]'],
    ['an http url', JSON.stringify({ url: 'http://example.com/x' })],
    [
      'a url with credentials',
      JSON.stringify({ url: 'https://u:p@example.com' }),
    ],
    ['a bad chat id', JSON.stringify({ chat_id: 'ou_nope' })],
    [
      'a message that is too long',
      JSON.stringify({ message: 'x'.repeat(501) }),
    ],
    ['a non-string message', JSON.stringify({ message: 5 })],
  ])('2xx with %s is unknown, never partially trusted', async (_name, text) => {
    respond = (res) => res.end(text);
    const outcome = await postEscalation({
      endpoint: base,
      secret: SECRET,
      payload: payload(),
    });
    expect(outcome.kind).toBe('unknown');
  });

  test('an oversized body is unknown', async () => {
    respond = (res) => res.end('x'.repeat(70 * 1024));
    const outcome = await postEscalation({
      endpoint: base,
      secret: SECRET,
      payload: payload(),
    });
    expect(outcome).toMatchObject({ kind: 'unknown' });
  });

  test.each([400, 401, 403, 404, 409, 422, 429])(
    '%i means the receiver refused: failed',
    async (status) => {
      respond = (res) => {
        res.statusCode = status;
        res.end(JSON.stringify({ message: '没有权限' }));
      };
      const outcome = await postEscalation({
        endpoint: base,
        secret: SECRET,
        payload: payload(),
      });
      expect(outcome).toEqual({
        kind: 'failed',
        reason: `HTTP ${status}`,
        message: '没有权限',
      });
      expect(escalationReplyText(outcome)).toContain('发起失败：没有权限');
    },
  );

  test.each([408, 500, 502, 503])(
    '%i may have taken effect: unknown',
    async (status) => {
      respond = (res) => {
        res.statusCode = status;
        res.end('busy');
      };
      const outcome = await postEscalation({
        endpoint: base,
        secret: SECRET,
        payload: payload(),
      });
      expect(outcome).toEqual({ kind: 'unknown', reason: `HTTP ${status}` });
    },
  );

  test('redirects are not followed', async () => {
    respond = (res) => {
      res.statusCode = 302;
      res.setHeader('location', `${base}/elsewhere`);
      res.end();
    };
    const outcome = await postEscalation({
      endpoint: base,
      secret: SECRET,
      payload: payload(),
    });
    expect(outcome.kind).toBe('unknown');
    expect(received).toHaveLength(1);
  });

  test('a receiver that never answers times out as unknown', async () => {
    respond = () => undefined;
    const outcome = await postEscalation({
      endpoint: base,
      secret: SECRET,
      payload: payload(),
      timeoutMs: 100,
    });
    expect(outcome).toEqual({ kind: 'unknown', reason: '请求超时' });
  });

  test('a connection error is unknown and leaks nothing', async () => {
    const outcome = await postEscalation({
      endpoint: 'http://127.0.0.1:9/hook',
      secret: SECRET,
      payload: payload(),
      timeoutMs: 2_000,
    });
    expect(outcome.kind).toBe('unknown');
    expect(JSON.stringify(outcome)).not.toContain(SECRET);
  });
});

describe('reply parsing', () => {
  test('strips control characters from the message', () => {
    expect(
      parseEscalationReply(JSON.stringify({ message: 'a\u0000b\u0007c' })),
    ).toEqual({ message: 'abc' });
  });

  test('null fields count as absent', () => {
    expect(
      parseEscalationReply(
        JSON.stringify({ url: null, chat_id: null, message: null }),
      ),
    ).toEqual({});
  });

  test('the reply texts', () => {
    expect(
      escalationReplyText({ kind: 'failed', reason: 'HTTP 400' }),
    ).toContain('重试');
    expect(escalationReplyText({ kind: 'unknown', reason: 'x' })).toContain(
      '结果待确认',
    );
  });
});
