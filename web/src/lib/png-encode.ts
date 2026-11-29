// A PNG encoder fed a band of rows at a time, so an image taller than any one
// canvas allows (iOS caps a canvas at about 16.7M pixels) is still one file.
// Rows go out as opaque 8-bit RGB through the browser's own zlib
// (CompressionStream 'deflate', the zlib format PNG requires).

const SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      c = CRC_TABLE[(c ^ part[i]) & 0xff] ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** A chunk as its length and type, data, and CRC. */
function chunk(type: string, data: Uint8Array<ArrayBuffer>): BlobPart[] {
  const head = new Uint8Array(8);
  const view = new DataView(head.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) head[4 + i] = type.charCodeAt(i);
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, crc32([head.subarray(4), data]));
  return [head, data, tail];
}

/** Whether this browser can encode a PNG band by band. */
export function canEncodePngInBands(): boolean {
  return typeof CompressionStream === 'function';
}

/** RGBA for `count` rows from row `y` down, `width × count × 4` bytes. */
export type ReadRows = (
  y: number,
  count: number,
) => Uint8ClampedArray | Promise<Uint8ClampedArray>;

/**
 * A `width × height` PNG of the rows `readRows` gives, `bandRows` at a time.
 * Alpha is dropped: the rows must be opaque. Each row is Sub-filtered, which
 * turns the runs of one colour a rendered card is mostly made of into zeros.
 */
export async function encodePng(
  width: number,
  height: number,
  readRows: ReadRows,
  bandRows = 1024,
): Promise<Blob> {
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const compressed = new Response(stream.readable).arrayBuffer();
  // An aborted encode rejects this too; the caller hears of it once, below.
  compressed.catch(() => undefined);
  const stride = width * 3 + 1;

  try {
    for (let y = 0; y < height; y += bandRows) {
      const count = Math.min(bandRows, height - y);
      const rgba = await readRows(y, count);
      const out = new Uint8Array(count * stride);
      for (let row = 0; row < count; row += 1) {
        let i = row * width * 4;
        let j = row * stride;
        out[j] = 1; // Sub
        j += 1;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let x = 0; x < width; x += 1, i += 4, j += 3) {
          out[j] = (rgba[i] - r) & 0xff;
          out[j + 1] = (rgba[i + 1] - g) & 0xff;
          out[j + 2] = (rgba[i + 2] - b) & 0xff;
          r = rgba[i];
          g = rgba[i + 1];
          b = rgba[i + 2];
        }
      }
      await writer.write(out);
    }
    await writer.close();
  } catch (err) {
    await writer.abort(err).catch(() => undefined);
    throw err;
  }

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  return new Blob(
    [
      SIGNATURE,
      ...chunk('IHDR', header),
      ...chunk('IDAT', new Uint8Array(await compressed)),
      ...chunk('IEND', new Uint8Array(0)),
    ],
    { type: 'image/png' },
  );
}
