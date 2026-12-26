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
/** Each stop, with what the database and the gate said while it ran. */
const stops: Array<{
  jid: string;
  owner?: string;
  mounts?: number;
  gated: boolean;
  revokesAccess: boolean;
}> = [];
let failStops = 0;
/** The safety gates up per JID, by source. */
const gates = new Map<string, Set<string>>();
const gate = (jid: string) => gates.get(jid) ?? new Set<string>();

const app = web.createAppForTest({
  queue: {
    stopGroup: vi.fn(async (jid: string, options: any) => {
      if (failStops > 0 && stops.length + 1 >= failStops) {
        throw new Error('docker did not answer');
      }
      stops.push({
        jid,
        owner: db.getUserById('alice')?.status,
        mounts:
          db.getRegisteredGroup(JID)?.containerConfig?.additionalMounts?.length,
        gated: gate(jid).has('mount-access'),
        revokesAccess: options?.revokesAccess === true,
      });
    }),
    listDescendantJids: (jid: string) =>
      jid === JID ? [`${JID}#agent:s1`] : [],
    pauseGroupsForMutation: () => ({ id: 'pause' }),
    resumeGroupsAfterMutation: vi.fn(),
    blockGroupsForRuntimeSafety: (
      jids: string[],
      _reason: string,
      source = 'default',
    ) => jids.forEach((jid) => gates.set(jid, gate(jid).add(source))),
    unblockGroupsForRuntimeSafety: (jids: string[], source = 'default') =>
      jids.forEach((jid) => gate(jid).delete(source)),
    isGroupRuntimeSafetyBlocked: (jid: string) => gate(jid).size > 0,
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
  db.setRegisteredGroup(
    jid,
    {
      name: jid,
      folder: jid.slice(jid.indexOf(':') + 1),
      added_at: '2026-12-26T00:00:00.000Z',
      created_by: 'alice',
      executionMode: 'container',
      is_home: false,
      ...extra,
    } as any,
    { replaceContainerConfig: true },
  );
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
  gates.clear();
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
  expect(gate(JID)).toContain('mount-access');

  // Its own gate only: one a failed Skill change left stays up.
  gate(JID).add('default');
  failStops = 0;
  expect((await setMounts([aliceMount])).status).toBe(200);
  expect([...gate(JID)]).toEqual(['default']);
  expect(stops.every((stop) => stop.revokesAccess)).toBe(true);
});

/** A PUT whose body arrives only after `meanwhile` has run. */
async function putWithLateBody(
  url: string,
  body: unknown,
  meanwhile: () => Promise<void> | void,
) {
  let started!: () => void;
  const reading = new Promise<void>((resolve) => (started = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const response = app.request(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
    body: new ReadableStream({
      async pull(controller) {
        started();
        await held;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      },
    }),
    duplex: 'half',
  } as RequestInit);
  await reading;
  await meanwhile();
  release();
  return response;
}

test('a request a member left open cannot bring removed mounts back', async () => {
  expect((await setMounts([aliceMount])).status).toBe(200);
  const response = await putWithLateBody(
    `/api/groups/${encodeURIComponent(JID)}/mcp`,
    { mcp_mode: 'inherit' },
    async () => {
      expect((await setMounts([])).status).toBe(200);
      db.setRegisteredGroup(JID, {
        ...db.getRegisteredGroup(JID)!,
        name: 'renamed meanwhile',
      });
    },
  );
  expect(response.status).toBe(200);
  expect(storedMounts()).toEqual([]);
  expect(live[JID].containerConfig.additionalMounts).toEqual([]);
  // Nor any other column.
  expect(db.getRegisteredGroup(JID)?.name).toBe('renamed meanwhile');
});

test('a chat rename left open keeps what changed meanwhile', async () => {
  const chat = 'qq:c2c:late-rename';
  saveWorkspace(chat);
  const response = await putWithLateBody(
    `/api/config/user-im/qq/paired-chats/${encodeURIComponent(chat)}`,
    { name: 'New name' },
    () => {
      const next = { ...db.getRegisteredGroup(chat)!, owner_im_id: 'owner-1' };
      db.setRegisteredGroup(chat, next);
      live[chat] = next;
    },
  );
  expect(response.status).toBe(200);
  expect(db.getRegisteredGroup(chat)).toMatchObject({
    name: 'New name',
    owner_im_id: 'owner-1',
  });
  expect(live[chat]).toMatchObject({
    name: 'New name',
    owner_im_id: 'owner-1',
  });
  db.deleteRegisteredGroup(chat);
  delete live[chat];
});

test('writing back an old row never changes the stored mounts', async () => {
  const before = db.getRegisteredGroup(JID)!;
  expect((await setMounts([aliceMount])).status).toBe(200);
  const mounted = db.getRegisteredGroup(JID)!;
  db.setRegisteredGroup(JID, { ...before, name: 'x' });
  expect(storedMounts()).toHaveLength(1);
  expect((await setMounts([])).status).toBe(200);
  db.setRegisteredGroup(JID, { ...mounted, name: 'y' });
  expect(storedMounts()).toEqual([]);
  expect(db.getRegisteredGroup(JID)?.name).toBe('y');
});

test.each([
  ['disabling', 'PATCH', { status: 'disabled' }, 'disabled', '停用'],
  ['deleting by status', 'PATCH', { status: 'deleted' }, 'deleted', '删除'],
  ['deleting', 'DELETE', undefined, 'deleted', '删除'],
])(
  '%s a member takes effect before the containers stop',
  async (_label, method, body, status, word) => {
    const session = (id: string) =>
      db.createUserSession({
        id,
        user_id: 'alice',
        ip_address: null,
        user_agent: null,
        created_at: '2026-12-26T00:00:00.000Z',
        expires_at: '2099-01-01T00:00:00.000Z',
        last_active_at: '2026-12-26T00:00:00.000Z',
      });
    session(`s-${status}-${method}`);
    failStops = 1;
    const stuck = await send(method, '/api/admin/users/alice', body);
    expect(stuck.status).toBe(503);
    expect(stuck.body).toEqual({
      error: `账号已${word}，但容器还没停下，可重试`,
      persisted: true,
      retryable: true,
    });
    expect(db.getUserById('alice')?.status).toBe(status);
    expect(db.getUserSessions('alice')).toEqual([]);
    expect(gate(JID)).toContain('mount-access');
    expect(gate(`${JID}#agent:s1`)).toContain('mount-access');

    // The retry stops them behind the gate, then lifts its own gate only.
    gate(JID).add('default');
    failStops = 0;
    expect((await send(method, '/api/admin/users/alice', body)).status).toBe(
      200,
    );
    expect(stops).toEqual([
      expect.objectContaining({
        jid: JID,
        owner: status,
        gated: true,
        revokesAccess: true,
      }),
    ]);
    expect([...gate(JID)]).toEqual(['default']);
    expect(gate(`${JID}#agent:s1`).size).toBe(0);
  },
);

test('enabling an account again first stops what survived, then lifts the gate', async () => {
  const setStatus = (status: string) =>
    send('PATCH', '/api/admin/users/alice', { status });
  failStops = 1;
  expect((await setStatus('disabled')).status).toBe(503);

  const refused = await setStatus('active');
  expect(refused.status).toBe(503);
  expect(refused.body.persisted).toBe(false);
  expect(db.getUserById('alice')?.status).toBe('disabled');
  expect(gate(JID)).toContain('mount-access');

  failStops = 0;
  expect((await setStatus('active')).status).toBe(200);
  expect(stops.map(({ jid, owner }) => [jid, owner])).toEqual([
    [JID, 'disabled'],
  ]);
  expect(gate(JID).size).toBe(0);

  // With no gate left over, enabling stops nothing.
  await setStatus('disabled');
  stops.length = 0;
  expect((await setStatus('active')).status).toBe(200);
  expect(stops).toEqual([]);
});

test('an administrator is still stopped before losing the role', async () => {
  db.updateUserFields('alice', { role: 'admin' });
  try {
    failStops = 1;
    const stuck = await send('PATCH', '/api/admin/users/alice', {
      status: 'disabled',
    });
    expect(stuck.status).toBe(503);
    expect(stuck.body.persisted).toBe(false);
    expect(db.getUserById('alice')?.status).toBe('active');
    failStops = 0;
    await send('PATCH', '/api/admin/users/alice', { status: 'disabled' });
    expect(stops[0]).toMatchObject({ owner: 'active', revokesAccess: true });
  } finally {
    db.updateUserFields('alice', { role: 'member' });
  }
});

test('other changes to a member stop nothing', async () => {
  const response = await send('PATCH', '/api/admin/users/alice', {
    display_name: 'Alice',
    notes: 'moved desks',
  });
  expect(response.status).toBe(200);
  expect(stops).toEqual([]);
});
