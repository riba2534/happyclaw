import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'message-ingest-sequence-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
const dataDir = path.join(root, 'data');

vi.mock('../src/config.js', () => ({
  DATA_DIR: dataDir,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

function store(jid: string, id: string, timestamp: string, content = id): void {
  db.ensureChatExists(jid);
  db.storeMessageDirect(id, jid, 'user', 'User', content, timestamp, false);
}

describe('host message ingest sequence', () => {
  test('paginates 52 same-timestamp rows without gaps or duplicates', () => {
    db.initDatabase();
    const jid = 'telegram:same-second#account:test';
    const timestamp = '2026-08-31T00:00:00.000Z';
    const inserted = Array.from(
      { length: 52 },
      (_, index) => `id-${String(51 - index).padStart(2, '0')}`,
    );
    for (const id of inserted) store(jid, id, timestamp);

    const seen: string[] = [];
    let beforeSequence: number | undefined;
    do {
      const page = db.getMessagesPage(jid, undefined, 10, beforeSequence);
      seen.push(...page.map((message) => message.id));
      beforeSequence = page.at(-1)?.ingest_sequence;
      if (page.length < 10) break;
    } while (beforeSequence !== undefined);

    expect(seen).toEqual([...inserted].reverse());
    expect(new Set(seen).size).toBe(52);
    expect(db.getMessagesPage(jid, undefined, 10, 0)).toEqual([]);
    expect(db.getMessagesPageMulti([jid], undefined, 10, 0)).toEqual([]);
  });

  test('consumes same-second random IDs and late old timestamps by arrival order', () => {
    const jid = 'whatsapp:late-clock#account:test';
    const timestamp = '2026-08-31T01:00:00.000Z';
    store(jid, 'z-random-id', timestamp);
    const first = db.getMessageCursor(jid, 'z-random-id')!;

    store(jid, 'a-random-id', timestamp);
    store(jid, 'late-old-clock', '2020-01-01T00:00:00.000Z');

    expect(
      db.getMessagesSince(jid, first).map((message) => message.id),
    ).toEqual(['a-random-id', 'late-old-clock']);
  });

  test('keeps sequence stable across replace and database restart', () => {
    const jid = 'web:restart-sequence';
    const firstTimestamp = '2026-08-31T02:00:00.000Z';
    store(jid, 'replace-me', firstTimestamp, 'first');
    const beforeReplace = db.getMessageCursor(jid, 'replace-me')!;

    store(jid, 'replace-me', '2026-08-31T03:00:00.000Z', 'updated');
    expect(db.getMessageCursor(jid, 'replace-me')?.sequence).toBe(
      beforeReplace.sequence,
    );

    db.closeDatabase();
    db.initDatabase();
    const restored = db.resolveMessageCursorSequence(
      { timestamp: firstTimestamp, id: 'replace-me' },
      jid,
    );
    expect(restored.sequence).toBe(beforeReplace.sequence);

    store(jid, 'after-restart', '2019-01-01T00:00:00.000Z');
    expect(
      db.getMessagesSince(jid, restored).map((message) => message.id),
    ).toEqual(['after-restart']);
  });

  test('uses one stable sequence across multi-JID history and incremental polling', () => {
    const left = 'web:multi-left';
    const right = 'feishu:multi-right#account:test';
    const timestamp = '2026-08-31T04:00:00.000Z';
    const ids = Array.from({ length: 52 }, (_, index) => `multi-${index}`);
    ids.forEach((id, index) =>
      store(index % 2 === 0 ? left : right, id, timestamp),
    );

    const firstPage = db.getMessagesPageMulti([left, right], undefined, 17);
    const secondPage = db.getMessagesPageMulti(
      [left, right],
      undefined,
      17,
      firstPage.at(-1)!.ingest_sequence,
    );
    expect([...firstPage, ...secondPage].map((message) => message.id)).toEqual(
      [...ids].reverse().slice(0, 34),
    );

    const after = firstPage.at(-1)!.ingest_sequence!;
    expect(
      db
        .getMessagesAfterMulti([left, right], '', 100, after)
        .map((message) => message.id),
    ).toEqual(
      firstPage
        .slice(0, -1)
        .reverse()
        .map((message) => message.id),
    );
  });

  test('unknown deleted legacy anchor fails safe by replaying instead of skipping', () => {
    const jid = 'web:missing-legacy-anchor';
    store(jid, 'still-present', '2026-08-31T05:00:00.000Z');
    const legacy = db.resolveMessageCursorSequence(
      {
        timestamp: '2026-08-31T04:59:59.000Z',
        id: 'already-deleted-before-v74',
      },
      jid,
    );
    expect(legacy.sequence).toBe(0);
    expect(
      db.getMessagesSince(jid, legacy).map((message) => message.id),
    ).toEqual(['still-present']);
  });

  test('replays fresh-session history by host arrival rather than provider clock', () => {
    const jid = 'telegram:history-order#account:test';
    store(jid, 'first-arrival', '2026-08-31T06:00:00.000Z');
    store(jid, 'late-old-clock', '2020-01-01T00:00:00.000Z');

    // The API is newest-first; buildRecentConversationHistoryContext reverses
    // this page and therefore presents first-arrival before late-old-clock.
    expect(
      db
        .getConversationHistoryMessagesPage(jid, new Set(), 30)
        .map((message) => message.id),
    ).toEqual(['late-old-clock', 'first-arrival']);
  });
});

describe('a reply replaced in place', () => {
  beforeAll(() => {
    if (!db.isDatabaseInitialized()) db.initDatabase();
  });
  function reply(
    jid: string,
    id: string,
    content: string,
    turnId: string,
    resequenceReplacedReply = true,
  ): string {
    db.ensureChatExists(jid);
    return db.storeMessageDirect(
      id,
      jid,
      'happyclaw-agent',
      'HappyClaw',
      content,
      new Date().toISOString(),
      true,
      {
        meta: { turnId, sourceKind: 'sdk_final' },
        resequenceReplacedReply,
      },
    );
  }
  const sequenceOf = (jid: string, id: string) =>
    db.getMessageCursor(jid, id)!.sequence!;
  const readAfter = (jid: string, afterSequence: number) =>
    db.getMessagesAfter(jid, '', 50, afterSequence).map((m) => m.id);

  test('moves behind a cursor that passed it, and only it', () => {
    const jid = 'web:replaced-reply#agent:s1';
    const other = 'web:replaced-reply#agent:s2';
    store(jid, 'input', '2026-12-10T00:00:00.000Z');
    reply(jid, 'held', '⏳ 1 个后台任务运行中', 'input');
    store(jid, 'follow-up', '2026-12-10T00:00:01.000Z');
    store(other, 'other-row', '2026-12-10T00:00:02.000Z');
    const inputSequence = sequenceOf(jid, 'input');
    const followUpSequence = sequenceOf(jid, 'follow-up');
    const otherSequence = sequenceOf(other, 'other-row');

    reply(jid, 'held', 'The summary.', 'input');
    expect(readAfter(jid, followUpSequence)).toEqual(['held']);
    expect(db.getMessagesAfter(jid, '', 50, followUpSequence)[0].content).toBe(
      'The summary.',
    );
    expect(sequenceOf(jid, 'input')).toBe(inputSequence);
    expect(sequenceOf(jid, 'follow-up')).toBe(followUpSequence);
    expect(sequenceOf(other, 'other-row')).toBe(otherSequence);
    expect(db.getMessagesPage(jid).map((m) => m.id)).toEqual([
      'held',
      'follow-up',
      'input',
    ]);
    // Moving a reply never hands an input to the agent again.
    expect(
      db.getMessagesSince(jid, {
        timestamp: '',
        id: '',
        sequence: inputSequence,
      }),
    ).toEqual([expect.objectContaining({ id: 'follow-up' })]);
  });

  test('a replayed write stays one row', () => {
    const jid = 'web:replayed-reply#agent:s1';
    reply(jid, 'held', 'Working…', 'turn');
    const cursor = sequenceOf(jid, 'held');
    reply(jid, 'held', 'Done.', 'turn');
    const afterFirst = sequenceOf(jid, 'held');
    reply(jid, 'held', 'Done.', 'turn');
    expect(readAfter(jid, cursor)).toEqual(['held']);
    expect(readAfter(jid, afterFirst)).toEqual(['held']);
    expect(db.getMessagesPage(jid)).toEqual([
      expect.objectContaining({ id: 'held', content: 'Done.' }),
    ]);
  });

  test('a final answer stored under a new id upgrades the turn row and moves it', () => {
    const jid = 'web:upgraded-reply#agent:s1';
    reply(jid, 'checkpoint', 'Working…', 'turn');
    const cursor = sequenceOf(jid, 'checkpoint');
    expect(reply(jid, 'fresh-id', 'Done.', 'turn')).toBe('checkpoint');
    expect(readAfter(jid, cursor)).toEqual(['checkpoint']);
  });

  test('a new reply takes the sequence it was given', () => {
    const jid = 'web:new-reply#agent:s1';
    store(jid, 'input', '2026-12-10T00:00:00.000Z');
    const cursor = sequenceOf(jid, 'input');
    reply(jid, 'answer', 'Hello.', 'input');
    expect(sequenceOf(jid, 'answer')).toBe(cursor + 1);
  });

  test('without the option, or for an input, the sequence stays', () => {
    const jid = 'web:kept-sequence#agent:s1';
    reply(jid, 'kept', 'first', 'turn', false);
    const kept = sequenceOf(jid, 'kept');
    reply(jid, 'kept', 'second', 'turn', false);
    expect(sequenceOf(jid, 'kept')).toBe(kept);

    store(jid, 'input', '2026-12-10T00:00:00.000Z', 'first');
    const input = sequenceOf(jid, 'input');
    db.storeMessageDirect(
      'input',
      jid,
      'user',
      'User',
      'second',
      '2026-12-10T00:00:00.000Z',
      false,
      { resequenceReplacedReply: true },
    );
    expect(sequenceOf(jid, 'input')).toBe(input);
  });
});
