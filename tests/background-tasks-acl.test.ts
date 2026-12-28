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
const app = web.createAppForTest(
  {} as Parameters<typeof web.createAppForTest>[0],
);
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
      bg.markSessionBackgroundTasksEndedOnRunnerExit(jid);
      expect(await get(actor, route)).toEqual({
        status: 200,
        body: {
          ...empty,
          unavailableReason: 'not_found',
          ...(folder === 'host' ? { missing: true } : { unavailable: true }),
        },
      });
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
    expect(bg.getSessionBackgroundTaskInternal(jid, 'tool')).toMatchObject({
      outputFile: file,
      sdkTaskId: task.sdkTaskId,
    });
    expect(
      bg.readBackgroundTaskSubagentOutput(jid, 'agent')?.subagentTrace,
    ).toMatchObject({ textTail: 'trace', finalResult: 'private final report' });
    expect(
      owner.filter((f) => f.type === 'background_tasks_updated'),
    ).toHaveLength(3);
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
    ).toHaveLength(4);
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
  'prunes reclassified %s rows from a live snapshot while keeping the foreground tool',
  (name) => {
    const queryRunId = 'prune-' + name;
    const { jid, send } = privateRun(queryRunId);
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
  },
);

it.each(['Bash', 'Agent', 'Task', 'Monitor', 'Workflow'])(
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
    expect(summaries.every((e) => e.isBackground === true)).toBe(true);
    if (inherent)
      expect(events[0]).toMatchObject({
        eventType: 'tool_use_start',
        isBackground: true,
      });
    expect(
      JSON.stringify([
        guest,
        web.buildStreamSnapshot(jid),
        trace.toContent({ includeThinking: true }),
      ]),
    ).not.toContain('secret-token');
    if (name === 'Bash') {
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
