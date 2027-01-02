import fs from 'node:fs';
import os from 'node:os';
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

import { signWorkspaceMemoryMutation } from '../container/agent-runner/src/workspace-memory-auth.js';
import {
  agentBuilderTurnScope,
  AgentBuilderTurnRegistry,
  type AgentBuilderPersistedInput,
} from '../src/agent-builder-turn-auth.js';
import { isDirectChannelRoute } from '../src/channel-conversation-kind.js';
import {
  issueWorkspaceMemoryWriteCapability,
  revokeWorkspaceMemoryWriteCapability,
  verifyAndConsumeWorkspaceMemoryMutation,
} from '../src/workspace-memory-capability.js';
import {
  buildWorkspaceMemoryUpdateInput,
  isWorkspaceMemoryMutation,
  isWorkspaceMemoryOwnerTurn,
  workspaceMemoryWriteRejection,
} from '../src/workspace-memory-ipc.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-ipc-proposal-'));
vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'store'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const memoryService = await import('../src/memory-service.js');
const memoryStore = await import('../src/memory-store.js');
const { getChannelType } = await import('../src/im-channel.js');
const { createRuntimeSourceHarness } =
  await import('./helpers/runtime-source.js');

const FOLDER = 'team';
const HOME = 'home-owner';
const OWNER = 'owner-1';
const SESSION = 'team-session';
const GROUP = 'feishu:oc_group#account:fs-a';
const OWNER_DM = 'telegram:111#account:tg-a';
const OTHER_BOT_GROUP = 'telegram:-1002#account:tg-b';
const OTHER_USER_DM = 'telegram:222#account:tg-x';
const FEISHU_DM = 'feishu:oc_direct#account:fs-a';
const TOPIC = 'feishu:oc_topic#account:fs-a';
const UNKNOWN_CHAT = 'feishu:oc_unknown#account:fs-a';

beforeAll(() => {
  db.initDatabase();
  db.setRegisteredGroup('web:team', {
    name: 'Team',
    folder: FOLDER,
    created_by: OWNER,
    added_at: new Date().toISOString(),
  });
});
beforeEach(() => memoryStore.resetWorkspaceMemoryData('web:team'));
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Real shapes: discovery and pairing register a chat under the account's
 * default workspace (Home), and binding it to a session of `team` only sets
 * target_agent_id. The IM rows never carry the `team` folder.
 */
const registrations: Record<string, Record<string, unknown>> = {
  'web:team': { folder: FOLDER, created_by: OWNER },
  [`web:${HOME}`]: { folder: HOME, created_by: OWNER, is_home: true },
  [GROUP]: {
    folder: HOME,
    created_by: OWNER,
    channel_account_id: 'fs-a',
    owner_im_id: 'ou_owner',
    owner_claim_source: 'auto_feishu',
    feishu_chat_mode: 'group',
    target_agent_id: SESSION,
  },
  [OWNER_DM]: {
    folder: HOME,
    created_by: OWNER,
    channel_account_id: 'tg-a',
    owner_im_id: '111',
    owner_claim_source: 'trusted_direct',
    target_agent_id: SESSION,
  },
  [OTHER_BOT_GROUP]: {
    folder: HOME,
    created_by: OWNER,
    channel_account_id: 'tg-b',
    target_agent_id: SESSION,
  },
  // Registered to another workspace W (its account defaults to W), with an
  // owner the owner typed in: that identity is the owner in W only.
  'telegram:-2001#account:tg-a': {
    folder: 'ws-w',
    created_by: OWNER,
    channel_account_id: 'tg-a',
    owner_im_id: '555',
    owner_claim_source: 'configured',
  },
  [OTHER_USER_DM]: {
    folder: 'home-user-2',
    created_by: 'user-2',
    channel_account_id: 'tg-x',
    owner_im_id: '222',
    owner_claim_source: 'trusted_direct',
  },
  ...Object.fromEntries(
    (
      [
        [FEISHU_DM, 'p2p'],
        [TOPIC, 'topic'],
        [UNKNOWN_CHAT, undefined],
      ] as const
    ).map(([jid, mode]) => [
      jid,
      {
        folder: HOME,
        created_by: OWNER,
        channel_account_id: 'fs-a',
        feishu_chat_mode: mode,
        target_agent_id: SESSION,
      },
    ]),
  ),
};

/**
 * The host's Workspace Memory IPC case, run from index.ts: what a create
 * becomes for the turn that asked for it.
 */
function host(
  inputs: Record<string, AgentBuilderPersistedInput>,
  requireGroupMemoryApproval = false,
) {
  const results: Array<Record<string, unknown>> = [];
  const createWorkspaceMemory = vi.fn(memoryService.createWorkspaceMemory);
  const getWorkspaceRequireGroupMemoryApproval = vi.fn(
    (folder: string) => folder === FOLDER && requireGroupMemoryApproval,
  );
  const activeAgentBuilderTurns = new AgentBuilderTurnRegistry();
  const globals: Record<string, unknown> = {
    getUserHomeGroup: (userId: string) =>
      userId === OWNER ? { jid: `web:${HOME}`, folder: HOME } : undefined,
    resolveBroadcastFolder: () => FOLDER,
    registeredGroups: registrations,
    getRegisteredGroup: (jid: string) => registrations[jid],
    getUserById: (id: string) =>
      id === OWNER ? { id, role: 'member', status: 'active' } : undefined,
    canAccessGroup: vi.fn(),
    SAFE_REQUEST_ID_RE: /^[A-Za-z0-9_-]+$/,
    WorkspaceMemoryServiceError: memoryService.WorkspaceMemoryServiceError,
    getJidsByFolder: (folder: string) =>
      Object.keys(registrations).filter(
        (jid) => registrations[jid].folder === folder,
      ),
    getGroupsByOwner: (userId: string) =>
      Object.entries(registrations)
        .filter(([, row]) => row.created_by === userId)
        .map(([jid, row]) => ({ jid, ...row })),
    getChannelType,
    activeAgentBuilderTurns,
    agentBuilderTurnScope,
    getAgentBuilderInputMessage: (_chatJid: string, messageId: string) =>
      inputs[messageId] ?? null,
    getAgent: (id: string) =>
      id === SESSION
        ? {
            id,
            kind: 'conversation',
            group_folder: FOLDER,
            chat_jid: 'web:team',
          }
        : undefined,
    isWorkspaceMemoryMutation,
    isWorkspaceMemoryOwnerTurn,
    isDirectChannelRoute,
    getWorkspaceRequireGroupMemoryApproval,
    workspaceMemoryWriteRejection,
    verifyAndConsumeWorkspaceMemoryMutation,
    createWorkspaceMemory,
    updateWorkspaceMemory: memoryService.updateWorkspaceMemory,
    forgetWorkspaceMemory: memoryService.forgetWorkspaceMemory,
    buildWorkspaceMemoryUpdateInput,
    writeTaskResult: (
      _dir: string,
      _type: string,
      _id: string,
      payload: Record<string, unknown>,
    ) => results.push(payload),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
  const harness = createRuntimeSourceHarness(globals);
  harness.install('buildWorkspaceOwnerIdentityLookup');
  harness.install('processTaskIpc');
  /**
   * A signed create naming `turnId`, from a runner whose launch admitted
   * `admittedTurnId` as its first turn.
   */
  const mutate = async (
    turnId: string,
    operation: 'create' | 'update' | 'delete' = 'create',
    fields: Record<string, unknown> = {},
    sign = true,
    admittedTurnId: string | null = turnId,
  ) => {
    const scope = { groupFolder: FOLDER, agentId: SESSION };
    const capability = issueWorkspaceMemoryWriteCapability(
      scope,
      admittedTurnId,
    );
    const request: Record<string, unknown> = {
      type: 'workspace_memory',
      operation,
      requestId: `req-${turnId}`,
      inputTurnId: turnId,
      kind: 'fact',
      content: 'Deploys go through launchd.',
      ...fields,
      runnerInstanceId: capability.runnerInstanceId,
    };
    if (sign) {
      request.mutationSignature = signWorkspaceMemoryMutation(
        capability.signingSecret,
        scope,
        request,
      );
    }
    try {
      await (globals.processTaskIpc as (...args: unknown[]) => Promise<void>)(
        request,
        FOLDER,
        false,
        false,
        registrations['web:team'],
        '/tmp/unused',
        SESSION,
      );
    } finally {
      revokeWorkspaceMemoryWriteCapability(scope, capability.runnerInstanceId);
    }
    return results.at(-1);
  };
  const create = (
    turnId: string,
    sign = true,
    admittedTurnId: string | null = turnId,
  ) => mutate(turnId, 'create', {}, sign, admittedTurnId);
  const start = (
    chatJid: string,
    messageId: string,
    automationRunId: string | null = null,
  ) =>
    activeAgentBuilderTurns.set(
      agentBuilderTurnScope(FOLDER, SESSION),
      chatJid,
      messageId,
      automationRunId,
    );
  return {
    create,
    mutate,
    start,
    createWorkspaceMemory,
    getWorkspaceRequireGroupMemoryApproval,
    setApproval: (enabled: boolean) => {
      requireGroupMemoryApproval = enabled;
    },
    startBatch: (messageIds: string[], runtimeTurnId: string) =>
      activeAgentBuilderTurns.startBatch(
        agentBuilderTurnScope(FOLDER, SESSION),
        messageIds.map((messageId) => ({
          chatJid: 'web:team',
          messageId,
          runtimeTurnId,
          automationRunId: null,
        })),
      ),
  };
}

const human = (
  sender: string,
  sourceJid: string | null,
): AgentBuilderPersistedInput => ({
  content: 'remember this',
  sender,
  source_jid: sourceJid,
  is_from_me: 0,
  source_kind: null,
  automation_run_id: null,
});

const automationInput = (runId: string): AgentBuilderPersistedInput => ({
  content: 'check the build',
  sender: 'automation',
  source_jid: 'web:team',
  is_from_me: 0,
  source_kind: 'automation_prompt',
  automation_run_id: runId,
});

describe('what a Workspace Memory write becomes on the host', () => {
  test("the owner's own turn writes; a group member's turn proposes", async () => {
    const { create, start } = host({
      'om-owner': human('ou_owner', GROUP),
      'om-member': human('ou_member', GROUP),
      'web-owner': human(OWNER, 'web:team'),
    });
    start('web:team', 'web-owner');
    expect(await create('web-owner')).toMatchObject({
      success: true,
      item: { status: 'active' },
    });
    start(GROUP, 'om-owner');
    expect(await create('om-owner')).toMatchObject({
      success: true,
      item: { status: 'active' },
    });
    start(GROUP, 'om-member');
    expect(await create('om-member')).toMatchObject({
      success: true,
      item: { status: 'proposed' },
    });
  });

  test("the owner's paired direct chat writes in the workspace it is bound to", async () => {
    // Registered under Home, bound to a session of `team`: the owner by who
    // sent it, not by the folder the chat was registered to.
    const { create, start } = host({
      'dm-owner': human('tg:111', OWNER_DM),
      'other-bot': human('tg:111', OTHER_BOT_GROUP),
      'other-provider': human('111', GROUP),
      'w-identity': human('tg:555', OTHER_BOT_GROUP),
      'other-user': human('tg:222', OTHER_USER_DM),
      composed: {
        ...human('tg:111', OWNER_DM),
        source_kind: 'work_item_input',
      },
    });
    // The owner's direct chat, and the same Telegram id in a group of the
    // owner's other Telegram bot, write directly.
    for (const [turn, chat] of [
      ['dm-owner', OWNER_DM],
      ['other-bot', OTHER_BOT_GROUP],
    ]) {
      start(chat, turn);
      expect(await create(turn)).toMatchObject({
        success: true,
        item: { status: 'active' },
      });
    }
    // The same value on another provider, an identity registered to another
    // workspace W, another user's chat, and an input the host composed all
    // only propose.
    for (const [turn, chat] of [
      ['other-provider', GROUP],
      ['w-identity', OTHER_BOT_GROUP],
      ['other-user', OTHER_USER_DM],
      ['composed', OWNER_DM],
    ]) {
      start(chat, turn);
      expect(await create(turn)).toMatchObject({
        success: true,
        item: { status: 'proposed' },
      });
    }
  });

  test('an automation run proposes, and only with its signed capability', async () => {
    const { create, start, createWorkspaceMemory } = host({
      'automation-run-r1': automationInput('r1'),
      'automation-run-r2': automationInput('r2'),
    });
    start('web:team', 'automation-run-r1', 'r1');
    expect(await create('automation-run-r1')).toMatchObject({
      success: true,
      item: { status: 'proposed' },
    });
    expect(createWorkspaceMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({
        proposal: true,
        sourceType: 'scheduled_task',
        provenance: expect.objectContaining({
          sourceId: 'automation-run-r1',
        }),
      }),
    );
    start('web:team', 'automation-run-r2', 'r2');
    expect(await create('automation-run-r2', false)).toMatchObject({
      success: false,
      code: 'workspace_memory_invalid_capability',
    });
    expect(createWorkspaceMemory).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['Web owner', OWNER, 'web:team', false],
    ['legacy Web owner', OWNER, null, false],
    ['Feishu private owner bound from Home', 'ou_owner', FEISHU_DM, false],
    ['Telegram private owner bound from Home', 'tg:111', OWNER_DM, false],
    ['Feishu group owner', 'ou_owner', GROUP, true],
    ['Feishu topic owner', 'ou_owner', `${TOPIC}#thread:omt_1#root:om_1`, true],
    ['Telegram group owner', 'tg:111', OTHER_BOT_GROUP, true],
    ['unknown Feishu conversation owner', 'ou_owner', UNKNOWN_CHAT, true],
    ['group member', 'ou_member', GROUP, true],
  ] as const)(
    'group approval handles %s using the persisted source',
    async (_name, sender, source, proposal) => {
      const { create, start, getWorkspaceRequireGroupMemoryApproval } = host(
        {
          turn: human(sender, source),
        },
        true,
      );
      // Bound IM messages execute on the Web session lane. Its JID does not
      // identify whether the human input came from a group or a direct chat.
      start('web:team', 'turn');
      expect(await create('turn')).toMatchObject({
        success: true,
        item: { status: proposal ? 'proposed' : 'active' },
      });
      expect(getWorkspaceRequireGroupMemoryApproval).toHaveBeenCalledWith(
        FOLDER,
      );
      expect(getWorkspaceRequireGroupMemoryApproval).not.toHaveBeenCalledWith(
        HOME,
      );
    },
  );

  test('a mixed owner batch proposes if any input is from a group', async () => {
    const { create, startBatch } = host(
      {
        group: human('ou_owner', GROUP),
        web: human(OWNER, 'web:team'),
        dm: human('ou_owner', FEISHU_DM),
      },
      true,
    );
    startBatch(['group', 'web', 'dm'], 'mixed');
    expect(await create('mixed')).toMatchObject({
      success: true,
      item: { status: 'proposed' },
    });
    startBatch(['dm', 'web'], 'private');
    expect(await create('private')).toMatchObject({
      success: true,
      item: { status: 'active' },
    });
  });

  test('applies saved policy changes on the next mutation of an active turn', async () => {
    const { create, start, setApproval } = host({
      owner: human('ou_owner', GROUP),
    });
    start('web:team', 'owner');
    for (const enabled of [false, true, false]) {
      setApproval(enabled);
      expect(await create('owner')).toMatchObject({
        success: true,
        item: { status: enabled ? 'proposed' : 'active' },
      });
    }
  });

  test('does not trust an IPC source or approval override', async () => {
    const { mutate, start } = host({ owner: human('ou_owner', GROUP) }, true);
    start('web:team', 'owner');
    expect(
      await mutate('owner', 'create', {
        chatJid: 'web:team',
        source_jid: FEISHU_DM,
        requireGroupMemoryApproval: false,
        proposal: false,
      }),
    ).toMatchObject({ success: true, item: { status: 'proposed' } });
  });

  test('approval does not promote automation or replace the active-turn and signature checks', async () => {
    const { create, start, createWorkspaceMemory } = host(
      {
        'automation-run-r1': automationInput('r1'),
        owner: human('ou_owner', GROUP),
        web: human(OWNER, 'web:team'),
      },
      true,
    );
    start('web:team', 'automation-run-r1', 'r1');
    expect(await create('automation-run-r1')).toMatchObject({
      success: true,
      item: { status: 'proposed' },
    });
    start('web:team', 'owner');
    expect(await create('owner', false)).toMatchObject({
      success: false,
      code: 'workspace_memory_invalid_capability',
    });
    expect(await create('web')).toMatchObject({
      success: false,
      code: 'workspace_memory_no_active_turn',
    });
    expect(createWorkspaceMemory).toHaveBeenCalledTimes(1);
  });

  test('a group-owner turn can forget its proposed memory with approval enabled', async () => {
    const runtime = host({ group: human('ou_owner', GROUP) }, true);
    runtime.start('web:team', 'group');
    const created = await runtime.create('group');
    expect(created).toMatchObject({
      success: true,
      item: { status: 'proposed' },
    });
    const pending = created!.item as { id: string; revision: number };

    expect(
      await runtime.mutate('group', 'delete', {
        itemId: pending.id,
        expectedRevision: pending.revision,
      }),
    ).toMatchObject({
      success: true,
      item: {
        id: pending.id,
        status: 'deleted',
        revision: pending.revision + 1,
      },
    });
    expect(
      memoryStore.getWorkspaceMemoryItem('web:team', pending.id).item,
    ).toMatchObject({ status: 'deleted', revision: pending.revision + 1 });
  });

  test('group-owner mutations reuse stored proposals and protect active memory until Web approval', async () => {
    const runtime = host(
      {
        group: human('ou_owner', GROUP),
        web: human(OWNER, 'web:team'),
      },
      true,
    );
    const base = {
      actor: { id: OWNER, role: 'member' as const },
      workspaceJid: 'web:team',
    };
    runtime.start('web:team', 'group');
    const created = await runtime.create('group');
    expect(created).toMatchObject({
      success: true,
      item: { status: 'proposed' },
    });
    expect(
      memoryService.getWorkspaceMemorySnapshot({ ...base, query: 'Deploys' })
        .items,
    ).toEqual([]);
    const pending = created!.item as { id: string; revision: number };

    runtime.start('web:team', 'web');
    const createdActive = await runtime.mutate('web', 'create', {
      content: 'Keep this confirmed deployment instruction.',
    });
    expect(createdActive).toMatchObject({
      success: true,
      item: { status: 'active' },
    });
    const active = createdActive!.item as { id: string; revision: number };

    runtime.start('web:team', 'group');
    const activeTarget = {
      itemId: active.id,
      expectedRevision: active.revision,
    };
    expect(
      await runtime.mutate('group', 'update', {
        ...activeTarget,
        patch: { content: 'Replaced from the group', proposal: false },
      }),
    ).toMatchObject({ success: false, code: 'owner_confirmation_required' });
    expect(await runtime.mutate('group', 'delete', activeTarget)).toMatchObject(
      { success: false, code: 'owner_confirmation_required' },
    );
    expect(
      memoryService.getWorkspaceMemory({ ...base, itemId: active.id }).item,
    ).toMatchObject({
      status: 'active',
      content: 'Keep this confirmed deployment instruction.',
      revision: active.revision,
    });

    const revised = await runtime.mutate('group', 'update', {
      itemId: pending.id,
      expectedRevision: pending.revision,
      patch: {
        content: 'Deploys use the reviewed procedure.',
        status: 'active',
        proposal: false,
      },
    });
    expect(revised).toMatchObject({
      success: true,
      item: { status: 'proposed' },
    });
    const confirmation = memoryService.answerWorkspaceMemoryProposal({
      ...base,
      sourceType: 'web_user',
      itemId: pending.id,
      expectedRevision: (revised!.item as { revision: number }).revision,
      answer: 'confirm',
    });
    expect(confirmation.item.status).toBe('active');
    expect(
      memoryService
        .getWorkspaceMemorySnapshot({ ...base, query: 'Deploys' })
        .items.map((item) => item.id),
    ).toContain(pending.id);
  });
});
