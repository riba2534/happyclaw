// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

const storage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  get length() {
    return storage.size;
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
} satisfies Storage);

const { MessageBubble } = await import('./MessageBubble');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

test('an image the server lost says so, next to the ones it has', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <MessageBubble
        showTime={false}
        message={{
          id: 'm1',
          chat_jid: 'web:alpha#agent:s1',
          sender: 'user-1',
          sender_name: '我',
          content: '看图',
          timestamp: '2026-12-01T00:00:00.000Z',
          is_from_me: false,
          attachments: JSON.stringify([
            { type: 'image', unavailable: true, mimeType: 'image/png' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ]),
        }}
      />,
    );
  });
  expect(container.textContent).toContain('看图');
  expect(container.textContent).toContain('图片不可用');
  const sources = [...container.querySelectorAll('img')]
    .map((img) => img.getAttribute('src') ?? '')
    .filter((src) => src.startsWith('data:'));
  expect(sources).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
});
