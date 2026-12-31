import { expect, test } from '@playwright/test';

const HARNESS = '/tests/e2e/chat-render-harness.html?scenario=files';

test.describe('file preview and direct download E2E', () => {
  test('send_file cards: previewable PDF previews on body click and downloads on button; zip downloads directly', async ({
    page,
  }) => {
    await page.goto(HARNESS);
    await expect(page.locator('[data-hc-chat-view]')).toBeVisible();

    // 1. Previewable PDF card: right button downloads directly without opening preview
    const pdfDownloadBtn = page
      .locator('[data-hc-file-download-trigger]')
      .first();
    await expect(pdfDownloadBtn).toBeVisible();
    const pdfDownloadPromise = page.waitForEvent('download');
    await pdfDownloadBtn.click();
    expect((await pdfDownloadPromise).suggestedFilename()).toBe(
      '2026-Q4-季度复盘报告.pdf',
    );
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // 2. Previewable PDF card: body click opens PdfPreview with new-tab link + download button
    const pdfPreviewBtn = page
      .locator('[data-hc-file-preview-trigger]')
      .first();
    await pdfPreviewBtn.click();
    const pdfDialog = page.getByRole('dialog', {
      name: '2026-Q4-季度复盘报告.pdf',
    });
    await expect(pdfDialog).toBeVisible();
    await expect(
      pdfDialog.getByRole('link', { name: '在新标签页打开' }),
    ).toHaveAttribute('target', '_blank');
    await pdfDialog.getByRole('button', { name: '关闭预览' }).click();
    await expect(pdfDialog).toHaveCount(0);

    // 3. Non-previewable ZIP card: whole card triggers direct download
    const zipCard = page.getByRole('link', {
      name: '下载文件 happyclaw-release-bundle-v2.zip',
    });
    await expect(zipCard).toBeVisible();
    const zipDownloadPromise = page.waitForEvent('download');
    await zipCard.click();
    expect((await zipDownloadPromise).suggestedFilename()).toBe(
      'happyclaw-release-bundle-v2.zip',
    );
  });

  test('Markdown, CSV table, JSON pretty-print, and code highlight previews work end-to-end', async ({
    page,
  }) => {
    await page.goto(HARNESS);
    await expect(page.locator('[data-hc-chat-view]')).toBeVisible();

    // Markdown link -> rendered preview + source toggle
    await page.getByRole('link', { name: '2026-Q4-复盘.md' }).click();
    const mdDialog = page.getByRole('dialog', { name: '2026-Q4-复盘.md' });
    await expect(mdDialog).toBeVisible();
    await expect(mdDialog.locator('[data-hc-markdown-preview]')).toContainText(
      '2026 Q4 核心指标复盘',
    );
    await mdDialog.getByRole('button', { name: '源码' }).click();
    await expect(mdDialog.locator('[data-hc-code-preview]')).toContainText(
      '# 2026 Q4 核心指标复盘',
    );
    await mdDialog.getByRole('button', { name: '关闭预览' }).click();
    await expect(mdDialog).toHaveCount(0);

    // CSV link -> table preview + raw source toggle + direct download inside preview
    await page.getByRole('link', { name: 'Q4-指标明细.csv' }).click();
    const csvDialog = page.getByRole('dialog', { name: 'Q4-指标明细.csv' });
    await expect(csvDialog).toBeVisible();
    await expect(csvDialog.locator('[data-hc-csv-preview]')).toContainText(
      '共 3 行 × 4 列',
    );
    await expect(csvDialog.locator('table')).toContainText('96.4%');
    await csvDialog.getByRole('button', { name: '源码' }).click();
    await expect(csvDialog.locator('[data-hc-csv-preview]')).toHaveCount(0);
    await expect(csvDialog.locator('[data-hc-code-preview]')).toContainText(
      '对话流,18,96.4%,已上线',
    );
    const csvDownload = page.waitForEvent('download');
    await csvDialog.getByRole('button', { name: '下载原文件' }).click();
    expect((await csvDownload).suggestedFilename()).toBe('Q4-指标明细.csv');
    await csvDialog.getByRole('button', { name: '关闭预览' }).click();
    await expect(csvDialog).toHaveCount(0);

    // JSON link -> auto pretty-printed + raw toggle
    await page.getByRole('link', { name: 'metrics.json' }).click();
    const jsonDialog = page.getByRole('dialog', { name: 'metrics.json' });
    await expect(jsonDialog).toBeVisible();
    await expect(jsonDialog.locator('[data-hc-code-preview]')).toContainText(
      '"csvTable": true',
    );
    await jsonDialog.getByRole('button', { name: '原样' }).click();
    await expect(jsonDialog.locator('[data-hc-code-preview]')).toContainText(
      '{"quarter":"2026-Q4"',
    );
    await jsonDialog.getByRole('button', { name: '关闭预览' }).click();
    await expect(jsonDialog).toHaveCount(0);

    // TypeScript code link -> syntax-highlighted code with line numbers
    await page.getByRole('link', { name: 'preview-sample.ts' }).click();
    const codeDialog = page.getByRole('dialog', { name: 'preview-sample.ts' });
    await expect(codeDialog).toBeVisible();
    await expect(codeDialog.locator('code.hljs')).toContainText(
      'export interface PreviewSummary',
    );
    await codeDialog.getByRole('button', { name: '关闭预览' }).click();
    await expect(codeDialog).toHaveCount(0);

    // Inline direct download button next to Office link skips preview and downloads directly
    const inlineDownload = page.waitForEvent('download');
    await page
      .getByRole('button', { name: '直接下载 Q4-指标汇总表.xlsx' })
      .click();
    expect((await inlineDownload).suggestedFilename()).toBe(
      'Q4-指标汇总表.xlsx',
    );
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('system back closes the open preview and stays in the chat', async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, 'useBackDismiss is phone-only');
    await page.goto(HARNESS);
    const url = page.url();
    for (const name of ['2026-Q4-复盘.md', 'Q4-指标汇总表.xlsx']) {
      await page.getByRole('link', { name }).click();
      await expect(page.getByRole('dialog', { name })).toBeVisible();
      await page.goBack();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(page.url()).toBe(url);
      await expect(page.locator('[data-hc-chat-view]')).toBeVisible();
    }
  });

  test('a deleted file says so, whatever would have shown it', async ({
    page,
  }) => {
    await page.goto(HARNESS);
    for (const name of ['gone.png', 'gone.pdf', 'gone.mp4', 'gone.mp3']) {
      await page.getByRole('link', { name, exact: true }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('文件不存在或已被移除');
      await expect(
        dialog.getByRole('button', { name: '下载原文件' }).first(),
      ).toBeVisible();
      await expect(dialog.locator('iframe, video, audio')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
  });

  test('a table keeps its header at the top while its rows scroll', async ({
    page,
  }) => {
    await page.goto(HARNESS);
    await page.getByRole('link', { name: 'wide.csv' }).click();
    const pane = page.getByTestId('workspace-file-preview-scroll');
    const header = pane.locator('thead');
    await expect(header).toBeVisible();
    await pane.evaluate((element) => element.scrollTo(300, 1500));
    const paneBox = (await pane.boundingBox())!;
    const headerBox = (await header.boundingBox())!;
    expect(Math.abs(headerBox.y - paneBox.y)).toBeLessThan(2);
    // Not under the fade that marks more rows above.
    await expect(page.getByTestId('scroll-edge-above')).toHaveAttribute(
      'data-visible',
      'true',
    );
    expect(
      await header.evaluate((element) => {
        document.querySelector<HTMLElement>(
          '[data-testid="scroll-edge-affordance"]',
        )!.style.pointerEvents = 'auto';
        const { top, height } = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(window.innerWidth / 2, top + height / 2),
        );
      }),
    ).toBe(true);
    // One pane scrolls both ways, and the header goes sideways with its rows.
    expect(await pane.evaluate((element) => element.scrollLeft)).toBe(300);
    const left = (cell: string) =>
      pane.locator(cell).evaluate((el) => el.getBoundingClientRect().left);
    expect(await left('thead th:nth-child(5)')).toBeCloseTo(
      await left('tbody tr:nth-child(60) td:nth-child(5)'),
      0,
    );
  });

  test('nothing covers the download button of a file that has no preview', async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, 'Desktop opens non-previewable links directly');
    await page.goto(HARNESS);
    await page.getByRole('link', { name: 'bundle.zip', exact: true }).click();
    const button = page
      .getByRole('dialog')
      .getByRole('button', { name: '下载原文件' });
    await expect(button).toBeVisible();
    const covered = await button.evaluate((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return [top + 2, (top + bottom) / 2, bottom - 2].filter(
        (y) =>
          !element.contains(document.elementFromPoint((left + right) / 2, y)),
      );
    });
    expect(covered).toEqual([]);
  });

  test('native attachment download preflights with HEAD and streams via browser without GET fetch', async ({
    page,
  }) => {
    const payload = Buffer.from('HAPPYCLAW-NATIVE-STREAM-PAYLOAD-1234567890');
    const seen: Array<{ method: string; resourceType: string }> = [];

    await page.route('**/files/download/**', async (route) => {
      const req = route.request();
      seen.push({ method: req.method(), resourceType: req.resourceType() });
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="native-stream.bin"',
        'Content-Length': String(payload.byteLength),
      };
      if (req.method() === 'HEAD') {
        await route.fulfill({ status: 200, headers, body: '' });
        return;
      }
      await route.fulfill({ status: 200, headers, body: payload });
    });

    await page.goto(HARNESS);
    const downloadPromise = page.waitForEvent('download');
    await page
      .getByRole('button', { name: '直接下载 native-stream.bin' })
      .click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('native-stream.bin');
    // Native streaming download uses the server URL directly (never a blob: URL).
    expect(download.url()).toContain('/files/download/');
    expect(download.url().startsWith('blob:')).toBe(false);

    // Only the HEAD preflight ran through JS fetch; GET was handed to the browser.
    expect(seen).toEqual([{ method: 'HEAD', resourceType: 'fetch' }]);
  });

  test('downloading a deleted file shows Chinese error toast without navigating away', async ({
    page,
  }) => {
    await page.goto(HARNESS);
    const beforeUrl = page.url();
    await page.getByRole('button', { name: '直接下载 gone.pdf' }).click();

    await expect(page.getByText('文件不存在或已被移除')).toBeVisible();
    expect(page.url()).toBe(beforeUrl);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('reopening a text preview fetches fresh content immediately without stale client-side caching', async ({
    page,
  }) => {
    let version = 1;
    await page.route('**/files/content/**', async (route) => {
      const content =
        version === 1
          ? '# 缓存验证 v1\n\n首次读取内容。'
          : '# 缓存验证 v2\n\n已更新为最新版本。';
      await route.fulfill({
        status: 200,
        headers: {
          'Cache-Control': 'private, no-cache',
          ETag: `W/"etag-note-v${version}"`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content, size: content.length }),
      });
    });

    await page.goto(HARNESS);

    await page
      .getByRole('link', { name: 'etag-notes.md', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'etag-notes.md' });
    await expect(dialog.locator('[data-hc-markdown-preview]')).toContainText(
      '首次读取内容。',
    );
    await dialog.getByRole('button', { name: '关闭预览' }).click();
    await expect(dialog).toHaveCount(0);

    // Server updates the file -> reopening immediately shows the latest revision.
    version = 2;
    await page
      .getByRole('link', { name: 'etag-notes.md', exact: true })
      .click();
    await expect(dialog.locator('[data-hc-markdown-preview]')).toContainText(
      '已更新为最新版本。',
    );
  });

  test('large >30KB code file highlights asynchronously and >500-row CSV reports early-stop cap', async ({
    page,
  }) => {
    await page.goto(HARNESS);

    // >30KB TypeScript file -> deferred highlight settles to code.hljs with tail content.
    await page
      .getByRole('link', { name: 'large-module.ts', exact: true })
      .click();
    const codeDialog = page.getByRole('dialog', { name: 'large-module.ts' });
    await expect(codeDialog.locator('code.hljs')).toContainText(
      'deferred-highlight-ready',
    );
    await codeDialog.getByRole('button', { name: '关闭预览' }).click();
    await expect(codeDialog).toHaveCount(0);

    // 650-row CSV -> caps rendered rows at 500 while reporting exact total row count.
    await page
      .getByRole('link', { name: 'big-report.csv', exact: true })
      .click();
    const csvDialog = page.getByRole('dialog', { name: 'big-report.csv' });
    await expect(csvDialog.locator('[data-hc-csv-preview]')).toContainText(
      '已显示前 500 行（共 650 行），完整数据请下载原文件。',
    );
    expect(await csvDialog.locator('tbody tr').count()).toBe(500);
  });
});
