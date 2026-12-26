/**
 * An automation run whose final is nothing but `<internal>` blocks ("nothing
 * to report"), run through the production handleAgentOutput of
 * processAgentConversation with its real settlement chain
 * (completeAgentChannelRuntimesForOutput → markAgentOutputSettled → the
 * session's AutomationTurnTracker). Run from source with explicit
 * dependencies (see helpers/runtime-source.ts); nothing here boots the server.
 */
import crypto from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';

import type { AutomationRunOutcome } from '../src/automation-contract.js';
import * as ledger from '../src/automation-run-ledger.js';
import { resolveContainerOutputInputTurnId } from '../src/channel-output-correlation.js';
import * as replySource from '../src/channel-reply-source.js';
import { channelTurnScope } from '../src/channel-turn-registry.js';
import { getChannelType } from '../src/im-channel.js';
import { InputUsageProjection } from '../src/input-usage-projection.js';
import * as replyDelivery from '../src/reply-delivery.js';
import { stripRedundantCompletionPreamble } from '../src/reply-finalization.js';
import { hasUnfinishedProactiveOutput } from '../src/turn-outcome.js';
import { TurnOutputCoordinator } from '../src/turn-output-coordinator.js';
import * as interactionRuntime from '../src/workspace-interaction-runtime.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { isInternalOnlyAgentOutput, isSystemMaintenanceNoise } =
  await import('../src/utils.js');
const { stripAgentInternalTags } = await import('../src/utils.js');

const WORKSPACE = 'web:patrol';
const SESSION_ID = 'run-session';
const LANE = `${WORKSPACE}#agent:${SESSION_ID}`;
const INPUT = 'automation-run-input';
const WARM_DELIVERY = 'delivery-2';
const IM = 'telegram:1';

interface TurnOptions {
  /** `automation`: a session the automation opened for its runs. */
  sessionSourceKind?: 'automation' | 'manual';
  /** The input is an automation run's (default) or a person's. */
  automationInput?: boolean;
  interactionMode?: 'assistant' | 'proactive';
  /** The IM route this input answers on, when it has one. */
  replySourceImJid?: string | null;
  /** The input was piped to a warm runner: its turn id is the delivery id. */
  warm?: boolean;
}

function sessionTurn(options: TurnOptions = {}) {
  const {
    sessionSourceKind = 'automation',
    automationInput = true,
    interactionMode = 'assistant',
    replySourceImJid = null,
    warm = false,
  } = options;
  // A cold start names the turn after its last message; a piped input after
  // its delivery.
  const turnId = warm ? WARM_DELIVERY : INPUT;
  // The ledger settles a run once per process: every turn gets its own run.
  const runId = `run-${crypto.randomUUID()}`;
  const settled: Array<[string, AutomationRunOutcome]> = [];
  ledger.setAutomationRuntimeService({
    runSink: {
      onRunInputStarted: () => {},
      onRunInputSettled: (id: string, outcome: AutomationRunOutcome) =>
        settled.push([id, outcome]),
      isRunSilenced: () => false,
      isRunLive: () => true,
    },
  } as unknown as Parameters<typeof ledger.setAutomationRuntimeService>[0]);

  const queue = {
    closeStdin: vi.fn(),
    markRunnerActivity: vi.fn(),
    markRunnerQueryIdle: vi.fn(),
    markRunnerBackgroundHold: vi.fn(),
    markRunnerServingQuery: vi.fn(),
  };
  const commitCursor = vi.fn();
  const storeMessageDirect = vi.fn(() => 'stored-message');
  const broadcastNewMessage = vi.fn();
  const broadcastStreamEvent = vi.fn();
  const sendImWithRetry = vi.fn(async () => true);
  const clearStreamingSnapshot = vi.fn();
  const agentInputUsageProjection = new InputUsageProjection(INPUT);
  if (warm) agentInputUsageProjection.admit(turnId);
  // send_message deliveries of the turn are counted here.
  const coordinator = new TurnOutputCoordinator();
  const scopes = new Map<string, unknown>();
  if (replySourceImJid) {
    scopes.set(turnId, {
      sourceJid: replySourceImJid,
      token: 'scope-token',
      turnRunId: 'turn-run',
    });
  }
  const globals: Record<string, unknown> = {
    ...replyDelivery,
    ...interactionRuntime,
    ...replySource,
    crypto,
    getChannelType,
    channelTurnScope,
    hasUnfinishedProactiveOutput,
    resolveContainerOutputInputTurnId,
    stripAgentInternalTags,
    isInternalOnlyAgentOutput,
    isSystemMaintenanceNoise,
    stripRedundantCompletionPreamble,
    chatJid: WORKSPACE,
    virtualChatJid: LANE,
    virtualJid: LANE,
    agentId: SESSION_ID,
    agent: { kind: 'conversation', source_kind: sessionSourceKind },
    effectiveGroup: { folder: 'patrol' },
    agentProfile: undefined,
    ASSISTANT_NAME: 'Assistant',
    lastProcessed: { id: INPUT },
    missedMessages: [],
    interactionMode,
    teamRole: null,
    replySourceImJid,
    initialAgentReplySourceImJid: replySourceImJid,
    currentAgentSessionId: 'sdk-session',
    activeAgentInputTurnId: INPUT,
    agentBuilderScope: 'scope',
    promoteNextDeliveredBatch: vi.fn(),
    admittedWarmAgentInputs: new Map(),
    agentChannelOutboxScopesByInput: scopes,
    agentChannelTurnRuntimes: new Map(),
    rejectedAgentInputTurns: new Set(),
    healthyAgentCompletedInputTurns: new Set<string>(),
    agentStreamingSessionsByInput: new Map(),
    agentReplySentByInput: new Map(),
    agentAnyReplyProjectedByInput: new Map(),
    agentGenuineReplyDeliveredByInput: new Map(),
    agentPhysicalDeliveryAckByInput: new Map(),
    agentNonTerminalDeliveryAckByInput: new Map(),
    agentTurnOutputCoordinators: new Map([[turnId, coordinator]]),
    agentInputUsageProjection,
    heldAgentParts: [],
    heldAgentDbTurnId: null,
    heldAgentDbMsgId: null,
    heldAgentBaseText: () => '',
    activeAgentWorkflowRuns: [],
    completedAgentWorkflowRuns: [],
    agentStreamingSession: undefined,
    agentStreamingAccText: '',
    activeAgentDurableCardLifecycle: undefined,
    lastAgentReplyText: undefined,
    hadError: false,
    retryUnfinishedTurn: false,
    agentProviderFailoverPending: false,
    queue,
    commitCursor,
    clearStreamingSnapshot,
    broadcastStreamEvent,
    broadcastNewMessage,
    sendImWithRetry,
    storeMessageDirect,
    ensureChatExists: vi.fn(),
    resetIdleTimer: vi.fn(),
    clearAgentProcessingIndicatorForInput: vi.fn(async () => {}),
    keepProactiveProgress: vi.fn(),
    finalizeProactiveAgentOutputCoordinators: vi.fn(),
    persistProactiveTurnTrace: vi.fn(),
    logSuppressedProactiveFinal: vi.fn(),
    getUncertainChannelOutboxForTurn: () => undefined,
    getFailedChannelOutboxForTurn: () => undefined,
    isProviderQuotaControlOutput: () => false,
    bindRunnerActiveIpcCoverage: vi.fn(),
    steeringTransitions: { shouldSuppressOutput: () => false },
    takeRecallStop: () => undefined,
    agentRecallSuppression: false,
    agentRecalledInputIds: new Set(),
    activateAgentProjectionForInput: vi.fn(async () => {}),
    broadcastContextUsage: vi.fn(async () => {}),
    turnTraces: { persist: vi.fn(() => false) },
    webTurnPushNotice: vi.fn(() => null),
    notifyWebTurn: vi.fn(),
    getAgent: () => ({ title_source: 'manual' }),
    extractLocalImImagePaths: () => [],
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    AutomationTurnTracker: ledger.AutomationTurnTracker,
  };
  const harness = createRuntimeSourceHarness(globals);
  // The session's own tracker: settling a run of a run session releases its
  // runner.
  harness.install('automationTurns', 'processAgentConversation');
  const automationTurns = globals.automationTurns as InstanceType<
    typeof ledger.AutomationTurnTracker
  >;
  if (automationInput) {
    automationTurns.remember(turnId, [
      { source_kind: 'automation_prompt', automation_run_id: runId },
    ]);
  }
  harness.install('markAgentOutputSettled', 'processAgentConversation');
  harness.install(
    'completeAgentChannelRuntimesForOutput',
    'processAgentConversation',
  );
  harness.install('agentScopeForOutput', 'processAgentConversation');
  harness.install('handleAgentOutput', 'processAgentConversation');
  const emit = globals.handleAgentOutput as (
    output: Record<string, unknown>,
  ) => Promise<void>;
  return {
    emit,
    turnId,
    coordinator,
    runId,
    settled,
    queue,
    commitCursor,
    storeMessageDirect,
    broadcastNewMessage,
    broadcastStreamEvent,
    sendImWithRetry,
    clearStreamingSnapshot,
    globals,
  };
}

function finalOutput(result: string, extra: Record<string, unknown> = {}) {
  return {
    status: 'success',
    result,
    sourceKind: 'sdk_final',
    finalizationReason: 'completed',
    inputTurnId: INPUT,
    inputTurnCompleted: true,
    pendingBgTasks: 0,
    sdkMessageUuid: 'sdk-final-1',
    ...extra,
  };
}

const NOTHING_TO_REPORT = '<internal>本小时无事</internal>';

describe('an automation run that ends with only <internal> blocks', () => {
  test('settles at once as a quiet success, commits its input and releases the run session runner', async () => {
    const turn = sessionTurn();
    await turn.emit(finalOutput(NOTHING_TO_REPORT));

    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: null, silent: true }],
    ]);
    expect(turn.commitCursor).toHaveBeenCalledExactlyOnceWith(INPUT);
    // A run session does not keep a warm runner once its run has settled.
    expect(turn.queue.closeStdin).toHaveBeenCalledExactlyOnceWith(LANE);
    // Nothing is said anywhere: no transcript message, no IM send.
    expect(turn.storeMessageDirect).not.toHaveBeenCalled();
    expect(turn.broadcastNewMessage).not.toHaveBeenCalled();
    expect(turn.sendImWithRetry).not.toHaveBeenCalled();
    // The Web learns that the turn is over.
    expect(turn.clearStreamingSnapshot).toHaveBeenCalledWith(LANE);
    expect(turn.broadcastStreamEvent).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE,
      expect.objectContaining({
        eventType: 'status',
        statusText: 'idle',
        inputTurnId: INPUT,
      }),
      SESSION_ID,
    );
    expect(turn.globals.hadError).toBe(false);
  });

  test('a late duplicate of the same final settles nothing twice', async () => {
    const turn = sessionTurn();
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toHaveLength(1);
    expect(turn.queue.closeStdin).toHaveBeenCalledTimes(1);
  });

  test('in a bound user session the run settles the same way and the runner stays warm', async () => {
    const turn = sessionTurn({ sessionSourceKind: 'manual' });
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: null, silent: true }],
    ]);
    expect(turn.commitCursor).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(turn.queue.closeStdin).not.toHaveBeenCalled();
  });

  test('in a proactive session the run ends quietly instead of recording the blocks as its result', async () => {
    const turn = sessionTurn({ interactionMode: 'proactive' });
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: null, silent: true }],
    ]);
    expect(turn.commitCursor).toHaveBeenCalledExactlyOnceWith(INPUT);
  });

  test('an input piped to a warm runner settles under its delivery id', async () => {
    const turn = sessionTurn({ sessionSourceKind: 'manual', warm: true });
    await turn.emit(
      finalOutput(NOTHING_TO_REPORT, {
        inputTurnId: WARM_DELIVERY,
        ipcReceipts: [
          {
            deliveryId: WARM_DELIVERY,
            chatJid: LANE,
            cursor: { timestamp: 't', id: 'automation-run-piped' },
          },
        ],
      }),
    );
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: null, silent: true }],
    ]);
    expect(turn.commitCursor).toHaveBeenCalledExactlyOnceWith(WARM_DELIVERY);
  });
});

describe('a run that spoke through send_message before its <internal>-only final', () => {
  test('settles at once as an ordinary success: not quiet, so it is unread and announced', async () => {
    const turn = sessionTurn();
    // A patrol raising one finding with send_message, then ending silently.
    turn.coordinator.recordDeliveredUtterance({ role: 'separate' });
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: null }],
    ]);
    expect(turn.commitCursor).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(turn.queue.closeStdin).toHaveBeenCalledExactlyOnceWith(LANE);
  });

  test('the same in a proactive session, and the blocks are still not its result', async () => {
    const turn = sessionTurn({ interactionMode: 'proactive' });
    turn.coordinator.recordDeliveredUtterance({ role: 'final' });
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: null }],
    ]);
  });
});

describe('finals the quiet settlement leaves alone', () => {
  test('a visible answer is recorded as the result and is not quiet', async () => {
    const turn = sessionTurn();
    await turn.emit(
      finalOutput('<internal>核对完毕</internal>通过 1 条改名申请'),
    );
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: '通过 1 条改名申请' }],
    ]);
    expect(turn.storeMessageDirect).toHaveBeenCalledTimes(1);
    expect(turn.commitCursor).toHaveBeenCalledWith(INPUT);
  });

  test('a result the runner still holds for background tasks is not a final', async () => {
    const turn = sessionTurn();
    await turn.emit(
      finalOutput(NOTHING_TO_REPORT, {
        inputTurnCompleted: false,
        pendingBgTasks: 1,
      }),
    );
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
    expect(turn.queue.closeStdin).not.toHaveBeenCalled();
  });

  test('a completed turn that still has background tasks is not a final', async () => {
    const turn = sessionTurn();
    await turn.emit(finalOutput(NOTHING_TO_REPORT, { pendingBgTasks: 1 }));
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
  });

  test('a turn with a held checkpoint on display is left to close that checkpoint', async () => {
    // Visible text was held for background tasks earlier in the turn; the
    // quiet settlement would leave its "tasks running" note behind.
    const turn = sessionTurn();
    turn.globals.heldAgentDbMsgId = 'held-message';
    turn.globals.heldAgentParts = ['先看榜单…'];
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
  });

  test('a truncated result is not a final', async () => {
    const turn = sessionTurn();
    await turn.emit(
      finalOutput(NOTHING_TO_REPORT, { finalizationReason: 'truncated' }),
    );
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
  });

  test('empty blocks are not a deliberate final', async () => {
    const turn = sessionTurn();
    await turn.emit(finalOutput('<internal></internal>'));
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
  });

  test("a person's turn that ends with only <internal> blocks is handled as before: nothing is settled here", async () => {
    // Unchanged on purpose. Such a turn had no settlement before automations
    // existed either; the quiet settlement is for automation runs only.
    const turn = sessionTurn({
      sessionSourceKind: 'manual',
      automationInput: false,
    });
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
    expect(turn.storeMessageDirect).not.toHaveBeenCalled();
    expect(turn.broadcastStreamEvent).not.toHaveBeenCalled();
    expect(turn.queue.closeStdin).not.toHaveBeenCalled();
  });

  test('a run answering on an IM route is left to that route: its Turn and card are not closed here', async () => {
    const turn = sessionTurn({
      sessionSourceKind: 'manual',
      replySourceImJid: IM,
    });
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
    expect(turn.sendImWithRetry).not.toHaveBeenCalled();
  });
});

describe('AutomationTurnTracker.markSilent', () => {
  function tracker() {
    const settled: AutomationRunOutcome[] = [];
    ledger.setAutomationRuntimeService({
      runSink: {
        onRunInputStarted: () => {},
        onRunInputSettled: (_runId: string, outcome: AutomationRunOutcome) =>
          settled.push(outcome),
        isRunSilenced: () => false,
        isRunLive: () => true,
      },
    } as unknown as Parameters<typeof ledger.setAutomationRuntimeService>[0]);
    return { turns: new ledger.AutomationTurnTracker(), settled };
  }
  const input = (runId: string) => [
    { source_kind: 'automation_prompt', automation_run_id: runId },
  ];

  test('only the marked turn succeeds quietly', () => {
    const { turns, settled } = tracker();
    turns.remember('t-quiet', input(`quiet-${crypto.randomUUID()}`));
    turns.remember('t-loud', input(`loud-${crypto.randomUUID()}`));
    turns.markSilent('t-quiet');
    turns.settleSuccess('t-quiet');
    turns.settleSuccess('t-loud');
    expect(settled).toEqual([
      { status: 'success', resultText: null, silent: true },
      { status: 'success', resultText: null },
    ]);
  });

  test('a turn without a run cannot be marked, and a requeued input forgets the mark', () => {
    const { turns, settled } = tracker();
    turns.markSilent('no-run');
    turns.settleSuccess('no-run');
    expect(settled).toEqual([]);

    const runId = `requeued-${crypto.randomUUID()}`;
    turns.remember('t-1', input(runId));
    turns.markSilent('t-1');
    turns.forget('t-1');
    turns.remember('t-1', input(runId));
    turns.settleSuccess('t-1');
    expect(settled).toEqual([{ status: 'success', resultText: null }]);
  });
});
