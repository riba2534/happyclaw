import { describe, expect, test, vi } from 'vitest';

import {
  AgentBuilderTurnRegistry,
  agentBuilderTurnScope,
  ownerImIdFromPersistedSender,
} from '../src/agent-builder-turn-auth.js';
import { getChannelType } from '../src/im-channel.js';
import {
  SKILL_MUTATION_NON_OWNER_REJECTION,
  skillMutationTurnRejection,
} from '../src/skill-ipc-authorization.js';
import {
  followupInputItem,
  readTeamInput,
  withTeamInputAttachment,
} from '../src/team-gate.js';
import type { WorkItem } from '../src/work-items.js';
import { isWorkspaceOwnerInput } from '../src/workspace-owner-identity.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const OWNER = 'owner-1';
const FOLDER = 'mt-ws';
const LANE = 'web:mt-ws#agent:main-1';
const GROUP = 'feishu:oc_group';

interface Input {
  content: string;
  sender: string | null;
  source_jid: string | null;
  is_from_me: number;
  source_kind: string | null;
  automation_run_id: string | null;
  attachments?: string | null;
}

function webInput(sender: string, extra: Partial<Input> = {}): Input {
  return {
    content: 'x',
    sender,
    source_jid: LANE,
    is_from_me: 0,
    source_kind: null,
    automation_run_id: null,
    ...extra,
  };
}

/** The owner's own Telegram direct chat, paired, bound to main-1. */
const OWNER_DM = 'telegram:111#account:tg-a';

// Discovery and pairing register chats under the account's default workspace
// (Home); binding one to a session of mt-ws never moves that folder.
const registrations: Record<string, Record<string, unknown>> = {
  'web:mt-ws': { folder: FOLDER, created_by: OWNER },
  [OWNER_DM]: {
    folder: 'home-owner',
    created_by: OWNER,
    channel_account_id: 'tg-a',
    owner_im_id: '111',
    owner_claim_source: 'trusted_direct',
    target_agent_id: 'main-1',
  },
  'telegram:-1001#account:tg-a': {
    folder: 'home-owner',
    created_by: OWNER,
    channel_account_id: 'tg-a',
    target_agent_id: 'main-1',
  },
};

/** index.ts's ownerTurnOf over a real turn registry. */
function host(inputs: Record<string, Input>) {
  const registry = new AgentBuilderTurnRegistry();
  const globals: Record<string, unknown> = {
    activeAgentBuilderTurns: registry,
    agentBuilderTurnScope,
    skillMutationTurnRejection,
    getAgentBuilderInputMessage: (_chatJid: string, messageId: string) =>
      inputs[messageId] ?? null,
    registeredGroups: registrations,
    getRegisteredGroup: (jid: string) => registrations[jid],
    getJidsByFolder: (folder: string) =>
      Object.keys(registrations).filter(
        (jid) => registrations[jid].folder === folder,
      ),
    getUserHomeGroup: (userId: string) =>
      userId === OWNER ? { folder: 'home-owner' } : undefined,
    getGroupsByOwner: (userId: string) =>
      Object.entries(registrations)
        .filter(([, row]) => row.created_by === userId)
        .map(([jid, row]) => ({ jid, ...row })),
    getChannelType,
    isWorkspaceOwnerInput,
    readTeamInput,
  };
  const harness = createRuntimeSourceHarness(globals);
  harness.install('buildWorkspaceOwnerIdentityLookup');
  harness.install('ownerTurnRejection');
  harness.install('ownerTurnOf');
  harness.install('reportedDelegationTurnOf');
  const scope = agentBuilderTurnScope(FOLDER, 'main-1');
  const batch = (ids: string[], runtimeTurnId: string) =>
    ids.map((messageId) => ({
      chatJid: LANE,
      messageId,
      runtimeTurnId,
      automationRunId: null,
    }));
  const ownerTurnOf = (inputTurnId: string | null, owner = OWNER) =>
    (
      globals.ownerTurnOf as (
        ...args: unknown[]
      ) => { input: { chatJid: string; messageId: string } | null } | null
    )(FOLDER, owner ? { created_by: owner } : undefined, 'main-1', inputTurnId);
  const reportedTurnOf = (inputTurnId: string | null) =>
    (globals.reportedDelegationTurnOf as (...args: unknown[]) => unknown)(
      FOLDER,
      { created_by: OWNER },
      'main-1',
      inputTurnId,
    );
  const ownerTurnRejection = () =>
    (globals.ownerTurnRejection as (...args: unknown[]) => string | null)(
      FOLDER,
      scope,
      OWNER,
    );
  return {
    registry,
    scope,
    batch,
    ownerTurnOf,
    reportedTurnOf,
    ownerTurnRejection,
  };
}

describe('the owner turn of a delegation tool (ownerTurnOf)', () => {
  test("the owner's own turn: the last input of the batch inputTurnId names", () => {
    const { registry, scope, batch, ownerTurnOf } = host({
      a: webInput(OWNER),
      b: webInput(OWNER),
      c: webInput(OWNER),
    });
    registry.startBatch(scope, batch(['a', 'b'], 'turn-1'));
    registry.enqueueBatch(scope, batch(['c'], 'turn-2'));
    expect(ownerTurnOf('turn-1')).toEqual({
      input: { chatJid: LANE, messageId: 'b' },
    });
    // A batch already piped to the runner answers for itself.
    expect(ownerTurnOf('turn-2')).toEqual({
      input: { chatJid: LANE, messageId: 'c' },
    });
    // No inputTurnId: the owner's turn, but no input to answer to; never
    // the batch executing now.
    expect(ownerTurnOf(null)).toEqual({ input: null });
    // A request that outlived its turn names no delivered batch.
    expect(ownerTurnOf('turn-gone')).toBeNull();
    // A workspace without an owner has no owner turn.
    expect(ownerTurnOf('turn-1', '')).toBeNull();
  });

  test("the owner's paired direct chat bound to this session is the owner's turn", () => {
    const im = (
      sender: string,
      sourceJid: string,
      extra: Partial<Input> = {},
    ) => webInput(sender, { source_jid: sourceJid, ...extra });
    const { registry, scope, batch, ownerTurnOf } = host({
      dm: im('tg:111', OWNER_DM),
      member: im('tg:999', 'telegram:-1001#account:tg-a'),
      owner_in_group: im('tg:111', 'telegram:-1001#account:tg-a'),
      report: im('tg:111', OWNER_DM, { source_kind: 'work_item_input' }),
    });
    registry.startBatch(scope, batch(['dm'], 'turn-1'));
    expect(ownerTurnOf('turn-1')).toEqual({
      input: { chatJid: LANE, messageId: 'dm' },
    });
    registry.startBatch(scope, batch(['owner_in_group'], 'turn-2'));
    expect(ownerTurnOf('turn-2')).not.toBeNull();
    // A group member, or a report the host composed, is not.
    for (const id of ['member', 'report']) {
      registry.startBatch(scope, batch([id], 'turn-3'));
      expect(ownerTurnOf('turn-3')).toBeNull();
    }
  });

  test('any input not typed by the owner refuses, as for install_skill', () => {
    for (const other of [
      webInput('someone-else'),
      webInput(OWNER, { source_kind: 'work_item_input' }),
      webInput(OWNER, { source_kind: 'automation_prompt' }),
      webInput(OWNER, { is_from_me: 1 }),
    ]) {
      const { registry, scope, batch, ownerTurnOf } = host({
        a: webInput(OWNER),
        b: other,
      });
      registry.startBatch(scope, batch(['a', 'b'], 'turn-1'));
      expect(ownerTurnOf('turn-1')).toBeNull();
      expect(ownerTurnOf(null)).toBeNull();
    }
    // Queued behind the turn counts too, as for install_skill.
    const { registry, scope, batch, ownerTurnOf } = host({
      a: webInput(OWNER),
      b: webInput('someone-else'),
    });
    registry.startBatch(scope, batch(['a'], 'turn-1'));
    registry.enqueueBatch(scope, batch(['b'], 'turn-2'));
    expect(ownerTurnOf('turn-1')).toBeNull();
  });
});

describe('a delegating turn with Worker reports in flight (reportedDelegationTurnOf)', () => {
  const report = (workItemId: string, state = 'ready') =>
    webInput('happyclaw-team', {
      source_kind: 'work_item_input',
      attachments: withTeamInputAttachment(null, {
        type: 'team_input',
        tag: 'work_report',
        attrs: [['state', state]],
        facts: { workItemId },
      }),
    });
  const inputs = {
    owner: webInput(OWNER),
    member: webInput('someone-else'),
    automation: webInput(OWNER, { source_kind: 'automation_prompt' }),
    run: webInput(OWNER, { automation_run_id: 'run-1' }),
    r1: report('w1'),
    r2: report('w2'),
    asked: report('w1', 'blocked'),
    failed: report('w3', 'failed'),
    stopped: report('w4', 'stopped'),
    blocked: report('w5', 'blocked'),
    assignment: webInput('happyclaw-team', { source_kind: 'work_item_input' }),
  };
  /** The turn `batches[named]` is, with every batch delivered in order. */
  function turnOf(batches: (keyof typeof inputs)[][], named: number) {
    const run = host(inputs);
    batches.forEach((ids, index) =>
      run.registry.enqueueBatch(run.scope, run.batch(ids, `turn-${index}`)),
    );
    return run.reportedTurnOf(`turn-${named}`);
  }
  const reported = (itemIds: string[], inFlightItemIds = itemIds) => ({
    by: 'report',
    itemIds,
    inFlightItemIds,
  });
  const owner = { by: 'owner', input: { chatJid: LANE, messageId: 'owner' } };
  /** A turn answering reports that may not go on from any of them. */
  const goesNoFurther = expect.objectContaining({ by: 'report', itemIds: [] });

  test('a turn answering finished reports speaks for their items', () => {
    expect(turnOf([['r1']], 0)).toEqual(reported(['w1']));
    expect(turnOf([['r1', 'r2']], 0)).toEqual(reported(['w1', 'w2']));
    // A batch already piped behind another; every report in flight is named.
    expect(turnOf([['r1'], ['r2']], 1)).toEqual(reported(['w2'], ['w1', 'w2']));
    expect(turnOf([['r1'], ['r2']], 0)).toEqual(reported(['w1'], ['w1', 'w2']));
    // No turn named, or one that is over.
    const run = host(inputs);
    run.registry.startBatch(run.scope, run.batch(['r1'], 'turn-0'));
    expect(run.reportedTurnOf(null)).toBeNull();
    expect(run.reportedTurnOf('turn-gone')).toBeNull();
  });

  test('a stopped, failed or blocked report hands on nothing', () => {
    for (const id of ['stopped', 'failed', 'blocked'] as const) {
      expect(turnOf([[id]], 0)).toEqual(goesNoFurther);
      expect(turnOf([['r1', id]], 0)).toEqual(goesNoFurther);
    }
  });

  test("an item's last report in the batch is the one that counts", () => {
    // Answered by hand, it went on and finished before this turn ran.
    expect(turnOf([['asked', 'r1']], 0)).toEqual(
      reported(['w1'], ['w1', 'w1']),
    );
    expect(turnOf([['asked', 'r1', 'r2']], 0)).toEqual(
      reported(['w1', 'w2'], ['w1', 'w1', 'w2']),
    );
    // Another item's question still stands, and so does one asked last.
    expect(turnOf([['blocked', 'r1']], 0)).toEqual(goesNoFurther);
    expect(turnOf([['r1', 'asked']], 0)).toEqual(goesNoFurther);
  });

  test('anything else the runner holds closes it', () => {
    for (const id of ['member', 'automation', 'run', 'assignment'] as const) {
      expect(turnOf([['r1', id]], 0)).toEqual(goesNoFurther);
      expect(turnOf([['r1'], [id]], 0)).toEqual(goesNoFurther);
      expect(turnOf([[id], ['r1']], 1)).toEqual(goesNoFurther);
      expect(turnOf([['owner', id]], 0)).toBeNull();
      expect(turnOf([[id]], 0)).toBeNull();
    }
  });

  test("the owner's own input in the named batch is what it answers", () => {
    expect(turnOf([['r1', 'owner']], 0)).toEqual(owner);
    expect(turnOf([['owner', 'r1']], 0)).toEqual(owner);
    // A question of the Worker the owner's message came with is no obstacle.
    expect(turnOf([['blocked', 'owner']], 0)).toEqual(owner);
    // A report delivered behind the owner's turn may be the one running: an
    // earlier owner turn cannot be named to start afresh.
    expect(turnOf([['owner'], ['r1']], 0)).toBeNull();
    expect(turnOf([['owner'], ['r1']], 1)).toEqual(reported(['w1']));
  });

  test("the owner interrupting a report's turn is not that report's turn", () => {
    const run = host(inputs);
    run.registry.startBatch(run.scope, run.batch(['r1'], 'turn-0'));
    run.registry.enqueueBatch(run.scope, run.batch(['owner'], 'turn-1'));
    run.registry.stopBatch(run.scope, ['r1']);
    expect(run.reportedTurnOf('turn-1')).toEqual(owner);
    // The stopped turn delegates nothing more.
    expect(run.reportedTurnOf('turn-0')).toEqual(goesNoFurther);
  });

  test('every other owner gate stays closed in such a turn', () => {
    const noted = (run: ReturnType<typeof host>, turnId: string) => {
      const load = (_jid: string, id: string) =>
        inputs[id as keyof typeof inputs] ?? null;
      // work_stop and work_followup.
      expect(run.ownerTurnOf(turnId)).toBeNull();
      // install_skill, automations and direct Workspace Memory writes.
      expect(run.ownerTurnRejection()).toBe(SKILL_MUTATION_NON_OWNER_REJECTION);
      // Agent Builder.
      expect(() =>
        run.registry.requireOwnerHumanTurn(run.scope, load, () => true),
      ).toThrow('non-human turns');
    };
    const answering = host(inputs);
    answering.registry.startBatch(
      answering.scope,
      answering.batch(['r1'], 'turn-0'),
    );
    expect(answering.reportedTurnOf('turn-0')).not.toBeNull();
    noted(answering, 'turn-0');
    const load = (_jid: string, id: string) =>
      inputs[id as keyof typeof inputs] ?? null;
    expect(
      answering.registry.classifyActiveTurn(answering.scope, 'turn-0', load),
    ).toBe('automation');
    // Owner Profile.
    expect(() =>
      answering.registry.requireExactActiveOwnerHumanTurn(
        answering.scope,
        'turn-0',
        load,
        () => true,
      ),
    ).toThrow('non-human turns');

    const interrupted = host(inputs);
    interrupted.registry.startBatch(
      interrupted.scope,
      interrupted.batch(['r1'], 'turn-0'),
    );
    interrupted.registry.enqueueBatch(
      interrupted.scope,
      interrupted.batch(['owner'], 'turn-1'),
    );
    interrupted.registry.stopBatch(interrupted.scope, ['r1']);
    noted(interrupted, 'turn-1');
  });
});

describe("a delegated item's report waiting in a group session's queue", () => {
  function sender(item: Record<string, unknown>) {
    const globals: Record<string, unknown> = {
      getChannelType,
      readTeamInput,
      ownerImIdFromPersistedSender,
    };
    createRuntimeSourceHarness(globals).install('queuedInputImSender');
    return (globals.queuedInputImSender as (item: unknown) => unknown)(item);
  }
  const context = {
    schemaVersion: 1,
    provider: 'feishu',
    channelAccountId: null,
    sourceJid: GROUP,
    chat: { id: 'oc_group' },
    message: { id: 'om_ask' },
  };

  test("is nobody's message: an audience change never withdraws it", () => {
    expect(
      sender({
        source_jid: GROUP,
        source_kind: 'work_item_input',
        sender: 'happyclaw-team',
        channel_context: context,
        attachments: withTeamInputAttachment(null, {
          type: 'team_input',
          tag: 'work_report',
          attrs: [['state', 'ready']],
          facts: { workItemId: 'w1' },
        }),
      }),
    ).toBeNull();
  });

  test("a team follow-up copy is still its sender's message", () => {
    expect(
      sender({
        source_jid: GROUP,
        source_kind: 'work_item_input',
        sender: 'happyclaw-team',
        channel_context: context,
        attachments: withTeamInputAttachment(
          null,
          followupInputItem({
            item: { id: 'w1', seq: 1 } as WorkItem,
            triggerMessageId: 'om_member',
            listed: false,
            addressed: true,
            senderImId: 'ou_member',
          }),
        ),
      }),
    ).toEqual({ imId: 'ou_member' });
    // And an ordinary group message is its sender's.
    expect(
      sender({
        source_jid: GROUP,
        source_kind: null,
        sender: 'ou_member',
        channel_context: context,
      }),
    ).toEqual({ imId: 'ou_member' });
  });
});

describe("a delegated worker's finished turn (settleDelegatedWorkerTurn)", () => {
  function host(
    pending: { queued?: number; stored?: string[] },
    output: Record<string, unknown> = {},
  ) {
    const failDelegatedWorkerRun = vi.fn();
    const globals: Record<string, unknown> = {
      listQueuedFollowUps: () => Array.from({ length: pending.queued ?? 0 }),
      getMessagesSince: (_lane: string, cursor: unknown) => {
        expect(cursor).toEqual({ timestamp: 't', id: 'last' });
        return (pending.stored ?? []).map((id) => ({ id }));
      },
      lastCommittedCursor: { [LANE]: { timestamp: 't', id: 'last' } },
      EMPTY_CURSOR: { timestamp: '', id: '' },
      failDelegatedWorkerRun,
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('ipcReceiptMessageIds');
    harness.install('settleDelegatedWorkerTurn');
    (globals.settleDelegatedWorkerTurn as (...args: unknown[]) => void)(
      LANE,
      'worker-1',
      output,
    );
    return failDelegatedWorkerRun;
  }

  test('with nothing left for the lane, the worker ended without a result', () => {
    expect(host({})).toHaveBeenCalledWith('worker-1', null, {
      finalText: null,
    });
  });

  test('a queued input or a batch piped past the cursor is not the end', () => {
    expect(host({ queued: 1 })).not.toHaveBeenCalled();
    expect(host({ stored: ['followup-2'] })).not.toHaveBeenCalled();
  });

  test('the follow-up a warm runner answered this turn counts as answered', () => {
    // Its IPC receipt is acknowledged after this runs: the input is still
    // past the committed cursor.
    const receipts = {
      ipcReceipts: [
        {
          deliveryId: 'd-1',
          chatJid: LANE,
          cursor: { timestamp: 't2', id: 'followup-1' },
          coveredCursors: [
            { timestamp: 't1', id: 'followup-0' },
            { timestamp: 't2', id: 'followup-1' },
          ],
        },
      ],
    };
    expect(
      host({ stored: ['followup-0', 'followup-1'] }, receipts),
    ).toHaveBeenCalledWith('worker-1', null, { finalText: null });
    // One piped behind it is not.
    expect(
      host({ stored: ['followup-1', 'followup-2'] }, receipts),
    ).not.toHaveBeenCalled();
  });
});

describe('a stop of the delegating session (breakLane)', () => {
  /** breakLane and what releases the reports it keeps. */
  function host(input: {
    activeRunId: string | null;
    queued: { id: string; chat_jid: string }[];
  }) {
    const released: unknown[][] = [];
    const globals: Record<string, unknown> = {
      crypto: { randomUUID: () => 'uuid-1' },
      cancelQueuedFollowUpsAtCutoff: vi.fn(() => []),
      isDelegatedReportInput: (item: { id: string }) =>
        item.id.startsWith('work-report-'),
      listQueuedFollowUps: () => input.queued,
      releaseQueuedFollowUpBatch: (items: unknown[], runId: string) => {
        released.push([items, runId]);
        return true;
      },
      broadcastFollowUpBatchUpdate: vi.fn(),
      enqueueReleasedFollowUp: vi.fn(),
      moveMessagesToIngestTail: vi.fn(),
      cancelAutomationInputs: vi.fn(),
      broadcastFollowUpUpdate: vi.fn(),
      getChannelType,
      clearStandaloneProcessingIndicator: vi.fn(),
      closeRetryWaitTurnsForWithdrawnInputs: vi.fn(),
      channelTurnScopeForInput: vi.fn(),
      endUsageLimitWait: vi.fn(),
      interruptActiveSessionRun: vi.fn(() => ({
        activeRunId: input.activeRunId,
        interrupted: input.activeRunId !== null,
      })),
      queue: { stopArmedRetry: vi.fn(() => false) },
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('releaseKeptReports');
    harness.install('requeueKeptReportsAfterReset');
    // What a /clear or /fresh runs once its cursor is set, as main() wires it.
    harness.installCallArgument(
      'afterSessionReset',
      'main',
      'setAfterSessionReset',
      0,
    );
    return { globals, released };
  }
  const report = { id: 'work-report-w1-7', chat_jid: LANE };
  const typed = { id: 'in-9', chat_jid: LANE };

  test('with no query left in the lane, the kept reports run now', () => {
    const { globals, released } = host({
      activeRunId: null,
      queued: [typed, report],
    });
    (globals.breakLane as (...args: unknown[]) => unknown)(LANE, 'stop');
    expect(released).toEqual([[[report], 'recovery:uuid-1']]);
    expect(globals.enqueueReleasedFollowUp).toHaveBeenCalledWith(report);
  });

  test('a query the stop ends dispatches them itself', () => {
    const { globals, released } = host({
      activeRunId: 'run-1',
      queued: [report],
    });
    (globals.breakLane as (...args: unknown[]) => unknown)(LANE, 'stop');
    expect(released).toEqual([]);
  });

  test('after /clear or /fresh they move past the new cursor and run', () => {
    const { globals, released } = host({
      activeRunId: null,
      queued: [typed, report],
    });
    (globals.afterSessionReset as (lane: string) => void)(LANE);
    expect(globals.moveMessagesToIngestTail).toHaveBeenCalledWith(LANE, [
      report.id,
    ]);
    expect(released).toEqual([[[report], 'recovery:uuid-1']]);
  });

  test('a report it keeps is relayed, but its request goes no further', () => {
    const { globals } = host({ activeRunId: 'run-1', queued: [typed, report] });
    const endDelegatingRequests = vi.fn();
    globals.endDelegatingRequests = endDelegatingRequests;
    (globals.breakLane as (...args: unknown[]) => unknown)(LANE, 'stop');
    expect(endDelegatingRequests).toHaveBeenCalledWith(LANE, [report.id]);
  });

  test('keeps the queued reports of delegated items', () => {
    const keep = () => true;
    const cancelQueuedFollowUpsAtCutoff = vi.fn(() => []);
    const globals: Record<string, unknown> = {
      listQueuedFollowUps: () => [],
      cancelQueuedFollowUpsAtCutoff,
      isDelegatedReportInput: keep,
      cancelAutomationInputs: vi.fn(),
      broadcastFollowUpUpdate: vi.fn(),
      getChannelType,
      clearStandaloneProcessingIndicator: vi.fn(),
      closeRetryWaitTurnsForWithdrawnInputs: vi.fn(),
      channelTurnScopeForInput: vi.fn(),
      endUsageLimitWait: vi.fn(),
      interruptActiveSessionRun: vi.fn(() => ({
        activeRunId: null,
        interrupted: false,
      })),
      queue: { stopArmedRetry: vi.fn(() => false) },
      settleCancelledFollowUp: vi.fn(),
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('releaseKeptReports');
    harness.install('cancelQueuedInputsOfLane');
    (globals.breakLane as (...args: unknown[]) => unknown)(LANE, 'stop');
    (globals.cancelQueuedInputsOfLane as (lane: string) => void)(LANE);
    expect(cancelQueuedFollowUpsAtCutoff).toHaveBeenCalledTimes(2);
    for (const call of cancelQueuedFollowUpsAtCutoff.mock
      .calls as unknown[][]) {
      expect(call[0]).toBe(LANE);
      expect(call[2]).toBe(keep);
    }
  });
});
