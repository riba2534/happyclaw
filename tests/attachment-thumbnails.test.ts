import fs from 'fs';
import path from 'path';

import sharp from 'sharp';
import { afterAll, describe, expect, test, vi } from 'vitest';

import { DATA_DIR } from '../src/config.js';
import {
  buildPresentedAttachments,
  createThumbnailMemoryCache,
  invalidateThumbnails,
  presentMessagesForWeb,
  readOriginalAttachment,
} from '../src/attachment-thumbnails.js';

/**
 * Counts thumbnail renders (the module's sharp calls pass limitInputPixels;
 * fixtures here do not) and can hold a render until `gate` resolves.
 */
const renders = vi.hoisted(() => ({
  count: 0,
  gate: null as Promise<void> | null,
  onStart: null as (() => void) | null,
}));
vi.mock('sharp', async (importOriginal) => {
  const real = ((await importOriginal()) as { default: any }).default;
  const counted = (...args: any[]) => {
    const instance = real(...args);
    if (args[1]?.limitInputPixels) {
      renders.count += 1;
      const toBuffer = instance.toBuffer.bind(instance);
      instance.toBuffer = async (...rest: any[]) => {
        renders.onStart?.();
        if (renders.gate) await renders.gate;
        return toBuffer(...rest);
      };
    }
    return instance;
  };
  return { default: Object.assign(counted, real) };
});

// The module caches under DATA_DIR/thumbnails keyed by message id. Use ids
// unique to this file so a run never collides with real cached history, and
// drop them afterwards.
const ID_PREFIX = 'test-attachment-thumbnails-';
const usedIds: string[] = [];

function messageId(name: string): string {
  const id = `${ID_PREFIX}${name}`;
  usedIds.push(id);
  return id;
}

afterAll(() => {
  for (const id of usedIds) invalidateThumbnails(id);
});

/**
 * A photo-sized JPEG. Noise defeats JPEG's smooth-gradient compression, which
 * is what makes a solid-colour fixture collapse to a few KB and silently skip
 * the size threshold the code under test cares about.
 */
async function bigJpegBase64(seed = 7919): Promise<string> {
  const width = 1400;
  const height = 1400;
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * seed) % 256;
  const buf = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 100 })
    .toBuffer();
  return buf.toString('base64');
}

async function smallPngBase64(): Promise<string> {
  const buf = await sharp({
    create: {
      width: 8,
      height: 8,
      channels: 3,
      background: { r: 10, g: 20, b: 30 },
    },
  })
    .png()
    .toBuffer();
  return buf.toString('base64');
}

describe('web chat attachment thumbnails', () => {
  test('a photo-sized image is replaced by a much smaller thumbnail', async () => {
    const original = await bigJpegBase64();
    const stored = JSON.stringify([
      { type: 'image', data: original, mimeType: 'image/jpeg' },
    ]);

    const presented = await buildPresentedAttachments(messageId('big'), stored);
    const [att] = JSON.parse(presented as string);

    expect(att.hasOriginal).toBe(true);
    expect(att.data.length).toBeLessThan(original.length / 4);
    expect(att.originalBytes).toBe(Buffer.from(original, 'base64').length);
    // The viewer needs the stored payload untouched to serve full resolution.
    expect(JSON.parse(stored)[0].data).toBe(original);
  });

  test('a small image is passed through so the viewer does not round-trip for nothing', async () => {
    const stored = JSON.stringify([
      { type: 'image', data: await smallPngBase64(), mimeType: 'image/png' },
    ]);

    const presented = await buildPresentedAttachments(
      messageId('small'),
      stored,
    );

    // Unchanged JSON, and crucially no hasOriginal — the client must keep
    // rendering the inline data rather than requesting an original.
    expect(presented).toBe(stored);
    expect(JSON.parse(presented as string)[0].hasOriginal).toBeUndefined();
  });

  test('the original endpoint indexes the stored array, not the filtered images', async () => {
    // A non-image in front is exactly the case where filtering to images first
    // would hand the viewer the wrong index and serve an unrelated attachment.
    const original = await bigJpegBase64();
    const stored = JSON.stringify([
      { type: 'file', name: 'notes.txt' },
      { type: 'image', data: original, mimeType: 'image/jpeg' },
    ]);

    const presented = JSON.parse(
      (await buildPresentedAttachments(messageId('mixed'), stored)) as string,
    );

    expect(presented[0]).toEqual({ type: 'file', name: 'notes.txt' });
    expect(presented[1].hasOriginal).toBe(true);

    // Index 1 is the image; index 0 must not resolve to one.
    expect(readOriginalAttachment(stored, 0)).toBeNull();
    const fetched = readOriginalAttachment(stored, 1);
    expect(fetched?.mimeType).toBe('image/jpeg');
    expect(fetched?.buffer.equals(Buffer.from(original, 'base64'))).toBe(true);
  });

  test('malformed or absent attachments degrade to the stored value', async () => {
    const id = messageId('malformed');
    expect(await buildPresentedAttachments(id, null)).toBeNull();
    expect(await buildPresentedAttachments(id, undefined)).toBeUndefined();
    expect(await buildPresentedAttachments(id, 'not json')).toBe('not json');
    expect(await buildPresentedAttachments(id, '{"a":1}')).toBe('{"a":1}');
    expect(readOriginalAttachment('not json', 0)).toBeNull();
    expect(readOriginalAttachment(null, 0)).toBeNull();
  });

  test('a page of messages shrinks while non-image rows keep their identity', async () => {
    const original = await bigJpegBase64();
    const rows = [
      { id: messageId('page-text'), attachments: null },
      {
        id: messageId('page-image'),
        attachments: JSON.stringify([
          { type: 'image', data: original, mimeType: 'image/jpeg' },
        ]),
      },
    ];

    const before = Buffer.byteLength(JSON.stringify(rows), 'utf8');
    const presented = await presentMessagesForWeb(rows);
    const after = Buffer.byteLength(JSON.stringify(presented), 'utf8');

    expect(after).toBeLessThan(before / 4);
    // Untouched rows are returned as-is, so callers can rely on referential
    // equality for the common text-only page.
    expect(presented[0]).toBe(rows[0]);
    expect(presented[1].id).toBe(rows[1].id);
  });

  test('a cached thumbnail is reused instead of re-encoding', async () => {
    const id = messageId('cached');
    const stored = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);

    const first = await buildPresentedAttachments(id, stored);
    const cachePath = path.join(DATA_DIR, 'thumbnails', `${id}_0.jpg`);
    expect(fs.existsSync(cachePath)).toBe(true);

    const second = await buildPresentedAttachments(id, stored);
    expect(second).toBe(first);

    invalidateThumbnails(id);
    expect(fs.existsSync(cachePath)).toBe(false);
  });

  test('invalidateThumbnails removes every cached index, not just the first eight', async () => {
    const id = messageId('ten-slots');
    const original = await bigJpegBase64();
    const stored = JSON.stringify(
      Array.from({ length: 10 }, () => ({
        type: 'image',
        data: original,
        mimeType: 'image/jpeg',
      })),
    );

    await buildPresentedAttachments(id, stored);
    const lastPath = path.join(DATA_DIR, 'thumbnails', `${id}_9.jpg`);
    expect(fs.existsSync(lastPath)).toBe(true);

    invalidateThumbnails(id);
    expect(fs.existsSync(lastPath)).toBe(false);
    expect(
      fs
        .readdirSync(path.join(DATA_DIR, 'thumbnails'))
        .some((name) => name.startsWith(`${id}_`)),
    ).toBe(false);
  });
});

describe('thumbnail cache', () => {
  const thumbnailDir = path.join(DATA_DIR, 'thumbnails');
  const leftovers = (id: string) =>
    fs.existsSync(thumbnailDir)
      ? fs.readdirSync(thumbnailDir).filter((n) => n.startsWith(`${id}_`))
      : [];

  test('concurrent requests for one thumbnail share a single render', async () => {
    const id = messageId('concurrent');
    const stored = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);
    const before = renders.count;
    const results = await Promise.all(
      Array.from({ length: 4 }, () => buildPresentedAttachments(id, stored)),
    );
    expect(renders.count - before).toBe(1);
    expect(new Set(results).size).toBe(1);
    expect(JSON.parse(results[0] as string)[0].hasOriginal).toBe(true);
    // One finished JPEG, no stray temp files.
    expect(leftovers(id)).toEqual([`${id}_0.jpg`]);
  });

  test('a thumbnail served once is answered from memory, and invalidation drops it', async () => {
    const id = messageId('memory');
    const stored = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);
    const first = await buildPresentedAttachments(id, stored);
    const before = renders.count;
    fs.rmSync(path.join(thumbnailDir, `${id}_0.jpg`));
    expect(await buildPresentedAttachments(id, stored)).toBe(first);
    expect(renders.count).toBe(before);

    invalidateThumbnails(id);
    expect(await buildPresentedAttachments(id, stored)).toBe(first);
    expect(renders.count).toBe(before + 1);
  });

  test('a render that finishes after its message is invalidated is not cached', async () => {
    const id = messageId('invalidated-mid-render');
    const stored = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);
    let release!: () => void;
    renders.gate = new Promise((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (renders.onStart = resolve));
    try {
      const pending = buildPresentedAttachments(id, stored);
      await started;
      invalidateThumbnails(id);
      release();
      // The caller still gets its thumbnail; nothing of it is kept.
      expect(JSON.parse((await pending) as string)[0].hasOriginal).toBe(true);
    } finally {
      renders.gate = null;
      renders.onStart = null;
    }
    expect(leftovers(id)).toEqual([]);
    const before = renders.count;
    await buildPresentedAttachments(id, stored);
    expect(renders.count).toBe(before + 1);
  });

  test('a message reusing an invalidated id gets its own thumbnail, even while the old render is still writing', async () => {
    const id = messageId('reused-id');
    const storedOld = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);
    const storedNew = JSON.stringify([
      {
        type: 'image',
        data: await bigJpegBase64(104729),
        mimeType: 'image/jpeg',
      },
    ]);
    const thumbOf = (json: string | null | undefined) =>
      JSON.parse(json as string)[0].data as string;
    const expectedNew = thumbOf(
      await buildPresentedAttachments(messageId('reused-id-ref'), storedNew),
    );

    // Hold the old render's cache write until the id has been reused.
    const realWrite = fs.promises.writeFile;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let writing!: () => void;
    const writeStarted = new Promise<void>((resolve) => (writing = resolve));
    const spy = vi
      .spyOn(fs.promises, 'writeFile')
      .mockImplementationOnce(async (...args) => {
        writing();
        await gate;
        return realWrite(...(args as Parameters<typeof realWrite>));
      });
    try {
      const pendingOld = buildPresentedAttachments(id, storedOld);
      await writeStarted;
      invalidateThumbnails(id);
      expect(thumbOf(await buildPresentedAttachments(id, storedNew))).toBe(
        expectedNew,
      );
      release();
      expect(thumbOf(await pendingOld)).not.toBe(expectedNew);
    } finally {
      release();
      spy.mockRestore();
    }

    const before = renders.count;
    expect(thumbOf(await buildPresentedAttachments(id, storedNew))).toBe(
      expectedNew,
    );
    expect(renders.count).toBe(before);
    expect(leftovers(id)).toEqual([`${id}_0.jpg`]);
    expect(
      fs
        .readFileSync(path.join(thumbnailDir, `${id}_0.jpg`))
        .toString('base64'),
    ).toBe(expectedNew);
  });

  test('a request that began before an invalidation caches nothing', async () => {
    const id = messageId('request-before-invalidation');
    const storedOld = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);
    const storedNew = JSON.stringify([
      {
        type: 'image',
        data: await bigJpegBase64(104729),
        mimeType: 'image/jpeg',
      },
    ]);
    const thumbOf = (json: string | null | undefined) =>
      JSON.parse(json as string)[0].data as string;
    const expectedNew = thumbOf(
      await buildPresentedAttachments(
        messageId('request-before-invalidation-ref'),
        storedNew,
      ),
    );

    // The request is past its row read when the message is deleted.
    const realRead = fs.promises.readFile;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reading!: () => void;
    const readStarted = new Promise<void>((resolve) => (reading = resolve));
    const spy = vi
      .spyOn(fs.promises, 'readFile')
      .mockImplementationOnce(async (...args) => {
        reading();
        await gate;
        return realRead(...(args as Parameters<typeof realRead>));
      });
    const before = renders.count;
    try {
      const pending = buildPresentedAttachments(id, storedOld);
      await readStarted;
      invalidateThumbnails(id);
      release();
      expect(thumbOf(await pending)).not.toBe(expectedNew);
    } finally {
      release();
      spy.mockRestore();
    }
    expect(renders.count).toBe(before + 1);
    expect(leftovers(id)).toEqual([]);
    expect(thumbOf(await buildPresentedAttachments(id, storedNew))).toBe(
      expectedNew,
    );
  });

  test('a failed cache write still serves the thumbnail and keeps it in memory', async () => {
    const id = messageId('unwritable');
    const stored = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);
    // A directory where the JPEG should go: reading and renaming both fail.
    const blocked = path.join(thumbnailDir, `${id}_0.jpg`);
    fs.mkdirSync(blocked, { recursive: true });
    try {
      const before = renders.count;
      for (let i = 0; i < 2; i++) {
        const [att] = JSON.parse(
          (await buildPresentedAttachments(id, stored)) as string,
        );
        expect(att.hasOriginal).toBe(true);
        expect(att.mimeType).toBe('image/jpeg');
      }
      expect(renders.count).toBe(before + 1);
      expect(leftovers(id)).toEqual([`${id}_0.jpg`]);
    } finally {
      fs.rmSync(blocked, { recursive: true, force: true });
    }
  });

  test('invalidating a message keeps thumbnails of ids that only start with it', async () => {
    const id = messageId('prefix');
    const longer = messageId('prefix_extra');
    const stored = JSON.stringify([
      { type: 'image', data: await bigJpegBase64(), mimeType: 'image/jpeg' },
    ]);
    await buildPresentedAttachments(id, stored);
    // The longer id is still rendering when the shorter one is invalidated.
    let release!: () => void;
    renders.gate = new Promise((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (renders.onStart = resolve));
    try {
      const pending = buildPresentedAttachments(longer, stored);
      await started;
      invalidateThumbnails(id);
      release();
      await pending;
    } finally {
      renders.gate = null;
      renders.onStart = null;
    }
    expect(fs.existsSync(path.join(thumbnailDir, `${id}_0.jpg`))).toBe(false);
    expect(leftovers(longer)).toEqual([`${longer}_0.jpg`]);
    fs.rmSync(path.join(thumbnailDir, `${longer}_0.jpg`));
    const before = renders.count;
    await buildPresentedAttachments(longer, stored);
    // Served from memory: neither re-rendered nor read from disk.
    expect(renders.count).toBe(before);
  });

  test('an undecodable image degrades to the stored payload and is not cached', async () => {
    const id = messageId('corrupt');
    const garbage = Buffer.alloc(100 * 1024, 7).toString('base64');
    const stored = JSON.stringify([
      { type: 'image', data: garbage, mimeType: 'image/png' },
    ]);
    const before = renders.count;
    expect(await buildPresentedAttachments(id, stored)).toBe(stored);
    expect(await buildPresentedAttachments(id, stored)).toBe(stored);
    expect(renders.count).toBe(before + 2);
    expect(leftovers(id)).toEqual([]);
  });

  test('the memory cache evicts least recently used entries by total size', () => {
    const cache = createThumbnailMemoryCache(10);
    cache.set('a_0', 'aaaa');
    cache.set('b_0', 'bbbb');
    expect(cache.get('a_0')).toBe('aaaa');
    cache.set('c_0', 'cccc');
    expect(cache.get('b_0')).toBeUndefined();
    expect(cache.get('a_0')).toBe('aaaa');
    expect(cache.bytes).toBe(8);

    cache.set('a_0', 'a');
    expect(cache.bytes).toBe(5);
    cache.set('big_0', 'x'.repeat(11));
    expect(cache.get('big_0')).toBeUndefined();
    expect(cache.bytes).toBe(5);

    cache.deleteWhere((key) => key.startsWith('c_'));
    expect(cache.get('c_0')).toBeUndefined();
    expect(cache.bytes).toBe(1);
  });
});
