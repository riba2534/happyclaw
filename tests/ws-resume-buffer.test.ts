/**
 * The resume handshake of the per-user WebSocket frame buffer: every
 * connection is answered with a ws_resume_ack that names the stream, and a
 * cursor that cannot be trusted is reported as a gap instead of being replayed.
 */
import { describe, expect, test } from 'vitest';

import { WsResumeBuffer } from '../src/ws-resume-buffer.js';

const frame = (text: string) => ({ type: 'stream_event', text });

function bufferWith(count: number, userId = 'user-a'): WsResumeBuffer {
  const buf = new WsResumeBuffer({ maxFramesPerUser: 16, frameTtlMs: 60_000 });
  for (let i = 1; i <= count; i += 1) buf.record(userId, frame(`f${i}`), 1000);
  return buf;
}

describe('ws_resume_ack', () => {
  test('is answered without a cursor, even before any frame exists', () => {
    const buf = new WsResumeBuffer();
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      1000,
    );
    expect(frames).toEqual([]);
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: expect.any(String),
      afterSeq: 0,
      latestSeq: 0,
      replayed: 0,
      gap: false,
    });
    expect(ack.streamId.length).toBeGreaterThan(0);
  });

  test('reports the current position when the client sends no cursor', () => {
    const buf = bufferWith(3);
    const { ack } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      2000,
    );
    expect(ack).toMatchObject({
      afterSeq: 3,
      latestSeq: 3,
      replayed: 0,
      gap: false,
    });
  });

  test('replays the missed frames of the same stream without a gap', () => {
    const buf = bufferWith(3);
    const { ack: first } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      2000,
    );
    buf.record('user-a', frame('f4'), 3000);
    buf.record('user-a', frame('f5'), 3000);

    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 3, streamId: first.streamId },
      4000,
    );
    expect(frames.map((f) => f.seq)).toEqual([4, 5]);
    expect(JSON.parse(frames[0]!.json)).toEqual({ ...frame('f4'), seq: 4 });
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: first.streamId,
      afterSeq: 3,
      latestSeq: 5,
      replayed: 2,
      gap: false,
    });
  });

  test('a caught-up client gets an empty replay and no gap', () => {
    const buf = bufferWith(3);
    const { ack: first } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      2000,
    );
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 3, streamId: first.streamId },
      3000,
    );
    expect(frames).toEqual([]);
    expect(ack).toMatchObject({ latestSeq: 3, replayed: 0, gap: false });
  });

  test('a cursor from another stream is a gap and replays nothing', () => {
    const buf = bufferWith(5);
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 2, streamId: 'stream-of-an-earlier-process' },
      2000,
    );
    expect(frames).toEqual([]);
    expect(ack).toMatchObject({
      afterSeq: 2,
      latestSeq: 5,
      replayed: 0,
      gap: true,
    });
    expect(ack.streamId).not.toBe('stream-of-an-earlier-process');
  });

  test('a restarted server is a new stream: the old id reads as a gap', () => {
    const before = bufferWith(4);
    const { ack: old } = before.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      2000,
    );
    // The process restarts: a fresh buffer, a fresh counter.
    const after = bufferWith(1);
    const { frames, ack } = after.resume(
      'user-a',
      { afterSeq: 4, streamId: old.streamId },
      3000,
    );
    expect(ack.streamId).not.toBe(old.streamId);
    expect(frames).toEqual([]);
    expect(ack).toMatchObject({ latestSeq: 1, replayed: 0, gap: true });
  });

  test('after restart when new latestSeq exceeds old cursor, mismatched streamId still reports gap and replays nothing', () => {
    const before = bufferWith(4);
    const { ack: old } = before.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      2000,
    );
    // Restarted process has already broadcast past the client's old cursor (8 > 4).
    const after = bufferWith(8);
    const { frames, ack } = after.resume(
      'user-a',
      { afterSeq: 4, streamId: old.streamId },
      3000,
    );
    expect(ack.streamId).not.toBe(old.streamId);
    expect(frames).toEqual([]);
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: ack.streamId,
      afterSeq: 4,
      latestSeq: 8,
      replayed: 0,
      gap: true,
    });
  });

  test('after LRU user eviction and recreation with latestSeq > afterSeq, old streamId reports gap and replays nothing', () => {
    const buf = new WsResumeBuffer({
      maxFramesPerUser: 16,
      frameTtlMs: 60_000,
      maxUsers: 16,
    });
    for (let i = 1; i <= 4; i += 1) {
      buf.record('user-a', frame(`old-${i}`), 1000);
    }
    const { ack: old } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      1500,
    );
    // Fill capacity with 16 more recent users so user-a is evicted as the least recently active.
    for (let u = 1; u <= 16; u += 1) {
      buf.record(`user-${u}`, frame('other'), 2000 + u);
    }
    // User-a's entry is recreated with a fresh counter and climbs past old cursor (8 > 4).
    for (let i = 1; i <= 8; i += 1) {
      buf.record('user-a', frame(`new-${i}`), 3000 + i);
    }
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 4, streamId: old.streamId },
      4000,
    );
    expect(ack.streamId).not.toBe(old.streamId);
    expect(frames).toEqual([]);
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: ack.streamId,
      afterSeq: 4,
      latestSeq: 8,
      replayed: 0,
      gap: true,
    });
  });

  test('a cursor ahead of the stream is a gap, with or without a stream id', () => {
    const buf = bufferWith(2);
    const { ack: current } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      2000,
    );
    for (const streamId of [current.streamId, null]) {
      const { frames, ack } = buf.resume(
        'user-a',
        { afterSeq: 9, streamId },
        3000,
      );
      expect(frames).toEqual([]);
      expect(ack).toMatchObject({
        afterSeq: 9,
        latestSeq: 2,
        replayed: 0,
        gap: true,
      });
    }
    // Nothing recorded yet for this user, but the client claims to have seen frames.
    const empty = new WsResumeBuffer();
    expect(
      empty.resume('user-a', { afterSeq: 1, streamId: null }, 1000).ack,
    ).toMatchObject({ latestSeq: 0, gap: true });
  });

  test('frames that fell out of the window are a gap; the rest are still replayed', () => {
    const buf = bufferWith(20);
    const { ack: current } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      2000,
    );
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 1, streamId: current.streamId },
      3000,
    );
    expect(ack).toMatchObject({ latestSeq: 20, replayed: 16, gap: true });
    expect(frames[0]!.seq).toBe(5);
  });

  test('the stream id stays put across frames and connections, and is per user', () => {
    const buf = new WsResumeBuffer();
    const a1 = buf.resume('user-a', { afterSeq: null, streamId: null }, 1000);
    buf.record('user-a', frame('f1'), 1500);
    const a2 = buf.resume('user-a', { afterSeq: 0, streamId: null }, 2000);
    const b = buf.resume('user-b', { afterSeq: null, streamId: null }, 2000);
    expect(a2.ack.streamId).toBe(a1.ack.streamId);
    expect(a2.ack).toMatchObject({ replayed: 1, gap: false });
    expect(b.ack.streamId).not.toBe(a1.ack.streamId);
    expect(b.ack.latestSeq).toBe(0);
  });

  test('a cleared user starts a new stream', () => {
    const buf = bufferWith(3);
    const before = buf.resume('user-a', { afterSeq: null, streamId: null });
    buf.clearUser('user-a');
    const after = buf.resume('user-a', {
      afterSeq: 3,
      streamId: before.ack.streamId,
    });
    expect(after.ack.streamId).not.toBe(before.ack.streamId);
    expect(after.ack).toMatchObject({ latestSeq: 0, gap: true });
  });

  test('an oversized frame skipped from retention reports a gap for cursors before it', () => {
    const buf = new WsResumeBuffer({
      maxFramesPerUser: 16,
      maxFrameBytes: 4096,
      frameTtlMs: 60_000,
    });
    const f1 = buf.record('user-a', frame('small-1'), 1000);
    const { ack: handshake } = buf.resume(
      'user-a',
      { afterSeq: null, streamId: null },
      1100,
    );
    expect(f1.seq).toBe(1);

    // Oversized frame gets seq=2 but is not retained in RAM.
    const f2 = buf.record('user-a', frame('x'.repeat(5000)), 1200);
    expect(f2.seq).toBe(2);

    // Cursor before the skipped frame sees a gap even when no later frame exists.
    const atSkip = buf.resume(
      'user-a',
      { afterSeq: 1, streamId: handshake.streamId },
      1300,
    );
    expect(atSkip.frames).toEqual([]);
    expect(atSkip.ack).toMatchObject({
      afterSeq: 1,
      latestSeq: 2,
      replayed: 0,
      gap: true,
    });

    // After another small frame (seq=3), cursor=1 still sees gap=true while
    // cursor=2 (already past the skipped frame) replays seq=3 cleanly with gap=false.
    const f3 = buf.record('user-a', frame('small-3'), 1400);
    expect(f3.seq).toBe(3);

    const beforeSkip = buf.resume(
      'user-a',
      { afterSeq: 1, streamId: handshake.streamId },
      1500,
    );
    expect(beforeSkip.frames.map((f) => f.seq)).toEqual([3]);
    expect(beforeSkip.ack).toMatchObject({
      afterSeq: 1,
      latestSeq: 3,
      replayed: 1,
      gap: true,
    });

    const pastSkip = buf.resume(
      'user-a',
      { afterSeq: 2, streamId: handshake.streamId },
      1600,
    );
    expect(pastSkip.frames.map((f) => f.seq)).toEqual([3]);
    expect(pastSkip.ack).toMatchObject({
      afterSeq: 2,
      latestSeq: 3,
      replayed: 1,
      gap: false,
    });
  });
});
