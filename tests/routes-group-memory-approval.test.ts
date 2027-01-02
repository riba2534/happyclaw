import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-memory-approval-'));
const dataDir = path.join(root, 'data');
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
for (const dir of [dataDir, storeDir, groupsDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: dataDir,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
  isDockerAvailable: vi.fn(async () => true),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const caller = vi.hoisted(() => ({ id: 'approval-owner', role: 'member' }));
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      ...caller,
      username: caller.id,
      status: 'active',
      permissions: [],
    });
    return next();
  },
}));
vi.mock('../src/web.js', () => ({
  broadcastNewMessage: vi.fn(),
  invalidateAllowedUserCache: vi.fn(),
}));

const db = await import('../src/db.js');
const webContext = await import('../src/web-context.js');
const groupRoutes = (await import('../src/routes/groups.js')).default;
const workspaceRoutes = (await import('../src/routes/workspaces.js')).default;
const OWNER_ID = 'approval-owner';
const registeredGroups: Record<string, any> = {};
const queue = {
  stopGroup: vi.fn(),
  retireRunnerAfterQuery: vi.fn(),
};

function workspace(
  folder: string,
  options: { isHome?: boolean; unbound?: boolean } = {},
): string {
  const jid = `web:${folder}`;
  db.setRegisteredGroup(jid, {
    name: folder,
    folder,
    added_at: new Date().toISOString(),
    created_by: OWNER_ID,
    executionMode: 'container',
    is_home: options.isHome,
  });
  registeredGroups[jid] = db.getRegisteredGroup(jid);
  if (!options.unbound) {
    db.assignWorkspaceAgentProfile(
      folder,
      db.getOrCreateDefaultAgentProfile(OWNER_ID).id,
    );
  }
  return jid;
}

function patch(jid: string, body: Record<string, unknown>) {
  return groupRoutes.request(`/${encodeURIComponent(jid)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: OWNER_ID,
    username: OWNER_ID,
    password_hash: 'hash',
    display_name: OWNER_ID,
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
    must_change_password: false,
  });
  webContext.setWebDeps({
    queue,
    getRegisteredGroups: () => registeredGroups,
  } as unknown as Parameters<typeof webContext.setWebDeps>[0]);
});

afterEach(() => {
  caller.id = OWNER_ID;
  caller.role = 'member';
  vi.clearAllMocks();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Workspace group memory approval settings', () => {
  test('defaults to false, reads back updates and keeps separate workspaces independent', async () => {
    const jid = workspace('approval-a');
    const otherJid = workspace('approval-b');
    const getList = async () => (await groupRoutes.request('/')).json();
    const initial = await getList();
    expect(initial.groups[jid].requireGroupMemoryApproval).toBe(false);
    expect(initial.groups[otherJid].requireGroupMemoryApproval).toBe(false);

    const changed = await patch(jid, { requireGroupMemoryApproval: true });
    expect(changed.status).toBe(200);
    await expect(changed.json()).resolves.toMatchObject({
      success: true,
      requireGroupMemoryApproval: true,
    });
    const list = await getList();
    expect(list.groups[jid].requireGroupMemoryApproval).toBe(true);
    expect(list.groups[otherJid].requireGroupMemoryApproval).toBe(false);
    const detail = await workspaceRoutes.request(`/${encodeURIComponent(jid)}`);
    await expect(detail.json()).resolves.toMatchObject({
      workspace: { jid, requireGroupMemoryApproval: true },
    });
    expect(queue.stopGroup).not.toHaveBeenCalled();
    expect(queue.retireRunnerAfterQuery).not.toHaveBeenCalled();

    expect(
      (await patch(jid, { requireGroupMemoryApproval: false })).status,
    ).toBe(200);
    expect(db.getWorkspaceRequireGroupMemoryApproval('approval-a')).toBe(false);
  });

  test('Home supports opt-in and ordinary settings edits preserve the policy', async () => {
    const folder = 'approval-home';
    const jid = workspace(folder, { isHome: true });
    db.setWorkspaceInteractionMode(folder, 'proactive');
    db.setWorkspaceProcessVisibility(folder, 'full');
    db.setWorkspaceWorkMode(folder, 'multi');
    expect(
      (
        await patch(jid, {
          requireGroupMemoryApproval: true,
          name: 'Home renamed',
        })
      ).status,
    ).toBe(200);
    expect(db.getWorkspaceModes(folder)).toEqual({
      interaction_mode: 'proactive',
      process_visibility: 'full',
      work_mode: 'multi',
      requireGroupMemoryApproval: true,
    });
    expect(
      (await patch(jid, { name: 'Another name', is_pinned: true })).status,
    ).toBe(200);
    expect(db.getWorkspaceRequireGroupMemoryApproval(folder)).toBe(true);
  });

  test.each(['member', 'admin', 'guest'])(
    'a non-owner %s cannot change the policy, including a pin request',
    async (role) => {
      const folder = `approval-acl-${role}`;
      const jid = workspace(folder);
      db.setWorkspaceRequireGroupMemoryApproval(folder, true);
      caller.id = 'someone-else';
      caller.role = role;
      expect(
        (await patch(jid, { requireGroupMemoryApproval: false })).status,
      ).toBe(404);
      expect(
        (
          await patch(jid, {
            requireGroupMemoryApproval: false,
            is_pinned: true,
          })
        ).status,
      ).toBe(404);
      expect(db.getWorkspaceRequireGroupMemoryApproval(folder)).toBe(true);
    },
  );

  test('rejects IM aliases and mixed administrative-mount updates', async () => {
    const folder = 'approval-im';
    const jid = workspace(folder);
    const imJid = 'feishu:approval-im';
    db.setRegisteredGroup(imJid, {
      ...db.getRegisteredGroup(jid)!,
      target_main_jid: jid,
    });
    caller.role = 'admin';
    expect(
      (await patch(imJid, { requireGroupMemoryApproval: true })).status,
    ).toBe(403);
    expect(
      (
        await patch(jid, {
          additional_mounts: [],
          requireGroupMemoryApproval: true,
        })
      ).status,
    ).toBe(400);
    expect(db.getWorkspaceRequireGroupMemoryApproval(folder)).toBe(false);
  });

  test('validates booleans and refuses a missing binding before changing any fields', async () => {
    const folder = 'approval-validation';
    const jid = workspace(folder);
    for (const value of [null, 0, 1, 'true', 'false', {}]) {
      expect(
        (
          await patch(jid, {
            requireGroupMemoryApproval: value,
            name: 'Changed',
          })
        ).status,
      ).toBe(400);
    }
    expect(db.getRegisteredGroup(jid)?.name).toBe(folder);
    expect(db.getWorkspaceRequireGroupMemoryApproval(folder)).toBe(false);

    const unbound = workspace('approval-unbound', { unbound: true });
    const response = await patch(unbound, {
      requireGroupMemoryApproval: true,
      name: 'Changed',
      is_pinned: true,
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'WORKSPACE_AGENT_PROFILE_MISSING',
    });
    expect(db.getRegisteredGroup(unbound)?.name).toBe('approval-unbound');
    expect(db.getUserPinnedGroups(OWNER_ID)[unbound]).toBeUndefined();
    expect(db.getWorkspaceRequireGroupMemoryApproval('approval-unbound')).toBe(
      false,
    );
  });
});
