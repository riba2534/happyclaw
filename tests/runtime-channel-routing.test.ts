import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import * as replyDelivery from '../src/reply-delivery.js';
import * as interactionRuntime from '../src/workspace-interaction-runtime.js';
import * as channelInteraction from '../src/channel-interaction-mode.js';
import { channelConversationJid } from '../src/channel-address.js';
import * as replySource from '../src/channel-reply-source.js';
import { resolveContainerOutputInputTurnId } from '../src/channel-output-correlation.js';
import { stripRedundantCompletionPreamble } from '../src/reply-finalization.js';
import { TurnOutputCoordinator } from '../src/turn-output-coordinator.js';
import { InputUsageProjection } from '../src/input-usage-projection.js';
import { hasUnfinishedProactiveOutput } from '../src/turn-outcome.js';
import { getChannelType } from '../src/im-channel.js';
import { channelTurnScope } from '../src/channel-turn-registry.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';
import type { NewMessage } from '../src/types.js';

const paths = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/config.js', async (importOriginal) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  paths.root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'runtime-channel-routing-'),
  );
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
const { stripAgentInternalTags } = await import('../src/utils.js');
const OLD_IM = 'feishu:previous';

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(paths.root, { recursive: true, force: true });
});

function makeOutputRuntime() {
  const chatJid = `web:routing-${crypto.randomUUID()}`;
  const virtualChatJid = `${chatJid}#agent:session`;
  const inputId = 'warm-web-input';
  const scopeByInput = new Map();
  const admissions = new Map([[inputId, { imJid: null }]]);
  const coordinators = new Map([[inputId, new TurnOutputCoordinator()]]);
  const sendImWithRetry = vi.fn(async () => true);
  const broadcastNewMessage = vi.fn();
  const commitCursor = vi.fn();
  const inputUsageProjection = new InputUsageProjection('initial-im-input');
  inputUsageProjection.admit(inputId);
  const agentInputUsageProjection = new InputUsageProjection(
    'initial-im-input',
  );
  agentInputUsageProjection.admit(inputId);
  const globals: Record<string, any> = {
    inputUsageProjection,
    agentInputUsageProjection,
    ...replyDelivery,
    ...interactionRuntime,
    ...replySource,
    // The Web projection and the turn traces are covered by their own tests.
    resolveProcessVisibility: () => 'full',
    turnTraces: {
      observe: vi.fn(),
      persist: vi.fn(() => false),
      discard: vi.fn(),
    },
    persistProactiveTurnTrace: vi.fn(),
    // The context ring has its own tests.
    broadcastContextUsage: vi.fn(),
    crypto,
    getChannelType,
    channelTurnScope,
    resolveContainerOutputInputTurnId,
    stripAgentInternalTags,
    stripRedundantCompletionPreamble,
    chatJid,
    virtualChatJid,
    virtualJid: virtualChatJid,
    agentId: 'session',
    agent: { kind: 'conversation' },
    group: { name: 'Routing fixture' },
    effectiveGroup: { folder: 'routing-fixture' },
    ASSISTANT_NAME: 'Assistant',
    lastProcessed: { id: 'initial-im-input' },
    initialReplySourceImJid: OLD_IM,
    initialAgentReplySourceImJid: OLD_IM,
    replySourceImJid: OLD_IM,
    interactionMode: 'assistant',
    directImReply: false,
    activeSessionId: 'sdk-session',
    currentAgentSessionId: 'sdk-session',
    activeAgentInputTurnId: inputId,
    admittedWarmMainInputs: admissions,
    admittedWarmAgentInputs: admissions,
    channelOutboxScopesByInput: scopeByInput,
    agentChannelOutboxScopesByInput: scopeByInput,
    rejectedChannelInputTurns: new Set(),
    rejectedAgentInputTurns: new Set(),
    healthyCompletedInputTurns: new Set(),
    healthyAgentCompletedInputTurns: new Set(),
    proactiveTailNoticesDelivered: new Set(),
    proactiveAgentTailNoticesDelivered: new Set(),
    channelStreamingSessionsByInput: new Map(),
    agentStreamingSessionsByInput: new Map(),
    sentReplyByInput: new Map(),
    genuineReplyDeliveredByInput: new Map(),
    channelPhysicalDeliveryAckByInput: new Map(),
    channelNonTerminalDeliveryAckByInput: new Map(),
    agentReplySentByInput: new Map(),
    agentAnyReplyProjectedByInput: new Map(),
    agentGenuineReplyDeliveredByInput: new Map(),
    agentPhysicalDeliveryAckByInput: new Map(),
    agentNonTerminalDeliveryAckByInput: new Map(),
    turnOutputCoordinators: coordinators,
    agentTurnOutputCoordinators: coordinators,
    scheduledGroupRunsByInput: new Map(),
    heldCardParts: [],
    heldAgentParts: [],
    heldDbTurnId: null,
    heldAgentDbTurnId: null,
    heldAgentDbMsgId: null,
    heldUsagePatchTarget: null,
    heldAgentUsagePatchPending: false,
    heldCardBaseText: () => '',
    heldAgentBaseText: () => '',
    activeWorkflowRuns: [],
    completedWorkflowRuns: [],
    activeAgentWorkflowRuns: [],
    completedAgentWorkflowRuns: [],
    streamingSession: undefined,
    streamingSessionJid: OLD_IM,
    agentStreamingSession: undefined,
    streamingAccumulatedText: '',
    streamingAccumulatedThinking: '',
    agentStreamingAccText: '',
    activeDurableCardLifecycle: undefined,
    activeAgentDurableCardLifecycle: undefined,
    lastReplyMsgId: undefined,
    lastAgentReplyMsgId: undefined,
    lastAgentReplyText: undefined,
    sentReply: false,
    runEnded: false,
    hadError: false,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    steeringTransitions: { shouldSuppressOutput: () => false },
    rememberScheduledGroupRuns: vi.fn(),
    queue: {
      markRunnerActivity: vi.fn(),
      markRunnerBackgroundHold: vi.fn(),
      markRunnerServingQuery: vi.fn(),
    },
    bindRunnerActiveIpcCoverage: vi.fn(),
    isProviderQuotaControlOutput: () => false,
    rotateProviderAfterAgentTurn: false,
    rotatingAgentTurnCompleted: false,
    currentAgentChannelContext: undefined,
    getMessageChannelTurnContext: () => null,
    bindActiveChannelTurn: vi.fn(),
    getFailedChannelOutboxForTurn: () => undefined,
    getAgent: () => ({ title_source: 'manual' }),
    extractLocalImImagePaths: () => [],
    ensureChatExists: db.ensureChatExists,
    storeMessageDirect: db.storeMessageDirect,
    sendImWithRetry,
    resolveDurableChannelRoute: vi.fn((sourceJid: string) => ({
      provider: 'feishu',
      accountId: 'bot',
      chatId: 'previous',
      sourceJid,
    })),
    deliverIndependentChannelSystemNotice: vi.fn(async () => true),
    broadcastNewMessage,
    // Web Push has its own tests (web-push.test.ts); no push here.
    pushWebTurnOutcome: vi.fn(),
    webTurnPushNotice: vi.fn(() => null),
    notifyWebTurn: vi.fn(),
    broadcastToWebClients: vi.fn(),
    clearStreamingSnapshot: vi.fn(),
    resetIdleTimer: vi.fn(),
    completeChannelRuntimesForOutput: async () => true,
    completeAgentChannelRuntimesForOutput: async () => true,
    commitCursor,
    // No recall stop in these routing fixtures.
    takeRecallStop: () => undefined,
    mainRecallSuppression: false,
    agentRecallSuppression: false,
    mainRecalledInputIds: new Set(),
    agentRecalledInputIds: new Set(),
    agentInterruptedInputId: null,
  };
  const harness = createRuntimeSourceHarness(globals);
  harness.install('sendMessageWithOutcome');
  harness.install('sendSystemMessage');
  harness.install('deliverProactiveTailInterruptionNotice');
  harness.install(
    'notifyProactiveAgentTailInterruption',
    'processAgentConversation',
  );
  harness.install('agentScopeForOutput', 'processAgentConversation');
  harness.install(
    'activateAgentProjectionForInput',
    'processAgentConversation',
  );
  harness.install('handleAgentOutput', 'processAgentConversation');
  const emit = globals.handleAgentOutput as (
    output: Record<string, unknown>,
  ) => Promise<void>;
  return {
    globals,
    harness,
    inputId,
    virtualChatJid,
    commitCursor,
    sendImWithRetry,
    broadcastNewMessage,
    emit,
  };
}

function finalOutput(
  inputTurnId: string,
  text = 'Answer to the Web follow-up.',
) {
  return {
    status: 'success',
    result: text,
    sourceKind: 'sdk_final',
    finalizationReason: 'completed',
    inputTurnId,
    inputTurnCompleted: true,
    sdkMessageUuid: `sdk-${inputTurnId}`,
  };
}

describe('actual runtime callbacks preserve per-input reply destinations', () => {
  test('persists a warm Web final after an IM input, without sending it to IM', async () => {
    const fixture = makeOutputRuntime();
    await fixture.emit(finalOutput(fixture.inputId));
    const rows = db.getMessagesForTurn(fixture.virtualChatJid, fixture.inputId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      content: 'Answer to the Web follow-up.',
      source_kind: 'sdk_final',
      finalization_reason: 'completed',
      is_from_me: true,
    });
    expect(
      db.getMessagesForTurn(fixture.virtualChatJid, 'initial-im-input'),
    ).toEqual([]);
    expect(fixture.sendImWithRetry).not.toHaveBeenCalled();
    expect(fixture.broadcastNewMessage).toHaveBeenCalledWith(
      fixture.virtualChatJid,
      expect.objectContaining({
        content: rows[0].content,
        turn_id: fixture.inputId,
      }),
      'session',
    );
    expect(fixture.commitCursor).toHaveBeenCalledWith(fixture.inputId);
    expect(fixture.globals.hadError).toBe(false);
    // A completed turn refreshes the session's context ring.
    expect(fixture.globals.broadcastContextUsage).toHaveBeenCalledWith(
      'routing-fixture',
      'session',
    );
  });

  test('announces a Web final as pushed exactly when it is pushed', async () => {
    const fixture = makeOutputRuntime();
    const notice = { kind: 'reply', text: 'Answer to the Web follow-up.' };
    fixture.globals.webTurnPushNotice.mockReturnValueOnce(notice);
    await fixture.emit(finalOutput(fixture.inputId));
    expect(fixture.globals.webTurnPushNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'reply',
        text: 'Answer to the Web follow-up.',
        imSourceJid: null,
        automationRunId: null,
      }),
    );
    expect(fixture.broadcastNewMessage).toHaveBeenCalledWith(
      fixture.virtualChatJid,
      expect.objectContaining({ turn_id: fixture.inputId, web_push: true }),
      'session',
    );
    expect(fixture.globals.notifyWebTurn).toHaveBeenCalledExactlyOnceWith(
      notice,
    );

    // A turn that is not pushed is announced without the mark.
    const quiet = makeOutputRuntime();
    await quiet.emit(finalOutput(quiet.inputId));
    const announced = quiet.broadcastNewMessage.mock.calls[0][1];
    expect(announced).not.toHaveProperty('web_push');
    expect(quiet.globals.notifyWebTurn).not.toHaveBeenCalled();
  });

  test('keeps a late initial IM final on its own scope after Web admission', async () => {
    const fixture = makeOutputRuntime();
    const inputId = 'initial-im-input';
    fixture.globals.replySourceImJid = null;
    fixture.globals.channelOutboxScopesByInput.set(inputId, {
      sourceJid: OLD_IM,
      token: 'initial-scope',
      turnRunId: 'initial-run',
    });
    fixture.globals.turnOutputCoordinators.set(
      inputId,
      new TurnOutputCoordinator(),
    );
    await fixture.emit(finalOutput(inputId, 'Delayed IM answer.'));
    expect(db.getMessagesForTurn(fixture.virtualChatJid, inputId)).toEqual([
      expect.objectContaining({ content: 'Delayed IM answer.' }),
    ]);
    expect(fixture.sendImWithRetry).toHaveBeenCalledExactlyOnceWith(
      OLD_IM,
      'Delayed IM answer.',
      [],
      expect.objectContaining({ scopeToken: 'initial-scope' }),
    );
    expect(fixture.commitCursor).toHaveBeenCalledWith(inputId);
    expect(fixture.globals.hadError).toBe(false);
  });

  test('still sends the final IM answer after a held background-task progress reply', async () => {
    const fixture = makeOutputRuntime();
    const inputId = 'initial-im-input';
    fixture.globals.replySourceImJid = null;
    fixture.globals.channelOutboxScopesByInput.set(inputId, {
      sourceJid: OLD_IM,
      token: 'initial-scope',
      turnRunId: 'initial-run',
    });
    fixture.globals.turnOutputCoordinators.set(
      inputId,
      new TurnOutputCoordinator(),
    );
    await fixture.emit({
      status: 'success',
      result: 'Started a background search.',
      sourceKind: 'sdk_final',
      finalizationReason: 'completed',
      pendingBgTasks: 1,
      inputTurnId: inputId,
      sdkMessageUuid: 'sdk-held',
    });
    await fixture.emit(finalOutput(inputId, 'Found 16 remote roles.'));
    expect(fixture.sendImWithRetry).toHaveBeenCalledTimes(2);
    expect(fixture.sendImWithRetry).toHaveBeenLastCalledWith(
      OLD_IM,
      'Found 16 remote roles.',
      [],
      expect.objectContaining({ scopeToken: 'initial-scope' }),
    );
    expect(fixture.commitCursor).toHaveBeenCalledWith(inputId);
    expect(fixture.globals.hadError).toBe(false);
  });

  test('does not persist or acknowledge a Web input whose admission was rejected', async () => {
    const fixture = makeOutputRuntime();
    fixture.globals.rejectedChannelInputTurns.add(fixture.inputId);
    fixture.globals.rejectedAgentInputTurns.add(fixture.inputId);
    await fixture.emit(finalOutput(fixture.inputId));
    expect(
      db.getMessagesForTurn(fixture.virtualChatJid, fixture.inputId),
    ).toEqual([]);
    expect(fixture.broadcastNewMessage).not.toHaveBeenCalled();
    expect(fixture.sendImWithRetry).not.toHaveBeenCalled();
    expect(fixture.commitCursor).not.toHaveBeenCalled();
    expect(fixture.globals.hadError).toBe(true);
  });

  test('persists a Proactive Web tail failure locally without notifying the previous IM', async () => {
    const fixture = makeOutputRuntime();
    const { globals, inputId } = fixture;
    globals.interactionMode = 'proactive';
    globals.channelPhysicalDeliveryAckByInput.set(inputId, true);
    globals.agentPhysicalDeliveryAckByInput.set(inputId, true);
    const notify = globals.notifyProactiveAgentTailInterruption;
    expect(await notify(inputId)).toBe(true);
    expect(await notify(inputId)).toBe(false);
    expect(db.getMessagesPage(fixture.virtualChatJid)).toEqual([
      expect.objectContaining({
        sender: '__system__',
        content: `proactive_interrupted:${interactionRuntime.PROACTIVE_TAIL_INTERRUPTION_NOTICE}`,
      }),
    ]);
    expect(globals.resolveDurableChannelRoute).not.toHaveBeenCalled();
    expect(
      globals.deliverIndependentChannelSystemNotice,
    ).not.toHaveBeenCalled();
  });
});

describe('a held reply replaced in place reaches a Web reader that already read it', () => {
  // The Web reader catches up with `afterSequence` (its newest ingest
  // sequence) after a reconnect, a return to the tab or a poll. The reply
  // that replaces a held one keeps its message id, so its new text is only
  // read again if its row moved behind that cursor.
  function readAfter(chatJid: string, afterSequence: number) {
    return db.getMessagesAfter(chatJid, '', 50, afterSequence);
  }
  function newestSequence(chatJid: string): number {
    return readAfter(chatJid, 0).at(-1)!.ingest_sequence!;
  }

  test('a background-task summary', async () => {
    const fixture = makeOutputRuntime();
    const { virtualChatJid, inputId } = fixture;
    const otherSession = `${fixture.globals.chatJid}#agent:other`;
    db.ensureChatExists(otherSession);
    db.storeMessageDirect(
      'other-session-row',
      otherSession,
      'owner',
      'Owner',
      'elsewhere',
      '2026-12-10T00:00:00.000Z',
      false,
    );
    const otherCursor = newestSequence(otherSession);

    await fixture.emit({
      status: 'success',
      result: 'Started a background search.',
      sourceKind: 'sdk_final',
      finalizationReason: 'completed',
      pendingBgTasks: 1,
      inputTurnId: inputId,
      sdkMessageUuid: 'sdk-held',
    });
    const [held] = readAfter(virtualChatJid, 0);
    expect(held.content).toContain('1 个后台任务运行中');
    // An input the owner sends while the background task runs.
    db.storeMessageDirect(
      'follow-up-input',
      virtualChatJid,
      'owner',
      'Owner',
      'Any news?',
      new Date().toISOString(),
      false,
    );
    const cursor = newestSequence(virtualChatJid);
    const followUpSequence = cursor;

    // The summary's new_message frame is lost; only the incremental read
    // follows.
    await fixture.emit(finalOutput(inputId, 'Found 16 remote roles.'));
    const caughtUp = readAfter(virtualChatJid, cursor);
    expect(caughtUp).toEqual([
      expect.objectContaining({
        id: held.id,
        content: 'Found 16 remote roles.',
        turn_id: inputId,
        is_from_me: true,
      }),
    ]);
    expect(caughtUp[0].ingest_sequence).toBeGreaterThan(cursor);
    expect(caughtUp[0].timestamp >= held.timestamp).toBe(true);
    // The frame that was sent named the same message, so a reader that got
    // it replaces the same bubble too.
    expect(fixture.broadcastNewMessage.mock.calls.map((c) => c[1].id)).toEqual([
      held.id,
      held.id,
    ]);
    // One row: the held text was replaced, not duplicated, and nothing else
    // in this session or another one moved.
    expect(
      db.getMessagesPage(virtualChatJid).map((m) => [m.id, m.content]),
    ).toEqual([
      [held.id, 'Found 16 remote roles.'],
      ['follow-up-input', 'Any news?'],
    ]);
    expect(
      db.getMessageCursor(virtualChatJid, 'follow-up-input')?.sequence,
    ).toBe(followUpSequence);
    expect(readAfter(otherSession, otherCursor)).toEqual([]);
    expect(readAfter(virtualChatJid, caughtUp[0].ingest_sequence!)).toEqual([]);
  });

  test('a truncated reply and its continuation', async () => {
    const fixture = makeOutputRuntime();
    const { virtualChatJid, inputId } = fixture;
    await fixture.emit({
      status: 'success',
      result: 'First half.',
      sourceKind: 'sdk_final',
      finalizationReason: 'truncated',
      inputTurnId: inputId,
      sdkMessageUuid: 'sdk-truncated',
    });
    const [held] = readAfter(virtualChatJid, 0);
    expect(held.content).toContain('正在自动续写');
    const cursor = newestSequence(virtualChatJid);

    await fixture.emit({
      status: 'success',
      result: 'Second half.',
      sourceKind: 'truncation_continue',
      finalizationReason: 'completed',
      inputTurnId: inputId,
      inputTurnCompleted: true,
      sdkMessageUuid: 'sdk-continued',
    });
    const caughtUp = readAfter(virtualChatJid, cursor);
    expect(caughtUp).toEqual([
      expect.objectContaining({ id: held.id, turn_id: inputId }),
    ]);
    expect(caughtUp[0].content).toContain('Second half.');
    expect(caughtUp[0].content).not.toContain('正在自动续写');
    expect(db.getMessagesPage(virtualChatJid)).toHaveLength(1);
  });

  test('a held reply closed when continuation gives up', async () => {
    const fixture = makeOutputRuntime();
    const { virtualChatJid, inputId } = fixture;
    fixture.globals.updateLatestMessageTokenUsage =
      db.updateLatestMessageTokenUsage;
    fixture.harness.install('HELD_TURN_DIVIDER');
    fixture.harness.install('TRUNCATION_EXHAUSTED_STATUS');
    fixture.harness.install(
      'finalizeHeldAgentDbMessage',
      'processAgentConversation',
    );
    await fixture.emit({
      status: 'success',
      result: 'First half.',
      sourceKind: 'sdk_final',
      finalizationReason: 'truncated',
      inputTurnId: inputId,
      sdkMessageUuid: 'sdk-truncated',
    });
    const [held] = readAfter(virtualChatJid, 0);
    const cursor = newestSequence(virtualChatJid);

    await fixture.emit({
      status: 'stream',
      streamEvent: {
        eventType: 'status',
        statusText: fixture.globals.TRUNCATION_EXHAUSTED_STATUS,
      },
      inputTurnId: inputId,
    });
    const caughtUp = readAfter(virtualChatJid, cursor);
    expect(caughtUp).toEqual([
      expect.objectContaining({
        id: held.id,
        finalization_reason: 'truncated',
      }),
    ]);
    expect(caughtUp[0].content).toContain('自动续写未能完成');
    expect(db.getMessagesPage(virtualChatJid)).toHaveLength(1);
  });
});

describe('actual runtime mount-mode admission and resume safety', () => {
  test('cold source batch freezes one mode and leaves a different Home source behind', () => {
    const homeJid = 'web:mode-home';
    const group = { folder: 'mode-home' };
    const research = 'feishu:mode-research';
    const globals: Record<string, any> = {
      ...interactionRuntime,
      ...channelInteraction,
      channelConversationJid,
      registeredGroups: { [homeJid]: group },
      getRegisteredGroup: () => undefined,
      getWorkspaceInteractionMode: () => 'proactive',
      getChannelMount: (jid: string) =>
        jid === research
          ? { workspace_jid: homeJid, interaction_mode_override: 'assistant' }
          : undefined,
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('resolveTrustedInteractionMode');
    harness.install('selectRuntimeInteractionBatch');
    const messages = [
      { id: 'a', chat_jid: homeJid, source_jid: research },
      { id: 'b', chat_jid: homeJid, source_jid: 'feishu:mode-other' },
      { id: 'c', chat_jid: homeJid, source_jid: research },
    ];
    const selected = globals.selectRuntimeInteractionBatch(
      messages,
      group,
      homeJid,
    );
    expect(selected.interactionMode).toBe('assistant');
    expect(selected.messages.map((message: NewMessage) => message.id)).toEqual([
      'a',
    ]);
    expect(selected.hasDeferredMessages).toBe(true);
    const next = globals.selectRuntimeInteractionBatch(
      messages.slice(1),
      group,
      homeJid,
    );
    expect(next.interactionMode).toBe('proactive');
    expect(next.messages.map((message: NewMessage) => message.id)).toEqual([
      'b',
    ]);
    const spawned = globals.selectRuntimeInteractionBatch(
      messages,
      group,
      homeJid,
      'spawn',
    );
    expect(spawned.interactionMode).toBe('assistant');
    expect(spawned.messages).toHaveLength(3);
  });

  test('a source-mode switch resets only its SDK namespace and preserves stored conversation history', () => {
    const folder = `resume-mode-${crypto.randomUUID()}`;
    const jid = `web:${folder}#agent:agent-own`;
    db.ensureChatExists(jid);
    db.storeMessageDirect(
      'history',
      jid,
      'owner',
      'Owner',
      '既有历史不变',
      '2026-09-13T00:00:00Z',
      false,
    );
    db.setSession(folder, 'sdk-own', 'agent-own');
    db.setSessionInteractionMode(folder, 'agent-own', 'proactive');
    db.setSession(folder, 'sdk-agent', 'agent-sibling');
    db.setSessionInteractionMode(folder, 'agent-sibling', 'proactive');
    const globals: Record<string, any> = {
      ...db,
      ...interactionRuntime,
      ...channelInteraction,
      getWorkspaceInteractionMode: () => 'proactive',
      logger: { info: vi.fn() },
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('resetSessionForInteractionModeMismatch');
    const reset = (mode: string) =>
      globals.resetSessionForInteractionModeMismatch(
        { folder },
        mode,
        'agent-own',
        'conversation',
      );
    expect(reset('assistant')).toBe(true);
    expect(db.getSession(folder, 'agent-own')).toBeUndefined();
    expect(db.getSession(folder, 'agent-sibling')).toBe('sdk-agent');
    expect(db.getMessagesPage(jid)[0].content).toBe('既有历史不变');
    db.setSession(folder, 'sdk-new', 'agent-own');
    db.setSessionInteractionMode(folder, 'agent-own', 'assistant');
    expect(reset('assistant')).toBe(false);
    expect(db.getSession(folder, 'agent-own')).toBe('sdk-new');
    expect(reset('proactive')).toBe(true);
    expect(db.getSession(folder, 'agent-sibling')).toBe('sdk-agent');
  });
});

test('keeps a failed final retryable after a successful held checkpoint', async () => {
  const fixture = makeOutputRuntime();
  const inputId = 'initial-im-input';
  const scopes = fixture.globals.agentChannelOutboxScopesByInput;
  const physical = fixture.globals.agentPhysicalDeliveryAckByInput;
  const progress = fixture.globals.agentNonTerminalDeliveryAckByInput;
  const genuine = fixture.globals.agentGenuineReplyDeliveredByInput;
  const replied = fixture.globals.agentReplySentByInput;
  const coordinators = fixture.globals.agentTurnOutputCoordinators;
  fixture.globals.replySourceImJid = null;
  scopes.set(inputId, {
    sourceJid: OLD_IM,
    token: 'initial-scope',
    turnRunId: 'initial-run',
  });
  coordinators.set(inputId, new TurnOutputCoordinator());
  const runtime = {
    runId: 'initial-run',
    markFinalizing: () => true,
    complete: vi.fn(() => true),
    dispose: vi.fn(),
  };
  Object.assign(fixture.globals, {
    channelTurnRuntimes: new Map([[inputId, runtime]]),
    agentChannelTurnRuntimes: new Map([[inputId, runtime]]),
    hasUnfinishedProactiveOutput,
    getUncertainChannelOutboxForTurn: () => undefined,
    getDeliveredChannelOutboxForTurn: () => undefined,
    clearProcessingIndicatorForInput: vi.fn(),
    clearAgentProcessingIndicatorForInput: vi.fn(),
    markMainOutputSettled: vi.fn(),
    markAgentOutputSettled: vi.fn(),
  });
  fixture.harness.install(
    'completeAgentChannelRuntimesForOutput',
    'processAgentConversation',
  );
  fixture.sendImWithRetry
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  await fixture.emit({
    status: 'success',
    result: 'Search running.',
    sourceKind: 'sdk_final',
    finalizationReason: 'completed',
    pendingBgTasks: 1,
    inputTurnId: inputId,
    sdkMessageUuid: 'sdk-held',
  });
  expect(progress.get(inputId)).toBe(true);
  expect(physical.get(inputId)).not.toBe(true);
  await expect(
    fixture.emit(finalOutput(inputId, 'Final results.')),
  ).rejects.toThrow(/host_turn_settlement_failed/);
  expect(genuine.get(inputId)).not.toBe(true);
  expect(replied.get(inputId)).not.toBe(true);
  expect(fixture.commitCursor).not.toHaveBeenCalled();
  expect(runtime.complete).not.toHaveBeenCalled();
  await fixture.emit(finalOutput(inputId, 'Final results.'));
  expect(physical.get(inputId)).toBe(true);
  expect(genuine.get(inputId)).toBe(true);
  expect(runtime.complete).toHaveBeenCalledOnce();
  expect(fixture.commitCursor).toHaveBeenCalledWith(inputId);
});
