/**
 * `agent_status` carries a session's worktree, so every open tab shows its
 * branch without reloading the session list.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WebSocket } from 'ws';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const harness = vi.hoisted(() => ({
  clients: new Map<any, any>(),
  sessions: new Map<string, any>(),
}));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-status-worktree-'));
for (const dir of ['data', 'store', 'groups']) {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
}

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: path.join(root, 'data'),
  STORE_DIR: path.join(root, 'store'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/web-context.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    wsClients: harness.clients,
    getCachedSessionWithUser: (sessionId: string) =>
      harness.sessions.get(sessionId),
    invalidateSessionCache: vi.fn(),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const acl = await import('../src/group-broadcast-acl.js');
const store = await import('../src/session-worktree-store.js');
const { broadcastAgentStatus, broadcastAgentRemoved } =
  await import('../src/web.js');

const OWNER = 'worktree-owner';
const JID = 'web:worktree-status';

beforeAll(() => {
  db.initDatabase();
  db.setRegisteredGroup(JID, {
    name: 'Worktree status',
    folder: 'worktree-status',
    added_at: new Date().toISOString(),
    created_by: OWNER,
    executionMode: 'container',
  });
  createConversation('with-worktree', 'work_item');
  store.insertSessionWorktree({
    agent_id: 'with-worktree',
    group_folder: 'worktree-status',
    chat_jid: JID,
    repo_path: '/repo',
    cwd_subpath: '',
    worktree_path: path.join(root, 'data', 'worktrees', 'w', 'with-worktree'),
    branch: 'happyclaw/withwork',
    base_commit: 'abc123',
    created_at: new Date().toISOString(),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  harness.clients.clear();
  harness.sessions.clear();
});
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

function createConversation(id: string, source_kind: 'work_item' | null) {
  db.createAgent({
    id,
    group_folder: 'worktree-status',
    chat_jid: JID,
    name: id,
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    source_kind,
    created_by: OWNER,
    created_at: new Date().toISOString(),
    completed_at: null,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
  });
}

function addClient(userId = OWNER, role = 'member') {
  const sessionId = 's-' + userId;
  const client = { readyState: WebSocket.OPEN, send: vi.fn(), close: vi.fn() };
  harness.sessions.set(sessionId, {
    id: sessionId,
    user_id: userId,
    username: userId,
    role,
    status: 'active',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  harness.clients.set(client, { sessionId });
  return client;
}

const lastMessage = (client: ReturnType<typeof addClient>) =>
  JSON.parse(client.send.mock.calls.at(-1)![0]);

describe('agent_status and session worktrees', () => {
  test('carries the worktree of a session that owns one', () => {
    const client = addClient();
    broadcastAgentStatus(
      JID,
      'with-worktree',
      'idle',
      'Feature',
      '',
      undefined,
      'conversation',
    );
    expect(lastMessage(client)).toMatchObject({
      type: 'agent_status',
      agentId: 'with-worktree',
      worktree: {
        branch: 'happyclaw/withwork',
        base_commit: 'abc123',
        status: 'active',
        broken_reason: null,
      },
    });
  });

  test('keeps the worker source but strips the worktree for a granted guest', () => {
    vi.spyOn(acl, 'getGroupAudience').mockReturnValue({
      ownerId: OWNER,
      guestIds: ['viewer'],
    });
    const guest = addClient('viewer', 'guest');
    const other = addClient('other', 'guest');
    broadcastAgentStatus(
      JID,
      'with-worktree',
      'idle',
      'Feature',
      '',
      undefined,
      'conversation',
    );
    expect(lastMessage(guest)).toHaveProperty('sourceKind', 'work_item');
    expect(lastMessage(guest)).not.toHaveProperty('worktree');
    expect(other.send).not.toHaveBeenCalled();
  });

  test('omits it for other sessions and for a removal', () => {
    const client = addClient();
    broadcastAgentStatus(
      JID,
      'plain',
      'idle',
      'Plain',
      '',
      undefined,
      'conversation',
    );
    expect(lastMessage(client)).not.toHaveProperty('worktree');
    broadcastAgentRemoved(JID, 'with-worktree', 'Feature');
    expect(lastMessage(client)).toMatchObject({ resultSummary: '__removed__' });
    expect(lastMessage(client)).not.toHaveProperty('worktree');
  });
});

describe('agent_status of a /sw task', () => {
  test('names the session that started it, which streams it', () => {
    const origin = `${JID}#agent:origin-session`;
    db.createAgent({
      id: 'spawned-task',
      group_folder: 'worktree-status',
      chat_jid: JID,
      name: '⚡ 并行任务',
      prompt: '',
      status: 'idle',
      kind: 'spawn',
      created_by: OWNER,
      created_at: new Date().toISOString(),
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: origin,
    });
    const client = addClient();
    // Created (kind given) and started (kind read from the database).
    broadcastAgentStatus(
      JID,
      'spawned-task',
      'idle',
      '⚡ 并行任务',
      '',
      undefined,
      'spawn',
    );
    expect(lastMessage(client)).toMatchObject({
      kind: 'spawn',
      spawnedFromJid: origin,
    });
    broadcastAgentStatus(JID, 'spawned-task', 'running', '⚡ 并行任务', '');
    expect(lastMessage(client)).toMatchObject({
      status: 'running',
      kind: 'spawn',
      spawnedFromJid: origin,
    });
    broadcastAgentStatus(
      JID,
      'plain',
      'idle',
      'Plain',
      '',
      undefined,
      'conversation',
    );
    expect(lastMessage(client)).not.toHaveProperty('spawnedFromJid');
  });
});

describe('agent_status session source', () => {
  test.each(['work_item', null] as const)(
    'sends %s with an explicit conversation kind',
    (source_kind) => {
      const id = 'source-' + source_kind;
      createConversation(id, source_kind);
      const client = addClient();
      const lookup = vi.spyOn(db, 'getAgent');
      broadcastAgentStatus(JID, id, 'idle', id, '', undefined, 'conversation');
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lastMessage(client)).toMatchObject({
        kind: 'conversation',
        sourceKind: source_kind,
      });
    },
  );

  test('omits the source for a missing row and skips the lookup on removal', () => {
    const client = addClient();
    broadcastAgentStatus(
      JID,
      'unknown',
      'idle',
      'Unknown',
      '',
      undefined,
      'conversation',
    );
    expect(lastMessage(client)).not.toHaveProperty('sourceKind');
    const lookup = vi.spyOn(db, 'getAgent');
    broadcastAgentRemoved(JID, 'unknown', 'Unknown');
    expect(lookup).not.toHaveBeenCalled();
    expect(lastMessage(client)).not.toHaveProperty('sourceKind');
  });
});
