/**
 * Removes the runtime directories of sessions made for one job that is over:
 * archived automation sessions and the sessions of ended work items. Each
 * run and each delegated task leaves one behind, with the SDK transcript and
 * the projected skills and settings in it.
 *
 * Only data/sessions/<folder>/agents/<id> and data/ipc/<folder>/agents/<id>
 * go. The session row, its messages, the automation's runs and the work item
 * stay, so the session still opens in the Web, and it can still be used: its
 * SDK session is forgotten together with the transcript, and a turn without
 * one starts afresh with recent history from the database, in directories
 * the runner creates again.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  listAutomationsTargeting,
  listRunsInSession,
} from './automation-store.js';
import { DATA_DIR } from './config.js';
import {
  deleteSession,
  getAgent,
  listEndedTemporarySessions,
  listQueuedFollowUps,
} from './db.js';
import { logger } from './logger.js';
import { getUsageLimitWait } from './runtime-state-store.js';
import type { SubAgent } from './types.js';
import { getWorkItemByAgent } from './work-item-store.js';
import { isValidWorkspaceFolderName } from './workspace-folder.js';

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** A session directory on its way out; a removal that failed is retried. */
const RECLAIMING_SUFFIX = '.reclaiming';

export interface SessionDirReclaimDeps {
  /** The session has a runner, or work that waits for one. */
  hasRunnerOrQueuedWork: (laneJid: string) => boolean;
  /** Messages of the session its agent has not processed yet. */
  hasUnprocessedInput: (laneJid: string) => boolean;
}

export interface SessionDirReclaimResult {
  reclaimed: number;
  failed: number;
}

/**
 * The directory of one session under data/<kind>, or null when there is
 * none or it is not where it claims to be: a link at any level below
 * data/<kind> would take the removal somewhere else.
 */
function sessionDirIn(
  kind: 'sessions' | 'ipc',
  session: SubAgent,
  suffix = '',
): string | null {
  const root = path.join(DATA_DIR, kind);
  const relative = path.join(
    session.group_folder,
    'agents',
    `${session.id}${suffix}`,
  );
  const dir = path.join(root, relative);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return null;
  if (
    isValidWorkspaceFolderName(session.group_folder) &&
    SESSION_ID_RE.test(session.id) &&
    fs.lstatSync(dir).isDirectory() &&
    fs.realpathSync(dir) === path.join(fs.realpathSync(root), relative)
  ) {
    return dir;
  }
  logger.warn({ dir }, 'Not removing a session directory that is not its own');
  return null;
}

/** Whether nothing runs in, waits for or still points at the session. */
function isOver(
  session: SubAgent,
  before: string,
  deps: SessionDirReclaimDeps,
): boolean {
  const laneJid = `${session.chat_jid}#agent:${session.id}`;
  // The row as it is now: the list was read before the first removal.
  const current = getAgent(session.id);
  if (!current || (current.last_active_at || current.created_at) >= before) {
    return false;
  }
  if (
    current.source_kind === 'automation'
      ? current.status !== 'completed'
      : current.status === 'running' ||
        getWorkItemByAgent(session.id)?.status !== 'ended'
  ) {
    return false;
  }
  return (
    listAutomationsTargeting(laneJid).length === 0 &&
    listRunsInSession(laneJid).length === 0 &&
    getUsageLimitWait(laneJid)?.state !== 'waiting' &&
    listQueuedFollowUps(laneJid).length === 0 &&
    !deps.hasUnprocessedInput(laneJid) &&
    !deps.hasRunnerOrQueuedWork(laneJid)
  );
}

/** Remove what one session left on disk; false when it had nothing. */
async function reclaimSession(
  session: SubAgent,
  before: string,
  deps: SessionDirReclaimDeps,
): Promise<boolean> {
  let found = false;
  const leftover = sessionDirIn('sessions', session, RECLAIMING_SUFFIX);
  if (leftover) {
    await fs.promises.rm(leftover, { recursive: true, force: true });
    found = true;
  }
  // From the check to the rename nothing awaits, so no turn starts between
  // them; one that starts later finds no SDK session and no directory.
  const dir = sessionDirIn('sessions', session);
  const ipcDir = sessionDirIn('ipc', session);
  if ((!dir && !ipcDir) || !isOver(session, before, deps)) return found;
  if (ipcDir) fs.rmSync(ipcDir, { recursive: true, force: true });
  if (dir) {
    deleteSession(session.group_folder, session.id);
    const reclaiming = `${dir}${RECLAIMING_SUFFIX}`;
    fs.renameSync(dir, reclaiming);
    await fs.promises.rm(reclaiming, { recursive: true, force: true });
  }
  return true;
}

/** Remove the directories of every session that has been over since `before`. */
export async function reclaimEndedSessionDirs(
  before: string,
  deps: SessionDirReclaimDeps,
  shouldStop?: () => boolean,
): Promise<SessionDirReclaimResult> {
  const result: SessionDirReclaimResult = { reclaimed: 0, failed: 0 };
  for (const session of listEndedTemporarySessions(before)) {
    if (shouldStop?.()) break;
    try {
      if (await reclaimSession(session, before, deps)) result.reclaimed += 1;
    } catch (err) {
      result.failed += 1;
      logger.warn(
        { err, sessionId: session.id, folder: session.group_folder },
        'Failed to remove the directories of an ended session',
      );
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return result;
}
