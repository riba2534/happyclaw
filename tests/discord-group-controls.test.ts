import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const discord = vi.hoisted(() => {
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
  const onceListeners = new Map<string, Array<(...args: any[]) => unknown>>();
  const sentChannel = {
    send: vi.fn(async () => ({ id: 'sent-1' })),
    isTextBased: () => true,
    sendTyping: vi.fn(async () => undefined),
  };
  const client = {
    user: { id: '900', tag: 'happy#0001', bot: true },
    application: { commands: { set: vi.fn(async () => []) } },
    guilds: { cache: { values: () => [] } },
    channels: { fetch: vi.fn(async () => sentChannel) },
    users: {
      fetch: vi.fn(async () => ({ createDM: async () => sentChannel })),
    },
    once(event: string, fn: (...args: any[]) => unknown) {
      const list = onceListeners.get(event) ?? [];
      list.push(fn);
      onceListeners.set(event, list);
    },
    on(event: string, fn: (...args: any[]) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    async login() {
      for (const fn of onceListeners.get('ready') ?? []) {
        await fn(client);
      }
    },
    async destroy() {},
  };
  return {
    client,
    listeners,
    sentChannel,
    ChannelType: { DM: 1, GuildText: 0, GroupDM: 3 },
  };
});

vi.mock('discord.js', () => ({
  Client: class {
    constructor() {
      return discord.client;
    }
  },
  GatewayIntentBits: {
    Guilds: 1,
    GuildMessages: 2,
    DirectMessages: 4,
    MessageContent: 8,
    GuildMessageReactions: 16,
  },
  Events: {
    ClientReady: 'ready',
    InteractionCreate: 'interactionCreate',
    MessageCreate: 'messageCreate',
    GuildCreate: 'guildCreate',
    GuildDelete: 'guildDelete',
  },
  Partials: { Channel: 1, Message: 2 },
  AttachmentBuilder: class {},
  ChannelType: discord.ChannelType,
}));
vi.mock('../src/db.js', () => ({
  storeChatMetadata: vi.fn(),
  storeMessageDirect: vi.fn(),
  updateChatName: vi.fn(),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { storeMessageDirect } from '../src/db.js';
import {
  createDiscordConnection,
  discordAddressedText,
  discordCommandMentions,
  stripDiscordBotMention,
  type DiscordConnectOpts,
} from '../src/discord.js';
import { STEER_TARGET_MISSING_REPLY } from '../src/im-connector-follow-up.js';
import { followUpHost } from './helpers/follow-up-host.js';
import {
  groupAudienceHost,
  type AudienceGroup,
} from './helpers/group-audience.js';

const GUILD_JID = 'discord:chan-1';
const BOT = discord.client.user.id;
let seq = 0;

interface FakeUser {
  id: string;
  bot?: boolean;
}

function guildMsg(input: {
  author: string;
  content: string;
  mentioned?: FakeUser[];
  dm?: boolean;
  attachments?: object[];
  system?: boolean;
  type?: number;
}) {
  seq += 1;
  const mentioned = new Map(
    (input.mentioned ?? []).map((user) => [user.id, user]),
  );
  return {
    id: `m-${seq}`,
    ...(input.type !== undefined ? { type: input.type } : {}),
    ...(input.system !== undefined ? { system: input.system } : {}),
    author: {
      bot: false,
      id: input.author,
      username: input.author,
      displayName: input.author,
    },
    member: { displayName: input.author },
    channel: {
      type: input.dm ? discord.ChannelType.DM : discord.ChannelType.GuildText,
      name: 'general',
    },
    channelId: 'chan-1',
    content: input.content,
    createdTimestamp: Date.now(),
    attachments: { values: () => input.attachments ?? [] },
    mentions: {
      has: (user: FakeUser) => mentioned.has(user.id),
      users: mentioned,
    },
    react: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
  };
}

describe('Discord guild response audience', () => {
  let connection: ReturnType<typeof createDiscordConnection> | null = null;
  let groups: Record<string, AudienceGroup>;
  let onCommand: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    discord.listeners.clear();
    groups = {};
    onCommand = vi.fn(async (_jid: string, command: string) =>
      command.startsWith('status') || command.startsWith('owner_mention')
        ? 'ok'
        : null,
    );
  });

  afterEach(async () => {
    await connection?.disconnect();
    connection = null;
  });

  async function connect(
    group?: AudienceGroup,
    overrides: Partial<DiscordConnectOpts> = {},
  ) {
    if (group) groups[GUILD_JID] = group;
    const host = groupAudienceHost('discord', groups);
    connection = createDiscordConnection({ botToken: 'test-token' });
    await connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      resolveEffectiveChatJid: (jid: string) => ({
        effectiveJid: jid,
        agentId: null,
      }),
      onCommand,
      ...host,
      ...overrides,
    });
    const handler = discord.listeners.get('messageCreate')![0]!;
    return {
      host,
      deliver: (msg: ReturnType<typeof guildMsg>) => handler(msg),
    };
  }

  test('owner_only: the owner reaches the Agent, another member does not', async () => {
    const { deliver } = await connect({
      audience_mode: 'owner_only',
      owner_im_id: '1',
    });
    await deliver(guildMsg({ author: '1', content: 'hi' }));
    await deliver(guildMsg({ author: '2', content: 'hi' }));
    await deliver(
      guildMsg({
        author: '2',
        content: `<@${BOT}> /status`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    expect(storeMessageDirect).toHaveBeenCalledOnce();
    expect(vi.mocked(storeMessageDirect).mock.calls[0][2]).toBe('discord:1');
    expect(onCommand).not.toHaveBeenCalled();
  });

  test('allowlist: listed members pass, others are dropped', async () => {
    const { deliver } = await connect({
      audience_mode: 'everyone',
      owner_im_id: '1',
      sender_allowlist: ['1', '2'],
    });
    await deliver(guildMsg({ author: '2', content: 'listed' }));
    await deliver(guildMsg({ author: '3', content: 'not listed' }));
    expect(storeMessageDirect).toHaveBeenCalledOnce();
    expect(vi.mocked(storeMessageDirect).mock.calls[0][4]).toBe('listed');
  });

  test('everyone without an allowlist admits every member', async () => {
    const { deliver } = await connect({ audience_mode: 'everyone' });
    await deliver(guildMsg({ author: '2', content: 'a' }));
    await deliver(guildMsg({ author: '3', content: 'b' }));
    expect(storeMessageDirect).toHaveBeenCalledTimes(2);
  });

  test('DMs never consult the group gate', async () => {
    const { host, deliver } = await connect();
    host.isSenderAllowedInGroup.mockReturnValue(false);
    await deliver(guildMsg({ author: '3', content: 'dm', dm: true }));
    expect(storeMessageDirect).toHaveBeenCalledOnce();
    expect(host.isSenderAllowedInGroup).not.toHaveBeenCalled();
  });

  test('an unowned owner_only channel can only be claimed with /owner_mention', async () => {
    const { deliver } = await connect({ audience_mode: 'owner_only' });
    await deliver(guildMsg({ author: '2', content: '/status' }));
    expect(onCommand).not.toHaveBeenCalled();
    await deliver(
      guildMsg({
        author: '2',
        content: `<@${BOT}> /owner_mention`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    expect(onCommand).toHaveBeenCalledWith(GUILD_JID, 'owner_mention', '2', []);
  });

  test('/allow hands the host the members named in the content', async () => {
    const { deliver } = await connect({
      audience_mode: 'everyone',
      owner_im_id: '1',
    });
    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> /allow <@!2>`,
        mentioned: [{ id: BOT, bot: true }, { id: '2' }, { id: '4' }],
      }),
    );
    expect(onCommand).toHaveBeenCalledWith(GUILD_JID, 'allow <@!2>', '1', [
      { imId: '2' },
    ]);
  });
});

describe('Discord audience: /owner_mention and native commands', () => {
  let connection: ReturnType<typeof createDiscordConnection> | null = null;
  let groups: Record<string, AudienceGroup>;
  let onCommand: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    discord.listeners.clear();
    groups = {};
    onCommand = vi.fn(async (_jid: string, command: string) =>
      command.startsWith('owner_mention') ? 'claimed' : 'status text',
    );
  });

  afterEach(async () => {
    await connection?.disconnect();
    connection = null;
  });

  async function connect(group: AudienceGroup) {
    groups[GUILD_JID] = group;
    connection = createDiscordConnection({ botToken: 'test-token' });
    await connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      resolveEffectiveChatJid: (jid: string) => ({
        effectiveJid: jid,
        agentId: null,
      }),
      onCommand,
      ...groupAudienceHost('discord', groups),
    });
  }

  function interaction(user: string, commandName: string, enabled?: string) {
    return {
      isChatInputCommand: () => true,
      channel: { type: discord.ChannelType.GuildText, name: 'general' },
      guildId: 'guild-1',
      channelId: 'chan-1',
      user: { id: user, displayName: user },
      commandName,
      options: {
        getString: (name: string) => (name === 'enabled' ? enabled : null),
      },
      deferReply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
    };
  }

  test('a multi-line /owner_mention that is not dispatched is dropped', async () => {
    await connect({ audience_mode: 'owner_only' });
    const handler = discord.listeners.get('messageCreate')![0]!;
    await handler(
      guildMsg({
        author: '2',
        content: `<@${BOT}> /owner_mention\nA\nB`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    expect(onCommand).not.toHaveBeenCalled();
    expect(storeMessageDirect).not.toHaveBeenCalled();
  });

  test('native slash commands pass the same audience gate', async () => {
    await connect({ audience_mode: 'owner_only', owner_im_id: '1' });
    const handler = discord.listeners.get('interactionCreate')![0]!;

    const outsider = interaction('2', 'status');
    await handler(outsider);
    expect(onCommand).not.toHaveBeenCalled();
    expect(outsider.editReply).toHaveBeenCalledWith(
      '⚠️ 本频道只响应指定成员，命令未执行。',
    );

    const toggle = interaction('2', 'require_mention', 'false');
    await handler(toggle);
    expect(onCommand).not.toHaveBeenCalled();

    await handler(interaction('1', 'status'));
    expect(onCommand).toHaveBeenCalledWith(GUILD_JID, 'status', '1');
  });

  test('a native /owner_mention can claim an unowned owner_only channel', async () => {
    await connect({ audience_mode: 'owner_only' });
    const handler = discord.listeners.get('interactionCreate')![0]!;
    await handler(interaction('2', 'status'));
    expect(onCommand).not.toHaveBeenCalled();
    await handler(interaction('2', 'owner_mention'));
    expect(onCommand).toHaveBeenCalledWith(GUILD_JID, 'owner_mention', '2');
  });
});

describe('discordCommandMentions', () => {
  test('only users named by a mention token, never bots or reply pings', () => {
    expect(
      discordCommandMentions('<@900> /allow <@2> <@!3>', [
        { id: '900', bot: true },
        { id: '2' },
        { id: '3' },
        { id: '4' },
      ]),
    ).toEqual([{ imId: '2' }, { imId: '3' }]);
  });
});

describe('Discord durable queue and runtime controls', () => {
  let connection: ReturnType<typeof createDiscordConnection> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    discord.listeners.clear();
  });

  afterEach(async () => {
    await connection?.disconnect();
    connection = null;
  });

  async function connect(
    host: ReturnType<typeof followUpHost>,
    overrides: Partial<DiscordConnectOpts> = {},
  ) {
    connection = createDiscordConnection({ botToken: 'test-token' });
    const route = (jid: string) => ({ effectiveJid: jid, agentId: null });
    const opts = {
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      resolveEffectiveChatJid: vi.fn(route),
      lookupEffectiveChatJid: vi.fn(route),
      onCommand: vi.fn(async () => null),
      onMessagePersisted: vi.fn(),
      ...host,
      ...overrides,
    };
    await connection.connect(opts);
    const handler = discord.listeners.get('messageCreate')![0]!;
    return {
      opts,
      deliver: (msg: ReturnType<typeof guildMsg>) => handler(msg),
    };
  }

  test('a control for a chat without a Session only looks it up', async () => {
    const host = followUpHost('queued');
    const { opts, deliver } = await connect(host, {
      lookupEffectiveChatJid: vi.fn(() => null),
    });
    await deliver(guildMsg({ author: '5', content: '/break', dm: true }));
    expect(host.onSessionBreak).toHaveBeenCalledWith(
      expect.objectContaining({ targetJid: undefined }),
    );
    await deliver(guildMsg({ author: '5', content: '/steer go', dm: true }));
    expect(discord.sentChannel.send).toHaveBeenLastCalledWith(
      STEER_TARGET_MISSING_REPLY,
    );
    expect(opts.lookupEffectiveChatJid).toHaveBeenCalledWith('discord:dm:5');
    expect(opts.resolveEffectiveChatJid).not.toHaveBeenCalled();
    expect(storeMessageDirect).not.toHaveBeenCalled();
  });

  test('an input arriving during a run waits in the durable queue', async () => {
    const host = followUpHost('queued');
    const { opts, deliver } = await connect(host);
    await deliver(guildMsg({ author: '5', content: 'later', dm: true }));
    expect(host.onFollowUpMessage.mock.calls[0][0]).toMatchObject({
      targetJid: 'discord:dm:5',
      sourceJid: 'discord:dm:5',
      senderImId: 'discord:5',
    });
    expect(opts.onMessagePersisted.mock.calls[0][1]).toMatchObject({
      delivery_status: 'queued',
    });
    expect(host.onFollowUpsChanged).toHaveBeenCalledWith('discord:dm:5');
  });

  test('with no active run the input starts a turn as before', async () => {
    const host = followUpHost('started');
    const { deliver } = await connect(host);
    await deliver(guildMsg({ author: '5', content: 'now', dm: true }));
    expect(host.onFollowUpMessage).toHaveBeenCalledOnce();
  });

  test('/steer and /break in a DM', async () => {
    const host = followUpHost('queued');
    const { opts, deliver } = await connect(host);
    await deliver(
      guildMsg({ author: '5', content: '/steer go left', dm: true }),
    );
    expect(vi.mocked(storeMessageDirect).mock.calls[0][4]).toBe('go left');
    expect(host.onFollowUpMessage.mock.calls[0][0]).toMatchObject({
      requestedMode: 'steer',
    });
    expect(opts.onCommand).not.toHaveBeenCalled();

    await deliver(guildMsg({ author: '5', content: '/break', dm: true }));
    expect(host.onSessionBreak).toHaveBeenCalledWith({
      sourceJid: 'discord:dm:5',
      targetJid: 'discord:dm:5',
      senderImId: '5',
      chatType: 'p2p',
    });
    expect(discord.sentChannel.send).toHaveBeenCalledWith(
      'Current task stopped.',
    );
    expect(storeMessageDirect).toHaveBeenCalledTimes(1);
  });

  test('a guild control needs a leading @Bot that Discord resolved', async () => {
    const host = followUpHost('started');
    const { deliver } = await connect(host);
    await deliver(guildMsg({ author: '5', content: '/break' }));
    await deliver(
      guildMsg({ author: '5', content: `<@${BOT}> /break`, mentioned: [] }),
    );
    expect(host.onSessionBreak).not.toHaveBeenCalled();

    await deliver(
      guildMsg({
        author: '5',
        content: `<@!${BOT}> /break`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    expect(host.onSessionBreak).toHaveBeenCalledWith(
      expect.objectContaining({ sourceJid: GUILD_JID, chatType: 'group' }),
    );
  });

  test('/break with an attachment is ordinary input', async () => {
    const host = followUpHost('started');
    const { deliver } = await connect(host);
    await deliver(
      guildMsg({
        author: '5',
        content: '/break',
        dm: true,
        // Oversized, so the connector records a marker without downloading.
        attachments: [
          { name: 'a.txt', size: 10 ** 12, url: 'https://cdn.test/a.txt' },
        ],
      }),
    );
    expect(host.onSessionBreak).not.toHaveBeenCalled();
  });
});

describe('discordAddressedText', () => {
  test('a leading resolved bot mention only', () => {
    const users = new Map([['900', {}]]);
    expect(discordAddressedText('<@900> /break', users, '900')).toBe('/break');
    expect(discordAddressedText('<@!900>/break', users, '900')).toBe('/break');
    expect(discordAddressedText('/break <@900>', users, '900')).toBeNull();
    expect(discordAddressedText('<@901> /break', users, '900')).toBeNull();
    expect(discordAddressedText('<@900> /break', new Map(), '900')).toBeNull();
    expect(discordAddressedText('<@900> /break', users, undefined)).toBeNull();
  });
});

describe('stripDiscordBotMention', () => {
  test('strips only the bot mention and preserves other mentions', () => {
    expect(stripDiscordBotMention('<@900> /clear', '900')).toBe('/clear');
    expect(stripDiscordBotMention('<@!900> /status', '900')).toBe('/status');
    expect(stripDiscordBotMention('<@900> tell <@222> hi', '900')).toBe(
      'tell <@222> hi',
    );
    expect(stripDiscordBotMention('<@222> /clear', '900')).toBe(
      '<@222> /clear',
    );
    expect(stripDiscordBotMention('<@9001> hi', '900')).toBe('<@9001> hi');
    expect(stripDiscordBotMention('<@900> hi', undefined)).toBe('<@900> hi');
    expect(stripDiscordBotMention('<@900> hi', '9.*')).toBe('<@900> hi');
  });
});

describe('Discord system messages', () => {
  let connection: ReturnType<typeof createDiscordConnection> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    discord.listeners.clear();
  });

  afterEach(async () => {
    await connection?.disconnect();
    connection = null;
  });

  async function connect() {
    connection = createDiscordConnection({ botToken: 'test-token' });
    await connection.connect({
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      shouldProcessGroupMessage: () => true,
      resolveEffectiveChatJid: (jid: string) => ({
        effectiveJid: jid,
        agentId: null,
      }),
    });
    const handler = discord.listeners.get('messageCreate')![0]!;
    return (msg: ReturnType<typeof guildMsg>) => handler(msg);
  }

  test('discord.js pins ThreadCreated/ChannelNameChange as system and Default/Reply/ChatInputCommand as non-system', async () => {
    const actual =
      await vi.importActual<typeof import('discord.js')>('discord.js');
    const client = new actual.Client({ intents: [] });
    try {
      const construct = (raw: Record<string, unknown>) =>
        Reflect.construct(actual.Message, [client, raw]) as {
          type: number;
          system: boolean;
          content: string;
          author?: { bot?: boolean };
        };
      const threadCreated = construct({
        id: '1',
        channel_id: 'chan-1',
        type: actual.MessageType.ThreadCreated,
        content: 'Q3 launch retro',
        author: { id: 'user-1', username: 'Ada', discriminator: '0' },
      });
      expect(threadCreated.system).toBe(true);
      expect(threadCreated.author?.bot).toBe(false);

      const renamed = construct({
        id: '2',
        channel_id: 'chan-1',
        type: actual.MessageType.ChannelNameChange,
        content: 'renamed-topic',
        author: { id: 'user-1', username: 'Ada', discriminator: '0' },
      });
      expect(renamed.system).toBe(true);

      for (const type of [
        actual.MessageType.Default,
        actual.MessageType.Reply,
        actual.MessageType.ChatInputCommand,
      ]) {
        const normal = construct({
          id: `ctl-${type}`,
          channel_id: 'chan-1',
          type,
          content: 'hello',
          author: { id: 'user-1', username: 'Ada', discriminator: '0' },
        });
        expect(normal.system).toBe(false);
      }
    } finally {
      await client.destroy();
    }
  });

  test('drops system messages (THREAD_CREATED, CHANNEL_NAME_CHANGE) before storage', async () => {
    const deliver = await connect();
    await deliver(
      guildMsg({
        author: '1',
        type: 18,
        system: true,
        content: 'Q3 launch retro',
      }),
    );
    await deliver(
      guildMsg({
        author: '1',
        type: 4,
        system: true,
        content: 'renamed-topic',
      }),
    );
    expect(storeMessageDirect).not.toHaveBeenCalled();
  });

  test('control: Default, Reply, and ChatInputCommand messages still persist', async () => {
    const deliver = await connect();
    await deliver(
      guildMsg({ author: '1', type: 0, system: false, content: 'hello bot' }),
    );
    await deliver(
      guildMsg({
        author: '1',
        type: 19,
        system: false,
        content: 'following up',
      }),
    );
    await deliver(
      guildMsg({
        author: '1',
        type: 20,
        system: false,
        content: '/ask something',
      }),
    );
    expect(
      vi.mocked(storeMessageDirect).mock.calls.map((call) => call[4]),
    ).toEqual(['hello bot', 'following up', '/ask something']);
  });
});

describe('Discord disabled group hard-stop', () => {
  let connection: ReturnType<typeof createDiscordConnection> | null = null;
  let groups: Record<string, AudienceGroup>;

  beforeEach(() => {
    vi.clearAllMocks();
    discord.listeners.clear();
    groups = {};
  });

  afterEach(async () => {
    await connection?.disconnect();
    connection = null;
  });

  function shouldProcessForMode(activationMode?: string): boolean {
    switch (activationMode) {
      case 'when_mentioned':
      case 'owner_mentioned':
      case 'disabled':
        return false;
      default:
        return true;
    }
  }

  function guildInteraction(
    user: string,
    commandName: string,
    optsMap: Record<string, string | null> = {},
  ) {
    return {
      isChatInputCommand: () => true,
      guildId: 'guild-1',
      channelId: 'chan-1',
      channel: { type: discord.ChannelType.GuildText, name: 'general' },
      user: { id: user, displayName: user },
      commandName,
      options: {
        getString: (name: string) => optsMap[name] ?? null,
      },
      deferReply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
      reply: vi.fn(async () => undefined),
    };
  }

  async function connect(
    group: AudienceGroup,
    overrides: Partial<DiscordConnectOpts> = {},
  ) {
    groups[GUILD_JID] = group;
    const host = groupAudienceHost('discord', groups);
    const onCommand = vi.fn(async () => 'ok');
    const onPairAttempt = vi.fn(async () => true);
    const onSessionBreak = vi.fn(async () => ({
      reply: 'Current task stopped.',
    }));
    connection = createDiscordConnection({ botToken: 'test-token' });
    const route = (jid: string) => ({ effectiveJid: jid, agentId: null });
    const opts: DiscordConnectOpts = {
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      shouldProcessGroupMessage: () =>
        shouldProcessForMode(group.activation_mode),
      resolveEffectiveChatJid: route,
      lookupEffectiveChatJid: route,
      onCommand,
      onPairAttempt,
      onSessionBreak,
      ...host,
      ...overrides,
    };
    await connection.connect(opts);
    return {
      onCommand,
      onPairAttempt,
      onSessionBreak,
      deliver: (msg: ReturnType<typeof guildMsg>) =>
        discord.listeners.get('messageCreate')![0]!(msg),
      interact: (i: ReturnType<typeof guildInteraction>) =>
        discord.listeners.get('interactionCreate')![0]!(i),
    };
  }

  test('disabled + @bot /clear and @bot /break drop before commands and runtime controls', async () => {
    const { onCommand, onSessionBreak, deliver } = await connect({
      audience_mode: 'everyone',
      activation_mode: 'disabled',
    });
    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> /clear`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> /break`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    expect(onCommand).not.toHaveBeenCalled();
    expect(onSessionBreak).not.toHaveBeenCalled();
    expect(storeMessageDirect).not.toHaveBeenCalled();
  });

  test('when_mentioned + @bot /clear still admits onCommand, while bare /clear drops', async () => {
    const { onCommand, deliver } = await connect({
      audience_mode: 'everyone',
      activation_mode: 'when_mentioned',
    });
    await deliver(guildMsg({ author: '1', content: '/clear', mentioned: [] }));
    expect(onCommand).not.toHaveBeenCalled();

    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> /clear`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    expect(onCommand).toHaveBeenCalledWith(GUILD_JID, 'clear', '1', []);
    expect(storeMessageDirect).not.toHaveBeenCalled();
  });

  test('native App Command on disabled guild stops with editReply without calling onCommand', async () => {
    const { onCommand, interact } = await connect({
      audience_mode: 'everyone',
      activation_mode: 'disabled',
    });
    const cmd = guildInteraction('1', 'clear');
    await interact(cmd);
    expect(onCommand).not.toHaveBeenCalled();
    expect(cmd.deferReply).toHaveBeenCalledOnce();
    expect(cmd.editReply).toHaveBeenCalledWith('此群组已停用，命令未执行。');
    expect(cmd.reply).not.toHaveBeenCalled();
  });

  test('unpaired guild rejects unauthorized native command before disabled check and still allows native /pair', async () => {
    const { onCommand, onPairAttempt, interact } = await connect(
      { audience_mode: 'everyone', activation_mode: 'disabled' },
      { isChatAuthorized: () => false },
    );

    const unauthorized = guildInteraction('1', 'clear');
    await interact(unauthorized);
    expect(onCommand).not.toHaveBeenCalled();
    expect(unauthorized.editReply).toHaveBeenCalledWith(
      '此聊天尚未配对。请先在 Web 设置页生成配对码。',
    );

    const pair = guildInteraction('1', 'pair', { code: 'ABC123' });
    await interact(pair);
    expect(onPairAttempt).toHaveBeenCalledWith(GUILD_JID, 'general', 'ABC123');
    expect(pair.editReply).toHaveBeenCalledWith(
      '配对成功！此聊天已连接到你的工作区。',
    );
  });

  test('owner_only + disabled hides disabled status from non-owners and still stops owner', async () => {
    const { onCommand, deliver, interact } = await connect({
      audience_mode: 'owner_only',
      owner_im_id: '1',
      activation_mode: 'disabled',
    });

    const outsider = guildInteraction('2', 'clear');
    await interact(outsider);
    expect(outsider.editReply).toHaveBeenCalledWith(
      '⚠️ 本频道只响应指定成员，命令未执行。',
    );

    const owner = guildInteraction('1', 'clear');
    await interact(owner);
    expect(owner.editReply).toHaveBeenCalledWith('此群组已停用，命令未执行。');

    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> /clear`,
        mentioned: [{ id: BOT, bot: true }],
      }),
    );
    expect(onCommand).not.toHaveBeenCalled();
    expect(storeMessageDirect).not.toHaveBeenCalled();
  });
});

describe('Discord bot-only mention stripping', () => {
  const ALICE = '222';
  let connection: ReturnType<typeof createDiscordConnection> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    discord.listeners.clear();
  });

  afterEach(async () => {
    await connection?.disconnect();
    connection = null;
  });

  async function connect(overrides: Partial<DiscordConnectOpts> = {}) {
    connection = createDiscordConnection({ botToken: 'test-token' });
    const onCommand = vi.fn(async (_jid: string, cmd: string) => {
      const verb = cmd.split(/\s+/)[0]?.toLowerCase();
      return verb === 'clear' ||
        verb === 'status' ||
        verb === 'fresh' ||
        verb === 'sw'
        ? 'ok'
        : null;
    });
    const onPairAttempt = vi.fn(async () => true);
    const route = (jid: string) => ({ effectiveJid: jid, agentId: null });
    const opts: DiscordConnectOpts = {
      onNewChat: vi.fn(),
      isChatAuthorized: () => true,
      shouldProcessGroupMessage: () => true,
      resolveEffectiveChatJid: vi.fn(route),
      lookupEffectiveChatJid: vi.fn(route),
      onCommand,
      onPairAttempt,
      ...overrides,
    };
    await connection.connect(opts);
    return {
      opts,
      onCommand,
      onPairAttempt,
      deliver: (msg: ReturnType<typeof guildMsg>) =>
        discord.listeners.get('messageCreate')![0]!(msg),
    };
  }

  test('<@alice> /clear and /<@alice> clear do not trigger /clear', async () => {
    const { onCommand, deliver } = await connect();

    await deliver(
      guildMsg({
        author: '1',
        content: `<@${ALICE}> /clear`,
        mentioned: [{ id: ALICE }],
      }),
    );
    expect(onCommand).not.toHaveBeenCalled();
    expect(vi.mocked(storeMessageDirect).mock.calls[0]?.[4]).toBe(
      `<@${ALICE}> /clear`,
    );

    await deliver(
      guildMsg({
        author: '1',
        content: `/<@${ALICE}> clear`,
        mentioned: [{ id: ALICE }],
      }),
    );
    expect(onCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      'clear',
      expect.anything(),
      expect.anything(),
    );
    expect(vi.mocked(storeMessageDirect).mock.calls[1]?.[4]).toBe(
      `/<@${ALICE}> clear`,
    );
  });

  test('<@bot> tell <@alice> hi keeps alice mention in persisted content', async () => {
    const { onCommand, deliver } = await connect();
    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> tell <@${ALICE}> hi`,
        mentioned: [{ id: BOT, bot: true }, { id: ALICE }],
      }),
    );
    expect(onCommand).not.toHaveBeenCalled();
    expect(vi.mocked(storeMessageDirect).mock.calls[0]?.[4]).toBe(
      `tell <@${ALICE}> hi`,
    );
  });

  test('/fresh and /sw preserve other user mentions in command arguments', async () => {
    const { onCommand, deliver } = await connect();
    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> /fresh <@${ALICE}> focus on auth`,
        mentioned: [{ id: BOT, bot: true }, { id: ALICE }],
      }),
    );
    expect(onCommand).toHaveBeenCalledWith(
      GUILD_JID,
      `fresh <@${ALICE}> focus on auth`,
      '1',
      [{ imId: ALICE }],
    );

    await deliver(
      guildMsg({
        author: '1',
        content: `<@!${BOT}> /sw <@${ALICE}> review`,
        mentioned: [{ id: BOT, bot: true }, { id: ALICE }],
      }),
    );
    expect(onCommand).toHaveBeenLastCalledWith(
      GUILD_JID,
      `sw <@${ALICE}> review`,
      '1',
      [{ imId: ALICE }],
    );
  });

  test('<@bot> /pair CODE and bare /pair CODE pair unpaired guild channels', async () => {
    const resolveEffectiveChatJid = vi.fn(() => {
      throw new Error('must not route pairing');
    });
    const { onPairAttempt, deliver } = await connect({
      isChatAuthorized: () => false,
      resolveEffectiveChatJid,
    });

    const msgWithMention = guildMsg({
      author: '1',
      content: `<@${BOT}> /pair ABC123`,
      mentioned: [{ id: BOT, bot: true }],
    });
    await deliver(msgWithMention);
    expect(onPairAttempt).toHaveBeenCalledWith(GUILD_JID, 'general', 'ABC123');
    expect(msgWithMention.reply).toHaveBeenCalledWith(
      expect.stringContaining('配对成功'),
    );

    const bareMsg = guildMsg({ author: '1', content: '/pair CODE-9' });
    await deliver(bareMsg);
    expect(onPairAttempt).toHaveBeenCalledWith(GUILD_JID, 'general', 'CODE-9');
    expect(resolveEffectiveChatJid).not.toHaveBeenCalled();
    expect(storeMessageDirect).not.toHaveBeenCalled();
  });

  test('@bot /steer preserves other user mentions and strips only the bot mention', async () => {
    const host = followUpHost('queued');
    const { onCommand, deliver } = await connect(host);

    await deliver(
      guildMsg({
        author: '1',
        content: `<@${BOT}> /steer ask <@${ALICE}> to check`,
        mentioned: [{ id: BOT, bot: true }, { id: ALICE }],
      }),
    );
    expect(vi.mocked(storeMessageDirect).mock.calls[0]?.[4]).toBe(
      `ask <@${ALICE}> to check`,
    );
    expect(host.onFollowUpMessage.mock.calls[0]?.[0]).toMatchObject({
      requestedMode: 'steer',
    });

    await deliver(
      guildMsg({
        author: '1',
        content: `<@!${BOT}> /steer <@${BOT}> ask <@${ALICE}>`,
        mentioned: [{ id: BOT, bot: true }, { id: ALICE }],
      }),
    );
    expect(vi.mocked(storeMessageDirect).mock.calls[1]?.[4]).toBe(
      `ask <@${ALICE}>`,
    );
    expect(onCommand).not.toHaveBeenCalled();
  });
});
