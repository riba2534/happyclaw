/**
 * Per-user bounded ring buffer for resumable WebSocket delivery (`?afterSeq=N`).
 *
 * Strictly partitioned by `userId` so cross-user replay is structurally impossible.
 * Captures frames for allowed users even while their mobile socket is temporarily
 * disconnected (e.g. elevator, Wi-Fi -> 5G handover, iOS background suspension),
 * enabling lossless delta replay on reconnect without refetching full message pages.
 *
 * Each per-user stream has a random `streamId`. `seq` only means something within
 * one stream: the stream (and its seq counter) starts over when the process
 * restarts or the user's buffer is evicted, and the new stream gets a new id, so a
 * client that presents the old id is told about the gap instead of being handed
 * frames from an unrelated counter.
 */

import { randomUUID } from 'node:crypto';

export interface BufferedWsFrame {
  seq: number;
  timestampMs: number;
  json: string;
}

export interface WsReplayResult {
  frames: BufferedWsFrame[];
  latestSeq: number;
  /** True when `afterSeq` is older than the retained window (caller should run a REST resync). */
  gap: boolean;
}

/** Connection-time handshake: what the client says it already has. */
export interface WsResumeRequest {
  /** Last `seq` the client applied; null when it sent no cursor. */
  afterSeq: number | null;
  /** `streamId` from the client's last `ws_resume_ack`; null when it sent none. */
  streamId: string | null;
}

/** The `ws_resume_ack` frame the server sends on every connection. */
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

export interface WsResumeResult {
  frames: BufferedWsFrame[];
  ack: WsResumeAck;
}

interface UserStreamBuffer {
  streamId: string;
  nextSeq: number;
  lastSkippedSeq: number;
  frames: BufferedWsFrame[];
  lastActivityMs: number;
}

const DEFAULT_MAX_FRAMES_PER_USER = 256;
const DEFAULT_MAX_FRAME_BYTES = 128 * 1024;
const DEFAULT_FRAME_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_USERS = 256;

export class WsResumeBuffer {
  private readonly users = new Map<string, UserStreamBuffer>();
  private readonly maxFramesPerUser: number;
  private readonly maxFrameBytes: number;
  private readonly frameTtlMs: number;
  private readonly maxUsers: number;

  constructor(options?: {
    maxFramesPerUser?: number;
    maxFrameBytes?: number;
    frameTtlMs?: number;
    maxUsers?: number;
  }) {
    this.maxFramesPerUser = Math.max(
      16,
      options?.maxFramesPerUser ?? DEFAULT_MAX_FRAMES_PER_USER,
    );
    this.maxFrameBytes = Math.max(
      4096,
      options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
    );
    this.frameTtlMs = Math.max(
      10_000,
      options?.frameTtlMs ?? DEFAULT_FRAME_TTL_MS,
    );
    this.maxUsers = Math.max(16, options?.maxUsers ?? DEFAULT_MAX_USERS);
  }

  /**
   * Append one outbound frame for `userId`, stamping a per-user monotonic `seq`.
   * Oversized frames still receive a `seq` (advancing the cursor) but are skipped
   * from RAM retention so huge image payloads never bloat the buffer.
   */
  record(
    userId: string,
    payload: Record<string, unknown>,
    nowMs = Date.now(),
  ): { seq: number; json: string } {
    const entry = this.ensureEntry(userId, nowMs);
    const seq = entry.nextSeq;
    entry.nextSeq += 1;
    entry.lastActivityMs = nowMs;

    const json = JSON.stringify({ ...payload, seq });
    if (Buffer.byteLength(json, 'utf8') <= this.maxFrameBytes) {
      entry.frames.push({ seq, timestampMs: nowMs, json });
      if (entry.frames.length > this.maxFramesPerUser) {
        entry.frames.splice(0, entry.frames.length - this.maxFramesPerUser);
      }
    } else {
      entry.lastSkippedSeq = seq;
    }
    this.pruneExpired(entry, nowMs);
    return { seq, json };
  }

  latestSeq(userId: string): number {
    const entry = this.users.get(userId);
    return entry ? entry.nextSeq - 1 : 0;
  }

  /**
   * Answer a connection handshake: the frames to replay and the ack that always
   * follows them. Creates the user's stream when it does not exist yet, so the
   * returned `streamId` is the one the following live frames belong to.
   */
  resume(
    userId: string,
    request: WsResumeRequest,
    nowMs = Date.now(),
  ): WsResumeResult {
    const entry = this.ensureEntry(userId, nowMs);
    entry.lastActivityMs = nowMs;
    this.pruneExpired(entry, nowMs);
    const latestSeq = entry.nextSeq - 1;
    const ack = (
      afterSeq: number,
      frames: BufferedWsFrame[],
      gap: boolean,
    ): WsResumeResult => ({
      frames,
      ack: {
        type: 'ws_resume_ack',
        streamId: entry.streamId,
        afterSeq,
        latestSeq,
        replayed: frames.length,
        gap,
      },
    });

    if (request.afterSeq === null) return ack(latestSeq, [], false);
    // A cursor from another stream (restart, eviction) says nothing about this one.
    if (request.streamId !== null && request.streamId !== entry.streamId) {
      return ack(request.afterSeq, [], true);
    }
    const replay = this.replayFromEntry(entry, request.afterSeq);
    return ack(request.afterSeq, replay.frames, replay.gap);
  }

  replayAfter(
    userId: string,
    afterSeq: number,
    nowMs = Date.now(),
  ): WsReplayResult {
    const entry = this.users.get(userId);
    if (!entry) {
      return { frames: [], latestSeq: 0, gap: afterSeq > 0 };
    }
    this.pruneExpired(entry, nowMs);
    return this.replayFromEntry(entry, afterSeq);
  }

  private replayFromEntry(
    entry: UserStreamBuffer,
    afterSeq: number,
  ): WsReplayResult {
    const latest = entry.nextSeq - 1;
    // A cursor ahead of the stream means the client saw frames this stream never
    // produced (the counter started over): nothing it holds can be trusted.
    if (afterSeq > latest) {
      return { frames: [], latestSeq: latest, gap: true };
    }
    if (afterSeq === latest) {
      return { frames: [], latestSeq: latest, gap: false };
    }
    if (entry.frames.length === 0) {
      return { frames: [], latestSeq: latest, gap: true };
    }
    const oldestRetained = entry.frames[0]!.seq;
    // If the requested cursor is older than the earliest retained frame minus 1,
    // or precedes an oversized frame skipped from retention, at least one frame
    // in (afterSeq, latest] is missing from the buffer window.
    const gap =
      afterSeq + 1 < oldestRetained || afterSeq < entry.lastSkippedSeq;
    const frames = entry.frames.filter((frame) => frame.seq > afterSeq);
    return { frames, latestSeq: latest, gap };
  }

  clearUser(userId: string): void {
    this.users.delete(userId);
  }

  private ensureEntry(userId: string, nowMs: number): UserStreamBuffer {
    let entry = this.users.get(userId);
    if (!entry) {
      this.evictOldestUserIfNeeded();
      entry = {
        streamId: randomUUID(),
        nextSeq: 1,
        lastSkippedSeq: 0,
        frames: [],
        lastActivityMs: nowMs,
      };
      this.users.set(userId, entry);
    }
    return entry;
  }

  private pruneExpired(entry: UserStreamBuffer, nowMs: number): void {
    const cutoff = nowMs - this.frameTtlMs;
    if (entry.frames.length === 0 || entry.frames[0]!.timestampMs >= cutoff) {
      return;
    }
    let keepFrom = 0;
    while (
      keepFrom < entry.frames.length &&
      entry.frames[keepFrom]!.timestampMs < cutoff
    ) {
      keepFrom += 1;
    }
    if (keepFrom > 0) {
      entry.frames.splice(0, keepFrom);
    }
  }

  private evictOldestUserIfNeeded(): void {
    if (this.users.size < this.maxUsers) return;
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [key, entry] of this.users) {
      if (entry.lastActivityMs < oldestTs) {
        oldestTs = entry.lastActivityMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      this.users.delete(oldestKey);
    }
  }
}
