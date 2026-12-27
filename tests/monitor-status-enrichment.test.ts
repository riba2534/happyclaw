import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type MiddlewareHandler } from 'hono';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { Variables, WebDeps } from '../src/web-context.js';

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
const auth: MiddlewareHandler<Variables> = async (c, next) => {
  c.set('user', {
    id: 'me',
    role: c.req.header('role') || 'member',
  } as Variables['user']);
  await next();
};
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: auth,
  systemConfigMiddleware: auth,
}));
const db = await import('../src/db.js');
const { setWebDeps } = await import('../src/web-context.js');
const { default: routes } = await import('../src/routes/monitor.js');
const app = new Hono().route('/api', routes);
const lane = (jid: string, containerName: string | null = null) => ({
  jid,
  active: !!containerName,
  pendingMessages: true,
  pendingTasks: 2,
  containerName,
  displayName: containerName,
  groupFolder: null,
  selectedProviderId: null,
  queryInFlight: false,
  queryId: null,
  queryStartedAt: null,
});
const groups = [
  lane('web:mine#agent:work', 'docker-runner'),
  lane('web:mine#agent:foreign'),
  lane('web:mine#agent:blank'),
  lane('web:mine'),
  lane('web:host#agent:private'),
  lane('web:other#agent:secret'),
  lane('web:missing#agent:unknown', 'host-orphan'),
  lane('web:other#agent:foreign'),
  { ...lane('web:missing'), active: true, displayName: 'host-legacy-42' },
  lane('web:host', 'docker-active'),
];
const lookup = vi.spyOn(db, 'getAgentsByIds');
beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'));
  db.initDatabase();
  const now = new Date().toISOString();
  for (const folder of ['mine', 'host', 'other']) {
    db.setRegisteredGroup('web:' + folder, {
      name: 'Workspace ' + folder,
      folder,
      added_at: now,
      created_by: folder === 'other' ? 'someone' : 'me',
      executionMode: folder === 'host' ? 'host' : 'container',
    });
  }
  for (const [id, folder, name] of [
    ['work', 'mine', '  Review  '],
    ['foreign', 'other', 'Confidential'],
    ['blank', 'mine', '  '],
    ['private', 'host', 'Local'],
    ['secret', 'other', 'Secret'],
  ]) {
    db.createAgent({
      id,
      group_folder: folder,
      chat_jid: 'web:' + folder,
      name,
      prompt: '',
      status: 'idle',
      kind: id === 'work' ? 'task' : 'conversation',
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
        waitingGroupJids: [],
        waitingCount: 0,
        activeCount: 2,
        activeContainerCount: 1,
        activeHostProcessCount: 1,
      }),
    },
  } as unknown as WebDeps);
});
afterAll(() => {
  lookup.mockRestore();
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('admin receives existing queue fields and workspace-scoped names in one batch', async () => {
  lookup.mockClear();
  const res = await app.request('/api/status', { headers: { role: 'admin' } });
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.groups[0]).toEqual({
    ...groups[0],
    workspaceName: 'Workspace mine',
    workspaceFolder: 'mine',
    sessionId: 'work',
    sessionName: 'Review',
    executionMode: 'container',
    ownerUsername: null,
    selectedProviderName: null,
  });
  expect(data.groups[1].sessionName).toBeNull();
  expect(data.groups[2].sessionName).toBeNull();
  expect(data.groups[3]).toMatchObject({ sessionId: null, sessionName: null });
  expect(data.groups[4]).toMatchObject({
    executionMode: 'host',
    sessionName: 'Local',
  });
  expect(data.groups[6]).toMatchObject({
    executionMode: 'host',
    workspaceName: null,
    workspaceFolder: null,
    sessionName: null,
  });
  expect(data.groups[7].sessionName).toBe('Confidential');
  expect(data.groups[8].executionMode).toBe('host');
  expect(data.groups[9].executionMode).toBe('container');
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith([
    'work',
    'foreign',
    'blank',
    'private',
    'secret',
    'unknown',
  ]);
});
test('only visible lanes enter the batch and a mismatched agent cannot disclose its name', async () => {
  lookup.mockClear();
  const res = await app.request('/api/status');
  const data = await res.json();
  expect(data.groups.map((g: { jid: string }) => g.jid)).toEqual(
    groups.slice(0, 4).map((g) => g.jid),
  );
  expect(data.groups[1].sessionName).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith(['work', 'foreign', 'blank']);
});
test('lightweight status skips name resolution', async () => {
  lookup.mockClear();
  const res = await app.request('/api/status/groups');
  expect((await res.json()).groups[0]).toEqual({
    jid: groups[0].jid,
    active: true,
    pendingMessages: true,
    queryId: null,
    queryInFlight: false,
  });
  expect(lookup).not.toHaveBeenCalled();
});
