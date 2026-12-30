import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'schema-v96-memory-approval-'),
);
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
const OWNER_ID = 'memory-approval-owner';
const NOW = '2026-12-30T00:00:00.000Z';

function workspace(folder: string): void {
  db.setRegisteredGroup(`web:${folder}`, {
    name: folder,
    folder,
    added_at: NOW,
    created_by: OWNER_ID,
    executionMode: 'container',
  });
  db.assignWorkspaceAgentProfile(
    folder,
    db.getOrCreateDefaultAgentProfile(OWNER_ID).id,
  );
}

beforeAll(() => {
  db.initDatabase();
  db.createUser({
    id: OWNER_ID,
    username: OWNER_ID,
    password_hash: 'hash',
    display_name: OWNER_ID,
    role: 'member',
    status: 'active',
    created_at: NOW,
    updated_at: NOW,
    must_change_password: false,
  });
  workspace('legacy-memory-approval');
  db.setWorkspaceInteractionMode('legacy-memory-approval', 'proactive');
  db.setWorkspaceProcessVisibility('legacy-memory-approval', 'full');
  db.setWorkspaceWorkMode('legacy-memory-approval', 'multi');
  db.closeDatabase();
  // The v95 binding has the same columns except this opt-in policy.
  const legacy = new Database(databasePath);
  legacy.exec(
    'ALTER TABLE workspace_agent_profiles DROP COLUMN require_group_memory_approval',
  );
  legacy
    .prepare(
      "UPDATE router_state SET value = '95' WHERE key = 'schema_version'",
    )
    .run();
  legacy.close();
  vi.stubEnv('HAPPYCLAW_MIGRATION_BACKUP_DIR', backupDir);
  db.initDatabase();
});

afterAll(() => {
  db.closeDatabase();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('schema v96 group memory approval', () => {
  test('upgrades existing workspaces to false and retains all previous settings', () => {
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    expect(db.getWorkspaceModes('legacy-memory-approval')).toEqual({
      interaction_mode: 'proactive',
      process_visibility: 'full',
      work_mode: 'multi',
      requireGroupMemoryApproval: false,
    });
    const backupName = fs
      .readdirSync(backupDir)
      .find((name) =>
        name.startsWith(`messages-v95-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      );
    expect(backupName).toBeDefined();
    const backup = new Database(path.join(backupDir, backupName!), {
      readonly: true,
    });
    try {
      expect(
        backup.prepare('PRAGMA table_info(workspace_agent_profiles)').all(),
      ).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'require_group_memory_approval' }),
        ]),
      );
    } finally {
      backup.close();
    }
  });

  test('defaults new and unbound workspaces to false', () => {
    workspace('new-memory-approval');
    expect(
      db.getWorkspaceRequireGroupMemoryApproval('new-memory-approval'),
    ).toBe(false);
    expect(db.getWorkspaceRequireGroupMemoryApproval('missing')).toBe(false);
    expect(db.setWorkspaceRequireGroupMemoryApproval('missing', true)).toBe(
      false,
    );
  });

  test('persists the opt-in across restart and profile rebind without changing other workspaces', () => {
    const folder = 'legacy-memory-approval';
    workspace('another-workspace');
    expect(db.setWorkspaceRequireGroupMemoryApproval(folder, true)).toBe(true);
    db.closeDatabase();
    const beforeBackups = fs.readdirSync(backupDir).length;
    db.initDatabase();
    expect(fs.readdirSync(backupDir)).toHaveLength(beforeBackups);
    expect(db.getWorkspaceRequireGroupMemoryApproval(folder)).toBe(true);
    db.assignWorkspaceAgentProfile(folder, 'another-profile');
    expect(db.getWorkspaceRequireGroupMemoryApproval(folder)).toBe(true);
    expect(db.getWorkspaceRequireGroupMemoryApproval('another-workspace')).toBe(
      false,
    );
    expect(db.getWorkspaceModes(folder)).toMatchObject({
      interaction_mode: 'proactive',
      process_visibility: 'full',
      work_mode: 'multi',
    });
    expect(db.setWorkspaceRequireGroupMemoryApproval(folder, false)).toBe(true);
    expect(db.getWorkspaceRequireGroupMemoryApproval(folder)).toBe(false);
  });
});
