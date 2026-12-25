/**
 * APNs push subscriptions: one row per iOS device token, owned by the signed-in
 * user and bound to the login session that registered it.
 *
 * Follows the exact same lifecycle guarantees as `web-push-store.ts`:
 * - ending a user session deletes its APNs device rows via SQLite trigger;
 * - a device token owned by another account is never silently reassigned.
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
}

export type ApnsEnvironment = 'production' | 'sandbox';

export interface ApnsPushSubscription {
  device_token: string;
  user_id: string;
  session_id: string;
  bundle_id: string;
  environment: ApnsEnvironment;
  platform: string;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
}

export interface ApnsPushSubscriptionInput {
  deviceToken: string;
  userId: string;
  sessionId: string;
  bundleId: string;
  environment: ApnsEnvironment;
  platform?: string;
  userAgent?: string | null;
}

let database: SqliteDatabase | null = null;
const statements = new Map<string, SqliteStatement>();

function requireDatabase(): SqliteDatabase {
  if (!database) throw new Error('APNs push store is not initialized');
  return database;
}

function stmt(sql: string): SqliteStatement {
  let statement = statements.get(sql);
  if (!statement) {
    statement = requireDatabase().prepare(sql);
    statements.set(sql, statement);
  }
  return statement;
}

export function initApnsPushStore(db: SqliteDatabase | null): void {
  database = db;
  statements.clear();
  if (!db) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS apns_push_subscriptions (
      device_token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      environment TEXT NOT NULL DEFAULT 'production',
      platform TEXT NOT NULL DEFAULT 'ios',
      user_agent TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_success_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_apns_push_subscriptions_user
      ON apns_push_subscriptions(user_id);
    CREATE INDEX IF NOT EXISTS idx_apns_push_subscriptions_session
      ON apns_push_subscriptions(session_id);
  `);

  const hasSessions = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_sessions'",
    )
    .get();
  if (hasSessions) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_apns_push_subscriptions_session_end
      AFTER DELETE ON user_sessions
      BEGIN
        DELETE FROM apns_push_subscriptions WHERE session_id = OLD.id;
      END;
    `);
  }
}

export function isApnsPushStoreReady(): boolean {
  return database !== null;
}

export function upsertApnsPushSubscription(
  input: ApnsPushSubscriptionInput,
): 'ok' | 'conflict' {
  const existing = stmt(
    'SELECT user_id FROM apns_push_subscriptions WHERE device_token = ?',
  ).get(input.deviceToken) as { user_id: string } | undefined;

  if (existing && existing.user_id !== input.userId) {
    return 'conflict';
  }

  const now = new Date().toISOString();
  stmt(
    `INSERT INTO apns_push_subscriptions (
      device_token, user_id, session_id, bundle_id, environment, platform, user_agent, created_at, updated_at, last_success_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(device_token) DO UPDATE SET
      session_id = excluded.session_id,
      bundle_id = excluded.bundle_id,
      environment = excluded.environment,
      platform = excluded.platform,
      user_agent = excluded.user_agent,
      updated_at = excluded.updated_at`,
  ).run(
    input.deviceToken,
    input.userId,
    input.sessionId,
    input.bundleId,
    input.environment,
    input.platform ?? 'ios',
    input.userAgent ?? null,
    now,
    now,
  );
  return 'ok';
}

export function listApnsPushSubscriptions(
  userId: string,
): ApnsPushSubscription[] {
  if (!database) return [];
  return stmt(
    `SELECT device_token, user_id, session_id, bundle_id, environment, platform, user_agent, created_at, updated_at, last_success_at
     FROM apns_push_subscriptions
     WHERE user_id = ?
     ORDER BY updated_at DESC`,
  ).all(userId) as ApnsPushSubscription[];
}

export function listStaleApnsPushSubscriptions(
  userId: string,
  keepNewest: number,
): ApnsPushSubscription[] {
  return stmt(
    `SELECT device_token, user_id, session_id, bundle_id, environment, platform, user_agent, created_at, updated_at, last_success_at
     FROM apns_push_subscriptions
     WHERE user_id = ?
     ORDER BY updated_at DESC
     LIMIT -1 OFFSET ?`,
  ).all(userId, keepNewest) as ApnsPushSubscription[];
}

export function deleteApnsPushSubscription(
  deviceToken: string,
  userId?: string,
): number {
  if (userId) {
    return stmt(
      'DELETE FROM apns_push_subscriptions WHERE device_token = ? AND user_id = ?',
    ).run(deviceToken, userId).changes;
  }
  return stmt('DELETE FROM apns_push_subscriptions WHERE device_token = ?').run(
    deviceToken,
  ).changes;
}

export function markApnsPushSuccess(deviceToken: string): void {
  const now = new Date().toISOString();
  stmt(
    'UPDATE apns_push_subscriptions SET last_success_at = ?, updated_at = ? WHERE device_token = ?',
  ).run(now, now, deviceToken);
}

/**
 * Move a session's APNs subscriptions to the session replacing it, so the
 * device that changed the password keeps its push while other sessions end.
 */
export function moveApnsPushSubscriptionsToSession(
  userId: string,
  fromSessionId: string,
  toSessionId: string,
): number {
  if (!database) return 0;
  return stmt(
    `UPDATE apns_push_subscriptions SET session_id = ?
     WHERE user_id = ? AND session_id = ?`,
  ).run(toSessionId, userId, fromSessionId).changes;
}
