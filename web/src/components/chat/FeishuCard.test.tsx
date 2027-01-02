// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { FeishuCardAttachment } from '../../../../src/feishu-card-view';
import { FeishuCard } from './FeishuCard';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

const card = (
  overrides: Partial<FeishuCardAttachment> = {},
): FeishuCardAttachment => ({
  type: 'feishu_card',
  messageId: 'om_card',
  revision: 1,
  title: '投放数据分析',
  color: 'blue',
  blocks: [],
  ...overrides,
});

async function render(value: FeishuCardAttachment) {
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root!.render(<FeishuCard card={value} />));
  return container;
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('the read-only Feishu card', () => {
  test('renders Markdown, a table and columns as readable content', async () => {
    const container = await render(
      card({
        blocks: [
          { type: 'markdown', text: '本周 **转化增长 18%**，继续观察。' },
          {
            type: 'table',
            columns: ['渠道', '转化'],
            rows: [
              ['搜索', '240'],
              ['推荐', '180'],
            ],
          },
          {
            type: 'columns',
            columns: [
              [{ type: 'text', text: '成本下降 8%' }],
              [{ type: 'text', text: '质量稳定' }],
            ],
          },
        ],
      }),
    );
    expect(container.querySelector('h3')?.textContent).toBe('投放数据分析');
    expect(container.querySelector('strong')?.textContent).toBe('转化增长 18%');
    expect(
      [...container.querySelectorAll('th')].map((cell) => cell.textContent),
    ).toEqual(['渠道', '转化']);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(container.textContent).toContain('成本下降 8%');
    expect(container.textContent).toContain('质量稳定');
  });

  test('drops HTML, active URLs and image requests while keeping their readable labels', async () => {
    const container = await render(
      card({
        blocks: [
          {
            type: 'markdown',
            text: [
              '[报告](https://example.invalid/auth?nonce=private)',
              '![图像说明](https://example.invalid/tracking.png)',
              '<script>window.pwned=true</script>',
              '<iframe src="https://example.invalid"></iframe>',
              '[危险链接](javascript:alert%281%29)',
              '<img src="https://example.invalid/secret" onerror="alert(1)">',
            ].join('\n\n'),
          },
        ],
      }),
    );
    expect(container.querySelector('a, img, script, iframe')).toBeNull();
    expect(container.textContent).toContain('报告');
    expect(container.textContent).toContain('图像说明');
    expect(container.innerHTML).not.toContain('example.invalid');
    expect(container.innerHTML).not.toContain('window.pwned');
  });

  test('all buttons stay inert while preserving their current card state', async () => {
    const click = vi.fn();
    const container = await render(
      card({
        blocks: [
          {
            type: 'button',
            label: '确认执行',
            style: 'primary',
            disabled: false,
          },
          { type: 'button', label: '已完成', disabled: true },
        ],
      }),
    );
    container.addEventListener('click', click);
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.disabled)).toBe(true);
    expect(buttons[0].dataset.cardButtonState).toBe('available');
    expect(buttons[1].dataset.cardButtonState).toBe('disabled');
    buttons.forEach((button) => button.click());
    expect(click).not.toHaveBeenCalled();
  });

  test('plots line gaps and grouped negative bars from the supplied values', async () => {
    const container = await render(
      card({
        blocks: [
          {
            type: 'chart',
            kind: 'line',
            title: '每日转化',
            labels: ['周一', '周二', '周三'],
            series: [
              { name: '搜索', values: [3, null, 9] },
              { name: '推荐', values: [2, 4, 5] },
            ],
          },
          {
            type: 'chart',
            kind: 'bar',
            title: '渠道变化',
            labels: ['搜索', '推荐'],
            series: [
              { name: '本周', values: [12, -4] },
              { name: '上周', values: [8, 2] },
            ],
          },
        ],
      }),
    );
    const line = container.querySelector('[data-feishu-chart="line"]')!;
    expect(line.getAttribute('aria-label')).toBe('每日转化');
    expect(line.querySelectorAll('circle')).toHaveLength(5);
    expect(
      line.querySelector('path')!.getAttribute('d')!.match(/M/g),
    ).toHaveLength(2);
    const bars = [
      ...container.querySelectorAll('[data-feishu-chart="bar"] rect'),
    ];
    expect(bars).toHaveLength(4);
    expect(bars.every((bar) => Number(bar.getAttribute('height')) > 0)).toBe(
      true,
    );
    expect(container.querySelectorAll('details table')).toHaveLength(0);
    await act(async () => {
      for (const details of container.querySelectorAll('details')) {
        details.open = true;
        details.dispatchEvent(new Event('toggle'));
      }
    });
    expect(container.querySelectorAll('details table')).toHaveLength(2);
    expect(container.textContent).toContain('-4');
    expect(container.innerHTML).not.toContain('NaN');
  });

  test('marks historical snapshots without implying they are current', async () => {
    const container = await render(card({ historical: true }));
    expect(container.textContent).toContain('初次发送快照，最新状态未知');
  });
});
