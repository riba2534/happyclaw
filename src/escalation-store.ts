/**
 * Durable state of escalation requests, one row per card (account, chat,
 * turn). The row is the idempotency fence for the button: a claim moves it to
 * `pending` for exactly one caller, a finished request replays its result, and
 * a failed or unknown one may be claimed again (the webhook always receives
 * the same idempotency key).
 *
 * db.ts binds this module to its connection; no other module touches the
 * table directly.
 */

interface SqliteRunResult {
  changes: number;
}

interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
}

export type EscalationStatus = 'pending' | 'succeeded' | 'failed' | 'unknown';

export interface EscalationRecord {
  accountId: string;
  chatId: string;
  turnRunId: string;
  idempotencyKey: string;
  status: EscalationStatus;
  attempts: number;
  /** Counts the replies posted for this request; each one has its own key. */
  replySeq: number;
  requesterOpenId: string;
  resultUrl: string | null;
  resultChatId: string | null;
  resultMessage: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  claimedAt: string | null;
  completedAt: string | null;
}

/** A webhook call lasts 20 s; a `pending` row older than this is abandoned. */
export const ESCALATION_PENDING_TTL_MS = 60_000;
/** Rows older than this are dropped at startup, with their card long gone. */
export const ESCALATION_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

let database: SqliteDatabase | null = null;

function requireDatabase(): SqliteDatabase {
  if (!database) throw new Error('Escalation store is not initialized');
  return database;
}

/** Create the table (idempotent) and bind the store; null unbinds it. */
export function initEscalationStore(db: SqliteDatabase | null): void {
  database = db;
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS escalation_requests (
      account_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      turn_run_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown')),
      attempts INTEGER NOT NULL DEFAULT 0,
      reply_seq INTEGER NOT NULL DEFAULT 0,
      requester_open_id TEXT NOT NULL,
      result_url TEXT,
      result_chat_id TEXT,
      result_message TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      claimed_at TEXT,
      completed_at TEXT,
      PRIMARY KEY (account_id, chat_id, turn_run_id)
    );
    CREATE INDEX IF NOT EXISTS idx_escalation_requests_status
      ON escalation_requests(status, updated_at);
  `);
  pruneEscalationRequests();
}

interface Row {
  account_id: string;
  chat_id: string;
  turn_run_id: string;
  idempotency_key: string;
  status: EscalationStatus;
  attempts: number;
  reply_seq: number;
  requester_open_id: string;
  result_url: string | null;
  result_chat_id: string | null;
  result_message: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  completed_at: string | null;
}

function map(row: Row): EscalationRecord {
  return {
    accountId: row.account_id,
    chatId: row.chat_id,
    turnRunId: row.turn_run_id,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attempts: row.attempts,
    replySeq: row.reply_seq,
    requesterOpenId: row.requester_open_id,
    resultUrl: row.result_url,
    resultChatId: row.result_chat_id,
    resultMessage: row.result_message,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    claimedAt: row.claimed_at,
    completedAt: row.completed_at,
  };
}

export function getEscalationRequest(
  accountId: string,
  chatId: string,
  turnRunId: string,
): EscalationRecord | undefined {
  const row = requireDatabase()
    .prepare(
      `SELECT * FROM escalation_requests
       WHERE account_id = ? AND chat_id = ? AND turn_run_id = ?`,
    )
    .get(accountId, chatId, turnRunId) as Row | undefined;
  return row ? map(row) : undefined;
}

export type EscalationClaim =
  /** This caller owns the call; `attempt` fences its completion. */
  | { kind: 'claimed'; record: EscalationRecord; attempt: number }
  /** Another caller's request is still running. */
  | { kind: 'in_progress'; record: EscalationRecord }
  /** Already succeeded: show the stored result, send nothing. */
  | { kind: 'replay'; record: EscalationRecord };

export interface ClaimEscalationInput {
  accountId: string;
  chatId: string;
  turnRunId: string;
  idempotencyKey: string;
  requesterOpenId: string;
  now?: Date;
  pendingTtlMs?: number;
}

/**
 * Claims the request for one caller inside a transaction, so concurrent
 * clicks of one card never both reach the webhook.
 */
export function claimEscalation(input: ClaimEscalationInput): EscalationClaim {
  const connection = requireDatabase();
  const now = (input.now ?? new Date()).toISOString();
  const ttl = input.pendingTtlMs ?? ESCALATION_PENDING_TTL_MS;
  return connection.transaction((): EscalationClaim => {
    const existing = connection
      .prepare(
        `SELECT * FROM escalation_requests
         WHERE account_id = ? AND chat_id = ? AND turn_run_id = ?`,
      )
      .get(input.accountId, input.chatId, input.turnRunId) as Row | undefined;
    if (!existing) {
      connection
        .prepare(
          `INSERT INTO escalation_requests (
             account_id, chat_id, turn_run_id, idempotency_key, status,
             attempts, reply_seq, requester_open_id, created_at, updated_at,
             claimed_at
           ) VALUES (?, ?, ?, ?, 'pending', 1, 1, ?, ?, ?, ?)`,
        )
        .run(
          input.accountId,
          input.chatId,
          input.turnRunId,
          input.idempotencyKey,
          input.requesterOpenId,
          now,
          now,
          now,
        );
      const created = getEscalationRequest(
        input.accountId,
        input.chatId,
        input.turnRunId,
      )!;
      return { kind: 'claimed', record: created, attempt: 1 };
    }
    if (existing.status === 'succeeded') {
      // Every replay posts its own reply, so it gets its own sequence number.
      connection
        .prepare(
          `UPDATE escalation_requests SET reply_seq = reply_seq + 1
           WHERE account_id = ? AND chat_id = ? AND turn_run_id = ?`,
        )
        .run(input.accountId, input.chatId, input.turnRunId);
      return {
        kind: 'replay',
        record: getEscalationRequest(
          input.accountId,
          input.chatId,
          input.turnRunId,
        )!,
      };
    }
    if (existing.status === 'pending') {
      const claimedAt = existing.claimed_at
        ? Date.parse(existing.claimed_at)
        : 0;
      if (Date.parse(now) - claimedAt < ttl) {
        return { kind: 'in_progress', record: map(existing) };
      }
      // The caller died or stalled: its outcome is unknown, and this click
      // takes over with the same key.
    }
    const attempt = existing.attempts + 1;
    connection
      .prepare(
        `UPDATE escalation_requests
         SET status = 'pending', attempts = ?, reply_seq = reply_seq + 1,
             requester_open_id = ?, error = NULL, claimed_at = ?, updated_at = ?, completed_at = NULL
         WHERE account_id = ? AND chat_id = ? AND turn_run_id = ?`,
      )
      .run(
        attempt,
        input.requesterOpenId,
        now,
        now,
        input.accountId,
        input.chatId,
        input.turnRunId,
      );
    const reclaimed = getEscalationRequest(
      input.accountId,
      input.chatId,
      input.turnRunId,
    )!;
    return { kind: 'claimed', record: reclaimed, attempt };
  })();
}

export type EscalationResult =
  | {
      status: 'succeeded';
      url?: string;
      chatId?: string;
      message?: string;
    }
  | { status: 'failed' | 'unknown'; error: string; message?: string };

/**
 * Records the outcome of attempt `attempt`. A newer attempt (or a settled
 * row) wins: a late finisher changes nothing and gets false.
 */
export function completeEscalation(
  key: { accountId: string; chatId: string; turnRunId: string },
  attempt: number,
  result: EscalationResult,
  now: Date = new Date(),
): boolean {
  const stamp = now.toISOString();
  const changed = requireDatabase()
    .prepare(
      `UPDATE escalation_requests
       SET status = ?, result_url = ?, result_chat_id = ?, result_message = ?,
           error = ?, updated_at = ?, completed_at = ?
       WHERE account_id = ? AND chat_id = ? AND turn_run_id = ?
         AND status = 'pending' AND attempts = ?`,
    )
    .run(
      result.status,
      result.status === 'succeeded' ? (result.url ?? null) : null,
      result.status === 'succeeded' ? (result.chatId ?? null) : null,
      result.message ?? null,
      result.status === 'succeeded' ? null : result.error,
      stamp,
      stamp,
      key.accountId,
      key.chatId,
      key.turnRunId,
      attempt,
    );
  return changed.changes === 1;
}

/**
 * Startup repair: a request left `pending` by a process that died has an
 * unknown outcome (the webhook may have run). Returns how many were settled.
 */
export function settleAbandonedEscalations(now: Date = new Date()): number {
  const stamp = now.toISOString();
  return requireDatabase()
    .prepare(
      `UPDATE escalation_requests
       SET status = 'unknown', error = '服务重启时请求仍在进行',
           updated_at = ?, completed_at = ?
       WHERE status = 'pending'`,
    )
    .run(stamp, stamp).changes;
}

export function pruneEscalationRequests(now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - ESCALATION_RETENTION_MS);
  return requireDatabase()
    .prepare(`DELETE FROM escalation_requests WHERE updated_at < ?`)
    .run(cutoff.toISOString()).changes;
}
