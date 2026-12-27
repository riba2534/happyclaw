import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-v95-notice-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
const dataDir = path.join(root, 'data');
const backupDir = path.join(root, 'backups');
const databasePath = path.join(storeDir, 'messages.db');
for (const dir of [storeDir, groupsDir, dataDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: dataDir,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/automation-store.js');

const NOW = '2026-12-26T00:00:00.000Z';

function columnNames(conn: Database.Database): string[] {
  return (
    conn.prepare('PRAGMA table_info(automations)').all() as Array<{
      name: string;
    }>
  ).map((column) => column.name);
}

/** Build a current database, then rewind it to the v94 shape on disk. */
beforeAll(() => {
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  try {
    db.initDatabase();
  } finally {
    delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  }
  db.closeDatabase();

  const legacy = new Database(databasePath);
  legacy.exec(`
    ALTER TABLE automations DROP COLUMN notice_full_text;
    ALTER TABLE automation_runs DROP COLUMN notice_full_text;
    ALTER TABLE automation_runs DROP COLUMN delivered_route_jid;
    ALTER TABLE automation_runs DROP COLUMN proactive_final;
  `);
  legacy
    .prepare(
      `INSERT INTO automations (
         id, workspace_jid, workspace_folder, created_by, name, prompt,
         schedule_kind, session_mode, silent_when_idle, execution, status,
         revision, created_at, updated_at
       ) VALUES ('old-auto', 'web:old', 'old', 'owner', '日报', '汇总',
         'manual', 'persistent', 1, 'agent', 'active', 3, ?, ?)`,
    )
    .run(NOW, NOW);
  legacy
    .prepare(
      `INSERT INTO automation_runs (id, automation_id, trigger, status, scheduled_for, created_at)
    VALUES ('old-run', 'old-auto', 'manual', 'running', ?, ?)`,
    )
    .run(NOW, NOW);
  legacy
    .prepare(
      "UPDATE router_state SET value = '94' WHERE key = 'schema_version'",
    )
    .run();
  legacy.close();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('schema v95 automation notices', () => {
  test('backs up the v94 database and adds the column; old automations keep the summary', () => {
    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = backupDir;
    db.initDatabase();
    expect(db.CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(95);
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    const backupName = fs
      .readdirSync(backupDir)
      .find((name) =>
        name.startsWith(`messages-v94-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      );
    expect(backupName).toBeDefined();
    const backup = new Database(path.join(backupDir, backupName!), {
      readonly: true,
    });
    try {
      expect(columnNames(backup)).not.toContain('notice_full_text');
    } finally {
      backup.close();
    }

    const old = store.getAutomation('old-auto')!;
    expect(old).toMatchObject({
      name: '日报',
      revision: 3,
      silentWhenIdle: true,
      noticeFullText: false,
    });

    // The column round-trips both values.
    store.saveAutomation({ ...old, noticeFullText: true });
    expect(store.getAutomation('old-auto')?.noticeFullText).toBe(true);
    expect(store.getAutomationRunNotice('old-run')).toEqual({
      fullText: false,
      routeJid: null,
      proactiveFinal: null,
    });
    store.recordAutomationDelivery('old-run', {
      routeJid: null,
      proactiveFinal: '不能追溯开启全文',
    });
    expect(store.getAutomationRunNotice('old-run').proactiveFinal).toBe('');
    store.saveAutomation(old);
    expect(store.getAutomation('old-auto')?.noticeFullText).toBe(false);
  });

  test('re-running the current schema is a no-op and newer schemas are refused', () => {
    db.closeDatabase();
    const before = fs.readdirSync(backupDir).length;
    db.initDatabase();
    expect(fs.readdirSync(backupDir)).toHaveLength(before);
    db.closeDatabase();

    const conn = new Database(databasePath);
    conn
      .prepare("UPDATE router_state SET value = ? WHERE key = 'schema_version'")
      .run(String(db.CURRENT_SCHEMA_VERSION + 1));
    conn.close();
    expect(() => db.initDatabase()).toThrow('refusing downgrade');
  });
});
