/**
 * Startup recovery of sessions against input that arrives while the service
 * is still starting: the Web is open seconds before the channels are
 * connected and recovery runs. The production recovery functions, against the
 * real database and the real queue.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { GroupQueue } from '../src/group-queue.js';
import { isIpcInputPayloadFilename } from '../src/ipc-delivery-recovery.js';
import type { MessageCursor, NewMessage } from '../src/types.js';
import { createRuntimeSourceHarness } from './helpers/runtime-source.js';

const paths = vi.hoisted(() => ({ root: '' }));
vi.mock('../src/config.js', async (importOriginal) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  paths.root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-recovery-'));
  for (const dir of ['store', 'groups', 'data']) {
    fs.mkdirSync(path.join(paths.root, dir), { recursive: true });
  }
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    STORE_DIR: path.join(paths.root, 'store'),
    GROUPS_DIR: path.join(paths.root, 'groups'),
    DATA_DIR: path.join(paths.root, 'data'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { discardStartupTypedIpcDeliveries } =
  await import('../src/ipc-delivery-recovery.js');

const HOME = 'web:startup-home';
const FOLDER = 'startup-home';
const NOTICE = '服务已重启，正在恢复上次未完成的任务...';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(paths.root, { recursive: true, force: true });
});

let sessions = 0;

/** One session as the previous process left it, and the process starting now. */
function startingService() {
  sessions += 1;
  const agentId = `00000000-0000-4000-8000-${String(sessions).padStart(12, '0')}`;
  const lane = `${HOME}#agent:${agentId}`;
  db.createAgent({
    id: agentId,
    group_folder: FOLDER,
    chat_jid: HOME,
    name: 'Session',
    prompt: '',
    status: 'running',
    kind: 'conversation',
    created_by: 'owner',
    created_at: new Date().toISOString(),
    completed_at: null,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
    source_kind: 'manual',
    title_source: 'manual',
  });
  db.ensureChatExists(lane);

  const queue = new GroupQueue();
  queue.setHostModeChecker(() => true);
  queue.setSerializationKeyResolver((jid) => jid);

  /** The input each run of the session read, in order. */
  const runs: string[][] = [];
  let finishRun = () => {};

  const globals: Record<string, any> = {
    fs,
    path,
    DATA_DIR: path.join(paths.root, 'data'),
    isIpcInputPayloadFilename,
    discardStartupTypedIpcDeliveries,
    logger,
    archiveInactiveConversationAgents: () => 0,
    CONVERSATION_AGENT_ARCHIVE_DAYS: 30,
    listActiveConversationAgents: () =>
      db.listActiveConversationAgents().filter((a) => a.id === agentId),
    updateAgentStatus: db.updateAgentStatus,
    broadcastAgentStatus: vi.fn(),
    lastCommittedCursor: {},
    lastAgentTimestamp: {},
    EMPTY_CURSOR: { timestamp: '', id: '' },
    resolveMessageCursorSequence: db.resolveMessageCursorSequence,
    routerCursorPersistence: { markDirty: vi.fn() },
    saveState: vi.fn(),
    getMessagesSince: db.getMessagesSince,
    getMessagesSinceBounded: db.getMessagesSinceBounded,
    storeMessageDirect: db.storeMessageDirect,
    broadcastNewMessage: vi.fn(),
    ASSISTANT_NAME: 'HappyClaw',
    queue,
    // What recovery depends on of a run: it reads from the next-pull cursor
    // when it starts, and commits its last input when it ends.
    processAgentConversation: async () => {
      const batch: NewMessage[] = db.getMessagesSince(
        lane,
        globals.lastAgentTimestamp[lane] || globals.EMPTY_CURSOR,
      );
      if (batch.length === 0) return;
      runs.push(batch.map((message) => message.id));
      db.updateAgentStatus(agentId, 'running');
      await new Promise<void>((resolve) => (finishRun = resolve));
      globals.advanceCursors(lane, cursorOf(batch[batch.length - 1]));
      db.updateAgentStatus(agentId, 'idle');
    },
  };
  const harness = createRuntimeSourceHarness(globals);
  for (const name of [
    'isCursorAfter',
    'advanceCursors',
    'rewindNextPullCursorToCommitted',
    'clearPersistedIpcDeliveriesForChats',
    'recoverStartupTypedIpcDeliveries',
    'recoverConversationAgents',
  ]) {
    harness.install(name);
  }

  const store = (id: string): NewMessage => {
    db.storeMessageDirect(
      id,
      lane,
      'owner',
      'Owner',
      id,
      new Date().toISOString(),
      false,
    );
    return db
      .getMessagesSince(lane, globals.EMPTY_CURSOR)
      .find((message) => message.id === id)!;
  };
  return {
    agentId,
    lane,
    queue,
    runs,
    globals,
    store,
    /** A Web message: stored, and its lane started, as the Web route does. */
    send(id: string): void {
      store(id);
      queue.enqueueTask(lane, `agent-conv:${agentId}:${id}`, () =>
        globals.processAgentConversation(),
      );
    },
    /** What startup does before the Web server is opened. */
    beforeWebOpens(): Set<string> {
      harness.install('resetInterruptedSessions');
      return globals.resetInterruptedSessions();
    },
    /** Input a warm Runner of the old process took over IPC and never acked. */
    handedToDeadRunner(message: NewMessage): void {
      globals.lastAgentTimestamp[lane] = cursorOf(message);
    },
    async finishRun(): Promise<void> {
      finishRun();
      await vi.waitFor(() => expect(status(agentId)).toBe('idle'));
    },
    notices: () =>
      db
        .getMessagesPage(lane, undefined, 50)
        .filter((message) => message.content === NOTICE).length,
  };
}

function cursorOf(message: NewMessage): MessageCursor {
  return {
    timestamp: message.timestamp,
    id: message.id,
    sequence: message.ingest_sequence,
  };
}

const status = (agentId: string) => db.getAgent(agentId)?.status;

describe('input that arrives while the service starts', () => {
  test('is served by its own run and not recovered a second time', async () => {
    const service = startingService();
    db.updateAgentStatus(service.agentId, 'idle');
    service.send('sent-while-starting');
    expect(service.runs).toEqual([['sent-while-starting']]);

    service.globals.recoverConversationAgents(new Set());

    expect(service.notices()).toBe(0);
    expect(service.queue.hasPendingInputTask(service.lane)).toBe(false);
    // The run is live: recovery must not report its session as idle.
    expect(status(service.agentId)).toBe('running');
    await service.finishRun();
    expect(service.runs).toHaveLength(1);
  });

  test('is read together with what the previous process left unfinished', async () => {
    const service = startingService();
    const committed = service.store('answered');
    service.globals.lastCommittedCursor[service.lane] = cursorOf(committed);
    service.handedToDeadRunner(service.store('unfinished'));

    const interrupted = service.beforeWebOpens();
    expect(status(service.agentId)).toBe('idle');
    service.send('sent-while-starting');
    service.globals.recoverConversationAgents(interrupted);

    // One run has both, the user is told once, and nothing is queued twice.
    expect(service.runs).toEqual([['unfinished', 'sent-while-starting']]);
    expect(service.notices()).toBe(1);
    expect(service.queue.hasPendingInputTask(service.lane)).toBe(false);
    await service.finishRun();
    expect(service.runs).toHaveLength(1);
  });

  test('keeps the IPC files of the run that serves it', () => {
    const service = startingService();
    const inputDir = path.join(
      paths.root,
      'data/ipc',
      FOLDER,
      'agents',
      service.agentId,
      'input',
    );
    fs.mkdirSync(inputDir, { recursive: true });
    const deliver = (message: NewMessage) =>
      fs.writeFileSync(
        path.join(inputDir, `${message.id}.json`),
        JSON.stringify({
          type: 'message',
          receipt: {
            deliveryId: message.id,
            chatJid: service.lane,
            cursor: cursorOf(message),
          },
        }),
      );
    deliver(service.store('for-the-dead-runner'));

    const interrupted = service.beforeWebOpens();
    expect(fs.readdirSync(inputDir)).toEqual([]);
    service.send('starts-a-runner');
    deliver(service.store('for-the-new-runner'));
    service.globals.recoverConversationAgents(interrupted);

    expect(fs.readdirSync(inputDir)).toEqual(['for-the-new-runner.json']);
  });
});

describe('input the previous process left', () => {
  test('is recovered when nothing has arrived since', async () => {
    const service = startingService();
    service.handedToDeadRunner(service.store('unfinished'));

    service.globals.recoverConversationAgents(service.beforeWebOpens());

    expect(service.runs).toEqual([['unfinished']]);
    expect(service.notices()).toBe(1);
    await service.finishRun();
  });

  test('is recovered behind a terminal, which serves no input', async () => {
    const service = startingService();
    service.store('unfinished');
    const interrupted = service.beforeWebOpens();
    let closeTerminal = () => {};
    service.queue.enqueueTask(
      service.lane,
      'terminal-warmup',
      () => new Promise<void>((resolve) => (closeTerminal = resolve)),
      { acceptsInput: false },
    );

    service.globals.recoverConversationAgents(interrupted);
    closeTerminal();

    await vi.waitFor(() => expect(service.runs).toEqual([['unfinished']]));
    await service.finishRun();
  });

  test('is put back in reach before anything can start a run', () => {
    const main = fs.readFileSync('src/index.ts', 'utf8');
    const resetAt = main.indexOf(' = resetInterruptedSessions();');
    expect(resetAt).toBeGreaterThan(main.indexOf('  loadState();'));
    for (const starter of [
      '  startWebServer(webRuntimeDeps);',
      '  recoverDurableFollowUps(new Set(',
    ]) {
      expect(main.indexOf(starter)).toBeGreaterThan(resetAt);
    }
  });
});
