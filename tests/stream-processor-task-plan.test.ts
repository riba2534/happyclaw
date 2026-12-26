import fs from 'node:fs';
import { describe, expect, test } from 'vitest';

import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import { TaskPlan } from '../container/agent-runner/src/task-plan.js';
import type { ContainerOutput } from '../container/agent-runner/src/types.js';

let calls = 0;

/** One query: a processor of its own on the runner's shared plan. */
function startQuery(plan: TaskPlan, sessionId: string, resumed: boolean) {
  const outputs: ContainerOutput[] = [];
  const processor = new StreamEventProcessor(
    (output) => outputs.push(output),
    () => {},
    plan,
  );
  plan.bindSession(sessionId, resumed);
  return {
    /**
     * One tool call as Claude Code 2.1.354 reports it: the complete call, then
     * its result alone in a user message with the structured output beside it.
     */
    call(
      name: string,
      input: Record<string, unknown>,
      output: unknown,
      options: { isError?: boolean; parent?: string } = {},
    ): void {
      const id = `toolu_${++calls}`;
      const parent_tool_use_id = options.parent ?? null;
      processor.processAssistantMessage({
        type: 'assistant',
        parent_tool_use_id,
        message: { content: [{ type: 'tool_use', id, name, input }] },
      });
      processor.processMainToolResults({
        type: 'user',
        parent_tool_use_id,
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: id,
              content: 'text',
              ...(options.isError ? { is_error: true } : {}),
            },
          ],
        },
        tool_use_result: output,
      });
    },
    /** Every plan sent to the card, as `id:status:content` lines. */
    plans: () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) =>
          o.streamEvent!.todos!.map((t) => `${t.id}:${t.status}:${t.content}`),
        ),
  };
}

type Query = ReturnType<typeof startQuery>;

const create = (query: Query, id: string, subject: string) =>
  query.call(
    'TaskCreate',
    { subject, description: 'd' },
    { task: { id, subject, description: 'd' } },
  );

const setStatus = (query: Query, taskId: string, from: string, to: string) =>
  query.call(
    'TaskUpdate',
    { taskId, status: to },
    {
      success: true,
      taskId,
      updatedFields: ['status'],
      statusChange: { from, to },
    },
  );

describe('plan card from the task tools', () => {
  test('follows creation, status, a new subject and deletion', () => {
    const query = startQuery(new TaskPlan(), 's1', false);
    create(query, '1', 'Read');
    create(query, '2', 'Fix');
    setStatus(query, '1', 'pending', 'in_progress');
    query.call(
      'TaskUpdate',
      { taskId: '2', subject: 'Fix the bug' },
      { success: true, taskId: '2', updatedFields: ['subject'] },
    );
    setStatus(query, '1', 'in_progress', 'deleted');

    expect(query.plans()).toEqual([
      ['1:pending:Read'],
      ['1:pending:Read', '2:pending:Fix'],
      ['1:in_progress:Read', '2:pending:Fix'],
      ['1:in_progress:Read', '2:pending:Fix the bug'],
      ['2:pending:Fix the bug'],
    ]);
  });

  test('the next query of the same session updates the whole plan', () => {
    const plan = new TaskPlan();
    const first = startQuery(plan, 's1', false);
    create(first, '1', 'Read');
    create(first, '2', 'Fix');
    create(first, '3', 'Ship');

    const second = startQuery(plan, 's1', true);
    setStatus(second, '3', 'pending', 'completed');

    expect(second.plans()).toEqual([
      ['1:pending:Read', '2:pending:Fix', '3:completed:Ship'],
    ]);
  });

  test('after a runner restart no plan is shown until TaskList reports it', () => {
    const query = startQuery(new TaskPlan(), 's1', true);
    setStatus(query, '3', 'pending', 'in_progress');
    create(query, '4', 'Announce');
    query.call(
      'TaskGet',
      { taskId: '3' },
      { task: { id: '3', subject: 'Ship', status: 'in_progress' } },
    );
    expect(query.plans()).toEqual([]);

    query.call(
      'TaskList',
      {},
      {
        tasks: [
          { id: '2', subject: 'Fix', status: 'completed', blockedBy: [] },
          { id: '3', subject: 'Ship', status: 'in_progress', blockedBy: [] },
          { id: '4', subject: 'Announce', status: 'pending', blockedBy: [] },
        ],
      },
    );
    setStatus(query, '3', 'in_progress', 'completed');
    expect(query.plans()).toEqual([
      ['2:completed:Fix', '3:in_progress:Ship', '4:pending:Announce'],
      ['2:completed:Fix', '3:completed:Ship', '4:pending:Announce'],
    ]);
  });

  test('a restored session whose first task is created now has the whole plan', () => {
    const query = startQuery(new TaskPlan(), 's1', true);
    create(query, '1', 'Read');
    expect(query.plans()).toEqual([['1:pending:Read']]);
  });

  test('a failed call leaves the plan alone', () => {
    const query = startQuery(new TaskPlan(), 's1', false);
    create(query, '1', 'Read');
    const before = query.plans().length;

    // Refused by the tool: no is_error, only `success: false`.
    query.call(
      'TaskUpdate',
      { taskId: '1', status: 'completed' },
      { success: false, taskId: '1', updatedFields: [], error: 'refused' },
    );
    // Refused before the tool ran: the output is the error text.
    query.call(
      'TaskUpdate',
      { taskId: '1', status: 'bogus' },
      'InputValidationError: …',
      { isError: true },
    );
    // Marked as an error, whatever the output holds.
    query.call(
      'TaskCreate',
      { subject: 'Lost' },
      { task: { id: '9', subject: 'Lost' } },
      { isError: true },
    );
    expect(query.plans()).toHaveLength(before);

    create(query, '2', 'Fix');
    expect(query.plans().at(-1)).toEqual(['1:pending:Read', '2:pending:Fix']);
  });

  test('a sub-agent does not touch the main plan', () => {
    const query = startQuery(new TaskPlan(), 's1', false);
    create(query, '1', 'Read');
    query.call(
      'TaskCreate',
      { subject: 'Inner' },
      { task: { id: '2', subject: 'Inner' } },
      { parent: 'toolu_agent' },
    );
    setStatus(query, '1', 'pending', 'completed');
    expect(query.plans().at(-1)).toEqual(['1:completed:Read']);
  });

  test('a new session starts an empty plan', () => {
    const plan = new TaskPlan();
    const old = startQuery(plan, 's1', false);
    create(old, '1', 'Old');
    create(old, '2', 'Older plan');

    const query = startQuery(plan, 's2', false);
    create(query, '1', 'New');
    expect(query.plans()).toEqual([['1:pending:New']]);
  });

  test('the runner keeps one plan across queries and binds it at init', () => {
    const runner = fs.readFileSync(
      new URL('../container/agent-runner/src/index.ts', import.meta.url),
      'utf8',
    );
    expect(runner).toMatch(/^const taskPlan = new TaskPlan\(\);$/m);
    expect(runner).toContain('new StreamEventProcessor(emit, log, taskPlan)');
    expect(runner).toContain(
      'taskPlan.bindSession(newSessionId, sessionId !== undefined)',
    );
  });
});
