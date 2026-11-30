/**
 * Privilege ceiling on /api/admin/invites: non-admin actors with
 * `manage_invites` may only list or delete `member` invites whose granted
 * permissions are a subset of their own. Attempting to delete an invite above
 * the actor's ceiling returns 404 (matching missing invites to avoid an
 * existence oracle).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-invites-ceiling-'));
const dataDir = path.join(tmp, 'data');

const activeActor = vi.hoisted(() => ({
  current: null as null | {
    id: string;
    username: string;
    display_name: string;
    role: 'admin' | 'member' | 'guest';
    status: 'active';
    permissions: string[];
    must_change_password: boolean;
  },
}));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...real,
    DATA_DIR: dataDir,
    STORE_DIR: path.join(dataDir, 'db'),
    GROUPS_DIR: path.join(dataDir, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../src/middleware/auth.ts')>();
  return {
    ...real,
    authMiddleware: async (c: any, next: any) => {
      if (!activeActor.current) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      c.set('user', activeActor.current);
      return next();
    },
  };
});

const web = await import('../src/web.js');
const db = await import('../src/db.js');
const { ALL_PERMISSIONS } = await import('../src/permissions.js');

const app = web.createAppForTest({
  queue: {
    stopGroup: vi.fn(async () => {}),
    listDescendantJids: () => [],
    pauseGroupsForMutation: () => ({ id: 'test-pause' }),
    resumeGroupsAfterMutation: vi.fn(),
    blockGroupsForRuntimeSafety: vi.fn(),
    unblockGroupsForRuntimeSafety: vi.fn(),
    isGroupRuntimeSafetyBlocked: () => false,
    getStatus: () => ({
      groups: [],
      activeContainerCount: 0,
      activeHostProcessCount: 0,
      activeCount: 0,
      waitingCount: 0,
      waitingGroupJids: [],
    }),
  },
  getRegisteredGroups: () => ({}),
  sessions: {},
  ensureTerminalContainerStarted: vi.fn(() => true),
  reconnectUserIMChannels: vi.fn(async () => {}),
} as any);

const ADMIN_ACTOR = {
  id: 'u-admin',
  username: 'admin',
  display_name: 'Admin',
  role: 'admin' as const,
  status: 'active' as const,
  permissions: [...ALL_PERMISSIONS],
  must_change_password: false,
};

const USER_ADMIN_ACTOR = {
  id: 'u-user-admin',
  username: 'useradmin',
  display_name: 'User Admin',
  role: 'member' as const,
  status: 'active' as const,
  permissions: ['manage_users', 'manage_invites', 'view_audit_log'],
  must_change_password: false,
};

const OPS_INVITE_ACTOR = {
  id: 'u-ops-invite',
  username: 'opsinvite',
  display_name: 'Ops Invite',
  role: 'member' as const,
  status: 'active' as const,
  permissions: ['manage_invites', 'manage_system_config', 'manage_group_env'],
  must_change_password: false,
};

const OPS_NO_INVITE_ACTOR = {
  id: 'u-ops',
  username: 'ops',
  display_name: 'Ops Manager',
  role: 'member' as const,
  status: 'active' as const,
  permissions: ['manage_system_config', 'manage_group_env'],
  must_change_password: false,
};

function request(url: string, method = 'GET'): Promise<Response> {
  return Promise.resolve(
    app.request(url, {
      method,
      headers: { Origin: 'http://localhost:3000' },
    }),
  );
}

beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  for (const actor of [
    ADMIN_ACTOR,
    USER_ADMIN_ACTOR,
    OPS_INVITE_ACTOR,
    OPS_NO_INVITE_ACTOR,
  ]) {
    db.createUser({
      id: actor.id,
      username: actor.username,
      password_hash: 'hash',
      display_name: actor.display_name,
      role: actor.role,
      status: 'active',
      permissions: actor.permissions as any,
      must_change_password: false,
      created_at: now,
      updated_at: now,
    });
  }
});

beforeEach(() => {
  for (const existing of db.getAllInviteCodes()) {
    db.deleteInviteCode(existing.code);
  }
  const now = new Date().toISOString();

  db.createInviteCode({
    code: 'INV-ADMIN-FULL',
    created_by: ADMIN_ACTOR.id,
    role: 'admin',
    permission_template: 'admin_full',
    permissions: [...ALL_PERMISSIONS],
    max_uses: 1,
    used_count: 0,
    expires_at: null,
    created_at: now,
  });
  db.createInviteCode({
    code: 'INV-OPS-MGR',
    created_by: ADMIN_ACTOR.id,
    role: 'member',
    permission_template: 'ops_manager',
    permissions: ['manage_system_config', 'manage_group_env'],
    max_uses: 1,
    used_count: 0,
    expires_at: null,
    created_at: now,
  });
  db.createInviteCode({
    code: 'INV-BILLING',
    created_by: ADMIN_ACTOR.id,
    role: 'member',
    permission_template: null,
    permissions: ['manage_billing'],
    max_uses: 1,
    used_count: 0,
    expires_at: null,
    created_at: now,
  });
  db.createInviteCode({
    code: 'INV-USER-ADMIN',
    created_by: USER_ADMIN_ACTOR.id,
    role: 'member',
    permission_template: 'user_admin',
    permissions: ['manage_users', 'manage_invites', 'view_audit_log'],
    max_uses: 1,
    used_count: 0,
    expires_at: null,
    created_at: now,
  });
  db.createInviteCode({
    code: 'INV-MEMBER-BASIC',
    created_by: ADMIN_ACTOR.id,
    role: 'member',
    permission_template: 'member_basic',
    permissions: [],
    max_uses: 1,
    used_count: 0,
    expires_at: null,
    created_at: now,
  });
  // Fail-closed whitelist check: a hand-crafted non-member row (e.g. guest)
  // must stay invisible and undeletable to non-admin actors.
  const rawDb = new Database(path.join(dataDir, 'db', 'messages.db'));
  try {
    rawDb
      .prepare(
        `INSERT INTO invite_codes (code, created_by, role, permission_template, permissions, max_uses, used_count, expires_at, created_at)
         VALUES (?, ?, 'guest', NULL, '[]', 1, 0, NULL, ?)`,
      )
      .run('INV-GUEST-ROW', ADMIN_ACTOR.id, now);
  } finally {
    rawDb.close();
  }
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('admin invites privilege ceiling', () => {
  test('user_admin only lists invites within its own ceiling', async () => {
    activeActor.current = USER_ADMIN_ACTOR;
    const res = await request('/api/admin/invites');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { invites: Array<{ code: string }> };
    const codes = body.invites.map((i) => i.code).sort();
    expect(codes).toEqual(['INV-MEMBER-BASIC', 'INV-USER-ADMIN']);
  });

  test('user_admin cannot delete admin, ops_manager, billing, or guest invites (returns 404)', async () => {
    activeActor.current = USER_ADMIN_ACTOR;
    for (const code of [
      'INV-ADMIN-FULL',
      'INV-OPS-MGR',
      'INV-BILLING',
      'INV-GUEST-ROW',
      'INV-NONEXISTENT',
    ]) {
      const res = await request(`/api/admin/invites/${code}`, 'DELETE');
      expect(res.status).toBe(404);
    }

    // All out-of-ceiling invites remain intact in the database.
    expect(db.getInviteCode('INV-ADMIN-FULL')).toBeDefined();
    expect(db.getInviteCode('INV-OPS-MGR')).toBeDefined();
    expect(db.getInviteCode('INV-BILLING')).toBeDefined();
    expect(db.getInviteCode('INV-GUEST-ROW')).toBeDefined();
  });

  test('user_admin can delete member invites within its own ceiling', async () => {
    activeActor.current = USER_ADMIN_ACTOR;
    const r1 = await request('/api/admin/invites/INV-MEMBER-BASIC', 'DELETE');
    expect(r1.status).toBe(200);
    expect(db.getInviteCode('INV-MEMBER-BASIC')).toBeUndefined();

    const r2 = await request('/api/admin/invites/INV-USER-ADMIN', 'DELETE');
    expect(r2.status).toBe(200);
    expect(db.getInviteCode('INV-USER-ADMIN')).toBeUndefined();
  });

  test('member with ops + manage_invites sees ops_manager and member_basic, not admin or user_admin', async () => {
    activeActor.current = OPS_INVITE_ACTOR;
    const res = await request('/api/admin/invites');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { invites: Array<{ code: string }> };
    expect(body.invites.map((i) => i.code).sort()).toEqual([
      'INV-MEMBER-BASIC',
      'INV-OPS-MGR',
    ]);

    const delUserAdmin = await request(
      '/api/admin/invites/INV-USER-ADMIN',
      'DELETE',
    );
    expect(delUserAdmin.status).toBe(404);
    expect(db.getInviteCode('INV-USER-ADMIN')).toBeDefined();

    const delOps = await request('/api/admin/invites/INV-OPS-MGR', 'DELETE');
    expect(delOps.status).toBe(200);
    expect(db.getInviteCode('INV-OPS-MGR')).toBeUndefined();
  });

  test('ops_manager without manage_invites gets 403 on list and delete', async () => {
    activeActor.current = OPS_NO_INVITE_ACTOR;
    expect((await request('/api/admin/invites')).status).toBe(403);
    expect(
      (await request('/api/admin/invites/INV-MEMBER-BASIC', 'DELETE')).status,
    ).toBe(403);
  });

  test('admin sees and can delete all invites including admin and ops_manager', async () => {
    activeActor.current = ADMIN_ACTOR;
    const res = await request('/api/admin/invites');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { invites: Array<{ code: string }> };
    expect(body.invites.map((i) => i.code).sort()).toEqual([
      'INV-ADMIN-FULL',
      'INV-BILLING',
      'INV-GUEST-ROW',
      'INV-MEMBER-BASIC',
      'INV-OPS-MGR',
      'INV-USER-ADMIN',
    ]);

    expect(
      (await request('/api/admin/invites/INV-ADMIN-FULL', 'DELETE')).status,
    ).toBe(200);
    expect(
      (await request('/api/admin/invites/INV-OPS-MGR', 'DELETE')).status,
    ).toBe(200);
    expect(db.getInviteCode('INV-ADMIN-FULL')).toBeUndefined();
    expect(db.getInviteCode('INV-OPS-MGR')).toBeUndefined();
  });
});
