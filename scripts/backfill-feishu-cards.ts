/** Offline recovery of legacy, acknowledged Feishu card snapshots. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import Database from 'better-sqlite3';

import { parseChannelAddress } from '../src/channel-address.js';
import { normalizeFeishuCardForSend } from '../src/feishu-capability.js';
import { feishuCardView } from '../src/feishu-card-view.js';

const HISTORY_NOTICE = '初次发送快照，最新状态未知';
const LEGACY_RECEIPT = /^happyclaw-synthetic:[a-f0-9]{32}$/;

interface OutboxRow {
  row_id: number;
  id: string;
  turn_run_id: string;
  provider: string;
  account_id: string;
  source_jid: string;
  chat_id: string | null;
  root_id: string | null;
  thread_id: string | null;
  status: string;
  provider_message_id: string | null;
  payload: string | null;
  delivered_at: string | null;
}

interface RunRow {
  provider: string;
  account_id: string;
  source_jid: string;
  chat_id: string | null;
  root_id: string | null;
  thread_id: string | null;
  agent_id: string | null;
  session_id: string | null;
  correlation_id: string | null;
}

interface Projection {
  id: string;
  chatJid: string;
  sourceJid: string;
  content: string;
  attachments: string;
  timestamp: string;
  turnId: string;
  sessionId: string | null;
}

export interface FeishuCardBackfillReport {
  mode: 'dry-run' | 'apply';
  scanned: number;
  eligible: number;
  inserted: number;
  skipped: Record<string, number>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function jsonRecord(value: string | null): Record<string, unknown> | undefined {
  try {
    return value ? record(JSON.parse(value)) : undefined;
  } catch {
    return undefined;
  }
}

/** Refuse incomplete databases instead of bootstrapping or migrating them. */
function assertSchema(db: Database.Database): void {
  const required = {
    channel_outbox: [
      'id',
      'turn_run_id',
      'provider',
      'account_id',
      'source_jid',
      'chat_id',
      'root_id',
      'thread_id',
      'status',
      'kind',
      'provider_message_id',
      'payload',
      'delivered_at',
    ],
    turn_runs: [
      'id',
      'provider',
      'account_id',
      'source_jid',
      'chat_id',
      'root_id',
      'thread_id',
      'agent_id',
      'session_id',
      'correlation_id',
    ],
    agents: ['id', 'chat_jid'],
    chats: ['jid'],
    messages: [
      'id',
      'chat_jid',
      'source_jid',
      'sender',
      'sender_name',
      'content',
      'timestamp',
      'is_from_me',
      'attachments',
      'channel_context',
      'turn_id',
      'session_id',
      'source_kind',
      'history_recovery_allowed',
      'delivery_status',
      'finalization_reason',
    ],
    message_ingest_sequences: ['chat_jid', 'message_id', 'sequence'],
  };
  for (const [table, expected] of Object.entries(required)) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    if (
      expected.some((column) => !columns.some((item) => item.name === column))
    ) {
      throw new Error(`Unsupported database schema for ${table}`);
    }
  }
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_assign_ingest_sequence' AND tbl_name = 'messages'",
      )
      .get()
  ) {
    throw new Error('The message ingest sequence trigger is missing');
  }
}

function planRow(db: Database.Database, row: OutboxRow): Projection | string {
  if (row.status !== 'delivered') return 'not_delivered';
  if (!LEGACY_RECEIPT.test(row.provider_message_id ?? ''))
    return 'not_legacy_receipt';
  if (!row.payload) return 'missing_payload';
  const payload = jsonRecord(row.payload);
  if (!payload) return 'invalid_payload';
  if (payload.operation !== 'send_card') return 'not_send_card';
  const params = record(payload.params);
  const card = record(params?.card);
  if (!card || Object.keys(card).length === 0) return 'missing_card';
  if (!row.delivered_at || !Number.isFinite(Date.parse(row.delivered_at))) {
    return 'missing_delivery_time';
  }

  const run = db
    .prepare('SELECT * FROM turn_runs WHERE id = ?')
    .get(row.turn_run_id) as RunRow | undefined;
  if (!run?.agent_id || !run.correlation_id) return 'missing_turn_owner';
  const routeFields = [
    'provider',
    'account_id',
    'source_jid',
    'chat_id',
    'root_id',
    'thread_id',
  ] as const;
  if (routeFields.some((key) => (row[key] ?? null) !== (run[key] ?? null))) {
    return 'route_mismatch';
  }
  const agent = db
    .prepare('SELECT chat_jid FROM agents WHERE id = ?')
    .get(run.agent_id) as { chat_jid: string } | undefined;
  if (!agent?.chat_jid || agent.chat_jid.includes('#agent:'))
    return 'missing_session';
  const chatJid = `${agent.chat_jid}#agent:${run.agent_id}`;
  if (!db.prepare('SELECT 1 FROM chats WHERE jid = ?').get(chatJid)) {
    return 'missing_session';
  }
  const input = db
    .prepare(
      `SELECT source_jid, channel_context FROM messages
     WHERE chat_jid = ? AND id = ? AND is_from_me = 0
       AND COALESCE(delivery_status, '') <> 'cancelled'
       AND finalization_reason IS NULL`,
    )
    .get(chatJid, run.correlation_id) as
    | {
        source_jid: string | null;
        channel_context: string | null;
      }
    | undefined;
  if (!input || input.source_jid !== row.source_jid)
    return 'missing_source_input';

  const address = parseChannelAddress(row.source_jid);
  const context = jsonRecord(input.channel_context);
  if (
    !address ||
    address.provider !== 'feishu' ||
    address.externalChatId !== row.chat_id ||
    (address.threadId ?? null) !== row.thread_id ||
    (address.rootMessageId ?? null) !== row.root_id ||
    (address.channelAccountId ?? context?.channelAccountId) !== row.account_id
  )
    return 'ambiguous_route';

  // Older versions accepted an explicit anchor from a different topic.
  // Recover only when the saved input or another exact-route row proves it.
  const replyTo = params?.replyToMessageId;
  if (
    typeof replyTo === 'string' &&
    replyTo.trim() &&
    replyTo.trim() !== run.correlation_id &&
    replyTo.trim() !== row.root_id &&
    !db
      .prepare(
        'SELECT 1 FROM messages WHERE chat_jid = ? AND id = ? AND source_jid = ?',
      )
      .get(chatJid, replyTo.trim(), row.source_jid)
  )
    return 'unverified_reply_target';

  const id = `feishu-card:legacy:${row.id}`;
  const existing = db
    .prepare('SELECT chat_jid FROM messages WHERE id = ?')
    .all(id) as {
    chat_jid: string;
  }[];
  if (existing.length) {
    return existing.length === 1 && existing[0].chat_jid === chatJid
      ? 'already_present'
      : 'projection_owner_conflict';
  }
  if (
    db
      .prepare('SELECT 1 FROM message_ingest_sequences WHERE message_id = ?')
      .get(id)
  )
    return 'deleted_projection';

  const view = feishuCardView(normalizeFeishuCardForSend(card));
  return {
    id,
    chatJid,
    sourceJid: row.source_jid,
    content: `${HISTORY_NOTICE}\n\n${view.content}`,
    attachments: JSON.stringify([{ ...view.attachment, historical: true }]),
    timestamp: row.delivered_at,
    // A legacy run knows the triggering input, not a warm runner's deliveryId.
    turnId: run.correlation_id,
    sessionId: run.session_id,
  };
}

/** Reads only the explicitly selected file. No config, environment or API lookup. */
export function backfillFeishuCards(options: {
  dbPath: string;
  apply?: boolean;
}): FeishuCardBackfillReport {
  if (!path.isAbsolute(options.dbPath))
    throw new Error('--db must be an absolute path');
  if (!fs.statSync(options.dbPath).isFile())
    throw new Error('--db must name an existing database file');
  const apply = options.apply === true;
  const db = new Database(options.dbPath, {
    readonly: !apply,
    fileMustExist: true,
  });
  try {
    db.pragma('busy_timeout = 5000');
    if (apply) db.pragma('foreign_keys = ON');
    else db.pragma('query_only = ON');
    assertSchema(db);
    const report: FeishuCardBackfillReport = {
      mode: apply ? 'apply' : 'dry-run',
      scanned: 0,
      eligible: 0,
      inserted: 0,
      skipped: {},
    };
    const next = db.prepare(
      `SELECT rowid AS row_id, * FROM channel_outbox
       WHERE provider = 'feishu' AND kind = 'mutation' AND rowid > ?
       ORDER BY rowid LIMIT 1`,
    );
    const insert = apply
      ? db.prepare(
          `INSERT OR IGNORE INTO messages (
        id, chat_jid, source_jid, sender, sender_name, content, timestamp,
        is_from_me, attachments, turn_id, session_id, source_kind, history_recovery_allowed
      ) VALUES (
        @id, @chatJid, @sourceJid, 'happyclaw-agent', 'HappyClaw', @content,
        @timestamp, 1, @attachments, @turnId, @sessionId, 'sdk_send_message', 0
      )`,
        )
      : undefined;
    const processRow = (row: OutboxRow) => {
      const planned = planRow(db, row);
      report.scanned++;
      if (typeof planned === 'string') {
        report.skipped[planned] = (report.skipped[planned] ?? 0) + 1;
        return;
      }
      report.eligible++;
      if (insert) report.inserted += insert.run(planned).changes;
    };
    let after = 0;
    for (;;) {
      // Read the candidate and its routing evidence in one snapshot. An apply
      // takes a short write lock before reading, closing the delete/move race.
      const readNext = db.transaction(() => {
        const row = next.get(after) as OutboxRow | undefined;
        if (!row) return false;
        after = row.row_id;
        processRow(row);
        return true;
      });
      if (!(apply ? readNext.immediate() : readNext())) break;
    }
    return report;
  } finally {
    db.close();
  }
}

export function main(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      db: { type: 'string' },
      apply: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  if (!values.db) throw new Error('Pass --db with an absolute database path');
  if (values.apply && values['dry-run'])
    throw new Error('Choose --apply or --dry-run');
  // Report only counts and fixed reasons. Payloads, identities and credentials
  // never enter the output, including when a row is invalid.
  console.log(
    JSON.stringify(
      backfillFeishuCards({
        dbPath: values.db,
        apply: values.apply,
      }),
      null,
      2,
    ),
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    const safe =
      error instanceof Error &&
      [
        '--db must be an absolute path',
        '--db must name an existing database file',
        'Pass --db with an absolute database path',
        'Choose --apply or --dry-run',
        'The message ingest sequence trigger is missing',
      ].includes(error.message);
    console.error(
      safe
        ? (error as Error).message
        : 'Feishu card backfill failed. Check the database path, schema and access permissions.',
    );
    process.exitCode = 1;
  }
}
