/**
 * Message images live in data/attachments; the row names the file. Covers
 * the write boundary in db.ts, every reader that needs the picture, the
 * cleanup of files no row names, and the manual script for older rows.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';
import sharp from 'sharp';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const dirs = vi.hoisted(() => ({ data: '' }));
vi.mock('../src/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/config.js')>();
  const fsm = await import('node:fs');
  const osm = await import('node:os');
  const pathm = await import('node:path');
  // The script below finds `data` under its working directory.
  dirs.data = pathm.join(
    fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'happyclaw-image-files-')),
    'data',
  );
  return {
    ...real,
    DATA_DIR: dirs.data,
    STORE_DIR: pathm.join(dirs.data, 'db'),
    GROUPS_DIR: pathm.join(dirs.data, 'groups'),
  };
});
const warn = vi.hoisted(() => vi.fn());
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
}));

const store = await import('../src/attachment-store.js');
const thumbnails = await import('../src/attachment-thumbnails.js');
const { normalizeImageAttachment } =
  await import('../src/message-attachments.js');
const db = await import('../src/db.js');

const JID = 'web:images#agent:s1';
const DAY = 24 * 60 * 60 * 1000;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
let photo: Buffer;

const attachmentsDir = () => path.join(dirs.data, 'attachments');
const fileOf = (bytes: Buffer) => {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  return path.join(attachmentsDir(), hash.slice(0, 2), hash);
};
const image = (bytes: Buffer) => ({
  type: 'image',
  data: bytes.toString('base64'),
  mimeType: 'image/png',
});
/** An image no other test stores. */
const uniqueImage = () => Buffer.concat([PNG, crypto.randomBytes(8)]);

function put(id: string, attachments: unknown[], jid = JID): string {
  db.ensureChatExists(jid);
  db.storeMessageDirect(id, jid, 'u1', 'U', id, '2026-12-01T00:00:00Z', false, {
    attachments: JSON.stringify(attachments),
  });
  return db.getMessageAttachments(jid, id)!;
}

function age(file: string, ms: number): void {
  const at = new Date(Date.now() - ms);
  fs.utimesSync(file, at, at);
}

const sweep = (
  collectReferenced: () => Promise<Set<string> | null> = () =>
    db.collectReferencedImages(),
) => store.sweepUnreferencedImages({ collectReferenced });

beforeAll(async () => {
  fs.mkdirSync(path.join(dirs.data, 'db'), { recursive: true });
  db.initDatabase();
  const side = 900;
  photo = await sharp(crypto.randomBytes(side * side * 3), {
    raw: { width: side, height: side, channels: 3 },
  })
    .jpeg({ quality: 95 })
    .toBuffer();
});

beforeEach(() => warn.mockClear());

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(path.dirname(dirs.data), { recursive: true, force: true });
});

describe('storing', () => {
  test('the row names an owner-only file and keeps every other item in place', () => {
    const bytes = uniqueImage();
    const context = { type: 'automation_run_context', text: 'x' };
    const items = [context, { ...image(bytes), name: 'a.png' }];
    const stored = put('m-store', items);

    expect(JSON.parse(stored)).toEqual([
      context,
      {
        type: 'image',
        sha256: path.basename(fileOf(bytes)),
        bytes: bytes.length,
        mimeType: 'image/png',
        name: 'a.png',
      },
    ]);
    expect(fs.readFileSync(fileOf(bytes))).toEqual(bytes);
    expect(fs.statSync(fileOf(bytes)).mode & 0o777).toBe(0o600);
    // Nothing is lost on the way: the same text comes back.
    expect(store.inlineStoredImages(stored)).toBe(JSON.stringify(items));
  });

  test('two messages with one image share one file', () => {
    const bytes = uniqueImage();
    put('m-share-1', [image(bytes)]);
    put('m-share-2', [image(bytes)]);
    expect(fs.readdirSync(path.dirname(fileOf(bytes)))).toContain(
      path.basename(fileOf(bytes)),
    );
    expect(db.getMessageAttachments(JID, 'm-share-1')).toBe(
      db.getMessageAttachments(JID, 'm-share-2'),
    );
  });

  test('a rewrite of the column keeps the reference', () => {
    const bytes = uniqueImage();
    const stored = put('m-rewrite', [image(bytes)]);
    const next = JSON.stringify([
      ...JSON.parse(stored),
      { type: 'plugin_expansion', prompt: 'p' },
    ]);
    db.updateMessageAttachments(JID, 'm-rewrite', next);
    expect(db.getMessageAttachments(JID, 'm-rewrite')).toBe(next);
  });

  test('what is not plain base64 stays inline', () => {
    const items = [
      {
        type: 'image',
        data: `data:image/png;base64,${PNG.toString('base64')}`,
      },
      { type: 'image', data: 'not base64!' },
      { type: 'file', data: PNG.toString('base64') },
    ];
    expect(put('m-odd', items)).toBe(JSON.stringify(items));
  });

  test('an image that cannot be written stays in the row', () => {
    const bytes = uniqueImage();
    const prefix = path.dirname(fileOf(bytes));
    fs.rmSync(prefix, { recursive: true, force: true });
    fs.mkdirSync(attachmentsDir(), { recursive: true });
    fs.writeFileSync(prefix, 'in the way');
    try {
      const items = [image(bytes)];
      expect(put('m-unwritable', items)).toBe(JSON.stringify(items));
      expect(warn).toHaveBeenCalled();
    } finally {
      fs.rmSync(prefix);
    }
  });
});

describe('reading', () => {
  const agentImages = (id: string) => {
    const harness = createRuntimeSourceHarness({
      collectKnownReferenceAttachmentIndexes: () => new Set<number>(),
      inlineStoredImage: store.inlineStoredImage,
      normalizeImageAttachment,
      logger: { warn },
    });
    harness.install('collectMessageImages');
    const pending = db
      .getMessagesSince(JID, { timestamp: '', id: '' })
      .filter((message) => message.id === id);
    expect(pending).toHaveLength(1);
    return (harness.globals.collectMessageImages as any)(JID, pending);
  };

  test('the agent gets the picture of a new row and of an older inline one', () => {
    const bytes = uniqueImage();
    put('m-agent', [image(bytes)]);
    const expected = [
      { data: bytes.toString('base64'), mimeType: 'image/png' },
    ];
    expect(agentImages('m-agent')).toEqual(expected);

    const raw = new Database(path.join(dirs.data, 'db', 'messages.db'));
    raw
      .prepare('UPDATE messages SET attachments = ? WHERE id = ?')
      .run(JSON.stringify([image(bytes)]), 'm-agent');
    raw.close();
    expect(agentImages('m-agent')).toEqual(expected);
  });

  test('a missing file costs that one image, not the turn', () => {
    const gone = uniqueImage();
    const kept = uniqueImage();
    put('m-gone', [image(gone), image(kept)]);
    fs.rmSync(fileOf(gone));
    expect(agentImages('m-gone')).toEqual([
      { data: kept.toString('base64'), mimeType: 'image/png' },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'm-gone', index: 0 }),
      expect.any(String),
    );
  });

  test('the Web gets the image or a thumbnail, never the reference', async () => {
    const small = uniqueImage();
    const stored = put('m-web', [image(small), image(photo)]);
    for (const round of ['rendered', 'cached']) {
      const [first, second] = JSON.parse(
        (await thumbnails.buildPresentedAttachments('m-web', stored))!,
      );
      expect(first, round).toEqual(image(small));
      expect(second, round).toMatchObject({
        type: 'image',
        mimeType: 'image/jpeg',
        hasOriginal: true,
        originalBytes: photo.length,
      });
      expect(second.data.length).toBeLessThan(photo.length);
      expect(second).not.toHaveProperty('sha256');
      expect(second).not.toHaveProperty('bytes');
    }
    expect(thumbnails.readOriginalAttachment(stored, 1)).toEqual({
      buffer: photo,
      mimeType: 'image/png',
    });
  });

  test('the Web is told which image is gone, thumbnail cached or not', async () => {
    const small = uniqueImage();
    const large = Buffer.concat([photo, crypto.randomBytes(8)]);
    const stored = put('m-web-gone', [image(small), image(large), image(PNG)]);
    await thumbnails.buildPresentedAttachments('m-web-gone', stored);
    fs.rmSync(fileOf(small));
    fs.rmSync(fileOf(large));
    const presented = JSON.parse(
      (await thumbnails.buildPresentedAttachments('m-web-gone', stored))!,
    );
    const gone = { type: 'image', unavailable: true, mimeType: 'image/png' };
    expect(presented).toEqual([gone, gone, image(PNG)]);
    expect(thumbnails.readOriginalAttachment(stored, 0)).toBeNull();
  });

  test('a file cut short counts as gone', () => {
    const bytes = uniqueImage();
    const stored = put('m-short', [image(bytes)]);
    fs.writeFileSync(fileOf(bytes), bytes.subarray(0, 10));
    expect(thumbnails.readOriginalAttachment(stored, 0)).toBeNull();
    // Storing the image again repairs the file.
    put('m-short-again', [image(bytes)]);
    expect(thumbnails.readOriginalAttachment(stored, 0)?.buffer).toEqual(bytes);
  });
});

describe('cleanup', () => {
  test('removes old files no message names, and only those', async () => {
    const used = uniqueImage();
    const deleted = uniqueImage();
    const fresh = uniqueImage();
    put('m-used', [image(used)]);
    put('m-deleted', [image(deleted)]);
    put('m-fresh', [image(fresh)]);
    for (const bytes of [used, deleted]) age(fileOf(bytes), 2 * DAY);
    const cutOff = `${fileOf(used)}.1.x.tmp`;
    fs.writeFileSync(cutOff, 'partial');
    age(cutOff, 2 * DAY);
    const foreign = path.join(path.dirname(fileOf(used)), 'notes.txt');
    fs.writeFileSync(foreign, 'not ours');
    age(foreign, 2 * DAY);
    db.deleteMessage(JID, 'm-deleted');
    db.deleteMessage(JID, 'm-fresh');

    expect((await sweep()).removed).toBe(2);
    expect(fs.existsSync(fileOf(used))).toBe(true);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(cutOff)).toBe(false);
    expect(fs.existsSync(fileOf(deleted))).toBe(false);
    expect(fs.existsSync(fileOf(fresh))).toBe(true);
  });

  test('keeps an old file a message starts to name while rows are read', async () => {
    const again = uniqueImage();
    const copied = uniqueImage();
    for (const [id, bytes] of [
      ['m-again', again],
      ['m-copied', copied],
    ] as const) {
      put(id, [image(bytes)]);
    }
    const reference = JSON.parse(db.getMessageAttachments(JID, 'm-copied')!);
    db.deleteMessage(JID, 'm-again');
    db.deleteMessage(JID, 'm-copied');
    for (const bytes of [again, copied]) age(fileOf(bytes), 2 * DAY);

    await sweep(async () => {
      const seen = await db.collectReferencedImages();
      put('m-again-2', [image(again)]);
      // As a session hands its unread input to another one.
      put('m-copied-2', reference);
      return seen;
    });
    expect(fs.existsSync(fileOf(again))).toBe(true);
    expect(fs.existsSync(fileOf(copied))).toBe(true);
  });

  test('deletes nothing when the rows were not read to the end', async () => {
    const bytes = uniqueImage();
    put('m-stop', [image(bytes)]);
    db.deleteMessage(JID, 'm-stop');
    age(fileOf(bytes), 2 * DAY);
    expect(await db.collectReferencedImages(() => true)).toBeNull();
    await sweep(() => db.collectReferencedImages(() => true));
    expect(fs.existsSync(fileOf(bytes))).toBe(true);
  });
});

describe('scripts/externalize-message-images.ts', () => {
  const run = (...args: string[]) =>
    promisify(execFile)(
      path.resolve('node_modules/.bin/tsx'),
      [path.resolve('scripts/externalize-message-images.ts'), ...args],
      {
        cwd: path.dirname(dirs.data),
        env: { ...process.env, HAPPYCLAW_DATA_DIR: dirs.data },
      },
    );

  test('counts by default, moves with --apply, and can run again', async () => {
    const bytes = uniqueImage();
    const legacy = JSON.stringify([
      { type: 'plugin_expansion', prompt: 'p' },
      image(bytes),
    ]);
    put('m-legacy', []);
    const raw = new Database(path.join(dirs.data, 'db', 'messages.db'));
    raw
      .prepare('UPDATE messages SET attachments = ? WHERE id = ?')
      .run(legacy, 'm-legacy');
    raw.close();

    expect((await run()).stdout).toContain('没有改动任何数据');
    expect(db.getMessageAttachments(JID, 'm-legacy')).toBe(legacy);
    expect(fs.existsSync(fileOf(bytes))).toBe(false);

    await run('--apply');
    const moved = db.getMessageAttachments(JID, 'm-legacy')!;
    expect(moved).not.toContain('"data"');
    expect(store.inlineStoredImages(moved)).toBe(legacy);

    expect((await run('--apply')).stdout).toContain('0 条消息');
    expect(db.getMessageAttachments(JID, 'm-legacy')).toBe(moved);
  }, 60_000);
});
