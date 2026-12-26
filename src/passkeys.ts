/**
 * Passkeys (WebAuthn): which origin a ceremony belongs to, the server-side
 * challenges, and registration and login on @simplewebauthn/server.
 *
 * Origin: there is no configured public URL, so the expected origin is the
 * page's own, taken from the request's Origin header, and accepted only when
 * it is the same origin as the request (Origin host = Host header, the rule
 * the WebSocket upgrade uses), localhost, or listed in CORS_ALLOWED_ORIGINS
 * (a reverse proxy that rewrites Host). The RP ID is that origin's host
 * name, which WebAuthn requires to be a domain: an IP address (127.0.0.1
 * included) is refused. A credential is stored with its RP ID and only ever
 * accepted for that RP ID, so a page on another host cannot use it even if
 * it reached this server; the browser enforces the same binding on its side.
 */
import crypto from 'node:crypto';
import net from 'node:net';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { COSEALG } from '@simplewebauthn/server/helpers';

import {
  getPasskey,
  insertPasskey,
  listPasskeys,
  recordPasskeyUse,
  type PasskeyRow,
} from './auth-factor-store.js';

const RP_NAME = 'HappyClaw';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_MAX_ENTRIES = 10_000;
/**
 * Live login challenges one client (IPv4 address or IPv6 /64) may hold.
 * Anyone can ask for login options; past this a client's own oldest goes,
 * so one client cannot push everyone else's out of the shared store.
 * Clients whose address tells nothing apart (loopback, as behind a reverse
 * proxy on the same host without TRUST_PROXY) share one such bucket.
 */
export const LOGIN_CHALLENGES_PER_CLIENT = 50;
const UNKNOWN_CLIENT = 'unknown';
export const MAX_PASSKEYS_PER_USER = 20;
/**
 * Named explicitly: the library's default probes the runtime for ML-DSA,
 * which Node reports as an experimental Web Crypto feature.
 */
const SUPPORTED_ALGORITHM_IDS = [COSEALG.EdDSA, COSEALG.ES256, COSEALG.RS256];

// --- Origin -------------------------------------------------------------

export interface PasskeyOrigin {
  origin: string;
  rpId: string;
}

export type PasskeyOriginProblem =
  | 'no_origin'
  | 'ip_host'
  | 'insecure'
  | 'not_allowed';

function listedOrigins(): string[] {
  const raw = process.env.CORS_ALLOWED_ORIGINS || '';
  // '*' turns the WebSocket check off; it never vouches for a passkey origin.
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item && item !== '*');
}

/**
 * Whether a request's Origin names a page of this site: the same host as the
 * request, localhost, or an address listed in CORS_ALLOWED_ORIGINS.
 */
export function isAllowedPageOrigin(
  url: URL,
  hostHeader: string | undefined,
): boolean {
  const allowLocalhost = process.env.CORS_ALLOW_LOCALHOST !== 'false';
  return (
    (!!hostHeader && url.host === hostHeader) ||
    (url.hostname === 'localhost' && allowLocalhost) ||
    listedOrigins().includes(url.origin)
  );
}

/** The origin a ceremony on this request belongs to, or why there is none. */
export function resolvePasskeyOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
): PasskeyOrigin | { problem: PasskeyOriginProblem } {
  if (!originHeader) return { problem: 'no_origin' };
  let url: URL;
  try {
    url = new URL(originHeader);
  } catch {
    return { problem: 'no_origin' };
  }
  const origin = url.origin;
  // An RP ID must be a domain; browsers refuse IP literals outright.
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    return { problem: 'ip_host' };
  }
  const localhost = url.hostname === 'localhost';
  // WebAuthn needs a secure context: HTTPS, or localhost over HTTP.
  if (url.protocol !== 'https:' && !(localhost && url.protocol === 'http:')) {
    return { problem: 'insecure' };
  }
  if (!isAllowedPageOrigin(url, hostHeader)) return { problem: 'not_allowed' };
  return { origin, rpId: url.hostname };
}

// --- Challenges ---------------------------------------------------------
//
// One challenge per ceremony, kept server-side: single use, five minutes,
// bound to the origin and (for registration) the user. Registration takes a
// signed-in, re-authenticated user while login options are open to anyone,
// so the two are stored apart: no flood of logins can push out a
// registration in progress.

interface PendingChallenge {
  /** The user registering; null for a login. */
  userId: string | null;
  origin: string;
  rpId: string;
  expiresAt: number;
  /** The requesting client's bucket, for a login challenge. */
  client: string | null;
}

type ExpectedChallenge = Omit<PendingChallenge, 'expiresAt' | 'client'>;

const registrationChallenges = new Map<string, PendingChallenge>();
const loginChallenges = new Map<string, PendingChallenge>();

function rememberChallenge(
  store: Map<string, PendingChallenge>,
  challenge: string,
  pending: PendingChallenge,
) {
  const now = Date.now();
  // Insertion order is age order.
  const sameClient: string[] = [];
  for (const [key, value] of store) {
    if (value.expiresAt <= now) store.delete(key);
    else if (pending.client && value.client === pending.client) {
      sameClient.push(key);
    }
  }
  while (sameClient.length >= LOGIN_CHALLENGES_PER_CLIENT) {
    store.delete(sameClient.shift()!);
  }
  for (const key of store.keys()) {
    if (store.size < CHALLENGE_MAX_ENTRIES) break;
    store.delete(key);
  }
  store.set(challenge, pending);
}

/** Spend a challenge if it matches; any lookup, matching or not, spends it. */
function takeChallenge(
  store: Map<string, PendingChallenge>,
  challenge: string,
  expected: ExpectedChallenge,
): boolean {
  const pending = store.get(challenge);
  store.delete(challenge);
  return (
    !!pending &&
    pending.expiresAt > Date.now() &&
    pending.userId === expected.userId &&
    pending.origin === expected.origin &&
    pending.rpId === expected.rpId
  );
}

/**
 * Forget a user's pending registrations (their passkeys were revoked): a
 * ceremony started before cannot finish after.
 */
export function dropPasskeyRegistrationChallenges(userId: string): void {
  for (const [key, value] of registrationChallenges) {
    if (value.userId === userId) registrationChallenges.delete(key);
  }
}

/** Test-only. */
export function resetPasskeyChallengesForTest(): void {
  registrationChallenges.clear();
  loginChallenges.clear();
}

function newChallenge(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function parseTransports(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : undefined;
  } catch {
    return undefined;
  }
}

// --- Registration -------------------------------------------------------

export async function passkeyRegistrationOptions(
  user: { id: string; username: string; display_name?: string | null },
  where: PasskeyOrigin,
) {
  const challenge = newChallenge();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: where.rpId,
    userName: user.username,
    userDisplayName: user.display_name || user.username,
    // A stable handle that is not the username, so a renamed user keeps it.
    userID: new TextEncoder().encode(user.id),
    challenge,
    attestationType: 'none',
    excludeCredentials: listPasskeys(user.id)
      .filter((row) => row.rp_id === where.rpId)
      .map((row) => ({
        id: row.id,
        transports: parseTransports(row.transports),
      })),
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'required',
    },
    supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
  });
  rememberChallenge(registrationChallenges, options.challenge, {
    userId: user.id,
    origin: where.origin,
    rpId: where.rpId,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
    client: null,
  });
  return options;
}

export async function registerPasskey(
  userId: string,
  where: PasskeyOrigin,
  response: RegistrationResponseJSON,
  name: string,
): Promise<PasskeyRow | null> {
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: (challenge) =>
        takeChallenge(registrationChallenges, challenge, {
          userId,
          origin: where.origin,
          rpId: where.rpId,
        }),
      expectedOrigin: where.origin,
      expectedRPID: where.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
    });
  } catch {
    return null;
  }
  if (!verification.verified) return null;
  const { credential } = verification.registrationInfo;
  if (getPasskey(credential.id)) return null;
  const row = {
    id: credential.id,
    user_id: userId,
    rp_id: where.rpId,
    public_key: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: credential.transports
      ? JSON.stringify(credential.transports)
      : null,
    name,
    created_at: new Date().toISOString(),
  };
  insertPasskey(row);
  return { ...row, last_used_at: null };
}

// --- Login --------------------------------------------------------------

/**
 * Options for a username-less login (discoverable credentials). `client` is
 * the requester's rate-limit bucket (see ipBucketKey), or null when the
 * address cannot tell clients apart; those share one bucket, under the same
 * cap.
 */
export async function passkeyLoginOptions(
  where: PasskeyOrigin,
  client: string | null,
) {
  const challenge = newChallenge();
  const options = await generateAuthenticationOptions({
    rpID: where.rpId,
    challenge,
    userVerification: 'required',
  });
  rememberChallenge(loginChallenges, options.challenge, {
    userId: null,
    origin: where.origin,
    rpId: where.rpId,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
    client: client ?? UNKNOWN_CLIENT,
  });
  return options;
}

/**
 * What a login response proves: the user, or why not. `expired`: its
 * challenge is unknown, used or past its five minutes (fetch new options and
 * try again); `invalid`: the credential is unknown, made for another host,
 * belongs to someone else than its user handle says, or does not verify.
 */
export type PasskeyLoginResult =
  | { userId: string }
  | { problem: 'expired' | 'invalid' };

export async function verifyPasskeyLogin(
  where: PasskeyOrigin,
  response: AuthenticationResponseJSON,
): Promise<PasskeyLoginResult> {
  const challenge = challengeOf(response);
  const pending = challenge ? loginChallenges.get(challenge) : undefined;
  if (!challenge || !pending || pending.expiresAt <= Date.now()) {
    if (challenge) loginChallenges.delete(challenge);
    return { problem: 'expired' };
  }
  const row = getPasskey(response.id);
  // Unknown, created for another host, or presented under another user's
  // handle: refuse before any verification, and spend the challenge.
  if (
    !row ||
    row.rp_id !== where.rpId ||
    userHandleOf(response) !== row.user_id
  ) {
    loginChallenges.delete(challenge);
    return { problem: 'invalid' };
  }
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: (value) =>
        takeChallenge(loginChallenges, value, {
          userId: null,
          origin: where.origin,
          rpId: where.rpId,
        }),
      expectedOrigin: where.origin,
      expectedRPID: where.rpId,
      credential: {
        id: row.id,
        publicKey: Buffer.from(row.public_key, 'base64url'),
        counter: row.counter,
        transports: parseTransports(row.transports) as never,
      },
      requireUserVerification: true,
    });
  } catch {
    return { problem: 'invalid' };
  }
  if (!verification.verified) return { problem: 'invalid' };
  recordPasskeyUse(row.id, verification.authenticationInfo.newCounter);
  return { userId: row.user_id };
}

/** The challenge the client signed, from its clientDataJSON. */
function challengeOf(response: AuthenticationResponseJSON): string | null {
  try {
    const client = JSON.parse(
      Buffer.from(response.response.clientDataJSON, 'base64url').toString(
        'utf8',
      ),
    ) as { challenge?: unknown };
    return typeof client.challenge === 'string' ? client.challenge : null;
  } catch {
    return null;
  }
}

/**
 * The user handle the authenticator returned: the user ID registration
 * stored (see passkeyRegistrationOptions). A username-less login must have
 * one.
 */
function userHandleOf(response: AuthenticationResponseJSON): string | null {
  const handle = response.response.userHandle;
  if (typeof handle !== 'string' || !handle) return null;
  return Buffer.from(handle, 'base64url').toString('utf8');
}
