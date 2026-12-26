/**
 * The daily retention pass: old turn traces go while their messages stay,
 * and sessions made for one job lose their runtime directories once they are
 * over, yet still open and still run.
 */
import fs from 'node:fs';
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

import type { Automation } from '../src/automation.js';
import type { SubAgent } from '../src/types.js';

const dirs = vi.hoisted(() => ({ data: '' }));
vi.mock('../src/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/config.js')>();
  const fsm = await import('node:fs');
  const osm = await import('node:os');
  const pathm = await import('node:path');
  dirs.data = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'happyclaw-retention-'));
  return {
    ...real,
    DATA_DIR: dirs.data,
    STORE_DIR: pathm.join(dirs.data, 'db'),
    GROUPS_DIR: pathm.join(dirs.data, 'groups'),
  };
});
const info = vi.hoisted(() => vi.fn());
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() },
}));
const settings = vi.hoisted(() => ({
  turnTraceRetentionDays: 90,
  endedSessionRetentionDays: 30,
}));
vi.mock('../src/runtime-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/runtime-config.js')>()),
  getSystemSettings: () => settings,
}));

const db = await import('../src/db.js');
const automations = await import('../src/automation-store.js');
const workItems = await import('../src/work-item-store.js');
const runtimeState = await import('../src/runtime-state-store.js');
const { buildRecentConversationHistoryContext } =
  await import('../src/conversation-history.js');
const { runStorageRetention } = await import('../src/storage-retention.js');
const { presentTurnTrace } = await import('../src/turn-trace.js');

const WS = 'web:retention';
const FOLDER = 'retention';
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const laneOf = (id: string) => `${WS}#agent:${id}`;

const busy = new Set<string>();
const unread = new Set<string>();
const retain = (shouldStop = () => false) =>
  runStorageRetention({
    shouldStop,
    hasRunnerOrQueuedWork: (lane) => busy.has(lane),
    hasUnprocessedInput: (lane) => unread.has(lane),
  });

beforeAll(() => {
  fs.mkdirSync(path.join(dirs.data, 'db'), { recursive: true });
  db.initDatabase();
});

beforeEach(() => {
  settings.turnTraceRetentionDays = 90;
  settings.endedSessionRetentionDays = 30;
  busy.clear();
  unread.clear();
  info.mockClear();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(dirs.data, { recursive: true, force: true });
});

describe('turn traces', () => {
  function turn(id: string, days: number, steps: object[] = []): void {
    const jid = laneOf('traces');
    db.ensureChatExists(jid);
    db.storeMessageDirect(id, jid, 'a', 'A', id, daysAgo(days), true, {
      meta: { turnId: id },
    });
    db.upsertTurnTrace({
      chatJid: jid,
      turnId: id,
      thinking: 'why',
      thinkingDurationMs: 1200,
      traceJson: JSON.stringify([
        { id: 't', kind: 'tool', title: '工具 Bash' },
      ]),
      stepsJson: JSON.stringify(steps),
      stepsDropped: 2,
      createdAt: daysAgo(days),
    });
  }
  // Keys in the order the reader writes them, as in a stored row.
  const step = (
    id: string,
    { kind, ...rest }: { kind: string; [key: string]: unknown },
  ) => ({
    id,
    kind,
    at: 1000,
    status: 'done',
    endedAt: 2000,
    ...rest,
  });
  const progress = (id: string, text: string) =>
    step(id, { kind: 'text', commentary: true, progress: true, text });
  /** A stopped proactive Web turn: no message holds what the Agent said. */
  const WORK = [
    step('think', { kind: 'thinking', title: '计划', text: '想一想' }),
    progress('p1', '先跑测试'),
    step('bash', { kind: 'tool', toolName: 'Bash', summary: 'npm test' }),
    progress('p2', '快好了'),
  ];
  const stepsOf = (id: string) =>
    JSON.parse(db.getTurnTrace(laneOf('traces'), id)!.steps_json);
  const traced = (...ids: string[]) => [
    ...db.listTurnIdsWithTrace(laneOf('traces'), ids),
  ];

  test('expired ones go in batches, their messages stay', async () => {
    const old = Array.from({ length: 450 }, (_, i) => `old-${i}`);
    for (const id of old) turn(id, 91);
    turn('recent', 89);
    await retain();
    expect(traced(...old, 'recent')).toEqual(['recent']);
    expect(db.getTurnTrace(laneOf('traces'), 'old-0')).toBeUndefined();
    expect(db.getMessage(laneOf('traces'), 'old-0')).toBeTruthy();
  });

  test('what the Agent told the user during the turn is kept', async () => {
    const said = Array.from({ length: 450 }, (_, i) => `said-${i}`);
    for (const id of said) turn(id, 100, WORK);
    // Behind them, so the walk has to get past the ones it keeps.
    turn('silent', 95, [WORK[0], WORK[2]]);
    turn('said-recently', 89, WORK);
    turn('only-said', 95, [WORK[1]]);
    await retain();

    expect(traced(...said, 'silent')).toHaveLength(450);
    expect(db.getTurnTrace(laneOf('traces'), 'silent')).toBeUndefined();
    expect(stepsOf('said-recently')).toHaveLength(4);
    expect(db.getTurnTrace(laneOf('traces'), 'only-said')).toMatchObject({
      thinking: '',
      trace_json: '[]',
      steps_json: JSON.stringify([WORK[1]]),
    });
    const kept = db.getTurnTrace(laneOf('traces'), 'said-449')!;
    expect(kept).toMatchObject({
      thinking: '',
      thinking_duration_ms: null,
      trace_json: '[]',
      steps_dropped: 0,
    });
    expect(JSON.parse(kept.steps_json)).toEqual([WORK[1], WORK[3]]);
    // Read back the same at every level, the one that shows only progress too.
    for (const exposure of [
      { includeThinking: true, proactive: true },
      { includeThinking: false, proactive: true },
      { includeThinking: false, proactive: true, progressOnly: true },
    ]) {
      expect(presentTurnTrace(kept, exposure)).toMatchObject({
        thinking: '',
        thinking_duration_ms: null,
        trace: [],
        steps: [{ text: '先跑测试' }, { text: '快好了' }],
        steps_dropped: 0,
      });
    }
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ deleted: 1, trimmed: 451 }),
      expect.any(String),
    );

    // The next days find nothing to do in them.
    info.mockClear();
    await retain();
    expect(info).not.toHaveBeenCalled();
    expect(db.getTurnTrace(laneOf('traces'), 'said-449')).toEqual(kept);
  });

  test('0 days keeps them, and a shutdown stops the pass', async () => {
    turn('ancient', 4000);
    settings.turnTraceRetentionDays = 0;
    await retain();
    settings.turnTraceRetentionDays = 90;
    await retain(() => true);
    expect(traced('ancient')).toEqual(['ancient']);
  });
});

describe('directories of ended sessions', () => {
  const sessionDir = (id: string) =>
    path.join(dirs.data, 'sessions', FOLDER, 'agents', id);
  const ipcDir = (id: string) =>
    path.join(dirs.data, 'ipc', FOLDER, 'agents', id);
  const reclaimed = (id: string) =>
    !fs.existsSync(sessionDir(id)) && !fs.existsSync(ipcDir(id));

  function session(id: string, over: Partial<SubAgent> = {}): string {
    db.createAgent({
      id,
      group_folder: FOLDER,
      chat_jid: WS,
      name: id,
      prompt: '',
      status: 'completed',
      kind: 'conversation',
      created_by: 'owner',
      created_at: daysAgo(60),
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
      source_kind: 'automation',
      last_active_at: daysAgo(31),
      ...over,
    });
    const claude = path.join(sessionDir(id), '.claude', 'projects', 'p');
    fs.mkdirSync(claude, { recursive: true });
    fs.writeFileSync(path.join(claude, 'transcript.jsonl'), '{}');
    fs.mkdirSync(path.join(ipcDir(id), 'input'), { recursive: true });
    fs.writeFileSync(path.join(ipcDir(id), 'available_groups.json'), '{}');
    db.setSession(FOLDER, `sdk-${id}`, id);
    db.ensureChatExists(laneOf(id));
    db.storeMessageDirect(
      `in-${id}`,
      laneOf(id),
      'owner',
      'Owner',
      `question of ${id}`,
      daysAgo(31),
      false,
    );
    return id;
  }

  function workItem(id: string, endedDaysAgo: number | null): void {
    workItems.insertWorkItem({
      id: `item-${id}`,
      workspaceJid: WS,
      workspaceFolder: FOLDER,
      channelJid: 'feishu:oc_g',
      agentId: id,
      title: id,
      sourceMessageId: `om_${id}`,
      sourceRouteJid: 'feishu:oc_g',
      mandate: {
        strength: 'explicit',
        requesterImId: 'ou_a',
        requesterName: 'A',
        ruleId: null,
        settingsVersion: 1,
        readOnly: false,
      } as never,
      now: daysAgo(60),
    });
    if (endedDaysAgo !== null) {
      workItems.updateWorkItem(
        `item-${id}`,
        {
          status: 'ended',
          outcome: 'completed',
          endedAt: daysAgo(endedDaysAgo),
        },
        daysAgo(endedDaysAgo),
      );
    }
  }

  function automation(id: string, targetSessionJid: string | null): void {
    automations.insertAutomation({
      id,
      workspaceJid: WS,
      workspaceFolder: FOLDER,
      createdBy: 'owner',
      name: id,
      prompt: 'p',
      stopWhen: null,
      schedule: { kind: 'manual' },
      endAt: null,
      sessionMode: 'persistent',
      targetSessionJid,
      model: null,
      deliveryRouteJid: null,
      silentWhenIdle: false,
      preRunCheck: null,
      execution: 'agent',
      scriptCommand: null,
      status: 'active',
      statusReason: null,
      nextFireAt: null,
      lastFiredAt: null,
      lastFinishedAt: null,
      revision: 1,
      createdAt: daysAgo(60),
      updatedAt: daysAgo(60),
    } satisfies Automation);
  }

  test('go once the session is over; the session and its records stay', async () => {
    session('run-old');
    session('item-old', { source_kind: 'work_item', status: 'idle' });
    workItem('item-old', 31);
    await retain();

    for (const id of ['run-old', 'item-old']) {
      expect(reclaimed(id), id).toBe(true);
      expect(db.getAgent(id)).toBeTruthy();
      expect(db.getMessage(laneOf(id), `in-${id}`)).toBeTruthy();
      // The next turn starts a new SDK session with this history in front.
      expect(db.getSession(FOLDER, id)).toBeUndefined();
      expect(
        buildRecentConversationHistoryContext(laneOf(id), new Set(), {
          intro: '',
        })?.context,
      ).toContain(`question of ${id}`);
    }
    expect(workItems.getWorkItemByAgent('item-old')?.status).toBe('ended');
    expect(
      fs.readdirSync(path.join(dirs.data, 'sessions', FOLDER, 'agents')),
    ).toEqual([]);
  });

  test('stay for any session that is not over', async () => {
    session('manual', { source_kind: 'manual' });
    session('topic', { source_kind: 'feishu_thread' });
    session('not-archived', { status: 'idle' });
    session('recent', { last_active_at: daysAgo(29) });
    session('has-runner');
    busy.add(laneOf('has-runner'));
    session('has-unread');
    unread.add(laneOf('has-unread'));
    session('has-queued');
    db.storeMessageDirect(
      'queued',
      laneOf('has-queued'),
      'owner',
      'Owner',
      'later',
      daysAgo(31),
      false,
      { meta: { deliveryMode: 'queue', deliveryStatus: 'queued' } },
    );
    session('rate-limited');
    runtimeState.reserveUsageLimitWait({
      scopeKey: laneOf('rate-limited'),
      inputKey: 'in-rate-limited',
      resetAt: daysAgo(-1),
      resumeAt: daysAgo(-1),
      maxWaits: 3,
    });
    session('bound');
    automation('auto-bound', laneOf('bound'));
    session('live-run');
    automation('auto-live', null);
    automations.insertAutomationRun({
      id: 'run-1',
      automationId: 'auto-live',
      trigger: 'manual',
      status: 'queued',
      sessionJid: laneOf('live-run'),
      inputMessageId: null,
      scheduledFor: daysAgo(31),
      firedAt: null,
      finishedAt: null,
      resultText: null,
      error: null,
      preCheck: null,
      silenced: false,
      readAt: null,
      createdAt: daysAgo(31),
    });
    session('item-open', { source_kind: 'work_item' });
    workItem('item-open', null);
    session('item-just-ended', { source_kind: 'work_item' });
    workItem('item-just-ended', 1);
    session('item-running', { source_kind: 'work_item', status: 'running' });
    workItem('item-running', 31);

    await retain();
    const kept = fs
      .readdirSync(path.join(dirs.data, 'sessions', FOLDER, 'agents'))
      .sort();
    expect(kept).toEqual(
      [
        'manual',
        'topic',
        'not-archived',
        'recent',
        'has-runner',
        'has-unread',
        'has-queued',
        'rate-limited',
        'bound',
        'live-run',
        'item-open',
        'item-just-ended',
        'item-running',
      ].sort(),
    );
    for (const id of kept) {
      expect(db.getSession(FOLDER, id), id).toBe(`sdk-${id}`);
    }
  });

  test('0 days keeps them', async () => {
    session('forever');
    settings.endedSessionRetentionDays = 0;
    await retain();
    expect(reclaimed('forever')).toBe(false);
  });

  test('a removal cut off by a crash is finished', async () => {
    session('crashed');
    fs.renameSync(sessionDir('crashed'), `${sessionDir('crashed')}.reclaiming`);
    await retain();
    expect(fs.existsSync(`${sessionDir('crashed')}.reclaiming`)).toBe(false);
  });

  test('a link never leads the removal out of data/sessions', async () => {
    const outside = path.join(dirs.data, 'outside');
    fs.mkdirSync(path.join(outside, 'agents', 'via-folder'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(outside, 'target'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'target', 'keep.txt'), 'x');

    session('via-link');
    fs.rmSync(sessionDir('via-link'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'target'), sessionDir('via-link'));
    session('via-folder', { group_folder: 'linked' });
    fs.symlinkSync(outside, path.join(dirs.data, 'sessions', 'linked'));

    await retain();
    expect(fs.existsSync(path.join(outside, 'target', 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(outside, 'agents', 'via-folder'))).toBe(
      true,
    );
    expect(fs.lstatSync(sessionDir('via-link')).isSymbolicLink()).toBe(true);
  });
});
