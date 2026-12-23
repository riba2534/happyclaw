/**
 * An automation must not go quiet for days behind one parked run: a run that
 * would wait for a usage-limit reset past the next fire ends as failed, and
 * any other run that makes fires skip for hours is told about once.
 */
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-limit-stall-'));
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

import type { AutomationActor } from '../src/automation-contract.js';
import type { AutomationEngine } from '../src/automation-scheduler.js';

const WS = 'web:limit';
const CHAT = `${WS}#agent:chat`;
const OWNER = 'owner-1';
const ROUTE = 'telegram:1';
const HOUR = 3_600_000;
const owner: AutomationActor = {
  kind: 'owner_turn',
  userId: OWNER,
  isAdmin: true,
  workspaceJid: WS,
  sessionJid: CHAT,
  sourceRouteJid: ROUTE,
};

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

function world(start: string, draft: Record<string, unknown>) {
  const clock = new harness.FakeClock(Date.parse(start));
  /** Sessions waiting for a usage-limit reset, and when they go on. */
  const waits = new Map<string, string>();
  const runtime = harness.createFakeRuntime({
    usageLimitResumeAt: (jid) => waits.get(jid) ?? null,
    // As the runtime resolves it: the chat is bound to CHAT, and a session
    // opened for a run has none.
    resolveDeliveryRoute: ({ sessionJid, preferredRouteJid }) =>
      sessionJid === null || sessionJid === CHAT ? preferredRouteJid : null,
  });
  runtime.sessions.add(CHAT);
  const core = createAutomationCore(runtime.deps, {
    now: clock.now,
    scriptIdleTimeoutMs: () => 5_000,
  });
  const engine = core.scheduler as AutomationEngine;
  const a = core.service.create(owner, {
    workspaceJid: WS,
    ...harness.draft(draft),
  });
  const at = async (iso: string) => {
    clock.set(iso);
    engine.tick();
    await engine.idle();
  };
  const runs = () => store.listAutomationRuns(a.id, 200);
  /** What the runtime does when the run's turn hits the usage limit. */
  const park = (resumeAt: string) => {
    const { run, sessionJid } = runtime.injected.at(-1)!;
    engine.runSink.onRunInputStarted(run.id);
    waits.set(sessionJid, resumeAt);
    return run.id;
  };
  return {
    clock,
    runtime,
    engine,
    service: core.service,
    a,
    at,
    runs,
    park,
    waits,
  };
}

const hourly = { schedule: { kind: 'cron', cronExpr: '5 * * * *' } };
const bound = { sessionMode: 'bound', targetSessionJid: CHAT };

describe('a usage-limit wait that outlasts the next fire', () => {
  test('ends the run with one notice, retries every fire and recovers after the reset', async () => {
    // A weekly limit: hit at 08:05, reset about four days later.
    const w = world('2026-12-14T23:30:00.000Z', { ...hourly, ...bound });
    const resumeAt = '2026-12-18T20:01:02.849Z';
    let slot = Date.parse('2026-12-15T00:05:00.000Z');
    let fires = 0;
    for (; slot < Date.parse(resumeAt); slot += HOUR) {
      await w.at(new Date(slot).toISOString());
      expect(w.runtime.injected).toHaveLength(++fires);
      const runId = w.park(resumeAt);
      await w.at(new Date(slot + 60_000).toISOString());
      // The last wait ends before the next fire: that run is worth keeping.
      if (slot + HOUR > Date.parse(resumeAt)) break;
      expect(store.getAutomationRun(runId)).toMatchObject({
        status: 'failed',
        error:
          '模型额度已用尽，预计 12月19日 04:01 恢复。本次不再等待，之后每次到点会重试',
      });
    }
    expect(fires).toBe(92);
    expect(w.runs().filter((run) => run.status === 'skipped')).toEqual([]);
    expect(w.runtime.notices).toHaveLength(1);
    expect(w.runtime.notices[0].routeJid).toBe(ROUTE);
    expect(w.runtime.notices[0].text).toContain('模型额度已用尽');

    const { run } = w.runtime.injected.at(-1)!;
    expect(store.getAutomationRun(run.id)?.status).toBe('running');
    w.waits.clear();
    w.engine.runSink.onRunInputSettled(run.id, {
      status: 'success',
      resultText: null,
    });
    await vi.waitFor(() => expect(w.runtime.notices).toHaveLength(2));
    expect(w.runtime.notices[1].text).toContain('已恢复正常');
  });

  test('withdraws the input of the run it ends, and only that', async () => {
    const w = world('2026-12-14T23:30:00.000Z', hourly);
    await w.at('2026-12-15T00:05:00.000Z');
    const { sessionJid, inputMessageId } = w.runtime.injected[0];
    const runId = w.park('2026-12-18T20:01:00.000Z');
    await w.at('2026-12-15T00:06:00.000Z');
    expect(store.getAutomationRun(runId)?.status).toBe('failed');
    expect(w.runtime.cancelled).toEqual([{ sessionJid, inputMessageId }]);
    await w.at('2026-12-15T00:07:00.000Z');
    expect(w.runtime.cancelled).toHaveLength(1);
  });

  test('covers a run still queued behind another input that waits', async () => {
    const w = world('2026-12-14T23:30:00.000Z', { ...hourly, ...bound });
    // A message of the owner's hit the limit; the run's input joins its wait.
    w.waits.set(CHAT, '2026-12-18T20:01:00.000Z');
    await w.at('2026-12-15T00:05:00.000Z');
    const { run } = w.runtime.injected[0];
    expect(store.getAutomationRun(run.id)?.status).toBe('queued');
    await w.at('2026-12-15T00:06:00.000Z');
    expect(store.getAutomationRun(run.id)?.status).toBe('failed');
  });

  test('covers a manual run of an interval automation, which fires meanwhile', async () => {
    const w = world('2026-12-14T23:30:00.000Z', {
      schedule: { kind: 'interval', intervalMs: HOUR },
    });
    await w.service.runNow(owner, w.a.id);
    await w.engine.idle();
    const runId = w.park('2026-12-18T20:01:00.000Z');
    await w.at('2026-12-14T23:31:00.000Z');
    expect(store.getAutomationRun(runId)?.status).toBe('failed');
  });

  test('a fire due in the same pass moves to the next slot', async () => {
    const w = world('2026-12-14T23:30:00.000Z', hourly);
    await w.at('2026-12-15T00:05:00.000Z');
    const runId = w.park('2026-12-18T20:01:00.000Z');
    await w.at('2026-12-15T01:05:00.000Z');
    expect(store.getAutomationRun(runId)?.status).toBe('failed');
    expect(w.runs()).toHaveLength(1);
    await w.at('2026-12-15T02:05:00.000Z');
    expect(w.runtime.injected).toHaveLength(2);
  });
});

describe('waits that stay', () => {
  test('one that ends before the next fire', async () => {
    const w = world('2026-12-14T23:30:00.000Z', hourly);
    await w.at('2026-12-15T00:05:00.000Z');
    const resumeAt = '2026-12-15T00:41:00.000Z';
    const runId = w.park(resumeAt);
    await w.at('2026-12-15T00:06:00.000Z');
    expect(store.getAutomationRun(runId)?.status).toBe('running');
    expect(w.runtime.cancelled).toEqual([]);
    expect(w.engine.runSink.endsBeforeUsageLimitReset(runId, resumeAt)).toBe(
      false,
    );
  });

  test('interval and once runs: no fire is due while they are live', async () => {
    for (const schedule of [
      { kind: 'interval', intervalMs: 15 * 60_000 },
      { kind: 'once', runAt: '2026-12-14T23:45:00.000Z' },
    ]) {
      const w = world('2026-12-14T23:30:00.000Z', { schedule });
      await w.at('2026-12-14T23:45:00.000Z');
      const runId = w.park('2026-12-18T20:01:00.000Z');
      await w.at('2026-12-15T06:00:00.000Z');
      expect(store.getAutomationRun(runId)?.status).toBe('running');
      expect(w.runtime.notices).toEqual([]);
    }
  });

  test('one that is over: the turn is running', async () => {
    const w = world('2026-12-14T23:30:00.000Z', hourly);
    await w.at('2026-12-15T00:05:00.000Z');
    const runId = w.park('2026-12-18T20:01:00.000Z');
    w.waits.clear();
    await w.at('2026-12-15T00:06:00.000Z');
    expect(store.getAutomationRun(runId)?.status).toBe('running');
  });
});

describe('any other run that makes fires skip', () => {
  test.each([
    ['in a session of its own', {}],
    ['in the session of the chat', bound],
  ])(
    '%s is told about once after two hours, and never ended',
    async (_label, mode) => {
      const w = world('2026-12-14T23:30:00.000Z', { ...hourly, ...mode });
      await w.at('2026-12-15T00:05:00.000Z');
      const { run } = w.runtime.injected[0];
      w.engine.runSink.onRunInputStarted(run.id);
      await w.at('2026-12-15T01:05:00.000Z');
      expect(w.runtime.notices).toEqual([]);
      for (const hour of ['02', '03', '04'])
        await w.at(`2026-12-15T${hour}:05:00.001Z`);
      expect(w.runtime.notices).toEqual([
        {
          routeJid: ROUTE,
          text: '自动化「日报」从 12月15日 08:05 开始的那次运行还没结束，已跳过 2 次。请到会话里查看，或停止那次运行',
        },
      ]);
      expect(store.getAutomationRun(run.id)?.status).toBe('running');
      expect(scheduler.STALLED_RUN_NOTICE_MS).toBe(2 * HOUR);
    },
  );
});
