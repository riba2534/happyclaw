import type {
  TaskCreateOutput,
  TaskGetOutput,
  TaskListOutput,
  TaskUpdateInput,
  TaskUpdateOutput,
} from '@anthropic-ai/claude-agent-sdk/sdk-tools.js';

import type { StreamEvent } from './types.js';

type PlanItem = NonNullable<StreamEvent['todos']>[number];

const STATUSES: readonly string[] = ['pending', 'in_progress', 'completed'];

/**
 * The main Agent's task list, for the plan card. Claude Code keeps the list
 * per session and each task tool reports only the task it touched, so the
 * whole of it is put together here from the tools' results. It outlives a
 * query: the next one resumes the same session and updates tasks by id.
 */
export class TaskPlan {
  private sessionId: string | undefined;
  private items = new Map<string, PlanItem>();
  /**
   * Every task of the session is in `items`. False for a session that ran
   * before this process did, until TaskList reports what it holds: a card
   * with only the tasks touched since would pass for the whole plan.
   */
  private complete = false;

  /** The CLI named the session it runs (system/init). */
  bindSession(sessionId: string, resumed: boolean): void {
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.items.clear();
    this.complete = !resumed;
  }

  /**
   * Applies a task tool's structured result (`tool_use_result`). Returns the
   * plan to show, or null when the call changed nothing or the plan is not
   * fully known.
   */
  applyResult(
    toolName: string | undefined,
    input: unknown,
    output: unknown,
  ): PlanItem[] | null {
    if (!output || typeof output !== 'object') return null;
    switch (toolName) {
      case 'TaskCreate': {
        const { task } = output as TaskCreateOutput;
        if (!task) return null;
        // Ids count up from 1 and are not reused: nothing came before it.
        if (task.id === '1') this.complete = true;
        this.items.set(task.id, {
          id: task.id,
          content: task.subject,
          status: 'pending',
        });
        break;
      }
      case 'TaskUpdate': {
        // A refused update is no tool error: it says `success: false`.
        const { success, taskId, statusChange } = output as TaskUpdateOutput;
        const item = this.items.get(taskId);
        if (!success || !item) return null;
        const change = (input ?? {}) as Partial<TaskUpdateInput>;
        const status = statusChange?.to ?? change.status;
        if (status === 'deleted') {
          this.items.delete(taskId);
          break;
        }
        this.items.set(taskId, {
          id: taskId,
          content: change.subject || item.content,
          status:
            status && STATUSES.includes(status)
              ? (status as PlanItem['status'])
              : item.status,
        });
        break;
      }
      case 'TaskList': {
        const { tasks } = output as TaskListOutput;
        if (!Array.isArray(tasks)) return null;
        this.items = new Map(
          tasks.map(({ id, subject, status }) => [
            id,
            { id, content: subject, status },
          ]),
        );
        this.complete = true;
        break;
      }
      case 'TaskGet': {
        const { task } = output as TaskGetOutput;
        if (!task) return null;
        this.items.set(task.id, {
          id: task.id,
          content: task.subject,
          status: task.status,
        });
        break;
      }
      default:
        return null;
    }
    return this.complete ? [...this.items.values()] : null;
  }
}
