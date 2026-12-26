import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import sharp from 'sharp';

const tmpDataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-backend-perf-'),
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
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'u-perf-admin',
      username: 'perfadmin',
      display_name: 'Perf Admin',
      role: 'admin',
      status: 'active',
      permissions: [],
    });
    await next();
  },
}));

describe('backend performance optimizations', () => {
  let dbMod: typeof import('../src/db.js');
  let groupsRoutesMod: typeof import('../src/routes/groups.js');
  let thumbMod: typeof import('../src/attachment-thumbnails.js');

  beforeAll(async () => {
    fs.mkdirSync(path.join(tmpDataDir, 'db'), { recursive: true });
    fs.mkdirSync(path.join(tmpDataDir, 'groups'), { recursive: true });
    dbMod = await import('../src/db.js');
    dbMod.initDatabase();
    groupsRoutesMod = await import('../src/routes/groups.js');
    thumbMod = await import('../src/attachment-thumbnails.js');
  });

  afterAll(() => {
    try {
      dbMod.closeDatabase();
    } catch {
      /* ignore */
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  test('getLastAgentMessageIdsForTurns matches single-turn lookup in one batched query', () => {
    const chatJid = 'web:perf-ws#agent:s-batch';
    dbMod.ensureChatExists(chatJid);

    dbMod.storeMessageDirect(
      'm-user-1',
      chatJid,
      'u-perf-admin',
      'User',
      'hello',
      '2026-12-06T00:00:01.000Z',
      false,
      { meta: { turnId: 'turn-1' } },
    );
    dbMod.storeMessageDirect(
      'm-bot-1a',
      chatJid,
      'bot',
      'HappyClaw',
      'first part',
      '2026-12-06T00:00:02.000Z',
      true,
      { meta: { turnId: 'turn-1' } },
    );
    dbMod.storeMessageDirect(
      'm-bot-1b',
      chatJid,
      'bot',
      'HappyClaw',
      'final part',
      '2026-12-06T00:00:03.000Z',
      true,
      { meta: { turnId: 'turn-1' } },
    );
    dbMod.storeMessageDirect(
      'm-sys-1',
      chatJid,
      '__system__',
      'System',
      'notice',
      '2026-12-06T00:00:04.000Z',
      true,
      { meta: { turnId: 'turn-1' } },
    );
    dbMod.storeMessageDirect(
      'm-bot-2',
      chatJid,
      'bot',
      'HappyClaw',
      'second turn',
      '2026-12-06T00:00:05.000Z',
      true,
      { meta: { turnId: 'turn-2' } },
    );

    const batched = dbMod.getLastAgentMessageIdsForTurns(chatJid, [
      'turn-1',
      'turn-2',
      'turn-missing',
    ]);
    expect(batched.get('turn-1')).toBe('m-bot-1b');
    expect(batched.get('turn-2')).toBe('m-bot-2');
    expect(batched.has('turn-missing')).toBe(false);
    expect(batched.get('turn-1')).toBe(
      dbMod.getLastAgentMessageIdForTurn(chatJid, 'turn-1'),
    );
    expect(batched.get('turn-2')).toBe(
      dbMod.getLastAgentMessageIdForTurn(chatJid, 'turn-2'),
    );
  });

  test('GET /api/groups?include_sessions=1 bundles sorted pinned sessions in one response', async () => {
    const wsJid = 'web:perf-bundle-ws';
    dbMod.setRegisteredGroup(wsJid, {
      name: 'Perf Bundle WS',
      folder: 'perf-bundle-ws',
      trigger: '@HappyClaw',
      added_at: '2026-12-06T00:00:00.000Z',
      created_by: 'u-perf-admin',
      is_home: false,
    });
    dbMod.createAgent({
      id: '11111111-1111-4111-8111-111111111111',
      group_folder: 'perf-bundle-ws',
      chat_jid: wsJid,
      name: 'Older Session',
      prompt: '',
      status: 'idle',
      kind: 'conversation',
      created_by: 'u-perf-admin',
      created_at: '2026-12-06T00:00:01.000Z',
    });
    dbMod.createAgent({
      id: '22222222-2222-4222-8222-222222222222',
      group_folder: 'perf-bundle-ws',
      chat_jid: wsJid,
      name: 'Newer Session',
      prompt: '',
      status: 'idle',
      kind: 'conversation',
      created_by: 'u-perf-admin',
      created_at: '2026-12-06T00:00:02.000Z',
    });
    dbMod.pinSession('u-perf-admin', '11111111-1111-4111-8111-111111111111');

    const defaultRes = await groupsRoutesMod.default.request('/');
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as Record<string, unknown>;
    expect(defaultBody.sessions_by_group).toBeUndefined();

    const bundledRes = await groupsRoutesMod.default.request(
      '/?include_sessions=1',
    );
    expect(bundledRes.status).toBe(200);
    const bundledBody = (await bundledRes.json()) as {
      groups: Record<string, unknown>;
      sessions_by_group?: Record<
        string,
        Array<{ id: string; pinned_at: string | null }>
      >;
    };
    expect(bundledBody.groups[wsJid]).toBeDefined();
    const bundledSessions = bundledBody.sessions_by_group?.[wsJid] ?? [];
    expect(bundledSessions.map((s) => s.id)).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ]);
    expect(bundledSessions[0]?.pinned_at).toBeTruthy();
    expect(bundledSessions[1]?.pinned_at).toBeNull();
  });

  test('attachment thumbnails deduplicate concurrent renders and serve memory cache cleanly', async () => {
    const rawPng = await sharp({
      create: {
        width: 900,
        height: 900,
        channels: 3,
        background: { r: 204, g: 120, b: 92 },
      },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const payload = JSON.stringify([
      {
        type: 'image',
        mimeType: 'image/png',
        data: rawPng.toString('base64'),
      },
    ]);

    const [first, second] = await Promise.all([
      thumbMod.buildPresentedAttachments('msg-concurrent-1', payload),
      thumbMod.buildPresentedAttachments('msg-concurrent-1', payload),
    ]);
    expect(first).toBeTruthy();
    expect(first).toBe(second);
    const parsed = JSON.parse(first!) as Array<{
      hasOriginal?: boolean;
      mimeType?: string;
    }>;
    expect(parsed[0]?.hasOriginal).toBe(true);
    expect(parsed[0]?.mimeType).toBe('image/jpeg');

    thumbMod.invalidateThumbnails('msg-concurrent-1');
  });

  test('GET /api/groups supports weak ETag / 304 Not Modified and session hydrate bundles 4 reads into 1 RTT', async () => {
    const res1 = await groupsRoutesMod.default.request('/?include_sessions=1');
    expect(res1.status).toBe(200);
    const etag = res1.headers.get('etag');
    expect(etag).toMatch(/^W\/"/);

    const res304 = await groupsRoutesMod.default.request(
      '/?include_sessions=1',
      {
        headers: { 'If-None-Match': etag! },
      },
    );
    expect(res304.status).toBe(304);

    const hydrateRes = await groupsRoutesMod.default.request(
      '/web:perf-bundle-ws/sessions/11111111-1111-4111-8111-111111111111/hydrate?limit=20',
    );
    expect(hydrateRes.status).toBe(200);
    const body = (await hydrateRes.json()) as {
      messages: unknown[];
      hasMore: boolean;
      modelSelection: Record<string, unknown> | null;
      followUps: unknown[];
      contextUsage: unknown;
    };
    expect(Array.isArray(body.messages)).toBe(true);
    expect(typeof body.hasMore).toBe('boolean');
    expect(body.modelSelection).toBeTruthy();
    expect(Array.isArray(body.followUps)).toBe(true);
  });

  test('WsResumeBuffer stamps per-user monotonic seq, replays missed frames, detects gaps, and isolates users', async () => {
    const { WsResumeBuffer } = await import('../src/ws-resume-buffer.js');
    const buf = new WsResumeBuffer({
      maxFramesPerUser: 16,
      frameTtlMs: 60_000,
    });

    const r1 = buf.record(
      'user-a',
      { type: 'stream_event', text: 'one' },
      1000,
    );
    const r2 = buf.record(
      'user-a',
      { type: 'stream_event', text: 'two' },
      2000,
    );
    const r3 = buf.record(
      'user-a',
      { type: 'stream_event', text: 'three' },
      3000,
    );
    const b1 = buf.record(
      'user-b',
      { type: 'stream_event', text: 'other' },
      3000,
    );

    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(2);
    expect(r3.seq).toBe(3);
    expect(b1.seq).toBe(1);

    const replay = buf.replayAfter('user-a', 1, 4000);
    expect(replay.gap).toBe(false);
    expect(replay.latestSeq).toBe(3);
    expect(replay.frames.map((f) => f.seq)).toEqual([2, 3]);
    expect(replay.frames[0]?.json).toContain('"two"');
    expect(replay.frames.some((f) => f.json.includes('"other"'))).toBe(false);

    // Push past ring buffer capacity to verify gap detection.
    for (let i = 0; i < 20; i += 1) {
      buf.record('user-a', { type: 'stream_event', i }, 5000 + i);
    }
    const gapped = buf.replayAfter('user-a', 1, 6000);
    expect(gapped.gap).toBe(true);
    expect(gapped.frames.length).toBe(16);
  });
});
