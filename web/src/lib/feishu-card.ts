import type { FeishuCardAttachment } from '../../../src/feishu-card-view';

/** Card metadata is already projected by the host; malformed old rows stay text. */
export function feishuCards(attachments?: string): FeishuCardAttachment[] {
  if (!attachments || !attachments.includes('feishu_card')) return [];
  try {
    const parsed: unknown = JSON.parse(attachments);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is FeishuCardAttachment =>
        item !== null &&
        typeof item === 'object' &&
        item.type === 'feishu_card' &&
        Number.isSafeInteger(item.revision) &&
        item.revision >= 0 &&
        Array.isArray(item.blocks),
    );
  } catch {
    return [];
  }
}

/** A slow history response must not roll back a newer card seen over WebSocket. */
export function hasNewerFeishuCard(
  existing?: string,
  incoming?: string,
): boolean {
  const oldCards = feishuCards(existing);
  if (!oldCards.length) return false;
  const nextCards = feishuCards(incoming);
  return oldCards.some((card, index) => {
    const next = card.messageId
      ? nextCards.find((item) => item.messageId === card.messageId)
      : nextCards[index];
    return !next || card.revision > next.revision;
  });
}
