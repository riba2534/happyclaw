import { describe, expect, test } from 'vitest';

import { mergeMessagesChronologically, type Message } from '../src/stores/chat';

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: 'message-1',
    chat_jid: 'web:main',
    sender: 'user',
    sender_name: 'User',
    content: 'before',
    timestamp: '2026-08-31T00:00:00.000Z',
    is_from_me: false,
    ...overrides,
  };
}

describe('chat message cursor preservation', () => {
  test('keeps a REST ingest sequence across a WebSocket update without one', () => {
    const merged = mergeMessagesChronologically(
      [message({ ingest_sequence: 10 })],
      [message({ content: 'updated over ws' })],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      content: 'updated over ws',
      ingest_sequence: 10,
    });
  });

  test('applies attachment-only changes without moving a message', () => {
    const original = message({
      attachments: '[{"type":"image","data":"old"}]',
      ingest_sequence: 10,
    });
    const changed = {
      ...original,
      attachments: '[{"type":"image","data":"new"}]',
    };
    expect(mergeMessagesChronologically([original], [changed])).toEqual([
      changed,
    ]);
  });

  test('a stale card response keeps the latest card and body while merging other metadata', () => {
    const attachment = (revision: number) =>
      JSON.stringify([
        { type: 'feishu_card', messageId: 'om_1', revision, blocks: [] },
      ]);
    const latest = message({
      attachments: attachment(3),
      content: '确认完成',
      ingest_sequence: 10,
    });
    const stale = message({
      attachments: attachment(1),
      content: '等待确认',
      token_usage: '{}',
    });
    const merged = mergeMessagesChronologically([latest], [stale]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      content: '确认完成',
      attachments: attachment(3),
      ingest_sequence: 10,
      token_usage: '{}',
    });
  });
});
