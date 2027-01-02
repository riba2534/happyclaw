// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { wsManager, WS_RESUME_ACK_TIMEOUT_MS } from '../../api/ws';
import { subscribeChatRefresh } from './chat-refresh';

const chat = vi.hoisted(() => ({
  agentMessages: {},
  refreshAgentMessages: vi.fn(async (): Promise<void> => undefined),
  loadAgents: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('../../stores/chat', () => ({
  useChatStore: { getState: () => chat },
}));

class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static latest: Socket;
  readyState = Socket.CONNECTING;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;

  constructor() {
    Socket.latest = this;
  }

  open() {
    this.readyState = Socket.OPEN;
    this.onopen?.();
  }

  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }

  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function ack(gap: boolean, latestSeq = 0) {
  Socket.latest.receive({
    type: 'ws_resume_ack',
    streamId: 's',
    latestSeq,
    gap,
  });
}

function reconnect() {
  Socket.latest.close();
  wsManager.connect();
  Socket.latest.open();
}

let unsubscribe: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  vi.clearAllMocks();
  unsubscribe = subscribeChatRefresh('web:g', 'a');
  wsManager.connect();
  Socket.latest.open();
  ack(false);
});

afterEach(() => {
  unsubscribe();
  wsManager.disconnect();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function expectNoRefresh() {
  expect(chat.refreshAgentMessages).not.toHaveBeenCalled();
  expect(chat.loadAgents).not.toHaveBeenCalled();
}

function expectResync() {
  expect(chat.refreshAgentMessages).toHaveBeenCalledTimes(1);
  expect(chat.refreshAgentMessages).toHaveBeenCalledWith('web:g', 'a');
  expect(chat.loadAgents).toHaveBeenCalledTimes(1);
  expect(chat.loadAgents).toHaveBeenCalledWith('web:g', { force: true });
}

describe('ChatView reconnect refresh', () => {
  test('complete replay only switches the poll back to 30 seconds', async () => {
    expectNoRefresh();
    reconnect();
    expectNoRefresh();
    Socket.latest.receive({ type: 'new_message', seq: 1 });
    Socket.latest.receive({ type: 'agent_status', seq: 2 });
    ack(false, 2);
    await vi.advanceTimersByTimeAsync(29_999);
    expectNoRefresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(chat.refreshAgentMessages).toHaveBeenCalledTimes(1);
    expect(chat.loadAgents).not.toHaveBeenCalled();
  });

  test('a gap immediately refreshes both and leaves one poll chain', async () => {
    reconnect();
    expectNoRefresh();
    ack(true, 3);
    expectResync();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(chat.refreshAgentMessages).toHaveBeenCalledTimes(2);
    expect(chat.loadAgents).toHaveBeenCalledTimes(1);
  });

  test('a server restart refreshes both on the new stream', () => {
    reconnect();
    expectNoRefresh();
    Socket.latest.receive({
      type: 'ws_resume_ack',
      streamId: 'new',
      latestSeq: 0,
      gap: true,
    });
    expectResync();
  });

  test('a cursorless reconnect refreshes both immediately', () => {
    wsManager.disconnect();
    wsManager.connect();
    Socket.latest.open();
    expectNoRefresh();
    reconnect();
    expectResync();
    ack(false);
    expectResync();
  });

  test('a missing ack refreshes both only at the deadline', () => {
    reconnect();
    vi.advanceTimersByTime(WS_RESUME_ACK_TIMEOUT_MS - 1);
    expectNoRefresh();
    vi.advanceTimersByTime(1);
    expectResync();
  });

  test('a live sequence gap also refreshes both', () => {
    Socket.latest.receive({ type: 'new_message', seq: 2 });
    expectResync();
  });

  test('a gap during an offline poll queues one fresh poll', async () => {
    let finish!: () => void;
    chat.refreshAgentMessages.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    Socket.latest.close();
    vi.advanceTimersByTime(2000);
    expect(chat.refreshAgentMessages).toHaveBeenCalledTimes(1);
    Socket.latest.open();
    ack(true, 2);
    expectResync();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.refreshAgentMessages).toHaveBeenCalledTimes(2);
  });

  test('without an open session only the workspace list needs resync', () => {
    unsubscribe();
    unsubscribe = subscribeChatRefresh('web:g', null);
    reconnect();
    ack(true);
    expect(chat.refreshAgentMessages).not.toHaveBeenCalled();
    expect(chat.loadAgents).toHaveBeenCalledTimes(1);
  });
});
