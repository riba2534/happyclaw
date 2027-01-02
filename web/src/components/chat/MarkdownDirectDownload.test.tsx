// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { toBase64Url, useFileStore } from '../../stores/files';
import { DownloadError } from '../../utils/download';
import { FileAttachmentCard } from './FileAttachmentCard';
import { MarkdownRenderer } from './MarkdownRenderer';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
(
  window as unknown as {
    happyDOM: {
      settings: { navigation: { disableChildFrameNavigation: boolean } };
    };
  }
).happyDOM.settings.navigation.disableChildFrameNavigation = true;

const downloadFromUrlMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock('../../utils/download', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    downloadFromUrl: downloadFromUrlMock,
  };
});

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

const JID = 'web:test-ws#agent:session-1';
const BASE_JID = 'web:test-ws';

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const fetchMock = vi.fn();

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useFileStore.setState({ fileScope: {} });
  downloadFromUrlMock.mockReset();
  downloadFromUrlMock.mockResolvedValue(undefined);
  fetchMock.mockReset();
  toastError.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  document.body
    .querySelectorAll('[data-slot="dialog-overlay"], [role="dialog"]')
    .forEach((node) => node.remove());
  root = null;
  container = null;
  useFileStore.setState({ fileScope: {} });
  vi.unstubAllGlobals();
});

async function renderMarkdown(content: string): Promise<void> {
  await act(async () => {
    root!.render(<MarkdownRenderer content={content} groupJid={JID} />);
  });
}

describe('MarkdownLink direct download button & enhanced preview', () => {
  test('renders direct download button next to workspace relative file links', async () => {
    const filePath = 'outputs/季度报告.pdf';
    const expectedDownload = `/api/groups/${encodeURIComponent(BASE_JID)}/files/download/${toBase64Url(filePath)}`;
    await renderMarkdown(`[查看报告](${filePath})`);

    const btn = container!.querySelector<HTMLButtonElement>(
      'button[data-hc-direct-download]',
    );
    expect(btn).toBeTruthy();
    expect(btn?.getAttribute('aria-label')).toBe('直接下载 季度报告.pdf');

    await act(async () => {
      btn!.click();
    });

    expect(downloadFromUrlMock).toHaveBeenCalledWith(
      new URL(expectedDownload, window.location.href).href,
      '季度报告.pdf',
      expect.objectContaining({ nativeAttachment: true }),
    );
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  test('carries worktree fileScope agentId on direct download button', async () => {
    useFileStore.setState({ fileScope: { [BASE_JID]: 'wt-9' } });
    const filePath = 'exports/data.csv';
    const expectedDownload = `/api/groups/${encodeURIComponent(BASE_JID)}/files/download/${toBase64Url(filePath)}?agentId=wt-9`;
    await renderMarkdown(`[导出数据](${filePath})`);

    const btn = container!.querySelector<HTMLButtonElement>(
      'button[data-hc-direct-download]',
    );
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });

    expect(downloadFromUrlMock).toHaveBeenCalledWith(
      new URL(expectedDownload, window.location.href).href,
      'data.csv',
      expect.objectContaining({ nativeAttachment: true }),
    );
  });

  test('does not render direct download button for external URLs or in-page anchors', async () => {
    await renderMarkdown(
      '[外部文档](https://example.com/report.pdf) [页内](#section-1)',
    );
    expect(
      container!.querySelector('button[data-hc-direct-download]'),
    ).toBeNull();
  });

  test('clicking a workspace CSV link opens in-app table preview with download & raw toggle', async () => {
    const csvBody = '模块,耗时\n预览,12ms\n下载,8ms\n';
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ content: csvBody }),
    });
    await renderMarkdown('[指标](exports/metrics.csv)');

    const link = container!.querySelector('a')!;
    await act(async () => {
      link.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });

    const csvPreview = document.body.querySelector('[data-hc-csv-preview]');
    expect(csvPreview).toBeTruthy();
    expect(csvPreview?.textContent).toContain('模块');
    expect(csvPreview?.textContent).toContain('12ms');
    expect(csvPreview?.textContent).toContain('共 2 行 × 2 列');

    const rawToggle = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('源码'),
    );
    expect(rawToggle).toBeTruthy();
    await act(async () => {
      rawToggle!.click();
    });
    expect(document.body.querySelector('[data-hc-csv-preview]')).toBeNull();
  });

  const openLink = async (markdown: string): Promise<Element> => {
    await renderMarkdown(markdown);
    await act(async () => {
      container!
        .querySelector('a')!
        .dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
    });
    return document.body.querySelector('[role="dialog"]')!;
  };

  test.each(['exports/huge.csv', 'exports/huge.svg'])(
    'a file over the size limit (%s) offers the download and is not read another way',
    async (filePath) => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 413,
        json: async () => ({ code: 'FILE_TOO_LARGE' }),
      });
      const dialog = await openLink(`[导出](${filePath})`);
      expect(dialog.textContent).toContain('文件超过 10 MB');
      expect(dialog.textContent).toContain('下载原文件');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0][0])).toContain('/files/content/');
    },
  );

  test('a type the server does not read as text is not fetched from preview', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'File type not supported' }),
    });
    const dialog = await openLink('[笔记](notes/a.txt)');
    expect(dialog.textContent).toContain('暂不支持在线文本预览');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      'no answer',
      () => Promise.reject(new TypeError('Failed to fetch')),
      '网络连接失败',
    ],
    [
      'an answer cut off midway',
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new TypeError('network error')),
        }),
      '网络连接失败',
    ],
    [
      'an expired login',
      () => Promise.resolve({ ok: false, status: 401 }),
      '登录已过期',
    ],
    [
      'a server error',
      () => Promise.resolve({ ok: false, status: 500 }),
      '加载文件失败 (500)',
    ],
  ])('a text preview words %s in Chinese', async (_case, respond, message) => {
    fetchMock.mockImplementation(respond);
    const dialog = await openLink('[笔记](notes/a.txt)');
    expect(dialog.textContent).toContain(message);
    expect(dialog.textContent).not.toMatch(/failed|network|不支持/i);
  });

  test.each([
    [new TypeError('Failed to fetch'), '网络连接失败，请检查网络后重试'],
    [new DownloadError(401, 'Unauthorized'), '登录已过期，请重新登录'],
    [new DownloadError(404, 'File not found'), '文件不存在或已被移除'],
    [new DownloadError(500, 'Failed to download file'), '下载失败 (500)'],
  ])(
    'a download failing with %s is worded in Chinese',
    async (error, message) => {
      downloadFromUrlMock.mockRejectedValue(error);
      await renderMarkdown('[导出](exports/data.csv)');
      await act(async () => {
        container!
          .querySelector<HTMLButtonElement>('button[data-hc-direct-download]')!
          .click();
      });
      expect(toastError.mock.calls).toEqual([[message]]);
    },
  );

  describe('a file that cannot be shown', () => {
    const fail = (selector: string) =>
      act(async () => {
        document.body
          .querySelector(selector)!
          .dispatchEvent(new Event('error'));
      });
    const downloads = (dialog: Element) =>
      [...dialog.querySelectorAll('button')].filter((button) =>
        button.textContent?.includes('下载原文件'),
      );

    test.each([
      ['out/gone.png', '[data-hc-zoom-surface] img'],
      ['out/gone.mp4', 'video'],
      ['out/gone.mp3', 'audio'],
    ])('%s: a deleted file says so', async (filePath, media) => {
      fetchMock.mockResolvedValue({ ok: false, status: 404 });
      const dialog = await openLink(`[文件](${filePath})`);
      expect(fetchMock).not.toHaveBeenCalled();
      await fail(media);
      expect(fetchMock.mock.calls[0][1].method).toBe('HEAD');
      expect(dialog.querySelector(media)).toBeNull();
      expect(dialog.textContent).toContain('文件不存在或已被移除');
      expect(downloads(dialog)).toHaveLength(1);
    });

    test.each([
      ['out/raw.png', '[data-hc-zoom-surface] img', '图片无法显示'],
      ['out/raw.mkv', 'video', '浏览器无法播放'],
    ])(
      '%s: a file the browser cannot read says that',
      async (filePath, media, message) => {
        fetchMock.mockResolvedValue({ ok: true, status: 200 });
        const dialog = await openLink(`[文件](${filePath})`);
        await fail(media);
        expect(dialog.textContent).toContain(message);
      },
    );

    test('a PDF is checked first, so the frame never shows an error answer', async () => {
      let answer!: (response: unknown) => void;
      fetchMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const dialog = await openLink('[报告](out/gone.pdf)');
      expect(fetchMock.mock.calls[0][1].method).toBe('HEAD');
      expect(dialog.querySelector('iframe')).toBeNull();
      await act(async () => answer({ ok: false, status: 404 }));
      expect(dialog.querySelector('iframe')).toBeNull();
      expect(dialog.textContent).toContain('文件不存在或已被移除');
    });
  });

  test('a long log shows its start and says so', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ content: 'entry\n'.repeat(20_000) }),
    });
    const dialog = await openLink('[日志](run/server.log)');
    expect(dialog.textContent).toContain('已显示前 5000 行（共 20001 行）');
    expect(dialog.querySelector('pre')?.textContent?.split('\n')).toHaveLength(
      5_000,
    );
  });

  test('clicking a workspace JSON link pretty-prints by default', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ content: '{"ok":true,"count":3}' }),
    });
    await renderMarkdown('[配置](config/state.json)');

    const link = container!.querySelector('a')!;
    await act(async () => {
      link.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain('"count": 3');
    expect(dialog?.textContent).toContain('格式化');
    expect(dialog?.textContent).toContain('原样');
  });
});

describe('FileAttachmentCard', () => {
  test('previewable file opens preview on body click and direct-downloads on download trigger', async () => {
    const filePath = 'out/100% 报告.pdf';
    const expectedDownload = `/api/groups/${encodeURIComponent(BASE_JID)}/files/download/${toBase64Url(filePath)}?agentId=wt-2`;
    const expectedPreview = `/api/groups/${encodeURIComponent(BASE_JID)}/files/preview/${toBase64Url(filePath)}?agentId=wt-2`;

    await act(async () => {
      root!.render(
        <FileAttachmentCard
          file={{
            type: 'file',
            path: filePath,
            name: '100% 报告.pdf',
            size: 2048,
            agentId: 'wt-2',
          }}
          groupJid={BASE_JID}
        />,
      );
    });

    const card = container!.querySelector('[data-hc-file-attachment]');
    expect(card?.textContent).toContain('100% 报告.pdf');
    expect(card?.textContent).toContain('PDF');
    expect(card?.textContent).toContain('2.0 KB');
    expect(card?.textContent).toContain('out');

    // Click download trigger -> direct download without opening preview
    const downloadTrigger = container!.querySelector<HTMLAnchorElement>(
      'a[data-hc-file-download-trigger]',
    )!;
    expect(downloadTrigger.getAttribute('href')).toBe(expectedDownload);
    await act(async () => {
      downloadTrigger.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(downloadFromUrlMock).toHaveBeenCalledWith(
      new URL(expectedDownload, window.location.href).href,
      '100% 报告.pdf',
      expect.objectContaining({ nativeAttachment: true }),
    );
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Click preview trigger -> opens PdfPreview with open-in-new-tab link
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    const previewTrigger = container!.querySelector<HTMLButtonElement>(
      'button[data-hc-file-preview-trigger]',
    )!;
    await act(async () => {
      previewTrigger.click();
    });
    const iframe = document.body.querySelector('iframe');
    expect(iframe?.getAttribute('src')).toBe(expectedPreview);
    const openExternal = document.body.querySelector<HTMLAnchorElement>(
      'a[aria-label="在新标签页打开"]',
    );
    expect(openExternal?.getAttribute('href')).toBe(expectedPreview);
  });

  test('non-previewable archive card triggers direct download and respects modifier clicks', async () => {
    const expectedDownload = `/api/groups/${encodeURIComponent(BASE_JID)}/files/download/${toBase64Url('report.zip')}`;
    await act(async () => {
      root!.render(
        <FileAttachmentCard
          file={{
            type: 'file',
            path: 'report.zip',
            name: 'report.zip',
            size: 512,
          }}
          groupJid={BASE_JID}
        />,
      );
    });

    const card = container!.querySelector<HTMLAnchorElement>(
      'a[data-hc-file-attachment]',
    )!;
    const modEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    await act(async () => {
      card.dispatchEvent(modEvent);
    });
    expect(modEvent.defaultPrevented).toBe(false);
    expect(downloadFromUrlMock).not.toHaveBeenCalled();

    await act(async () => {
      card.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(downloadFromUrlMock).toHaveBeenCalledWith(
      new URL(expectedDownload, window.location.href).href,
      'report.zip',
      expect.objectContaining({ nativeAttachment: true }),
    );
  });
});
