/**
 * The daily pass that keeps a long-lived instance from growing without end:
 * old turn traces, the runtime directories of sessions that are over, and
 * image files no message names. It runs beside the live service, so every
 * step works in short slices and a failed step leaves the others to run.
 */
import { sweepUnreferencedImages } from './attachment-store.js';
import {
  collectReferencedImages,
  expireTurnTraces,
  type TurnTraceCursor,
} from './db.js';
import { logger } from './logger.js';
import { getSystemSettings } from './runtime-config.js';
import {
  reclaimEndedSessionDirs,
  type SessionDirReclaimDeps,
} from './session-dir-reclaim.js';
import { progressStepsJson } from './turn-trace.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows per transaction; a trace is some 15 KB, so one holds the lock briefly. */
const TRACE_BATCH = 200;

export interface StorageRetentionDeps extends SessionDirReclaimDeps {
  /** The service is shutting down: stop at the next slice. */
  shouldStop: () => boolean;
}

/**
 * Expire traces older than `days` in batches, yielding between them. Progress
 * a proactive Agent sent on the Web is no message, only a step of its turn's
 * trace, so that much of a trace is kept.
 */
async function pruneExpiredTurnTraces(
  days: number,
  shouldStop: () => boolean,
): Promise<{ deleted: number; trimmed: number }> {
  const before = new Date(Date.now() - days * DAY_MS).toISOString();
  const total = { deleted: 0, trimmed: 0 };
  let after: TurnTraceCursor | null = null;
  while (!shouldStop()) {
    const batch = expireTurnTraces({
      before,
      after,
      limit: TRACE_BATCH,
      progressOf: progressStepsJson,
    });
    total.deleted += batch.deleted;
    total.trimmed += batch.trimmed;
    after = batch.next;
    if (!after) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return total;
}

let running = false;

export async function runStorageRetention(
  deps: StorageRetentionDeps,
): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { turnTraceRetentionDays, endedSessionRetentionDays } =
      getSystemSettings();
    const step = async (name: string, run: () => Promise<object>) => {
      if (deps.shouldStop()) return;
      try {
        const result = await run();
        if (Object.values(result).some((count) => count > 0)) {
          logger.info(result, `Storage retention: ${name}`);
        }
      } catch (err) {
        logger.error({ err }, `Storage retention failed: ${name}`);
      }
    };
    // 0 keeps them for good.
    if (turnTraceRetentionDays > 0) {
      await step('expired turn traces', () =>
        pruneExpiredTurnTraces(turnTraceRetentionDays, deps.shouldStop),
      );
    }
    if (endedSessionRetentionDays > 0) {
      await step('directories of ended sessions', () =>
        reclaimEndedSessionDirs(
          new Date(
            Date.now() - endedSessionRetentionDays * DAY_MS,
          ).toISOString(),
          deps,
          deps.shouldStop,
        ),
      );
    }
    await step('unreferenced images', () =>
      sweepUnreferencedImages({
        collectReferenced: () => collectReferencedImages(deps.shouldStop),
        shouldStop: deps.shouldStop,
      }),
    );
  } finally {
    running = false;
  }
}
