/**
 * Cross-slot shared event stream for zero-downtime blue-green WebSocket handover.
 *
 * HappyClaw clients maintain a single multiplexed `/ws` connection without a
 * session ID in the URL. During a blue-green handover, once the edge switches
 * traffic to the promoted (green) slot and clients reconnect to green, any
 * long-running Agent tasks still draining on the retiring (blue) slot would
 * otherwise only broadcast to blue's in-memory `wss.clients`.
 *
 * This module bridges the two processes via a local append-only NDJSON event
 * stream under `<DATA_DIR>/rollout-events/events.ndjson` (0600, zero external
 * dependencies):
 *
 * - Publisher (retiring/draining slot): appends outbound WS broadcast records
 *   (preserving ACL metadata) as atomic NDJSON lines.
 * - Subscriber (promoted/active slot): tails the stream via `fs.watch` +
 *   bounded fallback polling, filters out self-originated records, and relays
 *   peer records into the local WS broadcaster, resume buffer, and streaming
 *   snapshot state — without re-publishing (no echo loop).
 */
import fs from 'node:fs';
import path from 'node:path';

import { logger } from './logger.js';
import type { WsMessageOut } from './types.js';

export interface RolloutBusSeedPayload {
  chatJid: string;
  runId: string;
  startedAt: number;
  snapshot?: Record<string, unknown>;
}

export interface RolloutBusRecord {
  v: 1;
  originSlot: string;
  originPid: number;
  ts: number;
  kind?: 'broadcast' | 'run_seed';
  msg?: WsMessageOut;
  seed?: RolloutBusSeedPayload;
  adminOnly: boolean;
  /**
   * Serialized ACL filter matching `safeBroadcast`:
   * - undefined: no user-level filter (all or adminOnly)
   * - string[]: explicit allowed user IDs
   * (Records with `allowedUserIds === null` are default-deny and never published.)
   */
  allowedUserIds?: string[];
}

export interface RolloutEventBusOptions {
  busDir: string;
  slot: string;
  pid?: number;
  maxRecordBytes?: number;
  maxCatchupBytes?: number;
  pollIntervalMs?: number;
}

const EVENTS_FILENAME = 'events.ndjson';
const DEFAULT_MAX_RECORD_BYTES = 256 * 1024; // 256 KiB
const DEFAULT_MAX_CATCHUP_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_POLL_INTERVAL_MS = 200;

export class RolloutEventBus {
  private readonly busDir: string;
  private readonly filePath: string;
  private readonly slot: string;
  private readonly pid: number;
  private readonly maxRecordBytes: number;
  private readonly maxCatchupBytes: number;
  private readonly pollIntervalMs: number;

  private dirEnsured = false;
  private watcher: fs.FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private onRecord: ((record: RolloutBusRecord) => void) | null = null;
  private offset = 0;
  private remainder = '';
  private sinceMs = 0;
  private reading = false;

  constructor(options: RolloutEventBusOptions) {
    this.busDir = options.busDir;
    this.filePath = path.join(options.busDir, EVENTS_FILENAME);
    this.slot = options.slot;
    this.pid = options.pid ?? process.pid;
    this.maxRecordBytes = Math.max(
      4096,
      options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES,
    );
    this.maxCatchupBytes = Math.max(
      64 * 1024,
      options.maxCatchupBytes ?? DEFAULT_MAX_CATCHUP_BYTES,
    );
    this.pollIntervalMs = Math.max(
      25,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
  }

  getFilePath(): string {
    return this.filePath;
  }

  isSubscribed(): boolean {
    return this.onRecord !== null;
  }

  private ensureDir(): void {
    if (this.dirEnsured) return;
    fs.mkdirSync(this.busDir, { recursive: true, mode: 0o700 });
    this.dirEnsured = true;
  }

  /**
   * Append a single broadcast record to the shared event stream.
   * Returns false if the record was skipped (e.g. oversized) or write failed.
   */
  publish(input: {
    msg: WsMessageOut;
    adminOnly: boolean;
    allowedUserIds?: Set<string> | null;
    ts?: number;
  }): boolean {
    // Default-deny frames are never published.
    if (input.allowedUserIds === null) return false;

    const record: RolloutBusRecord = {
      v: 1,
      originSlot: this.slot,
      originPid: this.pid,
      ts: input.ts ?? Date.now(),
      kind: 'broadcast',
      msg: input.msg,
      adminOnly: input.adminOnly,
      ...(input.allowedUserIds !== undefined
        ? { allowedUserIds: [...input.allowedUserIds] }
        : {}),
    };

    let line: string;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch (err) {
      logger.debug({ err }, 'RolloutEventBus: failed to serialize record');
      return false;
    }

    if (Buffer.byteLength(line, 'utf8') > this.maxRecordBytes) {
      logger.debug(
        {
          type: (input.msg as { type?: string }).type,
          bytes: Buffer.byteLength(line, 'utf8'),
        },
        'RolloutEventBus: skipping oversized frame',
      );
      return false;
    }

    try {
      this.ensureDir();
      fs.appendFileSync(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch (err) {
      logger.warn({ err, filePath: this.filePath }, 'RolloutEventBus: append failed');
      return false;
    }
  }

  /**
   * Publish an in-flight run snapshot seed when entering drain so the promoted
   * slot hydrates `activeLogicalRuns` and `streamingSnapshots` even for tasks
   * that started long before the 15s catch-up window.
   */
  publishRunSeed(seed: RolloutBusSeedPayload, ts = Date.now()): boolean {
    const record: RolloutBusRecord = {
      v: 1,
      originSlot: this.slot,
      originPid: this.pid,
      ts,
      kind: 'run_seed',
      seed,
      adminOnly: false,
    };
    let line: string;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch {
      return false;
    }
    if (Buffer.byteLength(line, 'utf8') > this.maxRecordBytes) {
      // Fallback: seed at least run identity without large text payload
      const slim: RolloutBusRecord = {
        ...record,
        seed: {
          chatJid: seed.chatJid,
          runId: seed.runId,
          startedAt: seed.startedAt,
        },
      };
      try {
        line = `${JSON.stringify(slim)}\n`;
      } catch {
        return false;
      }
    }
    try {
      this.ensureDir();
      fs.appendFileSync(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch (err) {
      logger.warn({ err, filePath: this.filePath }, 'RolloutEventBus: seed append failed');
      return false;
    }
  }

  /**
   * Start tailing the shared event stream for peer-originated records.
   * Replays recent records with `ts >= sinceMs` (default last 15s) to cover
   * the brief drain -> promote -> switch handover window without loss.
   */
  startSubscriber(
    onRecord: (record: RolloutBusRecord) => void,
    options?: { sinceMs?: number },
  ): void {
    this.stopSubscriber();
    this.onRecord = onRecord;
    this.sinceMs = options?.sinceMs ?? Date.now() - 15_000;
    this.remainder = '';
    this.offset = 0;

    try {
      this.ensureDir();
    } catch (err) {
      logger.warn({ err, busDir: this.busDir }, 'RolloutEventBus: failed to prepare bus dir');
      return;
    }

    // Position initial offset within maxCatchupBytes of EOF so a stale large
    // file never stalls promote.
    try {
      const st = fs.statSync(this.filePath);
      if (st.size > this.maxCatchupBytes) {
        this.offset = st.size - this.maxCatchupBytes;
      }
    } catch {
      this.offset = 0;
    }

    // Immediate catch-up read before attaching watchers.
    this.readNewBytes(true);

    try {
      this.watcher = fs.watch(this.busDir, (_eventType, filename) => {
        if (filename && filename.toString() !== EVENTS_FILENAME) return;
        this.readNewBytes(false);
      });
      this.watcher.on('error', (err) => {
        logger.debug({ err }, 'RolloutEventBus: fs.watch error (falling back to poll)');
      });
    } catch (err) {
      logger.debug({ err }, 'RolloutEventBus: fs.watch unavailable (using poll)');
    }

    this.pollTimer = setInterval(() => {
      this.readNewBytes(false);
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stopSubscriber(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* ignore */
      }
      this.watcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.onRecord = null;
    this.remainder = '';
  }

  /**
   * Truncate the shared event stream once peer draining has completed.
   * Safe against concurrent readers (which detect `size < offset` and reset).
   */
  compact(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        fs.truncateSync(this.filePath, 0);
      }
      this.offset = 0;
      this.remainder = '';
    } catch (err) {
      logger.debug({ err }, 'RolloutEventBus: compact failed');
    }
  }

  /** Synchronously drain any newly appended bytes; exported for deterministic tests. */
  pollNow(): void {
    this.readNewBytes(false);
  }

  private readNewBytes(isCatchup: boolean): void {
    if (this.reading || !this.onRecord) return;
    this.reading = true;
    try {
      let st: fs.Stats;
      try {
        st = fs.statSync(this.filePath);
      } catch {
        return;
      }

      if (st.size < this.offset) {
        // File was truncated or recreated.
        this.offset = 0;
        this.remainder = '';
      }
      if (st.size === this.offset) return;

      const bytesToRead = st.size - this.offset;
      const buf = Buffer.allocUnsafe(bytesToRead);
      let fd: number | null = null;
      let bytesRead = 0;
      try {
        fd = fs.openSync(this.filePath, 'r');
        bytesRead = fs.readSync(fd, buf, 0, bytesToRead, this.offset);
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            /* ignore */
          }
        }
      }
      if (bytesRead <= 0) return;

      const chunk = buf.subarray(0, bytesRead).toString('utf8');
      const combined = this.remainder + chunk;
      const lastNewline = combined.lastIndexOf('\n');
      this.offset += bytesRead;

      if (lastNewline === -1) {
        // Incomplete line; wait for the rest on next poll/watch tick.
        if (Buffer.byteLength(combined, 'utf8') > this.maxRecordBytes * 2) {
          this.remainder = '';
        } else {
          this.remainder = combined;
        }
        return;
      }

      const completeBlock = combined.slice(0, lastNewline);
      this.remainder = combined.slice(lastNewline + 1);
      const lines = completeBlock.split('\n');

      // If we seeked into the middle of a large file on catch-up, drop the
      // potentially sliced first line.
      const startIndex = isCatchup && this.offset - bytesRead > 0 ? 1 : 0;

      for (let i = startIndex; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!this.isValidRecord(parsed)) continue;
        // Filter out events emitted by this exact slot process.
        if (parsed.originSlot === this.slot && parsed.originPid === this.pid) {
          continue;
        }
        if (isCatchup && parsed.ts < this.sinceMs) {
          continue;
        }
        try {
          this.onRecord(parsed);
        } catch (err) {
          logger.warn(
            { err, type: (parsed.msg as { type?: string })?.type },
            'RolloutEventBus: subscriber callback failed',
          );
        }
      }
    } finally {
      this.reading = false;
    }
  }

  private isValidRecord(val: unknown): val is RolloutBusRecord {
    if (!val || typeof val !== 'object') return false;
    const r = val as Record<string, unknown>;
    if (r.v !== 1) return false;
    if (typeof r.originSlot !== 'string' || !r.originSlot) return false;
    if (typeof r.originPid !== 'number') return false;
    if (typeof r.ts !== 'number') return false;
    if (typeof r.adminOnly !== 'boolean') return false;
    if (r.kind === 'run_seed') {
      if (!r.seed || typeof r.seed !== 'object') return false;
      const seed = r.seed as Record<string, unknown>;
      if (
        typeof seed.chatJid !== 'string' ||
        typeof seed.runId !== 'string' ||
        typeof seed.startedAt !== 'number'
      ) {
        return false;
      }
      return true;
    }
    if (!r.msg || typeof r.msg !== 'object') return false;
    if (
      r.allowedUserIds !== undefined &&
      (!Array.isArray(r.allowedUserIds) ||
        !r.allowedUserIds.every((id) => typeof id === 'string'))
    ) {
      return false;
    }
    return true;
  }
}
