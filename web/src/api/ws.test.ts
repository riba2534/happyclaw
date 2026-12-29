// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  closeCalls = 0;

  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  receive(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  /** Closed while the page was frozen; the close event is not delivered yet. */
  dieQuietly() {
    this.readyState = FakeSocket.CLOSED;
  }

  close() {
    this.closeCalls++;
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code: 1006 });
  }

  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
}

type Manager = (typeof import('./ws'))['wsManager'];
type Ws = typeof import('./ws');
let ws: Ws;
let manager: Manager;

const sockets = () => FakeSocket.instances;
const latest = () => sockets()[sockets().length - 1];

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.instances = [];
  // A fresh manager per test; each import installs its own listeners.
  vi.resetModules();
  ws = await import('./ws');
  manager = ws.wsManager;
});

afterEach(() => {
  manager.disconnect();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('wsManager', () => {
  test('abandons a handshake that never completes and retries', () => {
    manager.connect();
    const first = latest();
    vi.advanceTimersByTime(ws.WS_HANDSHAKE_TIMEOUT_MS - 1);
    expect(first.closeCalls).toBe(0);

    vi.advanceTimersByTime(1);
    expect(first.closeCalls).toBe(1);
    // Retry follows the usual backoff (1s ±30%).
    vi.advanceTimersByTime(1300);
    expect(sockets()).toHaveLength(2);
  });

  test('a handshake that completes in time is kept', () => {
    manager.connect();
    latest().open();
    vi.advanceTimersByTime(ws.WS_HANDSHAKE_TIMEOUT_MS * 2);
    expect(sockets()).toHaveLength(1);
    expect(latest().closeCalls).toBe(0);
  });

  test('going offline does not cancel the pending reconnect', () => {
    manager.connect();
    latest().open();
    latest().close();
    window.dispatchEvent(new Event('offline'));
    vi.advanceTimersByTime(1300);
    expect(sockets()).toHaveLength(2);
  });

  test('coming online reconnects at once instead of waiting out the backoff', () => {
    manager.connect();
    latest().close();
    expect(sockets()).toHaveLength(1);
    window.dispatchEvent(new Event('online'));
    expect(sockets()).toHaveLength(2);
  });

  test('back in the foreground, a socket that died unreported is replaced and resynced', () => {
    const connected = vi.fn();
    const disconnected = vi.fn();
    manager.on('connected', connected);
    manager.on('disconnected', disconnected);
    manager.connect();
    const dead = latest();
    dead.open();
    expect(connected).toHaveBeenLastCalledWith({ reconnect: false });

    setVisibility('hidden');
    dead.dieQuietly();
    setVisibility('visible');

    expect(sockets()).toHaveLength(2);
    // Its close event, delivered late, is not reported as a new outage.
    dead.onclose?.({ code: 1006 });
    expect(disconnected).not.toHaveBeenCalled();
    latest().open();
    expect(connected).toHaveBeenLastCalledWith({
      reconnect: true,
      resuming: false,
    });
  });

  test('back after a long absence, an open socket that answers the ping is kept', () => {
    manager.connect();
    latest().open();
    setVisibility('hidden');
    vi.advanceTimersByTime(10 * 60_000);
    setVisibility('visible');
    expect(latest().sent).toEqual([JSON.stringify({ type: 'ping' })]);
    latest().receive({ type: 'pong' });
    vi.advanceTimersByTime(ws.WS_PROBE_TIMEOUT_MS + 100);
    expect(sockets()).toHaveLength(1);
    expect(latest().closeCalls).toBe(0);
  });

  test('back after a long absence, an open socket that stays silent is replaced and resynced', () => {
    const connected = vi.fn();
    const disconnected = vi.fn();
    manager.on('connected', connected);
    manager.on('disconnected', disconnected);
    manager.connect();
    const stale = latest();
    stale.open();
    setVisibility('hidden');
    vi.advanceTimersByTime(5 * 60_000);
    setVisibility('visible');
    // Resume events arriving together send one ping.
    window.dispatchEvent(new Event('online'));
    expect(stale.sent).toHaveLength(1);
    vi.advanceTimersByTime(ws.WS_PROBE_TIMEOUT_MS + 100);
    expect(stale.closeCalls).toBe(1);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(2);
    latest().open();
    expect(connected).toHaveBeenLastCalledWith({
      reconnect: true,
      resuming: false,
    });
  });

  test('a short trip to the background does not probe', () => {
    manager.connect();
    latest().open();
    setVisibility('hidden');
    vi.advanceTimersByTime(ws.WS_PROBE_AFTER_HIDDEN_MS - 1000);
    setVisibility('visible');
    expect(latest().sent).toEqual([]);
  });

  test('a pending handshake is left alone and keeps its first-open meaning', () => {
    const connected = vi.fn();
    manager.on('connected', connected);
    manager.connect();
    setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    expect(sockets()).toHaveLength(1);
    latest().open();
    expect(connected).toHaveBeenCalledWith({ reconnect: false });
  });

  test('back in the foreground, a closed socket reconnects without waiting', () => {
    manager.connect();
    latest().open();
    latest().close();
    setVisibility('visible');
    expect(sockets()).toHaveLength(2);
  });

  test('a page restored from the back/forward cache reconnects a dead socket', () => {
    manager.connect();
    latest().open();
    latest().dieQuietly();
    const firstLoad = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(firstLoad, 'persisted', { value: false });
    window.dispatchEvent(firstLoad);
    expect(sockets()).toHaveLength(1);

    const restored = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(restored, 'persisted', { value: true });
    window.dispatchEvent(restored);
    expect(sockets()).toHaveLength(2);
  });

  test('resume events arriving together open one socket, not one each', () => {
    manager.connect();
    latest().open();
    latest().dieQuietly();
    const restored = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(restored, 'persisted', { value: true });
    window.dispatchEvent(restored);
    window.dispatchEvent(new Event('online'));
    setVisibility('visible');
    expect(sockets()).toHaveLength(2);
    expect(latest().closeCalls).toBe(0);
  });

  test('reconnect attempts back off 1s, 2s, 4s… up to 30s, one at a time', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter
    manager.connect();
    latest().close();
    const gaps: number[] = [];
    for (let i = 0; i < 7; i++) {
      const count = sockets().length;
      let waited = 0;
      while (sockets().length === count) {
        vi.advanceTimersByTime(100);
        waited += 100;
      }
      expect(sockets()).toHaveLength(count + 1);
      gaps.push(waited);
      latest().close();
    }
    expect(gaps).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    vi.mocked(Math.random).mockRestore();
  });

  test('the browser going offline pings an open socket, and keeps it if it answers', () => {
    const disconnected = vi.fn();
    manager.on('disconnected', disconnected);
    manager.connect();
    latest().open();
    window.dispatchEvent(new Event('offline'));
    // Online while the probe is out reuses it.
    window.dispatchEvent(new Event('online'));
    expect(latest().sent).toEqual([JSON.stringify({ type: 'ping' })]);
    latest().receive({ type: 'pong' });
    vi.advanceTimersByTime(ws.WS_PROBE_TIMEOUT_MS);
    expect(sockets()).toHaveLength(1);
    expect(disconnected).not.toHaveBeenCalled();
  });

  test('an answer from before the browser went offline does not keep the socket', () => {
    const disconnected = vi.fn();
    manager.on('disconnected', disconnected);
    manager.connect();
    const stale = latest();
    stale.open();
    window.dispatchEvent(new Event('online'));
    stale.receive({ type: 'pong' });
    vi.advanceTimersByTime(1000);
    // The probe the online event sent is still out, already answered.
    window.dispatchEvent(new Event('offline'));
    expect(stale.sent).toEqual([
      JSON.stringify({ type: 'ping' }),
      JSON.stringify({ type: 'ping' }),
    ]);
    vi.advanceTimersByTime(ws.WS_PROBE_TIMEOUT_MS);
    expect(stale.closeCalls).toBe(1);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(2);
  });

  test('the browser going offline replaces an open socket that stays silent', () => {
    const disconnected = vi.fn();
    manager.on('disconnected', disconnected);
    manager.connect();
    const stale = latest();
    stale.open();
    window.dispatchEvent(new Event('offline'));
    vi.advanceTimersByTime(ws.WS_PROBE_TIMEOUT_MS - 1);
    expect(disconnected).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stale.closeCalls).toBe(1);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(2);
  });

  test('the browser going offline with no socket wanted does nothing', () => {
    window.dispatchEvent(new Event('offline'));
    vi.advanceTimersByTime(60_000);
    expect(sockets()).toHaveLength(0);
  });

  test('stays down after disconnect() even when the page returns', () => {
    manager.connect();
    latest().open();
    manager.disconnect();
    setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(60_000);
    expect(sockets()).toHaveLength(1);
  });

  test('a throwing handler does not stop the others', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const after = vi.fn();
    manager.on('task_notification', () => {
      throw new Error('boom');
    });
    manager.on('task_notification', after);
    manager.connect();
    latest().open();
    latest().receive({ type: 'task_notification', id: 1 });
    expect(after).toHaveBeenCalledWith({ type: 'task_notification', id: 1 });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('WebSocket resume', () => {
  const query = () => new URLSearchParams(latest().url.split('?')[1]);

  function ack(latestSeq: number, gap = false, streamId = 's1') {
    latest().receive({
      type: 'ws_resume_ack',
      streamId,
      latestSeq,
      gap,
    });
  }

  function reconnect() {
    latest().close();
    manager.connect();
    latest().open();
  }

  function start(seq = 0) {
    const resync = vi.fn();
    manager.on('resync', resync);
    manager.connect();
    latest().open();
    ack(seq);
    return resync;
  }

  test('opts in on first open and resumes from the highest valid seq', () => {
    const connected = vi.fn();
    manager.on('connected', connected);
    const resync = start(4);
    expect(latest().url).toMatch(/\/ws\?resume=1$/);
    expect(connected).toHaveBeenCalledWith({ reconnect: false });
    latest().receive({ type: 'new_message', seq: 5 });
    for (const seq of [5, 3, -1, 6.5, '7', null, Number.MAX_SAFE_INTEGER + 1]) {
      latest().receive({ type: 'new_message', seq });
    }
    latest().receive({ type: 'pong' });
    reconnect();
    expect(query().toString()).toBe('resume=1&afterSeq=5&streamId=s1');
    expect(connected).toHaveBeenLastCalledWith({
      reconnect: true,
      resuming: true,
    });
    expect(resync).not.toHaveBeenCalled();
  });

  test('a clean ack releases replay in order, then snapshots, then resumed', () => {
    const resync = start();
    const events: string[] = [];
    manager.on('run_started', (frame) => events.push(frame.runId));
    manager.on('new_message', (frame) => events.push(frame.message.id));
    manager.on('active_run_snapshot', () => events.push('runs'));
    manager.on('stream_snapshot', () => events.push('stream'));
    manager.on('resumed', () => events.push('resumed'));
    reconnect();
    expect(query().get('afterSeq')).toBe('0');
    latest().receive({ type: 'active_run_snapshot', runs: [] });
    latest().receive({ type: 'run_started', seq: 1, runId: 'old' });
    latest().receive({ type: 'new_message', seq: 2, message: { id: 'm2' } });
    latest().receive({ type: 'stream_snapshot' });
    expect(events).toEqual([]);
    ack(2);
    expect(events).toEqual(['old', 'm2', 'runs', 'stream', 'resumed']);
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
    expect(resync).not.toHaveBeenCalled();
    reconnect();
    expect(query().get('afterSeq')).toBe('2');
  });

  test('an evicted first message cannot be skipped by the REST cursor', () => {
    const resync = start();
    const message = vi.fn();
    manager.on('new_message', message);
    reconnect();
    latest().receive({ type: 'new_message', seq: 2 });
    expect(message).not.toHaveBeenCalled();
    expect(resync).not.toHaveBeenCalled();
    ack(2, true);
    expect(message).not.toHaveBeenCalled();
    expect(resync).toHaveBeenCalledTimes(1);
    latest().receive({ type: 'new_message', seq: 3 });
    expect(message).toHaveBeenCalledTimes(1);
    expect(message).toHaveBeenCalledWith({ type: 'new_message', seq: 3 });
  });

  test.each([
    'gap',
    'changed stream',
    'invalid ack',
    'missing tail',
    'timeout',
  ])(
    '%s discards even contiguous replay but applies snapshots before resync',
    (failure) => {
      start();
      const events: string[] = [];
      for (const type of [
        'new_message',
        'active_run_snapshot',
        'resumed',
        'resync',
      ]) {
        manager.on(type, () => events.push(type));
      }
      reconnect();
      latest().receive({ type: 'active_run_snapshot', runs: [] });
      latest().receive({ type: 'new_message', seq: 1 });
      expect(events).toEqual([]);
      if (failure === 'gap') ack(1, true);
      if (failure === 'changed stream') ack(1, false, 's2');
      if (failure === 'invalid ack') ack(-1);
      if (failure === 'missing tail') ack(2);
      vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
      expect(events).toEqual(['active_run_snapshot', 'resync']);
    },
  );

  test('closing mid-replay retries from the last applied frame only', () => {
    const resync = start(1);
    const message = vi.fn();
    const snapshot = vi.fn();
    manager.on('new_message', message);
    manager.on('active_run_snapshot', snapshot);
    reconnect();
    const old = latest();
    old.receive({ type: 'active_run_snapshot', runs: [] });
    old.receive({ type: 'new_message', seq: 2, id: 'discard' });
    reconnect();
    expect(query().get('afterSeq')).toBe('1');
    latest().receive({ type: 'new_message', seq: 2, id: 'keep' });
    old.onclose?.({ code: 1006 });
    ack(2);
    expect(snapshot).not.toHaveBeenCalled();
    expect(message).toHaveBeenCalledTimes(1);
    expect(message).toHaveBeenCalledWith({
      type: 'new_message',
      seq: 2,
      id: 'keep',
    });
    expect(resync).not.toHaveBeenCalled();
  });

  test('a gap reloads once and adopts latestSeq even without replay', () => {
    const resumed = vi.fn();
    manager.on('resumed', resumed);
    const resync = start(4);
    reconnect();
    ack(9, true);
    expect(resumed).not.toHaveBeenCalled();
    expect(resync).toHaveBeenCalledWith({ reconnect: true });
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    reconnect();
    expect(query().get('afterSeq')).toBe('9');
  });

  test('a changed stream resets the sequence even if gap is false', () => {
    const resync = start(12);
    reconnect();
    ack(1, false, 'new&stream');
    expect(resync).toHaveBeenCalledTimes(1);
    reconnect();
    expect(query().get('streamId')).toBe('new&stream');
    expect(query().get('afterSeq')).toBe('1');
  });

  test('a failed first handshake needs immediate resync without a cursor', () => {
    const connected = vi.fn();
    const resync = vi.fn();
    manager.on('connected', connected);
    manager.on('resync', resync);
    manager.connect();
    reconnect();
    expect(query().toString()).toBe('resume=1');
    expect(connected).toHaveBeenCalledWith({
      reconnect: true,
      resuming: false,
    });
    expect(resync).toHaveBeenCalledTimes(1);
    ack(3);
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test('timeout closes the socket and immediately retries without a cursor', () => {
    const resync = start(1);
    const disconnected = vi.fn();
    const connected = vi.fn();
    reconnect();
    const old = latest();
    manager.on('disconnected', disconnected);
    manager.on('connected', connected);
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS - 1);
    expect(resync).not.toHaveBeenCalled();
    expect(old.closeCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(old.closeCalls).toBe(1);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(3);
    expect(query().toString()).toBe('resume=1');
    latest().open();
    expect(connected).toHaveBeenCalledWith({
      reconnect: true,
      resuming: false,
    });
    // The cursorless open also covers changes during the new handshake.
    expect(resync).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
    expect(sockets()).toHaveLength(3);
  });

  test('late replay and ack from a timed-out socket cannot affect its replacement', () => {
    const resync = start(1);
    const message = vi.fn();
    manager.on('new_message', message);
    reconnect();
    const old = latest();
    old.receive({ type: 'new_message', seq: 2 });
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
    old.receive({ type: 'new_message', seq: 3 });
    expect(message).not.toHaveBeenCalled();
    expect(resync).toHaveBeenCalledTimes(1);
    latest().open();
    ack(0, false, 'fresh');
    old.receive({ type: 'new_message', seq: 4 });
    old.receive({
      type: 'ws_resume_ack',
      streamId: 's1',
      latestSeq: 4,
      gap: false,
    });
    old.onclose?.({ code: 1006 });
    expect(message).not.toHaveBeenCalled();
    expect(resync).toHaveBeenCalledTimes(2);
    latest().receive({ type: 'new_message', seq: 1 });
    expect(message).toHaveBeenCalledTimes(1);
    reconnect();
    expect(query().toString()).toBe('resume=1&afterSeq=1&streamId=fresh');
  });

  test('a malformed ack cannot establish a trusted cursor', () => {
    const resync = start();
    reconnect();
    ack(-1);
    expect(resync).toHaveBeenCalledTimes(1);
    reconnect();
    expect(query().toString()).toBe('resume=1');
    ack(1, false, '');
    reconnect();
    expect(query().toString()).toBe('resume=1');
  });

  test('a live sequence jump reloads immediately and keeps delivering frames', () => {
    const resync = start(3);
    const message = vi.fn();
    manager.on('new_message', message);
    latest().receive({ type: 'new_message', seq: 5 });
    expect(resync).toHaveBeenCalledWith({ reconnect: false });
    latest().receive({ type: 'new_message', seq: 6 });
    expect(message).toHaveBeenCalledTimes(2);
    expect(resync).toHaveBeenCalledTimes(1);
    reconnect();
    expect(query().get('afterSeq')).toBe('6');
  });

  test('a replay jump forces one resync even with a clean ack', () => {
    const resync = start(1);
    const message = vi.fn();
    manager.on('new_message', message);
    reconnect();
    latest().receive({ type: 'new_message', seq: 3 });
    latest().receive({ type: 'new_message', seq: 6 });
    ack(6);
    expect(message).not.toHaveBeenCalled();
    expect(resync).toHaveBeenCalledTimes(1);
    reconnect();
    expect(query().get('afterSeq')).toBe('6');
  });

  test('losing the socket after a replay jump cannot hide the gap', () => {
    const resync = start(1);
    reconnect();
    latest().receive({ type: 'new_message', seq: 3 });
    reconnect();
    expect(query().toString()).toBe('resume=1');
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
    expect(resync).toHaveBeenCalledTimes(1);
  });

  test('a replaced socket cannot change the new cursor or cancel its timeout', () => {
    const resync = start(2);
    reconnect();
    const old = latest();
    vi.advanceTimersByTime(1000);
    old.dieQuietly();
    manager.connect();
    latest().open();
    old.receive({ type: 'ws_resume_ack', streamId: 'old', latestSeq: 50 });
    old.onclose?.({ code: 1006 });
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS - 1);
    expect(resync).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(4);
    expect(query().toString()).toBe('resume=1');
  });

  test('disconnect clears open and failure history, cursor and pending ack', () => {
    const connected = vi.fn();
    const resync = vi.fn();
    manager.on('connected', connected);
    manager.on('resync', resync);
    manager.connect();
    reconnect();
    ack(7);
    reconnect();
    expect(query().get('afterSeq')).toBe('7');
    resync.mockClear();
    const old = latest();
    const message = vi.fn();
    const snapshot = vi.fn();
    manager.on('new_message', message);
    manager.on('active_run_snapshot', snapshot);
    old.receive({ type: 'active_run_snapshot', runs: [] });
    old.receive({ type: 'new_message', seq: 8 });
    manager.disconnect();
    old.receive({ type: 'ws_resume_ack', streamId: 'old', latestSeq: 9 });
    manager.connect();
    expect(query().toString()).toBe('resume=1');
    latest().open();
    expect(connected).toHaveBeenLastCalledWith({ reconnect: false });
    ack(0);
    vi.advanceTimersByTime(ws.WS_RESUME_ACK_TIMEOUT_MS);
    expect(message).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(resync).not.toHaveBeenCalled();
  });
});
