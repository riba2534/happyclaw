/**
 * "Send now" (`action: 'steer'`) on a queued input of a session that has no
 * query in flight, from the real route through the production
 * promote/dispatch/release functions of index.ts, against the real SQLite
 * queue and a real GroupQueue (Container mode, one container slot).
 *
 * The cold reader stands in for processAgentConversation's first read: the
 * bounded backlog after the session cursor, formatted by index.ts
 * formatMessages, which is the turn the runner is started with.
 */
import crypto from 'node:crypto';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const paths = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/config.js', async (importOriginal) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  paths.root = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-no-run-'));
  for (const dir of ['db', 'groups']) {
    fs.mkdirSync(path.join(paths.root, dir), { recursive: true });
  }
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    DATA_DIR: paths.root,
    STORE_DIR: path.join(paths.root, 'db'),
    GROUPS_DIR: path.join(paths.root, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'owner',
      username: 'owner',
      display_name: 'Owner',
      role: 'member',
      permissions: [],
    });
    return next();
  },
}));
const slots = vi.hoisted(() => ({ containers: 1 }));
vi.mock('../src/runtime-config.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, any>>();
  return {
    ...real,
    getSystemSettings: () => ({
      ...real.getSystemSettings(),
      maxConcurrentContainers: slots.containers,
    }),
  };
});

const fs = await import('node:fs');
const db = await import('../src/db.js');
const store = await import('../src/runtime-state-store.js');
const wait = await import('../src/usage-limit-wait.js');
const web = await import('../src/web.js');
const { GroupQueue } = await import('../src/group-queue.js');
const prompt = await import('../src/message-prompt.js');
const { withAutomationRunContext } =
  await import('../src/automation-run-ledger.js');
const { teamInputFrameOf } = await import('../src/team-gate.js');
const policy = await import('../src/follow-up-policy.js');

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(paths.root, { recursive: true, force: true });
});

const WORKSPACE = 'web:steer-no-run';
const FOLDER = 'steer-no-run';
const EMPTY_CURSOR = { timestamp: '', id: '', sequence: 0 };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await tick();
};

let queue: InstanceType<typeof GroupQueue>;
let lane: string;
let session: string;
let minute = 0;
/** Runners the test holds open; released after each test. */
let openRunners: Array<() => void> = [];
/** What each cold start read as its first turn, in prompt order. */
let coldReads: string[][];
/** Batches an idle warm runner was handed over IPC, in prompt order. */
let injected: string[][];
let g: Record<string, any>;

function seedSession(): void {
  db.setRegisteredGroup(WORKSPACE, {
    name: 'Steer without a run',
    folder: FOLDER,
    added_at: new Date().toISOString(),
    executionMode: 'container',
    created_by: 'owner',
    is_home: false,
  } as any);
  session = crypto.randomUUID();
  lane = `${WORKSPACE}#agent:${session}`;
  db.createAgent({
    id: session,
    group_folder: FOLDER,
    chat_jid: WORKSPACE,
    name: 'Session',
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    created_by: 'owner',
    created_at: new Date().toISOString(),
    completed_at: null,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
  });
  db.ensureChatExists(lane);
}

/** An input stored in the lane; `queuedUnder` stores it queued behind a run. */
function input(id: string, queuedUnder?: string): void {
  minute += 1;
  db.storeMessageDirect(
    id,
    lane,
    'owner',
    'Owner',
    `message ${id}`,
    new Date(Date.UTC(2026, 11, 10, 8, 0, minute)).toISOString(),
    false,
    queuedUnder
      ? {
          meta: {
            deliveryMode: 'queue',
            deliveryStatus: 'queued',
            deliveryRunId: queuedUnder,
          },
        }
      : undefined,
  );
}

function idsInPrompt(formatted: string): string[] {
  return [...formatted.matchAll(/<message id="([^"]+)"/g)].map(
    (match) => match[1],
  );
}

/** processAgentConversation's first read and the prompt it formats. */
async function coldReader(workspaceJid: string, agentId: string) {
  const { messages } = db.getMessagesSinceBounded(
    `${workspaceJid}#agent:${agentId}`,
    EMPTY_CURSOR,
  );
  coldReads.push(idsInPrompt(g.formatMessages(messages)));
}

function pendingTasks(jid: string): number {
  return (
    queue.getStatus().groups.find((item) => item.jid === jid)?.pendingTasks ?? 0
  );
}

/** A runner of another session holding the only container slot. */
function occupySlot(): () => void {
  let release!: () => void;
  queue.enqueueTask(
    `web:elsewhere#agent:${crypto.randomUUID()}`,
    'elsewhere',
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  openRunners.push(() => release());
  return () => release();
}

/** A registered, idle warm runner serving the lane. */
function warmIdleRunner(): void {
  let release!: () => void;
  queue.enqueueTask(
    lane,
    'warm',
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  queue.registerProcess(lane, { kill: vi.fn() } as never, {
    containerName: 'happyclaw-steer-no-run',
    groupFolder: FOLDER,
    agentId: session,
  });
  queue.markRunnerQueryIdle(lane);
  openRunners.push(() => release());
}

function harness(): Record<string, any> {
  const globals: Record<string, any> = {
    crypto,
    setTimeout,
    clearTimeout,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    queue,
    // Queue store
    prioritizeQueuedFollowUp: db.prioritizeQueuedFollowUp,
    getQueuedFollowUp: db.getQueuedFollowUp,
    getQueuedFollowUpChatJids: db.getQueuedFollowUpChatJids,
    claimNextQueuedFollowUpBatch: db.claimNextQueuedFollowUpBatch,
    releaseQueuedFollowUpBatch: db.releaseQueuedFollowUpBatch,
    restorePromotingFollowUpBatch: db.restorePromotingFollowUpBatch,
    resolveMessageCursorSequence: db.resolveMessageCursorSequence,
    endUsageLimitWait: wait.endUsageLimitWait,
    // Prompt
    formatPromptMessages: prompt.formatMessages,
    withAutomationRunContext,
    teamInputFrameOf,
    inQueueOrder: policy.inQueueOrder,
    // Not under test: audience, automation and indicator bookkeeping
    withdrawQueuedInputsOutsideAudience: () => {},
    withdrawQueuedInputsOfEndedRuns: () => {},
    broadcastFollowUpUpdate: () => {},
    broadcastFollowUpBatchUpdate: () => {},
    createIpcDeliveryTarget: () => undefined,
    selectBatchProcessingIndicatorOwners: () => [],
    getChannelType: () => null,
    clearTrackedProcessingIndicators: async () => {},
    beginBatchAckReactions: async () => {},
    clearUntrackedBatchAckReactions: async () => {},
    completeOutOfBandCursors: () => {},
    interruptAndRunFollowUp: vi.fn(),
    resolveFollowUpRuntime: (chatJid: string) => ({
      baseChatJid: chatJid.split('#agent:')[0],
      agentId: chatJid.split('#agent:')[1],
    }),
    processAgentConversation: coldReader,
    prepareFollowUp: async (items: unknown[]) => ({
      messages: items,
      replies: [],
    }),
    // The IPC hand-off of a prepared batch to the idle warm runner.
    injectPreparedFollowUp: (
      items: Array<{ chat_jid: string; id: string }>,
      prepared: { messages: Parameters<typeof prompt.formatMessages>[0] },
      runId: string,
    ) => {
      injected.push(idsInPrompt(globals.formatMessages(prepared.messages)));
      db.releaseQueuedFollowUpBatch(items, runId);
      return 'sent';
    },
  };
  const runtime = createRuntimeSourceHarness(globals);
  for (const name of [
    'formatMessages',
    'promoteFollowUp',
    'dispatchQueuedFollowUpFamily',
    'dispatchNextQueuedFollowUp',
    'releaseQueuedFollowUpsToColdReader',
    'enqueueReleasedFollowUp',
  ]) {
    runtime.install(name);
  }
  return globals;
}

function app() {
  return web.createAppForTest({
    queue,
    getRegisteredGroups: () => ({}),
    setLastAgentTimestamp: () => {},
    promoteFollowUp: (...args: [string, string, string | null]) =>
      g.promoteFollowUp(...args),
  } as unknown as Parameters<typeof web.createAppForTest>[0]);
}

async function sendNow(messageId: string, body: Record<string, unknown> = {}) {
  const res = await app().request(
    `/api/follow-ups/${encodeURIComponent(messageId)}/action`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatJid: lane, action: 'steer', ...body }),
    },
  );
  return { status: res.status, body: (await res.json()) as any };
}

function status(messageId: string): string | null | undefined {
  return db
    .getMessagesSince(lane, EMPTY_CURSOR)
    .concat(db.listQueuedFollowUps(lane) as never[])
    .find((message) => message.id === messageId)?.delivery_status;
}

beforeEach(() => {
  slots.containers = 1;
  queue = new GroupQueue();
  queue.setHostModeChecker(() => false);
  openRunners = [];
  coldReads = [];
  injected = [];
  seedSession();
  g = harness();
});

afterEach(async () => {
  for (const release of openRunners) release();
  await settle();
});

describe('send now while the session has no query in flight', () => {
  test('an idle warm runner takes the queue at once, the input first, once', async () => {
    warmIdleRunner();
    input('q1', 'run-ended');
    input('q2', 'run-ended');

    const res = await sendNow('q2');
    await settle();

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, state: 'queued' });
    expect(injected).toEqual([['q2', 'q1']]);
    expect(coldReads).toEqual([]);
    expect(pendingTasks(lane)).toBe(0);
    expect(db.listQueuedFollowUps(lane)).toEqual([]);
  });

  test('a cold start still waiting for a container slot reads it in its first turn', async () => {
    const freeSlot = occupySlot();
    // The runner serving run-ended is gone; its retry waits for the slot.
    input('n1');
    input('q1', 'run-ended');
    queue.enqueueTask(lane, 'agent-retry', () =>
      coldReader(WORKSPACE, session),
    );
    expect(pendingTasks(lane)).toBe(1);

    const res = await sendNow('q1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, state: 'queued' });
    // The waiting cold start reads it; no second start is scheduled.
    expect(pendingTasks(lane)).toBe(1);
    expect(coldReads).toEqual([]);

    freeSlot();
    await settle();

    expect(coldReads).toEqual([['n1', 'q1']]);
    expect(injected).toEqual([]);
    expect(pendingTasks(lane)).toBe(0);
    expect(db.listQueuedFollowUps(lane)).toEqual([]);
  });

  test('with no runner and nothing scheduled, it starts the cold run that reads it', async () => {
    input('q1', 'run-ended');
    input('q2', 'run-ended');

    const res = await sendNow('q2');
    await settle();

    expect(res.status).toBe(200);
    expect(coldReads).toEqual([['q2', 'q1']]);
    expect(injected).toEqual([]);
    expect(pendingTasks(lane)).toBe(0);
    expect(db.listQueuedFollowUps(lane)).toEqual([]);

    // Already handed over: a second click changes nothing.
    const again = await sendNow('q2');
    await settle();
    expect(again.status).toBe(409);
    expect(coldReads).toHaveLength(1);
  });

  test('ending a usage-limit wait keeps the input first in the cold turn', async () => {
    input('m1');
    input('m2', 'usage-limit:m1');
    input('m3', 'usage-limit:m1');
    db.setMessageFollowUp(lane, 'm1', {
      mode: 'queue',
      status: 'queued',
      runId: 'usage-limit:m1',
    });
    store.reserveUsageLimitWait({
      scopeKey: lane,
      inputKey: 'm1',
      resetAt: '2026-12-10T09:00:00.000Z',
      resumeAt: '2026-12-10T09:01:10.000Z',
      maxWaits: 3,
    });

    const res = await sendNow('m3');
    await settle();

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      message: '已结束等待，正在重新发送。',
    });
    expect(store.getUsageLimitWait(lane)).toMatchObject({ state: 'resumed' });
    expect(coldReads).toEqual([['m3', 'm1', 'm2']]);
    expect(pendingTasks(lane)).toBe(0);
  });

  test('ending a wait while a cold start waits for a slot starts nothing more', async () => {
    const freeSlot = occupySlot();
    input('m1', 'usage-limit:m1');
    input('m2', 'usage-limit:m1');
    store.reserveUsageLimitWait({
      scopeKey: lane,
      inputKey: 'm1',
      resetAt: '2026-12-10T09:00:00.000Z',
      resumeAt: '2026-12-10T09:01:10.000Z',
      maxWaits: 3,
    });
    queue.enqueueTask(lane, 'agent-conv', () => coldReader(WORKSPACE, session));

    const res = await sendNow('m2');
    expect(res.status).toBe(200);
    expect(pendingTasks(lane)).toBe(1);

    freeSlot();
    await settle();
    expect(coldReads).toEqual([['m2', 'm1']]);
    expect(pendingTasks(lane)).toBe(0);
  });

  test('a cancelled or already claimed input is refused and nothing runs', async () => {
    input('cancelled', 'run-ended');
    input('claimed', 'run-ended');
    db.cancelQueuedFollowUp(lane, 'cancelled');
    expect(db.claimNextQueuedFollowUpBatch(lane, 'run-next')).toHaveLength(1);

    for (const id of ['cancelled', 'claimed']) {
      const res = await sendNow(id);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('这条排队消息已被处理或取消。');
    }
    await settle();
    expect(status('claimed')).toBe('promoting');
    expect(coldReads).toEqual([]);
    expect(injected).toEqual([]);
    expect(pendingTasks(lane)).toBe(0);
  });
});

describe('the order a cold turn presents a batch in', () => {
  const row = (
    id: string,
    sequence: number,
    release?: { runId: string; priority: number },
  ) =>
    ({
      id,
      ingest_sequence: sequence,
      delivery_status: release ? 'released' : null,
      delivery_run_id: release?.runId ?? null,
      delivery_priority: release?.priority ?? 0,
    }) as Parameters<typeof policy.inQueueOrder>[0][number];

  test('each release keeps its queue order in its own places', () => {
    const batch = [
      row('fresh-1', 1),
      row('a-1', 2, { runId: 'recovery:a', priority: 0 }),
      row('b-1', 3, { runId: 'recovery:b', priority: 1 }),
      row('a-2', 4, { runId: 'recovery:a', priority: -1 }),
      row('fresh-2', 5),
      row('b-2', 6, { runId: 'recovery:b', priority: 0 }),
    ];
    expect(policy.inQueueOrder(batch).map((message) => message.id)).toEqual([
      'fresh-1',
      'a-2',
      'b-2',
      'a-1',
      'fresh-2',
      'b-1',
    ]);
    // Arrival order stays the order the cursor commits in.
    expect(batch.map((message) => message.id)).toEqual([
      'fresh-1',
      'a-1',
      'b-1',
      'a-2',
      'fresh-2',
      'b-2',
    ]);
  });
});
