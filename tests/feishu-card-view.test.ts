import { describe, expect, it } from 'vitest';

import { feishuCardView } from '../src/feishu-card-view.js';

describe('Feishu public card view', () => {
  it('keeps Schema 2.0 Markdown, table cells, title, color and columns readable', () => {
    const view = feishuCardView({
      schema: '2.0',
      header: {
        title: { tag: 'plain_text', content: '经营日报' },
        template: 'blue',
      },
      body: {
        elements: [
          { tag: 'markdown', content: '**收入增长 18%**\n\n- 转化持续改善' },
          {
            tag: 'table',
            columns: [
              { name: 'metric', display_name: '指标' },
              { name: 'value', display_name: '数值' },
            ],
            rows: [
              { metric: '收入', value: 180, internal: 'DO_NOT_SHOW' },
              { metric: { tag: 'plain_text', content: '转化率' }, value: '6%' },
            ],
          },
          {
            tag: 'column_set',
            columns: [
              {
                tag: 'column',
                elements: [{ tag: 'markdown', content: '左列' }],
              },
              {
                tag: 'column',
                elements: [{ tag: 'plain_text', content: '右列' }],
              },
            ],
          },
        ],
      },
    });

    expect(view.attachment).toMatchObject({
      type: 'feishu_card',
      revision: 1,
      title: '经营日报',
      color: 'blue',
      blocks: [
        { type: 'markdown', text: '**收入增长 18%**\n\n- 转化持续改善' },
        {
          type: 'table',
          columns: ['指标', '数值'],
          rows: [
            ['收入', '180'],
            ['转化率', '6%'],
          ],
        },
        {
          type: 'columns',
          columns: [
            [{ type: 'markdown', text: '左列' }],
            [{ type: 'text', text: '右列' }],
          ],
        },
      ],
    });
    expect(view.content).toContain('收入 | 180');
    expect(JSON.stringify(view)).not.toContain('DO_NOT_SHOW');
  });

  it('converts legacy actions into inert button labels and their known disabled state', () => {
    const view = feishuCardView({
      header: {
        title: { content: '等待确认' },
        theme: { color_style: 'orange' },
      },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: '**处理完成**' } },
        {
          tag: 'note',
          elements: [{ tag: 'plain_text', content: '请负责人确认' }],
        },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              type: 'primary',
              text: { content: '确认' },
              disabled: false,
              value: { nonce: 'SECRET_NONCE', token: 'SECRET_TOKEN' },
              behaviors: [
                { type: 'callback', value: { authorization: 'SECRET_AUTH' } },
              ],
              url: 'https://example.invalid/approve?secret=SECRET_URL',
              confirm: { title: { content: 'SECRET_CONFIRM' } },
            },
            {
              tag: 'button',
              type: 'default',
              text: { content: '已确认' },
              disabled: true,
            },
          ],
        },
      ],
    });

    expect(view.attachment.blocks.slice(-2)).toEqual([
      { type: 'button', label: '确认', style: 'primary', disabled: false },
      { type: 'button', label: '已确认', style: 'default', disabled: true },
    ]);
    expect(view.content).toContain('已确认（已禁用）（只读）');
    expect(JSON.stringify(view)).not.toMatch(
      /SECRET_|nonce|token|authorization|behaviors|https/,
    );
  });

  it.each(['line', 'bar'] as const)(
    'preserves %s chart data in long-form series',
    (kind) => {
      const view = feishuCardView({
        schema: '2.0',
        body: {
          elements: [
            {
              tag: 'chart',
              chart_spec: {
                type: kind,
                title: { text: '每日收入' },
                data: [
                  {
                    id: 'revenue',
                    values: [
                      {
                        day: '周一',
                        value: 30,
                        region: '华东',
                        nonce: 'SECRET',
                      },
                      { day: '周二', value: 40, region: '华东' },
                      { day: '周一', value: 20, region: '华南' },
                      { day: '周二', value: 0, region: '华南' },
                    ],
                  },
                ],
                dataId: 'revenue',
                xField: 'day',
                yField: 'value',
                seriesField: 'region',
                tooltip: { customContent: 'SECRET_SCRIPT' },
                event: { click: 'SECRET_CALLBACK' },
              },
            },
          ],
        },
      });
      expect(view.attachment.blocks).toEqual([
        {
          type: 'chart',
          kind,
          title: '每日收入',
          labels: ['周一', '周二'],
          series: [
            { name: '华东', values: [30, 40] },
            { name: '华南', values: [20, 0] },
          ],
        },
      ]);
      expect(view.content).toContain('周二 | 40 | 0');
      expect(JSON.stringify(view)).not.toMatch(
        /SECRET|tooltip|nonce|customContent/,
      );
    },
  );

  it('parses serialized chart specs, wide series, negative values and missing points', () => {
    const view = feishuCardView({
      elements: [
        {
          tag: 'chart',
          chart_spec: JSON.stringify({
            type: 'line',
            xField: 'day',
            yField: ['actual', 'target'],
            data: {
              values: [
                { day: '1', actual: -2, target: 5 },
                { day: '2', actual: '3' },
              ],
            },
          }),
        },
      ],
    });
    expect(view.attachment.blocks).toEqual([
      {
        type: 'chart',
        kind: 'line',
        labels: ['1', '2'],
        series: [
          { name: 'actual', values: [-2, 3] },
          { name: 'target', values: [5, null] },
        ],
      },
    ]);
  });

  it.each([
    ['line', { stack: true }],
    ['line', { percent: true }],
    ['line', { stack: true, percent: true }],
    ['bar', { stack: true }],
    ['bar', { percent: true }],
    ['bar', { stack: true, percent: true }],
  ] as const)(
    'preserves original data instead of misrepresenting %s with %j',
    (type, options) => {
      const view = feishuCardView({
        elements: [
          {
            tag: 'chart',
            chart_spec: {
              type,
              ...options,
              title: { text: '区域收入' },
              xField: 'day',
              yField: 'value',
              seriesField: 'region',
              data: {
                values: [
                  { day: '周一', value: 30, region: '华东' },
                  { day: '周一', value: 70, region: '华南' },
                ],
              },
            },
          },
        ],
      });
      expect(view.attachment.blocks).toEqual([
        {
          type: 'text',
          text: '区域收入\n此图表暂不支持绘制，以下为原始数据。',
        },
        {
          type: 'table',
          columns: ['day', 'value', 'region'],
          rows: [
            ['周一', '30', '华东'],
            ['周一', '70', '华南'],
          ],
        },
      ]);
      expect(view.content).toContain('周一 | 30 | 华东');
      expect(view.content).toContain('周一 | 70 | 华南');
      expect(view.truncated).toBe(false);
    },
  );

  it.each(['line', 'bar'] as const)(
    'still renders %s when stacking and percentages are explicitly disabled',
    (kind) => {
      const view = feishuCardView({
        elements: [
          {
            tag: 'chart',
            chart_spec: {
              type: kind,
              stack: false,
              percent: false,
              xField: 'day',
              yField: 'value',
              seriesField: 'region',
              data: {
                values: [
                  { day: '周一', value: 30, region: '华东' },
                  { day: '周一', value: 70, region: '华南' },
                ],
              },
            },
          },
        ],
      });
      expect(view.attachment.blocks).toEqual([
        {
          type: 'chart',
          kind,
          labels: ['周一'],
          series: [
            { name: '华东', values: [30] },
            { name: '华南', values: [70] },
          ],
        },
      ]);
      expect(view.truncated).toBe(false);
    },
  );

  it('keeps sparse series in fallback tables and reports clipped columns', () => {
    const preview = (extra: Record<string, number>) =>
      feishuCardView({
        elements: [
          {
            tag: 'chart',
            chart_spec: {
              type: 'bar',
              stack: true,
              data: {
                values: [
                  { day: '一', a: 1 },
                  { day: '二', ...extra },
                ],
              },
            },
          },
        ],
      });
    const sparse = preview({ b: 2, nonce: 1234 });
    expect(sparse.attachment.blocks[1]).toEqual({
      type: 'table',
      columns: ['day', 'a', 'b'],
      rows: [
        ['一', '1', ''],
        ['二', '', '2'],
      ],
    });
    expect(sparse.truncated).toBe(false);
    const wide = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`series${i}`, i]),
    );
    expect(preview(wide).truncated).toBe(true);
  });

  it('falls back to readable data for unsupported charts and ambiguous duplicate values', () => {
    for (const type of ['pie', 'line']) {
      const view = feishuCardView({
        elements: [
          {
            tag: 'chart',
            chart_spec: {
              type,
              xField: 'day',
              yField: 'value',
              data: {
                values: [
                  { day: '周一', value: 2, access_token: 'SECRET' },
                  { day: '周一', value: 3, access_token: 'SECRET' },
                ],
              },
            },
          },
        ],
      });
      expect(view.attachment.blocks).toEqual([
        { type: 'text', text: '此图表暂不支持绘制，以下为原始数据。' },
        {
          type: 'table',
          columns: ['day', 'value'],
          rows: [
            ['周一', '2'],
            ['周一', '3'],
          ],
        },
      ]);
      expect(view.content).not.toMatch(/SECRET|access_token|chart_spec/);
    }
  });

  it('never copies unknown JSON, executable markup, URLs or credentials into display text', () => {
    const view = feishuCardView({
      header: {
        title: { content: '<img src="https://evil.invalid/TITLE_SECRET">报告' },
        template: 'url(SECRET)',
      },
      elements: [
        {
          tag: 'markdown',
          content: [
            '[查看报告](https://evil.invalid/path(nested)?nonce=LINK_SECRET)',
            '![图片](data:image/svg+xml,IMAGE_SECRET)',
            '<a href="https://evil.invalid/HTML_SECRET">安全标签</a>',
            '<script>EXEC_SECRET()</script>',
            '[参考][reference]',
            '[reference]: /relative?nonce=REF_SECRET',
            'https://evil.invalid/RAW_SECRET',
            '<at id="ou_private">小明</at>',
          ].join('\n'),
        },
        { tag: 'unknown', content: JSON.stringify({ nonce: 'JSON_SECRET' }) },
        {
          tag: 'unknown',
          content: '{"nonce":"' + 'LONG_SECRET'.repeat(1_000) + '"}',
        },
        {
          tag: 'unknown',
          value: { nonce: 'UNKNOWN_SECRET' },
          text: { content: '可读降级' },
        },
      ],
    });
    expect(view.attachment.title).toBe('报告');
    expect(view.attachment.color).toBeUndefined();
    expect(view.content).toContain('安全标签');
    expect(view.content).toContain('@小明');
    expect(view.content).toContain('可读降级');
    expect(JSON.stringify(view)).not.toMatch(
      /SECRET|https|data:|<script|ou_private|nonce|rawPayload/,
    );
  });

  it('allows declared table cells only and never serializes object values', () => {
    const view = feishuCardView({
      elements: [
        {
          tag: 'table',
          columns: [
            { name: 'name' },
            { name: 'result' },
            { name: 'nonce' },
            { name: 'https://example.invalid/HIDDEN_URL' },
          ],
          rows: [
            {
              name: '日报',
              result: { payload: 'SECRET_OBJECT', nonce: 'SECRET' },
              nonce: 'SECRET',
              hidden: 'SECRET',
            },
          ],
        },
      ],
    });
    expect(view.attachment.blocks).toEqual([
      {
        type: 'table',
        columns: ['name', 'result', '列 3'],
        rows: [['日报', '', '']],
      },
    ]);
    expect(JSON.stringify(view)).not.toMatch(
      /SECRET|HIDDEN_URL|nonce|payload|hidden/,
    );
  });

  it('bounds deep, cyclic, oversized and numerous components', () => {
    const cyclic: Record<string, unknown> = { tag: 'column_set' };
    cyclic.columns = [{ elements: [cyclic] }];
    const view = feishuCardView({
      elements: [
        cyclic,
        ...Array.from({ length: 500 }, () => ({
          tag: 'markdown',
          content: '数据'.repeat(10_000),
        })),
      ],
    });
    expect(JSON.stringify(view).length).toBeLessThan(60_000);
    expect(view.content.length).toBeLessThanOrEqual(24_000);
    expect(view.attachment.blocks).toContainEqual({
      type: 'text',
      text: '部分内容超出展示限制，请在飞书查看完整卡片。',
    });
  });

  it('reports table truncation and safely accepts malformed and empty cards', () => {
    const view = feishuCardView({
      elements: [
        {
          tag: 'table',
          columns: [{ name: 'row' }],
          rows: Array.from({ length: 150 }, (_, row) => ({ row })),
        },
      ],
    });
    const table = view.attachment.blocks[0];
    expect(table.type === 'table' && table.rows.length).toBe(100);
    expect(view.content).toContain('展示限制');
    for (const card of [
      undefined,
      null,
      '',
      '{broken',
      [],
      5,
      { elements: [null] },
    ]) {
      const result = feishuCardView(card);
      expect(result.attachment.blocks.length).toBeGreaterThan(0);
      expect(result.content).toContain('飞书查看');
      expect(JSON.stringify(result)).not.toContain('undefined');
    }
  });

  it('extracts lossy visible rows and only server-side image resources', () => {
    const view = feishuCardView(
      {
        title: '日报',
        elements: [
          [
            { tag: 'text', text: '周一' },
            {
              tag: 'a',
              text: '详细报告',
              href: 'https://example.invalid/SECRET',
            },
          ],
          [{ tag: 'img', image_key: 'img_visible' }],
          {
            tag: 'div',
            text: { content: '附件' },
            extra: { tag: 'image', img_key: 'img_extra' },
          },
          {
            tag: 'button',
            text: { content: '查看' },
            value: { image_key: 'img_hidden' },
          },
        ],
      },
      { maxElements: 500, maxTextChars: 20_000, maxImageKeys: 12 },
    );
    expect(view.content).toContain('日报');
    expect(view.content).toContain('周一');
    expect(view.content).toContain('详细报告');
    expect(view.content).toContain('[图片]');
    expect(view.imageKeys).toEqual(['img_visible', 'img_extra']);
    expect(view.truncated).toBe(false);
    expect(JSON.stringify(view.attachment)).not.toMatch(
      /SECRET|https|img_visible|img_extra|img_hidden/,
    );
  });

  it('reports exact resource and Unicode text limits to inbound-reference callers', () => {
    const images = feishuCardView(
      {
        elements: [
          { tag: 'img', img_key: 'img_one' },
          { tag: 'img', img_key: 'img_two' },
          {
            tag: 'button',
            text: { content: '确认' },
            behaviors: [{ tag: 'img', img_key: 'img_secret' }],
          },
        ],
      },
      { maxImageKeys: 1 },
    );
    expect(images.imageKeys).toEqual(['img_one']);
    expect(images.truncated).toBe(true);

    const text = feishuCardView(
      { elements: [{ tag: 'plain_text', content: '😀'.repeat(50) }] },
      { maxTextChars: 11 },
    );
    expect(text.content.length).toBeLessThanOrEqual(11);
    expect(text.truncated).toBe(true);
    expect(text.content).not.toMatch(/[\uD800-\uDBFF]$/);
    const block = text.attachment.blocks[0];
    expect(block.type === 'text' && block.text).toBe('😀'.repeat(5));
  });

  it('keeps a readable truncation notice when the content fills its display cap', () => {
    const view = feishuCardView({
      elements: [{ tag: 'markdown', content: '明细'.repeat(15_000) }],
    });
    expect(view.truncated).toBe(true);
    expect(view.content.length).toBeLessThanOrEqual(24_000);
    expect(view.content).toMatch(
      /部分内容超出展示限制，请在飞书查看完整卡片。$/,
    );
    expect(view.attachment.blocks.at(-1)).toEqual({
      type: 'text',
      text: '部分内容超出展示限制，请在飞书查看完整卡片。',
    });
  });
});
