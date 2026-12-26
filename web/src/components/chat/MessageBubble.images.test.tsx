// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';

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

const shareDialog = vi.hoisted(() => vi.fn((_props: unknown) => null));
vi.mock('./ShareImageDialog', () => ({ ShareImageDialog: shareDialog }));

const { MessageBubble } = await import('./MessageBubble');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  storage.clear();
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

describe('a picture sent with send_image', () => {
  const PICTURE = {
    type: 'image',
    data: 'iVBORw0KGgo=',
    mimeType: 'image/png',
  };
  const writeText = vi.fn(async (_text: string) => {});

  async function renderSent(
    content: string,
    attachment: object = PICTURE,
    from: object = { is_from_me: true, sender: 'happyclaw-agent' },
  ): Promise<HTMLElement> {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <MessageBubble
          showTime={false}
          message={{
            id: 'm2',
            chat_jid: 'web:alpha#agent:s1',
            sender: 'happyclaw-agent',
            sender_name: 'HappyClaw',
            content,
            timestamp: '2026-12-01T00:00:00.000Z',
            is_from_me: true,
            attachments: JSON.stringify([attachment]),
            ...from,
          }}
        />,
      );
    });
    return container;
  }
  const click = (container: HTMLElement, label: string) =>
    act(async () =>
      container
        .querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
        .click(),
    );

  test('does not repeat its name under the picture', async () => {
    const container = await renderSent('[图片: chart [v2].png]');
    expect(container.querySelector('img[src^="data:"]')).toBeTruthy();
    expect(container.textContent).not.toContain('chart');
  });

  test('keeps its caption, and copying still names it', async () => {
    const content = '[图片: chart.png]\n本季度走势 [图片: 见附录]';
    const container = await renderSent(content);
    expect(container.textContent).toContain('本季度走势 [图片: 见附录]');
    expect(container.textContent).not.toContain('chart.png');
    await click(container, '复制消息');
    expect(writeText).toHaveBeenCalledWith(content);
  });

  test('is in the share image, which leaves the name out', async () => {
    const container = await renderSent('[图片: chart.png]\n本季度走势');
    await click(container, '生成分享图片');
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(shareDialog.mock.calls.at(-1)![0]).toMatchObject({
      images: ['data:image/png;base64,iVBORw0KGgo='],
      message: { content: '本季度走势' },
    });
  });

  test('keeps its name when the picture is gone', async () => {
    const container = await renderSent('[图片: chart.png]', {
      type: 'image',
      unavailable: true,
    });
    expect(container.textContent).toContain('[图片: chart.png]');
  });

  test.each(['chat', 'compact'] as const)(
    'a received picture keeps the path it was saved under (%s)',
    async (mode) => {
      storage.set('happyclaw-display-mode:guest', mode);
      const container = await renderSent('[图片: downloads/a.png]', PICTURE, {
        is_from_me: false,
        sender: 'user-1',
      });
      expect(container.textContent).toContain('[图片: downloads/a.png]');
    },
  );
});
