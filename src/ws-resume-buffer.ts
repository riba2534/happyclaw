/**
 * Recent broadcast frames of the users whose clients can resume a WebSocket
 * (`/ws?resume=1`), so a phone that lost its socket in an elevator catches up
 * on reconnect without refetching every open page.
 *
 * Each such user has a stream: a random `streamId` and a `seq` that counts the
 * frames sent to them. The stream starts with their first resumable connection
 * and ends once none of their clients has been connected for as long as a frame
 * is kept; until it starts nothing is numbered or buffered. A `seq` only means
 * something within its stream, so a cursor from another one (the server was
 * restarted, the stream ended) is answered with a gap.
 *
 * Whatever a resuming client cannot get back — dropped for age or size, or no
 * longer allowed for this user, or about a chat whose content was taken down —
 * is reported as a gap, never left out silently: on a gap the client reloads
 * over REST.
 */

import { randomUUID } from 'node:crypto';

import { stripVirtualJidSuffix } from './utils.js';

/** What a frame is about, so a replay can ask again who may see it. */
export interface WsFrameScope {
  /**
   * The workspace chat it shows up in, which decides who may see it: the IM
   * chat it came through can be bound to another workspace later.
   */
  chatJid: string;
  /** That IM chat, when there is one: its history can be deleted by itself. */
  sourceJid?: string;
  /** Sent to the workspace owner alone; guests got a trimmed copy or nothing. */
  ownerOnly?: boolean;
}

export interface BufferedWsFrame {
  seq: number;
  timestampMs: number;
  json: string;
  adminOnly: boolean;
  /** Null for a frame about the user rather than a chat. */
  scope: WsFrameScope | null;
}

/** Connection-time handshake: what the client says it already has. */
export interface WsResumeRequest {
  /** Last `seq` the client applied; null when it sent no cursor. */
  afterSeq: number | null;
  /** `streamId` of the `ws_resume_ack` that `afterSeq` belongs to. */
  streamId: string | null;
}

/** The `ws_resume_ack` frame that answers a resumable connection. */
export interface WsResumeAck {
  type: 'ws_resume_ack';
  /** Identity of this user's seq stream; changes when the stream restarts. */
  streamId: string;
  /** The client's cursor, or `latestSeq` when it sent none. */
  afterSeq: number;
  /** Highest seq stamped for this user in the current stream (0 = none yet). */
  latestSeq: number;
  /** Frames replayed before this ack. */
  replayed: number;
  /** True when frames after `afterSeq` may be missing: the client must resync over REST. */
  gap: boolean;
}

interface UserStream {
  streamId: string;
  nextSeq: number;
  /** Highest seq that is no longer (or was never) in `frames`. */
  lostSeq: number;
  frames: BufferedWsFrame[];
  bytes: number;
  lastConnectedMs: number;
}

export interface WsResumeLimits {
  maxFramesPerUser: number;
  /** A larger frame is numbered but not kept. */
  maxFrameBytes: number;
  maxBytesPerUser: number;
  maxTotalBytes: number;
  /** How long a frame is kept, and a stream without a connected client. */
  ttlMs: number;
}

const DEFAULT_LIMITS: WsResumeLimits = {
  // Minutes of a streaming reply, at about ten frames a second.
  maxFramesPerUser: 4096,
  maxFrameBytes: 128 * 1024,
  maxBytesPerUser: 4 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  ttlMs: 5 * 60 * 1000,
};

/** What a string can occupy: V8 keeps any non-Latin-1 text as UTF-16. */
function heapBytes(json: string): number {
  return json.length * 2;
}

export class WsResumeBuffer {
  private readonly streams = new Map<string, UserStream>();
  private readonly limits: WsResumeLimits;
  private totalBytes = 0;

  constructor(limits: Partial<WsResumeLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /** Identify a stream without starting one or extending its lifetime. */
  streamIdFor(userId: string): string | undefined {
    return this.streams.get(userId)?.streamId;
  }

  /** The users with a stream: the only ones whose frames are recorded. */
  userIds(): IterableIterator<string> {
    return this.streams.keys();
  }

  /**
   * Whether frames are recorded for anyone, connected or not. A broadcast may
   * be skipped for want of clients only when this is false too: a frame that
   * is never numbered is one a returning client is not told about.
   */
  get active(): boolean {
    return this.streams.size > 0;
  }

  /** Memory the kept frames can occupy, over all users. */
  get bytes(): number {
    return this.totalBytes;
  }

  /**
   * Number one outbound frame for a user with a stream and keep it for a
   * resuming client. Returns the frame as it goes on the wire.
   */
  record(
    userId: string,
    payload: object,
    about: Pick<BufferedWsFrame, 'adminOnly' | 'scope'>,
    nowMs = Date.now(),
  ): string {
    const stream = this.streams.get(userId);
    if (!stream) return JSON.stringify(payload);
    const seq = stream.nextSeq;
    stream.nextSeq += 1;
    const json = JSON.stringify({ ...payload, seq });
    this.dropExpired(stream, nowMs);
    if (Buffer.byteLength(json, 'utf8') > this.limits.maxFrameBytes) {
      stream.lostSeq = seq;
      return json;
    }
    stream.frames.push({
      seq,
      timestampMs: nowMs,
      json,
      adminOnly: about.adminOnly,
      scope: about.scope,
    });
    stream.bytes += heapBytes(json);
    this.totalBytes += heapBytes(json);
    while (
      stream.frames.length > this.limits.maxFramesPerUser ||
      stream.bytes > this.limits.maxBytesPerUser
    ) {
      this.dropOldest(stream);
    }
    while (this.totalBytes > this.limits.maxTotalBytes) {
      this.dropOldest(this.streamWithOldestFrame());
    }
    return json;
  }

  /**
   * Answer a resumable connection: the frames to replay and the ack that
   * follows them. Starts the user's stream when there is none, so the returned
   * `streamId` is the one the following live frames belong to. `mayReplay`
   * decides whether the user may still see a frame.
   */
  resume(
    userId: string,
    request: WsResumeRequest,
    mayReplay: (frame: BufferedWsFrame) => boolean,
    nowMs = Date.now(),
  ): { frames: BufferedWsFrame[]; ack: WsResumeAck } {
    let stream = this.streams.get(userId);
    if (!stream) {
      stream = {
        streamId: randomUUID(),
        nextSeq: 1,
        lostSeq: 0,
        frames: [],
        bytes: 0,
        lastConnectedMs: nowMs,
      };
      this.streams.set(userId, stream);
    }
    stream.lastConnectedMs = nowMs;
    this.dropExpired(stream, nowMs);

    const latestSeq = stream.nextSeq - 1;
    const afterSeq = request.afterSeq ?? latestSeq;
    let frames: BufferedWsFrame[] = [];
    let gap = false;
    if (request.afterSeq !== null) {
      // A cursor from another stream, or ahead of this one, says nothing
      // about what this stream sent.
      if (request.streamId !== stream.streamId || afterSeq > latestSeq) {
        gap = true;
      } else {
        const missed = stream.frames.filter((frame) => frame.seq > afterSeq);
        frames = missed.filter(mayReplay);
        gap = afterSeq < stream.lostSeq || frames.length < missed.length;
      }
    }
    return {
      frames,
      ack: {
        type: 'ws_resume_ack',
        streamId: stream.streamId,
        afterSeq,
        latestSeq,
        replayed: frames.length,
        gap,
      },
    };
  }

  /**
   * Drop every frame about a chat, for all users: what it showed was deleted,
   * recalled or hidden. The whole workspace of a session goes, as not every
   * frame names its session; a client that missed any of it reloads.
   */
  forget(chatJid: string): void {
    const base = stripVirtualJidSuffix(chatJid);
    const isAbout = ({ scope }: BufferedWsFrame) =>
      !!scope &&
      (stripVirtualJidSuffix(scope.chatJid) === base ||
        (!!scope.sourceJid && stripVirtualJidSuffix(scope.sourceJid) === base));
    for (const stream of this.streams.values()) {
      const dropped = stream.frames.filter(isAbout);
      if (dropped.length === 0) continue;
      stream.frames = stream.frames.filter((frame) => !isAbout(frame));
      for (const frame of dropped) this.release(stream, frame);
    }
  }

  /**
   * Free what nobody can ask for any more: expired frames, and the streams of
   * users without a resumable client for longer than a frame is kept.
   */
  sweep(connectedUserIds: ReadonlySet<string>, nowMs = Date.now()): void {
    for (const [userId, stream] of this.streams) {
      if (connectedUserIds.has(userId)) stream.lastConnectedMs = nowMs;
      if (nowMs - stream.lastConnectedMs > this.limits.ttlMs) {
        this.streams.delete(userId);
        this.totalBytes -= stream.bytes;
      } else {
        this.dropExpired(stream, nowMs);
      }
    }
  }

  private dropExpired(stream: UserStream, nowMs: number): void {
    const cutoff = nowMs - this.limits.ttlMs;
    while (stream.frames.length > 0 && stream.frames[0].timestampMs < cutoff) {
      this.dropOldest(stream);
    }
  }

  private dropOldest(stream: UserStream): void {
    const frame = stream.frames.shift();
    if (frame) this.release(stream, frame);
  }

  /** Account for a frame that is no longer in the stream. */
  private release(stream: UserStream, frame: BufferedWsFrame): void {
    stream.bytes -= heapBytes(frame.json);
    this.totalBytes -= heapBytes(frame.json);
    stream.lostSeq = Math.max(stream.lostSeq, frame.seq);
  }

  private streamWithOldestFrame(): UserStream {
    let oldest: UserStream | null = null;
    for (const stream of this.streams.values()) {
      const at = stream.frames[0]?.timestampMs ?? Infinity;
      if (at < (oldest?.frames[0]?.timestampMs ?? Infinity)) oldest = stream;
    }
    // Only called while frames are held, so one was found.
    return oldest!;
  }
}

/** What resumable clients may have missed; empty while there are none. */
export const wsResumeBuffer = new WsResumeBuffer();
