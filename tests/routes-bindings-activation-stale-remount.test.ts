/**
 * PUT /api/config/user-im/bindings/:imJid activation-only updates must re-read
 * the IM group row and re-check authorization after awaiting request JSON,
 * matching the unbind / session / workspace branches so a concurrent unbind or
 * deletion during body parse is not overwritten by a stale pre-await snapshot.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import type { RegisteredGroup } from '../src/types.js';

const tmpDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-bindings-activation-race-'),
);
process.env.HAPPYCLAW_BINDINGS_ACTIVATION_RACE_DATA_DIR = tmpDataDir;

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const dataDir = process.env.HAPPYCLAW_BINDINGS_ACTIVATION_RACE_DATA_DIR!;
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

vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: process.env.HAPPYCLAW_TEST_USER_ID ?? 'alice',
      username: 'alice',
      role: process.env.HAPPYCLAW_TEST_USER_ROLE ?? 'member',
      status: 'active',
      permissions: [],
    });
    return next();
  },
  adminRoleMiddleware: async (_c: any, next: any) => next(),
  systemConfigMiddleware: async (_c: any, next: any) => next(),
}));

vi.mock('../src/web.js', () => ({
  broadcastNewMessage: () => {},
  broadcastAgentStatus: () => {},
  broadcastAgentRemoved: () => {},
  invalidateAllowedUserCache: () => {},
}));

const configRoutesModule = await import('../src/routes/config.js');
const db = await import('../src/db.js');
const webContext = await import('../src/web-context.js');
const { injectChannelMountRuntimePort, unbindChannelMount } =
  await import('../src/channel-mount-service.js');

const configRoutes = configRoutesModule.default;
const OWNER_ID = 'alice';
const IM_JID = 'feishu:oc_bindings_activation_race';
const WS_JID = 'web:bindings-activation-race-ws';
const FOLDER = 'bindings-activation-race-ws';

const cache: Record<string, RegisteredGroup> = {};

function asUser(userId: string, role: 'admin' | 'member' = 'member'): void {
  process.env.HAPPYCLAW_TEST_USER_ID = userId;
  process.env.HAPPYCLAW_TEST_USER_ROLE = role;
}

function createGatedJsonBody(payload: unknown): {
  body: ReadableStream<Uint8Array>;
  bodyRead: Promise<void>;
  releaseBody: () => void;
} {
  let releaseBody!: () => void;
  const bodyGate = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  let markBodyRead!: () => void;
  const bodyRead = new Promise<void>((resolve) => {
    markBodyRead = resolve;
  });
  let pulled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pulled) return;
      pulled = true;
      markBodyRead();
      await bodyGate;
      controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
      controller.close();
    },
  });
  return { body, bodyRead, releaseBody };
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmpDataDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmpDataDir, 'groups'), { recursive: true });
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: OWNER_ID,
    username: 'alice',
    password_hash: 'test-only',
    display_name: 'Alice',
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
    must_change_password: false,
  });
  db.setRegisteredGroup(WS_JID, {
    name: 'Activation race workspace',
    folder: FOLDER,
    added_at: now,
    created_by: OWNER_ID,
  });
  cache[WS_JID] = db.getRegisteredGroup(WS_JID)!;
  webContext.setWebDeps({
    getRegisteredGroups: () => cache,
  } as unknown as Parameters<typeof webContext.setWebDeps>[0]);
  injectChannelMountRuntimePort({ getRegisteredGroups: () => cache });
});

afterEach(() => {
  delete process.env.HAPPYCLAW_TEST_USER_ID;
  delete process.env.HAPPYCLAW_TEST_USER_ROLE;
  delete cache[IM_JID];
  try {
    db.deleteRegisteredGroup(IM_JID);
  } catch {
    /* ignore */
  }
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  delete process.env.HAPPYCLAW_BINDINGS_ACTIVATION_RACE_DATA_DIR;
});

describe('PUT /user-im/bindings/:imJid activation-only re-reads fresh state', () => {
  test('concurrent unbind during request body parse is not remounted', async () => {
    const now = new Date().toISOString();
    db.setRegisteredGroup(IM_JID, {
      name: 'Bound Feishu group',
      folder: FOLDER,
      added_at: now,
      created_by: OWNER_ID,
      activation_mode: 'auto',
      audience_mode: 'everyone',
      target_main_jid: WS_JID,
      binding_mode: 'single_session',
      feishu_chat_mode: 'group',
      feishu_group_message_type: 'chat',
    });
    cache[IM_JID] = db.getRegisteredGroup(IM_JID)!;
    asUser(OWNER_ID, 'member');

    const { body, bodyRead, releaseBody } = createGatedJsonBody({
      activation_mode: 'when_mentioned',
    });

    const pending = configRoutes.request(
      `/user-im/bindings/${encodeURIComponent(IM_JID)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit,
    );

    await bodyRead;

    const mid = db.getRegisteredGroup(IM_JID);
    expect(mid?.target_main_jid).toBe(WS_JID);
    unbindChannelMount(IM_JID, mid!);
    expect(db.getRegisteredGroup(IM_JID)?.target_main_jid).toBeUndefined();
    expect(cache[IM_JID]?.target_main_jid).toBeUndefined();

    releaseBody();
    const res = await pending;
    expect(res.status).toBe(200);

    const after = db.getRegisteredGroup(IM_JID);
    const live = cache[IM_JID];
    expect(after?.activation_mode).toBe('when_mentioned');
    expect(after?.target_main_jid).toBeUndefined();
    expect(live?.activation_mode).toBe('when_mentioned');
    expect(live?.target_main_jid).toBeUndefined();
  });

  test('concurrent deletion during request body parse returns 404 without recreating row', async () => {
    const now = new Date().toISOString();
    db.setRegisteredGroup(IM_JID, {
      name: 'Deleted mid-flight Feishu group',
      folder: FOLDER,
      added_at: now,
      created_by: OWNER_ID,
      activation_mode: 'auto',
      audience_mode: 'everyone',
      feishu_chat_mode: 'group',
      feishu_group_message_type: 'chat',
    });
    cache[IM_JID] = db.getRegisteredGroup(IM_JID)!;
    asUser(OWNER_ID, 'member');

    const { body, bodyRead, releaseBody } = createGatedJsonBody({
      activation_mode: 'when_mentioned',
    });

    const pending = configRoutes.request(
      `/user-im/bindings/${encodeURIComponent(IM_JID)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit,
    );

    await bodyRead;
    db.deleteRegisteredGroup(IM_JID);
    delete cache[IM_JID];

    releaseBody();
    const res = await pending;
    expect(res.status).toBe(404);
    expect(db.getRegisteredGroup(IM_JID)).toBeUndefined();
  });
});
