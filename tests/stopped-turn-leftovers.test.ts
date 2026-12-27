/**
 * What a stopped or steered turn leaves behind on a warm runner.
 *
 *  1. The answer text the host accumulates outlived the turn it answered: a
 *     next turn stopped before writing any text saved the previous answer
 *     again as its own partial, and a runner that died there sent it again.
 *  2. A proactive session neither committed a stopped cold batch nor closed
 *     its Turn, so a restart (or the next exit of the runner) ran it again.
 *  3. The run remembered the stop itself: a later turn the runner died in lost
 *     what it had written, or was taken for stopped too.
 *
 * The real output handler, its wrapper, the run's cleanup and the cursor code
 * of index.ts run against the real SQLite store, GroupQueue and Turn ledger;
 * only the runner process and the providers are fake.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { AgentBuilderTurnRegistry } from '../src/agent-builder-turn-auth.js';
import {
  AutomationTurnTracker,
  setAutomationRuntimeService,
} from '../src/automation-run-ledger.js';
import { resolveContainerOutputInputTurnId } from '../src/channel-output-correlation.js';
import * as replySource from '../src/channel-reply-source.js';
import { channelTurnScope } from '../src/channel-turn-registry.js';
import * as deliveryCursor from '../src/delivery-cursor.js';
import type { IpcDeliveryReceipt } from '../src/group-queue.js';
import { getChannelType } from '../src/im-channel.js';
import { InputUsageProjection } from '../src/input-usage-projection.js';
import * as replyDelivery from '../src/reply-delivery.js';
import * as replyFinalization from '../src/reply-finalization.js';
import { RouterCursorPersistence } from '../src/router-cursor-persistence.js';
import { SteeringTransitionRegistry } from '../src/steering-transition.js';
import { ActiveTurnOutputRegistry } from '../src/turn-output-coordinator.js';
import * as turnOutcome from '../src/turn-outcome.js';
import * as interactionRuntime from '../src/workspace-interaction-runtime.js';
import type { NewMessage } from '../src/types.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const paths = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/config.js', async (importOriginal) => {
  const nodeFs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  paths.root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'stop-leftovers-'));
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    STORE_DIR: path.join(paths.root, 'store'),
    GROUPS_DIR: path.join(paths.root, 'groups'),
    DATA_DIR: path.join(paths.root, 'data'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/channel-reliability-store.js');
const { ChannelTurnRuntime } = await import('../src/channel-turn-runtime.js');
const { GroupQueue } = await import('../src/group-queue.js');
const { isSystemMaintenanceNoise, stripAgentInternalTags } =
  await import('../src/utils.js');

type Runtime = InstanceType<typeof ChannelTurnRuntime>;
const runtimes: Runtime[] = [];

beforeAll(() => db.initDatabase());
afterAll(() => {
  // A live Turn heartbeats on a timer; a tick after the store closed throws.
  for (const runtime of runtimes) runtime.dispose();
  db.closeDatabase();
  fs.rmSync(paths.root, { recursive: true, force: true });
});

const sdkEvent = (name: string) => ({
  eventType: 'raw_sdk_event',
  rawType: `stream_event/${name}`,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

interface Input {
  id: string;
  row: NewMessage;
  receipt?: IpcDeliveryReceipt;
  runtime?: Runtime;
}

interface RunOptions {
  mode?: 'assistant' | 'proactive';
  /** The channel the inputs come from; none for the Web. */
  im?: string;
  /** The channel answers on a streaming card. */
  card?: boolean;
}

/** One warm run of a session, from its cold batch to the runner's exit. */
async function warmRun(options: RunOptions = {}) {
  const { mode = 'assistant', im, card = false } = options;
  const session = `s-${crypto.randomUUID().slice(0, 8)}`;
  const chatJid = 'web:stop-leftovers';
  const lane = `${chatJid}#agent:${session}`;
  const folder = `ws-${session}`;
  db.ensureChatExists(lane);

  let sent = 0;
  const storeInput = (): NewMessage => {
    const id = `m${++sent}-${session}`;
    const at = new Date().toISOString();
    db.storeMessageDirect(id, lane, 'owner', 'Owner', id, at, false, {
      ...(im ? { sourceJid: im } : {}),
    });
    return db
      .getMessagesSince(lane, { timestamp: '', id: '', sequence: 0 })
      .find((message) => message.id === id)!;
  };
  const openTurn = (row: NewMessage): Runtime | undefined => {
    if (!im) return undefined;
    const runtime = ChannelTurnRuntime.start({
      provider: 'telegram',
      accountId: 'bot',
      sourceJid: im,
      chatId: 'chat',
      externalMessageId: row.id,
      agentId: session,
    });
    expect(runtime.executionDisposition).toBe('execute');
    runtimes.push(runtime);
    return runtime;
  };

  const coldRow = storeInput();
  const cold: Input = { id: coldRow.id, row: coldRow };
  cold.runtime = openTurn(coldRow);

  const queue = new GroupQueue();
  const replays: string[][] = [];
  const cards: Array<Record<string, ReturnType<typeof vi.fn>>> = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const createCard = async () => {
    if (!card) return undefined;
    let active = true;
    const created = {
      isActive: vi.fn(() => active),
      append: vi.fn(),
      complete: vi.fn(async () => void (active = false)),
      abort: vi.fn(async () => void (active = false)),
      dispose: vi.fn(),
      setSystemStatus: vi.fn(),
      setThinking: vi.fn(),
    };
    cards.push(created);
    return created;
  };
  const scopeOf = (input: Input) =>
    im && {
      sourceJid: im,
      token: `scope-${input.id}`,
      turnRunId: input.runtime!.runId,
    };
  const EMPTY_CURSOR = { timestamp: '', id: '', sequence: 0 };
  const g: Record<string, any> = {
    ...interactionRuntime,
    ...replyDelivery,
    ...replyFinalization,
    ...replySource,
    ...turnOutcome,
    ...deliveryCursor,
    automationTurns: new AutomationTurnTracker(),
    getMessageCursor: db.getMessageCursor,
    crypto,
    clearTimeout,
    logger,
    queue,
    getChannelType,
    channelTurnScope,
    resolveContainerOutputInputTurnId,
    stripAgentInternalTags,
    isSystemMaintenanceNoise,
    ASSISTANT_NAME: 'Assistant',
    HELD_TURN_DIVIDER: '\n\n---\n\n',
    TRUNCATION_EXHAUSTED_STATUS: '__truncation_exhausted__',
    chatJid,
    virtualChatJid: lane,
    virtualJid: lane,
    agentId: session,
    agent: { kind: 'conversation', name: 'Session', prompt: '' },
    effectiveGroup: { folder },
    agentProfile: undefined,
    interactionMode: mode,
    lastProcessed: coldRow,
    missedMessages: [coldRow],
    activeAgentInputTurnId: cold.id,
    currentAgentSessionId: 'sdk-session',
    replySourceImJid: im,
    initialAgentReplySourceImJid: im ?? null,
    // Cursors
    EMPTY_CURSOR,
    lastAgentTimestamp: {},
    lastCommittedCursor: {},
    routerCursorPersistence: new RouterCursorPersistence(),
    deferredOutOfBandCursors:
      new deliveryCursor.DeferredOutOfBandCursorLedger(),
    saveState: () => {},
    resolveMessageCursorSequence: db.resolveMessageCursorSequence,
    getMessagesSince: db.getMessagesSince,
    listQueuedFollowUps: db.listQueuedFollowUps,
    cursorCommittedInputTurns: new Set<string>(),
    // The run's per-input state
    admittedWarmAgentInputs: new Map(),
    attemptedAgentProjectionInputs: new Set(),
    agentTurnOutputCoordinators: new Map(),
    activeTurnOutputs: new ActiveTurnOutputRegistry(0),
    agentAdmissionKey: `admission-${session}`,
    agentBuilderScope: `builder-${session}`,
    activeAgentBuilderTurns: new AgentBuilderTurnRegistry(),
    agentInputUsageProjection: new InputUsageProjection(cold.id),
    agentChannelTurnRuntimes: new Map(),
    agentChannelOutboxScopesByInput: new Map(),
    agentStreamingSessionsByInput: new Map(),
    rejectedAgentInputTurns: new Set(),
    healthyAgentCompletedInputTurns: new Set<string>(),
    agentReplySentByInput: new Map(),
    agentAnyReplyProjectedByInput: new Map(),
    agentGenuineReplyDeliveredByInput: new Map(),
    agentPhysicalDeliveryAckByInput: new Map(),
    agentNonTerminalDeliveryAckByInput: new Map(),
    proactiveAgentTailNoticesDelivered: new Set(),
    agentRecallSuppression: false,
    agentRecalledInputIds: new Set(),
    recallStoppedSessions: new Map(),
    // The run's shared state
    agentStreamingSession: undefined,
    streamingSessionJid: undefined,
    agentStreamingAccText: '',
    agentStreamingAccInputId: null,
    agentStreamInterrupted: false,
    agentStreamSteered: false,
    agentInterruptFinalized: false,
    agentInterruptedInputId: null,
    agentClosed: false,
    runnerClosedBySteer: false,
    heldAgentParts: [],
    heldAgentDbMsgId: null,
    heldAgentDbTurnId: null,
    activeAgentWorkflowRuns: [],
    completedAgentWorkflowRuns: [],
    lastAgentReplyText: undefined,
    agentProviderFailoverPending: false,
    agentDeliveryNeedsManualReconciliation: false,
    agentDefinitiveFailureSettled: false,
    agentDeterministicTerminalError: null,
    agentUsageLimitWaitNote: null,
    retryUnfinishedTurn: false,
    hadError: false,
    lastError: '',
    idleTimer: null,
    // Collaborators with tests of their own
    steeringTransitions: new SteeringTransitionRegistry(),
    takeRecallStop: () => undefined,
    isProviderQuotaControlOutput: () => false,
    getUncertainChannelOutboxForTurn: store.getUncertainChannelOutboxForTurn,
    getFailedChannelOutboxForTurn: store.getFailedChannelOutboxForTurn,
    promoteNextDeliveredBatch: vi.fn(),
    completeAgentChannelRuntimesForOutput: vi.fn(async () => true),
    createReplyStreamingSession: createCard,
    streamingSessionJidFor: (jid: string) => `${jid}#agent:${session}`,
    finalizeChannelCardAfterDelivery: async (
      target: { complete: (text: string) => Promise<void> },
      text: string,
    ) => {
      await target.complete(text);
      return { acknowledged: true };
    },
    StreamingCardController: class {},
    appendStreamingSessionAnswer: vi.fn(),
    feedStreamEventToCard: vi.fn(),
    registerStreamingSession: vi.fn(),
    unregisterStreamingSession: vi.fn(),
    registerMessageIdMapping: vi.fn(),
    projectSdkStreamEventForWeb: () => null,
    resolveProcessVisibility: () => 'full',
    commentaryRelay: { take: () => [] },
    turnTraces: {
      observe: vi.fn(),
      persist: vi.fn(() => false),
      discard: vi.fn(),
      inputsWithProgress: () => [],
      holdsProgress: () => false,
    },
    keepProactiveProgress: vi.fn(),
    persistProactiveTurnTrace: vi.fn(),
    logSuppressedProactiveFinal: vi.fn(),
    ensureChatExists: db.ensureChatExists,
    storeMessageDirect: db.storeMessageDirect,
    updateLatestMessageTokenUsage: vi.fn(),
    extractLocalImImagePaths: () => [],
    getAgent: () => ({ title_source: 'manual' }),
    webTurnPushNotice: vi.fn(() => null),
    broadcastNewMessage: vi.fn(),
    broadcastStreamEvent: vi.fn(),
    broadcastMessageTrace: vi.fn(),
    broadcastContextUsage: vi.fn(),
    broadcastAgentStatus: vi.fn(),
    updateAgentStatus: vi.fn(),
    clearStreamingSnapshot: vi.fn(),
    clearAgentProcessingIndicatorForInput: vi.fn(async () => {}),
    resetIdleTimer: vi.fn(),
    setSession: vi.fn(),
    setSessionInteractionMode: vi.fn(),
    buildWebTraceUrl: () => null,
    sendImWithRetry: vi.fn(async () => true),
    deliverProactiveTailInterruptionNotice: vi.fn(async () => true),
    activeHeldCardFinalizers: new Map(),
    activeRouteAdmissions: new Map(),
    activeChannelTurns: new Map(),
    activeChannelTurnActivators: new Map(),
    activateAgentChannelTurn: vi.fn(),
    activeChannelOutboxScopes: { unbind: vi.fn() },
    ipcWatcherManager: undefined,
  };
  const harness = createRuntimeSourceHarness(g);
  for (const name of [
    'isCursorAfter',
    'advanceCursors',
    'advanceNextPullCursorOnly',
    'rewindNextPullCursorToCommitted',
    'commitIpcDeliveryReceipts',
    'hasEarlierPendingMessage',
    'createIpcDeliveryTarget',
    'hasUncoveredPendingMessage',
    'flushDeferredOutOfBandMessages',
    'flushAcknowledgedIpcForJid',
    'bindRunnerActiveIpcCoverage',
    'settleInterruptedChannelTurn',
    'markSteeringInterrupt',
    'resolveSteeringInterrupt',
  ]) {
    harness.install(name);
  }
  for (const name of [
    'heldAgentBaseText',
    'finalizeHeldAgentDbMessage',
    'bindAgentTurnOutputCoordinator',
    'finalizeProactiveAgentOutputCoordinators',
    'activateAgentProjectionForInput',
    'agentScopeForOutput',
    'isCursorCommitted',
    'commitCursor',
    'notifyProactiveAgentTailInterruption',
    'settleInterruptedAgentInput',
    'settleAgentRecalledInput',
    'handleAgentOutput',
    'wrappedOnOutput',
  ]) {
    harness.install(name, 'processAgentConversation');
  }
  harness.installFinally('finishRun', 'processAgentConversation');

  const admit = (input: Input) => {
    if (input !== cold) {
      g.admittedWarmAgentInputs.set(input.id, {
        sourceJid: im ?? null,
        imJid: im ?? null,
        inputMessageId: input.row.id,
      });
      g.agentInputUsageProjection.admit(input.id);
      g.activeAgentInputTurnId = input.id;
    }
    if (input.runtime) g.agentChannelTurnRuntimes.set(input.id, input.runtime);
    const scope = scopeOf(input);
    if (scope) g.agentChannelOutboxScopesByInput.set(input.id, scope);
    g.bindAgentTurnOutputCoordinator(input.id);
  };
  admit(cold);
  const firstCard = im ? await createCard() : undefined;
  if (firstCard) {
    g.agentStreamingSession = firstCard;
    g.streamingSessionJid = g.streamingSessionJidFor(im);
    g.agentStreamingSessionsByInput.set(cold.id, {
      session: firstCard,
      jid: g.streamingSessionJid,
    });
  }

  queue.setIpcDeliveryCommitEligibilityChecker(
    (receipt) => !g.hasUncoveredPendingMessage(receipt),
  );
  queue.setOnUnacknowledgedIpcDeliveries((_lane, receipts) => {
    replays.push(receipts.map((receipt) => receipt.cursor.id));
    g.rewindNextPullCursorToCommitted(lane);
  });
  let exitRunner!: (settled: boolean) => void;
  queue.enqueueTask(
    lane,
    'run',
    () => new Promise<boolean>((resolve) => (exitRunner = resolve)),
  );
  await tick();
  queue.registerProcess(lane, { killed: false, kill: () => true } as never, {
    containerName: null,
    groupFolder: folder,
    agentId: session,
  });
  g.advanceNextPullCursorOnly(lane, {
    timestamp: coldRow.timestamp,
    id: coldRow.id,
    sequence: coldRow.ingest_sequence,
  });

  const emit = (output: Record<string, unknown>): Promise<void> =>
    g.wrappedOnOutput({
      result: null,
      turnId: `runner-${output.inputTurnId}`,
      ...output,
    });
  const event = (input: Input, streamEvent: Record<string, unknown>) =>
    emit({ status: 'stream', inputTurnId: input.id, streamEvent });
  const receiptsOf = (input: Input) =>
    input.receipt ? { ipcReceipts: [input.receipt] } : {};

  return {
    g,
    cold,
    cards,
    lane,
    replays,
    /** The owner sends a message the warm runner takes. */
    send(): Input {
      const row = storeInput();
      const target = g.createIpcDeliveryTarget(lane, [row]);
      let receipt: IpcDeliveryReceipt | undefined;
      const sentTo = queue.sendMessage(
        lane,
        row.content,
        undefined,
        (injected) => (receipt = injected),
        lane,
        target,
      );
      expect(sentTo).toBe('sent');
      g.advanceNextPullCursorOnly(lane, target.cursor);
      const input: Input = { id: receipt!.deliveryId, row, receipt };
      input.runtime = openTurn(row);
      admit(input);
      return input;
    },
    /** A model message that writes text. */
    async text(input: Input, text: string) {
      await event(input, sdkEvent('message_start'));
      await event(input, { eventType: 'text_delta', text });
    },
    /** A model message that only calls a tool. */
    async toolOnly(input: Input) {
      await event(input, { eventType: 'status', statusText: 'requesting' });
      await event(input, sdkEvent('message_start'));
      await event(input, { eventType: 'tool_use_start', toolName: 'Bash' });
      await event(input, sdkEvent('message_stop'));
    },
    result: (input: Input, text: string, extra: Record<string, unknown> = {}) =>
      emit({
        status: 'success',
        result: text,
        sourceKind: 'sdk_final',
        finalizationReason: 'completed',
        pendingBgTasks: 0,
        inputTurnId: input.id,
        inputTurnCompleted: true,
        queryIdle: true,
        ...receiptsOf(input),
        ...extra,
      }),
    interrupted: (input: Input) =>
      emit({
        status: 'stream',
        inputTurnId: input.id,
        streamEvent: { eventType: 'status', statusText: 'interrupted' },
        queryIdle: true,
        ...receiptsOf(input),
      }),
    /** The runner process ends: the run's cleanup, then the queue's. */
    async exit() {
      await g.finishRun();
      exitRunner(!g.retryUnfinishedTurn);
      await tick();
      await tick();
    },
    repliesOf: (input: Input) =>
      db.getMessagesForTurn(lane, input.id).map((row) => ({
        content: row.content,
        kind: row.source_kind,
      })),
    /** What a restart of the service would run again. */
    unprocessed: () =>
      db
        .getMessagesSince(lane, g.lastCommittedCursor[lane] ?? EMPTY_CURSOR)
        .map((message) => message.id),
    turnOf: (input: Input) => {
      const { status, error } = store.getChannelTurnRun(input.runtime!.runId)!;
      return { status, error };
    },
  };
}

type WarmRun = Awaited<ReturnType<typeof warmRun>>;

/** The runner answers `input` the way the SDK streams an answer. */
async function answer(run: WarmRun, input: Input, text: string) {
  await run.text(input, text);
  await run.result(input, text);
}

const PARTIAL = 'interrupt_partial';
const STOP = {
  status: 'cancelled',
  error: 'Input interrupted by explicit stop',
};

describe('a proactive automation before graceful shutdown', () => {
  test('startup completes only the acknowledged channel turn and advances its own cursor', async () => {
    const im = 'telegram:1#account:bot';
    const run = await warmRun({ mode: 'proactive', im });
    const next = run.send();
    const id = crypto.randomUUID();
    const globals = {
      ...run.g,
      ...store,
      listAcknowledgedAutomationRuns: () => [
        { id, sessionJid: run.lane, inputId: run.cold.id, routeJid: im },
      ],
      rememberRecoveredAutomationRun: vi.fn(),
    };
    createRuntimeSourceHarness(globals).install(
      'repairDeliveredAutomationInputs',
    );
    expect([...globals.repairDeliveredAutomationInputs()]).toEqual([id]);
    expect(globals.rememberRecoveredAutomationRun).toHaveBeenCalledWith(id);
    expect(run.turnOf(run.cold).status).toBe('completed');
    expect(run.turnOf(next).status).toBe('running');
    expect(run.unprocessed()).toEqual([next.row.id]);
    await run.exit();
  });

  test.each(['web', 'im', 'warm', 'attachment', 'progress', 'stop', 'failure'])(
    'a %s turn only settles on a confirmed final',
    async (scenario) => {
      const run = await warmRun({
        mode: 'proactive',
        im: scenario === 'im' ? 'telegram:1' : undefined,
      });
      const id = crypto.randomUUID();
      const settled = vi.fn();
      setAutomationRuntimeService({
        runSink: {
          onRunInputStarted: vi.fn(),
          onRunDelivery: vi.fn(),
          onRunInputSettled: settled,
          isRunLive: () => true,
        },
      } as never);
      try {
        if (scenario === 'warm') await answer(run, run.cold, '前一轮');
        const input = scenario === 'warm' ? run.send() : run.cold;
        run.g.automationTurns.remember(input.id, [{ automation_run_id: id }]);
        run.g.activeTurnOutputs.recordDeliveredUtterance({
          scopeKey: run.g.agentAdmissionKey,
          inputTurnId: input.id,
          role:
            scenario === 'attachment'
              ? undefined
              : scenario === 'progress'
                ? 'progress'
                : 'final',
          text: '正式结果',
          routeJid: scenario === 'im' ? 'telegram:1' : null,
        });
        run.g.cleanShutdownExit = true;
        run.g.agentClosed = true;
        if (scenario === 'failure') run.g.hadError = true;
        if (scenario === 'stop') await run.interrupted(input);
        await run.exit();
        if (['web', 'im', 'warm'].includes(scenario)) {
          expect(settled).toHaveBeenCalledExactlyOnceWith(
            id,
            expect.objectContaining({ status: 'success' }),
          );
          expect(run.unprocessed()).toEqual([]);
          if (input.runtime) expect(run.turnOf(input).status).toBe('completed');
          expect(
            run.g.deliverProactiveTailInterruptionNotice,
          ).not.toHaveBeenCalled();
        } else {
          expect(settled).not.toHaveBeenCalledWith(
            id,
            expect.objectContaining({ status: 'success' }),
          );
        }
      } finally {
        setAutomationRuntimeService(null);
      }
    },
  );
});

describe('a turn that ends before writing any text keeps no earlier answer', () => {
  test.each([
    ['a Web session', {}],
    ['a channel without streaming cards', { im: 'telegram:1' }],
    ['a channel with streaming cards', { im: 'telegram:1', card: true }],
  ] as const)('%s, stopped or steered', async (_label, options) => {
    for (const steered of [false, true]) {
      const run = await warmRun(options);
      await answer(run, run.cold, 'The first answer.');
      const next = run.send();
      await run.toolOnly(next);
      if (steered) run.g.markSteeringInterrupt(run.lane);
      await run.interrupted(next);
      expect(run.repliesOf(next)).toEqual([]);
      // Nor does its own card show the earlier answer.
      for (const [text] of run.cards[1]?.complete.mock.calls ?? []) {
        expect(text).toBe('');
      }
      await run.exit();
      expect(run.repliesOf(next)).toEqual([]);
      expect(run.repliesOf(run.cold)).toEqual([
        { content: 'The first answer.', kind: 'sdk_final' },
      ]);
    }
  });

  test('a runner that dies there saves and sends nothing again', async () => {
    const run = await warmRun({ im: 'telegram:1' });
    await answer(run, run.cold, 'The first answer.');
    const next = run.send();
    await run.toolOnly(next);
    run.g.sendImWithRetry.mockClear();
    run.g.hadError = true;
    run.g.retryUnfinishedTurn = true;
    await run.exit();
    expect(run.repliesOf(next)).toEqual([]);
    expect(run.g.sendImWithRetry).not.toHaveBeenCalled();
  });

  test("the maintenance chatter of a compaction's continue is no answer either", async () => {
    const run = await warmRun();
    await answer(run, run.cold, 'The first answer.');
    const continued: Input = { id: 'continue-turn', row: run.cold.row };
    await run.text(continued, 'OK');
    await run.result(continued, 'OK', { sourceKind: 'auto_continue' });
    const next = run.send();
    await run.toolOnly(next);
    await run.interrupted(next);
    expect(run.repliesOf(next)).toEqual([]);
  });
});

describe('text a turn did write is kept', () => {
  test('its own partial, not the previous answer', async () => {
    const run = await warmRun();
    await answer(run, run.cold, 'The first answer.');
    const next = run.send();
    await run.text(next, 'Half of the second');
    await run.interrupted(next);
    expect(run.repliesOf(next)).toEqual([
      { content: 'Half of the second', kind: PARTIAL },
    ]);
  });

  test('the partial of a runner that dies', async () => {
    const run = await warmRun({ im: 'telegram:1' });
    await answer(run, run.cold, 'The first answer.');
    const next = run.send();
    await run.text(next, 'Half of the second');
    run.g.hadError = true;
    await run.exit();
    const [partial, ...others] = run.repliesOf(next);
    expect(others).toEqual([]);
    expect(partial.kind).toBe(PARTIAL);
    expect(partial.content).toContain('Half of the second');
    expect(partial.content).not.toContain('The first answer.');
  });

  test('a final the next turn staged while the previous one was delivered', async () => {
    const run = await warmRun();
    let next: Input | undefined;
    run.g.broadcastNewMessage.mockImplementationOnce(() => {
      next = run.send();
      expect(
        run.g.activeTurnOutputs.stage({
          scopeKey: run.g.agentAdmissionKey,
          inputTurnId: next.id,
          role: 'final',
          text: 'The second answer.',
        }).accepted,
      ).toBe(true);
    });
    await answer(run, run.cold, 'The first answer.');
    await run.interrupted(next!);
    expect(run.repliesOf(next!)).toEqual([
      { content: 'The second answer.', kind: PARTIAL },
    ]);
  });

  test.each([
    [
      'held for background work',
      { pendingBgTasks: 1 },
      {},
      'The report is ready.',
      'The report is ready.',
    ],
    [
      'cut off upstream and continued',
      { finalizationReason: 'truncated' },
      { sourceKind: 'truncation_continue' },
      'and the second half.',
      'The first part\n\n---\n\nand the second half.',
    ],
  ])('a reply %s', async (_label, hold, source, rest, whole) => {
    const run = await warmRun();
    await run.text(run.cold, 'The first part');
    await run.result(run.cold, 'The first part', {
      inputTurnCompleted: false,
      queryIdle: false,
      ...hold,
    });
    await run.text(run.cold, rest);
    await run.result(run.cold, rest, source);
    expect(run.repliesOf(run.cold)).toEqual([
      expect.objectContaining({ content: whole }),
    ]);
    const next = run.send();
    await run.toolOnly(next);
    await run.interrupted(next);
    expect(run.repliesOf(next)).toEqual([]);
  });

  test('a held reply that is stopped keeps every part it had', async () => {
    const run = await warmRun();
    await run.text(run.cold, 'The first part');
    await run.result(run.cold, 'The first part', {
      inputTurnCompleted: false,
      queryIdle: false,
      pendingBgTasks: 1,
    });
    await run.text(run.cold, 'Half of the summary');
    await run.interrupted(run.cold);
    expect(
      run
        .repliesOf(run.cold)
        .map((row) => row.content)
        .sort(),
    ).toEqual([
      'Half of the summary',
      expect.stringContaining('The first part'),
    ]);
  });
});

describe('a stopped proactive turn is consumed', () => {
  test.each([
    ['stopped', false, STOP],
    [
      'steered',
      true,
      { status: 'cancelled', error: 'Input superseded by explicit steer' },
    ],
  ])('the cold batch, %s', async (_label, steered, ended) => {
    const run = await warmRun({ mode: 'proactive', im: 'telegram:1' });
    await run.toolOnly(run.cold);
    expect(run.unprocessed()).toEqual([run.cold.id]);
    if (steered) run.g.markSteeringInterrupt(run.lane);
    await run.interrupted(run.cold);
    expect(run.unprocessed()).toEqual([]);
    expect(run.turnOf(run.cold)).toEqual(ended);
    expect(
      run.g.clearAgentProcessingIndicatorForInput,
    ).toHaveBeenCalledExactlyOnceWith(run.cold.id);
    await run.exit();
    expect(run.turnOf(run.cold)).toEqual(ended);
    expect(run.replays).toEqual([]);
  });

  test('a warm turn stopped after it is not held behind it', async () => {
    const run = await warmRun({ mode: 'proactive' });
    await run.interrupted(run.cold);
    const next = run.send();
    await run.toolOnly(next);
    await run.interrupted(next);
    expect(run.unprocessed()).toEqual([]);
    await run.exit();
    expect(run.replays).toEqual([]);
  });

  test('new input the runner had not answered still runs again', async () => {
    const run = await warmRun({ mode: 'proactive', im: 'telegram:1' });
    await run.interrupted(run.cold);
    const next = run.send();
    await run.toolOnly(next);
    run.g.hadError = true;
    run.g.retryUnfinishedTurn = true;
    await run.exit();
    expect(run.unprocessed()).toEqual([next.row.id]);
    expect(run.replays).toEqual([[next.row.id]]);
    expect(run.turnOf(next).status).toBe('retry_wait');
  });

  test('inputs merged with the cold batch end with it, and nothing after them', async () => {
    const run = await warmRun({ mode: 'proactive', im: 'telegram:1' });
    // Piped while the runner booted: its first turn is named after them.
    const merged = run.send();
    const later = run.send();
    await run.toolOnly(merged);
    await run.interrupted(merged);
    expect(run.unprocessed()).toEqual([later.row.id]);
    expect(run.turnOf(run.cold)).toEqual(STOP);
    expect(run.turnOf(merged)).toEqual(STOP);
    expect(run.turnOf(later).status).toBe('running');
  });

  test.each(['cold', 'warm'])(
    'a %s turn waiting for its retry is not passed by a later stop',
    async (which) => {
      const run = await warmRun({ mode: 'proactive', im: 'telegram:1' });
      if (which === 'warm') await run.result(run.cold, '');
      const failed = which === 'warm' ? run.send() : run.cold;
      run.g.completeAgentChannelRuntimesForOutput.mockResolvedValueOnce(false);
      await expect(run.result(failed, '')).rejects.toThrow(
        'host_turn_settlement_failed',
      );
      const next = run.send();
      await run.toolOnly(next);
      await run.interrupted(next);
      await run.exit();
      expect(run.unprocessed()).toEqual([failed.row.id, next.row.id]);
      // Open Turns: a retry of this batch is not skipped as already ended.
      expect(run.turnOf(failed).status).toBe('retry_wait');
      expect(run.turnOf(next).status).toBe('retry_wait');
    },
  );

  test('a message it had already sent is not followed by a failure notice', async () => {
    const run = await warmRun({ mode: 'proactive', im: 'telegram:1' });
    run.g.activeTurnOutputs.recordDeliveredUtterance({
      scopeKey: run.g.agentAdmissionKey,
      inputTurnId: run.cold.id,
      role: 'final',
      text: 'Already sent.',
    });
    await run.interrupted(run.cold);
    expect(run.turnOf(run.cold)).toEqual(STOP);
    await run.exit();
    expect(run.g.deliverProactiveTailInterruptionNotice).not.toHaveBeenCalled();
  });

  test('a turn that failed after sending one still gets the notice', async () => {
    const run = await warmRun({ mode: 'proactive', im: 'telegram:1' });
    run.g.activeTurnOutputs.recordDeliveredUtterance({
      scopeKey: run.g.agentAdmissionKey,
      inputTurnId: run.cold.id,
      role: 'final',
      text: 'Already sent.',
    });
    run.g.hadError = true;
    await run.exit();
    expect(run.g.deliverProactiveTailInterruptionNotice).toHaveBeenCalledOnce();
  });
});

describe('a stopped turn says nothing about the turns after it', () => {
  test.each([
    ['a Web session', false, {}],
    ['a Web session, steered', true, {}],
    ['a channel', false, { im: 'telegram:1' }],
    ['a channel with cards', false, { im: 'telegram:1', card: true }],
  ] as const)(
    '%s: a runner that dies keeps what a later turn wrote',
    async (_label, steered, options) => {
      const run = await warmRun(options);
      await run.text(run.cold, 'Half of the first');
      if (steered) run.g.markSteeringInterrupt(run.lane);
      await run.interrupted(run.cold);
      const next = run.send();
      await run.text(next, 'Half of the second');
      run.g.hadError = true;
      run.g.retryUnfinishedTurn = true;
      await run.exit();
      expect(run.repliesOf(run.cold)).toEqual([
        { content: 'Half of the first', kind: PARTIAL },
      ]);
      const [partial, ...others] = run.repliesOf(next);
      expect(others).toEqual([]);
      expect(partial.kind).toBe(PARTIAL);
      expect(partial.content).toContain('Half of the second');
      // It failed, nobody stopped it: it runs again.
      expect(run.unprocessed()).toEqual([next.row.id]);
      expect(run.replays).toEqual([[next.row.id]]);
      if (next.runtime) expect(run.turnOf(next).status).toBe('retry_wait');
    },
  );

  test('nor does a recalled one', async () => {
    const run = await warmRun({ im: 'telegram:1' });
    await run.text(run.cold, 'Half of the first');
    await run.g.settleAgentRecalledInput(run.cold.id);
    const next = run.send();
    await run.text(next, 'Half of the second');
    run.g.hadError = true;
    await run.exit();
    expect(run.repliesOf(run.cold)).toEqual([]);
    expect(run.repliesOf(next)).toEqual([
      expect.objectContaining({
        content: expect.stringContaining('Half of the second'),
        kind: PARTIAL,
      }),
    ]);
  });

  test('a later turn whose runner a steer closed keeps its partial', async () => {
    const run = await warmRun();
    await run.text(run.cold, 'Half of the first');
    await run.interrupted(run.cold);
    const next = run.send();
    await run.text(next, 'Half of the second');
    // What a runner close resolved as a clean steer sets.
    run.g.runnerClosedBySteer = true;
    run.g.agentStreamInterrupted = true;
    run.g.agentStreamSteered = true;
    run.g.commitCursor(next.id);
    await run.exit();
    expect(run.repliesOf(next)).toEqual([
      { content: 'Half of the second', kind: PARTIAL },
    ]);
  });

  test('a stop that came after the answer does not mark a later turn stopped', async () => {
    const run = await warmRun({ im: 'telegram:1', card: true });
    await answer(run, run.cold, 'The first answer.');
    await run.interrupted(run.cold);
    const next = run.send();
    const markStopped = vi.spyOn(next.runtime!, 'markExplicitStopRequested');
    await run.text(next, 'Half of the second');
    // The runner is drained mid-turn; the input is retried.
    run.g.agentClosed = true;
    run.g.retryUnfinishedTurn = true;
    await run.exit();
    // Startup repair cancels a Turn whose card carries that mark.
    expect(markStopped).not.toHaveBeenCalled();
    expect(run.cards[1].abort).toHaveBeenCalledExactlyOnceWith(
      '连接已切换，正在重试',
    );
    expect(run.turnOf(next).status).toBe('retry_wait');
  });

  test('a proactive turn that fails later is not recorded as stopped', async () => {
    const run = await warmRun({ mode: 'proactive' });
    await run.toolOnly(run.cold);
    await run.interrupted(run.cold);
    const next = run.send();
    await run.toolOnly(next);
    run.g.keepProactiveProgress.mockClear();
    run.g.turnTraces.inputsWithProgress = () => [next.id];
    run.g.hadError = true;
    run.g.retryUnfinishedTurn = true;
    await run.exit();
    expect(run.g.keepProactiveProgress).toHaveBeenCalledExactlyOnceWith(
      next.id,
      'failed',
    );
  });

  test('the stopped turn itself is still saved once when the runner exits', async () => {
    const run = await warmRun({ im: 'telegram:1' });
    await run.text(run.cold, 'Half of the first');
    await run.interrupted(run.cold);
    // Queued behind it, never started.
    const next = run.send();
    run.g.hadError = true;
    await run.exit();
    expect(run.repliesOf(run.cold)).toEqual([
      { content: 'Half of the first', kind: PARTIAL },
    ]);
    expect(run.repliesOf(next)).toEqual([]);
  });
});
