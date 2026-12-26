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
  }) => {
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
});
