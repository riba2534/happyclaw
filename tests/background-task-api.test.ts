import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../src/stream-event.types.js';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import {
  startTaskOutputIpcWatcher,
  type QueryWithTaskOutput,
} from '../container/agent-runner/src/task-output-ipc.js';

vi.hoisted(() => {
  process.env.WEB_SESSION_SECRET = 'task-output-test';
});
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-task-api-'));
vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  DATA_DIR: tmp,
  STORE_DIR: path.join(tmp, 'db'),
  GROUPS_DIR: path.join(tmp, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const web = await import('../src/web.js');
const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const { sessionIpcDir } = await import('../src/utils.js');
const { SESSION_COOKIE_NAME_PLAIN } = await import('../src/config.js');
const { wsClients } = await import('../src/web-context.js');
const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
const { notifyConversationContextCleared } =
  await import('../src/context-usage-events.js');
const bg = await import('../src/background-tasks.js');
const app = web.createAppForTest({
  queue: { getStatus: () => ({ groups: [] }) },
} as unknown as Parameters<typeof web.createAppForTest>[0]);
const roles = {
  owner: 'admin',
  member: 'member',
  admin: 'admin',
  guest: 'guest',
} as const;
type Actor = keyof typeof roles;
const tokens = new Map<string, string>();
const sessions = {
  host: 'owner',
  container: 'member',
  restricted: 'member',
  shared: 'owner',
  override: 'owner',
  hidden: 'owner',
  activity: 'owner',
} as const;
type Folder = keyof typeof sessions;
const runtime = (folder: Folder) => `web:${folder}#agent:sess-${folder}`;
const url = (folder: Folder) =>
  `/api/groups/web%3A${folder}/agents/sess-${folder}/background-tasks`;
const output = '/tool/output';
const file = path.join(tmp, 'session-id', 'tasks', 'secret-sdk-id.output');
fs.mkdirSync(path.dirname(file), { recursive: true });
const task = {
  eventType: 'task_start',
  taskId: 'tool',
  taskType: 'local_bash',
  isBackground: true,
  outputFile: file,
  sdkTaskId: 'secret-sdk-id',
  sessionId: 'session-id',
} as const;
const now = new Date().toISOString();
const watchers: Array<{ close: () => void }> = [];
beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'));
  fs.mkdirSync(path.join(tmp, 'groups'));
  vi.stubEnv('HAPPYCLAW_SKIP_MIGRATION_BACKUP', '1');
  db.initDatabase();
  for (const [id, role] of Object.entries(roles)) {
    db.createUser({
      id,
      username: 'user_' + id,
      password_hash: 'x',
      display_name: id,
      role,
      status: 'active',
      created_at: now,
      updated_at: now,
      ...(role === 'guest' ? { guest_owner_id: 'owner' } : {}),
    });
    const token = auth.generateSessionToken();
    tokens.set(id, token);
    db.createUserSession({
      id: token,
      user_id: id,
      ip_address: null,
      user_agent: null,
      created_at: now,
      expires_at: auth.sessionExpiresAt(),
      last_active_at: now,
    });
  }
  for (const [folder, owner] of Object.entries(sessions)) {
    const jid = 'web:' + folder;
    db.setRegisteredGroup(jid, {
      name: folder,
      folder,
      added_at: now,
      executionMode:
        folder === 'host' || folder === 'restricted' ? 'host' : 'container',
      created_by: owner,
      is_home: false,
    });
    if (folder === 'hidden' || folder === 'activity')
      db.assignWorkspaceAgentProfile(
        folder,
        db.getOrCreateDefaultAgentProfile(owner).id,
        'proactive',
        folder,
      );
    db.createAgent({
      id: 'sess-' + folder,
      group_folder: folder,
      chat_jid: jid,
      name: 'Session',
      prompt: '',
      status: 'idle',
      kind: 'conversation',
      created_by: owner,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    });
  }
  db.replaceGuestWorkspaceGrants('guest', 'owner', ['web:host', 'web:shared']);
});
afterAll(() => {
  db.closeDatabase();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  for (const watcher of watchers.splice(0)) watcher.close();
  wsClients.clear();
  bg._resetBackgroundTasksForTests();
  fs.rmSync(file, { force: true });
});
async function get(actor: Actor, route: string) {
  const cookie =
    SESSION_COOKIE_NAME_PLAIN + '=' + auth.signSessionToken(tokens.get(actor)!);
  const res = await app.request(route, { headers: { cookie } });
  const body = await res.json();
  expect(JSON.stringify(body)).not.toContain(file);
  expect(JSON.stringify(body)).not.toContain(task.sdkTaskId);
  return { status: res.status, body };
}
function serve(folder: Folder, query: QueryWithTaskOutput) {
  const watcher = startTaskOutputIpcWatcher(
    sessionIpcDir(folder, 'sess-' + folder),
    query,
    () => {},
  );
  watchers.push(watcher);
  return watcher;
}
function listen(actor: Actor) {
  const frames: any[] = [];
  wsClients.set(
    {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (data: string) => frames.push(JSON.parse(data)),
    } as unknown as WebSocket,
    { sessionId: tokens.get(actor)!, userId: actor, role: roles[actor] },
  );
  return frames;
}

it.each(['', output])(
  'checks ownership, guest denial, Host admin role and session binding for %s',
  async (suffix) => {
    bg.recordBackgroundTaskEvent(runtime('host'), task);
    const route = url('host') + suffix;
    expect((await get('guest', route)).status).toBe(403);
    for (const [actor, folder] of [
      ['member', 'host'],
      ['admin', 'host'],
      ['member', 'restricted'],
      ['owner', 'container'],
    ] as const) {
      expect((await get(actor, url(folder) + suffix)).status).toBe(404);
    }
    expect(
      (await get('owner', route.replace('sess-host', 'sess-container'))).status,
    ).toBe(404);
  },
);

it('prefers a bounded Host file and falls back to same-session control when missing', async () => {
  fs.writeFileSync(file, 'x'.repeat(70000) + 'tail');
  bg.recordBackgroundTaskEvent(runtime('host'), task);
  const getTaskOutput = vi.fn(async () => ({ output: 'live' }));
  serve('host', { getTaskOutput });
  expect(await get('owner', url('host'))).toMatchObject({
    status: 200,
    body: { tasks: [{ id: 'tool', hasOutputFile: true }] },
  });
  const result = await get('owner', url('host') + output);
  expect(result).toMatchObject({
    status: 200,
    body: { liveSource: 'file', truncated: true, totalBytes: 70004 },
  });
  expect(result.body.text).toHaveLength(65536);
  expect(result.body.text.endsWith('tail')).toBe(true);
  expect(getTaskOutput).not.toHaveBeenCalled();
  fs.unlinkSync(file);
  expect(await get('owner', url('host') + output)).toMatchObject({
    status: 200,
    body: { liveSource: 'sdk_control', text: 'live' },
  });
  expect(getTaskOutput).toHaveBeenCalledWith(task.sdkTaskId);
});

it('never resolves a Container-origin path on Host, including after a mode change', async () => {
  fs.writeFileSync(file, 'private-host-output');
  for (const folder of ['host', 'container'] as const) {
    const jid = runtime(folder);
    bg.recordBackgroundTaskEvent(jid, task, Date.now(), {
      executionMode: 'container',
    });
    expect(bg.readBackgroundTaskOutputTail(jid, task.taskId)).toBeNull();
    serve(folder, { getTaskOutput: async () => ({ output: folder }) });
  }
  const replies = await Promise.all([
    get('owner', url('host') + output),
    get('member', url('container') + output),
  ]);
  expect(replies.map((r) => r.body.text)).toEqual(['host', 'container']);
});

it('reports unsupported, missing and waiting without exposing raw SDK errors', async () => {
  const jid = runtime('container');
  const route = url('container') + output;
  expect((await get('member', route)).status).toBe(404);
  bg.recordBackgroundTaskEvent(jid, { ...task, sdkTaskId: undefined });
  expect((await get('member', route)).body.waiting).toBe(true);
  bg.recordBackgroundTaskEvent(jid, task);
  serve('container', {});
  expect((await get('member', route)).body).toMatchObject({
    unavailable: true,
    unavailableReason: 'unsupported',
  });
  bg.markSessionBackgroundTasksEndedOnRunnerExit(jid);
  expect((await get('member', route)).status).toBe(404);
  bg.recordBackgroundTaskEvent(runtime('host'), task);
  bg.markSessionBackgroundTasksEndedOnRunnerExit(runtime('host'));
  expect((await get('owner', url('host') + output)).body).toMatchObject({
    missing: true,
  });
});

it.each([false, true])(
  'uses a late Host file only for the same task row after IPC (replaced=%s)',
  async (replaced) => {
    const jid = runtime('host');
    bg.recordBackgroundTaskEvent(jid, task, 100);
    serve('host', {
      request: async () => {
        bg.markSessionBackgroundTasksEndedOnRunnerExit(jid);
        if (replaced) bg.recordBackgroundTaskEvent(jid, task, 101);
        fs.writeFileSync(file, 'late file');
        return { output: 'stale control result' };
      },
    });
    const response = await get('owner', url('host') + output);
    if (replaced) expect(response.status).toBe(404);
    else
      expect(response).toMatchObject({
        status: 200,
        body: { text: 'late file', liveSource: 'file' },
      });
  },
);

it('rejects a delayed control response after a binding changes', async () => {
  const jid = runtime('container');
  bg.recordBackgroundTaskEvent(jid, task);
  serve('container', {
    request: async () => {
      bg.recordBackgroundTaskEvent(jid, { ...task, taskId: 'replacement' });
      return { output: 'wrong task' };
    },
  });
  expect((await get('member', url('container') + output)).status).toBe(404);
});

it('keeps tool and child steps for history and guests; only the owner receives the new registry', async () => {
  const jid = runtime('shared');
  const owner = listen('owner'),
    guest = listen('guest'),
    other = listen('admin');
  web.broadcastRunStarted(jid, 'turn', Date.now());
  const trace = new TurnTraceAccumulator();
  const forward = (event: StreamEvent) => {
    trace.observe(event);
    web.broadcastStreamEvent(
      'web:shared',
      { ...event, queryRunId: 'turn' },
      'sess-shared',
    );
  };
  const observe = (event: StreamEvent) =>
    web.observeSessionBackgroundTaskStreamEvent(
      jid,
      { ...event, queryRunId: 'turn' },
      'container',
    );
  const processor = new StreamEventProcessor(
    ({ streamEvent, backgroundTaskEvent }) => {
      if (backgroundTaskEvent) observe(backgroundTaskEvent);
      if (streamEvent) forward(streamEvent);
    },
    () => {},
  );
  processor.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'tool', name: 'Bash', input: {} },
    },
  });
  processor.processAssistantMessage({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          name: 'Bash',
          id: 'tool',
          input: { command: 'printf ok', run_in_background: true },
        },
      ],
    },
  });
  processor.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'secret-sdk-id',
    tool_use_id: 'tool',
    task_type: 'local_bash',
    is_backgrounded: true,
    description: 'job',
  });
  processor.processMainToolResults({
    type: 'user',
    tool_use_result: { backgroundTaskId: task.sdkTaskId },
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tool',
          content: `Output is being written to: ${file}`,
        },
      ],
    },
  });
  processor.processSystemMessage({
    type: 'system',
    subtype: 'task_notification',
    task_id: task.sdkTaskId,
    tool_use_id: 'tool',
    status: 'completed',
    output_file: file,
    summary: 'done',
  });
  processor.cleanup();
  const child = {
    ...task,
    taskId: 'agent',
    taskType: 'local_agent',
    sdkTaskId: 'secret-sdk-child',
    taskDescription: 'inspect',
  };
  observe(child);
  forward({ ...child, toolInput: { command: 'owner-only' } });
  const tool = {
    eventType: 'tool_use_start',
    toolName: 'Read',
    parentToolUseId: 'agent',
    toolUseId: 'child',
  } as const;
  observe(tool);
  forward(tool);
  const terminal = {
    eventType: 'task_notification',
    taskId: 'agent',
    taskStatus: 'completed',
    taskResult: 'private report',
    taskResultTotalBytes: 14,
    taskResultTruncated: false,
  } as const;
  observe(terminal);
  forward(terminal);
  const content = trace.toContent({ includeThinking: true });
  expect(content?.steps).toContainEqual(
    expect.objectContaining({ kind: 'tool', toolUseId: 'tool' }),
  );
  expect(content?.steps).toContainEqual(
    expect.objectContaining({ kind: 'task', taskId: 'agent' }),
  );
  expect(JSON.stringify(content)).not.toMatch(
    /secret-sdk-id\.output|private report|owner-only/,
  );
  expect(JSON.stringify(web.buildStreamSnapshot(jid))).toContain('Read');
  expect(
    guest
      .filter((f) => f.type === 'stream_event')
      .map((f) => f.event.eventType),
  ).toEqual(
    expect.arrayContaining([
      'tool_use_start',
      'tool_result',
      'task_start',
      'task_notification',
      'tool_use_end',
    ]),
  );
  for (const frames of [guest, owner])
    expect(JSON.stringify(frames)).not.toMatch(
      /secret-sdk-id\.output|private report|secret-sdk-|sdkTaskId|taskResult|outputFile|owner-only/,
    );
  expect(guest.some((f) => f.type === 'background_tasks_updated')).toBe(false);
  expect(other.some((f) => f.type === 'background_tasks_updated')).toBe(false);
  expect(owner.some((f) => f.type === 'background_tasks_updated')).toBe(true);
  expect(
    (await get('owner', url('shared') + '/agent/output')).body,
  ).toMatchObject({ text: 'private report' });
  web.broadcastRunFinished(jid, 'turn', 'completed', Date.now());
  notifyConversationContextCleared('shared', 'sess-shared');
  expect(bg.listSessionBackgroundTasks(jid)).toEqual([]);
  expect(
    owner.filter((f) => f.type === 'background_tasks_updated').at(-1).tasks,
  ).toEqual([]);
});

it.each(['hidden', 'activity'] as const)(
  'enforces %s visibility for the proactive owner',
  async (folder) => {
    const owner = listen('owner');
    const jid = runtime(folder);
    web.observeSessionBackgroundTaskStreamEvent(
      jid,
      { ...task, toolInput: { command: 'secret-command' } },
      'container',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      jid,
      { ...task, taskType: 'local_agent', taskId: 'sub', sdkTaskId: 'sdk-sub' },
      'container',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      jid,
      {
        eventType: 'thinking_delta',
        text: 'hidden-thought',
        parentToolUseId: 'sub',
      },
      'container',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      jid,
      {
        eventType: 'task_notification',
        taskId: 'sub',
        taskResult: 'private report',
        taskStatus: 'completed',
      },
      'container',
    );
    const list = await get('owner', url(folder));
    const sub = await get('owner', url(folder) + '/sub/output');
    expect(list.body.tasks.length).toBe(folder === 'hidden' ? 0 : 2);
    expect(sub.status).toBe(folder === 'hidden' ? 404 : 200);
    expect((await get('owner', url(folder) + output)).status).toBe(404);
    expect(JSON.stringify([sub, list, owner])).not.toMatch(
      /secret-command|private report|hidden-thought/,
    );
    expect(owner.some((f) => f.type === 'background_tasks_updated')).toBe(
      folder !== 'hidden',
    );
  },
);

it.each(['hidden', 'activity', 'full'] as const)(
  'applies %s to an actual proactive turn in an assistant workspace without hiding ordinary tasks',
  async (visibility) => {
    const folder = 'override';
    db.assignWorkspaceAgentProfile(
      folder,
      db.getOrCreateDefaultAgentProfile('owner').id,
      'assistant',
      visibility,
    );
    const jid = runtime(folder);
    const frames = listen('owner');
    const send = (event: StreamEvent) =>
      web.observeSessionBackgroundTaskStreamEvent(
        jid,
        event,
        'container',
        'proactive',
      );
    const getTaskOutput = vi.fn(async () => ({ output: 'raw command output' }));
    serve(folder, { getTaskOutput });
    send({ ...task, toolInput: { command: 'private command' } });
    send({
      ...task,
      taskId: 'sub',
      taskType: 'local_agent',
      sdkTaskId: 'sdk-sub',
    });
    send({
      eventType: 'thinking_delta',
      parentToolUseId: 'sub',
      text: 'private thought',
    });
    send({
      eventType: 'text_delta',
      parentToolUseId: 'sub',
      text: 'private text',
    });
    // Later frames must not relax the originating mode.
    web.observeSessionBackgroundTaskStreamEvent(
      jid,
      {
        eventType: 'task_notification',
        taskId: 'sub',
        taskStatus: 'completed',
        taskResult: 'private answer',
        summary: 'private summary',
      },
      'container',
    );
    const list = (await get('owner', url(folder))).body.tasks;
    const result = await get('owner', url(folder) + '/sub/output');
    const updates = () =>
      frames.filter((f) => f.type === 'background_tasks_updated');
    expect(list).toHaveLength(visibility === 'hidden' ? 0 : 2);
    if (visibility === 'hidden') {
      expect(result.status).toBe(404);
      expect(updates()).toHaveLength(0);
    } else {
      expect(result.status).toBe(200);
      expect(result.body.subagentTrace.thinkingTail).toBe(
        visibility === 'full' ? 'private thought' : '',
      );
      expect(updates().at(-1).tasks).toEqual(list);
      expect(list[0]).toMatchObject({ hasOutputFile: false });
      expect(list[0].hasLiveOutput).toBeUndefined();
    }
    expect((await get('owner', url(folder) + output)).status).toBe(404);
    expect(getTaskOutput).not.toHaveBeenCalled();
    expect(JSON.stringify([frames, list, result])).not.toMatch(
      /private command|private text|private answer|private summary/,
    );
    db.setWorkspaceProcessVisibility(folder, 'hidden');
    web.observeSessionBackgroundTaskStreamEvent(
      jid,
      {
        ...task,
        taskId: 'normal',
        sdkTaskId: 'ordinary',
        toolInput: { command: 'ordinary command' },
      },
      'container',
      'assistant',
    );
    const normal = (await get('owner', url(folder))).body.tasks;
    expect(normal).toMatchObject([
      { id: 'normal', command: 'ordinary command', hasLiveOutput: true },
    ]);
    expect(updates().at(-1).tasks).toEqual(normal);
    expect((await get('owner', url(folder) + '/sub/output')).status).toBe(404);
    db.setWorkspaceInteractionMode(folder, 'proactive');
    expect((await get('owner', url(folder))).body.tasks).toEqual([]);
  },
);

it('rebinds a pre-announced warm run after the previous SDK query closes, without admitting late frames', () => {
  const jid = runtime('shared');
  const send = (event: StreamEvent) =>
    web.observeSessionBackgroundTaskStreamEvent(jid, event, 'container');
  web.broadcastRunStarted(jid, 'before', Date.now());
  send({ ...task, queryRunId: 'before' });
  web.broadcastRunFinished(jid, 'before', 'completed', Date.now());
  web.broadcastRunStarted(jid, 'after', Date.now());
  web.finalizeSessionBackgroundTasksOnRunnerExit(jid);
  send({ ...task, queryRunId: 'after' });
  web.broadcastRunFinished(jid, 'after', 'completed', Date.now());
  const done = {
    eventType: 'task_notification',
    taskId: 'tool',
    taskStatus: 'completed',
  } as const;
  send({ ...done, queryRunId: 'before', summary: 'stale' });
  expect(bg.listSessionBackgroundTasks(jid)[0].status).toBe('running');
  send({ ...done, queryRunId: 'after', summary: 'real' });
  expect(
    bg.listSessionBackgroundTasks(jid).find((t) => t.id === 'tool'),
  ).toMatchObject({ status: 'completed', summary: 'real' });
  send({ ...done, queryRunId: 'before', summary: 'stale' });
  expect(
    bg.listSessionBackgroundTasks(jid).find((t) => t.id === 'tool')?.summary,
  ).toBe('real');
});

it('does not count the Runner truncation ellipsis as part of the original answer', async () => {
  const jid = runtime('shared');
  const text = 'x'.repeat(16000);
  bg.recordBackgroundTaskEvent(jid, { ...task, taskType: 'local_agent' });
  bg.recordBackgroundTaskEvent(jid, {
    eventType: 'task_notification',
    taskId: 'tool',
    taskStatus: 'completed',
    taskResult: text + '…',
    taskResultTotalBytes: 16001,
    taskResultTruncated: true,
  });
  const result = await get('owner', url('shared') + output);
  expect(result.body.totalBytes).toBe(16001);
  expect(result.body.truncated).toBe(true);
  expect(result.body.text).toBe(text);
});

it('admits a late matching completion without restoring a snapshot or modifying a later runner', () => {
  const jid = runtime('shared');
  const send = (event: StreamEvent) =>
    web.observeSessionBackgroundTaskStreamEvent(jid, event, 'container');
  web.broadcastRunStarted(jid, 'old', Date.now());
  send({ ...task, queryRunId: 'old' });
  web.broadcastRunFinished(jid, 'old', 'completed', Date.now());
  const end = {
    eventType: 'task_notification',
    queryRunId: 'old',
    taskId: 'tool',
    taskStatus: 'completed',
  } as const;
  send(end);
  expect(bg.listSessionBackgroundTasks(jid)[0].status).toBe('completed');
  expect(web.buildStreamSnapshot(jid)).toBeNull();
  web.finalizeSessionBackgroundTasksOnRunnerExit(jid);
  web.broadcastRunStarted(jid, 'next', Date.now());
  send({ ...task, queryRunId: 'next' });
  send(end);
  expect(bg.listSessionBackgroundTasks(jid)[0].status).toBe('running');
  web.broadcastRunFinished(jid, 'next', 'completed', Date.now());
});
