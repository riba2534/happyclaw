import { describe, expect, test, vi } from 'vitest';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import type { ContainerOutput } from '../container/agent-runner/src/types.js';
import { summarizeToolInput } from '../container/agent-runner/src/utils.js';
import { normalizeFeishuInteractiveCard } from '../src/feishu-rich-content.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const privateCard = {
  schema: '2.0',
  body: {
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '确认' },
        value: { nonce: 'MOCK_NONCE', text: 'MOCK_PRIVATE_ACTION' },
        behaviors: [
          {
            type: 'open_url',
            default_url: 'https://example.invalid/?nonce=MOCK_NONCE',
          },
        ],
      },
    ],
  },
};

function processor() {
  const outputs: ContainerOutput[] = [];
  return {
    outputs,
    processor: new StreamEventProcessor(
      (output) => outputs.push(output),
      () => {},
    ),
  };
}

describe('Feishu card boundaries outside the message attachment', () => {
  test.each([
    'feishu_send_card',
    'mcp__happyclaw__feishu_send_card',
    'mcp__happyclaw__feishu_edit_message',
  ])('does not summarize private card parameters of %s', (name) => {
    const input = { message_id: 'om_card', card: privateCard };
    expect(summarizeToolInput(input, name)).toBe('飞书卡片内容已隐藏');
    expect(input.card).toBe(privateCard);
    expect(input.card.body.elements[0].value.nonce).toBe('MOCK_NONCE');
  });

  test('preserves ordinary tool summaries and text edits', () => {
    expect(summarizeToolInput({ command: 'git status' }, 'Bash')).toBe(
      'command: git status',
    );
    const input = { message_id: 'om_text', text: '处理完成' };
    expect(
      summarizeToolInput(input, 'mcp__happyclaw__feishu_edit_message'),
    ).toBe(summarizeToolInput(input));
  });

  test('withholds card content from streamed start, delta and settled summaries', () => {
    const { processor: p, outputs } = processor();
    const name = 'mcp__happyclaw__feishu_send_card';
    p.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'card_tool', name, input: {} },
      },
    });
    p.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify({ card: privateCard }),
        },
      },
    });
    p.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'card_tool',
            name,
            input: { card: privateCard },
          },
        ],
      },
    });
    p.cleanup();
    expect(
      outputs.some(
        (output) =>
          output.streamEvent?.toolInputSummary === '飞书卡片内容已隐藏',
      ),
    ).toBe(true);
    expect(JSON.stringify(outputs)).not.toMatch(/MOCK_|default_url|behaviors/);
  });

  test.each(['cleanup', 'timeout'])(
    'removes card payloads from unmatched sub-agent diagnostics on %s',
    async (reason) => {
      vi.useFakeTimers();
      try {
        const { processor: p, outputs } = processor();
        const ordinary = {
          type: 'tool_use',
          id: 'ordinary',
          name: 'Read',
          input: { file_path: '/tmp/report.txt' },
        };
        const message = {
          type: 'assistant',
          parent_tool_use_id: 'unmatched',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'card',
                name: 'mcp__happyclaw__feishu_edit_message',
                input: { message_id: 'om_card', card: privateCard },
              },
              ordinary,
            ],
          },
        };
        p.processSubAgentMessage(message);
        if (reason === 'timeout') await vi.advanceTimersByTimeAsync(30_001);
        p.cleanup();
        const raw = outputs.find(
          (output) => output.streamEvent?.eventType === 'raw_sdk_event',
        )?.streamEvent?.rawEvent;
        expect(raw).toMatchObject({
          type: 'assistant',
          parent_tool_use_id: 'unmatched',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'mcp__happyclaw__feishu_edit_message',
                input: {
                  message_id: 'om_card',
                  card: '[Feishu card content omitted]',
                },
              },
              ordinary,
            ],
          },
        });
        expect(JSON.stringify(outputs)).not.toMatch(
          /MOCK_|default_url|behaviors/,
        );
        expect(message.message.content[0].input?.card).toBe(privateCard);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('uses the same allowlist for the received-card fallback before any API lookup', () => {
    const globals: Record<string, unknown> = { normalizeFeishuInteractiveCard };
    createRuntimeSourceHarness(
      globals,
      new URL('../src/feishu.ts', import.meta.url),
    ).install('extractMessageContent');
    const extract = globals.extractMessageContent as (
      type: string,
      content: string,
    ) => { text: string };
    const result = extract('interactive', JSON.stringify(privateCard));
    expect(result.text).toContain('确认');
    expect(JSON.stringify(result)).not.toMatch(/MOCK_|default_url|behaviors/);
    expect(extract('interactive', '{"nonce":"MOCK_NONCE"')).toEqual({
      text: '[飞书卡片内容暂不可读]',
    });
  });
});
