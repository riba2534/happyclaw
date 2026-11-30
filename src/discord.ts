/**
 * Discord Bot Connection Factory
 *
 * Implements Discord bot connection using discord.js:
 * - Gateway WebSocket for receiving events
 * - Message deduplication (LRU 1000 / 30min TTL)
 * - Guild channel and DM support
 * - Attachment handling (images as base64, files saved to disk)
 * - Long message splitting (2000 char limit, code fence preservation)
 * - Ack reaction (eyes emoji on user messages)
 *
 * Reference: https://discord.js.org/
 */
import { createRejectCooldown } from './reject-cooldown.js';
import crypto from 'crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  Client,
  GatewayIntentBits,
  Events,
  Partials,
  AttachmentBuilder,
  ChannelType,
} from 'discord.js';
import type {
  Message,
  TextChannel,
  DMChannel,
  NewsChannel,
  TextBasedChannel,
} from 'discord.js';
import { storeChatMetadata, storeMessageDirect, updateChatName } from './db.js';
import { logger } from './logger.js';
import {
  saveDownloadedFile,
  sanitizeImFilename,
  MAX_FILE_SIZE,
} from './im-downloader.js';
import { detectImageMimeType } from './image-detector.js';
import { splitTextChunks, createDedupCache } from './im-utils.js';
import { ProcessingLock, isStale } from './im-safety/index.js';
import {
  evaluateChannelAdmission,
  resolveAdmittedChannelRoute,
} from './channel-admission.js';
import { extractProviderTarget } from './channel-address.js';
import {
  groupSenderAdmission,
  type ChannelCommandMention,
  type GroupAudienceConnectOpts,
  type GroupOwnerView,
  type GroupSenderAdmission,
} from './im-group-audience.js';
import {
  existingControlTarget,
  parseConnectorRuntimeControl,
  projectChannelInbound,
  runSessionBreak,
  STEER_TARGET_MISSING_REPLY,
  type ChannelFollowUpConnectOpts,
} from './im-connector-follow-up.js';
import {
  ExactAsyncIndicatorRegistry,
  processingIndicatorKey,
} from './processing-indicator.js';
import { PhysicalDeliveryTracker } from './im-delivery-progress.js';
import {
  ChannelInboundLifecycle,
  type ChannelInboundLease,
} from './channel-inbound-lifecycle.js';

// ─── Constants ──────────────────────────────────────────────────

const DISCORD_MSG_LIMIT = 2000; // Discord message character limit
// Same 5MB threshold as other channels — only inline base64 for small images
const IMAGE_MAX_BASE64_SIZE = 5 * 1024 * 1024;

export function isUnsupportedDiscordGroupDm(type: ChannelType): boolean {
  return type === ChannelType.GroupDM;
}

/**
 * The text of a guild message that structurally addresses the bot, without
 * that address; null otherwise. The proof is a leading `<@botId>` token that
 * Discord also resolved into `mentions.users` (not a reply ping, role or
 * @everyone).
 */
export function discordAddressedText(
  content: string,
  mentionedUsers: { has(id: string): boolean },
  botId: string | undefined,
): string | null {
  if (!botId || !mentionedUsers.has(botId)) return null;
  const leading = content.match(/^\s*<@!?(\d+)>/);
  return leading?.[1] === botId
    ? content.slice(leading[0].length).trim()
    : null;
}

/**
 * Remove only this bot's own `<@botId>` / `<@!botId>` mention tokens while
 * preserving mentions of other users.
 */
export function stripDiscordBotMention(
  content: string,
  botId: string | undefined,
): string {
  if (!botId || !/^\d+$/.test(botId)) return content.trim();
  return content.replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim();
}

/**
 * Members a Discord command names, for `/allow` and `/disallow`. A user
 * counts only when the content carries their `<@id>` token: a reply ping also
 * lands in `mentions.users` but does not name anyone. Bots never count.
 */
export function discordCommandMentions(
  content: string,
  mentionedUsers: Iterable<{ id: string; bot?: boolean }>,
): ChannelCommandMention[] {
  const named = new Set(
    [...content.matchAll(/<@!?(\d+)>/g)].map((match) => match[1]),
  );
  const mentions: ChannelCommandMention[] = [];
  for (const user of mentionedUsers) {
    if (!user.bot && named.has(user.id)) mentions.push({ imId: user.id });
  }
  return mentions;
}

// ─── Types ──────────────────────────────────────────────────────

export interface DiscordConnectionConfig {
  botToken: string;
}

/** Group audience senders are Discord user ids. */
export interface DiscordConnectOpts
  extends ChannelFollowUpConnectOpts, GroupAudienceConnectOpts {
  onReady?: () => void;
  onNewChat: (jid: string, name: string) => void;
  isChatAuthorized?: (jid: string) => boolean;
  onPairAttempt?: (
    jid: string,
    chatName: string,
    code: string,
  ) => Promise<boolean>;
  ignoreMessagesBefore?: number;
  onCommand?: (
    chatJid: string,
    command: string,
    senderImId?: string,
    mentions?: ChannelCommandMention[],
  ) => Promise<string | null>;
  resolveGroupFolder?: (jid: string) => string | undefined;
  resolveEffectiveChatJid?: (
    chatJid: string,
  ) => { effectiveJid: string; agentId: string | null } | null;
  /** The route a chat already has; never creates one. */
  lookupEffectiveChatJid?: (
    chatJid: string,
  ) => { effectiveJid: string; agentId: string | null } | null;
  onAgentMessage?: (baseChatJid: string, agentId: string) => void;
  onMessagePersisted?: import('./channel-contracts.js').OnChannelMessagePersisted;
  onBotAddedToGroup?: (chatJid: string, chatName: string) => void;
  onBotRemovedFromGroup?: (chatJid: string) => void;
  shouldProcessGroupMessage?: (chatJid: string, senderImId?: string) => boolean;
  isGroupOwnerMessage?: (chatJid: string, senderImId?: string) => boolean;
  /** Resolve the registered group for a jid (activation mode and owner). */
  resolveRegisteredGroup?: (
    jid: string,
  ) => ({ activation_mode?: string } & GroupOwnerView) | undefined;
  normalizeIncomingJid?: (jid: string) => string | null;
}

export interface DiscordHistoryMessage {
  id: string;
  authorId: string;
  authorName: string;
  authorBot: boolean;
  content: string;
  timestamp: string;
  attachments: Array<{
    name: string;
    url: string;
    size: number;
    contentType?: string;
  }>;
  replyToId?: string;
  edited: boolean;
}

export interface DiscordChannelInfo {
  id: string;
  type:
    | 'dm'
    | 'guild_text'
    | 'guild_voice'
    | 'guild_news'
    | 'guild_thread'
    | 'guild_other';
  name: string;
  topic?: string;
  nsfw?: boolean;
  guildId?: string;
  parentId?: string;
  recipientId?: string;
  recipientName?: string;
}

export interface DiscordGuildInfo {
  id: string;
  name: string;
  description?: string;
  ownerId: string;
  memberCount: number;
  iconUrl?: string;
  createdAt: string;
}

export interface DiscordHistoryOpts {
  limit?: number;
  before?: string;
  after?: string;
}

export interface DiscordConnection {
  connect(opts: DiscordConnectOpts): Promise<boolean>;
  disconnect(): Promise<void>;
  sendMessage(
    chatId: string,
    text: string,
    localImagePaths?: string[],
  ): Promise<void>;
  sendImage(
    chatId: string,
    imageBuffer: Buffer,
    mimeType: string,
    caption?: string,
    fileName?: string,
  ): Promise<void>;
  sendFile(chatId: string, filePath: string, fileName: string): Promise<void>;
  setTyping(chatId: string, isTyping: boolean): Promise<void>;
  clearAckReaction(chatId: string, inputMessageId: string): Promise<void>;
  isConnected(): boolean;
  getLastMessageId?(chatId: string): string | undefined;
  createStreamingSession?(
    chatId: string,
    onCardCreated?: (messageId: string) => void,
  ): Promise<
    | import('./discord-streaming-edit.js').DiscordStreamingEditController
    | undefined
  >;
  getChannelHistory(
    chatId: string,
    opts?: DiscordHistoryOpts,
  ): Promise<DiscordHistoryMessage[]>;
  getChannelInfo(chatId: string): Promise<DiscordChannelInfo>;
  getGuildInfo(chatId: string): Promise<DiscordGuildInfo | null>;
}

// ─── Helpers ────────────────────────────────────────────────────

/**
 * Parse a Discord chat ID (JID) to determine the type and extract the snowflake ID.
 * discord:{channelId} → guild channel
 * discord:dm:{userId} → DM channel
 */
function parseChatId(
  chatId: string,
): { type: 'guild' | 'dm'; id: string } | null {
  // Full JID form: discord:dm:{userId} or discord:{channelId}
  if (chatId.startsWith('discord:dm:'))
    return { type: 'dm', id: chatId.slice(11) };
  if (chatId.startsWith('discord:'))
    return { type: 'guild', id: chatId.slice(8) };
  // Bare ID form (after extractChatId strips prefix): dm:{userId} or raw snowflake
  if (chatId.startsWith('dm:')) return { type: 'dm', id: chatId.slice(3) };
  // Bare snowflake — assume guild channel
  if (/^\d+$/.test(chatId)) return { type: 'guild', id: chatId };
  return null;
}

/**
 * Split text into chunks respecting Discord's 2000-character limit.
 * Preserves code fence integrity: if a split happens inside a fenced code block,
 * close it before the split and reopen after.
 */
function splitDiscordChunks(text: string): string[] {
  // Reserve space for fence open/close markers that may be added:
  // opening: ```lang\n (up to ~15 chars), closing: \n``` (4 chars)
  const FENCE_OVERHEAD = 20;
  const raw = splitTextChunks(text, DISCORD_MSG_LIMIT - FENCE_OVERHEAD);
  if (raw.length <= 1) return raw;

  const result: string[] = [];
  let insideCodeBlock = false;
  let currentLang = '';

  for (let i = 0; i < raw.length; i++) {
    let chunk = raw[i];

    // If previous chunk ended inside a code block, reopen at the start
    if (insideCodeBlock) {
      chunk = '```' + currentLang + '\n' + chunk;
    }

    // Count code fences in this chunk to track open/close state
    const fenceMatches = chunk.match(/^```(\w*)/gm) || [];
    let localFenceCount = 0;
    let lastLang = currentLang;
    for (const fence of fenceMatches) {
      localFenceCount++;
      // Extract language from opening fences
      const langMatch = fence.match(/^```(\w+)/);
      if (langMatch && localFenceCount % 2 === 1) {
        lastLang = langMatch[1];
      }
    }

    // An odd total fence count means the chunk ends with an unclosed block
    const totalFences = (insideCodeBlock ? 1 : 0) + localFenceCount;
    const endsOpen = totalFences % 2 === 1;

    if (endsOpen && i < raw.length - 1) {
      // Close the code block at the end of this chunk
      chunk = chunk + '\n```';
      insideCodeBlock = true;
      currentLang = lastLang;
    } else {
      insideCodeBlock = false;
      currentLang = '';
    }

    result.push(chunk);
  }

  return result;
}

/**
 * Download an attachment from a URL and return a Buffer.
 * Returns null on failure or if the file exceeds MAX_FILE_SIZE.
 */
async function downloadAttachment(
  url: string,
  signal: AbortSignal,
): Promise<Buffer | null> {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.length > MAX_FILE_SIZE) return null;
    return buffer;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

// ─── Factory Function ───────────────────────────────────────────

function iterDiscordCollection<T>(
  value: { values?: () => Iterable<T> } | T[] | undefined | null,
): T[] {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value.values === 'function') return [...value.values()];
  return [];
}

/** Wrapper + forwarded-snapshot attachments, fed through the same persist/download loop. */
function collectDiscordInboundAttachments(msg: {
  attachments?: { values?: () => Iterable<any> } | any[] | null;
  messageSnapshots?: { values?: () => Iterable<any> } | any[] | null;
  message_snapshots?: any[] | null;
}): any[] {
  const collected = [...iterDiscordCollection(msg.attachments)];
  const snapshots = [
    ...iterDiscordCollection(msg.messageSnapshots),
    ...(msg.message_snapshots ?? []),
  ];
  for (const snap of snapshots) {
    const inner = snap?.message ?? snap;
    collected.push(...iterDiscordCollection(inner?.attachments));
  }
  return collected;
}

/** Sticker-only and forwarded-snapshot text used before the empty persist gate. */
export function discordSupplementalInboundText(msg: {
  stickers?:
    | { values?: () => Iterable<{ name?: string | null }> }
    | Array<{ name?: string | null }>;
  stickerItems?:
    | { values?: () => Iterable<{ name?: string | null }> }
    | Array<{ name?: string | null }>;
  sticker_items?: Array<{ name?: string | null }>;
  messageSnapshots?: { values?: () => Iterable<any> } | any[];
  message_snapshots?: any[];
}): string {
  const stickerNames: string[] = [];
  for (const sticker of [
    ...iterDiscordCollection(msg.stickers),
    ...iterDiscordCollection(msg.stickerItems),
    ...(msg.sticker_items ?? []),
  ]) {
    const name = sticker?.name?.trim();
    if (name) stickerNames.push(name);
  }
  const uniqueStickers = [...new Set(stickerNames)];
  const stickerText = uniqueStickers.length
    ? uniqueStickers.map((name) => `[表情包: ${name}]`).join('\n')
    : '';

  const snapshots = [
    ...iterDiscordCollection(msg.messageSnapshots),
    ...(msg.message_snapshots ?? []),
  ];
  const snapshotBits: string[] = [];
  for (const snap of snapshots) {
    const inner = snap?.message ?? snap;
    const text = typeof inner?.content === 'string' ? inner.content.trim() : '';
    if (text) snapshotBits.push(text);
    const nested = discordSupplementalInboundText({
      stickers: inner?.stickers,
      stickerItems: inner?.stickerItems,
      sticker_items: inner?.sticker_items,
    });
    if (nested) snapshotBits.push(nested);
  }

  return [...snapshotBits, stickerText].filter(Boolean).join('\n');
}

export function createDiscordConnection(
  config: DiscordConnectionConfig,
): DiscordConnection {
  let discordClient: Client | null = null;
  let stopping = false;
  let readyFired = false;
  const inboundLifecycle = new ChannelInboundLifecycle();

  // Message deduplication — LRU Map, 1000 entries, 30min TTL
  // LRU deduplication cache（共享 helper）
  const dedup = createDedupCache({ ttlMs: 30 * 60 * 1000, max: 1000 });
  const processingLock = new ProcessingLock();
  const rejectCooldown = createRejectCooldown(60_000);

  // Last message ID per chat (for reply context)
  const lastMessageIds = new Map<string, string>();

  const ackReactions = new ExactAsyncIndicatorRegistry<{
    messageId: string;
    channelId: string;
  }>();

  // ─── Channel Resolution ──────────────────────────────────

  /**
   * Resolve a Discord TextBasedChannel from a chatId string.
   * Handles both guild channels and DMs.
   */
  async function resolveChannel(
    chatId: string,
  ): Promise<TextChannel | DMChannel | NewsChannel | null> {
    const parsed = parseChatId(chatId);
    if (!parsed || !discordClient) return null;
    try {
      if (parsed.type === 'dm') {
        const user = await discordClient.users.fetch(parsed.id);
        return await user.createDM();
      }
      const channel = await discordClient.channels.fetch(parsed.id);
      if (channel?.isTextBased()) {
        return channel as TextChannel | NewsChannel;
      }
      return null;
    } catch (err) {
      logger.warn({ err, chatId }, 'Discord: failed to resolve channel');
      return null;
    }
  }

  // ─── Ack Reaction ─────────────────────────────────────────

  async function recallAckReaction(stored: {
    messageId: string;
    channelId: string;
  }): Promise<void> {
    const client = discordClient;
    if (!client?.user) {
      throw new Error('Discord client is unavailable during ack recall');
    }
    const channel = await client.channels.fetch(stored.channelId);
    if (!channel?.isTextBased()) {
      throw new Error(
        `Discord ack channel is unavailable or not text-based: ${stored.channelId}`,
      );
    }
    const textChannel = channel as TextBasedChannel;
    const msg = await textChannel.messages.fetch(stored.messageId);
    const reaction = msg.reactions.cache.find(
      (r) => r.emoji.name === '\u{1F440}',
    );
    // Absence is an idempotent success: the provider no longer owns a reaction.
    if (reaction) {
      await reaction.users.remove(client.user.id);
    }
  }

  // ─── Message Handling ─────────────────────────────────────

  async function handleMessage(
    msg: Message,
    opts: DiscordConnectOpts,
    lease: ChannelInboundLease,
    connectedClient: Client,
  ): Promise<void> {
    try {
      inboundLifecycle.assertCurrent(lease);
      // Skip bot messages
      if (msg.author.bot) return;
      // Discord system messages (THREAD_CREATED, CHANNEL_NAME_CHANGE, pins,
      // joins, boosts, etc.) keep a human author but are not user prompts;
      // some carry the thread or channel name in `content`.
      if (msg.system) return;

      // Discord group DMs do not have a stable channel ownership model in
      // HappyClaw (the previous implementation incorrectly keyed them by the
      // individual sender). Match OpenClaw's safe default and ignore them.
      if (isUnsupportedDiscordGroupDm(msg.channel.type)) {
        logger.debug({ channelId: msg.channelId }, 'Discord GroupDM ignored');
        return;
      }

      const msgId = msg.id;

      // Global stale-message drop (>30min)
      if (isStale(msg.createdTimestamp)) {
        logger.debug(
          { msgId, createdTimestamp: msg.createdTimestamp },
          'Stale Discord message (>30min), dropping',
        );
        return;
      }

      if (!processingLock.acquire(msgId)) return;
      try {
        // Skip stale messages from before connection (hot-reload scenario)
        if (opts.ignoreMessagesBefore && msg.createdTimestamp) {
          if (msg.createdTimestamp < opts.ignoreMessagesBefore) {
            logger.debug(
              {
                msgId,
                msgTime: msg.createdTimestamp,
                ignoreBefore: opts.ignoreMessagesBefore,
              },
              'Discord dropped: stale message',
            );
            return;
          }
        }

        // Determine channel type and construct JID
        const isDM = msg.channel.type === ChannelType.DM;
        const rawJid = isDM
          ? `discord:dm:${msg.author.id}`
          : `discord:${msg.channelId}`;
        const jid = opts.normalizeIncomingJid?.(rawJid) ?? rawJid;

        const senderName =
          msg.member?.displayName ||
          msg.author.displayName ||
          msg.author.username;
        const chatName = isDM
          ? senderName
          : (msg.channel as TextChannel).name || `Discord #${msg.channelId}`;
        const senderImId = msg.author.id;

        const botId = connectedClient.user?.id;
        // Strip only this bot's mention in guild channels before admission,
        // audience bootstrap, slash matching, and persistence. Stripping every
        // <@userId> token would let "<@alice> /clear" trigger /clear under
        // require_mention=false and erase other users' mentions from history.
        // Admission sees this text so "<@bot> /pair CODE" pairs cleanly.
        const unmentionedContent = !isDM
          ? stripDiscordBotMention(msg.content, botId)
          : msg.content;

        // Admission is deliberately before metadata, registration, group gates
        // and attachment downloads. Pairing establishes the chat's default
        // workspace; resolveEffectiveChatJid later applies workspace/session
        // bindings without changing that ownership decision.
        const admission = await evaluateChannelAdmission({
          jid,
          chatName,
          text: unmentionedContent,
          isChatAuthorized: opts.isChatAuthorized,
          onPairAttempt: opts.onPairAttempt,
        });
        inboundLifecycle.assertCurrent(lease);
        if (admission.kind === 'paired') {
          await msg.reply('配对成功！此聊天已连接到你的工作区。');
          return;
        }
        if (admission.kind === 'pair_rejected') {
          await msg.reply('配对码无效或已过期，请在 Web 设置页重新生成。');
          return;
        }
        if (admission.kind === 'deny') {
          if (rejectCooldown.shouldNotify(jid)) {
            await msg.reply(
              '此聊天尚未配对。请在 Web 设置页生成配对码，然后发送 /pair <code>。',
            );
          }
          logger.debug({ jid }, 'Discord chat not authorized');
          return;
        }

        // Guild channel: check group filtering (must check actual @mention first)
        const audience: GroupSenderAdmission = isDM
          ? 'admitted'
          : groupSenderAdmission(opts, jid, senderImId, unmentionedContent);
        if (!isDM) {
          if (audience === 'rejected') return;
          // Like WeCom/DingTalk: @bot must never reopen a paused (disabled) group.
          // shouldProcessGroupMessage returns false for both when_mentioned and
          // disabled, so Gate 1's (!shouldProcess && !isBotMentioned) check cannot
          // distinguish them — hard-stop disabled before the mention admit.
          const activationMode =
            opts.resolveRegisteredGroup?.(jid)?.activation_mode;
          if (activationMode === 'disabled') {
            logger.debug(
              { jid },
              'Discord group message dropped (activation disabled)',
            );
            return;
          }
          const isBotMentioned = connectedClient.user
            ? msg.mentions.has(connectedClient.user)
            : false;

          // Gate 1: require_mention mode — only process if bot was @mentioned
          if (opts.shouldProcessGroupMessage) {
            const shouldProcess = opts.shouldProcessGroupMessage(
              jid,
              senderImId,
            );
            if (!shouldProcess && !isBotMentioned) {
              logger.debug(
                { jid },
                'Discord group message dropped (mention required but bot not @mentioned)',
              );
              return;
            }
          }
          // Gate 2: owner_mentioned mode — when the bot IS @mentioned, only the
          // group owner may trigger it. Mirrors whatsapp.ts: a non-owner who
          // @mentions the bot must be dropped (the old `!isOwner && !isBotMentioned`
          // AND-guard let any member trigger the bot simply by @mentioning it).
          if (opts.isGroupOwnerMessage && isBotMentioned) {
            const isOwner = opts.isGroupOwnerMessage(jid, senderImId);
            if (!isOwner) {
              logger.debug(
                { jid, senderImId },
                'Discord group message dropped (owner_mentioned mode, sender is not group owner)',
              );
              return;
            }
          }
        }

        let content = unmentionedContent;
        const inboundAttachments = collectDiscordInboundAttachments(msg);

        const addressedText = isDM
          ? msg.content.trim()
          : discordAddressedText(msg.content, msg.mentions.users, botId);
        const runtimeControl = parseConnectorRuntimeControl({
          commandText: addressedText ?? '',
          eligible: addressedText !== null,
          hasAttachments: inboundAttachments.length > 0,
        });
        // A runtime control acts on the Session the chat already has.
        const lookup = opts.lookupEffectiveChatJid;
        const controlTarget = () =>
          existingControlTarget(
            jid,
            !!opts.resolveEffectiveChatJid,
            lookup && (() => lookup(jid)),
          );
        if (runtimeControl?.kind === 'break') {
          const reply = await runSessionBreak(opts.onSessionBreak, {
            sourceJid: jid,
            targetJid: controlTarget(),
            senderImId,
            chatType: isDM ? 'p2p' : 'group',
          });
          inboundLifecycle.assertCurrent(lease);
          const channel = await resolveChannel(jid);
          if (channel) {
            for (const chunk of splitDiscordChunks(reply)) {
              await channel.send(chunk);
            }
          }
          return;
        }
        if (runtimeControl?.kind === 'steer' && !controlTarget()) {
          inboundLifecycle.assertCurrent(lease);
          const channel = await resolveChannel(jid);
          if (channel) await channel.send(STEER_TARGET_MISSING_REPLY);
          return;
        }
        const requestedFollowUpMode =
          runtimeControl?.kind === 'steer' ? ('steer' as const) : undefined;
        if (runtimeControl?.kind === 'steer') {
          content = stripDiscordBotMention(runtimeControl.text, botId);
        }

        // Control commands may repair/change a binding, so consume them before
        // route validation. Attachment work deliberately stays after routing.
        const slashMatch = content.match(/^\/(\S+)(?:\s+(.*))?$/i);
        if (slashMatch && opts.onCommand && !requestedFollowUpMode) {
          const cmdBody = (
            slashMatch[1] + (slashMatch[2] ? ' ' + slashMatch[2] : '')
          ).trim();
          try {
            const reply = await opts.onCommand(
              jid,
              cmdBody,
              senderImId,
              isDM
                ? []
                : discordCommandMentions(
                    msg.content,
                    msg.mentions.users.values(),
                  ),
            );
            if (reply) {
              const channel = await resolveChannel(jid);
              if (channel) {
                const chunks = splitDiscordChunks(reply);
                for (const chunk of chunks) await channel.send(chunk);
              }
              return;
            }
          } catch (err) {
            logger.error({ jid, err }, 'Discord slash command failed');
            return;
          }
        }
        // Admitted only as `/owner_mention`, and not consumed as it.
        if (audience === 'bootstrap') return;

        const resolvedRoute = resolveAdmittedChannelRoute(
          jid,
          opts.resolveEffectiveChatJid,
        );
        if (!resolvedRoute) {
          logger.warn(
            { jid },
            'Discord message dropped: binding resolver rejected route',
          );
          return;
        }
        const { targetJid, routing: agentRouting } = resolvedRoute;

        // Process attachments
        let attachmentsJson: string | undefined;
        const imageAttachments: {
          type: 'image';
          data: string;
          mimeType: string;
        }[] = [];

        for (const attachment of inboundAttachments) {
          const contentType = attachment.contentType || '';
          const isImage = contentType.startsWith('image/');
          const attachUrl = attachment.url;
          const attachName = attachment.name || `file_${Date.now()}`;
          // Provider filenames reach the Agent prompt; strip newlines and
          // brackets so a crafted name cannot break out of the marker.
          const safeName = sanitizeImFilename(attachName);

          // Discord reports the byte size up front: skip the download rather
          // than buffering a body downloadAttachment would discard anyway.
          if (
            typeof attachment.size === 'number' &&
            attachment.size > MAX_FILE_SIZE
          ) {
            const marker = isImage
              ? '[图片过大，未下载]'
              : `[文件过大，未下载: ${safeName}]`;
            content = content ? `${content}\n${marker}` : marker;
            continue;
          }

          if (isImage) {
            // Download image for base64 and disk save
            const buffer = await downloadAttachment(attachUrl, lease.signal);
            inboundLifecycle.assertCurrent(lease);
            if (buffer) {
              const mimeType = detectImageMimeType(buffer) || contentType;

              // Inline as base64 if under threshold
              if (buffer.length <= IMAGE_MAX_BASE64_SIZE) {
                imageAttachments.push({
                  type: 'image',
                  data: buffer.toString('base64'),
                  mimeType,
                });
              }

              // Save to disk
              const groupFolder = opts.resolveGroupFolder?.(jid);
              if (groupFolder) {
                try {
                  inboundLifecycle.assertCurrent(lease);
                  const ext = mimeType.split('/')[1] || 'jpg';
                  const filename = `img_${Date.now()}.${ext}`;
                  const savedPath = await saveDownloadedFile(
                    groupFolder,
                    'discord',
                    filename,
                    buffer,
                    targetJid,
                  );
                  inboundLifecycle.assertCurrent(lease);
                  if (!content) {
                    content = `[图片: ${savedPath}]`;
                  } else {
                    content += `\n[图片: ${savedPath}]`;
                  }
                } catch (err) {
                  inboundLifecycle.assertCurrent(lease);
                  logger.warn({ err }, 'Failed to save Discord image to disk');
                  if (!content) content = '[图片]';
                }
              } else {
                if (!content) content = '[图片]';
              }
            } else {
              // Keep the failure visible (also beside text) and never let an
              // image-only message fall through the empty gate unacknowledged.
              if (!content) {
                content = '[图片下载失败]';
              } else {
                content += '\n[图片下载失败]';
              }
            }
          } else {
            // Non-image file: download and save to workspace
            const buffer = await downloadAttachment(attachUrl, lease.signal);
            inboundLifecycle.assertCurrent(lease);
            if (buffer) {
              const groupFolder = opts.resolveGroupFolder?.(jid);
              if (groupFolder) {
                try {
                  inboundLifecycle.assertCurrent(lease);
                  const savedPath = await saveDownloadedFile(
                    groupFolder,
                    'discord',
                    attachName,
                    buffer,
                    targetJid,
                  );
                  inboundLifecycle.assertCurrent(lease);
                  if (!content) {
                    content = `[文件: ${savedPath}]`;
                  } else {
                    content += `\n[文件: ${savedPath}]`;
                  }
                } catch (err) {
                  inboundLifecycle.assertCurrent(lease);
                  logger.warn({ err }, 'Failed to save Discord file to disk');
                  if (!content) content = `[文件: ${safeName}]`;
                }
              } else {
                if (!content) content = `[文件: ${safeName}]`;
              }
            } else {
              if (!content) {
                content = `[文件下载失败: ${safeName}]`;
              } else {
                content += `\n[文件下载失败: ${safeName}]`;
              }
            }
          }
        }

        if (imageAttachments.length > 0) {
          attachmentsJson = JSON.stringify(imageAttachments);
        }

        const supplemental = discordSupplementalInboundText(msg);
        if (supplemental) {
          content = content ? `${content}\n${supplemental}` : supplemental;
        }

        // Skip empty messages
        if (!content && !attachmentsJson) {
          return;
        }

        inboundLifecycle.assertCurrent(lease);
        lastMessageIds.set(jid, msgId);
        lastMessageIds.set(rawJid, msgId);
        storeChatMetadata(jid, new Date().toISOString());
        updateChatName(jid, chatName);
        opts.onNewChat(jid, chatName);

        const id = crypto.randomUUID();
        const timestamp = new Date(msg.createdTimestamp).toISOString();
        const senderId = `discord:${msg.author.id}`;
        inboundLifecycle.assertCurrent(lease);
        storeChatMetadata(targetJid, timestamp);
        storeMessageDirect(
          id,
          targetJid,
          senderId,
          senderName,
          content,
          timestamp,
          false,
          {
            attachments: attachmentsJson,
            sourceJid: jid,
          },
        );
        const followUp = projectChannelInbound(
          opts,
          {
            id,
            chat_jid: targetJid,
            source_jid: jid,
            sender: senderId,
            sender_name: senderName,
            content,
            timestamp,
            attachments: attachmentsJson,
            is_from_me: false,
          },
          {
            agentId: agentRouting?.agentId ?? undefined,
            requestedMode: requestedFollowUpMode,
          },
        );

        // Exact-input ack reaction: install ownership before the async
        // provider call so a fast terminal clear cannot race past attach.
        const ackChatId = extractProviderTarget(jid);
        ackReactions
          .attach(
            processingIndicatorKey(ackChatId, id),
            async () => {
              try {
                inboundLifecycle.assertCurrent(lease);
                await msg.react('\u{1F440}'); // eyes emoji
                inboundLifecycle.assertCurrent(lease);
                logger.debug(
                  { msgId: msg.id, inputMessageId: id, jid },
                  'Discord ack reaction attached',
                );
                return {
                  messageId: msg.id,
                  channelId: msg.channelId,
                };
              } catch (err) {
                logger.debug(
                  { err, msgId: msg.id, inputMessageId: id, jid },
                  'Discord ack reaction attach failed',
                );
                return null;
              }
            },
            recallAckReaction,
          )
          .catch(() => {});

        if (!followUp.shouldStartTurn) {
          // Released by the host when the active run ends.
          logger.info(
            { jid, targetJid, msgId, disposition: followUp.disposition },
            'Discord message queued behind the active run',
          );
          return;
        }

        if (agentRouting?.agentId) {
          opts.onAgentMessage?.(jid, agentRouting.agentId);
          logger.info(
            { jid, effectiveJid: targetJid, agentId: agentRouting.agentId },
            'Discord message routed to agent',
          );
        } else {
          logger.info(
            { jid, sender: senderName, msgId },
            'Discord message stored',
          );
        }
      } finally {
        processingLock.release(msgId);
      }
    } catch (err) {
      if (!inboundLifecycle.isCancellation(err, lease)) {
        logger.error({ err }, 'Error handling Discord message');
      }
      throw err;
    }
  }

  // ─── Connection Interface ─────────────────────────────────

  async function sendMessage(
    chatId: string,
    text: string,
    localImagePaths?: string[],
  ): Promise<void> {
    const channel = await resolveChannel(chatId);
    if (!channel) {
      logger.error(
        { chatId },
        'Discord sendMessage: failed to resolve channel',
      );
      throw new Error(`Discord sendMessage: unknown chat ${chatId}`);
    }

    const chunks = splitDiscordChunks(text);
    const tracker = new PhysicalDeliveryTracker(chunks.length);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      // Attach images to the first chunk only
      if (i === 0 && localImagePaths && localImagePaths.length > 0) {
        const files: AttachmentBuilder[] = [];
        for (const imgPath of localImagePaths) {
          try {
            const buffer = await fs.readFile(imgPath);
            const name = path.basename(imgPath);
            files.push(new AttachmentBuilder(buffer, { name }));
          } catch (err) {
            logger.error(
              { err, imgPath },
              'Discord sendMessage: failed to read local image',
            );
            throw err;
          }
        }
        if (files.length > 0) {
          await tracker.send(() =>
            channel.send({ content: chunk, files }).then(() => undefined),
          );
        } else {
          await tracker.send(() => channel.send(chunk).then(() => undefined));
        }
      } else {
        await tracker.send(() => channel.send(chunk).then(() => undefined));
      }
    }
  }

  const connection: DiscordConnection = {
    async connect(opts: DiscordConnectOpts): Promise<boolean> {
      if (!config.botToken) {
        logger.info('Discord botToken not configured, skipping');
        return false;
      }

      stopping = false;
      readyFired = false;
      const lease = inboundLifecycle.begin();
      let readyTimeout: ReturnType<typeof setTimeout> | null = null;

      try {
        const connectedClient = new Client({
          intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.DirectMessages,
            GatewayIntentBits.MessageContent,
            GatewayIntentBits.GuildMessageReactions,
          ],
          partials: [Partials.Channel, Partials.Message],
          rest: { retries: 0 },
        });
        discordClient = connectedClient;

        // Ready event
        discordClient.once(Events.ClientReady, async (readyClient) => {
          logger.info(
            { botTag: readyClient.user.tag },
            'Discord bot connected',
          );
          readyFired = true;
          opts.onReady?.();

          // Register HappyClaw slash commands as Discord Application Commands
          try {
            await readyClient.application.commands.set([
              { name: 'clear', description: '清除绑定会话的上下文' },
              { name: 'list', description: '查看所有工作区和对话列表' },
              { name: 'status', description: '查看当前工作区/对话状态' },
              { name: 'recall', description: '总结最近的对话内容' },
              {
                name: 'pair',
                description: '使用 Web 设置页生成的配对码连接当前聊天',
                options: [
                  {
                    name: 'code',
                    description: '6 位配对码',
                    type: 3, // STRING
                    required: true,
                  },
                ],
              },
              {
                name: 'require_mention',
                description: '切换群聊响应模式（需要 @Bot 才响应）',
                options: [
                  {
                    name: 'enabled',
                    description: 'true 或 false',
                    type: 3, // STRING
                    required: true,
                    choices: [
                      { name: 'true - 需要 @Bot', value: 'true' },
                      { name: 'false - 全量响应', value: 'false' },
                    ],
                  },
                ],
              },
            ]);
            // Clear guild-level commands (remove any stale ones from other apps)
            for (const guild of readyClient.guilds.cache.values()) {
              try {
                await guild.commands.set([]);
              } catch {}
            }
            logger.info('Discord application commands registered');
          } catch (err: any) {
            logger.warn(
              { err: err.message },
              'Failed to register application commands',
            );
          }
        });

        // Slash command interactions (Discord Application Commands)
        discordClient.on(Events.InteractionCreate, async (interaction) => {
          if (!interaction.isChatInputCommand()) return;
          if (stopping) return;
          if (interaction.channel?.type === ChannelType.GroupDM) return;

          const isDM = !interaction.guildId;
          const rawJid = isDM
            ? `discord:dm:${interaction.user.id}`
            : `discord:${interaction.channelId}`;
          const jid = opts.normalizeIncomingJid?.(rawJid) ?? rawJid;

          // Build command string matching HappyClaw's text command format.
          let cmdBody = interaction.commandName;
          const enabledOpt =
            interaction.commandName === 'require_mention'
              ? interaction.options.getString('enabled')
              : null;
          if (enabledOpt) cmdBody += ' ' + enabledOpt;
          const pairCode =
            interaction.commandName === 'pair'
              ? interaction.options.getString('code')
              : null;
          if (pairCode) cmdBody += ' ' + pairCode;

          try {
            await interaction.deferReply();
            const chatName = isDM
              ? interaction.user.displayName
              : interaction.channel && 'name' in interaction.channel
                ? interaction.channel.name
                : `Discord #${interaction.channelId}`;
            const admission = await evaluateChannelAdmission({
              jid,
              chatName,
              text: `/${cmdBody}`,
              isChatAuthorized: opts.isChatAuthorized,
              onPairAttempt: opts.onPairAttempt,
            });
            if (admission.kind === 'paired') {
              await interaction.editReply(
                '配对成功！此聊天已连接到你的工作区。',
              );
              return;
            }
            if (admission.kind === 'pair_rejected') {
              await interaction.editReply(
                '配对码无效或已过期，请在 Web 设置页重新生成。',
              );
              return;
            }
            if (admission.kind === 'deny') {
              await interaction.editReply(
                '此聊天尚未配对。请先在 Web 设置页生成配对码。',
              );
              return;
            }
            // A native command is consumed as a command, so the
            // `/owner_mention` bootstrap is the only exception, as on text.
            if (
              !isDM &&
              groupSenderAdmission(
                opts,
                jid,
                interaction.user.id,
                `/${cmdBody}`,
              ) === 'rejected'
            ) {
              await interaction.editReply(
                '⚠️ 本频道只响应指定成员，命令未执行。',
              );
              return;
            }
            if (
              !isDM &&
              opts.resolveRegisteredGroup?.(jid)?.activation_mode === 'disabled'
            ) {
              await interaction.editReply('此群组已停用，命令未执行。');
              return;
            }
            const reply = await opts.onCommand?.(
              jid,
              cmdBody,
              interaction.user.id,
            );
            if (reply) {
              // Discord interaction replies have 2000 char limit
              const truncated =
                reply.length > 2000 ? reply.slice(0, 1997) + '...' : reply;
              await interaction.editReply(truncated);
            } else {
              await interaction.editReply('命令已执行');
            }
          } catch (err: any) {
            logger.error(
              { jid, cmd: cmdBody, err: err.message },
              'Discord slash command failed',
            );
            try {
              await interaction.editReply('命令执行失败');
            } catch {}
          }
        });

        // Message create event — use Events.MessageCreate which delivers a fully
        // resolved Message object directly. With Partials.Channel + Partials.Message
        // configured (line 658), DMs are also delivered without needing raw fallback.
        // This avoids the 2x REST fetch (channels.fetch + messages.fetch) per message
        // that the previous raw-event handler incurred.
        connectedClient.on(Events.MessageCreate, (msg) => {
          if (stopping || !inboundLifecycle.isCurrent(lease)) return;
          if (msg.author?.bot) return;
          // Symmetry with handleMessage: drop system messages before lease work.
          if (msg.system) return;
          const task = inboundLifecycle
            .runMessage(
              lease,
              msg.id,
              (id) => dedup.isDuplicate(id),
              (id) => dedup.markSeen(id),
              () => handleMessage(msg, opts, lease, connectedClient),
            )
            .catch((err) => {
              if (inboundLifecycle.isCancellation(err, lease)) {
                logger.debug(
                  { msgId: msg.id },
                  'Discord inbound callback cancelled',
                );
              }
            });
          return inboundLifecycle.track(task);
        });

        // Guild create (bot added to a new server) — log only, don't register
        // phantom JID since our JIDs are channel-level (discord:{channelId}),
        // not guild-level. Channels will auto-register on first message.
        discordClient.on(Events.GuildCreate, (guild) => {
          logger.info(
            { guildId: guild.id, guildName: guild.name },
            'Discord bot added to guild (channels auto-register on first message)',
          );
        });

        // Guild delete (bot removed from a server) — log only
        discordClient.on(Events.GuildDelete, (guild) => {
          logger.info({ guildId: guild.id }, 'Discord bot removed from guild');
        });

        // Login and wait for ClientReady before returning
        // (login() resolves before ClientReady fires, so isConnected()
        // would return false if we returned immediately after login)
        const readyPromise = new Promise<void>((resolve, reject) => {
          readyTimeout = setTimeout(() => {
            reject(new Error('Discord ClientReady timeout (15s)'));
          }, 15000);
          discordClient!.once(Events.ClientReady, () => {
            if (readyTimeout) clearTimeout(readyTimeout);
            readyTimeout = null;
            resolve();
          });
        });
        await discordClient.login(config.botToken);
        await readyPromise;
        return true;
      } catch (err) {
        if (readyTimeout) clearTimeout(readyTimeout);
        logger.error({ err }, 'Discord initial connection failed');
        if (inboundLifecycle.isCurrent(lease)) inboundLifecycle.invalidate();
        await inboundLifecycle.settle();
        const failedClient = discordClient;
        discordClient = null;
        if (failedClient) {
          try {
            failedClient.destroy();
          } catch (cleanupError) {
            logger.warn(
              { cleanupError },
              'Discord failed client cleanup threw',
            );
          }
        }
        return false;
      }
    },

    async disconnect(): Promise<void> {
      stopping = true;
      inboundLifecycle.invalidate();
      const currentClient = discordClient;
      await inboundLifecycle.settle();
      await ackReactions.clearAll();
      if (currentClient) {
        try {
          currentClient.destroy();
        } catch (err) {
          logger.debug({ err }, 'Error disconnecting Discord client');
        }
      }
      if (discordClient === currentClient) discordClient = null;
      readyFired = false;
      dedup.clear();
      lastMessageIds.clear();
      processingLock.dispose();
      logger.info('Discord bot disconnected');
    },

    sendMessage,

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
    ): Promise<void> {
      const channel = await resolveChannel(chatId);
      if (!channel) {
        logger.error(
          { chatId },
          'Discord sendImage: failed to resolve channel',
        );
        throw new Error(`Discord sendImage: unknown chat ${chatId}`);
      }

      const fname = fileName || `image.${mimeType.split('/')[1] || 'png'}`;
      const attachment = new AttachmentBuilder(imageBuffer, { name: fname });

      if (caption) {
        await channel.send({ content: caption, files: [attachment] });
      } else {
        await channel.send({ files: [attachment] });
      }
      logger.info({ chatId, fileName: fname }, 'Discord image sent');
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      const channel = await resolveChannel(chatId);
      if (!channel) {
        logger.error({ chatId }, 'Discord sendFile: failed to resolve channel');
        throw new Error(`Discord sendFile: unknown chat ${chatId}`);
      }

      let fileBuffer: Buffer;
      try {
        fileBuffer = await fs.readFile(filePath);
      } catch (err) {
        logger.error(
          { err, filePath },
          'Discord sendFile: failed to read file',
        );
        throw new Error(`Discord sendFile: failed to read file ${filePath}`);
      }

      if (fileBuffer.length === 0) {
        throw new Error('Discord sendFile: empty file');
      }

      const attachment = new AttachmentBuilder(fileBuffer, { name: fileName });
      await channel.send({ files: [attachment] });
      logger.info({ chatId, fileName }, 'Discord file sent');
    },

    async setTyping(chatId: string, isTyping: boolean): Promise<void> {
      if (!isTyping) return;
      try {
        const channel = await resolveChannel(chatId);
        if (channel) {
          await channel.sendTyping();
        }
      } catch (err) {
        logger.debug({ err, chatId }, 'Discord setTyping failed');
      }
    },

    clearAckReaction(chatId: string, inputMessageId: string): Promise<void> {
      return ackReactions.clear(processingIndicatorKey(chatId, inputMessageId));
    },

    isConnected(): boolean {
      return discordClient !== null && !stopping && readyFired;
    },

    getLastMessageId(chatId: string): string | undefined {
      return lastMessageIds.get(chatId);
    },

    async createStreamingSession(
      chatId: string,
      onCardCreated?: (messageId: string) => void,
    ): Promise<
      | import('./discord-streaming-edit.js').DiscordStreamingEditController
      | undefined
    > {
      const channel = await resolveChannel(chatId);
      if (!channel) return undefined;

      const { DiscordStreamingEditController } =
        await import('./discord-streaming-edit.js');
      return new DiscordStreamingEditController(
        channel as TextChannel | DMChannel,
        {
          onCardCreated,
          fallbackSend: (text: string) => sendMessage(chatId, text),
        },
      );
    },

    async getChannelHistory(
      chatId: string,
      opts: DiscordHistoryOpts = {},
    ): Promise<DiscordHistoryMessage[]> {
      const channel = await resolveChannel(chatId);
      if (!channel) {
        throw new Error(`Discord getChannelHistory: unknown chat ${chatId}`);
      }

      // Discord API caps fetch at 100 messages per request.
      const limit = Math.max(1, Math.min(opts.limit ?? 50, 100));
      const fetchOpts: { limit: number; before?: string; after?: string } = {
        limit,
      };
      if (opts.before) fetchOpts.before = opts.before;
      if (opts.after) fetchOpts.after = opts.after;

      const collection = await channel.messages.fetch(fetchOpts);
      // Collection is keyed by snowflake; sort newest-first → oldest-first for readability.
      const messages = Array.from(collection.values()).sort(
        (a, b) => a.createdTimestamp - b.createdTimestamp,
      );

      return messages.map((m) => ({
        id: m.id,
        authorId: m.author.id,
        authorName: m.author.username,
        authorBot: m.author.bot,
        content: m.content,
        timestamp: m.createdAt.toISOString(),
        attachments: Array.from(m.attachments.values()).map((a) => ({
          name: a.name ?? 'attachment',
          url: a.url,
          size: a.size,
          contentType: a.contentType ?? undefined,
        })),
        replyToId: m.reference?.messageId ?? undefined,
        edited: m.editedTimestamp !== null,
      }));
    },

    async getChannelInfo(chatId: string): Promise<DiscordChannelInfo> {
      const channel = await resolveChannel(chatId);
      if (!channel) {
        throw new Error(`Discord getChannelInfo: unknown chat ${chatId}`);
      }

      // DM
      if (channel.type === ChannelType.DM) {
        const dm = channel as DMChannel;
        return {
          id: dm.id,
          type: 'dm',
          name: dm.recipient?.username
            ? `DM: ${dm.recipient.username}`
            : `DM: ${dm.recipientId ?? 'unknown'}`,
          recipientId: dm.recipientId ?? undefined,
          recipientName: dm.recipient?.username,
        };
      }

      // Map ChannelType numeric enum to our friendlier labels.
      const channelTypeNumber = channel.type as number;
      let typeLabel: DiscordChannelInfo['type'] = 'guild_other';
      if (channelTypeNumber === ChannelType.GuildText) typeLabel = 'guild_text';
      else if (channelTypeNumber === ChannelType.GuildAnnouncement)
        typeLabel = 'guild_news';
      else if (channelTypeNumber === ChannelType.GuildVoice)
        typeLabel = 'guild_voice';
      else if (
        channelTypeNumber === ChannelType.PublicThread ||
        channelTypeNumber === ChannelType.PrivateThread ||
        channelTypeNumber === ChannelType.AnnouncementThread
      )
        typeLabel = 'guild_thread';

      const guildChannel = channel as TextChannel | NewsChannel;
      return {
        id: guildChannel.id,
        type: typeLabel,
        name: guildChannel.name,
        topic:
          'topic' in guildChannel
            ? (guildChannel.topic ?? undefined)
            : undefined,
        nsfw: 'nsfw' in guildChannel ? guildChannel.nsfw : undefined,
        guildId: guildChannel.guildId,
        parentId: guildChannel.parentId ?? undefined,
      };
    },

    async getGuildInfo(chatId: string): Promise<DiscordGuildInfo | null> {
      const channel = await resolveChannel(chatId);
      if (!channel) {
        throw new Error(`Discord getGuildInfo: unknown chat ${chatId}`);
      }

      // DMs do not belong to a guild
      if (channel.type === ChannelType.DM) return null;

      const guild = (channel as TextChannel | NewsChannel).guild;
      if (!guild) return null;

      // Refresh guild data to get current memberCount where possible
      const fresh = await guild.fetch();
      return {
        id: fresh.id,
        name: fresh.name,
        description: fresh.description ?? undefined,
        ownerId: fresh.ownerId,
        memberCount: fresh.memberCount,
        iconUrl: fresh.iconURL({ size: 256 }) ?? undefined,
        createdAt: fresh.createdAt.toISOString(),
      };
    },
  };

  return connection;
}
