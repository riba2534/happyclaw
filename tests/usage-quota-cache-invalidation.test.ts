import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-usage-quota-'));
const store = path.join(tmp, 'db');
const groups = path.join(tmp, 'groups');
fs.mkdirSync(store, { recursive: true });
fs.mkdirSync(groups, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  STORE_DIR: store,
  GROUPS_DIR: groups,
}));

vi.mock('../src/runtime-config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getSystemSettings: () => ({ billingEnabled: true }),
}));

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const billing = await import('../src/billing.js');
const { recordUsageEvent } = await import('../src/usage-service.js');

const USER = 'quota-cache-user';
const PAID_USER = 'paid-wallet-block-user';
const DAILY_TOKEN_QUOTA = 1_000;
const NOW = new Date('2026-10-05T12:00:00.000Z');
const TODAY = db.toLocalDateString(NOW);
const THIS_MONTH = db.toLocalMonthString(NOW);

// 10 + 30 + 5 input-side + 2 output tokens = 47 quota tokens; well below one
// Kaboo cent, so the event is billed $0 and deductUsageCost is not called.
const zeroCostUsage = (eventId: string) => ({
  eventId,
  inputTokens: 10,
  outputTokens: 2,
  cacheReadInputTokens: 30,
  cacheCreationInputTokens: 5,
  costUSD: 0,
  durationMs: 1,
  numTurns: 1,
});

beforeAll(() => {
  // Freeze only Date so the 30s quota/access cache cannot expire mid-test.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);

  db.initDatabase();
  const now = NOW.toISOString();
  db.createBillingPlan({
    id: 'quota-cache-plan',
    name: 'Quota cache plan',
    description: null,
    tier: 0,
    monthly_cost_usd: 0,
    monthly_token_quota: null,
    monthly_cost_quota: null,
    daily_cost_quota: null,
    weekly_cost_quota: null,
    daily_token_quota: DAILY_TOKEN_QUOTA,
    weekly_token_quota: null,
    rate_multiplier: 1.0,
    trial_days: null,
    sort_order: 0,
    display_price: null,
    highlight: false,
    max_groups: null,
    max_concurrent_containers: null,
    max_im_channels: null,
    max_mcp_servers: null,
    max_storage_mb: null,
    allow_overage: false,
    features: [],
    is_default: true,
    is_active: true,
    created_at: now,
    updated_at: now,
  });
  db.createBillingPlan({
    id: 'paid-unlimited-tokens-plan',
    name: 'Paid unlimited tokens plan',
    description: null,
    tier: 10,
    monthly_cost_usd: 0,
    monthly_token_quota: null,
    monthly_cost_quota: null,
    daily_cost_quota: null,
    weekly_cost_quota: null,
    daily_token_quota: null,
    weekly_token_quota: null,
    rate_multiplier: 1.0,
    trial_days: null,
    sort_order: 1,
    display_price: null,
    highlight: false,
    max_groups: null,
    max_concurrent_containers: null,
    max_im_channels: null,
    max_mcp_servers: null,
    max_storage_mb: null,
    allow_overage: false,
    features: [],
    is_default: false,
    is_active: true,
    created_at: now,
    updated_at: now,
  });

  for (const id of [USER, PAID_USER]) {
    db.createUser({
      id,
      username: id,
      password_hash: 'x',
      display_name: id,
      role: 'member',
      status: 'active',
      permissions: [],
      must_change_password: false,
      created_at: now,
      updated_at: now,
    });
  }

  db.adjustUserBalance(
    USER,
    10,
    'deposit',
    'test deposit',
    null,
    null,
    null,
    'quota-cache-deposit',
  );
  // Just under the daily token quota.
  db.incrementUsageBoth(USER, THIS_MONTH, TODAY, 990, 0, 0);

  // Advance 1ms so assignPlan's timestamp-based subscription id cannot collide
  // with the default subscription row created alongside createUser above.
  vi.setSystemTime(new Date(NOW.getTime() + 1));
  billing.assignPlan(PAID_USER, 'paid-unlimited-tokens-plan', 'admin');
  vi.setSystemTime(NOW);
  db.adjustUserBalance(
    PAID_USER,
    0.05,
    'deposit',
    'small test balance',
    null,
    null,
    null,
    'paid-user-deposit',
  );
});

afterAll(() => {
  vi.useRealTimers();
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('recordUsageEvent quota cache invalidation', () => {
  test('a $0-billed event that exhausts a token quota closes both cached and fresh gates', () => {
    const before = billing.checkBillingAccess(USER, 'member');
    expect(before.allowed).toBe(true);
    expect(before.usage?.daily?.tokenUsed).toBe(990);

    const result = recordUsageEvent({
      eventId: 'quota-cache-event-1',
      userId: USER,
      groupFolder: 'quota-cache-workspace',
      source: 'web',
      createdAt: NOW.toISOString(),
      usage: zeroCostUsage('quota-cache-event-1'),
    });
    expect(result.inserted).toBe(true);
    expect(result.billedCostUSD).toBe(0);

    const ledger = db.getDailyUsage(USER, TODAY);
    expect(
      (ledger?.total_input_tokens ?? 0) + (ledger?.total_output_tokens ?? 0),
    ).toBe(1_037);

    const afterCached = billing.checkBillingAccess(USER, 'member');
    expect(afterCached.allowed).toBe(false);
    expect(afterCached.blockType).toBe('quota_exceeded');
    expect(afterCached.exceededWindow).toBe('daily');
    expect(afterCached.usage?.daily?.tokenUsed).toBe(1_037);

    const afterFresh = billing.checkBillingAccessFresh(USER, 'member');
    expect(afterFresh.allowed).toBe(false);
    expect(afterFresh.blockType).toBe('quota_exceeded');
    expect(afterFresh.exceededWindow).toBe('daily');
    expect(afterFresh.usage?.daily?.tokenUsed).toBe(1_037);
  });

  test('replaying the same eventId is a no-op and keeps the gate closed', () => {
    const replay = recordUsageEvent({
      eventId: 'quota-cache-event-1',
      userId: USER,
      groupFolder: 'quota-cache-workspace',
      source: 'web',
      createdAt: NOW.toISOString(),
      usage: zeroCostUsage('quota-cache-event-1'),
    });
    expect(replay.inserted).toBe(false);
    expect(replay.billedCostUSD).toBe(0);

    const ledger = db.getDailyUsage(USER, TODAY);
    expect(
      (ledger?.total_input_tokens ?? 0) + (ledger?.total_output_tokens ?? 0),
    ).toBe(1_037);

    const access = billing.checkBillingAccessFresh(USER, 'member');
    expect(access.allowed).toBe(false);
    expect(access.blockType).toBe('quota_exceeded');
  });

  test('a paid turn dropping balance below minBalanceUsd still logs wallet_blocked audit', () => {
    // Prime the access cache with allowed=true before the paid turn commits.
    const before = billing.checkBillingAccess(PAID_USER, 'member');
    expect(before.allowed).toBe(true);
    expect(before.balanceUsd).toBeCloseTo(0.05, 6);

    const result = recordUsageEvent({
      eventId: 'paid-wallet-block-event-1',
      userId: PAID_USER,
      groupFolder: 'paid-wallet-block-workspace',
      source: 'web',
      createdAt: NOW.toISOString(),
      usage: {
        eventId: 'paid-wallet-block-event-1',
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0,
        durationMs: 10,
        numTurns: 1,
      },
    });
    expect(result.inserted).toBe(true);
    expect(result.billedCostUSD).toBeGreaterThanOrEqual(0.05);

    const after = billing.checkBillingAccess(PAID_USER, 'member');
    expect(after.allowed).toBe(false);
    expect(after.blockType).toBe('insufficient_balance');
    expect(after.balanceUsd).toBeLessThan(after.minBalanceUsd);

    const blockedAudit = db.getBillingAuditLog(
      20,
      0,
      PAID_USER,
      'wallet_blocked',
    );
    expect(blockedAudit.total).toBe(1);
    expect(blockedAudit.logs[0].event_type).toBe('wallet_blocked');
    expect(blockedAudit.logs[0].user_id).toBe(PAID_USER);
  });
});
