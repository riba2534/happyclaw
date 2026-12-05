import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzipAsync = promisify(zlib.gzip);
const zstdAsync =
  typeof zlib.zstdCompress === 'function' ? promisify(zlib.zstdCompress) : null;

export type WireEncoding = 'dcz' | 'zstd' | 'gzip';
export type NormalEncoding = 'zstd' | 'gzip';

/** RFC 9842 §4.2 dcz magic prefix: 8 bytes before the 32-byte SHA-256 dict hash. */
export const DCZ_MAGIC = Buffer.from([
  0x5e, 0x2a, 0x4d, 0x18, 0x20, 0x00, 0x00, 0x00,
]);

export const MIN_COMPRESS_BYTES = 4096;
export const DICT_MIN_BYTES = 16 * 1024;
export const DICT_MAX_BYTES = 48 * 1024 * 1024;
export const DICT_POOL_MAX_ENTRIES_PER_SCOPE = 8;
export const DICT_POOL_MAX_BYTES_PER_SCOPE = 48 * 1024 * 1024;
export const DICT_POOL_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const DICT_TTL_MS = 30 * 60 * 1000;
export const REJECTION_LATCH_TTL_MS = 60 * 60 * 1000;
export const ERR_INSPECT_MAX_BYTES = 64 * 1024;
export const GZIP_LEVEL = 3;
export const ZSTD_LEVEL = 3;

export interface Sha256Info {
  digest: Buffer;
  b64: string;
  /** RFC 8941 Structured Field Byte Sequence (`:<base64>:`). */
  sf: string;
}

export function isZstdSupported(): boolean {
  return zstdAsync !== null;
}

export function sha256Info(buf: Buffer): Sha256Info {
  const digest = crypto.createHash('sha256').update(buf).digest();
  const b64 = digest.toString('base64');
  return { digest, b64, sf: `:${b64}:` };
}

export function parseSfBytes(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const match = /^\s*:([A-Za-z0-9+/=]+):\s*$/.exec(value);
  return match ? match[1] : null;
}

/**
 * Routes whose POST request bodies carry large repeatable conversation payloads
 * and whose gateways support Content-Encoding (gzip / zstd / RFC 9842 dcz).
 */
export function isCompressibleRoute(pathname: string): boolean {
  if (
    pathname.endsWith('/v1/messages') ||
    pathname.endsWith('/v1/messages/count_tokens')
  ) {
    return true;
  }
  if (
    pathname.endsWith('/responses') ||
    pathname.endsWith('/chat/completions')
  ) {
    return true;
  }
  if (
    /\/v1(?:beta)?\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/.test(
      pathname,
    )
  ) {
    return true;
  }
  return false;
}

function strideForLength(len: number): number {
  if (len <= 256 * 1024) return 1024;
  if (len <= 2 * 1024 * 1024) return 4096;
  if (len <= 16 * 1024 * 1024) return 16384;
  return 65536;
}

function extractAnchors(buf: Buffer, stride: number): Set<string> {
  const anchors = new Set<string>();
  const len = buf.length;
  const cap = Math.min(512, stride >> 1);
  for (let pos = 0; pos + 64 <= len; pos += stride) {
    let a = pos;
    const lim = Math.min(len - 64, pos + cap);
    if (lim > pos) {
      const i1 = buf.indexOf('{"', pos);
      if (i1 !== -1 && i1 <= lim) a = i1;
      else {
        const i2 = buf.indexOf('\\n', pos);
        if (i2 !== -1 && i2 <= lim) a = i2;
      }
    }
    anchors.add(buf.toString('latin1', a, a + 64));
  }
  return anchors;
}

function commonPrefixLen(a: Buffer, b: Buffer): number {
  const minLen = Math.min(a.length, b.length);
  let pos = 0;
  while (
    pos + 4096 <= minLen &&
    a.subarray(pos, pos + 4096).equals(b.subarray(pos, pos + 4096))
  ) {
    pos += 4096;
  }
  while (
    pos + 256 <= minLen &&
    a.subarray(pos, pos + 256).equals(b.subarray(pos, pos + 256))
  ) {
    pos += 256;
  }
  return pos;
}

export interface DictEntry {
  id: string;
  digest: Buffer;
  body: Buffer;
  stride: number;
  anchors: Set<string>;
  size: number;
  storedAt: number;
  lastUsedAt: number;
}

interface ScopePool {
  entries: Map<string, DictEntry>;
  totalBytes: number;
}

export interface DictPoolOptions {
  maxEntriesPerScope?: number;
  maxBytesPerScope?: number;
  maxTotalBytes?: number;
  ttlMs?: number;
  minBytes?: number;
  maxBytes?: number;
  now?: () => number;
}

/**
 * Bounded LRU dictionary pool for RFC 9842 `dcz`, strictly isolated by scope
 * (`${origin}\0${authDigest}`) so distinct credentials or users never share
 * plaintext request histories.
 */
export class DictPool {
  private readonly scopes = new Map<string, ScopePool>();
  private totalBytes = 0;
  private readonly maxEntriesPerScope: number;
  private readonly maxBytesPerScope: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private readonly minBytes: number;
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(opts: DictPoolOptions = {}) {
    this.maxEntriesPerScope =
      opts.maxEntriesPerScope ?? DICT_POOL_MAX_ENTRIES_PER_SCOPE;
    this.maxBytesPerScope =
      opts.maxBytesPerScope ?? DICT_POOL_MAX_BYTES_PER_SCOPE;
    this.maxTotalBytes = opts.maxTotalBytes ?? DICT_POOL_MAX_TOTAL_BYTES;
    this.ttlMs = opts.ttlMs ?? DICT_TTL_MS;
    this.minBytes = opts.minBytes ?? DICT_MIN_BYTES;
    this.maxBytes = opts.maxBytes ?? DICT_MAX_BYTES;
    this.now = opts.now ?? (() => Date.now());
  }

  private pruneScope(scope: string, now: number): ScopePool | null {
    const pool = this.scopes.get(scope);
    if (!pool) return null;
    for (const [id, entry] of pool.entries) {
      if (now - entry.storedAt > this.ttlMs) {
        pool.entries.delete(id);
        pool.totalBytes -= entry.size;
        this.totalBytes -= entry.size;
      }
    }
    if (pool.entries.size === 0) {
      this.scopes.delete(scope);
      return null;
    }
    return pool;
  }

  private evictGlobally(): void {
    while (this.totalBytes > this.maxTotalBytes && this.scopes.size > 0) {
      let oldestScope: string | null = null;
      let oldestKey: string | null = null;
      let oldestUsed = Infinity;
      for (const [scope, pool] of this.scopes) {
        for (const [key, entry] of pool.entries) {
          if (entry.lastUsedAt < oldestUsed) {
            oldestUsed = entry.lastUsedAt;
            oldestScope = scope;
            oldestKey = key;
          }
        }
      }
      if (!oldestScope || !oldestKey) break;
      this.delete(oldestScope, oldestKey);
    }
  }

  put(scope: string, body: Buffer, digest: Buffer, b64: string): void {
    if (body.length < this.minBytes || body.length > this.maxBytes) return;
    if (
      body.length > this.maxBytesPerScope ||
      body.length > this.maxTotalBytes
    ) {
      return;
    }
    const now = this.now();
    let pool = this.pruneScope(scope, now);
    if (!pool) {
      pool = { entries: new Map(), totalBytes: 0 };
      this.scopes.set(scope, pool);
    }
    const existing = pool.entries.get(b64);
    if (existing) {
      pool.entries.delete(b64);
      existing.storedAt = now;
      existing.lastUsedAt = now;
      pool.entries.set(b64, existing);
      return;
    }
    const stride = strideForLength(body.length);
    const entry: DictEntry = {
      id: b64,
      digest,
      body,
      stride,
      anchors: extractAnchors(body, stride),
      size: body.length,
      storedAt: now,
      lastUsedAt: now,
    };
    pool.entries.set(b64, entry);
    pool.totalBytes += entry.size;
    this.totalBytes += entry.size;
    while (
      pool.entries.size > this.maxEntriesPerScope ||
      pool.totalBytes > this.maxBytesPerScope
    ) {
      const oldestKey = pool.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = pool.entries.get(oldestKey)!;
      pool.entries.delete(oldestKey);
      pool.totalBytes -= oldest.size;
      this.totalBytes -= oldest.size;
    }
    this.evictGlobally();
  }

  pickBest(scope: string, raw: Buffer): DictEntry | null {
    const now = this.now();
    const pool = this.pruneScope(scope, now);
    if (!pool || pool.entries.size === 0) return null;
    const byStride = new Map<number, Set<string>>();
    let best: DictEntry | null = null;
    let bestScore = 0;
    for (const entry of pool.entries.values()) {
      const prefix = commonPrefixLen(raw, entry.body);
      let rawAnchors = byStride.get(entry.stride);
      if (!rawAnchors) {
        rawAnchors = extractAnchors(raw, entry.stride);
        byStride.set(entry.stride, rawAnchors);
      }
      let hits = 0;
      for (const anchor of rawAnchors) {
        if (entry.anchors.has(anchor)) hits++;
      }
      if (prefix < 4096 && hits < 3) continue;
      const score = Math.max(prefix, hits * entry.stride);
      if (
        score > bestScore ||
        (score === bestScore && best && entry.storedAt >= best.storedAt)
      ) {
        bestScore = score;
        best = entry;
      }
    }
    if (best) {
      best.lastUsedAt = now;
      pool.entries.delete(best.id);
      pool.entries.set(best.id, best);
    }
    return best;
  }

  delete(scope: string, b64: string): void {
    const pool = this.scopes.get(scope);
    if (!pool) return;
    const entry = pool.entries.get(b64);
    if (!entry) return;
    pool.entries.delete(b64);
    pool.totalBytes -= entry.size;
    this.totalBytes -= entry.size;
    if (pool.entries.size === 0) this.scopes.delete(scope);
  }

  clearScope(scope: string): void {
    const pool = this.scopes.get(scope);
    if (!pool) return;
    this.totalBytes -= pool.totalBytes;
    this.scopes.delete(scope);
  }

  clearOrigin(origin: string): void {
    const prefix = `${origin}\0`;
    for (const scope of Array.from(this.scopes.keys())) {
      if (scope === origin || scope.startsWith(prefix)) {
        this.clearScope(scope);
      }
    }
  }

  pruneAll(): void {
    const now = this.now();
    for (const scope of Array.from(this.scopes.keys())) {
      this.pruneScope(scope, now);
    }
  }

  summary(): { scopes: number; entries: number; bytes: number } {
    this.pruneAll();
    let entries = 0;
    for (const pool of this.scopes.values()) entries += pool.entries.size;
    return { scopes: this.scopes.size, entries, bytes: this.totalBytes };
  }
}

/**
 * Remembers encodings an upstream origin explicitly rejected, with a TTL so
 * upgraded gateways automatically recover without a HappyClaw restart.
 */
export class OriginRejectionTracker {
  private readonly maps: Record<WireEncoding, Map<string, number>> = {
    dcz: new Map(),
    zstd: new Map(),
    gzip: new Map(),
  };
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? REJECTION_LATCH_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  isRejected(origin: string, enc: WireEncoding): boolean {
    const map = this.maps[enc];
    const expiresAt = map.get(origin);
    if (expiresAt === undefined) return false;
    if (this.now() >= expiresAt) {
      map.delete(origin);
      return false;
    }
    return true;
  }

  markRejected(origin: string, enc: WireEncoding): void {
    this.maps[enc].set(origin, this.now() + this.ttlMs);
  }

  clear(): void {
    this.maps.dcz.clear();
    this.maps.zstd.clear();
    this.maps.gzip.clear();
  }
}

export async function compressBuffer(
  raw: Buffer,
  encoding: NormalEncoding,
): Promise<Buffer | null> {
  if (encoding === 'gzip') {
    return gzipAsync(raw, { level: GZIP_LEVEL });
  }
  if (encoding === 'zstd' && zstdAsync) {
    return zstdAsync(raw, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
    });
  }
  return null;
}

export async function compressDcz(
  raw: Buffer,
  dictEntry: DictEntry,
): Promise<Buffer | null> {
  if (!zstdAsync) return null;
  const windowLog = Math.min(
    27,
    Math.max(
      23,
      Math.ceil(Math.log2(Math.max(1, dictEntry.body.length * 1.25))),
    ),
  );
  const hashLog = Math.min(
    24,
    Math.max(17, Math.ceil(Math.log2(Math.max(1, dictEntry.body.length)))),
  );
  const payload = await zstdAsync(raw, {
    dictionary: dictEntry.body,
    params: {
      [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
      [zlib.constants.ZSTD_c_windowLog]: windowLog,
      [zlib.constants.ZSTD_c_hashLog]: hashLog,
      [zlib.constants.ZSTD_c_checksumFlag]: 1,
    },
  });
  return Buffer.concat([DCZ_MAGIC, dictEntry.digest, payload]);
}

export type EncodingRejectionVerdict = 'explicit' | 'ambiguous' | null;

/**
 * Classifies a 400/415 response as an unsupported Content-Encoding rejection:
 * - `explicit`: safe to latch per origin (until TTL)
 * - `ambiguous`: generic 415; retry this one request as identity without latching
 * - `null`: ordinary upstream API error; return unchanged
 */
export function classifyEncodingRejection(
  status: number,
  text: string,
  sentEnc: WireEncoding,
  headers: Headers,
): EncodingRejectionVerdict {
  if (status !== 400 && status !== 415) return null;
  const s = (text || '').toLowerCase();
  const negative =
    /\b(unsupported|unknown|unrecognized|not\s+supported|not\s+implemented|cannot\s+decode)\b/.test(
      s,
    );
  const encodingWord =
    /\bcontent[-_ ]?encoding\b|\b(encoding|compression|compressed)\b/.test(s);
  if (/\bcontent[-_ ]?encoding\b/.test(s)) return 'explicit';
  if (negative && encodingWord) return 'explicit';
  if (status !== 415) return null;
  if (headers.has('accept-encoding')) return 'explicit';
  const name = new RegExp(`\\b${sentEnc}\\b`).test(s);
  if (negative && name) return 'explicit';
  return 'ambiguous';
}

export interface UpstreamAttemptInput {
  headers: Headers;
  body: Buffer;
  encoding: WireEncoding | null;
}

export interface ForwardCompressedResult {
  response: Response;
  /** Buffered error text when we inspected a 400/415 that was NOT an encoding rejection. */
  bufferedBody?: Uint8Array;
  encodingUsed: WireEncoding | null;
  wireBytes: number;
}

export interface ForwardCompressedContext {
  origin: string;
  /** `${origin}\0${authDigest}` for per-credential dictionary isolation. */
  dictScope: string;
  baseHeaders: Headers;
  rawBody: Buffer;
  dictPool: DictPool;
  rejections: OriginRejectionTracker;
  minBytes?: number;
  dictMinBytes?: number;
  dictMaxBytes?: number;
  send: (attempt: UpstreamAttemptInput) => Promise<Response>;
}

function buildWireHeaders(
  baseHeaders: Headers,
  enc: WireEncoding | null,
  opts: { dictId?: string; bodySf?: string; offerDict?: boolean } = {},
): Headers {
  const headers = new Headers(baseHeaders);
  headers.delete('content-encoding');
  headers.delete('available-dictionary');
  headers.delete('x-dict-body-digest');
  headers.delete('x-dict-offer');
  headers.delete('content-length');
  if (enc) headers.set('content-encoding', enc);
  if (enc === 'dcz' && opts.dictId && opts.bodySf) {
    headers.set('available-dictionary', `:${opts.dictId}:`);
    headers.set('x-dict-body-digest', opts.bodySf);
  }
  if (opts.offerDict) headers.set('x-dict-offer', '1');
  return headers;
}

async function readBoundedErrorBody(
  response: Response,
  maxBytes = ERR_INSPECT_MAX_BYTES,
): Promise<{ overflow: boolean; bytes: Uint8Array }> {
  if (!response.body) {
    return { overflow: false, bytes: new Uint8Array(0) };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { overflow: true, bytes: new Uint8Array(0) };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { overflow: false, bytes: out };
}

async function inspectRejection(
  response: Response,
  sentEnc: WireEncoding,
): Promise<{
  rejected: boolean;
  ambiguous: boolean;
  bufferedBody?: Uint8Array;
}> {
  if (response.status !== 400 && response.status !== 415) {
    return { rejected: false, ambiguous: false };
  }
  // Clone before inspecting so an oversized 400/415 can still stream intact.
  const cloned = response.clone();
  const { overflow, bytes } = await readBoundedErrorBody(cloned);
  if (overflow) return { rejected: false, ambiguous: false };
  const text = Buffer.from(bytes).toString('utf8');
  const verdict = classifyEncodingRejection(
    response.status,
    text,
    sentEnc,
    response.headers,
  );
  if (verdict !== null) {
    // Discard the rejected response body before retrying.
    await response.body?.cancel().catch(() => {});
    return { rejected: true, ambiguous: verdict === 'ambiguous' };
  }
  // Ordinary API error: consume original body and hand the buffered bytes back.
  await response.body?.cancel().catch(() => {});
  return { rejected: false, ambiguous: false, bufferedBody: bytes };
}

function maybeKeepDict(
  dictPool: DictPool,
  dictScope: string,
  response: Response,
  rawBody: Buffer,
  bodyHash: Sha256Info | null,
): void {
  if (!bodyHash) return;
  const keptB64 = parseSfBytes(response.headers.get('x-dict-kept'));
  if (keptB64 && keptB64 === bodyHash.b64) {
    dictPool.put(dictScope, rawBody, bodyHash.digest, bodyHash.b64);
  }
}

/**
 * Sends a compressible POST request body along the fallback chain:
 * `dcz` → `zstd` → `gzip` → identity.
 */
export async function forwardCompressedRequest(
  ctx: ForwardCompressedContext,
): Promise<ForwardCompressedResult> {
  const minBytes = ctx.minBytes ?? MIN_COMPRESS_BYTES;
  const dictMinBytes = ctx.dictMinBytes ?? DICT_MIN_BYTES;
  const dictMaxBytes = ctx.dictMaxBytes ?? DICT_MAX_BYTES;
  const raw = ctx.rawBody;

  const rawChain: NormalEncoding[] = zstdAsync ? ['zstd', 'gzip'] : ['gzip'];
  const chain = rawChain.filter(
    (enc) => !ctx.rejections.isRejected(ctx.origin, enc),
  );

  if (raw.length < minBytes || chain.length === 0) {
    const response = await ctx.send({
      headers: buildWireHeaders(ctx.baseHeaders, null),
      body: raw,
      encoding: null,
    });
    return { response, encodingUsed: null, wireBytes: raw.length };
  }

  const cache = new Map<NormalEncoding, Buffer | null>();
  const encodeFor = async (enc: NormalEncoding): Promise<Buffer | null> => {
    if (cache.has(enc)) return cache.get(enc) ?? null;
    let out: Buffer | null = null;
    try {
      const comp = await compressBuffer(raw, enc);
      if (comp && comp.length < raw.length) out = comp;
    } catch {
      out = null;
    }
    cache.set(enc, out);
    return out;
  };

  let offerDict =
    Boolean(zstdAsync) &&
    chain[0] === 'zstd' &&
    !ctx.rejections.isRejected(ctx.origin, 'dcz') &&
    raw.length >= dictMinBytes &&
    raw.length <= dictMaxBytes;
  const bodyHash = offerDict ? sha256Info(raw) : null;
  let skipToIdentity = false;

  if (offerDict && bodyHash) {
    const picked = ctx.dictPool.pickBest(ctx.dictScope, raw);
    let dczFrame: Buffer | null = null;
    if (picked) {
      try {
        const frame = await compressDcz(raw, picked);
        if (frame && frame.length < raw.length) {
          if (frame.length < raw.length * 0.15) {
            dczFrame = frame;
          } else {
            const z = await encodeFor('zstd');
            if (!z || frame.length < z.length) dczFrame = frame;
          }
        }
      } catch {
        dczFrame = null;
      }
    }
    if (dczFrame && picked) {
      const response = await ctx.send({
        headers: buildWireHeaders(ctx.baseHeaders, 'dcz', {
          dictId: picked.id,
          bodySf: bodyHash.sf,
          offerDict: true,
        }),
        body: dczFrame,
        encoding: 'dcz',
      });
      if (
        response.status === 400 &&
        (response.headers.get('x-dict-miss') ?? '').trim() === '1'
      ) {
        await response.body?.cancel().catch(() => {});
        ctx.dictPool.delete(ctx.dictScope, picked.id);
      } else {
        const verdict = await inspectRejection(response, 'dcz');
        if (!verdict.rejected) {
          maybeKeepDict(ctx.dictPool, ctx.dictScope, response, raw, bodyHash);
          return {
            response,
            bufferedBody: verdict.bufferedBody,
            encodingUsed: 'dcz',
            wireBytes: dczFrame.length,
          };
        }
        if (verdict.ambiguous) {
          skipToIdentity = true;
        } else {
          ctx.rejections.markRejected(ctx.origin, 'dcz');
          ctx.dictPool.clearOrigin(ctx.origin);
        }
        offerDict = false;
      }
    }
  }

  for (const enc of skipToIdentity ? [] : chain) {
    if (ctx.rejections.isRejected(ctx.origin, enc)) continue;
    const wire = await encodeFor(enc);
    if (!wire) break;
    const response = await ctx.send({
      headers: buildWireHeaders(ctx.baseHeaders, enc, { offerDict }),
      body: wire,
      encoding: enc,
    });
    const verdict = await inspectRejection(response, enc);
    if (!verdict.rejected) {
      if (offerDict) {
        maybeKeepDict(ctx.dictPool, ctx.dictScope, response, raw, bodyHash);
      }
      return {
        response,
        bufferedBody: verdict.bufferedBody,
        encodingUsed: enc,
        wireBytes: wire.length,
      };
    }
    if (verdict.ambiguous) break;
    ctx.rejections.markRejected(ctx.origin, enc);
    offerDict = false;
  }

  const response = await ctx.send({
    headers: buildWireHeaders(ctx.baseHeaders, null),
    body: raw,
    encoding: null,
  });
  return { response, encodingUsed: null, wireBytes: raw.length };
}
