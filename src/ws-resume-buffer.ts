/**
 * Per-user bounded ring buffer for resumable WebSocket delivery (`?afterSeq=N`).
 *
 * Strictly partitioned by `userId` so cross-user replay is structurally impossible.
 * Captures frames for allowed users even while their mobile socket is temporarily
 * disconnected (e.g. elevator, Wi-Fi -> 5G handover, iOS background suspension),
 * enabling lossless delta replay on reconnect without refetching full message pages.
 */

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

interface UserStreamBuffer {
  nextSeq: number;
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
    let entry = this.users.get(userId);
    if (!entry) {
      this.evictOldestUserIfNeeded();
      entry = { nextSeq: 1, frames: [], lastActivityMs: nowMs };
      this.users.set(userId, entry);
    }
    const seq = entry.nextSeq;
    entry.nextSeq += 1;
    entry.lastActivityMs = nowMs;

    const json = JSON.stringify({ ...payload, seq });
    if (Buffer.byteLength(json, 'utf8') <= this.maxFrameBytes) {
      entry.frames.push({ seq, timestampMs: nowMs, json });
      if (entry.frames.length > this.maxFramesPerUser) {
        entry.frames.splice(0, entry.frames.length - this.maxFramesPerUser);
      }
    }
    this.pruneExpired(entry, nowMs);
    return { seq, json };
  }

  latestSeq(userId: string): number {
    const entry = this.users.get(userId);
    return entry ? entry.nextSeq - 1 : 0;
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
    const latest = entry.nextSeq - 1;
    if (afterSeq >= latest) {
      return { frames: [], latestSeq: latest, gap: false };
    }
    if (entry.frames.length === 0) {
      return { frames: [], latestSeq: latest, gap: true };
    }
    const oldestRetained = entry.frames[0]!.seq;
    // If the requested cursor is older than the earliest retained frame minus 1,
    // at least one frame fell out of the buffer window.
    const gap = afterSeq + 1 < oldestRetained;
    const frames = entry.frames.filter((frame) => frame.seq > afterSeq);
    return { frames, latestSeq: latest, gap };
  }

  clearUser(userId: string): void {
    this.users.delete(userId);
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
