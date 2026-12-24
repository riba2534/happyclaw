/**
 * Telegram long polling against a fake Bot API server, with grammY's real
 * polling loop. Each case is a way the channel went quiet in production:
 * idle polls looking stalled, bot.stop() failing while the network is down,
 * a handler that never returns, and grammY's own setup backoff.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

interface FakeRequest {
  method: string;
  payload: Record<string, unknown>;
}

const server = vi.hoisted(() => ({
  networkDown: false,
  /** Updates waiting for the next getUpdates. */
  queue: [] as unknown[],
  nextUpdateId: 1,
  /** Long polls (calls carrying `timeout`) currently held open. */
  activeLongPolls: 0,
  maxActiveLongPolls: 0,
  okLongPolls: 0,
  requests: [] as FakeRequest[],
  wake: null as (() => void) | null,
}));

function jsonResponse(body: unknown) {
  return { json: async () => body };
}

function abortError(): Error {
  const err = new Error('This operation was aborted');
  err.name = 'AbortError';
  return err;
}

/** Answers a Bot API call the way Telegram would, after 50ms of latency. */
async function fakeFetch(
  url: string,
  init: { body?: string; signal?: AbortSignal },
) {
  const method = String(url).split('/').pop() ?? '';
  const payload = init.body ? JSON.parse(init.body) : {};
  server.requests.push({ method, payload });
  const signal = init.signal;
  const wait = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(abortError());
      });
    });

  if (server.networkDown) throw new TypeError('fetch failed');
  await wait(50);
  if (server.networkDown) throw new TypeError('fetch failed');

  switch (method) {
    case 'getMe':
      return jsonResponse({
        ok: true,
        result: {
          id: 42,
          is_bot: true,
          first_name: 'Bot',
          username: 'test_bot',
        },
      });
    case 'deleteWebhook':
      return jsonResponse({ ok: true, result: true });
    case 'sendMessage':
      return jsonResponse({
        ok: true,
        result: { message_id: 1, date: 0, chat: { id: 7, type: 'private' } },
      });
    case 'getUpdates':
      break;
    default:
      return jsonResponse({ ok: true, result: true });
  }

  const offset = Number(payload.offset ?? 0);
  server.queue = server.queue.filter(
    (u) => (u as { update_id: number }).update_id >= offset,
  );
  if (payload.timeout === undefined) {
    // bot.stop()'s confirming call.
    return jsonResponse({ ok: true, result: [] });
  }
  if (server.activeLongPolls > 0) {
    return jsonResponse({
      ok: false,
      error_code: 409,
      description:
        'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running',
    });
  }
  server.activeLongPolls += 1;
  server.maxActiveLongPolls = Math.max(
    server.maxActiveLongPolls,
    server.activeLongPolls,
  );
  try {
    if (server.queue.length === 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, Number(payload.timeout) * 1000);
        server.wake = () => {
          clearTimeout(timer);
          resolve();
        };
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(abortError());
        });
      });
      server.wake = null;
      await wait(50);
    }
    if (server.networkDown) throw new TypeError('fetch failed');
    server.okLongPolls += 1;
    return jsonResponse({ ok: true, result: server.queue.slice() });
  } finally {
    server.activeLongPolls -= 1;
  }
}

vi.mock('grammy', async (importOriginal) => {
  const real = await importOriginal<typeof import('grammy')>();
  class Bot extends real.Bot {
    constructor(
      token: string,
      config?: ConstructorParameters<typeof real.Bot>[1],
    ) {
      super(token, {
        ...config,
        client: {
          ...config?.client,
          fetch: fakeFetch as unknown as typeof fetch,
        },
      });
    }
  }
  return { ...real, Bot };
});

const log = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../src/logger.js', () => ({ logger: log }));

const { createTelegramConnection } = await import('../src/telegram.js');

function pushPairMessage(code: string): void {
  const updateId = server.nextUpdateId++;
  server.queue.push({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: 7, type: 'private', first_name: 'Owner' },
      from: { id: 7, is_bot: false, first_name: 'Owner' },
      text: `/pair ${code}`,
    },
  });
  server.wake?.();
}

function logged(fn: typeof log.warn, message: string): number {
  return fn.mock.calls.filter((call) => call.includes(message)).length;
}

const STALLED = 'Telegram polling stalled; restarting long poll';
const STARTED = 'Telegram bot started';

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

describe('Telegram long polling recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(server, {
      networkDown: false,
      queue: [],
      nextUpdateId: 1,
      activeLongPolls: 0,
      maxActiveLongPolls: 0,
      okLongPolls: 0,
      requests: [],
      wake: null,
    });
    for (const fn of Object.values(log)) fn.mockClear();
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.useRealTimers();
  });

  async function disconnect(connection: {
    disconnect(): Promise<void>;
  }): Promise<void> {
    const done = connection.disconnect();
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
  }

  async function connect(
    onPairAttempt = vi.fn(async () => false),
    ignoreMessagesBefore?: number,
  ) {
    const connection = createTelegramConnection({ botToken: '1:test' });
    const connecting = connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      onPairAttempt,
      ignoreMessagesBefore,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await connecting).toBe(true);
    return connection;
  }

  test('an idle chat is not mistaken for a stalled poll', async () => {
    const connection = await connect();
    await vi.advanceTimersByTimeAsync(20 * 60_000);

    expect(logged(log.warn, STALLED)).toBe(0);
    expect(logged(log.info, STARTED)).toBe(1);
    // Every idle long poll completes instead of timing out client-side.
    expect(server.okLongPolls).toBeGreaterThan(40);
    await disconnect(connection);
  });

  test('a network outage, including during bot.stop(), recovers on its own', async () => {
    const onPairAttempt = vi.fn(async () => false);
    const connection = await connect(onPairAttempt);

    server.networkDown = true;
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(connection.isConnected()).toBe(false);

    server.networkDown = false;
    // Within one forced-reconnect period (5 minutes) plus slack.
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(connection.isConnected()).toBe(true);

    pushPairMessage('123456');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onPairAttempt).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
    expect(server.maxActiveLongPolls).toBe(1);
    await disconnect(connection);
  });

  test('a handler that never returns does not stop later messages', async () => {
    const onPairAttempt = vi
      .fn<(jid: string, chatName: string, code: string) => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>(() => {}))
      .mockResolvedValue(false);
    const connection = await connect(onPairAttempt);

    pushPairMessage('111111');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onPairAttempt).toHaveBeenCalledTimes(1);

    pushPairMessage('222222');
    // Stall threshold (2 minutes) + bounded wait for the old loop + restart.
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(onPairAttempt).toHaveBeenCalledTimes(2);
    expect(onPairAttempt.mock.calls[1][2]).toBe('222222');
    expect(connection.isConnected()).toBe(true);
    expect(server.maxActiveLongPolls).toBe(1);
    expect(unhandled).toEqual([]);
    await disconnect(connection);
  });

  /** A handler whose first message hangs until `release` is called. */
  function stuckOnFirstMessage() {
    let release!: () => void;
    const codes: string[] = [];
    const handler = vi.fn(async (...args: unknown[]) => {
      codes.push(String(args[2]));
      if (codes.length === 1) {
        await new Promise<void>((resolve) => (release = resolve));
      }
      return false;
    });
    return { codes, handler, release: () => release() };
  }

  const replies = () =>
    server.requests.filter((request) => request.method === 'sendMessage')
      .length;

  test('a handler that returns after its Bot was replaced delivers nothing twice', async () => {
    const stuck = stuckOnFirstMessage();
    const connection = await connect(stuck.handler);
    // One batch: the old loop holds the rest of it behind the stuck handler.
    for (const code of ['111111', '222222', '333333']) pushPairMessage(code);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stuck.codes).toEqual(['111111']);

    // The replacement takes over the rest, which Telegram sends again.
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(stuck.codes).toEqual(['111111', '222222', '333333']);

    // The old loop goes on with the batch it holds, then ends.
    stuck.release();
    await vi.advanceTimersByTimeAsync(60_000);
    pushPairMessage('444444');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stuck.codes).toEqual(['111111', '222222', '333333', '444444']);
    expect(replies()).toBe(4);
    expect(connection.isConnected()).toBe(true);
    expect(server.maxActiveLongPolls).toBe(1);
    expect(unhandled).toEqual([]);
    await disconnect(connection);
  });

  test('a reload does not wait for a stuck handler, and loses or repeats no message', async () => {
    const stuck = stuckOnFirstMessage();
    const connection = await connect(stuck.handler);
    for (const code of ['111111', '222222']) pushPairMessage(code);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stuck.codes).toEqual(['111111']);

    let disconnected = false;
    const reloadedAt = Date.now();
    void connection.disconnect().then(() => {
      disconnected = true;
    });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(disconnected).toBe(true);
    expect(connection.isConnected()).toBe(false);

    // The new connection leaves older messages to the batch still held.
    const reloaded = await connect(stuck.handler, reloadedAt);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stuck.codes).toEqual(['111111']);
    stuck.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stuck.codes).toEqual(['111111', '222222']);

    pushPairMessage('333333');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stuck.codes).toEqual(['111111', '222222', '333333']);
    expect(replies()).toBe(3);
    expect(connection.isConnected()).toBe(false);
    expect(server.maxActiveLongPolls).toBe(1);
    expect(unhandled).toEqual([]);
    await disconnect(reloaded);
  });

  test('bot.stop() failing on the network is not an unhandled rejection', async () => {
    const connection = await connect();
    server.networkDown = true;
    // The stall watchdog or the forced reconnect calls bot.stop() while
    // every request fails.
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(unhandled).toEqual([]);
    server.networkDown = false;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(connection.isConnected()).toBe(true);
    await disconnect(connection);
  });
});
