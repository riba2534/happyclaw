/**
 * What the Web is sent for a message whose images are stored as files: the
 * history, the visible queue and a row announced again after it was read
 * back from the database all carry pictures, never the file reference.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const ROOT =
  process.env.HAPPYCLAW_WEB_IMAGES_TEST_DIR ??
  (process.env.HAPPYCLAW_WEB_IMAGES_TEST_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), 'web-images-'),
  ));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const dataDir = process.env.HAPPYCLAW_WEB_IMAGES_TEST_DIR!;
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
vi.mock('../src/middleware/auth.ts', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'owner',
      username: 'owner',
      display_name: 'owner',
      role: 'admin',
      permissions: [],
    });
    return next();
  },
}));
// The WebSocket client counts as the workspace owner's live session.
vi.mock('../src/web-context.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getCachedSessionWithUser: () => ({
    user_id: 'owner',
    role: 'admin',
    status: 'active',
    expires_at: '2999-01-01T00:00:00.000Z',
  }),
}));

const web = await import('../src/web.js');
const { wsClients } = await import('../src/web-context.js');
const db = await import('../src/db.js');

const JID = 'web:images';
const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const SESSION_JID = `${JID}#agent:${SESSION_ID}`;
const IMAGE = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };

const frames: Array<Record<string, any>> = [];
const app = web.createAppForTest({
  queue: {
    getActiveQueryId: () => 'run-active',
    requiresFeishuCliContainerRestart: () => false,
    hasActiveRunnerForMessage: () => false,
    enqueueTask: () => {},
  },
  getLastAgentTimestamp: () => ({}),
  getRegisteredGroups: () => ({}),
  dispatchQueuedFollowUps: () => {},
} as unknown as Parameters<typeof web.createAppForTest>[0]);

beforeAll(() => {
  fs.mkdirSync(path.join(ROOT, 'db'), { recursive: true });
  db.initDatabase();
  db.setRegisteredGroup(JID, {
    name: 'images',
    folder: 'images',
    added_at: new Date().toISOString(),
    executionMode: 'host',
    created_by: 'owner',
  } as any);
  db.createAgent({
    id: SESSION_ID,
    group_folder: 'images',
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
  wsClients.set(
    {
      readyState: 1,
      bufferedAmount: 0,
      send: (data: string) => frames.push(JSON.parse(data)),
    } as any,
    { sessionId: 'ws-session' } as any,
  );
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const imagesOf = (item: { attachments?: string }) =>
  JSON.parse(item.attachments ?? 'null');

test('queue, history and announcements carry the picture', async () => {
  db.ensureChatExists(SESSION_JID);
  db.storeMessageDirect(
    'queued-image',
    SESSION_JID,
    'owner',
    'owner',
    'look',
    new Date().toISOString(),
    false,
    {
      attachments: JSON.stringify([IMAGE]),
      meta: { deliveryMode: 'queue', deliveryStatus: 'queued' },
    },
  );
  const row = db.getQueuedFollowUp(SESSION_JID, 'queued-image')!;
  expect(imagesOf(row)[0]).not.toHaveProperty('data');

  const get = async (url: string) =>
    (await (await app.request(url)).json()) as any;
  const queue = await get(
    `/api/follow-ups?chatJid=${encodeURIComponent(SESSION_JID)}`,
  );
  expect(imagesOf(queue.items[0])).toEqual([IMAGE]);
  const history = await get(
    `/api/groups/${encodeURIComponent(JID)}/messages?agentId=${SESSION_ID}`,
  );
  expect(imagesOf(history.messages[0])).toEqual([IMAGE]);

  web.broadcastFollowUpUpdate(SESSION_JID);
  web.broadcastNewMessage(SESSION_JID, row as any, SESSION_ID);
  await vi.waitFor(() =>
    expect(frames.map((frame) => frame.type)).toEqual([
      'follow_up_update',
      'new_message',
    ]),
  );
  expect(imagesOf(frames[0].items[0])).toEqual([IMAGE]);
  expect(imagesOf(frames[1].message)).toEqual([IMAGE]);
});
