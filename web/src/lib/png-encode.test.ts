import { inflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';

import { canEncodePngInBands, encodePng } from './png-encode';

interface Chunk {
  type: string;
  data: Buffer;
  crcOk: boolean;
}

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readChunks(png: Buffer): Chunk[] {
  expect([...png.subarray(0, 8)]).toEqual([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const chunks: Chunk[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const typed = png.subarray(at + 4, at + 8 + length);
    chunks.push({
      type: typed.subarray(0, 4).toString('latin1'),
      data: Buffer.from(typed.subarray(4)),
      crcOk: crc32(typed) === png.readUInt32BE(at + 8 + length),
    });
    at += 12 + length;
  }
  return chunks;
}

/** The RGB pixels of an 8-bit RGB PNG, undoing every row filter. */
function decodeRgb(png: Buffer) {
  const chunks = readChunks(png);
  const header = chunks[0].data;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const raw = inflateSync(
    Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)),
  );
  const stride = width * 3;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= 3 ? pixels[y * stride + x - 3] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const predicted = filter === 1 ? left : filter === 2 ? up : 0;
      if (filter > 2) throw new Error(`unexpected filter ${filter}`);
      pixels[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return { chunks, header, width, height, pixels };
}

/** RGBA rows where each pixel's colour is a function of its place. */
const colourAt = (x: number, y: number) => [
  (x * 7 + y) & 0xff,
  (y * 13) & 0xff,
  (x ^ y) & 0xff,
];
const rows = (width: number) => (y0: number, count: number) => {
  const data = new Uint8ClampedArray(width * count * 4);
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = colourAt(x, y0 + y);
      data.set([r, g, b, 255], (y * width + x) * 4);
    }
  }
  return data;
};

describe('encodePng', () => {
  test('this runtime can encode in bands', () => {
    expect(canEncodePngInBands()).toBe(true);
  });

  test('a band-by-band image decodes to the same pixels', async () => {
    const width = 37;
    const height = 101;
    const asked: Array<[number, number]> = [];
    const read = rows(width);
    const blob = await encodePng(
      width,
      height,
      (y, count) => {
        asked.push([y, count]);
        return read(y, count);
      },
      16,
    );

    expect(blob.type).toBe('image/png');
    // Bands of 16 rows, the last one short.
    expect(asked).toEqual([
      ...Array.from({ length: 6 }, (_, i) => [i * 16, 16]),
      [96, 5],
    ]);
    const png = decodeRgb(Buffer.from(await blob.arrayBuffer()));
    expect(png.chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(png.chunks.every((c) => c.crcOk)).toBe(true);
    expect([png.width, png.height]).toEqual([width, height]);
    // 8-bit RGB, no interlace.
    expect([...png.header.subarray(8)]).toEqual([8, 2, 0, 0, 0]);
    for (const [x, y] of [
      [0, 0],
      [36, 0],
      [5, 15],
      [5, 16],
      [36, 100],
    ]) {
      const at = (y * width + x) * 3;
      expect([...png.pixels.subarray(at, at + 3)]).toEqual(colourAt(x, y));
    }
  });

  test('a band that fails to read fails the encode', async () => {
    await expect(
      encodePng(
        4,
        8,
        (y) => {
          if (y > 0) throw new Error('canvas lost');
          return new Uint8ClampedArray(4 * 4 * 4);
        },
        4,
      ),
    ).rejects.toThrow('canvas lost');
  });
});
