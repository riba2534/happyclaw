/**
 * Client-facing reads for the iOS app:
 *   - GET /api/inbox/pending-questions (one SQL read across sessions, guest scoping)
 *   - keyset/offset paging of GET /api/groups/:jid/agents and /sessions
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { Hono } from 'hono';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const SHARED_TMP =
  process.env.HAPPYCLAW_TEST_DATA_DIR ??
  (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-inbox-paging-'));
    process.env.HAPPYCLAW_TEST_DATA_DIR = d;
    return d;
  })();

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const dataDir = process.env.HAPPYCLAW_TEST_DATA_DIR!;
  return {
    ...real,
    DATA_DIR: dataDir,
    GROUPS_DIR: path.join(dataDir, 'groups'),
    STORE_DIR: path.join(dataDir, 'db'),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: vi.fn() },
}));

vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: process.env.HAPPYCLAW_TEST_USER_ID ?? 'alice',
      username: process.env.HAPPYCLAW_TEST_USER_ID ?? 'alice',
      role: process.env.HAPPYCLAW_TEST_USER_ROLE ?? 'member',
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
const agentRoutes = (await import('../src/routes/agents.js')).default;
const groupRoutes = (await import('../src/routes/groups.js')).default;
const inboxRoutes = (await import('../src/routes/inbox.js')).default;

const app = new Hono();
app.route('/api/inbox', inboxRoutes);
app.route('/api/groups', groupRoutes);
app.route('/api/groups', agentRoutes);

const OWNER = 'alice';
const OTHER = 'bob';
const GUEST = 'gina';
const WS = 'web:inbox-ws';
const FOLDER = 'inbox-ws';

function asUser(id: string, role: 'member' | 'admin' | 'guest' = 'member') {
  process.env.HAPPYCLAW_TEST_USER_ID = id;
  process.env.HAPPYCLAW_TEST_USER_ROLE = role;
}

function createSession(id: string, lastActiveAt: string): void {
  db.createAgent({
    id,
    group_folder: FOLDER,
    chat_jid: WS,
    name: id,
    prompt: `prompt ${id}`,
    status: 'idle',
    kind: 'conversation',
    created_by: OWNER,
    created_at: '2026-01-01T00:00:00.000Z',
    completed_at: null,
    result_summary: `summary ${id}`,
    last_im_jid: null,
    spawned_from_jid: null,
    last_active_at: lastActiveAt,
  } as any);
  db.ensureChatExists(`${WS}#agent:${id}`);
}

let msgCounter = 0;
function userMessage(chatJid: string, deliveryStatus?: string): void {
  msgCounter += 1;
  db.storeMessageDirect(
    `u-${msgCounter}`,
    chatJid,
    OWNER,
    'Alice',
    `hello ${msgCounter}`,
    new Date(Date.UTC(2026, 0, 2, 0, 0, msgCounter)).toISOString(),
    false,
    deliveryStatus ? { meta: { deliveryStatus: deliveryStatus as any } } : {},
  );
}

function botQuestion(chatJid: string, turnId: string, question: string): void {
  msgCounter += 1;
  db.storeMessageDirect(
    `b-${msgCounter}`,
    chatJid,
    'happyclaw-agent',
    'HappyClaw',
    'Which one?',
    new Date(Date.UTC(2026, 0, 2, 0, 0, msgCounter)).toISOString(),
    true,
    { meta: { turnId } },
  );
  db.upsertTurnTrace({
    chatJid,
    turnId,
    thinking: '',
    traceJson: '[]',
    stepsJson: JSON.stringify([
      {
        id: 's1',
        kind: 'tool',
        at: 1767312000000,
        status: 'done',
        toolName: 'Read',
      },
      {
        id: 's2',
        kind: 'tool',
        at: 1767312005000,
        status: 'done',
        toolName: 'AskUserQuestion',
        toolUseId: `tool-${turnId}`,
        questions: [
          {
            question,
            multiSelect: false,
            options: ['A', 'B'],
            descriptions: ['first', ''],
          },
        ],
      },
    ]),
  });
}

beforeAll(() => {
  fs.mkdirSync(path.join(SHARED_TMP, 'db'), { recursive: true });
  fs.mkdirSync(path.join(SHARED_TMP, 'groups'), { recursive: true });
  db.initDatabase();
  const now = new Date().toISOString();
  for (const [id, role, owner] of [
    [OWNER, 'member', null],
    [OTHER, 'member', null],
    [GUEST, 'guest', OWNER],
  ] as const) {
    db.createUser({
      id,
      username: id,
      password_hash: 'x',
      display_name: id,
      role,
      status: 'active',
      created_at: now,
      updated_at: now,
      guest_owner_id: owner,
    });
  }
  db.setRegisteredGroup(WS, {
    name: 'Inbox WS',
    folder: FOLDER,
    added_at: now,
    executionMode: 'container',
    created_by: OWNER,
    is_home: false,
  } as any);
  // s1..s5 by descending activity: s5 newest.
  for (let i = 1; i <= 5; i += 1) {
    createSession(`s${i}`, `2026-01-0${i}T00:00:00.000Z`);
  }
  db.pinSession(OWNER, 's2');
});

beforeEach(() => asUser(OWNER));

describe('GET /api/inbox/pending-questions', () => {
  test('lists the unanswered question and drops answered or hidden-only ones', async () => {
    const s1 = `${WS}#agent:s1`;
    const s3 = `${WS}#agent:s3`;
    const s4 = `${WS}#agent:s4`;
    // s1: user, then bot asks → pending.
    userMessage(s1);
    botQuestion(s1, 'turn-1', 'Pick s1?');
    // s3: bot asks, user answered → not pending.
    botQuestion(s3, 'turn-3', 'Pick s3?');
    userMessage(s3);
    // s4: bot asks, then a still-queued user input (hidden) → still pending.
    botQuestion(s4, 'turn-4', 'Pick s4?');
    userMessage(s4, 'queued');

    const res = await app.request('/api/inbox/pending-questions');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { questions: any[] };
    const byChat = new Map(body.questions.map((q) => [q.chatJid, q]));
    expect([...byChat.keys()].sort()).toEqual([s1, s4].sort());
    expect(byChat.get(s1)).toEqual({
      chatJid: s1,
      workspaceJid: WS,
      sessionId: 's1',
      turnId: 'turn-1',
      toolUseId: 'tool-turn-1',
      questions: [
        {
          question: 'Pick s1?',
          multiSelect: false,
          options: [
            { label: 'A', description: 'first' },
            { label: 'B', description: null },
          ],
        },
      ],
      askedAt: new Date(1767312005000).toISOString(),
    });
  });

  test('another member sees nothing; a granted guest sees the workspace', async () => {
    asUser(OTHER);
    let body = (await (
      await app.request('/api/inbox/pending-questions')
    ).json()) as { questions: any[] };
    expect(body.questions).toEqual([]);

    asUser(GUEST, 'guest');
    body = (await (
      await app.request('/api/inbox/pending-questions')
    ).json()) as {
      questions: any[];
    };
    expect(body.questions).toEqual([]);

    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [WS]);
    body = (await (
      await app.request('/api/inbox/pending-questions')
    ).json()) as {
      questions: any[];
    };
    expect(body.questions.map((q) => q.sessionId).sort()).toEqual(['s1', 's4']);
    db.replaceGuestWorkspaceGrants(GUEST, OWNER, []);
  });
});

describe('GET /api/groups?include_sessions=1', () => {
  test('is only added on request and lists the pinned session first', async () => {
    const plain = (await (await app.request('/api/groups')).json()) as Record<
      string,
      unknown
    >;
    expect(plain).not.toHaveProperty('sessions_by_group');
    expect(plain).not.toHaveProperty('sessions_page_by_group');

    const all = (await (
      await app.request('/api/groups?include_sessions=1')
    ).json()) as any;
    expect(all.groups[WS]).toBeDefined();
    expect(all.sessions_by_group[WS].map((s: any) => s.id)).toEqual([
      's2',
      's5',
      's4',
      's3',
      's1',
    ]);
    expect(all.sessions_by_group[WS][0].pinned_at).toBeTruthy();
    expect(all).not.toHaveProperty('sessions_page_by_group');

    const paged = (await (
      await app.request('/api/groups?include_sessions=1&sessions_limit=2')
    ).json()) as any;
    expect(paged.sessions_by_group[WS].map((s: any) => s.id)).toEqual([
      's2',
      's5',
    ]);
    expect(paged.sessions_page_by_group[WS]).toEqual({
      total: 5,
      limit: 2,
      hasMore: true,
    });
  });
});
