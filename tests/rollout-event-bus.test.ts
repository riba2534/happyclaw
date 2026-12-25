import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  RolloutEventBus,
  type RolloutBusRecord,
} from '../src/rollout-event-bus.js';
import type { WsMessageOut } from '../src/types.js';

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-rollout-bus-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('RolloutEventBus', () => {
  it('relays peer slot events while preserving ACL and filtering self events', () => {
    const dir = makeTempDir();
    const blue = new RolloutEventBus({ busDir: dir, slot: 'a', pid: 1001 });
    const green = new RolloutEventBus({ busDir: dir, slot: 'b', pid: 2002 });

    const received: RolloutBusRecord[] = [];
    green.startSubscriber((rec) => received.push(rec), { sinceMs: 0 });

    const streamMsg: WsMessageOut = {
      type: 'stream_event',
      chatJid: 'web:main',
      runId: 'run-1',
      event: { eventType: 'text_delta', text: 'hello world' },
    };

    // Self event from green must be filtered out.
    expect(
      green.publish({
        msg: streamMsg,
        adminOnly: false,
        allowedUserIds: new Set(['u1']),
      }),
    ).toBe(true);

    // Peer event from blue must be delivered with ACL preserved.
    expect(
      blue.publish({
        msg: streamMsg,
        adminOnly: true,
        allowedUserIds: new Set(['u1', 'u2']),
      }),
    ).toBe(true);

    green.pollNow();
    green.stopSubscriber();

    expect(received).toHaveLength(1);
    expect(received[0].originSlot).toBe('a');
    expect(received[0].originPid).toBe(1001);
    expect(received[0].adminOnly).toBe(true);
    expect(received[0].allowedUserIds).toEqual(['u1', 'u2']);
    expect(received[0].msg).toEqual(streamMsg);
  });

  it('never publishes default-deny (allowedUserIds === null) frames', () => {
    const dir = makeTempDir();
    const blue = new RolloutEventBus({ busDir: dir, slot: 'a', pid: 1001 });

    const ok = blue.publish({
      msg: { type: 'typing', chatJid: 'web:secret', isTyping: true },
      adminOnly: false,
      allowedUserIds: null,
    });

    expect(ok).toBe(false);
    expect(fs.existsSync(blue.getFilePath())).toBe(false);
  });

  it('skips oversized frames without corrupting subsequent events', () => {
    const dir = makeTempDir();
    const blue = new RolloutEventBus({
      busDir: dir,
      slot: 'a',
      pid: 1001,
      maxRecordBytes: 4096,
    });
    const green = new RolloutEventBus({ busDir: dir, slot: 'b', pid: 2002 });

    const received: RolloutBusRecord[] = [];
    green.startSubscriber((rec) => received.push(rec), { sinceMs: 0 });

    const huge = blue.publish({
      msg: {
        type: 'stream_event',
        chatJid: 'web:main',
        runId: 'run-huge',
        event: { eventType: 'text_delta', text: 'x'.repeat(8000) },
      },
      adminOnly: false,
      allowedUserIds: new Set(['u1']),
    });
    expect(huge).toBe(false);

    const normal = blue.publish({
      msg: { type: 'typing', chatJid: 'web:main', isTyping: true },
      adminOnly: false,
      allowedUserIds: new Set(['u1']),
    });
    expect(normal).toBe(true);

    green.pollNow();
    green.stopSubscriber();

    expect(received).toHaveLength(1);
    expect(received[0].msg.type).toBe('typing');
  });

  it('replays catch-up events within sinceMs and skips older events', () => {
    const dir = makeTempDir();
    const blue = new RolloutEventBus({ busDir: dir, slot: 'a', pid: 1001 });
    const now = Date.now();

    blue.publish({
      msg: { type: 'typing', chatJid: 'web:old', isTyping: true },
      adminOnly: false,
      ts: now - 60_000,
    });
    blue.publish({
      msg: { type: 'typing', chatJid: 'web:recent', isTyping: true },
      adminOnly: false,
      ts: now - 2_000,
    });

    const green = new RolloutEventBus({ busDir: dir, slot: 'b', pid: 2002 });
    const received: RolloutBusRecord[] = [];
    green.startSubscriber((rec) => received.push(rec), {
      sinceMs: now - 15_000,
    });
    green.stopSubscriber();

    expect(received).toHaveLength(1);
    expect((received[0].msg as { chatJid?: string }).chatJid).toBe('web:recent');
  });

  it('handles partial writes, malformed lines, and compaction cleanly', () => {
    const dir = makeTempDir();
    const blue = new RolloutEventBus({ busDir: dir, slot: 'a', pid: 1001 });
    const green = new RolloutEventBus({ busDir: dir, slot: 'b', pid: 2002 });

    const received: RolloutBusRecord[] = [];
    green.startSubscriber((rec) => received.push(rec), { sinceMs: 0 });

    const filePath = blue.getFilePath();
    fs.mkdirSync(dir, { recursive: true });
    // Write a malformed line + half of a valid JSON record
    const validLine = JSON.stringify({
      v: 1,
      originSlot: 'a',
      originPid: 1001,
      ts: Date.now(),
      msg: { type: 'typing', chatJid: 'web:split', isTyping: false },
      adminOnly: false,
      allowedUserIds: ['u1'],
    });
    const half = Math.floor(validLine.length / 2);
    fs.appendFileSync(filePath, '{bad json\n' + validLine.slice(0, half));
    green.pollNow();
    expect(received).toHaveLength(0);

    // Finish the partial line
    fs.appendFileSync(filePath, validLine.slice(half) + '\n');
    green.pollNow();
    expect(received).toHaveLength(1);
    expect((received[0].msg as { chatJid?: string }).chatJid).toBe('web:split');

    // Compact and publish a fresh event
    green.compact();
    blue.publish({
      msg: { type: 'typing', chatJid: 'web:after-compact', isTyping: true },
      adminOnly: false,
    });
    green.pollNow();
    green.stopSubscriber();

    expect(received).toHaveLength(2);
    expect((received[1].msg as { chatJid?: string }).chatJid).toBe(
      'web:after-compact',
    );
  });

  it('publishes and relays run_seed records for long-running tasks', () => {
    const dir = makeTempDir();
    const blue = new RolloutEventBus({ busDir: dir, slot: 'a', pid: 1001 });
    const green = new RolloutEventBus({ busDir: dir, slot: 'b', pid: 2002 });

    expect(
      blue.publishRunSeed({
        chatJid: 'web:main',
        runId: 'run-old-20m',
        startedAt: Date.now() - 20 * 60 * 1000,
        snapshot: { partialText: '20 minutes of output' },
      }),
    ).toBe(true);

    const received: RolloutBusRecord[] = [];
    green.startSubscriber((rec) => received.push(rec), {
      sinceMs: Date.now() - 15_000,
    });
    green.stopSubscriber();

    expect(received).toHaveLength(1);
    expect(received[0].kind).toBe('run_seed');
    expect(received[0].seed?.runId).toBe('run-old-20m');
    expect(received[0].seed?.snapshot).toEqual({
      partialText: '20 minutes of output',
    });
  });
});
