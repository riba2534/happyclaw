/**
 * StreamEventProcessor — encapsulates all streaming event processing logic
 * extracted from runQuery() in index.ts.
 *
 * Manages:
 * - Text/thinking buffering and flushing
 * - Tool use start/end tracking (top-level, nested, Skill, Agent/Task)
 * - Sub-agent message conversion to StreamEvents
 * - Cleanup of residual tool states
 */

import { randomUUID } from 'node:crypto';
import type { ContainerOutput, StreamEvent } from './types.js';
import {
  EARLY_INPUT_SCAN_MAX,
  extractEarlyToolInputSummary,
  extractSkillName,
  shorten,
  summarizeToolInput,
  summarizeToolResult,
} from './utils.js';
import { TaskPlan } from './task-plan.js';
import { extractToolResultFacts } from './tool-result-facts.js';
import {
  workflowRunFromOutputFile,
  workflowRunFromTaskProgress,
  workflowRunFromToolInput,
} from './workflow-run.js';
import type { WorkflowRunSnapshot } from './stream-event.types.js';
import { BackgroundTaskDrainTracker } from './background-task-drain.js';

// Bounds for the per-Task final-answer capture forwarded on task_notification.
const SUB_AGENT_RESULT_MAX_CHARS = 16_000;
const SUB_AGENT_RESULT_MAX_TASKS = 64;
// Tasks whose foreground/background state is remembered for their
// task_notification; past this the oldest is forgotten (and counts as
// background).
const TASK_BACKGROUND_STATE_MAX_TASKS = 256;

// SDK 任务终态（task_updated.patch.status 语义下"不会再有后续信号"的状态）。
// web/src/stores/chat.ts、src/web.ts、src/index.ts 各有等价映射——SDK 新增
// 终态时需同步检查；此处漏判的代价是 pendingSdkTasks 泄漏导致关流被永久推迟。
const SDK_TERMINAL_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'killed',
  'stopped',
  'aborted',
]);

// SDK task types that are sub-agents, as Claude Code 2.1.296 itself groups
// them; task_started reports the CLI's own task type. Shells (local_bash),
// monitors (monitor_mcp, monitor_ws), MCP tasks and any type not listed here
// are not sub-agents.
const SUB_AGENT_TASK_TYPES: ReadonlySet<string> = new Set([
  'local_agent',
  'remote_agent',
  'in_process_teammate',
  'local_workflow',
]);

/**
 * Agent SDK 0.3.323+ sends tool_progress while a turn waits on a long-running
 * hook, under a `hook-` id that starts and ends no tool: shown, it would
 * leave a tool running in the Web until the turn ends.
 */
export function isHookToolProgress(message: {
  tool_use_id?: unknown;
}): boolean {
  return (
    typeof message.tool_use_id === 'string' &&
    message.tool_use_id.startsWith('hook-')
  );
}

// Tool calls remembered by id so a result can be matched to its tool's name.
const MAX_TRACKED_TOOL_CALLS = 512;

/** Tools with specialized input_json_delta handling — generic accumulation is skipped for these. */
const SPECIAL_TOOLS = [
  'Skill',
  'Task',
  'Agent',
  'AskUserQuestion',
  'TodoWrite',
];

type EmitFn = (output: ContainerOutput) => void;
type LogFn = (message: string) => void;

type PendingSubAgentMessage = {
  message: any;
  agentId?: string;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * One top-level (main Agent) reasoning block, from content_block_start to the
 * assistant frame that carries it. Sub-Agent blocks are never tracked.
 */
type MainThinkingBlock = {
  messageId: string;
  index: number;
  /** redacted_thinking carries no text, only the signature. */
  redacted: boolean;
  startedAt: number;
  /** Some of this block's text already left through thinking_delta. */
  streamed: boolean;
  /** The assistant frame holding this block has been processed. */
  consumed: boolean;
  /** content_block_stop arrived (or the block was closed at a boundary). */
  stopped: boolean;
  durationMs: number;
  endEmitted: boolean;
};

/** A tool call seen on the stream, until its result comes back. */
type ToolCallRecord = {
  name: string;
  /** tool_use_start went out, so a later input summary can follow it. */
  announced: boolean;
  parentToolUseId: string | null;
  isNested: boolean;
  /** The input summary last sent for the call. */
  summary?: string;
  /** A TaskUpdate's input: its result does not repeat the new subject. */
  taskUpdate?: unknown;
};

/** SDK `tool_progress` heartbeats are forwarded at most once per interval. */
type ToolProgressThrottle = {
  lastEmitAt: number;
  pending?: StreamEvent;
  timer?: ReturnType<typeof setTimeout>;
};

export class StreamEventProcessor {
  private readonly emit: EmitFn;
  private readonly log: LogFn;
  private readonly backgroundDrain = new BackgroundTaskDrainTracker();
  private lastBackgroundLevelTaskIds = new Set<string>();
  private readonly currentRunIdBySdkTaskId = new Map<string, string | number>();
  private readonly retiredRunIdsBySdkTaskId = new Map<
    string,
    Set<string | number>
  >();
  private readonly terminalPatchIds = new Set<string>();

  // Text aggregation buffers — keyed by parentToolUseId (BUF_MAIN for top-level)
  private readonly BUF_MAIN = '__main__';
  private readonly streamBufs = new Map<
    string,
    { text: string; think: string }
  >();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private seenTextualResult = false;
  private readonly FLUSH_MS = 100;
  private readonly FLUSH_CHARS = 200;
  // thinking_tokens is intentionally reduced to a low-frequency semantic
  // heartbeat. Raw frames can arrive thousands of times in one reasoning-heavy
  // turn and previously froze the Web/card projections when broadcast 1:1.
  private lastThinkingTokenStatusAt: number | null = null;
  private readonly THINKING_TOKEN_STATUS_INTERVAL_MS = 2_000;

  // Full text accumulator — SDK's result.result only contains the last text block;
  // this accumulates all text_delta to produce the complete response.
  private fullTextAccumulator = '';

  // Top-level tool use tracking
  private activeTopLevelToolUseId: string | null = null;
  // Active Skill tool ID: tools called inside Skill may lack parent_tool_use_id
  private activeSkillToolUseId: string | null = null;

  // Accumulate Skill tool input_json_delta to extract skillName
  // Keyed by content block index (event.index) to match deltas correctly
  private readonly pendingSkillInput = new Map<
    number,
    {
      toolUseId: string;
      inputJson: string;
      resolved: boolean;
      parentToolUseId: string | null;
      isNested: boolean;
    }
  >();

  // Accumulate Task tool input_json_delta to extract description and team_name
  private readonly pendingTaskInput = new Map<
    number,
    {
      toolUseId: string;
      inputJson: string;
    }
  >();

  // Accumulate AskUserQuestion tool input_json_delta to extract questions/options
  private readonly pendingAskUserInput = new Map<
    number,
    {
      toolUseId: string;
      inputJson: string;
      resolved: boolean;
      parentToolUseId: string | null;
      isNested: boolean;
    }
  >();

  // Accumulate TodoWrite tool input_json_delta to extract todos
  private readonly pendingTodoInput = new Map<
    number,
    {
      toolUseId: string;
      inputJson: string;
      resolved: boolean;
      parentToolUseId: string | null;
      isNested: boolean;
    }
  >();
  // Accumulate generic tool input_json_delta to extract toolInputSummary
  private readonly pendingGenericInput = new Map<
    number,
    {
      toolUseId: string;
      inputJson: string;
      resolved: boolean;
      parentToolUseId: string | null;
      isNested: boolean;
      toolName: string;
      /** The input summary sent before the complete input arrived. */
      earlySummary?: string;
      /** The scanned prefix held no summary; stop looking for one early. */
      scanExhausted?: boolean;
    }
  >();

  // Tool calls by tool_use_id: the name a tool_result is read by, and the input
  // summary already sent for the call.
  private readonly toolCalls = new Map<string, ToolCallRecord>();

  // Confirmed teammate Tasks (detected via team_name)
  private readonly teammateTaskToolUseIds = new Set<string>();

  // Task tool_use_ids — tool_use_end is only emitted via tool_use_summary,
  // not prematurely when the next content block starts
  private readonly taskToolUseIds = new Set<string>();

  // Best available completion summary per Task/Agent tool_use_id.
  private readonly taskSummariesByToolUseId = new Map<string, string>();

  // Updates and notifications can omit the visibility flags on task_started.
  private readonly hiddenTaskIds = new Set<string>();

  // Bounded map of top-level Bash/Monitor tool_use_id → raw command text so detached
  // local_bash background tasks carry their command into task_start/task_updated.
  private readonly backgroundRequestedBashToolUseIds = new Set<string>();
  private readonly bashCommandsByToolUseId = new Map<string, string>();

  // Latest text answer of each sub-agent, keyed by its Task tool_use_id. The
  // last assistant API response that carried text is the sub-agent's final
  // answer once its task settles; it rides on task_notification so the host
  // can checkpoint finished sub-agent work for a replayed turn.
  private readonly subAgentFinalTextByTask = new Map<
    string,
    { messageId: string | undefined; text: string }
  >();

  // Track active nested tool per parent context (for synthetic tool_use_end)
  private readonly activeNestedToolByParent = new Map<
    string,
    { toolUseId: string; toolName: string }
  >();

  // tool_use_ids whose task runs in the background: a Task/Agent call with
  // run_in_background: true, or any call whose SDK task the CLI reports in
  // the background (Agent calls run there by default). The tool_use_summary
  // synthesis and the cleanup safety net take every other one for foreground.
  private readonly backgroundTaskToolUseIds = new Set<string>();

  // SDK internal task_id → API tool_use_id mapping.
  // Built from task_started/task_progress system messages so that
  // task_notification (which carries SDK task_id) can be translated
  // back to the tool_use_id used at creation time.
  private readonly sdkTaskIdToToolUseId = new Map<string, string>();
  private readonly toolUseIdToSdkTaskId = new Map<string, string>();
  // Visibility follows descendants independently of the top-level task drain.
  private readonly backgroundHierarchyToolUseIds = new Set<string>();
  private readonly nestedBackgroundToolUseIds = new Set<string>();
  private readonly activeBackgroundAgents = new Set<string>();

  // Live Workflow plan keyed by the public tool_use_id. The SDK only sends
  // cumulative task_progress samples while the Workflow is running; retaining
  // the plan here lets those samples update real Agent rows instead of leaving
  // the static preview stuck at "等待" until task_notification arrives.
  private readonly workflowRunsByToolUseId = new Map<
    string,
    WorkflowRunSnapshot
  >();

  // 尚未 settle 的 SDK 任务。local_bash 在 SDK 明确报告
  // is_backgrounded=true 后属于已成功启动的 detached process：它仍保持
  // stream 存活，但不再阻止当前输入 receipt 提交。其他 Agent/workflow
  // 后台任务仍必须等待最终汇总后才能确认输入。
  // task_started 时登记；settle 走两条互补路径（缺一不可，不是重复防御）：
  // - task_notification：后台任务 / stopTask 的权威 settle 信号，任意 status
  //  （completed/failed/stopped）都算 settle；
  // - task_updated(terminal)：前台同步任务完成时以 patch.status 终态到达
  //  （实验证实前台任务两者都发，但不能假设未来版本仍冗余）。
  // 同步任务在 turn 内必然 settle，所以 result 到达时集合里剩下的就是跨 turn
  // 存活的后台任务（异步 Agent / backgrounded Bash）——runner 据此决定 result
  // 后是否推迟关流，避免把它们连坐杀掉。
  // skip_transcript 的 housekeeping 任务不登记，防止内部自务任务卡住收尾。
  private readonly pendingSdkTasks = new Map<
    string,
    {
      description: string;
      taskType?: string;
      /**
       * A foreground local_bash moved to the background (task_updated
       * patch.is_backgrounded): it may outlive the turn and holds nothing.
       * Set only by detachBackgroundBash, which marks the drain the same way;
       * a level listing the task never sets it, because a Bash started with
       * run_in_background is a debt the main Agent must sum up.
       */
      detached: boolean;
      /** Launched by a sub-agent rather than the main Agent. */
      launchedBySubAgent: boolean;
    }
  >();

  // Whether each SDK task ran in the background, for task_notification's
  // isBackground: the Web announces only background completions. Kept apart
  // from pendingSdkTasks because a foreground sub-agent's terminal
  // task_updated settles it there before its task_notification arrives.
  // Written by task_started (foreground unless something says background),
  // task_updated and background_tasks_changed; read and dropped by
  // task_notification. A task never seen to start counts as background. A
  // task that never notifies (a nested sub-agent ending with its parent, a
  // watcher) stays until the oldest entries are dropped past
  // TASK_BACKGROUND_STATE_MAX_TASKS.
  private readonly taskRanInBackground = new Map<string, boolean>();

  // tool_use_ids issued inside a sub-agent (raw parent_tool_use_id != null).
  // A background task started by one of these tools reports its completion
  // to that sub-agent, never to the main Agent, so it must not create
  // main-Agent completion debt.
  private readonly subAgentToolUseIds = new Set<string>();

  // Sub-agent active tools per parent task ID
  private readonly activeSubAgentToolsByTask = new Map<string, Set<string>>();

  // Sub-agent messages can arrive before the corresponding task_start event.
  // SDK-identified children wait for task_started to determine visibility.
  private readonly pendingSubAgentMessages = new Map<
    string,
    PendingSubAgentMessage[]
  >();
  private readonly PENDING_SUBAGENT_TIMEOUT_MS = 30_000;

  // 主 Agent 的 thinking 块按块登记（content_block_start 起、assistant 帧消费止）。
  // 某些模型按 delta 下发 thinking，另一些只在完整 assistant 帧里给出整块：
  // 帧到达时按块判断该块是否已流出，已流出的不再补发，避免同一段思考被 emit
  // 两次；单个布尔在一条消息含多个 thinking 块（GPT 的多个 reasoning item）且
  // assistant 帧被批量延后时会误判第二块。记录按 message id 分组，只保留最近几条。
  private currentMainMessageId: string | null = null;
  private implicitMessageCounter = 0;
  private readonly openThinkingBlocks = new Map<number, MainThinkingBlock>();
  private readonly thinkingBlocksByMessage = new Map<
    string,
    MainThinkingBlock[]
  >();
  private readonly MAX_TRACKED_THINKING_MESSAGES = 8;

  // SDK tool_progress 心跳按 tool_use_id 节流：首帧立即发，其后每个 id 至少间隔
  // 1s，被节流的帧只留最新一帧并在间隔结束时补发。
  private readonly toolProgressThrottles = new Map<
    string,
    ToolProgressThrottle
  >();
  private readonly TOOL_PROGRESS_MIN_INTERVAL_MS = 1_000;

  constructor(
    emit: EmitFn,
    log: LogFn,
    /** Shared by the queries of one session; see TaskPlan. */
    private readonly taskPlan = new TaskPlan(),
  ) {
    // Every outgoing frame passes through here, so a finished tool drops its
    // throttled heartbeat whichever of the many code paths ended it.
    this.emit = (output) => {
      const streamEvent = output.streamEvent;
      // Cover every emission path, including throttled progress, synthetic
      // tool ends and complete assistant/user blocks from sub-agents.
      if (streamEvent) {
        const id = streamEvent.toolUseId || streamEvent.taskId;
        if (streamEvent.parentToolUseId) {
          const parent =
            this.sdkTaskIdToToolUseId.get(streamEvent.parentToolUseId) ??
            streamEvent.parentToolUseId;
          streamEvent.parentToolUseId = parent;
          if (this.backgroundHierarchyToolUseIds.has(parent)) {
            streamEvent.isBackground = true;
            if (id && id !== parent) this.markNestedBackground(id);
          }
        }
        if (id && this.backgroundHierarchyToolUseIds.has(id)) {
          streamEvent.isBackground = true;
          if (this.nestedBackgroundToolUseIds.has(id))
            streamEvent.isNested = true;
        }
      }
      if (
        streamEvent?.toolUseId &&
        (streamEvent.eventType === 'tool_use_end' ||
          streamEvent.eventType === 'tool_result')
      ) {
        this.dropToolProgressThrottle(streamEvent.toolUseId);
      }
      emit(output);
    };
    this.log = log;
  }

  private emitStreamEvent(streamEvent: StreamEvent): void {
    this.emit({ status: 'stream', result: null, streamEvent });
  }

  private normalizeTaskUsage(
    usage: any,
  ): StreamEvent['sdkTaskUsage'] | undefined {
    if (!usage || typeof usage !== 'object') return undefined;
    return {
      totalTokens: Number(usage.total_tokens || 0),
      toolUses: Number(usage.tool_uses || 0),
      durationMs: Number(usage.duration_ms || 0),
    };
  }

  private rawType(message: any): string {
    return message?.subtype
      ? `${message.type}/${message.subtype}`
      : String(message?.type || 'unknown');
  }

  private buildRawEvent(message: any): Record<string, unknown> {
    const raw: Record<string, unknown> = {};
    for (const key of [
      'type',
      'subtype',
      'uuid',
      'session_id',
      'parent_tool_use_id',
      'task_id',
      'tool_use_id',
      'status',
      'state',
      'summary',
      'description',
      'subagent_type',
      'last_tool_name',
      'key',
      'priority',
      'error',
      'message',
      'mcp_server_name',
      'elicitation_id',
    ]) {
      if (message?.[key] !== undefined) raw[key] = message[key];
    }
    if (typeof message?.content === 'string')
      raw.content = message.content.slice(0, 2000);
    if (typeof message?.suggestion === 'string')
      raw.suggestion = message.suggestion.slice(0, 1000);
    if (Array.isArray(message?.files)) raw.files = message.files.slice(0, 20);
    if (Array.isArray(message?.failed))
      raw.failed = message.failed.slice(0, 20);
    return raw;
  }

  private emitRawSdkEvent(
    message: any,
    title?: string,
    displayLevel: StreamEvent['displayLevel'] = 'debug',
  ): void {
    this.emitStreamEvent({
      eventType: 'raw_sdk_event',
      agentScope: 'system',
      rawType: this.rawType(message),
      title: title || this.rawType(message),
      summary:
        typeof message?.summary === 'string' ? message.summary : undefined,
      detail:
        typeof message?.message === 'string' ? message.message : undefined,
      displayLevel,
      messageUuid: message?.uuid,
      sessionId: message?.session_id,
      rawEvent: this.buildRawEvent(message),
    });
  }

  private markNestedBackground(id: string): void {
    this.backgroundHierarchyToolUseIds.add(id);
    this.nestedBackgroundToolUseIds.add(id);
  }

  private registerTaskToolUse(toolUseId: string, sdkTaskId?: string): void {
    this.taskToolUseIds.add(toolUseId);
    if (sdkTaskId) {
      this.sdkTaskIdToToolUseId.set(sdkTaskId, toolUseId);
      this.toolUseIdToSdkTaskId.set(toolUseId, sdkTaskId);
    }
  }

  private isStaleRun(taskId: string, runId?: string | number): boolean {
    if (runId === undefined) return false;
    const current = this.currentRunIdBySdkTaskId.get(taskId);
    return (
      this.retiredRunIdsBySdkTaskId.get(taskId)?.has(runId) === true ||
      (typeof runId === 'number' &&
        typeof current === 'number' &&
        runId < current)
    );
  }

  private startTaskRun(
    taskId: string,
    runId: string | number,
    toolUseId?: string,
  ): void {
    const current = this.currentRunIdBySdkTaskId.get(taskId);
    this.currentRunIdBySdkTaskId.set(taskId, runId);
    if (current === undefined || current === runId) return;
    const retired =
      this.retiredRunIdsBySdkTaskId.get(taskId) ?? new Set<string | number>();
    retired.add(current);
    this.retiredRunIdsBySdkTaskId.set(taskId, retired);
    const previous = this.sdkTaskIdToToolUseId.get(taskId);
    if (previous && toolUseId && previous !== toolUseId) {
      this.completeBackgroundTool(taskId, previous);
      this.taskToolUseIds.delete(previous);
      this.toolUseIdToSdkTaskId.delete(previous);
      this.sdkTaskIdToToolUseId.delete(taskId);
      // resolveTaskToolUseId will bind the new call. Keep old frames private.
    }
  }

  private completeBackgroundTool(sdkTaskId: string, publicId: string): void {
    if (!this.backgroundTaskToolUseIds.delete(publicId)) return;
    this.bashCommandsByToolUseId.delete(publicId);
    this.activeBackgroundAgents.delete(publicId);
    this.emitStreamEvent({
      eventType: 'task_updated',
      agentScope: 'task',
      taskId: publicId,
      toolUseId: publicId,
      sdkTaskId,
      isBackground: true,
      taskPatch: { status: 'completed' },
      displayLevel: 'detail',
    });
  }

  /** Never use the SDK's private identifier as the public correlation key. */
  private resolveTaskToolUseId(message: {
    task_id: string;
    tool_use_id?: string;
  }): string {
    const id =
      this.sdkTaskIdToToolUseId.get(message.task_id) ||
      message.tool_use_id ||
      `task-pub-${randomUUID()}`;
    this.registerTaskToolUse(id, message.task_id);
    return id;
  }

  private queuePendingSubAgentMessage(
    parentToolUseId: string,
    message: any,
  ): void {
    const timer = setTimeout(() => {
      const pending = this.pendingSubAgentMessages.get(parentToolUseId) || [];
      const remaining = pending.filter((item) => item.message !== message);
      if (remaining.length > 0) {
        this.pendingSubAgentMessages.set(parentToolUseId, remaining);
      } else {
        this.pendingSubAgentMessages.delete(parentToolUseId);
      }
      this.log(
        `[WARN] Sub-agent message timed out: parent=${parentToolUseId.slice(0, 12)} type=${message.type}`,
      );
    }, this.PENDING_SUBAGENT_TIMEOUT_MS);
    const list = this.pendingSubAgentMessages.get(parentToolUseId) || [];
    const agentId =
      typeof message.agent_id === 'string' && message.agent_id
        ? message.agent_id
        : undefined;
    list.push({ message, timer, agentId });
    this.pendingSubAgentMessages.set(parentToolUseId, list);
    this.log(
      `[sub-agent] queued early message parent=${parentToolUseId.slice(0, 12)} type=${message.type}`,
    );
  }

  private replayPendingSubAgentMessages(
    toolUseId: string,
    legacyOnly = false,
  ): void {
    if (!this.pendingSubAgentMessages.size) return;
    const sdkId = this.toolUseIdToSdkTaskId.get(toolUseId);
    // A resumed agent can refer to a previous parent call and carry the
    // current task's only usable correlation in agent_id.
    for (const [key, pending] of this.pendingSubAgentMessages) {
      const remaining: PendingSubAgentMessage[] = [];
      for (const item of pending) {
        if (
          (legacyOnly && item.agentId) ||
          (key !== toolUseId &&
            (!sdkId || (key !== sdkId && item.agentId !== sdkId)))
        ) {
          remaining.push(item);
          continue;
        }
        clearTimeout(item.timer);
        this.processSubAgentMessage({
          ...item.message,
          parent_tool_use_id: toolUseId,
        });
      }
      if (remaining.length) this.pendingSubAgentMessages.set(key, remaining);
      else this.pendingSubAgentMessages.delete(key);
    }
  }

  /** Get or create a buffer for a given key. */
  private getBuf(key: string): { text: string; think: string } {
    let b = this.streamBufs.get(key);
    if (!b) {
      b = { text: '', think: '' };
      this.streamBufs.set(key, b);
    }
    return b;
  }

  /** Flush all pending text/thinking buffers. */
  private flushBuffers(): void {
    for (const [key, buf] of this.streamBufs) {
      const pid = key === this.BUF_MAIN ? undefined : key;
      if (buf.text) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'text_delta',
            agentScope: pid ? 'subagent' : 'main',
            text: buf.text,
            parentToolUseId: pid,
          },
        });
        buf.text = '';
      }
      if (buf.think) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'thinking_delta',
            agentScope: pid ? 'subagent' : 'main',
            text: buf.think,
            parentToolUseId: pid,
          },
        });
        buf.think = '';
      }
    }
    this.flushTimer = null;
  }

  /** Schedule a flush, either immediately (if buffer is large enough) or after FLUSH_MS. */
  private scheduleFlush(): void {
    let maxLen = 0;
    for (const buf of this.streamBufs.values()) {
      maxLen = Math.max(maxLen, buf.text.length, buf.think.length);
    }
    if (maxLen >= this.FLUSH_CHARS) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      this.flushBuffers();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushBuffers(), this.FLUSH_MS);
    }
  }

  /**
   * Flush buffered text/thinking right now. Called at every message and block
   * boundary so what the previous block buffered always precedes the events of
   * the next one (thinking_start, tool_use_start, task_start, ...).
   */
  private flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushBuffers();
  }

  /** Start tracking a top-level reasoning block and announce it. */
  private openMainThinkingBlock(
    index: number,
    redacted: boolean,
  ): MainThinkingBlock {
    if (this.currentMainMessageId === null) {
      this.currentMainMessageId = `implicit-${++this.implicitMessageCounter}`;
    }
    const messageId = this.currentMainMessageId;
    const block: MainThinkingBlock = {
      messageId,
      index,
      redacted,
      startedAt: Date.now(),
      streamed: false,
      consumed: false,
      stopped: false,
      durationMs: 0,
      endEmitted: false,
    };
    this.openThinkingBlocks.set(index, block);
    let blocks = this.thinkingBlocksByMessage.get(messageId);
    if (!blocks) {
      blocks = [];
      this.thinkingBlocksByMessage.set(messageId, blocks);
      while (
        this.thinkingBlocksByMessage.size > this.MAX_TRACKED_THINKING_MESSAGES
      ) {
        const oldest = this.thinkingBlocksByMessage.keys().next().value;
        if (oldest === undefined) break;
        this.thinkingBlocksByMessage.delete(oldest);
      }
    }
    blocks.push(block);
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: { eventType: 'thinking_start', agentScope: 'main' },
    });
    return block;
  }

  /** The delta path carried (part of) this block's text. */
  private markMainThinkingStreamed(index: number): void {
    const block =
      this.openThinkingBlocks.get(index) ??
      this.openMainThinkingBlock(index, false);
    block.streamed = true;
  }

  private emitThinkingEnd(block: MainThinkingBlock): void {
    if (block.endEmitted) return;
    block.endEmitted = true;
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: {
        eventType: 'thinking_end',
        agentScope: 'main',
        thinkingDurationMs: block.durationMs,
      },
    });
  }

  /**
   * content_block_stop of a top-level reasoning block. A block whose text has
   * not left yet may still get it from its assistant frame (models that return
   * the whole block at once), so its end waits for that frame to keep
   * thinking_start → thinking_delta → thinking_end in order.
   */
  private stopMainThinkingBlock(index: number): void {
    const block = this.openThinkingBlocks.get(index);
    if (!block) return;
    this.openThinkingBlocks.delete(index);
    block.stopped = true;
    block.durationMs = Math.max(0, Date.now() - block.startedAt);
    if (block.redacted || block.streamed || block.consumed) {
      this.emitThinkingEnd(block);
    }
  }

  /** Announce the end of every block that is still waiting for one. */
  private flushPendingThinkingEnds(): void {
    for (const blocks of this.thinkingBlocksByMessage.values()) {
      for (const block of blocks) {
        if (block.stopped && !block.endEmitted) this.emitThinkingEnd(block);
      }
    }
  }

  /** A message boundary or the end of the query closes whatever is open. */
  private closeMainThinkingBlocks(): void {
    const now = Date.now();
    for (const block of this.openThinkingBlocks.values()) {
      block.stopped = true;
      block.durationMs = Math.max(0, now - block.startedAt);
    }
    this.openThinkingBlocks.clear();
    this.flushPendingThinkingEnds();
  }

  private forgetMainThinkingBlocks(): void {
    this.openThinkingBlocks.clear();
    this.thinkingBlocksByMessage.clear();
    this.currentMainMessageId = null;
  }

  /**
   * The tracked block an assistant frame's next reasoning block corresponds
   * to. Blocks are consumed in order within their message; a frame without an
   * id falls back to the oldest unconsumed block.
   */
  private nextThinkingBlockForFrame(
    frameMessageId: string | undefined,
  ): MainThinkingBlock | undefined {
    if (frameMessageId) {
      return this.thinkingBlocksByMessage
        .get(frameMessageId)
        ?.find((block) => !block.consumed);
    }
    for (const blocks of this.thinkingBlocksByMessage.values()) {
      const block = blocks.find((candidate) => !candidate.consumed);
      if (block) return block;
    }
    return undefined;
  }

  /**
   * Forward an SDK tool_progress heartbeat, at most once per interval for each
   * tool. A throttled frame is kept (only the latest) and sent when the
   * interval ends.
   */
  private emitToolProgress(event: StreamEvent): void {
    const toolUseId = event.toolUseId;
    if (!toolUseId) {
      this.emitStreamEvent(event);
      return;
    }
    const now = Date.now();
    const throttle = this.toolProgressThrottles.get(toolUseId);
    if (
      !throttle ||
      now - throttle.lastEmitAt >= this.TOOL_PROGRESS_MIN_INTERVAL_MS
    ) {
      if (throttle?.timer) clearTimeout(throttle.timer);
      this.toolProgressThrottles.set(toolUseId, { lastEmitAt: now });
      this.emitStreamEvent(event);
      return;
    }
    throttle.pending = event;
    if (!throttle.timer) {
      throttle.timer = setTimeout(
        () => {
          throttle.timer = undefined;
          const pending = throttle.pending;
          throttle.pending = undefined;
          if (!pending) return;
          throttle.lastEmitAt = Date.now();
          this.emitStreamEvent(pending);
        },
        this.TOOL_PROGRESS_MIN_INTERVAL_MS - (now - throttle.lastEmitAt),
      );
    }
  }

  private dropToolProgressThrottle(toolUseId: string): void {
    const throttle = this.toolProgressThrottles.get(toolUseId);
    if (!throttle) return;
    if (throttle.timer) clearTimeout(throttle.timer);
    this.toolProgressThrottles.delete(toolUseId);
  }

  private dropAllToolProgressThrottles(): void {
    for (const throttle of this.toolProgressThrottles.values()) {
      if (throttle.timer) clearTimeout(throttle.timer);
    }
    this.toolProgressThrottles.clear();
  }

  /** Clean up tools associated with a Task. */
  private cleanupTaskTools(taskId: string): void {
    const nested = this.activeNestedToolByParent.get(taskId);
    if (nested) {
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_use_end',
          toolUseId: nested.toolUseId,
          parentToolUseId: taskId,
        },
      });
      this.activeNestedToolByParent.delete(taskId);
    }
    const subTools = this.activeSubAgentToolsByTask.get(taskId);
    if (subTools) {
      for (const toolId of subTools) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: toolId,
            parentToolUseId: taskId,
          },
        });
      }
      this.activeSubAgentToolsByTask.delete(taskId);
    }
  }

  /**
   * Process a stream_event message from the SDK.
   * Returns true if the message was handled (caller should continue to next message).
   */
  processStreamEvent(message: {
    type: string;
    parent_tool_use_id?: string | null;
    uuid?: string;
    session_id?: string;
    event: any;
  }): boolean {
    const parentToolUseId =
      message.parent_tool_use_id === undefined
        ? null
        : message.parent_tool_use_id;
    const isNested = parentToolUseId !== null;

    const event = message.event;
    // A message_stop is the semantic commit boundary for the host-side answer
    // reducer. Flush any short (< FLUSH_CHARS) delta first; otherwise the stop
    // would close the message and the timer would later misclassify its text as
    // a new implicit AssistantMessage.
    if (event.type === 'message_stop') {
      this.flushNow();
      if (!isNested) this.closeMainThinkingBlocks();
    }
    // Block boundaries flush too: the previous block's short tail must reach
    // the host before this block's own events (thinking_start, tool_use_start,
    // task_start, ...), not up to FLUSH_MS after them.
    if (
      event.type === 'content_block_start' ||
      event.type === 'content_block_stop'
    ) {
      this.flushNow();
      if (event.type === 'content_block_start' && !isNested) {
        this.flushPendingThinkingEnds();
      }
    }
    if (event.type === 'message_start' && !isNested) {
      this.flushNow();
      // A message the previous one never closed is over once a new one starts.
      this.closeMainThinkingBlocks();
      const id = event.message?.id;
      this.currentMainMessageId =
        typeof id === 'string' && id
          ? id
          : `implicit-${++this.implicitMessageCounter}`;
    }
    if (event.type === 'message_start' || event.type === 'message_stop') {
      this.emitStreamEvent({
        eventType: 'raw_sdk_event',
        agentScope: isNested ? 'subagent' : 'main',
        rawType: `stream_event/${event.type}`,
        title:
          event.type === 'message_start'
            ? 'Assistant message started'
            : 'Assistant message completed',
        messageUuid: message.uuid || event.message?.id,
        sessionId: message.session_id,
        parentToolUseId,
        displayLevel: 'debug',
      });
    }
    // Diagnostic log: print non-delta nested events
    if (isNested && event.type !== 'content_block_delta') {
      const evtType =
        event.type === 'content_block_start'
          ? `block_start/${event.content_block?.type}${event.content_block?.name ? `:${event.content_block.name}` : ''}`
          : event.type;
      this.log(
        `[stream-nested] parent=${parentToolUseId} evt=${evtType} tasks=[${[...this.taskToolUseIds].map((id) => id.slice(0, 12)).join(',')}]`,
      );
    }

    if (event.type === 'content_block_start') {
      const _b = event.content_block;
      this.log(
        `[stream] parent=${parentToolUseId ?? 'null'} block=${_b?.type}${_b?.name ? ` name=${_b.name}` : ''}${_b?.id ? ` id=${_b.id.slice(0, 12)}` : ''}`,
      );
      const block = event.content_block;

      if (block?.type === 'tool_use') {
        if (isNested && block.id) this.subAgentToolUseIds.add(block.id);
        this.handleToolUseStart(block, parentToolUseId, isNested, event.index);
      } else if (block?.type === 'text') {
        this.handleTextBlockStart(parentToolUseId, isNested);
      } else if (
        !isNested &&
        (block?.type === 'thinking' || block?.type === 'redacted_thinking')
      ) {
        this.openMainThinkingBlock(
          typeof event.index === 'number' ? event.index : -1,
          block.type === 'redacted_thinking',
        );
      }
    } else if (event.type === 'content_block_delta') {
      this.handleContentBlockDelta(event, parentToolUseId);
    } else if (event.type === 'content_block_stop' && !isNested) {
      this.stopMainThinkingBlock(
        typeof event.index === 'number' ? event.index : -1,
      );
    }

    return true;
  }

  /** Remember a tool call for its result; the oldest ones go past the bound. */
  private rememberToolCall(toolUseId: string, call: ToolCallRecord): void {
    this.toolCalls.delete(toolUseId);
    this.toolCalls.set(toolUseId, call);
    while (this.toolCalls.size > MAX_TRACKED_TOOL_CALLS) {
      const oldest = this.toolCalls.keys().next().value;
      if (oldest === undefined) break;
      this.toolCalls.delete(oldest);
    }
  }

  /**
   * Send a tool call's input summary as it settles (or is corrected). A
   * sub-agent's tool has no entry in `toolCalls`, so the call says where it
   * belongs.
   */
  private emitToolInputSummary(
    toolUseId: string,
    summary: string,
    call: {
      toolName: string;
      parentToolUseId: string | null;
      isNested: boolean;
    },
  ): void {
    const tracked = this.toolCalls.get(toolUseId);
    if (tracked) tracked.summary = summary;
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: {
        eventType: 'tool_progress',
        toolName: call.toolName,
        toolUseId,
        parentToolUseId: call.parentToolUseId,
        isNested: call.isNested,
        toolInputSummary: summary,
      },
    });
  }

  /** Classify before publishing any input-derived summaries or descriptions. */
  private classifyToolInput(id: string, name: string, input: unknown): void {
    if (name === 'Monitor' || name === 'Workflow') {
      this.backgroundHierarchyToolUseIds.add(id);
      return;
    }
    if (
      (input as { run_in_background?: boolean } | undefined)
        ?.run_in_background !== true
    )
      return;
    if (name === 'Bash') {
      const requested = this.backgroundRequestedBashToolUseIds;
      requested.delete(id);
      requested.add(id);
      if (requested.size > 64)
        requested.delete(requested.values().next().value!);
    } else if (name === 'Task' || name === 'Agent' || name.startsWith('mcp_')) {
      this.backgroundTaskToolUseIds.add(id);
    } else return;
    this.backgroundHierarchyToolUseIds.add(id);
  }

  /** Handle tool_use content_block_start. */
  private handleToolUseStart(
    block: { type: string; name: string; id?: string; input?: unknown },
    parentToolUseId: string | null,
    isNested: boolean,
    blockIndex?: number,
  ): void {
    // Determine if this is inside a Skill: SDK may not set parent_tool_use_id
    const isInsideSkill =
      !isNested && this.activeSkillToolUseId && block.name !== 'Skill';
    const effectiveIsNested = isNested || !!isInsideSkill;
    const effectiveParentToolUseId = isInsideSkill
      ? this.activeSkillToolUseId
      : parentToolUseId;

    if (
      !effectiveIsNested &&
      this.activeTopLevelToolUseId &&
      this.activeTopLevelToolUseId !== block.id
    ) {
      // Task tool_use_end only via tool_use_summary (not premature)
      if (!this.taskToolUseIds.has(this.activeTopLevelToolUseId)) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: this.activeTopLevelToolUseId,
          },
        });
      }
      if (this.activeTopLevelToolUseId === this.activeSkillToolUseId) {
        this.activeSkillToolUseId = null;
      }
    }
    if (!effectiveIsNested) this.activeTopLevelToolUseId = block.id || null;

    // Track nested tools: end previous active tool under same parent
    if (effectiveIsNested && effectiveParentToolUseId) {
      const prevNested = this.activeNestedToolByParent.get(
        effectiveParentToolUseId,
      );
      if (prevNested && prevNested.toolUseId !== block.id) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: prevNested.toolUseId,
            parentToolUseId: effectiveParentToolUseId,
          },
        });
      }
      this.activeNestedToolByParent.set(effectiveParentToolUseId, {
        toolUseId: block.id || '',
        toolName: block.name,
      });
    }

    if (block.id) this.classifyToolInput(block.id, block.name, block.input);
    const inputSummary = summarizeToolInput(block.input);
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: {
        eventType: 'tool_use_start',
        toolName: block.name,
        toolUseId: block.id,
        parentToolUseId: effectiveParentToolUseId,
        isNested: effectiveIsNested,
        skillName: extractSkillName(block.name, block.input),
        toolInputSummary: inputSummary,
      },
    });
    // A sub-agent's tool never has its result read here (that is for the main
    // agent's messages), so remembering it would only crowd the table. A tool
    // the main agent runs inside a Skill is its own and is remembered.
    if (block.id && !isNested) {
      this.rememberToolCall(block.id, {
        name: block.name,
        announced: true,
        parentToolUseId: effectiveParentToolUseId,
        isNested: effectiveIsNested,
        summary: inputSummary,
      });
    }

    // Track Skill tool_use block
    if (block.name === 'Skill' && block.id) {
      this.activeSkillToolUseId = block.id;
      if (typeof blockIndex === 'number') {
        this.pendingSkillInput.set(blockIndex, {
          toolUseId: block.id,
          inputJson: '',
          resolved: false,
          parentToolUseId,
          isNested,
        });
      }
    }

    // Track AskUserQuestion tool. A sub-agent's question is refused, never
    // put to the user (runnerCanUseTool), so its input is not streamed as
    // questions a Web or Feishu card would show.
    if (block.name === 'AskUserQuestion' && block.id && !isNested) {
      if (typeof blockIndex === 'number') {
        this.pendingAskUserInput.set(blockIndex, {
          toolUseId: block.id,
          inputJson: '',
          resolved: false,
          parentToolUseId,
          isNested,
        });
      }
    }

    // Track TodoWrite tool
    if (block.name === 'TodoWrite' && block.id) {
      if (typeof blockIndex === 'number') {
        this.pendingTodoInput.set(blockIndex, {
          toolUseId: block.id,
          inputJson: '',
          resolved: false,
          parentToolUseId,
          isNested,
        });
      }
    }

    // Track generic tools for input_json_delta → toolInputSummary
    if (
      block.name &&
      !SPECIAL_TOOLS.includes(block.name) &&
      typeof blockIndex === 'number'
    ) {
      this.pendingGenericInput.set(blockIndex, {
        toolUseId: block.id || '',
        inputJson: '',
        resolved: false,
        parentToolUseId: effectiveParentToolUseId,
        isNested: effectiveIsNested,
        toolName: block.name,
      });
    }

    // Track Task / Agent tool (both spawn sub-agents whose messages need forwarding)
    if ((block.name === 'Task' || block.name === 'Agent') && block.id) {
      if (
        parentToolUseId &&
        this.backgroundHierarchyToolUseIds.has(parentToolUseId)
      )
        this.markNestedBackground(block.id);
      this.registerTaskToolUse(block.id);
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'task_start',
          agentScope: 'task',
          toolUseId: block.id,
          toolName: block.name,
          displayLevel: 'primary',
        },
      });
      // Only legacy children may replay before the SDK classifies this task.
      if (!this.backgroundHierarchyToolUseIds.has(block.id))
        this.replayPendingSubAgentMessages(block.id, true);
      if (typeof blockIndex === 'number') {
        this.pendingTaskInput.set(blockIndex, {
          toolUseId: block.id,
          inputJson: '',
        });
      }
    }
  }

  /** Handle text content_block_start. */
  private handleTextBlockStart(
    parentToolUseId: string | null,
    isNested: boolean,
  ): void {
    // New text block means top-level tool has finished executing (main agent only)
    if (!isNested && this.activeTopLevelToolUseId) {
      if (!this.taskToolUseIds.has(this.activeTopLevelToolUseId)) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: this.activeTopLevelToolUseId,
          },
        });
      }
      this.activeTopLevelToolUseId = null;
      this.activeSkillToolUseId = null;
    }
    // Nested text block: end active nested tool under that parent
    if (isNested && parentToolUseId) {
      const prevNested = this.activeNestedToolByParent.get(parentToolUseId);
      if (prevNested) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: prevNested.toolUseId,
            parentToolUseId,
          },
        });
        this.activeNestedToolByParent.delete(parentToolUseId);
      }
    }
  }

  /** Handle content_block_delta events (text, thinking, input_json). */
  private handleContentBlockDelta(
    event: any,
    parentToolUseId: string | null,
  ): void {
    const delta = event.delta;
    if (delta?.type === 'text_delta' && delta.text) {
      const bufKey = parentToolUseId || this.BUF_MAIN;
      this.getBuf(bufKey).text += delta.text;
      if (bufKey === this.BUF_MAIN) {
        this.fullTextAccumulator += delta.text;
        // 主 agent 有新输出 ⇒ "上一个 textual result 之后无未定稿文本"不再成立。
        // 否则单 query 多 turn（follow-up / 后台任务唤醒的汇总 turn）被中断时，
        // cleanup() 会把新 turn 的缓冲尾巴当上一 turn 的残渣丢弃。
        this.seenTextualResult = false;
      }
      this.scheduleFlush();
    } else if (delta?.type === 'thinking_delta' && delta.thinking) {
      const bufKey = parentToolUseId || this.BUF_MAIN;
      if (!parentToolUseId) {
        this.markMainThinkingStreamed(
          typeof event.index === 'number' ? event.index : -1,
        );
        this.seenTextualResult = false;
      }
      this.getBuf(bufKey).think += delta.thinking;
      this.scheduleFlush();
    } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
      const blockIndex = event.index;
      if (typeof blockIndex === 'number') {
        this.handleInputJsonDelta(blockIndex, delta.partial_json);
      }
    }
  }

  /** Handle input_json_delta for Skill and Task tools. */
  private handleInputJsonDelta(blockIndex: number, partialJson: string): void {
    // Accumulate Skill input JSON
    const pending = this.pendingSkillInput.get(blockIndex);
    if (pending && !pending.resolved) {
      pending.inputJson += partialJson;
      const skillMatch = pending.inputJson.match(/"skill"\s*:\s*"([^"]+)"/);
      if (skillMatch) {
        pending.resolved = true;
        this.pendingSkillInput.delete(blockIndex);
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_progress',
            toolName: 'Skill',
            toolUseId: pending.toolUseId,
            parentToolUseId: pending.parentToolUseId,
            isNested: pending.isNested,
            skillName: skillMatch[1],
          },
        });
      }
    }

    // Accumulate AskUserQuestion input JSON
    const pendingAsk = this.pendingAskUserInput.get(blockIndex);
    if (pendingAsk && !pendingAsk.resolved) {
      pendingAsk.inputJson += partialJson;
      // Try to parse once we see "questions" field
      if (pendingAsk.inputJson.includes('"question')) {
        try {
          const parsed = JSON.parse(pendingAsk.inputJson);
          if (parsed.question || parsed.questions) {
            pendingAsk.resolved = true;
            this.pendingAskUserInput.delete(blockIndex);
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'tool_progress',
                toolName: 'AskUserQuestion',
                toolUseId: pendingAsk.toolUseId,
                parentToolUseId: pendingAsk.parentToolUseId,
                isNested: pendingAsk.isNested,
                toolInput: parsed,
              },
            });
          }
        } catch {
          // JSON not complete yet, continue accumulating
        }
      }
    }

    // Accumulate TodoWrite input JSON
    const pendingTodo = this.pendingTodoInput.get(blockIndex);
    if (pendingTodo && !pendingTodo.resolved) {
      pendingTodo.inputJson += partialJson;
      if (pendingTodo.inputJson.includes('"todos"')) {
        try {
          const parsed = JSON.parse(pendingTodo.inputJson);
          if (Array.isArray(parsed.todos)) {
            pendingTodo.resolved = true;
            this.pendingTodoInput.delete(blockIndex);
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'todo_update',
                todos: parsed.todos,
              },
            });
          }
        } catch {
          // JSON not complete yet, continue accumulating
        }
      }
    }

    // Accumulate Task input JSON
    const pendingTask = this.pendingTaskInput.get(blockIndex);
    if (pendingTask) {
      pendingTask.inputJson += partialJson;
      // A trailing run_in_background flag governs the entire description.
      if (!pendingTask.inputJson.trimEnd().endsWith('}')) return;
      let input;
      try {
        input = JSON.parse(pendingTask.inputJson);
      } catch {
        return;
      }
      this.pendingTaskInput.delete(blockIndex);
      this.classifyToolInput(pendingTask.toolUseId, 'Task', input);
      const isTeammate = Boolean(input?.team_name);
      if (isTeammate) this.teammateTaskToolUseIds.add(pendingTask.toolUseId);
      if (typeof input?.description === 'string') {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'task_start',
            agentScope: 'task',
            toolUseId: pendingTask.toolUseId,
            taskId: pendingTask.toolUseId,
            toolName: 'Task',
            taskDescription: input.description.slice(0, 200),
            ...(isTeammate ? { isTeammate: true } : {}),
            displayLevel: 'primary',
          },
        });
      }
    }

    // Accumulate generic tool input JSON for toolInputSummary.
    // The summary goes out as soon as the first summary key (file_path,
    // command, url, ...) has streamed in whole, rather than after the complete
    // input: a large Write names its file long before its content ends.
    // The complete JSON is parsed only when the accumulated string looks done
    // (ends with '}') to avoid O(n^2) repeated parse failures, and holding is
    // capped at 10KB; a larger input is summarized from the complete assistant
    // message instead (see settleToolCalls).
    const GENERIC_INPUT_MAX = 10_240;
    const pendingGeneric = this.pendingGenericInput.get(blockIndex);
    if (pendingGeneric && !pendingGeneric.resolved) {
      if (pendingGeneric.inputJson.length >= GENERIC_INPUT_MAX) {
        pendingGeneric.resolved = true;
        this.pendingGenericInput.delete(blockIndex);
        return;
      }
      pendingGeneric.inputJson += partialJson;
      if (
        pendingGeneric.toolName !== 'Bash' &&
        !pendingGeneric.earlySummary &&
        !pendingGeneric.scanExhausted
      ) {
        const early = extractEarlyToolInputSummary(pendingGeneric.inputJson);
        if (early) {
          pendingGeneric.earlySummary = early;
          this.emitToolInputSummary(
            pendingGeneric.toolUseId,
            early,
            pendingGeneric,
          );
        } else if (pendingGeneric.inputJson.length >= EARLY_INPUT_SCAN_MAX) {
          pendingGeneric.scanExhausted = true;
        }
      }
      if (!pendingGeneric.inputJson.trimEnd().endsWith('}')) return;
      let input;
      try {
        input = JSON.parse(pendingGeneric.inputJson);
      } catch {
        return;
      }
      this.classifyToolInput(
        pendingGeneric.toolUseId,
        pendingGeneric.toolName,
        input,
      );
      const summary = summarizeToolInput(input);
      if (summary) {
        pendingGeneric.resolved = true;
        this.pendingGenericInput.delete(blockIndex);
        // A key that streamed after the early summary may outrank it.
        if (summary !== pendingGeneric.earlySummary) {
          this.emitToolInputSummary(
            pendingGeneric.toolUseId,
            summary,
            pendingGeneric,
          );
        }
      }
    }
  }

  /**
   * Process a tool_progress message: the SDK's elapsed-time heartbeat of a
   * running tool. It arrives several times a second, so it is throttled per
   * tool (see emitToolProgress); the one-shot tool_progress events built from
   * streamed tool input are not. A hook's heartbeat is dropped
   * (isHookToolProgress).
   */
  processToolProgress(message: any): void {
    if (isHookToolProgress(message)) return;
    const parentToolUseId =
      message.parent_tool_use_id === undefined
        ? null
        : message.parent_tool_use_id;
    this.emitToolProgress({
      eventType: 'tool_progress',
      toolName: message.tool_name,
      toolUseId: message.tool_use_id,
      parentToolUseId,
      isNested: parentToolUseId !== null,
      elapsedSeconds: message.elapsed_time_seconds,
    });
  }

  /**
   * Process a tool_use_summary message.
   */
  processToolUseSummary(message: any): void {
    const ids = Array.isArray(message.preceding_tool_use_ids)
      ? message.preceding_tool_use_ids.filter(
          (id: unknown): id is string => typeof id === 'string',
        )
      : [];
    this.log(
      `[tool_use_summary] ids=[${ids.map((id: string) => id.slice(0, 12)).join(',')}] taskToolUseIds=[${[...this.taskToolUseIds].map((id) => id.slice(0, 12)).join(',')}] bgTasks=[${[...this.backgroundTaskToolUseIds].map((id) => id.slice(0, 12)).join(',')}]`,
    );
    const summary = typeof message.summary === 'string' ? message.summary : '';
    for (const id of ids) {
      if (summary) this.taskSummariesByToolUseId.set(id, summary);
      // Foreground Task completion: synthesize task_notification
      if (
        this.taskToolUseIds.has(id) &&
        !this.backgroundHierarchyToolUseIds.has(id) &&
        !this.backgroundTaskToolUseIds.has(id)
      ) {
        this.log(
          `Synthesizing task_notification for foreground Task ${id.slice(0, 12)}`,
        );
        this.cleanupTaskTools(id);
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'task_notification',
            agentScope: 'task',
            taskId: id,
            toolUseId: id,
            taskStatus: 'completed',
            taskSummary: summary,
            summary,
            taskResult: this.subAgentFinalTextByTask.get(id)?.text,
            isSynthetic: true,
            displayLevel: 'primary',
          },
        });
        this.subAgentFinalTextByTask.delete(id);
      }
      // A launch summary ends the tool call, but its agent may keep streaming.
      if (!this.backgroundHierarchyToolUseIds.has(id)) {
        this.taskToolUseIds.delete(id);
        this.backgroundTaskToolUseIds.delete(id);
      }
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: { eventType: 'tool_use_end', toolUseId: id },
      });
      if (this.activeTopLevelToolUseId === id) {
        this.activeTopLevelToolUseId = null;
      }
    }
  }

  /**
   * Process system messages (status, hook_started, hook_progress, hook_response).
   * Returns true if the message was handled.
   */
  processSystemMessage(message: any): boolean {
    if (message.subtype === 'init') {
      return false;
    }
    if (message.subtype === 'status') {
      // SDKStatus 是字符串字面量（'compacting' | 'requesting' | null），不是带 .type 的对象。
      // 旧代码读 message.status?.type 恒为 undefined，导致前端永远收不到"压缩中"状态。
      // 注：compact_result / compact_error 确实存在于 SDKStatusMessage（仅在 status=null 的压缩
      // 完成/失败消息上携带）；此处移除 detail 仅因当前前端 status 分支只消费 statusText，
      // 不渲染 detail——若日后要向用户暴露压缩成败，可在 compact_error 存在时另发一条事件。
      const statusText = message.status || null;
      this.emitStreamEvent({
        eventType: 'status',
        agentScope: 'system',
        statusText,
        displayLevel: 'primary',
      });
      return true;
    }
    if (message.subtype === 'hook_started') {
      this.emitStreamEvent({
        eventType: 'hook_started',
        agentScope: 'system',
        hookName: message.hook_name,
        hookEvent: message.hook_event,
        displayLevel: 'detail',
      });
      return true;
    }
    if (message.subtype === 'hook_progress') {
      this.emitStreamEvent({
        eventType: 'hook_progress',
        agentScope: 'system',
        hookName: message.hook_name,
        hookEvent: message.hook_event,
        detail: message.output || message.stdout || message.stderr,
        displayLevel: 'detail',
      });
      return true;
    }
    if (message.subtype === 'hook_response') {
      this.emitStreamEvent({
        eventType: 'hook_response',
        agentScope: 'system',
        hookName: message.hook_name,
        hookEvent: message.hook_event,
        hookOutcome: message.outcome,
        detail: message.output || message.stdout || message.stderr,
        displayLevel: 'detail',
      });
      return true;
    }
    // API retry — emit status so user sees retry progress and activity stays alive
    if (message.subtype === 'api_retry') {
      const attempt = message.attempt ?? '?';
      const max = message.max_retries ?? '?';
      const delayMs = message.retry_delay_ms ?? 0;
      const delaySec = Math.round(delayMs / 1000);
      this.emitStreamEvent({
        eventType: 'status',
        agentScope: 'system',
        statusText: `API 重试中 (${attempt}/${max})，${delaySec}s 后重试`,
        displayLevel: 'primary',
      });
      return true;
    }
    if (
      message.task_id &&
      message.run_id !== undefined &&
      ['task_started', 'task_progress', 'task_updated'].includes(
        message.subtype,
      )
    ) {
      if (this.isStaleRun(message.task_id, message.run_id)) return true;
      if (message.subtype === 'task_started')
        this.startTaskRun(message.task_id, message.run_id, message.tool_use_id);
    }
    // task_started / task_progress — preserve the structured SDK task state.
    if (message.subtype === 'task_started') {
      this.terminalPatchIds.delete(message.task_id);
      const effectiveToolUseId = this.resolveTaskToolUseId(message);
      const desc = message.description || message.prompt || '';
      if (message.task_id && !message.skip_transcript) {
        const subAgentOwned = this.isSubAgentOwnedTask(message);
        this.backgroundDrain.taskStarted(message.task_id, !subAgentOwned);
        // A task started in the background (run_in_background, or Claude
        // Code 2.1.328's level entry before task_started) is a debt the main
        // Agent must sum up, a Bash included: only a foreground task moved to
        // the background later (task_updated) is detached.
        this.pendingSdkTasks.set(message.task_id, {
          description: desc,
          taskType:
            typeof message.task_type === 'string'
              ? message.task_type
              : undefined,
          detached: false,
          launchedBySubAgent:
            subAgentOwned || typeof message.parent_task_id === 'string',
        });
        this.log(
          `[pending-tasks] +${message.task_id.slice(0, 12)} (${shorten(desc, 60)}) → ${this.pendingSdkTasks.size} pending`,
        );
        this.recordStartedTaskBackground(message);
      }
      const bashCommand = this.bashCommandsByToolUseId.get(effectiveToolUseId);
      const outputFile =
        typeof message.output_file === 'string' && message.output_file.trim()
          ? message.output_file.trim()
          : undefined;
      const isMonitorTask =
        message.task_type === 'monitor' ||
        (typeof message.task_type === 'string' &&
          message.task_type.startsWith('monitor_'));
      const parentId =
        this.sdkTaskIdToToolUseId.get(message.parent_task_id) ||
        message.parent_task_id;
      const privateParent =
        this.backgroundHierarchyToolUseIds.has(parentId) ||
        this.backgroundHierarchyToolUseIds.has(message.parent_tool_use_id) ||
        this.nestedBackgroundToolUseIds.has(effectiveToolUseId);
      const subAgentOwned =
        this.isSubAgentOwnedTask(message) ||
        typeof message.parent_task_id === 'string' ||
        privateParent;
      if (
        privateParent ||
        (this.activeBackgroundAgents.size > 0 &&
          (message.owned_by_subagent === true || message.spawn_depth >= 2))
      ) {
        this.markNestedBackground(effectiveToolUseId);
      }
      const isAmbientOrSkipped =
        message.skip_transcript === true || message.ambient === true;
      if (message.task_id && (subAgentOwned || isAmbientOrSkipped)) {
        this.hiddenTaskIds.add(message.task_id);
        if (this.hiddenTaskIds.size > TASK_BACKGROUND_STATE_MAX_TASKS)
          this.hiddenTaskIds.delete(this.hiddenTaskIds.values().next().value!);
      }
      const isBgTask =
        !subAgentOwned &&
        !isAmbientOrSkipped &&
        (this.taskRanInBackground.get(message.task_id) === true ||
          this.backgroundTaskToolUseIds.has(effectiveToolUseId) ||
          message.task_type === 'local_workflow' ||
          isMonitorTask);
      if (isBgTask) {
        this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
        this.backgroundTaskToolUseIds.add(effectiveToolUseId);
      }
      if (
        this.backgroundHierarchyToolUseIds.has(effectiveToolUseId) &&
        SUB_AGENT_TASK_TYPES.has(message.task_type)
      ) {
        this.activeBackgroundAgents.add(effectiveToolUseId);
      }
      const sdkTaskId =
        typeof message.task_id === 'string' && message.task_id
          ? message.task_id
          : undefined;
      this.emitStreamEvent({
        eventType: 'task_start',
        agentScope: 'task',
        taskId: effectiveToolUseId,
        ...(sdkTaskId ? { sdkTaskId } : {}),
        toolUseId: effectiveToolUseId,
        taskDescription: desc,
        summary: message.summary,
        detail: message.prompt,
        taskType: message.task_type,
        workflowName: message.workflow_name,
        subagentType: message.subagent_type,
        ...(outputFile ? { outputFile } : {}),
        isBackground: isBgTask,
        ...(isBgTask && bashCommand
          ? { toolInput: { command: bashCommand } }
          : {}),
        displayLevel: message.skip_transcript ? 'detail' : 'primary',
      });
      this.replayPendingSubAgentMessages(effectiveToolUseId);
      return true;
    }
    if (message.subtype === 'task_progress') {
      const effectiveToolUseId = this.resolveTaskToolUseId(message);
      if (message.summary)
        this.taskSummariesByToolUseId.set(effectiveToolUseId, message.summary);
      const liveWorkflow = this.workflowRunsByToolUseId.get(effectiveToolUseId);
      const workflowRun = liveWorkflow
        ? workflowRunFromTaskProgress(liveWorkflow, {
            label: message.last_tool_name,
            summary: message.summary,
            usage: message.usage,
          })
        : undefined;
      if (workflowRun) {
        this.workflowRunsByToolUseId.set(effectiveToolUseId, workflowRun);
      }
      const sdkTaskId =
        typeof message.task_id === 'string' && message.task_id
          ? message.task_id
          : undefined;
      this.emitStreamEvent({
        eventType: 'task_progress',
        agentScope: 'task',
        taskId: effectiveToolUseId,
        ...(sdkTaskId ? { sdkTaskId } : {}),
        toolUseId: effectiveToolUseId,
        taskDescription: message.description,
        summary: message.summary,
        taskSummary: message.summary,
        subagentType: message.subagent_type,
        lastToolName: message.last_tool_name,
        sdkTaskUsage: this.normalizeTaskUsage(message.usage),
        workflowRun,
        displayLevel: 'primary',
      });
      return true;
    }
    if (message.subtype === 'task_updated') {
      const effectiveToolUseId = this.resolveTaskToolUseId(message);
      const patchStatus = message.patch?.status;
      const pending = this.pendingSdkTasks.get(message.task_id);
      if (message.task_id && message.patch?.is_backgrounded === true) {
        this.recordTaskBackground(message.task_id, true);
      }
      if (pending && message.patch?.is_backgrounded === true) {
        if (pending.taskType === 'local_bash') {
          this.detachBackgroundBash(message.task_id, pending);
        } else {
          this.backgroundDrain.markBackground(message.task_id);
        }
      }
      if (patchStatus && SDK_TERMINAL_TASK_STATUSES.has(patchStatus)) {
        this.backgroundDrain.taskTerminal(message.task_id);
        this.settlePendingSdkTask(
          message.task_id,
          `task_updated:${patchStatus}`,
        );
      }
      const sdkTaskId =
        typeof message.task_id === 'string' && message.task_id
          ? message.task_id
          : undefined;
      const hidden =
        pending?.launchedBySubAgent === true ||
        this.isSubAgentOwnedTask(message) ||
        typeof message.parent_task_id === 'string' ||
        this.hiddenTaskIds.has(message.task_id) ||
        message.skip_transcript === true ||
        message.ambient === true;
      const becameBackground =
        message.patch?.is_backgrounded === true && !hidden;
      if (becameBackground) {
        this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
        if (SUB_AGENT_TASK_TYPES.has(pending?.taskType ?? message.task_type))
          this.activeBackgroundAgents.add(effectiveToolUseId);
      }
      if (patchStatus && SDK_TERMINAL_TASK_STATUSES.has(patchStatus)) {
        this.activeBackgroundAgents.delete(effectiveToolUseId);
        this.backgroundTaskToolUseIds.delete(effectiveToolUseId);
        this.terminalPatchIds.add(message.task_id);
      }
      const bashCommand = this.bashCommandsByToolUseId.get(effectiveToolUseId);
      this.emitStreamEvent({
        eventType: 'task_updated',
        agentScope: 'task',
        taskId: effectiveToolUseId,
        ...(sdkTaskId ? { sdkTaskId } : {}),
        toolUseId: effectiveToolUseId,
        ...(becameBackground && pending?.taskType
          ? { taskType: pending.taskType }
          : {}),
        ...(becameBackground && pending?.description
          ? { taskDescription: pending.description }
          : {}),
        ...(message.patch?.is_backgrounded === true
          ? { isBackground: becameBackground }
          : {}),
        ...(becameBackground && bashCommand
          ? { toolInput: { command: bashCommand } }
          : {}),
        taskPatch: message.patch,
        summary: message.patch?.error || message.patch?.description,
        displayLevel: 'detail',
      });
      if (becameBackground)
        this.replayPendingSubAgentMessages(effectiveToolUseId);
      return true;
    }
    if (message.subtype === 'task_notification') {
      this.processTaskNotification(message);
      return true;
    }
    if (message.subtype === 'background_tasks_changed') {
      type LevelTask = {
        task_id: string;
        task_type?: string;
        description?: string;
        parent_task_id?: string;
        owned_by_subagent?: boolean;
        ambient?: boolean;
        skip_transcript?: boolean;
        spawn_depth?: number;
        tool_use_id?: string;
      };
      const tasks: LevelTask[] = Array.isArray(message.tasks)
        ? (message.tasks as unknown[]).filter(
            (task): task is LevelTask =>
              typeof task === 'object' &&
              task !== null &&
              typeof (task as LevelTask).task_id === 'string',
          )
        : [];
      const nextIds = new Set(tasks.map((task) => task.task_id));
      for (const previousId of this.lastBackgroundLevelTaskIds) {
        if (!nextIds.has(previousId)) {
          this.pendingSdkTasks.delete(previousId);
          const publicId = this.sdkTaskIdToToolUseId.get(previousId);
          if (publicId) this.completeBackgroundTool(previousId, publicId);
        }
      }
      this.lastBackgroundLevelTaskIds = nextIds;
      for (const task of tasks) {
        const existing = this.pendingSdkTasks.get(task.task_id);
        const publicId = this.terminalPatchIds.has(task.task_id)
          ? undefined
          : this.sdkTaskIdToToolUseId.get(task.task_id);
        const launchedBySubAgent =
          typeof task.parent_task_id === 'string' ||
          this.isSubAgentOwnedTask(task);
        // recordTaskBackground also updates the tool ID set, so detect the
        // transition first. A level received before task_started has no ID yet.
        const promote =
          publicId &&
          !this.backgroundTaskToolUseIds.has(publicId) &&
          !existing?.launchedBySubAgent &&
          !launchedBySubAgent &&
          !this.hiddenTaskIds.has(task.task_id) &&
          !task.ambient &&
          !task.skip_transcript;
        if (!this.terminalPatchIds.has(task.task_id))
          this.recordTaskBackground(task.task_id, true);
        if (publicId && promote) {
          this.backgroundHierarchyToolUseIds.add(publicId);
          const taskType = existing?.taskType || task.task_type;
          if (taskType && SUB_AGENT_TASK_TYPES.has(taskType))
            this.activeBackgroundAgents.add(publicId);
          const command = this.bashCommandsByToolUseId.get(publicId);
          this.emitStreamEvent({
            eventType: 'task_updated',
            agentScope: 'task',
            taskId: publicId,
            toolUseId: publicId,
            sdkTaskId: task.task_id,
            taskType,
            taskDescription: existing?.description || task.description,
            isBackground: true,
            taskPatch: { is_backgrounded: true },
            ...(command ? { toolInput: { command } } : {}),
            displayLevel: 'detail',
          });
          this.replayPendingSubAgentMessages(publicId);
        }
        if (!existing) {
          this.pendingSdkTasks.set(task.task_id, {
            description: task.description || '',
            taskType: task.task_type,
            detached: false,
            launchedBySubAgent,
          });
        } else {
          existing.taskType ??= task.task_type;
          existing.launchedBySubAgent ||= launchedBySubAgent;
        }
      }
      this.backgroundDrain.replaceBackgroundTasks([...nextIds]);
      this.emitRawSdkEvent(message, this.rawType(message), 'debug');
      return true;
    }
    if (message.subtype === 'permission_denied') {
      this.emitStreamEvent({
        eventType: 'permission_denied',
        agentScope: message.agent_id ? 'subagent' : 'system',
        toolName: message.tool_name,
        toolUseId: message.tool_use_id,
        title: `Permission denied: ${message.tool_name}`,
        summary: message.decision_reason || message.message,
        detail: message.message,
        permissionDenied: {
          toolName: message.tool_name,
          toolUseId: message.tool_use_id,
          agentId: message.agent_id,
          reasonType: message.decision_reason_type,
          reason: message.decision_reason,
          message: message.message,
        },
        displayLevel: 'primary',
      });
      return true;
    }
    if (message.subtype === 'memory_recall') {
      const count = Array.isArray(message.memories)
        ? message.memories.length
        : 0;
      this.emitStreamEvent({
        eventType: 'memory_recall',
        agentScope: 'system',
        title: 'Memory recall',
        summary: `${message.mode || 'memory'} recalled ${count} item(s)`,
        detail: Array.isArray(message.memories)
          ? message.memories
              .map(
                (m: any) => `${m.scope || 'memory'}: ${m.path || '<memory>'}`,
              )
              .slice(0, 10)
              .join('\n')
          : undefined,
        rawEvent: this.buildRawEvent(message),
        displayLevel: 'detail',
      });
      return true;
    }
    if (message.subtype === 'compact_boundary') {
      const meta = message.compact_metadata || {};
      this.emitStreamEvent({
        eventType: 'compact_boundary',
        agentScope: 'system',
        title: 'Context compacted',
        summary: `${meta.trigger || 'compact'}: ${meta.pre_tokens || 0} → ${meta.post_tokens ?? '?'} tokens`,
        detail: meta.duration_ms ? `${meta.duration_ms}ms` : undefined,
        rawEvent: this.buildRawEvent(message),
        displayLevel: 'detail',
      });
      return true;
    }
    if (message.subtype === 'notification') {
      this.emitStreamEvent({
        eventType: 'notification',
        agentScope: 'system',
        title: message.key,
        summary: message.text,
        detail: message.priority,
        displayLevel:
          message.priority === 'high' || message.priority === 'immediate'
            ? 'primary'
            : 'detail',
      });
      return true;
    }
    // Claude Code 2.1.283+ forwards turn warnings and notices it used to drop
    // (hook feedback, MCP sign-in notices, ...). prevent_continuation marks a
    // turn that a hook stopped.
    if (message.subtype === 'informational') {
      const content =
        typeof message.content === 'string' ? message.content : '';
      const stopsTurn = message.prevent_continuation === true;
      this.emitStreamEvent({
        eventType: 'notification',
        agentScope: 'system',
        title: stopsTurn ? 'Claude Code stopped the turn' : 'Claude Code',
        summary: content.slice(0, 500),
        detail: content,
        displayLevel:
          stopsTurn || message.level === 'warning' ? 'primary' : 'detail',
        messageUuid: message.uuid,
        sessionId: message.session_id,
      });
      return true;
    }
    if (message.subtype === 'local_command_output') {
      this.emitStreamEvent({
        eventType: 'notification',
        agentScope: 'system',
        title: 'Local command',
        summary:
          typeof message.content === 'string'
            ? message.content.slice(0, 500)
            : undefined,
        detail: message.content,
        displayLevel: 'detail',
      });
      return true;
    }
    if (message.subtype === 'files_persisted') {
      const files = Array.isArray(message.files) ? message.files.length : 0;
      const failed = Array.isArray(message.failed) ? message.failed.length : 0;
      this.emitStreamEvent({
        eventType: 'notification',
        agentScope: 'system',
        title: 'Files persisted',
        summary: `${files} file(s), ${failed} failed`,
        rawEvent: this.buildRawEvent(message),
        displayLevel: failed > 0 ? 'primary' : 'detail',
      });
      return true;
    }
    if (
      message.subtype === 'session_state_changed' ||
      message.subtype === 'elicitation_complete' ||
      message.subtype === 'mirror_error' ||
      message.subtype === 'plugin_install'
    ) {
      this.emitRawSdkEvent(
        message,
        this.rawType(message),
        message.subtype === 'mirror_error' ? 'primary' : 'debug',
      );
      return true;
    }
    // `thinking_tokens` is a high-frequency approximate counter. Preserve its
    // liveness semantics without broadcasting the raw counter or chain of
    // thought: at most one synthesized heartbeat per 2 seconds.
    if (message.subtype === 'thinking_tokens') {
      const now = Date.now();
      if (
        this.lastThinkingTokenStatusAt === null ||
        now - this.lastThinkingTokenStatusAt >=
          this.THINKING_TOKEN_STATUS_INTERVAL_MS
      ) {
        this.lastThinkingTokenStatusAt = now;
        this.emitStreamEvent({
          eventType: 'status',
          agentScope: 'system',
          statusText: '正在深入分析…',
          summary: '模型正在进行推理',
          isSynthetic: true,
          displayLevel: 'primary',
          messageUuid: message.uuid,
          sessionId: message.session_id,
        });
      }
      return true;
    }
    this.emitRawSdkEvent(message);
    return true;
  }

  /**
   * Convenience: emit a status StreamEvent.
   */
  emitStatus(statusText: string): void {
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: { eventType: 'status', statusText },
    });
  }

  /**
   * Process SDK messages that are not stream_event/tool/system/assistant/user/result.
   * Returns true if the message was handled.
   */
  processMiscMessage(message: any): boolean {
    if (message.type === 'prompt_suggestion') {
      this.emitStreamEvent({
        eventType: 'prompt_suggestion',
        agentScope: 'system',
        title: 'Prompt suggestion',
        summary: message.suggestion,
        detail: message.suggestion,
        displayLevel: 'detail',
        messageUuid: message.uuid,
        sessionId: message.session_id,
      });
      return true;
    }
    if (message.type === 'auth_status') {
      this.emitStreamEvent({
        eventType: 'notification',
        agentScope: 'system',
        title: message.isAuthenticating ? 'Authenticating' : 'Authentication',
        summary: Array.isArray(message.output)
          ? message.output.join('\n').slice(0, 500)
          : message.error,
        detail: message.error,
        displayLevel: message.error ? 'primary' : 'detail',
        messageUuid: message.uuid,
        sessionId: message.session_id,
      });
      return true;
    }
    if (message.type === 'rate_limit_event') return false;
    if (message.type === 'system') return false;
    if (
      message.type === 'assistant' ||
      message.type === 'user' ||
      message.type === 'result'
    )
      return false;
    if (message.type) {
      this.emitRawSdkEvent(message);
      return true;
    }
    return false;
  }

  /**
   * Remember the newest text answer of a sub-agent. SDK splits one API
   * response into one assistant frame per content block, all sharing
   * message.id, so blocks of the same response are joined and a newer
   * response with text replaces the older one.
   */
  private recordSubAgentText(taskToolUseId: string, message: any): void {
    const content = message.message?.content;
    if (!Array.isArray(content)) return;
    const text = content
      .filter(
        (block: any) =>
          block?.type === 'text' && typeof block.text === 'string',
      )
      .map((block: any) => block.text as string)
      .join('\n')
      .trim();
    if (!text) return;
    const messageId =
      typeof message.message?.id === 'string' ? message.message.id : undefined;
    const previous = this.subAgentFinalTextByTask.get(taskToolUseId);
    const joined =
      previous && messageId !== undefined && previous.messageId === messageId
        ? `${previous.text}\n${text}`
        : text;
    // Re-insert so Map order tracks recency for the size bound below.
    this.subAgentFinalTextByTask.delete(taskToolUseId);
    this.subAgentFinalTextByTask.set(taskToolUseId, {
      messageId,
      text:
        joined.length > SUB_AGENT_RESULT_MAX_CHARS
          ? `${joined.slice(0, SUB_AGENT_RESULT_MAX_CHARS)}…`
          : joined,
    });
    while (this.subAgentFinalTextByTask.size > SUB_AGENT_RESULT_MAX_TASKS) {
      const oldest = this.subAgentFinalTextByTask.keys().next().value;
      if (oldest === undefined) break;
      this.subAgentFinalTextByTask.delete(oldest);
    }
  }

  /**
   * Process sub-agent messages (assistant/user with parent_tool_use_id that matches a Task).
   * Returns true if the message was handled as a sub-agent message.
   */
  processSubAgentMessage(message: any): boolean {
    const rawParentId = message.parent_tool_use_id ?? null;
    const mappedAgentTaskId =
      typeof message.agent_id === 'string' && message.agent_id
        ? this.sdkTaskIdToToolUseId.get(message.agent_id)
        : undefined;
    const msgParentToolUseId =
      (rawParentId && this.taskToolUseIds.has(rawParentId)
        ? rawParentId
        : null) ??
      mappedAgentTaskId ??
      this.sdkTaskIdToToolUseId.get(rawParentId) ??
      rawParentId ??
      message.agent_id;
    if (msgParentToolUseId && message.type === 'assistant') {
      const content = message.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_use' && typeof block.id === 'string') {
            this.subAgentToolUseIds.add(block.id);
          }
        }
      }
    }
    const awaitingClassification =
      message.agent_id &&
      !mappedAgentTaskId &&
      !this.toolUseIdToSdkTaskId.has(msgParentToolUseId) &&
      !this.backgroundHierarchyToolUseIds.has(msgParentToolUseId);
    if (
      !msgParentToolUseId ||
      !this.taskToolUseIds.has(msgParentToolUseId) ||
      awaitingClassification
    ) {
      if (
        msgParentToolUseId &&
        (message.type === 'assistant' || message.type === 'user')
      ) {
        this.queuePendingSubAgentMessage(msgParentToolUseId, message);
        return true;
      }
      return false;
    }

    if (message.type === 'assistant') {
      this.recordSubAgentText(msgParentToolUseId, message);
      // Logged only: subagentType names the agent type (e.g. Explore), and
      // the Web and Feishu cards keep the last one they were sent.
      const subModel =
        typeof message.message?.model === 'string' &&
        message.message.model.trim()
          ? message.message.model.trim()
          : undefined;
      const subContent = message.message?.content as
        | Array<{
            type: string;
            text?: string;
            thinking?: string;
            name?: string;
            id?: string;
            input?: Record<string, unknown>;
          }>
        | undefined;
      if (Array.isArray(subContent)) {
        // End previous sub-agent active tools
        const prevTools =
          this.activeSubAgentToolsByTask.get(msgParentToolUseId);
        if (prevTools && prevTools.size > 0) {
          for (const toolId of prevTools) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'tool_use_end',
                toolUseId: toolId,
                parentToolUseId: msgParentToolUseId,
              },
            });
          }
          prevTools.clear();
        }
        for (const block of subContent) {
          if (block.type === 'thinking' && block.thinking) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'thinking_delta',
                agentScope: 'subagent',
                text: block.thinking,
                parentToolUseId: msgParentToolUseId,
                subagentType: message.subagent_type,
                taskDescription: message.task_description,
              },
            });
          }
          if (block.type === 'text' && block.text) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'text_delta',
                agentScope: 'subagent',
                text: block.text,
                parentToolUseId: msgParentToolUseId,
                subagentType: message.subagent_type,
                taskDescription: message.task_description,
              },
            });
          }
          if (block.type === 'tool_use' && block.id) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'tool_use_start',
                toolName: block.name || 'unknown',
                toolUseId: block.id,
                parentToolUseId: msgParentToolUseId,
                isNested: true,
                agentScope: 'subagent',
                subagentType: message.subagent_type,
                taskDescription: message.task_description,
                toolInputSummary: summarizeToolInput(block.input),
              },
            });
            if (!this.activeSubAgentToolsByTask.has(msgParentToolUseId)) {
              this.activeSubAgentToolsByTask.set(msgParentToolUseId, new Set());
            }
            this.activeSubAgentToolsByTask
              .get(msgParentToolUseId)!
              .add(block.id);
          }
        }
        this.log(
          `[sub-agent] parent=${msgParentToolUseId.slice(0, 12)}${subModel ? ` model=${subModel}` : ''} blocks=${subContent.length} types=[${subContent.map((b) => b.type).join(',')}]`,
        );
      }
    }

    if (message.type === 'user') {
      const rawContent = message.message?.content;
      if (typeof rawContent === 'string' && rawContent) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'text_delta',
            agentScope: 'subagent',
            text: rawContent,
            parentToolUseId: msgParentToolUseId,
            subagentType: message.subagent_type,
            taskDescription: message.task_description,
          },
        });
      } else if (Array.isArray(rawContent)) {
        const activeSub =
          this.activeSubAgentToolsByTask.get(msgParentToolUseId);
        for (const block of rawContent as Array<{
          type: string;
          text?: string;
          thinking?: string;
          tool_use_id?: string;
        }>) {
          if (block.type === 'text' && block.text) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'text_delta',
                agentScope: 'subagent',
                text: block.text,
                parentToolUseId: msgParentToolUseId,
                subagentType: message.subagent_type,
                taskDescription: message.task_description,
              },
            });
          }
          if (block.type === 'thinking' && block.thinking) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'thinking_delta',
                agentScope: 'subagent',
                text: block.thinking,
                parentToolUseId: msgParentToolUseId,
                subagentType: message.subagent_type,
                taskDescription: message.task_description,
              },
            });
          }
          if (block.type === 'tool_result' && block.tool_use_id) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'tool_use_end',
                toolUseId: block.tool_use_id,
                parentToolUseId: msgParentToolUseId,
              },
            });
            const rb = block as { content?: unknown; is_error?: boolean };
            const resultText = summarizeToolResult(rb.content);
            if (resultText) {
              // ToolResultBlockParam.is_error marks a failed tool call — prefix
              // so the trace distinguishes failures from normal output.
              const shown = rb.is_error ? `⚠️ ${resultText}` : resultText;
              this.emit({
                status: 'stream',
                result: null,
                streamEvent: {
                  eventType: 'tool_result',
                  toolUseId: block.tool_use_id,
                  toolResult: shown,
                  detail: shown,
                  parentToolUseId: msgParentToolUseId,
                },
              });
            }
            activeSub?.delete(block.tool_use_id);
          }
        }
      }
    }

    return true;
  }

  /**
   * Surface tool results for the MAIN agent (parent_tool_use_id == null).
   * The sub-agent path emits its own tool_result events; the main path's
   * tool_use_end is inferred from the partial stream and the result block was
   * previously dropped entirely, so we extract it here (truncated + sanitized)
   * and emit a `tool_result` event so the trace shows what a tool returned.
   *
   * The event also says how the call ended, apart from its text: `toolIsError`
   * (the SDK's own `is_error`, so a failure with no output still reads as one;
   * the SDK leaves it out on success, which is sent as false rather than left
   * to the "⚠️" prefix a reader falls back on, since a successful output may
   * itself begin with that emoji) and `toolResultFacts` (numbers from the SDK's
   * structured `tool_use_result`).
   */
  processMainToolResults(message: any): void {
    if (message.type !== 'user') return;
    if ((message.parent_tool_use_id ?? null) !== null) return;
    const content = message.message?.content;
    if (!Array.isArray(content)) return;
    const results = (content as Array<{ type?: string }>).filter(
      (block) => block.type === 'tool_result',
    );
    // `tool_use_result` belongs to the message's one result; with several in
    // a message there is no telling whose it is.
    const structured =
      results.length === 1 ? message.tool_use_result : undefined;
    for (const block of results as Array<{
      tool_use_id?: string;
      content?: unknown;
      is_error?: boolean;
    }>) {
      if (!block.tool_use_id) continue;
      const isError = block.is_error === true;
      const call = this.toolCalls.get(block.tool_use_id);
      const toolName = call?.name;
      // Launch notices can contain the same private ID and path as the task
      // metadata. Keep them out of the ordinary tool_result text as well.
      const launched =
        !isError &&
        (toolName === 'Bash' || toolName === 'Monitor') &&
        this.emitBackgroundLaunchFromResult(
          block.tool_use_id,
          block.content,
          structured,
          toolName,
        );
      const backgroundResult =
        launched ||
        structured?.isAsync === true ||
        typeof structured?.backgroundTaskId === 'string' ||
        toolName === 'Monitor' ||
        this.backgroundRequestedBashToolUseIds.has(block.tool_use_id) ||
        this.backgroundTaskToolUseIds.has(block.tool_use_id) ||
        this.backgroundHierarchyToolUseIds.has(block.tool_use_id);
      if (backgroundResult) {
        this.backgroundHierarchyToolUseIds.add(block.tool_use_id);
        if (
          toolName === 'Agent' ||
          toolName === 'Task' ||
          structured?.isAsync === true
        )
          this.activeBackgroundAgents.add(block.tool_use_id);
      }
      const resultText = launched
        ? toolName === 'Monitor'
          ? 'Monitor started'
          : 'Command running in background'
        : backgroundResult
          ? undefined
          : summarizeToolResult(block.content);
      const facts = extractToolResultFacts(toolName, structured, {
        isError,
        content: block.content,
      });
      // A failure is reported even when the tool printed nothing.
      if (backgroundResult || resultText || isError || facts) {
        // is_error marks a failed tool call — prefix so failures stand out.
        const shown = resultText && isError ? `⚠️ ${resultText}` : resultText;
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_result',
            toolUseId: block.tool_use_id,
            ...(shown ? { toolResult: shown, detail: shown } : {}),
            toolIsError: isError,
            ...(facts ? { toolResultFacts: facts } : {}),
          },
        });
      }
      const todos = isError
        ? null
        : this.taskPlan.applyResult(call?.name, call?.taskUpdate, structured);
      if (todos) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: { eventType: 'todo_update', todos },
        });
      }
      this.toolCalls.delete(block.tool_use_id);
      this.endTopLevelToolOnResult(block.tool_use_id);
    }
  }

  /**
   * A returned top-level tool is finished. Waiting for the next assistant
   * message to infer its end left "正在运行命令" (and a spinning card) on
   * screen for 5-6s per tool while the model was already planning its next
   * step. Task tools end via their task lifecycle, and the active Skill keeps
   * nesting the tools it runs, so both keep the inferred end.
   */
  private endTopLevelToolOnResult(toolUseId: string): void {
    if (
      toolUseId !== this.activeTopLevelToolUseId ||
      this.taskToolUseIds.has(toolUseId) ||
      toolUseId === this.activeSkillToolUseId
    ) {
      return;
    }
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: { eventType: 'tool_use_end', toolUseId },
    });
    this.activeTopLevelToolUseId = null;
  }

  /** Check if a tool_use was already resolved by the streaming accumulator. */
  private isPendingResolved(
    pendingMap: Map<number, { toolUseId: string; resolved: boolean }>,
    toolUseId: string,
  ): boolean {
    for (const pending of pendingMap.values()) {
      if (pending.toolUseId === toolUseId && pending.resolved) return true;
    }
    return false;
  }

  /**
   * The complete tool calls of a main-agent assistant message: remember the
   * names of those never seen starting (a result is read by its tool's name),
   * and settle the input summary of those that were. A summary can still be
   * missing here (the input was too large to hold while streaming) or outranked
   * by a key that streamed after the one sent early; the complete input has
   * the final say.
   */
  private settleToolCalls(
    content: Array<{
      type?: string;
      name?: string;
      id?: string;
      input?: unknown;
    }>,
  ): void {
    for (const block of content) {
      if (block?.type !== 'tool_use' || !block.id || !block.name) continue;
      this.classifyToolInput(block.id, block.name, block.input);
      const taskUpdate = block.name === 'TaskUpdate' ? block.input : undefined;
      if (
        (block.name === 'Bash' || block.name === 'Monitor') &&
        block.input &&
        typeof block.input === 'object' &&
        typeof (block.input as Record<string, unknown>).command === 'string'
      ) {
        const cmd = ((block.input as Record<string, unknown>).command as string)
          .trim()
          .slice(0, 4000);
        if (cmd) {
          this.bashCommandsByToolUseId.delete(block.id);
          this.bashCommandsByToolUseId.set(block.id, cmd);
          while (this.bashCommandsByToolUseId.size > 64) {
            const oldest = this.bashCommandsByToolUseId.keys().next().value;
            if (oldest === undefined) break;
            this.bashCommandsByToolUseId.delete(oldest);
          }
        }
      }
      const call = this.toolCalls.get(block.id);
      if (!call) {
        this.rememberToolCall(block.id, {
          name: block.name,
          announced: false,
          parentToolUseId: null,
          isNested: false,
          taskUpdate,
        });
        continue;
      }
      call.taskUpdate = taskUpdate;
      if (!call.announced || SPECIAL_TOOLS.includes(block.name)) continue;
      const summary = summarizeToolInput(block.input);
      if (summary && summary !== call.summary) {
        this.emitToolInputSummary(block.id, summary, {
          toolName: call.name,
          parentToolUseId: call.parentToolUseId,
          isNested: call.isNested,
        });
      }
    }
  }

  /**
   * Process an assistant message for Skill/Task fallback extraction and pending tracker cleanup.
   */
  processAssistantMessage(message: any): void {
    const content = message.message?.content;
    if (!Array.isArray(content)) return;

    // 主 Agent thinking 补发:
    // - 子 Agent 消息 (parent_tool_use_id 非空) 的 thinking 已由 processSubAgentMessage
    //   emit (带 parentToolUseId), 这里若再 emit 会挂到主 Agent 气泡导致重复展示。
    // - 主 Agent 的每个 thinking 块按顺序对应 stream 阶段登记的一条记录；该块的
    //   文本若已经通过 delta 路径流出，再从完整 block emit 会让同一段思考显示两次，
    //   所以只补发没流出过的块（模型不走 stream 事件、或只给整块时）。
    // - 补发的文本先于该块的 thinking_end，保持 start → delta → end 的顺序。
    const isSubAgent = (message.parent_tool_use_id ?? null) !== null;
    if (!isSubAgent) {
      const frameMessageId =
        typeof message.message?.id === 'string'
          ? message.message.id
          : undefined;
      for (const block of content) {
        if (block?.type !== 'thinking' && block?.type !== 'redacted_thinking') {
          continue;
        }
        const tracked = this.nextThinkingBlockForFrame(frameMessageId);
        if (tracked) tracked.consumed = true;
        if (block.type === 'thinking' && block.thinking && !tracked?.streamed) {
          this.emit({
            status: 'stream',
            result: null,
            streamEvent: { eventType: 'thinking_delta', text: block.thinking },
          });
        }
        if (tracked?.stopped) this.emitThinkingEnd(tracked);
      }
    }

    if (!isSubAgent) this.settleToolCalls(content);

    // Fallback: extract skill name from complete assistant message
    for (const block of content) {
      if (
        block.type === 'tool_use' &&
        block.name === 'Skill' &&
        block.id &&
        block.input
      ) {
        const skillName = extractSkillName(block.name, block.input);
        if (
          skillName &&
          !this.isPendingResolved(this.pendingSkillInput, block.id)
        ) {
          this.emit({
            status: 'stream',
            result: null,
            streamEvent: {
              eventType: 'tool_progress',
              toolName: 'Skill',
              toolUseId: block.id,
              skillName,
            },
          });
        }
      }
    }

    // Fallback: identify background Tasks and Teammate Tasks from complete input
    for (const block of content) {
      if (
        block.type === 'tool_use' &&
        (block.name === 'Task' || block.name === 'Agent') &&
        block.id &&
        block.input
      ) {
        const taskInput = block.input as Record<string, unknown>;
        if (taskInput.team_name && !this.teammateTaskToolUseIds.has(block.id)) {
          this.teammateTaskToolUseIds.add(block.id);
          this.log(
            `Task ${block.id.slice(0, 12)} marked as teammate (team=${taskInput.team_name})`,
          );
          this.emit({
            status: 'stream',
            result: null,
            streamEvent: {
              eventType: 'task_start',
              agentScope: 'task',
              taskId: block.id,
              toolUseId: block.id,
              toolName: 'Task',
              taskDescription:
                typeof taskInput.description === 'string'
                  ? taskInput.description
                  : undefined,
              isTeammate: true,
              displayLevel: 'primary',
            },
          });
        }
      }
    }

    // Workflow is an SDK background task with a richer plan than a generic
    // Task. Surface the plan as soon as the complete tool input is available;
    // task_started/task_progress will subsequently update its runtime state.
    for (const block of content) {
      if (
        block.type === 'tool_use' &&
        !isSubAgent &&
        block.name === 'Workflow' &&
        block.id &&
        block.input &&
        typeof block.input === 'object'
      ) {
        this.backgroundHierarchyToolUseIds.add(block.id);
        this.registerTaskToolUse(block.id);
        const workflowRun = workflowRunFromToolInput(
          block.id,
          block.input as Record<string, unknown>,
        );
        this.workflowRunsByToolUseId.set(block.id, workflowRun);
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'task_start',
            agentScope: 'task',
            taskId: block.id,
            toolUseId: block.id,
            toolName: 'Workflow',
            taskType: 'local_workflow',
            isBackground: true,
            workflowName: workflowRun.workflowName,
            taskDescription: workflowRun.summary,
            workflowRun,
            displayLevel: 'primary',
          },
        });
        this.replayPendingSubAgentMessages(block.id);
      }
    }

    // Fallback: extract AskUserQuestion input from complete assistant message
    for (const block of content) {
      if (
        block.type === 'tool_use' &&
        block.name === 'AskUserQuestion' &&
        block.id &&
        block.input
      ) {
        if (!this.isPendingResolved(this.pendingAskUserInput, block.id)) {
          this.emit({
            status: 'stream',
            result: null,
            streamEvent: {
              eventType: 'tool_progress',
              toolName: 'AskUserQuestion',
              toolUseId: block.id,
              toolInput: block.input as Record<string, unknown>,
            },
          });
        }
      }
    }

    // Fallback: extract TodoWrite todos from complete assistant message
    for (const block of content) {
      if (
        block.type === 'tool_use' &&
        block.name === 'TodoWrite' &&
        block.id &&
        block.input
      ) {
        if (!this.isPendingResolved(this.pendingTodoInput, block.id)) {
          const todoInput = block.input as Record<string, unknown>;
          if (Array.isArray(todoInput.todos)) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'todo_update',
                todos: todoInput.todos as Array<{
                  id: string;
                  content: string;
                  status: 'pending' | 'in_progress' | 'completed';
                }>,
              },
            });
          }
        }
      }
    }

    // Clear pending trackers to avoid memory leaks
    this.pendingSkillInput.clear();
    this.pendingTaskInput.clear();
    this.pendingAskUserInput.clear();
    this.pendingTodoInput.clear();
    this.pendingGenericInput.clear();
  }

  /**
   * Process a task_notification system message.
   * The SDK's task_id differs from the API's tool_use_id used at task creation.
   * Reuse the public correlation ID even when the CLI omits the tool ID.
   */
  processTaskNotification(message: {
    run_id?: string | number;
    task_id: string;
    tool_use_id?: string;
    status: string;
    summary: string;
    output_file?: string;
    usage?: any;
    skip_transcript?: boolean;
    ambient?: boolean;
    reason?: string;
  }): void {
    if (this.isStaleRun(message.task_id, message.run_id)) return;
    this.terminalPatchIds.delete(message.task_id);
    // SDK 0.3.354+ emits `unfinished_at_resume` when a resumed CLI closes a
    // transcript task that lacked an end record and explicitly starts no
    // follow-up turn for it; creating a completion debt would stall the turn.
    if (
      this.isSubAgentOwnedTask(message) ||
      message.reason === 'unfinished_at_resume'
    ) {
      this.backgroundDrain.markNonBlocking(message.task_id);
    }
    this.backgroundDrain.taskNotification(message.task_id);
    const hidden = this.hiddenTaskIds.delete(message.task_id);
    const isBackground =
      this.takeNotificationIsBackground(message) &&
      !hidden &&
      !this.isSubAgentOwnedTask(message);
    this.settlePendingSdkTask(
      message.task_id,
      `task_notification:${message.status}`,
    );
    const effectiveToolUseId = this.resolveTaskToolUseId(message);
    if (isBackground)
      this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
    if (effectiveToolUseId !== message.task_id) {
      this.log(
        `Task notification: sdkTaskId=${message.task_id} → toolUseId=${effectiveToolUseId} status=${message.status}`,
      );
    } else {
      this.log(
        `Task notification: task=${message.task_id} status=${message.status} summary=${message.summary}`,
      );
    }
    const completedWorkflowRun = workflowRunFromOutputFile({
      taskId: effectiveToolUseId,
      outputFile: message.output_file,
      status: message.status,
      summary: message.summary,
      usage: message.usage,
    });
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: {
        eventType: 'task_notification',
        agentScope: 'task',
        taskId: effectiveToolUseId,
        ...(typeof message.task_id === 'string' && message.task_id
          ? { sdkTaskId: message.task_id }
          : {}),
        toolUseId: effectiveToolUseId,
        taskStatus: message.status,
        taskSummary: message.summary,
        summary: message.summary,
        taskResult: this.subAgentFinalTextByTask.get(effectiveToolUseId)?.text,
        outputFile: message.output_file,
        sdkTaskUsage: this.normalizeTaskUsage(message.usage),
        workflowRun: completedWorkflowRun,
        isBackground,
        displayLevel: 'primary',
      },
    });
    if (message.summary)
      this.taskSummariesByToolUseId.set(effectiveToolUseId, message.summary);
    this.subAgentFinalTextByTask.delete(effectiveToolUseId);
    this.backgroundRequestedBashToolUseIds.delete(effectiveToolUseId);
    this.bashCommandsByToolUseId.delete(effectiveToolUseId);
    this.cleanupTaskTools(effectiveToolUseId);
    this.backgroundTaskToolUseIds.delete(effectiveToolUseId);
    this.workflowRunsByToolUseId.delete(effectiveToolUseId);
    if (this.taskToolUseIds.has(effectiveToolUseId)) {
      this.taskToolUseIds.delete(effectiveToolUseId);
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_use_end',
          toolUseId: effectiveToolUseId,
        },
      });
      if (this.activeTopLevelToolUseId === effectiveToolUseId) {
        this.activeTopLevelToolUseId = null;
      }
    }
    // Clean up the mapping entry
    this.sdkTaskIdToToolUseId.delete(message.task_id);
    this.toolUseIdToSdkTaskId.delete(effectiveToolUseId);
    this.activeBackgroundAgents.delete(effectiveToolUseId);
  }

  /**
   * The SDK also sends task_notification for foreground tasks (a Bash call
   * that ran past the progress threshold, a blocking sub-agent); only a task
   * that ran in the background is news to the reader. A task this process
   * never saw start (e.g. from before a restart) counts as background. Tasks
   * that are not activity (skip_transcript, ambient watchers) never are.
   */
  private takeNotificationIsBackground(message: {
    task_id: string;
    skip_transcript?: boolean;
    ambient?: boolean;
  }): boolean {
    const ranInBackground = this.taskRanInBackground.get(message.task_id);
    this.taskRanInBackground.delete(message.task_id);
    if (message.skip_transcript === true || message.ambient === true) {
      return false;
    }
    return ranInBackground !== false;
  }

  /**
   * The CLI states is_backgrounded only for local_agent and local_bash; any
   * other task started in the background joins the level before its
   * task_started. A task with none of these signals (nor a Task/Agent call
   * asking for run_in_background) starts in the foreground; a later level or
   * task_updated moves it to the background.
   */
  private recordStartedTaskBackground(message: {
    task_id: string;
    tool_use_id?: string;
    is_backgrounded?: boolean;
  }): void {
    this.recordTaskBackground(
      message.task_id,
      message.is_backgrounded === true ||
        this.lastBackgroundLevelTaskIds.has(message.task_id) ||
        (!!message.tool_use_id &&
          (this.backgroundTaskToolUseIds.has(message.tool_use_id) ||
            this.backgroundRequestedBashToolUseIds.has(message.tool_use_id))),
    );
  }

  private recordTaskBackground(taskId: string, inBackground: boolean): void {
    this.taskRanInBackground.delete(taskId);
    this.taskRanInBackground.set(taskId, inBackground);
    const toolUseId = this.sdkTaskIdToToolUseId.get(taskId);
    if (inBackground && toolUseId) this.backgroundTaskToolUseIds.add(toolUseId);
    if (this.taskRanInBackground.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
      const oldest = this.taskRanInBackground.keys().next().value;
      if (oldest !== undefined) this.taskRanInBackground.delete(oldest);
    }
  }

  /**
   * A task started from inside a sub-agent (its Bash/Agent tool call has a
   * non-null parent_tool_use_id, or it is a depth>1 agent spawn) delivers its
   * completion notification to that sub-agent. The main Agent will never run
   * a notification turn for it; the parent Task's own notification is the
   * main-Agent obligation. The CLI's own `owned_by_subagent` flag (set on
   * task_started for a sub-agent's local_bash, absent from the public d.ts)
   * is trusted first; the tool-use heuristic covers everything else.
   */
  private isSubAgentOwnedTask(message: {
    tool_use_id?: string;
    spawn_depth?: number;
    owned_by_subagent?: unknown;
  }): boolean {
    if (message.owned_by_subagent === true) return true;
    if (typeof message.spawn_depth === 'number' && message.spawn_depth > 1) {
      return true;
    }
    return (
      !!message.tool_use_id && this.subAgentToolUseIds.has(message.tool_use_id)
    );
  }

  private settlePendingSdkTask(
    taskId: string | undefined,
    reason: string,
  ): void {
    if (!taskId || !this.pendingSdkTasks.has(taskId)) return;
    this.pendingSdkTasks.delete(taskId);
    this.log(
      `[pending-tasks] -${taskId.slice(0, 12)} (${reason}) → ${this.pendingSdkTasks.size} pending`,
    );
  }

  /** 尚未 settle 的 SDK 任务数（异步 Agent / backgrounded Bash 等）。 */
  getPendingSdkTaskCount(): number {
    return this.pendingSdkTasks.size;
  }

  /**
   * Unsettled sub-agents the main Agent launched (Task/Agent, workflows):
   * what an explicit stop waits on before it closes the query. A nested
   * sub-agent ends with its parent, possibly without a notification of its
   * own; shells, monitors, MCP tasks and unknown types are never counted.
   */
  getActiveSubAgentTaskIds(): string[] {
    return [...this.pendingSdkTasks]
      .filter(
        ([, pending]) =>
          !pending.launchedBySubAgent &&
          SUB_AGENT_TASK_TYPES.has(pending.taskType ?? ''),
      )
      .map(([taskId]) => taskId);
  }

  /** Tasks which still make replay unsafe. A detached local bash command has
   * acknowledged startup and may outlive the turn; finite Agent/workflow tasks
   * still require their final summary. */
  getBlockingPendingSdkTaskCount(): number {
    let count = 0;
    for (const pending of this.pendingSdkTasks.values()) {
      if (!pending.detached) count++;
    }
    return count;
  }

  /** The one place a Bash becomes detached, in the live map and the drain
   * alike, so the two never disagree about whether it holds the result. */
  private detachBackgroundBash(
    taskId: string,
    pending: { detached: boolean },
  ): void {
    pending.detached = true;
    this.backgroundDrain.markNonBlocking(taskId);
  }

  /** Notification completions which the main Agent has not yet consumed. */
  getBlockingBackgroundCompletionDebtCount(): number {
    return this.backgroundDrain.completionDebtCount;
  }

  /**
   * Composite protocol count used for input completion. The live SDK map and
   * the replace-level tracker overlap for ordinary events, so take their max
   * before adding completion debts.
   */
  getBlockingBackgroundProtocolCount(): number {
    return (
      Math.max(
        this.getBlockingPendingSdkTaskCount(),
        this.backgroundDrain.pendingBlockingCount,
      ) + this.backgroundDrain.completionDebtCount
    );
  }

  /**
   * Main-Agent activity after a task completion notification. The next result
   * may repay the debt; activity alone is deliberately insufficient.
   */
  observeBackgroundNotificationActivity(taskId?: string): void {
    this.backgroundDrain.notificationActivityObserved(taskId);
    this.backgroundDrain.invalidateObservedResult();
  }

  /** Record a result boundary and report whether all background debt is paid. */
  observeBackgroundResult(originKind?: string): boolean {
    return this.backgroundDrain.resultObserved(originKind);
  }

  /** Settle one notification debt for a merged-completion placeholder. */
  observeMergedCompletionPlaceholder(): void {
    this.backgroundDrain.placeholderResultObserved();
  }

  /** Used after a late authoritative level update. */
  canCompleteObservedBackgroundResult(): boolean {
    return this.backgroundDrain.canCompleteObservedResult();
  }

  invalidateObservedBackgroundResult(): void {
    this.backgroundDrain.invalidateObservedResult();
  }

  observeBackgroundNotificationWithoutQuery(): void {
    this.backgroundDrain.notificationWillNotQuery();
  }

  commitObservedBackgroundResult(): void {
    this.backgroundDrain.commitObservedResult();
  }

  requiresBackgroundResultQuiescence(): boolean {
    return this.backgroundDrain.requiresQuiescence;
  }

  /** pending 任务的简述列表，用于日志与前端提示。 */
  describePendingSdkTasks(): string[] {
    return [...this.pendingSdkTasks.values()].map((pending) =>
      shorten(pending.description, 80),
    );
  }

  /**
   * Process a result message. Handles flushing and returns the effective result text.
   * Returns null if there's no textual result.
   */
  processResult(textResult: string | null | undefined): {
    effectiveResult: string | null;
    seenTextual: boolean;
  } {
    if (textResult) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      this.flushBuffers();
      this.seenTextualResult = true;
    }
    // Use fullTextAccumulator if it's more complete than SDK's result
    const effectiveResult =
      this.fullTextAccumulator.length > (textResult?.length || 0)
        ? this.fullTextAccumulator
        : textResult || null;
    // Reset accumulator for next query loop
    this.fullTextAccumulator = '';
    this.lastThinkingTokenStatusAt = null;
    return { effectiveResult, seenTextual: !!textResult };
  }

  /** Reset the full text accumulator (e.g., on context overflow). */
  resetFullTextAccumulator(): void {
    this.fullTextAccumulator = '';
  }

  /** Drop a provider/system notice that will be retried and must stay hidden. */
  discardPendingTextOutput(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.streamBufs.clear();
    this.fullTextAccumulator = '';
    this.lastThinkingTokenStatusAt = null;
    // The spent stream stays hidden: no thinking_end for its open blocks and no
    // late heartbeat of its tools.
    this.forgetMainThinkingBlocks();
    this.dropAllToolProgressThrottles();
    // Make cleanup clear rather than flush any late buffer from the spent SDK stream.
    this.seenTextualResult = true;
  }

  /**
   * Cleanup all residual state after the query loop ends.
   * Must be called after the for-await loop completes or on error.
   */
  cleanup(): void {
    // Cancel pending timer, then flush or clear remaining buffers
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.seenTextualResult) {
      // Textual result already emitted. Drop buffered tail to avoid stale residue.
      this.streamBufs.clear();
    } else {
      this.flushBuffers();
    }

    // Reasoning blocks the stream never closed (interrupt, error, cut stream):
    // announce their end so downstream state machines settle. Pending
    // heartbeats of tools that are about to be ended below are dropped.
    this.closeMainThinkingBlocks();
    this.forgetMainThinkingBlocks();
    this.dropAllToolProgressThrottles();

    // Emit tool_use_end for active top-level tool (except Task tools)
    if (this.activeTopLevelToolUseId) {
      if (!this.taskToolUseIds.has(this.activeTopLevelToolUseId)) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: this.activeTopLevelToolUseId,
          },
        });
      }
      this.activeTopLevelToolUseId = null;
      this.activeSkillToolUseId = null;
    }

    // Safety net: emit completion signals for pending Task tools
    if (this.taskToolUseIds.size > 0) {
      this.log(
        `[safety-net] ${this.taskToolUseIds.size} Task tools still pending: [${[...this.taskToolUseIds].map((id) => id.slice(0, 12)).join(',')}]`,
      );
    }
    for (const id of this.taskToolUseIds) {
      if (
        !this.backgroundTaskToolUseIds.has(id) &&
        !this.backgroundHierarchyToolUseIds.has(id)
      ) {
        this.log(
          `[safety-net] Synthesizing task_notification for Task ${id.slice(0, 12)}`,
        );
        this.cleanupTaskTools(id);
        const summary = this.taskSummariesByToolUseId.get(id) || '';
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'task_notification',
            agentScope: 'task',
            taskId: id,
            toolUseId: id,
            taskStatus: 'completed',
            taskSummary: summary,
            summary,
            isSynthetic: true,
            displayLevel: 'primary',
          },
        });
      }
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: { eventType: 'tool_use_end', toolUseId: id },
      });
    }
    this.taskToolUseIds.clear();

    // Clean up residual nested tool tracking
    for (const [parentId, nested] of this.activeNestedToolByParent) {
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_use_end',
          toolUseId: nested.toolUseId,
          parentToolUseId: parentId,
        },
      });
    }
    this.activeNestedToolByParent.clear();

    // Clean up residual sub-agent active tools
    for (const [taskId, subTools] of this.activeSubAgentToolsByTask) {
      for (const toolId of subTools) {
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: toolId,
            parentToolUseId: taskId,
          },
        });
      }
    }
    this.activeSubAgentToolsByTask.clear();

    for (const pending of this.pendingSubAgentMessages.values()) {
      for (const item of pending) {
        clearTimeout(item.timer);
        this.log('[sub-agent] dropping unmatched child frame at cleanup');
      }
    }
    this.pendingSubAgentMessages.clear();
    this.taskSummariesByToolUseId.clear();
    this.backgroundRequestedBashToolUseIds.clear();
    this.bashCommandsByToolUseId.clear();
    this.lastBackgroundLevelTaskIds.clear();
    this.currentRunIdBySdkTaskId.clear();
    this.retiredRunIdsBySdkTaskId.clear();
    this.terminalPatchIds.clear();
    this.sdkTaskIdToToolUseId.clear();
    this.toolUseIdToSdkTaskId.clear();
    this.backgroundHierarchyToolUseIds.clear();
    this.nestedBackgroundToolUseIds.clear();
    this.activeBackgroundAgents.clear();
    this.toolCalls.clear();
    this.lastThinkingTokenStatusAt = null;
  }

  /**
   * When a Bash tool call returns a background-launch notice (e.g.
   * `Command running in background with ID: <id>. Output is being written to: <path>.`),
   * bind its SDK task id to `toolUseId` and publish `outputFile` + `command`
   * immediately so the host and Web UI can show live status and tail output
   * while the command runs (even after the turn settles).
   */
  private emitBackgroundLaunchFromResult(
    toolUseId: string,
    content: unknown,
    structured: unknown,
    toolName: 'Bash' | 'Monitor',
  ): boolean {
    const rawText = extractPlainTextFromToolContent(content);
    const structuredObj =
      structured && typeof structured === 'object' && !Array.isArray(structured)
        ? (structured as Record<string, unknown>)
        : undefined;
    const structuredTaskId =
      typeof structuredObj?.backgroundTaskId === 'string'
        ? structuredObj.backgroundTaskId.trim()
        : undefined;
    // Bash stdout is controlled by the command. Even an exact CLI banner
    // needs independent evidence from the tool input or SDK task lifecycle.
    if (
      toolName === 'Bash' &&
      !structuredTaskId &&
      !this.backgroundRequestedBashToolUseIds.has(toolUseId) &&
      !this.backgroundTaskToolUseIds.has(toolUseId)
    )
      return false;
    const anchoredTextMatch =
      toolName === 'Monitor'
        ? rawText.match(/^Monitor started \(task:?\s*([A-Za-z0-9_-]+)/)
        : rawText.match(
            /^Command running in background with ID:[ \t]*([A-Za-z0-9_-]+)/im,
          ) ||
          rawText.match(
            /^Command\b[^\n]*?moved to the background \(ID:[ \t]*([A-Za-z0-9_-]+)\)/im,
          ) ||
          rawText.match(
            /^Command\b[^\n]*?manually backgrounded by user with ID:[ \t]*([A-Za-z0-9_-]+)/im,
          );
    const sdkTaskId = structuredTaskId || anchoredTextMatch?.[1];
    const boundId = this.toolUseIdToSdkTaskId.get(toolUseId);
    if (
      boundId &&
      (boundId !== sdkTaskId ||
        (anchoredTextMatch && anchoredTextMatch[1] !== boundId))
    )
      return false;
    if (
      !sdkTaskId ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(sdkTaskId) ||
      this.hiddenTaskIds.has(sdkTaskId)
    )
      return false;

    const structuredPath =
      typeof structuredObj?.outputFile === 'string'
        ? structuredObj.outputFile.trim()
        : undefined;
    const outputFile =
      structuredPath ||
      (toolName === 'Bash' && anchoredTextMatch?.[1] === sdkTaskId
        ? rawText
            .slice(anchoredTextMatch.index)
            .split(/\r?\n/, 1)[0]
            .match(/Output is being written to:[ \t]*([^\s]+)/i)?.[1]
            ?.replace(/[.,;)\]]+$/, '')
        : undefined);

    this.backgroundHierarchyToolUseIds.add(toolUseId);
    // A late launch result can supply the real tool ID after the SDK start
    // already allocated a public row. Keep both private and enrich that row.
    const publicId = this.sdkTaskIdToToolUseId.get(sdkTaskId) ?? toolUseId;
    this.backgroundHierarchyToolUseIds.add(publicId);
    this.registerTaskToolUse(publicId, sdkTaskId);
    this.recordTaskBackground(sdkTaskId, true);
    const bashCommand = this.bashCommandsByToolUseId.get(toolUseId);
    if (publicId !== toolUseId) {
      this.backgroundRequestedBashToolUseIds.delete(toolUseId);
      this.bashCommandsByToolUseId.delete(toolUseId);
    }
    this.emitStreamEvent({
      eventType: 'task_updated',
      agentScope: 'task',
      taskId: publicId,
      sdkTaskId,
      toolUseId: publicId,
      taskType: toolName === 'Monitor' ? 'monitor' : 'local_bash',
      isBackground: true,
      taskPatch: { is_backgrounded: true },
      ...(outputFile ? { outputFile } : {}),
      ...(bashCommand ? { toolInput: { command: bashCommand } } : {}),
      displayLevel: 'detail',
    });
    this.replayPendingSubAgentMessages(publicId);
    return true;
  }

  /** Get the accumulated full text (for result comparison). */
  getFullText(): string {
    return this.fullTextAccumulator;
  }
}

function extractPlainTextFromToolContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (
        block &&
        typeof block === 'object' &&
        (block as Record<string, unknown>).type === 'text' &&
        typeof (block as Record<string, unknown>).text === 'string'
      ) {
        parts.push((block as Record<string, unknown>).text as string);
      }
    }
    return parts.join('\n');
  }
  return '';
}
