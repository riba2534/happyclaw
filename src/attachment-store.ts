/**
 * The bytes of message images, kept out of the database.
 *
 * `messages.attachments` used to hold every image as base64, which made up
 * most of a long-lived database and went through the WAL with each write. A
 * row written now names a file instead: the image item keeps its other fields
 * and has `sha256` and `bytes` in the place of `data`:
 *
 *   {"type":"image","sha256":"<64 hex>","bytes":48213,"mimeType":"image/png"}
 *
 * The file is data/attachments/<first two hex>/<sha256>, owner-only and
 * shared by every message with the same image. db.ts applies this when it
 * writes a row (externalizeImages); rows with inline `data` stay as they are
 * and stay readable. Readers pass the JSON on untouched and only the ones
 * that need the picture read the file. A reader that does not know the
 * reference (an older version after a rollback) sees an image without `data`,
 * which it skips. A missing file makes that one image unavailable, never the
 * message or its turn.
 *
 * Files are removed by sweepUnreferencedImages only. Writing a row that
 * names a file renews the file's mtime, and the sweep leaves alone what is
 * newer than its grace period, so it cannot take a file whose row it had not
 * seen yet.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from './config.js';
import { logger } from './logger.js';

const SHA256_RE = /^[0-9a-f]{64}$/;
const PREFIX_RE = /^[0-9a-f]{2}$/;

/** What finds a reference in raw attachments JSON without parsing it. */
export const STORED_IMAGE_MARKER = '"sha256":"';
const STORED_IMAGE_IN_JSON_RE = /"sha256":"([0-9a-f]{64})"/g;

export interface StoredImageRef {
  sha256: string;
  bytes: number;
}

// Resolved per call, not on import: many tests mock config.js without it.
function attachmentsRoot(): string {
  return path.join(DATA_DIR, 'attachments');
}

export function storedImagePath(sha256: string): string {
  return path.join(attachmentsRoot(), sha256.slice(0, 2), sha256);
}

/** The file an attachment item names, or null for any other item. */
export function storedImageRef(item: unknown): StoredImageRef | null {
  if (!item || typeof item !== 'object') return null;
  const { type, data, sha256, bytes } = item as Record<string, unknown>;
  return type === 'image' &&
    data === undefined &&
    typeof sha256 === 'string' &&
    SHA256_RE.test(sha256) &&
    typeof bytes === 'number'
    ? { sha256, bytes }
    : null;
}

/** Every file named by one attachments JSON. */
export function storedImagesInJson(attachmentsJson: string): string[] {
  return [...attachmentsJson.matchAll(STORED_IMAGE_IN_JSON_RE)].map(
    (match) => match[1],
  );
}

/** Renew the mtime of a complete stored file; false when there is none. */
function touchStoredImage(ref: StoredImageRef): boolean {
  const target = storedImagePath(ref.sha256);
  try {
    if (fs.statSync(target).size !== ref.bytes) return false;
    const now = new Date();
    fs.utimesSync(target, now, now);
    return true;
  } catch {
    return false;
  }
}

/**
 * Store an image under its hash. The file is the only copy once the row is
 * written, so it is flushed before it gets its name.
 */
export function storeImage(bytes: Buffer): StoredImageRef {
  const ref = {
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  };
  if (touchStoredImage(ref)) return ref;
  const target = storedImagePath(ref.sha256);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return ref;
}

/** The bytes of a stored image, or null when the file is gone or cut short. */
export function readStoredImage(ref: StoredImageRef): Buffer | null {
  try {
    const bytes = fs.readFileSync(storedImagePath(ref.sha256));
    return bytes.length === ref.bytes ? bytes : null;
  } catch {
    return null;
  }
}

function parseItems(attachmentsJson: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(attachmentsJson);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The image bytes of an inline item, or null when it must stay inline. */
export function inlineImageBytes(item: unknown): Buffer | null {
  if (!item || typeof item !== 'object') return null;
  const { type, data } = item as Record<string, unknown>;
  if (type !== 'image' || typeof data !== 'string' || !data) return null;
  const bytes = Buffer.from(data, 'base64');
  // Only what reads back as the same string: not a data: URL, not damaged
  // base64 the readers may still make something of.
  return bytes.length > 0 && bytes.toString('base64') === data ? bytes : null;
}

/** `item` with `key` replaced, in its place, by the entries of `fields`. */
function replaceKey(
  item: object,
  key: string,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(item).flatMap(([name, value]) =>
      name === key ? Object.entries(fields) : [[name, value]],
    ),
  );
}

/**
 * The attachments JSON to store: each inline image moved to its file. An
 * image that cannot be written stays inline, so a full disk or a bad
 * permission never loses it or the message.
 */
export function externalizeImages(attachmentsJson: string): string {
  if (
    !attachmentsJson.includes('"data":') &&
    !attachmentsJson.includes(STORED_IMAGE_MARKER)
  ) {
    return attachmentsJson;
  }
  const items = parseItems(attachmentsJson);
  if (!items) return attachmentsJson;
  let changed = false;
  const stored = items.map((item) => {
    try {
      const known = storedImageRef(item);
      if (known) {
        // Copied from another row, which may be deleted before the next sweep.
        touchStoredImage(known);
        return item;
      }
      const bytes = inlineImageBytes(item);
      if (!bytes) return item;
      const ref = storeImage(bytes);
      changed = true;
      return replaceKey(item as object, 'data', { ...ref });
    } catch (err) {
      logger.warn({ err }, 'Failed to store a message image as a file');
      return item;
    }
  });
  return changed ? JSON.stringify(stored) : attachmentsJson;
}

/**
 * An attachment item with its picture in `data` again. A stored image whose
 * file is gone becomes `{type, unavailable: true, …}`; any other item is
 * returned as it is.
 */
export function inlineStoredImage<T>(item: T): T {
  const ref = storedImageRef(item);
  if (!ref) return item;
  const image = readStoredImage(ref);
  const { bytes: _size, ...rest } = item as Record<string, unknown>;
  return replaceKey(
    rest,
    'sha256',
    image ? { data: image.toString('base64') } : { unavailable: true },
  ) as T;
}

/** Attachments JSON with every stored image inline again. */
export function inlineStoredImages<T extends string | null | undefined>(
  attachmentsJson: T,
): T | string {
  if (!attachmentsJson?.includes(STORED_IMAGE_MARKER)) return attachmentsJson;
  const items = parseItems(attachmentsJson);
  return items ? JSON.stringify(items.map(inlineStoredImage)) : attachmentsJson;
}

/** How long an image no row names is kept. */
export const UNREFERENCED_IMAGE_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Delete the files no message names any more. `collectReferenced` reads the
 * names in use and may take its time: a row written meanwhile renewed the
 * mtime of its file, which is checked again in the same step as the removal.
 * It returns null when it did not see every row; nothing is deleted then.
 */
export async function sweepUnreferencedImages(options: {
  collectReferenced: () => Promise<Set<string> | null>;
  shouldStop?: () => boolean;
  now?: number;
}): Promise<{ removed: number; bytes: number }> {
  const result = { removed: 0, bytes: 0 };
  const root = attachmentsRoot();
  const cutoff = (options.now ?? Date.now()) - UNREFERENCED_IMAGE_GRACE_MS;
  const expired: Array<{ name: string; file: string }> = [];
  let prefixes: string[];
  try {
    prefixes = await fs.promises.readdir(root);
  } catch {
    return result; // no image was ever stored
  }
  for (const prefix of prefixes) {
    if (!PREFIX_RE.test(prefix)) continue;
    const dir = path.join(root, prefix);
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      // Stored images and the temp files of a write that was cut off.
      if (!SHA256_RE.test(name) && !name.endsWith('.tmp')) continue;
      const file = path.join(dir, name);
      const stat = await fs.promises.lstat(file).catch(() => null);
      if (stat?.isFile() && stat.mtimeMs < cutoff) expired.push({ name, file });
    }
  }
  if (expired.length === 0) return result;
  const referenced = await options.collectReferenced();
  if (!referenced) return result;
  for (const { name, file } of expired) {
    if (options.shouldStop?.()) break;
    if (referenced.has(name)) continue;
    try {
      const stat = fs.lstatSync(file);
      if (stat.mtimeMs >= cutoff) continue;
      fs.unlinkSync(file);
      result.removed += 1;
      result.bytes += stat.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn({ err, file }, 'Failed to remove an unreferenced image');
      }
    }
    // One file per tick: a first sweep may have thousands.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return result;
}
