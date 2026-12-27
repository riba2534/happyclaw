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
import {
  closeStreamingSessionWithoutAnswer,
  getChannelType,
} from '../src/im-channel.js';
import { InputUsageProjection } from '../src/input-usage-projection.js';
import { QQStreamingController } from '../src/qq-streaming-card.js';
import * as replyDelivery from '../src/reply-delivery.js';
import { stripRedundantCompletionPreamble } from '../src/reply-finalization.js';
import { hasUnfinishedProactiveOutput } from '../src/turn-outcome.js';
import {
  TelegramStreamingController,
  TELEGRAM_STREAM_UPDATE_INTERVAL_MS,
} from '../src/telegram-streaming.js';
import {
  ActiveTurnOutputRegistry,
  TurnOutputCoordinator,
} from '../src/turn-output-coordinator.js';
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
  const onRunDelivery = vi.fn();
  ledger.setAutomationRuntimeService({
    runSink: {
      onRunDelivery,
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
    closeStreamingSessionWithoutAnswer,
    unregisterStreamingSession: vi.fn(),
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
    agentInterruptedInputId: null,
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
    onRunDelivery,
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

describe('a run that staged its answer with send_message (no delivery_role)', () => {
  // In Assistant mode an omitted role is `final`: the text is staged on the
  // turn, not sent, and used to be dropped for the internal-only SDK final.
  test('the staged answer is the reply and the result, not a quiet success', async () => {
    const turn = sessionTurn();
    turn.coordinator.stageMessage('final', '发现 2 处异常');
    await turn.emit(finalOutput('<internal>已汇报</internal>'));
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: '发现 2 处异常' }],
    ]);
    expect(turn.storeMessageDirect).toHaveBeenCalledTimes(1);
    expect(turn.storeMessageDirect.mock.calls[0]).toContain('发现 2 处异常');
    expect(turn.commitCursor).toHaveBeenCalledWith(INPUT);
  });

  test('on an IM route it is delivered there', async () => {
    const turn = sessionTurn({
      sessionSourceKind: 'manual',
      replySourceImJid: IM,
    });
    turn.coordinator.stageMessage('final', '发现 2 处异常');
    await turn.emit(finalOutput('<internal>已汇报</internal>'));
    expect(turn.sendImWithRetry).toHaveBeenCalledExactlyOnceWith(
      IM,
      '发现 2 处异常',
      [],
      expect.objectContaining({ scopeToken: 'scope-token' }),
    );
    expect(turn.onRunDelivery).toHaveBeenCalledExactlyOnceWith(turn.runId, {
      routeJid: IM,
    });
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: '发现 2 处异常' }],
    ]);
  });
});

describe('a run answering on an IM route that ends with only <internal> blocks', () => {
  function imTurn(card?: Record<string, unknown>) {
    const turn = sessionTurn({
      sessionSourceKind: 'manual',
      replySourceImJid: IM,
    });
    const runtime = {
      runId: 'turn-run',
      markFinalizing: vi.fn(() => true),
      complete: vi.fn((_result: unknown) => true),
      dispose: vi.fn(),
    };
    const runtimes = turn.globals.agentChannelTurnRuntimes as Map<
      string,
      unknown
    >;
    runtimes.set(INPUT, runtime);
    if (card) {
      (turn.globals.agentStreamingSessionsByInput as Map<string, unknown>).set(
        INPUT,
        { session: card, jid: `${IM}#agent:${SESSION_ID}` },
      );
      turn.globals.agentStreamingSession = card;
    }
    return { ...turn, runtime, runtimes };
  }
  const liveCard = () => ({
    isActive: () => true,
    append: vi.fn(),
    complete: vi.fn(async (_text: string) => {}),
    dispose: vi.fn(),
  });

  test('closes its channel Turn as silent at once, and says nothing in the chat', async () => {
    const turn = imTurn();
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: null, silent: true }],
    ]);
    expect(turn.runtime.complete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ replyDelivered: false, silent: true }),
    );
    expect(turn.runtimes.size).toBe(0);
    expect(turn.commitCursor).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(turn.sendImWithRetry).not.toHaveBeenCalled();
    expect(turn.storeMessageDirect).not.toHaveBeenCalled();
    expect(turn.globals.hadError).toBe(false);
  });

  test('its live card is closed without the streamed blocks', async () => {
    const card = liveCard();
    const turn = imTurn(card);
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(card.append).toHaveBeenCalledExactlyOnceWith('');
    expect(card.complete).toHaveBeenCalledExactlyOnceWith('');
    expect(card.dispose).toHaveBeenCalled();
    expect(turn.globals.agentStreamingSession).toBeUndefined();
    expect(turn.settled).toHaveLength(1);
  });

  test('a card that refuses to close does not keep the run open', async () => {
    const card = liveCard();
    card.complete.mockRejectedValueOnce(new Error('card update refused'));
    const turn = imTurn(card);
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.runtime.complete).toHaveBeenCalledTimes(1);
    expect(turn.settled).toHaveLength(1);
  });

  test("a person's turn there still owes its reply", async () => {
    const turn = sessionTurn({
      sessionSourceKind: 'manual',
      automationInput: false,
      replySourceImJid: IM,
    });
    await turn.emit(finalOutput(NOTHING_TO_REPORT));
    expect(turn.commitCursor).not.toHaveBeenCalled();
  });
});

describe('what a proactive run records as its result', () => {
  test('never the <internal> part of its final: notices send the result on', async () => {
    const turn = sessionTurn({ interactionMode: 'proactive' });
    await turn.emit(
      finalOutput('<internal>名单里有张三</internal>通过 1 条改名申请'),
    );
    expect(turn.settled).toEqual([
      [turn.runId, { status: 'success', resultText: '通过 1 条改名申请' }],
    ]);
  });
});

describe('the route a quiet run holds back', () => {
  test('is known to the media tools, and open only while the escalated run is unsettled', () => {
    const silenced = { value: true };
    ledger.setAutomationRuntimeService({
      runSink: {
        onRunInputStarted: () => {},
        onRunInputSettled: () => {},
        isRunSilenced: () => silenced.value,
        isRunLive: () => true,
      },
    } as unknown as Parameters<typeof ledger.setAutomationRuntimeService>[0]);
    const automationTurns = new ledger.AutomationTurnTracker();
    const inputs = [
      {
        source_kind: 'automation_prompt',
        automation_run_id: `run-${crypto.randomUUID()}`,
      },
    ];
    automationTurns.remember(INPUT, inputs);
    expect(automationTurns.holdReplyRoute(INPUT, inputs, IM)).toBeNull();

    const registry = new ActiveTurnOutputRegistry();
    const globals: Record<string, unknown> = {
      ...replySource,
      automationTurns,
      activeTurnOutputs: registry,
      agentAdmissionKey: 'scope',
      agentTurnOutputCoordinators: new Map(),
      admittedWarmAgentInputs: new Map(),
      lastProcessed: { id: INPUT },
      initialAgentReplySourceImJid: null,
      interactionMode: 'assistant',
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install(
      'bindAgentTurnOutputCoordinator',
      'processAgentConversation',
    );
    const bind = globals.bindAgentTurnOutputCoordinator as (id: string) => void;
    bind(INPUT);
    bind('another-input');

    const held = () => registry.heldImRouteOf('scope', INPUT);
    expect(held()).toEqual({ routeJid: IM, open: false });
    silenced.value = false;
    expect(held()).toEqual({ routeJid: IM, open: true });
    // A file that comes after the run settled does not reach the chat.
    automationTurns.settleSuccess(INPUT);
    expect(held()).toEqual({ routeJid: IM, open: false });
    expect(registry.heldImRouteOf('scope', 'another-input')).toBeUndefined();
  });
});

describe('closing a live presentation without an answer', () => {
  test('Telegram removes its progress message and never sends the draft', async () => {
    vi.useFakeTimers();
    try {
      const transport = {
        send: vi.fn(async () => 7),
        edit: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
      };
      const shown = new TelegramStreamingController(transport);
      shown.append(NOTHING_TO_REPORT);
      await vi.advanceTimersByTimeAsync(TELEGRAM_STREAM_UPDATE_INTERVAL_MS);
      expect(transport.send).toHaveBeenCalledTimes(1);
      await closeStreamingSessionWithoutAnswer(shown, 'telegram');
      expect(transport.delete).toHaveBeenCalledWith(7);

      const unseen = new TelegramStreamingController(transport);
      unseen.append(NOTHING_TO_REPORT);
      await closeStreamingSessionWithoutAnswer(unseen, 'telegram');
      expect(transport.send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('an unpublished Feishu card is not created by closing it', async () => {
    const idle = {
      isActive: () => false,
      append: vi.fn(),
      complete: vi.fn(),
      dispose: vi.fn(),
    };
    await closeStreamingSessionWithoutAnswer(idle as never, 'feishu');
    expect(idle.append).not.toHaveBeenCalled();
    expect(idle.complete).not.toHaveBeenCalled();
    expect(idle.dispose).toHaveBeenCalledTimes(1);
  });

  test('a QQ draft, which can only be extended, is left as it is', async () => {
    const session = Object.assign(
      Object.create(QQStreamingController.prototype),
      {
        isActive: () => true,
        append: vi.fn(),
        complete: vi.fn(async () => {}),
        dispose: vi.fn(),
      },
    );
    await closeStreamingSessionWithoutAnswer(session, 'qq');
    expect(session.append).not.toHaveBeenCalled();
    expect(session.complete).toHaveBeenCalledExactlyOnceWith('');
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

  test('an answer swallowed by an unclosed block is not a deliberate silence', async () => {
    const turn = sessionTurn();
    await turn.emit(
      finalOutput(
        '<internal>核对名单\n发现 2 处异常\n<internal>已汇报</internal>',
      ),
    );
    expect(turn.settled).toEqual([]);
    expect(turn.commitCursor).not.toHaveBeenCalled();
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
