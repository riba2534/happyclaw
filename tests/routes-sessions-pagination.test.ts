/**
 * Server-side pagination for GET /api/groups/:jid/sessions and
 * GET /api/groups/:jid/agents:
 *   - Backward-compatible full listing when neither limit nor offset is given
 *   - Page slicing (first / middle / last / out-of-range offset / offset-only)
 *   - Stable pinned-first ordering across pages
 *   - Clamped / fallback handling for invalid limit & offset values
 *   - Backend batch queries only receive the current page's session IDs
 *   - Guest visibility (canViewGroup) and existing item fields preserved
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmpDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-sessions-pagination-'),
);

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmpDataDir,
    GROUPS_DIR: path.join(tmpDataDir, 'groups'),
    STORE_DIR: path.join(tmpDataDir, 'db'),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: vi.fn() },
}));

vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: process.env.HAPPYCLAW_PAGINATION_USER_ID ?? 'alice',
      username: process.env.HAPPYCLAW_PAGINATION_USER_ID ?? 'alice',
      role: process.env.HAPPYCLAW_PAGINATION_USER_ROLE ?? 'member',
      permissions: [],
    });
    return next();
  },
}));

vi.mock('../src/web.js', () => ({
  broadcastAgentStatus: () => {},
  broadcastAgentRemoved: () => {},
}));

const db = await import('../src/db.js');
const workItems = await import('../src/work-item-store.js');
const agentRoutes = (await import('../src/routes/agents.js')).default;
const webContext = await import('../src/web-context.js');

const OWNER_ID = 'alice';
const GUEST_ID = 'guest-1';
const OTHER_GUEST_ID = 'guest-2';
const GROUP_JID = 'web:pagination-ws';
const GROUP_FOLDER = 'pagination-ws';
const EMPTY_GROUP_JID = 'web:pagination-empty';
const EMPTY_GROUP_FOLDER = 'pagination-empty';

function asUser(userId: string, role: 'admin' | 'member' | 'guest' = 'member') {
  process.env.HAPPYCLAW_PAGINATION_USER_ID = userId;
  process.env.HAPPYCLAW_PAGINATION_USER_ROLE = role;
}

function isoAt(minute: number): string {
  return new Date(Date.UTC(2026, 5, 1, 0, minute)).toISOString();
}

function seedConversation(
  id: string,
  minute: number,
  options?: {
    chatJid?: string;
    folder?: string;
    message?: string;
    worker?: boolean;
  },
): void {
  const chatJid = options?.chatJid ?? GROUP_JID;
  const folder = options?.folder ?? GROUP_FOLDER;
  const ts = isoAt(minute);
  db.createAgent({
    id,
    group_folder: folder,
    chat_jid: chatJid,
    name: `Session ${id}`,
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    source_kind: options?.worker ? 'work_item' : null,
    created_by: OWNER_ID,
    created_at: ts,
    completed_at: null,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
    last_active_at: ts,
  });
  if (options?.message) {
    const virtualJid = `${chatJid}#agent:${id}`;
    db.ensureChatExists(virtualJid);
    db.storeMessageDirect(
      `msg-${id}`,
      virtualJid,
      OWNER_ID,
      'Alice',
      options.message,
      ts,
      false,
    );
  }
}

function seedSpawn(id: string, minute: number, spawnedFrom: string): void {
  const ts = isoAt(minute);
  db.createAgent({
    id,
    group_folder: GROUP_FOLDER,
    chat_jid: GROUP_JID,
    name: `Spawn ${id}`,
    prompt: 'spawn task',
    status: 'completed',
    kind: 'spawn',
    created_by: OWNER_ID,
    created_at: ts,
    completed_at: ts,
    result_summary: 'done',
    last_im_jid: null,
    spawned_from_jid: spawnedFrom,
    last_active_at: ts,
  });
}

function seedRetiredTask(id: string, minute: number): void {
  const ts = isoAt(minute);
  db.createAgent({
    id,
    group_folder: GROUP_FOLDER,
    chat_jid: GROUP_JID,
    name: `Task ${id}`,
    prompt: 'legacy task',
    status: 'completed',
    kind: 'task',
    created_by: OWNER_ID,
    created_at: ts,
    completed_at: ts,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
    last_active_at: ts,
  });
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmpDataDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmpDataDir, 'groups'), { recursive: true });
  db.initDatabase();

  // Seed owner & guests for ACL tests.
  const now = isoAt(0);
  db.createUser({
    id: OWNER_ID,
    username: OWNER_ID,
    password_hash: 'x',
    display_name: OWNER_ID,
    role: 'admin',
    status: 'active',
    created_at: now,
    updated_at: now,
  });
  for (const id of [GUEST_ID, OTHER_GUEST_ID] as const) {
    db.createUser({
      id,
      username: id,
      password_hash: 'x',
      display_name: id,
      role: 'guest',
      guest_owner_id: OWNER_ID,
      status: 'active',
      created_at: now,
      updated_at: now,
    });
  }

  db.setRegisteredGroup(GROUP_JID, {
    name: 'Pagination Workspace',
    folder: GROUP_FOLDER,
    added_at: now,
    executionMode: 'container',
    created_by: OWNER_ID,
    is_home: false,
  } as any);

  db.setRegisteredGroup(EMPTY_GROUP_JID, {
    name: 'Empty Workspace',
    folder: EMPTY_GROUP_FOLDER,
    added_at: now,
    executionMode: 'container',
    created_by: OWNER_ID,
    is_home: false,
  } as any);

  db.replaceGuestWorkspaceGrants(GUEST_ID, OWNER_ID, [GROUP_JID]);

  // 5 conversations with distinct activity times: s1 (oldest) .. s5 (newest).
  // Pin s1 (oldest) so expected conversation order for alice is:
  //   s1 (pinned), s5, s4, s3, s2
  seedConversation('s1', 1, { message: 'hello from s1' });
  seedConversation('s2', 2, { message: 'hello from s2' });
  seedConversation('s3', 3, { message: 'hello from s3' });
  seedConversation('s4', 4, { message: 'hello from s4' });
  seedConversation('s5', 5, { message: 'hello from s5' });
  db.pinSession(OWNER_ID, 's1');

  // Bind an IM group to s1 to verify linked_im_groups is preserved.
  db.setRegisteredGroup('feishu:oc_linked', {
    name: 'Linked Feishu Chat',
    folder: GROUP_FOLDER,
    added_at: now,
    executionMode: 'container',
    created_by: OWNER_ID,
    target_agent_id: 's1',
  } as any);
  db.upsertChannelMount({
    channel_jid: 'feishu:oc_linked',
    channel_type: 'feishu',
    workspace_jid: GROUP_JID,
    session_id: 's1',
    routing_mode: 'single_session',
    reply_policy: 'source_only',
    activation_mode: 'always',
    channel_account_id: null,
  });

  // 1 spawn row (only returned by /agents, after conversations) and 1 retired task (never listed).
  seedSpawn('sp1', 6, `${GROUP_JID}#agent:s5`);
  seedRetiredTask('legacy-task-1', 7);
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

beforeEach(() => {
  asUser(OWNER_ID, 'member');
  vi.restoreAllMocks();
  webContext.setWebDeps({
    getRegisteredGroups: () => ({}),
    getSessions: () => ({}),
    queue: {
      enqueueTask: vi.fn(),
      closeStdin: vi.fn(),
      stopGroup: vi.fn(async () => {}),
    },
    setRegisteredGroup: vi.fn(),
    deleteRegisteredGroup: vi.fn(),
  } as any);
});

async function getJson(urlPath: string) {
  const res = await agentRoutes.request(urlPath);
  const body = (await res.json()) as any;
  return { status: res.status, body };
}

describe('GET /api/groups/:jid/sessions pagination', () => {
  const basePath = `/${encodeURIComponent(GROUP_JID)}/sessions`;

  test('omitting limit and offset returns all sessions with backward-compatible metadata', async () => {
    const { status, body } = await getJson(basePath);
    expect(status).toBe(200);
    expect(body.sessions.map((s: any) => s.id)).toEqual([
      's1',
      's5',
      's4',
      's3',
      's2',
    ]);
    expect(body.total).toBe(5);
    expect(body.offset).toBe(0);
    expect(body.limit).toBeNull();
    expect(body.hasMore).toBe(false);

    // Existing fields remain intact.
    const first = body.sessions[0];
    expect(first.pinned_at).toBeTruthy();
    expect(first.latest_message).toEqual({
      content: 'hello from s1',
      timestamp: isoAt(1),
    });
    expect(first.linked_im_groups).toEqual([
      { jid: 'feishu:oc_linked', name: 'Linked Feishu Chat' },
    ]);
    expect(first.worktree).toBeNull();
  });

  test('paginates first, middle, last, and out-of-range pages with stable pinned order', async () => {
    const p1 = await getJson(`${basePath}?limit=2&offset=0`);
    expect(p1.status).toBe(200);
    expect(p1.body.sessions.map((s: any) => s.id)).toEqual(['s1', 's5']);
    expect(p1.body).toMatchObject({
      total: 5,
      offset: 0,
      limit: 2,
      hasMore: true,
    });

    const p2 = await getJson(`${basePath}?limit=2&offset=2`);
    expect(p2.status).toBe(200);
    expect(p2.body.sessions.map((s: any) => s.id)).toEqual(['s4', 's3']);
    expect(p2.body).toMatchObject({
      total: 5,
      offset: 2,
      limit: 2,
      hasMore: true,
    });

    const p3 = await getJson(`${basePath}?limit=2&offset=4`);
    expect(p3.status).toBe(200);
    expect(p3.body.sessions.map((s: any) => s.id)).toEqual(['s2']);
    expect(p3.body).toMatchObject({
      total: 5,
      offset: 4,
      limit: 2,
      hasMore: false,
    });

    // Exact boundary offset === total and beyond total
    const atEnd = await getJson(`${basePath}?limit=2&offset=5`);
    expect(atEnd.body.sessions).toEqual([]);
    expect(atEnd.body).toMatchObject({
      total: 5,
      offset: 5,
      limit: 2,
      hasMore: false,
    });

    const beyond = await getJson(`${basePath}?limit=2&offset=99`);
    expect(beyond.body.sessions).toEqual([]);
    expect(beyond.body).toMatchObject({
      total: 5,
      offset: 99,
      limit: 2,
      hasMore: false,
    });

    // Exact-multiple last page has hasMore: false
    const exactMultiple = await getJson(`${basePath}?limit=3&offset=2`);
    expect(exactMultiple.body.sessions.map((s: any) => s.id)).toEqual([
      's4',
      's3',
      's2',
    ]);
    expect(exactMultiple.body.hasMore).toBe(false);
  });

  test('offset without limit slices from offset to end', async () => {
    const { status, body } = await getJson(`${basePath}?offset=3`);
    expect(status).toBe(200);
    expect(body.sessions.map((s: any) => s.id)).toEqual(['s3', 's2']);
    expect(body).toMatchObject({
      total: 5,
      offset: 3,
      limit: null,
      hasMore: false,
    });
  });

  test('clamps and falls back safely on invalid limit / offset values', async () => {
    const nonNumericLimit = await getJson(`${basePath}?limit=abc&offset=0`);
    expect(nonNumericLimit.body.limit).toBe(50);
    expect(nonNumericLimit.body.sessions).toHaveLength(5);

    const fractionalLimit = await getJson(`${basePath}?limit=2.5`);
    expect(fractionalLimit.body.limit).toBe(50);

    const zeroLimit = await getJson(`${basePath}?limit=0`);
    expect(zeroLimit.body.limit).toBe(1);
    expect(zeroLimit.body.sessions.map((s: any) => s.id)).toEqual(['s1']);
    expect(zeroLimit.body.hasMore).toBe(true);

    const negativeLimit = await getJson(`${basePath}?limit=-10`);
    expect(negativeLimit.body.limit).toBe(1);
    expect(negativeLimit.body.sessions).toHaveLength(1);

    const oversizedLimit = await getJson(`${basePath}?limit=999`);
    expect(oversizedLimit.body.limit).toBe(200);
    expect(oversizedLimit.body.sessions).toHaveLength(5);
    expect(oversizedLimit.body.hasMore).toBe(false);

    const emptyLimit = await getJson(`${basePath}?limit=`);
    expect(emptyLimit.body.limit).toBeNull();
    expect(emptyLimit.body.sessions).toHaveLength(5);

    const negativeOffset = await getJson(`${basePath}?limit=2&offset=-5`);
    expect(negativeOffset.body.offset).toBe(0);
    expect(negativeOffset.body.sessions.map((s: any) => s.id)).toEqual([
      's1',
      's5',
    ]);

    const nonNumericOffset = await getJson(`${basePath}?limit=2&offset=xyz`);
    expect(nonNumericOffset.body.offset).toBe(0);
    expect(nonNumericOffset.body.sessions.map((s: any) => s.id)).toEqual([
      's1',
      's5',
    ]);
  });

  test('empty workspace returns total=0 and hasMore=false', async () => {
    const emptyPath = `/${encodeURIComponent(EMPTY_GROUP_JID)}/sessions`;
    const { status, body } = await getJson(`${emptyPath}?limit=10&offset=0`);
    expect(status).toBe(200);
    expect(body).toEqual({
      sessions: [],
      total: 0,
      offset: 0,
      limit: 10,
      hasMore: false,
      nextCursor: null,
    });
  });

  test('only queries latest messages and channel mounts for the current page', async () => {
    const previewSpy = vi.spyOn(db, 'getLatestMessagePreviewPerChat');
    const mountsSpy = vi.spyOn(db, 'listChannelMountsBySessions');

    const { body } = await getJson(`${basePath}?limit=2&offset=2`);
    expect(body.sessions.map((s: any) => s.id)).toEqual(['s4', 's3']);

    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy).toHaveBeenCalledWith([
      `${GROUP_JID}#agent:s4`,
      `${GROUP_JID}#agent:s3`,
    ]);
    expect(mountsSpy).toHaveBeenCalledTimes(1);
    expect(mountsSpy).toHaveBeenCalledWith(['s4', 's3']);

    // Out-of-range page should skip batch DB queries altogether.
    previewSpy.mockClear();
    mountsSpy.mockClear();
    const emptyPage = await getJson(`${basePath}?limit=2&offset=50`);
    expect(emptyPage.body.sessions).toEqual([]);
    expect(previewSpy).not.toHaveBeenCalled();
    expect(mountsSpy).not.toHaveBeenCalled();
  });

  test('preserves guest visibility boundary (granted guest can paginate; ungranted gets 404)', async () => {
    asUser(GUEST_ID, 'guest');
    const granted = await getJson(`${basePath}?limit=2&offset=0`);
    expect(granted.status).toBe(200);
    // Guest has no pins, so order is pure activity desc: s5, s4.
    expect(granted.body.sessions.map((s: any) => s.id)).toEqual(['s5', 's4']);
    expect(granted.body).toMatchObject({
      total: 5,
      offset: 0,
      limit: 2,
      hasMore: true,
    });
    expect(granted.body.sessions[0].worktree).toBeNull();

    asUser(OTHER_GUEST_ID, 'guest');
    const denied = await getJson(`${basePath}?limit=2&offset=0`);
    expect(denied.status).toBe(404);
  });
});

describe('GET /api/groups/:jid/agents pagination', () => {
  const basePath = `/${encodeURIComponent(GROUP_JID)}/agents`;

  test('omitting limit and offset returns all conversations followed by spawns', async () => {
    const { status, body } = await getJson(basePath);
    expect(status).toBe(200);
    expect(body.agents.map((a: any) => a.id)).toEqual([
      's1',
      's5',
      's4',
      's3',
      's2',
      'sp1',
    ]);
    expect(body).toMatchObject({
      total: 6,
      offset: 0,
      limit: null,
      hasMore: false,
    });
    const spawnRow = body.agents.find((a: any) => a.id === 'sp1');
    expect(spawnRow.spawned_from_jid).toBe(`${GROUP_JID}#agent:s5`);
  });

  test('paginates across conversations and trailing spawn rows, querying only page conversations', async () => {
    const previewSpy = vi.spyOn(db, 'getLatestMessagePreviewPerChat');
    const linkedSpy = vi.spyOn(db, 'getGroupsByTargetAgents');

    // Page spanning last conversation (s2) and spawn (sp1)
    const { status, body } = await getJson(`${basePath}?limit=2&offset=4`);
    expect(status).toBe(200);
    expect(body.agents.map((a: any) => a.id)).toEqual(['s2', 'sp1']);
    expect(body).toMatchObject({
      total: 6,
      offset: 4,
      limit: 2,
      hasMore: false,
    });
    expect(body.agents[0].latest_message).toEqual({
      content: 'hello from s2',
      timestamp: isoAt(2),
    });
    expect(body.agents[1].spawned_from_jid).toBe(`${GROUP_JID}#agent:s5`);

    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy).toHaveBeenCalledWith([`${GROUP_JID}#agent:s2`]);
    expect(linkedSpy).toHaveBeenCalledTimes(1);
    expect(linkedSpy).toHaveBeenCalledWith(['s2']);

    // Page containing only spawn row skips conversation-only queries.
    previewSpy.mockClear();
    linkedSpy.mockClear();
    const spawnOnly = await getJson(`${basePath}?limit=1&offset=5`);
    expect(spawnOnly.body.agents.map((a: any) => a.id)).toEqual(['sp1']);
    expect(spawnOnly.body).toMatchObject({
      total: 6,
      offset: 5,
      limit: 1,
      hasMore: false,
    });
    expect(previewSpy).not.toHaveBeenCalled();
    expect(linkedSpy).not.toHaveBeenCalled();
  });

  test('handles invalid params identically to /sessions', async () => {
    const res = await getJson(`${basePath}?limit=999&offset=-1`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total: 6,
      offset: 0,
      limit: 200,
      hasMore: false,
    });
    expect(res.body.agents).toHaveLength(6);
  });
});

describe('pagination at scale, under activity changes, and for outsiders', () => {
  const LARGE_JID = 'web:pagination-large';
  const LARGE_FOLDER = 'pagination-large';
  const LARGE_COUNT = 450;
  const largeId = (i: number) => `L${String(i).padStart(3, '0')}`;
  const sessionsPath = `/${encodeURIComponent(LARGE_JID)}/sessions`;
  const agentsPath = `/${encodeURIComponent(LARGE_JID)}/agents`;

  beforeAll(() => {
    db.setRegisteredGroup(LARGE_JID, {
      name: 'Large Workspace',
      folder: LARGE_FOLDER,
      added_at: isoAt(0),
      executionMode: 'container',
      created_by: OWNER_ID,
      is_home: false,
    } as any);
    db.replaceGuestWorkspaceGrants(GUEST_ID, OWNER_ID, [GROUP_JID, LARGE_JID]);
    for (let i = 0; i < LARGE_COUNT; i++) {
      seedConversation(largeId(i), 100 + i, {
        chatJid: LARGE_JID,
        folder: LARGE_FOLDER,
        message: `hello from ${largeId(i)}`,
        worker: i < 250,
      });
      // More historical workers than fit in the work-item page or one session page.
      if (i >= 250) continue;
      const now = isoAt(100 + i);
      const item = workItems.insertWorkItem({
        id: `work-${i}`,
        workspaceJid: LARGE_JID,
        workspaceFolder: LARGE_FOLDER,
        channelJid: 'feishu:oc_team',
        agentId: largeId(i),
        title: `Work ${i}`,
        sourceMessageId: `input-${i}`,
        sourceRouteJid: LARGE_JID,
        now,
        mandate: {
          strength: 'explicit',
          requesterImId: null,
          requesterName: null,
          requesterListed: true,
          requesterIsOwner: true,
          matchedRules: [],
          settingsVersion: 1,
          writable: true,
        },
        delegatedBy:
          i % 2 ? { agentId: largeId(300), inputId: null } : undefined,
      });
      workItems.updateWorkItem(
        item.id,
        { status: 'ended', outcome: 'completed', endedAt: now },
        now,
      );
    }
  });

  test.each(['sessions', 'agents'] as const)(
    '%s batches only the page’s workers, including old ended ones, for the owner only',
    async (key) => {
      const path = `/${encodeURIComponent(LARGE_JID)}/${key}?view=list&limit=2`;
      const lookup = vi.spyOn(workItems, 'getWorkItemOrigins');
      await getJson(path);
      expect(lookup).not.toHaveBeenCalled();
      const oldest = `${path}&offset=${LARGE_COUNT - 2}`;
      const rows = async () => (await getJson(oldest)).body[key];
      expect(await rows()).toMatchObject([
        {
          id: largeId(1),
          source_kind: 'work_item',
          work_item_origin: 'delegated',
        },
        { id: largeId(0), source_kind: 'work_item', work_item_origin: 'team' },
      ]);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(LARGE_JID, [largeId(1), largeId(0)]);

      lookup.mockClear();
      asUser(GUEST_ID, 'guest');
      const guestRows = await rows();
      expect(guestRows).toHaveLength(2);
      for (const row of guestRows) {
        expect(row.source_kind).toBe('work_item');
        expect(row).not.toHaveProperty('work_item_origin');
      }
      expect(lookup).not.toHaveBeenCalled();

      vi.spyOn(webContext, 'isHostExecutionGroup').mockReturnValue(true);
      asUser(OWNER_ID, 'member');
      expect((await rows())[0]).not.toHaveProperty('work_item_origin');
      expect(lookup).not.toHaveBeenCalled();
      asUser(OWNER_ID, 'admin');
      expect((await rows())[0]).toHaveProperty('work_item_origin', 'delegated');
    },
  );

  async function walk(path: string, key: 'sessions' | 'agents') {
    const ids: string[] = [];
    const pages: any[] = [];
    for (let offset = 0; ; ) {
      const { status, body } = await getJson(
        `${path}?limit=999&offset=${offset}`,
      );
      expect(status).toBe(200);
      pages.push(body);
      ids.push(...body[key].map((s: any) => s.id));
      if (!body.hasMore) break;
      offset += body[key].length;
    }
    return { ids, pages };
  }

  test('walking pages at the 200 cap reproduces the legacy full list', async () => {
    for (const [path, key] of [
      [sessionsPath, 'sessions'],
      [agentsPath, 'agents'],
    ] as const) {
      const legacy = await getJson(path);
      expect(legacy.status).toBe(200);
      expect(legacy.body[key]).toHaveLength(LARGE_COUNT);
      expect(legacy.body).toMatchObject({
        total: LARGE_COUNT,
        offset: 0,
        limit: null,
        hasMore: false,
      });
      // Newest activity first.
      expect(legacy.body[key][0].id).toBe(largeId(LARGE_COUNT - 1));
      expect(legacy.body[key][0].latest_message.content).toBe(
        `hello from ${largeId(LARGE_COUNT - 1)}`,
      );

      const { ids, pages } = await walk(path, key);
      expect(ids).toEqual(legacy.body[key].map((s: any) => s.id));
      expect(
        pages.map((p) => [p.offset, p.limit, p[key].length, p.hasMore]),
      ).toEqual([
        [0, 200, 200, true],
        [200, 200, 200, true],
        [400, 200, 50, false],
      ]);
      expect(pages.every((p) => p.total === LARGE_COUNT)).toBe(true);
    }
  });

  test('activity between page requests can repeat or skip a session; dedupe plus a first-page refresh recovers the list', async () => {
    const oldest = largeId(0);
    const firstPage = await getJson(`${sessionsPath}?limit=100&offset=0`);
    const seen: string[] = firstPage.body.sessions.map((s: any) => s.id);
    expect(seen).not.toContain(oldest);

    // The oldest session becomes the most recently active one mid-walk.
    db.updateAgentContextInfo(oldest, { last_active_at: isoAt(100_000) });
    try {
      for (let offset = 100; ; offset += 100) {
        const { body } = await getJson(
          `${sessionsPath}?limit=100&offset=${offset}`,
        );
        seen.push(...body.sessions.map((s: any) => s.id));
        if (!body.hasMore) break;
      }
      // Everything shifted down by one: the last row of page one comes back,
      // and the moved session is on a page the client already fetched.
      expect(seen.filter((id) => id === largeId(350))).toHaveLength(2);
      expect(seen).not.toContain(oldest);
      expect(new Set(seen).size).toBe(LARGE_COUNT - 1);

      // What docs/API.md tells clients to do: key rows by id and refresh the
      // first page when a session changes.
      const refreshed = await getJson(`${sessionsPath}?limit=100&offset=0`);
      expect(refreshed.body.sessions[0].id).toBe(oldest);
      const merged = new Set([
        ...refreshed.body.sessions.map((s: any) => s.id),
        ...seen,
      ]);
      expect(merged.size).toBe(LARGE_COUNT);
    } finally {
      db.updateAgentContextInfo(oldest, { last_active_at: isoAt(100) });
    }
  });

  test('unpinning between page requests skips a row; walking again from the first page recovers it', async () => {
    const path = `/${encodeURIComponent(GROUP_JID)}/sessions`;
    const ids = async (offset: number) =>
      (await getJson(`${path}?limit=2&offset=${offset}`)).body.sessions.map(
        (s: any) => s.id,
      );
    const seen = await ids(0);
    expect(seen).toEqual(['s1', 's5']);
    db.unpinSession(OWNER_ID, 's1');
    try {
      seen.push(...(await ids(2)), ...(await ids(4)));
      // s1 drops to the end: every later row moves up and s4 is never served.
      expect(seen).toEqual(['s1', 's5', 's3', 's2', 's1']);
      expect([...(await ids(0)), ...(await ids(2)), ...(await ids(4))]).toEqual(
        ['s5', 's4', 's3', 's2', 's1'],
      );
    } finally {
      db.pinSession(OWNER_ID, 's1');
    }
  });

  test('a member or admin who does not own the workspace gets no rows, paged or not', async () => {
    for (const role of ['member', 'admin'] as const) {
      asUser('mallory', role);
      for (const path of [sessionsPath, agentsPath]) {
        for (const query of ['', '?limit=10&offset=0']) {
          const { status, body } = await getJson(`${path}${query}`);
          expect(status).toBe(403);
          expect(body).toEqual({ error: 'Forbidden' });
        }
      }
    }
  });
});
