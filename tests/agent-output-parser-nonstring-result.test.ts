import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PassThrough } from 'node:stream';

import {
  OUTPUT_END_MARKER,
  OUTPUT_START_MARKER,
  STREAM_EVENT_STRING_FIELDS,
  attachStdoutHandler,
  classifyProviderLimitNotice,
  createStdoutParserState,
  isProviderFailureResult,
  type StdoutParserState,
} from '../src/agent-output-parser.js';
import type { ContainerOutput } from '../src/agent-runtime-contracts.js';
import { DingTalkStreamingCardController } from '../src/dingtalk-streaming-card.js';
import { DiscordStreamingEditController } from '../src/discord-streaming-edit.js';

const frame = (payload: unknown): string =>
  `${OUTPUT_START_MARKER}${JSON.stringify(payload)}${OUTPUT_END_MARKER}`;

let uncaught: unknown[] = [];
let savedListeners: NodeJS.UncaughtExceptionListener[] = [];
const onUncaught = (err: unknown) => {
  uncaught.push(err);
};

beforeEach(() => {
  uncaught = [];
  savedListeners = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', onUncaught);
});

afterEach(() => {
  process.removeListener('uncaughtException', onUncaught);
  for (const l of savedListeners) process.on('uncaughtException', l);
});

interface Harness {
  stream: PassThrough;
  state: StdoutParserState;
  outputs: ContainerOutput[];
}

function attach(): Harness {
  const stream = new PassThrough();
  const state = createStdoutParserState();
  const outputs: ContainerOutput[] = [];
  attachStdoutHandler(stream, state, {
    groupName: 'nonstring-result-test',
    label: 'Container',
    resetTimeout: () => {},
    onOutput: async (o) => {
      outputs.push(o);
    },
  });
  return { stream, state, outputs };
}

async function settle(h: Harness): Promise<void> {
  await new Promise((r) => setTimeout(r, 10));
  await h.state.outputChain;
}

async function feed(chunks: string[]): Promise<Harness> {
  const h = attach();
  for (const c of chunks) {
    expect(() => h.stream.write(c)).not.toThrow();
  }
  h.stream.end();
  await settle(h);
  expect(uncaught).toEqual([]);
  return h;
}

describe('attachStdoutHandler — non-string framed result & non-object frames', () => {
  test.each([
    ['number', 1],
    ['zero', 0],
    ['boolean', true],
    ['empty object', {}],
    ['object', { x: 1 }],
    ['array', ['a']],
  ])(
    'normalizes non-string %s result to null without throwing',
    async (_label, result) => {
      const h = await feed([frame({ status: 'success', result })]);
      expect(h.outputs).toHaveLength(1);
      expect(h.outputs[0]).toMatchObject({ status: 'success', result: null });
      expect(h.state.hasSuccessOutput).toBe(true);
      expect(h.state.hasProviderFailureOutput).toBe(false);
    },
  );

  test('ignores JSON array frames and continues parsing subsequent valid frames', async () => {
    const h = await feed([
      frame([{ status: 'success', result: 'bad' }]) +
        frame({ status: 'success', result: 'normal reply' }),
    ]);
    expect(h.outputs.map((o) => o.result)).toEqual(['normal reply']);
  });

  test('direct data event delivery does not throw', async () => {
    const h = attach();
    expect(() =>
      h.stream.emit(
        'data',
        Buffer.from(frame({ status: 'success', result: { evil: true } })),
      ),
    ).not.toThrow();
    await settle(h);
    expect(uncaught).toEqual([]);
    expect(h.outputs).toHaveLength(1);
    expect(h.outputs[0]).toMatchObject({ status: 'success', result: null });
  });

  test('preserves other fields on non-success frames and leaves null/absent result untouched', async () => {
    const h = await feed([
      frame({ status: 'stream', result: 42, newSessionId: 'sess-42' }),
      frame({ status: 'error', result: { x: 1 }, error: 'boom' }),
      frame({ status: 'success', result: null }),
      frame({ status: 'stream' }),
    ]);
    expect(h.outputs[0]).toMatchObject({
      status: 'stream',
      result: null,
      newSessionId: 'sess-42',
    });
    expect(h.outputs[1]).toMatchObject({
      status: 'error',
      result: null,
      error: 'boom',
    });
    expect(h.outputs[2].result).toBeNull();
    expect('result' in h.outputs[3]).toBe(false);
    expect(h.state.newSessionId).toBe('sess-42');
  });

  test('string results and provider limit banners classify unchanged', async () => {
    const accountBanner =
      "You're out of extra usage · resets 2:10am (Asia/Shanghai)";
    const modelBanner = "You've hit your Opus limit.";
    const h1 = await feed([
      frame({ status: 'success', result: accountBanner }),
    ]);
    expect(h1.outputs[0].providerFailure).toBe(true);
    expect(h1.state.hasProviderFailureOutput).toBe(true);

    const h2 = await feed([frame({ status: 'success', result: modelBanner })]);
    expect(h2.outputs[0].providerFailure).toBeUndefined();
    expect(h2.state.hasProviderFailureOutput).toBe(false);
  });
});

describe('classifyProviderLimitNotice — non-string input', () => {
  test.each([
    ['number', 1],
    ['boolean', true],
    ['object', {}],
    ['array', ['You have hit your limit']],
  ])('returns null for a %s instead of throwing', (_label, value) => {
    const v = value as unknown as string;
    expect(() => classifyProviderLimitNotice(v)).not.toThrow();
    expect(classifyProviderLimitNotice(v)).toBeNull();
    expect(isProviderFailureResult(v)).toBe(false);
  });

  test('string classification is unchanged', () => {
    expect(classifyProviderLimitNotice(null)).toBeNull();
    expect(classifyProviderLimitNotice('')).toBeNull();
    expect(classifyProviderLimitNotice("You've hit your limit.")).toBe(
      'account',
    );
    expect(classifyProviderLimitNotice("You've hit your Sonnet limit.")).toBe(
      'model',
    );
    expect(
      classifyProviderLimitNotice("You've reached your storage limit."),
    ).toBeNull();
  });
});

describe('attachStdoutHandler — streamEvent string fields', () => {
  test('covers inputTurnId, taskResult, and usageProjection in the exhaustive key set', () => {
    expect(STREAM_EVENT_STRING_FIELDS).toEqual(
      expect.arrayContaining(['inputTurnId', 'taskResult', 'usageProjection']),
    );
  });

  test('strips every non-string StreamEvent string field while keeping valid fields and null parentToolUseId', async () => {
    const bad: Record<string, unknown> = {
      eventType: 'status',
      elapsedSeconds: 3,
    };
    const good: Record<string, unknown> = { eventType: 'tool_progress' };
    STREAM_EVENT_STRING_FIELDS.forEach((field, i) => {
      bad[field] = i % 2 ? { toString: 0, valueOf: 0 } : 7;
      good[field] = `v-${field}`;
    });
    const h = await feed([
      frame({ status: 'stream', result: null, streamEvent: bad }),
      frame({ status: 'stream', result: null, streamEvent: good }),
      frame({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'thinking_delta',
          text: 'hmm',
          parentToolUseId: null,
        },
      }),
    ]);
    expect(h.outputs[0].streamEvent).toEqual({
      eventType: 'status',
      elapsedSeconds: 3,
    });
    expect(h.outputs[1].streamEvent).toEqual(good);
    expect(h.outputs[2].streamEvent).toEqual({
      eventType: 'thinking_delta',
      text: 'hmm',
      parentToolUseId: null,
    });
  });

  test.each([
    ['string', 'tool_progress'],
    ['number', 5],
    ['array', [{ eventType: 'status' }]],
    ['null', null],
    ['object without string eventType', { eventType: 3, text: 'x' }],
  ])('drops invalid %s streamEvent and keeps the frame', async (_label, se) => {
    const h = await feed([
      frame({
        status: 'stream',
        result: null,
        streamEvent: se,
        newSessionId: 'sess-1',
      }),
    ]);
    expect(h.outputs).toHaveLength(1);
    expect(h.outputs[0].newSessionId).toBe('sess-1');
    expect('streamEvent' in h.outputs[0]).toBe(false);
  });
});

describe('streaming controllers — non-string summary and aux-flush exception containment', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('framed non-string toolInputSummary does not crash Discord aux flush', async () => {
    const edits: string[] = [];
    const message = {
      id: 'discord-msg-1',
      edit: vi.fn(async (content: string) => {
        edits.push(content);
        return message;
      }),
    };
    const session = new DiscordStreamingEditController({
      send: vi.fn(async () => message),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const stream = new PassThrough();
    const state = createStdoutParserState();
    attachStdoutHandler(stream, state, {
      groupName: 'discord-tenant',
      label: 'Container',
      resetTimeout: () => {},
      onOutput: async (o) => {
        const se = o.status === 'stream' ? o.streamEvent : undefined;
        if (!se) return;
        if (se.eventType === 'thinking_delta' && se.text) {
          session.appendThinking(se.text);
        } else if (
          se.eventType === 'tool_use_start' &&
          se.toolUseId &&
          se.toolName
        ) {
          session.setThinking();
          session.startTool(se.toolUseId, se.toolName);
        } else if (
          se.eventType === 'tool_progress' &&
          se.toolUseId &&
          se.toolInputSummary
        ) {
          session.updateToolSummary(se.toolUseId, se.toolInputSummary);
        }
      },
    });

    for (const f of [
      frame({
        status: 'stream',
        result: null,
        streamEvent: { eventType: 'thinking_delta', text: 'checking' },
      }),
      frame({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_use_start',
          toolUseId: 'toolu_1',
          toolName: 'Bash',
        },
      }),
      frame({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_progress',
          toolUseId: 'toolu_1',
          toolInputSummary: { length: 100 },
        },
      }),
    ]) {
      stream.write(f);
      await vi.advanceTimersByTimeAsync(0);
      await state.outputChain;
    }

    await vi.advanceTimersByTimeAsync(5_000);
    expect(uncaught).toEqual([]);
    expect(edits.length).toBeGreaterThan(0);
    expect(edits[edits.length - 1]).toContain('`Bash`');
    expect(edits[edits.length - 1]).not.toContain('[object Object]');
  });

  test('Discord scheduleAuxFlush contains synchronous throws inside doAuxFlush', async () => {
    const message = { id: 'm', edit: vi.fn(async () => message) };
    const session = new DiscordStreamingEditController({
      send: vi.fn(async () => message),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    session.appendThinking('x');
    await vi.advanceTimersByTimeAsync(0);
    session.startTool('t1', 'Bash');
    session.updateToolSummary('t1', { length: 100 } as unknown as string);
    // Force an internal synchronous failure in buildAuxPrefix to verify containment
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(session as any, 'buildAuxPrefix').mockImplementation(() => {
      throw new TypeError('simulated sync failure in aux prefix');
    });
    session.setSystemStatus('busy');
    await expect(vi.advanceTimersByTimeAsync(5_000)).resolves.toBeDefined();
    expect(uncaught).toEqual([]);
  });

  test('DingTalk ignores non-string summary and contains synchronous throws inside doAuxFlush', async () => {
    const session = new DingTalkStreamingCardController(
      { clientId: 'id', clientSecret: 'secret' },
      { type: 'user', userId: 'u' },
    );
    session.startTool('t1', 'Bash');
    session.updateToolSummary('t1', { length: 9 } as unknown as string);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((session as any).tools.get('t1').summary).toBeUndefined();
    session.updateToolSummary('t1', 'command: ls');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((session as any).tools.get('t1').summary).toBe('command: ls');

    // Simulate active streaming state and synchronous throw in buildAuxPrefix
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).state = 'streaming';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(session as any, 'buildAuxPrefix').mockImplementation(() => {
      throw new TypeError('simulated sync failure in dingtalk aux prefix');
    });
    session.setSystemStatus('busy');
    await expect(vi.advanceTimersByTimeAsync(5_000)).resolves.toBeDefined();
    expect(uncaught).toEqual([]);
  });
});
