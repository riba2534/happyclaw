/**
 * Giving a member's workspace mounts and taking them away again: the
 * administrator-only `additional_mounts` field of PATCH /api/groups/:jid, and
 * the runtimes stopped when a member is disabled or deleted.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';

const tmp = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'member-mounts-')),
);
const dataDir = path.join(tmp, 'install', 'data');
const allowlistPath = path.join(tmp, 'mount-allowlist.json');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  DATA_DIR: dataDir,
  STORE_DIR: path.join(dataDir, 'db'),
  GROUPS_DIR: path.join(dataDir, 'groups'),
  MOUNT_ALLOWLIST_PATH: allowlistPath,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/middleware/auth.ts')>()),
  authMiddleware: async (c: any, next: any) => {
    const user = db.getUserById(c.req.header('x-test-user') ?? 'root')!;
    c.set('user', { ...user, permissions: user.permissions ?? [] });
    return next();
  },
}));

const web = await import('../src/web.js');
const db = await import('../src/db.js');

const JID = 'web:alice-workspace';
const aliceRoot = path.join(tmp, 'nas', 'alice');
const bobRoot = path.join(tmp, 'nas', 'bob');
const live: Record<string, any> = {};
/** Each stop, with what the database said while it ran. */
const stops: Array<{ jid: string; owner?: string; mounts?: number }> = [];
let failStops = 0;
const blocked = new Set<string>();

const app = web.createAppForTest({
  queue: {
    stopGroup: vi.fn(async (jid: string) => {
      if (failStops > 0 && stops.length + 1 >= failStops) {
        throw new Error('docker did not answer');
      }
      stops.push({
        jid,
        owner: db.getUserById('alice')?.status,
        mounts:
          db.getRegisteredGroup(JID)?.containerConfig?.additionalMounts?.length,
      });
    }),
    listDescendantJids: (jid: string) =>
      jid === JID ? [`${JID}#agent:s1`] : [],
    pauseGroupsForMutation: () => ({ id: 'pause' }),
    resumeGroupsAfterMutation: vi.fn(),
    blockGroupsForRuntimeSafety: (jids: string[]) =>
      jids.forEach((jid) => blocked.add(jid)),
    unblockGroupsForRuntimeSafety: (jids: string[]) =>
      jids.forEach((jid) => blocked.delete(jid)),
    isGroupRuntimeSafetyBlocked: (jid: string) => blocked.has(jid),
  },
  getRegisteredGroups: () => live,
  sessions: {},
  ensureTerminalContainerStarted: vi.fn(() => true),
  reconnectUserIMChannels: vi.fn(async () => {}),
} as any);

async function send(
  method: string,
  url: string,
  body?: unknown,
  user = 'root',
): Promise<{ status: number; body: any }> {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-real-ip': '10.0.0.9',
      'x-test-user': user,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json().catch(() => ({})),
  };
}

const setMounts = (mounts: unknown, user?: string, jid = JID) =>
  send(
    'PATCH',
    `/api/groups/${encodeURIComponent(jid)}`,
    { additional_mounts: mounts },
    user,
  );
const aliceMount = {
  host_path: aliceRoot,
  container_path: 'nas',
  readonly: false,
};
const storedMounts = () =>
  db.getRegisteredGroup(JID)?.containerConfig?.additionalMounts;

function saveWorkspace(jid: string, extra: Record<string, unknown> = {}) {
  db.setRegisteredGroup(jid, {
    name: jid,
    folder: jid.slice('web:'.length),
    added_at: '2026-12-26T00:00:00.000Z',
    created_by: 'alice',
    executionMode: 'container',
    is_home: false,
    ...extra,
  } as any);
  live[jid] = db.getRegisteredGroup(jid);
}

beforeAll(() => {
  fs.mkdirSync(path.join(dataDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'groups'), { recursive: true });
  fs.mkdirSync(path.join(aliceRoot, 'work'), { recursive: true });
  fs.mkdirSync(bobRoot, { recursive: true });
  fs.writeFileSync(
    allowlistPath,
    JSON.stringify({
      allowedRoots: [
        { path: aliceRoot, allowReadWrite: true, allowedUserIds: ['alice'] },
        { path: bobRoot, allowReadWrite: true, allowedUserIds: ['bob'] },
      ],
      blockedPatterns: [],
      nonMainReadOnly: false,
    }),
  );
  db.initDatabase();
  for (const [id, role] of [
    ['root', 'admin'],
    ['alice', 'member'],
    ['bob', 'member'],
  ] as const) {
    db.createUser({
      id,
      username: id,
      password_hash: 'test-only',
      display_name: id,
      role,
      status: 'active',
      permissions: role === 'admin' ? ['manage_users'] : [],
      must_change_password: false,
      created_at: '2026-12-26T00:00:00.000Z',
      updated_at: '2026-12-26T00:00:00.000Z',
    });
  }
});

beforeEach(() => {
  db.updateUserFields('alice', {
    status: 'active',
    deleted_at: null,
    disable_reason: null,
  });
  saveWorkspace(JID);
  stops.length = 0;
  failStops = 0;
  blocked.clear();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('an administrator sets, replaces and clears a member workspace mounts around a stop', async () => {
  saveWorkspace(JID, { containerConfig: { timeout: 60_000 } });
  expect((await setMounts([aliceMount])).status).toBe(200);
  const saved = [
    { hostPath: aliceRoot, containerPath: 'nas', readonly: false },
  ];
  expect(storedMounts()).toEqual(saved);
  expect(live[JID].containerConfig).toEqual({
    version: 1,
    timeout: 60_000,
    additionalMounts: saved,
  });
  // Every lane stops before the write and again after it.
  expect(stops.map(({ jid, mounts }) => [jid, mounts ?? 0])).toEqual([
    [JID, 0],
    [`${JID}#agent:s1`, 0],
    [JID, 1],
    [`${JID}#agent:s1`, 1],
  ]);

  // A rename keeps them; an empty list removes them.
  db.setRegisteredGroup(JID, { ...db.getRegisteredGroup(JID)!, name: 'x' });
  expect(storedMounts()).toEqual(saved);
  expect((await setMounts([])).status).toBe(200);
  expect(storedMounts()).toEqual([]);
});

test('members may not send the field, and learn nothing about others workspaces', async () => {
  const own = await setMounts(
    [{ ...aliceMount, host_path: '/no/such' }],
    'alice',
  );
  expect(own.status).toBe(403);
  expect(own.body.code).toBe('HOST_MOUNT_ADMIN_REQUIRED');
  expect(JSON.stringify(own.body)).not.toContain('/no/such');
  expect((await setMounts([], 'alice')).status).toBe(403);
  expect((await setMounts([aliceMount], 'bob')).status).toBe(404);
  expect((await setMounts([aliceMount], 'bob', 'web:missing')).status).toBe(
    404,
  );
  expect(storedMounts()).toBeUndefined();
  expect(stops).toEqual([]);
});

test('the field opens nothing else of a member workspace to an administrator', async () => {
  const url = `/api/groups/${encodeURIComponent(JID)}`;
  const both = await send('PATCH', url, {
    additional_mounts: [aliceMount],
    name: 'taken over',
  });
  expect(both.status).toBe(400);
  expect((await send('PATCH', url, { name: 'taken over' })).status).toBe(404);
  expect(db.getRegisteredGroup(JID)?.name).toBe(JID);
  expect(storedMounts()).toBeUndefined();
});

test.each([
  ['a root of another member', bobRoot],
  ['a directory below the root', path.join(aliceRoot, 'work')],
  ['a path outside every root', tmp],
])('the owner rules apply to an administrator setting %s', async (_l, dir) => {
  const { status, body } = await setMounts([{ ...aliceMount, host_path: dir }]);
  expect(status).toBe(400);
  expect(body.code).toBe('INVALID_ADDITIONAL_MOUNTS');
  expect(storedMounts()).toBeUndefined();
  expect(stops).toEqual([]);
});

test('only container workspaces take mounts, and only for an active owner', async () => {
  saveWorkspace('web:host-workspace', {
    executionMode: 'host',
    created_by: 'root',
  });
  const host = await setMounts([aliceMount], 'root', 'web:host-workspace');
  expect(host.body.code).toBe('HOST_MOUNT_CONTAINER_ONLY');
  db.updateUserFields('alice', { status: 'disabled' });
  expect((await setMounts([aliceMount])).status).toBe(400);
  expect(storedMounts()).toBeUndefined();
});

test('a runtime that cannot be stopped keeps the old mounts, or blocks the workspace', async () => {
  failStops = 1;
  const before = await setMounts([aliceMount]);
  expect(before.status).toBe(503);
  expect(before.body.persisted).toBe(false);
  expect(storedMounts()).toBeUndefined();

  // The second pass fails: saved, but nothing starts until a retry succeeds.
  failStops = 3;
  const after = await setMounts([aliceMount]);
  expect(after.status).toBe(503);
  expect(after.body.persisted).toBe(true);
  expect(storedMounts()).toHaveLength(1);
  expect(blocked.has(JID)).toBe(true);

  failStops = 0;
  expect((await setMounts([aliceMount])).status).toBe(200);
  expect(blocked.size).toBe(0);
});

test.each([
  ['disabling', 'PATCH', { status: 'disabled' }, 'disabled'],
  ['deleting by status', 'PATCH', { status: 'deleted' }, 'deleted'],
  ['deleting', 'DELETE', undefined, 'deleted'],
])(
  '%s a member stops every running session before and after the write',
  async (_label, method, body, status) => {
    const response = await send(method, '/api/admin/users/alice', body);
    expect(response.status).toBe(200);
    expect(stops.map(({ jid, owner }) => [jid, owner])).toEqual([
      [JID, 'active'],
      [`${JID}#agent:s1`, 'active'],
      [JID, status],
      [`${JID}#agent:s1`, status],
    ]);
  },
);

test('a member whose runtime survives the write is stopped by the retry', async () => {
  failStops = 3;
  const first = await send('PATCH', '/api/admin/users/alice', {
    status: 'disabled',
  });
  expect(first.status).toBe(503);
  expect(first.body.persisted).toBe(true);
  expect(blocked.has(JID)).toBe(true);

  failStops = 0;
  stops.length = 0;
  const retry = await send('PATCH', '/api/admin/users/alice', {
    status: 'disabled',
  });
  expect(retry.status).toBe(200);
  expect(stops.length).toBeGreaterThan(0);
  expect(blocked.size).toBe(0);
});

test('other changes to a member stop nothing', async () => {
  const response = await send('PATCH', '/api/admin/users/alice', {
    display_name: 'Alice',
    notes: 'moved desks',
  });
  expect(response.status).toBe(200);
  expect(stops).toEqual([]);
});
