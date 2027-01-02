/**
 * A message that steers a running automation turn ends that run at once.
 *
 * The runner acknowledges a clean steer with one `status: interrupted` stream
 * event and then waits, warm, for the next input: no terminal output follows.
 * Without an end at that event the run stays `running` until the runner exits,
 * and every fire until then is skipped as 「上一次运行还没结束」.
 *
 * The production steer entry points and handleAgentOutput run from source
 * (see helpers/runtime-source.ts) against the real SQLite store and the real
 * automation scheduler; only the runner queue and the channels are fake.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-steer-'));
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
const ledger = await import('../src/automation-run-ledger.js');
const { deriveAutomationActor } = await import('../src/automation-runtime.js');
const { createAutomationCore } = await import('../src/automation-service.js');
const { GroupQueue } = await import('../src/group-queue.js');
const { getChannelType } = await import('../src/im-channel.js');
const memory = await import('../src/memory-service.js');
const automations = await import('./automation-harness.js');

import { signWorkspaceMemoryMutation } from '../container/agent-runner/src/workspace-memory-auth.js';
import {
  AgentBuilderTurnRegistry,
  agentBuilderTurnScope,
} from '../src/agent-builder-turn-auth.js';
import { AutomationError } from '../src/automation-contract.js';
import type { AutomationActor } from '../src/automation-contract.js';
import type { AutomationEngine } from '../src/automation-scheduler.js';
import { isDirectChannelRoute } from '../src/channel-conversation-kind.js';
import { resolveContainerOutputInputTurnId } from '../src/channel-output-correlation.js';
import { resolveFollowUpMode } from '../src/follow-up-policy.js';
import type { IpcDeliveryReceipt } from '../src/group-queue.js';
import { InputUsageProjection } from '../src/input-usage-projection.js';
import { ProactiveCommentaryRelay } from '../src/process-commentary.js';
import { decideAssistantPrimaryProjection } from '../src/reply-delivery.js';
import {
  buildSteeredReply,
  buildStoppedReply,
} from '../src/reply-finalization.js';
import { skillMutationTurnRejection } from '../src/skill-ipc-authorization.js';
import { SteeringTransitionRegistry } from '../src/steering-transition.js';
import * as memoryCapability from '../src/workspace-memory-capability.js';
import * as memoryIpc from '../src/workspace-memory-ipc.js';
import * as interactionRuntime from '../src/workspace-interaction-runtime.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const WS = 'web:steer';
const SESSION_ID = 'chat';
const LANE = `${WS}#agent:${SESSION_ID}`;
const OWNER = 'owner-1';
const QUERY = 'query-of-the-run';
const MINUTE = 60_000;
const STEERED = { status: 'interrupted', error: '运行被插话中断' };
const owner: AutomationActor = {
  kind: 'owner_turn',
  userId: OWNER,
  isAdmin: true,
  workspaceJid: WS,
  sessionJid: LANE,
  sourceRouteJid: 'telegram:1',
};

beforeAll(() => {
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
  automations.seedWorkspace(db, { jid: WS, owner: OWNER, host: true });
});

afterAll(() => {
  ledger.setAutomationRuntimeService(null);
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  store.deleteAutomations(store.listAutomations({}).map((a) => a.id));
  for (const item of db.listQueuedFollowUps(LANE)) {
    db.cancelQueuedFollowUp(LANE, item.id, new Date().toISOString());
  }
});

interface WorldOptions {
  interactionMode?: 'assistant' | 'proactive';
  /** `automation`: a session the automation opened for its runs. */
  sessionSourceKind?: 'automation' | 'manual';
  /** The run's input was piped to a warm runner: its turn is the delivery. */
  warm?: boolean;
  /** Counts from the end of the last run, not from the clock. */
  interval?: boolean;
}

/** A 15-minute automation bound to the session, and the session's lane. */
async function world(options: WorldOptions = {}) {
  const {
    interactionMode = 'assistant',
    sessionSourceKind = 'manual',
    warm = false,
    interval = false,
  } = options;
  const clock = new automations.FakeClock(
    Date.parse('2026-12-22T19:32:00.000Z'),
  );
  const runtime = automations.createFakeRuntime();
  runtime.sessions.add(LANE);
  const core = createAutomationCore(runtime.deps, {
    now: clock.now,
    scriptIdleTimeoutMs: () => 5_000,
  });
  const engine = core.scheduler as AutomationEngine;
  ledger.setAutomationRuntimeService({
    runSink: engine.runSink,
  } as unknown as Parameters<typeof ledger.setAutomationRuntimeService>[0]);
  const automation = core.service.create(owner, {
    workspaceJid: WS,
    ...automations.draft({
      schedule: interval
        ? { kind: 'interval', intervalMs: 15 * MINUTE }
        : { kind: 'cron', cronExpr: '*/15 * * * *' },
      sessionMode: 'bound',
      targetSessionJid: LANE,
    }),
  });
  /** Let `minutes` pass and the scheduler look at what is due. */
  const pass = async (minutes: number) => {
    clock.advance(minutes * MINUTE);
    engine.tick();
    await engine.idle();
  };
  const runs = () =>
    store
      .listAutomationRuns(automation.id, 50)
      .sort((a, b) => a.firedAt!.localeCompare(b.firedAt!));

  // The fire, and the turn that takes its input.
  await pass(15);
  const { run, inputMessageId } = runtime.injected.at(-1)!;
  const coldInput = warm ? 'an-earlier-input' : inputMessageId;
  const turnId = warm ? `delivery-${crypto.randomUUID()}` : inputMessageId;

  const steeringTransitions = new SteeringTransitionRegistry();
  const queue = {
    closeStdin: vi.fn(),
    markRunnerActivity: vi.fn(),
    markRunnerQueryIdle: vi.fn(),
    markRunnerBackgroundHold: vi.fn(),
    markRunnerServingQuery: vi.fn(),
    activeQueryId: QUERY as string | null,
    getActiveQueryId: () => queue.activeQueryId,
    interruptQuery: vi.fn(() => true),
    activeQueryExclusivelyCoversMessage: () => false,
  };
  const chat = {
    storeMessageDirect: vi.fn(() => 'stored'),
    broadcastNewMessage: vi.fn(),
    sendImWithRetry: vi.fn(async () => true),
  };
  const globals: Record<string, unknown> = {
    ...interactionRuntime,
    crypto,
    buildSteeredReply,
    buildStoppedReply,
    resolveContainerOutputInputTurnId,
    resolveFollowUpMode,
    getChannelType,
    chatJid: WS,
    virtualChatJid: LANE,
    virtualJid: LANE,
    agentId: SESSION_ID,
    agent: { kind: 'conversation', source_kind: sessionSourceKind },
    effectiveGroup: { folder: 'steer' },
    ASSISTANT_NAME: 'Assistant',
    lastProcessed: { id: coldInput, timestamp: 't' },
    missedMessages: [],
    interactionMode,
    currentAgentSessionId: 'sdk-session',
    activeAgentInputTurnId: turnId,
    agentBuilderScope: 'scope',
    activeAgentBuilderTurns: new AgentBuilderTurnRegistry(),
    promoteNextDeliveredBatch: vi.fn(),
    healthyAgentCompletedInputTurns: new Set<string>(),
    cursorCommittedInputTurns: new Set<string>(),
    agentChannelTurnRuntimes: new Map(),
    agentStreamingSessionsByInput: new Map(),
    agentInputUsageProjection: new InputUsageProjection(coldInput),
    agentRecallSuppression: false,
    agentRecalledInputIds: new Set<string>(),
    proactiveAgentTailNoticesDelivered: new Set<string>(),
    agentStreamInterrupted: false,
    agentStreamSteered: false,
    agentInterruptFinalized: false,
    agentInterruptedInputId: null,
    agentStreamingSession: undefined,
    agentStreamingAccText: '',
    heldAgentParts: [],
    heldAgentBaseText: () => '',
    TRUNCATION_EXHAUSTED_STATUS: '__truncation_exhausted__',
    queue,
    ...chat,
    steeringTransitions,
    advanceCursors: vi.fn(),
    flushAcknowledgedIpcForJid: vi.fn(),
    clearStreamingSnapshot: vi.fn(),
    clearAgentProcessingIndicatorForInput: vi.fn(async () => {}),
    clearTrackedProcessingIndicators: vi.fn(async () => {}),
    activateAgentProjectionForInput: vi.fn(async () => {}),
    keepProactiveProgress: vi.fn(),
    ensureChatExists: vi.fn(),
    updateLatestMessageTokenUsage: vi.fn(),
    broadcastStreamEvent: vi.fn(),
    broadcastContextUsage: vi.fn(async () => {}),
    broadcastFollowUpUpdate: vi.fn(),
    dispatchQueuedFollowUpFamily: vi.fn(),
    feedStreamEventToCard: vi.fn(),
    projectSdkStreamEventForWeb: () => null,
    resolveProcessVisibility: () => 'full',
    buildWebTraceUrl: () => null,
    commentaryRelay: new ProactiveCommentaryRelay(),
    broadcastMessageTrace: vi.fn(),
    turnTraces: { observe: vi.fn(), persist: vi.fn(() => false) },
    agentTurnOutputCoordinators: new Map(),
    bindAgentTurnOutputCoordinator: () => ({
      reduceStreamEvent: () => ({ visibleAnswerChanged: false }),
    }),
    getUncertainChannelOutboxForTurn: () => undefined,
    getFailedChannelOutboxForTurn: () => undefined,
    isProviderQuotaControlOutput: () => false,
    bindRunnerActiveIpcCoverage: vi.fn(),
    takeRecallStop: () => undefined,
    setSession: vi.fn(),
    setSessionInteractionMode: vi.fn(),
    resetIdleTimer: vi.fn(),
    getQueuedFollowUp: db.getQueuedFollowUp,
    listQueuedFollowUps: db.listQueuedFollowUps,
    setMessageFollowUp: db.setMessageFollowUp,
    prioritizeQueuedFollowUp: db.prioritizeQueuedFollowUp,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    AutomationTurnTracker: ledger.AutomationTurnTracker,
  };
  const harness = createRuntimeSourceHarness(globals);
  for (const name of [
    'markSteeringInterrupt',
    'clearSteeringInterrupt',
    'resolveSteeringInterrupt',
    'interruptAndRunFollowUp',
    'steerQueuedFollowUpBatch',
    'promoteFollowUp',
    'handleIncomingFollowUp',
    'settleInterruptedChannelTurn',
  ]) {
    harness.install(name);
  }
  for (const name of [
    'automationTurns',
    'markAgentOutputSettled',
    'isCursorCommitted',
    'commitCursor',
    'settleInterruptedAgentInput',
    'handleAgentOutput',
  ]) {
    harness.install(name, 'processAgentConversation');
  }
  const automationTurns = globals.automationTurns as InstanceType<
    typeof ledger.AutomationTurnTracker
  >;
  const carry = (inputTurnId: string, runId: string) =>
    automationTurns.remember(inputTurnId, [
      { source_kind: 'automation_prompt', automation_run_id: runId },
    ]);
  carry(turnId, run.id);

  const call = <T>(name: string, ...args: unknown[]) =>
    (globals[name] as (...a: unknown[]) => T)(...args);
  const emit = (output: Record<string, unknown>) =>
    call<Promise<void>>('handleAgentOutput', {
      turnId: 'runner-turn-1',
      inputTurnId: turnId,
      result: null,
      ...output,
    });
  /** Store a message, the owner's by default, waiting behind the run. */
  const send = (
    sourceJid: string,
    sender = OWNER,
    id = `msg-${crypto.randomUUID()}`,
  ) => {
    db.ensureChatExists(LANE);
    db.storeMessageDirect(id, LANE, sender, 'Sender', 'x', clock.iso(), false, {
      sourceJid,
    });
    return id;
  };
  return {
    automation,
    automationTurns,
    call,
    carry,
    chat,
    emit,
    engine,
    globals,
    pass,
    queue,
    run,
    runs,
    runtime,
    send,
    service: core.service,
    turnId,
    statusOf: (runId: string) => {
      const { status, error } = store.getAutomationRun(runId)!;
      return { status, error };
    },
    /** What the runner sends when a steer or a stop ended its query. */
    interrupted: (extra: Record<string, unknown> = {}) =>
      emit({
        status: 'stream',
        streamEvent: {
          eventType: 'status',
          statusText: 'interrupted',
          turnId: 'runner-turn-1',
        },
        queryIdle: true,
        ...extra,
      }),
    thinking: () =>
      emit({ status: 'stream', streamEvent: { eventType: 'thinking_end' } }),
    final: (extra: Record<string, unknown> = {}) =>
      emit({
        status: 'success',
        result: '巡检结果',
        sourceKind: 'sdk_final',
        finalizationReason: 'completed',
        inputTurnCompleted: true,
        pendingBgTasks: 0,
        queryIdle: true,
        ...extra,
      }),
  };
}

type World = Awaited<ReturnType<typeof world>>;

const steerFromIm = (sourceJid: string) => (w: World) =>
  w.call<{ disposition: string }>('handleIncomingFollowUp', {
    targetJid: LANE,
    sourceJid,
    messageId: w.send(sourceJid),
    senderImId: 'sender',
    requestedMode: 'steer',
  });

/** 「发送」 on a queued message, and a Web message sent as a steer. */
const steerFromWeb = (w: World) => {
  const id = w.send(LANE);
  db.setMessageFollowUp(LANE, id, {
    mode: 'queue',
    status: 'queued',
    runId: QUERY,
  });
  return w.call('promoteFollowUp', LANE, id, QUERY);
};
const interruptFromWeb = (w: World) => {
  const id = w.send(LANE);
  db.setMessageFollowUp(LANE, id, {
    mode: 'queue',
    status: 'queued',
    runId: QUERY,
  });
  return w.call('interruptAndRunFollowUp', LANE, id, QUERY);
};
const steer = steerFromIm('telegram:1');

describe('a message that steers a running automation turn', () => {
  test.each([
    ['Telegram', steerFromIm('telegram:1')],
    ['Feishu', steerFromIm('feishu:oc_1#account:bot')],
    ['the Web', steerFromWeb],
    ['the Web queue card', interruptFromWeb],
  ])(
    'from %s ends the run at the interrupt; the next fire runs',
    async (_source, act) => {
      const w = await world();
      expect(w.statusOf(w.run.id).status).toBe('running');
      act(w);
      expect(w.queue.interruptQuery).toHaveBeenCalledWith(LANE, QUERY);
      // The turn is still winding down: nothing has ended yet.
      await w.thinking();
      expect(w.statusOf(w.run.id).status).toBe('running');

      await w.interrupted();
      expect(w.statusOf(w.run.id)).toEqual(STEERED);

      await w.pass(15);
      expect(w.runs().map((r) => r.status)).toEqual(['interrupted', 'queued']);
      expect(w.runtime.injected).toHaveLength(2);
    },
  );
});

test('an automation that counts from its last run fires again 15 minutes after the interrupt', async () => {
  // While an interval's run stays live, no next fire is even planned.
  const w = await world({ interval: true });
  await w.pass(4);
  steer(w);
  await w.interrupted();
  await w.pass(14);
  expect(w.runs()).toHaveLength(1);
  await w.pass(1);
  expect(w.runs().map((r) => r.status)).toEqual(['interrupted', 'queued']);
});

describe('only the interrupted run ends, once', () => {
  test('a late final of the steered turn changes nothing and reaches no chat', async () => {
    const w = await world();
    const settle = vi.spyOn(w.engine.runSink, 'onRunInputSettled');
    steer(w);
    await w.interrupted();
    const ended = store.getAutomationRun(w.run.id);
    await w.pass(1);
    // With the next query already running, and as the lane's last word.
    await w.final({ queryIdle: false });
    await w.final();
    await w.interrupted();
    expect(settle).toHaveBeenCalledExactlyOnceWith(w.run.id, STEERED);
    expect(store.getAutomationRun(w.run.id)).toEqual(ended);
    expect(w.chat.storeMessageDirect).not.toHaveBeenCalled();
    expect(w.chat.broadcastNewMessage).not.toHaveBeenCalled();
    expect(w.chat.sendImWithRetry).not.toHaveBeenCalled();
  });

  test.each([
    ['ends the query', true],
    ['has another input behind it', false],
  ])(
    'a buffered final that beats the interrupt and %s ends the run as steered',
    async (_label, queryIdle) => {
      const w = await world();
      steer(w);
      await w.final({ queryIdle });
      expect(w.statusOf(w.run.id)).toEqual(STEERED);
      expect(w.chat.storeMessageDirect).not.toHaveBeenCalled();
      await w.interrupted();
      expect(w.statusOf(w.run.id)).toEqual(STEERED);
    },
  );

  test('a held result of the steered turn is no end of it; the interrupt is', async () => {
    const w = await world();
    steer(w);
    await w.final({ inputTurnCompleted: false, queryIdle: false });
    expect(w.statusOf(w.run.id).status).toBe('running');
    await w.interrupted();
    expect(w.statusOf(w.run.id)).toEqual(STEERED);
  });

  test('a run that had finished keeps its result when a later turn is steered', async () => {
    const w = await world();
    w.automationTurns.recordResult(w.turnId, '巡检结果');
    w.automationTurns.settleSuccess(w.turnId);
    const finished = store.getAutomationRun(w.run.id);
    expect(finished?.status).toBe('success');
    steer(w);
    await w.interrupted({ inputTurnId: 'delivery-of-a-person' });
    await w.interrupted();
    expect(store.getAutomationRun(w.run.id)).toEqual(finished);
  });

  test("steering a person's turn leaves the run of another turn alone", async () => {
    const w = await world({ warm: true });
    steer(w);
    await w.interrupted({
      inputTurnId: 'delivery-of-a-person',
      ipcReceipts: [
        { deliveryId: 'delivery-of-a-person', cursor: { id: 'a-message' } },
      ],
    });
    expect(w.statusOf(w.run.id).status).toBe('running');
  });

  test('a run piped to a warm runner ends under its delivery id', async () => {
    const w = await world({ warm: true });
    steer(w);
    await w.interrupted({
      ipcReceipts: [{ deliveryId: w.turnId, cursor: { id: 'run-input' } }],
    });
    expect(w.statusOf(w.run.id)).toEqual(STEERED);
  });

  test("another automation's run queued in the session keeps its place", async () => {
    const w = await world();
    const other = w.service.create(owner, {
      workspaceJid: WS,
      ...automations.draft({
        name: '另一个',
        schedule: { kind: 'cron', cronExpr: '*/15 * * * *' },
        sessionMode: 'bound',
        targetSessionJid: LANE,
      }),
    });
    await w.pass(15);
    const [queued] = store.listAutomationRuns(other.id, 10);
    expect(queued.status).toBe('queued');
    steer(w);
    await w.interrupted();
    expect(w.statusOf(w.run.id)).toEqual(STEERED);
    expect(store.getAutomationRun(queued.id)).toEqual(queued);
  });
});

describe('a message that did not interrupt the run', () => {
  test('an ordinary message waits behind it; the run then succeeds', async () => {
    const w = await world();
    const id = w.send('telegram:1');
    const result = w.call<{ disposition: string }>('handleIncomingFollowUp', {
      targetJid: LANE,
      sourceJid: 'telegram:1',
      messageId: id,
      senderImId: 'sender',
    });
    expect(result.disposition).toBe('queued');
    expect(w.queue.interruptQuery).not.toHaveBeenCalled();
    await w.thinking();
    expect(w.statusOf(w.run.id).status).toBe('running');
    w.call('markAgentOutputSettled', { inputTurnId: w.turnId });
    expect(w.statusOf(w.run.id).status).toBe('success');
  });

  test('a steer the runner could not be told about ends nothing', async () => {
    const w = await world();
    w.queue.interruptQuery.mockReturnValue(false);
    steer(w);
    expect(w.globals.dispatchQueuedFollowUpFamily).toHaveBeenCalledWith(LANE);
    await w.thinking();
    expect(w.statusOf(w.run.id).status).toBe('running');
  });
});

describe('what else the end of an interrupted run touches', () => {
  test('a proactive session ends the run the same way', async () => {
    const w = await world({ interactionMode: 'proactive' });
    steer(w);
    await w.interrupted();
    expect(w.statusOf(w.run.id)).toEqual(STEERED);
  });

  test('a run session keeps its runner for the message that took over, and releases it on a stop', async () => {
    const steered = await world({ sessionSourceKind: 'automation' });
    steer(steered);
    await steered.interrupted();
    expect(steered.statusOf(steered.run.id)).toEqual(STEERED);
    expect(steered.queue.closeStdin).not.toHaveBeenCalled();

    const stopped = await world({ sessionSourceKind: 'automation' });
    await stopped.interrupted();
    expect(stopped.queue.closeStdin).toHaveBeenCalledExactlyOnceWith(LANE);
  });

  test('an explicit stop ends the run as stopped; the next fire runs', async () => {
    const w = await world();
    await w.interrupted();
    expect(w.statusOf(w.run.id)).toEqual({
      status: 'cancelled',
      error: '已停止',
    });
    await w.pass(15);
    expect(w.runs().map((r) => r.status)).toEqual(['cancelled', 'queued']);
  });
});

test('a runner that closes instead of acknowledging the steer ends the run too', () => {
  // The close is handled after the runner returned, inside the turn's try
  // block; steer-runner-close-contract.test.ts reads it the same way.
  const main = fs.readFileSync('src/index.ts', 'utf8');
  expect(
    main.match(
      /if \(runnerClosedBySteer\) \{[^}]*settleInterrupted\(\{\}, activeAgentInputTurnId, 'steer'\)/g,
    ),
  ).toHaveLength(1);
  const settled: unknown[] = [];
  ledger.setAutomationRuntimeService({
    runSink: {
      onRunInputStarted: () => {},
      onRunInputSettled: (...args: unknown[]) => settled.push(args),
    },
  } as unknown as Parameters<typeof ledger.setAutomationRuntimeService>[0]);
  const turns = new ledger.AutomationTurnTracker();
  const runs = ['active', 'waiting'].map((turn) => {
    const runId = `${turn}-${crypto.randomUUID()}`;
    turns.remember(turn, [
      { source_kind: 'automation_prompt', automation_run_id: runId },
    ]);
    return runId;
  });
  turns.settleInterrupted({}, 'active', 'steer');
  // What still waits is left to the exit's own bookkeeping, once.
  expect(settled).toEqual([[runs[0], STEERED]]);
});

/**
 * The session on the real queue and the real registry of delivered batches,
 * its warm runner taking every input over IPC through the production dispatch.
 * The test plays the runner: it reads the interrupts it is sent and answers.
 */
describe('a session on the real queue', () => {
  const exits: Array<() => void> = [];
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise(setImmediate);
  };

  afterEach(async () => {
    for (const exit of exits.splice(0)) exit();
    await settle();
  });

  async function realLane() {
    const w = await world({ warm: true });
    // Here the run's input goes through the queue like any other.
    w.automationTurns.forget(w.turnId);
    const coldId = (w.globals.lastProcessed as { id: string }).id;
    const queue = new GroupQueue();
    queue.setHostModeChecker(() => true);
    queue.enqueueTask(
      LANE,
      'session',
      () => new Promise<void>((resolve) => exits.push(resolve)),
    );
    queue.registerProcess(LANE, { kill: vi.fn() } as never, {
      containerName: null,
      groupFolder: 'steer',
      agentId: SESSION_ID,
    });
    const batches = new AgentBuilderTurnRegistry();
    const scope = agentBuilderTurnScope('steer', SESSION_ID);
    batches.startBatch(scope, [
      {
        chatJid: LANE,
        messageId: coldId,
        runtimeTurnId: coldId,
        automationRunId: null,
      },
    ]);
    const runInput = w.runtime.injected.at(-1)!.inputMessageId;
    const receipts = new Map<string, IpcDeliveryReceipt>();
    /** The turn takes the run of the input it admits, as the session does. */
    const admit = (receipt: IpcDeliveryReceipt) => {
      const inputId = receipt.cursor.id;
      receipts.set(inputId, receipt);
      if (inputId === runInput) w.carry(receipt.deliveryId, w.run.id);
    };
    Object.assign(w.globals, {
      queue,
      activeAgentBuilderTurns: batches,
      agentBuilderTurnScope,
      agentBuilderScope: scope,
      // Queue store
      getQueuedFollowUpChatJids: db.getQueuedFollowUpChatJids,
      claimNextQueuedFollowUpBatch: db.claimNextQueuedFollowUpBatch,
      releaseQueuedFollowUpBatch: db.releaseQueuedFollowUpBatch,
      listQueuedAutomationFollowUps: db.listQueuedAutomationFollowUps,
      // The reply is out already: what is left of a turn is its end.
      decideAssistantPrimaryProjection,
      agentGenuineReplyDeliveredByInput: { get: () => true },
      agentAnyReplyProjectedByInput: new Map(),
      agentPhysicalDeliveryAckByInput: new Map(),
      agentNonTerminalDeliveryAckByInput: new Map(),
      hasUnfinishedProactiveOutput: () => false,
      // Not under test: prompt, audience and indicator bookkeeping
      prepareFollowUp: async (messages: unknown[]) => ({
        messages,
        replies: [],
      }),
      formatMessages: () => '<messages/>',
      collectMessageImages: () => [],
      collectPersistedReferencedMessageIds: () => new Set(),
      resolveForwardBundleBatchAnchor: () => null,
      resolveBatchChannelContext: () => undefined,
      resolveFeishuCliBoundAccountId: () => null,
      selectRuntimeInteractionBatch: (messages: unknown[]) => ({
        messages,
        interactionMode: undefined,
        hasDeferredMessages: false,
      }),
      resolveFollowUpRuntime: () => ({
        baseChatJid: WS,
        agentId: SESSION_ID,
        effectiveGroup: { folder: 'steer', executionMode: 'host' },
      }),
      getAgent: () => ({ kind: 'conversation', group_folder: 'steer' }),
      withdrawQueuedInputsOutsideAudience: () => {},
      selectBatchProcessingIndicatorOwners: () => [],
      beginBatchAckReactions: async () => {},
      clearUntrackedBatchAckReactions: async () => {},
      grantWorkspaceMemoryTurnToCurrentRunner: () => {},
      activeHeldCardFinalizers: new Map(),
      broadcastFollowUpBatchUpdate: () => {},
      advanceNextPullCursorOnly: () => {},
      invokeActiveRouteAdmission: (
        _folder: string,
        _sourceJid: string,
        receipt: IpcDeliveryReceipt,
      ) => admit(receipt),
    });
    const harness = createRuntimeSourceHarness(w.globals);
    for (const name of [
      'createIpcDeliveryTarget',
      'dispatchQueuedFollowUpFamily',
      'dispatchNextQueuedFollowUp',
      'injectPreparedFollowUp',
      'cancelAutomationLaneInput',
      'promoteNextDeliveredBatch',
    ]) {
      harness.install(name);
    }
    harness.install(
      'completeAgentChannelRuntimesForOutput',
      'processAgentConversation',
    );
    const dispatch = async () => {
      w.call('dispatchQueuedFollowUpFamily', LANE);
      await settle();
    };
    queue.setOnQueryIdle(() => void dispatch());

    const interruptFile = path.join(
      root,
      'ipc/steer/agents',
      SESSION_ID,
      'input/_interrupt',
    );
    /** The query the runner is told to interrupt, consumed like it does. */
    const takeInterrupt = () => {
      if (!fs.existsSync(interruptFile)) return null;
      const queryId = fs.readFileSync(interruptFile, 'utf8');
      fs.rmSync(interruptFile);
      return queryId;
    };
    takeInterrupt();
    const activeQuery = () => queue.getActiveQueryId(LANE);
    const turnOf = (inputId: string) => {
      const receipt = receipts.get(inputId);
      return receipt
        ? { inputTurnId: receipt.deliveryId, ipcReceipts: [receipt] }
        : { inputTurnId: inputId };
    };
    return {
      ...w,
      activeQuery,
      coldId,
      dispatch,
      queue,
      runInput,
      takeInterrupt,
      turnOf,
      /** The run's input, waiting in the session's queue. */
      queueRun: () =>
        db.storeMessageDirect(
          runInput,
          LANE,
          'automation',
          '日报',
          'prompt',
          new Date().toISOString(),
          false,
          {
            meta: {
              sourceKind: 'automation_prompt',
              automationRunId: w.run.id,
              deliveryMode: 'queue',
              deliveryStatus: 'queued',
              deliveryRunId: 'ended',
            },
          },
        ),
      /** A message of the owner's; `steer` interrupts what runs. */
      message: (requestedMode?: 'steer') => {
        const messageId = w.send('telegram:1');
        w.call('handleIncomingFollowUp', {
          targetJid: LANE,
          sourceJid: 'telegram:1',
          messageId,
          senderImId: 'sender',
          requestedMode,
        });
        return messageId;
      },
      /** Append an input to the query in flight, behind its turn. */
      pipe: (inputId: string, automationRunId: string | null = null) => {
        const cursor = { id: inputId, timestamp: new Date().toISOString() };
        const sent = queue.sendMessage(
          LANE,
          'x',
          undefined,
          (receipt) => {
            batches.enqueueBatch(scope, [
              {
                chatJid: LANE,
                messageId: inputId,
                runtimeTurnId: receipt!.deliveryId,
                automationRunId,
              },
            ]);
            w.call(
              'grantWorkspaceMemoryTurnToCurrentRunner',
              { groupFolder: 'steer', agentId: SESSION_ID },
              receipt!.deliveryId,
            );
          },
          undefined,
          { chatJid: LANE, cursor, coveredCursors: [cursor] },
          undefined,
          (receipt) => admit(receipt!),
        );
        expect(sent).toBe('sent');
      },
      /** The runner obeys the interrupt of the turn of `inputId`. */
      acknowledgeInterrupt: async (inputId: string) => {
        expect(takeInterrupt()).toBe(activeQuery());
        await w.interrupted(turnOf(inputId));
        await settle();
      },
      finish: async (inputId: string, queryIdle = true) => {
        await w.final({ turnId: inputId, ...turnOf(inputId), queryIdle });
        await settle();
      },
      finished: (inputId: string) =>
        (w.globals.healthyAgentCompletedInputTurns as Set<string>).has(
          turnOf(inputId).inputTurnId,
        ),
    };
  }

  test.each([
    ['waits in the queue', false],
    ['was piped into the same query', true],
  ])(
    'the next message is not stopped after a stop, a steered run and a finished turn, when it %s',
    async (_label, piped) => {
      const lane = await realLane();
      // Stop: the runner drops the turn and reports no completion for it.
      lane.queue.interruptQuery(LANE, undefined, 'stop');
      await lane.acknowledgeInterrupt(lane.coldId);

      lane.queueRun();
      await lane.dispatch();
      expect(lane.statusOf(lane.run.id).status).toBe('running');
      const second = lane.message('steer');
      await lane.acknowledgeInterrupt(lane.runInput);
      expect(lane.statusOf(lane.run.id)).toEqual(STEERED);
      expect(lane.queue.activeQueryExclusivelyCoversMessage(LANE, second)).toBe(
        true,
      );

      const third = piped ? lane.send('telegram:1') : lane.message();
      if (piped) lane.pipe(third);
      const secondQuery = lane.activeQuery();
      await lane.finish(second, !piped);
      expect(lane.finished(second)).toBe(true);

      // The third message has the lane now, and nothing interrupts it.
      expect(lane.activeQuery()).not.toBeNull();
      expect(lane.activeQuery() === secondQuery).toBe(piped);
      expect(lane.takeInterrupt()).toBeNull();
      await lane.finish(third);
      expect(lane.finished(third)).toBe(true);
      expect(lane.activeQuery()).toBeNull();
    },
  );

  test("a run cancelled while piped behind a person's turn is stopped when its own turn comes", async () => {
    const lane = await realLane();
    lane.pipe(lane.runInput, lane.run.id);
    await lane.engine.cancelRun(lane.run.id, '已停止', { interrupt: true });
    await lane.call('cancelAutomationLaneInput', LANE, lane.runInput);
    // The person's turn, which has the query, goes on.
    expect(lane.takeInterrupt()).toBeNull();

    const queryId = lane.activeQuery();
    await lane.finish(lane.coldId, false);
    expect(lane.finished(lane.coldId)).toBe(true);
    expect(lane.activeQuery()).toBe(queryId);
    expect(lane.takeInterrupt()).toBe(queryId);
  });

  /**
   * Whose turn the host takes it for once the turn before it was stopped or
   * steered: a stop reports no completion, so nothing else moves the registry
   * of delivered batches on.
   */
  describe('the turn after a stopped one', () => {
    const GROUP = 'telegram:-100';
    type Author = [sender: string, sourceJid: string];
    const OWNER_WEB: Author = [OWNER, WS];
    const OWNER_IN_GROUP: Author = ['tg:111', GROUP];
    const MEMBER: Author = ['tg:222', GROUP];
    const SCOPE = { groupFolder: 'steer', agentId: SESSION_ID };
    const OWNERS = {
      memory: 'direct',
      automation: 'owner_turn',
      delegation: true,
    };
    /** What only the host's own signature check may still grant. */
    const SIGNED_ONLY = {
      memory: 'direct',
      automation: 'other_turn',
      delegation: false,
    };

    beforeAll(() => {
      db.setRegisteredGroup(GROUP, {
        name: 'Group',
        folder: 'steer',
        added_at: new Date().toISOString(),
        created_by: OWNER,
        owner_im_id: '111',
        owner_claim_source: 'configured',
      } as never);
    });

    /** realLane, its cold turn the owner's, asked for what only owners may. */
    async function authorizedLane() {
      const lane = await realLane();
      lane.send(WS, OWNER, lane.coldId);
      /** Whether the host took each tool request for the owner's. */
      const forOwner: boolean[] = [];
      const { runnerInstanceId, signingSecret } =
        memoryCapability.issueWorkspaceMemoryWriteCapability(
          SCOPE,
          lane.coldId,
        );
      const results: Array<Record<string, any>> = [];
      const entry = db.getRegisteredGroup(WS);
      Object.assign(lane.globals, {
        ...memoryCapability,
        ...memoryIpc,
        ...memory,
        AutomationError,
        STALE_AUTOMATION_TURN_ERROR: 'stale',
        SAFE_REQUEST_ID_RE: /^[A-Za-z0-9_-]+$/,
        deriveAutomationActor,
        skillMutationTurnRejection,
        registeredGroups: {},
        getRegisteredGroup: db.getRegisteredGroup,
        getWorkspaceRequireGroupMemoryApproval:
          db.getWorkspaceRequireGroupMemoryApproval,
        isDirectChannelRoute,
        getGroupsByOwner: db.getGroupsByOwner,
        getUserHomeGroup: db.getUserHomeGroup,
        getJidsByFolder: db.getJidsByFolder,
        getUserById: (id: string) => ({ id, role: 'admin', status: 'active' }),
        getAgentBuilderInputMessage: db.getAgentBuilderInputMessage,
        getAgent: (id: string) => ({
          id,
          kind: 'conversation',
          group_folder: 'steer',
          chat_jid: WS,
        }),
        writeTaskResult: (
          _dir: string,
          _type: string,
          _id: string,
          payload: Record<string, unknown>,
        ) => results.push(payload),
        // Each tool's own service is not under test: who it is told is asking.
        isAutomationIpcType: (type: string) => type.startsWith('automation_'),
        handleAutomationIpc: async (
          _request: unknown,
          actor: () => AutomationActor,
        ) => {
          forOwner.push(actor().kind === 'owner_turn');
          return {};
        },
        handleWorkIpc: async (
          caller: { ownerTurn: (id: string) => unknown },
          request: { inputTurnId: string },
        ) => {
          forOwner.push(!!caller.ownerTurn(request.inputTurnId));
          return {};
        },
        handleSessionInspectIpc: (
          _deps: unknown,
          caller: { ownerTurn: (id: string) => boolean },
          request: { inputTurnId: string },
        ) => {
          forOwner.push(caller.ownerTurn(request.inputTurnId));
          return {};
        },
      });
      const harness = createRuntimeSourceHarness(lane.globals);
      for (const name of [
        'findWebJidForFolder',
        'buildWorkspaceOwnerIdentityLookup',
        'ownerTurnRejection',
        'resolveIpcAutomationActor',
        'ownerTurnOf',
        'processTaskIpc',
      ]) {
        harness.install(name);
      }
      const send = (request: Record<string, unknown>) =>
        lane.call<Promise<void>>(
          'processTaskIpc',
          { requestId: crypto.randomUUID(), ...request },
          'steer',
          false,
          false,
          entry,
          root,
          SESSION_ID,
        );
      /**
       * An unsigned request naming the turn of `inputId`, which any process
       * that can write to the IPC directory can make: is it the owner's?
       */
      const passesAsOwner = async (type: string, inputId: string) => {
        await send({ type, inputTurnId: lane.turnOf(inputId).inputTurnId });
        await settle();
        expect(forOwner).toHaveLength(1);
        return forOwner.pop();
      };
      /** A signed memory write, as the runner sends it from this turn. */
      const remember = async (inputTurnId: string) => {
        const request: Record<string, unknown> = {
          type: 'workspace_memory',
          operation: 'create',
          requestId: crypto.randomUUID(),
          inputTurnId,
          runnerInstanceId,
          kind: 'fact',
          title: crypto.randomUUID(),
          content: crypto.randomUUID(),
        };
        request.mutationSignature = signWorkspaceMemoryMutation(
          signingSecret,
          SCOPE,
          request,
        );
        await send(request);
        const result = results.at(-1)!;
        if (!result.success) return result.code as string;
        return result.item.status === 'proposed' ? 'proposal' : 'direct';
      };
      const automationActor = (inputTurnId: string) => {
        try {
          return lane.call<AutomationActor>(
            'resolveIpcAutomationActor',
            'steer',
            entry,
            SESSION_ID,
            inputTurnId,
          ).kind;
        } catch (error) {
          return (error as Error).message;
        }
      };
      /** What the host makes of requests naming the turn of `inputId`. */
      const verdicts = async (inputId: string) => {
        const { inputTurnId } = lane.turnOf(inputId);
        return {
          memory: await remember(inputTurnId),
          automation: automationActor(inputTurnId),
          delegation: !!lane.call(
            'ownerTurnOf',
            'steer',
            entry,
            SESSION_ID,
            inputTurnId,
          ),
        };
      };
      /** install_skill: its request names no turn. */
      const mayInstallSkill = () =>
        lane.call(
          'ownerTurnRejection',
          'steer',
          agentBuilderTurnScope('steer', SESSION_ID),
          OWNER,
        ) === null;
      const queued = ([sender, sourceJid]: Author) => {
        const id = lane.send(sourceJid, sender);
        db.setMessageFollowUp(LANE, id, {
          mode: 'queue',
          status: 'queued',
          runId: 'waiting',
        });
        return id;
      };
      /** Run a turn of these messages, or of the automation. */
      const run = async (...authors: Author[] | ['automation']) => {
        const ids =
          authors[0] === 'automation'
            ? (lane.queueRun(), [lane.runInput])
            : (authors as Author[]).map(queued);
        await lane.dispatch();
        return ids.at(-1)!;
      };
      /** End the running turn; the next one waits for it, or comes after. */
      const interrupt = async (
        how: 'stop' | 'steer',
        running: string,
        next: () => Promise<string>,
      ) => {
        const waiting = how === 'steer' ? next() : null;
        await waiting;
        lane.queue.interruptQuery(LANE, undefined, how);
        await lane.acknowledgeInterrupt(running);
        return waiting ?? next();
      };
      /**
       * A cold turn that took in an input piped while its runner booted: the
       * input was being prepared for the warm runner when that one exited.
       * Returns the piped input, under whose delivery the merged turn runs.
       */
      const mergedAtBoot = async (cold: Author, piped: Author) => {
        await lane.finish(lane.coldId);
        const prepare = lane.globals.prepareFollowUp as (
          messages: unknown[],
        ) => Promise<unknown>;
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        lane.globals.prepareFollowUp = (messages: unknown[]) =>
          held.then(() => prepare(messages));
        const pipedId = queued(piped);
        await lane.dispatch();
        exits.shift()!();
        await settle();

        const coldId = lane.send(cold[1], cold[0]);
        lane.queue.enqueueTask(
          LANE,
          'next runner',
          () => new Promise<void>((resolve) => exits.push(resolve)),
        );
        lane.queue.registerProcess(LANE, { kill: vi.fn() } as never, {
          containerName: null,
          groupFolder: 'steer',
          agentId: SESSION_ID,
        });
        lane.globals.lastProcessed = { id: coldId, timestamp: 't' };
        (
          lane.globals.activeAgentBuilderTurns as AgentBuilderTurnRegistry
        ).startBatch(agentBuilderTurnScope('steer', SESSION_ID), [
          {
            chatJid: LANE,
            messageId: coldId,
            runtimeTurnId: coldId,
            automationRunId: null,
          },
        ]);
        release();
        await settle();
        expect(lane.turnOf(pipedId).ipcReceipts).toHaveLength(1);
        return pipedId;
      };
      return {
        ...lane,
        interrupt,
        mayInstallSkill,
        mergedAtBoot,
        passesAsOwner,
        run,
        verdicts,
      };
    }

    type Lane = Awaited<ReturnType<typeof authorizedLane>>;
    const startWarm =
      (...authors: Author[] | ['automation']) =>
      async (lane: Lane) => {
        await lane.finish(lane.coldId);
        return lane.run(...authors);
      };
    const HOW = ['stop', 'steer'] as const;

    test('without a stop, each turn is judged by its own sender', async () => {
      const lane = await authorizedLane();
      expect(await lane.verdicts(lane.coldId)).toEqual(OWNERS);
      await lane.finish(lane.coldId);
      const member = await lane.run(MEMBER);
      expect(await lane.verdicts(member)).toEqual({
        memory: 'proposal',
        automation: 'other_turn',
        delegation: false,
      });
      await lane.finish(member);
      const next = await lane.run(OWNER_IN_GROUP);
      expect(await lane.verdicts(next)).toEqual(OWNERS);
      expect(lane.mayInstallSkill()).toBe(true);
    });

    describe.each(HOW)('%s', (how) => {
      test.each([
        ["the owner's cold turn", async (lane: Lane) => lane.coldId, OWNERS],
        ["the owner's warm turn", startWarm(OWNER_WEB), OWNERS],
        ["a member's turn", startWarm(MEMBER), SIGNED_ONLY],
        ['an automation run', startWarm('automation'), SIGNED_ONLY],
      ])(
        'what the owner may ask for in the turn after %s',
        async (_label, start, expected) => {
          const lane = await authorizedLane();
          const running = await start(lane);
          const next = await lane.interrupt(how, running, () =>
            lane.run(OWNER_WEB),
          );
          expect(await lane.verdicts(next)).toEqual(expected);
          expect(lane.mayInstallSkill()).toBe(expected === OWNERS);

          await lane.finish(next);
          const later = await lane.run(OWNER_WEB);
          expect(await lane.verdicts(later)).toEqual(OWNERS);
          expect(lane.mayInstallSkill()).toBe(true);
        },
      );

      // A process the stopped turn left behind can read the next turn's id.
      describe.each([
        ["a member's turn", startWarm(MEMBER)],
        ['an automation run', startWarm('automation')],
      ])('after %s', (_label, start) => {
        test.each(['automation_create', 'work_delegate', 'session_get'])(
          "an unsigned %s naming the owner's turn is not the owner's",
          async (type) => {
            const lane = await authorizedLane();
            const next = await lane.interrupt(how, await start(lane), () =>
              lane.run(OWNER_WEB),
            );
            expect(await lane.passesAsOwner(type, next)).toBe(false);
          },
        );
      });

      test.each([
        ["the owner's", OWNER_WEB, OWNERS],
        ["a member's", MEMBER, SIGNED_ONLY],
      ])(
        '%s cold turn merged with a piped input ends as one',
        async (_label, cold, expected) => {
          const lane = await authorizedLane();
          const merged = await lane.mergedAtBoot(cold, OWNER_WEB);
          const next = await lane.interrupt(how, merged, () =>
            lane.run(OWNER_WEB),
          );
          expect(await lane.verdicts(next)).toEqual(expected);
        },
      );

      test('an input piped behind the merged turn is not dropped with it', async () => {
        const lane = await authorizedLane();
        const merged = await lane.mergedAtBoot(OWNER_WEB, OWNER_WEB);
        const behind = lane.send(GROUP, MEMBER[0]);
        lane.pipe(behind);
        lane.queue.interruptQuery(LANE, undefined, how);
        await lane.acknowledgeInterrupt(merged);
        // It runs now, and is still nobody but the member's.
        expect(await lane.verdicts(behind)).toEqual({
          memory: 'proposal',
          automation: 'other_turn',
          delegation: false,
        });
      });

      test('twice in a row, neither the next turn nor the one after is mistaken', async () => {
        const lane = await authorizedLane();
        const second = await lane.interrupt(how, lane.coldId, () =>
          lane.run(OWNER_WEB),
        );
        const third = await lane.interrupt(how, second, () =>
          lane.run(OWNER_WEB),
        );
        expect(await lane.verdicts(third)).toEqual(OWNERS);
        await lane.finish(third);
        const fourth = await lane.run(OWNER_WEB);
        expect(await lane.verdicts(fourth)).toEqual(OWNERS);
      });

      test("a late request of the owner's stopped turn borrows nothing", async () => {
        const lane = await authorizedLane();
        await lane.interrupt(how, lane.coldId, () => lane.run(MEMBER));
        expect(await lane.verdicts(lane.coldId)).toEqual({
          memory: 'workspace_memory_no_active_turn',
          automation: 'other_turn',
          delegation: false,
        });
      });

      // What must hold with or without the stopped batch in the way.
      test.each([
        ["a member's message", (lane: Lane) => lane.run(MEMBER)],
        [
          'a batch of a member and the owner',
          (lane: Lane) => lane.run(MEMBER, OWNER_IN_GROUP),
        ],
        [
          'a batch of the owner and a member',
          (lane: Lane) => lane.run(OWNER_IN_GROUP, MEMBER),
        ],
        ['an automation run', (lane: Lane) => lane.run('automation')],
      ])(
        "after the owner's turn, %s is never the owner's",
        async (_label, start) => {
          const lane = await authorizedLane();
          const next = await lane.interrupt(how, lane.coldId, () =>
            start(lane),
          );
          const verdicts = await lane.verdicts(next);
          expect(verdicts.memory).not.toBe('direct');
          expect(verdicts.automation).not.toBe('owner_turn');
          expect(verdicts.delegation).toBe(false);
          expect(lane.mayInstallSkill()).toBe(false);
        },
      );

      test("the owner's message piped behind a member's is not the owner's alone", async () => {
        const lane = await authorizedLane();
        const member = await lane.interrupt(how, lane.coldId, () =>
          lane.run(MEMBER),
        );
        const behind = lane.send(WS);
        lane.pipe(behind);
        for (const id of [member, behind]) {
          const verdicts = await lane.verdicts(id);
          expect(verdicts.memory).not.toBe('direct');
          expect(verdicts.automation).not.toBe('owner_turn');
          expect(verdicts.delegation).toBe(false);
        }
        expect(lane.mayInstallSkill()).toBe(false);
      });
    });
  });
});
