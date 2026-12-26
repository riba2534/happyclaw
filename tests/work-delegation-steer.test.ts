/**
 * `work_followup` with `steer`, against the real GroupQueue and index.ts's
 * own admission: an interrupt consumes the turn's input, and the Runner drops
 * one that comes before its query starts, so a Worker still starting must
 * not be interrupted before the model has begun on its assignment.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-steer-'));
vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DATA_DIR,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/container-runner.js', () => ({ killProcessTree: vi.fn() }));

const { GroupQueue } = await import('../src/group-queue.js');
const { sessionIpcDir } = await import('../src/utils.js');
const { createRuntimeSourceHarness } =
  await import('./helpers/runtime-source.js');
const { AgentBuilderTurnRegistry, agentBuilderTurnScope } =
  await import('../src/agent-builder-turn-auth.js');

const LANE = 'web:mt-ws#agent:worker-1';
let queue: InstanceType<typeof GroupQueue>;
let endRun: (() => void) | undefined;

/** The Worker's cold start: its assignment is the query in flight. */
function startWorker(): string {
  queue.enqueueTask(
    LANE,
    'run-worker-1',
    () => new Promise<void>((resolve) => (endRun = resolve)),
  );
  return queue.getActiveQueryId(LANE)!;
}

function registerRunner(): void {
  queue.registerProcess(LANE, { kill: vi.fn() } as never, {
    containerName: null,
    groupFolder: 'mt-ws',
    agentId: 'worker-1',
  });
}

/** The query the Runner is told to interrupt, if any. */
function interrupted(): string | null {
  const file = path.join(
    sessionIpcDir('mt-ws', 'worker-1'),
    'input',
    '_interrupt',
  );
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function host() {
  const queued = new Set<string>();
  const globals: Record<string, unknown> = {
    queue,
    heldSteers: new Map<string, string[]>(),
    resolveFollowUpMode: (mode?: string) => mode ?? 'queue',
    setMessageFollowUp: (_lane: string, id: string) => queued.add(id),
    getQueuedFollowUp: (_lane: string, id: string) =>
      queued.has(id) ? { id } : null,
    listQueuedFollowUps: () => [...queued].map((id) => ({ id })),
    markSteeringInterrupt: vi.fn(),
    clearSteeringInterrupt: vi.fn(),
    dispatchQueuedFollowUpFamily: vi.fn(),
    clearTrackedProcessingIndicators: vi.fn(async () => {}),
    broadcastFollowUpUpdate: vi.fn(),
  };
  const harness = createRuntimeSourceHarness(globals);
  for (const name of [
    'steerQueuedFollowUpBatch',
    'handleIncomingFollowUp',
    'releaseHeldSteer',
    'admitComposedLaneInput',
  ]) {
    harness.install(name);
  }
  const admit = globals.admitComposedLaneInput as (input: {
    laneJid: string;
    messageId: string;
    sourceJid: string;
    mode?: 'queue' | 'steer';
  }) => string;
  return {
    queued,
    follow: (messageId: string, mode?: 'queue' | 'steer') =>
      admit({ laneJid: LANE, messageId, sourceJid: LANE, mode }),
    /** As handleAgentOutput does for each stream event. */
    stream: (event: Record<string, unknown>) => {
      if (queue.markRunnerServingQuery(LANE, event as never)) {
        (globals.releaseHeldSteer as (lane: string) => void)(LANE);
      }
    },
  };
}

const modelOutput = (queryRunId: string) => ({
  eventType: 'text_delta',
  agentScope: 'main',
  text: '开始整理',
  queryRunId,
});

beforeEach(() => {
  queue = new GroupQueue();
  queue.setHostModeChecker(() => true);
});

afterEach(async () => {
  endRun?.();
  endRun = undefined;
  await new Promise((resolve) => setImmediate(resolve));
  fs.rmSync(path.join(DATA_DIR, 'ipc'), { recursive: true, force: true });
});

afterAll(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

describe('steering a delegated Worker', () => {
  test('one that is starting is interrupted once the model has begun its assignment', () => {
    const lane = host();
    const assignment = startWorker();
    expect(lane.follow('followup-1', 'steer')).toBe('steered');
    // No interrupt is left for the Runner to find before its query starts.
    registerRunner();
    expect(interrupted()).toBeNull();
    // Its own preparation for the input is not the model at work on it.
    lane.stream({
      eventType: 'status',
      statusText: 'preparing',
      queryRunId: assignment,
    });
    expect(interrupted()).toBeNull();

    lane.stream(modelOutput(assignment));
    expect(interrupted()).toBe(assignment);
    expect(lane.queued.has('followup-1')).toBe(true);
  });

  test('one at work is interrupted at once', () => {
    const lane = host();
    const assignment = startWorker();
    registerRunner();
    lane.stream(modelOutput(assignment));
    expect(lane.follow('followup-1', 'steer')).toBe('steered');
    expect(interrupted()).toBe(assignment);
  });

  test('a warm turn waits for its own first output, not the last one', () => {
    const lane = host();
    const assignment = startWorker();
    registerRunner();
    lane.stream(modelOutput(assignment));
    queue.markRunnerQueryIdle(LANE);
    const next = queue.reserveNextQuery(LANE)!;
    expect(queue.sendMessage(LANE, 'first follow-up')).toBe('sent');

    expect(lane.follow('followup-2', 'steer')).toBe('steered');
    // A late event of the turn before proves nothing.
    lane.stream(modelOutput(assignment));
    expect(interrupted()).toBeNull();
    lane.stream(modelOutput(next));
    expect(interrupted()).toBe(next);
  });

  test('a steer that ran or was withdrawn before the turn began interrupts nothing', () => {
    const lane = host();
    const assignment = startWorker();
    registerRunner();
    lane.follow('followup-1', 'steer');
    lane.queued.clear();
    lane.stream(modelOutput(assignment));
    expect(interrupted()).toBeNull();
  });

  test('of two sent while it starts, one withdrawn does not take the other along', () => {
    for (const withdrawn of ['followup-1', 'followup-2']) {
      const lane = host();
      const assignment = startWorker();
      registerRunner();
      expect(lane.follow('followup-1', 'steer')).toBe('steered');
      expect(lane.follow('followup-2', 'steer')).toBe('steered');
      lane.queued.delete(withdrawn);
      lane.stream(modelOutput(assignment));
      expect(interrupted()).toBe(assignment);
      queue = new GroupQueue();
      queue.setHostModeChecker(() => true);
      fs.rmSync(path.join(DATA_DIR, 'ipc'), { recursive: true, force: true });
    }
  });

  test('an ordinary follow-up only queues, and an idle Worker just starts', () => {
    const lane = host();
    expect(lane.follow('followup-0', 'steer')).toBe('started');
    const assignment = startWorker();
    registerRunner();
    expect(lane.follow('followup-1')).toBe('queued');
    lane.stream(modelOutput(assignment));
    expect(interrupted()).toBeNull();
  });
});

describe('an explicit stop of the query a session answers', () => {
  const cover = (...ids: string[]) =>
    queue.setCurrentQueryCoverage(LANE, queue.getActiveQueryId(LANE)!, {
      coveredCursors: ids.map((id) => ({ timestamp: id, id })),
      cursor: { timestamp: ids.at(-1)!, id: ids.at(-1)! },
    });

  test('names its inputs, whatever stage it is at; a steer names none', () => {
    const stopped = vi.fn();
    queue.setOnQueryStopped(stopped);
    startWorker();
    cover('in-1', 'in-2');
    // Still booting: the interrupt itself waits for the runner.
    expect(queue.interruptQuery(LANE)).toBe(true);
    expect(stopped).not.toHaveBeenCalled();
    expect(queue.interruptQuery(LANE, undefined, 'stop')).toBe(true);
    expect(stopped).toHaveBeenLastCalledWith(LANE, ['in-1', 'in-2']);
    registerRunner();
    stopped.mockClear();
    queue.interruptQuery(LANE, queue.getActiveQueryId(LANE)!);
    expect(stopped).not.toHaveBeenCalled();
    queue.interruptQuery(LANE, undefined, 'stop');
    expect(stopped).toHaveBeenCalledWith(LANE, ['in-1', 'in-2']);
    // A stop naming a query that is over stops nothing.
    stopped.mockClear();
    expect(queue.interruptQuery(LANE, 'query-gone', 'stop')).toBe(false);
    queue.markRunnerQueryIdle(LANE);
    expect(queue.interruptQuery(LANE, undefined, 'stop')).toBe(false);
    expect(stopped).not.toHaveBeenCalled();
  });

  test('ends what the whole turn asked for, the batch its runner booted on included', () => {
    const endDelegatingRequests = vi.fn();
    const registry = new AgentBuilderTurnRegistry();
    const globals: Record<string, unknown> = {
      endDelegatingRequests,
      activeAgentBuilderTurns: registry,
      agentBuilderTurnScope,
      getAgent: (id: string) => ({ id, group_folder: 'mt-ws' }),
    };
    const harness = createRuntimeSourceHarness(globals);
    harness.install('endRequestsOfStoppedQuery');
    // As main() wires it.
    harness.installCallArgument(
      'onQueryStopped',
      'main',
      'queue.setOnQueryStopped',
      0,
    );
    registry.set(agentBuilderTurnScope('mt-ws', 'worker-1'), LANE, 'in-cold');
    queue.setOnQueryStopped(
      globals.onQueryStopped as Parameters<typeof queue.setOnQueryStopped>[0],
    );
    startWorker();
    cover('in-piped');
    queue.interruptQuery(LANE, undefined, 'stop');
    expect(endDelegatingRequests).toHaveBeenCalledWith(LANE, [
      'in-piped',
      'in-cold',
    ]);
  });
});
