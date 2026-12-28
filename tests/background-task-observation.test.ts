import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import {
  startTaskOutputIpcWatcher,
  type QueryWithTaskOutput,
} from '../container/agent-runner/src/task-output-ipc.js';
import {
  _resetBackgroundTasksForTests,
  listSessionBackgroundTasks,
  getSessionBackgroundTaskInternal,
  readBackgroundTaskOutputTail,
  markSessionBackgroundTasksEndedOnRunnerExit,
  readBackgroundTaskSubagentOutput,
  recordBackgroundTaskEvent,
  requestBackgroundTaskLiveOutputWithStatus as requestOutput,
} from '../src/background-tasks.js';
import type { StreamEvent } from '../src/stream-event.types.js';

const jid = 'web:ws#agent:session';
const tempDirs: string[] = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-task-output-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  _resetBackgroundTasksForTests();
  for (const dir of tempDirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function capture() {
  const events: StreamEvent[] = [];
  const processor = new StreamEventProcessor(
    (output) => {
      const { streamEvent } = output;
      if (streamEvent) events.push(streamEvent);
      const event =
        output.backgroundTaskEvent ??
        (streamEvent?.parentToolUseId ? streamEvent : undefined);
      if (event) recordBackgroundTaskEvent(jid, event);
    },
    () => {},
  );
  const system = (subtype: string, fields: Record<string, unknown>) =>
    processor.processSystemMessage({ type: 'system', subtype, ...fields });
  const launch = (
    name: string,
    id: string,
    structured: unknown,
    failed = false,
  ) => {
    const input = { command: 'run', run_in_background: name === 'Bash' };
    processor.processAssistantMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name, input }] },
    });
    const result = {
      type: 'tool_result',
      tool_use_id: id,
      is_error: failed,
      content:
        'Command running in background with ID: sdk. Output is being written to: /tmp/unrelated.output',
    };
    processor.processMainToolResults({
      type: 'user',
      session_id: 'session-id',
      tool_use_result: structured,
      message: { content: [result] },
    });
  };
  return {
    events,
    processor,
    system,
    launch,
    list: () => listSessionBackgroundTasks(jid),
  };
}

describe('read-only task observation', () => {
  it('a background level removal is not a completion, even after a paused patch', () => {
    const { events, processor, system, list } = capture();
    const task = {
      task_type: 'local_agent',
      task_id: 'sdk-agent',
      tool_use_id: 'tool',
      is_backgrounded: true,
    };
    system('task_started', task);
    system('background_tasks_changed', { tasks: [task] });
    system('task_updated', {
      task_id: task.task_id,
      patch: { status: 'paused' },
    });
    system('background_tasks_changed', { tasks: [] });
    expect(events.filter((e) => e.eventType === 'task_notification')).toEqual(
      [],
    );
    expect(events.filter((e) => e.eventType === 'tool_use_end')).toEqual([]);
    expect(list()).toMatchObject([{ status: 'stopped' }]);
    system('background_tasks_changed', { tasks: [task] });
    expect(list()).toMatchObject([{ status: 'running' }]);
    system('task_notification', {
      ...task,
      status: 'completed',
      summary: 'real result',
    });
    expect(
      events.filter((e) => e.eventType === 'task_notification'),
    ).toMatchObject([{ taskStatus: 'completed', taskSummary: 'real result' }]);
    expect(list()).toMatchObject([{ status: 'completed' }]);
    processor.cleanup();
  });
  it('does not change the main task count on an update before start', () => {
    const { processor, system } = capture();
    system('task_updated', {
      task_id: 'agent',
      task_type: 'local_agent',
      patch: { is_backgrounded: true },
    });
    expect(processor.getPendingSdkTaskCount()).toBe(0);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(0);
    expect(processor.getBlockingBackgroundProtocolCount()).toBe(0);
    processor.cleanup();
  });
  it('keeps a launched Bash blocking and detaches only a moved Bash', () => {
    const { processor, system } = capture();
    system('task_started', {
      task_id: 'bg',
      task_type: 'local_bash',
      is_backgrounded: true,
    });
    system('task_started', {
      task_id: 'fg',
      task_type: 'local_bash',
      is_backgrounded: false,
    });
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(2);
    system('task_updated', { task_id: 'fg', patch: { is_backgrounded: true } });
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(1);
    expect(processor.observeBackgroundResult()).toBe(false);
    processor.cleanup();
  });
  it('keeps normal nested tool events and unclassified progress immediately visible', () => {
    const { processor, events } = capture();
    processor.processToolProgress({
      type: 'tool_progress',
      tool_use_id: 'child',
      parent_tool_use_id: 'parent',
      tool_name: 'Read',
      elapsed_time_seconds: 1,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: 'tool_progress',
        toolUseId: 'child',
        parentToolUseId: 'parent',
      }),
    );
    processor.cleanup();
  });
  it('signals changes without projecting the list or using an internal prompt for the title', () => {
    expect(
      recordBackgroundTaskEvent(jid, {
        eventType: 'task_start',
        taskId: 'a',
        taskType: 'local_agent',
        isBackground: true,
        detail: 'internal prompt',
      }),
    ).toBe(true);
    expect(listSessionBackgroundTasks(jid)).toMatchObject([
      { title: '后台子代理', hasOutputFile: false },
    ]);
    expect(markSessionBackgroundTasksEndedOnRunnerExit(jid)).toBe(true);
    expect(markSessionBackgroundTasksEndedOnRunnerExit(jid)).toBe(false);
  });
  it('coalesces progress list updates while retaining the latest details', () => {
    const task = { taskId: 'a', taskType: 'local_agent', isBackground: true };
    recordBackgroundTaskEvent(jid, { ...task, eventType: 'task_start' }, 100);
    for (let i = 0; i < 100; i++) {
      expect(
        recordBackgroundTaskEvent(
          jid,
          { ...task, eventType: 'task_progress', summary: `progress ${i}` },
          101 + i,
        ),
      ).toBe(false);
    }
    expect(listSessionBackgroundTasks(jid)).toMatchObject([
      { summary: 'progress 99' },
    ]);
    expect(
      recordBackgroundTaskEvent(
        jid,
        { ...task, eventType: 'task_progress', summary: 'updated' },
        3_000,
      ),
    ).toBe(true);
    expect(
      recordBackgroundTaskEvent(
        jid,
        { ...task, eventType: 'task_notification', taskStatus: 'completed' },
        3_001,
      ),
    ).toBe(true);
  });
});

describe('SDK task identity and history', () => {
  it.each([
    'local_bash',
    'local_agent',
    'remote_agent',
    'in_process_teammate',
    'mcp_task',
    'mcp_tool',
  ])('tracks only background launches for %s', (task_type) => {
    const { system, processor, list } = capture();
    const t = { task_id: 'id', task_type, tool_use_id: 'tool' };
    system('task_started', { ...t, is_backgrounded: false });
    system('task_progress', { ...t, summary: 'work' });
    expect(list()).toEqual([]);
    system('task_updated', { task_id: 'id', patch: { is_backgrounded: true } });
    expect(list()).toMatchObject([
      { id: 'tool', taskType: task_type, status: 'running' },
    ]);
    system('task_updated', { task_id: 'id', patch: { status: 'failed' } });
    system('task_updated', { task_id: 'id', patch: { is_backgrounded: true } });
    expect(list()).toMatchObject([{ status: 'failed' }]);
    processor.cleanup();
  });
  it.each(['monitor', 'monitor_mcp', 'monitor_ws', 'local_workflow'])(
    'tracks inherently background %s without a file',
    (task_type) => {
      const { system, processor, list } = capture();
      system('task_started', { task_id: 'id', task_type });
      expect(list()).toMatchObject([
        { taskType: task_type, status: 'running', hasOutputFile: false },
      ]);
      expect(list()[0].id).not.toBe('id');
      processor.cleanup();
    },
  );
  it.each([
    { ambient: true },
    { skip_transcript: true },
    { parent_task_id: 'parent' },
    { spawn_depth: 2 },
    { owned_by_subagent: true },
  ])(
    'omits hidden or nested activity %o from the registry, not from SDK processing',
    (flags) => {
      const { processor, events, list, system } = capture();
      const task = {
        task_id: 'id',
        task_type: 'local_agent',
        tool_use_id: 'tool',
        is_backgrounded: true,
        description: 'private description',
        subagent_type: 'private type',
      };
      system('background_tasks_changed', { tasks: [task] });
      expect(list()).toMatchObject([{ title: '后台任务', status: 'running' }]);
      expect(list()[0].id).not.toBe('tool');
      expect(readBackgroundTaskSubagentOutput(jid, list()[0].id)).toBeNull();
      system('task_progress', { ...task, summary: 'private progress' });
      system('task_updated', {
        task_id: task.task_id,
        patch: { description: 'private patch' },
      });
      expect(JSON.stringify(list())).not.toContain('private');
      system('task_started', { ...task, ...flags });
      expect(list()).toEqual([]);
      system('task_updated', {
        task_id: 'id',
        patch: { is_backgrounded: true },
      });
      system('task_notification', { task_id: 'id', status: 'completed' });
      expect(list()).toEqual([]);
      expect(
        events.filter((e) => e.eventType === 'task_notification'),
      ).toHaveLength(1);
      processor.cleanup();
    },
  );
  it('keeps the initial ID across a level-first start, captures child activity, and preserves the checkpoint answer', () => {
    const { events, processor, system, list } = capture();
    const task = { task_id: 'sdk', task_type: 'local_agent', run_id: 'r1' };
    system('background_tasks_changed', { tasks: [task] });
    const id = list()[0].id;
    system('task_started', {
      ...task,
      tool_use_id: 'agent',
      description: 'work',
    });
    const text = '结果'.repeat(10_000);
    processor.processSubAgentMessage({
      type: 'assistant',
      parent_tool_use_id: 'agent',
      message: {
        id: 'child',
        content: [
          { type: 'tool_use', name: 'Read', id: 'read', input: {} },
          { type: 'text', text },
        ],
      },
    });
    system('task_updated', { ...task, patch: { status: 'completed' } });
    expect(events.filter((e) => e.eventType === 'task_notification')).toEqual(
      [],
    );
    system('task_notification', {
      ...task,
      status: 'completed',
      summary: 'done',
    });
    expect(
      events.find((e) => e.eventType === 'task_notification')?.taskResult,
    ).toBe(text.slice(0, 16000) + '…');
    expect(list()).toMatchObject([
      { id, status: 'completed', hasSubagentTrace: true },
    ]);
    const result = readBackgroundTaskSubagentOutput(jid, id);
    expect(result).toMatchObject({
      text: text.slice(0, 16000),
      truncated: true,
      totalBytes: Buffer.byteLength(text),
    });
    expect(result?.subagentTrace?.textTail).toHaveLength(8000);
    expect(result?.subagentTrace?.activeTools).toEqual([]);
    processor.cleanup();
  });
  it.each([
    ['Bash', 'local_bash'],
    ['Monitor', 'monitor_ws'],
  ])('gates %s output by run', (name, task_type) => {
    const { processor, list, system, launch } = capture();
    const task = { task_id: 'sdk', task_type, run_id: 'a', description: 'job' };
    system('background_tasks_changed', { tasks: [task] });
    const id = list()[0].id;
    expect(list()).toMatchObject([
      { title: '后台任务', taskType: 'unknown', hasOutputFile: false },
    ]);
    expect(list()[0].hasLiveOutput).toBeFalsy();
    system('background_tasks_changed', { tasks: [] });
    expect(list()).toMatchObject([{ id, status: 'stopped' }]);
    system('background_tasks_changed', { tasks: [task] });
    expect(list()).toMatchObject([{ id, status: 'running' }]);
    expect(list()[0].hasLiveOutput).toBeFalsy();
    launch(name, 'main', {
      [name === 'Bash' ? 'backgroundTaskId' : 'taskId']: 'sdk',
    });
    expect(list()).toMatchObject([
      { id, taskType: task_type, command: 'run', hasLiveOutput: true },
    ]);
    system('background_tasks_changed', { tasks: [{ ...task, run_id: 'b' }] });
    expect(
      list().every((row) => !row.hasLiveOutput && !row.hasOutputFile),
    ).toBe(true);
    system('task_started', { ...task, run_id: 'b', owned_by_subagent: true });
    expect(list()).toMatchObject([{ id, status: 'stopped' }]);
    processor.cleanup();
  });
  it('keeps a live task identity under foreground and terminal churn', () => {
    const { processor, system, list } = capture();
    const task = { task_id: 'long', task_type: 'local_bash', run_id: 'a' };
    system('background_tasks_changed', { tasks: [task] });
    const id = list()[0].id;
    system('task_started', { ...task, tool_use_id: 'main' });
    expect(list()).toMatchObject([{ id, hasLiveOutput: true }]);
    for (let i = 0; i < 520; i++) {
      const task_id = `fg-${i}`;
      system('task_started', { task_id, task_type: 'local_bash' });
      system('task_updated', { task_id, patch: { status: 'completed' } });
    }
    system('task_notification', {
      task_id: 'long',
      status: 'completed',
      summary: 'done',
    });
    expect(list()).toMatchObject([
      { id, status: 'completed', summary: 'done' },
    ]);
    processor.cleanup();
  });
  it('rejects stale run observations and retires prior live-output bindings', () => {
    const { system, list, processor } = capture();
    const task = {
      task_type: 'local_bash',
      task_id: 'sdk',
      run_id: 'a',
      tool_use_id: 'first',
      is_backgrounded: true,
    };
    system('task_started', task);
    system('task_started', { ...task, tool_use_id: 'second', run_id: 'b' });
    system('task_notification', { ...task, status: 'completed' });
    expect(list()).toMatchObject([
      { id: 'second', status: 'running', hasLiveOutput: true },
      { id: 'first', status: 'stopped' },
    ]);
    expect(
      getSessionBackgroundTaskInternal(jid, 'first')?.sdkTaskId,
    ).toBeUndefined();
    markSessionBackgroundTasksEndedOnRunnerExit(jid);
    expect(
      list().every((t) => t.status === 'stopped' && !t.hasLiveOutput),
    ).toBe(true);
    processor.cleanup();
  });
  it.each(['Bash', 'Monitor'])(
    'uses %s structured data, never a path in stdout, even on an explicit request',
    (name) => {
      const { processor, system, list, launch } = capture();
      const metadata = {
        backgroundTaskId: 'sdk',
        taskId: 'sdk',
        outputFile: '/tmp/unrelated.output',
      };
      launch(name, 'no-structured', {});
      launch(name, 'failed', metadata, true);
      expect(list()).toEqual([]);
      system('task_started', {
        task_type: 'local_bash',
        task_id: 'sdk',
        tool_use_id: 'real',
        is_backgrounded: true,
        session_id: 'session-id',
      });
      launch(name, 'real', metadata);
      expect(list()).toMatchObject([
        {
          taskType: 'local_bash',
          command: 'run',
          hasLiveOutput: true,
          hasOutputFile: name === 'Bash',
        },
      ]);
      const row = getSessionBackgroundTaskInternal(jid, 'real');
      if (name === 'Bash')
        expect(row?.outputFile).toMatch(/\/session-id\/tasks\/sdk\.output$/);
      expect(row?.outputFile).not.toBe('/tmp/unrelated.output');
      processor.cleanup();
    },
  );
  it.each([
    ['Bash', { timedOutAfterMs: 1250 }, /timed out after 1250 ms/],
    ['Bash', { backgroundedByUser: true }, /moved to background by user/],
    ['Monitor', { timeoutMs: 300000 }, /timeout 300000 ms/],
    ['Monitor', { persistent: true }, /persistent/],
    ['Monitor', { timeoutMs: 0 }, /persistent/],
    ['Monitor', { timeoutMs: '/tmp/private' }, /^Monitor started$/],
    ['Bash', { timedOutAfterMs: Infinity }, /^Command running in background$/],
  ] as const)('%s launch facts %o', (name, fields, expected) => {
    const { processor, events, launch, list } = capture();
    launch(name, 'main', {
      ...fields,
      [name === 'Bash' ? 'backgroundTaskId' : 'taskId']: 'sdk',
      backgroundCwdHint: '/tmp/internal',
    });
    const result = events.find((e) => e.eventType === 'tool_result');
    expect(result?.toolResult).toMatch(expected);
    expect(result?.detail).toBe(result?.toolResult);
    expect(result?.toolResult).not.toMatch(/sdk|\/tmp/);
    expect(list()).toMatchObject([{ id: 'main', hasLiveOutput: true }]);
    processor.cleanup();
  });
  it('reads a bounded UTF-8 suffix and refuses binary, symlinked and non-temp files', () => {
    const dir = path.join(tempDir(), 'session-id', 'tasks');
    fs.mkdirSync(dir, { recursive: true });
    const regular = path.join(dir, 'normal.output');
    const binary = path.join(dir, 'binary.output');
    const link = path.join(dir, 'symlink.output');
    fs.writeFileSync(regular, '一行日志\n'.repeat(100));
    fs.writeFileSync(binary, 'a\0b');
    fs.symlinkSync(regular, link);
    const read = (outputFile: string) => {
      const taskId = path.basename(outputFile, '.output');
      recordBackgroundTaskEvent(jid, {
        eventType: 'task_start',
        taskType: 'local_bash',
        taskId,
        sessionId: 'session-id',
        sdkTaskId: taskId,
        isBackground: true,
        outputFile,
      });
      return readBackgroundTaskOutputTail(jid, taskId, 31);
    };
    expect(read(regular)).toMatchObject({
      text: '一行日志\n'.repeat(2),
      truncated: true,
    });
    expect(read(binary)).toMatchObject({ text: '', binary: true });
    expect(read(link)).toMatchObject({ text: '', missing: true });
    expect(read('/etc/hosts')).toBeNull();
    expect(read('/tmp/wrong-session/tasks/wrong.output')).toBeNull();
    const alias = path.join(tempDir(), 'session-id');
    fs.writeFileSync(path.join(dir, 'other.output'), 'other session');
    fs.symlinkSync(path.dirname(dir), alias);
    expect(read(path.join(alias, 'tasks', 'other.output'))).toMatchObject({
      text: '',
      missing: true,
    });
  });
  it('bounds rows and gives running tasks precedence over completed ones', () => {
    for (let i = 0; i < 48; i++) {
      const taskId = String(i);
      recordBackgroundTaskEvent(
        jid,
        {
          eventType: 'task_start',
          taskId,
          taskType: 'local_agent',
          isBackground: true,
        },
        i,
      );
      if (i > 0)
        recordBackgroundTaskEvent(
          jid,
          { eventType: 'task_notification', taskId, taskStatus: 'completed' },
          i + 1,
        );
    }
    const rows = listSessionBackgroundTasks(jid);
    expect(rows).toHaveLength(30);
    expect(rows.slice(0, 2).map((t) => t.id)).toEqual(['0', '47']);
  });
});

describe('task output IPC', () => {
  it.each([
    [{}, 'unsupported'],
    [{ request: async () => ({ response: null }) }, 'unsupported'],
    [
      { getTaskOutput: async () => ({ task_id: 'other', output: 'wrong' }) },
      'task_id_mismatch',
    ],
  ] as const)(
    'fails closed for incompatible SDK: %o',
    async (query, reason) => {
      const dir = tempDir();
      const watcher = startTaskOutputIpcWatcher(dir, query, () => {});
      try {
        expect(await requestOutput(dir, 'task')).toEqual({ ok: false, reason });
      } finally {
        watcher.close();
      }
    },
  );
  it('prefers abortable request, validates task ID, unwraps and caps UTF-8, rejects binary', async () => {
    const dir = tempDir();
    const text = '行'.repeat(5000);
    const fallback = vi.fn();
    const query: QueryWithTaskOutput = {
      getTaskOutput: fallback,
      request: async (req, opts) => {
        expect(req.subtype).toBe('get_task_output');
        expect(opts?.signal).toBeInstanceOf(AbortSignal);
        return {
          response: {
            task_id: req.task_id,
            output: req.task_id === 'bin' ? 'a\0b' : text,
          },
        };
      },
    };
    const watcher = startTaskOutputIpcWatcher(dir, query, () => {});
    try {
      expect(await requestOutput(dir, '../bad')).toEqual({
        ok: false,
        reason: 'invalid_task_id',
      });
      expect(await requestOutput(dir, 'normal')).toEqual({
        ok: true,
        output: {
          text: text.slice(-Math.floor(8192 / 3)),
          truncated: true,
          totalBytes: 15000,
          liveSource: 'sdk_control',
        },
      });
      expect(await requestOutput(dir, 'bin')).toMatchObject({
        ok: true,
        output: { text: '', binary: true },
      });
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      watcher.close();
    }
  });
  it('aborts a timed-out SDK read, removes stale files and closes idempotently', async () => {
    const dir = tempDir();
    const ipc = path.join(dir, 'task-output');
    fs.mkdirSync(ipc);
    const stale = path.join(ipc, 'res-old.json');
    fs.writeFileSync(stale, '{}');
    fs.utimesSync(stale, 0, 0);
    const abort = vi.fn();
    const watcher = startTaskOutputIpcWatcher(
      dir,
      {
        request: (_req, opts) =>
          new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              abort();
              reject(new Error('aborted'));
            });
          }),
      },
      () => {},
      30,
    );
    try {
      expect(await requestOutput(dir, 'task')).toEqual({
        ok: false,
        reason: 'timeout',
      });
      expect(abort).toHaveBeenCalledOnce();
    } finally {
      watcher.close();
      watcher.close();
    }
    expect(fs.readdirSync(ipc)).toEqual([]);
  });
  it.each([
    [
      'get_task_output: no shell or Monitor task with that task_id in this session',
      'not_found',
    ],
    ['get_task_output is not available on this connection', 'unsupported'],
    ['Unknown control request', 'unsupported'],
    ['not found', 'not_found'],
    ['internal failure', 'error'],
  ])(
    'classifies %s without publishing the SDK error',
    async (message, reason) => {
      const dir = tempDir();
      const watcher = startTaskOutputIpcWatcher(
        dir,
        {
          request: async () => {
            throw new Error(message);
          },
        },
        () => {},
      );
      try {
        expect(await requestOutput(dir, 'task')).toEqual({ ok: false, reason });
      } finally {
        watcher.close();
      }
    },
  );
});
