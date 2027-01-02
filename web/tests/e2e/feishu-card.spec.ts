import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { Message } from '../../src/stores/chat';
import {
  CARD_TIME,
  analysisCard,
  cardMessage,
  chartsCard,
  interactionCard,
  userMessage,
  workflowStates,
} from './feishu-card-fixtures';

declare global {
  interface Window {
    feishuCardHarness: {
      deliver(message: Message): void;
      messages(): Message[];
      refresh(): Promise<void>;
    };
  }
}

const HARNESS = '/tests/e2e/chat-render-harness.html';

test.use({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });

async function mockHistory(page: Page, initial: Message[]) {
  let messages = initial;
  const writes: string[] = [];
  const reads: string[] = [];
  // Every API request stays in the browser test, including incidental composer
  // requests. The Vite proxy is never allowed to reach a local live server.
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'GET')
        writes.push(`${request.method()} ${url.pathname}`);
      if (url.pathname.endsWith('/messages')) {
        reads.push(url.search);
        const after = url.searchParams.get('afterSequence');
        const afterTime = url.searchParams.get('after');
        const ids = url.searchParams.getAll('messageId');
        const rows =
          ids.length > 0
            ? messages.filter((message) => ids.includes(message.id))
            : after !== null
              ? messages.filter(
                  (message) => (message.ingest_sequence ?? 0) > Number(after),
                )
              : afterTime
                ? messages.filter((message) => message.timestamp > afterTime)
                : [...messages].reverse();
        await route.fulfill({
          json: { messages: rows, hasMore: false, hasMoreAfter: false },
        });
        return;
      }
      if (url.pathname.endsWith('/model-selection')) {
        await route.fulfill({
          json: {
            selectedModelConfigId: 'official',
            selectedModel: 'opus',
            selectedEffort: null,
            default: { source: 'none', modelConfigId: null },
            options: [
              {
                id: 'official',
                name: 'Claude 官方',
                kind: 'official',
                model: 'opus',
                usable: true,
              },
            ],
          },
        });
        return;
      }
      await route.fulfill({
        status: 404,
        json: { error: 'Mock endpoint unavailable' },
      });
    },
  );
  return {
    set(next: Message[]) {
      messages = next;
    },
    writes,
    reads,
  };
}

async function open(page: Page, theme: 'light' | 'dark', compact = false) {
  await page.clock.setFixedTime(new Date('2027-01-02T02:12:00.000Z'));
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme });
  await page.goto(
    `${HARNESS}?scenario=feishu-cards&theme=${theme}&scheme=default${compact ? '&display=compact' : ''}`,
  );
  await expect(page.locator('[data-hc-chat-view]')).toBeVisible();
}

async function deliver(page: Page, message: Message) {
  await page.evaluate(
    (next) => window.feishuCardHarness.deliver(next),
    message,
  );
}

async function noOverflow(page: Page) {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
  const overflow = await page.locator('[data-feishu-card]').evaluate((card) => {
    const rect = card.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      viewport: document.documentElement.clientWidth,
      width: card.scrollWidth - card.clientWidth,
    };
  });
  expect(overflow.left).toBeGreaterThanOrEqual(0);
  expect(overflow.right).toBeLessThanOrEqual(overflow.viewport + 1);
  expect(overflow.width).toBeLessThanOrEqual(1);
}

async function screenshot(page: Page, name: string, testInfo: TestInfo) {
  const directory = process.env.FEISHU_CARD_SCREENSHOTS;
  if (!directory) return;
  await fs.mkdir(directory, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  // Chat follows the latest reply to the bottom. A full-page screenshot does
  // not expand its nested transcript scroller, so fit that scroller's content
  // and reset it before capturing the complete card and surrounding Chat UI.
  const card = page.locator('[data-feishu-card]');
  const missingHeight = await card.evaluate((element) => {
    for (
      let parent = element.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (getComputedStyle(parent).overflowY === 'auto') {
        return Math.max(0, parent.scrollHeight - parent.clientHeight);
      }
    }
    return 0;
  });
  const viewport = page.viewportSize()!;
  if (missingHeight > 0) {
    await page.setViewportSize({
      ...viewport,
      height: viewport.height + missingHeight + 32,
    });
  }
  await card.evaluate(async (element) => {
    for (
      let parent = element.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (getComputedStyle(parent).overflowY === 'auto') parent.scrollTop = 0;
    }
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await expect
    .poll(
      async () => {
        const box = await card.boundingBox();
        const composer = await page.locator('[data-hc-composer]').boundingBox();
        return (
          !!box && !!composer && box.y >= 64 && box.y + box.height <= composer.y
        );
      },
      {
        message:
          'the entire card must fit between the chat header and composer',
      },
    )
    .toBe(true);
  const device = testInfo.project.name.includes('mobile')
    ? 'mobile'
    : 'desktop';
  const target = path.join(directory, `feishu-${name}-${device}.png`);
  await page.screenshot({
    path: target,
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
  });
  await testInfo.attach(`feishu-${name}-${device}`, {
    path: target,
    contentType: 'image/png',
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`Markdown, columns and table arrive live and survive reload in ${theme} mode`, async ({
    page,
    isMobile,
  }, testInfo) => {
    await page.setViewportSize(
      isMobile ? { width: 412, height: 1040 } : { width: 1440, height: 1000 },
    );
    const input = userMessage();
    const history = await mockHistory(page, [input]);
    await open(page, theme);
    await expect(page.getByText(input.content, { exact: true })).toBeVisible();
    await expect(page.locator('[data-feishu-card]')).toHaveCount(0);

    const message = cardMessage(analysisCard);
    history.set([input, message]);
    await deliver(page, message);
    const card = page.locator('[data-feishu-card]');
    await expect(card).toHaveCount(1);
    await expect(card.getByText('昨日投放复盘', { exact: true })).toBeVisible();
    await expect(
      card.locator('strong', { hasText: '整体表现稳步提升' }),
    ).toBeVisible();
    await expect(
      card.getByRole('columnheader', { name: '转化成本' }),
    ).toBeVisible();
    await expect(
      card.getByRole('row', { name: /搜索广告.*16,200.*620.*26.13/ }),
    ).toBeVisible();
    await expect(card.getByText('4.8% · 环比 +0.6 个百分点')).toBeVisible();
    await noOverflow(page);
    await screenshot(page, `analysis-${theme}`, testInfo);

    await page.reload();
    await expect(page.locator('[data-feishu-card]')).toHaveCount(1);
    await expect(
      page.getByRole('columnheader', { name: '转化成本' }),
    ).toBeVisible();
    expect(history.reads.length).toBeGreaterThanOrEqual(2);
    expect(history.writes).toEqual([]);
  });

  test(`Schema 2.0 line and bar charts render their data in ${theme} mode`, async ({
    page,
    isMobile,
  }, testInfo) => {
    await page.setViewportSize(
      isMobile ? { width: 412, height: 1350 } : { width: 1440, height: 1500 },
    );
    const message = cardMessage(chartsCard);
    await mockHistory(page, [
      userMessage('请用折线图和柱状图展示本周转化趋势、渠道贡献。'),
      message,
    ]);
    await open(page, theme);
    const card = page.locator('[data-feishu-card]');
    await expect(
      card.getByRole('img', { name: '近 7 日转化趋势' }),
    ).toBeVisible();
    await expect(card.getByRole('img', { name: '渠道新增转化' })).toBeVisible();
    await expect(card.locator('[data-feishu-chart="line"]')).toHaveCount(1);
    await expect(card.locator('[data-feishu-chart="bar"]')).toHaveCount(1);
    await expect(card.getByText('本周', { exact: true }).first()).toBeVisible();
    await expect(card.getByText('上周', { exact: true }).first()).toBeVisible();
    await expect(
      card.getByText('搜索广告', { exact: true }).first(),
    ).toBeVisible();
    // The view comes from the raw chart_spec values, not a pre-rendered image.
    expect(
      await card.locator('svg path, svg polyline').count(),
    ).toBeGreaterThanOrEqual(2);
    expect(
      await card.locator('[data-feishu-chart="bar"] rect').count(),
    ).toBeGreaterThanOrEqual(6);
    await expect(card).not.toContainText('chart_spec');
    await noOverflow(page);
    await screenshot(page, `charts-${theme}`, testInfo);
  });

  test(`interactive card follows four updates in place and stays read-only in ${theme} mode`, async ({
    page,
    isMobile,
  }, testInfo) => {
    await page.setViewportSize(
      isMobile ? { width: 412, height: 960 } : { width: 1440, height: 900 },
    );
    const input = userMessage('请生成昨日投放日报，完成后等待我在飞书确认。');
    const initial = cardMessage(interactionCard(workflowStates[0]));
    const history = await mockHistory(page, [input, initial]);
    await open(page, theme);
    const card = page.locator('[data-feishu-card]');
    await expect(
      card.getByRole('button', { name: workflowStates[0] }),
    ).toBeDisabled();
    await screenshot(page, `interaction-processing-${theme}`, testInfo);
    for (const [index, state] of workflowStates.entries()) {
      const next = cardMessage(interactionCard(state), index + 1);
      history.set([input, next]);
      await deliver(page, next);
      await expect(card).toHaveCount(1);
      await expect(card).toHaveAttribute(
        'data-feishu-card-revision',
        String(index + 1),
      );
      await expect(card.getByRole('button', { name: state })).toBeDisabled();
      expect(
        await page.evaluate(() =>
          window.feishuCardHarness
            .messages()
            .map(({ id, timestamp, ingest_sequence }) => ({
              id,
              timestamp,
              ingest_sequence,
            })),
        ),
      ).toEqual([
        { id: input.id, timestamp: input.timestamp, ingest_sequence: 1 },
        { id: initial.id, timestamp: CARD_TIME, ingest_sequence: 2 },
      ]);
      if (state === '等待确认')
        await screenshot(page, `interaction-confirmation-${theme}`, testInfo);
      if (state === '处理完成')
        await screenshot(page, `interaction-processed-${theme}`, testInfo);
    }
    const latest = cardMessage(interactionCard('确认完成'), 4);
    await deliver(page, latest);
    await deliver(page, initial);
    await expect(card).toHaveCount(1);
    await expect(card.getByRole('button', { name: '确认完成' })).toBeDisabled();
    await expect(card).toHaveAttribute('data-feishu-card-revision', '4');
    await noOverflow(page);
    await screenshot(page, `interaction-completed-${theme}`, testInfo);
    expect(await page.content()).not.toContain('fixture-secret');
    expect(history.writes).toEqual([]);
    await page.reload();
    await expect(page.locator('[data-feishu-card]')).toHaveCount(1);
    await expect(
      page.getByRole('button', { name: /^确认完成/ }),
    ).toBeDisabled();
  });
}

test('an attachment-only update missed by the socket is recovered by history refresh', async ({
  page,
}) => {
  const input = userMessage();
  const initial = cardMessage(interactionCard('等待确认'));
  const history = await mockHistory(page, [input, initial]);
  await open(page, 'light');
  await expect(page.getByRole('button', { name: /^等待确认/ })).toBeDisabled();
  const final = {
    ...cardMessage(interactionCard('确认完成'), 2),
    content: initial.content,
  };
  history.set([input, final]);
  await page.evaluate(() => window.feishuCardHarness.refresh());
  await expect(page.getByRole('button', { name: /^确认完成/ })).toBeDisabled();
  await expect(page.locator('[data-feishu-card]')).toHaveCount(1);
  expect(history.writes).toEqual([]);
});

test('unsupported elements degrade to readable text and historical snapshots are labelled', async ({
  page,
}) => {
  const message = cardMessage({
    header: { title: { tag: 'plain_text', content: '历史分析快照' } },
    elements: [
      {
        tag: 'future_component',
        text: { tag: 'plain_text', content: '明细详情请在飞书中查看。' },
        action: { nonce: 'fixture-secret-legacy' },
      },
    ],
  });
  const attachment = JSON.parse(message.attachments!)[0];
  message.attachments = JSON.stringify([{ ...attachment, historical: true }]);
  await mockHistory(page, [userMessage(), message]);
  await open(page, 'dark', true);
  const card = page.locator('[data-feishu-card]');
  await expect(card).toContainText('明细详情请在飞书中查看。');
  await expect(card).toContainText(/初次|首次|历史/);
  await expect(card).toContainText(/未知|未经确认/);
  await expect(card).not.toContainText('future_component');
  await expect(card).not.toContainText('fixture-secret');
});

test('ordinary text, image and file messages remain visible beside a card', async ({
  page,
}) => {
  const card = cardMessage(analysisCard);
  const image = {
    ...card,
    id: 'ordinary-image',
    ingest_sequence: 3,
    timestamp: '2027-01-02T02:10:01.000Z',
    content: '[图片: channel.png]',
    attachments: JSON.stringify([
      {
        type: 'image',
        mimeType: 'image/png',
        name: 'channel.png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+X8AAAAASUVORK5CYII=',
      },
    ]),
  };
  const file = {
    ...card,
    id: 'ordinary-file',
    ingest_sequence: 4,
    timestamp: '2027-01-02T02:10:02.000Z',
    content: '[文件: channels.zip]',
    attachments: JSON.stringify([
      {
        type: 'file',
        path: 'outputs/channels.zip',
        name: 'channels.zip',
        size: 2048,
      },
    ]),
  };
  const text = {
    ...card,
    id: 'ordinary-text',
    ingest_sequence: 5,
    timestamp: '2027-01-02T02:10:03.000Z',
    content: '数据已核对，附件保留原始明细。',
    attachments: undefined,
  };
  await mockHistory(page, [userMessage(), card, image, file, text]);
  await open(page, 'light');
  await expect(page.getByText(text.content, { exact: true })).toBeVisible();
  await expect(
    page.getByRole('link', { name: '下载文件 channels.zip' }),
  ).toBeVisible();
  const picture = page.locator('img[src^="data:image/png;base64,"]').first();
  await expect(picture).toBeVisible();
  expect(
    await picture.evaluate(
      (element) => (element as HTMLImageElement).naturalWidth,
    ),
  ).toBe(1);
  await expect(page.locator('[data-feishu-card]')).toHaveCount(1);
});
