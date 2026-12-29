/**
 * WebSocket resume on real `/ws` connections. A client asks for it with
 * `resume=1`: it is answered with one ws_resume_ack after any replayed frames,
 * its frames are numbered, and a replay goes through today's permissions. A
 * client that does not ask gets the connection it always had, and nothing is
 * kept for it.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { WebSocket } from 'ws';

vi.hoisted(() => {
  process.env.WEB_SESSION_SECRET = 'ws-resume-ack-test-secret';
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-ws-resume-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const readImages = vi.hoisted(() => vi.fn());
vi.mock('../src/attachment-store.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../src/attachment-store.js')>();
  readImages.mockImplementation(real.inlineStoredImages);
  return { ...real, inlineStoredImages: readImages };
});

const web = await import('../src/web.js');
const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const { SESSION_COOKIE_NAME_PLAIN } = await import('../src/config.js');
const { invalidateUserSessions, wsClients } =
  await import('../src/web-context.js');
const { wsResumeBuffer } = await import('../src/ws-resume-buffer.js');
const { executeSessionReset } = await import('../src/commands.js');

const OWNER = 'resume-owner';
const NEXT_OWNER = 'resume-next-owner';
const GUEST = 'resume-guest';
const ADMIN = 'resume-admin';
const TURNED_GUEST = 'resume-turned-guest';
const WS = 'web:resume-ws';
const OTHER_WS = 'web:resume-other';
const HOST_WS = 'web:resume-host';

function mintCookie(userId: string): string {
  const token = auth.generateSessionToken();
  const now = new Date().toISOString();
  db.createUserSession({
    id: token,
    user_id: userId,
    ip_address: null,
    user_agent: null,
    created_at: now,
    expires_at: auth.sessionExpiresAt(),
    last_active_at: now,
  });
  return `${SESSION_COOKIE_NAME_PLAIN}=${auth.signSessionToken(token)}`;
}

function workspace(jid: string, owner: string, executionMode = 'container') {
  db.setRegisteredGroup(jid, {
    name: jid,
    folder: jid.slice(4),
    added_at: '2026-12-01T00:00:00.000Z',
    executionMode,
    created_by: owner,
    is_home: false,
  } as Parameters<typeof db.setRegisteredGroup>[1]);
}

let server: http.Server;
let wss: ReturnType<typeof web.attachWebSocketForTest>;
let port = 0;
let heartbeat: () => void;
const cookies: Record<string, string> = {};
const sockets = new Set<WebSocket>();

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
  const now = new Date().toISOString();
  for (const [id, role] of [
    [OWNER, 'admin'],
    [NEXT_OWNER, 'admin'],
    [ADMIN, 'admin'],
    [GUEST, 'guest'],
    [TURNED_GUEST, 'guest'],
  ] as const) {
    db.createUser({
      id,
      username: id.replaceAll('-', '_'),
      password_hash: 'x',
      display_name: id,
      role,
      status: 'active',
      created_at: now,
      updated_at: now,
      guest_owner_id:
        role !== 'guest' ? null : id === GUEST ? OWNER : NEXT_OWNER,
    });
    cookies[id] = mintCookie(id);
  }

  server = http.createServer();
  const intervals = vi.spyOn(globalThis, 'setInterval');
  wss = web.attachWebSocketForTest(server);
  heartbeat = intervals.mock.calls[0][0] as () => void;
  intervals.mockRestore();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

beforeEach(() => {
  workspace(WS, OWNER);
  workspace(OTHER_WS, OWNER);
  workspace(HOST_WS, ADMIN, 'host');
  db.replaceGuestWorkspaceGrants(GUEST, OWNER, [WS, OTHER_WS]);
});

// The client's close can precede the server's close handler. Sweeping while
// the server still sees a connected user extends the stream into the next test.
async function disconnected() {
  await vi.waitFor(
    () => {
      expect(sockets.size).toBe(0);
      expect(wss.clients.size).toBe(0);
      expect(wsClients.size).toBe(0);
    },
    { interval: 1 },
  );
}

afterEach(async () => {
  // Also cover failed assertions, pending upgrades and partially opened pairs.
  for (const ws of sockets) ws.terminate();
  for (const ws of wss.clients) ws.terminate();
  await disconnected();
  // Some tests advance the sweep clock by hours.
  web.sweepWsResumeBuffer(Infinity);
});

afterAll(async () => {
  wss.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Client {
  frames: any[];
  extensions: string;
  /** Resolves with the frames once everything sent so far has arrived. */
  settled: () => Promise<any[]>;
  close: () => Promise<void>;
}

function connect(userId: string, query = ''): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, {
      headers: { cookie: cookies[userId] },
    });
    sockets.add(ws);
    const closed = new Promise<void>((done) => {
      ws.once('close', () => {
        sockets.delete(ws);
        done();
      });
    });
    const frames: any[] = [];
    let extensions = '';
    ws.once('upgrade', (res) => {
      extensions = String(res.headers['sec-websocket-extensions'] ?? '');
    });
    ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`upgrade rejected ${res.statusCode}`));
      ws.terminate();
    });
    ws.once('error', reject);
    ws.once('open', () =>
      resolve({
        frames,
        extensions,
        settled: async () => {
          // Frames arrive in order, so a protocol pong follows them all.
          await new Promise<void>((done, fail) => {
            const onClose = () => fail(new Error('socket closed before pong'));
            if (ws.readyState !== WebSocket.OPEN) return onClose();
            ws.once('close', onClose);
            ws.once('pong', () => {
              ws.off('close', onClose);
              done();
            });
            ws.ping();
          });
          return frames;
        },
        close: async () => {
          ws.close();
          await closed;
          if (sockets.size === 0) await disconnected();
        },
      }),
    );
  });
}

/** Connect asking to resume; what was replayed, and the one ack after it. */
async function resume(
  userId: string,
  cursor?: { afterSeq: number | string; streamId?: string },
): Promise<{ replayed: any[]; ack: any; client: Client }> {
  const client = await connect(
    userId,
    `?${new URLSearchParams({
      resume: '1',
      ...(cursor
        ? {
            afterSeq: String(cursor.afterSeq),
            ...(cursor.streamId ? { streamId: cursor.streamId } : {}),
          }
        : {}),
    })}`,
  );
  try {
    const frames = await client.settled();
    const acks = frames.filter((f) => f.type === 'ws_resume_ack');
    expect(acks).toHaveLength(1);
    expect(frames.at(-1)).toBe(acks[0]);
    return {
      replayed: frames.slice(0, -1),
      ack: acks[0],
      client,
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}

/** Start `userId`'s stream and leave, as a phone that lost its socket. */
async function startStream(userId: string): Promise<string> {
  const { ack, client } = await resume(userId);
  await client.close();
  return ack.streamId;
}

const status = (userId: string, n: number) =>
  web.broadcastWhatsAppStatus(userId, 'account-a', {
    status: 'connecting',
    error: `n${n}`,
  });

let messageCount = 0;
const message = (jid: string, content: string) => {
  messageCount += 1;
  web.broadcastNewMessage(`${jid}#agent:s1`, {
    id: `m-${messageCount}`,
    chat_jid: `${jid}#agent:s1`,
    sender: 'happyclaw-agent',
    sender_name: 'HappyClaw',
    content,
    timestamp: new Date().toISOString(),
    is_from_me: true,
    token_usage: '{"costUSD":1}',
  });
};
const contents = (frames: any[]) =>
  frames.filter((f) => f.type === 'new_message').map((f) => f.message.content);

describe('a client that does not ask to resume', () => {
  test('gets the same bytes as before: no ack, no seq, no compression', async () => {
    const plain = await connect(OWNER);
    const resumable = await resume(OWNER);
    message(WS, 'x'.repeat(2000));
    const frames = await plain.settled();
    await resumable.client.settled();
    await Promise.all([plain.close(), resumable.client.close()]);

    expect(plain.extensions).toBe('');
    expect(frames.map((f) => f.type)).toEqual(['new_message']);
    expect(frames[0]).not.toHaveProperty('seq');
    // The other socket of the same user, which asked, got it numbered.
    const { seq, ...payload } = resumable.client.frames.at(-1);
    expect(seq).toBe(1);
    expect(payload).toEqual(frames[0]);
  });

  test('has nothing kept for it, connected or not', async () => {
    const plain = await connect(OWNER);
    for (let n = 0; n < 5; n += 1) status(OWNER, n);
    await plain.close();
    status(OWNER, 5);
    // A stream started now has numbered nothing yet.
    const { ack, client } = await resume(OWNER);
    await client.close();
    expect(ack).toMatchObject({ latestSeq: 0, replayed: 0, gap: false });
  });
});

describe('ws_resume_ack', () => {
  test('answers a first connection with the position to continue from', async () => {
    const { ack, replayed, client } = await resume(OWNER);
    await client.close();
    expect(replayed).toEqual([]);
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: expect.any(String),
      afterSeq: 0,
      latestSeq: 0,
      replayed: 0,
      gap: false,
    });
  });

  test('follows the frames missed since the cursor', async () => {
    const streamId = await startStream(OWNER);
    for (let n = 1; n <= 3; n += 1) status(OWNER, n);
    const { replayed, ack, client } = await resume(OWNER, {
      afterSeq: 1,
      streamId,
    });
    expect(replayed.map((f) => [f.seq, f.error])).toEqual([
      [2, 'n2'],
      [3, 'n3'],
    ]);
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId,
      afterSeq: 1,
      latestSeq: 3,
      replayed: 2,
      gap: false,
    });
    // Live frames go on in the same count.
    status(OWNER, 4);
    expect((await client.settled()).at(-1)).toMatchObject({
      seq: 4,
      error: 'n4',
    });
    await client.close();
  });

  test('a cursor alone asks to resume too; one that cannot be trusted is a gap', async () => {
    const streamId = await startStream(OWNER);
    status(OWNER, 1);
    for (const cursor of [
      { afterSeq: 0 },
      { afterSeq: 0, streamId: 'from-before-the-restart' },
      { afterSeq: 50, streamId },
      { afterSeq: 'abc', streamId },
    ]) {
      const { ack, client } = await resume(OWNER, cursor);
      await client.close();
      expect(ack).toMatchObject({ streamId, latestSeq: 1, gap: true });
    }
    const bare = await connect(OWNER, `?afterSeq=0&streamId=${streamId}`);
    const frames = await bare.settled();
    await bare.close();
    expect(frames.map((f) => f.type)).toEqual([
      'whatsapp_status',
      'ws_resume_ack',
    ]);
    expect(frames[1].gap).toBe(false);
  });

  test('two sockets of one user get one frame under one seq', async () => {
    const a = (await resume(OWNER)).client;
    const b = (await resume(OWNER)).client;
    status(OWNER, 1);
    const last = [(await a.settled()).at(-1), (await b.settled()).at(-1)];
    await Promise.all([a.close(), b.close()]);
    expect(last[0]).toMatchObject({ type: 'whatsapp_status', seq: 1 });
    expect(last[1]).toEqual(last[0]);
  });

  test('negotiates compression without context takeover', async () => {
    const { client } = await resume(OWNER);
    await client.close();
    expect(client.extensions).toContain('permessage-deflate');
    expect(client.extensions).toContain('server_no_context_takeover');
    expect(client.extensions).toContain('client_no_context_takeover');
  });

  test('the stream outlives a short absence, not a long one', async () => {
    const streamId = await startStream(OWNER);
    web.sweepWsResumeBuffer(Date.now() + 60_000);
    const back = await resume(OWNER, { afterSeq: 0, streamId });
    expect(back.ack).toMatchObject({ streamId, gap: false });
    // Connected all the time: it stays however long that is.
    web.sweepWsResumeBuffer(Date.now() + 60 * 60_000);
    await back.client.close();
    const again = await resume(OWNER, { afterSeq: 0, streamId });
    expect(again.ack.streamId).toBe(streamId);
    await again.client.close();
    web.sweepWsResumeBuffer(Date.now() + 3 * 60 * 60_000);
    const late = await resume(OWNER, { afterSeq: 0, streamId });
    await late.client.close();
    expect(late.ack.gap).toBe(true);
    expect(late.ack.streamId).not.toBe(streamId);
  });
});

describe('stream snapshots on connection', () => {
  const lane = `${WS}#agent:s1`;
  const start = () => web.broadcastRunStarted(lane, 'active', Date.now());
  const delta = (text: string) =>
    web.broadcastStreamEvent(
      WS,
      { eventType: 'text_delta', queryRunId: 'active', text },
      's1',
    );
  const snapshot = (partialText: string) => ({
    type: 'stream_snapshot',
    chatJid: lane,
    runId: 'active',
    snapshot: { partialText },
  });

  // Keep the full wire order, including unnumbered snapshots.
  async function handshake(userId: string, query: string) {
    const client = await connect(userId, query);
    try {
      return await client.settled();
    } finally {
      await client.close();
    }
  }

  afterEach(() => {
    web.broadcastRunFinished(lane, 'active', 'completed', Date.now());
  });

  test('plain and cursorless connections restore the run', async () => {
    await startStream(OWNER);
    start();
    delta('before');
    const plain = await handshake(OWNER, '');
    expect(plain).toMatchObject([snapshot('before')]);
    expect(plain[0]).not.toHaveProperty('seq');
    expect(await handshake(OWNER, '?resume=1')).toMatchObject([
      snapshot('before'),
      { type: 'ws_resume_ack', gap: false, replayed: 0, latestSeq: 2 },
    ]);
  });

  test('a second device gets its snapshot before the ack', async () => {
    const streamId = await startStream(OWNER);
    start();
    delta('before');

    // Device B drops after reading just the first application frame. It
    // cannot have learned a cursor yet, so its retry is still cursorless.
    const first = await new Promise<unknown>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?resume=1`, {
        headers: { cookie: cookies[OWNER] },
      });
      sockets.add(ws);
      ws.once('close', () => sockets.delete(ws));
      ws.once('error', reject);
      ws.once('message', (data) => {
        ws.terminate();
        resolve(JSON.parse(data.toString()));
      });
    });
    await disconnected();
    expect(first).toMatchObject(snapshot('before'));
    const retry = await handshake(OWNER, '?resume=1');
    expect(retry).toMatchObject([
      snapshot('before'),
      {
        type: 'ws_resume_ack',
        streamId,
        latestSeq: 2,
        replayed: 0,
        gap: false,
      },
    ]);

    // After receiving the ack, B already has the baseline and needs only
    // the next delta on reconnect.
    const ack = retry.at(-1);
    delta('after');
    const query = `?afterSeq=${ack.latestSeq}&streamId=${ack.streamId}`;
    expect(await handshake(OWNER, query)).toMatchObject([
      { type: 'stream_event', seq: 3, event: { text: 'after' } },
      { type: 'ws_resume_ack', latestSeq: 3, replayed: 1, gap: false },
    ]);
  });

  test('replays only the missing delta of an ongoing run', async () => {
    const { ack, client } = await resume(OWNER);
    start();
    delta('before');
    const last = (await client.settled()).at(-1);
    await client.close();
    expect(last).toMatchObject({ type: 'stream_event', seq: 2 });
    delta('after');
    expect(web.buildStreamSnapshot(lane)?.snapshot.partialText).toBe(
      'beforeafter',
    );
    const query = `?resume=1&streamId=${ack.streamId}`;
    const frames = await handshake(OWNER, `${query}&afterSeq=${last.seq}`);
    expect(frames).toMatchObject([
      { type: 'stream_event', seq: 3, event: { text: 'after' } },
      { type: 'ws_resume_ack', gap: false, replayed: 1 },
    ]);
    expect(await handshake(OWNER, `${query}&afterSeq=3`)).toMatchObject([
      { type: 'ws_resume_ack', gap: false, replayed: 0 },
    ]);
  });

  test('replays a run started offline from seq zero', async () => {
    const streamId = await startStream(OWNER);
    start();
    delta('one');
    web.broadcastStreamEvent(
      WS,
      {
        eventType: 'commentary',
        queryRunId: 'active',
        progress: true,
        text: 'p',
      },
      's1',
    );
    delta('two');
    expect(web.buildStreamSnapshot(lane)?.snapshot.partialText).toBe('onetwo');
    const frames = await handshake(OWNER, `?afterSeq=0&streamId=${streamId}`);
    expect(frames).toMatchObject([
      { type: 'run_started', seq: 1, chatJid: lane, runId: 'active' },
      { type: 'stream_event', seq: 2, agentId: 's1', event: { text: 'one' } },
      {
        type: 'stream_event',
        seq: 3,
        event: { eventType: 'commentary', progress: true, text: 'p' },
      },
      { type: 'stream_event', seq: 4, agentId: 's1', event: { text: 'two' } },
      { type: 'ws_resume_ack', gap: false, replayed: 4 },
    ]);
  });

  test.each(['wrong stream', 'oversized frame', 'forgotten frame'])(
    'restores the snapshot after a gap from a %s',
    async (cause) => {
      const streamId = await startStream(OWNER);
      start();
      const text = cause === 'oversized frame' ? 'x'.repeat(128 * 1024) : 'one';
      delta(text);
      if (cause === 'forgotten frame') wsResumeBuffer.forget(WS);
      delta('two');
      const id = cause === 'wrong stream' ? 'other' : streamId;
      const frames = await handshake(OWNER, `?afterSeq=0&streamId=${id}`);
      expect(frames.slice(-2)).toMatchObject([
        snapshot(text + 'two'),
        { type: 'ws_resume_ack', gap: true },
      ]);
    },
  );

  test('keeps the snapshot when the user stream began mid-run', async () => {
    start();
    delta('early');
    const initial = await handshake(OWNER, '?resume=1');
    expect(initial).toMatchObject([
      snapshot('early'),
      { type: 'ws_resume_ack', gap: false, latestSeq: 0, replayed: 0 },
    ]);
    const ack = initial.at(-1);
    delta('late');
    const query = `?afterSeq=0&streamId=${ack.streamId}`;
    const frames = await handshake(OWNER, query);
    expect(frames).toMatchObject([
      { type: 'stream_event', seq: 1, event: { text: 'late' } },
      snapshot('earlylate'),
      { type: 'ws_resume_ack', gap: false, latestSeq: 1, replayed: 1 },
    ]);
  });

  test('a new stream cannot inherit expired coverage', async () => {
    const old = await startStream(OWNER);
    start();
    delta('early');
    web.sweepWsResumeBuffer(Date.now() + 60 * 60_000);
    const expired = await handshake(OWNER, `?afterSeq=0&streamId=${old}`);
    const ack = expired.at(-1);
    expect(ack.gap).toBe(true);
    expect(ack.streamId).not.toBe(old);
    const query = `?afterSeq=0&streamId=${ack.streamId}`;
    expect(await handshake(OWNER, query)).toMatchObject([
      snapshot('early'),
      { type: 'ws_resume_ack', gap: false, replayed: 0 },
    ]);
  });

  test('restores a run after replay was denied to a guest', async () => {
    const streamId = await startStream(GUEST);
    start();
    delta('before');
    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [OTHER_WS]);
    const denied = await handshake(GUEST, `?afterSeq=0&streamId=${streamId}`);
    expect(denied).toMatchObject([
      { type: 'ws_resume_ack', streamId, gap: true, latestSeq: 2, replayed: 0 },
    ]);

    // No event occurs while access is absent or after it returns.
    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [WS, OTHER_WS]);
    const query = `?afterSeq=${denied[0].latestSeq}&streamId=${streamId}`;
    expect(await handshake(GUEST, query)).toMatchObject([
      snapshot('before'),
      {
        type: 'ws_resume_ack',
        streamId,
        latestSeq: 2,
        replayed: 0,
        gap: false,
      },
    ]);
  });

  test('a temporary grant loss affects only the guest', async () => {
    const guest = await startStream(GUEST);
    const owner = await startStream(OWNER);
    start();
    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [OTHER_WS]);
    delta('missed');
    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [WS, OTHER_WS]);
    delta('back');
    const guestFrames = await handshake(GUEST, `?afterSeq=0&streamId=${guest}`);
    expect(guestFrames).toMatchObject([
      { type: 'run_started', seq: 1 },
      { type: 'stream_event', seq: 2, event: { text: 'back' } },
      snapshot('missedback'),
      { type: 'ws_resume_ack', gap: false, replayed: 2 },
    ]);
    const frames = await handshake(OWNER, `?afterSeq=0&streamId=${owner}`);
    expect(frames).toMatchObject([
      { type: 'run_started', seq: 1 },
      { type: 'stream_event', seq: 2, event: { text: 'missed' } },
      { type: 'stream_event', seq: 3, event: { text: 'back' } },
      { type: 'ws_resume_ack', gap: false, replayed: 3 },
    ]);
  });
});

test('the heartbeat releases what nobody came back for', async () => {
  const streamId = await startStream(OWNER);
  status(OWNER, 1);
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 });
  try {
    heartbeat();
  } finally {
    vi.useRealTimers();
  }
  const { ack, client } = await resume(OWNER, { afterSeq: 1, streamId });
  await client.close();
  expect(ack.streamId).not.toBe(streamId);
  expect(ack).toMatchObject({ latestSeq: 0, gap: true });
});

describe('while the only client is away', () => {
  const LANE = `${WS}#agent:s1`;
  const nobodyConnected = () =>
    vi.waitFor(() => expect(wsClients.size).toBe(0));

  test('a queue change is replayed; without a stream the queue is not even read', async () => {
    db.ensureChatExists(LANE);
    db.storeMessageDirect(
      'queued-away',
      LANE,
      OWNER,
      'owner',
      'later',
      new Date().toISOString(),
      false,
      { meta: { deliveryStatus: 'queued' } },
    );
    await nobodyConnected();
    readImages.mockClear();
    web.broadcastFollowUpUpdate(LANE);
    expect(readImages).not.toHaveBeenCalled();

    const streamId = await startStream(OWNER);
    await nobodyConnected();
    web.broadcastFollowUpUpdate(LANE);
    expect(readImages).toHaveBeenCalled();
    db.releaseQueuedFollowUp(LANE, 'queued-away');
    web.broadcastFollowUpUpdate(LANE);
    const { replayed, ack, client } = await resume(OWNER, {
      afterSeq: 0,
      streamId,
    });
    await client.close();
    expect(
      replayed.map((f) => [f.type, f.items.map((item: any) => item.id)]),
    ).toEqual([
      ['follow_up_update', ['queued-away']],
      ['follow_up_update', []],
    ]);
    expect(ack).toMatchObject({ latestSeq: 2, replayed: 2, gap: false });
  });

  test('every kind of broadcast is numbered', async () => {
    db.createAgent({
      id: 'away',
      group_folder: 'resume-ws',
      chat_jid: WS,
      name: 'away',
      prompt: '',
      status: 'idle',
      kind: 'conversation',
      created_by: OWNER,
      created_at: '2026-12-01T00:00:00.000Z',
    } as Parameters<typeof db.createAgent>[0]);
    const send: Record<string, () => unknown> = {
      broadcastToWebClients: () => web.broadcastToWebClients(WS, 'text'),
      broadcastNewMessage: () => message(WS, 'text'),
      broadcastMessageDeleted: () => web.broadcastMessageDeleted(LANE, 'm'),
      broadcastMessageTrace: () => web.broadcastMessageTrace(LANE, 'm', 't'),
      broadcastFollowUpUpdate: () => web.broadcastFollowUpUpdate(LANE),
      broadcastUsageLimitWait: () => web.broadcastUsageLimitWait(LANE, null),
      broadcastTyping: () => web.broadcastTyping(WS, true),
      broadcastGroupCreated: () =>
        web.broadcastGroupCreated(WS, 'resume-ws', 'Resume', OWNER),
      broadcastBillingUpdate: () =>
        web.broadcastBillingUpdate(OWNER, { allowed: true } as any),
      broadcastAutomationEvent: () =>
        web.broadcastAutomationEvent({
          type: 'automation_changed',
          ownerId: OWNER,
          workspaceJid: WS,
          automationId: 'a1',
        } as any),
      broadcastBackgroundTasksUpdate: () =>
        web.broadcastBackgroundTasksUpdate(WS, 'away'),
      broadcastWorkItemEvent: () =>
        web.broadcastWorkItemEvent({
          type: 'work_item_updated',
          workspaceJid: WS,
          item: { id: 'w1' },
        } as any),
      broadcastWhatsAppStatus: () => status(OWNER, 1),
      broadcastChannelAccountStatus: () =>
        web.broadcastChannelAccountStatus(OWNER, 'account-a', {
          transportStatus: 'connected',
        } as any),
      broadcastAgentStatus: () =>
        web.broadcastAgentStatus(WS, 's1', 'running', 's1', ''),
      broadcastAgentRemoved: () => web.broadcastAgentRemoved(WS, 's9', 's9'),
      broadcastTitleGenerating: () =>
        web.broadcastTitleGenerating(WS, 'away', true),
      broadcastRunnerState: () => web.broadcastRunnerState(LANE, 'running'),
      broadcastRunStarted: () => web.broadcastRunStarted(LANE, 'run', 1),
      broadcastStreamEvent: () =>
        web.broadcastStreamEvent(
          WS,
          { eventType: 'text_delta', text: 'x', queryRunId: 'run' } as any,
          's1',
        ),
      broadcastContextUsage: () =>
        web.broadcastContextUsage('resume-ws', 's1', { tokens: 1 } as any),
      broadcastRunFinished: () =>
        web.broadcastRunFinished(LANE, 'run', 'completed' as any, 2),
      broadcastDockerPullLog: () => web.broadcastDockerPullLog('layer'),
      broadcastDockerPullComplete: () => web.broadcastDockerPullComplete(true),
    };
    // A new broadcast function belongs in the list above.
    expect(Object.keys(send).sort()).toEqual(
      Object.keys(web)
        .filter((name) => name.startsWith('broadcast'))
        .sort(),
    );

    const streamId = await startStream(OWNER);
    await nobodyConnected();
    const numbered: Record<string, number> = {};
    let latest = 0;
    for (const [name, broadcast] of Object.entries(send)) {
      await broadcast();
      const { ack } = wsResumeBuffer.resume(
        OWNER,
        { afterSeq: null, streamId },
        () => true,
      );
      numbered[name] = ack.latestSeq - latest;
      latest = ack.latestSeq;
    }
    expect(numbered).toEqual(
      Object.fromEntries(Object.keys(send).map((name) => [name, 1])),
    );
  });
});

describe('what was taken down is not replayed', () => {
  const LANE = `${WS}#agent:s1`;
  const store = (id: string, chatJid: string, deliveryStatus?: string) => {
    db.ensureChatExists(chatJid);
    db.storeMessageDirect(
      id,
      chatJid,
      OWNER,
      'owner',
      'stored',
      new Date().toISOString(),
      false,
      deliveryStatus ? { meta: { deliveryStatus: deliveryStatus as any } } : {},
    );
  };
  const reset = (mode: 'clear' | 'fresh') =>
    executeSessionReset(
      WS,
      'resume-ws',
      {
        queue: { stopGroup: async () => {} },
        broadcast: web.broadcastNewMessage,
        setLastAgentTimestamp: () => {},
      },
      's1',
      { mode },
    );

  test.each<[string, () => unknown]>([
    ['a deleted message', () => db.deleteMessage(LANE, 'taken-down')],
    [
      'a recalled input',
      () => db.cancelPendingInboundMessage(LANE, 'taken-down'),
    ],
    ['a recalled queued input', () => db.cancelQueuedFollowUp(LANE, 'queued')],
    [
      'inputs cancelled by /break',
      () => db.cancelQueuedFollowUpsAtCutoff(LANE),
    ],
    ['a deleted session', () => db.deleteMessagesForChatJid(LANE)],
    ['a deleted history', () => db.deleteChatHistory(LANE)],
    ['a session after /clear', () => reset('clear')],
    ['a session after /fresh', () => reset('fresh')],
    [
      'a rebuilt workspace',
      () => {
        db.createAgent({
          id: 's1',
          group_folder: 'resume-ws',
          chat_jid: WS,
          name: 's1',
          prompt: '',
          status: 'idle',
          kind: 'conversation',
          created_by: OWNER,
          created_at: '2026-12-01T00:00:00.000Z',
        } as Parameters<typeof db.createAgent>[0]);
        db.rebuildWorkspacePersistentState({
          groupFolder: 'resume-ws',
          workspaceJids: [],
          siblingJids: [],
        });
      },
    ],
    ['a deleted workspace', () => db.deleteGroupData(WS, 'resume-ws')],
  ])('%s', async (_name, takeDown) => {
    store('taken-down', LANE);
    store('queued', LANE, 'queued');
    const owner = await startStream(OWNER);
    const guest = await startStream(GUEST);
    message(WS, 'taken down');
    message(OTHER_WS, 'elsewhere');
    await takeDown();
    // Not only because nobody may see a deleted workspace: it is back.
    workspace(WS, OWNER);
    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [WS, OTHER_WS]);
    for (const [user, streamId] of [
      [OWNER, owner],
      [GUEST, guest],
    ]) {
      const { replayed, ack, client } = await resume(user, {
        afterSeq: 0,
        streamId,
      });
      await client.close();
      expect(contents(replayed)).not.toContain('taken down');
      expect(contents(replayed)).toContain('elsewhere');
      expect(ack.gap).toBe(true);
    }
  });

  const IM = 'telegram:resume-chat';
  test.each<[string, () => unknown]>([
    ['deleted', () => db.deleteImGroupRecord(IM)],
    [
      'rebuilt with its workspace',
      () =>
        db.rebuildWorkspacePersistentState({
          groupFolder: 'resume-ws',
          workspaceJids: [],
          siblingJids: [IM],
        }),
    ],
  ])('an IM chat shown in a workspace, %s', async (_name, takeDown) => {
    workspace(IM, OWNER);
    db.setRegisteredGroup(IM, {
      ...db.getRegisteredGroup(IM)!,
      folder: 'resume-ws',
    });
    const streamId = await startStream(OWNER);
    web.broadcastToWebClients(IM, 'from the chat');
    web.broadcastToWebClients(WS, 'from the workspace');
    takeDown();
    const { replayed, ack, client } = await resume(OWNER, {
      afterSeq: 0,
      streamId,
    });
    await client.close();
    expect(replayed.map((f) => [f.chatJid, f.text])).toEqual([
      [WS, 'from the workspace'],
    ]);
    expect(ack.gap).toBe(true);
  });
});

describe('a replay goes through the permissions of now', () => {
  test('a guest whose grant was withdrawn gets none of that workspace', async () => {
    const streamId = await startStream(GUEST);
    message(WS, 'withdrawn');
    message(OTHER_WS, 'still granted');
    const before = await resume(GUEST, { afterSeq: 0, streamId });
    await before.client.close();
    expect(contents(before.replayed)).toEqual(['withdrawn', 'still granted']);
    expect(before.ack.gap).toBe(false);

    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [OTHER_WS]);
    const after = await resume(GUEST, { afterSeq: 0, streamId });
    await after.client.close();
    expect(contents(after.replayed)).toEqual(['still granted']);
    expect(after.ack).toMatchObject({ replayed: 1, gap: true });
  });

  test('a workspace that changed hands is replayed to neither its old owner nor their guest', async () => {
    const owner = await startStream(OWNER);
    const guest = await startStream(GUEST);
    message(WS, 'before the transfer');
    web.broadcastRunnerState(`${WS}#agent:s1`, 'running');
    web.broadcastGroupCreated(WS, 'resume-ws', 'Resume', OWNER);
    status(OWNER, 1);
    workspace(WS, NEXT_OWNER);
    for (const [user, streamId, kept] of [
      [OWNER, owner, ['whatsapp_status']],
      [GUEST, guest, []],
    ] as const) {
      const { replayed, ack, client } = await resume(user, {
        afterSeq: 0,
        streamId,
      });
      await client.close();
      expect(replayed.map((f) => f.type)).toEqual(kept);
      expect(ack.gap).toBe(true);
    }
  });

  test('a demoted admin does not get the frames of a Host workspace', async () => {
    const streamId = await startStream(ADMIN);
    message(HOST_WS, 'on the host');
    web.broadcastDockerPullLog('layer 1');
    const before = await resume(ADMIN, { afterSeq: 0, streamId });
    await before.client.close();
    expect(before.replayed.map((f) => f.type)).toEqual([
      'new_message',
      'docker_pull_log',
    ]);

    db.updateUserFields(ADMIN, { role: 'member' });
    invalidateUserSessions(ADMIN);
    try {
      const after = await resume(ADMIN, { afterSeq: 0, streamId });
      await after.client.close();
      expect(after.replayed).toEqual([]);
      expect(after.ack).toMatchObject({ latestSeq: 2, gap: true });
    } finally {
      db.updateUserFields(ADMIN, { role: 'admin' });
      invalidateUserSessions(ADMIN);
    }
  });

  test('a disabled account, or the guest of one, cannot reconnect at all', async () => {
    const owner = await startStream(OWNER);
    const guest = await startStream(GUEST);
    message(WS, 'before');
    db.updateUserFields(OWNER, { status: 'disabled' });
    invalidateUserSessions(OWNER);
    try {
      await expect(
        resume(OWNER, { afterSeq: 0, streamId: owner }),
      ).rejects.toThrow('upgrade rejected 401');
      await expect(
        resume(GUEST, { afterSeq: 0, streamId: guest }),
      ).rejects.toThrow('upgrade rejected 401');
    } finally {
      db.updateUserFields(OWNER, { status: 'active' });
      invalidateUserSessions(OWNER);
    }
  });

  test('a guest is replayed what a guest sees live, the owner what an owner does', async () => {
    const owner = await startStream(OWNER);
    const guest = await startStream(GUEST);
    message(WS, 'with usage');
    web.broadcastStreamEvent(
      WS,
      { eventType: 'usage', usage: { costUSD: 1 } } as any,
      's1',
    );
    await web.broadcastContextUsage('resume-ws', 's1', {
      tokens: 5,
    } as any);
    web.broadcastWorkItemEvent({
      type: 'work_item_updated',
      workspaceJid: WS,
      item: { id: 'w1' },
    } as any);
    web.broadcastAutomationEvent({
      type: 'automation_run_updated',
      ownerId: OWNER,
      workspaceJid: WS,
      automationId: 'a1',
      run: { id: 'r1', preCheck: { stdout: 'secret', stderr: 'secret' } },
    } as any);

    const asOwner = await resume(OWNER, { afterSeq: 0, streamId: owner });
    const asGuest = await resume(GUEST, { afterSeq: 0, streamId: guest });
    await Promise.all([asOwner.client.close(), asGuest.client.close()]);
    expect(asOwner.ack.gap).toBe(false);
    expect(asGuest.ack.gap).toBe(false);

    const types = (frames: any[]) => frames.map((f) => f.type);
    expect(types(asOwner.replayed)).toEqual(
      expect.arrayContaining(['context_usage', 'work_item_updated']),
    );
    expect(types(asGuest.replayed)).toEqual([
      'new_message',
      'automation_run_updated',
    ]);
    expect(asOwner.replayed[0].message.token_usage).toBeDefined();
    expect(asGuest.replayed[0].message).not.toHaveProperty('token_usage');
    expect(JSON.stringify(asGuest.replayed)).not.toContain('secret');
  });

  test('the owner copy of a frame is not replayed to someone who is a guest now', async () => {
    db.updateUserFields(TURNED_GUEST, { role: 'member' });
    workspace(WS, TURNED_GUEST);
    const streamId = await startStream(TURNED_GUEST);
    message(WS, 'with usage');
    web.broadcastRunnerState(`${WS}#agent:s1`, 'running');

    // The workspace goes to someone who lets its former owner watch.
    workspace(WS, NEXT_OWNER);
    db.updateUserFields(TURNED_GUEST, { role: 'guest' });
    invalidateUserSessions(TURNED_GUEST);
    db.replaceGuestWorkspaceGrants(TURNED_GUEST, NEXT_OWNER, [WS]);
    const { replayed, ack, client } = await resume(TURNED_GUEST, {
      afterSeq: 0,
      streamId,
    });
    await client.close();
    // Not the message with its usage; the frame both kinds get is fine.
    expect(replayed.map((f) => f.type)).toEqual(['runner_state']);
    expect(ack.gap).toBe(true);
  });
});
