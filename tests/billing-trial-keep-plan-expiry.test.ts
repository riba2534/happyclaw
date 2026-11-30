import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-trial-expiry-'));
const tmpStoreDir = path.join(tmpDir, 'db');
const tmpGroupsDir = path.join(tmpDir, 'groups');
fs.mkdirSync(tmpStoreDir, { recursive: true });
fs.mkdirSync(tmpGroupsDir, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  DATA_DIR: tmpDir,
  STORE_DIR: tmpStoreDir,
  GROUPS_DIR: tmpGroupsDir,
}));

const db = await import('../src/db.js');
const {
  assignPlan,
  redeemCode,
  redeemTrial,
  getUserEffectivePlan,
  checkAndExpireSubscriptions,
} = await import('../src/billing.js');

const NOW_ISO = '2026-10-05T05:00:00.000Z';
const DAY_MS = 24 * 60 * 60 * 1000;

function ensureProPlan() {
  const now = NOW_ISO;
  if (!db.getBillingPlan('pro')) {
    db.createBillingPlan({
      id: 'pro',
      name: 'Pro',
      description: null,
      tier: 20,
      monthly_cost_usd: 20,
      monthly_token_quota: null,
      monthly_cost_quota: 200,
      daily_cost_quota: null,
      weekly_cost_quota: null,
      daily_token_quota: null,
      weekly_token_quota: null,
      rate_multiplier: 1,
      trial_days: null,
      sort_order: 1,
      display_price: '¥99/月',
      highlight: false,
      max_groups: 50,
      max_concurrent_containers: 10,
      max_im_channels: 10,
      max_mcp_servers: 50,
      max_storage_mb: 10240,
      allow_overage: false,
      features: [],
      is_default: false,
      is_active: true,
      created_at: now,
      updated_at: now,
    });
  }
}

function mkTrialCode(code: string, days: number) {
  db.createRedeemCode({
    code,
    type: 'trial',
    value_usd: null,
    plan_id: null,
    duration_days: days,
    max_uses: 10,
    used_count: 0,
    expires_at: null,
    created_by: 'admin',
    notes: null,
    batch_id: null,
    created_at: NOW_ISO,
  } as any);
}

beforeAll(() => {
  db.initDatabase();
  ensureProPlan();
  for (const id of ['u1', 'u2', 'u3', 'u-renew', 'u-lapsed']) {
    db.createUser({
      id,
      username: id,
      password_hash: 'x',
      display_name: id,
      role: 'member' as any,
      status: 'active' as any,
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    });
  }
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW_ISO));
});

afterAll(() => {
  vi.useRealTimers();
  db.closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.setSystemTime(new Date(NOW_ISO));
});

/** assignPlan ids use Date.now(); nudge the fake clock so rows stay unique. */
function tickMs(ms = 1) {
  vi.setSystemTime(new Date(Date.now() + ms));
}

describe('redeemTrial preserves active subscription window and renewal period', () => {
  test('30-day Pro + trial: updates trial_ends_at in-place preserving id, started_at, expires_at, auto_renew, notes', () => {
    assignPlan('u1', 'pro', 'admin', 30, {
      autoRenew: true,
      notes: 'original pro notes',
    });
    tickMs();
    assignPlan('u2', 'pro', 'admin', 30, { autoRenew: true });

    const before = getUserEffectivePlan('u1')!;
    expect(before.plan.id).toBe('pro');
    expect(before.subscription.expires_at).toBeTruthy();
    expect(before.subscription.auto_renew).toBe(true);

    mkTrialCode('TRY7-U1', 7);
    tickMs();
    const redeemed = redeemCode('u1', 'TRY7-U1');
    expect(redeemed.success).toBe(true);

    const after = getUserEffectivePlan('u1')!;
    expect(after.plan.id).toBe('pro');
    expect(after.subscription.id).toBe(before.subscription.id);
    expect(after.subscription.started_at).toBe(before.subscription.started_at);
    expect(after.subscription.expires_at).toBe(before.subscription.expires_at);
    expect(after.subscription.auto_renew).toBe(true);
    expect(after.subscription.notes).toBe('original pro notes');
    expect(after.subscription.trial_ends_at).toBeTruthy();

    const trialEnd = new Date(after.subscription.trial_ends_at!).getTime();
    expect(trialEnd).toBeGreaterThanOrEqual(
      new Date(NOW_ISO).getTime() + 7 * DAY_MS,
    );
    expect(trialEnd).toBeLessThan(
      new Date(NOW_ISO).getTime() + 7 * DAY_MS + 60_000,
    );
    expect(new Date(after.subscription.expires_at!).getTime()).toBeGreaterThan(
      trialEnd,
    );

    vi.setSystemTime(new Date(new Date(NOW_ISO).getTime() + 31 * DAY_MS));
    checkAndExpireSubscriptions();
    expect(getUserEffectivePlan('u1')!.plan.id).toBe('free');
    expect(getUserEffectivePlan('u2')!.plan.id).toBe('free');
  });

  test('redeeming a trial on day 20 of a 30-day auto-renewing Pro plan renews ONCE on day 30 for a full 30 days', () => {
    const startMs = new Date(NOW_ISO).getTime();
    db.adjustUserBalance(
      'u-renew',
      100,
      'deposit',
      'renewal balance',
      null,
      null,
      null,
      'u-renew-deposit',
    );
    assignPlan('u-renew', 'pro', 'admin', 30, {
      autoRenew: true,
      notes: 'monthly pro',
    });
    const initialSub = db.getUserActiveSubscription('u-renew')!;
    expect(initialSub.started_at).toBe(new Date(startMs).toISOString());
    expect(initialSub.expires_at).toBe(
      new Date(startMs + 30 * DAY_MS).toISOString(),
    );

    // Day 20: redeem a 7-day trial code.
    const day20Ms = startMs + 20 * DAY_MS;
    vi.setSystemTime(new Date(day20Ms));
    mkTrialCode('TRY7-DAY20', 7);
    const redeemed = redeemCode('u-renew', 'TRY7-DAY20');
    expect(redeemed.success).toBe(true);

    const afterTrial = db.getUserActiveSubscription('u-renew')!;
    expect(afterTrial.id).toBe(initialSub.id);
    expect(afterTrial.started_at).toBe(initialSub.started_at);
    expect(afterTrial.expires_at).toBe(initialSub.expires_at);
    expect(afterTrial.auto_renew).toBe(true);
    expect(afterTrial.notes).toBe('monthly pro');
    expect(afterTrial.trial_ends_at).toBe(
      new Date(day20Ms + 7 * DAY_MS).toISOString(),
    );

    // Day 30: renewal runs once, deducts $20 once, extends by a full 30 days.
    const day30Ms = startMs + 30 * DAY_MS;
    vi.setSystemTime(new Date(day30Ms));
    checkAndExpireSubscriptions();

    expect(db.getUserBalance('u-renew').balance_usd).toBeCloseTo(80, 6);
    const renewed = db.getUserActiveSubscription('u-renew')!;
    expect(renewed.id).not.toBe(initialSub.id);
    expect(renewed.plan_id).toBe('pro');
    expect(renewed.auto_renew).toBe(true);
    const renewedDurationMs =
      new Date(renewed.expires_at!).getTime() -
      new Date(renewed.started_at).getTime();
    expect(renewedDurationMs).toBe(30 * DAY_MS);

    // Day 45 (would have double-charged if started_at had been reset to day 20):
    // must NOT renew again or deduct additional balance.
    vi.setSystemTime(new Date(startMs + 45 * DAY_MS));
    checkAndExpireSubscriptions();
    expect(db.getUserBalance('u-renew').balance_usd).toBeCloseTo(80, 6);
    expect(db.getUserActiveSubscription('u-renew')!.id).toBe(renewed.id);
  });

  test('lapsed subscription (expires_at <= now) settles expiry cleanly before applying trial', () => {
    const startMs = new Date(NOW_ISO).getTime();
    assignPlan('u-lapsed', 'pro', 'admin', 10, { autoRenew: false });

    // Day 11: Pro subscription is past expires_at, hourly sweep hasn't run yet.
    const day11Ms = startMs + 11 * DAY_MS;
    vi.setSystemTime(new Date(day11Ms));
    expect(redeemTrial('u-lapsed', 7)).toBe(true);

    const after = getUserEffectivePlan('u-lapsed')!;
    expect(after.plan.id).toBe('free');
    expect(after.subscription.expires_at).toBeNull();
    expect(after.subscription.trial_ends_at).toBeTruthy();

    // Next hourly sweep does not wipe out the newly activated trial.
    vi.setSystemTime(new Date(day11Ms + 60 * 60 * 1000));
    checkAndExpireSubscriptions();
    const afterSweep = getUserEffectivePlan('u-lapsed')!;
    expect(afterSweep.plan.id).toBe('free');
    expect(afterSweep.subscription.trial_ends_at).toBe(
      after.subscription.trial_ends_at,
    );
  });

  test('default-plan user creates a subscription once and subsequent trials extend in-place', () => {
    const prior = getUserEffectivePlan('u3')!;
    expect(prior.plan.id).toBe('free');
    expect(prior.subscription.expires_at).toBeNull();

    mkTrialCode('TRY7-FREE', 7);
    tickMs();
    const redeemed = redeemCode('u3', 'TRY7-FREE');
    expect(redeemed.success).toBe(true);

    const after = getUserEffectivePlan('u3')!;
    expect(after.plan.id).toBe('free');
    expect(after.subscription.expires_at).toBeNull();
    expect(after.subscription.trial_ends_at).toBeTruthy();

    tickMs();
    expect(redeemTrial('u3', 3)).toBe(true);
    const extended = getUserEffectivePlan('u3')!;
    expect(extended.subscription.id).toBe(after.subscription.id);
    expect(extended.subscription.started_at).toBe(
      after.subscription.started_at,
    );
    expect(extended.subscription.expires_at).toBeNull();
    expect(
      new Date(extended.subscription.trial_ends_at!).getTime(),
    ).toBeGreaterThan(new Date(after.subscription.trial_ends_at!).getTime());
  });
});
