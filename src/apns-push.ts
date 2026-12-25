/**
 * Native iOS APNs push delivery (zero external dependencies: Node.js `node:http2` + `node:crypto`).
 *
 * Supports two mutually exclusive transport modes configured via environment variables:
 * 1. Direct Apple APNs HTTP/2 (recommended for self-signed / personal team builds):
 *    - APNS_KEY_PATH (0600 AuthKey_<ID>.p8 file)
 *    - APNS_KEY_ID
 *    - APNS_TEAM_ID
 *    - APNS_BUNDLE_ID (optional default; subscription bundle_id takes precedence)
 * 2. Stateless Push Relay (for community TestFlight builds without local .p8):
 *    - APNS_RELAY_URL (HTTPS endpoint accepting POST JSON)
 *    - APNS_RELAY_TOKEN (optional Bearer token)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';

import {
  deleteApnsPushSubscription,
  listApnsPushSubscriptions,
  markApnsPushSuccess,
  type ApnsPushSubscription,
} from './apns-push-store.js';
import { logger } from './logger.js';

export interface ApnsPushPayload {
  title: string;
  body: string;
  workspaceJid?: string;
  sessionId?: string;
  kind?: string;
  threadId?: string;
}

export interface ApnsDirectConfig {
  mode: 'direct';
  keyPem: string;
  keyId: string;
  teamId: string;
  defaultBundleId: string;
}

export interface ApnsRelayConfig {
  mode: 'relay';
  relayUrl: string;
  relayToken?: string;
}

export type ApnsConfig = ApnsDirectConfig | ApnsRelayConfig;

export interface ApnsSendResult {
  ok: boolean;
  gone?: boolean;
  statusCode?: number;
  reason?: string;
}

export interface ApnsDeliverySummary {
  attempted: number;
  delivered: number;
  removed: number;
}

const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com';
const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
const APNS_REQUEST_TIMEOUT_MS = 10_000;
const APNS_JWT_TTL_SECONDS = 50 * 60; // Apple allows up to 60 minutes; rotate at 50m.

const GONE_APNS_REASONS = new Set([
  'Unregistered',
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
]);

let cachedJwt: { token: string; issuedAt: number; cacheKey: string } | null =
  null;

function base64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/** Generate an ES256 APNs provider token (RFC 7519 + IEEE P1363 raw signature). */
export function buildApnsJwt(
  config: Pick<ApnsDirectConfig, 'keyPem' | 'keyId' | 'teamId'>,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const cacheKey = `${config.teamId}:${config.keyId}`;
  if (
    cachedJwt &&
    cachedJwt.cacheKey === cacheKey &&
    nowSeconds >= cachedJwt.issuedAt &&
    nowSeconds - cachedJwt.issuedAt < APNS_JWT_TTL_SECONDS
  ) {
    return cachedJwt.token;
  }

  const header = base64Url(
    JSON.stringify({ alg: 'ES256', kid: config.keyId, typ: 'JWT' }),
  );
  const claims = base64Url(
    JSON.stringify({ iss: config.teamId, iat: nowSeconds }),
  );
  const signingInput = `${header}.${claims}`;

  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: config.keyPem,
    dsaEncoding: 'ieee-p1363',
  });
  const token = `${signingInput}.${base64Url(signature)}`;
  cachedJwt = { token, issuedAt: nowSeconds, cacheKey };
  return token;
}

export function resetApnsJwtCacheForTests(): void {
  cachedJwt = null;
}

export function resolveApnsConfig(
  env: NodeJS.ProcessEnv = process.env,
): ApnsConfig | null {
  const keyPath = env.APNS_KEY_PATH?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  if (keyPath && keyId && teamId) {
    try {
      const keyPem = fs.readFileSync(keyPath, 'utf8');
      if (keyPem.includes('BEGIN PRIVATE KEY')) {
        return {
          mode: 'direct',
          keyPem,
          keyId,
          teamId,
          defaultBundleId: env.APNS_BUNDLE_ID?.trim() || 'io.happyclaw.ios',
        };
      }
    } catch (err) {
      logger.warn({ err, keyPath }, 'Failed to read APNS_KEY_PATH');
    }
  }

  const relayUrl = env.APNS_RELAY_URL?.trim();
  if (relayUrl && /^https:\/\//i.test(relayUrl)) {
    return {
      mode: 'relay',
      relayUrl,
      relayToken: env.APNS_RELAY_TOKEN?.trim() || undefined,
    };
  }

  return null;
}

export function getApnsStatus(env: NodeJS.ProcessEnv = process.env): {
  available: boolean;
  mode: 'direct' | 'relay' | 'unconfigured';
} {
  const cfg = resolveApnsConfig(env);
  if (!cfg) return { available: false, mode: 'unconfigured' };
  return { available: true, mode: cfg.mode };
}

export function maskDeviceToken(token: string): string {
  if (token.length < 16) return '***';
  return `${token.slice(0, 8)}…${token.slice(-8)}`;
}

export function buildApnsBody(
  payload: ApnsPushPayload,
): Record<string, unknown> {
  const aps: Record<string, unknown> = {
    alert: {
      title: payload.title,
      body: payload.body,
    },
    sound: 'default',
  };
  if (payload.threadId) {
    aps['thread-id'] = payload.threadId;
  }
  const body: Record<string, unknown> = { aps };
  if (payload.workspaceJid) body.workspaceJid = payload.workspaceJid;
  if (payload.sessionId) body.sessionId = payload.sessionId;
  if (payload.kind) body.kind = payload.kind;
  return body;
}

export async function sendApnsDirect(
  subscription: ApnsPushSubscription,
  payload: ApnsPushPayload,
  config: ApnsDirectConfig,
): Promise<ApnsSendResult> {
  const origin =
    subscription.environment === 'sandbox'
      ? APNS_SANDBOX_ORIGIN
      : APNS_PRODUCTION_ORIGIN;
  const topic = subscription.bundle_id || config.defaultBundleId;
  const jwt = buildApnsJwt(config);
  const bodyBytes = Buffer.from(JSON.stringify(buildApnsBody(payload)), 'utf8');

  return new Promise<ApnsSendResult>((resolve) => {
    let settled = false;
    const finish = (res: ApnsSendResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const client = http2.connect(origin);
    const timer = setTimeout(() => {
      client.destroy();
      finish({ ok: false, reason: 'timeout' });
    }, APNS_REQUEST_TIMEOUT_MS);

    client.on('error', (err) => {
      clearTimeout(timer);
      client.destroy();
      finish({ ok: false, reason: err.message });
    });

    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${subscription.device_token}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json',
      'content-length': String(bodyBytes.length),
    });

    let statusCode = 0;
    const chunks: Buffer[] = [];
    req.on('response', (headers) => {
      statusCode = Number(headers[':status'] ?? 0);
    });
    req.on('data', (chunk: Buffer) => {
      if (chunks.reduce((sum, b) => sum + b.length, 0) < 4096) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      clearTimeout(timer);
      client.close();
      if (statusCode >= 200 && statusCode < 300) {
        finish({ ok: true, statusCode });
        return;
      }
      let reason: string | undefined;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          reason?: string;
        };
        reason = parsed.reason;
      } catch {
        // ignore non-json error body
      }
      const gone =
        statusCode === 410 ||
        (typeof reason === 'string' && GONE_APNS_REASONS.has(reason));
      finish({ ok: false, gone, statusCode, reason });
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      client.destroy();
      finish({ ok: false, reason: err.message });
    });

    req.end(bodyBytes);
  });
}

export async function sendApnsViaRelay(
  subscription: ApnsPushSubscription,
  payload: ApnsPushPayload,
  config: ApnsRelayConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ApnsSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), APNS_REQUEST_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (config.relayToken) {
      headers.Authorization = `Bearer ${config.relayToken}`;
    }
    const res = await fetchImpl(config.relayUrl, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        device_token: subscription.device_token,
        bundle_id: subscription.bundle_id,
        environment: subscription.environment,
        payload: buildApnsBody(payload),
      }),
    });
    if (res.ok) {
      return { ok: true, statusCode: res.status };
    }
    const text = await res.text().catch(() => '');
    const gone =
      res.status === 410 ||
      text.includes('Unregistered') ||
      text.includes('BadDeviceToken');
    return {
      ok: false,
      gone,
      statusCode: res.status,
      reason: text.slice(0, 200),
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ApnsDeliveryDeps {
  resolveConfig: () => ApnsConfig | null;
  listSubscriptions: (userId: string) => ApnsPushSubscription[];
  sendDirect: typeof sendApnsDirect;
  sendRelay: typeof sendApnsViaRelay;
  deleteSubscription: (deviceToken: string) => void;
  markSuccess: (deviceToken: string) => void;
}

const defaultApnsDeps: ApnsDeliveryDeps = {
  resolveConfig: () => resolveApnsConfig(),
  listSubscriptions: listApnsPushSubscriptions,
  sendDirect: sendApnsDirect,
  sendRelay: sendApnsViaRelay,
  deleteSubscription: (token) => void deleteApnsPushSubscription(token),
  markSuccess: markApnsPushSuccess,
};

export async function deliverApnsToUser(
  userId: string,
  payload: ApnsPushPayload,
  deps: ApnsDeliveryDeps = defaultApnsDeps,
): Promise<ApnsDeliverySummary> {
  const subscriptions = deps.listSubscriptions(userId);
  if (subscriptions.length === 0) {
    return { attempted: 0, delivered: 0, removed: 0 };
  }
  const config = deps.resolveConfig();
  if (!config) {
    return { attempted: subscriptions.length, delivered: 0, removed: 0 };
  }

  const summary: ApnsDeliverySummary = {
    attempted: subscriptions.length,
    delivered: 0,
    removed: 0,
  };

  await Promise.all(
    subscriptions.map(async (sub) => {
      const result =
        config.mode === 'direct'
          ? await deps.sendDirect(sub, payload, config)
          : await deps.sendRelay(sub, payload, config);
      if (result.ok) {
        summary.delivered += 1;
        deps.markSuccess(sub.device_token);
        return;
      }
      if (result.gone) {
        summary.removed += 1;
        deps.deleteSubscription(sub.device_token);
        return;
      }
      logger.warn(
        {
          userId,
          deviceToken: maskDeviceToken(sub.device_token),
          statusCode: result.statusCode,
          reason: result.reason,
        },
        'APNs push delivery failed',
      );
    }),
  );

  return summary;
}
