import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import sharp from 'sharp';

import {
  inlineStoredImage,
  readStoredImage,
  storedImagePath,
  storedImageRef,
} from './attachment-store.js';
import { DATA_DIR } from './config.js';
import { logger } from './logger.js';

/**
 * Chat history used to ship every image attachment as its full base64 payload
 * inside the message list response. A single phone photo is 3–4 MB of base64,
 * so one page of 50 messages covering a burst of images reached ~22 MB and the
 * browser simply failed to load it — the whole history silently stopped
 * rendering.
 *
 * The list now carries a small thumbnail and the viewer fetches the original on
 * demand. Stored attachments are deliberately left untouched: the agent still
 * receives the full-resolution image, and this module only shapes what the Web
 * client is handed.
 */

const THUMBNAIL_ROOT = path.join(DATA_DIR, 'thumbnails');

/** Long edge, in pixels. Comfortably above the 192px CSS box on 2x displays. */
const THUMBNAIL_MAX_EDGE = 480;
const THUMBNAIL_QUALITY = 72;

/**
 * Below this the base64 already costs less than a thumbnail round-trip would,
 * so the original is passed straight through and no `hasOriginal` marker is
 * emitted.
 */
const THUMBNAIL_MIN_SOURCE_BYTES = 64 * 1024;

/** Cap decode size so a decompression bomb cannot pin the list endpoint. */
const THUMBNAIL_MAX_INPUT_PIXELS = 40_000_000;

/** Bound libvips work across a page of photo-sized attachments. */
const THUMBNAIL_RENDER_CONCURRENCY = 3;

/**
 * Budget of the in-memory thumbnail cache, in base64 characters (one byte
 * each). A photo's thumbnail is 20–50K characters, but a noisy 480px source
 * reaches ~170K, so an entry count alone would not bound the memory.
 */
const THUMBNAIL_MEMORY_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/** Least-recently-used string cache bounded by total string length. */
export function createThumbnailMemoryCache(maxBytes: number) {
  const entries = new Map<string, string>();
  let bytes = 0;
  const remove = (key: string, value: string) => {
    entries.delete(key);
    bytes -= value.length;
  };
  return {
    get(key: string): string | undefined {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key: string, value: string): void {
      const previous = entries.get(key);
      if (previous !== undefined) remove(key, previous);
      if (value.length > maxBytes) return;
      entries.set(key, value);
      bytes += value.length;
      for (const [oldKey, oldValue] of entries) {
        if (bytes <= maxBytes) break;
        remove(oldKey, oldValue);
      }
    },
    deleteWhere(matches: (key: string) => boolean): void {
      for (const [key, value] of entries) {
        if (matches(key)) remove(key, value);
      }
    },
    get bytes(): number {
      return bytes;
    },
  };
}

const memoryCache = createThumbnailMemoryCache(
  THUMBNAIL_MEMORY_CACHE_MAX_BYTES,
);
/**
 * One render per thumbnail, shared by concurrent requests for it.
 * invalidateThumbnails removes a message's entries, which also tells a render
 * still running for it not to cache its result.
 */
const inFlightRenders = new Map<string, Promise<string | null>>();
/**
 * Bumped by invalidateThumbnails. A request that began before an
 * invalidation caches nothing it reads or renders: its message may have been
 * deleted, and a later message reusing the id must not inherit its image.
 */
let invalidations = 0;

export type StoredAttachment = {
  type?: string;
  data?: string;
  mimeType?: string;
  name?: string;
  [key: string]: unknown;
};

export type PresentedAttachment = StoredAttachment & {
  /** Set when `data` was replaced by a thumbnail and the original is fetchable. */
  hasOriginal?: boolean;
  /** Byte size of the decoded original, for the viewer's loading affordance. */
  originalBytes?: number;
  /** The stored file is gone: there is no `data` to show. */
  unavailable?: boolean;
};

function isImageAttachment(att: StoredAttachment): boolean {
  return att.type === 'image' && typeof att.data === 'string' && !!att.data;
}

/**
 * base64 has no separators, so decoded length is derivable without allocating
 * the buffer — worth avoiding when the caller is sizing up 50 messages.
 */
function decodedByteLength(base64: string): number {
  const len = base64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (base64.endsWith('==')) padding = 2;
  else if (base64.endsWith('=')) padding = 1;
  return Math.floor((len * 3) / 4) - padding;
}

function sanitizeMessageId(messageId: string): string {
  // message ids are uuids, but they reach us from request params elsewhere, so
  // keep the filename derivation total rather than trusting the shape.
  return messageId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function thumbnailPath(messageId: string, index: number): string {
  return path.join(
    THUMBNAIL_ROOT,
    `${sanitizeMessageId(messageId)}_${index}.jpg`,
  );
}

let activeRenders = 0;
const renderWaiters: Array<() => void> = [];

function acquireRenderSlot(): Promise<void> {
  if (activeRenders < THUMBNAIL_RENDER_CONCURRENCY) {
    activeRenders += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    renderWaiters.push(() => {
      activeRenders += 1;
      resolve();
    });
  });
}

function releaseRenderSlot(): void {
  activeRenders = Math.max(0, activeRenders - 1);
  const next = renderWaiters.shift();
  if (next) next();
}

async function encodeThumbnail(base64: string): Promise<Buffer> {
  await acquireRenderSlot();
  try {
    return await sharp(Buffer.from(base64, 'base64'), {
      limitInputPixels: THUMBNAIL_MAX_INPUT_PIXELS,
      failOn: 'error',
    })
      .rotate() // honour EXIF orientation; phone photos are frequently rotated
      .resize(THUMBNAIL_MAX_EDGE, THUMBNAIL_MAX_EDGE, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: THUMBNAIL_QUALITY })
      .toBuffer();
  } finally {
    releaseRenderSlot();
  }
}

/**
 * Render one thumbnail and cache it. `generation` is `invalidations` when the
 * request began: a request that predates an invalidation may hold a deleted
 * message's image, so it renders for itself and caches nothing.
 */
async function renderThumbnail(
  base64: string,
  cachePath: string,
  cacheKey: string,
  generation: number,
): Promise<string | null> {
  if (generation !== invalidations) {
    return encodeThumbnail(base64).then(
      (output) => output.toString('base64'),
      (err) => {
        logger.warn(
          { err, cachePath },
          'Failed to render attachment thumbnail',
        );
        return null;
      },
    );
  }
  const existing = inFlightRenders.get(cacheKey);
  if (existing) return existing;

  // Assigned before the body first resumes, which is when it reads `task`.
  let task!: Promise<string | null>;
  task = (async (): Promise<string | null> => {
    let output: Buffer;
    try {
      output = await encodeThumbnail(base64);
    } catch (err) {
      logger.warn({ err, cachePath }, 'Failed to render attachment thumbnail');
      return null;
    }
    const encoded = output.toString('base64');
    // invalidateThumbnails unregisters the renders of the message it drops.
    const registered = () => inFlightRenders.get(cacheKey) === task;
    if (!registered()) return encoded;
    let tmpPath: string | null = null;
    try {
      await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
      // A unique temp file: a concurrent reader never observes a partial
      // JPEG and two writers never share a temp path.
      tmpPath = `${cachePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.promises.writeFile(tmpPath, output);
      // Check and publish in one synchronous step. invalidateThumbnails runs
      // on this thread too, so it either came first (and unregistered this
      // render) or will find and remove what is published here.
      if (registered()) {
        fs.renameSync(tmpPath, cachePath);
        tmpPath = null;
        memoryCache.set(cacheKey, encoded);
      }
    } catch (err) {
      // The thumbnail in hand is still served, and kept in memory.
      logger.warn({ err, cachePath }, 'Failed to cache attachment thumbnail');
      if (registered()) memoryCache.set(cacheKey, encoded);
    } finally {
      if (tmpPath) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      }
    }
    return encoded;
  })();

  inFlightRenders.set(cacheKey, task);
  try {
    return await task;
  } finally {
    if (inFlightRenders.get(cacheKey) === task) {
      inFlightRenders.delete(cacheKey);
    }
  }
}

/**
 * Replace image payloads with cached thumbnails for one message. An image
 * stored as a file is filled in (its thumbnail, or itself when small) and one
 * whose file is gone is marked `unavailable`; the reference is not sent.
 *
 * Returns the attachments JSON unchanged whenever anything is off-script
 * (unparseable JSON, non-image attachments, sharp failure). Degrading to the
 * original payload keeps a broken thumbnail from hiding a real image.
 */
export async function buildPresentedAttachments(
  messageId: string,
  attachmentsJson: string | null | undefined,
): Promise<string | null | undefined> {
  if (!attachmentsJson) return attachmentsJson;
  const generation = invalidations;

  let parsed: unknown;
  try {
    parsed = JSON.parse(attachmentsJson);
  } catch (err) {
    logger.warn(
      { err, messageId },
      'Failed to parse attachments JSON for thumbnails',
    );
    return attachmentsJson;
  }
  if (!Array.isArray(parsed)) return attachmentsJson;

  const attachments = parsed as StoredAttachment[];
  let replacedAny = false;
  const presented: PresentedAttachment[] = await Promise.all(
    attachments.map(async (att, index) => {
      const ref = storedImageRef(att);
      if (!ref && !isImageAttachment(att)) return att;
      if (ref) replacedAny = true;
      const original = () => inlineStoredImage<PresentedAttachment>(att);
      const originalBytes = ref
        ? ref.bytes
        : decodedByteLength(att.data as string);
      if (
        originalBytes < THUMBNAIL_MIN_SOURCE_BYTES ||
        (ref && !fs.existsSync(storedImagePath(ref.sha256)))
      ) {
        return original();
      }

      const cacheKey = `${sanitizeMessageId(messageId)}_${index}`;
      const cachePath = thumbnailPath(messageId, index);
      let thumb: string | null = memoryCache.get(cacheKey) ?? null;
      if (!thumb) {
        try {
          thumb = (await fs.promises.readFile(cachePath)).toString('base64');
          if (generation === invalidations) memoryCache.set(cacheKey, thumb);
        } catch {
          const { data } = original();
          thumb = data
            ? await renderThumbnail(data, cachePath, cacheKey, generation)
            : null;
        }
      }
      if (!thumb) return original();

      replacedAny = true;
      return {
        ...att,
        ...(ref ? { sha256: undefined, bytes: undefined } : {}),
        data: thumb,
        mimeType: 'image/jpeg',
        hasOriginal: true,
        originalBytes,
      };
    }),
  );

  if (!replacedAny) return attachmentsJson;
  return JSON.stringify(presented);
}

/**
 * Apply thumbnails across a page of messages. Mutating a shallow copy keeps the
 * caller's row shape (and any fields already attached to it) intact.
 */
export async function presentMessagesForWeb<
  T extends { id: string; attachments?: string | null },
>(messages: T[]): Promise<T[]> {
  return Promise.all(
    messages.map(async (message) => {
      const attachments = await buildPresentedAttachments(
        message.id,
        message.attachments,
      );
      if (attachments === message.attachments) return message;
      return { ...message, attachments };
    }),
  );
}

/** Read one stored attachment back at full resolution. */
export function readOriginalAttachment(
  attachmentsJson: string | null | undefined,
  index: number,
): { buffer: Buffer; mimeType: string } | null {
  if (!attachmentsJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(attachmentsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const att = (parsed as StoredAttachment[])[index];
  if (!att) return null;
  const ref = storedImageRef(att);
  if (!ref && !isImageAttachment(att)) return null;
  const buffer = ref
    ? readStoredImage(ref)
    : Buffer.from(att.data as string, 'base64');
  if (!buffer) return null;
  return {
    buffer,
    mimeType: typeof att.mimeType === 'string' ? att.mimeType : 'image/png',
  };
}

/** Drop cached thumbnails for a message whose attachments no longer exist. */
export function invalidateThumbnails(messageId: string): void {
  const prefix = `${sanitizeMessageId(messageId)}_`;
  // `<id>_<index>`, not another id that merely starts with `<id>_`.
  const isOwnKey = (key: string) =>
    key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length));
  invalidations += 1;
  memoryCache.deleteWhere(isOwnKey);
  for (const key of [...inFlightRenders.keys()]) {
    if (isOwnKey(key)) inFlightRenders.delete(key);
  }
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(THUMBNAIL_ROOT);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith('.jpg') || !isOwnKey(name.slice(0, -'.jpg'.length))) {
      continue;
    }
    try {
      fs.unlinkSync(path.join(THUMBNAIL_ROOT, name));
    } catch {
      // Absent cache entry is the normal case; nothing to undo.
    }
  }
}
