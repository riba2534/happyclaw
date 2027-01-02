import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'db-upgrade-safety-'));
const store = path.join(tmp, 'db');
const groups = path.join(tmp, 'groups');
const dbPath = path.join(store, 'messages.db');
const migrationBackups = path.join(tmp, 'migration-backups');
fs.mkdirSync(store, { recursive: true });
fs.mkdirSync(groups, { recursive: true });

vi.mock('../src/config.js', () => ({ STORE_DIR: store, GROUPS_DIR: groups }));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');

afterAll(() => {
  delete process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR;
  try {
    db.closeDatabase();
  } catch {
    // A failed migration deliberately closes its connection.
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function tableExists(probe: Database.Database, table: string): boolean {
  return Boolean(
    probe
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

describe('database upgrade safety gate', () => {
  test('backs up before destructive migration, preserves audit orphans, and aborts when backup fails', () => {
    db.initDatabase();
    db.closeDatabase();
    expect(fs.existsSync(migrationBackups)).toBe(false);

    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE group_members (
        group_folder TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        added_at TEXT NOT NULL,
        added_by TEXT,
        PRIMARY KEY (group_folder, user_id)
      );
      INSERT INTO group_members VALUES (
        'audit-workspace', 'legacy-member', 'member',
        '2026-07-16T00:00:00.000Z', 'operator'
      );
      INSERT INTO balance_transactions (
        user_id, type, amount_usd, balance_after, description,
        source, operator_type, created_at
      ) VALUES (
        'deleted-user', 'adjustment', 12.5, 12.5, 'retained audit evidence',
        'system_adjustment', 'system', '2026-07-16T00:00:00.000Z'
      );
      UPDATE router_state SET value = '39' WHERE key = 'schema_version';
    `);
    legacy.close();

    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = migrationBackups;
    db.initDatabase();
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    db.closeDatabase();

    const backupNames = fs.readdirSync(migrationBackups);
    expect(backupNames).toHaveLength(1);
    const backup = new Database(path.join(migrationBackups, backupNames[0]), {
      readonly: true,
    });
    expect(
      (
        backup
          .prepare(
            "SELECT value FROM router_state WHERE key = 'schema_version'",
          )
          .get() as { value: string }
      ).value,
    ).toBe('39');
    expect(tableExists(backup, 'group_members')).toBe(true);
    expect(
      (
        backup
          .prepare(
            "SELECT COUNT(*) AS count FROM balance_transactions WHERE user_id = 'deleted-user'",
          )
          .get() as { count: number }
      ).count,
    ).toBe(1);
    backup.close();

    const migrated = new Database(dbPath);
    expect(tableExists(migrated, 'group_members')).toBe(false);
    expect(
      (
        migrated
          .prepare(
            "SELECT COUNT(*) AS count FROM balance_transactions WHERE user_id = 'deleted-user'",
          )
          .get() as { count: number }
      ).count,
    ).toBe(1);
    migrated.exec(`
      CREATE TABLE group_members (
        group_folder TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        added_at TEXT NOT NULL,
        added_by TEXT,
        PRIMARY KEY (group_folder, user_id)
      );
      INSERT INTO group_members VALUES (
        'must-survive', 'legacy-member', 'member',
        '2026-07-16T00:00:00.000Z', 'operator'
      );
      UPDATE router_state SET value = '50' WHERE key = 'schema_version';
    `);
    migrated.close();

    const invalidBackupDir = path.join(tmp, 'not-a-directory');
    fs.writeFileSync(invalidBackupDir, 'blocks mkdir');
    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = invalidBackupDir;
    expect(() => db.initDatabase()).toThrow(/pre-migration backup failed/);

    const afterFailure = new Database(dbPath, { readonly: true });
    expect(tableExists(afterFailure, 'group_members')).toBe(true);
    expect(
      (
        afterFailure
          .prepare(
            "SELECT value FROM router_state WHERE key = 'schema_version'",
          )
          .get() as { value: string }
      ).value,
    ).toBe('50');
    afterFailure.close();

    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = migrationBackups;
    const backupsBeforeCurrentOnlyRefusal = fs.readdirSync(migrationBackups);
    expect(() => db.initDatabase({ requireCurrentSchema: true })).toThrow(
      `Database must already be schema v${db.CURRENT_SCHEMA_VERSION}`,
    );
    expect(fs.readdirSync(migrationBackups)).toEqual(
      backupsBeforeCurrentOnlyRefusal,
    );
    const afterCurrentOnlyRefusal = new Database(dbPath, { readonly: true });
    expect(
      (
        afterCurrentOnlyRefusal
          .prepare(
            "SELECT value FROM router_state WHERE key = 'schema_version'",
          )
          .get() as { value: string }
      ).value,
    ).toBe('50');
    afterCurrentOnlyRefusal.close();

    db.initDatabase();
    db.closeDatabase();
    const backupCountAfterRetry = fs.readdirSync(migrationBackups).length;
    db.initDatabase();
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    db.closeDatabase();
    expect(fs.readdirSync(migrationBackups)).toHaveLength(
      backupCountAfterRetry,
    );
  });
});

describe('schema version head', () => {
  test('pins the head version so a bump stays a reviewed decision', () => {
    // Deliberately a literal. The migration tests above compare against
    // CURRENT_SCHEMA_VERSION, which makes each of them tautological on its
    // own: initDatabase stores the very constant they assert on. This is the
    // one assertion that fails when the head moves, forcing whoever bumps it
    // to confirm the matching migration block — and a test covering it —
    // actually landed. Update the literal in the same commit as the migration.
    // v78: session_model_selections, the chat composer's per-conversation
    // model choice. Migration coverage:
    // schema-v78-session-model-selections.test.ts.
    // v79: that choice also pins a model and a reasoning effort
    // (schema-v79-session-model-effort.test.ts).
    // v80: workspace_agent_profiles.process_visibility, how much of a proactive
    // turn's process the Web shows (schema-v80-process-visibility.test.ts).
    // v81: turn_traces, the persisted thinking summary and execution trace of a
    // turn (schema-v81-turn-traces.test.ts).
    // v82: turn_traces.steps_json / steps_dropped, the turn's steps in the
    // order they happened (schema-v82-turn-steps.test.ts).
    // v83: agent_profiles.model, the model an Agent picks within its model
    // configuration (schema-v83-agent-model.test.ts).
    // v84: drop agent_profile_prompt_versions; Agents keep no prompt history
    // (schema-v84-drop-agent-prompt-versions.test.ts). Same step:
    // workspace_memory_recall_fts, the bigram/word index memory recall ranks
    // by (schema-v84-memory-recall-index.test.ts); session_worktrees, the git
    // worktree a Runtime Session runs in (schema-v84-session-worktrees.test.ts);
    // every Agent's host Skill grant written out explicitly, without resetting
    // sessions (schema-v84-agent-host-skills.test.ts); usage_limit_waits,
    // session_history_reinjections, task_failure_notices and
    // usage_event_connections for the runtime (schema-v84-runtime-state.test.ts).
    // v85: scheduled tasks become automations (automations, automation_runs,
    // automation_failure_streaks); scheduled_tasks, task_runs, task_run_logs
    // and task_failure_notices are dropped (automation-migration.test.ts).
    // v86: users.guest_owner_id and guest_workspace_grants, read-only guest
    // accounts (schema-v86-guest-accounts.test.ts).
    // v87: team mode (team_mounts, work_items, work_item_subscriptions,
    // work_item_events, work_decisions, work_item_replies), created by
    // work-item-store.ts (schema-v87-work-items.test.ts).
    // v88: each workspace's main session becomes a legacy_main conversation
    // session; its state moves to the session's address
    // (legacy-main-session-migration.test.ts).
    // v89: multi-task mode, workspace_agent_profiles.work_mode and
    // work_items.origin / origin_agent_id / origin_input_id
    // (schema-v89-multitask-mode.test.ts).
    // v90: workspace_workdirs, the recorded directory of a Host workspace in
    // the workspace root (schema-v90-workspace-workdirs.test.ts).
    // v91: Web Push subscriptions, web_push_subscriptions, created by
    // web-push-store.ts (schema-v91-web-push.test.ts).
    // v92: automations.model_config_id / model / reasoning_effort, the model
    // an automation's run sessions use (schema-v92-automation-model.test.ts).
    // v93: second login factors, user_totp and user_recovery_codes, created
    // by auth-factor-store.ts (schema-v93-auth-factors.test.ts).
    // v94: passkeys, webauthn_credentials, created by auth-factor-store.ts
    // (schema-v94-passkeys.test.ts).
    // v95: full-text notice option, its run snapshot and pending delivery
    // receipt (schema-v95-automation-notice.test.ts).
    // v96: nullable pending_chat_projection and partial Outbox index
    // (channel-outbox-chat-projection.test.ts).
    expect(db.CURRENT_SCHEMA_VERSION).toBe(96);
  });
});
