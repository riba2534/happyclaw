/**
 * Short-lived, single-use QR pairing codes for native Apple/mobile clients
 * (modeled after Persona's one-time pairing codes).
 *
 * Security properties:
 * - Codes are 192-bit CSPRNG base64url strings and only their SHA-256 digest
 *   is retained in memory (never logged, never stored in SQLite).
 * - Strict 120-second TTL and atomic single-use redemption (burn-on-read).
 * - Bounded per-user and global maps prevent memory abuse.
 * - Guests and accounts with `must_change_password` cannot mint or redeem codes.
 */

import crypto from 'crypto';
import QRCode from 'qrcode';

export const PAIR_CODE_TTL_MS = 120 * 1000;
const MAX_ACTIVE_CODES_PER_USER = 5;
const MAX_TOTAL_CODES = 512;

interface StoredPairCode {
  digest: string;
  userId: string;
  username: string;
  expiresAtMs: number;
}

const activeCodes = new Map<string, StoredPairCode>();

function hashCode(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function pruneExpired(nowMs = Date.now()): void {
  for (const [digest, entry] of activeCodes) {
    if (entry.expiresAtMs <= nowMs) {
      activeCodes.delete(digest);
    }
  }
}

export interface IssuedPairingCode {
  code: string;
  pairUrl: string;
  qrDataUrl: string;
  expiresAt: string;
  ttlSeconds: number;
}

export function buildPairingDeepLink(
  serverOrigin: string,
  code: string,
): string {
  const normalizedServer = serverOrigin.replace(/\/+$/, '');
  const params = new URLSearchParams({
    server: normalizedServer,
    code,
  });
  return `happyclaw://pair?${params.toString()}`;
}

export async function issuePairingCode(
  userId: string,
  username: string,
  serverOrigin: string,
  nowMs = Date.now(),
): Promise<IssuedPairingCode> {
  pruneExpired(nowMs);

  // Cap active codes per user by evicting oldest ones for this user.
  const userEntries = [...activeCodes.values()]
    .filter((item) => item.userId === userId)
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs);
  while (userEntries.length >= MAX_ACTIVE_CODES_PER_USER) {
    const oldest = userEntries.shift();
    if (oldest) activeCodes.delete(oldest.digest);
  }
  if (activeCodes.size >= MAX_TOTAL_CODES) {
    const oldestDigest = activeCodes.keys().next().value;
    if (oldestDigest) activeCodes.delete(oldestDigest);
  }

  const code = crypto.randomBytes(24).toString('base64url');
  const digest = hashCode(code);
  const expiresAtMs = nowMs + PAIR_CODE_TTL_MS;
  activeCodes.set(digest, { digest, userId, username, expiresAtMs });

  const pairUrl = buildPairingDeepLink(serverOrigin, code);
  const qrDataUrl = await QRCode.toDataURL(pairUrl, {
    margin: 1,
    width: 240,
    errorCorrectionLevel: 'M',
  });

  return {
    code,
    pairUrl,
    qrDataUrl,
    expiresAt: new Date(expiresAtMs).toISOString(),
    ttlSeconds: Math.round(PAIR_CODE_TTL_MS / 1000),
  };
}

export type RedeemPairingResult =
  | { ok: true; userId: string; username: string }
  | { ok: false; reason: 'invalid' | 'expired' };

/**
 * Atomically consume a pairing code once. Any replay or unknown value returns
 * `{ ok: false, reason: 'invalid' }`.
 */
export function redeemPairingCode(
  rawCode: string,
  nowMs = Date.now(),
): RedeemPairingResult {
  const code = rawCode.trim();
  if (code.length < 16 || code.length > 128) {
    return { ok: false, reason: 'invalid' };
  }
  const digest = hashCode(code);
  const entry = activeCodes.get(digest);
  if (!entry) {
    return { ok: false, reason: 'invalid' };
  }
  // Burn immediately on first read so concurrent replays cannot double-redeem.
  activeCodes.delete(digest);
  if (entry.expiresAtMs <= nowMs) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, userId: entry.userId, username: entry.username };
}

export function clearPairingCodesForUser(userId: string): void {
  for (const [digest, entry] of activeCodes) {
    if (entry.userId === userId) {
      activeCodes.delete(digest);
    }
  }
}

export function resetPairingCodesForTest(): void {
  activeCodes.clear();
}
