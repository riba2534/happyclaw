import type { FollowUpMode, NewMessage } from './types.js';

/**
 * No channel exposes a persistent composer mode switch. Ordinary messages
 * always follow the safe default queue. Only an explicit, host-parsed command
 * may request steer; replying to an Agent card is still an ordinary reply.
 */
export function resolveFollowUpMode(
  requestedMode: FollowUpMode | undefined,
): FollowUpMode {
  return requestedMode ?? 'queue';
}

/**
 * A batch in the order its Agent turn presents it. The cold reader reads in
 * arrival order, but inputs one queue release handed it (same released run
 * id) keep the order the queue gave them, "send now" first, in the places
 * they hold in the batch. Every other input keeps its place.
 */
export function inQueueOrder<T extends NewMessage>(messages: T[]): T[] {
  const releases = new Map<string, T[]>();
  for (const message of messages) {
    if (message.delivery_status !== 'released' || !message.delivery_run_id) {
      continue;
    }
    const release = releases.get(message.delivery_run_id);
    if (release) release.push(message);
    else releases.set(message.delivery_run_id, [message]);
  }
  for (const release of releases.values()) {
    release.sort(
      (a, b) =>
        (a.delivery_priority ?? 0) - (b.delivery_priority ?? 0) ||
        (a.ingest_sequence ?? 0) - (b.ingest_sequence ?? 0),
    );
  }
  return messages.map((message) =>
    message.delivery_status === 'released' && message.delivery_run_id
      ? releases.get(message.delivery_run_id)!.shift()!
      : message,
  );
}

/**
 * An input cancelled before it ran (a Feishu recall, `/break`, a withdrawn
 * queue entry). Its text stays in the database, but no reader of the history
 * shows it, like the Web timeline. A subsumed root is not cancelled: its text
 * reached the Agent with the forwarded note that covered it.
 */
export function isCancelledInput(message: {
  is_from_me: boolean | number;
  delivery_status?: string | null;
}): boolean {
  return !message.is_from_me && message.delivery_status === 'cancelled';
}

export type RuntimeControl =
  | { kind: 'steer'; text: string }
  | { kind: 'clear' }
  | { kind: 'break' }
  | { kind: 'fresh'; notes: string };

/**
 * Parse the small runtime control surface after the connector has structurally
 * proved the message may drive it -- a real Bot mention in groups, or a direct
 * conversation. Commands are deliberately case-sensitive, matching the
 * reference runtime: lookalikes and commands with extra `/break` arguments
 * remain ordinary input.
 */
export function parseRuntimeControl(input: {
  commandText: string;
  eligible: boolean;
  hasAttachments: boolean;
}): RuntimeControl | undefined {
  if (!input.eligible) return undefined;
  const commandText = input.commandText.trim();
  if (!input.hasAttachments && commandText === '/clear') {
    return { kind: 'clear' };
  }
  if (!input.hasAttachments && commandText === '/break') {
    return { kind: 'break' };
  }
  if (!input.hasAttachments) {
    const fresh = commandText.match(/^\/fresh(?:\s+([\s\S]*))?$/);
    if (fresh) {
      return { kind: 'fresh', notes: (fresh[1] ?? '').trim() };
    }
  }
  const followUp = commandText.match(/^\/steer\s+([\s\S]*\S)$/);
  if (!followUp) return undefined;
  return {
    kind: 'steer',
    text: followUp[1].trim(),
  };
}

/** Keep invalid/case-variant control lookalikes out of the generic IM command handler. */
export function isRuntimeControlLike(commandText: string): boolean {
  // `/queue` remains a lookalike only so legacy text bypasses the generic
  // slash-command interceptor and reaches the Agent as ordinary default-queued
  // input. It is intentionally not parsed as a runtime control above.
  return /^\/(?:queue|steer|break|clear|fresh)(?:\s|$)/i.test(
    commandText.trim(),
  );
}
