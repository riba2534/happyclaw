import { replaceInApp, withBasePath } from '../utils/url';

type WsHandler = (data: any) => void;

interface PendingResume {
  timer: ReturnType<typeof setTimeout>;
  frames: { type: string; seq: number }[];
  snapshots: { type: string }[];
}

/** A handshake still pending after this long is abandoned and retried. */
export const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
/** An open socket that answers nothing this long after a ping is replaced. */
export const WS_PROBE_TIMEOUT_MS = 4_000;
/** Back after this long hidden (or on `online`), an open socket is probed. */
export const WS_PROBE_AFTER_HIDDEN_MS = 30_000;
/** Replay ends with an ack; silence cannot establish that nothing was missed. */
export const WS_RESUME_ACK_TIMEOUT_MS = 3_000;

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

class WsManager {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<WsHandler>>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingResume: PendingResume | null = null;
  private streamId: string | null = null;
  private lastSeq: number | null = null;
  private reconnectDelay = 1000;
  private maxReconnectDelay = 30000;
  /** Whether a socket of this page has opened before (later opens are reconnects). */
  private openedBefore = false;
  private failedBeforeOpen = false;
  /** connect() was called and disconnect() has not been since. */
  private wanted = false;
  /** Anything received on the current socket bumps this. */
  private received = 0;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenAt: number | null = null;

  connect() {
    this.wanted = true;
    if (
      this.ws?.readyState === WebSocket.OPEN ||
      this.ws?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }
    this.clearReconnectTimer();
    this.clearPendingResume();

    const query = new URLSearchParams({ resume: '1' });
    const { streamId, lastSeq } = this;
    const resuming = streamId !== null && lastSeq !== null;
    if (resuming) {
      query.set('afterSeq', String(lastSeq));
      query.set('streamId', streamId);
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${protocol}//${window.location.host}${withBasePath(`/ws?${query}`)}`,
    );
    this.ws = ws;
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }, WS_HANDSHAKE_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.clearHandshakeTimer();
      this.reconnectDelay = 1000;
      // Listeners reconcile state missed while the socket was down; the
      // page's first open follows the initial HTTP loads, so it says so.
      // A failed attempt before the first open (e.g. the server was
      // restarting during page load) means events may already be missing.
      const reconnect = this.openedBefore || this.failedBeforeOpen;
      this.openedBefore = true;
      if (!reconnect) {
        this.emit('connected', { reconnect });
        return;
      }
      if (resuming) {
        this.pendingResume = {
          frames: [],
          snapshots: [],
          timer: setTimeout(() => {
            if (this.ws !== ws) return;
            // Until the ack, late replay is indistinguishable from live
            // traffic. Detach before closing so neither can reach listeners.
            this.ws = null;
            this.clearProbeTimer();
            ws.close();
            this.streamId = null;
            this.lastSeq = null;
            this.finishResume(false);
            this.emit('disconnected', {});
            if (this.wanted) this.connect();
          }, WS_RESUME_ACK_TIMEOUT_MS),
        };
      }
      // Presence, terminals and connection indicators never wait for replay.
      this.emit('connected', { reconnect, resuming });
      if (!resuming && this.ws === ws) this.emit('resync', { reconnect });
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      this.received += 1;
      let data: any;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (data?.type === 'ws_resume_ack') {
        this.handleResumeAck(data);
        return;
      }

      if (typeof data?.type !== 'string') return;
      const { seq } = data;
      const pending = this.pendingResume;
      if (pending && 'seq' in data) {
        // A partial replay would move the message cursor past missing rows
        // before REST can fetch them. Keep both cursors at their old position.
        if (
          !isSeq(seq) ||
          this.lastSeq === null ||
          seq !== this.lastSeq + pending.frames.length + 1
        ) {
          // Even if the socket closes before the ack, force a resync.
          this.streamId = null;
          pending.frames.length = 0;
        } else if (this.streamId !== null) {
          pending.frames.push(data);
        }
        return;
      }
      if (pending && data.type.endsWith('_snapshot')) {
        pending.snapshots.push(data);
        return;
      }

      let missed = false;
      if (isSeq(seq)) {
        missed = this.lastSeq !== null && seq > this.lastSeq + 1;
        this.lastSeq = Math.max(this.lastSeq ?? 0, seq);
      }
      this.emit(data.type, data);
      if (missed && this.ws === ws) {
        this.emit('resync', { reconnect: false });
      }
    };

    ws.onclose = (event: CloseEvent) => {
      if (this.ws !== ws) return;
      this.clearHandshakeTimer();
      this.clearPendingResume();
      this.clearProbeTimer();
      if (!this.openedBefore) this.failedBeforeOpen = true;
      this.emit('disconnected', {});
      // 1008 = Policy Violation (backend auth failure), 4001 = custom auth error
      if (event.code === 1008 || event.code === 4001) {
        this.disconnect();
        replaceInApp('/login');
        return;
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      ws.close();
    };
  }

  disconnect() {
    this.wanted = false;
    this.openedBefore = false;
    this.failedBeforeOpen = false;
    this.streamId = null;
    this.lastSeq = null;
    this.reconnectDelay = 1000;
    this.clearPendingResume();
    this.clearReconnectTimer();
    this.clearHandshakeTimer();
    this.clearProbeTimer();
    const ws = this.ws;
    // Detach first so its close is not taken for an outage to recover from.
    this.ws = null;
    ws?.close();
  }

  isConnected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  send(data: object) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
      return true;
    }
    return false;
  }

  /**
   * `connected` fires immediately on open. `resync` asks for REST recovery
   * after an incomplete reconnect (reconnect: true) or a live sequence gap
   * (reconnect: false). `resumed` signals a complete replay.
   */
  on(type: string, handler: WsHandler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(handler);
    return () => this.handlers.get(type)?.delete(handler);
  }

  private emit(type: string, data: any) {
    this.handlers.get(type)?.forEach((h) => {
      // One failing listener must not starve the others of the event.
      try {
        h(data);
      } catch (err) {
        console.error(`[ws] "${type}" handler failed`, err);
      }
    });
  }

  private handleResumeAck(ack: {
    streamId: unknown;
    latestSeq: unknown;
    gap: unknown;
  }) {
    const { streamId, latestSeq, gap } = ack;
    const pending = this.pendingResume;
    const changed = streamId !== this.streamId;
    const valid =
      typeof streamId === 'string' &&
      streamId.trim() !== '' &&
      isSeq(latestSeq) &&
      typeof gap === 'boolean';
    const complete =
      valid &&
      !changed &&
      !gap &&
      pending !== null &&
      this.lastSeq !== null &&
      latestSeq === this.lastSeq + pending.frames.length;
    if (valid) {
      this.streamId = streamId;
      this.lastSeq = changed
        ? latestSeq
        : Math.max(this.lastSeq ?? 0, latestSeq);
    } else {
      this.streamId = null;
      this.lastSeq = null;
    }
    // A cursorless reconnect already requested a reload.
    if (pending) this.finishResume(complete);
  }

  private finishResume(complete: boolean) {
    const ws = this.ws;
    const pending = this.pendingResume;
    if (!pending) return;
    this.clearPendingResume();
    if (complete) {
      for (const frame of pending.frames) {
        if (this.ws !== ws) return;
        this.emit(frame.type, frame);
      }
    }
    // The server sends active_run_snapshot first. Apply it last so older
    // run_started / run_finished events cannot overwrite the current state.
    for (const snapshot of pending.snapshots) {
      if (this.ws !== ws) return;
      this.emit(snapshot.type, snapshot);
    }
    if (this.ws !== ws) return;
    if (complete) this.emit('resumed', {});
    else this.emit('resync', { reconnect: true });
  }

  private clearPendingResume() {
    if (this.pendingResume) clearTimeout(this.pendingResume.timer);
    this.pendingResume = null;
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private clearProbeTimer() {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
  }

  private clearHandshakeTimer() {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    // ±30% jitter so tabs dropped together (e.g. a server restart) don't
    // all reconnect and refetch in the same second.
    const jitter = 0.7 + Math.random() * 0.6;
    this.reconnectTimer = setTimeout(
      () => {
        this.reconnectTimer = null;
        this.reconnectDelay = Math.min(
          this.reconnectDelay * 2,
          this.maxReconnectDelay,
        );
        this.connect();
      },
      Math.round(this.reconnectDelay * jitter),
    );
  }

  /**
   * Reconnect now unless the socket is open or its handshake is pending
   * (resume often fires pageshow, online and visibilitychange together; the
   * handshake deadline covers one that hangs). With `probe`, an open socket
   * is asked for a pong: a phone back from the background or a network
   * change can hold a socket that still reads OPEN but reaches nothing, and
   * the server's protocol pings are invisible here. Any message within the
   * deadline keeps it; silence replaces it. A replaced socket's close is
   * ignored; the new socket's open reports `reconnect: true`.
   */
  private ensureLive(probe = false) {
    if (!this.wanted) return;
    const ws = this.ws;
    const state = ws?.readyState;
    if (state === WebSocket.CONNECTING) return;
    if (ws && state === WebSocket.OPEN) {
      if (probe) this.probe(ws);
      return;
    }
    if (this.ws && !this.openedBefore) this.failedBeforeOpen = true;
    this.clearReconnectTimer();
    this.reconnectDelay = 1000;
    this.connect();
  }

  /**
   * Ask an open socket for a pong, once at a time: a probe already in flight
   * answers for every later request (going offline starts one over). Any
   * message within the deadline keeps the socket; silence replaces it and
   * reports the loss.
   */
  private probe(ws: WebSocket) {
    if (this.probeTimer) return;
    const before = this.received;
    try {
      ws.send(JSON.stringify({ type: 'ping' }));
    } catch {
      // A send that throws is as good as silence.
    }
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.ws !== ws || this.received !== before) return;
      this.ws = null;
      ws.close();
      this.emit('disconnected', {});
      this.reconnectDelay = 1000;
      this.connect();
    }, WS_PROBE_TIMEOUT_MS);
  }

  /** Watch page lifecycle and network changes to recover a lost connection. */
  setupNetworkListeners() {
    // Network restored or page back in front: a socket that closed while the
    // page was frozen or offline need not wait out its backoff. Going
    // offline leaves the backoff running; nothing ever cancels it.
    window.addEventListener('online', () => this.ensureLive(true));
    // The browser's offline flag alone is not proof: it flickers on a network
    // handoff while the socket carries on. Only a socket that then fails its
    // ping counts as lost.
    window.addEventListener('offline', () => {
      if (this.wanted && this.ws?.readyState === WebSocket.OPEN) {
        // Only what arrives from now on says the socket survived: a probe
        // in flight may have had its answer before the network went.
        this.clearProbeTimer();
        this.probe(this.ws);
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.hiddenAt = Date.now();
        return;
      }
      const away = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt;
      this.hiddenAt = null;
      this.ensureLive(away >= WS_PROBE_AFTER_HIDDEN_MS);
    });
    // A page restored from the back/forward cache resumes with whatever
    // became of its socket while frozen.
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) this.ensureLive(true);
    });
  }
}

export const wsManager = new WsManager();
// Stores import the manager (auth disconnects on logout), and their unit
// tests load it outside a browser.
if (typeof window !== 'undefined') wsManager.setupNetworkListeners();
