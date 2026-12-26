import crypto from 'crypto';
import type { Context } from 'hono';

/**
 * Compute a weak ETag for a serialized JSON body and return `304 Not Modified`
 * when the client's `If-None-Match` already holds the identical snapshot.
 *
 * Uses `Cache-Control: private, no-cache` so proxies never cache per-user data
 * while clients may store and conditionally revalidate via `If-None-Match`.
 */
export function respondJsonWithWeakEtag(
  c: Context<any>,
  payload: unknown,
): Response {
  const body = JSON.stringify(payload);
  const hash = crypto
    .createHash('sha256')
    .update(body)
    .digest('base64url')
    .slice(0, 22);
  const etag = `W/"${hash}"`;
  const ifNoneMatch = c.req.header('if-none-match');

  c.header('ETag', etag);
  c.header('Cache-Control', 'private, no-cache');
  c.header('Vary', 'Authorization, Cookie, Accept-Encoding');

  if (ifNoneMatch && matchesEtagHeader(ifNoneMatch, etag)) {
    return c.body(null, 304);
  }
  return c.body(body, 200, {
    'Content-Type': 'application/json; charset=utf-8',
  });
}

function matchesEtagHeader(header: string, etag: string): boolean {
  const stripWeak = (value: string) => value.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return header.split(',').some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === '*' || stripWeak(trimmed) === target;
  });
}
