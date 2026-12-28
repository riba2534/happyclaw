import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { StreamEvent } from './types.js';
import { redactInlineSecrets } from './utils.js';

export interface TaskIdentity {
  task_id: string;
  description?: string;
  subagent_type?: string;
  run_id?: string;
  tool_use_id?: string;
  task_type?: string;
  parent_task_id?: string;
  is_backgrounded?: boolean;
  ambient?: boolean;
  skip_transcript?: boolean;
  session_id?: string;
}
interface ObservedTask {
  id: string;
  toolId?: string;
  run?: string;
  type?: string;
  classified: boolean;
  hidden: boolean;
  background: boolean;
  terminal: boolean;
  listed?: boolean;
}

const safeId = /^[A-Za-z0-9_-]{1,128}$/;

// CLI Bash output is a session-scoped file, not an arbitrary path advertised
// by a tool's stdout. On unrecognized layouts the SDK control request still
// works. The host separately checks the real path, file kind and inode.
function bashOutputFile(
  taskId: string,
  sessionId?: string,
): string | undefined {
  if (!sessionId || !safeId.test(sessionId) || !process.getuid) return;
  return path.join(
    os.tmpdir(),
    `claude-${process.getuid()}`,
    process.cwd().replace(/[^a-zA-Z0-9]/g, '-'),
    sessionId,
    'tasks',
    `${taskId}.output`,
  );
}

/** A query-local view of SDK identity, independent of the result drain, tool
 * lifecycle, and checkpoints. Only its projection goes to the host registry. */
export class BackgroundTaskObserver {
  private readonly tasks = new Map<string, ObservedTask>();

  constructor(private readonly terminalStatuses: ReadonlySet<string>) {}

  observe(
    message: TaskIdentity,
    event: StreamEvent,
    ownedBySubagent: boolean,
    call?: { name: string; command?: string; backgroundRequested?: boolean },
  ): StreamEvent | undefined {
    const sdkTaskId = message.task_id;
    if (!sdkTaskId || !safeId.test(sdkTaskId)) return;
    const run = message.run_id;
    const previous = this.tasks.get(sdkTaskId);
    // SDK run_id is ordered lexicographically, not a number. Late frames may
    // never rebind live output to a preceding incarnation of a task.
    if (run && previous?.run && run < previous.run) return;
    const newRun =
      previous &&
      ((run && previous.run && run !== previous.run) ||
        (!run && previous.terminal && event.eventType === 'task_start'));
    // Only task_started or a structured main-tool launch establishes ownership.
    // A provisional public ID must not match a child stream's parent tool ID.
    const classified =
      event.eventType === 'task_start' ||
      event.toolName === 'Bash' ||
      event.toolName === 'Monitor';
    const task: ObservedTask =
      previous && !newRun
        ? previous
        : {
            id:
              classified &&
              message.tool_use_id &&
              previous?.id !== message.tool_use_id
                ? message.tool_use_id
                : `bg-${randomUUID()}`,
            classified: false,
            hidden: false,
            background: false,
            terminal: false,
          };
    if (
      task.terminal &&
      (event.eventType === 'task_start' ||
        event.backgroundListed !== undefined ||
        event.eventType === 'task_progress')
    )
      return;
    const previouslyVisible = task.background && !task.hidden;
    const priorType = task.type;
    task.run ??= run;
    task.classified ||= classified;
    if (task.classified) task.toolId ??= message.tool_use_id;
    task.type ??= message.task_type;
    task.hidden ||= !!(
      message.skip_transcript ||
      message.ambient ||
      message.parent_task_id ||
      ownedBySubagent
    );
    task.background ||= !!(
      message.is_backgrounded ||
      event.taskPatch?.is_backgrounded ||
      event.backgroundListed ||
      call?.backgroundRequested ||
      call?.name === 'Monitor' ||
      task.type === 'local_workflow' ||
      task.type === 'monitor' ||
      task.type?.startsWith('monitor_')
    );
    task.terminal ||=
      event.eventType === 'task_notification' ||
      this.terminalStatuses.has(event.taskPatch?.status ?? '');
    this.tasks.delete(sdkTaskId);
    this.tasks.set(sdkTaskId, task);
    if (this.tasks.size > 512) {
      // An idle but live task may next send only its SDK ID and terminal state.
      let victim = this.tasks.keys().next().value!;
      for (const [id, entry] of this.tasks) {
        if (entry.terminal || !entry.background || entry.listed === false) {
          victim = id;
          break;
        }
      }
      this.tasks.delete(victim);
    }
    if (event.backgroundListed !== undefined) {
      if (
        event.backgroundListed === task.listed &&
        priorType === task.type &&
        previouslyVisible === (task.background && !task.hidden)
      )
        return;
      task.listed = event.backgroundListed;
    }
    // An excluded launch can still retire an earlier run's SDK binding.
    if (
      (task.hidden || !task.background) &&
      !previouslyVisible &&
      !newRun &&
      event.eventType !== 'task_start'
    )
      return;
    const identity = {
      eventType: event.eventType,
      taskId: task.id,
      sdkTaskId,
      isNested: task.hidden,
      isBackground: task.background && !task.hidden,
      backgroundListed: event.backgroundListed,
      taskStatus: event.taskStatus,
    };
    if (!task.classified || task.hidden) {
      // Keep level membership and retire reused SDK IDs. Withholding the type
      // disables live output and child traces until the launch is classified.
      const patch = event.taskPatch;
      return {
        ...identity,
        taskPatch: patch && {
          is_backgrounded: patch.is_backgrounded,
          status: patch.status,
          end_time: patch.end_time,
        },
      };
    }
    const outputFile =
      task.type === 'local_bash' && call?.name === 'Bash' && task.background
        ? bashOutputFile(sdkTaskId, message.session_id)
        : undefined;
    const command =
      task.background && call?.command
        ? redactInlineSecrets(call.command).slice(0, 4000)
        : undefined;
    return {
      ...identity,
      toolUseId: task.toolId,
      sessionId: message.session_id,
      taskType: task.type,
      taskPatch: event.taskPatch,
      // task_start's presentation description can fall back to the prompt.
      // Do not copy that fallback into a proactive workspace's task list.
      taskDescription: message.description,
      subagentType: message.subagent_type,
      lastToolName: event.lastToolName,
      sdkTaskUsage: event.sdkTaskUsage,
      summary: event.summary,
      taskResult: event.taskResult,
      taskResultTotalBytes: event.taskResultTotalBytes,
      taskResultTruncated: event.taskResultTruncated,
      ...(outputFile ? { outputFile } : {}),
      ...(command ? { toolInput: { command } } : {}),
    };
  }
}
