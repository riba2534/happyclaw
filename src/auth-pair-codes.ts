/**
 * Single-use QR pairing codes: a signed-in user, re-authenticated, mints one
 * in the browser; a native client exchanges it for its own session. The HTTP
 * surface is in routes/auth.ts.
 *
 * A code is 192 random bits, lives 120 seconds in memory as a SHA-256 digest
 * only, and is spent by the first lookup that finds it. A user has one at a
 * time. Like a two-factor login challenge it is bound to the credentials it
 * was minted under, and also to the session that minted it: a password
 * change or reset, two-factor turned on, off or reset, the session ending
 * (logout, revocation, the account disabled or deleted) all make it
 * worthless, whichever path or process did it.
 */
import crypto from 'node:crypto';
import QRCode from 'qrcode';

import { credentialStamp } from './auth-mfa.js';
import { isSessionExpired } from './auth.js';
import { getSessionWithUser, getUserById } from './db.js';
import { isAllowedPageOrigin } from './passkeys.js';
import type { User } from './types.js';

export const PAIR_CODE_TTL_MS = 120 * 1000;

interface PairingCode {
  digest: Buffer;
  /** The session that minted it. */
  sessionId: string;
  /** credentialStamp of the user when it was minted. */
  credentials: string;
  expiresAt: number;
}

/** By user: a new code replaces the previous one. */
const pairingCodes = new Map<string, PairingCode>();

const digestOf = (code: string) =>
  crypto.createHash('sha256').update(code).digest();

/**
 * The address the app is told to connect to: the origin of the page showing
 * the code, by the rule passkeys use. Never derived from Host or
 * X-Forwarded-Host, which a proxy or client can fill with anything; a Host
 * that disagrees with the page's Origin is refused. Null when not allowed.
 */
export function resolvePairingOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
): string | null {
  if (!originHeader || !URL.canParse(originHeader)) return null;
  const url = new URL(originHeader);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return isAllowedPageOrigin(url, hostHeader) ? url.origin : null;
}

export interface IssuedPairingCode {
  code: string;
  pairUrl: string;
  qrDataUrl: string;
  expiresAt: string;
}

export async function issuePairingCode(
  minted: { userId: string; sessionId: string; credentials: string },
  serverUrl: string,
  now = Date.now(),
): Promise<IssuedPairingCode> {
  for (const [userId, entry] of pairingCodes) {
    if (entry.expiresAt <= now) pairingCodes.delete(userId);
  }
  const code = crypto.randomBytes(24).toString('base64url');
  const expiresAt = now + PAIR_CODE_TTL_MS;
  pairingCodes.set(minted.userId, {
    digest: digestOf(code),
    sessionId: minted.sessionId,
    credentials: minted.credentials,
    expiresAt,
  });

  const params = new URLSearchParams({
    server: serverUrl.replace(/\/+$/, ''),
    code,
  });
  const pairUrl = `happyclaw://pair?${params.toString()}`;
  return {
    code,
    pairUrl,
    qrDataUrl: await QRCode.toDataURL(pairUrl, { margin: 1, width: 240 }),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/** `problem` is for the audit log; callers answer every one the same. */
export type RedeemPairingResult =
  | { user: User }
  | { problem: 'unknown' | 'expired' | 'stale'; username?: string };

/** Spend a code and return the user it signs in. */
export function redeemPairingCode(
  code: string,
  now = Date.now(),
): RedeemPairingResult {
  const digest = digestOf(code);
  let userId: string | undefined;
  for (const [id, entry] of pairingCodes) {
    if (crypto.timingSafeEqual(entry.digest, digest)) userId = id;
  }
  if (userId === undefined) return { problem: 'unknown' };
  const entry = pairingCodes.get(userId)!;
  pairingCodes.delete(userId);

  const user = getUserById(userId);
  if (entry.expiresAt <= now) {
    return { problem: 'expired', username: user?.username };
  }
  // Read from the database, not the session cache.
  const session = getSessionWithUser(entry.sessionId);
  if (
    !user ||
    user.status !== 'active' ||
    user.must_change_password ||
    credentialStamp(user.id, user.password_hash) !== entry.credentials ||
    session?.user_id !== user.id ||
    isSessionExpired(session.expires_at)
  ) {
    return { problem: 'stale', username: user?.username };
  }
  return { user };
}

/** End a user's unused code. */
export function dropPairingCodeForUser(userId: string): void {
  pairingCodes.delete(userId);
}

/** Test-only. */
export function resetPairingCodesForTest(): void {
  pairingCodes.clear();
}
