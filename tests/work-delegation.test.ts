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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-delegation-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    STORE_DIR: path.join(root, 'store'),
    GROUPS_DIR: path.join(root, 'groups'),
    DATA_DIR: root,
    isDockerAvailable: () => false,
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// The billing gate the host applies before any run, toggled per test.
let billingAllowed = true;
vi.mock('../src/billing.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  checkBillingAccessFresh: () => ({ allowed: billingAllowed }),
}));
// A delegated worker shares its session's directory: no worktree, ever.
const createSessionWorktree = vi.fn();
vi.mock('../src/session-worktree.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  createSessionWorktree: (...args: unknown[]) => createSessionWorktree(...args),
}));

// One connection with a model list, for delegations that name a model, and
// the workspace's own provider environment, set per test.
const workspaceEnv = vi.hoisted(() => ({
  current: {} as Record<string, string>,
}));
vi.mock('../src/runtime-config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  getContainerEnvConfig: () => workspaceEnv.current,
  getProviders: () => [
    {
      id: 'glm',
      name: 'GLM',
      type: 'third_party',
      enabled: true,
      anthropicBaseUrl: 'https://glm.example.test',
      anthropicModel: 'glm-5.3',
      anthropicAuthToken: 'glm-token',
      models: [
        { id: 'glm-5.3', efforts: ['low', 'high'] },
        { id: 'glm-5.3-air', efforts: ['low'] },
        { id: 'glm-5.3-pro', efforts: ['low', 'medium', 'high'] },
      ],
      codexOAuthCredentials: null,
    },
  ],
}));

const db = await import('../src/db.js');
const store = await import('../src/work-item-store.js');
const service = await import('../src/work-item-service.js');
const runtime = await import('../src/work-item-runtime.js');
const gate = await import('../src/team-gate.js');
const replySource = await import('../src/channel-reply-source.js');
const sessions = await import('../src/session-factory.js');
const webContext = await import('../src/web-context.js');
const stateStore = await import('../src/runtime-state-store.js');
const containerRunner = await import('../src/container-runner.js');
const worktreeStore = await import('../src/session-worktree-store.js');
const { createRuntimeSourceHarness } =
  await import('./helpers/runtime-source.js');
const { GroupQueue } = await import('../src/group-queue.js');
const usageWait = await import('../src/usage-limit-wait.js');

import type { ChannelTurnContext, NewMessage } from '../src/types.js';
import type { WorkItem } from '../src/work-items.js';

const OWNER = 'mt-owner';
const WORKSPACE = 'web:mt-ws';
const FOLDER = 'mt-ws';
const SINGLE_WORKSPACE = 'web:st-ws';
const SINGLE_FOLDER = 'st-ws';
const MAIN = 'mt-main';
const MAIN_2 = 'mt-main-2';
const SINGLE_MAIN = 'st-main';
const TOPIC_JID = 'feishu:oc_topicgroup#acct:acct-1#thread:omt_77';

const laneOf = (agentId: string, workspace = WORKSPACE) =>
  `${workspace}#agent:${agentId}`;

const stopped: string[] = [];
const broadcasts: string[] = [];
const laneMessages: { laneJid: string; text: string; id: string }[] = [];
const wake = vi.fn();
/** The host's real queue handoff and startup recovery, without a live runner. */
function capacityHost(realQueue?: InstanceType<typeof GroupQueue>) {
  const queue = {
    getActiveQueryId: vi.fn((_lane: string): string | null => null),
    hasArmedRetry: vi.fn(() => false),
    reserveNextQuery: vi.fn(() => null),
    hasPendingInputTask: () => false,
  };
  const enqueueReleasedFollowUp = vi.fn();
  const globals: Record<string, unknown> = {
    queue: realQueue ?? queue,
    queueMicrotask,
    clearSteeringInterrupt: vi.fn(),
    shuttingDown: false,
    crypto: globalThis.crypto,
    isBlockedDelegatedWorker: service.isBlockedDelegatedWorker,
    restoreCancelledWorkerAnswer: service.restoreCancelledWorkerAnswer,
    admitDelegatedWorkerInput: service.admitDelegatedWorkerInput,
    breakLane: (lane: string) => db.cancelQueuedFollowUpsAtCutoff(lane),
    cancelQueuedFollowUp: db.cancelQueuedFollowUp,
    cancelQueuedFollowUpsAtCutoff: db.cancelQueuedFollowUpsAtCutoff,
    listQueuedFollowUps: db.listQueuedFollowUps,
    cancelAutomationInputs: vi.fn(),
    closeRetryWaitTurnsForWithdrawnInputs: vi.fn(),
    channelTurnScopeForInput: vi.fn(),
    endUsageLimitWait: usageWait.endUsageLimitWait,
    getChannelType: () => null,
    resolveTeamRole: service.resolveTeamRole,
    lastAgentTimestamp: {},
    EMPTY_CURSOR: { timestamp: '', id: '' },
    getMessagesSince: db.getMessagesSince,
    cancelPendingInboundMessage: db.cancelPendingInboundMessage,
    getUsageLimitWait: stateStore.getUsageLimitWait,
    withdrawQueuedInputsOutsideAudience: vi.fn(),
    listQueuedAutomationFollowUps: db.listQueuedAutomationFollowUps,
    getQueuedFollowUpChatJids: db.getQueuedFollowUpChatJids,
    claimNextQueuedFollowUpBatch: db.claimNextQueuedFollowUpBatch,
    releaseQueuedFollowUpBatch: db.releaseQueuedFollowUpBatch,
    broadcastFollowUpUpdate: vi.fn(),
    enqueueReleasedFollowUp,
  };
  const harness = createRuntimeSourceHarness(globals);
  for (const name of [
    'dispatchNextQueuedFollowUp',
    'broadcastFollowUpBatchUpdate',
    'releaseQueuedFollowUpsToColdReader',
    'resumeDelegatedWorkerQueue',
    'cancelReleasedWorkerAnswers',
    'cancelFollowUp',
    'settleCancelledFollowUp',
    'cancelQueuedInputsOfLane',
    'recoverDurableFollowUps',
  ])
    harness.install(name);
  if (realQueue) {
    harness.installCallArgument(
      'onTeardown',
      'main',
      'queue.setOnRunnerQueryTeardown',
      0,
    );
    realQueue.setOnRunnerQueryTeardown(
      globals.onTeardown as (lane: string) => void,
    );
  }
  return {
    queue,
    enqueueReleasedFollowUp,
    cursors: globals.lastAgentTimestamp as Record<
      string,
      ReturnType<typeof db.getMessageCursor>
    >,
    dispatch: globals.dispatchNextQueuedFollowUp as (
      lane: string,
    ) => Promise<void>,
    resume: globals.resumeDelegatedWorkerQueue as (lane: string) => void,
    stop: globals.breakLane as (lane: string) => void,
    cancelReleasedWorkerAnswers: globals.cancelReleasedWorkerAnswers as (
      lane: string,
    ) => void,
    cancel: globals.cancelFollowUp as (
      lane: string,
      id: string,
    ) => { ok: boolean },
    release: globals.releaseQueuedFollowUpsToColdReader as (
      lane: string,
    ) => boolean,
    recover: globals.recoverDurableFollowUps as () => void,
  };
}

const host = capacityHost();
const resumeWorker = vi.fn(host.resume);
const admitModes: (string | undefined)[] = [];
/** How the lane takes the next inputs. */
let admission: 'started' | 'queued' | 'steered' = 'started';
/** Every admission throws: a delegation fails half way. */
let failAdmissions = false;
/** Runs once, as the next session is created. */
let duringSessionCreation: (() => void) | null = null;

function installHooks(): void {
  runtime.setWorkItemRuntimeHooks({
    admitInput: (input) => {
      if (failAdmissions) throw new Error('queue unavailable');
      admitModes.push(input.mode);
      return admission;
    },
    wake,
    resumeWorker,
    workerAnswerCancelled: vi.fn(),
    cancelReleasedWorkerAnswers: host.cancelReleasedWorkerAnswers,
    broadcastNewMessage: vi.fn(),
    stopLane: (laneJid) => {
      host.stop(laneJid);
      stopped.push(laneJid);
    },
    drainLane: vi.fn(),
    postReply: async () => ({ ok: true, providerMessageId: null }),
    postLaneMessage: async (laneJid, text, id) => {
      laneMessages.push({ laneJid, text, id });
    },
    broadcastWorkItemEvent: (event) => broadcasts.push(event.item.id),
  });
}

function createSession(
  id: string,
  extra: {
    workspace?: string;
    folder?: string;
    kind?: 'conversation' | 'spawn';
    source_kind?: string;
  } = {},
): void {
  db.createAgent({
    id,
    group_folder: extra.folder ?? FOLDER,
    chat_jid: extra.workspace ?? WORKSPACE,
    name: `会话 ${id}`,
    prompt: '',
    status: 'idle',
    kind: extra.kind ?? 'conversation',
    created_by: OWNER,
    created_at: new Date().toISOString(),
    completed_at: null,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
    ...(extra.source_kind ? { source_kind: extra.source_kind } : {}),
  } as never);
}

let inputSeq = 0;
/** An input the owner typed in a session (Web unless routed elsewhere). */
function ownerInput(
  agentId: string,
  route: { sourceJid?: string; channelContext?: ChannelTurnContext } = {},
): { chatJid: string; messageId: string } {
  const chatJid = laneOf(agentId);
  const messageId = `in-${++inputSeq}`;
  db.ensureChatExists(chatJid);
  db.storeMessageDirect(
    messageId,
    chatJid,
    OWNER,
    '老板',
    '帮我把这件事派出去',
    new Date(Date.now() + inputSeq).toISOString(),
    false,
    route,
  );
  return { chatJid, messageId };
}

/**
 * The caller as the host builds it: an owner turn answering `origin`, or
 * (null) a turn the owner did not start.
 */
function callerOf(
  agentId: string,
  origin: { chatJid: string; messageId: string } | null = ownerInput(agentId),
  folder = FOLDER,
) {
  return {
    folder,
    agentId,
    ownerTurn: vi.fn(() => (origin ? { input: origin } : null)),
  };
}

async function delegate(
  caller: ReturnType<typeof callerOf>,
  extra: Record<string, unknown> = {},
) {
  return service.handleWorkIpc(caller, {
    type: 'work_delegate',
    title: '调研竞品',
    task: '整理三家竞品的定价',
    inputTurnId: 'turn-1',
    ...extra,
  });
}

async function delegateOk(
  agentId = MAIN,
  extra: Record<string, unknown> = {},
  origin?: { chatJid: string; messageId: string },
): Promise<WorkItem> {
  const result = await delegate(
    callerOf(agentId, origin ?? ownerInput(agentId)),
    extra,
  );
  expect(result).toMatchObject({ ok: true });
  const { workItemId } = (result as { data: { workItemId: string } }).data;
  return store.getWorkItem(workItemId)!;
}

function report(item: WorkItem, state: string, summary = '做完了') {
  return service.handleWorkIpc(
    { folder: FOLDER, agentId: item.agentId },
    { type: 'work_report', state, summary },
  );
}

function rows(laneJid: string): NewMessage[] {
  return db.getMessagesSince(laneJid, { timestamp: '', id: '' });
}

/** The work_report inputs a session received, oldest first. */
function reportsIn(agentId: string): NewMessage[] {
  return rows(laneOf(agentId)).filter(
    (row) =>
      row.source_kind === 'work_item_input' &&
      gate.readTeamInput(row.attachments)?.tag === 'work_report',
  );
}

function attrsOf(row: NewMessage): Record<string, string | null> {
  return Object.fromEntries(gate.readTeamInput(row.attachments)!.attrs);
}

/** End every open delegated item, so each test starts under the limits. */
function settleOpenItems(): void {
  for (const item of store.listOpenDelegatedWorkItems()) {
    store.updateWorkItem(
      item.id,
      {
        status: 'ended',
        outcome: 'completed',
        endedAt: new Date().toISOString(),
      },
      new Date().toISOString(),
    );
  }
}

beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: OWNER,
    username: OWNER,
    password_hash: 'hash',
    display_name: '老板',
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
    must_change_password: false,
  });
  const profile = db.getOrCreateDefaultAgentProfile(OWNER);
  for (const [jid, folder, mode] of [
    [WORKSPACE, FOLDER, 'host'],
    [SINGLE_WORKSPACE, SINGLE_FOLDER, 'container'],
  ] as const) {
    db.setRegisteredGroup(jid, {
      name: folder,
      folder,
      added_at: now,
      executionMode: mode,
      created_by: OWNER,
    });
    db.assignWorkspaceAgentProfile(folder, profile.id);
  }
  db.setWorkspaceWorkMode(FOLDER, 'multi');
  createSession(MAIN);
  createSession(MAIN_2);
  createSession(SINGLE_MAIN, {
    workspace: SINGLE_WORKSPACE,
    folder: SINGLE_FOLDER,
  });
  webContext.setWebDeps({
    // A new session announces itself: a test may act right then, while the
    // delegation that made it awaits it.
    broadcastAgentStatus: vi.fn(() => {
      const step = duringSessionCreation;
      duringSessionCreation = null;
      step?.();
    }),
    broadcastAgentRemoved: vi.fn(),
    queue: { stopGroup: vi.fn(async () => {}) },
  } as unknown as Parameters<typeof webContext.setWebDeps>[0]);
  installHooks();
});

beforeEach(() => {
  settleOpenItems();
  stopped.length = 0;
  broadcasts.length = 0;
  laneMessages.length = 0;
  billingAllowed = true;
  failAdmissions = false;
  admission = 'started';
  db.setWorkspaceWorkMode(FOLDER, 'multi');
  createSessionWorktree.mockClear();
  wake.mockClear();
  resumeWorker.mockClear();
  host.enqueueReleasedFollowUp.mockClear();
  host.queue.reserveNextQuery.mockClear();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('work_delegate', () => {
  test('creates the item and its worker session, without a worktree, and assigns the task', async () => {
    const origin = ownerInput(MAIN);
    const caller = callerOf(MAIN, origin);
    const result = await delegate(caller, {
      context: '用户关心价格带',
      files: ['docs/pricing.md', ' src/a.ts '],
    });
    expect(result.ok).toBe(true);
    const data = (result as { data: { workItemId: string; seq: number } }).data;
    // The Runner's inputTurnId reaches the host's owner-turn lookup.
    expect(caller.ownerTurn).toHaveBeenCalledWith('turn-1');
    const item = store.getWorkItem(data.workItemId)!;
    expect(data.seq).toBe(item.seq);
    expect(item).toMatchObject({
      origin: 'delegated',
      originAgentId: MAIN,
      originInputId: origin.messageId,
      channelJid: laneOf(MAIN),
      sourceRouteJid: laneOf(MAIN),
      status: 'open',
      title: '调研竞品',
      mandate: {
        strength: 'explicit',
        requesterImId: null,
        requesterName: '老板',
        requesterListed: true,
        requesterIsOwner: true,
        matchedRules: [],
        settingsVersion: 0,
        writable: true,
      },
    });
    expect(item.sourceMessageId).toMatch(/^delegate:[0-9a-f-]{36}$/);
    expect(db.getAgent(item.agentId)).toMatchObject({
      kind: 'conversation',
      source_kind: 'work_item',
      chat_jid: WORKSPACE,
      name: '调研竞品',
    });
    // A host workspace, and still no worktree: it shares MAIN's directory.
    expect(createSessionWorktree).not.toHaveBeenCalled();
    expect(service.teamLaneOf(db.getAgent(item.agentId))).toEqual({
      role: 'worker',
      workItemId: item.id,
      writable: true,
      origin: 'delegated',
    });

    const [assignment] = rows(laneOf(item.agentId));
    expect(assignment).toMatchObject({
      id: `work-assignment-${item.id}`,
      source_kind: 'work_item_input',
      content:
        '整理三家竞品的定价\n\n## 背景\n用户关心价格带\n\n## 相关文件\n- docs/pricing.md\n- src/a.ts',
    });
    expect(gate.readTeamInput(assignment.attachments)).toMatchObject({
      tag: 'work_assignment',
      attrs: [
        ['item', `#${item.seq}`],
        ['id', item.id],
        ['origin', 'delegated'],
        ['writable', 'true'],
      ],
    });
    expect(
      gate.teamInputFrameOf({
        sender_name: 'HappyClaw',
        attachments: assignment.attachments ?? undefined,
      }),
    ).toEqual({
      before: `<work_assignment item="#${item.seq}" id="${item.id}" origin="delegated" writable="true"/>\n<request>`,
      after: '</request>',
    });
    expect(wake).toHaveBeenCalledWith(WORKSPACE, item.agentId);
    expect(broadcasts).toContain(item.id);
    // The task itself is the item's request in its timeline.
    expect(store.listWorkEvents(item.id)).toEqual([
      expect.objectContaining({ kind: 'input', text: '整理三家竞品的定价' }),
    ]);
  });

  test("the worker starts on its session's model choice as it is now; none when it has none", async () => {
    db.setSessionModelSelection(FOLDER, MAIN, 'conn-main', OWNER, {
      model: 'model-main',
      effort: 'low',
    });
    const picked = await delegateOk(MAIN);
    expect(db.getSessionModelSelectionDetail(FOLDER, picked.agentId)).toEqual({
      modelConfigId: 'conn-main',
      model: 'model-main',
      effort: 'low',
      updatedBy: OWNER,
    });
    // A later change of the session does not reach a worker already made.
    db.setSessionModelSelection(FOLDER, MAIN, null);
    expect(
      db.getSessionModelSelectionDetail(FOLDER, picked.agentId)?.model,
    ).toBe('model-main');
    const unpicked = await delegateOk(MAIN);
    expect(
      db.getSessionModelSelectionDetail(FOLDER, unpicked.agentId),
    ).toBeNull();
  });

  test("a named model runs the worker on it, on the session's connection", async () => {
    db.setSessionModelSelection(FOLDER, MAIN, 'glm', OWNER, {
      model: 'glm-5.3',
      effort: 'high',
    });
    const item = await delegateOk(MAIN, { model: 'glm-5.3-air' });
    // A new model takes its own default effort, not the session's high.
    expect(db.getSessionModelSelectionDetail(FOLDER, item.agentId)).toEqual({
      modelConfigId: 'glm',
      model: 'glm-5.3-air',
      effort: null,
      updatedBy: OWNER,
    });
    // An effort alone keeps the session's model.
    const effortOnly = await delegateOk(MAIN, { effort: 'low' });
    expect(
      db.getSessionModelSelectionDetail(FOLDER, effortOnly.agentId),
    ).toMatchObject({ modelConfigId: 'glm', model: 'glm-5.3', effort: 'low' });
    // work_delegations shows both model and effort.
    const listed = await service.handleWorkIpc(
      callerOf(MAIN, ownerInput(MAIN)),
      {
        type: 'work_delegations',
      },
    );
    expect(
      (
        listed as {
          data: Array<{
            seq: number;
            model: string | null;
            effort: string | null;
          }>;
        }
      ).data,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          seq: item.seq,
          model: 'glm-5.3-air',
          // What it runs at: the model's own default.
          effort: 'low',
        }),
        expect.objectContaining({
          seq: effortOnly.seq,
          model: 'glm-5.3',
          effort: 'low',
        }),
      ]),
    );
    db.setSessionModelSelection(FOLDER, MAIN, null);
  });

  test('effort-only delegation preserves workspace agent-profile binding.model when session has no explicit pick', async () => {
    const profile = db.getOrCreateDefaultAgentProfile(OWNER);
    db.assignWorkspaceAgentProfile(FOLDER, profile.id);
    db.setWorkspaceWorkMode(FOLDER, 'multi');
    db.updateAgentProfile(profile.id, OWNER, {
      modelConfigId: 'glm',
      model: 'glm-5.3-air',
    });
    db.setSessionModelSelection(FOLDER, MAIN, null);
    try {
      const res = await delegate(callerOf(MAIN, ownerInput(MAIN)), {
        effort: 'low',
      });
      expect(res).toEqual({
        ok: true,
        data: expect.objectContaining({ model: 'glm-5.3-air', effort: 'low' }),
      });
      const id = (res as { ok: true; data: { workItemId: string } }).data
        .workItemId;
      const item = store.getWorkItem(id)!;
      expect(db.getSessionModelSelectionDetail(FOLDER, item.agentId)).toEqual({
        modelConfigId: 'glm',
        model: 'glm-5.3-air',
        effort: 'low',
        updatedBy: OWNER,
      });
    } finally {
      db.updateAgentProfile(profile.id, OWNER, {
        modelConfigId: null,
        model: null,
      });
    }
  });

  describe('whatever the session follows (resolveModelBinding)', () => {
    const ADMIN = 'mt-admin';
    // The connection's own model is glm-5.3; every level names another one.
    const bound = {
      modelConfigId: 'glm',
      model: 'glm-5.3-pro',
      runtimePolicy: { reasoning: { effort: 'high' } } as never,
    };
    const unbound = {
      modelConfigId: null,
      model: null,
      runtimePolicy: { reasoning: { effort: 'inherit' } } as never,
    };
    let ownerMain: string;
    let adminMain: string;
    let plainAgent: string;

    beforeAll(() => {
      const now = new Date().toISOString();
      db.createUser({
        id: ADMIN,
        username: ADMIN,
        password_hash: 'hash',
        display_name: ADMIN,
        role: 'admin',
        status: 'active',
        created_at: now,
        updated_at: now,
        must_change_password: false,
      });
      ownerMain = db.getOrCreateDefaultAgentProfile(OWNER).id;
      adminMain = db.getOrCreateDefaultAgentProfile(ADMIN).id;
      plainAgent = db.createAgentProfile({
        ownerUserId: OWNER,
        name: '没有绑定的智能体',
      }).id;
    });

    afterEach(() => {
      workspaceEnv.current = {};
      db.setSessionModelSelection(FOLDER, MAIN, null);
      db.updateAgentProfile(ownerMain, OWNER, unbound);
      db.updateAgentProfile(adminMain, ADMIN, unbound);
      db.assignWorkspaceAgentProfile(FOLDER, ownerMain);
    });

    function useAgent(profileId: string): void {
      db.assignWorkspaceAgentProfile(FOLDER, profileId);
      db.setWorkspaceWorkMode(FOLDER, 'multi');
    }

    /** What a session's next launch resolves to. */
    function launchOf(agentId: string) {
      const profile = db.peekAgentProfileForWorkspace(FOLDER, OWNER);
      const binding = containerRunner.resolveModelBinding(
        { modelConfigId: profile?.model_config_id, model: profile?.model },
        { groupFolder: FOLDER, agentId },
      );
      const { model, effort } = containerRunner.summarizeModelBinding(
        binding,
        FOLDER,
        agentId,
        profile?.runtime_policy.reasoning.effort === 'high'
          ? 'high'
          : undefined,
      );
      return { source: binding.source, model, effort };
    }

    async function listedModel(item: WorkItem) {
      const listed = (await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_delegations',
      })) as {
        data: { workItemId: string; model: string; effort: string }[];
      };
      const { model, effort } = listed.data.find(
        (entry) => entry.workItemId === item.id,
      )!;
      return { model, effort };
    }

    const levels: [string, () => void][] = [
      [
        'session',
        () =>
          db.setSessionModelSelection(FOLDER, MAIN, 'glm', OWNER, {
            model: 'glm-5.3-pro',
            effort: 'high',
          }),
      ],
      [
        'agent',
        () => {
          db.updateAgentProfile(ownerMain, OWNER, bound);
          useAgent(ownerMain);
        },
      ],
      [
        'owner_main',
        () => {
          db.updateAgentProfile(ownerMain, OWNER, bound);
          useAgent(plainAgent);
        },
      ],
      [
        'system_main',
        () => {
          db.updateAgentProfile(adminMain, ADMIN, bound);
          useAgent(plainAgent);
        },
      ],
    ];

    test.each(levels)('%s', async (source, follow) => {
      follow();
      const running = { source, model: 'glm-5.3-pro', effort: 'high' };
      expect(launchOf(MAIN)).toEqual(running);

      // An effort alone changes only the effort.
      const effortOnly = await delegateOk(MAIN, { effort: 'low' });
      expect(launchOf(effortOnly.agentId)).toMatchObject({
        model: 'glm-5.3-pro',
        effort: 'low',
      });
      expect(await listedModel(effortOnly)).toEqual({
        model: 'glm-5.3-pro',
        effort: 'low',
      });

      // The model it runs on already, by name: the session's effort stays.
      const same = await delegateOk(MAIN, { model: 'glm-5.3-pro' });
      expect(launchOf(same.agentId)).toEqual(running);

      // Nothing named: its model is listed all the same.
      const plain = await delegateOk(MAIN);
      expect(await listedModel(plain)).toEqual({
        model: 'glm-5.3-pro',
        effort: 'high',
      });
    });

    test("the workspace's own environment names its model and takes no pick", async () => {
      workspaceEnv.current = {
        anthropicBaseUrl: 'https://own.example.test',
        anthropicAuthToken: 'own-token',
        anthropicModel: 'own-model',
      };
      useAgent(plainAgent);
      expect(launchOf(MAIN).source).toBe('workspace_env');
      expect(await delegate(callerOf(MAIN), { effort: 'low' })).toMatchObject({
        ok: false,
        error: expect.stringContaining('工作区环境变量'),
      });
      const same = await delegateOk(MAIN, { model: 'own-model' });
      expect(
        db.getSessionModelSelectionDetail(FOLDER, same.agentId),
      ).toBeNull();
      expect(await listedModel(same)).toMatchObject({ model: 'own-model' });
    });

    test('a pick the connection no longer lists is what the session falls back from', async () => {
      db.setSessionModelSelection(FOLDER, MAIN, 'glm', OWNER, {
        model: 'glm-gone',
        effort: 'high',
      });
      expect(launchOf(MAIN)).toMatchObject({ model: 'glm-5.3' });
      const item = await delegateOk(MAIN, { effort: 'low' });
      expect(launchOf(item.agentId)).toMatchObject({
        model: 'glm-5.3',
        effort: 'low',
      });
    });
  });

  test('a model outside the connection, or an effort it does not take, is refused before anything is made', async () => {
    db.setSessionModelSelection(FOLDER, MAIN, 'glm', OWNER, {});
    const unknown = await delegate(callerOf(MAIN, ownerInput(MAIN)), {
      model: 'claude-opus-5-5',
    });
    expect(unknown).toMatchObject({ ok: false });
    const error = (unknown as { error: string }).error;
    expect(error).toContain('claude-opus-5-5');
    expect(error).toContain('可选模型：glm-5.3、glm-5.3-air');
    const badEffort = await delegate(callerOf(MAIN, ownerInput(MAIN)), {
      model: 'glm-5.3-air',
      effort: 'high',
    });
    // The model is right: the reply names its efforts, not the other models.
    expect(badEffort).toEqual({
      ok: false,
      error: '模型 glm-5.3-air 不支持推理档位 high，可选档位：low',
    });
    // Refused before the item: nothing is open.
    expect(store.listOpenDelegatedWorkItems(MAIN)).toEqual([]);
    db.setSessionModelSelection(FOLDER, MAIN, null);
  });

  test('the task alone when no background or files are given', async () => {
    const item = await delegateOk();
    expect(rows(laneOf(item.agentId))[0].content).toBe('整理三家竞品的定价');
  });

  test('a single-task workspace refuses', async () => {
    const result = await delegate(callerOf(SINGLE_MAIN, null, SINGLE_FOLDER));
    expect(result).toEqual({
      ok: false,
      error: '当前工作区是单任务模式，不能派出后台任务；请在当前会话里完成。',
    });
  });

  test('a turn the owner did not start refuses, as does one of another session', async () => {
    const notOwner = {
      ok: false,
      error:
        '只有工作区主人亲自发起的对话可以派出后台任务；请在当前会话里完成。',
    };
    expect(await delegate(callerOf(MAIN, null))).toEqual(notOwner);
    // An owner turn of another session lends nothing.
    expect(await delegate(callerOf(MAIN, ownerInput(MAIN_2)))).toEqual(
      notOwner,
    );
    // A caller the host built without the lookup refuses too.
    expect(
      await service.handleWorkIpc(
        { folder: FOLDER, agentId: MAIN },
        { type: 'work_delegate', title: 't', task: 'x' },
      ),
    ).toEqual(notOwner);
    expect(store.listOpenDelegatedWorkItems()).toEqual([]);
  });

  test('three open items per session and five per workspace', async () => {
    const limit = {
      ok: false,
      error:
        '后台任务已达上限（每个会话最多 3 个、每个工作区最多 5 个同时进行）；请等已有任务完成，或在当前会话里完成。',
    };
    for (let i = 0; i < 3; i++) await delegateOk(MAIN);
    expect(await delegate(callerOf(MAIN))).toEqual(limit);
    // Another session still may, up to the workspace's five.
    await delegateOk(MAIN_2);
    await delegateOk(MAIN_2);
    expect(await delegate(callerOf(MAIN_2))).toEqual(limit);
    // An ended item frees its place.
    const [first] = store.listOpenDelegatedWorkItems(MAIN);
    await report(first, 'ready');
    await delegateOk(MAIN_2);
  });

  test('blocked items do not occupy active concurrency slots until resumed', async () => {
    const limit = {
      ok: false,
      error:
        '后台任务已达上限（每个会话最多 3 个、每个工作区最多 5 个同时进行）；请等已有任务完成，或在当前会话里完成。',
    };
    const a = await delegateOk(MAIN);
    const b = await delegateOk(MAIN);
    await delegateOk(MAIN);
    expect(await delegate(callerOf(MAIN))).toEqual(limit);

    // Waiting for a human answer frees the active slot while staying open.
    await report(a, 'blocked', '预算上限是多少？');
    expect(store.countOpenDelegatedWorkItems({ originAgentId: MAIN })).toBe(3);
    expect(store.countActiveDelegatedWorkItems({ originAgentId: MAIN })).toBe(
      2,
    );
    await delegateOk(MAIN);
    expect(store.countOpenDelegatedWorkItems({ originAgentId: MAIN })).toBe(4);
    expect(store.countActiveDelegatedWorkItems({ originAgentId: MAIN })).toBe(
      3,
    );
    expect(await delegate(callerOf(MAIN))).toEqual(limit);

    // Workspace active count excludes blocked items too.
    await delegateOk(MAIN_2);
    await delegateOk(MAIN_2);
    expect(store.countOpenDelegatedWorkItems({ workspaceJid: WORKSPACE })).toBe(
      6,
    );
    expect(
      store.countActiveDelegatedWorkItems({ workspaceJid: WORKSPACE }),
    ).toBe(5);
    expect(await delegate(callerOf(MAIN_2))).toEqual(limit);

    await report(b, 'blocked', '选哪个方案？');
    expect(
      store.countActiveDelegatedWorkItems({ workspaceJid: WORKSPACE }),
    ).toBe(4);
    await delegateOk(MAIN_2);
    expect(
      store.countActiveDelegatedWorkItems({ workspaceJid: WORKSPACE }),
    ).toBe(5);

    // The session has space but the workspace does not. Keep the answer
    // until another worker releases its place.
    expect(store.countActiveDelegatedWorkItems({ originAgentId: MAIN })).toBe(
      2,
    );
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: a.id,
        message: '一万以内',
      }),
    ).toEqual({ ok: true, data: { delivery: 'queued' } });
    expect(store.countActiveDelegatedWorkItems({ originAgentId: MAIN })).toBe(
      2,
    );
    expect(
      store.countActiveDelegatedWorkItems({ workspaceJid: WORKSPACE }),
    ).toBe(5);
    await report(store.listOpenDelegatedWorkItems(MAIN_2)[0], 'ready');
    expect(resumeWorker).toHaveBeenCalledExactlyOnceWith(laneOf(a.agentId));
    expect(
      store.countActiveDelegatedWorkItems({ workspaceJid: WORKSPACE }),
    ).toBe(5);
    expect(store.countActiveDelegatedWorkItems({ originAgentId: MAIN })).toBe(
      3,
    );
    expect(await delegate(callerOf(MAIN))).toEqual(limit);
  });

  test('DELEGATED_OPEN_PER_SESSION and DELEGATED_OPEN_PER_WORKSPACE override active limits', async () => {
    try {
      vi.stubEnv('DELEGATED_OPEN_PER_SESSION', '2');
      vi.stubEnv('DELEGATED_OPEN_PER_WORKSPACE', '4');
      const customLimit = {
        ok: false,
        error:
          '后台任务已达上限（每个会话最多 2 个、每个工作区最多 4 个同时进行）；请等已有任务完成，或在当前会话里完成。',
      };
      await delegateOk(MAIN);
      await delegateOk(MAIN);
      expect(await delegate(callerOf(MAIN))).toEqual(customLimit);
      await delegateOk(MAIN_2);
      await delegateOk(MAIN_2);
      expect(await delegate(callerOf(MAIN_2))).toEqual(customLimit);

      settleOpenItems();
      // Only an unconfigured workspace limit follows a larger session limit.
      vi.unstubAllEnvs();
      vi.stubEnv('DELEGATED_OPEN_PER_SESSION', '6');
      for (let i = 0; i < 6; i++) await delegateOk(MAIN);
      expect(await delegate(callerOf(MAIN))).toEqual({
        ok: false,
        error:
          '后台任务已达上限（每个会话最多 6 个、每个工作区最多 6 个同时进行）；请等已有任务完成，或在当前会话里完成。',
      });

      settleOpenItems();
      vi.stubEnv('DELEGATED_OPEN_PER_WORKSPACE', '4');
      for (let i = 0; i < 4; i++) await delegateOk(MAIN);
      expect(await delegate(callerOf(MAIN))).toEqual({
        ok: false,
        error:
          '后台任务已达上限（每个会话最多 6 个、每个工作区最多 4 个同时进行）；请等已有任务完成，或在当前会话里完成。',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('DELEGATED_OPEN_PER_SESSION and DELEGATED_OPEN_PER_WORKSPACE fall back on invalid values and clamp oversized values', async () => {
    try {
      const defaultLimit = {
        ok: false,
        error:
          '后台任务已达上限（每个会话最多 3 个、每个工作区最多 5 个同时进行）；请等已有任务完成，或在当前会话里完成。',
      };
      for (const bad of ['0', '-1', 'abc', '2.5', '']) {
        settleOpenItems();
        vi.stubEnv('DELEGATED_OPEN_PER_SESSION', bad);
        vi.stubEnv('DELEGATED_OPEN_PER_WORKSPACE', bad);
        for (let i = 0; i < 3; i++) await delegateOk(MAIN);
        expect(await delegate(callerOf(MAIN))).toEqual(defaultLimit);
      }

      settleOpenItems();
      vi.stubEnv('DELEGATED_OPEN_PER_SESSION', '99');
      vi.stubEnv('DELEGATED_OPEN_PER_WORKSPACE', '999');
      const clampedLimit = {
        ok: false,
        error:
          '后台任务已达上限（每个会话最多 20 个、每个工作区最多 50 个同时进行）；请等已有任务完成，或在当前会话里完成。',
      };
      for (let i = 0; i < 20; i++) await delegateOk(MAIN);
      expect(await delegate(callerOf(MAIN))).toEqual(clampedLimit);

      for (let i = 0; i < 20; i++) await delegateOk(MAIN_2);
      const main3 = 'mt-main-clamp-3';
      createSession(main3);
      for (let i = 0; i < 10; i++) await delegateOk(main3);
      expect(await delegate(callerOf(main3))).toEqual(clampedLimit);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('blocked items still count toward the doubled session and workspace limits', async () => {
    for (let i = 0; i < 6; i++) await report(await delegateOk(), 'blocked');
    expect(await delegate(callerOf(MAIN))).toMatchObject({
      ok: false,
      error: expect.stringContaining('未结束的后台任务已达上限'),
    });
    for (let i = 0; i < 4; i++)
      await report(await delegateOk(MAIN_2), 'blocked');
    expect(await delegate(callerOf(MAIN_2))).toMatchObject({
      ok: false,
      error: expect.stringContaining('每个工作区最多 10 个'),
    });
    expect(store.countOpenDelegatedWorkItems({ workspaceJid: WORKSPACE })).toBe(
      10,
    );
    expect(
      store.countActiveDelegatedWorkItems({ workspaceJid: WORKSPACE }),
    ).toBe(0);
    service.stopWorkItem(store.listOpenDelegatedWorkItems(MAIN)[0].id);
    await delegateOk();
  });

  test('concurrent calls do not pass the limit together', async () => {
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map(() => delegate(callerOf(MAIN))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(store.countOpenDelegatedWorkItems({ originAgentId: MAIN })).toBe(3);
  });

  test('billing that does not allow a run refuses', async () => {
    billingAllowed = false;
    expect(await delegate(callerOf(MAIN))).toEqual({
      ok: false,
      error: '当前额度不足，不能派出后台任务。',
    });
    expect(store.listOpenDelegatedWorkItems()).toEqual([]);
  });

  test('team sessions, workers and spawned agents may not delegate', async () => {
    createSession('mt-router', { source_kind: 'team_router' });
    createSession('mt-team-worker', { source_kind: 'work_item' });
    createSession('mt-spawn', { kind: 'spawn' });
    const delegated = await delegateOk();
    for (const agentId of [
      'mt-router',
      'mt-team-worker',
      'mt-spawn',
      delegated.agentId,
    ]) {
      for (const type of [
        'work_delegate',
        'work_delegations',
        'work_stop',
        'work_followup',
      ]) {
        expect(
          await service.handleWorkIpc(callerOf(agentId), {
            type,
            title: 't',
            task: 'x',
            item: `#${delegated.seq}`,
            message: 'm',
          }),
        ).toEqual({
          ok: false,
          error:
            'Only an ordinary session of a multi-task workspace can use this tool.',
        });
      }
    }
  });

  test('a caller of another folder is refused', async () => {
    expect(
      await delegate(callerOf(MAIN, ownerInput(MAIN), SINGLE_FOLDER)),
    ).toMatchObject({ ok: false });
  });

  test('the request is checked against the limits', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ title: '' }, 'title is required.'],
      [{ title: 'x'.repeat(61) }, 'title is limited to 60 characters.'],
      [{ task: '   ' }, 'task is required.'],
      [{ task: 'x'.repeat(8001) }, 'task is limited to 8000 characters.'],
      [{ context: 'x'.repeat(8001) }, 'context is limited to 8000 characters.'],
      [{ files: 'a.ts' }, 'files must be a list of paths.'],
      [
        { files: Array.from({ length: 51 }, (_, i) => `f${i}`) },
        'files is limited to 50 paths.',
      ],
    ];
    for (const [extra, error] of cases) {
      expect(await delegate(callerOf(MAIN), extra)).toEqual({
        ok: false,
        error,
      });
    }
  });
});

describe('blocked worker admission', () => {
  beforeEach(() => {
    vi.stubEnv('DELEGATED_OPEN_PER_SESSION', '1');
    vi.stubEnv('DELEGATED_OPEN_PER_WORKSPACE', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    host.queue.getActiveQueryId.mockReset();
    host.queue.hasArmedRetry.mockReset();
  });

  const active = () =>
    store.countActiveDelegatedWorkItems({ workspaceJid: WORKSPACE });
  const follow = (item: WorkItem, message = '回答') =>
    service.handleWorkIpc(callerOf(item.originAgentId!), {
      type: 'work_followup',
      item: item.id,
      message,
      steer: true,
    });

  async function waitForAnswer(origin = MAIN) {
    const item = await delegateOk(origin);
    expect(await report(item, 'blocked', '请确认')).toMatchObject({ ok: true });
    return item;
  }

  /** The Web handler with a real stored message and an otherwise idle lane. */
  async function answerDirectly(item: WorkItem) {
    const globals: Record<string, unknown> = {
      deps: { queue: host.queue, getRegisteredGroups: () => ({}) },
      crypto: globalThis.crypto,
      normalizeImageAttachments: () => [],
      getAgent: db.getAgent,
      getRegisteredGroup: db.getRegisteredGroup,
      getUserById: db.getUserById,
      ensureChatExists: db.ensureChatExists,
      storeMessageDirect: db.storeMessageDirect,
      getMessageCursor: db.getMessageCursor,
      updateAgentContextInfo: db.updateAgentContextInfo,
      broadcastNewMessage: vi.fn(),
      broadcastFollowUpUpdate: vi.fn(),
      checkBillingAccess: () => ({ allowed: true }),
      admitDelegatedWorkerInput: service.admitDelegatedWorkerInput,
    };
    createRuntimeSourceHarness(
      globals,
      new URL('../src/web.ts', import.meta.url),
    ).install('handleAgentConversationMessage');
    const send = globals.handleAgentConversationMessage as (
      ...args: string[]
    ) => Promise<unknown>;
    expect(
      await send(WORKSPACE, item.agentId, '回答', OWNER, '主人'),
    ).toMatchObject({
      ok: true,
      disposition: 'queued',
    });
    expect(globals.broadcastFollowUpUpdate).toHaveBeenCalledWith(
      laneOf(item.agentId),
    );
  }

  test('withdrawing the last answer before handoff restores the question and wakes the next worker', async () => {
    const alpha = await waitForAnswer();
    const beta = await waitForAnswer();
    const lane = laneOf(alpha.agentId);
    host.queue.getActiveQueryId.mockImplementation((jid) =>
      jid === lane ? 'finishing' : null,
    );
    await answerDirectly(alpha);
    await answerDirectly(alpha);
    await follow(beta);
    const [first, second] = db.listQueuedFollowUps(lane);
    expect(host.cancel(lane, first.id).ok).toBe(true);
    expect(store.getWorkItem(alpha.id)?.lastReport).toBe('progress');
    expect(resumeWorker).not.toHaveBeenCalled();
    expect(host.cancel(lane, second.id).ok).toBe(true);
    expect(store.getWorkItem(alpha.id)).toMatchObject({
      lastReport: 'blocked',
      attention: '请确认',
    });
    service.failDelegatedWorkerRun(alpha.agentId, null);
    expect(
      store.listWorkEvents(alpha.id).some((e) => e.kind === 'reminder'),
    ).toBe(false);
    expect(resumeWorker).toHaveBeenCalledExactlyOnceWith(laneOf(beta.agentId));
    expect(active()).toBe(1);
  });

  test('a later cancellation never rolls back an answer already handed off', async () => {
    const alpha = await waitForAnswer();
    await follow(alpha);
    const lane = laneOf(alpha.agentId);
    host.queue.getActiveQueryId.mockReturnValue('answering');
    await answerDirectly(alpha);
    const [queued] = db.listQueuedFollowUps(lane);
    expect(host.cancel(lane, queued.id).ok).toBe(true);
    service.reconcileDelegatedWorkItems();
    expect(store.getWorkItem(alpha.id)).toMatchObject({
      lastReport: 'progress',
      attention: null,
    });
    expect(active()).toBe(1);
  });

  test('restart restores an unanswered question after cancellation committed without a handoff', async () => {
    const alpha = await waitForAnswer();
    const lane = laneOf(alpha.agentId);
    host.queue.getActiveQueryId.mockReturnValue('finishing');
    await answerDirectly(alpha);
    db.cancelQueuedFollowUpsAtCutoff(lane);
    db.closeDatabase();
    db.initDatabase();
    service.reconcileDelegatedWorkItems();
    expect(store.getWorkItem(alpha.id)).toMatchObject({
      lastReport: 'blocked',
      attention: '请确认',
    });
    expect(active()).toBe(0);
  });

  test.each(['ready', 'failed', 'run failure', 'stopped'])(
    'an old turn ending in %s never replays parked direct or forwarded answers',
    async (outcome) => {
      const alpha = await waitForAnswer();
      const beta = await delegateOk();
      const lane = laneOf(alpha.agentId);
      await answerDirectly(alpha);
      await follow(alpha);
      expect(db.listQueuedFollowUps(lane)).toHaveLength(2);
      if (outcome === 'stopped') service.stopWorkItem(alpha.id);
      else if (outcome === 'run failure')
        service.failDelegatedWorkerRun(alpha.agentId, 'failed');
      else expect(await report(alpha, outcome)).toMatchObject({ ok: true });
      await report(beta, 'ready');
      db.closeDatabase();
      db.initDatabase();
      host.recover();
      service.reconcileDelegatedWorkItems();
      expect(rows(lane).filter((m) => m.content === '回答')).toHaveLength(0);
      expect(db.listQueuedFollowUps(lane)).toHaveLength(0);
      expect(host.enqueueReleasedFollowUp).not.toHaveBeenCalledWith(
        expect.objectContaining({ chat_jid: lane }),
      );
    },
  );

  test.each([false, true])(
    'a usage reset readmits a blocked worker or waits for a slot (full: %s)',
    async (full) => {
      const alpha = await waitForAnswer();
      const lane = laneOf(alpha.agentId);
      const message = rows(lane)[0];
      usageWait.bindUsageLimitWaitHost({
        releaseLane: host.release,
        hasQueuedInput: (jid) => db.listQueuedFollowUps(jid).length > 0,
        discardQueuedInput: vi.fn(),
        broadcast: vi.fn(),
      });
      try {
        stateStore.reserveUsageLimitWait({
          scopeKey: lane,
          inputKey: message.id,
          resetAt: new Date().toISOString(),
          resumeAt: new Date().toISOString(),
          maxWaits: 3,
        });
        db.setMessageFollowUp(lane, message.id, {
          mode: 'queue',
          status: 'queued',
          runId: `usage-limit:${message.id}`,
        });
        service.reconcileDelegatedWorkItems();
        expect(active()).toBe(0);
        const beta = full ? await delegateOk() : null;
        usageWait.resumeUsageLimitWait(lane);
        if (beta) {
          expect(host.enqueueReleasedFollowUp).not.toHaveBeenCalled();
          expect(db.listQueuedFollowUps(lane)).toHaveLength(1);
          await report(beta, 'ready');
        }
        expect(active()).toBe(1);
        expect(host.enqueueReleasedFollowUp).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: message.id }),
        );
        // During the replay it is still the original input at the cursor.
        // Withdrawing an unrelated queued answer must not release its slot.
        host.queue.getActiveQueryId.mockReturnValue('replaying');
        await answerDirectly(alpha);
        const [answer] = db.listQueuedFollowUps(lane);
        expect(host.cancel(lane, answer.id).ok).toBe(true);
        expect(stateStore.getUsageLimitWait(lane)?.state).toBe('resumed');
        expect(active()).toBe(1);
        usageWait.settleUsageLimitWaitAfterSuccess(lane);
        expect(stateStore.getUsageLimitWait(lane)).toBeNull();
      } finally {
        stateStore.clearUsageLimitWait(lane);
        usageWait.bindUsageLimitWaitHost(null);
      }
    },
  );

  test('runner teardown leaves queued input behind the scheduled retry timer', async () => {
    const alpha = await delegateOk();
    const lane = laneOf(alpha.agentId);
    const queue = new GroupQueue();
    queue.setHostModeChecker(() => true);
    vi.useFakeTimers();
    try {
      const retryHost = capacityHost(queue);
      const turn = vi.fn(async () => {
        if (turn.mock.calls.length > 1) return true;
        const { messageId } = ownerInput(alpha.agentId);
        db.setMessageFollowUp(lane, messageId, {
          mode: 'queue',
          status: 'queued',
        });
        return false;
      });
      queue.enqueueTask(lane, 'original-turn', turn);
      await vi.advanceTimersByTimeAsync(4999);
      expect(queue.hasArmedRetry(lane)).toBe(true);
      expect(retryHost.enqueueReleasedFollowUp).not.toHaveBeenCalled();
      expect(db.listQueuedFollowUps(lane)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1100);
      expect(turn).toHaveBeenCalledTimes(2);
      expect(queue.hasArmedRetry(lane)).toBe(false);
      expect(retryHost.enqueueReleasedFollowUp).toHaveBeenCalledOnce();
    } finally {
      await queue.shutdown(0);
      vi.useRealTimers();
    }
  });

  test.each(['work_followup', 'Web'])(
    '%s: waiting behind another worker, then handed off exactly once',
    async (source) => {
      const alpha = await waitForAnswer();
      const beta = await delegateOk();
      const lane = laneOf(alpha.agentId);
      wake.mockClear();
      if (source === 'Web') await answerDirectly(alpha);
      else
        expect(await follow(alpha)).toEqual({
          ok: true,
          data: { delivery: 'queued' },
        });
      expect(wake).not.toHaveBeenCalled();
      expect(db.listQueuedFollowUps(lane).map((m) => m.content)).toEqual([
        '回答',
      ]);
      expect(rows(lane).some((m) => m.content === '回答')).toBe(false);
      // Neither an idle warm runner nor a late report can bypass capacity.
      await host.dispatch(lane);
      expect(host.queue.reserveNextQuery).toHaveBeenCalledWith(
        lane,
        service.isBlockedDelegatedWorker,
      );
      expect(service.isBlockedDelegatedWorker(lane)).toBe(true);
      expect(await report(alpha, 'progress')).toMatchObject({ ok: false });
      expect(active()).toBe(1);
      expect(await report(beta, 'ready')).toMatchObject({ ok: true });
      service.reconcileDelegatedWorkItems();
      expect(active()).toBe(1);
      expect(resumeWorker).toHaveBeenCalledExactlyOnceWith(lane);
      expect(host.enqueueReleasedFollowUp).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ chat_jid: lane, content: '回答' }),
      );
      expect(db.listQueuedFollowUps(lane)).toHaveLength(0);
      expect(rows(lane).filter((m) => m.content === '回答')).toHaveLength(1);
      expect(store.getWorkItem(alpha.id)).toMatchObject({
        lastReport: 'progress',
        attention: null,
      });
    },
  );

  test('a restart keeps a full lane parked and recovers a committed release without any new input', async () => {
    const alpha = await waitForAnswer();
    const beta = await delegateOk();
    const lane = laneOf(alpha.agentId);
    await follow(alpha);
    db.closeDatabase();
    db.initDatabase();
    const restarted = capacityHost();
    restarted.recover();
    service.reconcileDelegatedWorkItems();
    expect(db.listQueuedFollowUps(lane)).toHaveLength(1);
    expect(resumeWorker).not.toHaveBeenCalled();
    // The old process ended beta, but died before it could wake alpha.
    store.updateWorkItem(
      beta.id,
      { status: 'ended', outcome: 'completed' },
      new Date().toISOString(),
    );
    db.closeDatabase();
    db.initDatabase();
    restarted.recover();
    service.reconcileDelegatedWorkItems();
    service.reconcileDelegatedWorkItems();
    expect(resumeWorker).toHaveBeenCalledExactlyOnceWith(lane);
    expect(rows(lane).filter((m) => m.content === '回答')).toHaveLength(1);
    expect(active()).toBe(1);
  });

  test('stopping a parked worker cancels its queued answer and never wakes it', async () => {
    const alpha = await waitForAnswer();
    const beta = await delegateOk();
    await follow(alpha);
    service.stopWorkItem(alpha.id);
    await report(beta, 'ready');
    host.recover();
    service.reconcileDelegatedWorkItems();
    expect(db.listQueuedFollowUps(laneOf(alpha.agentId))).toHaveLength(0);
    expect(rows(laneOf(alpha.agentId)).some((m) => m.content === '回答')).toBe(
      false,
    );
    expect(resumeWorker).not.toHaveBeenCalled();
    expect(active()).toBe(0);
  });

  test('a stop after grant but before the cold reader runs also cancels the answer', async () => {
    const alpha = await waitForAnswer();
    const beta = await delegateOk();
    const lane = laneOf(alpha.agentId);
    await follow(alpha);
    await report(beta, 'ready');
    expect(rows(lane).at(-1)).toMatchObject({
      content: '回答',
      delivery_status: 'released',
    });
    service.stopWorkItem(alpha.id);
    expect(rows(lane).some((m) => m.content === '回答')).toBe(false);
    expect(active()).toBe(0);
  });

  test('a stop commits the cold-reader cutoff even if the host dies before stopLane', async () => {
    const alpha = await delegateOk();
    const lane = laneOf(alpha.agentId);
    const timestamp = new Date().toISOString();
    const release = (id: string) => {
      db.storeMessageDirect(id, lane, OWNER, '主人', id, timestamp, false);
      db.setMessageFollowUp(lane, id, { mode: 'queue', status: 'released' });
    };
    // Equal timestamps, deliberately reversed ids: only the ingest cursor
    // distinguishes the already delivered input from its pending successor.
    release('z-consumed');
    host.cursors[lane] = db.getMessageCursor(lane, 'z-consumed');
    release('a-pending');
    const hooks = runtime.getWorkItemRuntimeHooks();
    const cutoff = vi
      .spyOn(hooks, 'cancelReleasedWorkerAnswers')
      .mockImplementationOnce((jid) => {
        host.cancelReleasedWorkerAnswers(jid);
        throw new Error('abort stop');
      });
    const stop = vi.spyOn(hooks, 'stopLane').mockImplementation(() => {});
    try {
      expect(() => service.stopWorkItem(alpha.id)).toThrow('abort stop');
      expect(store.getWorkItem(alpha.id)?.status).toBe('open');
      expect(rows(lane).at(-1)?.id).toBe('a-pending');
      expect(stop).not.toHaveBeenCalled();
      service.stopWorkItem(alpha.id);
      expect(stop).toHaveBeenCalledWith(lane);
      db.closeDatabase();
      db.initDatabase();
      release('b-later');
      host.recover();
      service.reconcileDelegatedWorkItems();
      expect(
        rows(lane)
          .filter((m) => m.delivery_status === 'released')
          .map((m) => m.id),
      ).toEqual(['z-consumed', 'b-later']);
    } finally {
      cutoff.mockRestore();
      stop.mockRestore();
      delete host.cursors[lane];
    }
  });

  test('two simultaneous answers compete for one slot; a new delegation cannot jump the queue', async () => {
    const a = await waitForAnswer();
    const b = await waitForAnswer();
    expect(await delegate(callerOf(MAIN))).toMatchObject({
      ok: false,
      error: expect.stringContaining('未结束'),
    });
    expect(await Promise.all([follow(b), follow(a)])).toEqual([
      { ok: true, data: { delivery: 'started' } },
      { ok: true, data: { delivery: 'queued' } },
    ]);
    expect(active()).toBe(1);
    const competing = delegate(callerOf(MAIN));
    service.stopWorkItem(b.id);
    expect(await competing).toMatchObject({ ok: false });
    expect(resumeWorker).toHaveBeenCalledExactlyOnceWith(laneOf(a.agentId));
    expect(active()).toBe(1);
  });

  test('when both are eligible, the oldest surviving answer wins even when a worker asks again', async () => {
    vi.stubEnv('DELEGATED_OPEN_PER_SESSION', '2');
    vi.stubEnv('DELEGATED_OPEN_PER_WORKSPACE', '2');
    const a = await waitForAnswer();
    const b = await waitForAnswer();
    const c = await delegateOk();
    await delegateOk();
    await follow(a, '撤回');
    const lane = laneOf(a.agentId);
    const [withdrawn] = db.listQueuedFollowUps(lane);
    db.cancelQueuedFollowUp(lane, withdrawn.id);
    await Promise.all([follow(b), follow(a, '仍然需要')]);
    await report(c, 'ready');
    expect(resumeWorker).toHaveBeenCalledExactlyOnceWith(laneOf(b.agentId));
    expect(active()).toBe(2);
    // B already has a new answer queued as it asks again. It cannot keep A out.
    const incoming = ownerInput(b.agentId);
    db.setMessageFollowUp(incoming.chatJid, incoming.messageId, {
      mode: 'queue',
      status: 'queued',
    });
    await report(b, 'blocked');
    expect(resumeWorker.mock.calls).toEqual([[laneOf(b.agentId)], [lane]]);
    expect(rows(lane).at(-1)?.content).toBe('仍然需要');
    expect(active()).toBe(2);
    await report(a, 'ready');
    expect(resumeWorker).toHaveBeenLastCalledWith(laneOf(b.agentId));
    expect(active()).toBe(2);
  });

  test('waiters skip a full session and coalesce repeated answers', async () => {
    vi.stubEnv('DELEGATED_OPEN_PER_WORKSPACE', '2');
    const a = await waitForAnswer();
    const b = await waitForAnswer(MAIN_2);
    const first = await delegateOk();
    const second = await delegateOk(MAIN_2);
    await follow(a, '一');
    await follow(b);
    await follow(a, '二');
    expect(
      store.listAnsweredDelegatedWorkers(WORKSPACE).map((item) => item.id),
    ).toEqual([a.id, b.id]);
    // A is older but its own session is full. B may still take the free slot.
    await report(second, 'blocked');
    expect(resumeWorker).toHaveBeenCalledExactlyOnceWith(laneOf(b.agentId));
    expect(active()).toBe(2);
    service.failDelegatedWorkerRun(first.agentId, 'failed');
    expect(resumeWorker.mock.calls).toEqual([
      [laneOf(b.agentId)],
      [laneOf(a.agentId)],
    ]);
    expect(
      rows(laneOf(a.agentId))
        .slice(-2)
        .map((m) => m.content),
    ).toEqual(['一', '二']);
    expect(active()).toBe(2);
  });
});

describe('the runner of a session', () => {
  test('gets workMode=multi only as an ordinary session of a multi-task workspace', () => {
    const conversation = {
      id: 'fresh-session',
      kind: 'conversation' as const,
      source_kind: 'manual',
    };
    expect(service.runnerWorkMode(conversation, FOLDER)).toBe('multi');
    expect(
      service.runnerWorkMode(
        {
          id: 'fresh-legacy',
          kind: 'conversation',
          source_kind: 'legacy_main',
        },
        FOLDER,
      ),
    ).toBe('multi');
    expect(service.runnerWorkMode(conversation, SINGLE_FOLDER)).toBeUndefined();
    for (const agent of [
      { id: 'r', kind: 'conversation' as const, source_kind: 'team_router' },
      { id: 'w', kind: 'conversation' as const, source_kind: 'work_item' },
      { id: 's', kind: 'spawn' as const, source_kind: 'manual' },
    ]) {
      expect(service.runnerWorkMode(agent, FOLDER)).toBeUndefined();
    }
  });
});

describe('work_delegations', () => {
  test("lists this session's open items, newest first", async () => {
    const older = await delegateOk(MAIN, { title: '较早' });
    const newer = await delegateOk(MAIN, { title: '较新' });
    const ended = await delegateOk(MAIN, { title: '已完成' });
    await report(ended, 'ready');
    await delegateOk(MAIN_2, { title: '别的会话' });
    await report(older, 'blocked', '需要你确认预算');
    const result = await service.handleWorkIpc(callerOf(MAIN), {
      type: 'work_delegations',
    });
    expect(result).toEqual({
      ok: true,
      data: [
        {
          workItemId: newer.id,
          seq: newer.seq,
          title: '较新',
          stage: 'working',
          lastReport: null,
          lastSummary: null,
          createdAt: newer.createdAt,
          model: null,
          effort: null,
        },
        {
          workItemId: older.id,
          seq: older.seq,
          title: '较早',
          stage: 'answer',
          lastReport: 'blocked',
          lastSummary: '需要你确认预算',
          createdAt: older.createdAt,
          model: null,
          effort: null,
        },
      ],
    });
  });
});

describe('a delegated worker reports to its session', () => {
  test('progress only updates the item', async () => {
    const item = await delegateOk();
    expect(await report(item, 'progress', '查到一半')).toEqual({
      ok: true,
      data: {},
    });
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'open',
      lastReport: 'progress',
      lastSummary: '查到一半',
    });
    expect(reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id)).toEqual(
      [],
    );
  });

  test('ready ends it completed and reaches the delegating session', async () => {
    const item = await delegateOk();
    expect(await report(item, 'ready', '三家都整理好了')).toMatchObject({
      ok: true,
    });
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'ended',
      outcome: 'completed',
      lastReport: 'ready',
    });
    const event = store
      .listWorkEvents(item.id)
      .find((e) => e.kind === 'report')!;
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(input).toMatchObject({
      id: `work-report-${item.id}-${event.id}`,
      content: '三家都整理好了',
      source_kind: 'work_item_input',
    });
    expect(gate.readTeamInput(input.attachments)?.attrs).toEqual([
      ['item', `#${item.seq}`],
      ['id', item.id],
      ['title', '调研竞品'],
      ['state', 'ready'],
      ['chain', '0/4'],
    ]);
    // The worker's own transcript shows the report.
    expect(laneMessages).toContainEqual({
      laneJid: laneOf(item.agentId),
      text: '三家都整理好了',
      id: `work-report-${item.id}-${event.id}`,
    });
    // Its worker can report nothing more.
    expect(await report(item, 'progress')).toEqual({
      ok: false,
      error: 'This work item has ended.',
    });
  });

  test('blocked stays open with the question as its attention', async () => {
    const item = await delegateOk();
    await report(item, 'blocked', '预算上限是多少？');
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'open',
      attention: '预算上限是多少？',
      lastReport: 'blocked',
    });
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(attrsOf(input).state).toBe('blocked');
    expect(input.content).toBe('预算上限是多少？');
  });

  test('failed ends it failed and reaches the delegating session', async () => {
    const item = await delegateOk();
    await report(item, 'failed', '网站打不开');
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'ended',
      outcome: 'failed',
    });
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(attrsOf(input).state).toBe('failed');
  });

  test('only progress, ready, blocked and failed; never the team tools', async () => {
    const item = await delegateOk();
    for (const state of ['waiting', 'dropped', 'bogus']) {
      expect(await report(item, state)).toEqual({
        ok: false,
        error: 'state must be progress, ready, blocked or failed.',
      });
    }
    for (const type of ['work_ack', 'work_handback']) {
      expect(
        await service.handleWorkIpc(
          { folder: FOLDER, agentId: item.agentId },
          { type, triggerMessageId: item.sourceMessageId, text: 'x' },
        ),
      ).toEqual({
        ok: false,
        error: 'Only a team work item session can use this tool.',
      });
    }
    expect(
      await service.handleWorkIpc(
        { folder: FOLDER, agentId: item.agentId },
        { type: 'work_report', state: 'ready', summary: '  ' },
      ),
    ).toEqual({ ok: false, error: 'summary is required.' });
  });
});

describe('the reply route of a report', () => {
  test('a Web delegation is answered in the Web only', async () => {
    const item = await delegateOk(MAIN, {}, ownerInput(MAIN));
    await report(item, 'ready', '好了');
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(input.source_jid).toBe(laneOf(MAIN));
    expect(input.channel_context ?? null).toBeNull();
    // What processAgentConversation resolves the turn's IM route with.
    expect(replySource.resolveBatchChannelReplySource([input])).toBeNull();
  });

  test('a delegation from a Feishu topic is answered in that topic', async () => {
    const context: ChannelTurnContext = {
      schemaVersion: 1,
      provider: 'feishu',
      channelAccountId: 'acct-1',
      sourceJid: TOPIC_JID,
      chat: { id: 'oc_topicgroup', type: 'group', isTopicStyle: true },
      message: {
        id: 'om_ask',
        rootId: 'om_root',
        threadId: 'omt_77',
        parentId: 'om_quoted',
        referencedMessages: [
          { id: 'om_quoted', senderName: '小王', content: '旧消息' } as never,
        ],
      },
      mentions: [{ key: '@_user_1', name: 'Bot' }],
    };
    const origin = ownerInput(MAIN, {
      sourceJid: TOPIC_JID,
      channelContext: context,
    });
    const item = await delegateOk(MAIN, {}, origin);
    expect(item.sourceRouteJid).toBe(TOPIC_JID);
    await report(item, 'ready', '好了');
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(input.source_jid).toBe(TOPIC_JID);
    // Same chat, topic and Bot account; nothing of the asking message's
    // content (its quote, its mentions) comes with it.
    expect(input.channel_context).toEqual({
      schemaVersion: 1,
      provider: 'feishu',
      channelAccountId: 'acct-1',
      sourceJid: TOPIC_JID,
      chat: { id: 'oc_topicgroup', type: 'group', isTopicStyle: true },
      message: { id: 'om_ask', rootId: 'om_root', threadId: 'omt_77' },
    });
    expect(replySource.resolveBatchChannelReplySource([input])).toBe(TOPIC_JID);
    // A report never shares a turn with another input of the session.
    const userInput = rows(laneOf(MAIN)).find(
      (r) => r.id === origin.messageId,
    )!;
    expect(replySource.selectChannelReplyBatch([userInput, input])).toEqual([
      userInput,
    ]);
  });
});

describe('work_stop and work_followup', () => {
  test('work_stop ends the item, stops its worker and reports stopped', async () => {
    const item = await delegateOk();
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_stop',
        item: `#${item.seq}`,
      }),
    ).toEqual({ ok: true, data: {} });
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'ended',
      outcome: 'stopped',
    });
    expect(stopped).toEqual([laneOf(item.agentId)]);
    // The session asked for the stop itself: no report, no extra turn.
    expect(reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id)).toEqual(
      [],
    );
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_stop',
        item: item.id,
      }),
    ).toEqual({ ok: false, error: '这个后台任务已经结束。' });
  });

  test("another session's item, or none, is not found", async () => {
    const item = await delegateOk(MAIN_2);
    for (const ref of [item.id, `#${item.seq}`, 'nope', '#999']) {
      for (const type of ['work_stop', 'work_followup']) {
        expect(
          await service.handleWorkIpc(callerOf(MAIN), {
            type,
            item: ref,
            message: 'x',
          }),
        ).toEqual({ ok: false, error: `没有找到这个后台任务：${ref}。` });
      }
    }
    expect(store.getWorkItem(item.id)?.status).toBe('open');
  });

  test("work_followup is the worker's next input and answers its question", async () => {
    const item = await delegateOk();
    await report(item, 'blocked', '预算上限是多少？');
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: item.id,
        message: '一万以内',
      }),
    ).toEqual({ ok: true, data: { delivery: 'started' } });
    expect(store.getWorkItem(item.id)).toMatchObject({
      attention: null,
      lastReport: 'progress',
    });
    // Working again: no longer among the items waiting for a person.
    expect(
      service.listWorkItemViews(WORKSPACE).find((view) => view.id === item.id)
        ?.stage,
    ).not.toBe('blocked');
    const followup = rows(laneOf(item.agentId)).at(-1)!;
    expect(followup).toMatchObject({
      content: '一万以内',
      source_kind: 'work_item_input',
    });
    expect(followup.id).toMatch(new RegExp(`^work-followup-${item.id}-\\d+$`));
    expect(gate.readTeamInput(followup.attachments)).toMatchObject({
      tag: 'work_followup',
      attrs: [
        ['item', `#${item.seq}`],
        ['id', item.id],
        ['origin', 'delegated'],
      ],
    });
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: item.id,
        message: 'x'.repeat(4001),
      }),
    ).toEqual({ ok: false, error: 'message is limited to 4000 characters.' });
    admitModes.length = 0;
    admission = 'steered';
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: item.id,
        message: '改方向',
        steer: true,
      }),
    ).toEqual({ ok: true, data: { delivery: 'steered' } });
    expect(admitModes).toEqual(['steer']);
    // A worker waiting for a usage-limit reset is not told to hurry.
    admission = 'started';
    const lane = laneOf(item.agentId);
    stateStore.reserveUsageLimitWait({
      scopeKey: lane,
      inputKey: 'in-1',
      resetAt: new Date().toISOString(),
      resumeAt: new Date().toISOString(),
      maxWaits: 3,
    });
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: item.id,
        message: '改方向',
        steer: true,
      }),
    ).toEqual({ ok: true, data: { delivery: 'waiting' } });
    stateStore.clearUsageLimitWait(lane);
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: item.id,
        message: '改方向',
        steer: 'yes',
      }),
    ).toEqual({ ok: false, error: 'steer must be a boolean.' });
    await report(item, 'ready');
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: item.id,
        message: '还有一件',
      }),
    ).toEqual({ ok: false, error: '这个后台任务已经结束。' });
  });

  test('stopping it on the Web reports stopped to its session', async () => {
    const item = await delegateOk();
    const view = service.stopWorkItem(item.id);
    expect(view).toMatchObject({ status: 'ended', outcome: 'stopped' });
    expect(stopped).toEqual([laneOf(item.agentId)]);
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(input.content).toBe('已停止：用户在 Web 上停止了它');
    // Stopping again changes nothing.
    service.stopWorkItem(item.id);
    expect(
      reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id),
    ).toHaveLength(1);
  });
});

describe('views', () => {
  test('carry the origin and the delegating session name', async () => {
    const item = await delegateOk();
    const view = service
      .listWorkItemViews(WORKSPACE)
      .find((v) => v.id === item.id)!;
    expect(view).toMatchObject({
      origin: 'delegated',
      originAgentId: MAIN,
      originInputId: item.originInputId,
      originSessionName: `会话 ${MAIN}`,
      channelName: null,
      stage: 'working',
    });
    expect(service.getWorkItemDetail(item.id)?.item.originSessionName).toBe(
      `会话 ${MAIN}`,
    );
  });
});

describe('session deletion', () => {
  function deleteSession(agentId: string): void {
    sessions.deleteConversationSession({
      workspaceJid: WORKSPACE,
      group: db.getRegisteredGroup(WORKSPACE)!,
      session: db.getAgent(agentId)!,
    });
  }

  test('deleting the worker stops the item and tells its session', async () => {
    const item = await delegateOk();
    deleteSession(item.agentId);
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'ended',
      outcome: 'stopped',
    });
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(attrsOf(input).state).toBe('stopped');
    expect(input.content).toBe('已停止：Worker 会话已被删除');
  });

  test('deleting the delegating session stops its items and reports nothing', async () => {
    createSession('mt-doomed');
    const first = await delegateOk('mt-doomed');
    const second = await delegateOk('mt-doomed');
    const ended = await delegateOk('mt-doomed');
    await report(ended, 'ready');
    const other = await delegateOk(MAIN);
    stopped.length = 0;
    deleteSession('mt-doomed');
    for (const item of [first, second]) {
      expect(store.getWorkItem(item.id)).toMatchObject({
        status: 'ended',
        outcome: 'stopped',
      });
      // The worker sessions stay, stopped; they get no input about it.
      expect(db.getAgent(item.agentId)).toBeDefined();
      expect(rows(laneOf(item.agentId))).toHaveLength(1);
    }
    expect(stopped.sort()).toEqual(
      [laneOf(first.agentId), laneOf(second.agentId)].sort(),
    );
    expect(store.getWorkItem(ended.id)?.outcome).toBe('completed');
    expect(store.getWorkItem(other.id)?.status).toBe('open');
    expect(
      service.listWorkItemViews(WORKSPACE).find((v) => v.id === first.id)
        ?.originSessionName,
    ).toBeNull();
  });
});

describe('startup reconciliation', () => {
  test('a missing worker fails the item; a missing delegating session stops it', async () => {
    createSession('mt-gone-origin');
    const workerGone = await delegateOk();
    const originGone = await delegateOk('mt-gone-origin');
    const bothGone = await delegateOk('mt-gone-origin');
    const alive = await delegateOk(MAIN_2);
    // Removed while the service was down: rows only, no deletion hooks.
    db.deleteAgent(workerGone.agentId);
    db.deleteAgent(bothGone.agentId);
    db.deleteAgent('mt-gone-origin');
    stopped.length = 0;

    service.reconcileDelegatedWorkItems();

    expect(store.getWorkItem(workerGone.id)).toMatchObject({
      status: 'ended',
      outcome: 'failed',
    });
    const [input] = reportsIn(MAIN).filter(
      (r) => attrsOf(r).id === workerGone.id,
    );
    expect(attrsOf(input).state).toBe('failed');
    expect(input.content).toBe('Worker 会话已不存在，任务没有完成。');

    expect(store.getWorkItem(originGone.id)).toMatchObject({
      status: 'ended',
      outcome: 'stopped',
    });
    expect(stopped).toEqual([laneOf(originGone.agentId)]);
    expect(store.getWorkItem(bothGone.id)?.outcome).toBe('failed');
    expect(store.getWorkItem(alive.id)?.status).toBe('open');

    // Idempotent: a second run changes and delivers nothing.
    const before = reportsIn(MAIN).length;
    service.reconcileDelegatedWorkItems();
    expect(reportsIn(MAIN)).toHaveLength(before);
  });
});

describe('a workspace back in single-task mode (A)', () => {
  test('work already delegated keeps its tools and its reports; nothing new is delegated', async () => {
    const item = await delegateOk(MAIN);
    db.setWorkspaceWorkMode(FOLDER, 'single');
    const session = db.getAgent(MAIN)!;
    // Its runner keeps the tools while the item is open.
    expect(service.runnerWorkMode(session, FOLDER)).toBe('multi');
    // A session that never delegated gets nothing, and may not manage.
    createSession('mt-never');
    expect(
      service.runnerWorkMode(db.getAgent('mt-never')!, FOLDER),
    ).toBeUndefined();
    for (const type of ['work_delegations', 'work_followup', 'work_stop']) {
      expect(
        await service.handleWorkIpc(callerOf('mt-never'), {
          type,
          item: `#${item.seq}`,
          message: 'x',
        }),
      ).toEqual({
        ok: false,
        error: '当前工作区是单任务模式，不能派出后台任务；请在当前会话里完成。',
      });
    }
    // Delegating anew is refused, following up is not.
    expect(await delegate(callerOf(MAIN))).toEqual({
      ok: false,
      error: '当前工作区是单任务模式，不能派出后台任务；请在当前会话里完成。',
    });
    const listed = await service.handleWorkIpc(callerOf(MAIN), {
      type: 'work_delegations',
    });
    expect(listed).toMatchObject({ ok: true });
    expect(
      (listed as { data: { workItemId: string }[] }).data.map(
        (entry) => entry.workItemId,
      ),
    ).toContain(item.id);
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_followup',
        item: item.id,
        message: '继续',
      }),
    ).toEqual({ ok: true, data: { delivery: 'started' } });
    // Its last report reaches a runner that still reads reports.
    await report(item, 'ready', '做完了');
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(service.runnerWorkMode(session, FOLDER)).toBeUndefined();
    expect(service.runnerWorkMode(session, FOLDER, [input])).toBe('multi');
    // Ended items can still be named: their stop says they ended.
    expect(
      await service.handleWorkIpc(callerOf(MAIN), {
        type: 'work_stop',
        item: item.id,
      }),
    ).toEqual({ ok: false, error: '这个后台任务已经结束。' });
    // Back in multi-task mode, all is as before.
    db.setWorkspaceWorkMode(FOLDER, 'multi');
    expect(service.runnerWorkMode(db.getAgent('mt-never')!, FOLDER)).toBe(
      'multi',
    );
    await delegateOk(MAIN);
  });
});

describe("a turn answering a Worker's report delegates the next stage (#1029)", () => {
  /** The owner's own direct chat, and an ordinary group. */
  const OWNER_DM = 'telegram:111#account:tg-a';
  const GROUP_JID = 'telegram:-1001#account:tg-a';
  const REFUSED = {
    ok: false,
    error:
      '处理后台任务回报的这一轮不能再派出任务；先把结果汇报给用户，由用户决定下一步。',
  };

  /** A turn answering the reports of `itemIds`, others being in flight. */
  function delegateFrom(
    itemIds: string[],
    inFlightItemIds = itemIds,
    agentId = MAIN,
  ) {
    return service.handleWorkIpc(
      {
        folder: FOLDER,
        agentId,
        ownerTurn: () => null,
        reportedTurn: () => ({ by: 'report', itemIds, inFlightItemIds }),
      },
      {
        type: 'work_delegate',
        title: '下一阶段',
        task: '接着做',
        inputTurnId: 'report-turn',
      },
    );
  }

  async function nextOf(parent: WorkItem): Promise<WorkItem> {
    const result = await delegateFrom([parent.id]);
    expect(result).toMatchObject({ ok: true });
    return store.getWorkItem(
      (result as { data: { workItemId: string } }).data.workItemId,
    )!;
  }

  async function finished(
    extra: Parameters<typeof delegateOk> = [],
  ): Promise<WorkItem> {
    const item = await delegateOk(...extra);
    await report(item, 'ready', '做完了');
    return item;
  }

  const chainOf = (item: WorkItem) =>
    attrsOf(reportsIn(MAIN).find((r) => attrsOf(r).id === item.id)!).chain;

  test("goes on up to the depth limit, on the owner's request and its route", async () => {
    const origin = ownerInput(MAIN, { sourceJid: OWNER_DM });
    let parent = await finished([MAIN, {}, origin]);
    expect(parent.mandate.delegationDepth).toBeUndefined();
    for (let depth = 1; depth <= 4; depth += 1) {
      // The report says so while its turn may go on.
      expect(chainOf(parent)).toBe(`${depth - 1}/4`);
      const next = await nextOf(parent);
      expect(next).toMatchObject({
        originInputId: origin.messageId,
        sourceRouteJid: OWNER_DM,
        mandate: { delegationDepth: depth, requesterIsOwner: true },
      });
      await report(next, 'ready', '做完了');
      parent = next;
    }
    expect(chainOf(parent)).toBeUndefined();
    expect(await delegateFrom([parent.id])).toEqual({
      ok: false,
      error: expect.stringContaining('连续续派已达上限（最多 4 次）'),
    });
    // Naming a shallower report does not reset the depth: one in flight counts.
    const shallow = await finished();
    for (const [named, inFlight] of [
      [
        [shallow.id, parent.id],
        [shallow.id, parent.id],
      ],
      [[shallow.id], [shallow.id, parent.id]],
    ]) {
      expect(await delegateFrom(named, inFlight)).toMatchObject({
        ok: false,
        error: expect.stringContaining('连续续派已达上限'),
      });
    }
    // The owner speaking again starts afresh.
    const fresh = await delegateOk();
    expect(fresh.mandate.delegationDepth).toBeUndefined();
  });

  test('only finished work goes on: not a stop, a failure or a question', async () => {
    const stoppedItem = await delegateOk();
    service.stopWorkItem(stoppedItem.id);
    const failed = await delegateOk();
    await report(failed, 'failed', '没做成');
    const blocked = await delegateOk();
    await report(blocked, 'blocked', '要哪三家？');
    const done = await finished();
    for (const item of [stoppedItem, failed, blocked]) {
      expect(await delegateFrom([item.id])).toEqual(REFUSED);
      expect(await delegateFrom([done.id, item.id])).toEqual(REFUSED);
      expect(chainOf(item)).toBeUndefined();
    }
  });

  test('a group hears the report but its turn delegates nothing', async () => {
    const fromGroup = await finished([
      MAIN,
      {},
      ownerInput(MAIN, { sourceJid: GROUP_JID }),
    ]);
    expect(chainOf(fromGroup)).toBeUndefined();
    expect(await delegateFrom([fromGroup.id])).toEqual(REFUSED);
    // Feishu names direct chats and groups alike: unknown counts as a group.
    const unknown = await finished([
      MAIN,
      {},
      ownerInput(MAIN, { sourceJid: 'feishu:oc_unknown' }),
    ]);
    expect(await delegateFrom([unknown.id])).toEqual(REFUSED);

    // Asked on the Web, but in a session a group writes to as well.
    const web = await finished();
    db.setRegisteredGroup(GROUP_JID, {
      name: '群',
      folder: FOLDER,
      added_at: new Date().toISOString(),
      created_by: OWNER,
      target_agent_id: MAIN,
    });
    try {
      expect(await delegateFrom([web.id])).toEqual(REFUSED);
    } finally {
      db.deleteRegisteredGroup(GROUP_JID);
    }
    expect(await delegateFrom([web.id])).toMatchObject({ ok: true });

    // A topic's own session belongs to its group.
    createSession('mt-topic', { source_kind: 'native_thread' });
    const topic = await finished(['mt-topic', {}, ownerInput('mt-topic')]);
    expect(await delegateFrom([topic.id], [topic.id], 'mt-topic')).toEqual(
      REFUSED,
    );
  });

  test('one request of the owner leads to ten items at most, ended ones included', async () => {
    const origin = ownerInput(MAIN);
    const items: WorkItem[] = [];
    for (let i = 0; i < 9; i += 1) {
      items.push(await finished([MAIN, {}, origin]));
    }
    const tenth = await nextOf(items[0]);
    await report(tenth, 'ready', '做完了');
    const refused = {
      ok: false,
      error: expect.stringContaining('需要用户再发一条消息'),
    };
    expect(await delegateFrom([items[1].id])).toEqual(refused);
    // The owner's own turn counts the same.
    expect(await delegate(callerOf(MAIN, origin))).toEqual(refused);
    expect(await delegate(callerOf(MAIN))).toMatchObject({ ok: true });
  });

  test("the owner's input among the reports is a request of its own", async () => {
    const parent = await finished();
    const typed = ownerInput(MAIN, { sourceJid: OWNER_DM });
    const result = await service.handleWorkIpc(
      {
        folder: FOLDER,
        agentId: MAIN,
        ownerTurn: () => null,
        reportedTurn: () => ({ by: 'owner', input: typed }),
      },
      { type: 'work_delegate', title: 't', task: 'x', inputTurnId: 'turn-1' },
    );
    const item = store.getWorkItem(
      (result as { data: { workItemId: string } }).data.workItemId,
    )!;
    expect(item.originInputId).toBe(typed.messageId);
    expect(item.originInputId).not.toBe(parent.originInputId);
    expect(item.sourceRouteJid).toBe(OWNER_DM);
    expect(item.mandate.delegationDepth).toBeUndefined();
  });

  test('a request the owner stopped or recalled goes no further; its reports are still relayed', async () => {
    const lane = laneOf(MAIN);
    // Stopped, or recalled long after its turn: called off on the input.
    const origin = ownerInput(MAIN);
    const before = await finished([MAIN, {}, origin]);
    const running = await delegateOk(MAIN, {}, origin);
    expect(chainOf(before)).toBe('0/4');
    service.endDelegatingRequests(lane, [origin.messageId]);
    expect(await delegateFrom([before.id])).toEqual(REFUSED);
    // The Worker already at work goes on, and its result is still news.
    expect(store.getWorkItem(running.id)?.status).toBe('open');
    await report(running, 'ready', '做完了');
    const news = reportsIn(MAIN).find((r) => attrsOf(r).id === running.id)!;
    expect(news.content).toBe('做完了');
    expect(attrsOf(news).chain).toBeUndefined();
    expect(await delegateFrom([running.id])).toEqual(REFUSED);
    // A restart reads the same note.
    db.closeDatabase();
    db.initDatabase();
    expect(await delegateFrom([running.id])).toEqual(REFUSED);

    // Withdrawn from the queue while it waited for a usage limit.
    const parked = ownerInput(MAIN);
    const early = await finished([MAIN, {}, parked]);
    db.setMessageFollowUp(lane, parked.messageId, {
      mode: 'queue',
      status: 'queued',
      runId: 'usage-limit:x',
    });
    db.cancelQueuedFollowUp(lane, parked.messageId);
    expect(await delegateFrom([early.id])).toEqual(REFUSED);

    // Another request of the same session is not touched.
    const other = await finished();
    expect(chainOf(other)).toBe('0/4');
    expect(await delegateFrom([other.id])).toMatchObject({ ok: true });
  });

  test("stopping a turn that answers a report calls off that report's request", async () => {
    const origin = ownerInput(MAIN);
    const first = await finished([MAIN, {}, origin]);
    const second = await delegateOk(MAIN, {}, origin);
    const reportId = reportsIn(MAIN).find(
      (r) => attrsOf(r).id === first.id,
    )!.id;
    service.endDelegatingRequests(laneOf(MAIN), [reportId]);
    await report(second, 'ready', '做完了');
    expect(chainOf(second)).toBeUndefined();
    expect(await delegateFrom([second.id])).toEqual(REFUSED);
    expect(db.isInputStanding(laneOf(MAIN), origin.messageId)).toBe(false);
  });

  test('sessions that delegate nothing keep no such note', () => {
    const lane = laneOf(SINGLE_MAIN, SINGLE_WORKSPACE);
    db.ensureChatExists(lane);
    db.storeMessageDirect(
      'in-single',
      lane,
      OWNER,
      '老板',
      '你好',
      new Date().toISOString(),
      false,
      {},
    );
    service.endDelegatingRequests(lane, ['in-single']);
    expect(db.isInputStanding(lane, 'in-single')).toBe(true);
  });

  test('DELEGATED_MAX_CHAIN_DEPTH: 0 turns it off, a number is the limit, anything else the default', async () => {
    const parent = await finished();
    try {
      vi.stubEnv('DELEGATED_MAX_CHAIN_DEPTH', '0');
      expect(await delegateFrom([parent.id])).toEqual(REFUSED);
      expect(chainOf(await finished())).toBeUndefined();
      vi.stubEnv('DELEGATED_MAX_CHAIN_DEPTH', '1');
      const next = await nextOf(parent);
      await report(next, 'ready', '做完了');
      expect(await delegateFrom([next.id])).toMatchObject({
        ok: false,
        error: expect.stringContaining('最多 1 次'),
      });
      vi.stubEnv('DELEGATED_MAX_CHAIN_DEPTH', '-1');
      expect(chainOf(await finished())).toBe('0/4');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("another session's report, or an item the owner did not ask for, lends nothing", async () => {
    const other = await finished([MAIN_2]);
    expect(await delegateFrom([other.id])).toEqual(REFUSED);
    expect(await delegateFrom(['no-such-item'])).toEqual(REFUSED);
    expect(await delegateFrom([])).toEqual(REFUSED);
    const notOwners = store.insertWorkItem({
      id: 'wi-not-owners',
      workspaceJid: WORKSPACE,
      workspaceFolder: FOLDER,
      channelJid: laneOf(MAIN),
      agentId: 'worker-not-owners',
      title: '非主人发起',
      sourceMessageId: 'delegate:not-owners',
      sourceRouteJid: laneOf(MAIN),
      mandate: { ...other.mandate, requesterIsOwner: false },
      now: new Date().toISOString(),
      delegatedBy: { agentId: MAIN, inputId: 'in-not-owners' },
    });
    store.updateWorkItem(
      notOwners.id,
      { status: 'ended', outcome: 'completed' },
      new Date().toISOString(),
    );
    expect(await delegateFrom([notOwners.id])).toEqual(REFUSED);
  });

  test('such a turn still cannot stop or follow up an item', async () => {
    const open = await delegateOk();
    const done = await finished();
    for (const type of ['work_stop', 'work_followup']) {
      expect(
        await service.handleWorkIpc(
          {
            folder: FOLDER,
            agentId: MAIN,
            ownerTurn: () => null,
            reportedTurn: () => ({
              by: 'report',
              itemIds: [done.id],
              inFlightItemIds: [done.id],
            }),
          },
          { type, item: open.id, message: 'x', inputTurnId: 'report-turn' },
        ),
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining('停止或跟进后台任务'),
      });
    }
    expect(store.getWorkItem(open.id)?.status).toBe('open');
  });
});

describe('sessions that get no delegation tools (D, F)', () => {
  test("an automation's session gets no work mode", () => {
    expect(
      service.runnerWorkMode(
        { id: 'auto-1', kind: 'conversation', source_kind: 'automation' },
        FOLDER,
      ),
    ).toBeUndefined();
  });

  test('a worktree session may not delegate: its worker would edit the main checkout', async () => {
    createSession('mt-worktree');
    worktreeStore.insertSessionWorktree({
      agent_id: 'mt-worktree',
      group_folder: FOLDER,
      chat_jid: WORKSPACE,
      repo_path: '/repo',
      cwd_subpath: '',
      worktree_path: '/repo-worktrees/mt-worktree',
      branch: 'happyclaw/mt-worktree',
      base_commit: 'abc',
      created_at: new Date().toISOString(),
    });
    expect(
      service.runnerWorkMode(db.getAgent('mt-worktree')!, FOLDER),
    ).toBeUndefined();
    expect(await delegate(callerOf('mt-worktree'))).toEqual({
      ok: false,
      error: '独立 worktree 会话暂不支持派出后台任务；请在当前会话里完成。',
    });
    expect(store.listOpenDelegatedWorkItems('mt-worktree')).toEqual([]);
  });
});

describe('the owner turn (H, I)', () => {
  test('a delegation must name the input its turn answers', async () => {
    const caller = {
      folder: FOLDER,
      agentId: MAIN,
      // The owner's turn, but no batch named: no input to answer to.
      ownerTurn: vi.fn(() => ({ input: null })),
    };
    expect(await delegate(caller)).toEqual({
      ok: false,
      error:
        '只有工作区主人亲自发起的对话可以派出后台任务；请在当前会话里完成。',
    });
  });

  test('stop and follow-up need the owner turn too; the list does not', async () => {
    const item = await delegateOk(MAIN);
    const notOwner = callerOf(MAIN, null);
    for (const type of ['work_stop', 'work_followup']) {
      expect(
        await service.handleWorkIpc(notOwner, {
          type,
          item: item.id,
          message: '改成别的',
        }),
      ).toEqual({
        ok: false,
        error:
          '只有工作区主人亲自发起的对话可以停止或跟进后台任务；请把用户的意思转告主人。',
      });
    }
    expect(store.getWorkItem(item.id)?.status).toBe('open');
    expect(rows(laneOf(item.agentId))).toHaveLength(1);
    expect(
      await service.handleWorkIpc(notOwner, { type: 'work_delegations' }),
    ).toMatchObject({ ok: true });
  });
});

describe('a delegation judged inside the lock (E)', () => {
  test('a session deleted while its call waited delegates nothing', async () => {
    createSession('mt-vanishing');
    const pending = [
      delegate(callerOf('mt-vanishing')),
      delegate(callerOf('mt-vanishing')),
    ];
    db.deleteAgent('mt-vanishing');
    for (const result of await Promise.all(pending)) {
      expect(result).toEqual({
        ok: false,
        error:
          'Only an ordinary session of a multi-task workspace can use this tool.',
      });
    }
    expect(store.listOpenDelegatedWorkItems('mt-vanishing')).toEqual([]);
  });

  test('a turn that stopped being the owner while the call waited delegates nothing', async () => {
    let owner = true;
    const origin = ownerInput(MAIN);
    const caller = {
      folder: FOLDER,
      agentId: MAIN,
      ownerTurn: vi.fn(() => (owner ? { input: origin } : null)),
    };
    const pending = delegate(caller);
    owner = false;
    expect(await pending).toMatchObject({ ok: false });
    expect(store.listOpenDelegatedWorkItems(MAIN)).toEqual([]);
  });

  test('a delegation that fails half way leaves a failed item and no session', async () => {
    const before = new Set(
      service.listWorkItemViews(WORKSPACE).map((view) => view.id),
    );
    // The worker's lane refuses its assignment.
    const caller = callerOf(MAIN);
    failAdmissions = true;
    const result = await delegate(caller);
    failAdmissions = false;
    expect(result).toEqual({
      ok: false,
      error: 'Could not start the delegated task: queue unavailable',
    });
    const [item] = service
      .listWorkItemViews(WORKSPACE)
      .filter((view) => !before.has(view.id));
    expect(item).toMatchObject({ status: 'ended', outcome: 'failed' });
    // Its session was made, then removed again.
    expect(db.getAgent(item.agentId)).toBeUndefined();
    expect(store.countOpenDelegatedWorkItems({ originAgentId: MAIN })).toBe(0);
  });
});

describe('a delegated worker that ends without a result (C)', () => {
  test('a finished turn with nothing handed back is reminded once, then fails the item and tells its session', async () => {
    const item = await delegateOk();
    await report(item, 'progress', '查到一半');
    // The first time it is reminded once, not failed.
    service.failDelegatedWorkerRun(item.agentId, null, {
      finalText: '结论：三家都按席位收费，明细在 pricing.md',
    });
    expect(store.getWorkItem(item.id)?.status).toBe('open');
    const nudge = rows(laneOf(item.agentId)).at(-1)!;
    expect(nudge.id).toBe(service.workerNudgeMessageId(item.id));
    expect(nudge.content).toContain('work_report');
    expect(reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id)).toEqual(
      [],
    );
    // Still nothing: it fails, with its last words.
    service.failDelegatedWorkerRun(item.agentId, null, {
      finalText: `${'a'.repeat(10)}${'b'.repeat(500)}`,
    });
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'ended',
      outcome: 'failed',
    });
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(attrsOf(input).state).toBe('failed');
    expect(input.content).toBe(
      `Worker 结束了这一轮，但没有交回结果。它最后说：\n…${'b'.repeat(500)}\n\n` +
        // What it said before the reminder is often the result itself.
        '提醒它交回结果之前，它最后说：\n结论：三家都按席位收费，明细在 pricing.md',
    );
    // The timeline shows a reminder, not a message somebody sent.
    expect(
      store
        .listWorkEvents(item.id)
        .filter((event) => event.kind === 'reminder' || event.kind === 'input')
        .map((event) => event.kind),
    ).toEqual(['input', 'reminder']);
    // Ended: a later turn of the session is not reminded again.
    service.failDelegatedWorkerRun(item.agentId, null);
    expect(remindersOf(item)).toHaveLength(1);
  });

  /** The reminders in a worker's lane. */
  function remindersOf(item: WorkItem): NewMessage[] {
    return rows(laneOf(item.agentId)).filter(
      (row) => row.id === service.workerNudgeMessageId(item.id),
    );
  }

  test('a reminded worker whose run then fails still hands over what it said', async () => {
    const item = await delegateOk();
    service.failDelegatedWorkerRun(item.agentId, null, {
      finalText: '三家都整理完了',
    });
    service.failDelegatedWorkerRun(item.agentId, '额度不足，无法运行');
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(input.content).toBe(
      'Worker 运行失败：额度不足，无法运行\n\n提醒它交回结果之前，它最后说：\n三家都整理完了',
    );
  });

  test('no reminder for a run that failed, a stopped item, or a turn billing would refuse', async () => {
    const failed = await delegateOk();
    service.failDelegatedWorkerRun(failed.agentId, '重试多次后仍然失败');
    const stoppedItem = await delegateOk();
    service.stopWorkItem(stoppedItem.id);
    service.failDelegatedWorkerRun(stoppedItem.agentId, null);
    const refused = await delegateOk();
    billingAllowed = false;
    service.failDelegatedWorkerRun(refused.agentId, null, {
      finalText: '做完了',
    });
    for (const item of [failed, stoppedItem, refused]) {
      expect(remindersOf(item)).toEqual([]);
      expect(store.getWorkItem(item.id)?.status).toBe('ended');
    }
    expect(store.getWorkItem(stoppedItem.id)?.outcome).toBe('stopped');
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === refused.id);
    expect(input.content).toBe(
      'Worker 结束了这一轮，但没有交回结果。它最后说：\n做完了',
    );
  });

  test('a reminded worker that then reports is fine', async () => {
    const item = await delegateOk();
    service.failDelegatedWorkerRun(item.agentId, null);
    await report(item, 'ready', '做完了');
    expect(store.getWorkItem(item.id)?.outcome).not.toBe('failed');
  });

  test('a turn that ends on a question is normal', async () => {
    const item = await delegateOk();
    await report(item, 'blocked', '要哪三家？');
    service.failDelegatedWorkerRun(item.agentId, null);
    expect(store.getWorkItem(item.id)?.status).toBe('open');
    expect(remindersOf(item)).toEqual([]);
    // A failed run fails it even then.
    service.failDelegatedWorkerRun(
      item.agentId,
      `context_overflow: 上下文太长\n${'x'.repeat(10)}`,
    );
    expect(store.getWorkItem(item.id)?.outcome).toBe('failed');
    const failed = reportsIn(MAIN).filter(
      (r) => attrsOf(r).id === item.id && attrsOf(r).state === 'failed',
    );
    expect(failed.map((r) => r.content)).toEqual([
      'Worker 运行失败：context_overflow: 上下文太长',
    ]);
  });

  test('a long reason is cut; settled items and team workers are left alone', async () => {
    const item = await delegateOk();
    service.failDelegatedWorkerRun(item.agentId, 'e'.repeat(300));
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    expect(input.content).toBe(`Worker 运行失败：${'e'.repeat(200)}…`);
    // Ended already: nothing more.
    service.failDelegatedWorkerRun(item.agentId, null);
    expect(
      reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id),
    ).toHaveLength(1);
    // A team worker's item is not this rule's.
    const team = store.insertWorkItem({
      id: 'team-item-c',
      workspaceJid: WORKSPACE,
      workspaceFolder: FOLDER,
      channelJid: 'feishu:oc_team_c',
      agentId: 'team-worker-c',
      title: 'team',
      sourceMessageId: 'om_team_c',
      sourceRouteJid: 'feishu:oc_team_c',
      mandate: {
        strength: 'explicit',
        requesterImId: null,
        requesterName: null,
        requesterListed: true,
        requesterIsOwner: true,
        matchedRules: [],
        settingsVersion: 1,
        writable: true,
      },
      now: new Date().toISOString(),
    });
    service.failDelegatedWorkerRun(team.agentId, null);
    service.failDelegatedWorkerRun(team.agentId, 'boom');
    expect(store.getWorkItem(team.id)?.status).toBe('open');
  });
});

describe('a report the session has not run yet survives a stop (B)', () => {
  test('the cutoff keeps a delegated report and cancels everything else', async () => {
    const item = await delegateOk();
    await report(item, 'ready', '做完了');
    const [input] = reportsIn(MAIN).filter((r) => attrsOf(r).id === item.id);
    const lane = laneOf(MAIN);
    const typed = ownerInput(MAIN);
    for (const id of [input.id, typed.messageId]) {
      db.setMessageFollowUp(lane, id, {
        mode: 'queue',
        status: 'queued',
        runId: 'run-1',
      });
    }
    expect(service.isDelegatedReportInput(input)).toBe(true);
    const cancelled = db.cancelQueuedFollowUpsAtCutoff(
      lane,
      undefined,
      service.isDelegatedReportInput,
    );
    expect(cancelled.map((row) => row.id)).toEqual([typed.messageId]);
    expect(db.listQueuedFollowUps(lane).map((row) => row.id)).toEqual([
      input.id,
    ]);
  });

  test("a team router's report is not a delegated report", () => {
    const header = gate.withTeamInputAttachment(null, {
      type: 'team_input',
      tag: 'work_report',
      attrs: [['state', 'ready']],
      facts: { workItemId: 'team-item-c' },
    });
    expect(
      service.isDelegatedReportInput({
        source_kind: 'work_item_input',
        attachments: header,
      }),
    ).toBe(false);
    expect(
      service.isDelegatedReportInput({
        source_kind: null,
        attachments: header,
      }),
    ).toBe(false);
  });
});

describe('a delegated summary over the limit (G)', () => {
  test('is refused, not cut', async () => {
    const item = await delegateOk();
    expect(await report(item, 'ready', 'x'.repeat(4001))).toEqual({
      ok: false,
      error:
        'summary is limited to 4000 characters; put a longer result in a file and give its path.',
    });
    expect(store.getWorkItem(item.id)).toMatchObject({
      status: 'open',
      lastSummary: null,
    });
    expect(await report(item, 'ready', 'x'.repeat(4000))).toMatchObject({
      ok: true,
    });
  });
});

describe('a delegation stopped while its worker session was made', () => {
  const stoppedBeforeStart = {
    ok: false,
    error: '这个后台任务在 Worker 启动前已被停止，没有开始执行。',
  };

  test('stopped on the Web: the worker never gets the task', async () => {
    duringSessionCreation = () => {
      const [item] = store.listOpenDelegatedWorkItems(MAIN);
      service.stopWorkItem(item.id);
    };
    expect(await delegate(callerOf(MAIN))).toEqual(stoppedBeforeStart);
    const [item] = service
      .listWorkItemViews(WORKSPACE)
      .sort((a, b) => b.seq - a.seq);
    expect(item).toMatchObject({ status: 'ended', outcome: 'stopped' });
    expect(db.getAgent(item.agentId)).toBeUndefined();
    expect(rows(laneOf(item.agentId))).toEqual([]);
  });

  test('stopped on the Web, then the session fails: it stays stopped', async () => {
    duringSessionCreation = () => {
      const [item] = store.listOpenDelegatedWorkItems(MAIN);
      service.stopWorkItem(item.id);
      throw new Error('disk full');
    };
    expect(await delegate(callerOf(MAIN))).toEqual({
      ok: false,
      error: 'Could not start the delegated task: disk full',
    });
    const [item] = service
      .listWorkItemViews(WORKSPACE)
      .sort((a, b) => b.seq - a.seq);
    expect(item).toMatchObject({ status: 'ended', outcome: 'stopped' });
    expect(db.getAgent(item.agentId)).toBeUndefined();
  });

  test('its delegating session deleted: the item stops, the session goes', async () => {
    createSession('mt-gone-midway');
    duringSessionCreation = () => db.deleteAgent('mt-gone-midway');
    expect(await delegate(callerOf('mt-gone-midway'))).toEqual(
      stoppedBeforeStart,
    );
    const [item] = service
      .listWorkItemViews(WORKSPACE)
      .sort((a, b) => b.seq - a.seq);
    expect(item).toMatchObject({
      originAgentId: 'mt-gone-midway',
      status: 'ended',
      outcome: 'stopped',
    });
    expect(db.getAgent(item.agentId)).toBeUndefined();
    expect(rows(laneOf(item.agentId))).toEqual([]);
  });
});

describe('a queued report a reset passed (moveMessagesToIngestTail)', () => {
  test('is read again past the new cursor once released', () => {
    const lane = laneOf(MAIN);
    const waiting = ownerInput(MAIN).messageId;
    db.setMessageFollowUp(lane, waiting, {
      mode: 'queue',
      status: 'queued',
      runId: 'run-1',
    });
    const divider = ownerInput(MAIN).messageId;
    const cursor = db.getMessageCursor(lane, divider)!;
    db.releaseQueuedFollowUpBatch(
      [{ chat_jid: lane, id: waiting }],
      'recovery:1',
    );
    const readable = () =>
      db.getMessagesSince(lane, cursor).map((message) => message.id);
    expect(readable()).not.toContain(waiting);
    db.moveMessagesToIngestTail(lane, [waiting]);
    expect(readable()).toEqual([waiting]);
  });
});
