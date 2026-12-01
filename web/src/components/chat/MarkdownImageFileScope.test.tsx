// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { toBase64Url, useFileStore } from '../../stores/files';
import { MarkdownRenderer } from './MarkdownRenderer';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const JID = 'web:test-ws#agent:session-1';
const BASE_JID = 'web:test-ws';
const IMAGE_PATH = 'out/chart.png';
const DOWNLOAD_URL = `/api/groups/${encodeURIComponent(BASE_JID)}/files/download/${toBase64Url(IMAGE_PATH)}`;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useFileStore.setState({ fileScope: {} });
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useFileStore.setState({ fileScope: {} });
});

async function renderMarkdown(content: string): Promise<void> {
  await act(async () => {
    root!.render(<MarkdownRenderer content={content} groupJid={JID} />);
  });
}

const image = () => container!.querySelector('img');

describe('Markdown image file scope', () => {
  test('reads a relative image from the worktree session, as links do', async () => {
    useFileStore.setState({ fileScope: { [BASE_JID]: 'wt-1' } });
    await renderMarkdown(`![图表](${IMAGE_PATH})\n\n[图表](${IMAGE_PATH})`);

    expect(image()?.getAttribute('src')).toBe(`${DOWNLOAD_URL}?agentId=wt-1`);
    expect(container!.querySelector('a')?.getAttribute('href')).toContain(
      '?agentId=wt-1',
    );
  });

  test('follows a file scope set after it rendered, past a failed load', async () => {
    await renderMarkdown(`![图表](${IMAGE_PATH})`);
    expect(image()?.getAttribute('src')).toBe(DOWNLOAD_URL);

    // The workspace directory has no such file.
    await act(async () => {
      image()!.dispatchEvent(new Event('error'));
    });
    expect(image()).toBeNull();
    expect(container!.textContent).toContain('图表');

    await act(async () => {
      useFileStore.getState().setFileScopeSession(BASE_JID, 'wt-1');
    });
    expect(image()?.getAttribute('src')).toBe(`${DOWNLOAD_URL}?agentId=wt-1`);
  });

  test('leaves images outside the workspace alone', async () => {
    useFileStore.setState({ fileScope: { [BASE_JID]: 'wt-1' } });
    await renderMarkdown('![远程](https://example.com/chart.png)');

    expect(image()?.getAttribute('src')).toBe('https://example.com/chart.png');
  });
});
