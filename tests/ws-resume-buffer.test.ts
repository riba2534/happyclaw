/**
 * The per-user WebSocket frame buffer behind `/ws?resume=1`: what a resuming
 * client gets back, that everything it does not get back is reported as a gap,
 * and what the buffer may hold.
 */
import { describe, expect, test } from 'vitest';

import {
  WsResumeBuffer,
  type BufferedWsFrame,
  type WsResumeLimits,
  type WsResumeRequest,
} from '../src/ws-resume-buffer.js';

const ABOUT = { adminOnly: false, scope: null };
const FRESH: WsResumeRequest = { afterSeq: null, streamId: null };
const all = () => true;
const frame = (text: string) => ({ type: 'stream_event', text });
const seqs = (frames: BufferedWsFrame[]) => frames.map((f) => f.seq);

/** A buffer whose `userId` has a stream with `count` frames recorded at 1000. */
function bufferWith(
  count: number,
  limits: Partial<WsResumeLimits> = {},
  userId = 'user-a',
) {
  const buf = new WsResumeBuffer({
    maxFramesPerUser: 16,
    ttlMs: 60_000,
    ...limits,
  });
  const { streamId } = buf.resume(userId, FRESH, all, 1000).ack;
  for (let i = 1; i <= count; i += 1) {
    buf.record(userId, frame(`f${i}`), ABOUT, 1000);
  }
  return { buf, streamId };
}

describe('a stream', () => {
  test('starts with the first resumable connection; before it nothing is kept', () => {
    const buf = new WsResumeBuffer();
    expect(buf.record('user-a', frame('early'), ABOUT, 900)).toBe(
      JSON.stringify(frame('early')),
    );
    expect([...buf.userIds()]).toEqual([]);
    expect(buf.bytes).toBe(0);

    const { frames, ack } = buf.resume('user-a', FRESH, all, 1000);
    expect(frames).toEqual([]);
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId: expect.stringMatching(/.+/),
      afterSeq: 0,
      latestSeq: 0,
      replayed: 0,
      gap: false,
    });
    expect([...buf.userIds()]).toEqual(['user-a']);
  });

  test('keeps its id across frames and connections, and is per user', () => {
    const { buf, streamId } = bufferWith(1);
    const again = buf.resume('user-a', FRESH, all, 2000);
    const other = buf.resume('user-b', FRESH, all, 2000);
    expect(again.ack).toMatchObject({ streamId, latestSeq: 1, gap: false });
    expect(other.ack.streamId).not.toBe(streamId);
    expect(other.ack.latestSeq).toBe(0);
  });

  test('ends, with its memory, once no client has been connected for the ttl', () => {
    const { buf, streamId } = bufferWith(3);
    buf.sweep(new Set(['user-a']), 100_000);
    // Connected: the stream stays, its expired frames do not.
    expect([...buf.userIds()]).toEqual(['user-a']);
    expect(buf.bytes).toBe(0);

    buf.record('user-a', frame('f4'), ABOUT, 110_000);
    buf.sweep(new Set(), 160_000);
    expect(buf.bytes).toBeGreaterThan(0);
    buf.sweep(new Set(), 160_001);
    expect([...buf.userIds()]).toEqual([]);
    expect(buf.bytes).toBe(0);

    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 3, streamId },
      all,
      170_000,
    );
    expect(frames).toEqual([]);
    expect(ack.streamId).not.toBe(streamId);
    expect(ack).toMatchObject({ latestSeq: 0, gap: true });
  });
});

describe('resuming', () => {
  test('replays the missed frames of the same stream without a gap', () => {
    const { buf, streamId } = bufferWith(5);
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 3, streamId },
      all,
      4000,
    );
    expect(seqs(frames)).toEqual([4, 5]);
    expect(JSON.parse(frames[0].json)).toEqual({ ...frame('f4'), seq: 4 });
    expect(ack).toEqual({
      type: 'ws_resume_ack',
      streamId,
      afterSeq: 3,
      latestSeq: 5,
      replayed: 2,
      gap: false,
    });
  });

  test('a caught-up client gets nothing and no gap', () => {
    const { buf, streamId } = bufferWith(3);
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 3, streamId },
      all,
      3000,
    );
    expect(frames).toEqual([]);
    expect(ack).toMatchObject({ latestSeq: 3, replayed: 0, gap: false });
  });

  test('a cursor from another stream, or without one, is a gap', () => {
    // As after a restart whose new count already passed the old cursor.
    const { buf, streamId } = bufferWith(8);
    for (const foreign of ['stream-of-an-earlier-process', null]) {
      const { frames, ack } = buf.resume(
        'user-a',
        { afterSeq: 4, streamId: foreign },
        all,
        2000,
      );
      expect(frames).toEqual([]);
      expect(ack).toEqual({
        type: 'ws_resume_ack',
        streamId,
        afterSeq: 4,
        latestSeq: 8,
        replayed: 0,
        gap: true,
      });
    }
  });

  test('a cursor ahead of the stream is a gap', () => {
    const { buf, streamId } = bufferWith(2);
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 9, streamId },
      all,
      3000,
    );
    expect(frames).toEqual([]);
    expect(ack).toMatchObject({ afterSeq: 9, latestSeq: 2, gap: true });
  });

  test('frames beyond the count are a gap; the rest are still replayed', () => {
    const { buf, streamId } = bufferWith(20);
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 1, streamId },
      all,
      3000,
    );
    expect(ack).toMatchObject({ latestSeq: 20, replayed: 16, gap: true });
    expect(frames[0].seq).toBe(5);
    expect(
      buf.resume('user-a', { afterSeq: 4, streamId }, all, 3000).ack,
    ).toMatchObject({ replayed: 16, gap: false });
  });

  test('expired frames are a gap even when none is left', () => {
    const { buf, streamId } = bufferWith(3);
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 1, streamId },
      all,
      61_001,
    );
    expect(frames).toEqual([]);
    expect(ack).toMatchObject({ latestSeq: 3, gap: true });
  });

  test('an oversized frame is numbered, not kept, and a gap for cursors before it', () => {
    const { buf, streamId } = bufferWith(1, { maxFrameBytes: 4096 });
    const big = buf.record('user-a', frame('x'.repeat(5000)), ABOUT, 1200);
    expect(JSON.parse(big).seq).toBe(2);
    const resumeAt = (afterSeq: number) =>
      buf.resume('user-a', { afterSeq, streamId }, all, 1300);
    expect(resumeAt(1).ack).toMatchObject({ replayed: 0, gap: true });

    buf.record('user-a', frame('small'), ABOUT, 1400);
    expect(seqs(resumeAt(1).frames)).toEqual([3]);
    expect(resumeAt(1).ack.gap).toBe(true);
    expect(seqs(resumeAt(2).frames)).toEqual([3]);
    expect(resumeAt(2).ack.gap).toBe(false);
  });

  test('a frame the user may no longer see is withheld and reported as a gap', () => {
    const { buf, streamId } = bufferWith(1);
    const about = (chatJid: string) => ({
      adminOnly: false,
      scope: { chatJid },
    });
    buf.record('user-a', frame('kept'), about('web:mine'), 1000);
    buf.record('user-a', frame('revoked'), about('web:revoked'), 1000);
    const visible = (f: BufferedWsFrame) => f.scope?.chatJid !== 'web:revoked';

    const missedBoth = buf.resume(
      'user-a',
      { afterSeq: 1, streamId },
      visible,
      2000,
    );
    expect(seqs(missedBoth.frames)).toEqual([2]);
    expect(missedBoth.ack).toMatchObject({ replayed: 1, gap: true });
    // Nothing withheld is among what this client missed.
    expect(
      buf.resume('user-a', { afterSeq: 3, streamId }, visible, 2000).ack.gap,
    ).toBe(false);
  });
});

describe('forgetting a chat', () => {
  const about = (chatJid: string, sourceJid?: string) => ({
    adminOnly: false,
    scope: { chatJid, ...(sourceJid ? { sourceJid } : {}) },
  });

  test('drops its frames for every user, frees them, and reports a gap', () => {
    const { buf, streamId } = bufferWith(0);
    const b = buf.resume('user-b', FRESH, all, 1000).ack.streamId;
    buf.record('user-a', frame('one'), about('web:x'), 1000);
    buf.record('user-a', frame('two'), about('web:x#agent:s1'), 1000);
    buf.record('user-a', frame('three'), about('web:xy'), 1000);
    buf.record('user-a', frame('four'), ABOUT, 1000);
    buf.record('user-b', frame('one'), about('web:x'), 1000);
    buf.forget('web:x#agent:s2');

    const at = (user: string, id: string, afterSeq: number) => {
      const { frames, ack } = buf.resume(
        user,
        { afterSeq, streamId: id },
        all,
        2000,
      );
      return [seqs(frames), ack.gap];
    };
    expect(at('user-a', streamId, 0)).toEqual([[3, 4], true]);
    // This client had already seen what was dropped.
    expect(at('user-a', streamId, 2)).toEqual([[3, 4], false]);
    expect(at('user-b', b, 0)).toEqual([[], true]);

    buf.forget('web:xy');
    const left = JSON.stringify({ ...frame('four'), seq: 4 }).length * 2;
    expect(buf.bytes).toBe(left);
  });

  test('finds the frames of an IM chat shown in a workspace', () => {
    const { buf, streamId } = bufferWith(0);
    buf.record('user-a', frame('im'), about('web:x', 'telegram:1'), 1000);
    buf.record('user-a', frame('web'), about('web:x'), 1000);
    buf.forget('telegram:1');
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 0, streamId },
      all,
      2000,
    );
    expect(seqs(frames)).toEqual([2]);
    expect(ack.gap).toBe(true);
  });
});

describe('memory limits', () => {
  test('by default minutes of small streaming frames are kept', () => {
    const buf = new WsResumeBuffer();
    const { streamId } = buf.resume('user-a', FRESH, all).ack;
    for (let i = 0; i < 4096; i += 1) buf.record('user-a', frame('d'), ABOUT);
    const caughtUp = () =>
      buf.resume('user-a', { afterSeq: 0, streamId }, all).ack;
    expect(caughtUp()).toMatchObject({ replayed: 4096, gap: false });
    buf.record('user-a', frame('d'), ABOUT);
    expect(caughtUp()).toMatchObject({ replayed: 4096, gap: true });
  });

  // Two bytes per UTF-16 unit, which is what a CJK string occupies.
  const text = '汉'.repeat(500);
  const size = JSON.stringify({ ...frame(text), seq: 1 }).length * 2;

  test('one user is held to a byte limit, and what it drops is a gap', () => {
    const { buf, streamId } = bufferWith(0, { maxBytesPerUser: size * 3 });
    for (let i = 0; i < 9; i += 1) buf.record('user-a', frame(text), ABOUT);
    expect(buf.bytes).toBe(size * 3);
    const { frames, ack } = buf.resume(
      'user-a',
      { afterSeq: 2, streamId },
      all,
    );
    expect(seqs(frames)).toEqual([7, 8, 9]);
    expect(ack.gap).toBe(true);
    expect(
      buf.resume('user-a', { afterSeq: 6, streamId }, all).ack,
    ).toMatchObject({ replayed: 3, gap: false });
  });

  test('all users together are held to a byte limit, oldest frames first', () => {
    const { buf, streamId } = bufferWith(0, { maxTotalBytes: size * 4 });
    const b = buf.resume('user-b', FRESH, all, 1000).ack.streamId;
    buf.record('user-a', frame(text), ABOUT, 1000);
    buf.record('user-b', frame(text), ABOUT, 1001);
    for (let i = 0; i < 4; i += 1) {
      buf.record('user-a', frame(text), ABOUT, 1002 + i);
    }
    expect(buf.bytes).toBe(size * 4);
    // The two oldest went, one of each user, and both are told.
    expect(
      buf.resume('user-a', { afterSeq: 0, streamId }, all, 1010).ack,
    ).toMatchObject({ latestSeq: 5, replayed: 4, gap: true });
    expect(
      buf.resume('user-b', { afterSeq: 0, streamId: b }, all, 1010).ack,
    ).toMatchObject({ latestSeq: 1, replayed: 0, gap: true });
  });

  test('the default limits bound a user who only ever gets large frames', () => {
    const buf = new WsResumeBuffer();
    buf.resume('user-a', FRESH, all);
    const large = frame('汉'.repeat(40_000));
    for (let i = 0; i < 256; i += 1) buf.record('user-a', large, ABOUT);
    expect(buf.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(buf.bytes).toBeGreaterThan(3 * 1024 * 1024);
  });
});
