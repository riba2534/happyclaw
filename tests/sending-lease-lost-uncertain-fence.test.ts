import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'sending-lease-lost-uncertain-fence-'),
);
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
fs.mkdirSync(storeDir, { recursive: true });
fs.mkdirSync(groupsDir, { recursive: true });

vi.mock('../src/config.js', () => ({
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/channel-reliability-store.js');
const delivery = await import('../src/channel-outbox-delivery.js');

const route = {
  provider: 'feishu',
  accountId: 'bot-primary',
  sourceJid: 'feishu:bot-primary:chat-1#root:root-1#thread:thread-1',
  chatId: 'chat-1',
  rootId: 'root-1',
  threadId: 'thread-1',
};

// Fixed future clock so tests prove injected deterministic clocks (never wall-clock Date.now())
const T0 = '2030-05-01T10:00:00.000Z';
const T_AFTER_LEASE = '2030-05-01T10:00:05.000Z';

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

function createRun(name: string, now = T0, chatSuffix = '1') {
  return store.createChannelTurnRun({
    ...route,
    chatId: `chat-${chatSuffix}`,
    sourceJid: `feishu:bot-primary:chat-${chatSuffix}#root:root-${chatSuffix}#thread:thread-${chatSuffix}`,
    idempotencyKey: `sending-fence:${name}`,
    now,
  }).run;
}

describe('post-sending lease expiry uncertain fence', () => {
  test('throw-after-sending with expired lease fences durable row as uncertain and bumps lease_token', async () => {
    let currentNow = T0;
    let tokenBeforeSend = 0;
    const run = createRun('throw-after-sending-expired', currentNow);

    const result = await delivery.deliverChannelOutboxItem({
      ...route,
      turnRunId: run.id,
      ordinal: 0,
      kind: 'text',
      payload: { text: 'throw after sending with expired lease' },
      owner: 'worker-throw-expired',
      leaseMs: 1_000,
      now: () => currentNow,
      afterPersist: (phase, item) => {
        if (phase === 'sending') {
          tokenBeforeSend = item.leaseToken;
          currentNow = T_AFTER_LEASE;
        }
      },
      delivery: {
        mode: 'single',
        send: async () => {
          throw new Error('socket hang up after provider received request');
        },
      },
    });

    expect(result.status).toBe('uncertain');
    const item = store.getChannelOutboxItem(result.itemId)!;
    expect(item.status).toBe('uncertain');
    expect(item.leaseOwner).toBeNull();
    expect(item.leaseExpiresAt).toBeNull();
    expect(item.leaseToken).toBe(tokenBeforeSend + 1);
    expect(item.error).toContain('socket hang up');

    expect(store.getUncertainChannelOutboxForTurn(run.id)?.id).toBe(
      result.itemId,
    );
    expect(store.hasUncertainChannelOutbox(run.id)).toBe(true);

    // Sibling delivery in the same turn is immediately blocked by the fence.
    const siblingSend = vi.fn(async () => ({ providerMessageId: 'om_never' }));
    const sibling = await delivery.deliverChannelOutboxItem({
      ...route,
      turnRunId: run.id,
      ordinal: 1,
      kind: 'text',
      payload: { text: 'sibling blocked by fence' },
      owner: 'worker-sibling',
      now: () => currentNow,
      delivery: { mode: 'single', send: siblingSend },
    });
    expect(sibling.status).toBe('uncertain');
    expect(siblingSend).not.toHaveBeenCalled();
  });

  test('success-after-sending with expired lease fences only that row to uncertain using injected clock', async () => {
    let currentNow = T0;
    let tokenBeforeSend = 0;
    const run = createRun('success-after-sending-expired', currentNow);

    const result = await delivery.deliverChannelOutboxItem({
      ...route,
      turnRunId: run.id,
      ordinal: 0,
      kind: 'text',
      payload: { text: 'success after sending with expired lease' },
      owner: 'worker-success-expired',
      leaseMs: 1_000,
      now: () => currentNow,
      afterPersist: (phase, item) => {
        if (phase === 'sending') {
          tokenBeforeSend = item.leaseToken;
          currentNow = T_AFTER_LEASE;
        }
      },
      delivery: {
        mode: 'single',
        send: async () => ({
          providerMessageId: 'om_late_provider_receipt',
        }),
      },
    });

    expect(result.status).toBe('uncertain');
    const item = store.getChannelOutboxItem(result.itemId)!;
    expect(item.status).toBe('uncertain');
    expect(item.leaseOwner).toBeNull();
    expect(item.leaseExpiresAt).toBeNull();
    expect(item.leaseToken).toBe(tokenBeforeSend + 1);
    expect(store.getUncertainChannelOutboxForTurn(run.id)?.id).toBe(
      result.itemId,
    );
    expect(store.hasUncertainChannelOutbox(run.id)).toBe(true);
  });

  test('cross-session isolation: leaseLost fences only its own claim and never mutates other expired rows', async () => {
    // Session B: expired `sending` row owned by another worker
    const runOtherSending = createRun('other-session-sending', T0, '2');
    const otherSendingQueued = store.enqueueChannelOutbox({
      ...route,
      chatId: 'chat-2',
      sourceJid: 'feishu:bot-primary:chat-2#root:root-2#thread:thread-2',
      turnRunId: runOtherSending.id,
      ordinal: 0,
      kind: 'text',
      payload: { text: 'other sending' },
      now: T0,
    });
    const otherSendingClaim = store.claimChannelOutboxById(
      otherSendingQueued.item.id,
      'worker-session-b',
      1_000,
      T0,
    )!;
    expect(store.markChannelOutboxSending(otherSendingClaim, T0)).toBe(true);
    const otherSendingBefore = store.getChannelOutboxItem(
      otherSendingClaim.id,
    )!;

    // Session C: expired `claimed` row owned by another worker
    const runOtherClaimed = createRun('other-session-claimed', T0, '3');
    const otherClaimedQueued = store.enqueueChannelOutbox({
      ...route,
      chatId: 'chat-3',
      sourceJid: 'feishu:bot-primary:chat-3#root:root-3#thread:thread-3',
      turnRunId: runOtherClaimed.id,
      ordinal: 0,
      kind: 'text',
      payload: { text: 'other claimed' },
      now: T0,
    });
    const otherClaimedClaim = store.claimChannelOutboxById(
      otherClaimedQueued.item.id,
      'worker-session-c',
      1_000,
      T0,
    )!;
    const otherClaimedBefore = store.getChannelOutboxItem(
      otherClaimedClaim.id,
    )!;

    // Session A loses lease on `completeChannelOutbox` after sending
    let currentNow = T0;
    const runA = createRun('session-a-lease-lost', currentNow, '1');
    const resultA = await delivery.deliverChannelOutboxItem({
      ...route,
      turnRunId: runA.id,
      ordinal: 0,
      kind: 'text',
      payload: { text: 'session a' },
      owner: 'worker-session-a',
      leaseMs: 1_000,
      now: () => currentNow,
      afterPersist: (phase) => {
        if (phase === 'sending') currentNow = T_AFTER_LEASE;
      },
      delivery: {
        mode: 'single',
        send: async () => ({ providerMessageId: 'om_a' }),
      },
    });

    expect(resultA.status).toBe('uncertain');

    // Unrelated sessions must be completely untouched (no global table scan).
    const otherSendingAfter = store.getChannelOutboxItem(otherSendingClaim.id)!;
    expect(otherSendingAfter.status).toBe('sending');
    expect(otherSendingAfter.leaseOwner).toBe('worker-session-b');
    expect(otherSendingAfter.leaseToken).toBe(otherSendingBefore.leaseToken);
    expect(otherSendingAfter.revision).toBe(otherSendingBefore.revision);

    const otherClaimedAfter = store.getChannelOutboxItem(otherClaimedClaim.id)!;
    expect(otherClaimedAfter.status).toBe('claimed');
    expect(otherClaimedAfter.leaseOwner).toBe('worker-session-c');
    expect(otherClaimedAfter.leaseToken).toBe(otherClaimedBefore.leaseToken);
    expect(otherClaimedAfter.revision).toBe(otherClaimedBefore.revision);
  });

  test('pre-send states (claimed/uploading/uploaded) are strictly rejected by failChannelOutbox(uncertain: true) and leaseLost', async () => {
    for (const preState of ['claimed', 'uploading', 'uploaded'] as const) {
      const run = createRun(`pre-send-${preState}`, T0);
      const queued = store.enqueueChannelOutbox({
        ...route,
        turnRunId: run.id,
        ordinal: 0,
        kind: 'image',
        payload: { file: `${preState}.png` },
        now: T0,
      });
      const claim = store.claimChannelOutboxById(
        queued.item.id,
        `worker-${preState}`,
        1_000,
        T0,
      )!;
      if (preState === 'uploading' || preState === 'uploaded') {
        expect(store.markChannelOutboxUploading(claim, T0)).toBe(true);
      }
      if (preState === 'uploaded') {
        expect(store.markChannelOutboxUploaded(claim, 'img_key_1', T0)).toBe(
          true,
        );
      }

      // Neither live lease nor expired lease may mark a pre-send row uncertain.
      expect(
        store.failChannelOutbox(claim, {
          error: 'pre-send failure',
          uncertain: true,
          now: T0,
        }),
      ).toBe(false);
      expect(
        store.failChannelOutbox(claim, {
          error: 'pre-send failure after expiry',
          uncertain: true,
          now: T_AFTER_LEASE,
        }),
      ).toBe(false);
      expect(store.fenceExpiredSendingChannelOutbox(claim, T_AFTER_LEASE)).toBe(
        false,
      );

      const unchanged = store.getChannelOutboxItem(claim.id)!;
      expect(unchanged.status).toBe(preState);
      expect(unchanged.leaseOwner).toBe(`worker-${preState}`);
      expect(store.hasUncertainChannelOutbox(run.id)).toBe(false);
    }

    // End-to-end upload_then_send losing lease before sending returns lease_lost, not uncertain.
    let currentNow = T0;
    const runUpload = createRun('upload-lease-lost', currentNow);
    const result = await delivery.deliverChannelOutboxItem({
      ...route,
      turnRunId: runUpload.id,
      ordinal: 0,
      kind: 'image',
      payload: { path: '/tmp/a.png' },
      owner: 'worker-upload-expired',
      leaseMs: 1_000,
      now: () => currentNow,
      afterPersist: (phase) => {
        if (phase === 'uploading') currentNow = T_AFTER_LEASE;
      },
      delivery: {
        mode: 'upload_then_send',
        upload: async () => ({ providerUploadKey: 'img_key_late' }),
        sendUploaded: async () => ({ providerMessageId: 'om_never' }),
      },
    });
    expect(result.status).toBe('lease_lost');
    expect(store.getChannelOutboxItem(result.itemId)?.status).toBe('uploading');
    expect(store.hasUncertainChannelOutbox(runUpload.id)).toBe(false);
  });

  test('stale lease token cannot fence or mutate a sending row twice', () => {
    const run = createRun('stale-token', T0);
    const queued = store.enqueueChannelOutbox({
      ...route,
      turnRunId: run.id,
      ordinal: 0,
      kind: 'text',
      payload: { text: 'once' },
      now: T0,
    });
    const claim = store.claimChannelOutboxById(
      queued.item.id,
      'worker-stale',
      1_000,
      T0,
    )!;
    expect(store.markChannelOutboxSending(claim, T0)).toBe(true);
    expect(
      store.failChannelOutbox(claim, {
        error: 'first uncertain fence',
        uncertain: true,
        now: T_AFTER_LEASE,
      }),
    ).toBe(true);
    // Old claim token is now stale and must be rejected.
    expect(
      store.failChannelOutbox(claim, {
        error: 'second stale fence',
        uncertain: true,
        now: T_AFTER_LEASE,
      }),
    ).toBe(false);
    expect(store.fenceExpiredSendingChannelOutbox(claim, T_AFTER_LEASE)).toBe(
      false,
    );
    expect(store.getChannelOutboxItem(claim.id)?.error).toBe(
      'first uncertain fence',
    );
  });
});
