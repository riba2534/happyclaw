import { feishuCardView } from '../../../src/feishu-card-view';
import type { Message } from '../../src/stores/chat';

export const GROUP_JID = 'web:render-harness';
export const SESSION_ID = 'render-session';
export const SESSION_JID = `${GROUP_JID}#agent:${SESSION_ID}`;
export const CARD_TIME = '2027-01-02T02:10:00.000Z';

const plain = (content: string) => ({ tag: 'plain_text', content });
const markdown = (content: string) => ({ tag: 'markdown', content });

export const analysisCard = {
  schema: '2.0',
  header: { title: plain('昨日投放复盘'), template: 'blue' },
  body: {
    elements: [
      markdown(
        '**整体表现稳步提升**\n昨日新增转化 **1,284** 次，较前一日增长 **18.6%**。搜索渠道成本持续下降，可继续观察。',
      ),
      {
        tag: 'column_set',
        columns: [
          {
            tag: 'column',
            elements: [markdown('**转化率**\n4.8% · 环比 +0.6 个百分点')],
          },
          {
            tag: 'column',
            elements: [markdown('**平均转化成本**\n¥28.40 · 环比下降 8.2%')],
          },
        ],
      },
      {
        tag: 'table',
        columns: [
          { name: 'channel', display_name: '渠道', data_type: 'text' },
          { name: 'spend', display_name: '消耗', data_type: 'text' },
          { name: 'conversions', display_name: '转化', data_type: 'number' },
          { name: 'cost', display_name: '转化成本', data_type: 'text' },
        ],
        rows: [
          {
            channel: '搜索广告',
            spend: '¥16,200',
            conversions: 620,
            cost: '¥26.13',
          },
          {
            channel: '信息流',
            spend: '¥12,800',
            conversions: 424,
            cost: '¥30.19',
          },
          {
            channel: '内容推荐',
            spend: '¥7,466',
            conversions: 240,
            cost: '¥31.11',
          },
        ],
      },
      markdown('> 建议保持当前预算，次日复核新增用户的留存表现。'),
    ],
  },
};

const dates = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const current = [824, 940, 902, 1060, 1120, 1198, 1284];
const previous = [780, 810, 850, 836, 920, 960, 1083];

export const chartsCard = {
  schema: '2.0',
  header: { title: plain('投放表现 · 趋势与渠道'), template: 'green' },
  body: {
    elements: [
      markdown(
        '本周转化稳步增长，**搜索广告**贡献最高。以下图表由卡片内的原始数据生成。',
      ),
      {
        tag: 'chart',
        chart_spec: {
          type: 'line',
          title: { text: '近 7 日转化趋势' },
          data: {
            values: dates.flatMap((day, i) => [
              { day, value: current[i], series: '本周' },
              { day, value: previous[i], series: '上周' },
            ]),
          },
          xField: 'day',
          yField: 'value',
          seriesField: 'series',
        },
      },
      {
        tag: 'chart',
        chart_spec: {
          type: 'bar',
          title: { text: '渠道新增转化' },
          data: [
            {
              id: 'channels',
              values: [
                { channel: '搜索广告', value: 620, series: '实际' },
                { channel: '搜索广告', value: 550, series: '目标' },
                { channel: '信息流', value: 424, series: '实际' },
                { channel: '信息流', value: 450, series: '目标' },
                { channel: '内容推荐', value: 240, series: '实际' },
                { channel: '内容推荐', value: 220, series: '目标' },
              ],
            },
          ],
          xField: 'channel',
          yField: 'value',
          seriesField: 'series',
        },
      },
    ],
  },
};

export const workflowStates = [
  '任务处理中',
  '处理完成',
  '等待确认',
  '确认完成',
] as const;

export function interactionCard(state: (typeof workflowStates)[number]) {
  return {
    schema: '2.0',
    header: {
      title: plain('日报发布 · 审核进度'),
      template: state === '确认完成' ? 'green' : 'orange',
    },
    body: {
      elements: [
        markdown(
          `**${state}**\n数据核验、渠道汇总与日报生成将在同一张卡片中持续更新。`,
        ),
        {
          tag: 'column_set',
          columns: [
            {
              tag: 'column',
              elements: [markdown('**报告日期**\n2027 年 1 月 1 日')],
            },
            { tag: 'column', elements: [markdown('**责任团队**\n增长分析')] },
          ],
        },
        { tag: 'hr' },
        {
          tag: 'button',
          text: plain(state),
          type: 'primary',
          disabled: state !== '等待确认',
          value: {
            action: 'approve',
            nonce: 'fixture-secret-nonce-2749',
            authorization: 'fixture-secret-bearer-8011',
          },
          behaviors: [
            {
              type: 'callback',
              value: { token: 'fixture-secret-callback-9921' },
            },
          ],
        },
        markdown('如需操作，请回到飞书原卡片。'),
      ],
    },
  };
}

export function userMessage(
  content = '请汇总昨日投放效果，并展示关键指标。',
): Message {
  return {
    id: 'feishu-card-input',
    chat_jid: SESSION_JID,
    sender: 'harness-user',
    sender_name: '产品运营',
    is_from_me: false,
    timestamp: '2027-01-02T02:09:00.000Z',
    ingest_sequence: 1,
    content,
  };
}

export function cardMessage(card: unknown, revision = 1): Message {
  const { content, attachment } = feishuCardView(card);
  return {
    id: 'feishu-card:fixture-analysis',
    chat_jid: SESSION_JID,
    sender: 'happyclaw-agent',
    sender_name: 'HappyClaw',
    is_from_me: true,
    timestamp: CARD_TIME,
    ingest_sequence: 2,
    turn_id: 'feishu-card-turn',
    source_kind: 'sdk_send_message',
    content,
    attachments: JSON.stringify([
      { ...attachment, messageId: 'om_fixture_card', revision },
    ]),
  };
}
