import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { WebDeps } from '../src/web-context.js';
import type { QueueGroupStatus } from '../src/group-queue.js';
import type { UserRole } from '../src/types.js';

vi.stubEnv('WEB_SESSION_SECRET', 'monitor-test-session-secret');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-status-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<typeof import('../src/config.js')>()),
  DATA_DIR: tmp,
  STORE_DIR: path.join(tmp, 'db'),
  GROUPS_DIR: path.join(tmp, 'groups'),
}));
vi.mock('child_process', async (original) => ({
  ...(await original<typeof import('child_process')>()),
  execFile: (
    _cmd: string,
    _args: string[],
    _opts: unknown,
    done: (error: null, result: { stdout: string }) => void,
  ) => done(null, { stdout: '' }),
}));
const auth = await import('../src/auth.js');
const db = await import('../src/db.js');
const { setWebDeps } = await import('../src/web-context.js');
const { default: routes } = await import('../src/routes/monitor.js');
const app = new Hono().route('/api', routes);
function request(user: UserRole, url = '/api/status') {
  return app.request(url, {
    headers: { authorization: `Bearer ${auth.signSessionToken(user)}` },
  });
}

async function statusFor(user: UserRole, url?: string) {
  const response = await request(user, url);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    groups: Array<{ jid: string }>;
    activeHostProcesses?: number;
  };
}

function lane(
  jid: string,
  fields: Partial<QueueGroupStatus> = {},
): QueueGroupStatus {
  return {
    jid,
    active: false,
    pendingMessages: !!fields.pendingTasks,
    pendingTasks: 0,
    containerName: null,
    displayName: null,
    groupFolder: null,
    selectedProviderId: null,
    queryInFlight: false,
    queryId: null,
    queryStartedAt: null,
    ...fields,
  };
}
const groups = [
  lane('web:mine#agent:work', {
    active: true,
    containerName: 'docker-runner',
    groupFolder: 'mine',
    pendingTasks: 2,
  }),
  lane('web:mine#agent:blank'),
  lane('web:mine'),
  lane('web:host#agent:private'),
  lane('web:host', { active: true, containerName: 'docker-active' }),
  lane('web:missing#agent:unknown', {
    active: true,
    displayName: 'host-orphan-1734000000000',
    groupFolder: 'orphan',
  }),
  lane('web:other#agent:secret', {
    active: true,
    containerName: 'happyclaw-private-folder-secret-1734000000001',
    displayName: 'happyclaw-private-folder-secret-1734000000001',
    groupFolder: 'private-folder',
    selectedProviderId: 'provider',
    queryInFlight: true,
    queryId: 'q1',
    queryStartedAt: 100,
    pendingTasks: 1,
  }),
  lane('web:other#agent:work'), // session belongs to a different JID
  lane('web:other#agent:stale'), // JID matches but session folder does not
  lane('web:member-host#agent:local'),
  lane('web:mine#agent:spawn'),
  lane('web:mine#agent:task'),
];
const lookup = vi.spyOn(db, 'getAgentsByIds');
beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'));
  db.initDatabase();
  const now = new Date().toISOString();
  for (const role of ['admin', 'member', 'guest'] as const) {
    db.createUser({
      id: role,
      username: role,
      display_name: role,
      role,
      password_hash: 'x',
      status: 'active',
      created_at: now,
      updated_at: now,
      guest_owner_id: role === 'guest' ? 'admin' : null,
    });
    db.createUserSession({
      id: role,
      user_id: role,
      ip_address: null,
      user_agent: null,
      created_at: now,
      last_active_at: now,
      expires_at: auth.sessionExpiresAt(),
    });
  }
  for (const key of ['mine', 'host', 'other', 'member-host']) {
    db.setRegisteredGroup('web:' + key, {
      name: 'Workspace ' + key,
      folder: key === 'other' ? 'private-folder' : key,
      added_at: now,
      created_by: key === 'other' || key === 'member-host' ? 'member' : 'admin',
      executionMode: key.endsWith('host') ? 'host' : 'container',
    });
  }
  db.replaceGuestWorkspaceGrants('guest', 'admin', ['web:mine']);
  for (const [id, key, name, folder = key] of [
    ['work', 'mine', '  Review  '],
    ['blank', 'mine', '  '],
    ['private', 'host', 'Local'],
    ['secret', 'other', 'Secret', 'private-folder'],
    ['stale', 'other', 'Wrong folder', 'mine'],
    ['local', 'member-host', 'Restricted'],
    ['spawn', 'mine', 'Legacy spawn'],
    ['task', 'mine', 'Legacy task'],
  ]) {
    db.createAgent({
      id,
      group_folder: folder,
      chat_jid: 'web:' + key,
      name,
      prompt: '',
      status: 'idle',
      kind: id === 'spawn' || id === 'task' ? id : 'conversation',
      source_kind: id === 'work' ? 'work_item' : 'manual',
      created_by: null,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    });
  }
  setWebDeps({
    queue: {
      getStatus: () => ({
        groups,
        waitingGroupJids: groups
          .filter((g) => g.pendingTasks)
          .map((g) => g.jid),
        waitingCount: 2,
        activeCount: 4,
        activeContainerCount: 3,
        activeHostProcessCount: 1,
      }),
    },
  } as unknown as WebDeps);
});
afterAll(() => {
  lookup.mockRestore();
  vi.unstubAllEnvs();
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('admin sees diagnostics for all lanes but only resolves own titles and folders', async () => {
  lookup.mockClear();
  const data = await statusFor('admin');
  expect(data).toMatchObject({
    activeContainers: 3,
    activeHostProcesses: 1,
    activeTotal: 4,
    queueLength: 2,
  });
  expect(data.groups).toHaveLength(groups.length);
  expect(data.groups[0]).toEqual({
    ...groups[0],
    workspaceName: 'Workspace mine',
    workspaceFolder: 'mine',
    sessionId: 'work',
    sessionName: 'Review',
    executionMode: 'container',
    ownerUsername: 'admin',
    selectedProviderName: null,
  });
  expect(data.groups[1]).toMatchObject({
    sessionId: 'blank',
    sessionName: null,
  });
  expect(data.groups[2]).toMatchObject({ sessionId: null, sessionName: null });
  expect(data.groups[3]).toMatchObject({
    executionMode: 'host',
    sessionName: 'Local',
  });
  expect(data.groups[4]).toMatchObject({ executionMode: 'container' });
  expect(data.groups[5]).toMatchObject({
    executionMode: 'host',
    displayName: 'host-…-1734000000000',
  });
  expect(data.groups[6]).toMatchObject({
    ...groups[6],
    groupFolder: null,
    containerName: 'happyclaw-…-secret-1734000000001',
    displayName: 'happyclaw-…-secret-1734000000001',
    ownerUsername: 'member',
  });
  for (const group of data.groups.slice(5, 10)) {
    expect(group).toMatchObject({
      workspaceName: null,
      workspaceFolder: null,
      groupFolder: null,
      sessionId: null,
      sessionName: null,
    });
  }
  expect(JSON.stringify(data.groups)).not.toMatch(
    /Workspace other|Secret|private-folder|Wrong folder|Restricted/,
  );
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith([
    'work',
    'blank',
    'private',
    'spawn',
    'task',
  ]);
});

test.each(['web:mine', 'web:mine#agent:spawn', 'web:mine#agent:task'])(
  'only conversation rows get a chat destination, excluding %s',
  async (jid) => {
    const { groups } = await statusFor('admin');
    expect(groups.find((g) => g.jid === jid)).toMatchObject({
      workspaceName: 'Workspace mine',
      workspaceFolder: null,
      sessionName: null,
      sessionId: null,
    });
  },
);

test('member sees own container lanes only and cannot resolve a mismatched session by ID', async () => {
  lookup.mockClear();
  const data = await statusFor('member');
  expect(data).toMatchObject({
    activeContainers: 1,
    activeTotal: 1,
    queueLength: 1,
  });
  expect(data.activeHostProcesses).toBeUndefined();
  expect(data.groups.map((g) => g.jid)).toEqual(
    groups.slice(6, 9).map((g) => g.jid),
  );
  expect(data.groups[0]).toMatchObject({
    ...groups[6],
    workspaceName: 'Workspace other',
    workspaceFolder: 'private-folder',
    sessionName: 'Secret',
    sessionId: 'secret',
  });
  for (const group of data.groups.slice(1)) {
    expect(group).toMatchObject({
      sessionName: null,
      sessionId: null,
      workspaceFolder: null,
    });
  }
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith(['secret', 'work', 'stale']);
});

test.each(['/api/status', '/api/status/groups'])(
  'a guest with a workspace grant cannot read %s',
  async (url) => {
    lookup.mockClear();
    const res = await request('guest', url);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Guest accounts are read-only' });
    expect(lookup).not.toHaveBeenCalled();
  },
);

test('lightweight status preserves diagnostics and skips name resolution', async () => {
  lookup.mockClear();
  const admin = await statusFor('admin', '/api/status/groups');
  expect(admin.groups[0]).toEqual({
    jid: groups[0].jid,
    active: true,
    pendingMessages: true,
    queryId: null,
    queryInFlight: false,
  });
  const member = await statusFor('member', '/api/status/groups');
  expect(member.groups.map((g) => g.jid)).toEqual(
    groups.slice(6, 9).map((g) => g.jid),
  );
  expect(lookup).not.toHaveBeenCalled();
});
