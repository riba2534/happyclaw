/**
 * Paging of a workspace's session list (`GET /api/groups/:jid/agents|sessions`
 * and the `include_sessions` bundle of `GET /api/groups`).
 *
 * The order is the shared list order of `session-order.ts`: pinned first, then
 * the most recent activity, then the id. A page continues either from an
 * opaque keyset `cursor` (the order key of the last row it returned, so rows
 * moving between requests never repeat or vanish from what is left) or, for
 * older clients, from an `offset`. Without `limit`, `cursor` or `offset` the
 * whole list is one page, as before paging existed.
 */

import { sessionActivityAt, type OrderableSession } from './session-order.js';

export const SESSION_PAGE_MAX_LIMIT = 200;

export interface SessionPageRequest {
  /** Rows per page; null means the whole remaining list. */
  limit: number | null;
  /** Rows to skip (legacy paging); ignored when a cursor is given. */
  offset: number;
  /** Order key of the last row of the previous page. */
  after: SessionOrderKey | null;
  /** True when the caller asked for any paging at all. */
  paged: boolean;
  /** `view=list`: leave out the large per-session fields. */
  listView: boolean;
}

export interface SessionOrderKey {
  /** 1 when pinned by the viewer. */
  p: 0 | 1;
  /** Activity time in ms (see `sessionActivityAt`). */
  t: number;
  id: string;
}

export interface SessionPage<T> {
  items: T[];
  total: number;
  hasMore: boolean;
  /** Cursor for the next page; null when this page is the last. */
  nextCursor: string | null;
}

function timeOf(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sessionOrderKey(session: OrderableSession): SessionOrderKey {
  return {
    p: session.pinned_at ? 1 : 0,
    t: timeOf(sessionActivityAt(session)),
    id: session.id,
  };
}

/** Negative when `a` is listed before `b` (same order as `compareSessionsForList`). */
export function compareSessionOrderKeys(
  a: SessionOrderKey,
  b: SessionOrderKey,
): number {
  if (a.p !== b.p) return b.p - a.p;
  if (a.t !== b.t) return b.t - a.t;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function encodeSessionCursor(key: SessionOrderKey): string {
  return Buffer.from(JSON.stringify({ v: 1, ...key }), 'utf8').toString(
    'base64url',
  );
}

export function decodeSessionCursor(raw: string): SessionOrderKey | null {
  try {
    const value = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    if (
      value?.v !== 1 ||
      (value.p !== 0 && value.p !== 1) ||
      typeof value.t !== 'number' ||
      !Number.isFinite(value.t) ||
      typeof value.id !== 'string' ||
      !value.id
    ) {
      return null;
    }
    return { p: value.p, t: value.t, id: value.id };
  } catch {
    return null;
  }
}

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : Number.NaN;
}

/** Read `limit`, `cursor`, `offset` and `view` from a query string. */
export function parseSessionPageQuery(query: {
  limit?: string;
  cursor?: string;
  offset?: string;
  view?: string;
}): { ok: true; value: SessionPageRequest } | { ok: false; error: string } {
  const limit = parseNonNegativeInt(query.limit);
  if (limit !== null && (Number.isNaN(limit) || limit < 1)) {
    return { ok: false, error: 'limit must be a positive integer' };
  }
  const offset = parseNonNegativeInt(query.offset);
  if (offset !== null && Number.isNaN(offset)) {
    return { ok: false, error: 'offset must be a non-negative integer' };
  }
  let after: SessionOrderKey | null = null;
  if (query.cursor) {
    after = decodeSessionCursor(query.cursor);
    if (!after) return { ok: false, error: 'Invalid cursor' };
  }
  if (query.view && query.view !== 'list' && query.view !== 'full') {
    return { ok: false, error: 'view must be list or full' };
  }
  return {
    ok: true,
    value: {
      limit: limit === null ? null : Math.min(limit, SESSION_PAGE_MAX_LIMIT),
      offset: offset ?? 0,
      after,
      paged: limit !== null || offset !== null || after !== null,
      listView: query.view === 'list',
    },
  };
}

/** One page of `ordered` (already in the shared list order). */
export function pageSessions<T extends OrderableSession>(
  ordered: readonly T[],
  request: Pick<SessionPageRequest, 'limit' | 'offset' | 'after'>,
): SessionPage<T> {
  const after = request.after;
  let start: number;
  if (after) {
    start = ordered.findIndex(
      (session) => compareSessionOrderKeys(sessionOrderKey(session), after) > 0,
    );
    if (start < 0) start = ordered.length;
  } else {
    start = Math.min(request.offset, ordered.length);
  }
  const end =
    request.limit === null
      ? ordered.length
      : Math.min(ordered.length, start + request.limit);
  const items = ordered.slice(start, end);
  const hasMore = end < ordered.length;
  const last = items[items.length - 1];
  return {
    items,
    total: ordered.length,
    hasMore,
    nextCursor:
      hasMore && last ? encodeSessionCursor(sessionOrderKey(last)) : null,
  };
}
