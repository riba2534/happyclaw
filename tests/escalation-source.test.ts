import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'escalation-source-'));
vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { resolveEscalationSource } = await import('../src/escalation-source.js');

import type {
  ChannelTurnRun,
  StreamingCardRecord,
} from '../src/channel-reliability-store.js';

const JID = 'feishu:acc:oc_group';

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  db.initDatabase();
  db.ensureChatExists(JID);
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function card(snapshot: unknown = null) {
  return {
    sourceJid: JID,
    createdAt: '2026-11-06T08:00:00.000Z',
    snapshot,
  } as unknown as StreamingCardRecord;
}

function turn(correlationId: string | null) {
  return { agentId: null, correlationId } as unknown as ChannelTurnRun;
}

function storeQuestion(id: string, content: string) {
  db.storeMessageDirect(
    id,
    JID,
    'ou_user',
    'User',
    content,
    '2026-11-06T08:00:00.000Z',
    false,
  );
}

function storeAnswer(turnId: string, content: string) {
  db.storeMessageDirect(
    `answer-${turnId}`,
    JID,
    'happyclaw-agent',
    'HappyClaw',
    content,
    '2026-11-06T08:00:05.000Z',
    true,
    {
      meta: {
        turnId,
        sourceKind: 'sdk_final',
        finalizationReason: 'completed',
      },
    },
  );
}

describe('resolveEscalationSource', () => {
  test('reads the question and the persisted answer from the host records', () => {
    storeQuestion('om_q1', '  怎么重置密码？ ');
    storeAnswer('om_q1', '在设置里重置。');
    expect(resolveEscalationSource(card(), turn('om_q1'))).toEqual({
      questionMessageId: 'om_q1',
      question: '怎么重置密码？',
      answer: '在设置里重置。',
    });
  });

  test('falls back to the card snapshot when the answer row is missing', () => {
    storeQuestion('om_q2', '问题');
    expect(
      resolveEscalationSource(card({ text: '快照里的回答' }), turn('om_q2')),
    ).toMatchObject({ question: '问题', answer: '快照里的回答' });
  });

  test('an attachment-only question still escalates', () => {
    storeQuestion('om_q3', '');
    storeAnswer('om_q3', '看到了图片。');
    expect(resolveEscalationSource(card(), turn('om_q3'))).toMatchObject({
      question: '（无文字内容）',
      answer: '看到了图片。',
    });
  });

  test('reports what is missing', () => {
    expect(resolveEscalationSource(card(), turn(null))).toEqual({
      error: 'missing_input',
    });
    expect(resolveEscalationSource(card(), turn('  '))).toEqual({
      error: 'missing_input',
    });
    storeQuestion('om_q4', '问题');
    expect(resolveEscalationSource(card(), turn('om_q4'))).toEqual({
      error: 'missing_answer',
    });
    storeAnswer('om_gone', '回答');
    expect(resolveEscalationSource(card(), turn('om_gone'))).toEqual({
      error: 'missing_question',
    });
  });
});
