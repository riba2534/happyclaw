/**
 * A Web `/clear` or `/fresh` that fails posts its notice in the session it
 * was sent to: the workspace JID is no session's chat, so nobody sees it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const ROOT =
  process.env.HAPPYCLAW_WEB_RESET_NOTICE_TEST_DIR ??
  (() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-reset-notice-'));
    process.env.HAPPYCLAW_WEB_RESET_NOTICE_TEST_DIR = dir;
    return dir;
  })();

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const dataDir = path.join(
    process.env.HAPPYCLAW_WEB_RESET_NOTICE_TEST_DIR!,
    'data',
  );
  return {
    ...real,
    DATA_DIR: dataDir,
    GROUPS_DIR: path.join(dataDir, 'groups'),
    STORE_DIR: path.join(dataDir, 'db'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    authMiddleware: async (c: any, next: any) => {
      c.set('user', {
        id: 'owner',
        username: 'owner',
        display_name: 'Owner',
        role: 'admin',
        permissions: [],
      });
      return next();
    },
  };
});
vi.mock('../src/fresh-window.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    captureWorkspaceSnapshot: async () => ({
      available: false,
      reason: 'test',
    }),
  };
});
vi.mock('../src/commands.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    executeSessionReset: async () => {
      throw new Error('reset failed');
    },
    executeFreshWindowReset: async () => {
      throw new Error('fresh failed');
    },
  };
});

const web = await import('../src/web.js');
const db = await import('../src/db.js');
const { SESSION_FRESH_WINDOW_FAILURE_MESSAGE, SESSION_RESET_FAILURE_MESSAGE } =
  await import('../src/commands.js');

const JID = 'web:reset-notice';
const SESSION_ID = '11111111-2222-4333-8444-777777777777';
const SESSION_JID = `${JID}#agent:${SESSION_ID}`;
const FOLDER = 'reset-notice';

const app = web.createAppForTest({
  queue: { stopGroup: async () => {}, getActiveQueryId: () => null },
  getSessions: () => ({}),
  setLastAgentTimestamp: () => {},
  getRegisteredGroups: () => ({}),
  advanceGlobalCursor: () => {},
} as unknown as Parameters<typeof web.createAppForTest>[0]);

beforeAll(() => {
  fs.mkdirSync(path.join(ROOT, 'data', 'db'), { recursive: true });
  db.initDatabase();
  db.setRegisteredGroup(JID, {
    name: 'Reset',
    folder: FOLDER,
    added_at: new Date().toISOString(),
    executionMode: 'container',
    created_by: 'owner',
  } as any);
  db.createAgent({
    id: SESSION_ID,
    group_folder: FOLDER,
    chat_jid: JID,
    name: 'Session',
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    created_by: 'owner',
    created_at: new Date().toISOString(),
    completed_at: null,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
  });
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('Web session reset failure notice', () => {
  test.each([
    ['/clear', SESSION_RESET_FAILURE_MESSAGE],
    ['/fresh 交接', SESSION_FRESH_WINDOW_FAILURE_MESSAGE],
  ])('%s posts its failure in the session', async (content, notice) => {
    const res = await app.request('/api/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatJid: JID, agentId: SESSION_ID, content }),
    });
    expect(res.status).toBe(500);
    expect(db.getMessagesPage(JID)).toEqual([]);
    expect(
      db.getMessagesPage(SESSION_JID).map((m) => [m.sender, m.content]),
    ).toContainEqual(['__system__', notice]);
  });
});
