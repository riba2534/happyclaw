/**
 * The escalate button of Feishu reply cards: what a click does.
 *
 * The callback must answer within about three seconds, so the click only
 * checks, claims the request and returns a toast; the webhook call and the
 * reply under the card run afterwards. The webhook contract is documented in
 * docs/escalation-webhook.md.
 */
import crypto from 'node:crypto';

import {
  deliverChannelOutboxItem,
  type ChannelDeliveryOperationContext,
} from './channel-outbox-delivery.js';
import { stableChannelOutboxOrdinal } from './channel-outbox-runtime-scope.js';
import type {
  ChannelTurnRun,
  StreamingCardRecord,
} from './channel-reliability-store.js';
import {
  escalationAppliesToChat,
  type EscalationSettings,
} from './escalation-config.js';
import type { EscalationSource } from './escalation-source.js';
import {
  claimEscalation,
  completeEscalation,
  type EscalationRecord,
} from './escalation-store.js';
import {
  buildEscalationPayload,
  escalationIdempotencyKey,
  escalationReplyText,
  postEscalation,
  type EscalationFetch,
  type EscalationOutcome,
  type EscalationRequester,
} from './escalation-webhook.js';
import { feishuApplinkBaseUrl, type FeishuBrand } from './feishu-domain.js';
import { feishuMessageUuid } from './feishu-card-delivery.js';
import { logger } from './logger.js';

export type EscalationToastType = 'success' | 'warning' | 'info';

export interface EscalationToast {
  toast: { type: EscalationToastType; content: string };
}

function toast(type: EscalationToastType, content: string): EscalationToast {
  return { toast: { type, content } };
}

/** The contact fields the Feishu directory may add to a requester. */
export interface EscalationContact {
  union_id?: string;
  user_id?: string;
  email?: string;
  name?: string;
}

export interface EscalationWorkspace {
  folder: string;
  name: string;
  chatName?: string;
}

/** What the host contributes to the button of one Feishu account. */
export interface EscalationHostHooks {
  /** This account's webhook settings, read on every use (never cached). */
  getSettings(): EscalationSettings | null;
  /** Team mode owns replies in its groups; v1 does not mount the button there. */
  isTeamModeChat(chatJid: string): boolean;
  resolveWorkspace(chatJid: string): EscalationWorkspace | null;
}

export interface EscalationReplyInput {
  /** The card message the reply goes under. */
  cardMessageId: string;
  text: string;
  /** Stable Feishu request-dedup key of this one reply. */
  uuid: string;
  /** True for a card inside a topic. */
  replyInThread: boolean;
}

export interface EscalationHandlerDeps {
  /** Feishu account the connection serves (the Outbox/Inbox account id). */
  accountId: string;
  brand: FeishuBrand;
  getSettings(): EscalationSettings | null;
  isTeamModeChat(chatJid: string): boolean;
  /** The account-scoped JID of a chat, or null if it is not admitted. */
  admitChatJid(chatId: string): string | null;
  /** The group response audience (same rule as a message from the user). */
  isSenderAllowed(chatJid: string, openId: string): boolean;
  findCard(messageId: string): StreamingCardRecord | undefined;
  getTurn(turnRunId: string): ChannelTurnRun | undefined;
  resolveSource(
    card: StreamingCardRecord,
    turn: ChannelTurnRun,
  ): EscalationSource | { error: string };
  resolveWorkspace(chatJid: string): EscalationWorkspace | null;
  /** Best-effort directory lookup; failures resolve to {}. */
  resolveContact(openId: string): Promise<EscalationContact>;
  sendReply(input: EscalationReplyInput): Promise<{ messageId: string }>;
  fetchImpl?: EscalationFetch;
  now?: () => Date;
  requestTimeoutMs?: number;
}

export interface EscalationClickInput {
  cardMessageId: string;
  cardChatId?: string;
  operatorOpenId: string;
  operatorUserId?: string;
  operatorUnionId?: string;
}

export interface EscalationHandler {
  handleClick(input: EscalationClickInput): EscalationToast;
  /** Resolves once every request started by a click has settled (tests). */
  idle(): Promise<void>;
}

const REPLY_LEASE_MS = 90_000;
const REPLY_REPLAY_DELAY_MS = 1_000;

function cardChatId(card: StreamingCardRecord): string | null {
  return card.chatId && card.chatId.startsWith('oc_') ? card.chatId : null;
}

export function createEscalationHandler(
  deps: EscalationHandlerDeps,
): EscalationHandler {
  const running = new Set<Promise<void>>();
  const now = () => deps.now?.() ?? new Date();

  /** Posts the text under the card through the Outbox of the card's turn. */
  async function replyUnderCard(
    card: StreamingCardRecord,
    turn: ChannelTurnRun,
    record: EscalationRecord,
    text: string,
  ): Promise<void> {
    const cardMessageId = card.messageId;
    if (!cardMessageId) return;
    const stage = `${record.idempotencyKey}:a${record.attempts}:r${record.replySeq}`;
    const ordinal = stableChannelOutboxOrdinal(`escalation-reply:${stage}`);
    const result = await deliverChannelOutboxItem({
      provider: 'feishu',
      accountId: deps.accountId,
      sourceJid: turn.sourceJid,
      chatId: turn.chatId,
      rootId: turn.rootId,
      threadId: turn.threadId,
      turnRunId: turn.id,
      ordinal,
      kind: 'text',
      payload: { kind: 'escalation_reply', stage, text },
      idempotencyKey: `${turn.id}:escalation-reply:${stage}`,
      owner: `happyclaw:escalation:${process.pid}:${crypto.randomUUID()}`,
      leaseMs: REPLY_LEASE_MS,
      retryWaitPolicy: 'fail',
      replayUncertainOnce: { delayMs: REPLY_REPLAY_DELAY_MS },
      delivery: {
        mode: 'single',
        send: async ({ item }: ChannelDeliveryOperationContext) => {
          const sent = await deps.sendReply({
            cardMessageId,
            text,
            uuid: feishuMessageUuid(item.id),
            replyInThread: !!card.threadId,
          });
          return { providerMessageId: sent.messageId };
        },
      },
    });
    if (result.status !== 'delivered') {
      logger.warn(
        { status: result.status, error: result.error, stage },
        'Escalation reply was not delivered',
      );
    }
  }

  async function execute(
    card: StreamingCardRecord,
    turn: ChannelTurnRun,
    source: EscalationSource,
    settings: EscalationSettings,
    chatJid: string,
    chatId: string,
    claim: { record: EscalationRecord; attempt: number },
    click: EscalationClickInput,
  ): Promise<void> {
    const key = {
      accountId: deps.accountId,
      chatId,
      turnRunId: turn.id,
    };
    let outcome: EscalationOutcome;
    try {
      const contact = await deps.resolveContact(click.operatorOpenId);
      const requester: EscalationRequester = {
        open_id: click.operatorOpenId,
        ...(click.operatorUnionId || contact.union_id
          ? { union_id: click.operatorUnionId || contact.union_id }
          : {}),
        ...(click.operatorUserId || contact.user_id
          ? { user_id: click.operatorUserId || contact.user_id }
          : {}),
        ...(contact.email ? { email: contact.email } : {}),
        ...(contact.name ? { name: contact.name } : {}),
      };
      const workspace = deps.resolveWorkspace(chatJid);
      const payload = buildEscalationPayload({
        idempotencyKey: claim.record.idempotencyKey,
        requestedAt: now(),
        requester,
        chatId,
        chatName: workspace?.chatName,
        questionMessageId: source.questionMessageId,
        cardMessageId: card.messageId ?? '',
        link: `${feishuApplinkBaseUrl(deps.brand)}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`,
        workspace: {
          folder: workspace?.folder ?? '',
          name: workspace?.name ?? '',
        },
        question: source.question,
        answer: source.answer,
      });
      outcome = await postEscalation({
        endpoint: settings.endpoint,
        secret: settings.secret,
        payload,
        fetchImpl: deps.fetchImpl,
        timeoutMs: deps.requestTimeoutMs,
        now: () => now().getTime(),
      });
    } catch (error) {
      // Building the request failed before anything was sent; the secret and
      // the body are not part of this message.
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'Escalation request could not be built',
      );
      outcome = { kind: 'failed', reason: '请求构造失败' };
    }

    const recorded = completeEscalation(
      key,
      claim.attempt,
      outcome.kind === 'succeeded'
        ? {
            status: 'succeeded',
            url: outcome.url,
            chatId: outcome.chatId,
            message: outcome.message,
          }
        : {
            status: outcome.kind,
            error: outcome.reason,
            message: outcome.kind === 'failed' ? outcome.message : undefined,
          },
      now(),
    );
    logger.info(
      {
        chatId,
        turnRunId: turn.id,
        attempt: claim.attempt,
        outcome: outcome.kind,
        reason: outcome.kind === 'succeeded' ? undefined : outcome.reason,
        recorded,
      },
      'Escalation webhook finished',
    );
    // A newer attempt took the request over: it reports its own result.
    if (!recorded) return;
    await replyUnderCard(
      card,
      turn,
      claim.record,
      escalationReplyText(outcome),
    );
  }

  /** The stored result of a succeeded request, in the reply's words. */
  function replayText(record: EscalationRecord): string {
    return escalationReplyText({
      kind: 'succeeded',
      url: record.resultUrl ?? undefined,
      chatId: record.resultChatId ?? undefined,
      message: record.resultMessage ?? undefined,
    });
  }

  function track(task: Promise<void>): void {
    const tracked = task
      .catch((error) => {
        logger.error(
          { err: error instanceof Error ? error.message : String(error) },
          'Escalation task failed',
        );
      })
      .finally(() => running.delete(tracked));
    running.add(tracked);
  }

  return {
    handleClick(click: EscalationClickInput): EscalationToast {
      const settings = deps.getSettings();
      if (!click.operatorOpenId) {
        return toast('warning', '无法确认点击者身份。');
      }
      const card = deps.findCard(click.cardMessageId);
      const chatId = card ? cardChatId(card) : null;
      if (!card || !chatId) {
        return toast('warning', '找不到这条回复的来源，可能已过期。');
      }
      if (click.cardChatId && click.cardChatId !== chatId) {
        return toast('warning', '卡片与所在群不一致，已忽略。');
      }
      if (!escalationAppliesToChat(settings, chatId)) {
        return toast('warning', '这个群没有启用此功能。');
      }
      const chatJid = deps.admitChatJid(chatId);
      if (!chatJid) return toast('warning', '这个群当前不可用。');
      if (deps.isTeamModeChat(chatJid)) {
        return toast('warning', '该群已开启团队模式，暂不支持。');
      }
      if (!deps.isSenderAllowed(chatJid, click.operatorOpenId)) {
        return toast('warning', '你没有权限发起处理。');
      }
      if (card.status !== 'completed') {
        return toast('warning', '回复还没有结束，请稍后再试。');
      }
      const turn = deps.getTurn(card.turnRunId);
      if (!turn || turn.status !== 'completed') {
        return toast('warning', '找不到这条回复的来源，可能已过期。');
      }
      const source = deps.resolveSource(card, turn);
      if ('error' in source) {
        return toast('warning', '找不到这条回复的问题或回答，可能已过期。');
      }

      const claim = claimEscalation({
        accountId: deps.accountId,
        chatId,
        turnRunId: turn.id,
        idempotencyKey: escalationIdempotencyKey(
          deps.accountId,
          chatId,
          turn.id,
        ),
        requesterOpenId: click.operatorOpenId,
        now: now(),
      });
      if (claim.kind === 'in_progress') {
        return toast('info', '正在处理中，请稍候。');
      }
      if (claim.kind === 'replay') {
        track(
          replyUnderCard(card, turn, claim.record, replayText(claim.record)),
        );
        return toast('success', '已发起，结果见卡片下方的回复。');
      }
      track(
        execute(card, turn, source, settings, chatJid, chatId, claim, click),
      );
      return toast('info', '正在发起…');
    },

    async idle(): Promise<void> {
      while (running.size > 0) await Promise.all([...running]);
    },
  };
}
