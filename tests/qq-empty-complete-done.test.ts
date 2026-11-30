import { describe, expect, test, vi } from 'vitest';

const logger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../src/logger.js', () => ({ logger }));

import { QQStreamingController } from '../src/qq-streaming-card.js';
import { finalizeChannelCardAfterDelivery } from '../src/channel-card-finalization.js';
import { PartialChannelDeliveryError } from '../src/im-delivery-progress.js';

describe('QQStreamingController empty complete() after visible GENERATING stream', () => {
  test('visible stream completed with empty text sends prefix-safe DONE and acknowledges', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const send = vi.fn(async () => {
        calls += 1;
        return { id: calls === 1 ? 'stream-visible' : 'stream-done' };
      });
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
      });

      controller.append('visible preview');
      await vi.advanceTimersByTimeAsync(600);

      const finalized = await finalizeChannelCardAfterDelivery(
        controller,
        '',
        true,
        'delivery failed',
      );

      expect(finalized).toEqual({ acknowledged: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toMatchObject({
        input_state: 10,
        content_raw: 'visible preview',
        stream_msg_id: 'stream-visible',
      });
      expect(fallback).not.toHaveBeenCalled();
      expect(controller.getAcknowledgedProviderOutputCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('idle controller completed with empty text is a no-op without sending chunks', async () => {
    const send = vi.fn(async () => ({ id: 'stream-id' }));
    const fallback = vi.fn(async () => {});
    const controller = new QQStreamingController({
      openid: 'user',
      msgSeq: 1,
      passiveMsgId: 'message',
      sendStreamChunk: send,
      fallbackSend: fallback,
    });

    const finalized = await finalizeChannelCardAfterDelivery(
      controller,
      '',
      true,
      'delivery failed',
    );

    expect(finalized).toEqual({ acknowledged: true });
    expect(send).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(controller.getAcknowledgedProviderOutputCount()).toBe(0);
  });

  test('empty complete before initial flush timer fires cancels flush and sends nothing', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => ({ id: 'stream-should-not-start' }));
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
      });

      // First append schedules a flush timer; completing before it fires cancels it.
      controller.append('buffered preview');
      const finalized = await finalizeChannelCardAfterDelivery(
        controller,
        '',
        true,
        'delivery failed',
      );
      await vi.advanceTimersByTimeAsync(1000);

      expect(finalized).toEqual({ acknowledged: true });
      expect(send).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
      expect(controller.getAcknowledgedProviderOutputCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('empty complete during 500ms throttle window cancels pending chunk and sends DONE', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const send = vi.fn(async () => {
        calls += 1;
        return { id: calls === 1 ? 'stream-visible' : 'stream-done' };
      });
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
      });

      controller.append('visible preview');
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(1);

      // Second append is throttled by 500ms; complete('') arrives at 200ms.
      controller.append('visible preview + buffered tail');
      await vi.advanceTimersByTimeAsync(200);
      expect(send).toHaveBeenCalledTimes(1);

      const finalized = await finalizeChannelCardAfterDelivery(
        controller,
        '',
        true,
        'delivery failed',
      );
      await vi.advanceTimersByTimeAsync(1000);

      expect(finalized).toEqual({ acknowledged: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toMatchObject({
        input_state: 10,
        content_raw: 'visible preview + buffered tail',
        stream_msg_id: 'stream-visible',
      });
      expect(fallback).not.toHaveBeenCalled();
      expect(controller.getAcknowledgedProviderOutputCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('empty complete concurrent with in-flight tryStartStream waits and sends DONE', async () => {
    vi.useFakeTimers();
    try {
      let resolveStart!: (resp: { id: string }) => void;
      const startPromise = new Promise<{ id: string }>((resolve) => {
        resolveStart = resolve;
      });
      let calls = 0;
      const send = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return startPromise;
        return { id: 'stream-done' };
      });
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
      });

      controller.append('in-flight preview');
      // Fire the flush timer so tryStartStream is in-flight, without resolving it yet.
      await vi.advanceTimersByTimeAsync(500);
      expect(send).toHaveBeenCalledTimes(1);

      const finalizePromise = finalizeChannelCardAfterDelivery(
        controller,
        '',
        true,
        'delivery failed',
      );

      resolveStart({ id: 'stream-concurrent' });
      const finalized = await finalizePromise;

      expect(finalized).toEqual({ acknowledged: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toMatchObject({
        input_state: 10,
        content_raw: 'in-flight preview',
        stream_msg_id: 'stream-concurrent',
      });
      expect(fallback).not.toHaveBeenCalled();
      expect(controller.getAcknowledgedProviderOutputCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('uncertain start error is never bypassed into acknowledged by empty complete', async () => {
    vi.useFakeTimers();
    try {
      const timeout = new Error('socket timed out after write');
      const send = vi.fn(async () => {
        throw timeout;
      });
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
        onDefinitiveRejection: () => false,
      });

      controller.append('preview');
      await vi.advanceTimersByTimeAsync(600);
      expect(send).toHaveBeenCalledTimes(1);

      const finalized = await finalizeChannelCardAfterDelivery(
        controller,
        '',
        true,
        'delivery failed',
      );

      expect(finalized).toEqual({ acknowledged: false, error: timeout });
      expect(send).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(controller.isActive()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('start returning no provider receipt is uncertain and rejected on empty complete', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => ({}));
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
      });

      controller.append('preview');
      await vi.advanceTimersByTimeAsync(600);
      expect(send).toHaveBeenCalledTimes(1);

      const finalized = await finalizeChannelCardAfterDelivery(
        controller,
        '',
        true,
        'delivery failed',
      );

      expect(finalized.acknowledged).toBe(false);
      expect(finalized.error).toBeInstanceOf(Error);
      expect((finalized.error as Error).message).toContain(
        'no provider receipt',
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(controller.isActive()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('visible stream DONE failure on empty complete turns into PartialChannelDeliveryError without fallback', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const send = vi.fn(async () => {
        calls += 1;
        if (calls > 1) throw 'non-error string failure';
        return { id: 'stream-visible' };
      });
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
      });

      controller.append('visible preview');
      await vi.advanceTimersByTimeAsync(600);

      const finalized = await finalizeChannelCardAfterDelivery(
        controller,
        '',
        true,
        'delivery failed',
      );

      expect(finalized.acknowledged).toBe(false);
      expect(finalized.error).toBeInstanceOf(PartialChannelDeliveryError);
      expect(finalized.error).toMatchObject({
        code: 'CHANNEL_DELIVERY_PARTIAL',
        deliveredOutputs: 1,
        cause: 'non-error string failure',
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('visible stream with whitespace baseline sends empty-notice on empty complete', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const send = vi.fn(async () => {
        calls += 1;
        return { id: calls === 1 ? 'stream-visible' : 'stream-done' };
      });
      const fallback = vi.fn(async () => {});
      const controller = new QQStreamingController({
        openid: 'user',
        msgSeq: 1,
        passiveMsgId: 'message',
        sendStreamChunk: send,
        fallbackSend: fallback,
      });

      controller.append('visible preview');
      await vi.advanceTimersByTimeAsync(600);
      // Overwrite accumulated baseline via public append() with whitespace;
      // doFlush ignores whitespace so no extra GENERATING chunk is sent.
      controller.append('   ');

      const finalized = await finalizeChannelCardAfterDelivery(
        controller,
        '   ',
        true,
        'delivery failed',
      );

      expect(finalized).toEqual({ acknowledged: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][1]).toMatchObject({
        input_state: 10,
        content_raw: '> ⚠️ 本次运行没有生成可展示的最终内容。',
        stream_msg_id: 'stream-visible',
      });
      expect(fallback).not.toHaveBeenCalled();
      expect(controller.getAcknowledgedProviderOutputCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
