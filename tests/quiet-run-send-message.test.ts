/**
 * send_message of a quiet automation run whose input came from an IM chat,
 * through the production IPC handler (processGroupIpc) with the turn bound the
 * way processAgentConversation binds it. Until the run escalates it speaks in
 * the Web only; afterwards on the route it held back. A cold and a warm runner
 * must agree: the warm one names the turn after its delivery, not its message.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AutomationRunOutcome } from '../src/automation-contract.js';
import * as ledger from '../src/automation-run-ledger.js';
import * as replySource from '../src/channel-reply-source.js';
import { channelTurnScope } from '../src/channel-turn-registry.js';
import * as outputRouter from '../src/host-ipc-output-router.js';
import { resolveScopedIpcRoots } from '../src/ipc-watcher-manager.js';
import { preserveUnacknowledgedProactiveFinal } from '../src/proactive-final-recovery.js';
import { ActiveTurnOutputRegistry } from '../src/turn-output-coordinator.js';
import { acknowledgeIpcReplyTurn } from '../src/reply-delivery.js';
import { stripAgentInternalTags } from '../src/utils.js';
import * as interactionRuntime from '../src/workspace-interaction-runtime.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const FOLDER = 'patrol';
const WORKSPACE = 'web:patrol';
const SESSION = 'session-1';
const LANE = `${WORKSPACE}#agent:${SESSION}`;
const SCOPE = channelTurnScope(FOLDER, SESSION);
const IM = 'feishu:oc_patrol';
const MESSAGE = 'automation-run-input';
const DELIVERY = 'delivery-1';

const ipcBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-send-'));
const sessionIpc = path.join(ipcBaseDir, FOLDER, 'agents', SESSION);
beforeEach(() => {
  fs.rmSync(path.join(ipcBaseDir, FOLDER), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(ipcBaseDir, { recursive: true, force: true }));

type Mode = 'assistant' | 'proactive';
type Start = 'cold' | 'warm';

/** An automation input from IM, bound cold or warm; quiet unless told not. */
function lane(
  mode: Mode,
  start: Start,
  options: { quiet?: boolean; web?: boolean } = {},
) {
  const inputTurnId = start === 'cold' ? MESSAGE : DELIVERY;
  const sourceJid = options.web ? LANE : IM;
  const run = { silenced: options.quiet !== false };
  const settled: AutomationRunOutcome[] = [];
  const deliveries: unknown[] = [];
  ledger.setAutomationRuntimeService({
    runSink: {
      onRunDelivery: (_id: string, delivery: unknown) =>
        deliveries.push(delivery),
      onRunInputStarted: () => {},
      onRunInputSettled: (_id: string, outcome: AutomationRunOutcome) =>
        settled.push(outcome),
      isRunSilenced: () => run.silenced,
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
  automationTurns.remember(inputTurnId, inputs);
  const replyRoute = automationTurns.holdReplyRoute(
    inputTurnId,
    inputs,
    options.web ? null : IM,
  );

  const sendImWithRetry = vi.fn(async (..._args: unknown[]) => true);
  const sendMessageWithOutcome = vi.fn(async (..._args: unknown[]) => ({
    targetDelivered: true,
  }));
  const recordSuccessfulIpcSend = vi.fn();
  const physicalAck = new Map<string, boolean>();
  const registry = new ActiveTurnOutputRegistry();
  const globals: Record<string, any> = {
    ...replySource,
    ...outputRouter,
    ...interactionRuntime,
    crypto,
    fs,
    fsp: fs.promises,
    path,
    process,
    ipcBaseDir,
    shuttingDown: false,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    registeredGroups: {
      [WORKSPACE]: { name: 'Patrol', folder: FOLDER, created_by: 'owner' },
    },
    getUserById: () => ({ id: 'owner', role: 'member' }),
    getAgent: () => ({ chat_jid: WORKSPACE, kind: 'conversation' }),
    getIpcDeliveryTargetGroup: () => globals.registeredGroups[WORKSPACE],
    canSendCrossGroupMessage: () => true,
    resolveScopedIpcRoots,
    resolveIpcOutputWorkspaceJid: () => WORKSPACE,
    channelTurnScope,
    preserveUnacknowledgedProactiveFinal,
    stripAgentInternalTags,
    acknowledgeIpcReplyTurn,
    activeIpcReplyTurnTrackers: new Map(),
    // The held route has no channel Turn: no Outbox scope exists for it.
    resolveImRoute: () => null,
    activeChannelOutboxScopes: { resolveInput: () => null },
    channelOutboxRefForInput: () => ({ scopeToken: `missing:${inputTurnId}` }),
    // Only a message id finds the stored input; a delivery id does not.
    getAgentBuilderInputMessage: (_jid: string, id: string) =>
      id === MESSAGE ? { source_jid: sourceJid } : null,
    extractLocalImImagePaths: () => [],
    isRetryDuplicateIpcSend: () => false,
    recordSuccessfulIpcSend,
    webTurnPushNotice: () => null,
    automationRunIdOf: () => null,
    sendImWithRetry,
    sendMessageWithOutcome,
    // What binding the turn reads.
    automationTurns,
    activeTurnOutputs: registry,
    agentAdmissionKey: SCOPE,
    agentTurnOutputCoordinators: new Map(),
    admittedWarmAgentInputs: new Map([
      [DELIVERY, { sourceJid, imJid: replyRoute }],
    ]),
    lastProcessed: { id: MESSAGE },
    initialAgentReplySourceImJid: start === 'cold' ? replyRoute : null,
    interactionMode: mode,
    agentStreamingSessionsByInput: new Map(),
    agentPhysicalDeliveryAckByInput: physicalAck,
    agentNonTerminalDeliveryAckByInput: new Map(),
    agentReplySentByInput: new Map(),
    turnTraces: { runnerTurnIdOf: () => null, observeProgress: vi.fn() },
    broadcastStreamEvent: vi.fn(),
    currentAgentSessionId: 'sdk-session',
    chatJid: WORKSPACE,
    agentId: SESSION,
    heldAgentBaseText: () => '',
    agentStreamingAccText: '',
    agentStreamingAccInputId: null,
  };
  const harness = createRuntimeSourceHarness(globals);
  for (const name of [
    'SAFE_REQUEST_ID_RE',
    'ScopedChannelDeliveryError',
    'ScopedChannelPartialDeliveryError',
    'writeIpcMessageResult',
    'cleanupStaleIpcMessageResults',
    'extractFeishuCardText',
    'inputCameFromIm',
  ])
    harness.install(name);
  harness.install('processGroupIpc', 'startIpcWatcher');
  harness.install('bindAgentTurnOutputCoordinator', 'processAgentConversation');
  const coordinator = globals.bindAgentTurnOutputCoordinator(inputTurnId);

  let requests = 0;
  const send = async (
    text: string,
    deliveryRole: 'progress' | 'final' | 'separate',
  ): Promise<{ success: boolean; error?: string; disposition?: string }> => {
    const requestId = `req-${++requests}`;
    globals.logger.error.mockClear();
    const messages = path.join(sessionIpc, 'messages');
    fs.mkdirSync(messages, { recursive: true });
    fs.writeFileSync(
      path.join(messages, `${requests}.json`),
      JSON.stringify({
        type: 'message',
        chatJid: sourceJid,
        text,
        deliveryRole,
        interactionMode: mode,
        requestId,
        inputTurnId,
      }),
    );
    await globals.processGroupIpc(FOLDER, {
      all: false,
      namespaces: [{ agentId: SESSION }],
    });
    // The handler turns anything it throws into a failed result: a refusal
    // must be a decision, not an exception.
    for (const [fields] of globals.logger.error.mock.calls)
      expect(fields?.err).toBeUndefined();
    return JSON.parse(
      fs.readFileSync(
        path.join(
          sessionIpc,
          'message-results',
          `send_message_result_${requestId}.json`,
        ),
        'utf8',
      ),
    );
  };
  return {
    inputTurnId,
    run,
    settled,
    deliveries,
    automationTurns,
    coordinator,
    physicalAck,
    send,
    sendImWithRetry,
    sendMessageWithOutcome,
    recordSuccessfulIpcSend,
  };
}

/** The role that sends a message of its own in each mode. */
const CASES = (['cold', 'warm'] as const).flatMap((start) => [
  { start, mode: 'assistant' as const, role: 'separate' as const },
  { start, mode: 'proactive' as const, role: 'final' as const },
  { start, mode: 'proactive' as const, role: 'separate' as const },
]);

describe('proactive completion notices', () => {
  test.each(['cold', 'warm'] as const)(
    'only the confirmed final of a %s Web turn supplies the text',
    async (start) => {
      const l = lane('proactive', start, { web: true, quiet: false });
      const report = '本周项目进展\n'.repeat(80).trim();
      expect((await l.send('旁路消息', 'separate')).success).toBe(true);
      expect(
        (await l.send(`<internal>内部内容</internal>${report}`, 'final'))
          .success,
      ).toBe(true);
      expect((await l.send('另一份结果', 'final')).success).toBe(false);
      expect(l.sendImWithRetry).not.toHaveBeenCalled();
      expect(l.settled).toEqual([]);
      l.automationTurns.settleSuccess(l.inputTurnId);
      l.automationTurns.settleSuccess(l.inputTurnId);
      expect(l.deliveries).toEqual([
        { routeJid: null, proactiveFinal: report },
      ]);
      expect(l.settled).toEqual([{ status: 'success', resultText: null }]);
    },
  );

  test('a chat ACK stands if the run is silenced while its final is in flight', async () => {
    const l = lane('proactive', 'warm');
    l.run.silenced = false;
    l.sendImWithRetry.mockImplementationOnce(async () => {
      l.run.silenced = true;
      return true;
    });
    expect((await l.send('本周摘要', 'final')).success).toBe(true);
    l.run.silenced = false;
    l.automationTurns.settleSuccess(l.inputTurnId);
    expect(l.deliveries).toEqual([
      { routeJid: IM, proactiveFinal: '本周摘要' },
    ]);
  });

  test('a failed Web write cannot turn attempted text into a delivered final', async () => {
    const l = lane('proactive', 'cold', { web: true, quiet: false });
    l.sendMessageWithOutcome.mockResolvedValue({ targetDelivered: false });
    expect((await l.send('未送达的结果', 'final')).success).toBe(false);
    expect(l.deliveries).toEqual([]);
    l.automationTurns.settleSuccess(l.inputTurnId);
    expect(l.settled).toEqual([{ status: 'success', resultText: null }]);
  });
});

describe('before the run escalates', () => {
  test.each(CASES)(
    '$start $mode $role is stored in the Web conversation only, and succeeds',
    async ({ start, mode, role }) => {
      const l = lane(mode, start);
      expect(await l.send('无变化', role)).toMatchObject({ success: true });
      expect(l.sendImWithRetry).not.toHaveBeenCalled();
      expect(l.sendMessageWithOutcome).toHaveBeenCalledExactlyOnceWith(
        LANE,
        '无变化',
        expect.objectContaining({
          sendToIM: false,
          messageMeta: {
            turnId: l.inputTurnId,
            sourceKind: 'sdk_send_message',
            finalizationReason: role === 'final' ? 'completed' : undefined,
          },
        }),
      );
      // A retry that escalates first must not take this for an IM delivery.
      expect(l.recordSuccessfulIpcSend).not.toHaveBeenCalled();
      // A final is the turn's acknowledged answer, and speaking in the Web
      // does not turn the quiet run into one with a finding.
      expect(l.physicalAck.get(l.inputTurnId) === true).toBe(role === 'final');
      expect(l.run.silenced).toBe(true);
      l.automationTurns.settleSuccess(l.inputTurnId);
      expect(l.deliveries).toEqual(
        role === 'final' ? [{ routeJid: null, proactiveFinal: '无变化' }] : [],
      );
      expect(l.settled).toEqual([{ status: 'success', resultText: null }]);
    },
  );
});

describe('after the run escalated', () => {
  test.each([
    ...CASES,
    // On IM a proactive progress is a message of its own.
    ...(['cold', 'warm'] as const).map((start) => ({
      start,
      mode: 'proactive' as const,
      role: 'progress' as const,
    })),
  ])(
    '$start $mode $role goes to the chat the run held back',
    async ({ start, mode, role }) => {
      const l = lane(mode, start);
      l.run.silenced = false;
      expect(await l.send('发现 2 处异常', role)).toMatchObject({
        success: true,
      });
      expect(l.sendImWithRetry).toHaveBeenCalledTimes(1);
      const [route, text, , outbox] = l.sendImWithRetry.mock.calls[0];
      expect([route, text]).toEqual([IM, '发现 2 处异常']);
      // A reference would name a scope that does not exist and be refused.
      expect(outbox).toBeUndefined();
      expect(l.sendMessageWithOutcome).toHaveBeenCalledTimes(1);
      expect(l.recordSuccessfulIpcSend).toHaveBeenCalledTimes(1);
      l.automationTurns.settleSuccess(l.inputTurnId);
      expect(l.deliveries).toEqual(
        role === 'final'
          ? [{ routeJid: IM, proactiveFinal: '发现 2 处异常' }]
          : [],
      );
      expect(l.settled).toEqual([{ status: 'success', resultText: null }]);
    },
  );

  test.each(CASES)(
    '$start $mode $role that the chat refuses is a failure',
    async ({ start, mode, role }) => {
      const l = lane(mode, start);
      l.run.silenced = false;
      l.sendImWithRetry.mockResolvedValue(false);
      expect((await l.send('发现 2 处异常', role)).success).toBe(false);
      expect(l.physicalAck.get(l.inputTurnId)).not.toBe(true);
      expect(l.recordSuccessfulIpcSend).not.toHaveBeenCalled();
      // A preserved Web projection after a native refusal is not a receipt.
      expect(l.deliveries).toEqual([]);
      l.automationTurns.settleSuccess(l.inputTurnId);
      expect(l.settled).toEqual([{ status: 'success', resultText: null }]);
    },
  );

  test.each(['cold', 'warm'] as const)(
    'a %s Assistant final is still staged: the reply takes the held route once',
    async (start) => {
      const l = lane('assistant', start);
      l.run.silenced = false;
      expect(await l.send('发现 2 处异常', 'final')).toMatchObject({
        success: true,
        disposition: 'staged_final',
      });
      expect(l.sendImWithRetry).not.toHaveBeenCalled();
      expect(l.sendMessageWithOutcome).not.toHaveBeenCalled();
      expect(l.coordinator.resolvePrimaryAnswer(null).text).toBe(
        '发现 2 处异常',
      );
      expect(l.automationTurns.takeEscalatedRoute(l.inputTurnId)).toBe(IM);
      expect(l.automationTurns.takeEscalatedRoute(l.inputTurnId)).toBeNull();
    },
  );
});

describe('an IM input whose route is gone (recalled, unbound)', () => {
  test.each(CASES)(
    '$start $mode $role fails closed',
    async ({ start, mode, role }) => {
      const l = lane(mode, start, { quiet: false });
      expect((await l.send('迟到的消息', role)).success).toBe(false);
      expect(l.sendImWithRetry).not.toHaveBeenCalled();
      // Only the exact proactive final is kept, marked as an error.
      expect(
        l.sendMessageWithOutcome.mock.calls.map(
          (call) => (call[2] as any).messageMeta.finalizationReason,
        ),
      ).toEqual(role === 'final' ? ['error'] : []);
    },
  );
});
