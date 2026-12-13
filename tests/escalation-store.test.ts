import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  claimEscalation,
  completeEscalation,
  ESCALATION_PENDING_TTL_MS,
  ESCALATION_RETENTION_MS,
  getEscalationRequest,
  initEscalationStore,
  pruneEscalationRequests,
  settleAbandonedEscalations,
} from '../src/escalation-store.js';

const KEY = { accountId: 'acc', chatId: 'oc_a', turnRunId: 'turn_1' };
const T0 = new Date('2026-11-06T08:00:00.000Z');

function claim(overrides: Record<string, unknown> = {}) {
  return claimEscalation({
    ...KEY,
    idempotencyKey: 'esc_k',
    requesterOpenId: 'ou_a',
    now: T0,
    ...overrides,
  });
}

let conn: Database.Database;

beforeEach(() => {
  conn = new Database(':memory:');
  initEscalationStore(conn);
});

afterEach(() => {
  initEscalationStore(null);
  conn.close();
});

describe('claiming', () => {
  test('the first click claims; a concurrent click is in progress', () => {
    const first = claim();
    expect(first).toMatchObject({ kind: 'claimed', attempt: 1 });
    const second = claim({ requesterOpenId: 'ou_b' });
    expect(second.kind).toBe('in_progress');
    expect(getEscalationRequest('acc', 'oc_a', 'turn_1')).toMatchObject({
      status: 'pending',
      requesterOpenId: 'ou_a',
      attempts: 1,
    });
  });

  test('different cards do not interfere', () => {
    expect(claim().kind).toBe('claimed');
    expect(claim({ turnRunId: 'turn_2' }).kind).toBe('claimed');
    expect(claim({ chatId: 'oc_b' }).kind).toBe('claimed');
    expect(claim({ accountId: 'acc2' }).kind).toBe('claimed');
  });

  test('a stale pending request is taken over with the same key', () => {
    claim();
    const later = new Date(T0.getTime() + ESCALATION_PENDING_TTL_MS + 1);
    const taken = claim({ now: later, requesterOpenId: 'ou_b' });
    expect(taken).toMatchObject({ kind: 'claimed', attempt: 2 });
    if (taken.kind === 'claimed') {
      expect(taken.record.idempotencyKey).toBe('esc_k');
      expect(taken.record.requesterOpenId).toBe('ou_b');
    }
    // Just before the TTL elapses it is still in progress.
    const fresh = new Date(later.getTime() + ESCALATION_PENDING_TTL_MS - 1);
    expect(claim({ now: fresh }).kind).toBe('in_progress');
  });
});

describe('completing', () => {
  test('success is stored and replayed without a new attempt', () => {
    const { attempt } = claim() as { attempt: number };
    expect(
      completeEscalation(
        KEY,
        attempt,
        {
          status: 'succeeded',
          url: 'https://example.com/t/1',
          chatId: 'oc_z',
          message: 'ok',
        },
        T0,
      ),
    ).toBe(true);
    const replay = claim({ now: new Date(T0.getTime() + 5_000) });
    expect(replay.kind).toBe('replay');
    if (replay.kind === 'replay') {
      expect(replay.record).toMatchObject({
        status: 'succeeded',
        resultUrl: 'https://example.com/t/1',
        resultChatId: 'oc_z',
        resultMessage: 'ok',
        attempts: 1,
      });
    }
    // Each replay posts its own reply, so its sequence moves on.
    const again = claim({ now: new Date(T0.getTime() + 6_000) });
    expect(again.kind === 'replay' && again.record.replySeq).toBe(
      replay.kind === 'replay' ? replay.record.replySeq + 1 : -1,
    );
  });

  test.each(['failed', 'unknown'] as const)(
    'a %s request may be retried with the same key',
    (status) => {
      const first = claim() as { attempt: number };
      completeEscalation(KEY, first.attempt, { status, error: 'boom' }, T0);
      expect(getEscalationRequest('acc', 'oc_a', 'turn_1')).toMatchObject({
        status,
        error: 'boom',
      });
      const retry = claim({ now: new Date(T0.getTime() + 1_000) });
      expect(retry).toMatchObject({ kind: 'claimed', attempt: 2 });
      if (retry.kind === 'claimed') {
        expect(retry.record.idempotencyKey).toBe('esc_k');
        expect(retry.record.status).toBe('pending');
        expect(retry.record.error).toBeNull();
      }
    },
  );

  test('a late finisher of an old attempt changes nothing', () => {
    const first = claim() as { attempt: number };
    const later = new Date(T0.getTime() + ESCALATION_PENDING_TTL_MS + 1);
    const second = claim({ now: later }) as { attempt: number };
    expect(second.attempt).toBe(2);
    expect(
      completeEscalation(KEY, first.attempt, { status: 'failed', error: 'x' }),
    ).toBe(false);
    expect(getEscalationRequest('acc', 'oc_a', 'turn_1')?.status).toBe(
      'pending',
    );
    expect(
      completeEscalation(KEY, second.attempt, { status: 'succeeded' }),
    ).toBe(true);
    // A settled row is final for the same attempt too.
    expect(
      completeEscalation(KEY, second.attempt, { status: 'failed', error: 'x' }),
    ).toBe(false);
    expect(getEscalationRequest('acc', 'oc_a', 'turn_1')?.status).toBe(
      'succeeded',
    );
  });

  test('completing an unknown request does nothing', () => {
    expect(completeEscalation(KEY, 1, { status: 'succeeded' })).toBe(false);
  });
});

describe('startup repair and retention', () => {
  test('pending requests left by a dead process become unknown', () => {
    claim();
    claim({ turnRunId: 'turn_2' });
    const done = claim({ turnRunId: 'turn_3' }) as { attempt: number };
    completeEscalation({ ...KEY, turnRunId: 'turn_3' }, done.attempt, {
      status: 'succeeded',
    });
    expect(settleAbandonedEscalations(T0)).toBe(2);
    expect(getEscalationRequest('acc', 'oc_a', 'turn_1')?.status).toBe(
      'unknown',
    );
    expect(getEscalationRequest('acc', 'oc_a', 'turn_3')?.status).toBe(
      'succeeded',
    );
    // Unknown may be clicked again.
    expect(claim({ now: new Date(T0.getTime() + 1_000) }).kind).toBe('claimed');
  });

  test('old rows are pruned', () => {
    claim();
    const much = new Date(T0.getTime() + ESCALATION_RETENTION_MS + 1_000);
    expect(pruneEscalationRequests(much)).toBe(1);
    expect(getEscalationRequest('acc', 'oc_a', 'turn_1')).toBeUndefined();
  });

  test('the table refuses an unknown status', () => {
    claim();
    expect(() =>
      conn.prepare("UPDATE escalation_requests SET status = 'bogus'").run(),
    ).toThrow(/CHECK constraint/i);
  });
});
