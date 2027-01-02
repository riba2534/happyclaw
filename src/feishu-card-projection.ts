import { createHash } from 'node:crypto';

import { parseChannelAddress } from './channel-address.js';
import {
  getChannelOutboxItem,
  getChannelTurnRun,
  type ChannelChatProjection,
  type ChannelRouteSnapshot,
} from './channel-reliability-store.js';
import { ASSISTANT_NAME } from './config.js';
import {
  ensureChatExists,
  excludeMessageFromHistoryRecovery,
  getAgent,
  getMessagesByIds,
  getStoredAssistantCard,
  hasPendingFeishuCard,
  pendingFeishuCardProjections,
  runImmediateTransaction,
  storeMessageDirect,
  takePendingChatProjection,
  updateAssistantMessageBody,
} from './db.js';
import {
  normalizeFeishuCardForSend,
  type FeishuCapabilityRequest,
  type FeishuCardUpdate,
} from './feishu-capability.js';
import { feishuCardView } from './feishu-card-view.js';
import { logger } from './logger.js';
import type { NewMessage } from './types.js';

type Broadcast = (
  jid: string,
  message: NewMessage & { is_from_me: boolean },
) => void;

function cardId(accountId: string, messageId: string): string {
  return (
    'feishu-card:' +
    createHash('sha256')
      .update(JSON.stringify([accountId, messageId]))
      .digest('hex')
  );
}

/** Bind to the runner's verified namespace, never a JID supplied by the tool. */
export function feishuCardProjectionTarget(
  request: FeishuCapabilityRequest,
  route: ChannelRouteSnapshot,
  folder: string,
  agentId: string,
  turnId: string,
): ChannelChatProjection | undefined {
  const edit =
    request.operation === 'edit_message' && request.params?.card !== undefined;
  if (!edit && request.operation !== 'send_card') return;
  const agent = getAgent(agentId);
  if (!agent?.chat_jid || agent.group_folder !== folder) {
    throw new Error('No matching session for this Feishu card');
  }
  const chatJid = `${agent.chat_jid}#agent:${agentId}`;
  if (edit) {
    const rawId = request.params?.messageId;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    const original = getStoredAssistantCard(cardId(route.accountId, id));
    const owned = original
      ? original.chat_jid === chatJid && original.source_jid === route.sourceJid
      : hasPendingFeishuCard(route.accountId, id, chatJid, route.sourceJid);
    if (!owned) {
      throw new Error('Card is not bound to this Feishu session');
    }
  }
  return { chatJid, turnId };
}

function projectReceipt(itemId: string) {
  const pending = takePendingChatProjection(itemId);
  if (!pending) return;
  const { chatJid, turnId, providerWatermarkMs }: ChannelChatProjection =
    JSON.parse(pending);
  const item = getChannelOutboxItem(itemId);
  if (!item?.providerMessageId || !item.deliveredAt) return;
  const run = getChannelTurnRun(item.turnRunId);
  const agent = run?.agentId && getAgent(run.agentId);
  // A Session deleted or moved during downtime must not be recreated or
  // redirected to a workspace that now owns the native route.
  if (
    !agent ||
    chatJid !== `${agent.chat_jid}#agent:${agent.id}` ||
    run.accountId !== item.accountId ||
    run.sourceJid !== item.sourceJid
  )
    return;

  const messageId = item.providerMessageId;
  const id = cardId(item.accountId, messageId);
  const original = getStoredAssistantCard(id);
  const { operation, params } = item.payload as FeishuCapabilityRequest;
  const edit = operation === 'edit_message';
  if (edit) {
    if (
      !original ||
      original.chat_jid !== chatJid ||
      original.source_jid !== item.sourceJid ||
      typeof params?.messageId !== 'string' ||
      params.messageId.trim() !== messageId
    )
      return;
  } else if (operation !== 'send_card' || original) {
    // A duplicate create must never replace a later edit.
    return;
  }

  const { content, attachment } = feishuCardView(
    normalizeFeishuCardForSend(params?.card as Record<string, unknown>),
  );
  const attachments = JSON.stringify([
    {
      ...attachment,
      messageId,
      // Delivery time orders Chat messages, never Feishu versions.
      providerWatermarkMs: Math.max(
        original?.providerWatermarkMs ?? 0,
        providerWatermarkMs ?? 0,
      ),
      ...(edit ? { awaitingPatchVersion: true } : {}),
      revision: (original?.revision ?? 0) + 1,
    },
  ]);
  if (edit) {
    updateAssistantMessageBody(chatJid, id, content, attachments);
  } else {
    ensureChatExists(chatJid);
    storeMessageDirect(
      id,
      chatJid,
      'happyclaw-agent',
      ASSISTANT_NAME,
      content,
      item.deliveredAt,
      true,
      {
        sourceJid: item.sourceJid,
        attachments,
        meta: {
          turnId,
          sessionId: run.sessionId,
          sourceKind: 'sdk_send_message',
        },
      },
    );
    excludeMessageFromHistoryRecovery(chatJid, id);
  }
  return getMessagesByIds(chatJid, [id])[0];
}

/**
 * No provider calls here. The delivered receipt precedes the message commit,
 * so a crash or a full disk can only repeat the local work. Announce after
 * commit, including on recovery while the server is already running.
 */
export function flushFeishuCardProjections(
  broadcast: Broadcast,
  target?: { accountId: string; messageId: string },
): void {
  try {
    const blocked = new Set<string>();
    for (const row of pendingFeishuCardProjections(target)) {
      const id = cardId(row.account_id, row.provider_message_id);
      if (blocked.has(id)) continue;
      try {
        const message = runImmediateTransaction(() => projectReceipt(row.id));
        if (message) broadcast(message.chat_jid, message);
      } catch (err) {
        // Apply edits in receipt order, even after a transient write failure.
        blocked.add(id);
        logger.warn(
          { err, itemId: row.id },
          'Feishu card Chat projection failed',
        );
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Could not read pending Feishu card projections');
  }
}

/** Only refresh an existing receipt. Never infer a destination from today's mounts. */
export function applyObservedFeishuCardUpdate(
  accountId: string,
  update: FeishuCardUpdate,
  broadcast: Broadcast,
): { verifyRevision: number } | void {
  try {
    const { messageId, updatedAt, content, attachment } = update;
    const id = cardId(accountId, messageId);
    const message = runImmediateTransaction(() => {
      const original = getStoredAssistantCard(id);
      if (!original || !(updatedAt > original.providerWatermarkMs)) return;
      if (
        update.verifiedForRevision !== undefined &&
        update.verifiedForRevision !== original.revision
      )
        return;
      const source = parseChannelAddress(original.source_jid);
      if (
        !source ||
        source.externalChatId !== update.chatId ||
        (source.threadId && source.threadId !== update.threadId) ||
        (source.rootMessageId && source.rootMessageId !== update.rootId) ||
        pendingFeishuCardProjections({ accountId, messageId }).length
      )
        return;
      if (
        original.awaitingPatchVersion &&
        update.verifiedForRevision === undefined
      ) {
        return { verifyRevision: original.revision };
      }
      const { chat_jid: jid } = original;
      const attachments = JSON.stringify([
        {
          ...attachment,
          messageId,
          revision: original.revision + 1,
          providerWatermarkMs: updatedAt,
        },
      ]);
      updateAssistantMessageBody(jid, id, content, attachments);
      return getMessagesByIds(jid, [id])[0];
    });
    if (message && 'verifyRevision' in message) return message;
    if (message) broadcast(message.chat_jid, message);
  } catch (err) {
    logger.warn({ err }, 'Could not refresh observed Feishu card');
  }
}
