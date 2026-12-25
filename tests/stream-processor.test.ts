import { describe, expect, test, vi } from 'vitest';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import type { ContainerOutput } from '../container/agent-runner/src/types.js';

function makeProcessor() {
  const outputs: ContainerOutput[] = [];
  const processor = new StreamEventProcessor(
    (output) => outputs.push(output),
    () => {},
  );
  return { processor, outputs };
}

describe('StreamEventProcessor observability mapping', () => {
  test('emits assistant message boundaries for host-side answer-lane classification', () => {
    const { processor, outputs } = makeProcessor();

    processor.processStreamEvent({
      type: 'stream_event',
      uuid: 'assistant-frame-1',
      session_id: 'session-1',
      event: {
        type: 'message_start',
        message: { id: 'api-message-1' },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      uuid: 'assistant-frame-1',
      session_id: 'session-1',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'short buffered final' },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      uuid: 'assistant-frame-1',
      session_id: 'session-1',
      event: { type: 'message_stop' },
    });

    const events = outputs.map((output) => output.streamEvent).filter(Boolean);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: 'raw_sdk_event',
          rawType: 'stream_event/message_start',
          messageUuid: 'assistant-frame-1',
          sessionId: 'session-1',
        }),
        expect.objectContaining({
          eventType: 'raw_sdk_event',
          rawType: 'stream_event/message_stop',
          messageUuid: 'assistant-frame-1',
          sessionId: 'session-1',
        }),
      ]),
    );
    expect(
      events.findIndex((event) => event?.eventType === 'text_delta'),
    ).toBeLessThan(
      events.findIndex(
        (event) => event?.rawType === 'stream_event/message_stop',
      ),
    );
  });

  test('coalesces thinking_tokens into a low-frequency semantic heartbeat', () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { processor, outputs } = makeProcessor();

    processor.processSystemMessage({
      type: 'system',
      subtype: 'thinking_tokens',
      estimated_tokens: 10,
      estimated_tokens_delta: 10,
      uuid: 'thinking-1',
      session_id: 'session-1',
    });
    now.mockReturnValue(1_500);
    processor.processSystemMessage({
      type: 'system',
      subtype: 'thinking_tokens',
      estimated_tokens: 20,
      estimated_tokens_delta: 10,
      uuid: 'thinking-1',
      session_id: 'session-1',
    });
    now.mockReturnValue(3_100);
    processor.processSystemMessage({
      type: 'system',
      subtype: 'thinking_tokens',
      estimated_tokens: 30,
      estimated_tokens_delta: 10,
      uuid: 'thinking-1',
      session_id: 'session-1',
    });

    const heartbeats = outputs
      .map((output) => output.streamEvent)
      .filter((event) => event?.statusText === '正在深入分析…');
    expect(heartbeats).toHaveLength(2);
    expect(heartbeats[0]).toMatchObject({
      eventType: 'status',
      isSynthetic: true,
      agentScope: 'system',
    });
    expect(JSON.stringify(heartbeats)).not.toContain('estimated_tokens');
    now.mockRestore();
  });

  test('detached local bash does not block input receipt, while finite background Agent still does', () => {
    const { processor } = makeProcessor();

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-1',
      description: 'npm run dev',
      task_type: 'local_bash',
    });
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-1',
      description: 'review the code',
      task_type: 'local_agent',
    });
    expect(processor.getPendingSdkTaskCount()).toBe(2);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(2);

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'bash-1',
      patch: { status: 'running', is_backgrounded: true },
    });
    expect(processor.getPendingSdkTaskCount()).toBe(2);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(1);

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'agent-1',
      patch: { status: 'running', is_backgrounded: true },
    });
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(1);

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'agent-1',
      patch: { status: 'completed' },
    });
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(0);
  });

  test('a later level never detaches a Bash the model started in the background', () => {
    const { processor } = makeProcessor();
    const level = (tasks: Array<{ task_id: string; task_type: string }>) =>
      processor.processSystemMessage({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks,
      });
    const bash = { task_id: 'bash-a', task_type: 'local_bash' };
    const other = { task_id: 'bash-c', task_type: 'local_bash' };
    // Claude Code 2.1.328: the level entry arrives before task_started.
    level([bash]);
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-a',
      tool_use_id: 'toolu_a',
      description: 'sleep 30',
      task_type: 'local_bash',
      is_backgrounded: true,
    });
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(1);
    // Another background task comes and goes; each level still lists bash-a.
    level([bash, other]);
    level([bash]);

    // Still a debt the main Agent must sum up, in the live map as in the
    // drain, so the result is held instead of tripping the protocol watchdog
    // (which fires when only the drain still counts it).
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(1);
    expect(processor.observeBackgroundResult()).toBe(false);

    // Only task_updated moving a foreground Bash to the background detaches.
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'bash-a',
      patch: { status: 'running', is_backgrounded: true },
    });
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(0);
  });

  test('maps informational frames to notifications and surfaces turn stops', () => {
    const { processor, outputs } = makeProcessor();
    expect(
      processor.processSystemMessage({
        type: 'system',
        subtype: 'informational',
        level: 'info',
        content: 'MCP server docs needs authentication',
        uuid: 'info-1',
        session_id: 's',
      }),
    ).toBe(true);
    processor.processSystemMessage({
      type: 'system',
      subtype: 'informational',
      level: 'notice',
      content: 'Stop hook prevented continuation',
      prevent_continuation: true,
      uuid: 'info-2',
      session_id: 's',
    });
    const events = outputs.map((output) => output.streamEvent);
    expect(events).toEqual([
      expect.objectContaining({
        eventType: 'notification',
        summary: 'MCP server docs needs authentication',
        displayLevel: 'detail',
        messageUuid: 'info-1',
      }),
      expect.objectContaining({
        eventType: 'notification',
        title: 'Claude Code stopped the turn',
        summary: 'Stop hook prevented continuation',
        displayLevel: 'primary',
      }),
    ]);
  });

  test('merged background-completion placeholders settle their own debt but never complete the input', () => {
    const { processor } = makeProcessor();
    // Message order observed from Claude Code 2.1.280 when two background
    // Bash commands finish while the main reply is still being generated.
    for (const taskId of ['bash-a', 'bash-b']) {
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        description: taskId,
        task_type: 'local_bash',
      });
    }
    processor.processSystemMessage({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'bash-a' }, { task_id: 'bash-b' }],
    });
    for (const [taskId, remaining] of [
      ['bash-a', [{ task_id: 'bash-b' }]],
      ['bash-b', []],
    ] as const) {
      processor.processSystemMessage({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: remaining,
      });
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_updated',
        task_id: taskId,
        patch: { status: 'completed' },
      });
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        status: 'completed',
        summary: `${taskId} done`,
      });
    }
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(2);

    // The CLI answers both queued notifications with one call: first an
    // empty num_turns=0 placeholder, then the shared reply. With a later user
    // turn already accepted, no activity is attributed to these debts, so each
    // task-notification Result must still settle one of them.
    processor.observeMergedCompletionPlaceholder();
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(1);
    expect(processor.canCompleteObservedBackgroundResult()).toBe(false);

    expect(processor.observeBackgroundResult('task-notification')).toBe(true);
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(0);

    // Even with no debt left, a placeholder is never a completion boundary:
    // the shared call that answers it has not run yet.
    processor.observeMergedCompletionPlaceholder();
    expect(processor.canCompleteObservedBackgroundResult()).toBe(false);
  });

  test('merged background completions settle the same way in the 0.3.292 frame order', () => {
    const { processor } = makeProcessor();
    // SDK 0.3.292 / Claude Code 2.1.292 send the level for a finishing task
    // after its task_updated and task_notification, not before them.
    for (const taskId of ['bash-a', 'bash-b']) {
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        description: taskId,
        task_type: 'local_bash',
      });
    }
    processor.processSystemMessage({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'bash-a' }, { task_id: 'bash-b' }],
    });
    for (const [taskId, remaining] of [
      ['bash-a', [{ task_id: 'bash-b' }]],
      ['bash-b', []],
    ] as const) {
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_updated',
        task_id: taskId,
        patch: { status: 'completed' },
      });
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        status: 'completed',
        summary: `${taskId} done`,
      });
      processor.processSystemMessage({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: remaining,
      });
    }
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(2);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(0);

    processor.observeMergedCompletionPlaceholder();
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(1);
    expect(processor.canCompleteObservedBackgroundResult()).toBe(false);

    expect(processor.observeBackgroundResult('task-notification')).toBe(true);
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(0);
  });

  test('a background agent completes the same way in both level orders', () => {
    const run = (levelLast: boolean) => {
      const { processor } = makeProcessor();
      processor.processSystemMessage({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'agent-1', task_type: 'local_agent' }],
      });
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_started',
        task_id: 'agent-1',
        tool_use_id: 'toolu_agent',
        description: 'research',
        task_type: 'local_agent',
      });
      const level = () =>
        processor.processSystemMessage({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [],
        });
      if (!levelLast) level();
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'agent-1',
        patch: { status: 'completed' },
      });
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-1',
        status: 'completed',
        summary: 'research done',
      });
      if (levelLast) level();
      const debtsAfterEdges =
        processor.getBlockingBackgroundCompletionDebtCount();
      processor.observeBackgroundNotificationActivity();
      return {
        debtsAfterEdges,
        pending: processor.getBlockingPendingSdkTaskCount(),
        completed: processor.observeBackgroundResult('task-notification'),
        debtsAfterResult: processor.getBlockingBackgroundCompletionDebtCount(),
      };
    };
    // Frame order observed from Claude Code 2.1.296 (level last) must match
    // the 2.1.280 order (level first).
    expect(run(true)).toEqual(run(false));
    expect(run(true)).toEqual({
      debtsAfterEdges: 1,
      pending: 0,
      completed: true,
      debtsAfterResult: 0,
    });
  });

  test('unfinished_at_resume task_notification emits UI event without creating completion debt', () => {
    const { processor, outputs } = makeProcessor();
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'orphaned-task-1',
      tool_use_id: 'toolu_orphaned',
      status: 'stopped',
      reason: 'unfinished_at_resume',
      task_type: 'local_agent',
      summary: 'Task did not finish before resume',
    });
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(0);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(0);
    expect(processor.observeBackgroundResult()).toBe(true);
    expect(
      outputs.some(
        (output) =>
          output.streamEvent?.eventType === 'task_notification' &&
          output.streamEvent.taskId === 'toolu_orphaned' &&
          output.streamEvent.taskStatus === 'stopped',
      ),
    ).toBe(true);
  });

  test('background tasks started inside a sub-agent never create main-Agent completion debt', () => {
    const { processor } = makeProcessor();
    // Main Agent launches a background research sub-agent.
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-research',
      tool_use_id: 'toolu_agent',
      description: 'Research',
      task_type: 'local_agent',
      is_backgrounded: true,
      spawn_depth: 1,
    });
    // The sub-agent issues background Bash calls (parent_tool_use_id set), one
    // seen via partial stream events and one only via the full message.
    processor.processStreamEvent({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_agent',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', name: 'Bash', id: 'toolu_bash_1' },
      },
    });
    processor.processSubAgentMessage({
      type: 'assistant',
      parent_tool_use_id: 'toolu_agent',
      message: {
        content: [
          { type: 'tool_use', name: 'Bash', id: 'toolu_bash_2', input: {} },
        ],
      },
    });
    for (const [taskId, toolUseId] of [
      ['bash-1', 'toolu_bash_1'],
      ['bash-2', 'toolu_bash_2'],
    ]) {
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: toolUseId,
        description: taskId,
        task_type: 'local_bash',
        is_backgrounded: true,
      });
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        tool_use_id: toolUseId,
        status: 'completed',
        summary: `${taskId} done`,
      });
    }
    // A nested Agent spawn (depth 2) belongs to the sub-agent as well.
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-nested',
      description: 'nested',
      task_type: 'local_agent',
      spawn_depth: 2,
    });
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'agent-nested',
      status: 'completed',
      summary: 'nested done',
    });
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(0);

    // Only the main Agent's own Task notification is an obligation.
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'agent-research',
      tool_use_id: 'toolu_agent',
      status: 'completed',
      summary: 'research done',
    });
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(1);
    processor.observeBackgroundNotificationActivity();
    expect(processor.observeBackgroundResult('task-notification')).toBe(true);
    expect(processor.getBlockingBackgroundProtocolCount()).toBe(0);
  });

  test('trusts the CLI owned_by_subagent flag before any sub-agent tool call is seen', () => {
    const { processor } = makeProcessor();
    // Claude Code marks a sub-agent's local_bash on task_started even when the
    // sub-agent's tool_use frame never reached the main stream.
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-sub',
      tool_use_id: 'toolu_unseen',
      description: 'sub-agent bash',
      task_type: 'local_bash',
      is_backgrounded: true,
      owned_by_subagent: true,
    });
    // The main Agent's own background Bash carries no flag and stays a debt.
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-main',
      tool_use_id: 'toolu_main',
      description: 'main bash',
      task_type: 'local_bash',
      is_backgrounded: true,
    });
    for (const [taskId, toolUseId] of [
      ['bash-sub', 'toolu_unseen'],
      ['bash-main', 'toolu_main'],
    ]) {
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        tool_use_id: toolUseId,
        status: 'completed',
        summary: `${taskId} done`,
      });
    }
    expect(processor.getBlockingBackgroundCompletionDebtCount()).toBe(1);
  });

  test('treats stopped and aborted task_updated as terminal SDK statuses', () => {
    const { processor } = makeProcessor();

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'stopped-1',
      description: 'user stopped this task',
      task_type: 'local_agent',
    });
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'aborted-1',
      description: 'user aborted this task',
      task_type: 'local_agent',
    });
    expect(processor.getPendingSdkTaskCount()).toBe(2);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(2);

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'stopped-1',
      patch: { status: 'stopped' },
    });
    expect(processor.getPendingSdkTaskCount()).toBe(1);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(1);

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'aborted-1',
      patch: { status: 'aborted' },
    });
    expect(processor.getPendingSdkTaskCount()).toBe(0);
    expect(processor.getBlockingPendingSdkTaskCount()).toBe(0);
  });

  test('maps SDK task_progress to structured task_progress event', () => {
    const { processor, outputs } = makeProcessor();

    expect(
      processor.processSystemMessage({
        type: 'system',
        subtype: 'task_progress',
        task_id: 'sdk-task-1',
        tool_use_id: 'tool-task-1',
        description: 'Search the repo',
        summary: 'Found the streaming entrypoint',
        subagent_type: 'explorer',
        last_tool_name: 'Grep',
        usage: { total_tokens: 123, tool_uses: 2, duration_ms: 4567 },
      }),
    ).toBe(true);

    expect(outputs.at(-1)?.streamEvent).toMatchObject({
      eventType: 'task_progress',
      agentScope: 'task',
      taskId: 'tool-task-1',
      toolUseId: 'tool-task-1',
      taskDescription: 'Search the repo',
      summary: 'Found the streaming entrypoint',
      subagentType: 'explorer',
      lastToolName: 'Grep',
      sdkTaskUsage: { totalTokens: 123, toolUses: 2, durationMs: 4567 },
    });
  });

  test('uses tool_use_summary.summary for foreground Task completion', () => {
    const { processor, outputs } = makeProcessor();

    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          name: 'Task',
          id: 'task-tool-1',
          input: {},
        },
      },
    });
    processor.processToolUseSummary({
      type: 'tool_use_summary',
      summary: 'The sub-agent identified the fix.',
      preceding_tool_use_ids: ['task-tool-1'],
    });

    expect(outputs.map((o) => o.streamEvent).filter(Boolean)).toContainEqual(
      expect.objectContaining({
        eventType: 'task_notification',
        taskId: 'task-tool-1',
        taskSummary: 'The sub-agent identified the fix.',
        isSynthetic: true,
      }),
    );
  });

  test('buffers early sub-agent messages until their Task is registered', () => {
    const { processor, outputs } = makeProcessor();

    expect(
      processor.processSubAgentMessage({
        type: 'assistant',
        parent_tool_use_id: 'task-tool-2',
        message: { content: [{ type: 'text', text: 'early child output' }] },
      }),
    ).toBe(true);
    expect(outputs.some((o) => o.streamEvent?.eventType === 'text_delta')).toBe(
      false,
    );

    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          name: 'Task',
          id: 'task-tool-2',
          input: {},
        },
      },
    });

    expect(outputs.map((o) => o.streamEvent).filter(Boolean)).toContainEqual(
      expect.objectContaining({
        eventType: 'text_delta',
        agentScope: 'subagent',
        parentToolUseId: 'task-tool-2',
        text: 'early child output',
      }),
    );
  });

  test('maps unknown SDK system messages to raw_sdk_event instead of dropping them', () => {
    const { processor, outputs } = makeProcessor();

    expect(
      processor.processSystemMessage({
        type: 'system',
        subtype: 'future_event',
        summary: 'new SDK thing',
        uuid: 'msg-1',
        session_id: 'sess-1',
      }),
    ).toBe(true);

    expect(outputs.at(-1)?.streamEvent).toMatchObject({
      eventType: 'raw_sdk_event',
      rawType: 'system/future_event',
      summary: 'new SDK thing',
      messageUuid: 'msg-1',
      sessionId: 'sess-1',
    });
  });

  test('does not swallow system/init before the runner records the SDK session', () => {
    const { processor, outputs } = makeProcessor();

    expect(
      processor.processSystemMessage({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
      }),
    ).toBe(false);
    expect(
      processor.processMiscMessage({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
      }),
    ).toBe(false);
    expect(outputs).toHaveLength(0);
  });
});

// Guards the data contracts that the Feishu/Web streaming-card consumers depend on.
// See the "僵尸卡片 / parity" fixes: Feishu feedStreamEventToCard now consumes
// tool_progress.toolInput (AskUserQuestion), and both Feishu accumulation and Web
// applyStreamEvent filter sub-agent text by parentToolUseId.
describe('StreamEventProcessor card-consumer data contracts', () => {
  test('AskUserQuestion streams its questions via tool_progress.toolInput (not toolInputSummary)', () => {
    const { processor, outputs } = makeProcessor();

    // tool_use_start: streaming input is empty (SDK sends input via input_json_delta).
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          name: 'AskUserQuestion',
          id: 'ask-1',
          input: {},
        },
      },
    });

    // input_json_delta accumulates the questions JSON.
    const inputJson = JSON.stringify({
      questions: [
        { question: '选哪个方案?', options: [{ label: 'A' }, { label: 'B' }] },
      ],
    });
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: inputJson },
      },
    });

    // A tool_progress event must carry the parsed questions in toolInput — this is
    // the field the Feishu ASK panel reads via collectAskQuestions(tc.toolInput).
    const askProgress = outputs
      .map((o) => o.streamEvent)
      .find(
        (e) =>
          e?.eventType === 'tool_progress' && e?.toolName === 'AskUserQuestion',
      );
    expect(askProgress).toBeDefined();
    expect(askProgress?.toolUseId).toBe('ask-1');
    expect(askProgress?.toolInput).toMatchObject({
      questions: [{ question: '选哪个方案?' }],
    });
  });

  test("a sub-agent's AskUserQuestion streams no questions: the runner refuses it", () => {
    const { processor, outputs } = makeProcessor();
    processor.processStreamEvent({
      type: 'stream_event',
      parent_tool_use_id: 'task-parent-1',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          name: 'AskUserQuestion',
          id: 'ask-sub-1',
          input: {},
        },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      parent_tool_use_id: 'task-parent-1',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify({
            questions: [{ question: '选哪个?', options: [{ label: 'A' }] }],
          }),
        },
      },
    });

    const events = outputs.map((o) => o.streamEvent).filter(Boolean);
    expect(events.some((e) => e?.toolInput)).toBe(false);
  });

  test('sub-agent text_delta carries parentToolUseId so consumers can isolate it from the main card', () => {
    const { processor, outputs } = makeProcessor();

    // A nested (sub-agent) text block: parent_tool_use_id is set.
    processor.processStreamEvent({
      type: 'stream_event',
      parent_tool_use_id: 'task-parent-1',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text' },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      parent_tool_use_id: 'task-parent-1',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '子 Agent 中间输出' },
      },
    });
    // Force the buffered text out (FLUSH_CHARS not reached for short text).
    processor.cleanup();

    const subText = outputs
      .map((o) => o.streamEvent)
      .find(
        (e) => e?.eventType === 'text_delta' && e?.text === '子 Agent 中间输出',
      );
    expect(subText).toBeDefined();
    // The guard in src/index.ts (Feishu) and web/src/stores/chat.ts (Web) keys off
    // this field to keep sub-agent text out of the main card body.
    expect(subText?.parentToolUseId).toBe('task-parent-1');
    expect(subText?.agentScope).toBe('subagent');
  });

  test('main-agent text_delta has no parentToolUseId so it accumulates into the main card', () => {
    const { processor, outputs } = makeProcessor();

    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text' },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '主 Agent 正文' },
      },
    });
    processor.cleanup();

    const mainText = outputs
      .map((o) => o.streamEvent)
      .find(
        (e) => e?.eventType === 'text_delta' && e?.text === '主 Agent 正文',
      );
    expect(mainText).toBeDefined();
    // null/undefined parentToolUseId ⟹ passes the `!parentToolUseId` guard ⟹ accumulates.
    expect(mainText?.parentToolUseId ?? null).toBeNull();
    expect(mainText?.agentScope).toBe('main');
  });
});

describe('StreamEventProcessor main tool results', () => {
  function startTool(
    processor: StreamEventProcessor,
    name: string,
    id: string,
    index = 0,
  ) {
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', name, id },
      },
    });
  }

  function returnResult(processor: StreamEventProcessor, id: string) {
    processor.processMainToolResults({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
      },
    });
  }

  const ends = (outputs: ContainerOutput[]) =>
    outputs
      .map((output) => output.streamEvent)
      .filter((event) => event?.eventType === 'tool_use_end')
      .map((event) => event?.toolUseId);

  test('ends the active top-level tool as soon as its result returns', () => {
    const { processor, outputs } = makeProcessor();
    startTool(processor, 'Glob', 'toolu_glob');
    returnResult(processor, 'toolu_glob');

    const events = outputs.map((output) => output.streamEvent?.eventType);
    expect(events.indexOf('tool_result')).toBeLessThan(
      events.indexOf('tool_use_end'),
    );
    expect(ends(outputs)).toEqual(['toolu_glob']);

    // The next text block no longer infers a second end for it.
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      },
    });
    expect(ends(outputs)).toEqual(['toolu_glob']);
  });

  test('leaves Task and an active Skill to their own lifecycle', () => {
    const { processor, outputs } = makeProcessor();
    startTool(processor, 'Task', 'toolu_task');
    returnResult(processor, 'toolu_task');
    expect(ends(outputs)).toEqual([]);

    const skill = makeProcessor();
    startTool(skill.processor, 'Skill', 'toolu_skill');
    returnResult(skill.processor, 'toolu_skill');
    expect(ends(skill.outputs)).toEqual([]);
  });

  test('does not end a tool that is no longer the active one', () => {
    const { processor, outputs } = makeProcessor();
    startTool(processor, 'Read', 'toolu_a', 0);
    startTool(processor, 'Read', 'toolu_b', 1);
    // Starting B already ended A.
    expect(ends(outputs)).toEqual(['toolu_a']);
    returnResult(processor, 'toolu_a');
    expect(ends(outputs)).toEqual(['toolu_a']);
    returnResult(processor, 'toolu_b');
    expect(ends(outputs)).toEqual(['toolu_a', 'toolu_b']);
  });

  test("a sub-agent's type is never replaced by the model it runs on", () => {
    const { processor, outputs } = makeProcessor();
    startTool(processor, 'Task', 'toolu_sub');
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'sdk-task-42',
      tool_use_id: 'toolu_sub',
      description: 'Investigate',
      task_type: 'local_agent',
      subagent_type: 'Explore',
    });
    // Later frames carry the model and, sometimes, no subagent_type.
    for (const subagentType of [undefined, 'Explore']) {
      processor.processSubAgentMessage({
        type: 'assistant',
        parent_tool_use_id: 'toolu_sub',
        subagent_type: subagentType,
        message: {
          model: 'claude-sonnet-4-6',
          content: [
            { type: 'thinking', thinking: 'plan' },
            { type: 'text', text: 'working' },
            { type: 'tool_use', id: 'toolu_inner', name: 'Read', input: {} },
          ],
        },
      });
    }
    // The Web and Feishu cards keep the last subagentType they are sent.
    const sent = outputs
      .map((o) => o.streamEvent?.subagentType)
      .filter((type): type is string => !!type);
    expect(new Set(sent)).toEqual(new Set(['Explore']));
  });
});

describe('TaskCreate and TaskUpdate plan card projection (#1035)', () => {
  test('projects TaskCreate, tool_result ID reconciliation, TaskUpdate transitions and deletion to todo_update', () => {
    const { processor, outputs } = makeProcessor();
    const todoEvents = () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) => o.streamEvent?.todos);

    // 1) TaskCreate streamed via content_block_start + input_json_delta
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'toolu_tc1',
          name: 'TaskCreate',
        },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"subject":"实现存储层","description":"details"}',
        },
      },
    });
    // Fallback complete assistant message for the same tool_use_id must not duplicate.
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_tc1',
            name: 'TaskCreate',
            input: { subject: '实现存储层' },
          },
        ],
      },
    });
    expect(todoEvents()).toHaveLength(1);
    expect(todoEvents()[0]).toEqual([
      { id: 'provisional:1', content: '实现存储层', status: 'pending' },
    ]);

    // 2) CLI tool_result assigns real task ID #7 -> re-keyed cleanly
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_tc1',
            content: 'Task #7 created successfully: 实现存储层',
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '7', content: '实现存储层', status: 'pending' },
    ]);

    // 3) TaskUpdate moves #7 -> in_progress -> completed, and renames subject
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_tu1',
            name: 'TaskUpdate',
            input: { taskId: '7', status: 'in_progress' },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '7', content: '实现存储层', status: 'in_progress' },
    ]);

    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_tu2',
            name: 'TaskUpdate',
            input: {
              taskId: '7',
              status: 'completed',
              subject: '存储层已完成',
            },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '7', content: '存储层已完成', status: 'completed' },
    ]);

    // 4) Subagent TaskCreate does not clobber main plan
    const countBeforeSub = todoEvents().length;
    processor.processAssistantMessage({
      type: 'assistant',
      parent_tool_use_id: 'toolu_sub_agent',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_sub_tc',
            name: 'TaskCreate',
            input: { subject: '子代理内部任务' },
          },
        ],
      },
    });
    expect(todoEvents()).toHaveLength(countBeforeSub);

    // 5) TaskUpdate status="deleted" removes the item
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_tu3',
            name: 'TaskUpdate',
            input: { taskId: '7', status: 'deleted' },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([]);
  });

  test('removes provisional TaskCreate item if CLI tool_result returns is_error', () => {
    const { processor, outputs } = makeProcessor();
    const todoEvents = () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) => o.streamEvent?.todos);

    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_tc_err',
            name: 'TaskCreate',
            input: { subject: '失败的任务' },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toHaveLength(1);

    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_tc_err',
            content: 'Permission denied',
            is_error: true,
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([]);
  });

  test('rolls back optimistic TaskUpdate mutations when tool_result returns is_error', () => {
    const { processor, outputs } = makeProcessor();
    const todoEvents = () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) => o.streamEvent?.todos);

    // Seed two tasks (#1 and #2)
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_c1',
            name: 'TaskCreate',
            input: { subject: '任务一' },
          },
          {
            type: 'tool_use',
            id: 'toolu_c2',
            name: 'TaskCreate',
            input: { subject: '任务二' },
          },
        ],
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_c1', content: 'Task #1 created' },
          { type: 'tool_result', tool_use_id: 'toolu_c2', content: 'Task #2 created' },
        ],
      },
    });

    // 1) Failed status/subject update on #1 rolls back to previous state without touching #2
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_u1',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'completed', subject: '错误标题' },
          },
          {
            type: 'tool_use',
            id: 'toolu_u2',
            name: 'TaskUpdate',
            input: { taskId: '2', status: 'in_progress' },
          },
        ],
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_u1',
            content: 'Task locked',
            is_error: true,
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_u2',
            content: 'Updated task #2',
            is_error: false,
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '任务一', status: 'pending' },
      { id: '2', content: '任务二', status: 'in_progress' },
    ]);

    // 2) Failed deletion restores the task at its original slot order
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_del1',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'deleted' },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '2', content: '任务二', status: 'in_progress' },
    ]);
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_del1',
            content: 'Cannot delete task with dependents',
            is_error: true,
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '任务一', status: 'pending' },
      { id: '2', content: '任务二', status: 'in_progress' },
    ]);

    // 3) Failed update for unknown taskId removes optimistic placeholder
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_missing',
            name: 'TaskUpdate',
            input: { taskId: '99', status: 'completed' },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)?.map((t) => t.id)).toEqual(['1', '2', '99']);
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_missing',
            content: 'Task #99 not found',
            is_error: true,
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '任务一', status: 'pending' },
      { id: '2', content: '任务二', status: 'in_progress' },
    ]);
  });

  test('hydrates plan card from top-level TaskList and TaskGet tool_results (and ignores nested subagent calls)', () => {
    const { processor, outputs } = makeProcessor();
    const todoEvents = () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) => o.streamEvent?.todos);

    // 1) Cold-start TaskList plain text format hydrates all items
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_tl1', name: 'TaskList' },
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_tl1',
            content:
              '#1 [completed] 调研现状\n#2 [in_progress] 修复缺陷 (blocked by #1)\n#3 [pending] 补充回归测试',
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '调研现状', status: 'completed' },
      { id: '2', content: '修复缺陷', status: 'in_progress' },
      { id: '3', content: '补充回归测试', status: 'pending' },
    ]);

    // 2) Top-level TaskGet plain text updates an existing item
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_tg1', name: 'TaskGet' },
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_tg1',
            content: 'Task #2: 修复缺陷\nStatus: completed\nDescription: done',
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '调研现状', status: 'completed' },
      { id: '2', content: '修复缺陷', status: 'completed' },
      { id: '3', content: '补充回归测试', status: 'pending' },
    ]);

    // 3) Nested subagent TaskList must NOT overwrite main agent plan
    const countBeforeSub = todoEvents().length;
    processor.processStreamEvent({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_sub_agent',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'toolu_sub_tl',
          name: 'TaskList',
        },
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_sub_tl',
            content: '#99 [pending] 子代理任务',
          },
        ],
      },
    });
    expect(todoEvents()).toHaveLength(countBeforeSub);

    // 4) Structured TaskList replaces list and filters deleted entries
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'toolu_tl2', name: 'TaskList' },
      },
    });
    processor.processMainToolResults({
      type: 'user',
      tool_use_result: {
        tasks: [
          { id: '1', subject: '调研现状', status: 'completed' },
          { id: '4', subject: '已删任务', status: 'deleted' },
        ],
      },
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_tl2',
            content: 'ok',
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '调研现状', status: 'completed' },
    ]);
  });

  test('summarizes TaskCreate/TaskUpdate/TaskGet inputs via subject and taskId', () => {
    const { processor, outputs } = makeProcessor();
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'toolu_sum1',
          name: 'TaskCreate',
        },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify({
            subject: '优化发布速度',
            description: '缩短等待时间',
          }),
        },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 0 },
    });
    const summaryEvent = outputs.find(
      (o) =>
        o.streamEvent?.toolUseId === 'toolu_sum1' &&
        o.streamEvent.toolInputSummary,
    );
    expect(summaryEvent?.streamEvent?.toolInputSummary).toBe(
      'subject: 优化发布速度',
    );

    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: {
          type: 'tool_use',
          id: 'toolu_sum2',
          name: 'TaskUpdate',
        },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify({
            taskId: '3',
            status: 'completed',
          }),
        },
      },
    });
    processor.processStreamEvent({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 1 },
    });
    const updateSummaryEvent = outputs.find(
      (o) =>
        o.streamEvent?.toolUseId === 'toolu_sum2' &&
        o.streamEvent.toolInputSummary,
    );
    expect(updateSummaryEvent?.streamEvent?.toolInputSummary).toBe('taskId: 3');
  });

  test('parallel TaskCreate in a resumed session never collides with real numeric IDs or TaskList', () => {
    const { processor, outputs } = makeProcessor();
    const todoEvents = () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) => o.streamEvent?.todos);

    // Parallel TaskCreate A & B + TaskList in the same turn (task #1 already exists on disk)
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'tl_par', name: 'TaskList' },
      },
    });
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'tl_par', name: 'TaskList', input: {} },
          {
            type: 'tool_use',
            id: 'tc_a',
            name: 'TaskCreate',
            input: { subject: 'Task A' },
          },
          {
            type: 'tool_use',
            id: 'tc_b',
            name: 'TaskCreate',
            input: { subject: 'Task B' },
          },
        ],
      },
    });

    // TaskList arrives first with existing #1; in-flight Task A & Task B must be preserved
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tl_par',
            content: '#1 [completed] Existing (owner: alice) (blocked by #0)',
          },
        ],
      },
    });
    expect(todoEvents().at(-1)?.map((t) => t.content)).toEqual([
      'Existing',
      'Task A',
      'Task B',
    ]);

    // CLI assigns real IDs #2 (unquoted numeric JSON) and #3
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tc_a',
            content: '{"id": 2, "subject": "Task A"}',
          },
          {
            type: 'tool_result',
            tool_use_id: 'tc_b',
            content: 'Task #3 created',
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: 'Existing', status: 'completed' },
      { id: '2', content: 'Task A', status: 'pending' },
      { id: '3', content: 'Task B', status: 'pending' },
    ]);
  });

  test('TaskList inside an active Skill still hydrates and subagent TodoWrite does not wipe main plan', () => {
    const { processor, outputs } = makeProcessor();
    const todoEvents = () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) => o.streamEvent?.todos);

    // Main agent activates a Skill
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'skill_1', name: 'Skill' },
      },
    });
    // Main agent invokes TaskList while Skill is active
    processor.processStreamEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'tl_skill', name: 'TaskList' },
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tl_skill',
            content: '#1 [in_progress] Inside Skill',
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: 'Inside Skill', status: 'in_progress' },
    ]);

    // Subagent TodoWrite must NOT wipe main agent's taskPlanItems
    processor.processAssistantMessage({
      type: 'assistant',
      parent_tool_use_id: 'toolu_sub_1',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'sub_todo',
            name: 'TodoWrite',
            input: {
              todos: [{ id: 's1', content: 'Subagent todo', status: 'pending' }],
            },
          },
        ],
      },
    });
    // Subsequent top-level TaskUpdate still sees main agent's task #1
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tu_after_sub',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'completed' },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: 'Inside Skill', status: 'completed' },
    ]);
  });

  test('chained failed TaskUpdate calls on the same task roll back to the pre-chain state', () => {
    const { processor, outputs } = makeProcessor();
    const todoEvents = () =>
      outputs
        .filter((o) => o.streamEvent?.eventType === 'todo_update')
        .map((o) => o.streamEvent?.todos);

    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tc_chain',
            name: 'TaskCreate',
            input: { subject: '链式任务' },
          },
        ],
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tc_chain', content: 'Task #1 created' },
        ],
      },
    });

    // Two chained updates on #1 in one turn: pending -> in_progress -> completed
    processor.processAssistantMessage({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tu_chain_1',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'in_progress' },
          },
          {
            type: 'tool_use',
            id: 'tu_chain_2',
            name: 'TaskUpdate',
            input: { taskId: '1', status: 'completed' },
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '链式任务', status: 'completed' },
    ]);

    // Both fail -> must restore original 'pending', NOT intermediate 'in_progress'
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_chain_1',
            content: 'Err 1',
            is_error: true,
          },
          {
            type: 'tool_result',
            tool_use_id: 'tu_chain_2',
            content: 'Err 2',
            is_error: true,
          },
        ],
      },
    });
    expect(todoEvents().at(-1)).toEqual([
      { id: '1', content: '链式任务', status: 'pending' },
    ]);
  });
});
