import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(
  path.join(os.tmpdir(), 'message-ingest-sequences-cleanup-'),
);
const storeDir = path.join(tmp, 'db');
const dbPath = path.join(storeDir, 'messages.db');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: tmp,
  STORE_DIR: storeDir,
  GROUPS_DIR: path.join(tmp, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');

function ingestRows(
  chatJid: string,
): Array<{ message_id: string; sequence: number }> {
  const conn = new Database(dbPath, { readonly: true });
  try {
    return conn
      .prepare(
        'SELECT message_id, sequence FROM message_ingest_sequences WHERE chat_jid = ? ORDER BY sequence ASC',
      )
      .all(chatJid) as Array<{ message_id: string; sequence: number }>;
  } finally {
    conn.close();
  }
}

function storeMsg(chatJid: string, id: string, content = 'hello'): void {
  db.ensureChatExists(chatJid);
  db.storeMessageDirect(
    id,
    chatJid,
    'user-1',
    'User',
    content,
    '2026-12-25T00:00:00.000Z',
    false,
  );
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('message_ingest_sequences cleanup', () => {
  test('a deleted message the provider sends again is not new input', () => {
    const chat = 'web:ws-single#agent:s1';
    storeMsg(chat, 'm1', 'first');
    storeMsg(chat, 'm2', 'second');
    const committed = db.getMessageCursor(chat, 'm2')!;
    const before = ingestRows(chat);

    expect(db.deleteMessage(chat, 'm2')).toBe(true);
    // Nor after a restart, which prunes orphans and forgets what the
    // connector had seen.
    db.pruneOrphanMessageIngestSequences();
    expect(ingestRows(chat)).toEqual(before);

    storeMsg(chat, 'm2', 'second');
    expect(ingestRows(chat)).toEqual(before);
    expect(db.getMessagesSince(chat, committed)).toEqual([]);
  });

  test('a cursor without a sequence keeps its place when its message is deleted', () => {
    const chat = 'web:ws-anchor#agent:s1';
    for (const id of ['m1', 'm2', 'm3']) storeMsg(chat, id);
    const legacy = { timestamp: '2026-12-25T00:00:00.000Z', id: 'm2' };

    db.deleteMessage(chat, 'm2');
    db.pruneOrphanMessageIngestSequences();
    // Reading from zero would run m1 again.
    expect(db.getMessagesSince(chat, legacy).map((m) => m.id)).toEqual(['m3']);
  });

  test('deleteMessagesForChatJid and deleteChatHistory remove chat sequences without affecting siblings', () => {
    const a = 'web:ws-chat#agent:a';
    const b = 'web:ws-chat#agent:b';
    const c = 'web:ws-chat#agent:c';
    storeMsg(a, 'm1');
    storeMsg(b, 'm2');
    storeMsg(c, 'm3');

    db.deleteMessagesForChatJid(a);
    expect(ingestRows(a)).toEqual([]);
    expect(ingestRows(b).map((r) => r.message_id)).toEqual(['m2']);

    db.deleteChatHistory(b);
    expect(ingestRows(b)).toEqual([]);
    expect(ingestRows(c).map((r) => r.message_id)).toEqual(['m3']);
  });

  test('deleteGroupData removes sequences for the workspace and all #agent: sessions', () => {
    const ws = 'web:ws-tree';
    const s1 = `${ws}#agent:sess-1`;
    const other = 'web:ws-other#agent:sess-2';
    storeMsg(ws, 'root-m1');
    storeMsg(s1, 'sess-m1');
    storeMsg(other, 'other-m1');

    db.deleteGroupData(ws, 'ws-tree');
    expect(ingestRows(ws)).toEqual([]);
    expect(ingestRows(s1)).toEqual([]);
    expect(ingestRows(other).map((r) => r.message_id)).toEqual(['other-m1']);
  });

  test('pruneOrphanMessageIngestSequences removes the rows of deleted chats only', () => {
    const liveChat = 'web:ws-prune#agent:live';
    storeMsg(liveChat, 'live-1');
    const conn = new Database(dbPath);
    try {
      conn
        .prepare(
          'INSERT INTO message_ingest_sequences (chat_jid, message_id) VALUES (?, ?)',
        )
        .run('web:ws-gone#agent:old', 'ghost-1');
      conn
        .prepare(
          'INSERT INTO message_ingest_sequences (chat_jid, message_id) VALUES (?, ?)',
        )
        .run(liveChat, 'deleted-1');
    } finally {
      conn.close();
    }

    const pruned = db.pruneOrphanMessageIngestSequences();
    expect(pruned).toBe(1);
    expect(ingestRows('web:ws-gone#agent:old')).toEqual([]);
    expect(ingestRows(liveChat).map((r) => r.message_id)).toEqual([
      'live-1',
      'deleted-1',
    ]);
  });

  test('INSERT OR REPLACE via storeMessageDirect preserves original ingest sequence', () => {
    const chat = 'web:ws-replace#agent:s1';
    storeMsg(chat, 'm1', 'v1');
    storeMsg(chat, 'm2', 'v1');
    const before = ingestRows(chat);
    expect(before).toHaveLength(2);

    storeMsg(chat, 'm1', 'v2');
    const after = ingestRows(chat);
    expect(after).toEqual(before);
  });
});
