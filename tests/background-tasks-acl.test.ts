import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Hono } from 'hono';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import type { StreamEvent } from '../src/stream-event.types.js';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  startTaskOutputIpcWatcher,
  type QueryWithTaskOutput,
} from '../container/agent-runner/src/task-output-ipc.js';

vi.hoisted(() => {
  process.env.WEB_SESSION_SECRET = 'background-task-test-secret';
});
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bg-acl-'));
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
const { projectSdkStreamEventForWeb } =
  await import('../src/workspace-interaction-runtime.js');
const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const { SESSION_COOKIE_NAME_PLAIN } = await import('../src/config.js');
const { wsClients } = await import('../src/web-context.js');
const { notifyConversationContextCleared } =
  await import('../src/context-usage-events.js');
const { GUEST_READ_ONLY_ERROR } = await import('../src/guest-access.js');
const { sessionIpcDir } = await import('../src/utils.js');
const bg = await import('../src/background-tasks.js');
const { default: routes } = await import('../src/routes/agents.js');
const app = web.createAppForTest({
  queue: { getStatus: () => ({ groups: [] }) },
} as unknown as Parameters<typeof web.createAppForTest>[0]);
const now = new Date().toISOString();
const file = path.join(tmp, 'private.output');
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
} as const;
type Folder = keyof typeof sessions;
const runtime = (folder: Folder) => `web:${folder}#agent:sess-${folder}`;
const url = (folder: Folder) =>
  `/api/groups/web%3A${folder}/agents/sess-${folder}/background-tasks`;
const output = '/tool/output';
const task = {
  eventType: 'task_start',
  taskId: 'tool',
  taskType: 'local_bash',
  isBackground: true,
  outputFile: file,
  sdkTaskId: 'secret-sdk-id',
} as const;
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
  return startTaskOutputIpcWatcher(
    sessionIpcDir(folder, 'sess-' + folder),
    query,
    () => {},
  );
}
it('uses the admin owner’s Host file before SDK and falls back when it disappears', async () => {
  fs.writeFileSync(file, 'x'.repeat(70000) + 'tail');
  bg.recordBackgroundTaskEvent(runtime('host'), task);
  const getTaskOutput = vi.fn(async () => ({ output: 'live' }));
  const watcher = serve('host', { getTaskOutput });
  try {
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
  } finally {
    watcher.close();
  }
});
it('isolates Container output from Host files, degrades on unsupported control and serves subagent traces', async () => {
  fs.writeFileSync(file, 'private-host-output');
  const jid = runtime('container');
  bg.recordBackgroundTaskEvent(jid, task);
  let watcher = serve('container', {
    getTaskOutput: async () => ({ output: 'y'.repeat(9000) }),
  });
  try {
    expect(await get('member', url('container') + output)).toMatchObject({
      status: 200,
      body: {
        liveSource: 'sdk_control',
        text: 'y'.repeat(8192),
        truncated: true,
      },
    });
    watcher.close();
    watcher = serve('container', {});
    expect(await get('member', url('container') + output)).toEqual({
      status: 200,
      body: {
        text: '',
        totalBytes: 0,
        truncated: false,
        unavailable: true,
        unavailableReason: 'unsupported',
      },
    });
    bg.recordBackgroundTaskEvent(jid, {
      ...task,
      taskType: 'remote_agent',
      taskId: 'sub',
    });
    bg.recordBackgroundTaskEvent(jid, {
      eventType: 'text_delta',
      parentToolUseId: 'sub',
      text: 'activity',
    });
    bg.recordBackgroundTaskEvent(jid, {
      eventType: 'task_notification',
      taskId: 'sub',
      taskStatus: 'completed',
      taskResult: 'report',
    });
    expect(await get('member', url('container') + '/sub/output')).toMatchObject(
      {
        status: 200,
        body: {
          text: 'report',
          subagentTrace: { textTail: 'activity', finalResult: 'report' },
        },
      },
    );
  } finally {
    watcher.close();
  }
});
it.each(['', output])(
  'checks guard, direct guest denial, ownership and session binding for %s',
  async (suffix) => {
    fs.writeFileSync(file, 'sensitive');
    bg.recordBackgroundTaskEvent(runtime('host'), task);
    const route = url('host') + suffix;
    const denied = { error: GUEST_READ_ONLY_ERROR };
    expect(await get('guest', route)).toEqual({ status: 403, body: denied });
    // Mount just the final handler, bypassing both middleware layers.
    const direct = new Hono<{
      Variables: { user: { id: string; role: 'guest' } };
    }>();
    const handler = routes.routes
      .filter(
        (r) =>
          r.method === 'GET' &&
          r.path.endsWith(
            suffix ? '/background-tasks/:taskId/output' : '/background-tasks',
          ),
      )
      .at(-1)!;
    direct.get(
      '/api/groups' + handler.path,
      async (c, next) => {
        c.set('user', { id: 'guest', role: 'guest' });
        await next();
      },
      handler.handler,
    );
    const res = await direct.request(route);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(denied);
    for (const [actor, folder] of [
      ['member', 'host'],
      ['admin', 'host'],
      ['member', 'restricted'],
      ['owner', 'container'],
    ] as const) {
      expect(await get(actor, url(folder) + suffix)).toEqual({
        status: 404,
        body: { error: 'Group not found' },
      });
    }
    expect(
      await get('owner', route.replace('sess-host', 'sess-container')),
    ).toEqual({ status: 404, body: { error: 'Session not found' } });
  },
);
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
it('strips private fields from both audiences, settles fenced tasks and clears on /clear and /fresh', () => {
  const owner = listen('owner'),
    guest = listen('guest');
  const jid = runtime('shared');
  web.broadcastRunStarted(jid, 'first', Date.now());
  web.broadcastStreamEvent(
    'web:shared',
    {
      ...task,
      queryRunId: 'first',
      taskResult: 'raw report',
      toolInput: { command: 'owner-only command' },
    },
    'sess-shared',
  );
  const streams = owner.filter((f) => f.type === 'stream_event');
  expect(streams).toHaveLength(1);
  expect(streams[0].event).not.toHaveProperty('toolInput');
  expect(guest.some((f) => f.type === 'stream_event')).toBe(false);
  expect(web.buildStreamSnapshot(jid)).toBeNull();
  expect(bg.listSessionBackgroundTasks(jid)[0].command).toBe(
    'owner-only command',
  );
  for (const frames of [owner, guest]) {
    expect(JSON.stringify(frames)).not.toMatch(
      /secret-sdk-id|private\.output|raw report|sdkTaskId|outputFile|taskResult/,
    );
  }
  const updates = () =>
    owner.filter((f) => f.type === 'background_tasks_updated');
  expect(updates().at(-1).tasks[0].status).toBe('running');
  web.broadcastRunStarted(jid, 'second', Date.now());
  web.broadcastStreamEvent(
    'web:shared',
    {
      eventType: 'task_updated',
      taskId: 'tool',
      queryRunId: 'first',
      taskPatch: { status: 'completed' },
    },
    'sess-shared',
  );
  expect(updates().at(-1).tasks[0].status).toBe('completed');
  notifyConversationContextCleared('shared', 'sess-shared');
  expect(updates().at(-1).tasks).toEqual([]);
  web.broadcastStreamEvent(
    'web:shared',
    { ...task, queryRunId: 'second' },
    'sess-shared',
  );
  web.finalizeSessionBackgroundTasksOnRunnerExit(jid);
  expect(updates().at(-1).tasks[0].status).toBe('stopped');
  notifyConversationContextCleared('shared', 'sess-shared');
  expect(bg.listSessionBackgroundTasks(jid)).toEqual([]);
  expect(guest.some((f) => f.type === 'background_tasks_updated')).toBe(false);
});

it('keeps concurrent SDK calls with the same ID isolated by session', async () => {
  const dirs = ['sess-a', 'sess-b'].map((id) => sessionIpcDir('container', id));
  const watchers = dirs.map((dir, i) =>
    startTaskOutputIpcWatcher(
      dir,
      { getTaskOutput: async () => ({ output: String(i) }) },
      () => {},
    ),
  );
  try {
    const results = await Promise.all(
      dirs.map((dir) => bg.requestBackgroundTaskLiveOutput(dir, 'same-id')),
    );
    expect(results.map((r) => r?.text)).toEqual(['0', '1']);
  } finally {
    watchers.forEach((w) => w.close());
  }
});

it.each(['host', 'container'] as const)(
  'reports waiting and terminal fallbacks in %s without exposing runner errors',
  async (folder) => {
    const actor = sessions[folder];
    const route = url(folder) + output;
    const jid = runtime(folder);
    const empty = { text: '', truncated: false, totalBytes: 0 };
    expect(await get(actor, route)).toEqual({
      status: 404,
      body: { error: 'Background task output not available' },
    });
    bg.recordBackgroundTaskEvent(jid, { ...task, sdkTaskId: undefined });
    expect(await get(actor, route)).toEqual({
      status: 200,
      body: { ...empty, waiting: true },
    });
    bg.recordBackgroundTaskEvent(jid, task);
    const watcher = serve(folder, {
      request: async () => {
        throw new Error('No such task ' + file);
      },
    });
    try {
      expect(await get(actor, route)).toEqual({
        status: 200,
        body: { ...empty, waiting: true, unavailableReason: 'not_found' },
      });
      // Task completes while the runner is still alive: falls back to terminal IPC response.
      bg.recordBackgroundTaskEvent(jid, {
        eventType: 'task_notification',
        taskId: task.taskId,
        taskStatus: 'completed',
        isBackground: true,
      });
      expect(await get(actor, route)).toEqual({
        status: 200,
        body: {
          ...empty,
          unavailableReason: 'not_found',
          ...(folder === 'host' ? { missing: true } : { unavailable: true }),
        },
      });
      // Runner exit detaches sdkTaskId so no IPC query is attempted afterward.
      const exitRes = bg.markSessionBackgroundTasksEndedOnRunnerExit(jid);
      expect(exitRes.changed).toBe(true);
      expect(exitRes.tasks[0]?.hasLiveOutput).toBeUndefined();
      expect(await get(actor, route)).toEqual(
        folder === 'host'
          ? { status: 200, body: { ...empty, missing: true } }
          : {
              status: 404,
              body: { error: 'Background task output not available' },
            },
      );
    } finally {
      watcher.close();
    }
  },
);

it('keeps background task lifecycle events and child activity out of guest frames and shared snapshots', () => {
  const owner = listen('owner');
  const guest = listen('guest');
  const jid = runtime('shared');
  const queryRunId = 'private-run';
  web.clearStreamingSnapshot(jid);
  web.broadcastRunStarted(jid, queryRunId, Date.now());
  const send = (event: StreamEvent) =>
    web.broadcastStreamEvent(
      'web:shared',
      { ...event, queryRunId },
      'sess-shared',
    );
  send({ eventType: 'text_delta', text: 'public text' });
  const before = JSON.stringify(web.buildStreamSnapshot(jid));
  expect(before).toContain('public text');
  const privateTask = {
    taskId: 'sub',
    toolInput: { command: 'private command' },
  };
  send({
    ...privateTask,
    eventType: 'task_start',
    taskType: 'remote_agent',
    isBackground: true,
    taskDescription: 'private task',
  });
  send({
    ...privateTask,
    eventType: 'task_progress',
    summary: 'private progress',
  });
  send({
    ...privateTask,
    eventType: 'task_updated',
    taskPatch: { description: 'private change' },
  });
  const parentToolUseId = 'sub';
  send({ eventType: 'text_delta', parentToolUseId, text: 'private text' });
  send({
    eventType: 'thinking_delta',
    parentToolUseId,
    text: 'private thinking',
  });
  send({
    eventType: 'tool_use_start',
    parentToolUseId,
    toolUseId: 'child',
    toolName: 'Read',
    toolInputSummary: 'private file',
  });
  send({
    eventType: 'tool_progress',
    parentToolUseId,
    toolUseId: 'child',
    elapsedSeconds: 5,
  });
  send({ eventType: 'tool_use_end', parentToolUseId, toolUseId: 'child' });
  send({
    ...privateTask,
    eventType: 'task_notification',
    taskStatus: 'completed',
    taskSummary: 'private summary',
    taskResult: 'private report',
  });
  // With no explicit flag the monitor only becomes private after recording.
  send({
    eventType: 'task_start',
    taskId: 'monitor',
    taskType: 'monitor_logs',
    taskDescription: 'private monitor',
  });
  // A foreground task promoted by a patch is private from the promotion onward.
  send({
    eventType: 'task_updated',
    taskId: 'shell',
    taskType: 'local_bash',
    taskPatch: { is_backgrounded: true },
    toolInput: { command: 'private shell' },
  });
  const ownerEvents = owner
    .filter((f) => f.type === 'stream_event')
    .map((f) => f.event);
  expect(ownerEvents).toHaveLength(12);
  for (const event of ownerEvents)
    expect(event).not.toHaveProperty('toolInput');
  expect(
    guest.filter((f) => f.type === 'stream_event').map((f) => f.event.text),
  ).toEqual(['public text']);
  expect(guest.some((f) => f.type === 'background_tasks_updated')).toBe(false);
  expect(JSON.stringify(web.buildStreamSnapshot(jid))).toEqual(before);
  expect(
    bg.readBackgroundTaskSubagentOutput(jid, 'sub')?.subagentTrace,
  ).toMatchObject({
    textTail: 'private text',
    thinkingTail: 'private thinking',
    finalResult: 'private report',
  });
  expect(bg.listSessionBackgroundTasks(jid)).toContainEqual(
    expect.objectContaining({ id: 'shell', command: 'private shell' }),
  );
  web.clearStreamingSnapshot(jid);
});
it('strips raw task inputs even when the foreground lifecycle remains visible', () => {
  const owner = listen('owner');
  const guest = listen('guest');
  const jid = runtime('shared');
  web.clearStreamingSnapshot(jid);
  web.broadcastRunStarted(jid, 'public-run', Date.now());
  for (const eventType of [
    'task_start',
    'task_progress',
    'task_updated',
    'task_notification',
  ] as const) {
    web.broadcastStreamEvent(
      'web:shared',
      {
        eventType,
        taskId: 'foreground',
        taskType: 'local_bash',
        isBackground: false,
        queryRunId: 'public-run',
        toolInput: { command: 'hidden command' },
        taskResult: 'hidden result',
        outputFile: file,
        sdkTaskId: 'hidden sdk',
      },
      'sess-shared',
    );
  }
  for (const frames of [owner, guest]) {
    const streams = frames.filter((f) => f.type === 'stream_event');
    expect(streams).toHaveLength(4);
    expect(JSON.stringify(streams)).not.toMatch(
      /hidden|toolInput"|taskResult|outputFile|sdkTaskId/,
    );
  }
  const snapshot = web.buildStreamSnapshot(jid);
  expect(snapshot).not.toBeNull();
  expect(JSON.stringify(snapshot)).not.toMatch(
    /hidden|toolInput"|taskResult|outputFile|sdkTaskId/,
  );
  web.clearStreamingSnapshot(jid);
});

function privateRun(queryRunId: string) {
  const jid = runtime('shared');
  const owner = listen('owner');
  const guest = listen('guest');
  web.clearStreamingSnapshot(jid);
  web.broadcastRunStarted(jid, queryRunId, Date.now());
  const send = (event: StreamEvent) =>
    web.broadcastStreamEvent(
      'web:shared',
      { ...event, queryRunId },
      'sess-shared',
    );
  const runner = new StreamEventProcessor(
    ({ streamEvent }) => {
      if (streamEvent) send(streamEvent);
    },
    () => {},
  );
  const ownerStream = () =>
    owner
      .filter((frame) => frame.type === 'stream_event')
      .map((frame) => frame.event as StreamEvent);
  const checkPrivate = () => {
    expect(
      guest.filter(
        (frame) =>
          frame.type === 'stream_event' ||
          frame.type === 'background_tasks_updated',
      ),
    ).toEqual([]);
    expect(web.buildStreamSnapshot(jid)).toBeNull();
  };
  return { runner, owner, guest, ownerStream, send, jid, checkPrivate };
}

it.each(['Agent', 'Bash', 'Monitor'])(
  'keeps async %s launch results and tool ends private',
  (name) => {
    const { runner, ownerStream, checkPrivate } = privateRun('launch-' + name);
    runner.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', name, id: 'async-call', input: {} }],
      },
    });
    runner.processMainToolResults({
      type: 'user',
      tool_use_result:
        name === 'Agent'
          ? { isAsync: true, agentId: 'private-agent' }
          : name === 'Bash'
            ? { backgroundTaskId: 'private-agent' }
            : {},
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'async-call',
            content:
              'Agent private-agent launched. Output: /tmp/private-agent.output',
          },
        ],
      },
    });
    runner.processToolUseSummary({ preceding_tool_use_ids: ['async-call'] });
    const frames = ownerStream();
    expect(frames).toContainEqual(
      expect.objectContaining({ eventType: 'tool_result', isBackground: true }),
    );
    expect(frames).toContainEqual(
      expect.objectContaining({
        eventType: 'tool_use_end',
        isBackground: true,
      }),
    );
    expect(JSON.stringify(frames)).not.toContain('private-agent');
    checkPrivate();
  },
);

it('keeps early and nested child frames out of guest streams and replay', () => {
  const { runner, ownerStream, jid, checkPrivate } = privateRun('nested');
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'outer',
    message: { content: [{ type: 'text', text: 'early private text' }] },
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-outer',
    tool_use_id: 'outer',
    task_type: 'local_agent',
    is_backgrounded: true,
  });
  expect(ownerStream().map((e) => e.eventType)).toEqual([
    'task_start',
    'text_delta',
  ]);
  expect(
    bg.readBackgroundTaskSubagentOutput(jid, 'outer')?.subagentTrace?.textTail,
  ).toBe('early private text');
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-child',
    tool_use_id: 'nested',
    task_type: 'local_agent',
    parent_task_id: 'sdk-outer',
    spawn_depth: 2,
  });
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'nested',
    message: {
      content: [
        { type: 'text', text: 'nested text' },
        { type: 'thinking', thinking: 'nested reasoning' },
        { type: 'tool_use', id: 'inner-read', name: 'Read', input: {} },
      ],
    },
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'sdk-child',
    status: 'completed',
    summary: 'private summary',
  });
  expect(
    ownerStream()
      .filter((e) => e.parentToolUseId === 'nested')
      .map((e) => e.eventType),
  ).toEqual(
    expect.arrayContaining(['text_delta', 'thinking_delta', 'tool_use_start']),
  );
  expect(bg.listSessionBackgroundTasks(jid).map((t) => t.id)).toEqual([
    'outer',
  ]);
  expect(bg.isSessionPrivateBackgroundTask(jid, 'nested')).toBe(true);
  checkPrivate();
});

it('keeps evicted and nested IDs private until session clear', () => {
  const { jid, ownerStream, send, checkPrivate } = privateRun('retention');
  for (let i = 0; i < 31; i++)
    send({ ...task, taskId: 'task-' + i, toolUseId: 'call-' + i });
  expect(bg.listSessionBackgroundTasks(jid)).toHaveLength(30);
  expect(bg.hasSessionBackgroundTask(jid, 'task-0')).toBe(false);
  for (const id of ['task-0', 'call-0'])
    expect(bg.isSessionPrivateBackgroundTask(jid, id)).toBe(true);
  send({
    eventType: 'task_progress',
    taskId: 'task-0',
    summary: 'evicted progress',
  });
  send({
    eventType: 'text_delta',
    parentToolUseId: 'task-0',
    text: 'evicted text',
  });
  send({
    eventType: 'tool_result',
    toolUseId: 'call-0',
    toolResult: 'evicted result',
  });
  send({
    eventType: 'task_start',
    taskId: 'nested',
    toolUseId: 'nested-call',
    isBackground: true,
    isNested: true,
    taskType: 'local_agent',
  });
  send({
    eventType: 'thinking_delta',
    parentToolUseId: 'nested-call',
    text: 'nested thinking',
  });
  send({ eventType: 'tool_use_end', toolUseId: 'nested' });
  expect(ownerStream()).toHaveLength(37);
  expect(bg.hasSessionBackgroundTask(jid, 'nested')).toBe(false);
  checkPrivate();
  bg.clearSessionBackgroundTasks(jid);
  for (const id of ['task-0', 'call-0', 'nested', 'nested-call'])
    expect(bg.isSessionPrivateBackgroundTask(jid, id)).toBe(false);
});

it.each(['hidden', 'activity'] as const)(
  'captures raw task state before proactive %s projection exactly once',
  (visibility) => {
    const queryRunId = 'projection-' + visibility;
    const { jid, owner, checkPrivate } = privateRun(queryRunId);
    const publish = (event: StreamEvent) => {
      const raw = { ...event, queryRunId, turnId: 'turn-' + visibility };
      web.observeSessionBackgroundTaskStreamEvent(
        'web:shared',
        raw,
        'sess-shared',
      );
      const projected = projectSdkStreamEventForWeb(
        'proactive',
        visibility,
        raw,
      );
      if (visibility === 'hidden') expect(projected).toBeNull();
      if (projected)
        web.broadcastStreamEvent('web:shared', projected, 'sess-shared', {
          backgroundObserved: true,
        });
    };
    publish({ ...task, toolInput: { command: 'private command' } });
    publish({
      eventType: 'task_start',
      taskType: 'local_agent',
      taskId: 'agent',
      isBackground: true,
    });
    publish({
      eventType: 'text_delta',
      parentToolUseId: 'agent',
      text: 'trace',
    });
    publish({
      eventType: 'task_notification',
      taskId: 'agent',
      taskStatus: 'completed',
      taskResult: 'private final report',
    });
    expect(bg.listSessionBackgroundTasks(jid)).toContainEqual(
      expect.objectContaining({ id: 'tool', command: 'private command' }),
    );
    // web:shared runs in container mode, so sdkTaskId is captured for IPC while
    // container outputFile paths are intentionally never bound on the host.
    expect(bg.getSessionBackgroundTaskInternal(jid, 'tool')).toMatchObject({
      sdkTaskId: task.sdkTaskId,
    });
    expect(
      bg.getSessionBackgroundTaskInternal(jid, 'tool')?.outputFile,
    ).toBeUndefined();
    expect(
      bg.readBackgroundTaskSubagentOutput(jid, 'agent')?.subagentTrace,
    ).toMatchObject({ textTail: 'trace', finalResult: 'private final report' });
    expect(
      owner.filter((f) => f.type === 'background_tasks_updated'),
    ).toHaveLength(4);
    web.broadcastRunStarted(jid, 'new-' + queryRunId, Date.now());
    publish({ ...task, taskId: 'stale' });
    publish({
      eventType: 'task_notification',
      taskId: 'tool',
      taskStatus: 'completed',
    });
    expect(bg.hasSessionBackgroundTask(jid, 'stale')).toBe(false);
    expect(bg.getSessionBackgroundTaskInternal(jid, 'tool')?.status).toBe(
      'completed',
    );
    expect(
      owner.filter((f) => f.type === 'background_tasks_updated'),
    ).toHaveLength(5);
    checkPrivate();
  },
);

it('retains the real SDK task ID only for host IPC when no tool ID exists', () => {
  const { runner, ownerStream, owner, jid, checkPrivate } =
    privateRun('opaque');
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_type: 'local_bash',
    task_id: 'sdk-internal',
    is_backgrounded: true,
  });
  const id = ownerStream()[0].taskId!;
  expect(id).toMatch(/^task-pub-/);
  expect(bg.getSessionBackgroundTaskInternal(jid, id)?.sdkTaskId).toBe(
    'sdk-internal',
  );
  expect(JSON.stringify(owner)).not.toContain('sdk-internal');
  checkPrivate();
});

it('filters private task frames before the guest-readable TurnTraceAccumulator while retaining owner output', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const queryRunId = 'shared-trace';
  const { jid } = privateRun(queryRunId);
  const accumulator = new TurnTraceAccumulator();
  const observe = (event: StreamEvent) => {
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      { ...event, queryRunId },
      'sess-shared',
    );
    const shared = bg.streamEventForSharedTrace(jid, event);
    if (shared) accumulator.observe(shared);
    return shared;
  };
  const privateEvents: StreamEvent[] = [
    {
      eventType: 'task_start',
      taskId: 'private-agent',
      taskType: 'local_agent',
      isBackground: true,
      taskDescription: 'private prompt',
    },
    {
      eventType: 'task_progress',
      taskId: 'private-agent',
      summary: 'private progress',
    },
    {
      eventType: 'text_delta',
      parentToolUseId: 'private-agent',
      text: 'private text',
    },
    {
      eventType: 'thinking_delta',
      parentToolUseId: 'private-agent',
      text: 'private reasoning',
    },
    {
      eventType: 'tool_use_start',
      parentToolUseId: 'private-agent',
      toolUseId: 'child',
      toolName: 'Read',
      toolInputSummary: 'private file',
    },
    {
      eventType: 'tool_result',
      toolUseId: 'child',
      toolResult: 'private child result',
    },
    {
      eventType: 'task_notification',
      taskId: 'private-agent',
      taskStatus: 'completed',
      taskResult: 'private final report',
    },
    {
      eventType: 'tool_result',
      isBackground: true,
      toolUseId: 'async',
      toolResult: 'private launch path',
    },
    {
      eventType: 'task_updated',
      taskId: 'promoted',
      taskType: 'local_bash',
      taskPatch: { is_backgrounded: true },
    },
    {
      eventType: 'task_start',
      taskType: 'monitor',
      taskId: 'implicit',
      taskDescription: 'private monitor',
    },
  ];
  for (const event of privateEvents) {
    expect(observe(event)).toBeNull();
    expect(bg.isPrivateBackgroundStreamEvent(jid, event)).toBe(true);
  }
  expect(accumulator.toContent({ includeThinking: true })).toBeNull();
  expect(bg.readBackgroundTaskSubagentOutput(jid, 'private-agent')?.text).toBe(
    'private final report',
  );
  observe({
    eventType: 'tool_use_start',
    toolUseId: 'visible',
    toolName: 'Read',
    toolInputSummary: 'public document',
  });
  observe({ eventType: 'tool_use_end', toolUseId: 'visible' });
  for (const eventType of [
    'task_start',
    'task_progress',
    'task_updated',
    'task_notification',
  ] as const) {
    const raw = {
      eventType,
      taskId: 'foreground',
      isBackground: false,
      toolInput: { command: 'host-only command' },
      taskResult: 'host-only result',
      outputFile: file,
      sdkTaskId: 'host-only id',
    };
    expect(observe(raw)).toEqual({
      eventType,
      taskId: 'foreground',
      isBackground: false,
    });
    expect(raw.outputFile).toBe(file);
  }
  const content = accumulator.toContent({ includeThinking: true });
  expect(content?.trace).toContainEqual(
    expect.objectContaining({
      toolUseId: 'visible',
      summary: 'public document',
    }),
  );
  expect(JSON.stringify(content)).not.toMatch(
    /host-only|private|sdkTaskId|outputFile|taskResult/,
  );
});

it.each(['Bash', 'Agent'])(
  'prunes reclassified %s rows from a live snapshot and closes them for connected guests while keeping the foreground tool',
  (name) => {
    const queryRunId = 'prune-' + name;
    const { jid, send, guest, owner } = privateRun(queryRunId);
    send({
      eventType: 'tool_use_start',
      toolUseId: 'public',
      toolName: 'Read',
      toolInputSummary: 'public document',
    });
    send({
      eventType: 'tool_use_start',
      toolUseId: 'private-call',
      toolName: name,
      toolInputSummary: 'private command',
    });
    send({
      eventType: 'task_start',
      toolUseId: 'private-call',
      taskId: 'private-task',
      taskDescription: 'private prompt',
      isBackground: false,
    });
    send({
      eventType: 'task_progress',
      taskId: 'private-task',
      summary: 'private progress',
    });
    const before = web.buildStreamSnapshot(jid)!.snapshot;
    expect(before.activeTools.map((t) => t.toolUseId)).toContain(
      'private-call',
    );
    expect(before.taskStates).toHaveProperty('private-task');
    expect(JSON.stringify(before.recentEvents)).toContain('private progress');
    expect(JSON.stringify(before.traceEvents)).toContain('private command');
    const guestCountBefore = guest.length;
    const ownerCountBefore = owner.length;
    const promotion: StreamEvent = {
      eventType: 'task_updated',
      taskId: 'private-task',
      toolUseId: 'private-call',
      taskType: name === 'Bash' ? 'local_bash' : 'local_agent',
      taskPatch: { is_backgrounded: true },
      queryRunId,
    };
    // Exercise both direct broadcasts and hidden turns with no projected frame.
    if (name === 'Bash') send(promotion);
    else
      web.observeSessionBackgroundTaskStreamEvent(
        'web:shared',
        promotion,
        'sess-shared',
      );
    const after = web.buildStreamSnapshot(jid)!.snapshot;
    expect(after.activeTools.map((t) => t.toolUseId)).toEqual(['public']);
    expect(after.taskStates).toEqual({});
    expect(JSON.stringify(after)).not.toContain('private');
    expect(JSON.stringify(after)).toContain('public document');

    // Connected guests receive sanitized close events so activeTools/taskStates do not stay stuck.
    const guestCloseEvents = guest
      .slice(guestCountBefore)
      .filter((f) => f.type === 'stream_event')
      .map((f) => f.event as StreamEvent);
    expect(guestCloseEvents).toEqual([
      { eventType: 'tool_use_end', toolUseId: 'private-call' },
      {
        eventType: 'task_notification',
        agentScope: 'task',
        taskId: 'private-task',
        toolUseId: 'private-task',
        taskStatus: 'completed',
        displayLevel: 'primary',
      },
    ]);
    // Owner must not receive the synthetic guest-only close frames.
    const ownerNewEvents = owner
      .slice(ownerCountBefore)
      .filter((f) => f.type === 'stream_event')
      .map((f) => f.event as StreamEvent);
    expect(ownerNewEvents.some((e) => e.eventType === 'tool_use_end')).toBe(
      false,
    );
    expect(
      ownerNewEvents.some((e) => e.eventType === 'task_notification'),
    ).toBe(false);
  },
);

it.each(['Bash', 'Agent', 'Task', 'Monitor', 'Workflow', 'mcp__server__run'])(
  'classifies streamed %s inputs before sharing any summary',
  async (name) => {
    const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
    const trace = new TurnTraceAccumulator();
    const { send, jid, guest } = privateRun('stream-input-' + name);
    const events: StreamEvent[] = [];
    const runner = new StreamEventProcessor(
      ({ streamEvent: event }) => {
        if (!event) return;
        events.push(event);
        send(event);
        const shared = bg.streamEventForSharedTrace(jid, event);
        if (shared) trace.observe(shared);
      },
      () => {},
    );
    const block = { type: 'tool_use', name, id: 'private-call' };
    const stream = (type: string, extra: Record<string, unknown> = {}) =>
      runner.processStreamEvent({
        type: 'stream_event',
        event: { type, index: 0, ...extra },
      });
    const delta = (partial_json: string) =>
      stream('content_block_delta', {
        delta: { type: 'input_json_delta', partial_json },
      });
    stream('content_block_start', { content_block: { ...block, input: {} } });
    const inherent = name === 'Workflow' || name === 'Monitor';
    const fields =
      name === 'Agent' || name === 'Task'
        ? { description: 'secret-token', prompt: 'secret-token' }
        : { command: 'secret-token' };
    delta(JSON.stringify(fields).slice(0, -1) + ',');
    if (!inherent) expect(JSON.stringify(events)).not.toContain('secret-token');
    delta(inherent ? '"extra":true}' : '"run_in_background":true}');
    stream('content_block_stop');
    runner.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            ...block,
            input: {
              ...fields,
              ...(inherent ? { extra: true } : { run_in_background: true }),
            },
          },
        ],
      },
    });
    const summaries = events.filter((e) =>
      JSON.stringify(e).includes('secret-token'),
    );
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.every((e) => e.isPrivateBackground === true)).toBe(true);
    if (inherent) {
      expect(events[0]).toMatchObject({
        eventType: 'tool_use_start',
        isBackground: true,
      });
    } else {
      // Guest saw the initial empty tool_use_start; promotion must close it.
      const guestEvents = guest
        .filter((f) => f.type === 'stream_event')
        .map((f) => f.event as StreamEvent);
      expect(guestEvents).toContainEqual({
        eventType: 'tool_use_end',
        toolUseId: 'private-call',
      });
    }
    expect(
      JSON.stringify([
        guest,
        web.buildStreamSnapshot(jid),
        trace.toContent({ includeThinking: true }),
      ]),
    ).not.toContain('secret-token');
    if (name === 'Bash' || name === 'mcp__server__run') {
      stream('content_block_start', {
        content_block: { ...block, id: 'public-call', input: {} },
      });
      delta('{"command":"public-command",');
      delta('"description":"test"}');
      stream('content_block_stop');
      expect(JSON.stringify(guest)).toContain('command: public-command');
    }
  },
);

it('prefers the mapped background agent_id when a stale foreground parent_tool_use_id is still registered', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream } = privateRun('agent-id-precedence');
  const events: StreamEvent[] = [];
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      events.push(event);
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Foreground Agent call remains registered in taskToolUseIds and bound to sdk-fg.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'fg-call',
        name: 'Agent',
        input: { description: 'public foreground' },
      },
    },
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-fg',
    tool_use_id: 'fg-call',
    task_type: 'local_agent',
    is_backgrounded: false,
    description: 'public foreground',
  });

  // Case 1: early partial stream_event, tool_progress, and assistant frames arrive
  // for sdk-bg BEFORE task_started, still pointing to fg-call.
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'early-partial-secret-resumed' },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    event: { type: 'message_stop' },
  });
  runner.processToolProgress({
    type: 'tool_progress',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    tool_use_id: 'bg-early-tool',
    tool_name: 'Bash',
    elapsed_time_seconds: 1,
  });
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    message: {
      content: [{ type: 'text', text: 'early-secret-resumed-text' }],
    },
  });

  // Now the resumed background agent starts with its own background task mapping.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg',
    tool_use_id: 'bg-call',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'private background',
  });

  // Case 2: subsequent partial stream_event deltas and complete frames arrive after
  // sdk-bg is mapped, still carrying stale parent_tool_use_id.
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'thinking_delta',
        thinking: 'mapped-partial-secret-resumed',
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    event: { type: 'message_stop' },
  });
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    message: {
      content: [
        { type: 'thinking', thinking: 'secret-resumed-thinking' },
        { type: 'text', text: 'secret-resumed-text' },
        {
          type: 'tool_use',
          id: 'bg-sub-tool',
          name: 'Read',
          input: { file_path: '/secret/file.ts' },
        },
      ],
    },
  });
  runner.processSubAgentMessage({
    type: 'user',
    parent_tool_use_id: 'fg-call',
    agent_id: 'sdk-bg',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'bg-sub-tool',
          content: 'secret-resumed-result',
        },
      ],
    },
  });

  const secretFrames = events.filter((e) =>
    JSON.stringify(e).includes('secret-resumed'),
  );
  expect(secretFrames.length).toBeGreaterThanOrEqual(4);
  expect(
    secretFrames.every(
      (e) => e.parentToolUseId === 'bg-call' && e.isBackground === true,
    ),
  ).toBe(true);
  expect(
    ownerStream().filter((e) => JSON.stringify(e).includes('secret-resumed'))
      .length,
  ).toBeGreaterThanOrEqual(4);
  expect(ownerStream().every((e) => e.isPrivateBackground === undefined)).toBe(
    true,
  );
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toContain('secret-resumed');
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toContain('/secret/file.ts');
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toContain('bg-early-tool');
});

it('keeps nested background task_notification private while suppressing completion toasts', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream, checkPrivate } =
    privateRun('nested-notif');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-root',
    tool_use_id: 'root-call',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'root bg',
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-child',
    tool_use_id: 'child-call',
    parent_task_id: 'sdk-root',
    task_type: 'local_bash',
    is_backgrounded: true,
    description: 'nested private child',
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'sdk-child',
    tool_use_id: 'child-call',
    status: 'completed',
    summary: 'nested child done',
  });

  // Owner sees the nested completion with isBackground: false (no toast/desktop alert).
  const childNotif = ownerStream().find(
    (e) => e.eventType === 'task_notification' && e.taskId === 'child-call',
  );
  expect(childNotif).toMatchObject({
    eventType: 'task_notification',
    taskId: 'child-call',
    isNested: true,
    isBackground: false,
  });
  // Direct host defense-in-depth also strips isBackground on nested task_notification.
  send({
    eventType: 'task_notification',
    taskId: 'synthetic-nested',
    toolUseId: 'synthetic-nested',
    taskStatus: 'completed',
    isNested: true,
    isBackground: true,
    summary: 'synthetic nested done',
  });
  const syntheticNotif = ownerStream().find(
    (e) =>
      e.eventType === 'task_notification' && e.taskId === 'synthetic-nested',
  );
  expect(syntheticNotif?.isBackground).toBe(false);
  expect(syntheticNotif?.isNested).toBe(true);

  checkPrivate();
  expect(trace.toContent({ includeThinking: true })).toBeNull();
  expect(JSON.stringify(guest)).not.toMatch(
    /nested child|synthetic|child-call/,
  );
});

it('preserves a foreground Skill parent and its public children when a private background child starts inside it', () => {
  const queryRunId = 'skill-parent-preserve';
  const { jid, send, guest } = privateRun(queryRunId);

  // Foreground Skill and a public child Read inside it.
  send({
    eventType: 'tool_use_start',
    toolUseId: 'skill-1',
    toolName: 'Skill',
    skillName: 'public-skill',
  });
  send({
    eventType: 'tool_use_start',
    toolUseId: 'public-read',
    toolName: 'Read',
    parentToolUseId: 'skill-1',
    isNested: true,
    toolInputSummary: 'public.md',
  });
  // A Bash tool inside the foreground Skill starts with empty input, then classifies as background.
  send({
    eventType: 'tool_use_start',
    toolUseId: 'private-bash',
    toolName: 'Bash',
    parentToolUseId: 'skill-1',
    isNested: true,
  });

  const guestCountBefore = guest.length;
  send({
    eventType: 'tool_progress',
    toolUseId: 'private-bash',
    toolName: 'Bash',
    parentToolUseId: 'skill-1',
    isNested: true,
    toolInputSummary: 'command: secret-inside-skill',
    isBackground: true,
    isPrivateBackground: true,
  });

  // Snapshot keeps foreground Skill and its public child, pruning only private-bash.
  const snap = web.buildStreamSnapshot(jid)!.snapshot;
  expect(snap.activeTools.map((t) => t.toolUseId)).toEqual([
    'skill-1',
    'public-read',
  ]);
  expect(JSON.stringify(snap)).not.toContain('private-bash');
  expect(JSON.stringify(snap)).not.toContain('secret-inside-skill');

  // Connected guest receives tool_use_end ONLY for private-bash, never for skill-1.
  const guestCloseEvents = guest
    .slice(guestCountBefore)
    .filter((f) => f.type === 'stream_event')
    .map((f) => f.event as StreamEvent);
  expect(guestCloseEvents).toEqual([
    {
      eventType: 'tool_use_end',
      toolUseId: 'private-bash',
      parentToolUseId: 'skill-1',
    },
  ]);
  expect(bg.isSessionPrivateBackgroundTask(jid, 'skill-1')).toBe(false);
  expect(bg.isSessionPrivateBackgroundTask(jid, 'private-bash')).toBe(true);
});

it('buffers early child stream_event and tool_progress without agent_id until background task_started classifies the parent', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream, checkPrivate } = privateRun(
    'early-child-no-agent-id',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Early partial frames and tool_progress arrive with ONLY parent_tool_use_id (no agent_id)
  // before the background task_started registers the parent.
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'early-bg-call',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'early-secret-without-agent-id' },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'early-bg-call',
    event: { type: 'message_stop' },
  });
  runner.processToolProgress({
    type: 'tool_progress',
    parent_tool_use_id: 'early-bg-call',
    tool_use_id: 'early-sub-tool',
    tool_name: 'Bash',
    elapsed_time_seconds: 1,
  });

  // Nothing leaked before classification.
  expect(ownerStream()).toEqual([]);
  checkPrivate();

  // Background task_started classifies early-bg-call and replays buffered frames privately.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-early-bg',
    tool_use_id: 'early-bg-call',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'early private bg',
  });
  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'text_delta' &&
        e.text === 'early-secret-without-agent-id' &&
        e.parentToolUseId === 'early-bg-call',
    ),
  ).toBe(true);
  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'tool_progress' &&
        e.toolUseId === 'early-sub-tool' &&
        e.parentToolUseId === 'early-bg-call',
    ),
  ).toBe(true);
  checkPrivate();
  expect(trace.toContent({ includeThinking: true })).toBeNull();
  expect(JSON.stringify(guest)).not.toContain('early-secret-without-agent-id');
});

it('keeps late task_progress and task_updated frames private after background task_notification', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream, checkPrivate } = privateRun(
    'late-lifecycle-after-notif',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-done',
    tool_use_id: 'done-call',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'private done task',
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'sdk-done',
    tool_use_id: 'done-call',
    status: 'completed',
    summary: 'done summary',
  });

  // Delayed progress & updated frames arrive after task_notification (both with and without tool_use_id).
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-done',
    tool_use_id: 'done-call',
    summary: 'late-secret-progress',
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_updated',
    task_id: 'sdk-done',
    patch: { description: 'late-secret-patch' },
  });

  // Stale task_progress after completion is suppressed so completed cards never reopen;
  // late task_updated stays correlated privately to done-call.
  const lateOwnerFrames = ownerStream().filter((e) =>
    JSON.stringify(e).includes('late-secret'),
  );
  expect(lateOwnerFrames).toHaveLength(1);
  expect(lateOwnerFrames[0]).toMatchObject({
    eventType: 'task_updated',
    taskId: 'done-call',
  });
  expect(
    web.buildStreamSnapshot(jid, { audience: 'owner' })?.snapshot.taskStates[
      'done-call'
    ]?.status,
  ).toBe('completed');
  checkPrivate();
  expect(trace.toContent({ includeThinking: true })).toBeNull();
  expect(JSON.stringify(guest)).not.toContain('late-secret');
});

it('holds early child frames across empty content_block_start until background classification completes', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream, checkPrivate } = privateRun(
    'hold-until-classified',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Child arrives BEFORE content_block_start.
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-agent-1',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'pre-start-secret' },
    },
  });
  // Empty Agent content_block_start must NOT prematurely replay queued children as foreground.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'bg-agent-1',
        name: 'Agent',
        input: {},
      },
    },
  });
  // Child arriving BETWEEN content_block_start and input classification must also stay pending.
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-agent-1',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'mid-stream-secret' },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-agent-1',
    event: { type: 'message_stop' },
  });

  // Neither secret may leak before classification.
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(/pre-start-secret|mid-stream-secret/);

  // Complete input with run_in_background: true, then SDK task_started classifies
  // bg-agent-1 and replays buffered frames privately.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          description: 'bg task',
          prompt: 'inspect',
          run_in_background: true,
        }),
      },
    },
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg-agent-1',
    tool_use_id: 'bg-agent-1',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'bg task',
  });
  expect(
    ownerStream().some(
      (e) => e.eventType === 'text_delta' && e.text === 'pre-start-secret',
    ),
  ).toBe(true);
  expect(
    ownerStream().some(
      (e) => e.eventType === 'thinking_delta' && e.text === 'mid-stream-secret',
    ),
  ).toBe(true);
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(/pre-start-secret|mid-stream-secret/);
});

it('suppresses nested TodoWrite updates inside a background subagent from guests and shared snapshots', () => {
  const { send, jid, guest } = privateRun('nested-todowrite');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (event) send(event);
    },
    () => {},
  );

  // Main agent sets a public todo first.
  send({
    eventType: 'todo_update',
    todos: [{ id: '1', content: 'public todo', status: 'in_progress' }],
  });
  // Background subagent starts and streams a TodoWrite call.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg-todo',
    tool_use_id: 'bg-todo-parent',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'bg todo agent',
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-todo-parent',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'nested-todo-call',
        name: 'TodoWrite',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-todo-parent',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          todos: [
            { id: 's1', content: 'secret-subagent-todo', status: 'pending' },
          ],
        }),
      },
    },
  });

  expect(JSON.stringify(guest)).not.toContain('secret-subagent-todo');
  expect(web.buildStreamSnapshot(jid)?.snapshot.todos).toEqual([
    { id: '1', content: 'public todo', status: 'in_progress' },
  ]);
});

it('enforces proactive process_visibility on background task broadcasts and REST endpoints', async () => {
  const jid = runtime('shared');
  const owner = listen('owner');
  try {
    const profile = db.getOrCreateDefaultAgentProfile('owner');
    db.assignWorkspaceAgentProfile('shared', profile.id, 'proactive', 'hidden');
    web.broadcastRunStarted(jid, 'pro-vis', Date.now());

    // Record both a shell task and a subagent task with thinking, text, tools, and final result.
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'task_start',
        taskId: 'pro-shell',
        taskType: 'local_bash',
        sdkTaskId: 'sdk-pro-shell',
        outputFile: file,
        isBackground: true,
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'task_start',
        taskId: 'pro-agent',
        taskType: 'local_agent',
        isBackground: true,
        taskDescription: 'Proactive subagent',
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'thinking_delta',
        parentToolUseId: 'pro-agent',
        text: 'proactive reasoning',
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'text_delta',
        parentToolUseId: 'pro-agent',
        text: 'proactive model text',
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'tool_use_start',
        parentToolUseId: 'pro-agent',
        toolUseId: 'pro-read',
        toolName: 'Read',
        toolInputSummary: 'file_path: README.md',
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'tool_use_start',
        parentToolUseId: 'pro-agent',
        toolUseId: 'pro-send',
        toolName: 'mcp__happyclaw__send_message',
        toolInputSummary: '{"text":"secret-send-payload"}',
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'tool_progress',
        parentToolUseId: 'pro-agent',
        toolUseId: 'pro-send',
        toolName: 'mcp__happyclaw__send_message',
        toolInputSummary: '{"text":"secret-send-payload-progress"}',
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'task_notification',
        taskId: 'pro-agent',
        taskStatus: 'completed',
        summary: 'proactive secret summary',
        taskResult: 'proactive final answer',
        isBackground: true,
        queryRunId: 'pro-vis',
      },
      'sess-shared',
    );

    // At `hidden`: no background_tasks_updated broadcast, list is empty, outputs are 404.
    expect(owner.some((f) => f.type === 'background_tasks_updated')).toBe(
      false,
    );
    expect(await get('owner', url('shared'))).toEqual({
      status: 200,
      body: { tasks: [] },
    });
    expect(await get('owner', `${url('shared')}/pro-agent/output`)).toEqual({
      status: 404,
      body: { error: 'Background task output not available' },
    });
    expect(await get('owner', `${url('shared')}/pro-shell/output`)).toEqual({
      status: 404,
      body: { error: 'Background task output not available' },
    });

    // At `activity`: task structure is listed without summary/tool-output flags;
    // subagent output exposes only tools (no thinking, text, or finalResult); shell output stays 404.
    db.setWorkspaceProcessVisibility('shared', 'activity');
    const actList = await get('owner', url('shared'));
    expect(actList.status).toBe(200);
    expect(JSON.stringify(actList.body)).not.toContain(
      'proactive secret summary',
    );
    expect(actList.body.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'pro-shell',
          hasOutputFile: false,
        }),
        expect.objectContaining({
          id: 'pro-agent',
          hasSubagentTrace: true,
        }),
      ]),
    );
    expect(
      actList.body.tasks.find((t: any) => t.id === 'pro-shell')?.hasLiveOutput,
    ).toBeUndefined();
    expect(await get('owner', `${url('shared')}/pro-shell/output`)).toEqual({
      status: 404,
      body: { error: 'Background task output not available' },
    });
    const actSub = await get('owner', `${url('shared')}/pro-agent/output`);
    expect(actSub.status).toBe(200);
    expect(actSub.body).toMatchObject({
      text: '',
      truncated: false,
      totalBytes: 0,
      subagentTrace: {
        thinkingTail: '',
        textTail: '',
        recentTools: expect.arrayContaining([
          expect.objectContaining({ kind: 'tool' }),
        ]),
      },
    });
    expect(JSON.stringify(actSub.body)).not.toContain('secret-send-payload');
    expect(actSub.body.subagentTrace).not.toHaveProperty('finalResult');

    // At `full`: subagent output includes thinkingTail, still strips model text & finalResult.
    db.setWorkspaceProcessVisibility('shared', 'full');
    const fullSub = await get('owner', `${url('shared')}/pro-agent/output`);
    expect(fullSub.status).toBe(200);
    expect(fullSub.body).toMatchObject({
      text: '',
      truncated: false,
      totalBytes: 0,
      subagentTrace: {
        thinkingTail: 'proactive reasoning',
        textTail: '',
      },
    });
    expect(JSON.stringify(fullSub.body)).not.toContain('secret-send-payload');
    expect(fullSub.body.subagentTrace).not.toHaveProperty('finalResult');
  } finally {
    db.setWorkspaceInteractionMode('shared', 'assistant');
    db.setWorkspaceProcessVisibility('shared', 'activity');
    bg.clearSessionBackgroundTasks(jid);
  }
});

it('strips output_file from taskPatch before Web delivery and shared trace', () => {
  const { send, jid, ownerStream, guest } = privateRun('strip-patch-file');
  send({
    eventType: 'task_updated',
    taskId: 'fg-task',
    toolUseId: 'fg-task',
    isBackground: false,
    taskPatch: {
      status: 'running',
      output_file: '/tmp/secret-host-path.output',
    } as StreamEvent['taskPatch'],
  });
  expect(JSON.stringify(ownerStream())).not.toContain(
    '/tmp/secret-host-path.output',
  );
  expect(JSON.stringify(guest)).not.toContain('/tmp/secret-host-path.output');
  const shared = bg.streamEventForSharedTrace(jid, {
    eventType: 'task_updated',
    taskId: 'fg-task',
    isBackground: false,
    taskPatch: {
      status: 'running',
      output_file: '/tmp/secret-host-path.output',
    } as StreamEvent['taskPatch'],
  });
  expect(JSON.stringify(shared)).not.toContain('/tmp/secret-host-path.output');
});

it('isolates interleaved pending TodoWrite inputs at the same block index across main and background subagent streams', () => {
  const { send, jid, guest } = privateRun('interleaved-todowrite');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (event) send(event);
    },
    () => {},
  );

  // Background subagent is already running and classified.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg-interleaved',
    tool_use_id: 'bg-interleaved',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'bg agent',
  });

  // Main agent opens TodoWrite at index 0 (still pending its JSON input).
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'main-todo-call',
        name: 'TodoWrite',
        input: {},
      },
    },
  });

  // Concurrently, the background subagent opens and streams its own TodoWrite at index 0.
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-interleaved',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'sub-todo-call',
        name: 'TodoWrite',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-interleaved',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          todos: [
            { id: 's1', content: 'secret-interleaved-todo', status: 'pending' },
          ],
        }),
      },
    },
  });

  // Neither guests nor the shared snapshot may receive the subagent's private todos.
  expect(JSON.stringify(guest)).not.toContain('secret-interleaved-todo');
  expect(web.buildStreamSnapshot(jid)?.snapshot.todos).toBeUndefined();

  // Main agent now streams its own index 0 JSON -> must resolve its own public todos cleanly.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          todos: [{ id: 'm1', content: 'public-main-todo', status: 'pending' }],
        }),
      },
    },
  });
  expect(web.buildStreamSnapshot(jid)?.snapshot.todos).toEqual([
    { id: 'm1', content: 'public-main-todo', status: 'pending' },
  ]);
});

it('defers Agent descriptions without run_in_background until SDK task_started classifies visibility', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream } = privateRun('default-bg-agent-desc');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Agent call omits run_in_background (CLI launches Agents in background by default).
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'default-bg-agent',
        name: 'Agent',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          description: 'secret-default-bg-desc',
          prompt: 'inspect private repo',
        }),
      },
    },
  });
  // Before task_started, description must not be exposed to guests or shared trace.
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toContain('secret-default-bg-desc');

  // SDK classifies it as background: owner receives description privately; guests & trace never see it.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-default-bg',
    tool_use_id: 'default-bg-agent',
    task_type: 'local_agent',
    is_backgrounded: true,
  });
  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'task_start' &&
        e.taskId === 'default-bg-agent' &&
        e.taskDescription === 'secret-default-bg-desc',
    ),
  ).toBe(true);
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toContain('secret-default-bg-desc');

  // A foreground Agent call DOES reveal its held description once task_started confirms foreground.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 1,
      content_block: {
        type: 'tool_use',
        id: 'fg-agent',
        name: 'Agent',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 1,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          description: 'public-fg-desc',
          prompt: 'public task',
        }),
      },
    },
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-fg-agent',
    tool_use_id: 'fg-agent',
    task_type: 'local_agent',
    is_backgrounded: false,
  });
  expect(JSON.stringify(guest)).toContain('public-fg-desc');
});

it('rejects a delayed terminal event from a superseded runner when a new run reuses the same tool_use_id', () => {
  const jid = runtime('shared');
  bg.clearSessionBackgroundTasks(jid);
  web.broadcastRunStarted(jid, 'run-A', Date.now());
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'task_start',
      taskId: 'reused-id',
      toolUseId: 'reused-id',
      sdkTaskId: 'sdk-A',
      taskType: 'local_agent',
      taskDescription: 'Run A task',
      isBackground: true,
      queryRunId: 'run-A',
    },
    'sess-shared',
  );
  bg.markSessionBackgroundTasksEndedOnRunnerExit(jid);

  // Runner B starts a new run reusing `reused-id`.
  web.broadcastRunStarted(jid, 'run-B', Date.now());
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'task_start',
      taskId: 'reused-id',
      toolUseId: 'reused-id',
      sdkTaskId: 'sdk-B',
      taskType: 'local_agent',
      taskDescription: 'Run B task',
      isBackground: true,
      queryRunId: 'run-B',
    },
    'sess-shared',
  );

  // Delayed terminal notification from Runner A (queryRunId: 'run-A') arrives late.
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'task_notification',
      taskId: 'reused-id',
      toolUseId: 'reused-id',
      taskStatus: 'failed',
      summary: 'stale failure from run A',
      isBackground: true,
      queryRunId: 'run-A',
    },
    'sess-shared',
  );

  // Run B's task must remain running and untouched by Run A's delayed notification.
  const active = bg
    .listSessionBackgroundTasks(jid)
    .find((t) => t.id === 'reused-id');
  expect(active).toMatchObject({
    id: 'reused-id',
    title: 'Run B task',
    status: 'running',
  });
  expect(active?.summary).toBeUndefined();
});

it('keeps early task_progress private when background_tasks_changed precedes task_started', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream } = privateRun(
    'early-progress-after-level',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Level lists sdk-early-level before task_started arrives.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'sdk-early-level',
        task_type: 'local_agent',
        description: 'secret-level-desc',
      },
    ],
  });
  // task_progress arrives between background_tasks_changed and task_started.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-early-level',
    description: 'secret-early-progress-desc',
    summary: 'secret-early-progress-summary',
  });

  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'task_progress' &&
        e.summary === 'secret-early-progress-summary',
    ),
  ).toBe(true);
  expect(
    guest.some(
      (f) => f.type === 'stream_event' && f.event.eventType === 'task_progress',
    ),
  ).toBe(false);
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(/secret-early-progress|secret-level-desc/);
});

it('strips workflow_runs from guest message broadcasts while preserving them for the owner', () => {
  const owner = listen('owner');
  const guest = listen('guest');
  web.broadcastNewMessage(
    'web:shared',
    {
      id: 'msg-wf-1',
      chat_jid: runtime('shared'),
      sender: 'happyclaw-agent',
      sender_name: 'HappyClaw',
      content: 'Done',
      timestamp: now,
      is_from_me: true,
      workflow_runs: [
        {
          taskId: 'wf-1',
          workflowName: 'private-wf',
          status: 'completed',
          summary: 'secret-wf-summary',
          phases: [],
          agents: [
            {
              label: 'a1',
              status: 'completed',
              promptPreview: 'secret-wf-prompt',
              resultPreview: 'secret-wf-result',
            },
          ],
        },
      ],
    },
    'sess-shared',
  );
  const ownerMsg = owner.find((f) => f.type === 'new_message')?.message;
  const guestMsg = guest.find((f) => f.type === 'new_message')?.message;
  expect(ownerMsg?.workflow_runs).toHaveLength(1);
  expect(guestMsg?.workflow_runs).toBeUndefined();
  expect(JSON.stringify(guestMsg)).not.toMatch(
    /secret-wf-summary|secret-wf-prompt|secret-wf-result|private-wf/,
  );
});

it('marks a background task launched by a foreground subagent private without creating a top-level row', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream } = privateRun('fg-parent-bg-child');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Foreground subagent starts first.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-fg-parent',
    tool_use_id: 'fg-parent',
    task_type: 'local_agent',
    is_backgrounded: false,
    description: 'public parent',
  });
  // Foreground subagent launches a background child task.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg-child',
    tool_use_id: 'bg-child',
    parent_task_id: 'sdk-fg-parent',
    task_type: 'local_bash',
    is_backgrounded: true,
    description: 'secret-child-desc',
    prompt: 'secret-child-prompt',
  });

  expect(bg.listSessionBackgroundTasks(jid)).toEqual([]);
  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'task_start' &&
        e.taskId === 'bg-child' &&
        e.isNested === true &&
        e.isBackground === false,
    ),
  ).toBe(true);
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(/secret-child-desc|secret-child-prompt/);
});

it('retains background task state in the owner reconnect snapshot while keeping the guest snapshot private', () => {
  const { send, jid } = privateRun('owner-vs-guest-snap');
  send({
    eventType: 'task_start',
    taskId: 'bg-reconnect-task',
    toolUseId: 'bg-reconnect-task',
    taskType: 'local_agent',
    taskDescription: 'Owner background plan',
    isBackground: true,
    isPrivateBackground: true,
  });
  send({
    eventType: 'text_delta',
    parentToolUseId: 'bg-reconnect-task',
    text: 'Owner background progress text',
    isBackground: true,
    isPrivateBackground: true,
  });

  // Guest reconnect snapshot hides private background work.
  expect(web.buildStreamSnapshot(jid)).toBeNull();
  expect(web.buildStreamSnapshot(jid, { audience: 'guest' })).toBeNull();

  // Owner reconnect snapshot retains the running background card and its activity.
  const ownerSnap = web.buildStreamSnapshot(jid, { audience: 'owner' });
  expect(ownerSnap).not.toBeNull();
  expect(ownerSnap!.snapshot.taskStates['bg-reconnect-task']).toMatchObject({
    id: 'bg-reconnect-task',
    title: 'Owner background plan',
    status: 'running',
    textTail: 'Owner background progress text',
  });

  // Owner session inspection sees background activity; guest/clamped view stays empty.
  expect(web.getSessionLiveActivity(jid)).toBeNull();
  expect(web.getSessionLiveActivity(jid, { audience: 'guest' })).toBeNull();
  expect(
    web.getSessionLiveActivity(jid, { audience: 'owner' })?.activeSubagents,
  ).toEqual([
    expect.objectContaining({
      title: 'Owner background plan',
      status: 'running',
    }),
  ]);
});

it('keeps early task_updated patches private when background_tasks_changed precedes task_started', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream } = privateRun(
    'early-updated-after-level',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  runner.processSystemMessage({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: [
      {
        task_id: 'sdk-early-upd',
        task_type: 'local_bash',
        description: 'secret-upd-level',
      },
    ],
  });
  // task_updated arrives before task_started with only description/error (no is_backgrounded).
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_updated',
    task_id: 'sdk-early-upd',
    patch: {
      description: 'secret-early-patch-desc',
      error: 'secret-early-patch-error',
    },
  });

  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'task_updated' &&
        e.summary === 'secret-early-patch-error',
    ),
  ).toBe(true);
  expect(
    guest.some(
      (f) => f.type === 'stream_event' && f.event.eventType === 'task_updated',
    ),
  ).toBe(false);
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(/secret-early-patch|secret-upd-level/);
});

it('classifies complete subagent tool blocks before sharing summaries in foreground subagents', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream } = privateRun(
    'fg-subagent-complete-bg-tool',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Foreground subagent starts cleanly.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-fg-sub',
    tool_use_id: 'fg-sub-call',
    task_type: 'local_agent',
    is_backgrounded: false,
    description: 'public foreground subagent',
  });

  // Complete assistant message from foreground subagent launches a background Bash
  // and a default-background Agent without preceding partial stream events.
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'fg-sub-call',
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'nested-bg-bash',
          name: 'Bash',
          input: {
            command: 'secret-sub-bg-cmd',
            run_in_background: true,
          },
        },
        {
          type: 'tool_use',
          id: 'nested-default-agent',
          name: 'Agent',
          input: {
            description: 'secret-sub-default-agent-desc',
            prompt: 'secret-sub-prompt',
          },
        },
      ],
    },
  });

  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'tool_use_start' &&
        e.toolUseId === 'nested-bg-bash' &&
        e.toolInputSummary?.includes('secret-sub-bg-cmd'),
    ),
  ).toBe(true);
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(
    /secret-sub-bg-cmd|secret-sub-default-agent-desc|secret-sub-prompt/,
  );
});

it('keeps subagent prompts out of proactive task titles while retaining them for assistant mode', async () => {
  const jid = runtime('shared');
  const owner = listen('owner');
  try {
    const profile = db.getOrCreateDefaultAgentProfile('owner');
    db.assignWorkspaceAgentProfile(
      'shared',
      profile.id,
      'proactive',
      'activity',
    );
    web.broadcastRunStarted(jid, 'prompt-title-vis', Date.now());
    const runner = new StreamEventProcessor(
      ({ streamEvent: event }) => {
        if (!event) return;
        web.observeSessionBackgroundTaskStreamEvent(
          'web:shared',
          { ...event, queryRunId: 'prompt-title-vis' },
          'sess-shared',
        );
      },
      () => {},
    );
    // task_started carries only prompt (no description).
    runner.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'sdk-prompt-only',
      tool_use_id: 'prompt-only-agent',
      task_type: 'local_agent',
      is_backgrounded: true,
      prompt: 'Secret prompt instructions that must stay hidden in proactive',
    });

    // Proactive activity: WS broadcast and REST list show generic title, zero prompt text.
    expect(JSON.stringify(owner)).not.toContain('Secret prompt instructions');
    const proList = await get('owner', url('shared'));
    expect(proList.status).toBe(200);
    expect(proList.body.tasks).toEqual([
      expect.objectContaining({
        id: 'prompt-only-agent',
        title: '后台子代理',
      }),
    ]);

    // Switching to assistant mode allows the prompt-derived fallback title.
    db.setWorkspaceInteractionMode('shared', 'assistant');
    const asstList = await get('owner', url('shared'));
    expect(asstList.status).toBe(200);
    expect(asstList.body.tasks[0]?.title).toContain(
      'Secret prompt instructions',
    );
  } finally {
    db.setWorkspaceInteractionMode('shared', 'assistant');
    db.setWorkspaceProcessVisibility('shared', 'activity');
    bg.clearSessionBackgroundTasks(jid);
  }
});

it('redacts raw shell commands and command-derived titles in proactive workspaces', async () => {
  const jid = runtime('shared');
  const owner = listen('owner');
  try {
    const profile = db.getOrCreateDefaultAgentProfile('owner');
    db.assignWorkspaceAgentProfile(
      'shared',
      profile.id,
      'proactive',
      'activity',
    );
    web.broadcastRunStarted(jid, 'pro-cmd-redact', Date.now());
    web.observeSessionBackgroundTaskStreamEvent(
      'web:shared',
      {
        eventType: 'task_start',
        taskId: 'pro-cmd-bash',
        sdkTaskId: 'sdk-pro-cmd',
        taskType: 'local_bash',
        isBackground: true,
        toolInput: { command: 'echo secret-proactive-shell-command' },
        queryRunId: 'pro-cmd-redact',
      },
      'sess-shared',
    );

    expect(JSON.stringify(owner)).not.toContain(
      'secret-proactive-shell-command',
    );
    const proList = await get('owner', url('shared'));
    expect(proList.status).toBe(200);
    expect(proList.body.tasks).toEqual([
      expect.objectContaining({
        id: 'pro-cmd-bash',
        title: '后台命令',
      }),
    ]);
    expect(proList.body.tasks[0]).not.toHaveProperty('command');

    // Assistant mode restores the command and command-derived title.
    db.setWorkspaceInteractionMode('shared', 'assistant');
    const asstList = await get('owner', url('shared'));
    expect(asstList.body.tasks[0]).toMatchObject({
      title: 'echo secret-proactive-shell-command',
      command: 'echo secret-proactive-shell-command',
    });
  } finally {
    db.setWorkspaceInteractionMode('shared', 'assistant');
    db.setWorkspaceProcessVisibility('shared', 'activity');
    bg.clearSessionBackgroundTasks(jid);
  }
});

it.each([{ ambient: true }, { skip_transcript: true }] as const)(
  'keeps hidden %j task_started without prior tool input private and unlisted',
  async (flag) => {
    const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
    const trace = new TurnTraceAccumulator();
    const { send, jid, guest, ownerStream, checkPrivate } = privateRun(
      'hidden-no-input-' + Object.keys(flag)[0],
    );
    const runner = new StreamEventProcessor(
      ({ streamEvent: event }) => {
        if (!event) return;
        send(event);
        const shared = bg.streamEventForSharedTrace(jid, event);
        if (shared) trace.observe(shared);
      },
      () => {},
    );

    runner.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'sdk-hidden-only',
      task_type: 'monitor',
      description: 'secret-hidden-desc',
      prompt: 'secret-hidden-prompt',
      ...flag,
    });
    expect(bg.listSessionBackgroundTasks(jid)).toEqual([]);
    expect(
      ownerStream().some(
        (e) =>
          e.eventType === 'task_start' &&
          e.taskDescription === 'secret-hidden-desc',
      ),
    ).toBe(true);
    // Subsequent description-only task_updated (without is_backgrounded) must
    // also stay unlisted and private.
    runner.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'sdk-hidden-only',
      patch: { description: 'secret-hidden-update' },
    });
    expect(bg.listSessionBackgroundTasks(jid)).toEqual([]);
    checkPrivate();
    expect(trace.toContent({ includeThinking: true })).toBeNull();
    expect(JSON.stringify(guest)).not.toMatch(
      /secret-hidden-desc|secret-hidden-prompt|secret-hidden-update/,
    );
  },
);

it('never reads a Container-origin outputFile as a Host file after switching execution mode', async () => {
  const jid = runtime('host');
  const tempHostFile = path.join(tmp, 'unrelated-host-temp.output');
  fs.writeFileSync(tempHostFile, 'SECRET HOST TEMP FILE');
  try {
    bg.recordBackgroundTaskEvent(
      jid,
      {
        eventType: 'task_start',
        taskId: 'from-container',
        taskType: 'local_bash',
        outputFile: tempHostFile,
        isBackground: true,
      },
      Date.now(),
      { executionMode: 'container' },
    );
    expect(bg.listSessionBackgroundTasks(jid)).toEqual([
      expect.objectContaining({
        id: 'from-container',
        hasOutputFile: false,
      }),
    ]);
    // Even after ending, host admin cannot read Container-origin outputFile directly.
    bg.markSessionBackgroundTasksEndedOnRunnerExit(jid);
    expect(await get('owner', `${url('host')}/from-container/output`)).toEqual({
      status: 404,
      body: { error: 'Background task output not available' },
    });
  } finally {
    bg.clearSessionBackgroundTasks(jid);
    fs.rmSync(tempHostFile, { force: true });
  }
});

it('rejects a delayed IPC live-output response if sdkTaskId was reassigned while awaiting IPC', async () => {
  const jid = runtime('container');
  bg.recordBackgroundTaskEvent(
    jid,
    {
      eventType: 'task_start',
      taskId: 'old-bash',
      sdkTaskId: 'sdk-reassigned',
      taskType: 'local_bash',
      isBackground: true,
      queryRunId: 'run-1',
    },
    Date.now(),
    { executionMode: 'container' },
  );
  let releaseIpc!: (value: unknown) => void;
  const watcher = serve('container', {
    request: () =>
      new Promise((resolve) => {
        releaseIpc = resolve;
      }),
  });
  try {
    const pendingResp = get('member', `${url('container')}/old-bash/output`);
    // Wait until the IPC watcher has received the request.
    await vi.waitFor(() => expect(releaseIpc).toBeTypeOf('function'));
    // While IPC is in flight, a newer task claims sdk-reassigned, retiring old-bash's binding.
    bg.recordBackgroundTaskEvent(
      jid,
      {
        eventType: 'task_start',
        taskId: 'new-bash',
        sdkTaskId: 'sdk-reassigned',
        taskType: 'local_bash',
        isBackground: true,
        queryRunId: 'run-2',
      },
      Date.now(),
      { executionMode: 'container' },
    );
    releaseIpc({
      task_id: 'sdk-reassigned',
      output: 'NEW TASK SECRET OUTPUT',
    });
    expect(await pendingResp).toEqual({
      status: 404,
      body: { error: 'Background task output not available' },
    });
  } finally {
    watcher.close();
    bg.clearSessionBackgroundTasks(jid);
  }
});

it('withholds Host owner reconnect snapshots from a demoted non-admin owner', async () => {
  const http = await import('node:http');
  const jid = runtime('host');
  web.clearStreamingSnapshot(jid);
  web.broadcastRunStarted(jid, 'demoted-host-run', Date.now());
  web.broadcastStreamEvent(
    'web:host',
    {
      eventType: 'task_start',
      taskId: 'host-bg-task',
      toolUseId: 'host-bg-task',
      taskType: 'local_agent',
      taskDescription: 'secret-host-reconnect-task',
      isBackground: true,
      isPrivateBackground: true,
      queryRunId: 'demoted-host-run',
    },
    'sess-host',
  );
  expect(web.buildStreamSnapshot(jid, { audience: 'owner' })).not.toBeNull();

  // Demote owner from admin to member; reconnect must NOT deliver the Host owner snapshot.
  db.updateUserFields('owner', { role: 'member' });
  const demotedToken = auth.generateSessionToken();
  db.createUserSession({
    id: demotedToken,
    user_id: 'owner',
    ip_address: null,
    user_agent: null,
    created_at: now,
    expires_at: auth.sessionExpiresAt(),
    last_active_at: now,
  });
  const server = http.createServer();
  const wss = web.attachWebSocketForTest(server);
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address() as { port: number };
    const connectAndRead = async (token: string) => {
      const received: unknown[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, {
        headers: {
          cookie: `${SESSION_COOKIE_NAME_PLAIN}=${auth.signSessionToken(token)}`,
        },
      });
      ws.on('message', (data) => received.push(JSON.parse(data.toString())));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          ws.once('pong', () => resolve());
          ws.ping();
        });
        ws.once('error', reject);
      });
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
      return received;
    };

    // Demoted member owner must NOT receive the Host owner snapshot.
    const demotedReceived = await connectAndRead(demotedToken);
    expect(JSON.stringify(demotedReceived)).not.toContain(
      'secret-host-reconnect-task',
    );

    // Restored admin owner DOES receive the Host owner reconnect snapshot.
    db.updateUserFields('owner', { role: 'admin' });
    const adminToken = auth.generateSessionToken();
    db.createUserSession({
      id: adminToken,
      user_id: 'owner',
      ip_address: null,
      user_agent: null,
      created_at: now,
      expires_at: auth.sessionExpiresAt(),
      last_active_at: now,
    });
    try {
      const adminReceived = await connectAndRead(adminToken);
      expect(JSON.stringify(adminReceived)).toContain(
        'secret-host-reconnect-task',
      );
    } finally {
      db.deleteUserSession(adminToken);
    }
  } finally {
    db.updateUserFields('owner', { role: 'admin' });
    db.deleteUserSession(demotedToken);
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    web.clearStreamingSnapshot(jid);
    bg.clearSessionBackgroundTasks(jid);
  }
});

it('keeps unclassified task_progress arriving before task_started and background_tasks_changed out of guest streams', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream, checkPrivate } = privateRun(
    'unclassified-progress',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // task_progress arrives before both task_started and background_tasks_changed, omitting tool_use_id.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-unclassified-prog',
    description: 'secret-unclassified-desc',
    summary: 'secret-unclassified-summary',
  });
  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'task_progress' &&
        e.summary === 'secret-unclassified-summary',
    ),
  ).toBe(true);
  checkPrivate();
  expect(trace.toContent({ includeThinking: true })).toBeNull();
  expect(JSON.stringify(guest)).not.toMatch(
    /secret-unclassified-desc|secret-unclassified-summary/,
  );

  // If task_started subsequently confirms this task is foreground, its start
  // and subsequent progress become visible to guests (ID was not poisoned).
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-unclassified-prog',
    task_type: 'local_agent',
    is_backgrounded: false,
    description: 'confirmed-foreground-desc',
  });
  expect(JSON.stringify(guest)).toContain('confirmed-foreground-desc');
});

it('keeps unclassified task_progress summary private during cleanup when task_started never arrives', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, checkPrivate } = privateRun(
    'unclassified-cleanup-summary',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-never-started',
    summary: 'secret-unclassified-cleanup-summary',
  });
  runner.cleanup();

  checkPrivate();
  expect(trace.toContent({ includeThinking: true })).toBeNull();
  expect(JSON.stringify(guest)).not.toContain(
    'secret-unclassified-cleanup-summary',
  );
});

it('does not release held description or buffered children when tool_use_summary arrives before task_started for an SDK-associated task', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest } = privateRun('summary-before-start');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'early-sdk-agent',
        name: 'Agent',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          description: 'secret-held-desc-before-summary',
          prompt: 'inspect',
        }),
      },
    },
  });
  // Early task_progress associates early-sdk-agent with an SDK task before task_started.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-before-summary',
    tool_use_id: 'early-sdk-agent',
    summary: 'secret-progress-before-summary',
  });
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'early-sdk-agent',
    message: {
      content: [{ type: 'text', text: 'secret-child-before-summary' }],
    },
  });
  // tool_use_summary arrives before task_started: must NOT expose held description or children.
  runner.processToolUseSummary({
    preceding_tool_use_ids: ['early-sdk-agent'],
    summary: 'launch summary',
  });
  // Subsequent task_progress before task_started must also remain private.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-before-summary',
    tool_use_id: 'early-sdk-agent',
    summary: 'secret-progress-after-summary',
  });

  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(
    /secret-held-desc-before-summary|secret-child-before-summary|secret-progress-before-summary|secret-progress-after-summary/,
  );
});

it.each([
  { owned_by_subagent: true },
  { spawn_depth: 2 },
  { parent_task_id: 'sdk-unknown-parent' },
] as const)(
  'keeps notification-only nested child tasks (%j) private even with no active background parent',
  async (flags) => {
    const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
    const trace = new TurnTraceAccumulator();
    const { send, jid, guest, ownerStream, checkPrivate } = privateRun(
      'notif-only-nested-' + Object.keys(flags)[0],
    );
    const runner = new StreamEventProcessor(
      ({ streamEvent: event }) => {
        if (!event) return;
        send(event);
        const shared = bg.streamEventForSharedTrace(jid, event);
        if (shared) trace.observe(shared);
      },
      () => {},
    );

    runner.processSystemMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'sdk-notif-only-orphan',
      status: 'completed',
      summary: 'secret-orphan-child-summary',
      ...flags,
    });
    expect(bg.listSessionBackgroundTasks(jid)).toEqual([]);
    expect(
      ownerStream().some(
        (e) =>
          e.eventType === 'task_notification' &&
          e.isNested === true &&
          e.isBackground === false &&
          e.summary === 'secret-orphan-child-summary',
      ),
    ).toBe(true);
    checkPrivate();
    expect(trace.toContent({ includeThinking: true })).toBeNull();
    expect(JSON.stringify(guest)).not.toContain('secret-orphan-child-summary');
  },
);

it('keeps default-background Agent description and children private when tool_use_summary precedes any SDK frame, and restores foreground visibility when confirmed', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest } = privateRun('agent-summary-no-sdk-yet');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // 1) Default-background Agent with NO prior SDK frame: tool_use_summary arrives before task_started.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'bg-summary-first',
        name: 'Agent',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          description: 'secret-summary-first-desc',
          prompt: 'private',
        }),
      },
    },
  });
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'bg-summary-first',
    message: {
      content: [{ type: 'text', text: 'secret-summary-first-child' }],
    },
  });
  runner.processToolUseSummary({
    preceding_tool_use_ids: ['bg-summary-first'],
    summary: 'launched',
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg-summary-first',
    tool_use_id: 'bg-summary-first',
    task_type: 'local_agent',
    is_backgrounded: true,
  });
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(/secret-summary-first-desc|secret-summary-first-child/);

  // 2) Foreground Agent whose early task_progress + tool_use_summary precede foreground task_started:
  // provisional tool_use_end must NOT permanently hide the foreground start.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 1,
      content_block: {
        type: 'tool_use',
        id: 'fg-summary-first',
        name: 'Agent',
        input: {},
      },
    },
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-fg-summary-first',
    tool_use_id: 'fg-summary-first',
    summary: 'early-fg-prog',
  });
  runner.processToolUseSummary({
    preceding_tool_use_ids: ['fg-summary-first'],
    summary: 'fg summary',
  });
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-fg-summary-first',
    tool_use_id: 'fg-summary-first',
    task_type: 'local_agent',
    is_backgrounded: false,
    description: 'confirmed-fg-after-summary',
  });
  expect(JSON.stringify(guest)).toContain('confirmed-fg-after-summary');
});

it('preserves background privacy when an early task_progress allocates an opaque ID before task_started aliases the run_in_background Agent call', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream } = privateRun('alias-bg-privacy');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  // Agent call requests run_in_background: true.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'bg-real-call',
        name: 'Agent',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          description: 'secret-alias-bg-desc',
          prompt: 'secret-alias-bg-prompt',
          run_in_background: true,
        }),
      },
    },
  });
  // Early task_progress arrives without tool_use_id -> allocates opaque ID.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'sdk-alias-bg',
    summary: 'secret-alias-progress',
  });
  runner.processSubAgentMessage({
    type: 'assistant',
    parent_tool_use_id: 'bg-real-call',
    message: {
      content: [{ type: 'text', text: 'secret-alias-child-output' }],
    },
  });
  // task_started supplies bg-real-call WITHOUT is_backgrounded -> must inherit background privacy!
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-alias-bg',
    tool_use_id: 'bg-real-call',
    task_type: 'local_agent',
    description: 'secret-alias-bg-desc',
    prompt: 'secret-alias-bg-prompt',
  });

  expect(
    ownerStream().some(
      (e) =>
        e.eventType === 'text_delta' && e.text === 'secret-alias-child-output',
    ),
  ).toBe(true);
  expect(bg.listSessionBackgroundTasks(jid)).toHaveLength(1);
  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(
    /secret-alias-bg-desc|secret-alias-bg-prompt|secret-alias-progress|secret-alias-child-output/,
  );
});

it('keeps unclassified Agent tool_use_summary private during cleanup when task_started never arrives', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest } = privateRun('unclassified-agent-cleanup');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'agent-no-sdk',
        name: 'Agent',
        input: {},
      },
    },
  });
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          description: 'secret-agent-desc',
          prompt: 'private',
        }),
      },
    },
  });
  runner.processToolUseSummary({
    preceding_tool_use_ids: ['agent-no-sdk'],
    summary: 'secret-agent-cleanup-summary',
  });
  runner.cleanup();

  // Guest task/tool placeholder must be closed without leaking the private summary or result.
  const guestSnap = web.buildStreamSnapshot(jid, { audience: 'guest' });
  expect(guestSnap?.snapshot.activeTools ?? []).toEqual([]);
  expect(Object.keys(guestSnap?.snapshot.taskStates ?? {})).toEqual([]);
  expect(
    guest.some(
      (f) =>
        f.type === 'stream_event' &&
        f.event.eventType === 'tool_use_end' &&
        f.event.toolUseId === 'agent-no-sdk',
    ),
  ).toBe(true);
  expect(
    guest.some(
      (f) =>
        f.type === 'stream_event' &&
        f.event.eventType === 'task_notification' &&
        f.event.taskId === 'agent-no-sdk',
    ),
  ).toBe(true);

  expect(
    JSON.stringify([
      guest,
      web.buildStreamSnapshot(jid),
      trace.toContent({ includeThinking: true }),
    ]),
  ).not.toMatch(/secret-agent-desc|secret-agent-cleanup-summary/);
});

it('retains late outputFile task_updated for a detached task after its launching query finishes without restoring snapshots', () => {
  const jid = runtime('host');
  bg.clearSessionBackgroundTasks(jid);
  web.clearStreamingSnapshot(jid);
  web.broadcastRunStarted(jid, 'detach-launch-run', Date.now());
  web.observeSessionBackgroundTaskStreamEvent(
    'web:host',
    {
      eventType: 'task_start',
      taskId: 'detached-bash',
      sdkTaskId: 'sdk-detached-bash',
      taskType: 'local_bash',
      isBackground: true,
      queryRunId: 'detach-launch-run',
    },
    'sess-host',
  );
  // Launching query finishes; a new query starts (or fence closes).
  web.broadcastRunFinished(jid, 'detach-launch-run', 'completed', Date.now());
  // Nonterminal task_updated arrives later with outputFile for the same originating queryRunId.
  web.observeSessionBackgroundTaskStreamEvent(
    'web:host',
    {
      eventType: 'task_updated',
      taskId: 'detached-bash',
      sdkTaskId: 'sdk-detached-bash',
      outputFile: file,
      isBackground: true,
      queryRunId: 'detach-launch-run',
    },
    'sess-host',
  );
  expect(
    bg.getSessionBackgroundTaskInternal(jid, 'detached-bash')?.outputFile,
  ).toBe(file);
  expect(web.buildStreamSnapshot(jid, { audience: 'owner' })).toBeNull();
  bg.clearSessionBackgroundTasks(jid);
});

it('does not let a nested Skill inside a background subagent taint subsequent foreground main-agent tools', () => {
  const { send, jid, guest } = privateRun('nested-skill-isolation');
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (event) send(event);
    },
    () => {},
  );

  // Background subagent starts and invokes a nested Skill.
  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg-skill',
    tool_use_id: 'bg-skill-parent',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'bg agent using skill',
  });
  runner.processStreamEvent({
    type: 'stream_event',
    parent_tool_use_id: 'bg-skill-parent',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'nested-bg-skill',
        name: 'Skill',
        input: { skill: 'private-skill' },
      },
    },
  });

  // Main agent subsequently calls an unrelated foreground Read tool.
  runner.processStreamEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'main-public-read',
        name: 'Read',
        input: { file_path: 'public-readme.md' },
      },
    },
  });

  expect(JSON.stringify(guest)).toContain('public-readme.md');
  expect(JSON.stringify(guest)).not.toContain('private-skill');
  expect(bg.isSessionPrivateBackgroundTask(jid, 'main-public-read')).toBe(
    false,
  );
});

it('keeps background subagent permission_denied frames out of guest streams and shared traces', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const trace = new TurnTraceAccumulator();
  const { send, jid, guest, ownerStream, checkPrivate } = privateRun(
    'bg-permission-denied',
  );
  const runner = new StreamEventProcessor(
    ({ streamEvent: event }) => {
      if (!event) return;
      send(event);
      const shared = bg.streamEventForSharedTrace(jid, event);
      if (shared) trace.observe(shared);
    },
    () => {},
  );

  runner.processSystemMessage({
    type: 'system',
    subtype: 'task_started',
    task_id: 'sdk-bg-pd',
    tool_use_id: 'bg-pd-call',
    task_type: 'local_agent',
    is_backgrounded: true,
    description: 'bg agent',
  });
  // permission_denied carries only agent_id (no prior tool_use_start and no tool_use_id).
  runner.processSystemMessage({
    type: 'system',
    subtype: 'permission_denied',
    agent_id: 'sdk-bg-pd',
    tool_name: 'Bash',
    decision_reason: 'secret-denial-reason',
    message: 'secret-denial-message',
  });

  const ownerDenied = ownerStream().find(
    (e) => e.eventType === 'permission_denied',
  );
  expect(ownerDenied).toMatchObject({
    eventType: 'permission_denied',
    isBackground: true,
    permissionDenied: expect.objectContaining({
      agentId: 'bg-pd-call',
      message: 'secret-denial-message',
    }),
  });
  checkPrivate();
  expect(trace.toContent({ includeThinking: true })).toBeNull();
  expect(JSON.stringify(guest)).not.toMatch(
    /secret-denial|sdk-bg-pd|bg-pd-call/,
  );
});

it('retains detached subagent text/thinking/tool deltas after the launching run ends without restoring snapshots', () => {
  const jid = runtime('shared');
  bg.clearSessionBackgroundTasks(jid);
  web.clearStreamingSnapshot(jid);
  web.broadcastRunStarted(jid, 'detach-sub-run', Date.now());
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'task_start',
      taskId: 'detached-subagent',
      sdkTaskId: 'sdk-detached-sub',
      taskType: 'local_agent',
      taskDescription: 'Detached subagent',
      isBackground: true,
      queryRunId: 'detach-sub-run',
    },
    'sess-shared',
  );
  web.broadcastRunFinished(jid, 'detach-sub-run', 'completed', Date.now());

  // Still-running detached subagent emits deltas and tool activity after launching run finished.
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'text_delta',
      parentToolUseId: 'detached-subagent',
      text: 'post-run subagent output',
      isBackground: true,
      queryRunId: 'detach-sub-run',
    },
    'sess-shared',
  );
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'tool_use_start',
      parentToolUseId: 'detached-subagent',
      toolUseId: 'post-run-read',
      toolName: 'Read',
      toolInputSummary: 'file_path: src/web.ts',
      isBackground: true,
      queryRunId: 'detach-sub-run',
    },
    'sess-shared',
  );
  const subOut = bg.readBackgroundTaskSubagentOutput(jid, 'detached-subagent');
  expect(subOut?.text).toBe('post-run subagent output');
  expect(subOut?.subagentTrace?.activeTools).toHaveLength(1);
  expect(web.buildStreamSnapshot(jid, { audience: 'owner' })).toBeNull();
  bg.clearSessionBackgroundTasks(jid);
});

it('retains detached task completion across warm turns on the same runner while still fencing prior runners', () => {
  const jid = runtime('shared');
  bg.clearSessionBackgroundTasks(jid);
  web.clearStreamingSnapshot(jid);

  // Warm runner epoch 0: Turn A launches detached task, then Turn B runs and finishes on the same warm runner.
  web.broadcastRunStarted(jid, 'warm-turn-A', Date.now());
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'task_start',
      taskId: 'warm-detached',
      sdkTaskId: 'sdk-warm-detached',
      taskType: 'local_bash',
      isBackground: true,
      queryRunId: 'warm-turn-A',
    },
    'sess-shared',
  );
  web.broadcastRunFinished(jid, 'warm-turn-A', 'completed', Date.now());
  web.broadcastRunStarted(jid, 'warm-turn-B', Date.now());
  web.broadcastRunFinished(jid, 'warm-turn-B', 'completed', Date.now());

  // Task finishes after Turn B closed, stamped with Turn B's queryRunId on the same warm runner.
  web.observeSessionBackgroundTaskStreamEvent(
    'web:shared',
    {
      eventType: 'task_notification',
      taskId: 'warm-detached',
      sdkTaskId: 'sdk-warm-detached',
      taskStatus: 'completed',
      summary: 'completed after warm turn B',
      isBackground: true,
      queryRunId: 'warm-turn-B',
    },
    'sess-shared',
  );
  expect(bg.listSessionBackgroundTasks(jid)).toEqual([
    expect.objectContaining({
      id: 'warm-detached',
      status: 'completed',
      summary: 'completed after warm turn B',
    }),
  ]);
  bg.clearSessionBackgroundTasks(jid);
});

it('prunes reclassified background tasks from TurnTraceAccumulator before persistence', async () => {
  const { TurnTraceAccumulator } = await import('../src/turn-trace.js');
  const { jid, send } = privateRun('prune-turn-trace');
  const acc = new TurnTraceAccumulator();
  const feed = (event: StreamEvent) => {
    send(event);
    const shared = bg.streamEventForSharedTrace(jid, event);
    if (shared) {
      acc.observe(shared);
    } else {
      const privateIds = [event.toolUseId, event.taskId].filter(
        (id): id is string =>
          !!id && bg.isSessionPrivateBackgroundTask(jid, id),
      );
      if (privateIds.length > 0) acc.prunePrivateIds(privateIds);
    }
  };

  // Public tool + foreground Bash/Agent that later gets promoted to background.
  feed({
    eventType: 'tool_use_start',
    toolUseId: 'public-read',
    toolName: 'Read',
    toolInputSummary: 'file_path: README.md',
  });
  feed({
    eventType: 'tool_use_start',
    toolUseId: 'promoted-call',
    toolName: 'Bash',
    toolInputSummary: 'command: secret-promoted-cmd',
  });
  feed({
    eventType: 'task_start',
    toolUseId: 'promoted-call',
    taskId: 'promoted-task',
    taskDescription: 'secret-promoted-desc',
    isBackground: false,
  });
  feed({
    eventType: 'task_progress',
    taskId: 'promoted-task',
    summary: 'secret-promoted-progress',
  });

  // Promotion arrives -> earlier trace rows and steps for promoted-call/promoted-task are pruned.
  feed({
    eventType: 'task_updated',
    taskId: 'promoted-task',
    toolUseId: 'promoted-call',
    taskType: 'local_bash',
    taskPatch: { is_backgrounded: true },
  });

  const persisted = acc.toContent({ includeThinking: true });
  expect(JSON.stringify(persisted)).toContain('README.md');
  expect(JSON.stringify(persisted)).not.toMatch(
    /secret-promoted|promoted-call|promoted-task/,
  );
});

it('rejects reading a replacement task outputFile when a Host row rolls over while awaiting IPC', async () => {
  const jid = runtime('host');
  const replacementFile = path.join(tmp, 'replacement-run.output');
  fs.writeFileSync(replacementFile, 'SECRET REPLACEMENT RUN OUTPUT\n');
  bg.recordBackgroundTaskEvent(
    jid,
    {
      eventType: 'task_start',
      taskId: 'rollover-bash',
      sdkTaskId: 'sdk-old-rollover',
      taskType: 'local_bash',
      isBackground: true,
      queryRunId: 'run-old',
    },
    1000,
    { executionMode: 'host' },
  );
  let releaseIpc!: (value: unknown) => void;
  const watcher = serve('host', {
    request: () =>
      new Promise((resolve) => {
        releaseIpc = resolve;
      }),
  });
  try {
    const pendingResp = get('owner', `${url('host')}/rollover-bash/output`);
    await vi.waitFor(() => expect(releaseIpc).toBeTypeOf('function'));

    // Runner 1 exits and Runner 2 rolls over rollover-bash with a brand-new outputFile.
    bg.markSessionBackgroundTasksEndedOnRunnerExit(jid, 2000);
    bg.recordBackgroundTaskEvent(
      jid,
      {
        eventType: 'task_start',
        taskId: 'rollover-bash',
        sdkTaskId: 'sdk-new-rollover',
        taskType: 'local_bash',
        outputFile: replacementFile,
        isBackground: true,
        queryRunId: 'run-new',
      },
      3000,
      { executionMode: 'host' },
    );

    releaseIpc({ task_id: 'sdk-old-rollover', output: 'stale' });
    expect(await pendingResp).toEqual({
      status: 404,
      body: { error: 'Background task output not available' },
    });
  } finally {
    watcher.close();
    bg.clearSessionBackgroundTasks(jid);
    fs.rmSync(replacementFile, { force: true });
  }
});

it('prunes descendant tool recentEvents from guest snapshot when a foreground subagent is promoted to background', () => {
  const jid = runtime('shared');
  const queryRunId = 'run-desc-prune';
  web.broadcastRunStarted(jid, queryRunId, Date.now());
  try {
    // 1) Foreground subagent launches a nested child tool/skill (recorded in top-level recentEvents).
    web.broadcastStreamEvent(
      'web:shared',
      {
        eventType: 'task_start',
        taskId: 'fg-sub-agent',
        toolUseId: 'fg-sub-agent',
        taskType: 'local_agent',
        taskDescription: 'Subagent',
        isBackground: false,
        queryRunId,
      },
      'sess-shared',
    );
    web.broadcastStreamEvent(
      'web:shared',
      {
        eventType: 'tool_use_start',
        parentToolUseId: 'fg-sub-agent',
        toolUseId: 'child-secret-tool',
        toolName: 'SecretTool',
        skillName: 'secret-skill',
        queryRunId,
      },
      'sess-shared',
    );
    expect(
      JSON.stringify(
        web.buildStreamSnapshot(jid, { audience: 'guest' })?.snapshot
          .recentEvents ?? [],
      ),
    ).toContain('secret-skill');

    // 2) Subagent is promoted to background -> guest snapshot must prune descendant recentEvents too!
    web.broadcastStreamEvent(
      'web:shared',
      {
        eventType: 'task_updated',
        taskId: 'fg-sub-agent',
        toolUseId: 'fg-sub-agent',
        taskType: 'local_agent',
        isBackground: true,
        taskPatch: { is_backgrounded: true },
        queryRunId,
      },
      'sess-shared',
    );

    const guestSnap = web.buildStreamSnapshot(jid, { audience: 'guest' });
    expect(JSON.stringify(guestSnap ?? {})).not.toContain('secret-skill');
    expect(JSON.stringify(guestSnap ?? {})).not.toContain('child-secret-tool');
    expect(JSON.stringify(guestSnap ?? {})).not.toContain('fg-sub-agent');

    // Owner snapshot still retains the private descendant history.
    const ownerSnap = web.buildStreamSnapshot(jid, { audience: 'owner' });
    expect(JSON.stringify(ownerSnap ?? {})).toContain('secret-skill');
  } finally {
    web.broadcastRunFinished(jid, queryRunId, 'completed', Date.now());
    bg.clearSessionBackgroundTasks(jid);
  }
});

it('does not leak previous turn streamingFullTexts into a new warm turn owner snapshot whose first event is private', () => {
  const jid = runtime('shared');
  const queryRunId = 'run-warm-turn-scope';
  web.broadcastRunStarted(jid, queryRunId, Date.now());
  try {
    // Turn 1 streams a public answer.
    web.broadcastStreamEvent(
      'web:shared',
      {
        eventType: 'text_delta',
        text: 'PREVIOUS TURN ANSWER',
        turnId: 'turn-1',
        queryRunId,
      },
      'sess-shared',
    );
    expect(
      web.buildStreamSnapshot(jid, { audience: 'owner' })?.snapshot.partialText,
    ).toBe('PREVIOUS TURN ANSWER');

    // Turn 2 starts directly on the warm runner with a private background event (no public text yet).
    web.broadcastStreamEvent(
      'web:shared',
      {
        eventType: 'task_start',
        taskId: 'turn-2-bg',
        toolUseId: 'turn-2-bg',
        taskType: 'local_bash',
        isBackground: true,
        turnId: 'turn-2',
        queryRunId,
      },
      'sess-shared',
    );
    const ownerSnap = web.buildStreamSnapshot(jid, { audience: 'owner' });
    expect(ownerSnap?.snapshot.turnId).toBe('turn-2');
    expect(ownerSnap?.snapshot.partialText).toBe('');
    // Guest snapshot must also clear turn-1's stale answer/tools on the turn transition.
    expect(web.buildStreamSnapshot(jid, { audience: 'guest' })).toBeNull();
  } finally {
    web.broadcastRunFinished(jid, queryRunId, 'completed', Date.now());
    bg.clearSessionBackgroundTasks(jid);
  }
});

it('admits detached SDK binding invalidation after the launching query finishes on the same runner epoch without restoring the snapshot', () => {
  const jid = runtime('container');
  const launchRunId = 'detach-inval-launch';
  web.broadcastRunStarted(jid, launchRunId, Date.now());
  try {
    web.broadcastStreamEvent(
      'web:container',
      {
        eventType: 'task_start',
        taskId: 'detached-old-bash',
        sdkTaskId: 'sdk-reused-after-finish',
        taskType: 'local_bash',
        isBackground: true,
        queryRunId: launchRunId,
      },
      'sess-container',
    );
    expect(
      bg.getSessionBackgroundTaskInternal(jid, 'detached-old-bash')?.sdkTaskId,
    ).toBe('sdk-reused-after-finish');

    // Launching query finishes; warm runner stays alive on the same epoch.
    web.broadcastRunFinished(jid, launchRunId, 'completed', Date.now());
    expect(web.buildStreamSnapshot(jid, { audience: 'owner' })).toBeNull();

    // Runner emits host-only SDK binding invalidation (no taskId/toolUseId) when SDK ID rolls over.
    web.broadcastStreamEvent(
      'web:container',
      {
        eventType: 'task_updated',
        agentScope: 'task',
        sdkTaskId: 'sdk-reused-after-finish',
        isBackground: false,
        isPrivateBackground: true,
        taskPatch: { is_backgrounded: true },
        queryRunId: launchRunId,
      },
      'sess-container',
    );
    expect(
      bg.getSessionBackgroundTaskInternal(jid, 'detached-old-bash')?.sdkTaskId,
    ).toBeUndefined();
    expect(
      bg
        .listSessionBackgroundTasks(jid)
        .find((t) => t.id === 'detached-old-bash')?.hasLiveOutput,
    ).toBeFalsy();
    // Expired snapshot must remain cleared.
    expect(web.buildStreamSnapshot(jid, { audience: 'owner' })).toBeNull();
  } finally {
    bg.clearSessionBackgroundTasks(jid);
  }
});

it('closes provisional guest task card when an unclassified Agent settles via a private terminal task_updated before task_started', () => {
  const jid = runtime('shared');
  const queryRunId = 'unclassified-term-patch';
  const guest = listen('guest');
  web.broadcastRunStarted(jid, queryRunId, Date.now());
  try {
    const runner = new StreamEventProcessor(
      ({ streamEvent }) => {
        if (!streamEvent) return;
        web.broadcastStreamEvent(
          'web:shared',
          { ...streamEvent, queryRunId },
          'sess-shared',
        );
      },
      () => {},
    );
    // Streamed Agent tool emits public provisional tool_use_start + task_start.
    runner.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'unclass-term-agent',
          name: 'Agent',
          input: {},
        },
      },
    });
    expect(
      Object.keys(
        web.buildStreamSnapshot(jid, { audience: 'guest' })?.snapshot
          .taskStates ?? {},
      ),
    ).toContain('unclass-term-agent');

    // Terminal task_updated arrives before task_started (marked provisionally private).
    runner.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'sdk-unclass-term',
      tool_use_id: 'unclass-term-agent',
      patch: { status: 'failed', error: 'secret failure detail' },
    });

    const guestSnap = web.buildStreamSnapshot(jid, { audience: 'guest' });
    expect(guestSnap?.snapshot.activeTools ?? []).toEqual([]);
    expect(Object.keys(guestSnap?.snapshot.taskStates ?? {})).toEqual([]);
    expect(JSON.stringify(guest)).not.toContain('secret failure detail');
    expect(
      guest.some(
        (f) =>
          f.type === 'stream_event' &&
          f.event.eventType === 'task_notification' &&
          f.event.taskId === 'unclass-term-agent',
      ),
    ).toBe(true);
  } finally {
    web.broadcastRunFinished(jid, queryRunId, 'completed', Date.now());
    bg.clearSessionBackgroundTasks(jid);
  }
});
