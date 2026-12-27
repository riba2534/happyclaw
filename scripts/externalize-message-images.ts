/**
 * Move the images older messages hold inline to files, as new messages have
 * them (src/attachment-store.ts). Never run by the server.
 *
 * From the installation directory:
 *   npx tsx scripts/externalize-message-images.ts           # count only
 *   npx tsx scripts/externalize-message-images.ts --apply   # move them
 *
 * One row at a time: its images are written to data/attachments, read back
 * and compared with what the row holds, and only then does the row change. A
 * row that changed meanwhile is left for the next run. Stopping it at any
 * point loses nothing, and running it again goes on with the rows left.
 *
 * It may run next to a server of a version that stores images as files: each
 * row is its own short transaction, and the server's cleanup leaves files
 * written in the last day alone. Older versions do not show moved images, so
 * finish the upgrade first. SQLite reuses the freed space but the database
 * file only shrinks with a VACUUM, which needs the server stopped.
 */
import path from 'node:path';
import { parseArgs } from 'node:util';

import Database from 'better-sqlite3';

import { maintenanceDataDir } from '../src/data-dir.mjs';

interface Row {
  row_id: number;
  id: string;
  attachments: string;
}

const { values: args } = parseArgs({
  options: { apply: { type: 'boolean', default: false } },
});
const apply = args.apply === true;

const dataDir = maintenanceDataDir();
const dbPath = path.join(dataDir, 'db', 'messages.db');
const attachments = path.join(dataDir, 'attachments');
// This offline tool never signs cookies. Keep even a dry run from creating a
// session secret when attachment-store imports config.ts.
process.env.WEB_SESSION_SECRET ||= 'offline-image-migration';
const { externalizeImages, inlineImageBytes, inlineStoredImages } =
  await import('../src/attachment-store.js');
const db = new Database(dbPath, {
  readonly: !apply,
  fileMustExist: true,
});
db.pragma('busy_timeout = 10000');

const nextRow = db.prepare(
  `SELECT rowid AS row_id, id, attachments FROM messages
   WHERE rowid > ? AND instr(attachments, '"data":') > 0
   ORDER BY rowid LIMIT 1`,
);
// Only the row as it was read: the server may have rewritten it since.
const replaceAttachments = apply
  ? db.prepare(
      'UPDATE messages SET attachments = ? WHERE rowid = ? AND attachments = ?',
    )
  : null;

/** The bytes of the images in a row that can move to files. */
function movableImages(attachmentsJson: string): number[] {
  try {
    const items: unknown = JSON.parse(attachmentsJson);
    if (!Array.isArray(items)) return [];
    return items.flatMap((item) => inlineImageBytes(item)?.length ?? []);
  } catch {
    return [];
  }
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const total = { rows: 0, images: 0, bytes: 0, freed: 0, skipped: 0 };
let after = 0;
for (;;) {
  const row = nextRow.get(after) as Row | undefined;
  if (!row) break;
  after = row.row_id;
  const images = movableImages(row.attachments);
  if (images.length === 0) continue;
  let freed = 0;
  if (replaceAttachments) {
    const stored = externalizeImages(row.attachments);
    // Reads every file back: equal text means every image is intact on disk.
    if (
      stored === row.attachments ||
      inlineStoredImages(stored) !== row.attachments ||
      replaceAttachments.run(stored, row.row_id, row.attachments).changes !== 1
    ) {
      total.skipped += 1;
      console.warn(`跳过消息 ${row.id}：图片没有写成功，或消息刚被改动`);
      continue;
    }
    freed = row.attachments.length - stored.length;
  }
  total.rows += 1;
  total.images += images.length;
  total.bytes += images.reduce((sum, size) => sum + size, 0);
  total.freed += freed;
  if (total.rows % 200 === 0) {
    console.log(`已处理 ${total.rows} 条消息，${mb(total.bytes)} 图片`);
  }
}
db.close();

console.log(
  apply
    ? `完成：${total.rows} 条消息的 ${total.images} 张图片（${mb(total.bytes)}）已移到 ${attachments}，数据库内容减少 ${mb(total.freed)}。`
    : `预演：${total.rows} 条消息的 ${total.images} 张图片（${mb(total.bytes)}）可以移到 ${attachments}。没有改动任何数据，加 --apply 才会执行。`,
);
if (total.skipped > 0) {
  console.log(`跳过 ${total.skipped} 条，可以再运行一次。`);
  process.exitCode = 1;
}
if (apply && total.rows > 0) {
  console.log(
    `数据库文件本身不会变小，腾出的空间会被后续写入复用；要缩小文件，停止服务后对 ${dbPath} 执行 VACUUM。`,
  );
}
