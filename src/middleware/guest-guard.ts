/**
 * Default-deny guard for read-only guest accounts.
 *
 * Mounted on `/api/*` before every route module. For requests that carry a
 * valid *guest* session it allows only the explicit (method, path) pairs in
 * GUEST_ROUTE_ALLOWLIST; every other route — including routes added later —
 * answers 403. Non-guest and unauthenticated requests pass straight through
 * to the route's own authentication.
 *
 * The allowlist only decides which handlers a guest may reach. Each allowed
 * handler still authorizes the specific workspace with `canViewGroup`
 * (src/guest-access.ts) and answers 404 for anything not granted.
 */
import type { Context, Next } from 'hono';

import { isSessionExpired } from '../auth.js';
import { GUEST_READ_ONLY_ERROR } from '../guest-access.js';
import { getGuestAccountState } from '../guest-accounts.js';
import { getCachedSessionWithUser } from '../web-context.js';
import { verifySessionFromHeaders } from './auth.js';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

const SEG = '[^/]+';

/**
 * Every route a guest session may call. Keep this minimal: anything absent is
 * denied. GET entries also admit HEAD.
 */
export const GUEST_ROUTE_ALLOWLIST: ReadonlyArray<{
  method: Method;
  pattern: RegExp;
  note: string;
}> = [
  // Public, session-agnostic endpoints (login page, branding, health).
  { method: 'GET', pattern: /^\/api\/auth\/status$/, note: 'init status' },
  {
    method: 'GET',
    pattern: /^\/api\/auth\/register\/status$/,
    note: 'registration status',
  },
  { method: 'POST', pattern: /^\/api\/auth\/login$/, note: 'log in again' },
  {
    method: 'POST',
    pattern: /^\/api\/auth\/login\/2fa$/,
    note: 'log in again (second factor)',
  },
  {
    method: 'POST',
    pattern: /^\/api\/auth\/passkey\/login(\/options)?$/,
    note: 'log in again (passkey)',
  },
  {
    method: 'POST',
    pattern: /^\/api\/auth\/pair-codes\/redeem$/,
    note: 'log in again (pairing code)',
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/auth/avatars/${SEG}$`),
    note: 'avatar images',
  },
  {
    method: 'GET',
    pattern: /^\/api\/config\/appearance\/public$/,
    note: 'branding',
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/config/brand-assets/${SEG}$`),
    note: 'brand assets',
  },
  { method: 'GET', pattern: /^\/api\/health$/, note: 'health probe' },
  {
    method: 'GET',
    pattern: /^\/api\/build$/,
    note: 'frontend build id (stale-page prompt)',
  },

  // Own account.
  { method: 'GET', pattern: /^\/api\/auth\/me$/, note: 'current user' },
  { method: 'POST', pattern: /^\/api\/auth\/logout$/, note: 'log out' },
  { method: 'PUT', pattern: /^\/api\/auth\/password$/, note: 'own password' },
  { method: 'GET', pattern: /^\/api\/auth\/sessions$/, note: 'own sessions' },
  {
    method: 'DELETE',
    pattern: new RegExp(`^/api/auth/sessions/${SEG}$`),
    note: 'revoke own session',
  },

  // Granted workspaces: list, conversation history, sessions, traces.
  { method: 'GET', pattern: /^\/api\/groups\/?$/, note: 'workspace list' },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/groups/${SEG}/messages$`),
    note: 'message history',
  },
  {
    method: 'GET',
    pattern: new RegExp(
      `^/api/groups/${SEG}/messages/${SEG}/attachments/\\d+/original$`,
    ),
    note: 'attachment original',
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/groups/${SEG}/(agents|sessions)$`),
    note: 'session list',
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/groups/${SEG}/turn-traces/${SEG}$`),
    note: 'stored turn trace',
  },
  { method: 'GET', pattern: /^\/api\/follow-ups$/, note: 'visible queue' },
  {
    method: 'GET',
    pattern: /^\/api\/inbox\/pending-questions$/,
    note: 'pending questions of granted workspaces',
  },
  { method: 'GET', pattern: /^\/api\/workspaces\/?$/, note: 'workspaces' },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/workspaces/${SEG}$`),
    note: 'workspace detail',
  },

  // Files (system directories are filtered inside the handlers).
  {
    method: 'GET',
    pattern: new RegExp(`^/api/groups/${SEG}/files$`),
    note: 'file list',
  },
  {
    method: 'GET',
    pattern: new RegExp(
      `^/api/groups/${SEG}/files/(download|preview|office-preview|content)/${SEG}$`,
    ),
    note: 'file read',
  },

  // Workspace memory (read only).
  {
    method: 'GET',
    pattern: new RegExp(`^/api/memory/workspaces/${SEG}/items$`),
    note: 'memory list',
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/memory/workspaces/${SEG}/items/search$`),
    note: 'memory search',
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/memory/workspaces/${SEG}/items/${SEG}$`),
    note: 'memory item',
  },
  {
    method: 'GET',
    pattern: new RegExp(
      `^/api/memory/workspaces/${SEG}/items/${SEG}/versions$`,
    ),
    note: 'memory versions',
  },

  // Automations of granted workspaces (read only; shell commands and their
  // output are left out by the handlers).
  {
    method: 'GET',
    pattern: /^\/api\/automations\/?$/,
    note: 'automation list',
  },
  {
    method: 'GET',
    // Not `for-session`: that lookup is the creator's own.
    pattern: new RegExp(`^/api/automations/(?!for-session$)${SEG}$`),
    note: 'automation detail',
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/automations/${SEG}/runs$`),
    note: 'automation runs',
  },

  // Deliberately absent reads: git status/diff (a diff can show the dot
  // files the file routes hide), model selection (the owner's model
  // connections), context usage (token usage; only the composer shows it),
  // workspace env/MCP, IM groups, delete impact, channel and runtime-session
  // mounts, /api/status*.
];

export function isGuestRouteAllowed(method: string, path: string): boolean {
  const normalized =
    method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  return GUEST_ROUTE_ALLOWLIST.some(
    (entry) => entry.method === normalized && entry.pattern.test(path),
  );
}

/** The live session a request acts as (Bearer or cookie), or null. */
function resolveRequestSession(c: Context) {
  const verified = verifySessionFromHeaders(
    c.req.header('cookie'),
    c.req.header('authorization'),
  );
  const session = verified && getCachedSessionWithUser(verified.token);
  return session && !isSessionExpired(session.expires_at) ? session : null;
}

export const guestGuardMiddleware = async (c: Context, next: Next) => {
  const session = resolveRequestSession(c);
  if (!session || session.role !== 'guest') return next();
  const denial = guestRequestDenial(session.user_id, c.req.method, c.req.path);
  if (denial) return c.json({ error: denial }, 403);
  return next();
};

/**
 * Why a guest request must be refused, or null when it may proceed. Shared by
 * the global guard and authMiddleware (defense in depth for routes that a
 * future refactor might mount outside `/api/*`).
 */
export function guestRequestDenial(
  guestUserId: string,
  method: string,
  path: string,
): string | null {
  // Logging out must always work, even for an account that was just cut off.
  if (method.toUpperCase() === 'POST' && path === '/api/auth/logout') {
    return null;
  }
  // Owner state is re-read on every guest request (never cached), so
  // disabling or deleting the owner cuts the guest off immediately.
  const state = getGuestAccountState(guestUserId);
  if (!state.valid) return 'Account disabled';
  if (!isGuestRouteAllowed(method, path)) return GUEST_READ_ONLY_ERROR;
  return null;
}
