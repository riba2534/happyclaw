import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-chat-projection-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
fs.mkdirSync(storeDir, { recursive: true });
fs.mkdirSync(groupsDir, { recursive: true });

vi.mock('../src/config.js', () => ({
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/channel-reliability-store.js');
const dbPath = path.join(storeDir, 'messages.db');
const route = {
  provider: 'feishu',
  accountId: 'projection-bot',
  sourceJid: 'feishu:projection-chat#account:projection-bot#thread:topic-a',
  chatId: 'projection-chat',
  threadId: 'topic-a',
};
const oldTime = '2020-01-01T00:00:00.000Z';
const chatProjection = { chatJid: route.sourceJid, turnId: 'warm-input-turn' };

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

function createOutbox(key: string, now: string = oldTime) {
  const run = store.createChannelTurnRun({
    ...route,
    idempotencyKey: key,
    now,
  }).run;
  const turnClaim = store.claimChannelTurnRunById(run.id, key, 60_000, now)!;
  store.completeChannelTurnRun(turnClaim, { now });
  const item = store.enqueueChannelOutbox({
    ...route,
    turnRunId: run.id,
    ordinal: 0,
    kind: 'mutation',
    payload: { operation: 'send_card', params: { card: { title: key } } },
    now,
  }).item;
  const claim = store.claimChannelOutboxById(item.id, key, 60_000, now)!;
  store.markChannelOutboxSending(claim, now);
  return { run, item, claim };
}

function readProjection(itemId: string) {
  const probe = new Database(dbPath, { readonly: true });
  try {
    return probe
      .prepare(
        'SELECT status, provider_message_id, pending_chat_projection FROM channel_outbox WHERE id = ?',
      )
      .get(itemId);
  } finally {
    probe.close();
  }
}

describe('durable pending Chat projections', () => {
  test('upgrades a v95 database without changing existing receipts and is idempotent', () => {
    const { item, claim } = createOutbox('legacy-card-receipt');
    expect(
      store.completeChannelOutbox(claim, {
        providerMessageId: 'happyclaw-synthetic:legacy-card',
        now: oldTime,
      }),
    ).toBe(true);
    const legacy = store.getChannelOutboxItem(item.id);
    db.closeDatabase();
    const probe = new Database(dbPath);
    try {
      probe.exec(`
        DROP INDEX idx_channel_outbox_pending_chat;
        ALTER TABLE channel_outbox DROP COLUMN pending_chat_projection;
        UPDATE router_state SET value = '95' WHERE key = 'schema_version';
      `);
    } finally {
      probe.close();
    }

    db.initDatabase();
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    expect(store.getChannelOutboxItem(item.id)).toEqual(legacy);
    expect(readProjection(item.id)).toMatchObject({
      status: 'delivered',
      provider_message_id: 'happyclaw-synthetic:legacy-card',
      pending_chat_projection: null,
    });
    db.closeDatabase();
    db.initDatabase();
    expect(store.getChannelOutboxItem(item.id)).toEqual(legacy);
    const upgraded = new Database(dbPath, { readonly: true });
    try {
      const columns = upgraded
        .prepare('PRAGMA table_info(channel_outbox)')
        .all() as Array<{ name: string }>;
      expect(
        columns.filter((column) => column.name === 'pending_chat_projection'),
      ).toHaveLength(1);
      const indexes = upgraded
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_channel_outbox_pending_chat'",
        )
        .all();
      expect(indexes).toHaveLength(1);
    } finally {
      upgraded.close();
    }
  });

  test('writes the provider receipt and projection only while the sender owns its lease', () => {
    const { item, claim } = createOutbox('fenced-projection');
    expect(
      store.completeChannelOutbox(
        { ...claim, leaseToken: claim.leaseToken + 1 },
        {
          providerMessageId: 'om_wrong_claim',
          chatProjection,
          now: oldTime,
        },
      ),
    ).toBe(false);
    expect(readProjection(item.id)).toEqual({
      status: 'sending',
      provider_message_id: null,
      pending_chat_projection: null,
    });
    expect(
      store.completeChannelOutbox(claim, {
        providerMessageId: 'om_right_claim',
        chatProjection,
        now: oldTime,
      }),
    ).toBe(true);
    const completed = readProjection(item.id) as {
      pending_chat_projection: string;
    };
    expect(completed).toMatchObject({
      status: 'delivered',
      provider_message_id: 'om_right_claim',
    });
    expect(JSON.parse(completed.pending_chat_projection)).toEqual(
      chatProjection,
    );
    db.closeDatabase();
    db.initDatabase();
    expect(readProjection(item.id)).toEqual(completed);
  });

  test('retention preserves pending payloads and their parent runs until local projection completes', () => {
    const { run, item, claim } = createOutbox('pending-retention');
    store.completeChannelOutbox(claim, {
      providerMessageId: 'om_retained',
      chatProjection,
      now: oldTime,
    });
    const payload = store.getChannelOutboxItem(item.id)?.payload;
    const cleanup = () =>
      store.cleanupChannelReliability({
        payloadsBefore: '2021-01-01T00:00:00.000Z',
        recordsBefore: '2021-01-01T00:00:00.000Z',
      });
    cleanup();
    expect(store.getChannelOutboxItem(item.id)?.payload).toEqual(payload);
    expect(store.getChannelTurnRun(run.id)).toBeDefined();
    const probe = new Database(dbPath);
    try {
      probe
        .prepare(
          'UPDATE channel_outbox SET pending_chat_projection = NULL WHERE id = ?',
        )
        .run(item.id);
    } finally {
      probe.close();
    }
    cleanup();
    expect(store.getChannelOutboxItem(item.id)).toBeUndefined();
    expect(store.getChannelTurnRun(run.id)).toBeUndefined();
  });
});
