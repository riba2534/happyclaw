import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'delete-completed-agents-sessions-'),
);
const tmpStoreDir = path.join(tmpDir, 'db');
const tmpGroupsDir = path.join(tmpDir, 'groups');
fs.mkdirSync(tmpStoreDir, { recursive: true });
fs.mkdirSync(tmpGroupsDir, { recursive: true });

vi.mock('../src/config.js', async () => ({
  STORE_DIR: tmpStoreDir,
  GROUPS_DIR: tmpGroupsDir,
}));

const {
  initDatabase,
  closeDatabase,
  createAgent,
  getAgent,
  setRegisteredGroup,
  setSession,
  getSession,
  getWorkspaceRuntimeSession,
  deleteCompletedAgents,
} = await import('../src/db.js');

const HOUR = 60 * 60 * 1000;

function iso(msAgo: number): string {
  return new Date(Date.now() - msAgo).toISOString();
}

function seedWorkspace(name: string): { folder: string; wsJid: string } {
  const folder = `ws-completed-cleanup-${name}`;
  const wsJid = `web:${folder}`;
  setRegisteredGroup(wsJid, {
    name: `Completed cleanup workspace (${name})`,
    folder,
    added_at: iso(0),
    created_by: 'owner-1',
  });
  return { folder, wsJid };
}

function seedAgent(
  workspace: { folder: string; wsJid: string },
  id: string,
  opts: {
    kind?: 'spawn' | 'task' | 'conversation';
    status: 'completed' | 'error' | 'running' | 'idle';
    completedAgoMs?: number | null;
    sessionId?: string;
    resultSummary?: string | null;
  },
): void {
  createAgent({
    id,
    group_folder: workspace.folder,
    chat_jid: workspace.wsJid,
    name: id,
    prompt: '',
    status: opts.status,
    kind: opts.kind ?? 'spawn',
    created_by: 'owner-1',
    created_at: iso(2 * HOUR),
    completed_at: opts.completedAgoMs == null ? null : iso(opts.completedAgoMs),
    result_summary: opts.resultSummary ?? null,
    last_im_jid: null,
    spawned_from_jid: null,
  });
  if (opts.sessionId) {
    setSession(workspace.folder, opts.sessionId, id);
  }
}

beforeAll(() => {
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('deleteCompletedAgents clears sessions + runtime projections', () => {
  test('old completed spawn loses agent, session, and workspace_runtime_sessions', () => {
    const ws = seedWorkspace('old-spawn');
    seedAgent(ws, 'spawn-old-completed', {
      status: 'completed',
      completedAgoMs: 20 * 60 * 1000,
      sessionId: 'sdk-old-completed',
    });
    expect(getSession(ws.folder, 'spawn-old-completed')).toBe(
      'sdk-old-completed',
    );
    expect(
      getWorkspaceRuntimeSession(ws.folder, 'spawn-old-completed')
        ?.sdk_session_id,
    ).toBe('sdk-old-completed');

    const cutoff = iso(10 * 60 * 1000);
    expect(deleteCompletedAgents(cutoff)).toBeGreaterThanOrEqual(1);

    expect(getAgent('spawn-old-completed')).toBeUndefined();
    expect(getSession(ws.folder, 'spawn-old-completed')).toBeUndefined();
    expect(
      getWorkspaceRuntimeSession(ws.folder, 'spawn-old-completed'),
    ).toBeUndefined();
  });

  test('spawn newer than cutoff, running/idle spawn, and conversation keep all rows', () => {
    const ws = seedWorkspace('keepers');
    seedAgent(ws, 'spawn-fresh-completed', {
      status: 'completed',
      completedAgoMs: 2 * 60 * 1000,
      sessionId: 'sdk-fresh-completed',
    });
    seedAgent(ws, 'spawn-running', {
      status: 'running',
      completedAgoMs: null,
      sessionId: 'sdk-running',
    });
    seedAgent(ws, 'spawn-idle', {
      status: 'idle',
      completedAgoMs: null,
      sessionId: 'sdk-idle',
    });
    seedAgent(ws, 'conversation-keep', {
      kind: 'conversation',
      status: 'completed',
      completedAgoMs: 20 * 60 * 1000,
      sessionId: 'sdk-conversation',
    });

    // Unrelated main + other-agent sessions
    setSession(ws.folder, 'sdk-main-session', '');
    seedAgent(ws, 'spawn-other-kept', {
      status: 'running',
      completedAgoMs: null,
      sessionId: 'sdk-other',
    });

    const cutoff = iso(10 * 60 * 1000);
    deleteCompletedAgents(cutoff);

    expect(getAgent('spawn-fresh-completed')?.status).toBe('completed');
    expect(getSession(ws.folder, 'spawn-fresh-completed')).toBe(
      'sdk-fresh-completed',
    );
    expect(
      getWorkspaceRuntimeSession(ws.folder, 'spawn-fresh-completed')
        ?.sdk_session_id,
    ).toBe('sdk-fresh-completed');

    expect(getAgent('spawn-running')?.status).toBe('running');
    expect(getSession(ws.folder, 'spawn-running')).toBe('sdk-running');
    expect(
      getWorkspaceRuntimeSession(ws.folder, 'spawn-running')?.sdk_session_id,
    ).toBe('sdk-running');

    expect(getAgent('spawn-idle')?.status).toBe('idle');
    expect(getSession(ws.folder, 'spawn-idle')).toBe('sdk-idle');

    expect(getAgent('conversation-keep')?.kind).toBe('conversation');
    expect(getSession(ws.folder, 'conversation-keep')).toBe('sdk-conversation');
    expect(
      getWorkspaceRuntimeSession(ws.folder, 'conversation-keep')
        ?.sdk_session_id,
    ).toBe('sdk-conversation');

    expect(getSession(ws.folder, '')).toBe('sdk-main-session');
    expect(getWorkspaceRuntimeSession(ws.folder, '')?.sdk_session_id).toBe(
      'sdk-main-session',
    );
    expect(getSession(ws.folder, 'spawn-other-kept')).toBe('sdk-other');
  });

  test('old errored task with sessions is removed while unrelated rows stay intact', () => {
    const ws = seedWorkspace('old-task');
    setSession(ws.folder, 'sdk-task-ws-main', '');
    seedAgent(ws, 'task-fresh-keeper', {
      kind: 'task',
      status: 'completed',
      completedAgoMs: 2 * 60 * 1000,
      sessionId: 'sdk-task-fresh',
    });
    seedAgent(ws, 'task-old-error', {
      kind: 'task',
      status: 'error',
      completedAgoMs: 30 * 60 * 1000,
      sessionId: 'sdk-task-old',
      resultSummary: 'boom',
    });

    expect(deleteCompletedAgents(iso(10 * 60 * 1000))).toBeGreaterThanOrEqual(
      1,
    );
    expect(getAgent('task-old-error')).toBeUndefined();
    expect(getSession(ws.folder, 'task-old-error')).toBeUndefined();
    expect(
      getWorkspaceRuntimeSession(ws.folder, 'task-old-error'),
    ).toBeUndefined();

    expect(getSession(ws.folder, '')).toBe('sdk-task-ws-main');
    expect(getAgent('task-fresh-keeper')).toBeTruthy();
    expect(getSession(ws.folder, 'task-fresh-keeper')).toBe('sdk-task-fresh');
  });
});
