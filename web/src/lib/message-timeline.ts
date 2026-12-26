import { isSyntheticInput } from './multitask';

export interface TimelineMessageLike {
  id: string;
  timestamp: string;
  is_from_me: boolean;
  delivery_status?:
    | 'queued'
    | 'promoting'
    | 'released'
    | 'cancelled'
    | 'awaiting_companion'
    | 'subsumed'
    | null;
  delivery_updated_at?: string | null;
  delivery_run_id?: string | null;
}

export interface FollowUpTransitionLike {
  id: string;
  delivery_status: 'released' | 'cancelled';
  delivery_run_id?: string | null;
  delivery_updated_at: string;
}

const HIDDEN_FOLLOW_UP_STATUSES = new Set([
  'queued',
  'promoting',
  'cancelled',
  'subsumed',
]);

/**
 * Queued user inputs belong beside the composer until they actually start.
 * They should not appear in the durable transcript as if the agent had
 * already accepted them as a turn.
 */
export function isMessageVisibleInTimeline(
  message: TimelineMessageLike,
): boolean {
  return !(
    !message.is_from_me &&
    message.delivery_status &&
    HIDDEN_FOLLOW_UP_STATUSES.has(message.delivery_status)
  );
}

// Notices and the prompts of retired scheduled tasks can also occur in older
// transcripts. A task's result reads as an ordinary reply there, so it counts.
const NON_CHAT_SOURCES = new Set([
  'input_rejection_warning',
  'provider_fallback_notice',
  'scheduled_task_prompt',
]);

/** Chat search and session previews, matching getLatestMessagePreviewPerChat. */
export function isSearchableMessage(
  message: TimelineMessageLike & {
    sender: string;
    source_kind?: string | null;
  },
): boolean {
  return (
    isMessageVisibleInTimeline(message) &&
    message.sender !== '__system__' &&
    message.sender !== '__billing__' &&
    !isSyntheticInput(message.source_kind) &&
    !NON_CHAT_SOURCES.has(message.source_kind ?? '')
  );
}

/**
 * Once a follow-up is released, its execution time becomes its presentation
 * time. This places it immediately after the previous answer while preserving
 * the original send timestamp in storage for delivery/cursor semantics.
 */
export function getMessageDisplayTimestamp(
  message: TimelineMessageLike,
): string {
  if (
    !message.is_from_me &&
    message.delivery_status === 'released' &&
    message.delivery_updated_at
  ) {
    return message.delivery_updated_at;
  }
  return message.timestamp;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function orderMessagesForTimeline<T extends TimelineMessageLike>(
  messages: readonly T[],
): T[] {
  return messages
    .filter(isMessageVisibleInTimeline)
    .slice()
    .sort((left, right) => {
      // ISO timestamps and ids order correctly by code unit; locale-aware
      // comparison was several times slower on long histories.
      const leftTimestamp = getMessageDisplayTimestamp(left);
      const rightTimestamp = getMessageDisplayTimestamp(right);
      if (leftTimestamp === rightTimestamp) {
        return compareCodeUnits(left.id, right.id);
      }
      return compareCodeUnits(leftTimestamp, rightTimestamp);
    });
}

export function applyFollowUpTransition<T extends TimelineMessageLike>(
  messages: readonly T[],
  transition: FollowUpTransitionLike,
): T[] {
  let changed = false;
  const updated = messages.map((message) => {
    if (message.id !== transition.id) return message;
    if (
      message.delivery_status === transition.delivery_status &&
      message.delivery_run_id === (transition.delivery_run_id ?? null) &&
      message.delivery_updated_at === transition.delivery_updated_at
    ) {
      return message;
    }
    changed = true;
    return {
      ...message,
      delivery_status: transition.delivery_status,
      delivery_run_id:
        transition.delivery_run_id ?? message.delivery_run_id ?? null,
      delivery_updated_at: transition.delivery_updated_at,
    } as T;
  });
  return changed ? updated : (messages as T[]);
}

/**
 * Queued follow-ups can be edited before they run, and the edit lands only in
 * the queue. Carry the queue's content onto the hidden message rows so a
 * released row shows what was actually sent instead of the original text.
 * A row the server moved back into the queue (an input waiting for a
 * usage-limit reset) takes the queue's status and leaves the transcript
 * until it is released again.
 */
export function syncFollowUpContent<
  T extends TimelineMessageLike & {
    content: string;
    attachments?: string | null;
  },
>(
  messages: readonly T[],
  items: readonly {
    id: string;
    content: string;
    attachments?: string;
    delivery_status?: 'queued' | 'promoting';
  }[],
): T[] {
  if (items.length === 0 || messages.length === 0) return messages as T[];
  const byId = new Map(items.map((item) => [item.id, item]));
  let changed = false;
  const updated = messages.map((message) => {
    const item = byId.get(message.id);
    const status =
      item?.delivery_status && item.delivery_status !== message.delivery_status
        ? item.delivery_status
        : undefined;
    if (
      !item ||
      (!status &&
        message.content === item.content &&
        (item.attachments === undefined ||
          message.attachments === item.attachments))
    ) {
      return message;
    }
    changed = true;
    return {
      ...message,
      content: item.content,
      ...(item.attachments !== undefined
        ? { attachments: item.attachments }
        : {}),
      ...(status ? { delivery_status: status } : {}),
    } as T;
  });
  return changed ? updated : (messages as T[]);
}
