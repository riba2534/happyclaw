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
  redactInlineSecrets,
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
  expiresAt: number;
  bytes: number;
};

type PendingSubAgentQueue = {
  items: PendingSubAgentMessage[];
  totalBytes: number;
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
  private readonly retiredPublicTaskIds = new Set<string>();
  // Keep a bounded SDK -> public ID mapping after task_notification so delayed
  // task_progress / task_updated frames stay correlated to the original private
  // ID instead of allocating a fresh untracked ID.
  private readonly completedSdkTaskToPublicId = new Map<string, string>();
  // Alias late-arriving real tool_use_ids onto an already allocated opaque
  // public ID so child frames carrying parent_tool_use_id resolve cleanly.
  private readonly toolUseIdAliases = new Map<string, string>();
  private readonly terminalPatchIds = new Set<string>();
  private readonly notifiedSdkTaskIds = new Set<string>();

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
  // Keyed by `<parentToolUseId>:<blockIndex>` so interleaved sub-agent blocks
  // never collide with main-agent (or sibling sub-agent) pending inputs.
  private readonly pendingSkillInput = new Map<
    string,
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
    string,
    {
      toolUseId: string;
      inputJson: string;
    }
  >();

  // Accumulate AskUserQuestion tool input_json_delta to extract questions/options
  private readonly pendingAskUserInput = new Map<
    string,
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
    string,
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
    string,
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
  // Remember SDK task IDs owned by a sub-agent across task_started /
  // background_tasks_changed / task_updated so a subsequent task_notification
  // omitting parent_task_id or owned_by_subagent still marks the drain non-blocking.
  private readonly subAgentOwnedSdkTaskIds = new Set<string>();
  // Remember SDK task IDs marked skip_transcript (housekeeping) so later level
  // updates omitting the optional flag never recreate a blocking pending entry.
  private readonly skippedTranscriptSdkTaskIds = new Set<string>();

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
    {
      messageId: string | undefined;
      text: string;
      totalBytes: number;
      truncated: boolean;
    }
  >();

  // Track streamed sub-agent text/thinking blocks per parent task so the
  // complete assistant frame only emits them as a fallback (avoiding duplicate
  // live trace output and doubled byte counts).
  private readonly subAgentStreamedBlocks = new Map<
    string,
    {
      textCount: number;
      thinkingCount: number;
      textIndices: Set<number>;
      thinkingIndices: Set<number>;
    }
  >();

  // Tasks whose foreground/background visibility has been confirmed by SDK
  // task_started (or fallback completion) so early child frames are held until
  // visibility is established.
  private readonly classifiedTaskToolUseIds = new Set<string>();
  // Unclassified Agent tool calls for which processToolUseSummary already
  // emitted a private synthetic task_notification (so cleanup() does not emit
  // a duplicate if SDK task_started never arrives).
  private readonly synthesizedSummaryPrivateNotificationIds = new Set<string>();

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
      outputFile?: string;
      /**
       * A foreground local_bash moved to the background (task_updated
       * patch.is_backgrounded): it may outlive the turn and holds nothing.
       * Set only by detachBackgroundBash, which marks the drain the same way;
       * a level listing the task never sets it, because a Bash started with
       * run_in_background is a debt the main Agent must sum up.
       */
      detached: boolean;
      /** True when the task was moved to the background by task_updated(patch.is_backgrounded). */
      backgroundedByUpdate?: boolean;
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
  // Bounded per parent and swept by a single shared timer to avoid O(N^2) work.
  private readonly pendingSubAgentMessages = new Map<
    string,
    PendingSubAgentQueue
  >();
  private pendingSubAgentExpiryTimer: ReturnType<typeof setTimeout> | null =
    null;
  private readonly PENDING_SUBAGENT_TIMEOUT_MS = 30_000;
  private readonly MAX_PENDING_SUBAGENT_PARENTS = 64;
  private readonly MAX_PENDING_SUBAGENT_FRAMES_PER_PARENT = 256;
  private readonly MAX_PENDING_SUBAGENT_BYTES_PER_PARENT = 256 * 1024;
  // Held Agent/Task descriptions waiting for SDK task_started classification
  // so default-background Agent launches do not expose descriptions to guests.
  private readonly pendingTaskDescriptionByToolUseId = new Map<
    string,
    { description?: string; isTeammate?: boolean }
  >();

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
        // Preserve explicit isBackground: false (hidden, ambient, skip_transcript,
        // or nested tasks) while tagging privacy via isPrivateBackground so host
        // ACL filtering stays separate from task-list/toast eligibility.
        const preserveNonBackground = streamEvent.isBackground === false;
        if (streamEvent.parentToolUseId) {
          const parent =
            this.toolUseIdAliases.get(streamEvent.parentToolUseId) ??
            this.sdkTaskIdToToolUseId.get(streamEvent.parentToolUseId) ??
            streamEvent.parentToolUseId;
          streamEvent.parentToolUseId = parent;
          if (this.backgroundHierarchyToolUseIds.has(parent)) {
            streamEvent.isPrivateBackground = true;
            if (!preserveNonBackground) streamEvent.isBackground = true;
            if (id && id !== parent) this.markNestedBackground(id);
          }
        }
        const pdAgentId = streamEvent.permissionDenied?.agentId;
        if (pdAgentId) {
          const mappedAgent =
            this.sdkTaskIdToToolUseId.get(pdAgentId) ??
            this.completedSdkTaskToPublicId.get(pdAgentId) ??
            this.toolUseIdAliases.get(pdAgentId) ??
            pdAgentId;
          if (mappedAgent !== pdAgentId && streamEvent.permissionDenied) {
            streamEvent.permissionDenied = {
              ...streamEvent.permissionDenied,
              agentId: mappedAgent,
            };
          }
          if (
            this.backgroundHierarchyToolUseIds.has(mappedAgent) ||
            this.lastBackgroundLevelTaskIds.has(pdAgentId)
          ) {
            streamEvent.isPrivateBackground = true;
            if (!preserveNonBackground) streamEvent.isBackground = true;
            if (id && id !== mappedAgent) this.markNestedBackground(id);
          } else if (!this.classifiedTaskToolUseIds.has(mappedAgent)) {
            streamEvent.isPrivateBackground = true;
          }
        }
        if (id && this.backgroundHierarchyToolUseIds.has(id)) {
          streamEvent.isPrivateBackground = true;
          if (this.nestedBackgroundToolUseIds.has(id))
            streamEvent.isNested = true;
          if (!preserveNonBackground) streamEvent.isBackground = true;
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

  private static readonly MAX_CLASSIFICATION_HISTORY = 2_000;

  private pruneInactiveIds(set: Set<string>): void {
    if (set.size <= StreamEventProcessor.MAX_CLASSIFICATION_HISTORY) return;
    for (const id of set) {
      if (set.size <= StreamEventProcessor.MAX_CLASSIFICATION_HISTORY) break;
      if (
        !this.taskToolUseIds.has(id) &&
        !this.toolUseIdToSdkTaskId.has(id) &&
        !this.activeBackgroundAgents.has(id) &&
        !this.backgroundTaskToolUseIds.has(id)
      ) {
        set.delete(id);
      }
    }
  }

  private pruneClassificationSets(): void {
    this.pruneInactiveIds(this.classifiedTaskToolUseIds);
    this.pruneInactiveIds(this.backgroundHierarchyToolUseIds);
    this.pruneInactiveIds(this.nestedBackgroundToolUseIds);
  }

  private markNestedBackground(id: string): void {
    this.backgroundHierarchyToolUseIds.add(id);
    this.nestedBackgroundToolUseIds.add(id);
    this.pruneClassificationSets();
  }

  private registerTaskToolUse(toolUseId: string, sdkTaskId?: string): void {
    this.taskToolUseIds.add(toolUseId);
    if (sdkTaskId) {
      this.sdkTaskIdToToolUseId.set(sdkTaskId, toolUseId);
      this.toolUseIdToSdkTaskId.set(toolUseId, sdkTaskId);
    }
  }

  private isSameRunAlreadySettled(
    taskId: string | undefined,
    runId: string | number | undefined,
  ): boolean {
    return (
      Boolean(taskId) &&
      runId !== undefined &&
      this.currentRunIdBySdkTaskId.get(taskId!) === runId &&
      (this.terminalPatchIds.has(taskId!) ||
        this.notifiedSdkTaskIds.has(taskId!) ||
        (!this.sdkTaskIdToToolUseId.has(taskId!) &&
          this.completedSdkTaskToPublicId.has(taskId!)))
    );
  }

  /**
   * Per `@anthropic-ai/claude-agent-sdk` (`sdk.d.ts`), `run_id` strings for a
   * single task sort in the order the runs opened by plain string comparison
   * (`runId < current` is late); nothing else about the format is promised.
   */
  private isStaleRun(taskId: string, runId?: string | number): boolean {
    if (runId === undefined) return false;
    const current = this.currentRunIdBySdkTaskId.get(taskId);
    return (
      this.retiredRunIdsBySdkTaskId.get(taskId)?.has(runId) === true ||
      (typeof runId === 'number' &&
        typeof current === 'number' &&
        runId < current) ||
      (typeof runId === 'string' &&
        typeof current === 'string' &&
        runId < current)
    );
  }

  private retirePublicTaskId(id: string): void {
    this.retiredPublicTaskIds.delete(id);
    this.retiredPublicTaskIds.add(id);
    if (this.retiredPublicTaskIds.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
      const oldest = this.retiredPublicTaskIds.values().next().value;
      if (oldest !== undefined) this.retiredPublicTaskIds.delete(oldest);
    }
  }

  private pruneRunHistoryMap<V>(map: Map<string, V>): void {
    if (map.size <= TASK_BACKGROUND_STATE_MAX_TASKS) return;
    for (const id of map.keys()) {
      if (map.size <= TASK_BACKGROUND_STATE_MAX_TASKS) break;
      if (!this.pendingSdkTasks.has(id) && !this.sdkTaskIdToToolUseId.has(id)) {
        map.delete(id);
      }
    }
    while (map.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private startTaskRun(
    taskId: string,
    runId: string | number,
    _toolUseId?: string,
  ): void {
    const current = this.currentRunIdBySdkTaskId.get(taskId);
    this.currentRunIdBySdkTaskId.delete(taskId);
    this.currentRunIdBySdkTaskId.set(taskId, runId);
    this.pruneRunHistoryMap(this.currentRunIdBySdkTaskId);
    if (current === undefined || current === runId) return;
    const retired =
      this.retiredRunIdsBySdkTaskId.get(taskId) ?? new Set<string | number>();
    retired.delete(current);
    retired.add(current);
    while (retired.size > 16) {
      const oldest = retired.values().next().value;
      if (oldest === undefined) break;
      retired.delete(oldest);
    }
    this.retiredRunIdsBySdkTaskId.delete(taskId);
    this.retiredRunIdsBySdkTaskId.set(taskId, retired);
    this.pruneRunHistoryMap(this.retiredRunIdsBySdkTaskId);
    // Clear prior pending metadata and run-specific exclusions so a resumed
    // run (including update-first launches) cannot inherit the previous run's
    // taskType, description, outputFile, or subagent ownership.
    const previousPending = this.pendingSdkTasks.get(taskId);
    const previousAlreadySettled =
      this.notifiedSdkTaskIds.has(taskId) || this.terminalPatchIds.has(taskId);
    this.pendingSdkTasks.delete(taskId);
    this.backgroundDrain.resetTask(taskId);
    this.lastBackgroundLevelTaskIds.delete(taskId);
    this.notifiedSdkTaskIds.delete(taskId);
    this.hiddenTaskIds.delete(taskId);
    this.subAgentOwnedSdkTaskIds.delete(taskId);
    this.skippedTranscriptSdkTaskIds.delete(taskId);
    this.taskRanInBackground.delete(taskId);
    const previous = this.sdkTaskIdToToolUseId.get(taskId);
    if (previous) {
      this.pendingSubAgentMessages.delete(previous);
      if (this.backgroundTaskToolUseIds.has(previous)) {
        this.completeBackgroundTool(
          taskId,
          previous,
          previousPending?.taskType,
        );
      } else if (!previousAlreadySettled) {
        this.closeSupersededForegroundTask(
          taskId,
          previous,
          previousPending?.taskType,
        );
      }
      this.taskToolUseIds.delete(previous);
      this.toolUseIdToSdkTaskId.delete(previous);
      this.sdkTaskIdToToolUseId.delete(taskId);
      this.retirePublicTaskId(previous);
      // resolveTaskToolUseId will bind a fresh tool_use_id or allocate a new
      // public ID if the resumed run omits or reuses the old tool ID.
    }
    // Clear after completeBackgroundTool so a new update-first run is not
    // mistaken for an already-settled previous run.
    const hadSettledPriorBinding =
      Boolean(previous) || this.completedSdkTaskToPublicId.has(taskId);
    this.completedSdkTaskToPublicId.delete(taskId);
    this.terminalPatchIds.delete(taskId);
    // Explicitly retire any host-side live-output sdkTaskId binding for the
    // superseded run even when the replacement arrives via an unbound level
    // snapshot (no tool_use_id) or is hidden.
    if (hadSettledPriorBinding) {
      this.emitStreamEvent({
        eventType: 'task_updated',
        agentScope: 'task',
        sdkTaskId: taskId,
        isBackground: false,
        isPrivateBackground: true,
        taskPatch: { is_backgrounded: true },
        displayLevel: 'detail',
      });
    }
  }

  private rememberTerminalPatchId(sdkTaskId: string): void {
    this.terminalPatchIds.delete(sdkTaskId);
    this.terminalPatchIds.add(sdkTaskId);
    if (this.terminalPatchIds.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
      const oldest = this.terminalPatchIds.values().next().value;
      if (oldest !== undefined) this.terminalPatchIds.delete(oldest);
    }
  }

  private rememberNotifiedSdkTaskId(sdkTaskId: string): void {
    this.notifiedSdkTaskIds.delete(sdkTaskId);
    this.notifiedSdkTaskIds.add(sdkTaskId);
    if (this.notifiedSdkTaskIds.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
      const oldest = this.notifiedSdkTaskIds.values().next().value;
      if (oldest !== undefined) this.notifiedSdkTaskIds.delete(oldest);
    }
  }

  private closeSupersededForegroundTask(
    sdkTaskId: string,
    publicId: string,
    taskType?: string,
  ): void {
    this.bashCommandsByToolUseId.delete(publicId);
    this.activeBackgroundAgents.delete(publicId);
    const hadTaskTool = this.taskToolUseIds.delete(publicId);
    const captured = this.subAgentFinalTextByTask.get(publicId);
    this.subAgentStreamedBlocks.delete(publicId);
    this.cleanupTaskTools(publicId);
    this.pruneClassificationSets();
    this.emitStreamEvent({
      eventType: 'task_updated',
      agentScope: 'task',
      taskId: publicId,
      toolUseId: publicId,
      sdkTaskId,
      ...(taskType ? { taskType } : {}),
      isBackground: false,
      ...(captured
        ? {
            taskResult: captured.text,
            taskResultTotalBytes: captured.totalBytes,
            taskResultTruncated: captured.truncated,
          }
        : {}),
      taskPatch: { status: 'completed' },
      displayLevel: 'detail',
    });
    if (hadTaskTool) {
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_use_end',
          toolUseId: publicId,
        },
      });
      if (this.activeTopLevelToolUseId === publicId) {
        this.activeTopLevelToolUseId = null;
      }
    }
  }

  private completeBackgroundTool(
    sdkTaskId: string,
    publicId: string,
    taskType?: string,
  ): void {
    if (!this.backgroundTaskToolUseIds.delete(publicId)) return;
    this.bashCommandsByToolUseId.delete(publicId);
    this.activeBackgroundAgents.delete(publicId);
    this.rememberTerminalPatchId(sdkTaskId);
    this.rememberCompletedSdkTask(sdkTaskId, publicId);
    const hadTaskTool = this.taskToolUseIds.delete(publicId);
    const captured = this.subAgentFinalTextByTask.get(publicId);
    this.toolUseIdToSdkTaskId.delete(publicId);
    this.sdkTaskIdToToolUseId.delete(sdkTaskId);
    this.subAgentStreamedBlocks.delete(publicId);
    this.cleanupTaskTools(publicId);
    this.retirePublicTaskId(publicId);
    this.pruneClassificationSets();
    this.emitStreamEvent({
      eventType: 'task_updated',
      agentScope: 'task',
      taskId: publicId,
      toolUseId: publicId,
      sdkTaskId,
      ...(taskType ? { taskType } : {}),
      isBackground: true,
      ...(captured
        ? {
            taskResult: captured.text,
            taskResultTotalBytes: captured.totalBytes,
            taskResultTruncated: captured.truncated,
          }
        : {}),
      taskPatch: { status: 'completed' },
      displayLevel: 'detail',
    });
    if (hadTaskTool) {
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: { eventType: 'tool_use_end', toolUseId: publicId },
      });
      if (this.activeTopLevelToolUseId === publicId) {
        this.activeTopLevelToolUseId = null;
      }
    }
  }

  private rememberCompletedSdkTask(sdkTaskId: string, publicId: string): void {
    this.completedSdkTaskToPublicId.delete(sdkTaskId);
    this.completedSdkTaskToPublicId.set(sdkTaskId, publicId);
    if (
      this.completedSdkTaskToPublicId.size > TASK_BACKGROUND_STATE_MAX_TASKS
    ) {
      const oldest = this.completedSdkTaskToPublicId.keys().next().value;
      if (oldest !== undefined) this.completedSdkTaskToPublicId.delete(oldest);
    }
  }

  private rememberHiddenTaskId(sdkTaskId: string): void {
    this.hiddenTaskIds.delete(sdkTaskId);
    this.hiddenTaskIds.add(sdkTaskId);
    if (this.hiddenTaskIds.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
      const oldest = this.hiddenTaskIds.values().next().value;
      if (oldest !== undefined) this.hiddenTaskIds.delete(oldest);
    }
  }

  private rememberSubAgentOwnedSdkTaskId(sdkTaskId: string): void {
    this.subAgentOwnedSdkTaskIds.delete(sdkTaskId);
    this.subAgentOwnedSdkTaskIds.add(sdkTaskId);
    if (this.subAgentOwnedSdkTaskIds.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
      const oldest = this.subAgentOwnedSdkTaskIds.values().next().value;
      if (oldest !== undefined) this.subAgentOwnedSdkTaskIds.delete(oldest);
    }
  }

  private rememberSkippedTranscriptSdkTaskId(sdkTaskId: string): void {
    this.skippedTranscriptSdkTaskIds.delete(sdkTaskId);
    this.skippedTranscriptSdkTaskIds.add(sdkTaskId);
    if (
      this.skippedTranscriptSdkTaskIds.size > TASK_BACKGROUND_STATE_MAX_TASKS
    ) {
      const oldest = this.skippedTranscriptSdkTaskIds.values().next().value;
      if (oldest !== undefined) {
        this.skippedTranscriptSdkTaskIds.delete(oldest);
      }
    }
  }

  /** Never use the SDK's private identifier as the public correlation key. */
  private resolveTaskToolUseId(
    message: {
      task_id: string;
      tool_use_id?: string;
    },
    options: { forStart?: boolean } = {},
  ): string {
    if (options.forStart) {
      const existingMapped = this.sdkTaskIdToToolUseId.get(message.task_id);
      const wasSettledPriorRun =
        this.completedSdkTaskToPublicId.has(message.task_id) ||
        this.notifiedSdkTaskIds.has(message.task_id) ||
        this.terminalPatchIds.has(message.task_id) ||
        (Boolean(existingMapped) &&
          this.retiredPublicTaskIds.has(existingMapped!));
      this.completedSdkTaskToPublicId.delete(message.task_id);
      this.notifiedSdkTaskIds.delete(message.task_id);
      this.terminalPatchIds.delete(message.task_id);
      if (wasSettledPriorRun) {
        // Prior run settled under this SDK ID (even when run_id was omitted):
        // clear per-run classifications and drain state so a fresh reuse does
        // not inherit skip_transcript, hidden, subagent, or non-blocking flags.
        this.pendingSdkTasks.delete(message.task_id);
        this.backgroundDrain.resetTask(message.task_id);
        this.lastBackgroundLevelTaskIds.delete(message.task_id);
        this.hiddenTaskIds.delete(message.task_id);
        this.subAgentOwnedSdkTaskIds.delete(message.task_id);
        this.skippedTranscriptSdkTaskIds.delete(message.task_id);
        this.taskRanInBackground.delete(message.task_id);
      }
      if (existingMapped && this.retiredPublicTaskIds.has(existingMapped)) {
        // Prior run ended via terminal task_updated; retire its stale mapping
        // on a new task_started even when run_id is omitted.
        this.taskToolUseIds.delete(existingMapped);
        this.toolUseIdToSdkTaskId.delete(existingMapped);
        this.sdkTaskIdToToolUseId.delete(message.task_id);
      }
    }
    const mapped = this.sdkTaskIdToToolUseId.get(message.task_id);
    if (mapped) {
      this.registerTaskToolUse(mapped, message.task_id);
      if (
        message.tool_use_id &&
        message.tool_use_id !== mapped &&
        !this.retiredPublicTaskIds.has(message.tool_use_id) &&
        this.toolUseIdAliases.get(message.tool_use_id) !== mapped
      ) {
        this.toolUseIdAliases.delete(message.tool_use_id);
        this.toolUseIdAliases.set(message.tool_use_id, mapped);
        if (this.toolUseIdAliases.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
          const oldest = this.toolUseIdAliases.keys().next().value;
          if (oldest !== undefined) this.toolUseIdAliases.delete(oldest);
        }
        // Propagate background, nesting, command, and held description in both
        // directions before retiring any provisional card on message.tool_use_id.
        if (this.backgroundHierarchyToolUseIds.has(message.tool_use_id)) {
          this.backgroundHierarchyToolUseIds.add(mapped);
        }
        if (this.nestedBackgroundToolUseIds.has(message.tool_use_id)) {
          this.markNestedBackground(mapped);
        }
        if (this.backgroundTaskToolUseIds.has(message.tool_use_id)) {
          this.backgroundTaskToolUseIds.add(mapped);
        }
        if (this.backgroundRequestedBashToolUseIds.has(message.tool_use_id)) {
          this.backgroundRequestedBashToolUseIds.add(mapped);
        }
        if (
          this.bashCommandsByToolUseId.has(message.tool_use_id) &&
          !this.bashCommandsByToolUseId.has(mapped)
        ) {
          this.bashCommandsByToolUseId.set(
            mapped,
            this.bashCommandsByToolUseId.get(message.tool_use_id)!,
          );
        }
        if (
          this.pendingTaskDescriptionByToolUseId.has(message.tool_use_id) &&
          !this.pendingTaskDescriptionByToolUseId.has(mapped)
        ) {
          this.pendingTaskDescriptionByToolUseId.set(
            mapped,
            this.pendingTaskDescriptionByToolUseId.get(message.tool_use_id)!,
          );
        }
        this.pendingTaskDescriptionByToolUseId.delete(message.tool_use_id);
        if (this.backgroundHierarchyToolUseIds.has(mapped)) {
          this.backgroundHierarchyToolUseIds.add(message.tool_use_id);
        }
        if (this.nestedBackgroundToolUseIds.has(mapped)) {
          this.nestedBackgroundToolUseIds.add(message.tool_use_id);
        }
        // If a provisional Agent/Task card was opened under the real tool_use_id
        // before task_started allocated the opaque ID, retire the provisional
        // card silently so the owner's Web reducer does not keep it running.
        if (this.taskToolUseIds.has(message.tool_use_id)) {
          this.retireProvisionalTaskCard(message.tool_use_id);
        }
        if (this.classifiedTaskToolUseIds.has(mapped)) {
          this.replayPendingSubAgentMessages(
            mapped,
            false,
            message.tool_use_id,
          );
        }
      }
      return mapped;
    }
    if (!options.forStart) {
      const completed = this.completedSdkTaskToPublicId.get(message.task_id);
      if (completed) return completed;
    }
    const candidateToolUseId =
      message.tool_use_id && !this.retiredPublicTaskIds.has(message.tool_use_id)
        ? message.tool_use_id
        : undefined;
    const id = candidateToolUseId || `task-pub-${randomUUID()}`;
    this.registerTaskToolUse(id, message.task_id);
    if (message.tool_use_id && message.tool_use_id !== id) {
      // A resumed run reused a retired tool_use_id: alias it to the new public
      // ID so child frames carrying only parent_tool_use_id reach the new row.
      this.toolUseIdAliases.delete(message.tool_use_id);
      this.toolUseIdAliases.set(message.tool_use_id, id);
      if (this.toolUseIdAliases.size > TASK_BACKGROUND_STATE_MAX_TASKS) {
        const oldest = this.toolUseIdAliases.keys().next().value;
        if (oldest !== undefined) this.toolUseIdAliases.delete(oldest);
      }
    }
    return id;
  }

  /**
   * Resolve the public parent task ID for sub-agent assistant/user messages,
   * partial stream_event frames, and tool_progress heartbeats.
   */
  private resolveSubAgentParent(message: {
    parent_tool_use_id?: string | null;
    agent_id?: unknown;
  }): {
    parentToolUseId: string | null;
    agentId?: string;
    awaitingClassification: boolean;
  } {
    const rawParentIdInput =
      typeof message.parent_tool_use_id === 'string' &&
      message.parent_tool_use_id
        ? message.parent_tool_use_id
        : null;
    const rawParentId = rawParentIdInput
      ? (this.toolUseIdAliases.get(rawParentIdInput) ?? rawParentIdInput)
      : null;
    const agentId =
      typeof message.agent_id === 'string' && message.agent_id
        ? message.agent_id
        : undefined;
    // Reject frames whose explicit (post-alias) parent_tool_use_id belongs to
    // an already-retired run before falling back to activeAgentTaskId, so late
    // child output from a previous run cannot leak into a resumed run sharing
    // the same SDK agent_id under a different tool_use_id.
    if (rawParentId && this.retiredPublicTaskIds.has(rawParentId)) {
      return {
        parentToolUseId: rawParentId,
        agentId,
        awaitingClassification: true,
      };
    }
    const activeAgentTaskId = agentId
      ? this.sdkTaskIdToToolUseId.get(agentId)
      : undefined;
    const completedAgentTaskId = agentId
      ? this.completedSdkTaskToPublicId.get(agentId)
      : undefined;
    const rawParentSdkId = rawParentId
      ? this.toolUseIdToSdkTaskId.get(rawParentId)
      : undefined;
    const parentMatchesAgent =
      !agentId || !rawParentSdkId || rawParentSdkId === agentId;
    const parentToolUseId =
      activeAgentTaskId ??
      (rawParentId && parentMatchesAgent && this.taskToolUseIds.has(rawParentId)
        ? rawParentId
        : null) ??
      completedAgentTaskId ??
      (parentMatchesAgent && rawParentId
        ? (this.sdkTaskIdToToolUseId.get(rawParentId) ??
          this.completedSdkTaskToPublicId.get(rawParentId))
        : undefined) ??
      (parentMatchesAgent ? rawParentId : null) ??
      agentId ??
      null;
    const awaitingClassification = Boolean(
      parentToolUseId &&
      parentToolUseId !== this.activeSkillToolUseId &&
      (!this.taskToolUseIds.has(parentToolUseId) ||
        !this.classifiedTaskToolUseIds.has(parentToolUseId) ||
        (agentId && !activeAgentTaskId && !parentMatchesAgent)),
    );
    return { parentToolUseId, agentId, awaitingClassification };
  }

  private retireProvisionalTaskCard(toolUseId: string): void {
    this.cleanupTaskTools(toolUseId);
    this.taskToolUseIds.delete(toolUseId);
    this.backgroundTaskToolUseIds.delete(toolUseId);
    this.activeBackgroundAgents.delete(toolUseId);
    this.teammateTaskToolUseIds.delete(toolUseId);
    this.workflowRunsByToolUseId.delete(toolUseId);
    this.subAgentFinalTextByTask.delete(toolUseId);
    this.subAgentStreamedBlocks.delete(toolUseId);
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: {
        eventType: 'task_notification',
        agentScope: 'task',
        taskId: toolUseId,
        toolUseId,
        taskStatus: 'completed',
        isBackground: false,
        isSynthetic: true,
        displayLevel: 'detail',
      },
    });
    this.emit({
      status: 'stream',
      result: null,
      streamEvent: { eventType: 'tool_use_end', toolUseId },
    });
    if (this.activeTopLevelToolUseId === toolUseId) {
      this.activeTopLevelToolUseId = null;
    }
  }

  private pendingBlockKey(
    parentToolUseId: string | null,
    blockIndex: number,
  ): string {
    return `${parentToolUseId ?? ''}:${blockIndex}`;
  }

  private clearPendingInputsForParent(parentToolUseId: string): void {
    const prefix = `${parentToolUseId}:`;
    for (const map of [
      this.pendingSkillInput,
      this.pendingTaskInput,
      this.pendingAskUserInput,
      this.pendingTodoInput,
      this.pendingGenericInput,
    ]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
  }

  private clearMainPendingInputs(): void {
    this.clearPendingInputsForParent('');
  }

  private getSubAgentStreamedBlocks(parentToolUseId: string) {
    let entry = this.subAgentStreamedBlocks.get(parentToolUseId);
    if (!entry) {
      entry = {
        textCount: 0,
        thinkingCount: 0,
        textIndices: new Set(),
        thinkingIndices: new Set(),
      };
      this.subAgentStreamedBlocks.set(parentToolUseId, entry);
    }
    return entry;
  }

  private estimateSubAgentMessageBytes(message: unknown): number {
    const limit = this.MAX_PENDING_SUBAGENT_BYTES_PER_PARENT + 1;
    let total = 0;
    const seen = new Set<unknown>();
    const stack: unknown[] = [message];
    while (stack.length > 0 && total < limit) {
      const value = stack.pop();
      if (value == null) {
        total += 8;
        continue;
      }
      const kind = typeof value;
      if (kind === 'string') {
        total += 16 + (value as string).length * 2;
        continue;
      }
      if (kind === 'number' || kind === 'boolean') {
        total += 16;
        continue;
      }
      if (kind !== 'object') {
        total += 16;
        continue;
      }
      if (seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value)) {
        total += 32;
        for (let i = 0; i < value.length && total < limit; i++) {
          stack.push(value[i]);
        }
        continue;
      }
      if (ArrayBuffer.isView(value)) {
        total += (value as ArrayBufferView).byteLength;
        continue;
      }
      total += 48;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        total += 16 + k.length * 2;
        if (total >= limit) break;
        stack.push(v);
      }
    }
    return total;
  }

  private schedulePendingSubAgentExpiry(): void {
    if (this.pendingSubAgentExpiryTimer) {
      clearTimeout(this.pendingSubAgentExpiryTimer);
      this.pendingSubAgentExpiryTimer = null;
    }
    if (this.pendingSubAgentMessages.size === 0) return;
    let earliest = Infinity;
    for (const queue of this.pendingSubAgentMessages.values()) {
      const first = queue.items[0];
      if (first && first.expiresAt < earliest) earliest = first.expiresAt;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(0, earliest - Date.now());
    this.pendingSubAgentExpiryTimer = setTimeout(() => {
      this.pendingSubAgentExpiryTimer = null;
      this.sweepExpiredPendingSubAgentMessages();
    }, delay);
  }

  private sweepExpiredPendingSubAgentMessages(now = Date.now()): void {
    for (const [parentToolUseId, queue] of this.pendingSubAgentMessages) {
      let keepFrom = 0;
      while (
        keepFrom < queue.items.length &&
        queue.items[keepFrom].expiresAt <= now
      ) {
        queue.totalBytes -= queue.items[keepFrom].bytes;
        keepFrom++;
      }
      if (keepFrom > 0) {
        this.log(
          `[WARN] Sub-agent messages timed out: parent=${parentToolUseId.slice(0, 12)} count=${keepFrom}`,
        );
        if (keepFrom >= queue.items.length) {
          this.pendingSubAgentMessages.delete(parentToolUseId);
        } else {
          queue.items = queue.items.slice(keepFrom);
        }
      }
    }
    this.schedulePendingSubAgentExpiry();
  }

  private queuePendingSubAgentMessage(
    parentToolUseId: string,
    message: any,
  ): void {
    // Discard late child frames that resolved to an already-retired/completed
    // run so they cannot be replayed into a subsequent resumed run sharing the
    // same SDK agent_id.
    if (this.retiredPublicTaskIds.has(parentToolUseId)) {
      return;
    }
    const bytes = this.estimateSubAgentMessageBytes(message);
    if (bytes > this.MAX_PENDING_SUBAGENT_BYTES_PER_PARENT) {
      this.log(
        `[WARN] Dropping oversized unclassified sub-agent frame: parent=${parentToolUseId.slice(0, 12)} bytes=${bytes}`,
      );
      return;
    }
    let queue = this.pendingSubAgentMessages.get(parentToolUseId);
    if (!queue) {
      if (
        this.pendingSubAgentMessages.size >= this.MAX_PENDING_SUBAGENT_PARENTS
      ) {
        const oldestParent = this.pendingSubAgentMessages.keys().next().value;
        if (oldestParent !== undefined) {
          this.pendingSubAgentMessages.delete(oldestParent);
        }
      }
      queue = { items: [], totalBytes: 0 };
      this.pendingSubAgentMessages.set(parentToolUseId, queue);
    }
    let evictCount = 0;
    let projectedLen = queue.items.length;
    let projectedBytes = queue.totalBytes;
    while (
      evictCount < queue.items.length &&
      (projectedLen >= this.MAX_PENDING_SUBAGENT_FRAMES_PER_PARENT ||
        projectedBytes + bytes > this.MAX_PENDING_SUBAGENT_BYTES_PER_PARENT)
    ) {
      projectedBytes -= queue.items[evictCount].bytes;
      projectedLen--;
      evictCount++;
    }
    if (evictCount > 0) {
      queue.items = queue.items.slice(evictCount);
      queue.totalBytes = projectedBytes;
    }
    const agentId =
      typeof message.agent_id === 'string' && message.agent_id
        ? message.agent_id
        : undefined;
    queue.items.push({
      message,
      agentId,
      expiresAt: Date.now() + this.PENDING_SUBAGENT_TIMEOUT_MS,
      bytes,
    });
    queue.totalBytes += bytes;
    if (!this.pendingSubAgentExpiryTimer) {
      this.schedulePendingSubAgentExpiry();
    }
    this.log(
      `[sub-agent] queued early message parent=${parentToolUseId.slice(0, 12)} type=${message.type}`,
    );
  }

  private replayPendingSubAgentMessages(
    toolUseId: string,
    legacyOnly = false,
    extraKey?: string,
  ): void {
    if (!this.pendingSubAgentMessages.size) return;
    const sdkId = this.toolUseIdToSdkTaskId.get(toolUseId);
    let replayedAny = false;
    // A resumed agent can refer to a previous parent call and carry the
    // current task's only usable correlation in agent_id. Snapshot each queue
    // before replaying so re-enqueued frames cannot be wiped by map deletion.
    for (const [key, queue] of [...this.pendingSubAgentMessages.entries()]) {
      const toReplay: PendingSubAgentMessage[] = [];
      const remaining: PendingSubAgentMessage[] = [];
      let remainingBytes = 0;
      for (const item of queue.items) {
        if (
          (key !== toolUseId && this.retiredPublicTaskIds.has(key)) ||
          (legacyOnly && item.agentId) ||
          (key !== toolUseId &&
            (!extraKey || key !== extraKey) &&
            (!sdkId || (key !== sdkId && item.agentId !== sdkId)))
        ) {
          remaining.push(item);
          remainingBytes += item.bytes;
          continue;
        }
        toReplay.push(item);
      }
      if (toReplay.length === 0) continue;
      if (remaining.length) {
        queue.items = remaining;
        queue.totalBytes = remainingBytes;
      } else {
        this.pendingSubAgentMessages.delete(key);
      }
      replayedAny = true;
      for (const item of toReplay) {
        if (item.message.type === 'stream_event') {
          this.processStreamEvent({
            ...item.message,
            parent_tool_use_id: toolUseId,
          });
        } else if (item.message.type === 'tool_progress') {
          this.processToolProgress({
            ...item.message,
            parent_tool_use_id: toolUseId,
          });
        } else {
          this.processSubAgentMessage({
            ...item.message,
            parent_tool_use_id: toolUseId,
          });
        }
      }
    }
    if (replayedAny) {
      this.schedulePendingSubAgentExpiry();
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
    const closedNestedToolId = nested?.toolUseId;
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
        if (toolId === closedNestedToolId) continue;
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
    this.clearPendingInputsForParent(taskId);
  }

  /**
   * Process a stream_event message from the SDK.
   * Returns true if the message was handled (caller should continue to next message).
   */
  processStreamEvent(message: {
    type: string;
    parent_tool_use_id?: string | null;
    agent_id?: string | null;
    uuid?: string;
    session_id?: string;
    event: any;
  }): boolean {
    const { parentToolUseId, awaitingClassification } =
      this.resolveSubAgentParent(message);
    if (
      parentToolUseId &&
      parentToolUseId !== this.activeSkillToolUseId &&
      (!this.taskToolUseIds.has(parentToolUseId) || awaitingClassification)
    ) {
      this.queuePendingSubAgentMessage(parentToolUseId, message);
      return true;
    }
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
    if (event.type === 'message_start' && isNested && parentToolUseId) {
      const streamed = this.subAgentStreamedBlocks.get(parentToolUseId);
      if (streamed) {
        streamed.textCount = 0;
        streamed.thinkingCount = 0;
        streamed.textIndices.clear();
        streamed.thinkingIndices.clear();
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

    if (block.id) {
      this.classifyToolInput(block.id, block.name, block.input);
      if (isNested && this.backgroundHierarchyToolUseIds.has(block.id)) {
        this.markNestedBackground(block.id);
      }
    }
    const deferAgentSummary =
      (block.name === 'Agent' || block.name === 'Task') &&
      Boolean(block.id) &&
      !this.classifiedTaskToolUseIds.has(block.id!) &&
      !this.backgroundHierarchyToolUseIds.has(block.id!);
    const inputSummary = deferAgentSummary
      ? undefined
      : summarizeToolInput(block.input);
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

    const blockKey =
      typeof blockIndex === 'number'
        ? this.pendingBlockKey(parentToolUseId, blockIndex)
        : undefined;

    // Track Skill tool_use block (main agent only — a sub-agent's Skill must
    // not hijack activeSkillToolUseId or taint unrelated foreground main tools).
    if (block.name === 'Skill' && block.id) {
      if (!isNested) this.activeSkillToolUseId = block.id;
      if (blockKey !== undefined) {
        this.pendingSkillInput.set(blockKey, {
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
      if (blockKey !== undefined) {
        this.pendingAskUserInput.set(blockKey, {
          toolUseId: block.id,
          inputJson: '',
          resolved: false,
          parentToolUseId,
          isNested,
        });
      }
    }

    // Track TodoWrite tool (main agent only — a sub-agent's TodoWrite must not
    // overwrite the main agent's todo list or leak private background todos).
    if (block.name === 'TodoWrite' && block.id && !isNested) {
      if (blockKey !== undefined) {
        this.pendingTodoInput.set(blockKey, {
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
      blockKey !== undefined
    ) {
      this.pendingGenericInput.set(blockKey, {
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
          isBackground: false,
          displayLevel: 'primary',
        },
      });
      // Wait until SDK task_started classifies foreground vs background (and
      // registers the session task row) before replaying queued child frames.
      if (blockKey !== undefined) {
        this.pendingTaskInput.set(blockKey, {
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
      if (parentToolUseId) {
        const idx = typeof event.index === 'number' ? event.index : -1;
        const streamed = this.getSubAgentStreamedBlocks(parentToolUseId);
        if (!streamed.textIndices.has(idx)) {
          streamed.textIndices.add(idx);
          streamed.textCount++;
        }
      }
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
      } else {
        const idx = typeof event.index === 'number' ? event.index : -1;
        const streamed = this.getSubAgentStreamedBlocks(parentToolUseId);
        if (!streamed.thinkingIndices.has(idx)) {
          streamed.thinkingIndices.add(idx);
          streamed.thinkingCount++;
        }
      }
      this.getBuf(bufKey).think += delta.thinking;
      this.scheduleFlush();
    } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
      const blockIndex = event.index;
      if (typeof blockIndex === 'number') {
        this.handleInputJsonDelta(
          this.pendingBlockKey(parentToolUseId, blockIndex),
          delta.partial_json,
        );
      }
    }
  }

  /** Handle input_json_delta for Skill and Task tools. */
  private handleInputJsonDelta(blockKey: string, partialJson: string): void {
    // Accumulate Skill input JSON
    const pending = this.pendingSkillInput.get(blockKey);
    if (pending && !pending.resolved) {
      pending.inputJson += partialJson;
      const skillMatch = pending.inputJson.match(/"skill"\s*:\s*"([^"]+)"/);
      if (skillMatch) {
        pending.resolved = true;
        this.pendingSkillInput.delete(blockKey);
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
    const pendingAsk = this.pendingAskUserInput.get(blockKey);
    if (pendingAsk && !pendingAsk.resolved) {
      pendingAsk.inputJson += partialJson;
      // Try to parse once we see "questions" field
      if (pendingAsk.inputJson.includes('"question')) {
        try {
          const parsed = JSON.parse(pendingAsk.inputJson);
          if (parsed.question || parsed.questions) {
            pendingAsk.resolved = true;
            this.pendingAskUserInput.delete(blockKey);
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
    const pendingTodo = this.pendingTodoInput.get(blockKey);
    if (pendingTodo && !pendingTodo.resolved) {
      pendingTodo.inputJson += partialJson;
      if (pendingTodo.inputJson.includes('"todos"')) {
        try {
          const parsed = JSON.parse(pendingTodo.inputJson);
          if (Array.isArray(parsed.todos)) {
            pendingTodo.resolved = true;
            this.pendingTodoInput.delete(blockKey);
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'todo_update',
                toolUseId: pendingTodo.toolUseId,
                parentToolUseId: pendingTodo.parentToolUseId,
                isNested: pendingTodo.isNested,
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
    const pendingTask = this.pendingTaskInput.get(blockKey);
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
      this.pendingTaskInput.delete(blockKey);
      this.classifyToolInput(pendingTask.toolUseId, 'Task', input);
      const isTeammate = Boolean(input?.team_name);
      if (isTeammate) this.teammateTaskToolUseIds.add(pendingTask.toolUseId);
      if (typeof input?.description === 'string') {
        const description = input.description.slice(0, 200);
        if (
          this.backgroundHierarchyToolUseIds.has(pendingTask.toolUseId) ||
          this.classifiedTaskToolUseIds.has(pendingTask.toolUseId)
        ) {
          this.emit({
            status: 'stream',
            result: null,
            streamEvent: {
              eventType: 'task_start',
              agentScope: 'task',
              toolUseId: pendingTask.toolUseId,
              taskId: pendingTask.toolUseId,
              toolName: 'Task',
              taskDescription: description,
              ...(isTeammate ? { isTeammate: true } : {}),
              // Provisional until SDK task_started establishes correlation; privacy
              // is still tagged by this.emit via isPrivateBackground when needed.
              isBackground: false,
              displayLevel: 'primary',
            },
          });
        } else {
          // Hold unclassified Agent/Task descriptions until SDK task_started
          // confirms foreground vs default-background visibility.
          this.pendingTaskDescriptionByToolUseId.delete(pendingTask.toolUseId);
          this.pendingTaskDescriptionByToolUseId.set(pendingTask.toolUseId, {
            description,
            ...(isTeammate ? { isTeammate: true } : {}),
          });
          if (this.pendingTaskDescriptionByToolUseId.size > 64) {
            const oldest = this.pendingTaskDescriptionByToolUseId
              .keys()
              .next().value;
            if (oldest !== undefined) {
              this.pendingTaskDescriptionByToolUseId.delete(oldest);
            }
          }
        }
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
    const pendingGeneric = this.pendingGenericInput.get(blockKey);
    if (pendingGeneric && !pendingGeneric.resolved) {
      if (pendingGeneric.inputJson.length >= GENERIC_INPUT_MAX) {
        pendingGeneric.resolved = true;
        this.pendingGenericInput.delete(blockKey);
        return;
      }
      pendingGeneric.inputJson += partialJson;
      if (
        pendingGeneric.toolName !== 'Bash' &&
        !pendingGeneric.toolName.startsWith('mcp_') &&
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
      pendingGeneric.resolved = true;
      this.pendingGenericInput.delete(blockKey);
      const summary = summarizeToolInput(input);
      if (summary) {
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
    const { parentToolUseId, awaitingClassification } =
      this.resolveSubAgentParent(message);
    if (
      parentToolUseId &&
      parentToolUseId !== this.activeSkillToolUseId &&
      (!this.taskToolUseIds.has(parentToolUseId) || awaitingClassification)
    ) {
      this.queuePendingSubAgentMessage(parentToolUseId, message);
      return;
    }
    this.emitToolProgress({
      eventType: 'tool_progress',
      toolName: message.tool_name,
      toolUseId: message.tool_use_id,
      parentToolUseId,
      isNested: parentToolUseId !== null,
      elapsedSeconds: message.elapsed_time_seconds,
    });
  }

  private capturePendingSubAgentText(taskId: string): void {
    const queue = this.pendingSubAgentMessages.get(taskId);
    if (!queue) return;
    for (const item of queue.items) {
      if (item.message?.type === 'assistant') {
        this.recordSubAgentText(taskId, item.message);
      }
    }
  }

  private isAwaitingSdkClassification(id: string): boolean {
    const queue = this.pendingSubAgentMessages.get(id);
    const hasSdkScopedPending =
      queue?.items.some((item) => Boolean(item.agentId)) ?? false;
    return (
      !this.classifiedTaskToolUseIds.has(id) &&
      (this.toolUseIdToSdkTaskId.has(id) ||
        this.pendingTaskDescriptionByToolUseId.has(id) ||
        hasSdkScopedPending ||
        this.toolCalls.get(id)?.name === 'Agent')
    );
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
      const awaitingSdkClassification = this.isAwaitingSdkClassification(id);
      const hasSdkScopedPending =
        this.pendingSubAgentMessages
          .get(id)
          ?.items.some((item) => Boolean(item.agentId)) ?? false;
      const hasSdkContext =
        this.toolUseIdToSdkTaskId.has(id) || hasSdkScopedPending;
      // Foreground Task completion: synthesize task_notification for confirmed
      // foreground tasks (public) and for unclassified no-SDK Agent calls
      // (private/host-only, preserving captured final text without exposing
      // held descriptions or buffered children to guests/shared traces).
      if (
        this.taskToolUseIds.has(id) &&
        (!awaitingSdkClassification || !hasSdkContext) &&
        !this.backgroundHierarchyToolUseIds.has(id) &&
        !this.backgroundTaskToolUseIds.has(id)
      ) {
        this.log(
          `Synthesizing task_notification for foreground Task ${id.slice(0, 12)}`,
        );
        if (!awaitingSdkClassification) {
          if (!this.classifiedTaskToolUseIds.has(id)) {
            // Legacy foreground Task without SDK task_started: mark classified
            // and drain its legacy buffered children before capturing final text.
            this.classifiedTaskToolUseIds.add(id);
            this.replayPendingSubAgentMessages(id, true);
          }
          this.cleanupTaskTools(id);
        } else if (!this.subAgentFinalTextByTask.has(id)) {
          this.capturePendingSubAgentText(id);
        }
        const captured = this.subAgentFinalTextByTask.get(id);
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
            taskResult: captured?.text,
            ...(captured
              ? {
                  taskResultTotalBytes: captured.totalBytes,
                  taskResultTruncated: captured.truncated,
                }
              : {}),
            ...(awaitingSdkClassification
              ? { isBackground: false, isPrivateBackground: true }
              : {}),
            isSynthetic: true,
            displayLevel: 'primary',
          },
        });
        if (awaitingSdkClassification) {
          this.synthesizedSummaryPrivateNotificationIds.add(id);
        }
        this.subAgentFinalTextByTask.delete(id);
        if (!awaitingSdkClassification) {
          this.subAgentStreamedBlocks.delete(id);
        }
      }
      // A launch summary ends the tool call, but its agent may keep streaming.
      if (
        !this.backgroundHierarchyToolUseIds.has(id) &&
        !awaitingSdkClassification
      ) {
        this.taskToolUseIds.delete(id);
        this.backgroundTaskToolUseIds.delete(id);
      }
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_use_end',
          toolUseId: id,
          ...(awaitingSdkClassification ? { isPrivateBackground: true } : {}),
        },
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
      const isNonTerminalUpdateLaunch =
        message.subtype === 'task_updated' &&
        message.patch?.is_backgrounded === true &&
        !(
          message.patch?.status &&
          SDK_TERMINAL_TASK_STATUSES.has(message.patch.status)
        );
      if (
        (message.subtype === 'task_started' || isNonTerminalUpdateLaunch) &&
        this.isSameRunAlreadySettled(message.task_id, message.run_id)
      ) {
        return true;
      }
      this.startTaskRun(message.task_id, message.run_id, message.tool_use_id);
    }
    // task_started / task_progress — preserve the structured SDK task state.
    if (message.subtype === 'task_started') {
      const effectiveToolUseId = this.resolveTaskToolUseId(message, {
        forStart: true,
      });
      // Keep message.description distinct from message.prompt so proactive
      // visibility never surfaces raw subagent prompts as task titles.
      const desc =
        typeof message.description === 'string' ? message.description : '';
      const logDesc =
        desc || (typeof message.prompt === 'string' ? message.prompt : '');
      const outputFile =
        typeof message.output_file === 'string' && message.output_file.trim()
          ? message.output_file.trim()
          : undefined;
      const isSkippedAtStart =
        message.skip_transcript === true ||
        (!!message.task_id &&
          this.skippedTranscriptSdkTaskIds.has(message.task_id));
      if (message.task_id && !isSkippedAtStart) {
        const priorPending = this.pendingSdkTasks.get(message.task_id);
        const subAgentOwnedAtStart =
          this.isSubAgentOwnedTask(message) ||
          typeof message.parent_task_id === 'string' ||
          this.subAgentOwnedSdkTaskIds.has(message.task_id);
        if (subAgentOwnedAtStart) {
          this.rememberSubAgentOwnedSdkTaskId(message.task_id);
        }
        const taskType =
          typeof message.task_type === 'string' && message.task_type
            ? message.task_type
            : priorPending?.taskType;
        const backgroundedByUpdate =
          priorPending?.backgroundedByUpdate === true;
        const detached =
          priorPending?.detached === true ||
          (backgroundedByUpdate &&
            !subAgentOwnedAtStart &&
            taskType === 'local_bash');
        this.backgroundDrain.taskStarted(
          message.task_id,
          !subAgentOwnedAtStart && !detached,
        );
        // A task started in the background (run_in_background, or Claude
        // Code 2.1.328's level entry before task_started) is a debt the main
        // Agent must sum up, a Bash included: only a foreground task moved to
        // the background later (task_updated) is detached.
        this.pendingSdkTasks.set(message.task_id, {
          description: desc || priorPending?.description || '',
          taskType,
          ...(outputFile || priorPending?.outputFile
            ? { outputFile: outputFile || priorPending?.outputFile }
            : {}),
          detached,
          ...(backgroundedByUpdate ? { backgroundedByUpdate: true } : {}),
          launchedBySubAgent: subAgentOwnedAtStart,
        });
        this.log(
          `[pending-tasks] +${message.task_id.slice(0, 12)} (${shorten(logDesc, 60)}) → ${this.pendingSdkTasks.size} pending`,
        );
        this.recordStartedTaskBackground(message);
      } else if (message.task_id && isSkippedAtStart) {
        this.rememberSkippedTranscriptSdkTaskId(message.task_id);
        this.pendingSdkTasks.delete(message.task_id);
        this.backgroundDrain.markNonBlocking(message.task_id);
      }
      const bashCommand = this.bashCommandsByToolUseId.get(effectiveToolUseId);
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
        this.subAgentOwnedSdkTaskIds.has(message.task_id) ||
        privateParent;
      if (subAgentOwned && message.task_id) {
        this.rememberSubAgentOwnedSdkTaskId(message.task_id);
        this.backgroundDrain.markNonBlocking(message.task_id);
        const startedPending = this.pendingSdkTasks.get(message.task_id);
        if (startedPending) startedPending.launchedBySubAgent = true;
      }
      if (
        privateParent ||
        (this.activeBackgroundAgents.size > 0 &&
          (message.owned_by_subagent === true || message.spawn_depth >= 2))
      ) {
        this.markNestedBackground(effectiveToolUseId);
      }
      const isAmbientOrSkipped =
        message.skip_transcript === true ||
        message.ambient === true ||
        (!!message.task_id && this.hiddenTaskIds.has(message.task_id));
      if (message.task_id && (subAgentOwned || isAmbientOrSkipped)) {
        this.rememberHiddenTaskId(message.task_id);
      }
      const isBgTask =
        !subAgentOwned &&
        !isAmbientOrSkipped &&
        (this.taskRanInBackground.get(message.task_id) === true ||
          this.backgroundTaskToolUseIds.has(effectiveToolUseId) ||
          message.task_type === 'local_workflow' ||
          isMonitorTask);
      // A background task launched by a foreground subagent is not eligible
      // for a top-level task row or completion toast, but must still be marked
      // nested + private so its description/prompt never leak to guests.
      if (
        subAgentOwned &&
        (message.is_backgrounded === true ||
          this.taskRanInBackground.get(message.task_id) === true ||
          this.backgroundTaskToolUseIds.has(effectiveToolUseId) ||
          message.task_type === 'local_workflow' ||
          isMonitorTask)
      ) {
        this.markNestedBackground(effectiveToolUseId);
      }
      if (subAgentOwned || isAmbientOrSkipped) {
        this.backgroundTaskToolUseIds.delete(effectiveToolUseId);
        this.activeBackgroundAgents.delete(effectiveToolUseId);
      }
      if (isAmbientOrSkipped) {
        // Hidden ambient/skip_transcript tasks are excluded from the task list
        // (isBgTask = false) but must stay private even without prior tool input.
        this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
      }
      if (isBgTask) {
        this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
        this.backgroundTaskToolUseIds.add(effectiveToolUseId);
        // Do not overwrite taskRanInBackground here: foreground local_workflow
        // and monitor_* starts without is_backgrounded or level membership
        // intentionally keep task_notification.isBackground=false (no toast).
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
      this.classifiedTaskToolUseIds.add(effectiveToolUseId);
      this.synthesizedSummaryPrivateNotificationIds.delete(effectiveToolUseId);
      const heldDesc =
        this.pendingTaskDescriptionByToolUseId.get(effectiveToolUseId);
      this.pendingTaskDescriptionByToolUseId.delete(effectiveToolUseId);
      this.emitStreamEvent({
        eventType: 'task_start',
        agentScope: 'task',
        taskId: effectiveToolUseId,
        ...(sdkTaskId ? { sdkTaskId } : {}),
        toolUseId: effectiveToolUseId,
        taskDescription: desc || heldDesc?.description || '',
        ...(heldDesc?.isTeammate ? { isTeammate: true } : {}),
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
      this.replayPendingSubAgentMessages(
        effectiveToolUseId,
        false,
        typeof message.tool_use_id === 'string' &&
          message.tool_use_id !== effectiveToolUseId
          ? message.tool_use_id
          : undefined,
      );
      return true;
    }
    if (message.subtype === 'task_progress') {
      // Suppress stale progress for already-settled tasks so neither the host
      // snapshot nor Web reducer reopens a completed card back to running.
      if (
        message.task_id &&
        (this.terminalPatchIds.has(message.task_id) ||
          (!this.sdkTaskIdToToolUseId.has(message.task_id) &&
            this.completedSdkTaskToPublicId.has(message.task_id)))
      ) {
        return true;
      }
      const effectiveToolUseId = this.resolveTaskToolUseId(message);
      const pending = this.pendingSdkTasks.get(message.task_id);
      const isHidden =
        message.skip_transcript === true ||
        message.ambient === true ||
        (!!message.task_id && this.hiddenTaskIds.has(message.task_id));
      const knownBackground =
        this.lastBackgroundLevelTaskIds.has(message.task_id) ||
        this.taskRanInBackground.get(message.task_id) === true ||
        (!!message.tool_use_id &&
          (this.backgroundTaskToolUseIds.has(message.tool_use_id) ||
            this.backgroundRequestedBashToolUseIds.has(message.tool_use_id)));
      const parentId =
        (message.parent_task_id &&
          (this.sdkTaskIdToToolUseId.get(message.parent_task_id) ??
            this.completedSdkTaskToPublicId.get(message.parent_task_id))) ||
        message.parent_task_id;
      const privateParent =
        (parentId && this.backgroundHierarchyToolUseIds.has(parentId)) ||
        (message.parent_tool_use_id &&
          this.backgroundHierarchyToolUseIds.has(message.parent_tool_use_id)) ||
        this.nestedBackgroundToolUseIds.has(effectiveToolUseId);
      const subAgentOwned =
        pending?.launchedBySubAgent === true ||
        this.isSubAgentOwnedTask(message) ||
        typeof message.parent_task_id === 'string' ||
        this.subAgentOwnedSdkTaskIds.has(message.task_id) ||
        Boolean(privateParent);
      if (subAgentOwned && message.task_id) {
        this.rememberSubAgentOwnedSdkTaskId(message.task_id);
        this.backgroundDrain.markNonBlocking(message.task_id);
        if (pending) pending.launchedBySubAgent = true;
      }
      if (message.skip_transcript === true && message.task_id) {
        this.rememberSkippedTranscriptSdkTaskId(message.task_id);
        this.backgroundDrain.markNonBlocking(message.task_id);
        this.pendingSdkTasks.delete(message.task_id);
      }
      const hiddenProgress = isHidden || subAgentOwned;
      if (hiddenProgress && message.task_id) {
        this.rememberHiddenTaskId(message.task_id);
      }
      const retractProvisionalProgress =
        hiddenProgress && this.backgroundTaskToolUseIds.has(effectiveToolUseId);
      if (retractProvisionalProgress) {
        this.backgroundTaskToolUseIds.delete(effectiveToolUseId);
        this.activeBackgroundAgents.delete(effectiveToolUseId);
        if (message.task_id) this.recordTaskBackground(message.task_id, false);
      }
      if (
        privateParent ||
        (subAgentOwned &&
          (knownBackground ||
            retractProvisionalProgress ||
            this.activeBackgroundAgents.size > 0))
      ) {
        this.markNestedBackground(effectiveToolUseId);
      } else if (knownBackground || isHidden) {
        this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
      }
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
      if (retractProvisionalProgress && sdkTaskId) {
        this.emitStreamEvent({
          eventType: 'task_updated',
          agentScope: 'task',
          taskId: effectiveToolUseId,
          toolUseId: effectiveToolUseId,
          sdkTaskId,
          isBackground: false,
          isPrivateBackground: true,
          displayLevel: 'detail',
        });
      }
      const unclassifiedProgress =
        !this.classifiedTaskToolUseIds.has(effectiveToolUseId) &&
        !this.backgroundHierarchyToolUseIds.has(effectiveToolUseId);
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
        // Keep unclassified progress (arriving before task_started) owner-only
        // until foreground vs background visibility is confirmed.
        ...(unclassifiedProgress ? { isPrivateBackground: true } : {}),
        displayLevel: 'primary',
      });
      return true;
    }
    if (message.subtype === 'task_updated') {
      const patchStatus = message.patch?.status;
      const isTerminalPatchStatus = Boolean(
        patchStatus && SDK_TERMINAL_TASK_STATUSES.has(patchStatus),
      );
      const isNonTerminalBgLaunch =
        message.patch?.is_backgrounded === true && !isTerminalPatchStatus;
      const sameRunAlreadySettled = this.isSameRunAlreadySettled(
        message.task_id,
        message.run_id,
      );
      const taskAlreadySettledNoRunId =
        message.run_id === undefined &&
        Boolean(message.task_id) &&
        !isNonTerminalBgLaunch &&
        (this.terminalPatchIds.has(message.task_id) ||
          this.notifiedSdkTaskIds.has(message.task_id) ||
          (!this.sdkTaskIdToToolUseId.has(message.task_id) &&
            this.completedSdkTaskToPublicId.has(message.task_id)));
      const hasNonTerminalStatusPatch =
        typeof patchStatus === 'string' &&
        patchStatus.length > 0 &&
        !isTerminalPatchStatus;
      if (
        (sameRunAlreadySettled &&
          (isNonTerminalBgLaunch || hasNonTerminalStatusPatch)) ||
        (taskAlreadySettledNoRunId && hasNonTerminalStatusPatch)
      ) {
        // Ignore a delayed is_backgrounded promotion or nonterminal status
        // patch (e.g. status: 'running' / 'pending') for an already-settled
        // run so neither the host registry nor Web reducer can reopen it.
        return true;
      }
      const existingMapped = this.sdkTaskIdToToolUseId.get(message.task_id);
      const effectiveToolUseId = this.resolveTaskToolUseId(message, {
        forStart:
          isNonTerminalBgLaunch &&
          !sameRunAlreadySettled &&
          (!existingMapped || this.retiredPublicTaskIds.has(existingMapped)),
      });
      if (isNonTerminalBgLaunch && message.task_id) {
        this.terminalPatchIds.delete(message.task_id);
      }
      const pending = this.pendingSdkTasks.get(message.task_id);
      const parentId =
        (message.parent_task_id &&
          (this.sdkTaskIdToToolUseId.get(message.parent_task_id) ??
            this.completedSdkTaskToPublicId.get(message.parent_task_id))) ||
        message.parent_task_id;
      const privateParent =
        (parentId && this.backgroundHierarchyToolUseIds.has(parentId)) ||
        (message.parent_tool_use_id &&
          this.backgroundHierarchyToolUseIds.has(message.parent_tool_use_id)) ||
        this.nestedBackgroundToolUseIds.has(effectiveToolUseId);
      const subAgentOwned =
        pending?.launchedBySubAgent === true ||
        this.isSubAgentOwnedTask(message) ||
        typeof message.parent_task_id === 'string' ||
        this.subAgentOwnedSdkTaskIds.has(message.task_id) ||
        Boolean(privateParent);
      const hidden =
        subAgentOwned ||
        this.hiddenTaskIds.has(message.task_id) ||
        message.skip_transcript === true ||
        message.ambient === true;
      if (subAgentOwned && message.task_id) {
        this.rememberSubAgentOwnedSdkTaskId(message.task_id);
        this.backgroundDrain.markNonBlocking(message.task_id);
        if (pending) pending.launchedBySubAgent = true;
      }
      if (message.skip_transcript === true && message.task_id) {
        this.rememberSkippedTranscriptSdkTaskId(message.task_id);
        this.backgroundDrain.markNonBlocking(message.task_id);
        this.pendingSdkTasks.delete(message.task_id);
      }
      if (hidden && message.task_id) {
        this.rememberHiddenTaskId(message.task_id);
        this.backgroundTaskToolUseIds.delete(effectiveToolUseId);
        this.activeBackgroundAgents.delete(effectiveToolUseId);
      }
      if (message.task_id && message.patch?.is_backgrounded === true) {
        this.recordTaskBackground(message.task_id, !hidden);
      }
      const incomingTaskType =
        typeof message.task_type === 'string' && message.task_type
          ? message.task_type
          : undefined;
      const learnedTaskType = Boolean(
        incomingTaskType && (!pending || !pending.taskType),
      );
      if (pending && incomingTaskType && !pending.taskType) {
        pending.taskType = incomingTaskType;
      }
      if (
        message.patch?.is_backgrounded === true &&
        !hidden &&
        message.task_id
      ) {
        if (pending) {
          pending.backgroundedByUpdate = true;
          if (pending.taskType === 'local_bash') {
            this.detachBackgroundBash(message.task_id, pending);
          } else {
            this.backgroundDrain.markBackground(message.task_id);
          }
        } else if (isNonTerminalBgLaunch) {
          const launchDesc =
            typeof message.patch?.description === 'string'
              ? message.patch.description
              : '';
          const isDetachedBash = incomingTaskType === 'local_bash';
          this.pendingSdkTasks.set(message.task_id, {
            description: launchDesc,
            taskType: incomingTaskType,
            detached: isDetachedBash,
            backgroundedByUpdate: true,
            launchedBySubAgent: false,
          });
          if (isDetachedBash) {
            this.backgroundDrain.markNonBlocking(message.task_id);
          } else {
            this.backgroundDrain.taskStarted(message.task_id, true);
            this.backgroundDrain.markBackground(message.task_id);
          }
        }
      } else if (
        pending &&
        !hidden &&
        message.task_id &&
        pending.backgroundedByUpdate &&
        !pending.detached &&
        pending.taskType === 'local_bash'
      ) {
        this.detachBackgroundBash(message.task_id, pending);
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
      const knownBackground =
        this.lastBackgroundLevelTaskIds.has(message.task_id) ||
        this.taskRanInBackground.get(message.task_id) === true ||
        (!!message.tool_use_id &&
          (this.backgroundTaskToolUseIds.has(message.tool_use_id) ||
            this.backgroundRequestedBashToolUseIds.has(message.tool_use_id)));
      if (
        privateParent ||
        (subAgentOwned &&
          (knownBackground ||
            message.patch?.is_backgrounded === true ||
            this.activeBackgroundAgents.size > 0))
      ) {
        this.markNestedBackground(effectiveToolUseId);
      } else if (knownBackground || hidden) {
        this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
      }
      const becameBackground =
        message.patch?.is_backgrounded === true && !hidden;
      if (becameBackground) {
        this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
        this.classifiedTaskToolUseIds.add(effectiveToolUseId);
        this.synthesizedSummaryPrivateNotificationIds.delete(
          effectiveToolUseId,
        );
        if (SUB_AGENT_TASK_TYPES.has(pending?.taskType ?? message.task_type))
          this.activeBackgroundAgents.add(effectiveToolUseId);
      } else if (
        learnedTaskType &&
        !hidden &&
        SUB_AGENT_TASK_TYPES.has(incomingTaskType!) &&
        this.backgroundHierarchyToolUseIds.has(effectiveToolUseId)
      ) {
        this.activeBackgroundAgents.add(effectiveToolUseId);
      }
      let hadTaskToolOnTerminalPatch = false;
      if (patchStatus && SDK_TERMINAL_TASK_STATUSES.has(patchStatus)) {
        this.activeBackgroundAgents.delete(effectiveToolUseId);
        this.backgroundTaskToolUseIds.delete(effectiveToolUseId);
        if (message.task_id) {
          this.rememberTerminalPatchId(message.task_id);
          this.rememberCompletedSdkTask(message.task_id, effectiveToolUseId);
          this.sdkTaskIdToToolUseId.delete(message.task_id);
        }
        this.toolUseIdToSdkTaskId.delete(effectiveToolUseId);
        hadTaskToolOnTerminalPatch =
          this.taskToolUseIds.delete(effectiveToolUseId);
        this.subAgentStreamedBlocks.delete(effectiveToolUseId);
        this.cleanupTaskTools(effectiveToolUseId);
        this.retirePublicTaskId(effectiveToolUseId);
      }
      const bashCommand = this.bashCommandsByToolUseId.get(effectiveToolUseId);
      const explicitPatchOutputFile =
        typeof message.patch?.output_file === 'string' &&
        message.patch.output_file.trim()
          ? message.patch.output_file.trim()
          : undefined;
      if (explicitPatchOutputFile && pending) {
        pending.outputFile = explicitPatchOutputFile;
      }
      const isTrackedBackground =
        becameBackground ||
        (!hidden &&
          (this.backgroundTaskToolUseIds.has(effectiveToolUseId) ||
            this.backgroundHierarchyToolUseIds.has(effectiveToolUseId)));
      const patchOutputFile =
        (isTrackedBackground ? explicitPatchOutputFile : undefined) ??
        (becameBackground ? pending?.outputFile : undefined);
      const sanitizedPatch =
        message.patch &&
        typeof message.patch === 'object' &&
        'output_file' in message.patch
          ? (() => {
              const { output_file: _stripped, ...rest } = message.patch;
              return rest;
            })()
          : message.patch;
      const unclassifiedUpdate =
        !this.classifiedTaskToolUseIds.has(effectiveToolUseId) &&
        !this.backgroundHierarchyToolUseIds.has(effectiveToolUseId);
      const effectiveTaskType =
        pending?.taskType ||
        (typeof message.task_type === 'string' && message.task_type
          ? message.task_type
          : undefined);
      const isTerminalPatch = Boolean(
        patchStatus && SDK_TERMINAL_TASK_STATUSES.has(patchStatus),
      );
      const terminalCaptured = isTerminalPatch
        ? this.subAgentFinalTextByTask.get(effectiveToolUseId)
        : undefined;
      this.emitStreamEvent({
        eventType: 'task_updated',
        agentScope: 'task',
        taskId: effectiveToolUseId,
        ...(sdkTaskId ? { sdkTaskId } : {}),
        toolUseId: effectiveToolUseId,
        ...((becameBackground || isTerminalPatch || learnedTaskType) &&
        effectiveTaskType
          ? { taskType: effectiveTaskType }
          : {}),
        ...(becameBackground && pending?.description
          ? { taskDescription: pending.description }
          : {}),
        ...(patchOutputFile ? { outputFile: patchOutputFile } : {}),
        ...(hidden || message.patch?.is_backgrounded === true
          ? { isBackground: becameBackground }
          : {}),
        ...(unclassifiedUpdate ? { isPrivateBackground: true } : {}),
        ...(becameBackground && bashCommand
          ? { toolInput: { command: bashCommand } }
          : {}),
        ...(terminalCaptured
          ? {
              taskResult: terminalCaptured.text,
              taskResultTotalBytes: terminalCaptured.totalBytes,
              taskResultTruncated: terminalCaptured.truncated,
            }
          : {}),
        taskPatch: sanitizedPatch,
        summary: message.patch?.error || message.patch?.description,
        displayLevel: 'detail',
      });
      if (hadTaskToolOnTerminalPatch) {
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
      if (patchStatus && SDK_TERMINAL_TASK_STATUSES.has(patchStatus)) {
        this.pruneClassificationSets();
      }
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
        run_id?: string | number;
        task_type?: string;
        description?: string;
        parent_task_id?: string;
        owned_by_subagent?: boolean;
        ambient?: boolean;
        skip_transcript?: boolean;
        spawn_depth?: number;
        tool_use_id?: string;
      };
      const rawTasks: LevelTask[] = Array.isArray(message.tasks)
        ? (message.tasks as unknown[]).filter(
            (task): task is LevelTask =>
              typeof task === 'object' &&
              task !== null &&
              typeof (task as LevelTask).task_id === 'string',
          )
        : [];
      const tasks: LevelTask[] = [];
      const staleLevelTaskIds = new Set<string>();
      for (const task of rawTasks) {
        if (task.run_id !== undefined) {
          if (this.isStaleRun(task.task_id, task.run_id)) {
            staleLevelTaskIds.add(task.task_id);
            continue;
          }
          if (this.isSameRunAlreadySettled(task.task_id, task.run_id)) {
            staleLevelTaskIds.add(task.task_id);
            continue;
          }
          this.startTaskRun(task.task_id, task.run_id, task.tool_use_id);
        } else if (
          this.terminalPatchIds.has(task.task_id) ||
          this.notifiedSdkTaskIds.has(task.task_id)
        ) {
          // Stale level entry without run_id for a task already settled by a
          // terminal patch or task_notification: mark the snapshot stale and
          // exclude from pendingSdkTasks, lastBackgroundLevelTaskIds, and drain.
          staleLevelTaskIds.add(task.task_id);
          continue;
        }
        tasks.push(task);
      }
      const snapshotIsStale = staleLevelTaskIds.size > 0;
      const nextIds = new Set(tasks.map((task) => task.task_id));
      for (const previousId of this.lastBackgroundLevelTaskIds) {
        if (snapshotIsStale) {
          if (
            !this.terminalPatchIds.has(previousId) &&
            !this.notifiedSdkTaskIds.has(previousId)
          ) {
            nextIds.add(previousId);
          }
          continue;
        }
        if (!nextIds.has(previousId)) {
          const prevPending = this.pendingSdkTasks.get(previousId);
          this.pendingSdkTasks.delete(previousId);
          const publicId = this.sdkTaskIdToToolUseId.get(previousId);
          if (publicId)
            this.completeBackgroundTool(
              previousId,
              publicId,
              prevPending?.taskType,
            );
        }
      }
      this.lastBackgroundLevelTaskIds = nextIds;
      for (const task of tasks) {
        const existing = this.pendingSdkTasks.get(task.task_id);
        const launchedBySubAgent =
          typeof task.parent_task_id === 'string' ||
          this.isSubAgentOwnedTask(task) ||
          this.subAgentOwnedSdkTaskIds.has(task.task_id);
        const isSkippedTranscript =
          task.skip_transcript === true ||
          this.skippedTranscriptSdkTaskIds.has(task.task_id);
        const isHiddenFromLevel =
          existing?.launchedBySubAgent === true ||
          launchedBySubAgent ||
          this.hiddenTaskIds.has(task.task_id) ||
          task.ambient === true ||
          isSkippedTranscript;
        if (launchedBySubAgent) {
          this.rememberSubAgentOwnedSdkTaskId(task.task_id);
          this.backgroundDrain.markNonBlocking(task.task_id);
        }
        if (isSkippedTranscript) {
          this.rememberSkippedTranscriptSdkTaskId(task.task_id);
          this.backgroundDrain.markNonBlocking(task.task_id);
          this.pendingSdkTasks.delete(task.task_id);
        }
        if (isHiddenFromLevel) {
          this.rememberHiddenTaskId(task.task_id);
        }
        const alreadySettled =
          this.terminalPatchIds.has(task.task_id) ||
          this.notifiedSdkTaskIds.has(task.task_id);
        // When a visible level-only task supplies tool_use_id without a prior
        // task_started, bind its public ID immediately so it appears in the API.
        // Level entries without tool_use_id wait for task_started to supply it.
        const publicId = alreadySettled
          ? undefined
          : (this.sdkTaskIdToToolUseId.get(task.task_id) ??
            (!isHiddenFromLevel && task.tool_use_id
              ? this.resolveTaskToolUseId({
                  task_id: task.task_id,
                  tool_use_id: task.tool_use_id,
                })
              : undefined));
        // If an earlier visible level published this task before the SDK
        // classified it as hidden (ambient, skip_transcript, or subagent-owned),
        // retract the provisional top-level row immediately.
        const retractProvisional =
          Boolean(publicId) &&
          isHiddenFromLevel &&
          this.backgroundTaskToolUseIds.has(publicId!);
        // recordTaskBackground also updates the tool ID set, so detect the
        // transition first. A level received before task_started has no ID yet.
        const promote =
          publicId &&
          (!this.backgroundTaskToolUseIds.has(publicId) ||
            !this.classifiedTaskToolUseIds.has(publicId)) &&
          !isHiddenFromLevel;
        const newlyTyped =
          Boolean(publicId) &&
          !promote &&
          !isHiddenFromLevel &&
          this.backgroundTaskToolUseIds.has(publicId!) &&
          typeof task.task_type === 'string' &&
          task.task_type.length > 0 &&
          !existing?.taskType;
        if (!alreadySettled)
          this.recordTaskBackground(task.task_id, !isHiddenFromLevel);
        if (publicId && retractProvisional) {
          this.backgroundTaskToolUseIds.delete(publicId);
          this.activeBackgroundAgents.delete(publicId);
          if (launchedBySubAgent) {
            this.markNestedBackground(publicId);
          } else {
            this.backgroundHierarchyToolUseIds.add(publicId);
          }
          this.emitStreamEvent({
            eventType: 'task_updated',
            agentScope: 'task',
            taskId: publicId,
            toolUseId: publicId,
            sdkTaskId: task.task_id,
            isBackground: false,
            isPrivateBackground: true,
            displayLevel: 'detail',
          });
        } else if (publicId && promote) {
          this.backgroundHierarchyToolUseIds.add(publicId);
          this.classifiedTaskToolUseIds.add(publicId);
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
            ...(existing?.outputFile
              ? { outputFile: existing.outputFile }
              : {}),
            isBackground: true,
            taskPatch: { is_backgrounded: true },
            ...(command ? { toolInput: { command } } : {}),
            displayLevel: 'detail',
          });
          this.replayPendingSubAgentMessages(publicId);
        } else if (publicId && newlyTyped) {
          if (SUB_AGENT_TASK_TYPES.has(task.task_type!)) {
            this.activeBackgroundAgents.add(publicId);
          }
          this.emitStreamEvent({
            eventType: 'task_updated',
            agentScope: 'task',
            taskId: publicId,
            toolUseId: publicId,
            sdkTaskId: task.task_id,
            taskType: task.task_type,
            ...(task.description ? { taskDescription: task.description } : {}),
            isBackground: true,
            displayLevel: 'detail',
          });
        }
        if (!isSkippedTranscript) {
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
            if (
              existing.backgroundedByUpdate &&
              !existing.detached &&
              existing.taskType === 'local_bash'
            ) {
              this.detachBackgroundBash(task.task_id, existing);
            }
          }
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
    const sameMessage =
      previous !== undefined &&
      messageId !== undefined &&
      previous.messageId === messageId;
    const textBytes = Buffer.byteLength(text, 'utf8');
    const totalBytes = sameMessage
      ? previous.totalBytes + 1 + textBytes
      : textBytes;
    const joined = sameMessage ? `${previous.text}\n${text}` : text;
    const truncated =
      (sameMessage && previous.truncated) ||
      joined.length > SUB_AGENT_RESULT_MAX_CHARS;
    // Re-insert so Map order tracks recency for the size bound below.
    this.subAgentFinalTextByTask.delete(taskToolUseId);
    this.subAgentFinalTextByTask.set(taskToolUseId, {
      messageId,
      text:
        joined.length > SUB_AGENT_RESULT_MAX_CHARS
          ? `${joined.slice(0, SUB_AGENT_RESULT_MAX_CHARS)}…`
          : joined,
      totalBytes,
      truncated,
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
    const { parentToolUseId: msgParentToolUseId, awaitingClassification } =
      this.resolveSubAgentParent(message);
    if (
      msgParentToolUseId &&
      !this.retiredPublicTaskIds.has(msgParentToolUseId) &&
      message.type === 'assistant'
    ) {
      const content = message.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_use' && typeof block.id === 'string') {
            this.subAgentToolUseIds.add(block.id);
          }
        }
      }
    }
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
        const streamed = this.subAgentStreamedBlocks.get(msgParentToolUseId);
        for (const block of subContent) {
          if (block.type === 'thinking' && block.thinking) {
            if (streamed && streamed.thinkingCount > 0) {
              streamed.thinkingCount--;
            } else {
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
          }
          if (block.type === 'text' && block.text) {
            if (streamed && streamed.textCount > 0) {
              streamed.textCount--;
            } else {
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
          }
          if (block.type === 'tool_use' && block.id) {
            if (block.name) {
              this.classifyToolInput(block.id, block.name, block.input);
              if (this.backgroundHierarchyToolUseIds.has(block.id)) {
                this.markNestedBackground(block.id);
              }
            }
            const deferAgentSummary =
              (block.name === 'Agent' || block.name === 'Task') &&
              !this.classifiedTaskToolUseIds.has(block.id) &&
              !this.backgroundHierarchyToolUseIds.has(block.id);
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
                ...(deferAgentSummary
                  ? {}
                  : { toolInputSummary: summarizeToolInput(block.input) }),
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
            if (
              this.activeNestedToolByParent.get(msgParentToolUseId)
                ?.toolUseId === block.tool_use_id
            ) {
              this.activeNestedToolByParent.delete(msgParentToolUseId);
            }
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
      const failedBackgroundLaunch =
        isError &&
        backgroundResult &&
        !this.toolUseIdToSdkTaskId.has(block.tool_use_id);
      if (backgroundResult) {
        this.backgroundHierarchyToolUseIds.add(block.tool_use_id);
        if (
          !isError &&
          (toolName === 'Agent' ||
            toolName === 'Task' ||
            structured?.isAsync === true)
        )
          this.activeBackgroundAgents.add(block.tool_use_id);
      }
      if (failedBackgroundLaunch) {
        this.activeBackgroundAgents.delete(block.tool_use_id);
        this.backgroundRequestedBashToolUseIds.delete(block.tool_use_id);
        this.backgroundTaskToolUseIds.delete(block.tool_use_id);
        this.bashCommandsByToolUseId.delete(block.tool_use_id);
        this.workflowRunsByToolUseId.delete(block.tool_use_id);
      }
      const resultText = launched
        ? toolName === 'Monitor'
          ? 'Monitor started'
          : 'Command running in background'
        : backgroundResult && !failedBackgroundLaunch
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
      const failedPreStartTaskLaunch =
        isError &&
        !this.toolUseIdToSdkTaskId.has(block.tool_use_id) &&
        (this.taskToolUseIds.has(block.tool_use_id) ||
          this.teammateTaskToolUseIds.has(block.tool_use_id));
      if (failedPreStartTaskLaunch) {
        this.cleanupTaskTools(block.tool_use_id);
        this.taskToolUseIds.delete(block.tool_use_id);
        this.teammateTaskToolUseIds.delete(block.tool_use_id);
        this.subAgentFinalTextByTask.delete(block.tool_use_id);
        this.pendingTaskDescriptionByToolUseId.delete(block.tool_use_id);
        const failLabel = failedBackgroundLaunch
          ? 'Background task launch failed'
          : 'Task launch failed';
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'task_notification',
            agentScope: 'task',
            taskId: block.tool_use_id,
            toolUseId: block.tool_use_id,
            taskStatus: 'failed',
            // Keep raw tool error text on tool_result (which proactive
            // visibility strips) rather than taskSummary/summary.
            taskSummary: failLabel,
            summary: failLabel,
            isBackground: failedBackgroundLaunch,
            isSynthetic: true,
            displayLevel: 'primary',
          },
        });
        this.emit({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'tool_use_end',
            toolUseId: block.tool_use_id,
          },
        });
        if (this.activeTopLevelToolUseId === block.tool_use_id) {
          this.activeTopLevelToolUseId = null;
        }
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
    pendingMap: Map<string, { toolUseId: string; resolved: boolean }>,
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
        const cmd = redactInlineSecrets(
          ((block.input as Record<string, unknown>).command as string).trim(),
        ).slice(0, 4000);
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
          const description =
            typeof taskInput.description === 'string'
              ? taskInput.description
              : undefined;
          if (
            this.backgroundHierarchyToolUseIds.has(block.id) ||
            this.classifiedTaskToolUseIds.has(block.id)
          ) {
            this.emit({
              status: 'stream',
              result: null,
              streamEvent: {
                eventType: 'task_start',
                agentScope: 'task',
                taskId: block.id,
                toolUseId: block.id,
                toolName: 'Task',
                taskDescription: description,
                isTeammate: true,
                isBackground: false,
                displayLevel: 'primary',
              },
            });
          } else {
            this.pendingTaskDescriptionByToolUseId.set(block.id, {
              description,
              isTeammate: true,
            });
          }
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
            // Provisional plan preview until SDK task_started confirms correlation;
            // privacy is still tagged via isPrivateBackground.
            isBackground: false,
            workflowName: workflowRun.workflowName,
            taskDescription: workflowRun.summary,
            workflowRun,
            displayLevel: 'primary',
          },
        });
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

    // Fallback: extract TodoWrite todos from complete assistant message (main agent only)
    if (!isSubAgent) {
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
                  toolUseId: block.id,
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
    }

    // Clear main-agent pending trackers to avoid memory leaks without
    // clobbering concurrent sub-agent blocks.
    this.clearMainPendingInputs();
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
    parent_task_id?: string;
    parent_tool_use_id?: string;
    owned_by_subagent?: boolean;
    spawn_depth?: number;
    status: string;
    summary: string;
    output_file?: string;
    usage?: any;
    skip_transcript?: boolean;
    ambient?: boolean;
    reason?: string;
  }): void {
    if (this.isStaleRun(message.task_id, message.run_id)) return;
    // Record the run identity on terminal-first notifications (and advance
    // across a newer run_id rollover) before checking notifiedSdkTaskIds so
    // delayed task_started / background_tasks_changed for the same run cannot
    // spawn a phantom running task.
    if (message.task_id && message.run_id !== undefined) {
      this.startTaskRun(message.task_id, message.run_id, message.tool_use_id);
    }
    // Ignore duplicate task_notification for an already-notified run so a
    // repeated foreground completion cannot default to background after the
    // first notification consumed its classification flags.
    if (message.task_id && this.notifiedSdkTaskIds.has(message.task_id)) {
      return;
    }
    this.terminalPatchIds.delete(message.task_id);
    // SDK 0.3.354+ emits `unfinished_at_resume` when a resumed CLI closes a
    // transcript task that lacked an end record and explicitly starts no
    // follow-up turn for it; creating a completion debt would stall the turn.
    const parentId =
      (message.parent_task_id &&
        (this.sdkTaskIdToToolUseId.get(message.parent_task_id) ??
          this.completedSdkTaskToPublicId.get(message.parent_task_id))) ||
      message.parent_task_id;
    const privateParent =
      (parentId && this.backgroundHierarchyToolUseIds.has(parentId)) ||
      (message.parent_tool_use_id &&
        this.backgroundHierarchyToolUseIds.has(message.parent_tool_use_id));
    const subAgentOwned =
      this.subAgentOwnedSdkTaskIds.delete(message.task_id) ||
      this.pendingSdkTasks.get(message.task_id)?.launchedBySubAgent === true ||
      this.isSubAgentOwnedTask(message) ||
      typeof message.parent_task_id === 'string' ||
      Boolean(privateParent);
    const hidden = this.hiddenTaskIds.delete(message.task_id);
    if (
      subAgentOwned ||
      hidden ||
      message.ambient === true ||
      message.skip_transcript === true ||
      message.reason === 'unfinished_at_resume'
    ) {
      this.backgroundDrain.markNonBlocking(message.task_id);
    }
    this.backgroundDrain.taskNotification(message.task_id);
    const isBackground =
      this.takeNotificationIsBackground(message) && !hidden && !subAgentOwned;
    this.settlePendingSdkTask(
      message.task_id,
      `task_notification:${message.status}`,
    );
    const effectiveToolUseId = this.resolveTaskToolUseId(message);
    const hadPriorStart = this.classifiedTaskToolUseIds.has(effectiveToolUseId);
    if (isBackground) {
      this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
    } else if (
      privateParent ||
      (subAgentOwned &&
        (this.activeBackgroundAgents.size > 0 ||
          !hadPriorStart ||
          this.backgroundTaskToolUseIds.has(effectiveToolUseId)))
    ) {
      this.markNestedBackground(effectiveToolUseId);
    } else if (
      hidden ||
      message.ambient === true ||
      message.skip_transcript === true
    ) {
      this.backgroundHierarchyToolUseIds.add(effectiveToolUseId);
      if (
        this.backgroundTaskToolUseIds.has(effectiveToolUseId) &&
        typeof message.task_id === 'string' &&
        message.task_id
      ) {
        this.emitStreamEvent({
          eventType: 'task_updated',
          agentScope: 'task',
          taskId: effectiveToolUseId,
          toolUseId: effectiveToolUseId,
          sdkTaskId: message.task_id,
          isBackground: false,
          isPrivateBackground: true,
          displayLevel: 'detail',
        });
      }
    }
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
    const capturedResult = this.subAgentFinalTextByTask.get(effectiveToolUseId);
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
        taskResult: capturedResult?.text,
        ...(capturedResult
          ? {
              taskResultTotalBytes: capturedResult.totalBytes,
              taskResultTruncated: capturedResult.truncated,
            }
          : {}),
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
    this.subAgentStreamedBlocks.delete(effectiveToolUseId);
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
    // Clean up the mapping entry, retaining a bounded completed-run lookup so
    // late task_progress/task_updated frames stay bound to this private ID.
    this.rememberCompletedSdkTask(message.task_id, effectiveToolUseId);
    this.rememberNotifiedSdkTaskId(message.task_id);
    this.sdkTaskIdToToolUseId.delete(message.task_id);
    this.toolUseIdToSdkTaskId.delete(effectiveToolUseId);
    this.activeBackgroundAgents.delete(effectiveToolUseId);
    this.retirePublicTaskId(effectiveToolUseId);
    this.pruneClassificationSets();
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
    ambient?: boolean;
    skip_transcript?: boolean;
  }): void {
    const isHidden =
      message.ambient === true ||
      message.skip_transcript === true ||
      this.hiddenTaskIds.has(message.task_id) ||
      this.subAgentOwnedSdkTaskIds.has(message.task_id);
    const mappedPublicId = this.sdkTaskIdToToolUseId.get(message.task_id);
    this.recordTaskBackground(
      message.task_id,
      !isHidden &&
        (message.is_backgrounded === true ||
          this.lastBackgroundLevelTaskIds.has(message.task_id) ||
          (!!mappedPublicId &&
            (this.backgroundTaskToolUseIds.has(mappedPublicId) ||
              this.backgroundRequestedBashToolUseIds.has(mappedPublicId))) ||
          (!!message.tool_use_id &&
            (this.backgroundTaskToolUseIds.has(message.tool_use_id) ||
              this.backgroundRequestedBashToolUseIds.has(
                message.tool_use_id,
              )))),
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
   * acknowledged startup and may outlive the turn; subagent-owned tasks deliver
   * completion to their parent subagent rather than the main agent; finite
   * main-agent Agent/workflow tasks still require their final summary. */
  getBlockingPendingSdkTaskCount(): number {
    let count = 0;
    for (const pending of this.pendingSdkTasks.values()) {
      if (!pending.detached && !pending.launchedBySubAgent) count++;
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
      const unclassifiedSdkTask = this.isAwaitingSdkClassification(id);
      if (
        !this.backgroundTaskToolUseIds.has(id) &&
        !this.backgroundHierarchyToolUseIds.has(id)
      ) {
        if (this.synthesizedSummaryPrivateNotificationIds.has(id)) {
          this.cleanupTaskTools(id);
          continue;
        }
        this.log(
          `[safety-net] Synthesizing task_notification for Task ${id.slice(0, 12)}`,
        );
        this.cleanupTaskTools(id);
        if (!this.subAgentFinalTextByTask.has(id)) {
          this.capturePendingSubAgentText(id);
        }
        const captured = this.subAgentFinalTextByTask.get(id);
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
            ...(captured
              ? {
                  taskResult: captured.text,
                  taskResultTotalBytes: captured.totalBytes,
                  taskResultTruncated: captured.truncated,
                }
              : {}),
            ...(unclassifiedSdkTask
              ? { isBackground: false, isPrivateBackground: true }
              : {}),
            isSynthetic: true,
            displayLevel: 'primary',
          },
        });
        this.subAgentFinalTextByTask.delete(id);
      } else if (!this.toolUseIdToSdkTaskId.has(id)) {
        // Unbound provisional background Agent/Workflow card (e.g., SDK started
        // the real task under an opaque ID without tool_use_id): retire the
        // provisional card silently without creating a registry row or toast.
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
            isBackground: false,
            isSynthetic: true,
            displayLevel: 'detail',
          },
        });
      }
      this.emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'tool_use_end',
          toolUseId: id,
          ...(unclassifiedSdkTask ? { isPrivateBackground: true } : {}),
        },
      });
    }
    this.taskToolUseIds.clear();
    this.pendingSkillInput.clear();
    this.pendingTaskInput.clear();
    this.pendingAskUserInput.clear();
    this.pendingTodoInput.clear();
    this.pendingGenericInput.clear();

    // Clean up residual nested tool tracking
    const closedNestedByParent = new Map<string, string>();
    for (const [parentId, nested] of this.activeNestedToolByParent) {
      closedNestedByParent.set(parentId, nested.toolUseId);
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
      const alreadyClosed = closedNestedByParent.get(taskId);
      for (const toolId of subTools) {
        if (toolId === alreadyClosed) continue;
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

    if (this.pendingSubAgentExpiryTimer) {
      clearTimeout(this.pendingSubAgentExpiryTimer);
      this.pendingSubAgentExpiryTimer = null;
    }
    for (const queue of this.pendingSubAgentMessages.values()) {
      if (queue.items.length > 0) {
        this.log(
          `[sub-agent] dropping ${queue.items.length} unmatched child frame(s) at cleanup`,
        );
      }
    }
    this.pendingSubAgentMessages.clear();
    this.pendingTaskDescriptionByToolUseId.clear();
    this.taskSummariesByToolUseId.clear();
    this.backgroundRequestedBashToolUseIds.clear();
    this.bashCommandsByToolUseId.clear();
    this.lastBackgroundLevelTaskIds.clear();
    this.currentRunIdBySdkTaskId.clear();
    this.retiredRunIdsBySdkTaskId.clear();
    this.retiredPublicTaskIds.clear();
    this.completedSdkTaskToPublicId.clear();
    this.toolUseIdAliases.clear();
    this.terminalPatchIds.clear();
    this.notifiedSdkTaskIds.clear();
    this.sdkTaskIdToToolUseId.clear();
    this.toolUseIdToSdkTaskId.clear();
    this.backgroundHierarchyToolUseIds.clear();
    this.nestedBackgroundToolUseIds.clear();
    this.activeBackgroundAgents.clear();
    this.classifiedTaskToolUseIds.clear();
    this.synthesizedSummaryPrivateNotificationIds.clear();
    this.subAgentStreamedBlocks.clear();
    this.subAgentOwnedSdkTaskIds.clear();
    this.skippedTranscriptSdkTaskIds.clear();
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
    const bashCommand = this.bashCommandsByToolUseId.get(toolUseId);
    // If a fast task started without tool_use_id and already completed via
    // task_notification or a terminal patch before this launch result arrived,
    // enrich that completed row's metadata without creating a duplicate running
    // row, reopening it as running, or restoring a retired sdkTaskId binding.
    const completedPublicId =
      this.completedSdkTaskToPublicId.get(sdkTaskId) ??
      (this.terminalPatchIds.has(sdkTaskId)
        ? this.sdkTaskIdToToolUseId.get(sdkTaskId)
        : undefined);
    if (
      completedPublicId &&
      (!this.sdkTaskIdToToolUseId.has(sdkTaskId) ||
        this.terminalPatchIds.has(sdkTaskId))
    ) {
      this.backgroundHierarchyToolUseIds.add(completedPublicId);
      this.backgroundRequestedBashToolUseIds.delete(toolUseId);
      this.bashCommandsByToolUseId.delete(toolUseId);
      if (outputFile || bashCommand) {
        this.emitStreamEvent({
          eventType: 'task_updated',
          agentScope: 'task',
          taskId: completedPublicId,
          toolUseId: completedPublicId,
          taskType: toolName === 'Monitor' ? 'monitor' : 'local_bash',
          isBackground: true,
          ...(outputFile ? { outputFile } : {}),
          ...(bashCommand ? { toolInput: { command: bashCommand } } : {}),
          displayLevel: 'detail',
        });
      }
      return true;
    }
    // A late launch result can supply the real tool ID after the SDK start
    // already allocated a public row. Keep both private and enrich that row.
    const publicId = this.sdkTaskIdToToolUseId.get(sdkTaskId) ?? toolUseId;
    this.backgroundHierarchyToolUseIds.add(publicId);
    this.classifiedTaskToolUseIds.add(publicId);
    this.registerTaskToolUse(publicId, sdkTaskId);
    this.recordTaskBackground(sdkTaskId, true);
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
