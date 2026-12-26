/**
 * The resume handshake on a real `/ws` connection: the server always answers
 * with one ws_resume_ack after any replayed frames, names its stream, and
 * reports a gap instead of replaying when the client's cursor belongs to
 * another stream or runs ahead of this one.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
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

const web = await import('../src/web.js');
const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const { SESSION_COOKIE_NAME_PLAIN } = await import('../src/config.js');

const USER = 'resume-user';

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

let server: http.Server;
let wss: ReturnType<typeof web.attachWebSocketForTest>;
let port = 0;
let cookie = '';

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: USER,
    username: 'resume_user',
    password_hash: 'x',
    display_name: USER,
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
  });
  cookie = mintCookie(USER);

  server = http.createServer();
  wss = web.attachWebSocketForTest(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  wss.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Connect and collect every frame up to and including the first ws_resume_ack. */
function connect(query = ''): Promise<{ frames: any[]; ack: any }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, {
      headers: { cookie },
    });
    const frames: any[] = [];
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('no ws_resume_ack within 2s'));
    }, 2000);
    ws.on('message', (data) => {
      const message = JSON.parse(data.toString());
      if (message.type !== 'ws_resume_ack') {
        frames.push(message);
        return;
      }
      clearTimeout(timer);
      ws.close();
      resolve({ frames, ack: message });
    });
    ws.once('unexpected-response', (_req, res) =>
      reject(new Error(`upgrade rejected ${res.statusCode}`)),
    );
    ws.once('error', reject);
  });
}

const statusFrame = (n: number) => ({
  status: 'connecting' as const,
  error: `n${n}`,
});
const replayed = (frames: any[]) =>
  frames.filter((f) => f.type === 'whatsapp_status').map((f) => f.seq);

describe('ws_resume_ack on connect', () => {
  test('is sent even before the server has broadcast anything', async () => {
    const { ack } = await connect();
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: expect.any(String),
      afterSeq: 0,
      latestSeq: 0,
      replayed: 0,
      gap: false,
    });
  });

  test('replays missed frames of the same stream, then acks without a gap', async () => {
    const { ack: first } = await connect();
    // Frames broadcast while the client is away land in its buffer.
    for (let n = 1; n <= 3; n += 1) {
      web.broadcastWhatsAppStatus(USER, 'account-a', statusFrame(n));
    }
    const { frames, ack } = await connect(
      `?afterSeq=${first.latestSeq + 1}&streamId=${encodeURIComponent(first.streamId)}`,
    );
    const latest = first.latestSeq + 3;
    expect(replayed(frames)).toEqual([latest - 1, latest]);
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: first.streamId,
      afterSeq: first.latestSeq + 1,
      latestSeq: latest,
      replayed: 2,
      gap: false,
    });
  });

  test('a stream id from another process is a gap and nothing is replayed', async () => {
    web.broadcastWhatsAppStatus(USER, 'account-a', statusFrame(9));
    const { frames, ack } = await connect(
      '?afterSeq=1&streamId=from-before-the-restart',
    );
    expect(replayed(frames)).toEqual([]);
    expect(ack).toMatchObject({ afterSeq: 1, replayed: 0, gap: true });
    expect(ack.streamId).not.toBe('from-before-the-restart');
  });

  test('a cursor ahead of the stream is a gap', async () => {
    const { ack: current } = await connect();
    const ahead = current.latestSeq + 50;
    const { frames, ack } = await connect(
      `?afterSeq=${ahead}&streamId=${encodeURIComponent(current.streamId)}`,
    );
    expect(replayed(frames)).toEqual([]);
    expect(ack).toMatchObject({
      streamId: current.streamId,
      afterSeq: ahead,
      latestSeq: current.latestSeq,
      replayed: 0,
      gap: true,
    });
  });

  test('an old client without a stream id still resumes by seq', async () => {
    const { ack: current } = await connect();
    web.broadcastWhatsAppStatus(USER, 'account-a', statusFrame(10));
    const { frames, ack } = await connect(`?afterSeq=${current.latestSeq}`);
    expect(replayed(frames)).toEqual([current.latestSeq + 1]);
    expect(ack).toMatchObject({
      streamId: current.streamId,
      latestSeq: current.latestSeq + 1,
      replayed: 1,
      gap: false,
    });
  });
});

describe('live delivery stamping', () => {
  /** Open a socket and resolve once its ws_resume_ack arrived. */
  function open(): Promise<{
    ws: WebSocket;
    frames: any[];
    extensions: string;
  }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { cookie },
      });
      const frames: any[] = [];
      let extensions = '';
      ws.once('upgrade', (res) => {
        extensions = String(res.headers['sec-websocket-extensions'] ?? '');
      });
      ws.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (message.type === 'ws_resume_ack') {
          resolve({ ws, frames, extensions });
          return;
        }
        frames.push(message);
      });
      ws.once('error', reject);
    });
  }

  test('negotiates permessage-deflate without context takeover', async () => {
    const { ws, extensions } = await open();
    ws.close();
    expect(extensions).toContain('permessage-deflate');
    expect(extensions).toContain('server_no_context_takeover');
    expect(extensions).toContain('client_no_context_takeover');
  });

  test('two sockets of one user receive one frame with the same seq', async () => {
    const a = await open();
    const b = await open();
    web.broadcastWhatsAppStatus(USER, 'account-a', statusFrame(20));
    await new Promise((r) => setTimeout(r, 100));
    a.ws.close();
    b.ws.close();
    const seqA = replayed(a.frames);
    const seqB = replayed(b.frames);
    expect(seqA).toHaveLength(1);
    expect(seqB).toEqual(seqA);
    const { ack } = await connect();
    expect(ack.latestSeq).toBe(seqA[0]);
  });
});
