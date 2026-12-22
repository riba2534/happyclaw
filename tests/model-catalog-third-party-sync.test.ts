/**
 * Periodic model catalog sync for generic (non-magpie) third-party gateways
 * such as AsterGate / OpenAI-compatible `/v1/models` relays:
 * - scheduled polling every 6h (including upgrading legacy `checkedAt`-only connections)
 * - timely follow-up when new models (e.g. claude-opus-5-6, claude-sonnet-5-6) appear
 * - capability metadata prefill, MAX_PROVIDER_MODELS limit, retired model marking
 * - zero runner/session disruption and preservation of admin-overridden fields
 * - graceful long backoff & quiet logging for unsupported `/v1/models` endpoints
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-third-party-catalog-'),
);

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DATA_DIR: tmpDir,
  STORE_DIR: path.join(tmpDir, 'db'),
  GROUPS_DIR: path.join(tmpDir, 'groups'),
}));

const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../src/logger.js', () => ({ logger }));

const currentUser = vi.hoisted(() => ({ n: 0 }));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../src/middleware/auth.ts')>();
  return {
    ...real,
    authMiddleware: async (c: any, next: any) => {
      c.set('user', {
        id: `catalog-admin-${currentUser.n}`,
        username: 'catalog-admin',
        display_name: 'Admin',
        role: 'admin',
        status: 'active',
        permissions: [],
        must_change_password: false,
      });
      return next();
    },
  };
});

const web = await import('../src/web.js');
const db = await import('../src/db.js');
const runtimeConfig = await import('../src/runtime-config.js');
const catalog = await import('../src/model-catalog-sync.js');

const queue = {
  stopGroup: vi.fn(async () => {}),
  listDescendantJids: () => [],
  pauseGroupsForMutation: vi.fn(() => ({ id: 0 })),
  resumeGroupsAfterMutation: vi.fn(),
  blockGroupsForRuntimeSafety: vi.fn(),
  unblockGroupsForRuntimeSafety: vi.fn(),
  drainProviderRunnersForCredentialRefresh: vi.fn(() => 0),
  getStatus: vi.fn(() => ({ groups: [] as unknown[] })),
};
const app = web.createAppForTest({
  queue,
  getRegisteredGroups: () => ({}),
  sessions: {},
} as any);

type UpstreamResponse = {
  status: number;
  contentType?: string;
  body: unknown;
};

const GATEWAY_KEY = 'aster-gateway-key-0123456789';
let server: http.Server;
let gatewayUrl = '';
let requestsSeen = 0;
let upstreamResponder: (req: http.IncomingMessage) => UpstreamResponse;

function defaultModelsResponse(ids: string[]): UpstreamResponse {
  return {
    status: 200,
    body: {
      object: 'list',
      data: ids.map((id) => ({
        id,
        object: 'model',
        owned_by: 'anthropic',
      })),
    },
  };
}

beforeAll(async () => {
  fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'groups'), { recursive: true });
  db.initDatabase();
  server = http.createServer((req, res) => {
    requestsSeen += 1;
    const answer = upstreamResponder(req);
    const contentType = answer.contentType ?? 'application/json';
    res.writeHead(answer.status, { 'content-type': contentType });
    res.end(
      typeof answer.body === 'string'
        ? answer.body
        : JSON.stringify(answer.body),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  currentUser.n += 1;
  requestsSeen = 0;
  upstreamResponder = () =>
    defaultModelsResponse(['claude-opus-5-5', 'claude-sonnet-5-5']);
  vi.clearAllMocks();
  for (const provider of runtimeConfig.getProviders()) {
    runtimeConfig.deleteProvider(provider.id);
  }
});

async function request(method: string, route: string, body?: unknown) {
  const response = await app.request(`/api/config/claude${route}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

function createGateway(
  overrides: Partial<Parameters<typeof runtimeConfig.createProvider>[0]> = {},
) {
  return runtimeConfig.createProvider({
    name: 'AsterGate',
    type: 'third_party',
    anthropicBaseUrl: gatewayUrl,
    anthropicAuthToken: GATEWAY_KEY,
    anthropicAuthMode: 'bearer',
    anthropicModel: 'claude-opus-5-5',
    models: [
      { id: 'claude-opus-5-5', contextWindow: 1_000_000 },
      { id: 'claude-sonnet-5-5', contextWindow: 1_000_000 },
    ],
    ...overrides,
  });
}

describe('third-party gateway periodic catalog sync', () => {
  test('legacy checkedAt-only connection is still due and syncs on schedule without permanent skip', async () => {
    const provider = createGateway();
    const start = Date.parse('2026-12-01T00:00:00.000Z');
    // Simulate a connection checked by the previous one-time magpie probe.
    catalog.noteConnectionModelList(provider, null, start - 3_600_000);
    const legacy = runtimeConfig.getProviderById(provider.id)!;
    expect(legacy.catalog?.checkedAt).toBeTruthy();
    expect(legacy.catalog?.syncedAt).toBeUndefined();
    expect(catalog.catalogSyncSkip(legacy, start)).toBeNull();
    expect(catalog.catalogSyncDue(legacy, start)).toBe(true);

    await catalog.runCatalogSyncPass({ now: start });
    const synced = runtimeConfig.getProviderById(provider.id)!;
    expect(synced.gateway).toBeUndefined();
    expect(synced.catalog?.syncedAt).toBe(new Date(start).toISOString());
    expect(synced.catalog?.knownIds).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    // Public API now exposes catalog state for synced third-party gateways.
    expect(runtimeConfig.toPublicProvider(synced).catalog).toMatchObject({
      autoAdd: false,
      syncedAt: new Date(start).toISOString(),
      error: null,
      newModels: [],
    });
    // Recently synced skips within 60s; schedule waits 6 hours.
    expect(catalog.catalogSyncSkip(synced, start + 30_000)).toBe('recent');
    expect(catalog.catalogSyncSkip(synced, start + 61_000)).toBeNull();
    expect(catalog.catalogSyncDue(synced, start + 5 * 3_600_000)).toBe(false);
    expect(catalog.catalogSyncDue(synced, start + 6 * 3_600_000)).toBe(true);
    expect(queue.stopGroup).not.toHaveBeenCalled();
  });

  test('detects newly released models on a third-party gateway, enriches capabilities, and follows up cleanly', async () => {
    const provider = createGateway({
      models: [
        {
          id: 'claude-opus-5-5',
          contextWindow: 500_000,
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        },
        { id: 'claude-sonnet-5-5', contextWindow: 1_000_000 },
      ],
    });
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    await catalog.runCatalogSyncPass({ now: t0 });

    // Gateway rolls out Opus 5.6 & Sonnet 5.6 and retires Sonnet 5.5.
    upstreamResponder = () =>
      defaultModelsResponse([
        'claude-opus-5-5',
        'claude-opus-5-6',
        'claude-sonnet-5-6',
      ]);
    const t1 = t0 + 6 * 3_600_000;
    await catalog.runCatalogSyncPass({ now: t1 });

    const afterWait = runtimeConfig.getProviderById(provider.id)!;
    // Admin overrides on Opus 5.5 are preserved verbatim.
    expect(
      afterWait.models?.find((m) => m.id === 'claude-opus-5-5'),
    ).toMatchObject({
      contextWindow: 500_000,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      vendor: 'anthropic',
    });
    // Retired model is marked, never deleted.
    expect(
      afterWait.models?.find((m) => m.id === 'claude-sonnet-5-5')
        ?.upstreamMissingSince,
    ).toBe(new Date(t1).toISOString());
    // New models wait in newModels with capability metadata prefilled (1M window).
    expect(afterWait.catalog?.newModels).toEqual([
      expect.objectContaining({
        id: 'claude-opus-5-6',
        contextWindow: 1_000_000,
        vendor: 'anthropic',
      }),
      expect.objectContaining({
        id: 'claude-sonnet-5-6',
        contextWindow: 1_000_000,
        vendor: 'anthropic',
      }),
    ]);

    // Admin picks Opus 5.6 and turns autoAdd on via PATCH.
    const pickedRes = await request('PATCH', `/providers/${provider.id}`, {
      models: [...(afterWait.models ?? []), afterWait.catalog!.newModels![0]],
      catalogAutoAdd: true,
    });
    expect(pickedRes.status).toBe(200);
    expect(
      pickedRes.body.provider.catalog.newModels.map(
        (m: { id: string }) => m.id,
      ),
    ).toEqual(['claude-sonnet-5-6']);

    // Next rollout: Fable 5.2 appears and Sonnet 5.5 returns; autoAdd adds Fable 5.2 immediately.
    upstreamResponder = () =>
      defaultModelsResponse([
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-opus-5-6',
        'claude-sonnet-5-6',
        'claude-fable-5-2',
      ]);
    const t2 = t1 + 6 * 3_600_000;
    const syncResult = await catalog.syncProviderCatalog(provider.id, {
      now: t2,
    });
    expect(syncResult).toMatchObject({
      ok: true,
      gateway: null,
      added: ['claude-fable-5-2'],
      missing: [],
    });
    const afterAuto = runtimeConfig.getProviderById(provider.id)!;
    expect(
      afterAuto.models?.find((m) => m.id === 'claude-fable-5-2'),
    ).toMatchObject({
      id: 'claude-fable-5-2',
      contextWindow: 1_000_000,
      vendor: 'anthropic',
    });
    expect(
      afterAuto.models?.find((m) => m.id === 'claude-sonnet-5-5')
        ?.upstreamMissingSince,
    ).toBeUndefined();
    // Zero disruption: no runner stopped during catalog sync.
    expect(queue.stopGroup).not.toHaveBeenCalled();
  });

  test('auto-add respects MAX_PROVIDER_MODELS and keeps overflow in newModels', async () => {
    const existing = Array.from({ length: 99 }, (_, i) => ({
      id: `model-${i}`,
    }));
    const provider = createGateway({
      anthropicModel: 'model-0',
      models: existing,
      catalogAutoAdd: true,
    });
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    upstreamResponder = () =>
      defaultModelsResponse(existing.map((entry) => entry.id));
    await catalog.syncProviderCatalog(provider.id, { now: t0 });

    upstreamResponder = () =>
      defaultModelsResponse([
        ...existing.map((entry) => entry.id),
        'claude-opus-5-6',
        'claude-sonnet-5-6',
      ]);
    const res = await catalog.syncProviderCatalog(provider.id, {
      now: t0 + 6 * 3_600_000,
    });
    expect(res).toMatchObject({
      ok: true,
      added: ['claude-opus-5-6'],
      newModels: ['claude-sonnet-5-6'],
    });
    const stored = runtimeConfig.getProviderById(provider.id)!;
    expect(stored.models).toHaveLength(100);
    expect(stored.catalog?.newModels?.map((m) => m.id)).toEqual([
      'claude-sonnet-5-6',
    ]);
  });

  test.each([
    ['404 Not Found', { status: 404, body: { error: 'not found' } }],
    [
      '405 Method Not Allowed',
      { status: 405, body: { error: 'method not allowed' } },
    ],
    [
      '501 Not Implemented',
      { status: 501, body: { error: 'not implemented' } },
    ],
    [
      '200 HTML page',
      { status: 200, contentType: 'text/html', body: '<html>ok</html>' },
    ],
    ['200 empty list', { status: 200, body: { object: 'list', data: [] } }],
  ])(
    'gracefully backs off unsupported /v1/models (%s) without warnings or false UI errors',
    async (_label, response) => {
      const provider = createGateway();
      upstreamResponder = () => response;
      const t0 = Date.now();

      await catalog.runCatalogSyncPass({ now: t0 });
      const afterFail = runtimeConfig.getProviderById(provider.id)!;
      expect(afterFail.catalog?.unsupported).toBe(true);
      expect(afterFail.catalog?.failures).toBe(1);
      // Existing models are NOT marked missing.
      expect(
        afterFail.models?.every((entry) => !entry.upstreamMissingSince),
      ).toBe(true);
      // Never warns on unsupported endpoints.
      expect(logger.warn).not.toHaveBeenCalled();
      // Public provider keeps catalog null so UI shows no false error banner.
      expect(runtimeConfig.toPublicProvider(afterFail).catalog).toBeNull();
      // Steep backoff: not due at +1h or +5h, due at +6h.
      expect(catalog.catalogSyncDue(afterFail, t0 + 5 * 3_600_000)).toBe(false);
      expect(catalog.catalogSyncDue(afterFail, t0 + 6 * 3_600_000)).toBe(true);
      // Reopening detail dialog during backoff skips upstream without spending requests.
      requestsSeen = 0;
      const routeRes = await request(
        'POST',
        `/providers/${provider.id}/catalog/sync`,
      );
      expect(routeRes.status).toBe(200);
      expect(routeRes.body.result.skipped).toBe('unsupported');
      expect(requestsSeen).toBe(0);

      // Second failure doubles backoff to 12 hours.
      await catalog.runCatalogSyncPass({ now: t0 + 6 * 3_600_000 });
      const second = runtimeConfig.getProviderById(provider.id)!;
      expect(second.catalog?.failures).toBe(2);
      expect(catalog.catalogSyncDue(second, t0 + 17 * 3_600_000)).toBe(false);
      expect(catalog.catalogSyncDue(second, t0 + 18 * 3_600_000)).toBe(true);

      // Updating credentials lifts backoff immediately; if upstream now supports /v1/models it syncs cleanly.
      upstreamResponder = () =>
        defaultModelsResponse(['claude-opus-5-5', 'claude-opus-5-6']);
      runtimeConfig.updateProviderSecrets(provider.id, {
        anthropicAuthToken: 'new-aster-key-0123456789',
      });
      const reset = runtimeConfig.getProviderById(provider.id)!;
      expect(catalog.catalogSyncDue(reset, t0 + 7 * 3_600_000)).toBe(true);
      await catalog.runCatalogSyncPass({ now: t0 + 7 * 3_600_000 });
      const recovered = runtimeConfig.getProviderById(provider.id)!;
      expect(recovered.catalog?.unsupported).toBeUndefined();
      expect(recovered.catalog?.syncedAt).toBeTruthy();
      expect(runtimeConfig.toPublicProvider(recovered).catalog).not.toBeNull();
    },
  );

  test('transient upstream failures use 15m exponential backoff and only warn on the first failure', async () => {
    const provider = createGateway();
    upstreamResponder = () => ({
      status: 503,
      body: { error: 'temporarily unavailable' },
    });
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');

    await catalog.runCatalogSyncPass({ now: t0 });
    const first = runtimeConfig.getProviderById(provider.id)!;
    expect(first.catalog?.unsupported).toBeUndefined();
    expect(first.catalog?.failures).toBe(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(catalog.catalogSyncDue(first, t0 + 14 * 60_000)).toBe(false);
    expect(catalog.catalogSyncDue(first, t0 + 15 * 60_000)).toBe(true);

    // Repeated failure logs at debug, not warn, and backs off to 30m.
    await catalog.runCatalogSyncPass({ now: t0 + 15 * 60_000 });
    const second = runtimeConfig.getProviderById(provider.id)!;
    expect(second.catalog?.failures).toBe(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(catalog.catalogSyncDue(second, t0 + 44 * 60_000)).toBe(false);
    expect(catalog.catalogSyncDue(second, t0 + 45 * 60_000)).toBe(true);
  });
});
