/**
 * Regression tests for the 5 #863 Proposal-1 owner-identity edge cases:
 *  1. resolveHappyClawOwnerProfileForTurn uses isWorkspaceOwnerInput (matches
 *     requireOwnerProfileActor for auto_feishu and legacy Home topic groups).
 *  2. Cross-workspace/owner-wide group IM commands (/list, /ls, /bind,
 *     /unbind, /new, /model, /recall, /rc) reject unverified /owner_mention
 *     ('explicit') group grabs, while authorizing the verified workspace owner
 *     (anchored on Home or this workspace) except under transfer_reset.
 *  3. DM first-command auto-claim records 'trusted_direct' (never 'explicit'),
 *     and Feishu P2P runtime-control auto-claim records 'auto_feishu'.
 *  4. Feishu /allow owner backfill records 'auto_feishu' (never 'explicit').
 *  5. buildOnPairAttempt registers chats under defaultWorkspaceJid's folder
 *     when the account targets a non-Home workspace W owned by the user,
 *     matching reloadChannelAccountById and ACL-MATRIX.md.
 */
import { describe, expect, test, vi } from 'vitest';

import {
  AgentBuilderTurnRegistry,
  agentBuilderTurnScope,
  ownerImIdFromDirectConversationJid,
} from '../src/agent-builder-turn-auth.js';
import {
  channelConversationJid,
  parseChannelAddress,
} from '../src/channel-address.js';
import { resolveChannelConversationKind } from '../src/channel-conversation-kind.js';
import { addToAllowlist, claimOwner } from '../src/group-owner.js';
import { getChannelType } from '../src/im-channel.js';
import {
  OWNER_REQUIRED_IM_COMMANDS,
  TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION,
  checkImOwnerCommand,
  isDirectMessageJid,
} from '../src/im-command-utils.js';
import {
  isTrustedOwnerClaimSource,
  isWorkspaceOwnerImSender,
  isWorkspaceOwnerInput,
} from '../src/workspace-owner-identity.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('1. resolveHappyClawOwnerProfileForTurn uses isWorkspaceOwnerInput', () => {
  function setupProfileTurn() {
    const OWNER = 'owner-1';
    const HOME = 'home-owner';
    const groups: Record<string, any> = {
      'web:home': {
        jid: 'web:home',
        name: 'Home',
        folder: HOME,
        is_home: true,
        created_by: OWNER,
      },
      'feishu:oc_home_dm#account:fs-1': {
        jid: 'feishu:oc_home_dm#account:fs-1',
        name: 'Owner Feishu',
        folder: HOME,
        created_by: OWNER,
        channel_account_id: 'fs-1',
        owner_im_id: 'ou_owner',
        owner_claim_source: 'auto_feishu',
      },
      'feishu:oc_legacy_topic#account:fs-1': {
        jid: 'feishu:oc_legacy_topic#account:fs-1',
        name: 'Legacy Topic',
        folder: HOME,
        created_by: OWNER,
        channel_account_id: 'fs-1',
      },
      'feishu:oc_explicit_only#account:fs-2': {
        jid: 'feishu:oc_explicit_only#account:fs-2',
        name: 'Explicit Claimed',
        folder: HOME,
        created_by: OWNER,
        channel_account_id: 'fs-2',
        owner_im_id: 'ou_claimer',
        owner_claim_source: 'explicit',
      },
    };
    const registry = new AgentBuilderTurnRegistry();
    const persistedInputs = new Map<string, any>();
    const projection = {
      preferredName: 'Boss',
      onboardingStatus: 'completed' as const,
    };

    const globals: Record<string, any> = {
      registeredGroups: groups,
      getRegisteredGroup: (jid: string) => groups[jid],
      getUserHomeGroup: (userId: string) =>
        userId === OWNER
          ? { jid: 'web:home', ...groups['web:home'] }
          : undefined,
      getGroupsByOwner: (userId: string) =>
        Object.values(groups).filter((g) => g.created_by === userId),
      getUserById: (id: string) =>
        id === OWNER ? { id: OWNER, status: 'active' } : undefined,
      getJidsByFolder: (folder: string) =>
        Object.entries(groups)
          .filter(([, g]) => g.folder === folder)
          .map(([jid]) => jid),
      isHappyClawBootstrapTurn: ({
        turnId,
        isHome,
        isDefaultProfile,
      }: {
        turnId?: string;
        isHome: boolean;
        isDefaultProfile: boolean;
      }) => !!turnId && isHome && isDefaultProfile,
      activeAgentBuilderTurns: registry,
      agentBuilderTurnScope,
      getAgentBuilderInputMessage: (chatJid: string, msgId: string) =>
        persistedInputs.get(`${chatJid}|${msgId}`) ?? null,
      isWorkspaceOwnerInput,
      getHappyClawOwnerProfileProjection: vi.fn(() => projection),
    };

    const harness = createRuntimeSourceHarness(globals);
    harness.install('buildWorkspaceOwnerIdentityLookup');
    harness.install('resolveHappyClawOwnerProfileForTurn');

    const runTurn = (sourceJid: string, sender: string) => {
      const turnId = `turn-${Math.random()}`;
      const scope = agentBuilderTurnScope(HOME, 'agent-1');
      registry.startBatch(scope, [
        {
          chatJid: 'web:home',
          messageId: 'msg-1',
          runtimeTurnId: turnId,
          automationRunId: null,
        },
      ]);
      persistedInputs.set('web:home|msg-1', {
        content: 'hello',
        sender,
        source_jid: sourceJid,
        is_from_me: 0,
        source_kind: 'user',
        automation_run_id: null,
      });
      return globals.resolveHappyClawOwnerProfileForTurn({
        group: groups['web:home'],
        profile: { is_default: true },
        turnId,
        runtimeAgentId: 'agent-1',
        runtimeAgentKind: 'conversation',
      });
    };

    return { runTurn, projection };
  }

  test('injects Owner Profile for auto_feishu owner and legacy Home topic group, rejects member/explicit', () => {
    const { runTurn, projection } = setupProfileTurn();
    expect(runTurn('feishu:oc_home_dm#account:fs-1', 'ou_owner')).toEqual(
      projection,
    );
    expect(
      runTurn(
        'feishu:oc_legacy_topic#account:fs-1#thread:t1#root:r1',
        'ou_owner',
      ),
    ).toEqual(projection);
    expect(
      runTurn('feishu:oc_legacy_topic#account:fs-1', 'ou_stranger'),
    ).toBeUndefined();
    expect(
      runTurn('feishu:oc_explicit_only#account:fs-2', 'ou_claimer'),
    ).toBeUndefined();
  });
});

describe('2. Cross-workspace IM commands reject explicit group grabs and trust verified owner', () => {
  function setupCommandLane(groups: Record<string, any>) {
    const handlers = {
      handleListCommand: vi.fn(() => 'LIST'),
      handleStatusCommand: vi.fn(() => 'STATUS'),
      handleWhereCommand: vi.fn(() => 'WHERE'),
      handleRecallCommand: vi.fn(async () => 'RECALL'),
      handleModelCommand: vi.fn(() => 'MODEL'),
      handleBindCommand: vi.fn(() => 'BIND'),
      handleUnbindCommand: vi.fn(() => 'UNBIND'),
      handleNewCommand: vi.fn(async () => 'NEW'),
      handleClearCommand: vi.fn(async () => 'CLEAR'),
      handleReleaseOwnerCommand: vi.fn(() => 'RELEASED'),
    };
    const globals: Record<string, any> = {
      logger,
      registeredGroups: groups,
      getRegisteredGroup: (jid: string) => groups[jid],
      getUserHomeGroup: (userId: string) => {
        const entry = Object.entries(groups).find(
          ([, g]) => g.created_by === userId && g.is_home,
        );
        return entry ? { jid: entry[0], ...entry[1] } : undefined;
      },
      getGroupsByOwner: (userId: string) =>
        Object.entries(groups)
          .filter(([, g]) => g.created_by === userId)
          .map(([jid, g]) => ({ jid, ...g })),
      OWNER_REQUIRED_IM_COMMANDS,
      TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION,
      checkImOwnerCommand,
      isDirectMessageJid,
      isTrustedOwnerClaimSource,
      isWorkspaceOwnerImSender,
      resolveChannelConversationKind,
      channelConversationJid,
      getChannelType,
      learnFeishuDirectChatMode: vi.fn(() => false),
      claimOwner,
      persistGroupUpdate: vi.fn((jid: string, group: any, cache: any) => {
        cache[jid] = group;
      }),
      ...handlers,
    };
    const harness = createRuntimeSourceHarness(globals);
    for (const name of [
      'buildWorkspaceOwnerIdentityLookup',
      'isVerifiedImWorkspaceOwner',
      'GROUP_OWNER_ONLY_READ_IM_COMMANDS',
      'learnFeishuDirectChat',
      'isDirectImConversation',
      'imOwnerCheckOptions',
      'checkGroupOwnerOnlyRead',
      'handleCommand',
    ]) {
      harness.install(name);
    }
    return {
      globals,
      handlers,
      run: (jid: string, command: string, sender?: string, meta?: unknown) =>
        globals.handleCommand(jid, command, sender, undefined, meta) as Promise<
          string | null
        >,
    };
  }

  test.each([
    'list',
    'ls',
    'bind Home',
    'unbind',
    'new host-box',
    'model',
    'recall',
    'rc',
  ])(
    'stranger who grabbed group via /owner_mention (explicit) is rejected for /%s',
    async (command) => {
      const groupJid = 'telegram:-1001#account:tg-a';
      const l = setupCommandLane({
        'web:home': {
          name: 'Home',
          folder: 'home-owner',
          is_home: true,
          created_by: 'owner-1',
        },
        'telegram:111#account:tg-a': {
          name: 'Owner DM',
          folder: 'home-owner',
          created_by: 'owner-1',
          channel_account_id: 'tg-a',
          owner_im_id: '111',
          owner_claim_source: 'trusted_direct',
        },
        [groupJid]: {
          name: 'Group',
          folder: 'home-owner',
          created_by: 'owner-1',
          channel_account_id: 'tg-a',
          owner_im_id: '999',
          owner_claim_source: 'explicit',
        },
      });
      const reply = await l.run(groupJid, command, '999');
      expect(reply).toContain(TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION);
      expect(l.handlers.handleListCommand).not.toHaveBeenCalled();
      expect(l.handlers.handleBindCommand).not.toHaveBeenCalled();
      expect(l.handlers.handleUnbindCommand).not.toHaveBeenCalled();
      expect(l.handlers.handleNewCommand).not.toHaveBeenCalled();
      expect(l.handlers.handleModelCommand).not.toHaveBeenCalled();
      expect(l.handlers.handleRecallCommand).not.toHaveBeenCalled();
    },
  );

  test('verified owner anchored via Home trusted_direct runs cross-workspace commands in unowned or explicit-squatted groups', async () => {
    const unownedGroup = 'telegram:-1002#account:tg-a';
    const squattedGroup = 'telegram:-1003#account:tg-a';
    const quarantinedGroup = 'telegram:-1004#account:tg-a';
    const l = setupCommandLane({
      'web:home': {
        name: 'Home',
        folder: 'home-owner',
        is_home: true,
        created_by: 'owner-1',
      },
      'telegram:111#account:tg-a': {
        name: 'Owner DM',
        folder: 'home-owner',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
        owner_im_id: '111',
        owner_claim_source: 'trusted_direct',
      },
      [unownedGroup]: {
        name: 'Unowned Group',
        folder: 'ws-b',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
      },
      [squattedGroup]: {
        name: 'Squatted Group',
        folder: 'ws-b',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
        owner_im_id: '999',
        owner_claim_source: 'explicit',
      },
      [quarantinedGroup]: {
        name: 'Quarantined Group',
        folder: 'ws-b',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
        owner_claim_source: 'transfer_reset',
      },
    });

    // Unowned group: real owner succeeds on cross-workspace and local commands.
    expect(await l.run(unownedGroup, 'list', '111')).toBe('LIST');
    expect(await l.run(unownedGroup, 'bind ws-b', '111')).toBe('BIND');
    expect(await l.run(unownedGroup, 'new proj', '111')).toBe('NEW');
    expect(await l.run(unownedGroup, 'model', '111')).toBe('MODEL');
    expect(await l.run(unownedGroup, 'clear', '111')).toBe('CLEAR');

    // Squatted group: real owner can override explicit claim and release it.
    expect(await l.run(squattedGroup, 'list', '111')).toBe('LIST');
    expect(await l.run(squattedGroup, 'bind ws-b', '111')).toBe('BIND');
    expect(await l.run(squattedGroup, 'release_owner', '111')).toBe('RELEASED');

    // Quarantined group (transfer_reset): even verified owner fails closed.
    expect(await l.run(quarantinedGroup, 'list', '111')).toContain('⚠️');
    expect(await l.run(quarantinedGroup, 'bind ws-b', '111')).toContain('⚠️');
  });

  test("runtime-control /clear and /fresh share the slash commands' verified-owner gate", () => {
    const unownedGroup = 'telegram:-1002#account:tg-a';
    const squattedGroup = 'telegram:-1003#account:tg-a';
    const quarantinedGroup = 'telegram:-1004#account:tg-a';
    const groups: Record<string, any> = {
      'web:home': {
        name: 'Home',
        folder: 'home-owner',
        is_home: true,
        created_by: 'owner-1',
      },
      'telegram:111#account:tg-a': {
        name: 'Owner DM',
        folder: 'home-owner',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
        owner_im_id: '111',
        owner_claim_source: 'trusted_direct',
      },
      [unownedGroup]: {
        name: 'Unowned Group',
        folder: 'ws-b',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
      },
      [squattedGroup]: {
        name: 'Squatted Group',
        folder: 'ws-b',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
        owner_im_id: '999',
        owner_claim_source: 'explicit',
      },
      [quarantinedGroup]: {
        name: 'Quarantined Group',
        folder: 'ws-b',
        created_by: 'owner-1',
        channel_account_id: 'tg-a',
        owner_claim_source: 'transfer_reset',
      },
    };
    const globals: Record<string, any> = {
      logger,
      registeredGroups: groups,
      getRegisteredGroup: (jid: string) => groups[jid],
      getUserHomeGroup: (userId: string) => {
        const entry = Object.entries(groups).find(
          ([, g]) => g.created_by === userId && g.is_home,
        );
        return entry ? { jid: entry[0], ...entry[1] } : undefined;
      },
      getGroupsByOwner: (userId: string) =>
        Object.entries(groups)
          .filter(([, g]) => g.created_by === userId)
          .map(([jid, g]) => ({ jid, ...g })),
      checkImOwnerCommand,
      isDirectMessageJid,
      isWorkspaceOwnerImSender,
      resolveChannelConversationKind,
      channelConversationJid,
      claimOwner,
      persistGroupUpdate: vi.fn(),
    };
    const harness = createRuntimeSourceHarness(globals);
    for (const name of [
      'buildWorkspaceOwnerIdentityLookup',
      'isVerifiedImWorkspaceOwner',
      'isDirectImConversation',
      'imOwnerCheckOptions',
      'checkRuntimeControlOwner',
    ]) {
      harness.install(name);
    }
    const check = (cmd: 'clear' | 'fresh', jid: string, sender: string) =>
      globals.checkRuntimeControlOwner(cmd, jid, sender) as string | null;

    // The real owner, verified through the Home DM, as with `/clear`.
    expect(check('clear', unownedGroup, '111')).toBeNull();
    expect(check('fresh', unownedGroup, '111')).toBeNull();
    expect(check('clear', squattedGroup, '111')).toBeNull();
    // Nobody else gains anything, and a quarantined group stays closed.
    expect(check('clear', unownedGroup, '999')).toContain('⚠️');
    expect(check('clear', quarantinedGroup, '111')).toContain('⚠️');
    expect(globals.persistGroupUpdate).not.toHaveBeenCalled();
  });

  test('checkImOwnerCommand unit behavior for explicit vs trusted sources', () => {
    expect(
      checkImOwnerCommand(
        'bind',
        { owner_im_id: 'u1', owner_claim_source: 'explicit' },
        'u1',
        { isDirect: false },
      ),
    ).toEqual({ ok: false, reason: TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION });

    expect(
      checkImOwnerCommand(
        'bind',
        { owner_im_id: 'u1', owner_claim_source: 'trusted_direct' },
        'u1',
        { isDirect: false },
      ),
    ).toEqual({ ok: true });

    // Local /clear still works for explicit group claim.
    expect(
      checkImOwnerCommand(
        'clear',
        { owner_im_id: 'u1', owner_claim_source: 'explicit' },
        'u1',
        { isDirect: false },
      ),
    ).toEqual({ ok: true });
  });
});

describe('3 & 4. DM auto-claim and Feishu /allow backfill record trusted provenance', () => {
  test('checkRuntimeControlOwner records trusted_direct for structural DM and auto_feishu for Feishu P2P', () => {
    const groups: Record<string, any> = {
      'telegram:12345': { name: 'TG DM', folder: 'home' },
      'feishu:oc_p2p': {
        name: 'Feishu P2P',
        folder: 'home',
        feishu_chat_mode: 'p2p',
      },
    };
    const globals: Record<string, any> = {
      logger,
      registeredGroups: groups,
      getRegisteredGroup: (jid: string) => groups[jid],
      isDirectMessageJid,
      resolveChannelConversationKind,
      channelConversationJid,
      claimOwner,
      persistGroupUpdate: (jid: string, group: any, cache: any) => {
        cache[jid] = group;
      },
      checkImOwnerCommand,
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('isDirectImConversation');
    harness.install('isVerifiedImWorkspaceOwner');
    harness.install('imOwnerCheckOptions');
    harness.install('checkRuntimeControlOwner');

    expect(
      globals.checkRuntimeControlOwner('clear', 'telegram:12345', '12345'),
    ).toBeNull();
    expect(groups['telegram:12345'].owner_im_id).toBe('12345');
    expect(groups['telegram:12345'].owner_claim_source).toBe('trusted_direct');

    expect(
      globals.checkRuntimeControlOwner(
        'fresh',
        'feishu:oc_p2p',
        'ou_owner',
        'p2p',
      ),
    ).toBeNull();
    expect(groups['feishu:oc_p2p'].owner_im_id).toBe('ou_owner');
    expect(groups['feishu:oc_p2p'].owner_claim_source).toBe('auto_feishu');
  });

  test('handleAllowCommand backfills Feishu owner with auto_feishu provenance', () => {
    const chatJid = 'feishu:oc_group';
    const groups: Record<string, any> = {
      [chatJid]: {
        name: 'Feishu Group',
        folder: 'home',
        created_by: 'owner-1',
      },
    };
    const globals: Record<string, any> = {
      logger,
      registeredGroups: groups,
      getRegisteredGroup: (jid: string) => groups[jid],
      getUserFeishuConfig: (userId: string) =>
        userId === 'owner-1' ? { ownerOpenId: 'ou_owner' } : undefined,
      claimOwner,
      persistGroupUpdate: (jid: string, group: any, cache: any) => {
        cache[jid] = group;
      },
      getChannelType,
      mentionImId: (m: any) => m.id,
      addToAllowlist,
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('handleAllowCommand');

    const reply = globals.handleAllowCommand(chatJid, 'ou_owner', [
      { id: 'ou_member', name: 'Member' },
    ]);
    expect(reply).toContain('白名单');
    expect(groups[chatJid].owner_im_id).toBe('ou_owner');
    expect(groups[chatJid].owner_claim_source).toBe('auto_feishu');
  });
});

describe('5. buildOnPairAttempt aligns defaultWorkspaceJid registration folder with reloadChannelAccountById', () => {
  function setupPairHarness() {
    const groups: Record<string, any> = {
      'web:home': {
        name: 'Home',
        folder: 'home-owner',
        is_home: true,
        created_by: 'owner-1',
      },
      'web:ws-w': {
        name: 'Workspace W',
        folder: 'ws-w',
        created_by: 'owner-1',
      },
      'web:other-user-ws': {
        name: 'Other User WS',
        folder: 'ws-other',
        created_by: 'owner-2',
      },
    };
    const buildOnNewChatCalls: Array<{ userId: string; folder: string }> = [];
    const attachCalls: Array<{ fallbackWorkspaceJid: string }> = [];

    const globals: Record<string, any> = {
      registeredGroups: groups,
      getRegisteredGroup: (jid: string) => groups[jid],
      setRegisteredGroup: (jid: string, group: any) => {
        groups[jid] = group;
      },
      verifyPairingCode: (code: string) =>
        code === 'VALID' ? { userId: 'owner-1', accountId: 'tg-w' } : null,
      parseChannelAddress,
      getChannelAccount: (id: string) =>
        id === 'tg-w' ? { id: 'tg-w', owner_user_id: 'owner-1' } : undefined,
      matchesChannelPairTarget: () => true,
      getUserHomeGroup: (userId: string) =>
        userId === 'owner-1'
          ? { jid: 'web:home', ...groups['web:home'] }
          : undefined,
      buildOnNewChat: (userId: string, folder: string) => {
        buildOnNewChatCalls.push({ userId, folder });
        return (jid: string, chatName: string) => {
          groups[jid] = {
            name: chatName,
            folder,
            created_by: userId,
            channel_account_id: 'tg-w',
          };
        };
      },
      attachDefaultChannelAccountMount: (args: any) => {
        attachCalls.push({ fallbackWorkspaceJid: args.fallbackWorkspaceJid });
        return args.group;
      },
      broadcastAgentStatus: vi.fn(),
      ownerImIdFromDirectConversationJid,
      claimOwner,
    };

    const harness = createRuntimeSourceHarness(globals);
    harness.install('buildOnPairAttempt');

    return { groups, globals, buildOnNewChatCalls, attachCalls };
  }

  test('registers paired chat under non-Home defaultWorkspaceJid folder W so identity stays scoped to W', async () => {
    const { groups, globals, buildOnNewChatCalls, attachCalls } =
      setupPairHarness();
    const pair = globals.buildOnPairAttempt('owner-1', 'tg-w', 'web:ws-w');
    const ok = await pair('telegram:555#account:tg-w', 'Owner DM', 'VALID');
    expect(ok).toBe(true);
    expect(buildOnNewChatCalls).toEqual([
      { userId: 'owner-1', folder: 'ws-w' },
    ]);
    expect(attachCalls).toEqual([{ fallbackWorkspaceJid: 'web:ws-w' }]);
    expect(groups['telegram:555#account:tg-w'].folder).toBe('ws-w');
    expect(groups['telegram:555#account:tg-w'].owner_im_id).toBe('555');
    expect(groups['telegram:555#account:tg-w'].owner_claim_source).toBe(
      'trusted_direct',
    );

    // Identity registered to W counts in W, NOT in Home or another workspace B.
    const lookup = (workspaceFolder: string) => ({
      ownerUserId: 'owner-1',
      workspaceFolder,
      homeFolder: 'home-owner',
      registration: (jid: string) => groups[jid],
      ownerRegistrations: () =>
        Object.entries(groups)
          .filter(([, g]) => g.created_by === 'owner-1')
          .map(([jid, g]) => ({ jid, ...g })),
    });
    expect(
      isWorkspaceOwnerInput(
        { sender: 'tg:555', source_jid: 'telegram:555#account:tg-w' },
        lookup('ws-w'),
      ),
    ).toBe(true);
    expect(
      isWorkspaceOwnerInput(
        { sender: 'tg:555', source_jid: 'telegram:555#account:tg-w' },
        lookup('home-owner'),
      ),
    ).toBe(false);
    expect(
      isWorkspaceOwnerInput(
        { sender: 'tg:555', source_jid: 'telegram:555#account:tg-w' },
        lookup('ws-b'),
      ),
    ).toBe(false);
  });

  test('falls back to Home folder when defaultWorkspaceJid is omitted or not owned by user', async () => {
    const { groups, globals, buildOnNewChatCalls, attachCalls } =
      setupPairHarness();
    const pair = globals.buildOnPairAttempt(
      'owner-1',
      'tg-w',
      'web:other-user-ws',
    );
    const ok = await pair('telegram:556#account:tg-w', 'Owner DM', 'VALID');
    expect(ok).toBe(true);
    expect(buildOnNewChatCalls).toEqual([
      { userId: 'owner-1', folder: 'home-owner' },
    ]);
    expect(attachCalls).toEqual([{ fallbackWorkspaceJid: 'web:home' }]);
    expect(groups['telegram:556#account:tg-w'].folder).toBe('home-owner');
  });
});
