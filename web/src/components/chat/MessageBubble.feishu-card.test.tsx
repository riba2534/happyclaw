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
  if (root) await act(async () => root!.unmount());
  root = null;
  storage.clear();
  document.body.innerHTML = '';
});

test.each(['chat', 'compact'])(
  'a card appears once and updates in the %s message layout',
  async (mode) => {
    storage.set('happyclaw-display-mode:guest', mode);
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    const message = {
      id: 'card-1',
      chat_jid: 'web:alpha#agent:s1',
      sender: 'happyclaw-agent',
      sender_name: 'HappyClaw',
      content: '检索用正文，不应和卡片重复显示',
      timestamp: '2026-12-01T00:00:00.000Z',
      is_from_me: true,
      source_kind: 'sdk_send_message' as const,
    };
    const render = async (revision: number, label: string) => {
      await act(async () =>
        root!.render(
          <MessageBubble
            showTime={false}
            message={{
              ...message,
              attachments: JSON.stringify([
                {
                  type: 'feishu_card',
                  revision,
                  messageId: 'om_1',
                  title: '分析任务',
                  blocks: [{ type: 'button', label, disabled: revision > 1 }],
                },
                { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
                {
                  type: 'file',
                  path: 'reports/summary.csv',
                  name: 'summary.csv',
                  size: 20,
                },
              ]),
            }}
          />,
        ),
      );
    };
    await render(1, '等待确认');
    expect(container.querySelectorAll('[data-feishu-card]')).toHaveLength(1);
    expect(container.textContent).not.toContain(message.content);
    expect(container.querySelector('img[src^="data:"]')).toBeTruthy();
    expect(container.textContent).toContain('summary.csv');
    await render(2, '确认完成');
    expect(container.querySelectorAll('[data-feishu-card]')).toHaveLength(1);
    expect(container.textContent).toContain('确认完成');
    expect(container.textContent).not.toContain('等待确认');
  },
);
