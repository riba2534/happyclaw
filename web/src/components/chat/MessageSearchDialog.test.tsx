// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Message } from '@/stores/chat';
import { MessageSearchDialog } from './MessageSearchDialog';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const jump = vi.fn();
const close = vi.fn();
const loadMore = vi.fn<() => Promise<boolean>>();
const question: Message = {
  id: 'question',
  chat_jid: 'web:main#agent:s',
  sender: 'person',
  sender_name: '用户',
  content: '如何运行测试',
  timestamp: '2026-12-01T00:02:00Z',
  is_from_me: false,
};

beforeEach(() => {
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.resetAllMocks();
});

async function render(messages: Message[], hasMore = false) {
  await act(async () => {
    root.render(
      <MessageSearchDialog
        open
        messages={messages}
        hasMore={hasMore}
        onLoadMore={loadMore}
        onClose={close}
        onJump={jump}
      />,
    );
  });
  return document.querySelector<HTMLInputElement>('[role="combobox"]')!;
}

async function search(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const options = () => document.querySelectorAll<HTMLElement>('[role="option"]');

test('opens on questions and lets the keyboard jump to a matching reply', async () => {
  const input = await render([
    question,
    { ...question, id: 'answer', is_from_me: true, content: '运行 npm test' },
    { ...question, id: 'second', content: '运行多久' },
  ]);
  expect(options()).toHaveLength(2);
  expect(options()[0].textContent).toContain('运行多久');
  expect(options()[0].querySelector('time')?.textContent).toMatch(
    /\d\d\/\d\d \d\d:\d\d/,
  );
  await search(input, '运行');
  expect(document.querySelectorAll('mark')).toHaveLength(3);
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        isComposing: true,
      }),
    );
  });
  expect(jump).not.toHaveBeenCalled();
  for (const key of ['ArrowDown', 'Enter']) {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  }
  expect(jump).toHaveBeenCalledWith('answer');
  expect(close).not.toHaveBeenCalled();
});

test('keeps the search active while explicitly loading an earlier page', async () => {
  let finish: (ok: boolean) => void;
  loadMore.mockReturnValue(
    new Promise<boolean>((resolve) => {
      finish = resolve;
    }),
  );
  const input = await render([question], true);
  await search(input, '早期');
  expect(options()).toHaveLength(0);
  expect(loadMore).not.toHaveBeenCalled();
  const load = document.querySelector<HTMLButtonElement>('button')!;
  expect(load.textContent).toBe('加载更早的消息');
  await act(async () => load.click());
  expect(load.disabled).toBe(true);
  await act(async () => finish(false));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    '加载失败',
  );
  expect(load.disabled).toBe(false);
  expect(input.value).toBe('早期');
  loadMore.mockResolvedValueOnce(true);
  await act(async () => load.click());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await render([{ ...question, id: 'old', content: '早期记录' }, question]);
  expect(input.value).toBe('早期');
  expect(options()).toHaveLength(1);
  await act(async () => options()[0].click());
  expect(jump).toHaveBeenCalledWith('old');
  expect(loadMore).toHaveBeenCalledTimes(2);
});

test('mounts a small first batch and still finds matches outside it', async () => {
  const messages = Array.from({ length: 250 }, (_, index) => ({
    ...question,
    id: String(index),
    content: `记录 #${index}`,
  }));
  const input = await render(messages);
  const initialCount = options().length;
  expect(initialCount).toBeLessThan(50);
  const showMore = document.querySelector<HTMLButtonElement>('button')!;
  expect(showMore.textContent).toBe('显示更多结果');
  await act(async () => showMore.click());
  expect(options().length).toBeGreaterThan(initialCount);
  await search(input, '#0');
  expect(options()).toHaveLength(1);
  expect(options()[0].textContent).toContain('记录 #0');
  await search(input, '');
  expect(options()).toHaveLength(initialCount);
});
