/**
 * Paging of a workspace's session list (`GET /api/groups/:jid/agents|sessions`
 * and the `include_sessions` bundle of `GET /api/groups`).
 *
 * The list is in the shared order of `session-order.ts`: pinned first, then
 * the most recent activity, then the id; `/agents` appends its `/sw` tasks,
 * newest first. A page starts at an `offset`, or right after the row an opaque
 * `cursor` names by its place in that order, so rows that move or go away
 * between two requests do not shift what is left to read.
 */

import {
  compareSessionsForList,
  sessionActivityAt,
  type OrderableSession,
} from './session-order.js';

const DEFAULT_SESSIONS_PAGE_LIMIT = 50;
const MAX_SESSIONS_PAGE_LIMIT = 200;

/** A row of the list; only `/agents` has `spawn` rows. */
export interface SessionListRow extends OrderableSession {
  kind: string;
}

export interface SessionListPagination {
  /** Rows per page; null means the whole remaining list. */
  limit: number | null;
  offset: number;
  /** Place of the last row of the previous page; wins over `offset`. */
  after: SessionListRow | null;
}

export interface SessionListPage<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number | null;
  hasMore: boolean;
  /** Only for a request with `limit` or `cursor`; null on the last page. */
  nextCursor?: string | null;
}

function parseClampedInt(
  raw: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!/^[+-]?\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** The page size a query asks for; null (the whole list) when it names none. */
export function parseSessionPageLimit(raw: string | undefined): number | null {
  const value = raw?.trim();
  return value
    ? parseClampedInt(
        value,
        DEFAULT_SESSIONS_PAGE_LIMIT,
        1,
        MAX_SESSIONS_PAGE_LIMIT,
      )
    : null;
}

/**
 * Read the optional `limit`, `offset` and `cursor` parameters. Omitting
 * `limit` keeps the full-list response. Returns null for a cursor this server
 * did not issue: reading it as "no cursor" would hand out the first page again.
 */
export function parseSessionListPagination(query: {
  limit?: string;
  offset?: string;
  cursor?: string;
}): SessionListPagination | null {
  const offset = query.offset?.trim();
  const after = query.cursor ? decodeCursor(query.cursor) : null;
  if (query.cursor && !after) return null;
  return {
    limit: parseSessionPageLimit(query.limit),
    offset: offset ? parseClampedInt(offset, 0, 0, Number.MAX_SAFE_INTEGER) : 0,
    after,
  };
}

/** The list order: conversations as everywhere else, then tasks, newest first. */
export function compareSessionListRows(
  a: SessionListRow,
  b: SessionListRow,
): number {
  const taskA = a.kind === 'spawn';
  const taskB = b.kind === 'spawn';
  if (taskA !== taskB) return taskA ? 1 : -1;
  return compareSessionsForList(placeOf(a), placeOf(b));
}

/** A row reduced to its place: a task counts from when it was started. */
function placeOf(row: SessionListRow): SessionListRow {
  const task = row.kind === 'spawn';
  return {
    id: row.id,
    kind: row.kind,
    created_at: task ? row.created_at : sessionActivityAt(row),
    pinned_at: task ? null : (row.pinned_at ?? null),
  };
}

function encodeCursor(row: SessionListRow): string {
  const { kind, pinned_at, created_at, id } = placeOf(row);
  return Buffer.from(
    JSON.stringify([kind, pinned_at ? 1 : 0, created_at, id]),
  ).toString('base64url');
}

function decodeCursor(raw: string): SessionListRow | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [kind, pinned, at, id] = value as unknown[];
  if (
    typeof kind !== 'string' ||
    typeof at !== 'string' ||
    !Number.isFinite(Date.parse(at)) ||
    typeof id !== 'string'
  ) {
    return null;
  }
  return { id, kind, created_at: at, pinned_at: pinned === 1 ? at : null };
}

/** One page of `rows`, which are already in the order above. */
export function sliceSessionPage<T extends SessionListRow>(
  rows: T[],
  { limit, offset, after }: SessionListPagination,
): SessionListPage<T> {
  const total = rows.length;
  let start = offset;
  if (after) {
    const next = rows.findIndex(
      (row) => compareSessionListRows(row, after) > 0,
    );
    start = next < 0 ? total : next;
  }
  const items = rows.slice(start, limit === null ? undefined : start + limit);
  const hasMore = start + items.length < total;
  return {
    items,
    total,
    offset: start,
    limit,
    hasMore,
    ...(limit !== null || after
      ? {
          nextCursor: hasMore ? encodeCursor(items[items.length - 1]) : null,
        }
      : {}),
  };
}
