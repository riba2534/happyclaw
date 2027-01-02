/**
 * Unified IM Channel Interface
 *
 * Defines a standard interface for all IM integrations (Feishu, Telegram, etc.)
 * and provides adapter factories that wrap existing connection implementations.
 */
import type {
  ConnectOptions as FeishuConnectOptions,
  FeishuConnection,
  FeishuConnectionConfig,
} from './feishu.js';
import type {
  ChannelCommandMention,
  GroupOwnerView,
} from './im-group-audience.js';
import type { FeishuConversationPlan } from './feishu-conversation-policy.js';
import type { FeishuTransportIssue } from './feishu-connection-conflict.js';
import type {
  TelegramConnection,
  TelegramConnectionConfig,
} from './telegram.js';
import type { QQConnection, QQConnectionConfig } from './qq.js';
import type {
  WeChatConnection,
  WeChatConnectionConfig,
  WeChatConnectionState,
} from './wechat.js';
import type {
  WeComConnection,
  WeComConnectionConfig,
  WeComConnectionState,
} from './wecom.js';
import type {
  DingTalkConnection,
  DingTalkConnectionConfig,
} from './dingtalk.js';
import type {
  DiscordConnection,
  DiscordConnectionConfig,
  DiscordHistoryMessage,
  DiscordHistoryOpts,
  DiscordChannelInfo,
  DiscordGuildInfo,
} from './discord.js';
import type {
  WhatsAppConnection,
  WhatsAppConnectionConfig,
  WhatsAppConnectionState,
} from './whatsapp.js';
import { logger } from './logger.js';
import type {
  ChannelMessageMeta,
  ChannelTurnContext,
  FollowUpActionResult,
  FollowUpDisposition,
  FollowUpMode,
} from './types.js';
import type {
  FeishuCapabilityRequest,
  FeishuCapabilityResult,
} from './feishu-capability.js';
import type {
  InterruptedStreamingCardInput,
  StreamingCardLifecycle,
  StreamingCardOptions,
  StreamingCardController,
} from './feishu-streaming-card.js';
import type { DingTalkStreamingCardController } from './dingtalk-streaming-card.js';
import type { DiscordStreamingEditController } from './discord-streaming-edit.js';
import type { QQStreamingController } from './qq-streaming-card.js';
import type { WeComStreamingController } from './wecom-streaming.js';
import type { TelegramStreamingController } from './telegram-streaming.js';
import { CHANNEL_PREFIXES } from './channel-prefixes.js';
import { loadChannelImplementation } from './channel-registry.js';
import type {
  OnChannelFollowUpsChanged,
  OnChannelMessagePersisted,
} from './channel-contracts.js';
import {
  deliverTextAndLocalImages,
  prepareLocalImages,
} from './im-local-attachments.js';
import { preAcceptImDeliveryError } from './im-send-retry-policy.js';
import { prepareWeChatTextChunks } from './wechat-outbound.js';

/** Union type for any streaming card controller (Feishu, DingTalk, Discord, QQ, or WeCom) */
/** Presentation choices for one streaming reply. */
export interface StreamingSessionOptions {
  /** Fixed card title (an automation run shows the automation's name). */
  title?: string;
}

export type StreamingSession =
  | StreamingCardController
  | DingTalkStreamingCardController
  | DiscordStreamingEditController
  | QQStreamingController
  | WeComStreamingController
  | TelegramStreamingController;

/**
 * Whether a streaming session has settled into a terminal presentation state
 * and may be rotated out. The Feishu controller reports `isActive() === false`
 * while still `'idle'` (lazily-created card waiting for its first stream
 * event); rotating it out at that point orphans the durable card reservation
 * and the provider card never publishes. Controllers without a `currentState`
 * accessor treat `'idle'` as active inside `isActive()` already.
 */
export function isStreamingSessionSettled(session: StreamingSession): boolean {
  if (session.isActive()) return false;
  return (session as { currentState?: string }).currentState !== 'idle';
}

/**
 * Append the current main-answer projection while the provider session can
 * still accept output. Feishu is intentionally inactive while `idle`, so an
 * `isActive()` guard alone would drop a text-only turn's first visible delta
 * before `append()` can lazily create the provider card.
 */
export function appendStreamingSessionAnswer(
  session: StreamingSession,
  text: string,
): boolean {
  if (isStreamingSessionSettled(session)) return false;
  session.append(text);
  return true;
}

/**
 * Close the live presentation of a turn that ends without an answer. The
 * streamed draft is dropped, so no controller sends it as the answer; a
 * message already in the chat settles into its provider's empty final, and
 * nothing new is sent. A streamed QQ message can only be extended: its draft
 * stays as it is.
 */
export async function closeStreamingSessionWithoutAnswer(
  session: StreamingSession,
  provider: string | null,
): Promise<void> {
  try {
    // A Feishu card still `idle` is inactive: append() would create it.
    if (session.isActive()) {
      if (provider !== 'qq') session.append('');
      await session.complete('');
    }
  } finally {
    session.dispose();
  }
}

// ─── Unified Interface ──────────────────────────────────────────

/** Feishu account credentials and the brand (Feishu or Lark) they belong to. */
export type FeishuChannelConfig = FeishuConnectionConfig;

export interface IMChannelConnectOpts {
  isChatBound?: (jid: string) => boolean;
  onReady: () => void;
  onNewChat: (chatJid: string, chatName: string) => void;
  onMessage?: (chatJid: string, text: string, senderName: string) => void;
  /** Project a channel message after its durable insert has committed. */
  onMessagePersisted?: OnChannelMessagePersisted;
  /** Notify host projections after the durable follow-up queue changes. */
  onFollowUpsChanged?: OnChannelFollowUpsChanged;
  ignoreMessagesBefore?: number;
  isChatAuthorized?: (jid: string) => boolean;
  onPairAttempt?: (
    jid: string,
    chatName: string,
    code: string,
  ) => Promise<boolean>;
  onNativeContextDetected?: (
    chatJid: string,
    contextType: 'thread',
  ) => boolean | void | Promise<boolean | void>;
  /** Slash command callback (e.g. /clear). Returns reply text or null.
   *  senderImId is the channel-specific user ID (e.g. Discord user.id, Telegram from.id);
   *  channels that don't have a stable per-user ID may pass undefined. */
  onCommand?: (
    chatJid: string,
    command: string,
    senderImId?: string,
    /** Structured provider mentions, e.g. for /allow @user. */
    mentions?: ChannelCommandMention[],
    /** Routed native metadata (topic/thread) of the command message. */
    messageMeta?: ChannelMessageMeta,
  ) => Promise<string | null>;
  /** 根据 jid 解析群组 folder，用于下载文件/图片到工作区 */
  resolveGroupFolder?: (jid: string) => string | undefined;
  /** 将 IM chatJid 解析为它绑定的会话 JID（`<工作区JID>#agent:<id>`） */
  resolveEffectiveChatJid?: (
    chatJid: string,
    messageMeta?: ChannelMessageMeta,
  ) => {
    effectiveJid: string;
    agentId: string | null;
    sourceJid?: string;
  } | null;
  /**
   * The bound target a chat (or native topic) already has, or null. Never
   * creates a topic Session or upgrades a mount, so a runtime control
   * (/break, /steer) aimed at an unseen topic leaves nothing behind.
   */
  lookupEffectiveChatJid?: IMChannelConnectOpts['resolveEffectiveChatJid'];
  /** 当 IM 消息被路由到 conversation agent 后调用，触发 agent 处理 */
  onAgentMessage?: (baseChatJid: string, agentId: string) => void;
  onFollowUpMessage?: (input: {
    targetJid: string;
    sourceJid: string;
    messageId: string;
    senderImId: string;
    requestedMode?: FollowUpMode;
    coalesceBundleId?: string;
  }) => FollowUpDisposition;
  onSessionBreak?: (input: {
    sourceJid: string;
    targetJid?: string;
    senderImId: string;
    /** Native chat type of the command message, when known. */
    chatType?: 'p2p' | 'group';
  }) => Promise<string>;
  onSessionClear?: (input: {
    sourceJid: string;
    targetJid?: string;
    senderImId: string;
    /** Native chat type of the command message, when known. */
    chatType?: 'p2p' | 'group';
  }) => Promise<string>;
  onSessionFresh?: (input: {
    sourceJid: string;
    targetJid?: string;
    senderImId: string;
    notes: string;
    /** Native chat type of the command message, when known. */
    chatType?: 'p2p' | 'group';
  }) => Promise<string>;
  /** Bot 被添加到群聊时调用 */
  onBotAddedToGroup?: (chatJid: string, chatName: string) => void;
  /** Bot 被移出群聊或群被解散时调用 */
  onBotRemovedFromGroup?: (chatJid: string) => void;
  /** 群聊消息过滤：bot 未被 @mention 时调用，返回 true 则处理，false 则丢弃 */
  shouldProcessGroupMessage?: (chatJid: string, senderImId?: string) => boolean;
  /** Feishu-only durable activation/session plan for the current message. */
  resolveFeishuConversationPlan?: (
    chatJid: string,
    messageMeta: ChannelMessageMeta,
  ) => FeishuConversationPlan;
  /** owner_mentioned 模式下检查发送者是否为 owner */
  isGroupOwnerMessage?: (chatJid: string, senderImId?: string) => boolean;
  /** 发言者白名单：返回 false 则丢弃（命令处理后、mention 门控前调用） */
  isSenderAllowedInGroup?: (chatJid: string, senderImId?: string) => boolean;
  /** Resolve registered group for a jid */
  resolveRegisteredGroup?: (
    jid: string,
  ) => ({ activation_mode?: string } & GroupOwnerView) | undefined;
  onFeishuCardUpdate?: FeishuConnectOptions['onFeishuCardUpdate'];
  /** 飞书流式卡片按钮中断回调 */
  onCardInterrupt?: (
    chatJid: string,
    operatorImId: string,
  ) => FollowUpActionResult;
  /** P2P（私聊）消息到达时调用，用于自动检测 owner open_id（仅飞书） */
  onP2pSender?: (senderOpenId: string) => void;
  /** Canonicalize an inbound provider JID; null rejects it before admission. */
  normalizeIncomingJid?: (jid: string) => string | null;
  /** Persist the provider event but postpone policy/routing execution. */
  shouldDeferInbound?: () => boolean;
  /**
   * Subscribe to the inbound gate opening again (startup recovery done or a
   * shutdown pause lifted). Returns an unsubscribe function.
   */
  onInboundGateOpen?: (listener: () => void) => () => void;
  /** A provider message in a bound chat was recalled by a user or admin. */
  onMessageRecalled?: (
    chatJid: string,
    messageId: string,
  ) => void | Promise<void>;
  /** WeChat iLink authorization/transport lifecycle. */
  onWeChatConnectionStateChange?: (state: WeChatConnectionState) => void;
  /** WeCom WebSocket authentication/transport lifecycle. */
  onWeComConnectionStateChange?: (state: WeComConnectionState) => void;
  /** Feishu: read the account owner lazily, so a first-DM claim needs no reconnect. */
  getOwnerOpenId?: () => string | undefined;
  /** Feishu: the App's long connection is taken elsewhere, or `null`: recovered. */
  onTransportIssue?: (issue: FeishuTransportIssue | null) => void;
}

/**
 * A reachability probe of one chat: `gone` only when the platform answered
 * that the bot can no longer see it; `unknown` when the probe proved nothing
 * (connection down, timeout, rate limit, missing permission).
 */
export type ChatReachability = 'reachable' | 'gone' | 'unknown';

export interface IMChannel {
  readonly channelType: string;
  connect(opts: IMChannelConnectOpts): Promise<boolean>;
  disconnect(): Promise<void>;
  /** Provider-level authorization revoke (supported by QR/session channels). */
  logout?(): Promise<void>;
  sendMessage(
    chatId: string,
    text: string,
    localImagePaths?: string[],
    options?: ChannelMessageDeliveryOptions,
  ): Promise<void>;
  /** Send file to chat (if supported) */
  sendFile?(
    chatId: string,
    filePath: string,
    fileName: string,
    options?: ChannelMessageDeliveryOptions,
  ): Promise<void>;
  sendImage?(
    chatId: string,
    imageBuffer: Buffer,
    mimeType: string,
    caption?: string,
    fileName?: string,
    options?: ChannelMessageDeliveryOptions,
  ): Promise<void>;
  setTyping(chatId: string, isTyping: boolean, leaseId?: string): Promise<void>;
  /** Add an ack reaction for the one exact input that owns an active batch. */
  beginAckReaction?(chatId: string, inputMessageId: string): Promise<void>;
  /** Clear the ack reaction owned by one exact inbound input. */
  clearAckReaction?(chatId: string, inputMessageId: string): Promise<void>;
  isConnected(): boolean;
  syncGroups?(): Promise<void>;
  /** Create a streaming card session for real-time card updates (Feishu or DingTalk) */
  createStreamingSession?(
    chatId: string,
    onCardCreated?: (messageId: string) => void,
    lifecycle?: StreamingCardLifecycle,
    inputMessageId?: string,
    options?: StreamingSessionOptions,
  ): Promise<StreamingSession | undefined>;
  /** Reconcile a non-terminal card through this exact connected Bot. */
  reconcileStreamingCard?(
    input: InterruptedStreamingCardInput,
  ): Promise<{ version: number; method: 'cardkit' | 'message_patch' }>;
  getChatInfo?(chatId: string): Promise<{
    avatar?: string;
    name?: string;
    user_count?: string;
    chat_type?: string;
    chat_mode?: string;
    group_message_type?: string;
  } | null>;
  probeChat?(chatId: string): Promise<ChatReachability>;
  /** Execute a credential-free operation through this exact Feishu Bot. */
  executeFeishuCapability?(
    context: ChannelTurnContext,
    request: FeishuCapabilityRequest,
  ): Promise<FeishuCapabilityResult>;
}

export interface ChannelMessageDeliveryOptions {
  /** `native` avoids bot/card presentation for Proactive-mode workspace Agents. */
  presentation?: 'default' | 'native';
  /** Actual ChannelOutboxItem.id, or a call-scoped UUID outside the outbox. */
  deliveryId?: string;
  /** Physical chunk ordinal used to derive a stable provider idempotency key. */
  chunkIndex?: number;
  /** Enforce the one-outbox-row/one-provider-request invariant. */
  physicalOutput?: boolean;
  /**
   * Provider message id of the input this output answers. Feishu private
   * chats reply to it instead of guessing the chat's latest inbound message.
   */
  inputMessageId?: string;
}

/**
 * Determine the channel type from a JID string.
 * Returns the matching channelType key or null if no prefix matches.
 */
export function getChannelType(jid: string): string | null {
  for (const [type, prefix] of Object.entries(CHANNEL_PREFIXES)) {
    if (jid.startsWith(prefix)) return type;
  }
  return null;
}

/**
 * Strip the channel prefix from a JID, returning the raw chat ID.
 */
export function extractChatId(jid: string): string {
  for (const prefix of Object.values(CHANNEL_PREFIXES)) {
    if (jid.startsWith(prefix)) return jid.slice(prefix.length);
  }
  return jid;
}

// ─── Feishu Adapter ─────────────────────────────────────────────

export function createFeishuChannel(config: FeishuChannelConfig): IMChannel {
  let inner: FeishuConnection | null = null;

  const channel: IMChannel = {
    channelType: 'feishu',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createFeishuConnection } =
        await loadChannelImplementation('feishu');
      inner = createFeishuConnection(config);
      const connectOptions: FeishuConnectOptions = {
        isChatBound: opts.isChatBound,
        onReady: opts.onReady,
        onNewChat: opts.onNewChat,
        ignoreMessagesBefore: opts.ignoreMessagesBefore,
        onCommand: opts.onCommand,
        resolveGroupFolder: opts.resolveGroupFolder,
        resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
        onAgentMessage: opts.onAgentMessage,
        onMessagePersisted: opts.onMessagePersisted,
        onFollowUpsChanged: opts.onFollowUpsChanged,
        onFollowUpMessage: opts.onFollowUpMessage,
        onSessionBreak: opts.onSessionBreak,
        onSessionClear: opts.onSessionClear,
        onSessionFresh: opts.onSessionFresh,
        onBotAddedToGroup: opts.onBotAddedToGroup,
        onBotRemovedFromGroup: opts.onBotRemovedFromGroup,
        shouldProcessGroupMessage: opts.shouldProcessGroupMessage,
        resolveFeishuConversationPlan: opts.resolveFeishuConversationPlan,
        isGroupOwnerMessage: opts.isGroupOwnerMessage,
        isSenderAllowedInGroup: opts.isSenderAllowedInGroup,
        onFeishuCardUpdate: opts.onFeishuCardUpdate,
        onCardInterrupt: opts.onCardInterrupt,
        onP2pSender: opts.onP2pSender,
        normalizeIncomingJid: opts.normalizeIncomingJid,
        shouldDeferInbound: opts.shouldDeferInbound,
        onInboundGateOpen: opts.onInboundGateOpen,
        onMessageRecalled: opts.onMessageRecalled,
        getOwnerOpenId: opts.getOwnerOpenId,
        onTransportIssue: opts.onTransportIssue,
      };
      return inner.connect(connectOptions);
    },

    async disconnect(): Promise<void> {
      if (inner) {
        await inner.stop();
        inner = null;
      }
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `Feishu channel is not connected; message to ${chatId} was not sent`,
        );
      }
      await inner.sendMessage(chatId, text, localImagePaths, options);
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `Feishu channel is not connected; image to ${chatId} was not sent`,
        );
      }
      // Delivery options carry the outbox identity that becomes Feishu's
      // idempotency uuid; dropping them would make a replay send twice.
      await inner.sendImage(
        chatId,
        imageBuffer,
        mimeType,
        caption,
        fileName,
        options,
      );
    },

    async setTyping(_chatId: string, _isTyping: boolean): Promise<void> {
      // Feishu uses the active batch's exact-input OnIt reaction instead.
    },

    async beginAckReaction(
      chatId: string,
      inputMessageId: string,
    ): Promise<void> {
      if (!inner) return;
      await inner.beginAckReaction(chatId, inputMessageId);
    },

    async clearAckReaction(
      chatId: string,
      inputMessageId: string,
    ): Promise<void> {
      if (!inner) return;
      await inner.clearAckReaction(chatId, inputMessageId);
    },

    isConnected(): boolean {
      return inner?.isConnected() ?? false;
    },

    async syncGroups(): Promise<void> {
      if (!inner) return;
      await inner.syncGroups();
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `Feishu channel is not connected; file to ${chatId} was not sent`,
        );
      }
      await inner.sendFile(chatId, filePath, fileName, options);
    },

    async getChatInfo(chatId: string) {
      if (!inner) return null;
      return inner.getChatInfo(chatId);
    },

    async probeChat(chatId: string) {
      if (!inner) return 'unknown';
      return inner.probeChat(chatId);
    },

    async executeFeishuCapability(context, request) {
      if (!inner) throw new Error('Feishu channel is not connected');
      return inner.executeCapability(context, request);
    },

    async createStreamingSession(
      chatId: string,
      onCardCreated?: (messageId: string) => void,
      lifecycle?: StreamingCardLifecycle,
      inputMessageId?: string,
      options?: StreamingSessionOptions,
    ): Promise<StreamingSession | undefined> {
      if (!inner) return undefined;
      const larkClient = inner.getLarkClient();
      if (!larkClient) return undefined;
      const { parseFeishuRouteTarget } =
        await loadChannelImplementation('feishu');
      const { StreamingCardController } =
        await import('./feishu-streaming-card.js');
      const target = parseFeishuRouteTarget(chatId);
      const opts: StreamingCardOptions = {
        client: larkClient,
        chatId: target.chatId,
        // Anchor on THIS turn's input, not on whatever message the private
        // chat received last (a queued follow-up would otherwise be quoted).
        replyToMsgId: inner.getLastMessageId(chatId, inputMessageId),
        replyInThread: target.replyInThread,
        onCardCreated,
        lifecycle,
        title: options?.title,
        // 降级可观测性：卡片连续更新失败进入 error 态时记一条 warn。
        // 终态收口与是否允许静态消息兜底由 controller/index.ts 的严格
        // delivery phase 负责；这里仅补可观测日志。
        onFallback: () =>
          logger.warn(
            { chatId: target.chatId },
            'Feishu streaming card degraded to static fallback',
          ),
      };
      return new StreamingCardController(opts);
    },

    async reconcileStreamingCard(input) {
      if (!inner) throw new Error('Feishu channel is not connected');
      const larkClient = inner.getLarkClient();
      if (!larkClient) throw new Error('Feishu Bot client is not ready');
      const { reconcileInterruptedStreamingCard } =
        await import('./feishu-streaming-card.js');
      return reconcileInterruptedStreamingCard(larkClient, input);
    },
  };

  return channel;
}

// ─── Telegram Adapter ───────────────────────────────────────────

/**
 * Upper bound on how long one typing lease may stay held.
 *
 * A typing pulse stops only once its last lease is released, so any path that
 * loses a lease — a runner crash, an exception between acquiring it and the
 * turn terminal — pins the indicator, and with it the provider polling
 * interval, for the process lifetime. Nothing else bounds that.
 *
 * Deliberately far longer than any healthy turn: this must never cut a slow
 * run short, only reclaim a lease whose owner is gone.
 */
const TYPING_LEASE_MAX_MS = 60 * 60 * 1000;

class TypingLeaseExpiry {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly onExpire: (chatId: string, leaseId: string) => void,
  ) {}

  private key(chatId: string, leaseId: string): string {
    return `${chatId}\u0000${leaseId}`;
  }

  arm(chatId: string, leaseId: string): void {
    const key = this.key(chatId, leaseId);
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.onExpire(chatId, leaseId);
    }, TYPING_LEASE_MAX_MS);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  disarm(chatId: string, leaseId: string): void {
    const key = this.key(chatId, leaseId);
    const timer = this.timers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(key);
  }

  disarmChat(chatId: string): void {
    const prefix = `${chatId}\u0000`;
    for (const [key, timer] of [...this.timers]) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      this.timers.delete(key);
    }
  }

  disarmAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

export function createTelegramChannel(
  config: TelegramConnectionConfig,
  opts?: { streamingMode?: 'edit' | 'off' },
): IMChannel {
  const streamingEnabled = opts?.streamingMode !== 'off';
  let inner: TelegramConnection | null = null;
  // A chat may have overlapping warm inputs. Each input owns a lease; the
  // provider pulse stops only after the final lease is released.
  const typingLeases = new Map<string, Set<string>>();
  const typingTimers = new Map<string, NodeJS.Timeout>();
  const typingExpiry = new TypingLeaseExpiry((chatId, leaseId) => {
    const leases = typingLeases.get(chatId);
    if (!leases?.delete(leaseId)) return;
    logger.warn(
      { chatId, leaseId },
      'Telegram typing lease expired; releasing abandoned indicator',
    );
    if (leases.size === 0) clearTyping(chatId);
  });

  function clearTyping(chatId: string): void {
    const timer = typingTimers.get(chatId);
    if (timer) clearInterval(timer);
    typingTimers.delete(chatId);
    typingLeases.delete(chatId);
    typingExpiry.disarmChat(chatId);
  }

  function clearAllTyping(): void {
    for (const chatId of typingTimers.keys()) clearTyping(chatId);
    typingExpiry.disarmAll();
  }

  const channel: IMChannel = {
    channelType: 'telegram',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createTelegramConnection } =
        await loadChannelImplementation('telegram');
      inner = createTelegramConnection(config);
      try {
        await inner.connect({
          onReady: opts.onReady,
          onNewChat: opts.onNewChat,
          isChatAuthorized: opts.isChatAuthorized ?? (() => true),
          onPairAttempt: opts.onPairAttempt,
          onNativeContextDetected: opts.onNativeContextDetected,
          onCommand: opts.onCommand,
          ignoreMessagesBefore: opts.ignoreMessagesBefore,
          resolveGroupFolder: opts.resolveGroupFolder,
          resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
          lookupEffectiveChatJid: opts.lookupEffectiveChatJid,
          onAgentMessage: opts.onAgentMessage,
          onMessagePersisted: opts.onMessagePersisted,
          onFollowUpMessage: opts.onFollowUpMessage,
          onFollowUpsChanged: opts.onFollowUpsChanged,
          onSessionBreak: opts.onSessionBreak,
          onBotAddedToGroup: opts.onBotAddedToGroup,
          onBotRemovedFromGroup: opts.onBotRemovedFromGroup,
          isSenderAllowedInGroup: opts.isSenderAllowedInGroup,
          resolveRegisteredGroup: opts.resolveRegisteredGroup,
          normalizeIncomingJid: opts.normalizeIncomingJid,
        });
        return inner.isConnected();
      } catch (err) {
        logger.error({ err }, 'Telegram channel connect failed');
        return false;
      }
    },

    async disconnect(): Promise<void> {
      clearAllTyping();
      if (inner) {
        await inner.disconnect();
        inner = null;
      }
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `Telegram channel is not connected; message to ${chatId} was not sent`,
        );
      }
      await inner.sendMessage(chatId, text, localImagePaths);
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `Telegram channel is not connected; image to ${chatId} was not sent`,
        );
      }
      await inner.sendImage(chatId, imageBuffer, mimeType, caption, fileName);
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `Telegram channel is not connected; file to ${chatId} was not sent`,
        );
      }
      await inner.sendFile(chatId, filePath, fileName);
    },

    async setTyping(
      chatId: string,
      isTyping: boolean,
      leaseId = '__legacy__',
    ): Promise<void> {
      if (!inner) return;
      let leases = typingLeases.get(chatId);
      if (!leases) {
        leases = new Set<string>();
        typingLeases.set(chatId, leases);
      }
      if (!isTyping) {
        leases.delete(leaseId);
        typingExpiry.disarm(chatId, leaseId);
        if (leases.size === 0) clearTyping(chatId);
        return;
      }
      if (leases.has(leaseId)) return;
      leases.add(leaseId);
      typingExpiry.arm(chatId, leaseId);
      if (typingTimers.has(chatId)) return;

      const sendAction = async (): Promise<void> => {
        if (!inner) return;
        await inner.sendChatAction(chatId, 'typing');
      };

      // Send immediately, then repeat every 4s to keep indicator alive
      void sendAction();
      typingTimers.set(
        chatId,
        setInterval(() => {
          void sendAction();
        }, 4000),
      );
    },

    async clearAckReaction(chatId, inputMessageId) {
      await inner?.clearAckReaction(chatId, inputMessageId);
    },

    async createStreamingSession(chatId, onCardCreated?) {
      if (!streamingEnabled) return undefined;
      return inner?.createStreamingSession(chatId, onCardCreated);
    },

    isConnected(): boolean {
      return inner?.isConnected() ?? false;
    },
  };

  return channel;
}

// ─── QQ Adapter ─────────────────────────────────────────────────

/**
 * Refresh cadence for the QQ typing indicator.
 *
 * Kept just under `TYPING_NOTIFY_SECONDS` in `qq.ts` (60s), which is how long
 * one notification stays visible, so the state does not flicker between
 * pulses. `qq.ts` is loaded lazily, so the value is mirrored rather than
 * imported; change both together.
 */
const QQ_TYPING_REFRESH_MS = 50_000;

export function createQQChannel(config: QQConnectionConfig): IMChannel {
  let inner: QQConnection | null = null;
  // A chat may have overlapping warm inputs. Each input owns a lease; the
  // provider pulse stops only after the final lease is released.
  const typingLeases = new Map<string, Set<string>>();
  const typingTimers = new Map<string, NodeJS.Timeout>();
  const typingExpiry = new TypingLeaseExpiry((chatId, leaseId) => {
    const leases = typingLeases.get(chatId);
    if (!leases?.delete(leaseId)) return;
    if (leases.size === 0) stopTyping(chatId);
  });

  function stopTyping(chatId: string): void {
    typingLeases.delete(chatId);
    typingExpiry.disarmChat(chatId);
    const timer = typingTimers.get(chatId);
    if (!timer) return;
    clearInterval(timer);
    typingTimers.delete(chatId);
  }

  const channel: IMChannel = {
    channelType: 'qq',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createQQConnection } = await loadChannelImplementation('qq');
      inner = createQQConnection(config);
      try {
        await inner.connect({
          onReady: opts.onReady,
          onNewChat: opts.onNewChat,
          isChatAuthorized: opts.isChatAuthorized ?? (() => true),
          onPairAttempt: opts.onPairAttempt,
          onCommand: opts.onCommand,
          ignoreMessagesBefore: opts.ignoreMessagesBefore,
          resolveGroupFolder: opts.resolveGroupFolder,
          resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
          onAgentMessage: opts.onAgentMessage,
          onMessagePersisted: opts.onMessagePersisted,
          onFollowUpMessage: opts.onFollowUpMessage,
          onFollowUpsChanged: opts.onFollowUpsChanged,
          onSessionBreak: opts.onSessionBreak,
          isSenderAllowedInGroup: opts.isSenderAllowedInGroup,
          resolveRegisteredGroup: opts.resolveRegisteredGroup,
          normalizeIncomingJid: opts.normalizeIncomingJid,
        });
        return inner.isConnected();
      } catch (err) {
        logger.error({ err }, 'QQ channel connect failed');
        return false;
      }
    },

    async disconnect(): Promise<void> {
      for (const chatId of [...typingTimers.keys()]) stopTyping(chatId);
      typingLeases.clear();
      typingExpiry.disarmAll();
      if (inner) {
        await inner.disconnect();
        inner = null;
      }
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `QQ channel is not connected; message to ${chatId} was not sent`,
        );
      }
      await inner.sendMessage(chatId, text, localImagePaths);
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `QQ channel is not connected; image to ${chatId} was not sent`,
        );
      }
      await inner.sendImage(chatId, imageBuffer, mimeType, caption, fileName);
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `QQ channel is not connected; file to ${chatId} was not sent`,
        );
      }
      await inner.sendFile(chatId, filePath, fileName);
    },

    async setTyping(
      chatId: string,
      isTyping: boolean,
      leaseId = '__legacy__',
    ): Promise<void> {
      if (!inner) return;
      // The platform exposes the indicator for direct chats only.
      if (!chatId.startsWith('c2c:')) return;
      const openid = chatId.slice(4);

      if (!isTyping) {
        const leases = typingLeases.get(chatId);
        leases?.delete(leaseId);
        typingExpiry.disarm(chatId, leaseId);
        if (leases && leases.size > 0) return;
        stopTyping(chatId);
        return;
      }

      let leases = typingLeases.get(chatId);
      if (!leases) {
        leases = new Set<string>();
        typingLeases.set(chatId, leases);
      }
      if (leases.has(leaseId)) return;
      leases.add(leaseId);
      typingExpiry.arm(chatId, leaseId);
      if (typingTimers.has(chatId)) return;

      const pulse = async (): Promise<void> => {
        if (!inner) return;
        try {
          // A skipped pulse (budget guard) is not an error: the indicator
          // simply lapses while the turn keeps running.
          await inner.sendTypingIndicator(openid);
        } catch (err) {
          logger.debug({ err, chatId }, 'QQ typing indicator failed');
        }
      };

      void pulse();
      // Refresh slightly before the platform drops the state, so the
      // indicator does not flicker between pulses.
      const timer = setInterval(() => void pulse(), QQ_TYPING_REFRESH_MS);
      timer.unref?.();
      typingTimers.set(chatId, timer);
    },

    isConnected(): boolean {
      return inner?.isConnected() ?? false;
    },

    async createStreamingSession(
      chatId: string,
      _onCardCreated?: (messageId: string) => void,
    ): Promise<StreamingSession | undefined> {
      if (!inner) return undefined;
      // Stream messages only work for C2C (private chat)
      if (chatId.startsWith('group:')) return undefined;

      const { QQStreamingController } = await import('./qq-streaming-card.js');
      const openid = chatId.startsWith('c2c:') ? chatId.slice(4) : chatId;
      const chatKey = `c2c:${openid}`;
      const passiveClaim = inner.claimPassiveReply(chatKey);
      const conn = inner;

      if (!passiveClaim) {
        // QQ stream_messages endpoint rejects requests without a passive
        // msg_id reference. Without it there's no point starting a session.
        logger.debug(
          { openid },
          'QQ streaming session skipped: no incoming msg_id yet',
        );
        return undefined;
      }

      return new QQStreamingController({
        openid,
        msgSeq: passiveClaim.msgSeq,
        sendStreamChunk: (oid, params) => conn.sendStreamMessage(oid, params),
        fallbackSend: (text) => conn.sendMessage(chatKey, text),
        passiveMsgId: passiveClaim.msgId,
        onDefinitiveRejection: (error) =>
          conn.rejectPassiveReply(chatKey, passiveClaim.msgId, error),
      });
    },
  };

  return channel;
}

// ─── WeChat Adapter ─────────────────────────────────────────────

export function createWeChatChannel(
  config: WeChatConnectionConfig,
  onUpdatesBuf?: (cursor: string) => void | Promise<void>,
): IMChannel {
  let inner: WeChatConnection | null = null;
  const typingLeases = new Map<string, Set<string>>();
  const typingExpiry = new TypingLeaseExpiry((chatId, leaseId) => {
    const leases = typingLeases.get(chatId);
    if (!leases?.delete(leaseId)) return;
    logger.warn(
      { chatId, leaseId },
      'WeChat typing lease expired; releasing abandoned indicator',
    );
    if (leases.size > 0) return;
    typingLeases.delete(chatId);
    void inner?.sendTyping(chatId, false).catch(() => undefined);
  });

  const channel: IMChannel = {
    channelType: 'wechat',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createWeChatConnection } =
        await loadChannelImplementation('wechat');
      inner ??= createWeChatConnection(config);
      try {
        await inner.connect({
          onReady: opts.onReady,
          onNewChat: opts.onNewChat,
          onCommand: opts.onCommand,
          ignoreMessagesBefore: opts.ignoreMessagesBefore,
          resolveGroupFolder: opts.resolveGroupFolder,
          resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
          onAgentMessage: opts.onAgentMessage,
          onMessagePersisted: opts.onMessagePersisted,
          onFollowUpMessage: opts.onFollowUpMessage,
          onFollowUpsChanged: opts.onFollowUpsChanged,
          onSessionBreak: opts.onSessionBreak,
          normalizeIncomingJid: opts.normalizeIncomingJid,
          isChatAuthorized: opts.isChatAuthorized,
          onPairAttempt: opts.onPairAttempt,
          onConnectionStateChange: opts.onWeChatConnectionStateChange,
          onUpdatesBuf,
          shouldDeferInbound: opts.shouldDeferInbound,
        });
        // A healthy getUpdates response may take one long-poll interval. The
        // manager must retain the running connector while transport health is
        // reported asynchronously through onConnectionStateChange.
        return inner.isRunning();
      } catch (err) {
        logger.error({ err }, 'WeChat channel connect failed');
        return false;
      }
    },

    async disconnect(): Promise<void> {
      typingLeases.clear();
      typingExpiry.disarmAll();
      if (inner) {
        const cursor = inner.getUpdatesBuf();
        await inner.disconnect();
        inner = null;
        await onUpdatesBuf?.(cursor);
      }
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `WeChat channel is not connected; message to ${chatId} was not sent`,
        );
      }
      const firstImageChunk =
        (options?.chunkIndex ?? 0) +
        (text.length > 0 ? prepareWeChatTextChunks(text).length : 0);
      const images = prepareLocalImages(localImagePaths ?? []);
      await deliverTextAndLocalImages({
        text,
        images,
        sendText: () =>
          inner!.sendMessage(chatId, text, [], {
            deliveryId: options?.deliveryId,
            chunkIndex: options?.chunkIndex,
            physicalOutput: options?.physicalOutput,
          }),
        sendImage: (image, index) =>
          inner!.sendImage(
            chatId,
            image.buffer,
            image.mimeType,
            undefined,
            image.fileName,
            {
              deliveryId: options?.deliveryId,
              chunkIndex: firstImageChunk + index,
              physicalOutput: options?.physicalOutput,
            },
          ),
      });
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `WeChat channel is not connected; image to ${chatId} was not sent`,
        );
      }
      await inner.sendImage(
        chatId,
        imageBuffer,
        mimeType,
        caption,
        fileName,
        options,
      );
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `WeChat channel is not connected; file to ${chatId} was not sent`,
        );
      }
      await inner.sendFile(chatId, filePath, fileName, options);
    },

    async setTyping(
      chatId: string,
      isTyping: boolean,
      leaseId = '__legacy__',
    ): Promise<void> {
      if (!inner) return;
      let leases = typingLeases.get(chatId);
      if (!leases) {
        leases = new Set<string>();
        typingLeases.set(chatId, leases);
      }
      if (isTyping) {
        const wasIdle = leases.size === 0;
        leases.add(leaseId);
        typingExpiry.arm(chatId, leaseId);
        if (wasIdle) await inner.sendTyping(chatId, true);
        return;
      }
      leases.delete(leaseId);
      typingExpiry.disarm(chatId, leaseId);
      if (leases.size > 0) return;
      typingLeases.delete(chatId);
      typingExpiry.disarmChat(chatId);
      await inner.sendTyping(chatId, false);
    },

    isConnected(): boolean {
      return inner?.isConnected() ?? false;
    },
  };

  return channel;
}

// ─── WeCom (企业微信智能机器人) Adapter ──────────────────────────

export function createWeComChannel(config: WeComConnectionConfig): IMChannel {
  let inner: WeComConnection | null = null;

  const channel: IMChannel = {
    channelType: 'wecom',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createWeComConnection } =
        await loadChannelImplementation('wecom');
      inner ??= createWeComConnection(config);
      try {
        await inner.connect({
          onReady: opts.onReady,
          onNewChat: opts.onNewChat,
          ignoreMessagesBefore: opts.ignoreMessagesBefore,
          isChatAuthorized: opts.isChatAuthorized,
          onPairAttempt: opts.onPairAttempt,
          onConnectionStateChange: opts.onWeComConnectionStateChange,
          onCommand: opts.onCommand,
          resolveGroupFolder: opts.resolveGroupFolder,
          resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
          onAgentMessage: opts.onAgentMessage,
          onMessagePersisted: opts.onMessagePersisted,
          onFollowUpMessage: opts.onFollowUpMessage,
          onFollowUpsChanged: opts.onFollowUpsChanged,
          onSessionBreak: opts.onSessionBreak,
          normalizeIncomingJid: opts.normalizeIncomingJid,
          shouldProcessGroupMessage: opts.shouldProcessGroupMessage,
          isGroupOwnerMessage: opts.isGroupOwnerMessage,
          isSenderAllowedInGroup: opts.isSenderAllowedInGroup,
          resolveRegisteredGroup: opts.resolveRegisteredGroup,
        });
        return true;
      } catch (err) {
        logger.error({ err }, 'WeCom channel connect failed');
        return false;
      }
    },

    async disconnect(): Promise<void> {
      if (inner) {
        await inner.disconnect();
        inner = null;
      }
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error('WeCom channel is not connected');
      }
      if (
        options?.physicalOutput &&
        (localImagePaths?.length || Buffer.byteLength(text, 'utf8') > 20_480)
      ) {
        throw preAcceptImDeliveryError(
          'Durable WeCom text row must map to exactly one provider output',
        );
      }
      const images = prepareLocalImages(localImagePaths ?? []);
      await deliverTextAndLocalImages({
        text,
        images,
        sendText: () => inner!.sendMessage(chatId, text, []),
        sendImage: (image) =>
          inner!.sendImage(
            chatId,
            image.buffer,
            image.mimeType,
            undefined,
            image.fileName,
          ),
      });
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) throw new Error('WeCom channel is not connected');
      if (options?.physicalOutput && caption) {
        throw preAcceptImDeliveryError(
          'Durable WeCom image row cannot include a separate caption output',
        );
      }
      await inner.sendImage(chatId, imageBuffer, mimeType, caption, fileName);
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      if (!inner) throw new Error('WeCom channel is not connected');
      await inner.sendFile(chatId, filePath, fileName);
    },

    // 企微智能机器人无「正在输入」态，setTyping 为 no-op。
    async setTyping(): Promise<void> {
      return;
    },

    isConnected(): boolean {
      return inner?.isConnected() ?? false;
    },

    async createStreamingSession(
      chatId: string,
      _onCardCreated?: (messageId: string) => void,
      _lifecycle?: StreamingCardLifecycle,
      inputMessageId?: string,
    ): Promise<StreamingSession | undefined> {
      if (!inner) throw new Error('WeCom channel is not connected');
      return inner.createStreamingSession(chatId, inputMessageId);
    },
  };

  return channel;
}

// ─── DingTalk Adapter ────────────────────────────────────────────

export function createDingTalkChannel(
  config: DingTalkConnectionConfig,
): IMChannel {
  let inner: DingTalkConnection | null = null;

  const channel: IMChannel = {
    channelType: 'dingtalk',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createDingTalkConnection } =
        await loadChannelImplementation('dingtalk');
      inner = createDingTalkConnection(config);
      try {
        await inner.connect({
          onReady: opts.onReady,
          onNewChat: opts.onNewChat,
          isChatAuthorized: opts.isChatAuthorized ?? (() => true),
          onPairAttempt: opts.onPairAttempt,
          onCommand: opts.onCommand,
          ignoreMessagesBefore: opts.ignoreMessagesBefore,
          resolveGroupFolder: opts.resolveGroupFolder,
          resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
          onAgentMessage: opts.onAgentMessage,
          onMessagePersisted: opts.onMessagePersisted,
          onFollowUpMessage: opts.onFollowUpMessage,
          onFollowUpsChanged: opts.onFollowUpsChanged,
          onSessionBreak: opts.onSessionBreak,
          onBotAddedToGroup: opts.onBotAddedToGroup,
          onBotRemovedFromGroup: opts.onBotRemovedFromGroup,
          shouldProcessGroupMessage: opts.shouldProcessGroupMessage,
          isGroupOwnerMessage: opts.isGroupOwnerMessage,
          isSenderAllowedInGroup: opts.isSenderAllowedInGroup,
          resolveRegisteredGroup: opts.resolveRegisteredGroup,
          normalizeIncomingJid: opts.normalizeIncomingJid,
        });
        return inner.isConnected();
      } catch (err) {
        logger.error({ err }, 'DingTalk channel connect failed');
        return false;
      }
    },

    async disconnect(): Promise<void> {
      if (inner) {
        await inner.disconnect();
        inner = null;
      }
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `DingTalk channel is not connected; message to ${chatId} was not sent`,
        );
      }
      if (
        options?.physicalOutput &&
        (localImagePaths?.length || text.length > 4_000)
      ) {
        throw preAcceptImDeliveryError(
          'Durable DingTalk text row must map to exactly one provider output',
        );
      }
      const images = prepareLocalImages(localImagePaths ?? []);
      await deliverTextAndLocalImages({
        text,
        images,
        sendText: () => inner!.sendMessage(chatId, text, []),
        sendImage: (image) =>
          inner!.sendImage(
            chatId,
            image.buffer,
            image.mimeType,
            undefined,
            image.fileName,
          ),
      });
    },

    async setTyping(_chatId: string, _isTyping: boolean): Promise<void> {
      // DingTalk Stream SDK does not support typing indicators
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
      options?: ChannelMessageDeliveryOptions,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `DingTalk channel is not connected; image to ${chatId} was not sent`,
        );
      }
      if (options?.physicalOutput && caption) {
        throw preAcceptImDeliveryError(
          'Durable DingTalk image row cannot include a separate caption output',
        );
      }
      await inner.sendImage(chatId, imageBuffer, mimeType, caption, fileName);
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      if (!inner) {
        throw new Error(
          `DingTalk channel is not connected; file to ${chatId} was not sent`,
        );
      }
      await inner.sendFile(chatId, filePath, fileName);
    },

    async clearAckReaction(
      chatId: string,
      inputMessageId: string,
    ): Promise<void> {
      if (!inner) return;
      await inner.clearAckReaction(chatId, inputMessageId);
    },

    isConnected(): boolean {
      return inner?.isConnected() ?? false;
    },

    async createStreamingSession(
      chatId: string,
      onCardCreated?: (messageId: string) => void,
    ): Promise<StreamingSession | undefined> {
      if (!inner?.createStreamingSession) return undefined;
      return inner.createStreamingSession(chatId, onCardCreated);
    },
  };

  return channel;
}

// ─── Discord Adapter ────────────────────────────────────────────

/**
 * Discord-specific extensions on top of the unified IMChannel interface.
 * Used by im-manager to route Discord-only capabilities (history, channel/guild metadata).
 */
export interface DiscordChannelExtensions {
  getDiscordHistory(
    chatId: string,
    opts?: DiscordHistoryOpts,
  ): Promise<DiscordHistoryMessage[]>;
  getDiscordChannelInfo(chatId: string): Promise<DiscordChannelInfo>;
  getDiscordGuildInfo(chatId: string): Promise<DiscordGuildInfo | null>;
}

/** Type guard: does this IMChannel expose Discord-specific extensions? */
export function isDiscordChannel(
  ch: IMChannel,
): ch is IMChannel & DiscordChannelExtensions {
  return (
    ch.channelType === 'discord' &&
    typeof (ch as Partial<DiscordChannelExtensions>).getDiscordHistory ===
      'function'
  );
}

export function createDiscordChannel(
  config: DiscordConnectionConfig,
  opts?: { streamingMode?: 'edit' | 'off' },
): IMChannel & DiscordChannelExtensions {
  const streamingEnabled = opts?.streamingMode === 'edit';
  let inner: DiscordConnection | null = null;
  const typingIntervals = new Map<string, ReturnType<typeof setInterval>>();
  const typingLeases = new Map<string, Set<string>>();
  const typingExpiry = new TypingLeaseExpiry((chatId, leaseId) => {
    const leases = typingLeases.get(chatId);
    if (!leases?.delete(leaseId)) return;
    logger.warn(
      { chatId, leaseId },
      'Discord typing lease expired; releasing abandoned indicator',
    );
    if (leases.size > 0) return;
    typingLeases.delete(chatId);
    const interval = typingIntervals.get(chatId);
    if (interval) {
      clearInterval(interval);
      typingIntervals.delete(chatId);
    }
  });

  const channel: IMChannel & DiscordChannelExtensions = {
    channelType: 'discord',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createDiscordConnection } =
        await loadChannelImplementation('discord');
      inner = createDiscordConnection(config);
      try {
        const ok = await inner.connect({
          onReady: opts.onReady,
          onNewChat: opts.onNewChat,
          isChatAuthorized: opts.isChatAuthorized,
          onPairAttempt: opts.onPairAttempt,
          ignoreMessagesBefore: opts.ignoreMessagesBefore,
          onCommand: opts.onCommand,
          resolveGroupFolder: opts.resolveGroupFolder,
          resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
          lookupEffectiveChatJid: opts.lookupEffectiveChatJid,
          onAgentMessage: opts.onAgentMessage,
          onMessagePersisted: opts.onMessagePersisted,
          onFollowUpMessage: opts.onFollowUpMessage,
          onFollowUpsChanged: opts.onFollowUpsChanged,
          onSessionBreak: opts.onSessionBreak,
          onBotAddedToGroup: opts.onBotAddedToGroup,
          onBotRemovedFromGroup: opts.onBotRemovedFromGroup,
          shouldProcessGroupMessage: opts.shouldProcessGroupMessage,
          isGroupOwnerMessage: opts.isGroupOwnerMessage,
          isSenderAllowedInGroup: opts.isSenderAllowedInGroup,
          resolveRegisteredGroup: opts.resolveRegisteredGroup,
          normalizeIncomingJid: opts.normalizeIncomingJid,
        });
        return ok;
      } catch (err) {
        logger.warn({ err }, 'Discord channel connect failed');
        return false;
      }
    },

    async disconnect(): Promise<void> {
      // Clear all typing intervals
      for (const [, interval] of typingIntervals) clearInterval(interval);
      typingIntervals.clear();
      typingLeases.clear();
      typingExpiry.disarmAll();
      if (inner) {
        await inner.disconnect();
        inner = null;
      }
    },

    async sendMessage(chatId, text, localImagePaths?) {
      if (!inner) {
        throw new Error(
          `Discord channel is not connected; message to ${chatId} was not sent`,
        );
      }
      await inner.sendMessage(chatId, text, localImagePaths);
    },

    async sendFile(chatId, filePath, fileName) {
      if (!inner) {
        throw new Error(
          `Discord channel is not connected; file to ${chatId} was not sent`,
        );
      }
      await inner.sendFile(chatId, filePath, fileName);
    },

    async sendImage(chatId, imageBuffer, mimeType, caption?, fileName?) {
      if (!inner) {
        throw new Error(
          `Discord channel is not connected; image to ${chatId} was not sent`,
        );
      }
      await inner.sendImage(chatId, imageBuffer, mimeType, caption, fileName);
    },

    async setTyping(chatId, isTyping, leaseId = '__legacy__') {
      if (!inner) return;
      if (isTyping) {
        let leases = typingLeases.get(chatId);
        if (!leases) {
          leases = new Set<string>();
          typingLeases.set(chatId, leases);
        }
        if (leases.has(leaseId)) return;
        leases.add(leaseId);
        typingExpiry.arm(chatId, leaseId);
        // Discord typing indicator lasts 10s, repeat every 9s
        if (!typingIntervals.has(chatId)) {
          // Reserve the per-chat pulse synchronously, before the provider
          // round trip: a concurrent acquire for another lease (or a release
          // racing this await) must see and own this single interval, or the
          // interval created after the await is orphaned forever.
          const interval = setInterval(async () => {
            try {
              if (inner) await inner.setTyping(chatId, true);
            } catch {}
          }, 9000);
          typingIntervals.set(chatId, interval);
          await inner.setTyping(chatId, true);
        }
      } else {
        const leases = typingLeases.get(chatId);
        leases?.delete(leaseId);
        typingExpiry.disarm(chatId, leaseId);
        if (leases && leases.size > 0) return;
        typingLeases.delete(chatId);
        typingExpiry.disarmChat(chatId);
        const interval = typingIntervals.get(chatId);
        if (interval) {
          clearInterval(interval);
          typingIntervals.delete(chatId);
        }
      }
    },

    async clearAckReaction(chatId, inputMessageId) {
      await inner?.clearAckReaction(chatId, inputMessageId);
    },

    isConnected() {
      return inner?.isConnected() ?? false;
    },

    async createStreamingSession(chatId, onCardCreated?) {
      if (!streamingEnabled) return undefined;
      if (!inner?.createStreamingSession) return undefined;
      return inner.createStreamingSession(chatId, onCardCreated);
    },

    async getDiscordHistory(chatId, historyOpts?) {
      if (!inner) {
        throw new Error('Discord channel not connected');
      }
      return inner.getChannelHistory(chatId, historyOpts);
    },

    async getDiscordChannelInfo(chatId) {
      if (!inner) {
        throw new Error('Discord channel not connected');
      }
      return inner.getChannelInfo(chatId);
    },

    async getDiscordGuildInfo(chatId) {
      if (!inner) {
        throw new Error('Discord channel not connected');
      }
      return inner.getGuildInfo(chatId);
    },
  };
  return channel;
}

// ─── WhatsApp Adapter ───────────────────────────────────────────

export function createWhatsAppChannel(
  config: WhatsAppConnectionConfig,
  onConnectionUpdate?: (state: WhatsAppConnectionState) => void,
): IMChannel & { getWhatsAppState?: () => WhatsAppConnectionState } {
  let inner: WhatsAppConnection | null = null;
  const typingLeases = new Map<string, Set<string>>();
  const typingExpiry = new TypingLeaseExpiry((chatId, leaseId) => {
    const leases = typingLeases.get(chatId);
    if (!leases?.delete(leaseId)) return;
    logger.warn(
      { chatId, leaseId },
      'WhatsApp typing lease expired; releasing abandoned indicator',
    );
    if (leases.size > 0) return;
    typingLeases.delete(chatId);
    void inner?.sendTyping(chatId, false).catch(() => undefined);
  });

  const channel: IMChannel & {
    getWhatsAppState?: () => WhatsAppConnectionState;
  } = {
    channelType: 'whatsapp',

    async connect(opts: IMChannelConnectOpts): Promise<boolean> {
      const { createWhatsAppConnection } =
        await loadChannelImplementation('whatsapp');
      inner = createWhatsAppConnection(config);
      try {
        await inner.connect({
          onReady: opts.onReady,
          onNewChat: opts.onNewChat,
          isChatAuthorized: opts.isChatAuthorized,
          onPairAttempt: opts.onPairAttempt,
          onCommand: opts.onCommand,
          ignoreMessagesBefore: opts.ignoreMessagesBefore,
          resolveGroupFolder: opts.resolveGroupFolder,
          resolveEffectiveChatJid: opts.resolveEffectiveChatJid,
          lookupEffectiveChatJid: opts.lookupEffectiveChatJid,
          onAgentMessage: opts.onAgentMessage,
          onMessagePersisted: opts.onMessagePersisted,
          onFollowUpMessage: opts.onFollowUpMessage,
          onFollowUpsChanged: opts.onFollowUpsChanged,
          onSessionBreak: opts.onSessionBreak,
          onBotAddedToGroup: opts.onBotAddedToGroup,
          onBotRemovedFromGroup: opts.onBotRemovedFromGroup,
          shouldProcessGroupMessage: opts.shouldProcessGroupMessage,
          isGroupOwnerMessage: opts.isGroupOwnerMessage,
          isSenderAllowedInGroup: opts.isSenderAllowedInGroup,
          resolveRegisteredGroup: opts.resolveRegisteredGroup,
          onConnectionUpdate,
          normalizeIncomingJid: opts.normalizeIncomingJid,
        });
        // Baileys connect 是 async fire-and-forget：socket 建好后立刻返回，
        // 真实的 connected 状态要等 connection.update -> 'open' 才到。
        // 这里我们返回 true 表示 socket 启动成功，连接状态由 onConnectionUpdate 推送。
        return true;
      } catch (err) {
        logger.warn({ err }, 'WhatsApp channel connect failed');
        return false;
      }
    },

    async disconnect(): Promise<void> {
      typingLeases.clear();
      typingExpiry.disarmAll();
      if (inner) {
        await inner.disconnect();
        inner = null;
      }
    },

    async logout(): Promise<void> {
      typingLeases.clear();
      typingExpiry.disarmAll();
      if (inner) {
        await inner.logout();
        inner = null;
      }
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
    ): Promise<void> {
      if (!inner) {
        throw new Error('WhatsApp channel not connected');
      }
      await inner.sendMessage(chatId, text, localImagePaths);
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
    ): Promise<void> {
      if (!inner) {
        throw new Error('WhatsApp channel not connected');
      }
      await inner.sendImage(chatId, imageBuffer, mimeType, caption, fileName);
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      if (!inner) {
        throw new Error('WhatsApp channel not connected');
      }
      await inner.sendFile(chatId, filePath, fileName);
    },

    async setTyping(
      chatId: string,
      isTyping: boolean,
      leaseId = '__legacy__',
    ): Promise<void> {
      if (!inner) return;
      let leases = typingLeases.get(chatId);
      if (!leases) {
        leases = new Set<string>();
        typingLeases.set(chatId, leases);
      }
      if (isTyping) {
        const wasIdle = leases.size === 0;
        leases.add(leaseId);
        typingExpiry.arm(chatId, leaseId);
        if (wasIdle) await inner.sendTyping(chatId, true);
        return;
      }
      leases.delete(leaseId);
      typingExpiry.disarm(chatId, leaseId);
      if (leases.size > 0) return;
      typingLeases.delete(chatId);
      typingExpiry.disarmChat(chatId);
      await inner.sendTyping(chatId, false);
    },

    isConnected(): boolean {
      return inner?.isConnected() ?? false;
    },

    getWhatsAppState(): WhatsAppConnectionState {
      return inner?.getState() ?? { status: 'disconnected' };
    },
  };

  return channel;
}
