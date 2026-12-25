/**
 * Blue-green rollout runtime control (Standby -> Active -> Draining).
 *
 * Inspired by AsterGate's slotted rollout model: a new slot boots in `standby`
 * (HTTP health ready, zero background loops, zero IM connections, zero orphan
 * killing), gets promoted to `active` once the old slot enters `draining`,
 * while the draining slot releases IM transports and schedulers immediately
 * and lets its in-flight Agent runners finish naturally before exiting.
 *
 * When `HAPPYCLAW_SLOT` and `HAPPYCLAW_ROLLOUT_TOKEN_FILE` are unset (standard
 * single-process deployments), the process starts directly in `active` and the
 * internal rollout routes return 404.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Hono } from 'hono';

import { logger } from './logger.js';

export type RolloutRole = 'standby' | 'active' | 'draining';

export interface RolloutStatus {
  slot: string | null;
  role: RolloutRole;
  pid: number;
  startedAt: string;
  roleChangedAt: string;
  activeSessions: string[];
  activeQueryCount: number;
  activeRunnerCount: number;
  imDisconnected: boolean;
  drainingSince: string | null;
  capabilities: readonly string[];
}

export interface RolloutPromoteOptions {
  handover: boolean;
  peerActiveSessionIds: string[];
}

export interface RolloutDrainOptions {
  maxDrainMs: number;
  exitWhenIdle: boolean;
}

export interface RolloutDrainResult {
  activeSessions: string[];
  imDisconnected: boolean;
}

export interface RolloutHooks {
  getActivity: () => {
    activeSessions: string[];
    activeQueryCount: number;
    activeRunnerCount: number;
    imDisconnected: boolean;
  };
  activateFromStandby: (options: RolloutPromoteOptions) => Promise<void>;
  beginDrain: (options: RolloutDrainOptions) => Promise<RolloutDrainResult>;
  setPeerDrainingSessions?: (sessionIds: string[]) => void;
  disconnectWebSockets?: (reason?: string) => number;
}

const CAPABILITIES = Object.freeze([
  'standby',
  'drain',
  'handover',
  'event-bus',
  'ws-handover',
]);
const DEFAULT_MAX_DRAIN_MS = 3_600_000; // 1 hour

function normalizeSlot(raw: string | undefined): string | null {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  return trimmed === 'a' || trimmed === 'b' ? trimmed : null;
}

function normalizeInitialRole(
  raw: string | undefined,
  slot: string | null,
): RolloutRole {
  if (!slot) return 'active';
  return raw?.trim().toLowerCase() === 'standby' ? 'standby' : 'active';
}

const startedAt = new Date().toISOString();
let currentSlot: string | null = normalizeSlot(process.env.HAPPYCLAW_SLOT);
let currentRole: RolloutRole = normalizeInitialRole(
  process.env.HAPPYCLAW_INITIAL_ROLE,
  currentSlot,
);
let roleChangedAt = startedAt;
let drainingSince: string | null = null;
let hooks: RolloutHooks | null = null;
let promoteInFlight: Promise<void> | null = null;
let drainInFlight: Promise<RolloutDrainResult> | null = null;

export function getRolloutSlot(): string | null {
  return currentSlot;
}

export function getRolloutRole(): RolloutRole {
  return currentRole;
}

export function isStandbyStartup(): boolean {
  return currentRole === 'standby';
}

export function registerRolloutHooks(nextHooks: RolloutHooks): void {
  hooks = nextHooks;
}

export function getRolloutStatus(): RolloutStatus {
  const activity = hooks?.getActivity() ?? {
    activeSessions: [],
    activeQueryCount: 0,
    activeRunnerCount: 0,
    imDisconnected: currentRole === 'standby',
  };
  return {
    slot: currentSlot,
    role: currentRole,
    pid: process.pid,
    startedAt,
    roleChangedAt,
    activeSessions: activity.activeSessions,
    activeQueryCount: activity.activeQueryCount,
    activeRunnerCount: activity.activeRunnerCount,
    imDisconnected: activity.imDisconnected,
    drainingSince,
    capabilities: CAPABILITIES,
  };
}

/** Test seam: reset rollout state with explicit env values. */
export function resetRolloutStateForTests(options?: {
  slot?: string | null;
  role?: RolloutRole;
}): void {
  currentSlot = options?.slot ?? null;
  currentRole = options?.role ?? 'active';
  roleChangedAt = new Date().toISOString();
  drainingSince = currentRole === 'draining' ? roleChangedAt : null;
  hooks = null;
  promoteInFlight = null;
  drainInFlight = null;
}

function readConfiguredRolloutToken(): string | null {
  const tokenFile = process.env.HAPPYCLAW_ROLLOUT_TOKEN_FILE?.trim();
  if (!tokenFile) return null;
  try {
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    return token.length >= 16 ? token : null;
  } catch {
    return null;
  }
}

function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function timingSafeTokenEquals(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function authorizeRolloutRequest(
  c: any,
): { ok: true } | { ok: false; status: 401 | 403 | 404 } {
  const expected = readConfiguredRolloutToken();
  if (!expected) return { ok: false, status: 404 };

  // Never trust requests arriving through any reverse proxy or external hop.
  if (
    c.req.header('x-forwarded-for') ||
    c.req.header('x-real-ip') ||
    c.req.header('forwarded')
  ) {
    return { ok: false, status: 403 };
  }

  const remoteAddress: string | undefined =
    c.env?.incoming?.socket?.remoteAddress;
  if (remoteAddress !== undefined && !isLoopbackAddress(remoteAddress)) {
    return { ok: false, status: 403 };
  }

  const authHeader = c.req.header('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match || !timingSafeTokenEquals(match[1], expected)) {
    return { ok: false, status: 401 };
  }
  return { ok: true };
}

export const rolloutRoutes = new Hono();

rolloutRoutes.use('*', async (c, next) => {
  const auth = authorizeRolloutRequest(c);
  if (!auth.ok) {
    return c.json(
      { error: auth.status === 404 ? 'Not found' : 'Unauthorized' },
      auth.status,
    );
  }
  c.header('Cache-Control', 'no-store');
  await next();
});

async function parseOptionalJsonObject(
  c: any,
): Promise<
  { ok: true; body: Record<string, unknown> } | { ok: false; error: string }
> {
  const raw = await c.req.text();
  if (!raw.trim()) return { ok: true, body: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Request body must be a JSON object' };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON body: ${err instanceof Error ? err.message : 'parse error'}`,
    };
  }
}

rolloutRoutes.get('/status', (c) => {
  return c.json(getRolloutStatus());
});

rolloutRoutes.post('/peer-sessions', async (c) => {
  const parsed = await parseOptionalJsonObject(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const body = parsed.body as { activeSessionIds?: unknown };
  const ids = Array.isArray(body.activeSessionIds)
    ? body.activeSessionIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];
  hooks?.setPeerDrainingSessions?.(ids);
  return c.json({ ok: true, peerActiveCount: ids.length });
});

rolloutRoutes.post('/promote', async (c) => {
  if (currentRole === 'active') {
    return c.json({
      ok: true,
      alreadyActive: true,
      status: getRolloutStatus(),
    });
  }
  if (currentRole === 'draining') {
    return c.json(
      { error: 'Cannot promote a draining slot', status: getRolloutStatus() },
      409,
    );
  }
  if (!hooks) {
    return c.json({ error: 'Rollout hooks not initialized' }, 503);
  }

  const parsed = await parseOptionalJsonObject(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const body = parsed.body as {
    handover?: unknown;
    peerActiveSessionIds?: unknown;
  };
  const handover = body.handover !== false;
  const peerActiveSessionIds = Array.isArray(body.peerActiveSessionIds)
    ? body.peerActiveSessionIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];

  if (!promoteInFlight) {
    promoteInFlight = (async () => {
      logger.info(
        {
          slot: currentSlot,
          handover,
          peerActiveCount: peerActiveSessionIds.length,
        },
        'Rollout: promoting standby slot to active',
      );
      await hooks!.activateFromStandby({ handover, peerActiveSessionIds });
      currentRole = 'active';
      roleChangedAt = new Date().toISOString();
      logger.info({ slot: currentSlot }, 'Rollout: slot promoted to active');
    })().finally(() => {
      promoteInFlight = null;
    });
  }

  try {
    await promoteInFlight;
  } catch (err) {
    logger.error({ err, slot: currentSlot }, 'Rollout: promote failed');
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Promote failed',
        status: getRolloutStatus(),
      },
      500,
    );
  }

  return c.json({ ok: true, status: getRolloutStatus() });
});

rolloutRoutes.post('/drain', async (c) => {
  if (currentRole === 'standby') {
    return c.json(
      { error: 'Cannot drain a standby slot', status: getRolloutStatus() },
      409,
    );
  }
  if (!hooks) {
    return c.json({ error: 'Rollout hooks not initialized' }, 503);
  }

  const parsed = await parseOptionalJsonObject(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const body = parsed.body as {
    maxDrainMs?: unknown;
    exitWhenIdle?: unknown;
  };
  const rawMaxDrain =
    typeof body.maxDrainMs === 'number' && Number.isFinite(body.maxDrainMs)
      ? Math.max(
          5_000,
          Math.min(24 * 60 * 60 * 1000, Math.trunc(body.maxDrainMs)),
        )
      : DEFAULT_MAX_DRAIN_MS;
  const exitWhenIdle = body.exitWhenIdle !== false;

  if (currentRole === 'draining' && !drainInFlight) {
    return c.json({
      ok: true,
      alreadyDraining: true,
      status: getRolloutStatus(),
    });
  }

  if (!drainInFlight) {
    currentRole = 'draining';
    const nowIso = new Date().toISOString();
    roleChangedAt = nowIso;
    drainingSince = nowIso;
    drainInFlight = hooks
      .beginDrain({ maxDrainMs: rawMaxDrain, exitWhenIdle })
      .finally(() => {
        drainInFlight = null;
      });
  }

  try {
    const result = await drainInFlight;
    return c.json({
      ok: true,
      activeSessions: result.activeSessions,
      imDisconnected: result.imDisconnected,
      status: getRolloutStatus(),
    });
  } catch (err) {
    logger.error({ err, slot: currentSlot }, 'Rollout: drain failed');
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Drain failed',
        status: getRolloutStatus(),
      },
      500,
    );
  }
});

rolloutRoutes.post('/disconnect-ws', async (c) => {
  const parsed = await parseOptionalJsonObject(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const body = parsed.body as { reason?: unknown };
  const reason =
    typeof body.reason === 'string' && body.reason.trim().length > 0
      ? body.reason.trim().slice(0, 80)
      : 'rollout_handover';
  const closedCount = hooks?.disconnectWebSockets?.(reason) ?? 0;
  logger.info(
    { slot: currentSlot, role: currentRole, reason, closedCount },
    'Rollout: gracefully disconnected WebSocket clients (1001)',
  );
  return c.json({ ok: true, closedCount });
});
