// ─── 请求体压缩网关 — 本地 HTTP 转发路由 ─────────────────────────────
//
// 挂在 /gateway/compress（与 /gateway/chatgpt 并列，不经 Cookie/CORS 中间件）。
// 仅接受来自本机回环或容器私网的存活 Runner 凭据；按连接配置的远端地址转发，
// 对支持压缩的 POST 路由执行异步 dcz → zstd → gzip → identity 协商与降级。

import type { IncomingMessage } from 'node:http';

import { Hono, type Context } from 'hono';

import { rejectNonLocalGatewaySource } from '../codex-gateway/source-guard.js';
import { logger } from '../logger.js';
import {
  DictPool,
  OriginRejectionTracker,
  forwardCompressedRequest,
  isCompressibleRoute,
} from './compression.js';
import {
  REQUEST_COMPRESSION_GATEWAY_ROUTE,
  resolveRequestCompressionToken,
  type RequestCompressionGrant,
} from './runner-tokens.js';

const MAX_REQUEST_BODY_BYTES = 128 * 1024 * 1024;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const RESPONSE_STRIP_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  // Node fetch() transparently decompresses upstream responses while keeping
  // the original headers; strip them so the downstream SDK never double-decodes.
  'content-encoding',
]);

type CompressionGatewayEnv = {
  Bindings: { incoming?: IncomingMessage };
  Variables: { compressionGrant: RequestCompressionGrant };
};

export interface CompressionGatewayRuntimeState {
  dictPool: DictPool;
  rejections: OriginRejectionTracker;
  fetchImpl: typeof fetch;
}

const sharedDictPool = new DictPool();
const sharedRejections = new OriginRejectionTracker();

setInterval(
  () => {
    sharedDictPool.pruneAll();
  },
  5 * 60 * 1000,
).unref();

function extractRunnerToken(headers: Headers): string | null {
  const apiKey = headers.get('x-api-key')?.trim();
  if (apiKey) return apiKey;
  const auth = headers.get('authorization')?.trim();
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    return match ? match[1].trim() : auth;
  }
  return null;
}

function errorResponse(
  c: Context,
  status: 400 | 401 | 403 | 413 | 502,
  type: string,
  message: string,
): Response {
  return c.json({ type: 'error', error: { type, message } }, status);
}

/**
 * Joins the runner's request subpath (under `/gateway/compress`) and query
 * string onto the grant's configured upstream base URL without allowing origin
 * escape or path traversal.
 */
export function buildUpstreamUrl(
  upstreamBaseUrl: string,
  requestUrl: string,
): URL | null {
  let base: URL;
  let incoming: URL;
  try {
    base = new URL(upstreamBaseUrl);
    incoming = new URL(requestUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
  // Inspect the raw path before URL dot-segment resolution so `/..` escapes
  // or encoded traversal segments are rejected up front.
  const rawPath = requestUrl.split('?', 1)[0].split('#', 1)[0];
  if (
    /(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPath) ||
    rawPath.includes('\\')
  ) {
    return null;
  }
  let subPath: string;
  if (incoming.pathname === REQUEST_COMPRESSION_GATEWAY_ROUTE) {
    subPath = '/';
  } else if (
    incoming.pathname.startsWith(`${REQUEST_COMPRESSION_GATEWAY_ROUTE}/`)
  ) {
    subPath = incoming.pathname.slice(REQUEST_COMPRESSION_GATEWAY_ROUTE.length);
  } else {
    return null;
  }
  const basePrefix = base.pathname.replace(/\/+$/, '');
  const normalizedSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  const dest = new URL(base.origin);
  dest.pathname = `${basePrefix}${normalizedSub}`;
  dest.search = incoming.search;
  if (dest.origin !== base.origin) return null;
  return dest;
}

function buildUpstreamHeaders(
  incomingHeaders: Headers,
  grant: RequestCompressionGrant,
): Headers {
  const headers = new Headers();
  incomingHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'authorization' ||
      lower === 'x-api-key'
    ) {
      return;
    }
    headers.append(key, value);
  });
  if (grant.upstreamAuth) {
    headers.set(grant.upstreamAuth.name, grant.upstreamAuth.value);
  }
  return headers;
}

function buildClientResponseHeaders(upstreamHeaders: Headers): Headers {
  const headers = new Headers();
  upstreamHeaders.forEach((value, key) => {
    if (RESPONSE_STRIP_HEADERS.has(key.toLowerCase())) return;
    headers.append(key, value);
  });
  return headers;
}

async function readRequestBodyBounded(
  req: Request,
  maxBytes: number,
): Promise<{ body: Buffer } | { tooLarge: true }> {
  if (!req.body) return { body: Buffer.alloc(0) };
  const reader = req.body.getReader();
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
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { body: Buffer.concat(chunks, total) };
}

export function createRequestCompressionGatewayApp(
  state: Partial<CompressionGatewayRuntimeState> = {},
): Hono<CompressionGatewayEnv> {
  const dictPool = state.dictPool ?? sharedDictPool;
  const rejections = state.rejections ?? sharedRejections;
  const fetchImpl = state.fetchImpl ?? fetch;

  const app = new Hono<CompressionGatewayEnv>();

  app.use('*', async (c, next) => {
    const sourceRejection = rejectNonLocalGatewaySource(
      c.req.raw.headers,
      c.env?.incoming?.socket?.remoteAddress,
    );
    if (sourceRejection) {
      return errorResponse(c, 403, 'permission_error', sourceRejection);
    }
    const token = extractRunnerToken(c.req.raw.headers);
    if (!token) {
      return errorResponse(c, 401, 'authentication_error', 'Missing API key');
    }
    const grant = resolveRequestCompressionToken(token);
    if (!grant) {
      return errorResponse(
        c,
        401,
        'authentication_error',
        'Unknown or expired request compression gateway token',
      );
    }
    c.set('compressionGrant', grant);
    await next();
  });

  app.all('*', async (c) => {
    const grant = c.get('compressionGrant');
    const dest = buildUpstreamUrl(grant.upstreamBaseUrl, c.req.raw.url);
    if (!dest) {
      return errorResponse(
        c,
        400,
        'invalid_request_error',
        'Invalid upstream path',
      );
    }

    const method = c.req.method.toUpperCase();
    const baseHeaders = buildUpstreamHeaders(c.req.raw.headers, grant);
    const alreadyEncoded = c.req.raw.headers.has('content-encoding');
    const compressible =
      method === 'POST' &&
      !alreadyEncoded &&
      isCompressibleRoute(dest.pathname);

    if (!compressible) {
      try {
        const init: RequestInit & { duplex?: 'half' } = {
          method,
          headers: baseHeaders,
          signal: c.req.raw.signal,
          redirect: 'manual',
        };
        if (method !== 'GET' && method !== 'HEAD' && c.req.raw.body) {
          init.body = c.req.raw.body;
          init.duplex = 'half';
        }
        const upRes = await fetchImpl(dest, init);
        return new Response(upRes.body, {
          status: upRes.status,
          headers: buildClientResponseHeaders(upRes.headers),
        });
      } catch (err) {
        logger.warn(
          {
            providerId: grant.providerId,
            upstreamHost: dest.host,
            err: err instanceof Error ? err.message : String(err),
          },
          'Request compression gateway passthrough failed',
        );
        return errorResponse(
          c,
          502,
          'api_error',
          'Request compression gateway failed to reach upstream',
        );
      }
    }

    const readResult = await readRequestBodyBounded(
      c.req.raw,
      MAX_REQUEST_BODY_BYTES,
    );
    if ('tooLarge' in readResult) {
      return errorResponse(
        c,
        413,
        'invalid_request_error',
        'Request body exceeds compression gateway limit',
      );
    }

    const dictScope = `${dest.origin}\0${grant.authDigest}`;
    try {
      const result = await forwardCompressedRequest({
        origin: dest.origin,
        dictScope,
        baseHeaders,
        rawBody: readResult.body,
        dictPool,
        rejections,
        send: async ({ headers, body }) =>
          fetchImpl(dest, {
            method,
            headers,
            body: new Uint8Array(body),
            signal: c.req.raw.signal,
            redirect: 'manual',
          }),
      });
      const responseHeaders = buildClientResponseHeaders(
        result.response.headers,
      );
      if (result.bufferedBody !== undefined) {
        return new Response(Buffer.from(result.bufferedBody), {
          status: result.response.status,
          headers: responseHeaders,
        });
      }
      return new Response(result.response.body, {
        status: result.response.status,
        headers: responseHeaders,
      });
    } catch (err) {
      logger.warn(
        {
          providerId: grant.providerId,
          upstreamHost: dest.host,
          err: err instanceof Error ? err.message : String(err),
        },
        'Request compression gateway forward failed',
      );
      return errorResponse(
        c,
        502,
        'api_error',
        'Request compression gateway failed to reach upstream',
      );
    }
  });

  return app;
}

export const requestCompressionGatewayApp =
  createRequestCompressionGatewayApp();
