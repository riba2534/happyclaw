import { describe, expect, test, vi } from 'vitest';
import {
  buildTelegramChannelTurnContext,
  buildTelegramRouteJid,
  parseTelegramProviderTarget,
  prepareTelegramForumPairing,
  telegramTopicThreadId,
} from '../src/telegram.js';
import {
  channelConversationJid,
  scopeChannelJid,
  extractProviderTarget,
} from '../src/channel-address.js';
import { buildNativeThreadRouteJid } from '../src/channel-native-context.js';

describe('Telegram Forum topic routing', () => {
  test('keeps the account-scoped base chat bindable while preserving topic route', () => {
    const native = buildTelegramRouteJid('-100123', 77);
    const scoped = scopeChannelJid(native, 'telegram-account');

    expect(scoped).toBe('telegram:-100123#account:telegram-account#thread:77');
    expect(channelConversationJid(scoped)).toBe(
      'telegram:-100123#account:telegram-account',
    );
    expect(extractProviderTarget(scoped)).toBe('-100123#thread:77');
    expect(parseTelegramProviderTarget(extractProviderTarget(scoped))).toEqual({
      chatId: -100123,
      messageThreadId: 77,
    });
  });

  test('does not manufacture a thread for flat chats and rejects malformed targets', () => {
    expect(buildTelegramRouteJid('42')).toBe('telegram:42');
    expect(parseTelegramProviderTarget('42')).toEqual({ chatId: 42 });
    expect(parseTelegramProviderTarget('42#thread:not-a-number')).toBeNull();
    expect(parseTelegramProviderTarget('not-a-chat#thread:1')).toBeNull();
  });

  test('ignores #root: on native thread routes and rejects malformed/duplicate fragments', () => {
    const nativeRoute = buildNativeThreadRouteJid(
      'telegram:-100123#account:telegram-account',
      '77',
      '77',
    );
    expect(
      parseTelegramProviderTarget(extractProviderTarget(nativeRoute)),
    ).toEqual({
      chatId: -100123,
      messageThreadId: 77,
    });
    expect(parseTelegramProviderTarget('-1001#thread:55#root:55')).toEqual({
      chatId: -1001,
      messageThreadId: 55,
    });
    expect(parseTelegramProviderTarget('-1001#thread:55')).toEqual({
      chatId: -1001,
      messageThreadId: 55,
    });
    expect(parseTelegramProviderTarget('-1001')).toEqual({ chatId: -1001 });
    expect(parseTelegramProviderTarget('-1001#root:55')).toBeNull();
    expect(parseTelegramProviderTarget('-1001#thread:')).toBeNull();
    expect(parseTelegramProviderTarget('-1001#thread:#root:55')).toBeNull();
    expect(parseTelegramProviderTarget('-1001#thread:55#root:')).toBeNull();
    expect(
      parseTelegramProviderTarget('-1001#thread:55#root:55#root:66'),
    ).toBeNull();
    expect(parseTelegramProviderTarget('-1001#thread:55#thread:66')).toBeNull();
    expect(parseTelegramProviderTarget('-1001#thread:55#foo:1')).toBeNull();
    expect(parseTelegramProviderTarget('-1001#')).toBeNull();
    expect(parseTelegramProviderTarget('-1001#thread:0')).toBeNull();
    expect(parseTelegramProviderTarget('-1001#thread:-1')).toBeNull();
  });

  test('persists Forum capability on the base chat before pairing is ready', async () => {
    const group = {
      nativeContextType: 'none',
      bindingMode: 'single_session',
    };
    const detected = vi.fn(async (jid: string) => {
      expect(jid).toBe('telegram:-100123#account:bot-a');
      expect(jid).not.toContain('#thread:');
      group.nativeContextType = 'thread';
      group.bindingMode = 'thread_map';
      return true;
    });
    const fetchChat = vi.fn();

    await expect(
      prepareTelegramForumPairing(
        'telegram:-100123#account:bot-a',
        { id: -100123, type: 'supergroup', is_forum: true },
        fetchChat,
        detected,
      ),
    ).resolves.toBe('thread_ready');
    expect(fetchChat).not.toHaveBeenCalled();
    expect(group).toEqual({
      nativeContextType: 'thread',
      bindingMode: 'thread_map',
    });
  });

  test('falls back to getChat and reports an unavailable Forum upgrade', async () => {
    await expect(
      prepareTelegramForumPairing(
        'telegram:-100123#account:bot-a',
        { id: -100123, type: 'supergroup' },
        async () => ({ is_forum: true }),
        async () => false,
      ),
    ).resolves.toBe('thread_unavailable');
    await expect(
      prepareTelegramForumPairing(
        'telegram:-100123#account:bot-a',
        { id: -100123, type: 'supergroup' },
        async () => {
          throw new Error('network unavailable');
        },
        async () => true,
      ),
    ).resolves.toBe('thread_unavailable');
  });
});

describe('telegramTopicThreadId', () => {
  test('ignores a reply-chain message_thread_id without is_topic_message', () => {
    // A reply in an ordinary supergroup or a Forum's General topic.
    expect(
      telegramTopicThreadId({
        message_thread_id: 101,
        reply_to_message: {},
      }),
    ).toBeUndefined();
    expect(
      telegramTopicThreadId({
        message_thread_id: 101,
        is_topic_message: false,
      }),
    ).toBeUndefined();
  });

  test('returns the topic id for a topic message', () => {
    expect(
      telegramTopicThreadId({
        message_thread_id: 55,
        is_topic_message: true,
        reply_to_message: {},
      }),
    ).toBe(55);
    // The implicit reply to the topic's opening message.
    expect(
      telegramTopicThreadId({
        message_thread_id: 55,
        reply_to_message: { forum_topic_created: {} },
      }),
    ).toBe(55);
    // No reply, so no reply chain: the thread is the topic.
    expect(telegramTopicThreadId({ message_thread_id: 55 })).toBe(55);
    expect(telegramTopicThreadId({ is_topic_message: true })).toBeUndefined();
    // Invalid thread IDs, non-forum chats, and non-supergroup chats stay unthreaded.
    expect(telegramTopicThreadId({ message_thread_id: 0 })).toBeUndefined();
    expect(telegramTopicThreadId({ message_thread_id: -3 })).toBeUndefined();
    expect(
      telegramTopicThreadId(
        { message_thread_id: 55, is_topic_message: true },
        { type: 'supergroup', is_forum: false },
      ),
    ).toBeUndefined();
    expect(
      telegramTopicThreadId(
        { message_thread_id: 55, is_topic_message: true },
        { type: 'private' },
      ),
    ).toBeUndefined();
  });

  test('buildTelegramChannelTurnContext omits threadId for ordinary supergroup reply chains', () => {
    const replyCtx = buildTelegramChannelTurnContext({
      sourceJid: 'telegram:-100777',
      chat: { id: -100777, type: 'supergroup', title: 'Team' },
      message: {
        message_id: 202,
        message_thread_id: 101,
        reply_to_message: { message_id: 101, text: 'root' },
      },
    });
    expect(replyCtx.message.threadId).toBeUndefined();

    const topicCtx = buildTelegramChannelTurnContext({
      sourceJid: 'telegram:-100777#thread:55',
      chat: { id: -100777, type: 'supergroup', title: 'Team', is_forum: true },
      message: {
        message_id: 203,
        message_thread_id: 55,
        is_topic_message: true,
        reply_to_message: { message_id: 55, text: 'topic root' },
      },
    });
    expect(topicCtx.message.threadId).toBe('55');
  });
});
