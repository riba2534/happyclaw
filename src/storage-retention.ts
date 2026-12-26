/**
 * The daily pass that keeps a long-lived instance from growing without end:
 * old turn traces, the runtime directories of sessions that are over, and
 * image files no message names. It runs beside the live service, so every
 * step works in short slices and a failed step leaves the others to run.
 */
import { sweepUnreferencedImages } from './attachment-store.js';
import { collectReferencedImages, deleteTurnTracesBefore } from './db.js';
import { logger } from './logger.js';
import { getSystemSettings } from './runtime-config.js';
import {
  reclaimEndedSessionDirs,
  type SessionDirReclaimDeps,
} from './session-dir-reclaim.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows per transaction; a trace is some 15 KB, so one holds the lock briefly. */
const TRACE_DELETE_BATCH = 200;

export interface StorageRetentionDeps extends SessionDirReclaimDeps {
  /** The service is shutting down: stop at the next slice. */
  shouldStop: () => boolean;
}

/** Delete traces older than `days` in batches, yielding between them. */
export async function pruneExpiredTurnTraces(
  days: number,
  shouldStop: () => boolean = () => false,
): Promise<number> {
  const before = new Date(Date.now() - days * DAY_MS).toISOString();
  let deleted = 0;
  while (!shouldStop()) {
    const batch = deleteTurnTracesBefore(before, TRACE_DELETE_BATCH);
    deleted += batch;
    if (batch < TRACE_DELETE_BATCH) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return deleted;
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
      await step('expired turn traces', async () => ({
        deleted: await pruneExpiredTurnTraces(
          turnTraceRetentionDays,
          deps.shouldStop,
        ),
      }));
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
