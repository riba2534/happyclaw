/**
 * What an escalation says: the question and the answer of one reply card,
 * read from the host's own records (never from the Feishu API, which a 3 s
 * callback cannot wait for).
 */
import { channelConversationJid } from './channel-address.js';
import { resolveStreamingCardRecoveryBody } from './channel-reliability-recovery.js';
import type {
  ChannelTurnRun,
  StreamingCardRecord,
} from './channel-reliability-store.js';
import { getAgent, getMessagePayload } from './db.js';

export interface EscalationSource {
  /** The input that started the turn (the last one of a batch). */
  questionMessageId: string;
  question: string;
  answer: string;
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}

/** Where the turn's messages are stored: its session, then the chat route. */
function conversationJids(
  card: Pick<StreamingCardRecord, 'sourceJid'>,
  turn: ChannelTurnRun,
): string[] {
  const agent = turn.agentId ? getAgent(turn.agentId) : undefined;
  return uniqueNonEmpty([
    agent ? `${agent.chat_jid}#agent:${agent.id}` : undefined,
    card.sourceJid,
    channelConversationJid(card.sourceJid),
  ]);
}

/**
 * The question and answer of a finished turn, or the reason they cannot be
 * found (the records outlive the card only for the retention window).
 */
export function resolveEscalationSource(
  card: StreamingCardRecord,
  turn: ChannelTurnRun,
): EscalationSource | { error: string } {
  const questionMessageId = turn.correlationId?.trim() ?? '';
  if (!questionMessageId) return { error: 'missing_input' };
  const answer = resolveStreamingCardRecoveryBody(card, turn).body.trim();
  if (!answer) return { error: 'missing_answer' };
  let question: string | undefined;
  for (const chatJid of conversationJids(card, turn)) {
    const payload = getMessagePayload(chatJid, questionMessageId);
    if (payload) {
      question = payload.content.trim();
      break;
    }
  }
  if (question === undefined) return { error: 'missing_question' };
  return {
    questionMessageId,
    // An attachment-only message has no text; the answer still carries meaning.
    question: question || '（无文字内容）',
    answer,
  };
}
