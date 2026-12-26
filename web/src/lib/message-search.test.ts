import { describe, expect, test } from 'vitest';

import type { Message } from '../stores/chat';
import { indexMessages, searchMessages } from './message-search';

function message(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    chat_jid: 'web:main#agent:s',
    sender: 'user-1',
    sender_name: '用户',
    content: '原文',
    timestamp: '2026-12-01T03:00:00Z',
    is_from_me: false,
    ...overrides,
  };
}

describe('searching the visible transcript', () => {
  test('opens on questions in reverse display order and uses the queue release time', () => {
    const released = '2026-12-01T04:00:00Z';
    const entries = indexMessages([
      message('first'),
      message('reply', { is_from_me: true }),
      message('second', {
        delivery_status: 'released',
        delivery_updated_at: released,
      }),
    ]);
    expect(searchMessages(entries, '   ').map((hit) => hit.id)).toEqual([
      'second',
      'first',
    ]);
    const hits = searchMessages(entries, '原文');
    expect(hits.map((hit) => hit.id)).toEqual(['second', 'reply', 'first']);
    expect(hits[0].timestamp).toBe(released);
    expect(hits[1].reply).toBe(true);
  });

  test('excludes host inputs and notices, including historical row kinds', () => {
    const entries = indexMessages([
      message('overflow', { sender: '__system__', is_from_me: true }),
      message('quota', { sender: '__billing__', is_from_me: true }),
      message('automation', { source_kind: 'automation_prompt' }),
      // The server sends more source kinds than the Web type currently names.
      message('report', {
        source_kind: 'work_item_input' as Message['source_kind'],
      }),
      message('empty', { content: '  ' }),
    ]);
    expect(entries).toEqual([]);
  });

  test('finds the result of a retired scheduled task, not its prompt', () => {
    const entries = indexMessages([
      message('prompt', {
        source_kind: 'scheduled_task_prompt' as Message['source_kind'],
      }),
      message('result', {
        is_from_me: true,
        source_kind: 'scheduled_task_result' as Message['source_kind'],
      }),
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(['result']);
  });

  test('never quotes the folded reasoning of an older interrupted reply', () => {
    const folded = (summary: string, end = '\n\n</details>') =>
      `<details>\n<summary>${summary}</summary>\n\n先查\n账本${end}`;
    const interrupted = {
      is_from_me: true,
      source_kind: 'interrupt_partial',
      finalization_reason: 'interrupted',
    } as const;
    const entries = indexMessages([
      message('partial', {
        ...interrupted,
        content: folded('💭 Reasoning (已中断)') + '\n\n结论在此',
      }),
      message('only', { ...interrupted, content: folded('💭 Reasoning') }),
      message('cut', {
        ...interrupted,
        content: '开头\n\n' + folded('💭 Reasoning', ''),
      }),
      message('other', { is_from_me: true, content: folded('附录') }),
      // Shown as typed, so it can be found.
      message('question', { content: folded('💭 Reasoning') }),
    ]);
    expect(searchMessages(entries, '账本').map((hit) => hit.id)).toEqual([
      'question',
      'other',
    ]);
    expect(entries.find((entry) => entry.id === 'partial')?.text).toBe(
      '结论在此',
    );
    expect(entries.find((entry) => entry.id === 'cut')?.text).toBe('开头');
    expect(entries.some((entry) => entry.id === 'only')).toBe(false);
  });

  test('lists image-only questions without searching or copying attachment data', () => {
    const attachments = JSON.stringify([{ type: 'image', data: 'private' }]);
    const entries = indexMessages([
      message('photo', { content: '', attachments }),
    ]);
    expect(searchMessages(entries, '')[0].after).toBe('[附件]');
    expect(searchMessages(entries, 'private')).toEqual([]);
    expect(JSON.stringify(entries)).not.toContain('private');
  });

  test('matches literal text across whitespace and keeps the original case and nearby context', () => {
    const entries = indexMessages([
      message('answer', {
        is_from_me: true,
        source_kind: 'interrupt_partial',
        finalization_reason: 'interrupted',
        content: '前'.repeat(3000) + '代码 [C++]\nV2.0 后文\n\n---\n*已停止*',
      }),
    ]);
    expect(searchMessages(entries, '[c++] v2.0')).toMatchObject([
      {
        before: '…' + '前'.repeat(13) + '代码 ',
        match: '[C++] V2.0',
        after: ' 后文',
      },
    ]);
    expect(searchMessages(entries, '已停止')).toEqual([]);
    expect(searchMessages(entries, '.*')).toEqual([]);
  });

  test('bounds long pasted searches and keeps Unicode offsets intact', () => {
    const pasted = '正文'.repeat(50000);
    const entries = indexMessages([
      message('long', { content: 'İ ' + pasted }),
    ]);
    const [hit] = searchMessages(entries, pasted);
    expect(hit.before).toBe('İ ');
    expect(hit.match).toBe('正文'.repeat(50));
    expect(hit.after).toBe('…');
  });
});
