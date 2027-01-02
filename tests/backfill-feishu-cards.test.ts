import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-card-backfill-'));
const storeDir = path.join(root, 'template');
const groupsDir = path.join(root, 'groups');
vi.mock('../src/config.js', () => ({
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const db = await import('../src/db.js');
const { backfillFeishuCards } =
  await import('../scripts/backfill-feishu-cards.js');

let caseDir: string;
let dbPath: string;
let conn: Database.Database;
const time = '2026-12-29T08:00:00.000Z';
const card = {
  schema: '2.0',
  header: {
    title: { tag: 'plain_text', content: '分析完成' },
    theme: { color_style: 'green' },
  },
  body: {
    elements: [
      { tag: 'markdown', content: '**完成** 12 个分组' },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '等待确认' },
            value: { nonce: 'secret-nonce', authorization: 'secret-auth' },
          },
        ],
      },
    ],
  },
};

beforeAll(() => {
  db.initDatabase();
  db.closeDatabase();
  const template = new Database(path.join(storeDir, 'messages.db'));
  template.pragma('journal_mode = DELETE');
  template.close();
});
beforeEach(() => {
  caseDir = fs.mkdtempSync(path.join(root, 'case-'));
  dbPath = path.join(caseDir, 'messages.db');
  fs.copyFileSync(path.join(storeDir, 'messages.db'), dbPath);
  conn = new Database(dbPath);
});
afterEach(() => {
  if (conn.open) conn.close();
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function seed(key = 'a') {
  const base = `web:workspace-${key}`;
  const agent = `agent-${key}`;
  const jid = `${base}#agent:${agent}`;
  const source = `feishu:oc_shared#account:bot#root:om_root_${key}#thread:omt_${key}`;
  const input = `om_input_${key}`;
  const run = `run-${key}`;
  const outbox = `outbox-${key}`;
  conn
    .prepare(
      `INSERT INTO agents (id, group_folder, chat_jid, name, prompt, status, kind, created_at)
    VALUES (?, ?, ?, 'Session', '', 'idle', 'conversation', ?)`,
    )
    .run(agent, `group-${key}`, base, time);
  conn
    .prepare(
      'INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)',
    )
    .run(jid, 'Session', time);
  conn
    .prepare(
      `INSERT INTO messages
    (id, chat_jid, source_jid, sender, content, timestamp, is_from_me)
    VALUES (?, ?, ?, 'user', '生成分析卡片', ?, 0)`,
    )
    .run(input, jid, source, time);
  conn
    .prepare(
      `INSERT INTO turn_runs
    (id, idempotency_key, provider, account_id, source_jid, chat_id, root_id,
     thread_id, agent_id, session_id, correlation_id, status, available_at, created_at, updated_at)
    VALUES (?, ?, 'feishu', 'bot', ?, 'oc_shared', ?, ?, ?, 'sdk-session', ?, 'completed', ?, ?, ?)`,
    )
    .run(
      run,
      run,
      source,
      `om_root_${key}`,
      `omt_${key}`,
      agent,
      input,
      time,
      time,
      time,
    );
  conn
    .prepare(
      `INSERT INTO channel_outbox
    (id, turn_run_id, ordinal, kind, idempotency_key, provider, account_id, source_jid,
     chat_id, root_id, thread_id, payload, payload_hash, status, provider_message_id,
     delivered_at, available_at, created_at, updated_at)
    VALUES (?, ?, 0, 'mutation', ?, 'feishu', 'bot', ?, 'oc_shared', ?, ?, ?, 'hash',
     'delivered', ?, ?, ?, ?, ?)`,
    )
    .run(
      outbox,
      run,
      outbox,
      source,
      `om_root_${key}`,
      `omt_${key}`,
      JSON.stringify({ operation: 'send_card', params: { card } }),
      'happyclaw-synthetic:0123456789abcdef0123456789abcdef',
      time,
      time,
      time,
      time,
    );
  return {
    base,
    agent,
    jid,
    source,
    input,
    run,
    outbox,
    id: `feishu-card:legacy:${outbox}`,
  };
}

describe('offline Feishu card backfill', () => {
  test('default dry-run leaves real database bytes and files unchanged', () => {
    seed();
    conn.close();
    const before = fs.readFileSync(dbPath);
    const files = fs.readdirSync(caseDir);
    expect(backfillFeishuCards({ dbPath })).toMatchObject({
      mode: 'dry-run',
      scanned: 1,
      eligible: 1,
      inserted: 0,
      skipped: {},
    });
    expect(fs.readFileSync(dbPath)).toEqual(before);
    expect(fs.readdirSync(caseDir)).toEqual(files);
  });

  test('applies a sanitized snapshot once, preserving source, time and existing cursors across restart', () => {
    const item = seed();
    const original = conn
      .prepare('SELECT * FROM message_ingest_sequences')
      .all();
    expect(backfillFeishuCards({ dbPath, apply: true }).inserted).toBe(1);
    conn.close();
    conn = new Database(dbPath);
    const row = conn
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(item.id) as Record<string, unknown>;
    expect(row).toMatchObject({
      chat_jid: item.jid,
      source_jid: item.source,
      timestamp: time,
      is_from_me: 1,
      source_kind: 'sdk_send_message',
      history_recovery_allowed: 0,
      turn_id: item.input,
      session_id: 'sdk-session',
    });
    expect(row.content).toContain('初次发送快照，最新状态未知');
    expect(row.content).toContain('12 个分组');
    const attachment = JSON.parse(row.attachments as string)[0];
    expect(attachment).toMatchObject({
      type: 'feishu_card',
      historical: true,
      color: 'green',
    });
    expect(attachment.messageId).toBeUndefined();
    expect(JSON.stringify(row)).not.toMatch(
      /secret-nonce|secret-auth|nonce|authorization/,
    );
    const beforeReplay = JSON.stringify(row);
    expect(backfillFeishuCards({ dbPath, apply: true })).toMatchObject({
      eligible: 0,
      inserted: 0,
      skipped: { already_present: 1 },
    });
    expect(
      JSON.stringify(
        conn.prepare('SELECT * FROM messages WHERE id = ?').get(item.id),
      ),
    ).toBe(beforeReplay);
    expect(
      conn
        .prepare('SELECT * FROM message_ingest_sequences WHERE message_id = ?')
        .all(item.input),
    ).toEqual(original);
    expect(
      conn
        .prepare('SELECT id FROM messages WHERE history_recovery_allowed = 1')
        .all(),
    ).toEqual([{ id: item.input }]);
  });

  test('keeps six topics in their original sessions', () => {
    const items = Array.from({ length: 6 }, (_, i) => seed(String(i)));
    expect(backfillFeishuCards({ dbPath, apply: true }).inserted).toBe(6);
    for (const item of items) {
      expect(
        conn
          .prepare(
            'SELECT id, source_jid FROM messages WHERE chat_jid = ? AND is_from_me = 1',
          )
          .all(item.jid),
      ).toEqual([{ id: item.id, source_jid: item.source }]);
    }
  });

  test('skips failed, uncertain, true receipts and absent or malformed payloads', () => {
    const statuses = ['failed', 'uncertain'];
    for (const status of statuses) {
      const item = seed(status);
      conn
        .prepare('UPDATE channel_outbox SET status = ? WHERE id = ?')
        .run(status, item.outbox);
    }
    const real = seed('real');
    conn
      .prepare('UPDATE channel_outbox SET provider_message_id = ? WHERE id = ?')
      .run('om_real', real.outbox);
    const absent = seed('absent');
    conn
      .prepare('UPDATE channel_outbox SET payload = NULL WHERE id = ?')
      .run(absent.outbox);
    const invalid = seed('invalid');
    conn
      .prepare('UPDATE channel_outbox SET payload = ? WHERE id = ?')
      .run('{broken', invalid.outbox);
    expect(backfillFeishuCards({ dbPath, apply: true })).toMatchObject({
      inserted: 0,
      skipped: {
        not_delivered: 2,
        not_legacy_receipt: 1,
        missing_payload: 1,
        invalid_payload: 1,
      },
    });
  });

  test('rejects moved sessions, missing inputs, mismatched turn routes and unproved reply targets', () => {
    const moved = seed('moved');
    conn
      .prepare('UPDATE agents SET chat_jid = ? WHERE id = ?')
      .run('web:another-owner', moved.agent);
    const missing = seed('missing');
    conn.prepare('DELETE FROM messages WHERE id = ?').run(missing.input);
    const mismatch = seed('mismatch');
    conn
      .prepare('UPDATE turn_runs SET account_id = ? WHERE id = ?')
      .run('other-bot', mismatch.run);
    const reply = seed('reply');
    conn.prepare('UPDATE channel_outbox SET payload = ? WHERE id = ?').run(
      JSON.stringify({
        operation: 'send_card',
        params: { card, replyToMessageId: 'om_another_topic' },
      }),
      reply.outbox,
    );
    expect(backfillFeishuCards({ dbPath, apply: true })).toMatchObject({
      inserted: 0,
      skipped: {
        missing_session: 1,
        missing_source_input: 1,
        route_mismatch: 1,
        unverified_reply_target: 1,
      },
    });
  });

  test('does not resurrect a deleted projection or withdrawn input', () => {
    const item = seed();
    backfillFeishuCards({ dbPath, apply: true });
    conn.prepare('DELETE FROM messages WHERE id = ?').run(item.id);
    const withdrawn = seed('withdrawn');
    conn
      .prepare("UPDATE messages SET delivery_status = 'cancelled' WHERE id = ?")
      .run(withdrawn.input);
    expect(backfillFeishuCards({ dbPath, apply: true })).toMatchObject({
      inserted: 0,
      skipped: { deleted_projection: 1, missing_source_input: 1 },
    });
  });

  test('requires an existing absolute file and refuses incomplete schema without migration', () => {
    expect(() => backfillFeishuCards({ dbPath: 'messages.db' })).toThrow(
      'absolute',
    );
    expect(() => backfillFeishuCards({ dbPath: caseDir })).toThrow(
      'existing database file',
    );
    const missing = path.join(caseDir, 'missing.db');
    expect(() =>
      backfillFeishuCards({ dbPath: missing, apply: true }),
    ).toThrow();
    expect(fs.existsSync(missing)).toBe(false);
    seed();
    conn.exec('DROP TRIGGER messages_assign_ingest_sequence');
    expect(() => backfillFeishuCards({ dbPath, apply: true })).toThrow(
      'trigger is missing',
    );
    expect(conn.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({
      n: 1,
    });
  });

  test('CLI reports counts only and never reads a working-directory environment', () => {
    seed();
    const poisonDir = path.join(caseDir, 'do-not-create');
    fs.writeFileSync(
      path.join(caseDir, '.env'),
      `HAPPYCLAW_DATA_DIR=${poisonDir}\n`,
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        path.resolve('node_modules/tsx/dist/loader.mjs'),
        path.resolve('scripts/backfill-feishu-cards.ts'),
        '--db',
        dbPath,
        '--dry-run',
      ],
      { cwd: caseDir, encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mode: 'dry-run',
      eligible: 1,
      inserted: 0,
    });
    expect(`${result.stdout}${result.stderr}`).not.toMatch(
      /secret|nonce|om_input|web:|outbox-a/,
    );
    expect(fs.existsSync(poisonDir)).toBe(false);
    expect(fs.existsSync(path.join(caseDir, 'data'))).toBe(false);
  });
});
