import type { Message } from '../stores/chat';
import { getPresentedMessageContent } from './message-presentation';
import { getMessageDisplayTimestamp } from './message-timeline';
import { isSyntheticInput } from './multitask';

interface SearchEntry {
  id: string;
  reply: boolean;
  timestamp: string;
  text: string;
  folded: string;
}

// Notices and retired scheduled tasks can also occur in older transcripts.
const NON_CHAT_SOURCES = new Set([
  'input_rejection_warning',
  'provider_fallback_notice',
  'scheduled_task_prompt',
  'scheduled_task_result',
]);

function singleLine(text: string) {
  return text.trim().replace(/\s+/g, ' ');
}

function searchText(text: string) {
  // Keep highlight offsets in the original string: İ lowercases to two code points.
  return text.replaceAll('İ', 'i').toLowerCase();
}

/** Visible transcript rows, newest first. Never index the attachment payload. */
export function indexMessages(messages: readonly Message[]): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (
      message.sender === '__system__' ||
      message.sender === '__billing__' ||
      isSyntheticInput(message.source_kind) ||
      NON_CHAT_SOURCES.has(message.source_kind ?? '')
    ) {
      continue;
    }
    const text =
      singleLine(getPresentedMessageContent(message)) ||
      (message.attachments && message.attachments !== '[]' ? '[附件]' : '');
    if (!text) continue;
    entries.push({
      id: message.id,
      reply: message.is_from_me,
      timestamp: getMessageDisplayTimestamp(message),
      text,
      folded: searchText(text),
    });
  }
  return entries;
}

/** One hit per message. With no query this doubles as a list of questions. */
export function searchMessages(entries: readonly SearchEntry[], input: string) {
  const query = searchText(singleLine(input));
  const hits = [];
  for (const { id, reply, timestamp, text, folded } of entries) {
    if (!query && reply) continue;
    const index = folded.indexOf(query);
    if (index < 0) continue;
    // Bound even a very long pasted line, without cutting a surrogate pair.
    const prefix = text
      .slice(Math.max(0, index - 16), index)
      .replace(/^[\uDC00-\uDFFF]/, '');
    const excerpt = text
      .slice(index, index + 100)
      .replace(/[\uD800-\uDBFF]$/, '');
    hits.push({
      id,
      reply,
      timestamp,
      before: (index > prefix.length ? '…' : '') + prefix,
      match: excerpt.slice(0, query.length),
      after:
        excerpt.slice(query.length) +
        (index + excerpt.length < text.length ? '…' : ''),
    });
  }
  return hits;
}
