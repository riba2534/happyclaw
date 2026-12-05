import http from 'node:http';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import {
  requestCompressionActive,
  requestCompressionEligible,
} from '../shared/model-providers.js';
import {
  DCZ_MAGIC,
  DictPool,
  OriginRejectionTracker,
  classifyEncodingRejection,
  forwardCompressedRequest,
  isCompressibleRoute,
  isZstdSupported,
  sha256Info,
} from '../src/request-compression-gateway/compression.js';
import {
  buildUpstreamUrl,
  createRequestCompressionGatewayApp,
} from '../src/request-compression-gateway/gateway.js';
import {
  REQUEST_COMPRESSION_GATEWAY_ROUTE,
  RequestCompressionRunnerLease,
  clearAllRequestCompressionTokensForTests,
  resolveRequestCompressionLaunchConfig,
  resolveRequestCompressionToken,
  resolveUpstreamAuthHeader,
} from '../src/request-compression-gateway/runner-tokens.js';

describe('requestCompressionEligible & route matching', () => {
  test('only remote http(s) non-Anthropic endpoints are eligible', () => {
    expect(requestCompressionEligible('https://relay.example.com')).toBe(true);
    expect(
      requestCompressionEligible('https://relay.example.com/anthropic'),
    ).toBe(true);
    expect(requestCompressionEligible('http://relay.example.com:8080')).toBe(
      true,
    );

    expect(requestCompressionEligible('https://api.anthropic.com')).toBe(false);
    expect(requestCompressionEligible('http://127.0.0.1:18090')).toBe(false);
    expect(requestCompressionEligible('http://127.0.0.2:8080')).toBe(false);
    expect(requestCompressionEligible('http://localhost:3425')).toBe(false);
    expect(requestCompressionEligible('http://[::1]:3425')).toBe(false);
    expect(requestCompressionEligible('http://host.docker.internal:3000')).toBe(
      false,
    );
    expect(
      requestCompressionEligible('http://happyclaw-codex-gateway.internal'),
    ).toBe(false);
    expect(requestCompressionEligible('')).toBe(false);
    expect(requestCompressionEligible('not-a-url')).toBe(false);

    expect(requestCompressionActive('auto', 'https://relay.example.com')).toBe(
      true,
    );
    expect(requestCompressionActive('off', 'https://relay.example.com')).toBe(
      false,
    );
    expect(requestCompressionActive('auto', 'http://127.0.0.1:18090')).toBe(
      false,
    );
  });

  test('compressible routes cover Anthropic, OpenAI and Gemini generation RPCs', () => {
    for (const p of [
      '/v1/messages',
      '/anthropic/v1/messages',
      '/v1/messages/count_tokens',
      '/v1/responses',
      '/v1/chat/completions',
      '/v1beta/models/gemini-4-neon:generateContent',
      '/v1/models/gemini-4-neon:streamGenerateContent',
    ]) {
      expect(isCompressibleRoute(p), p).toBe(true);
    }
    for (const p of [
      '/v1/models',
      '/me/usage',
      '/v1beta/models/gemini-4-neon:countTokens',
      '/health',
    ]) {
      expect(isCompressibleRoute(p), p).toBe(false);
    }
  });
});

describe('runner lease & launch config rewriting', () => {
  afterEach(() => {
    clearAllRequestCompressionTokensForTests();
  });

  test('rewrites eligible third-party config and hides real upstream key', () => {
    const lease = new RequestCompressionRunnerLease({
      kind: 'container',
      groupFolder: 'main',
      agentId: 'agent-1',
    });
    const base = {
      anthropicBaseUrl: 'https://relay.example.com/api',
      anthropicAuthToken: 'Bearer secret-upstream-key',
      anthropicApiKey: 'legacy-key',
      requestCompression: 'auto' as const,
    };
    const { config, active } = resolveRequestCompressionLaunchConfig(
      base,
      'container',
      lease,
      'prov-1',
    );
    expect(active).toBe(true);
    expect(config.anthropicBaseUrl).toMatch(
      /^http:\/\/host\.docker\.internal:\d+\/gateway\/compress$/,
    );
    expect(config.anthropicAuthToken).toMatch(/^hccmp_/);
    expect(config.anthropicAuthToken).not.toContain('secret-upstream-key');
    expect(config.anthropicApiKey).toBe('');
    expect(config.anthropicAuthMode).toBe('x-api-key');

    const grant = resolveRequestCompressionToken(config.anthropicAuthToken);
    expect(grant).toMatchObject({
      providerId: 'prov-1',
      upstreamBaseUrl: 'https://relay.example.com/api',
      upstreamAuth: {
        name: 'authorization',
        value: 'Bearer secret-upstream-key',
      },
    });

    lease.revoke();
    expect(
      resolveRequestCompressionToken(config.anthropicAuthToken),
    ).toBeNull();
  });

  test('resolves x-api-key vs bearer auth styles consistently with buildClaudeEnvLines', () => {
    expect(
      resolveUpstreamAuthHeader({
        anthropicBaseUrl: 'https://relay.example.com',
        anthropicAuthToken: 'raw-key',
      }),
    ).toEqual({ name: 'x-api-key', value: 'raw-key' });
    expect(
      resolveUpstreamAuthHeader({
        anthropicBaseUrl: 'https://relay.example.com',
        anthropicAuthToken: 'raw-key',
        anthropicAuthMode: 'bearer',
      }),
    ).toEqual({ name: 'authorization', value: 'Bearer raw-key' });
    expect(
      resolveUpstreamAuthHeader({
        anthropicBaseUrl: 'https://relay.example.com',
        anthropicAuthToken: 'Bearer already-prefixed',
        anthropicAuthMode: 'x-api-key',
      }),
    ).toEqual({ name: 'x-api-key', value: 'already-prefixed' });
  });

  test('leaves off, loopback, official and Codex gateway configs untouched', () => {
    const lease = new RequestCompressionRunnerLease({ kind: 'host' });
    for (const cfg of [
      {
        anthropicBaseUrl: 'https://relay.example.com',
        anthropicAuthToken: 'k',
        anthropicApiKey: '',
        requestCompression: 'off' as const,
      },
      {
        anthropicBaseUrl: 'http://127.0.0.1:18090',
        anthropicAuthToken: 'k',
        anthropicApiKey: '',
        requestCompression: 'auto' as const,
      },
      {
        anthropicBaseUrl: 'https://api.anthropic.com',
        anthropicAuthToken: 'k',
        anthropicApiKey: '',
        requestCompression: 'auto' as const,
      },
      {
        anthropicBaseUrl: 'http://happyclaw-codex-gateway.internal',
        anthropicAuthToken: 'k',
        anthropicApiKey: '',
        requestCompression: 'auto' as const,
      },
    ]) {
      const res = resolveRequestCompressionLaunchConfig(cfg, 'host', lease);
      expect(res.active).toBe(false);
      expect(res.config).toBe(cfg);
    }
    lease.revoke();
  });

  test('buildUpstreamUrl joins base prefix and blocks traversal', () => {
    expect(
      buildUpstreamUrl(
        'https://relay.example.com/anthropic',
        `http://127.0.0.1:3000${REQUEST_COMPRESSION_GATEWAY_ROUTE}/v1/messages?beta=true`,
      )?.toString(),
    ).toBe('https://relay.example.com/anthropic/v1/messages?beta=true');

    expect(
      buildUpstreamUrl(
        'https://relay.example.com/anthropic',
        `http://127.0.0.1:3000${REQUEST_COMPRESSION_GATEWAY_ROUTE}/../secret`,
      ),
    ).toBeNull();
  });
});

describe('DictPool isolation, rejection TTL & classification', () => {
  test('isolates dictionaries per credential scope and enforces global cap', () => {
    const pool = new DictPool({
      minBytes: 100,
      maxBytesPerScope: 100_000,
      maxTotalBytes: 25_000,
    });
    const bodyA = Buffer.from('A'.repeat(20_000));
    const hashA = sha256Info(bodyA);
    pool.put('https://gw.example\0credA', bodyA, hashA.digest, hashA.b64);

    // Same origin, different credential must never see credA's dictionary.
    expect(pool.pickBest('https://gw.example\0credB', bodyA)).toBeNull();
    expect(pool.pickBest('https://gw.example\0credA', bodyA)?.id).toBe(
      hashA.b64,
    );

    // Inserting 20KB under credB exceeds 25KB global cap and evicts credA.
    const bodyB = Buffer.from('B'.repeat(20_000));
    const hashB = sha256Info(bodyB);
    pool.put('https://gw.example\0credB', bodyB, hashB.digest, hashB.b64);
    expect(pool.pickBest('https://gw.example\0credA', bodyA)).toBeNull();
    expect(pool.pickBest('https://gw.example\0credB', bodyB)?.id).toBe(
      hashB.b64,
    );
  });

  test('OriginRejectionTracker expires rejected origins after TTL', () => {
    let now = 1_000;
    const tracker = new OriginRejectionTracker({
      ttlMs: 60_000,
      now: () => now,
    });
    tracker.markRejected('https://gw.example', 'zstd');
    expect(tracker.isRejected('https://gw.example', 'zstd')).toBe(true);
    now += 59_999;
    expect(tracker.isRejected('https://gw.example', 'zstd')).toBe(true);
    now += 1;
    expect(tracker.isRejected('https://gw.example', 'zstd')).toBe(false);
  });

  test('classifyEncodingRejection distinguishes explicit, ambiguous 415 and normal API 400', () => {
    expect(
      classifyEncodingRejection(
        400,
        'unsupported request content encoding "zstd"',
        'zstd',
        new Headers(),
      ),
    ).toBe('explicit');
    expect(
      classifyEncodingRejection(
        400,
        "the token 'zstd' is not allowed in model name",
        'zstd',
        new Headers(),
      ),
    ).toBeNull();
    expect(classifyEncodingRejection(415, '', 'zstd', new Headers())).toBe(
      'ambiguous',
    );
    expect(
      classifyEncodingRejection(
        415,
        '',
        'zstd',
        new Headers({ 'accept-encoding': 'gzip' }),
      ),
    ).toBe('explicit');
  });
});

describe('forwardCompressedRequest fallback & dcz lifecycle', () => {
  test('negotiates zstd -> dcz, handles X-Dict-Miss resend, and falls back zstd -> gzip -> identity', async () => {
    const dictPool = new DictPool({ minBytes: 512 });
    const rejections = new OriginRejectionTracker();
    const sentEncodings: Array<string | null> = [];
    const serverDicts = new Map<string, Buffer>();

    const turn1Body = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'context chunk '.repeat(600) }],
      }),
    );
    const turn2Body = Buffer.from(
      JSON.stringify({
        model: 'claude-sonnet-5-5',
        messages: [
          { role: 'user', content: 'context chunk '.repeat(600) },
          { role: 'assistant', content: 'ack' },
          { role: 'user', content: 'follow-up question' },
        ],
      }),
    );

    const decodeWire = (
      enc: string | null,
      wire: Buffer,
      dictId?: string | null,
    ): Buffer => {
      if (!enc) return wire;
      if (enc === 'gzip') return zlib.gunzipSync(wire);
      if (enc === 'zstd') return zlib.zstdDecompressSync(wire);
      if (enc === 'dcz') {
        expect(wire.subarray(0, 8).equals(DCZ_MAGIC)).toBe(true);
        const dict = dictId ? serverDicts.get(dictId) : undefined;
        if (!dict) throw new Error('DICT_MISS');
        return zlib.zstdDecompressSync(wire.subarray(40), { dictionary: dict });
      }
      throw new Error(`unexpected encoding ${enc}`);
    };

    const makeSender = (opts: { forceDictMiss?: boolean } = {}) => {
      return async ({
        headers,
        body,
      }: {
        headers: Headers;
        body: Buffer;
        encoding: string | null;
      }) => {
        const enc = headers.get('content-encoding');
        sentEncodings.push(enc);
        const avail = headers.get('available-dictionary');
        const dictId = avail?.replace(/^:|:$/g, '') ?? null;
        if (enc === 'dcz' && opts.forceDictMiss) {
          return new Response('dict miss', {
            status: 400,
            headers: { 'x-dict-miss': '1' },
          });
        }
        const plain = decodeWire(enc, body, dictId);
        const info = sha256Info(plain);
        const respHeaders = new Headers({ 'content-type': 'application/json' });
        if (headers.get('x-dict-offer') === '1') {
          serverDicts.set(info.b64, plain);
          respHeaders.set('x-dict-kept', info.sf);
        }
        return new Response(JSON.stringify({ bytes: plain.length }), {
          status: 200,
          headers: respHeaders,
        });
      };
    };

    // Turn 1: zstd + X-Dict-Offer -> server keeps dictionary
    const r1 = await forwardCompressedRequest({
      origin: 'https://gw.example',
      dictScope: 'https://gw.example\0k1',
      baseHeaders: new Headers({ 'content-type': 'application/json' }),
      rawBody: turn1Body,
      dictPool,
      rejections,
      dictMinBytes: 512,
      send: makeSender(),
    });
    expect(r1.response.status).toBe(200);
    expect(r1.encodingUsed).toBe(isZstdSupported() ? 'zstd' : 'gzip');

    if (isZstdSupported()) {
      // Turn 2: upgrades to dcz and dramatically shrinks the payload
      const r2 = await forwardCompressedRequest({
        origin: 'https://gw.example',
        dictScope: 'https://gw.example\0k1',
        baseHeaders: new Headers({ 'content-type': 'application/json' }),
        rawBody: turn2Body,
        dictPool,
        rejections,
        dictMinBytes: 512,
        send: makeSender(),
      });
      expect(r2.response.status).toBe(200);
      expect(r2.encodingUsed).toBe('dcz');
      expect(r2.wireBytes).toBeLessThan(turn2Body.length * 0.1);

      // Turn 3 with server dict evicted -> 400 X-Dict-Miss -> transparently resends as zstd
      const r3 = await forwardCompressedRequest({
        origin: 'https://gw.example',
        dictScope: 'https://gw.example\0k1',
        baseHeaders: new Headers({ 'content-type': 'application/json' }),
        rawBody: turn2Body,
        dictPool,
        rejections,
        dictMinBytes: 512,
        send: makeSender({ forceDictMiss: true }),
      });
      expect(r3.response.status).toBe(200);
      expect(r3.encodingUsed).toBe('zstd');
      expect(sentEncodings.slice(-2)).toEqual(['dcz', 'zstd']);
    }

    // Gateway that rejects zstd then accepts gzip latches zstd
    const fallbackRejections = new OriginRejectionTracker();
    const seenFallback: Array<string | null> = [];
    const rFallback = await forwardCompressedRequest({
      origin: 'https://gzip-only.example',
      dictScope: 'https://gzip-only.example\0k1',
      baseHeaders: new Headers({ 'content-type': 'application/json' }),
      rawBody: turn1Body,
      dictPool: new DictPool(),
      rejections: fallbackRejections,
      send: async ({ headers }) => {
        const enc = headers.get('content-encoding');
        seenFallback.push(enc);
        if (enc === 'zstd') {
          return new Response('unsupported content-encoding zstd', {
            status: 400,
          });
        }
        return new Response('ok', { status: 200 });
      },
    });
    expect(rFallback.response.status).toBe(200);
    expect(rFallback.encodingUsed).toBe('gzip');
    if (isZstdSupported()) {
      expect(seenFallback).toEqual(['zstd', 'gzip']);
      expect(
        fallbackRejections.isRejected('https://gzip-only.example', 'zstd'),
      ).toBe(true);
    }
  });
});

describe('requestCompressionGatewayApp HTTP integration', () => {
  let upstreamServer: http.Server;
  let upstreamPort = 0;
  let lastUpstreamRequest: {
    method?: string;
    url?: string;
    headers: http.IncomingHttpHeaders;
    decodedBody: string;
  } | null = null;

  beforeAll(async () => {
    upstreamServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      const ce = String(req.headers['content-encoding'] || '').toLowerCase();
      let decoded = raw;
      if (ce === 'zstd' && typeof zlib.zstdDecompressSync === 'function') {
        decoded = zlib.zstdDecompressSync(raw);
      } else if (ce === 'gzip') {
        decoded = zlib.gunzipSync(raw);
      }
      lastUpstreamRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        decodedBody: decoded.toString('utf8'),
      };
      const payload = JSON.stringify({
        ok: true,
        receivedEncoding: ce || 'identity',
        decodedLength: decoded.length,
      });
      // Return a gzipped upstream response to verify gateway strips content-encoding
      // after fetch() transparently decompresses it.
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      });
      res.end(zlib.gzipSync(Buffer.from(payload)));
    });
    await new Promise<void>((resolve) =>
      upstreamServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = upstreamServer.address();
    upstreamPort = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  afterEach(() => {
    clearAllRequestCompressionTokensForTests();
    lastUpstreamRequest = null;
  });

  test('enforces local source and live token, injects upstream auth, compresses POST /v1/messages, and strips response content-encoding', async () => {
    const app = createRequestCompressionGatewayApp({
      dictPool: new DictPool(),
      rejections: new OriginRejectionTracker(),
    });
    const lease = new RequestCompressionRunnerLease({ kind: 'host' });
    const runnerToken = lease.issue({
      providerId: 'p1',
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/prefix`,
      upstreamAuth: { name: 'authorization', value: 'Bearer real-secret' },
    });
    const localBindings = {
      incoming: { socket: { remoteAddress: '127.0.0.1' } },
    } as never;

    // 1. Proxied request with X-Forwarded-For is refused even with valid token.
    const proxiedRes = await app.request(
      `http://127.0.0.1:3000${REQUEST_COMPRESSION_GATEWAY_ROUTE}/v1/models`,
      {
        headers: {
          'x-api-key': runnerToken,
          'x-forwarded-for': '203.0.113.10',
        },
      },
      localBindings,
    );
    expect(proxiedRes.status).toBe(403);

    // 2. Missing / bad token is refused.
    const unauthRes = await app.request(
      `http://127.0.0.1:3000${REQUEST_COMPRESSION_GATEWAY_ROUTE}/v1/models`,
      {},
      localBindings,
    );
    expect(unauthRes.status).toBe(401);

    // 3. Compressible POST /v1/messages reaches upstream compressed with real auth.
    const bodyText = JSON.stringify({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'hello world '.repeat(600) }],
    });
    const postRes = await app.request(
      `http://127.0.0.1:3000${REQUEST_COMPRESSION_GATEWAY_ROUTE}/v1/messages?beta=true`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': runnerToken,
        },
        body: bodyText,
      },
      localBindings,
    );
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get('content-encoding')).toBeNull();
    const json = (await postRes.json()) as {
      ok: boolean;
      receivedEncoding: string;
      decodedLength: number;
    };
    expect(json).toEqual({
      ok: true,
      receivedEncoding: isZstdSupported() ? 'zstd' : 'gzip',
      decodedLength: Buffer.byteLength(bodyText),
    });
    expect(lastUpstreamRequest?.url).toBe('/prefix/v1/messages?beta=true');
    expect(lastUpstreamRequest?.headers.authorization).toBe(
      'Bearer real-secret',
    );
    expect(lastUpstreamRequest?.headers['x-api-key']).toBeUndefined();
    expect(lastUpstreamRequest?.decodedBody).toBe(bodyText);

    // 4. Revoked token is rejected immediately.
    lease.revoke();
    const revokedRes = await app.request(
      `http://127.0.0.1:3000${REQUEST_COMPRESSION_GATEWAY_ROUTE}/v1/models`,
      { headers: { 'x-api-key': runnerToken } },
      localBindings,
    );
    expect(revokedRes.status).toBe(401);
  });
});
