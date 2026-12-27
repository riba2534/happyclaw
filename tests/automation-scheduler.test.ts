import fs from 'node:fs';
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-scheduler-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
for (const dir of [storeDir, groupsDir]) fs.mkdirSync(dir, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: root,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
  TIMEZONE: 'Asia/Shanghai',
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/automation-store.js');
const scheduler = await import('../src/automation-scheduler.js');
const { createAutomationCore } = await import('../src/automation-service.js');
const harness = await import('./automation-harness.js');
const { AUTOMATION_LIMITS } = await import('../src/automation.js');
const { AutomationTurnTracker, setAutomationRuntimeService } =
  await import('../src/automation-run-ledger.js');
const { prepareWeChatTextChunks, WECHAT_TEXT_CHUNK_LIMIT } =
  await import('../src/wechat-outbound.js');

import type { Automation } from '../src/automation.js';
import type { AutomationActor } from '../src/automation-contract.js';
import type { AutomationEngine } from '../src/automation-scheduler.js';

const WS = 'web:sched';
/** The session bound automations of this file run in. */
const BOUND = `${WS}#agent:bound`;
const OWNER = 'owner-1';
const web: AutomationActor = { kind: 'web', userId: OWNER, isAdmin: true };

beforeAll(() => {
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
  harness.seedWorkspace(db, { jid: WS, owner: OWNER, host: true });
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  store.deleteAutomations(store.listAutomations({}).map((a) => a.id));
});

function setup(
  start = '2026-10-30T00:00:00.000Z',
  overrides: Parameters<typeof harness.createFakeRuntime>[0] = {},
) {
  const clock = new harness.FakeClock(Date.parse(start));
  const runtime = harness.createFakeRuntime(overrides);
  runtime.sessions.add(BOUND);
  const core = createAutomationCore(runtime.deps, {
    now: clock.now,
    scriptIdleTimeoutMs: () => 5_000,
  });
  const engine = core.scheduler as AutomationEngine;
  return { clock, runtime, core, engine, service: core.service };
}

function base(overrides: Partial<Automation> = {}) {
  return {
    schedule: { kind: 'cron', cronExpr: '0 9 * * *' },
    endAt: null,
    lastFinishedAt: null,
    createdAt: '2026-10-30T00:00:00.000Z',
    ...overrides,
  } as Automation;
}

describe('computeNextFireAt', () => {
  const now = new Date('2026-10-30T00:00:00.000Z'); // 08:00 in Shanghai

  test('cron uses the automation zone, else the scheduler zone', () => {
    expect(scheduler.computeNextFireAt(base(), now)).toBe(
      '2026-10-30T01:00:00.000Z',
    );
    expect(
      scheduler.computeNextFireAt(
        base({
          schedule: { kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC' },
        }),
        now,
      ),
    ).toBe('2026-10-30T09:00:00.000Z');
  });

  test('cron counts from the later of now and the last finish', () => {
    const lastFinishedAt = '2026-10-30T02:00:00.000Z'; // after today 09:00 CST
    expect(scheduler.computeNextFireAt(base({ lastFinishedAt }), now)).toBe(
      '2026-10-31T01:00:00.000Z',
    );
    // `now` basis (resume, edits) ignores the last finish.
    expect(
      scheduler.computeNextFireAt(base({ lastFinishedAt }), now, 'now'),
    ).toBe('2026-10-30T01:00:00.000Z');
  });

  test('interval counts from the finish, the creation, or now', () => {
    const schedule = { kind: 'interval' as const, intervalMs: 3_600_000 };
    expect(
      scheduler.computeNextFireAt(
        base({ schedule, lastFinishedAt: '2026-10-30T05:00:00.000Z' }),
        now,
      ),
    ).toBe('2026-10-30T06:00:00.000Z');
    expect(
      scheduler.computeNextFireAt(
        base({ schedule, createdAt: '2026-10-29T23:30:00.000Z' }),
        now,
      ),
    ).toBe('2026-10-30T00:30:00.000Z');
    expect(
      scheduler.computeNextFireAt(
        base({ schedule, lastFinishedAt: '2026-10-29T00:00:00.000Z' }),
        now,
        'now',
      ),
    ).toBe('2026-10-30T01:00:00.000Z');
  });

  test('once is its run time, manual never fires, nothing after endAt', () => {
    const runAt = '2026-11-01T00:00:00.000Z';
    expect(
      scheduler.computeNextFireAt(
        base({ schedule: { kind: 'once', runAt } }),
        now,
      ),
    ).toBe(runAt);
    expect(
      scheduler.computeNextFireAt(base({ schedule: { kind: 'manual' } }), now),
    ).toBeNull();
    expect(
      scheduler.computeNextFireAt(
        base({ endAt: '2026-10-30T00:59:00.000Z' }),
        now,
      ),
    ).toBeNull();
    expect(
      scheduler.computeNextFireAt(
        base({ endAt: '2026-10-30T01:00:00.000Z' }),
        now,
      ),
    ).toBe('2026-10-30T01:00:00.000Z');
  });

  test('cron syntax: five fields, parseable', () => {
    expect(scheduler.isValidCronExpression('*/5 * * * *')).toBe(true);
    expect(scheduler.isValidCronExpression('0 0 9 * * *')).toBe(false);
    expect(scheduler.isValidCronExpression('61 * * * *')).toBe(false);
  });
});

describe('firing', () => {
  test('a due fire claims one run, hands it to the session and moves on', async () => {
    const { clock, runtime, engine, service } = setup();
    const a = service.create(web, { workspaceJid: WS, ...harness.draft() });
    expect(a.nextFireAt).toBe('2026-10-30T01:00:00.000Z');

    clock.set('2026-10-30T01:00:00.000Z');
    engine.tick();
    engine.tick();
    await engine.idle();

    const runs = store.listAutomationRuns(a.id, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'queued', trigger: 'schedule' });
    expect(runs[0].inputMessageId).toBe(runtime.injected[0].inputMessageId);
    expect(runtime.injected).toHaveLength(1);
    expect(runtime.injected[0].contextSuffix).toContain(runs[0].id);
    expect(runtime.injected[0].displayContent).toBe('整理今天的进展');
    expect(store.getAutomation(a.id)?.nextFireAt).toBe(
      '2026-10-31T01:00:00.000Z',
    );
  });

  test('the unique index refuses a second live run', () => {
    const { service } = setup();
    const a = service.create(web, { workspaceJid: WS, ...harness.draft() });
    const run = (id: string) => ({
      id,
      automationId: a.id,
      trigger: 'manual' as const,
      status: 'queued' as const,
      sessionJid: null,
      inputMessageId: null,
      scheduledFor: a.createdAt,
      firedAt: a.createdAt,
      finishedAt: null,
      resultText: null,
      error: null,
      preCheck: null,
      silenced: false,
      readAt: null,
      createdAt: a.createdAt,
    });
    store.insertAutomationRun(run('r1'));
    expect(() => store.insertAutomationRun(run('r2'))).toThrow();
  });

  test('a failing hand-off fails the run and leaves the schedule moving', async () => {
    const { clock, runtime, engine, service } = setup('2026-10-30T00:00:00Z', {
      injectAutomationInput: async () => {
        throw new Error('queue down');
      },
    });
    const a = service.create(web, { workspaceJid: WS, ...harness.draft() });
    clock.set('2026-10-30T01:00:00.000Z');
    engine.tick();
    await engine.idle();
    const [run] = store.listAutomationRuns(a.id, 10);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('queue down');
    expect(store.getAutomation(a.id)?.nextFireAt).toBe(
      '2026-10-31T01:00:00.000Z',
    );
    expect(store.getLiveAutomationRun(a.id)).toBeNull();
    // No IM route: the failure is in the run record, no notice anywhere.
    expect(runtime.notices).toHaveLength(0);
  });

  test('a fire while a run is live is recorded as skipped', async () => {
    const { clock, engine, service } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ schedule: { kind: 'cron', cronExpr: '*/5 * * * *' } }),
    });
    clock.set('2026-10-30T00:05:00.000Z');
    engine.tick();
    await engine.idle();
    clock.set('2026-10-30T00:10:00.000Z');
    engine.tick();
    await engine.idle();
    const runs = store.listAutomationRuns(a.id, 10);
    expect(runs.map((r) => r.status)).toEqual(['skipped', 'queued']);
    expect(runs[0].error).toBe('上一次运行还没结束');
    expect(runs[0].readAt).not.toBeNull();
    expect(store.getAutomation(a.id)?.nextFireAt).toBe(
      '2026-10-30T00:15:00.000Z',
    );
  });

  test('interval waits for the finish', async () => {
    const { clock, engine, service } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'interval', intervalMs: 3_600_000 },
      }),
    });
    expect(a.nextFireAt).toBe('2026-10-30T01:00:00.000Z');
    clock.set('2026-10-30T01:00:00.000Z');
    engine.tick();
    await engine.idle();
    expect(store.getAutomation(a.id)?.nextFireAt).toBeNull();
    const [run] = store.listAutomationRuns(a.id, 1);
    service.runSink.onRunInputStarted(run.id);
    clock.set('2026-10-30T01:20:00.000Z');
    service.runSink.onRunInputSettled(run.id, {
      status: 'success',
      resultText: 'ok',
    });
    expect(store.getAutomationRun(run.id)?.status).toBe('success');
    expect(store.getAutomation(a.id)?.nextFireAt).toBe(
      '2026-10-30T02:20:00.000Z',
    );
    // A late duplicate settlement is a no-op.
    service.runSink.onRunInputSettled(run.id, {
      status: 'failed',
      error: 'late',
    });
    expect(store.getAutomationRun(run.id)?.status).toBe('success');
  });

  test('once completes after its run; a manual run does not complete it', async () => {
    const { clock, engine, service } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'once', runAt: '2026-10-30T03:00:00Z' },
      }),
    });
    const manual = await service.runNow(web, a.id);
    await engine.idle();
    service.runSink.onRunInputSettled(manual.id, {
      status: 'success',
      resultText: null,
    });
    expect(store.getAutomation(a.id)?.status).toBe('active');

    clock.set('2026-10-30T03:00:00.000Z');
    engine.tick();
    await engine.idle();
    const [run] = store.listAutomationRuns(a.id, 1);
    service.runSink.onRunInputSettled(run.id, {
      status: 'failed',
      error: 'x',
    });
    expect(store.getAutomation(a.id)).toMatchObject({
      status: 'completed',
      statusReason: '一次性运行已完成',
      nextFireAt: null,
    });
  });

  test('a due once waits for a live manual run instead of being skipped', async () => {
    const { clock, engine, service } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'once', runAt: '2026-10-30T03:00:00Z' },
      }),
    });
    const manual = await service.runNow(web, a.id);
    await engine.idle();
    clock.set('2026-10-30T03:00:00.000Z');
    engine.tick();
    expect(store.listAutomationRuns(a.id, 10)).toHaveLength(1);
    // Not a reason to wake while the manual run is live.
    expect(store.getNextAutomationWakeAt()).toBeNull();
    service.runSink.onRunInputSettled(manual.id, {
      status: 'success',
      resultText: null,
    });
    engine.tick();
    await engine.idle();
    const runs = store.listAutomationRuns(a.id, 10);
    expect(runs.map((r) => [r.trigger, r.status])).toEqual([
      ['schedule', 'queued'],
      ['manual', 'success'],
    ]);
  });

  test('endAt is enforced and completes the automation', async () => {
    const { clock, engine, service, runtime } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ endAt: '2026-10-31T00:00:00Z' }),
    });
    expect(a.nextFireAt).toBe('2026-10-30T01:00:00.000Z');
    clock.set('2026-10-30T01:00:00.000Z');
    engine.tick();
    await engine.idle();
    // The next 09:00 is past the end: no next fire.
    expect(store.getAutomation(a.id)?.nextFireAt).toBeNull();
    clock.set('2026-10-31T00:00:00.000Z');
    engine.tick();
    expect(store.getAutomation(a.id)).toMatchObject({
      status: 'completed',
      statusReason: '已到结束时间',
    });
    expect(runtime.injected).toHaveLength(1);
  });

  test('billing denial fails the run without a turn', async () => {
    const { clock, engine, service, runtime } = setup('2026-10-30T00:00:00Z', {
      checkBilling: () => ({ ok: false, reason: '余额不足' }),
    });
    const a = service.create(web, { workspaceJid: WS, ...harness.draft() });
    clock.set('2026-10-30T01:00:00.000Z');
    engine.tick();
    await engine.idle();
    expect(store.listAutomationRuns(a.id, 1)[0]).toMatchObject({
      status: 'failed',
      error: '余额不足',
    });
    expect(runtime.injected).toHaveLength(0);
  });

  test('a bound run whose session is gone fails and pauses', async () => {
    const { clock, engine, service, runtime } = setup();
    runtime.sessions.add(`${WS}#agent:b1`);
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ sessionMode: 'bound' }),
      targetSessionJid: `${WS}#agent:b1`,
    });
    runtime.sessions.delete(`${WS}#agent:b1`);
    clock.set('2026-10-30T01:00:00.000Z');
    engine.tick();
    await engine.idle();
    expect(store.listAutomationRuns(a.id, 1)[0].status).toBe('failed');
    expect(store.getAutomation(a.id)).toMatchObject({
      status: 'paused',
      statusReason: '绑定的会话已不存在',
    });
  });

  test('bound runs answer on the delivery route; fresh runs only on the Web', async () => {
    const { clock, engine, service, runtime } = setup();
    const route = 'feishu:oc_1#thread:t1';
    const owner: AutomationActor = {
      kind: 'owner_turn',
      userId: OWNER,
      isAdmin: true,
      workspaceJid: WS,
      sessionJid: BOUND,
      sourceRouteJid: route,
    };
    const bound = service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({ sessionMode: 'bound' }),
      targetSessionJid: BOUND,
    });
    expect(bound.deliveryRouteJid).toBe(route);
    const fresh = service.create(owner, {
      workspaceJid: WS,
      ...harness.draft(),
    });
    expect(fresh.deliveryRouteJid).toBe(route);
    clock.set('2026-10-30T01:00:00.000Z');
    engine.tick();
    await engine.idle();
    const byAutomation = new Map(
      runtime.injected.map((i) => [i.automation.id, i]),
    );
    expect(byAutomation.get(bound.id)).toMatchObject({
      sessionJid: BOUND,
      deliveryRouteJid: route,
    });
    expect(byAutomation.get(fresh.id)?.deliveryRouteJid).toBeNull();
    expect(byAutomation.get(fresh.id)?.sessionJid).toMatch(/#agent:/);
  });
});

describe('sessions', () => {
  test('fresh mode keeps the newest 20 sessions', async () => {
    const { clock, engine, service, runtime } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ schedule: { kind: 'manual' } }),
    });
    for (let i = 0; i < 22; i += 1) {
      clock.advance(60_000);
      const run = await service.runNow(web, a.id);
      await engine.idle();
      service.runSink.onRunInputSettled(run.id, {
        status: 'success',
        resultText: null,
      });
    }
    expect(runtime.created).toHaveLength(22);
    const archived = [...new Set(runtime.archived)];
    expect(archived.sort()).toEqual(
      runtime.created
        .slice(0, 2)
        .map((c) => c.sessionJid)
        .sort(),
    );
  });

  test('persistent mode reuses its session and recreates a lost one', async () => {
    const { clock, engine, service, runtime } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        sessionMode: 'persistent',
        schedule: { kind: 'manual' },
      }),
    });
    const settle = async () => {
      clock.advance(60_000);
      const run = await service.runNow(web, a.id);
      await engine.idle();
      service.runSink.onRunInputSettled(run.id, {
        status: 'success',
        resultText: null,
      });
    };
    await settle();
    await settle();
    expect(runtime.created).toHaveLength(1);
    expect(new Set(runtime.injected.map((i) => i.sessionJid)).size).toBe(1);
    service.onSessionDeleted(runtime.created[0].sessionJid);
    runtime.sessions.delete(runtime.created[0].sessionJid);
    await settle();
    expect(runtime.created).toHaveLength(2);
    expect(store.getAutomation(a.id)?.targetSessionJid).toBe(
      runtime.created[1].sessionJid,
    );
  });
});

describe('history', () => {
  test('keeps the newest runs of an automation', () => {
    const { service } = setup();
    const a = service.create(web, { workspaceJid: WS, ...harness.draft() });
    const row = (i: number, status: 'success' | 'queued') => ({
      id: `h${i}`,
      automationId: a.id,
      trigger: 'schedule' as const,
      status,
      sessionJid: null,
      inputMessageId: null,
      scheduledFor: a.createdAt,
      firedAt: a.createdAt,
      finishedAt: null,
      resultText: null,
      error: null,
      preCheck: null,
      silenced: false,
      readAt: null,
      createdAt: new Date(Date.parse(a.createdAt) + i * 1000).toISOString(),
    });
    // The oldest row is live and must survive any trim.
    store.insertAutomationRun(row(0, 'queued'));
    for (let i = 1; i <= 5; i += 1)
      store.insertAutomationRun(row(i, 'success'));
    store.trimAutomationRuns(a.id, 3);
    expect(
      store
        .listAutomationRuns(a.id, 10)
        .map((r) => r.id)
        .sort(),
    ).toEqual(['h0', 'h3', 'h4', 'h5']);
  });
});

describe('notices', () => {
  test('a failure streak notifies once, the next success announces recovery', async () => {
    const { clock, engine, service, runtime } = setup();
    const route = 'feishu:oc_2';
    const a = service.create(
      {
        kind: 'owner_turn',
        userId: OWNER,
        isAdmin: true,
        workspaceJid: WS,
        sessionJid: BOUND,
        sourceRouteJid: route,
      },
      { workspaceJid: WS, ...harness.draft({ schedule: { kind: 'manual' } }) },
    );
    const runOnce = async (
      outcome: Parameters<typeof service.runSink.onRunInputSettled>[1],
    ) => {
      clock.advance(60_000);
      const run = await service.runNow(web, a.id);
      await engine.idle();
      service.runSink.onRunInputSettled(run.id, outcome);
      await new Promise((resolve) => setImmediate(resolve));
    };
    await runOnce({ status: 'failed', error: 'HTTP 500 after 12 s' });
    await runOnce({ status: 'failed', error: 'HTTP 500 after 31 s' });
    await runOnce({ status: 'failed', error: 'HTTP 500 after 7 s' });
    expect(runtime.notices).toHaveLength(1);
    expect(runtime.notices[0]).toMatchObject({ routeJid: route });
    expect(runtime.notices[0].text).toContain('运行失败');

    await runOnce({ status: 'success', resultText: '全部完成' });
    expect(runtime.notices.map((n) => n.text)).toEqual([
      expect.stringContaining('运行失败'),
      '自动化「日报」已恢复正常',
      '自动化「日报」已完成：全部完成',
    ]);
    await runOnce({ status: 'success', resultText: '又完成' });
    expect(runtime.notices).toHaveLength(4);
  });

  test('a quiet run is born read and silent until it escalates', async () => {
    const { clock, engine, service, runtime } = setup();
    const a = service.create(
      {
        kind: 'owner_turn',
        userId: OWNER,
        isAdmin: true,
        workspaceJid: WS,
        sessionJid: BOUND,
        sourceRouteJid: 'feishu:oc_3',
      },
      {
        workspaceJid: WS,
        ...harness.draft({
          schedule: { kind: 'manual' },
          silentWhenIdle: true,
        }),
      },
    );
    const quiet = await service.runNow(web, a.id);
    await engine.idle();
    expect(service.runSink.isRunSilenced(quiet.id)).toBe(true);
    service.runSink.onRunInputSettled(quiet.id, {
      status: 'success',
      resultText: '无变化',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.getAutomationRun(quiet.id)?.readAt).not.toBeNull();
    expect(service.get(web, a.id).unreadRuns).toBe(0);
    expect(runtime.notices).toHaveLength(0);

    clock.advance(60_000);
    const loud = await service.runNow(web, a.id);
    await engine.idle();
    const result = await service.handleIpc(
      {
        kind: 'automation_run',
        workspaceJid: WS,
        sessionJid: loud.sessionJid ?? BOUND,
        automationId: a.id,
        runId: loud.id,
      },
      {
        type: 'automation_notify_current_run',
        requestId: 'n1',
        timestamp: clock.iso(),
      },
    );
    expect(result.success).toBe(true);
    expect(service.runSink.isRunSilenced(loud.id)).toBe(false);
    service.runSink.onRunInputSettled(loud.id, {
      status: 'success',
      resultText: '发现新版本',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.get(web, a.id).unreadRuns).toBe(1);
    expect(runtime.notices).toHaveLength(1);
  });

  test('a success the agent ended without a visible answer is a quiet run', async () => {
    const { clock, engine, service, runtime } = setup();
    // Not in quiet mode: an ordinary success of this automation is unread
    // and announced on its route.
    const a = service.create(
      {
        kind: 'owner_turn',
        userId: OWNER,
        isAdmin: true,
        workspaceJid: WS,
        sessionJid: BOUND,
        sourceRouteJid: 'feishu:oc_4',
      },
      { workspaceJid: WS, ...harness.draft({ schedule: { kind: 'manual' } }) },
    );
    const silent = await service.runNow(web, a.id);
    await engine.idle();
    expect(service.runSink.isRunSilenced(silent.id)).toBe(false);
    service.runSink.onRunInputSettled(silent.id, {
      status: 'success',
      resultText: null,
      silent: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.getAutomationRun(silent.id)).toMatchObject({
      status: 'success',
      silenced: true,
      resultText: null,
    });
    expect(store.getAutomationRun(silent.id)?.readAt).not.toBeNull();
    expect(service.get(web, a.id).unreadRuns).toBe(0);
    expect(runtime.notices).toHaveLength(0);

    // The next run answers visibly: unread and announced as before.
    clock.advance(60_000);
    const loud = await service.runNow(web, a.id);
    await engine.idle();
    service.runSink.onRunInputSettled(loud.id, {
      status: 'success',
      resultText: '通过 1 条改名申请',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.getAutomationRun(loud.id)?.silenced).toBe(false);
    expect(service.get(web, a.id).unreadRuns).toBe(1);
    expect(runtime.notices.map((n) => n.text)).toEqual([
      '自动化「日报」已完成：通过 1 条改名申请',
    ]);
  });

  test('silent only applies to a success', async () => {
    const { engine, service, runtime } = setup();
    const a = service.create(
      {
        kind: 'owner_turn',
        userId: OWNER,
        isAdmin: true,
        workspaceJid: WS,
        sessionJid: BOUND,
        sourceRouteJid: 'feishu:oc_5',
      },
      { workspaceJid: WS, ...harness.draft({ schedule: { kind: 'manual' } }) },
    );
    const run = await service.runNow(web, a.id);
    await engine.idle();
    engine.finishRun(run.id, 'failed', { error: 'boom', silent: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.getAutomationRun(run.id)).toMatchObject({
      status: 'failed',
      silenced: false,
      readAt: null,
    });
    expect(runtime.notices.map((n) => n.text)).toEqual([
      '自动化「日报」运行失败：boom',
    ]);
  });

  test('in quiet mode an escalated run stays escalated through a silent final', async () => {
    const { engine, service, runtime, clock } = setup();
    const a = service.create(
      {
        kind: 'owner_turn',
        userId: OWNER,
        isAdmin: true,
        workspaceJid: WS,
        sessionJid: BOUND,
        sourceRouteJid: 'feishu:oc_6',
      },
      {
        workspaceJid: WS,
        ...harness.draft({
          schedule: { kind: 'manual' },
          silentWhenIdle: true,
        }),
      },
    );
    const run = await service.runNow(web, a.id);
    await engine.idle();
    await service.handleIpc(
      {
        kind: 'automation_run',
        workspaceJid: WS,
        sessionJid: run.sessionJid ?? BOUND,
        automationId: a.id,
        runId: run.id,
      },
      {
        type: 'automation_notify_current_run',
        requestId: 'n2',
        timestamp: clock.iso(),
      },
    );
    service.runSink.onRunInputSettled(run.id, {
      status: 'success',
      resultText: null,
      silent: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.getAutomationRun(run.id)).toMatchObject({
      status: 'success',
      silenced: false,
      readAt: null,
    });
    expect(runtime.notices.map((n) => n.text)).toEqual([
      '自动化「日报」已完成，结果见会话',
    ]);
  });
});

describe('startup', () => {
  test('missed recurring fires are recorded once; a due once backfills', async () => {
    const { clock, engine, service, runtime } = setup();
    const cron = service.create(web, { workspaceJid: WS, ...harness.draft() });
    const once = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        name: '一次',
        schedule: { kind: 'once', runAt: '2026-10-30T02:00:00Z' },
      }),
    });
    // The service was down for two days.
    clock.set('2026-11-01T05:00:00.000Z');
    engine.start();
    await engine.idle();
    await engine.stop();

    const cronRuns = store.listAutomationRuns(cron.id, 10);
    expect(cronRuns).toHaveLength(1);
    expect(cronRuns[0]).toMatchObject({
      status: 'missed',
      scheduledFor: '2026-10-30T01:00:00.000Z',
    });
    expect(store.getAutomation(cron.id)?.nextFireAt).toBe(
      '2026-11-02T01:00:00.000Z',
    );
    const onceRuns = store.listAutomationRuns(once.id, 10);
    expect(onceRuns).toHaveLength(1);
    expect(onceRuns[0]).toMatchObject({
      trigger: 'backfill',
      status: 'queued',
    });
    expect(runtime.injected.map((i) => i.automation.id)).toEqual([once.id]);
  });

  test('runs whose input is gone are interrupted; pending ones stay', async () => {
    const { engine, service, runtime } = setup();
    const keep = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ schedule: { kind: 'manual' } }),
    });
    const lose = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ name: 'b', schedule: { kind: 'manual' } }),
    });
    const kept = await service.runNow(web, keep.id);
    const lost = await service.runNow(web, lose.id);
    await engine.idle();
    const lostInput = store.getAutomationRun(lost.id)!.inputMessageId!;
    runtime.pendingInputs.delete(lostInput);
    // A claim that crashed before the hand-off: no input id.
    const orphan = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ name: 'c', schedule: { kind: 'manual' } }),
    });
    store.insertAutomationRun({
      ...store.getAutomationRun(kept.id)!,
      id: 'orphan-run',
      automationId: orphan.id,
      inputMessageId: null,
      status: 'queued',
    });

    engine.start();
    await engine.stop();
    expect(store.getAutomationRun(kept.id)?.status).toBe('queued');
    expect(store.getAutomationRun(lost.id)).toMatchObject({
      status: 'interrupted',
      error: '服务重启，运行已中断',
    });
    expect(store.getAutomationRun('orphan-run')?.status).toBe('interrupted');
  });

  test('migrated automations without a next fire get one from now', async () => {
    const { clock, engine, service } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ schedule: { kind: 'interval', intervalMs: 600_000 } }),
    });
    store.saveAutomation({ ...store.getAutomation(a.id)!, nextFireAt: null });
    clock.advance(3_600_000);
    engine.start();
    await engine.stop();
    expect(store.getAutomation(a.id)?.nextFireAt).toBe(
      new Date(clock.ms + 600_000).toISOString(),
    );
    expect(store.listAutomationRuns(a.id, 10)).toHaveLength(0);
  });
});

describe('host commands', () => {
  test('pre-run check: 0 runs with its output, 2 skips, other fails', async () => {
    const { engine, service, runtime, clock } = setup();
    const make = (name: string, command: string) =>
      service.create(web, {
        workspaceJid: WS,
        ...harness.draft({
          name,
          schedule: { kind: 'manual' },
          preRunCheck: { command },
        }),
      });
    const go = make('go', 'echo found-3-items');
    const skip = make('skip', 'exit 2');
    const fail = make('fail', 'echo boom >&2; exit 1');
    for (const a of [go, skip, fail]) {
      clock.advance(1000);
      await service.runNow(web, a.id);
    }
    await engine.idle();
    expect(runtime.injected.map((i) => i.automation.id)).toEqual([go.id]);
    expect(runtime.injected[0].contextSuffix).toContain('found-3-items');
    expect(store.listAutomationRuns(skip.id, 1)[0]).toMatchObject({
      status: 'skipped',
      preCheck: expect.objectContaining({ decision: 'skip', exitCode: 2 }),
    });
    expect(store.listAutomationRuns(skip.id, 1)[0].readAt).not.toBeNull();
    const failed = store.listAutomationRuns(fail.id, 1)[0];
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('退出码 1');
    expect(failed.error).toContain('boom');
  });

  test('pre-run checks and scripts need a host workspace at run time', async () => {
    let allowed = true;
    const { engine, service, runtime } = setup('2026-10-30T00:00:00Z', {
      allowsHostCommands: () => allowed,
    });
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'manual' },
        preRunCheck: { command: 'true' },
      }),
    });
    allowed = false;
    const run = await service.runNow(web, a.id);
    await engine.idle();
    expect(store.getAutomationRun(run.id)?.error).toBe(
      '脚本和前置检查只能在管理员的宿主机工作区使用',
    );
    expect(runtime.injected).toHaveLength(0);
  });

  test('a script posts its output into the session', async () => {
    const { engine, service, runtime } = setup();
    const ok = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        name: 'ok',
        prompt: null,
        execution: 'script',
        scriptCommand: 'echo "$HAPPYCLAW_AUTOMATION_NAME done"',
        sessionMode: 'bound',
        schedule: { kind: 'manual' },
      }),
      targetSessionJid: BOUND,
    });
    const bad = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        name: 'bad',
        prompt: null,
        execution: 'script',
        scriptCommand: 'echo partial; exit 3',
        sessionMode: 'bound',
        schedule: { kind: 'manual' },
      }),
      targetSessionJid: BOUND,
    });
    await service.runNow(web, ok.id);
    await service.runNow(web, bad.id);
    await engine.idle();
    expect(store.listAutomationRuns(ok.id, 1)[0]).toMatchObject({
      status: 'success',
      resultText: 'ok done',
    });
    expect(store.listAutomationRuns(bad.id, 1)[0]).toMatchObject({
      status: 'failed',
      error: '脚本退出码 3',
    });
    expect(runtime.scripts.map((s) => s.text).sort()).toEqual([
      'ok done',
      '⚠️ 脚本退出码 3\n\npartial',
    ]);
    expect(runtime.injected).toHaveLength(0);
  });

  test('cancelling a running script kills it and records cancelled', async () => {
    const { engine, service, runtime } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        prompt: null,
        execution: 'script',
        scriptCommand: 'sleep 30',
        sessionMode: 'bound',
        schedule: { kind: 'manual' },
      }),
      targetSessionJid: BOUND,
    });
    const run = await service.runNow(web, a.id);
    await vi.waitFor(() =>
      expect(store.getAutomationRun(run.id)?.status).toBe('running'),
    );
    await service.cancelRun(web, a.id, run.id);
    await engine.idle();
    expect(store.getAutomationRun(run.id)).toMatchObject({
      status: 'cancelled',
      error: '已手动终止',
    });
    expect(runtime.scripts).toHaveLength(0);
  });
});

describe('run lifecycle fixes', () => {
  test('a cancelled pre-run check is killed at once and creates no session', async () => {
    const { engine, service, runtime } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'manual' },
        preRunCheck: { command: 'sleep 30', timeoutMs: 600_000 },
      }),
    });
    const run = await service.runNow(web, a.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    await service.cancelRun(web, a.id, run.id);
    await engine.idle();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(store.getAutomationRun(run.id)?.status).toBe('cancelled');
    expect(runtime.created).toHaveLength(0);
    expect(runtime.injected).toHaveLength(0);
  });

  test('stop() is not held up by a running pre-run check', async () => {
    const { engine, service } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'manual' },
        preRunCheck: { command: 'sleep 30', timeoutMs: 600_000 },
      }),
    });
    engine.start();
    await service.runNow(web, a.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    await engine.stop();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('the pre-run check runs in the workspace before any session exists', async () => {
    const workdirs: Array<string | null> = [];
    const { engine, service, runtime } = setup('2026-10-30T00:00:00Z', {
      resolveWorkdir: (_automation, sessionJid) => {
        workdirs.push(sessionJid);
        return os.tmpdir();
      },
    });
    const skip = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'manual' },
        preRunCheck: { command: 'exit 2' },
      }),
    });
    const go = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        name: 'go',
        schedule: { kind: 'manual' },
        preRunCheck: { command: 'true' },
      }),
    });
    await service.runNow(web, skip.id);
    await engine.idle();
    expect(runtime.created).toHaveLength(0);
    await service.runNow(web, go.id);
    await engine.idle();
    expect(workdirs).toEqual([null, null]);
    expect(runtime.created).toHaveLength(1);
    expect(runtime.injected).toHaveLength(1);
  });

  test('a bound run checks in its target session directory', async () => {
    const workdirs: Array<string | null> = [];
    const { engine, service } = setup('2026-10-30T00:00:00Z', {
      resolveWorkdir: (_automation, sessionJid) => {
        workdirs.push(sessionJid);
        return os.tmpdir();
      },
    });
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        schedule: { kind: 'manual' },
        sessionMode: 'bound',
        preRunCheck: { command: 'exit 2' },
      }),
      targetSessionJid: BOUND,
    });
    await service.runNow(web, a.id);
    await engine.idle();
    expect(workdirs).toEqual([BOUND]);
  });

  test('a billing denial creates no session', async () => {
    const { engine, service, runtime } = setup('2026-10-30T00:00:00Z', {
      checkBilling: () => ({ ok: false, reason: '余额不足' }),
    });
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ schedule: { kind: 'manual' } }),
    });
    await service.runNow(web, a.id);
    await engine.idle();
    expect(runtime.created).toHaveLength(0);
  });

  test('old fresh sessions are archived only after a successful hand-off, awaited', async () => {
    let failInject = false;
    let seq = 0;
    const { engine, service, runtime, clock } = setup('2026-10-30T00:00:00Z', {
      injectAutomationInput: async () => {
        if (failInject) throw new Error('queue down');
        return { inputMessageId: `in-${++seq}` };
      },
      archiveAutomationSession: async (jid) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        runtime.archived.push(jid);
      },
    });
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ schedule: { kind: 'manual' } }),
    });
    const runOnce = async () => {
      clock.advance(60_000);
      const run = await service.runNow(web, a.id);
      await engine.idle();
      service.runSink.onRunInputSettled(run.id, {
        status: 'success',
        resultText: null,
      });
    };
    for (let i = 0; i < 20; i += 1) await runOnce();
    expect(runtime.archived).toEqual([]);
    failInject = true;
    await runOnce();
    // The 21st session exists but its hand-off failed: nothing archived.
    expect(runtime.archived).toEqual([]);
    failInject = false;
    await runOnce();
    // Awaited inside the run: done by the time the run is idle.
    expect(runtime.archived.sort()).toEqual(
      runtime.created
        .slice(0, 2)
        .map((c) => c.sessionJid)
        .sort(),
    );
  });

  test('isRunLive follows the run row', async () => {
    const { engine, service } = setup();
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({ schedule: { kind: 'manual' } }),
    });
    const run = await service.runNow(web, a.id);
    await engine.idle();
    expect(service.runSink.isRunLive(run.id)).toBe(true);
    service.runSink.onRunInputSettled(run.id, {
      status: 'success',
      resultText: null,
    });
    expect(service.runSink.isRunLive(run.id)).toBe(false);
    expect(service.runSink.isRunLive('unknown')).toBe(false);
  });

  test('the delivery route is resolved at fire time and for every notice', async () => {
    const calls: Array<{
      sessionJid: string | null;
      preferred: string | null;
    }> = [];
    let resolved: string | null = 'feishu:oc_new';
    const { engine, service, runtime, clock } = setup('2026-10-30T00:00:00Z', {
      resolveDeliveryRoute: ({ sessionJid, preferredRouteJid }) => {
        calls.push({ sessionJid, preferred: preferredRouteJid });
        return resolved;
      },
    });
    const owner: AutomationActor = {
      kind: 'owner_turn',
      userId: OWNER,
      isAdmin: true,
      workspaceJid: WS,
      sessionJid: BOUND,
      sourceRouteJid: 'feishu:oc_old',
    };
    const bound = service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({ sessionMode: 'bound', schedule: { kind: 'manual' } }),
      targetSessionJid: BOUND,
    });
    const run = await service.runNow(web, bound.id);
    await engine.idle();
    expect(runtime.injected[0].deliveryRouteJid).toBe('feishu:oc_new');
    expect(calls[0]).toEqual({ sessionJid: BOUND, preferred: 'feishu:oc_old' });
    service.runSink.onRunInputSettled(run.id, {
      status: 'failed',
      error: 'boom',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(runtime.notices.at(-1)?.routeJid).toBe('feishu:oc_new');

    // Unbound meanwhile: the failure stays in the run record, and nothing is
    // written into any session.
    resolved = null;
    const fresh = service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({ name: 'f', schedule: { kind: 'manual' } }),
    });
    clock.advance(60_000);
    const freshRun = await service.runNow(web, fresh.id);
    await engine.idle();
    const noticesBeforeFailure = runtime.notices.length;
    service.runSink.onRunInputSettled(freshRun.id, {
      status: 'failed',
      error: 'boom',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(runtime.notices).toHaveLength(noticesBeforeFailure);
    expect(store.getAutomationRun(freshRun.id)).toMatchObject({
      status: 'failed',
      error: 'boom',
    });
    // No IM route: neither the recovery nor a fresh result is announced.
    const before = runtime.notices.length;
    clock.advance(60_000);
    const ok = await service.runNow(web, fresh.id);
    await engine.idle();
    service.runSink.onRunInputSettled(ok.id, {
      status: 'success',
      resultText: 'done',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(runtime.notices.slice(before)).toEqual([]);
  });

  test('a run whose own session has no chat looks its notice route up by workspace', async () => {
    const CHAT = 'telegram:1';
    const calls: Array<string | null> = [];
    const { engine, service, runtime, clock } = setup('2026-10-30T00:00:00Z', {
      // Like the runtime: the chat is bound to BOUND, so a lookup for any
      // other session finds nothing, and a workspace lookup (null) finds it.
      resolveDeliveryRoute: ({ sessionJid, preferredRouteJid }) => {
        calls.push(sessionJid);
        return sessionJid === null || sessionJid === BOUND
          ? preferredRouteJid
          : null;
      },
    });
    const owner: AutomationActor = {
      kind: 'owner_turn',
      userId: OWNER,
      isAdmin: true,
      workspaceJid: WS,
      sessionJid: BOUND,
      sourceRouteJid: CHAT,
    };
    const settle = async (
      automationId: string,
      outcome: Parameters<typeof service.runSink.onRunInputSettled>[1],
    ) => {
      clock.advance(60_000);
      const run = await service.runNow(web, automationId);
      await engine.idle();
      calls.length = 0;
      service.runSink.onRunInputSettled(run.id, outcome);
      await new Promise((resolve) => setImmediate(resolve));
      return store.getAutomationRun(run.id)!;
    };

    const fresh = service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({ name: 'fresh', schedule: { kind: 'manual' } }),
    });
    const freshRun = await settle(fresh.id, {
      status: 'success',
      resultText: '通过 1 条改名',
    });
    // The run has a session of its own, which no chat is bound to.
    expect(freshRun.sessionJid).not.toBe(BOUND);
    expect(calls).toEqual([freshRun.sessionJid, null]);
    expect(runtime.notices).toEqual([
      { routeJid: CHAT, text: '自动化「fresh」已完成：通过 1 条改名' },
    ]);
    const failedRun = await settle(fresh.id, {
      status: 'failed',
      error: 'boom',
    });
    expect(calls).toEqual([failedRun.sessionJid, null]);
    expect(runtime.notices.at(-1)).toEqual({
      routeJid: CHAT,
      text: '自动化「fresh」运行失败：boom',
    });

    const persistent = service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({
        name: 'persistent',
        sessionMode: 'persistent',
        schedule: { kind: 'manual' },
      }),
    });
    const persistentRun = await settle(persistent.id, {
      status: 'success',
      resultText: null,
    });
    expect(calls).toEqual([persistentRun.sessionJid, null]);
    expect(runtime.notices.at(-1)).toEqual({
      routeJid: CHAT,
      text: '自动化「persistent」已完成，结果见会话',
    });

    const bound = service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({
        name: 'bound',
        sessionMode: 'bound',
        schedule: { kind: 'manual' },
      }),
      targetSessionJid: BOUND,
    });
    await settle(bound.id, { status: 'failed', error: 'boom' });
    expect(calls).toEqual([BOUND]);
    expect(runtime.notices.at(-1)).toEqual({
      routeJid: CHAT,
      text: '自动化「bound」运行失败：boom',
    });
  });

  test("a persistent run is told in its own session's chat when it has one", async () => {
    const OWN = 'feishu:oc_own';
    let persistentSession: string | null = null;
    const { engine, service, runtime } = setup('2026-10-30T00:00:00Z', {
      // No stored route (created on the Web); a chat was bound to the
      // session the automation keeps.
      resolveDeliveryRoute: ({ sessionJid }) =>
        sessionJid !== null && sessionJid === persistentSession ? OWN : null,
    });
    const a = service.create(web, {
      workspaceJid: WS,
      ...harness.draft({
        name: 'weekly',
        sessionMode: 'persistent',
        schedule: { kind: 'manual' },
      }),
    });
    const run = await service.runNow(web, a.id);
    await engine.idle();
    persistentSession = store.getAutomationRun(run.id)!.sessionJid;
    service.runSink.onRunInputSettled(run.id, {
      status: 'success',
      resultText: '本周小结',
    });
    await new Promise((resolve) => setImmediate(resolve));
    // Not a bound run: the result did not answer in that chat, so it is told.
    expect(runtime.injected.at(-1)?.deliveryRouteJid).toBeNull();
    expect(runtime.notices).toEqual([
      { routeJid: OWN, text: '自动化「weekly」已完成：本周小结' },
    ]);
  });
});

describe('results that have no chat of their own', () => {
  const CHAT = 'telegram:1';
  const owner: AutomationActor = {
    kind: 'owner_turn',
    userId: OWNER,
    isAdmin: true,
    workspaceJid: WS,
    sessionJid: BOUND,
    sourceRouteJid: CHAT,
  };

  /**
   * `chatSession` is the session CHAT is bound to. Like the runtime, a
   * lookup for another session finds nothing and a workspace lookup (null)
   * finds the chat.
   */
  function world(
    chatSession: string,
    overrides: Parameters<typeof harness.createFakeRuntime>[0] = {},
  ) {
    const calls: Array<string | null> = [];
    const fixture = setup('2026-10-30T00:00:00Z', {
      ...overrides,
      resolveDeliveryRoute: ({ sessionJid, preferredRouteJid }) => {
        calls.push(sessionJid);
        return sessionJid === null || sessionJid === chatSession
          ? preferredRouteJid
          : null;
      },
    });
    const { clock, engine, service, runtime } = fixture;
    const fire = async (automationId: string) => {
      clock.advance(60_000);
      const run = await service.runNow(web, automationId);
      await engine.idle();
      return run;
    };
    const settle = async (
      automationId: string,
      outcome: Parameters<typeof service.runSink.onRunInputSettled>[1],
    ) => {
      const run = await fire(automationId);
      calls.length = 0;
      service.runSink.onRunInputSettled(run.id, outcome);
      await new Promise((resolve) => setImmediate(resolve));
      return run;
    };
    const texts = () => runtime.notices.map((n) => n.text);
    return { ...fixture, calls, fire, settle, texts };
  }

  function boundAgent(
    service: ReturnType<typeof setup>['service'],
    extra: Record<string, unknown> = {},
  ) {
    return service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({
        name: 'news',
        sessionMode: 'bound',
        schedule: { kind: 'manual' },
        ...extra,
      }),
      targetSessionJid: BOUND,
    });
  }

  function boundScript(
    service: ReturnType<typeof setup>['service'],
    name: string,
    scriptCommand: string,
  ) {
    return service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({
        name,
        prompt: null,
        execution: 'script',
        scriptCommand,
        sessionMode: 'bound',
        schedule: { kind: 'manual' },
      }),
      targetSessionJid: BOUND,
    });
  }

  test('a bound run whose session has no chat is told on the stored route', async () => {
    // The chat that created the automation is now bound to another session
    // of the workspace: the run still answers in BOUND, on the Web only.
    const w = world(`${WS}#agent:other`);
    const a = boundAgent(w.service);
    const run = await w.settle(a.id, {
      status: 'success',
      resultText: '今日十条要闻',
    });
    // Never a live answer in a chat that belongs to another session.
    expect(w.runtime.injected.at(-1)?.deliveryRouteJid).toBeNull();
    expect(store.getAutomationRun(run.id)?.sessionJid).toBe(BOUND);
    expect(w.calls).toEqual([BOUND, null]);
    expect(w.runtime.notices).toEqual([
      { routeJid: CHAT, text: '自动化「news」已完成：今日十条要闻' },
    ]);

    await w.settle(a.id, { status: 'failed', error: 'boom' });
    await w.settle(a.id, { status: 'success', resultText: null });
    expect(w.texts().slice(1)).toEqual([
      '自动化「news」运行失败：boom',
      '自动化「news」已恢复正常',
      '自动化「news」已完成，结果见会话',
    ]);
  });

  test('a group reached over the stored route learns that a bound run ended, not what it found', async () => {
    const w = world(`${WS}#agent:other`, { isPrivateRoute: () => false });
    const a = boundAgent(w.service);
    await w.settle(a.id, { status: 'success', resultText: '今日十条要闻' });
    await w.settle(a.id, { status: 'failed', error: 'token sk-123 rejected' });
    await w.settle(a.id, { status: 'success', resultText: '又十条' });
    expect(w.texts()).toEqual([
      '自动化「news」已完成，结果见会话',
      '自动化「news」运行失败，原因见运行记录',
      '自动化「news」已恢复正常',
      '自动化「news」已完成，结果见会话',
    ]);

    const script = boundScript(w.service, 'sync', 'echo "曲库有更新"');
    const nothing = boundScript(w.service, 'backup', 'true');
    await w.fire(script.id);
    await w.fire(nothing.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.texts().slice(4)).toEqual(['自动化「sync」已完成，结果见会话']);
  });

  test("a group that is the run session's own chat, or a run not bound to a session, is told in full", async () => {
    const own = world(BOUND, { isPrivateRoute: () => false });
    const a = boundAgent(own.service);
    await own.settle(a.id, { status: 'failed', error: 'boom' });
    expect(own.texts()).toEqual(['自动化「news」运行失败：boom']);

    const elsewhere = world(BOUND, { isPrivateRoute: () => false });
    const fresh = elsewhere.service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({ name: 'digest', schedule: { kind: 'manual' } }),
    });
    await elsewhere.settle(fresh.id, {
      status: 'success',
      resultText: '今日十条要闻',
    });
    expect(elsewhere.texts()).toEqual(['自动化「digest」已完成：今日十条要闻']);
  });

  test('a bound run whose session has the chat answered there and is not announced', async () => {
    const w = world(BOUND);
    const a = boundAgent(w.service);
    await w.settle(a.id, { status: 'success', resultText: '今日十条要闻' });
    expect(w.runtime.injected.at(-1)?.deliveryRouteJid).toBe(CHAT);
    // Resolved by its session; the workspace is not asked.
    expect(w.calls).toEqual([BOUND]);
    expect(w.runtime.notices).toEqual([]);
  });

  test('a quiet or silent run is not announced, whatever chat its session has', async () => {
    const w = world(`${WS}#agent:other`);
    const quiet = boundAgent(w.service, { silentWhenIdle: true });
    await w.settle(quiet.id, { status: 'success', resultText: '无变化' });
    const loud = boundAgent(w.service, { name: 'patrol' });
    await w.settle(loud.id, {
      status: 'success',
      resultText: null,
      silent: true,
    });
    expect(w.runtime.notices).toEqual([]);
  });

  /** 40 lines, 900 characters: well past the summary. */
  const REPORT = Array.from(
    { length: 40 },
    (_, i) => `- 第 ${String(i + 1).padStart(2, '0')} 条：今日要闻的正文内容`,
  ).join('\n');

  test('a long result is cut to its first 300 characters unless the automation asks for all of it', async () => {
    const w = world(`${WS}#agent:other`);
    const a = boundAgent(w.service);
    expect(a.noticeFullText).toBe(false);
    await w.settle(a.id, { status: 'success', resultText: REPORT });
    const full = w.service.update(web, a.id, a.revision, {
      noticeFullText: true,
    });
    expect(full.noticeFullText).toBe(true);
    await w.settle(a.id, { status: 'success', resultText: REPORT });
    await w.settle(a.id, { status: 'success', resultText: '  没有新消息 ' });
    await w.settle(a.id, { status: 'success', resultText: null });
    expect(w.texts()).toEqual([
      `自动化「news」已完成：${REPORT.slice(0, 300)}…`,
      // Several lines start on a line of their own, so the list renders.
      `自动化「news」已完成：\n\n${REPORT}`,
      '自动化「news」已完成：没有新消息',
      '自动化「news」已完成，结果见会话',
    ]);
  });

  test.each([false, true])(
    'a run started with full text %s stays at summary if either end is off',
    async (enabled) => {
      const w = world(BOUND, { isPrivateRoute: () => false });
      const a = w.service.create(owner, {
        workspaceJid: WS,
        ...harness.draft({
          sessionMode: 'fresh',
          schedule: { kind: 'manual' },
          noticeFullText: enabled,
        }),
      });
      const run = await w.fire(a.id);
      w.service.update(web, a.id, a.revision, { noticeFullText: !enabled });
      w.service.runSink.onRunInputSettled(run.id, {
        status: 'success',
        resultText: REPORT,
      });
      expect(w.texts()).toEqual([
        `自动化「日报」已完成：${REPORT.slice(0, 300)}…`,
      ]);
    },
  );

  test('the default notice never cuts a surrogate pair in half', async () => {
    const w = world(`${WS}#agent:other`);
    const a = boundAgent(w.service);
    const head = '甲'.repeat(AUTOMATION_LIMITS.noticeSummaryMax - 1);
    await w.settle(a.id, { status: 'success', resultText: head + '𠮷乙' });
    expect(w.texts()).toEqual([`自动化「news」已完成：${head}…`]);
  });

  const topic = 'feishu:oc_a#account:bot#thread:thread-a#root:root-a';
  test.each([
    [topic, true],
    ['feishu:oc_a#thread:thread-a#account:bot#root:root-a', true],
    ['feishu:oc_a#account:bot#thread:thread-a', true],
    ['feishu:oc_b#account:bot#thread:thread-a#root:root-a', false],
    ['feishu:oc_a#account:other#thread:thread-a#root:root-a', false],
    ['feishu:oc_a#account:bot#thread:thread-b#root:root-b', false],
  ] as const)(
    'after unbinding, only the already answered route %s is skipped',
    async (routeJid, same) => {
      let bound: string | null = routeJid;
      const w = setup(undefined, {
        resolveDeliveryRoute: ({ sessionJid }) => (sessionJid ? bound : topic),
        isPrivateRoute: () => false,
      });
      const a = boundAgent(w.service, { noticeFullText: true });
      const run = await w.service.runNow(web, a.id);
      await w.engine.idle();
      expect(w.runtime.injected[0].deliveryRouteJid).toBe(routeJid);
      const tracker = new AutomationTurnTracker();
      setAutomationRuntimeService(w.service);
      try {
        tracker.remember('t', [{ automation_run_id: run.id }]);
        tracker.recordDelivery('t', { routeJid, proactiveFinal: REPORT });
        bound = null;
        tracker.settleSuccess('t');
      } finally {
        setAutomationRuntimeService(null);
      }
      expect(w.runtime.notices).toEqual(
        same
          ? []
          : [{ routeJid: topic, text: '自动化「news」已完成，结果见会话' }],
      );
    },
  );

  test.each([null, CHAT])(
    'an acknowledged final to %s survives restart before settlement',
    async (routeJid) => {
      const w = world(routeJid ? BOUND : `${WS}#agent:other`);
      const a = boundAgent(w.service, { noticeFullText: true });
      const run = await w.fire(a.id);
      setAutomationRuntimeService(w.service);
      try {
        const tracker = new AutomationTurnTracker();
        tracker.remember('t', [{ automation_run_id: run.id }]);
        tracker.recordDelivery('t', { routeJid, proactiveFinal: REPORT });
        expect(store.getAutomationRunNotice(run.id)).toMatchObject({
          routeJid,
          proactiveFinal: REPORT,
        });
        expect(store.getAutomationRun(run.id)).toMatchObject({
          status: 'running',
          resultText: null,
        });
        expect(w.texts()).toEqual([]);
      } finally {
        setAutomationRuntimeService(null);
      }
      await w.engine.stop();
      db.closeDatabase();
      db.initDatabase();
      const next = world(`${WS}#agent:other`);
      next.runtime.pendingInputs.add(w.runtime.injected[0].inputMessageId);
      next.engine.start();
      await next.engine.stop();
      expect(store.getAutomationRun(run.id)).toMatchObject({
        status: 'success',
        resultText: REPORT,
      });
      expect(next.texts()).toEqual(
        routeJid ? [] : [`自动化「news」已完成：\n\n${REPORT}`],
      );
      next.service.runSink.onRunInputSettled(run.id, {
        status: 'success',
        resultText: '迟到的结果',
      });
      expect(next.texts()).toHaveLength(routeJid ? 0 : 1);
    },
  );

  test.each([
    'late',
    'ordinary',
    'rebound',
    'deleted',
    'disabled',
    'quiet',
    'answered',
    'cancel',
    'stop',
    'timeout',
  ] as const)(
    'only recovered WeChat notices wait for their own connection (%s)',
    async (scenario) => {
      const jid = 'wechat:reader#account:bot';
      let route = jid;
      const w = world(`${WS}#agent:other`);
      const a = w.service.create(
        { ...owner, sourceRouteJid: jid },
        {
          workspaceJid: WS,
          ...harness.draft({
            sessionMode: 'bound',
            schedule: { kind: 'manual' },
            noticeFullText: true,
          }),
          targetSessionJid: BOUND,
        },
      );
      const run = await w.fire(a.id);
      w.service.runSink.onRunDelivery(run.id, {
        routeJid: scenario === 'answered' ? jid : null,
        proactiveFinal: REPORT,
      });
      const next = harness.createFakeRuntime({
        resolveDeliveryRoute: ({ sessionJid }) => (sessionJid ? null : route),
      });
      const connected = vi.fn((_jid: string) => false);
      const { scheduler, service } = createAutomationCore(next.deps, {
        now: w.clock.now,
        acknowledgedAtStartup: new Set(scenario === 'ordinary' ? [] : [run.id]),
        isChannelAvailableForJid: connected,
      });
      vi.useFakeTimers();
      try {
        if (scenario === 'ordinary') {
          service.runSink.onRunInputSettled(run.id, {
            status: 'success',
            resultText: null,
          });
          expect(next.notices).toHaveLength(1);
          expect(connected).not.toHaveBeenCalled();
          return;
        }
        scheduler.start();
        expect(store.getAutomationRun(run.id)?.status).toBe('success');
        expect(next.notices).toEqual([]);
        if (scenario === 'answered') {
          expect(connected).not.toHaveBeenCalled();
          return;
        }
        await vi.advanceTimersByTimeAsync(35_000);
        expect(next.notices).toEqual([]);
        expect(connected).toHaveBeenCalledWith(jid);
        if (scenario === 'stop') await scheduler.stop();
        if (scenario === 'cancel') {
          await service.cancelRun(web, a.id, run.id);
          await scheduler.idle();
        }
        if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
        if (scenario === 'deleted') await service.delete(web, a.id, 'keep');
        if (scenario === 'rebound') route = 'wechat:reader#account:other';
        if (scenario === 'disabled')
          service.update(web, a.id, a.revision, { noticeFullText: false });
        if (scenario === 'quiet')
          store.saveAutomationRun({
            ...store.getAutomationRun(run.id)!,
            silenced: true,
          });
        connected.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(20_000);
        await scheduler.idle();
        expect(next.notices).toEqual(
          scenario === 'late'
            ? [{ routeJid: jid, text: `自动化「日报」已完成：\n\n${REPORT}` }]
            : scenario === 'disabled'
              ? [
                  {
                    routeJid: jid,
                    text: `自动化「日报」已完成：${REPORT.slice(0, 300)}…`,
                  },
                ]
              : [],
        );
      } finally {
        await scheduler.stop();
        vi.useRealTimers();
      }
    },
  );

  test('the shutdown drain waits for a final announced after the scheduler stopped', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const w = world(`${WS}#agent:other`, {
      sendAutomationNotice: () => pending,
    });
    const a = boundAgent(w.service, { noticeFullText: true });
    const run = await w.fire(a.id);
    await w.engine.stop();
    w.service.runSink.onRunDelivery(run.id, {
      routeJid: null,
      proactiveFinal: REPORT,
    });
    w.service.runSink.onRunInputSettled(run.id, {
      status: 'success',
      resultText: null,
    });
    const drained = vi.fn();
    const idle = w.engine.idle().then(drained);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).not.toHaveBeenCalled();
    finish();
    await idle;
    expect(drained).toHaveBeenCalledTimes(1);
  });

  test('a delivered attachment alone is not a completed proactive final at startup', async () => {
    const w = world(BOUND);
    const a = boundAgent(w.service, { noticeFullText: true });
    const run = await w.fire(a.id);
    w.service.runSink.onRunInputStarted(run.id);
    w.service.runSink.onRunDelivery(run.id, { routeJid: CHAT });
    w.engine.start();
    await w.engine.stop();
    expect(store.getAutomationRun(run.id)?.status).toBe('running');
    expect(w.texts()).toEqual([]);
  });

  test.each(['disabled', 'quiet', 'turned off', 'failed'] as const)(
    'keeps a %s proactive receipt out of results and notices',
    async (mode) => {
      const w = world(`${WS}#agent:other`);
      const a = boundAgent(w.service, {
        noticeFullText: mode !== 'disabled',
        silentWhenIdle: mode === 'quiet',
      });
      const run = await w.fire(a.id);
      const sink = w.service.runSink;
      sink.onRunInputStarted(run.id);
      sink.onRunDelivery(run.id, { routeJid: null, proactiveFinal: REPORT });
      expect(store.getAutomationRunNotice(run.id).proactiveFinal).toBe(
        mode === 'quiet' || mode === 'disabled' ? '' : REPORT,
      );
      if (mode === 'turned off')
        w.service.update(web, a.id, a.revision, { noticeFullText: false });
      if (mode === 'failed')
        sink.onRunInputSettled(run.id, { status: 'failed', error: '执行失败' });
      else {
        const next = world(`${WS}#agent:other`);
        next.engine.start();
        await next.engine.stop();
        expect(next.texts()).toEqual(
          mode === 'quiet' ? [] : ['自动化「news」已完成，结果见会话'],
        );
      }
      expect(store.getAutomationRun(run.id)).toMatchObject({
        status: mode === 'failed' ? 'failed' : 'success',
        resultText: null,
      });
      // A late callback cannot reintroduce a private receipt after settlement.
      sink.onRunDelivery(run.id, { routeJid: CHAT, proactiveFinal: REPORT });
      expect(store.getAutomationRunNotice(run.id)).toMatchObject({
        routeJid: null,
        proactiveFinal: null,
      });
    },
  );

  test('only full notices prefer the confirmed proactive reply over the SDK tail and retain it uncut', async () => {
    const w = world(`${WS}#agent:other`);
    const a = boundAgent(w.service);
    const proactiveFinal = REPORT.repeat(20);
    const deliveredReply = { routeJid: null, proactiveFinal };
    const plain = await w.settle(a.id, {
      status: 'success',
      resultText: null,
      deliveredReply,
    });
    expect(store.getAutomationRun(plain.id)?.resultText).toBeNull();
    w.service.update(web, a.id, a.revision, { noticeFullText: true });
    const full = await w.settle(a.id, {
      status: 'success',
      resultText: '已汇报',
      deliveredReply,
    });
    expect(store.getAutomationRun(full.id)?.resultText).toBe(proactiveFinal);
    w.service.runSink.onRunInputSettled(full.id, {
      status: 'success',
      resultText: null,
      deliveredReply,
    });
    expect(w.texts()).toEqual([
      '自动化「news」已完成，结果见会话',
      expect.stringContaining(REPORT),
    ]);
    expect(w.texts()[1]).toMatch(/…（全文见会话）$/);
  });

  test('a confirmed reply cannot bypass quiet mode, a rebound group or a direct delivery', async () => {
    const w = world(`${WS}#agent:other`, { isPrivateRoute: () => false });
    const a = boundAgent(w.service, { noticeFullText: true });
    const quiet = boundAgent(w.service, {
      noticeFullText: true,
      silentWhenIdle: true,
      name: 'patrol',
    });
    const outcome = {
      status: 'success' as const,
      resultText: null,
      deliveredReply: { routeJid: null, proactiveFinal: REPORT },
    };
    await w.settle(quiet.id, outcome);
    await w.settle(a.id, outcome);
    expect(w.texts()).toEqual(['自动化「news」已完成，结果见会话']);
    const direct = await w.settle(a.id, {
      ...outcome,
      deliveredReply: { routeJid: CHAT, proactiveFinal: REPORT },
    });
    expect(store.getAutomationRun(direct.id)?.resultText).toBe(REPORT);
    expect(w.texts()).toHaveLength(1);
  });

  test('WeChat keeps the title and the session pointer together in one physical message', async () => {
    const w = world(`${WS}#agent:other`);
    const name = '日'.repeat(AUTOMATION_LIMITS.nameMax);
    const a = w.service.create(
      { ...owner, sourceRouteJid: 'wechat:user#account:bot' },
      {
        workspaceJid: WS,
        ...harness.draft({
          name,
          sessionMode: 'bound',
          schedule: { kind: 'manual' },
          noticeFullText: true,
        }),
        targetSessionJid: BOUND,
      },
    );
    const prefix = `自动化「${name}」已完成：`;
    const atLimit = '甲'.repeat(WECHAT_TEXT_CHUNK_LIMIT - prefix.length);
    for (const resultText of [
      atLimit,
      atLimit + '乙',
      '```text\n' + REPORT.repeat(20) + '\n```',
      '甲'.repeat(atLimit.length - '\n\n\n\n…（全文见会话）'.length - 1) +
        '𠮷'.repeat(20),
    ]) {
      const run = await w.settle(a.id, { status: 'success', resultText });
      expect(store.getAutomationRun(run.id)?.resultText).toBe(resultText);
    }
    expect(w.texts()).toHaveLength(4);
    expect(w.texts()[0]).toBe(prefix + atLimit);
    for (const text of w.texts().slice(1)) {
      const chunks = prepareWeChatTextChunks(text);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toBe(Buffer.from(chunks[0]).toString());
      expect(chunks[0].startsWith(prefix)).toBe(true);
      expect(chunks[0]).toMatch(/…（全文见会话）$/);
    }
    expect(w.texts()[2]).toMatch(/\n```\n\n…（全文见会话）$/);
  });

  test('asking for the whole result changes neither who is told nor when', async () => {
    const fullText = { noticeFullText: true };
    // A group reached over the stored route still learns only that it ended.
    const group = world(`${WS}#agent:other`, { isPrivateRoute: () => false });
    const grouped = boundAgent(group.service, fullText);
    await group.settle(grouped.id, { status: 'success', resultText: REPORT });
    await group.settle(grouped.id, { status: 'failed', error: REPORT });
    expect(group.texts()).toEqual([
      '自动化「news」已完成，结果见会话',
      '自动化「news」运行失败，原因见运行记录',
    ]);

    // An answer in the session's own chat is not told a second time.
    const own = world(BOUND);
    const answered = boundAgent(own.service, fullText);
    await own.settle(answered.id, { status: 'success', resultText: REPORT });
    expect(own.runtime.notices).toEqual([]);

    // A quiet run and one that ended silently stay quiet.
    const quiet = world(`${WS}#agent:other`);
    const checks = boundAgent(quiet.service, {
      ...fullText,
      silentWhenIdle: true,
    });
    await quiet.settle(checks.id, { status: 'success', resultText: REPORT });
    const patrol = boundAgent(quiet.service, { ...fullText, name: 'patrol' });
    await quiet.settle(patrol.id, {
      status: 'success',
      resultText: null,
      silent: true,
    });
    expect(quiet.runtime.notices).toEqual([]);
  });

  test("a script's output is told whole when its automation asks for it", async () => {
    const w = world(`${WS}#agent:other`);
    const a = boundScript(w.service, 'sync', 'seq 1 200');
    w.service.update(web, a.id, a.revision, { noticeFullText: true });
    await w.fire(a.id);
    await new Promise((resolve) => setImmediate(resolve));
    const lines = Array.from({ length: 200 }, (_, i) => i + 1).join('\n');
    expect(w.texts()).toEqual([`自动化「sync」已完成：\n\n${lines}`]);
  });

  test('a whole result past the limit is cut, says where the rest is, and closes its code block', async () => {
    const max = AUTOMATION_LIMITS.noticeFullTextMax;
    const w = world(`${WS}#agent:other`);
    const a = boundAgent(w.service, { noticeFullText: true });
    await w.settle(a.id, { status: 'success', resultText: '甲'.repeat(max) });
    await w.settle(a.id, {
      status: 'success',
      resultText: `${'甲'.repeat(max)}乙`,
    });
    await w.settle(a.id, {
      status: 'success',
      resultText: `日志：\n\`\`\`text\n${'0123456789\n'.repeat(2000)}\`\`\``,
    });
    const [atLimit, pastLimit, code] = w.texts();
    expect(atLimit).toBe(`自动化「news」已完成：${'甲'.repeat(max)}`);
    expect(pastLimit).toBe(
      `自动化「news」已完成：\n\n${'甲'.repeat(max)}\n\n…（全文见会话）`,
    );
    expect(code.endsWith('0123456789\n```\n\n…（全文见会话）')).toBe(true);
    expect(code.length).toBeGreaterThan(max - 300);
    expect(code.length).toBeLessThan(max + 100);
  });

  test('a stored route that no longer leads into the workspace is never used', async () => {
    const calls: Array<string | null> = [];
    const { engine, service, runtime } = setup('2026-10-30T00:00:00Z', {
      resolveDeliveryRoute: ({ sessionJid }) => {
        calls.push(sessionJid);
        return null;
      },
    });
    const a = boundAgent(service);
    const run = await service.runNow(web, a.id);
    await engine.idle();
    service.runSink.onRunInputSettled(run.id, {
      status: 'success',
      resultText: '今日十条要闻',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toEqual([BOUND, BOUND, null]);
    expect(runtime.notices).toEqual([]);
  });

  test("a script's output is told on the route; a script that printed nothing tells nothing", async () => {
    // Whichever session the chat is bound to: the output of a script is only
    // ever posted into its session.
    for (const chatSession of [BOUND, `${WS}#agent:other`]) {
      const w = world(chatSession);
      const printed = boundScript(w.service, 'sync', 'echo "曲库有更新"');
      const nothing = boundScript(w.service, 'backup', 'true');
      await w.fire(printed.id);
      await w.fire(nothing.id);
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.listAutomationRuns(nothing.id, 1)[0]).toMatchObject({
        status: 'success',
        resultText: null,
      });
      expect(w.runtime.notices).toEqual([
        { routeJid: CHAT, text: '自动化「sync」已完成：曲库有更新' },
      ]);
      // Both still post into the session, as before.
      expect(w.runtime.scripts.map((s) => s.text).sort()).toEqual([
        '曲库有更新',
        '（脚本没有输出）',
      ]);
    }
  });

  test('in quiet mode what a script prints is a finding; printing nothing stays quiet', async () => {
    const w = world(`${WS}#agent:other`);
    const quietScript = (name: string, scriptCommand: string) =>
      w.service.create(owner, {
        workspaceJid: WS,
        ...harness.draft({
          name,
          prompt: null,
          execution: 'script',
          scriptCommand,
          silentWhenIdle: true,
          sessionMode: 'bound',
          schedule: { kind: 'manual' },
        }),
        targetSessionJid: BOUND,
      });
    const printed = quietScript('sync', 'echo "曲库有更新"');
    const nothing = quietScript('backup', 'true');
    await w.fire(printed.id);
    await w.fire(nothing.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.texts()).toEqual(['自动化「sync」已完成：曲库有更新']);
    expect(store.listAutomationRuns(printed.id, 1)[0]).toMatchObject({
      silenced: false,
      readAt: null,
    });
    expect(store.listAutomationRuns(nothing.id, 1)[0]).toMatchObject({
      silenced: true,
      readAt: expect.any(String),
    });
  });

  test('a failing script is told once per streak and its recovery once, even when it prints nothing', async () => {
    const w = world(`${WS}#agent:other`);
    const flag = path.join(root, `backup-ok-${Date.now()}`);
    const a = boundScript(
      w.service,
      'backup',
      `test -e ${JSON.stringify(flag)} || exit 3`,
    );
    await w.fire(a.id);
    await w.fire(a.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.texts()).toEqual(['自动化「backup」运行失败：脚本退出码 3']);

    fs.writeFileSync(flag, '');
    await w.fire(a.id);
    await w.fire(a.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.texts()).toEqual([
      '自动化「backup」运行失败：脚本退出码 3',
      '自动化「backup」已恢复正常',
    ]);
  });
});

describe('a run waiting for a usage limit to reset', () => {
  const CHAT = 'telegram:1';
  const START = '2026-10-30T00:00:00.000Z'; // 08:00 in Shanghai
  const owner: AutomationActor = {
    kind: 'owner_turn',
    userId: OWNER,
    isAdmin: true,
    workspaceJid: WS,
    sessionJid: BOUND,
    sourceRouteJid: CHAT,
  };
  type Wait = NonNullable<
    ReturnType<ReturnType<typeof setup>['runtime']['deps']['usageLimitWaitOf']>
  >;

  /** `state.wait` is the wait every live run is parked in, if any. */
  function world() {
    const state: { wait: Wait | null } = { wait: null };
    const overrides = { usageLimitWaitOf: () => state.wait };
    const fixture = setup(START, overrides);
    const waitUntil = (
      resetAt: string,
      toldRouteJid: string | null = null,
    ): void => {
      state.wait = {
        resetAt,
        resumeAt: new Date(Date.parse(resetAt) + 60_000).toISOString(),
        toldRouteJid,
      };
    };
    const texts = () => fixture.runtime.notices.map((n) => n.text);
    return { ...fixture, overrides, state, waitUntil, texts };
  }

  function create(
    service: ReturnType<typeof setup>['service'],
    extra: Record<string, unknown> = {},
  ) {
    return service.create(owner, {
      workspaceJid: WS,
      ...harness.draft({ name: 'news', ...extra }),
      ...(extra.sessionMode === 'bound' ? { targetSessionJid: BOUND } : {}),
    });
  }

  const REMINDER =
    '自动化「news」在等模型服务的用量上限重置，预计 14:01 自动继续，不用重新运行';

  test.each([
    ['cron', { kind: 'cron', cronExpr: '0 9 * * *' }],
    ['interval', { kind: 'interval', intervalMs: 3_600_000 }],
    ['once', { kind: 'once', runAt: '2026-10-30T01:00:00.000Z' }],
  ])(
    'a long wait is told once and the run stays queued: %s',
    async (_kind, schedule) => {
      const w = world();
      const a = create(w.service, { schedule });
      w.clock.set('2026-10-30T01:00:00.000Z');
      w.engine.tick();
      await w.engine.idle();
      expect(w.texts()).toEqual([]);

      w.waitUntil('2026-10-30T06:00:00.000Z');
      w.engine.tick();
      w.clock.advance(60_000);
      w.engine.tick();
      expect(w.runtime.notices).toEqual([{ routeJid: CHAT, text: REMINDER }]);
      const run = store.getLiveAutomationRun(a.id)!;
      expect(run).toMatchObject({ status: 'queued', error: null });

      // The wait ends and the run finishes the way it always did.
      w.state.wait = null;
      w.service.runSink.onRunInputSettled(run.id, {
        status: 'success',
        resultText: '今日十条要闻',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(w.texts().slice(1)).toEqual([
        '自动化「news」已完成：今日十条要闻',
      ]);
    },
  );

  test('a short wait is told only once it costs the automation a fire', async () => {
    const w = world();
    const a = create(w.service, {
      schedule: { kind: 'cron', cronExpr: '*/30 * * * *' },
    });
    w.clock.set('2026-10-30T00:30:00.000Z');
    w.engine.tick();
    await w.engine.idle();
    w.waitUntil('2026-10-30T01:10:00.000Z');
    w.engine.tick();
    expect(w.texts()).toEqual([]);

    w.clock.set('2026-10-30T01:00:00.000Z');
    w.engine.tick();
    expect(store.listAutomationRuns(a.id, 1)[0].status).toBe('skipped');
    expect(w.texts()).toEqual([
      '自动化「news」在等模型服务的用量上限重置，预计 09:11 自动继续，不用重新运行',
    ]);
  });

  test('a fire skipped behind a run that is merely slow tells nothing', async () => {
    const w = world();
    create(w.service, { schedule: { kind: 'cron', cronExpr: '*/30 * * * *' } });
    for (const at of ['2026-10-30T00:30:00Z', '2026-10-30T01:00:00Z']) {
      w.clock.set(at);
      w.engine.tick();
      await w.engine.idle();
    }
    expect(w.texts()).toEqual([]);
  });

  test('quiet mode does not hold the reminder back', async () => {
    const w = world();
    const a = create(w.service, {
      schedule: { kind: 'manual' },
      silentWhenIdle: true,
    });
    await w.service.runNow(web, a.id);
    await w.engine.idle();
    w.waitUntil('2026-10-30T06:00:00.000Z');
    w.engine.tick();
    expect(w.texts()).toEqual([REMINDER]);
  });

  test('a restart, or another attempt at the same limit, does not tell again; a later limit does', async () => {
    const w = world();
    const a = create(w.service, { schedule: { kind: 'manual' } });
    await w.service.runNow(web, a.id);
    await w.engine.idle();
    w.waitUntil('2026-10-30T06:00:00.000Z');
    w.engine.tick();
    expect(w.texts()).toHaveLength(1);

    // A new process over the same database.
    const next = harness.createFakeRuntime({
      ...w.overrides,
      isAutomationInputPending: () => true,
    });
    next.sessions = w.runtime.sessions;
    const restarted = createAutomationCore(next.deps, { now: w.clock.now })
      .scheduler as AutomationEngine;
    restarted.start();
    try {
      expect(next.notices).toEqual([]);
      // New input ended the wait and hit the same limit: only the jitter of
      // the resume time differs.
      w.state.wait = {
        ...w.state.wait!,
        resumeAt: '2026-10-30T06:01:20.000Z',
      };
      restarted.tick();
      expect(next.notices).toEqual([]);

      w.waitUntil('2026-11-12T06:00:00.000Z');
      restarted.tick();
      expect(next.notices.map((n) => n.text)).toEqual([
        '自动化「news」在等模型服务的用量上限重置，预计 11月12日 14:01 自动继续，不用重新运行',
      ]);
    } finally {
      await restarted.stop();
    }
  });

  test('a chat that already showed the wait is not told again; another chat is', async () => {
    const w = world();
    const a = create(w.service, {
      schedule: { kind: 'manual' },
      sessionMode: 'bound',
    });
    await w.service.runNow(web, a.id);
    await w.engine.idle();
    w.waitUntil('2026-10-30T06:00:00.000Z', `${CHAT}#thread:9`);
    w.engine.tick();
    expect(w.texts()).toEqual([]);
    // Still the same wait, now last hit by an input from the Web.
    w.waitUntil('2026-10-30T06:00:00.000Z');
    w.engine.tick();
    expect(w.texts()).toEqual([]);

    const b = create(w.service, {
      name: 'other',
      schedule: { kind: 'manual' },
      sessionMode: 'bound',
    });
    await w.service.runNow(web, b.id);
    await w.engine.idle();
    w.waitUntil('2026-10-30T06:00:00.000Z', 'telegram:2');
    w.engine.tick();
    expect(w.texts()).toEqual([expect.stringContaining('自动化「other」')]);
  });
});
