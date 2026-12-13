import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  escalateValue,
  parseCardActionValue,
} from '../src/feishu-card-actions.js';
import { buildAgentReplyCard } from '../src/feishu-cards/builder.js';
import { fitsCardCapacity } from '../src/feishu-cards/capacity.js';
import { buildAskQuestionElements } from '../src/feishu-cards/sections.js';
import { StreamingCardController } from '../src/feishu-streaming-card.js';

afterEach(() => {
  vi.restoreAllMocks();
});

type Node = Record<string, unknown>;

function walk(value: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
  } else if (value && typeof value === 'object') {
    visit(value as Node);
    for (const child of Object.values(value)) walk(child, visit);
  }
}

/** Escalate buttons of a card: their visible text and callback value. */
function escalateButtons(card: unknown) {
  const buttons: Array<{ text: string; value: unknown }> = [];
  walk(card, (node) => {
    if (node.tag !== 'button') return;
    const behaviors = node.behaviors as
      | Array<{ type: string; value: unknown }>
      | undefined;
    const callback = behaviors?.find((b) => b.type === 'callback');
    if (parseCardActionValue(callback?.value)?.action !== 'escalate_oncall')
      return;
    buttons.push({
      text: (node.text as { content: string }).content,
      value: callback!.value,
    });
  });
  return buttons;
}

describe('escalate button value', () => {
  test('round-trips through the card action parser', () => {
    expect(parseCardActionValue(escalateValue())).toEqual({
      action: 'escalate_oncall',
    });
    // Extra fields in a forged value never survive parsing.
    expect(
      parseCardActionValue({ action: 'escalate_oncall', endpoint: 'x' }),
    ).toEqual({ action: 'escalate_oncall' });
    expect(parseCardActionValue({ action: 'escalate' })).toBeNull();
  });
});

describe('escalate button in the reply card', () => {
  test('a bare reply card carries only the button, after the answer', () => {
    const card = buildAgentReplyCard({
      status: 'done',
      text: '答案。',
      ask: {
        questions: [],
        buttons: false,
        escalation: { label: '发起 Oncall' },
      },
      meta: { durationMs: 1000 },
    });
    expect(escalateButtons(card)).toEqual([
      { text: '发起 Oncall', value: { action: 'escalate_oncall' } },
    ]);
    expect(fitsCardCapacity(card)).toBe(true);
  });

  test('it sits next to answer buttons without replacing them', () => {
    const elements = buildAskQuestionElements({
      questions: [
        {
          question: '选哪个？',
          header: '库',
          multiSelect: false,
          options: [{ label: 'a', description: '' }],
        },
      ],
      buttons: true,
      escalation: { label: '升级' },
    });
    expect(escalateButtons(elements)).toHaveLength(1);
    const ids = elements.map((e) => e.element_id);
    expect(new Set(ids.filter(Boolean)).size).toBe(ids.filter(Boolean).length);
  });

  test('no escalation input means no button', () => {
    expect(buildAskQuestionElements(undefined)).toEqual([]);
    expect(buildAskQuestionElements({ questions: [], buttons: false })).toEqual(
      [],
    );
  });

  test('the label is clipped and cannot mention anyone', () => {
    const elements = buildAskQuestionElements({
      questions: [],
      buttons: false,
      escalation: { label: `<at id=all></at>${'长'.repeat(40)}` },
    });
    const [button] = escalateButtons(elements);
    expect(Array.from(button.text).length).toBeLessThanOrEqual(20);
    expect(button.text).not.toContain('<at');
  });
});

function makeClient(mode: 'native' | 'v1' | 'legacy' = 'native') {
  let cardSeq = 0;
  let messageSeq = 0;
  const ok = async (_request: any): Promise<any> => ({ code: 0 });
  const cardCreate = vi.fn(async (_request: any): Promise<any> => {
    cardSeq++;
    if (mode === 'legacy' || (mode === 'v1' && cardSeq === 1))
      throw new Error('CardKit mode unavailable');
    return { code: 0, data: { card_id: `card_${cardSeq}` } };
  });
  const cardUpdate = vi.fn(ok);
  const messagePatch = vi.fn(ok);
  const messageCreate = vi.fn(
    async (_request: any): Promise<any> => ({
      code: 0,
      data: { message_id: `om_${++messageSeq}` },
    }),
  );
  const client = {
    cardkit: {
      v1: {
        card: {
          create: cardCreate,
          settings: vi.fn(ok),
          update: cardUpdate,
          batchUpdate: vi.fn(ok),
        },
        cardElement: { content: vi.fn(ok), update: vi.fn(ok) },
      },
    },
    im: {
      message: { reply: vi.fn() },
      v1: { message: { create: messageCreate, patch: messagePatch } },
    },
  };
  return { client: client as any, cardUpdate, messagePatch, messageCreate };
}

const cardUpdates = (mock: ReturnType<typeof makeClient>) =>
  mock.cardUpdate.mock.calls.map((call) => JSON.parse(call[0].data.card.data));

describe('escalate button on streaming cards', () => {
  test('the completed native card has it; the live card does not', async () => {
    const mock = makeClient();
    const controller = new StreamingCardController({
      client: mock.client,
      chatId: 'oc_esc',
      escalation: { label: '找人处理' },
    });
    controller.append('正在回答…');
    await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
    for (const card of cardUpdates(mock)) {
      expect(escalateButtons(card)).toEqual([]);
    }
    await controller.complete('最终回答。');
    const final = cardUpdates(mock).at(-1)!;
    expect(escalateButtons(final)).toEqual([
      { text: '找人处理', value: { action: 'escalate_oncall' } },
    ]);
    controller.dispose();
  });

  test('an aborted card has none', async () => {
    const mock = makeClient();
    const controller = new StreamingCardController({
      client: mock.client,
      chatId: 'oc_esc',
      escalation: { label: '找人处理' },
    });
    controller.append('正在回答…');
    await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
    await controller.abort('已停止');
    expect(escalateButtons(cardUpdates(mock).at(-1))).toEqual([]);
    controller.dispose();
  });

  test('without the option the card is unchanged', async () => {
    const mock = makeClient();
    const controller = new StreamingCardController({
      client: mock.client,
      chatId: 'oc_esc',
    });
    controller.append('正在回答…');
    await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
    await controller.complete('最终回答。');
    expect(escalateButtons(cardUpdates(mock).at(-1))).toEqual([]);
    controller.dispose();
  });

  test.each(['v1', 'legacy'] as const)(
    'the %s backend also renders it on the final card',
    async (mode) => {
      const mock = makeClient(mode);
      const controller = new StreamingCardController({
        client: mock.client,
        chatId: 'oc_esc',
        escalation: { label: '找人处理' },
      });
      controller.append('正在回答…');
      await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
      await controller.complete('最终回答。');
      const sent = [
        ...cardUpdates(mock),
        ...mock.messagePatch.mock.calls.map((call) =>
          JSON.parse(call[0].data.content),
        ),
      ];
      expect(sent.some((card) => escalateButtons(card).length === 1)).toBe(
        true,
      );
      controller.dispose();
    },
  );
});
