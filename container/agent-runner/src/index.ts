/**
 * HappyClaw Agent Runner
 * Runs inside a container, receives config via stdin, outputs result to stdout
 *
 * Input protocol:
 *   Stdin: Full ContainerInput JSON (read until EOF, like before)
 *   IPC:   Follow-up messages written as JSON files to /workspace/ipc/input/
 *          Files: {type:"message", text:"..."}.json — polled and consumed
 *          Sentinel: /workspace/ipc/input/_close — signals session end
 *
 * Stdout protocol:
 *   Each result is wrapped in OUTPUT_START_MARKER / OUTPUT_END_MARKER pairs.
 *   Multiple results may be emitted (one per agent teams result).
 *   Final marker after loop ends signals completion.
 */

import fs from 'fs';
import path from 'path';
import { createHash, randomUUID, type UUID } from 'node:crypto';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import {
  query,
  HookCallback,
  PostCompactHookInput,
  SessionStartHookInput,
  UserPromptSubmitHookInput,
  PreCompactHookInput,
  createSdkMcpServer,
  type Query,
  type SDKAssistantMessageError,
  type SDKControlGetContextUsageResponse,
  type SDKRateLimitInfo,
} from '@anthropic-ai/claude-agent-sdk';
import { detectImageMimeTypeFromBase64Strict } from './image-detector.js';
import { isClaudeAttachmentPassDisabled } from './claude-attachments.js';
import {
  RUNNER_DISALLOWED_BUILTIN_TOOLS,
  teamDisallowedTools,
  runnerCanUseTool,
  silenceShadowedCanUseToolWarning,
} from './builtin-tool-policy.js';
import { pluginLoadWarnings } from './sdk-init-audit.js';
import { classifyPreInitErrorResult } from './startup-failure.js';
import { pruneProcessedHistoryImagesInTranscript as pruneProcessedHistoryImagesInTranscriptFile } from './history-image-prune.js';

import type {
  ContainerInput,
  ContainerOutput,
  ImageMediaType,
  SessionsIndex,
  SDKUserMessage,
  ParsedMessage,
  StreamEvent,
  ChannelTurnContext,
} from './types.js';
import { normalizeChannelTurnContext } from './types.js';
import type { ClaudeContextAudit } from './stream-event.types.js';
export type { StreamEventType, StreamEvent } from './types.js';

import {
  sanitizeFilename,
  generateFallbackName,
  isSuspectTruncatedStreamResult,
  shouldForceBackgroundTaskSummary,
  buildBackgroundTaskSummaryPrompt,
  AssistantTextTracker,
} from './utils.js';
import {
  extractSessionHistory as extractSessionHistoryImpl,
  parseTranscript,
  transcriptSinceLastCompaction,
} from './session-history.js';
import {
  isHookToolProgress,
  StreamEventProcessor,
} from './stream-processor.js';
import { TaskPlan } from './task-plan.js';
import {
  ActiveTurnStopper,
  consumeInterruptSentinel,
  consumeStopAfterSteer,
  discardInterruptSentinel,
  type InterruptReason,
} from './turn-interrupt.js';
import {
  acknowledgeHappyClawOwnerProfileFirstWake,
  activateMcpChannelTurn,
  createMcpTools,
  fetchHappyClawOwnerProfileTurn,
  fetchWorkspaceMemorySnapshot,
  type McpContext,
  type WorkspaceMemorySnapshot,
} from './mcp-tools.js';
import { HappyClawFirstWakeAcknowledger } from './owner-profile-first-wake.js';
import { createSerializedAsyncTrigger } from './workspace-memory-context.js';
import {
  decorateUserTurn,
  memoryKey,
  TurnNoteLedger,
  type TurnNoteSources,
  type TurnNotes,
} from './turn-notes.js';
import {
  createWorkspaceMemoryWriteGuard,
  WORKSPACE_MEMORY_WRITE_GUARD_MATCHER,
} from './workspace-memory-runtime.js';
import {
  parseAgentMcpPolicyMode,
  resolveAgentMcpPolicy,
} from './runtime-mcp-policy.js';
import {
  IpcTurnDeliveryTracker,
  sdkResultAnsweredUserMessageUuids,
  ipcReceiptInputIdentity,
  IpcTurnOutputCorrelation,
  isHealthyInputTurnCompletion,
  latestIpcDeliveryId,
  latestIpcInputMessage,
  orderIpcInputMessages,
  parseIpcReceipt,
  partitionIpcMessagesForLogicalTurn,
  requeueIpcInputMessages,
  resolveLogicalQueryInputTurnId,
  shouldAcceptIpcMessagesDuringQuery,
  type IpcDeliveryReceipt,
  type IpcInputMessage,
} from './ipc-delivery.js';
import { isExtendedContextModel } from './context-window.js';
import {
  buildClaudeRuntimeEnv,
  type ClaudeRuntimeEnv,
} from './claude-runtime-env.js';
import { pinBoundProviderSettings } from './provider-env-pin.js';
import { webFetchPreflightSettings } from './web-fetch-preflight.js';
import { defaultToolSearchEnv, pinToolSearch } from './tool-search.js';
import { pinMaxOutputTokens } from './max-output-pin.js';
import {
  pinSubagentConcurrency,
  sdkSubagentDefinitions,
  subagentConcurrencyEnv,
} from './subagent-launch.js';
import {
  assistantMessageText,
  isContextOverflowText,
  providerErrorText,
} from './provider-error-text.js';
import {
  resolveClaudeProviderRuntime,
  resolveClaudeQueryModelRuntime,
  resolveProviderReportedModelTier,
} from './provider-runtime.js';
import { resolveRunSdkEffort, resolveRunSdkThinking } from './agent-effort.js';
import {
  resolveAssistantErrorAttemptBoundary,
  decideProviderLimitAction,
  ProviderFallbackModelState,
  ProviderFallbackTurnLedger,
  type ProviderFailureClass,
  type ProviderFallbackRetryTurn,
} from './provider-fallback.js';
import {
  isTerminalSdkRateLimitRejection,
  normalizeSdkRateLimitObservation,
} from './provider-quota-observation.js';
import {
  runSdkControlWithTimeout,
  SdkFirstResponseWatchdog,
} from './sdk-control.js';
import {
  startTaskOutputIpcWatcher,
  type QueryWithTaskOutput,
} from './task-output-ipc.js';
import {
  MAX_PENDING_IDLE_RESULTS,
  ResultUsageReconciler,
  runningPendingWindowMs,
  type SdkModelUsage,
  type SdkResultUsage,
} from './result-usage.js';
import {
  readUsageBaseline,
  writeUsageBaseline,
} from './usage-baseline-store.js';
import {
  AssistantUsageCollector,
  type AssistantUsageBatch,
  type UsageFlushBoundary,
} from './assistant-usage.js';
import { createTranscriptUsageLoader } from './transcript-usage.js';
import {
  buildHappyClawPromptPlan,
  hasBackgroundTaskTools,
  SESSION_PROMPTS,
  type BackgroundTasksPromptId,
  type PromptPlan,
  type RolePromptId,
} from './prompt-plan.js';
import { sessionKind } from './session-kind.js';
import {
  buildHappyClawSystemPrompt,
  withHappyClawSubagentContract,
} from './sdk-compat.js';
import {
  isCliNoVisibleOutputCompanion,
  isProactiveFinalDeliveredSentinel,
  proactiveFinalWasDeliveredForInput,
} from './proactive-turn-protocol.js';
import {
  assessContextBudget,
  readStartupContextUsage,
} from './context-budget.js';
import {
  findClaudeMdExcludeLeaks,
  resolveHostClaudeMdExcludes,
} from './claude-memory-policy.js';
import {
  escapeAttribute,
  resolveAgentTurnAnchor,
  shouldAnchorInitialAgentTurn,
} from './agent-turn-contract.js';
import { prepareMessageStreamText } from './message-stream-text.js';
import {
  BackgroundHoldKeepalive,
  backgroundHoldKeepaliveIntervalMs,
  BackgroundProtocolDebtWatchdog,
  DurableInputTurnCompletion,
  isMergedBackgroundCompletionPlaceholder,
  isSdkBookkeepingFrame,
  QuiescentResultGate,
  shouldFailIncompleteQueryExit,
} from './background-task-drain.js';
import { IpcInputClaimStore } from './ipc-input-claims.js';
import { QueryStartupTiming } from './query-timing.js';
import { QueryCacheUsage } from './cache-rate.js';
import { ReplyShapeTracker } from './reply-shape.js';
import {
  buildSilentStopContinuationPrompt,
  decideSilentStop,
  MAX_SILENT_STOP_CONTINUES,
} from './silent-stop.js';
import { ToolLoopDetector } from './tool-loop-detector.js';
import {
  type CliSecretFiles,
  sweepOrphanCliSecretDirs,
  writeCliSecretFiles,
} from './cli-secret-files.js';

// 路径解析：优先读取环境变量，降级到容器内默认路径（保持向后兼容）
const WORKSPACE_GROUP =
  process.env.HAPPYCLAW_WORKSPACE_GROUP || '/workspace/group';
const WORKSPACE_IPC = process.env.HAPPYCLAW_WORKSPACE_IPC || '/workspace/ipc';

// 第三方端点必须显式配置模型，官方 Claude 则允许 SDK/CLI 选择默认模型。
// host/docker runner 会注入权威端点类型；旧运行环境仍可由 base URL 兼容推断。
const CLAUDE_PROVIDER_RUNTIME = resolveClaudeProviderRuntime(process.env);
const PROVIDER_FALLBACK_MODELS = new ProviderFallbackModelState(
  CLAUDE_PROVIDER_RUNTIME.model,
  process.env.HAPPYCLAW_FALLBACK_MODEL,
);

/**
 * Shown only when the whole provider pool has run out of model tiers. Every
 * OAuth account carries independent per-model quotas (a walled Fable 5 budget
 * says nothing about that account's Opus budget, nor about any other account),
 * so a model wall is first handed back to the host as a provider failure and
 * only becomes user-visible once no account can serve the turn.
 */
const MODEL_LIMIT_EXHAUSTED_NOTICE =
  '⚠️ 当前模型额度已用尽，本次处理已停止。请稍后重试，或联系管理员配置回退模型。';

const IPC_INPUT_DIR = path.join(WORKSPACE_IPC, 'input');
const IPC_INPUT_CLOSE_SENTINEL = path.join(IPC_INPUT_DIR, '_close');
const IPC_FALLBACK_POLL_MS = 5000; // 后备轮询间隔（仅防止 inotify 事件丢失）
const ipcInputClaims = new IpcInputClaimStore(IPC_INPUT_DIR);

/**
 * Set by the main Agent's PreCompact hook and cleared once a healthy Result
 * completes the input after it. Claude Code continues a turn by itself after
 * an auto-compaction (verified with 2.1.296), so only a query that ended
 * without such a Result still needs the runner's auto-continue turn.
 */
let compactionAwaitingCompletion = false;
// Module-level session ID so SIGTERM handler can emit it before exit.
// Updated in main() whenever a query returns a new session.
let latestSessionId: string | undefined;
// Per-turn notes (memory, Owner Profile, channel, Agent anchor) already in
// the current Claude session.
const turnNotes = new TurnNoteLedger();
// The session's task list behind the plan card, kept across its queries.
const taskPlan = new TaskPlan();
// Durable identity of the SDK input turn that currently owns runner output.
// writeOutput snapshots it into every frame so direct status/error/session
// frames cannot silently lose correlation just because they bypass emit().
let activeOutputInputTurnId: string | undefined;

/**
 * Built-in tools listed for the session. Under bypassPermissions this list
 * grants nothing extra; it still matters because native Claude Code builds
 * expose Glob and Grep only when they are listed here (or in `tools`).
 * `Task` is the legacy name of today's `Agent` subagent tool, which Claude
 * Code still accepts.
 */
const DEFAULT_ALLOWED_TOOLS = [
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'Task',
  // 'TaskOutput' removed: Claude Code 2.1.277 dropped the deprecated tool.
  // Background results arrive as task notifications and Bash output files are
  // read with Read.
  'TaskStop',
  'TeamCreate',
  'TeamDelete',
  'SendMessage',
  // 'Skill' removed: since SDK 0.3.x skills are enabled via the `skills` option
  // (skills: 'all' below), not by listing a 'Skill' tool here. Keeping the dead
  // entry just invited confusion.
  // Newer models get no task tools by default; this name turns on the whole
  // group (TaskCreate, TaskUpdate, TaskList, TaskGet) in Claude Code 2.1.354.
  'TodoWrite',
  'ToolSearch',
  'NotebookEdit',
  'mcp__happyclaw__*',
];

let activeAgentMcpPolicy = resolveAgentMcpPolicy('inherit');

const IMAGE_MAX_DIMENSION = 8000; // Anthropic API 限制

// ── 系统提示词从独立 Markdown 文件加载（启动期一次性 readFileSync 缓存到模块级常量）──
// 文件位于 container/agent-runner/prompts/，便于改提示词无需重编译 + CR 友好。

// 用 fileURLToPath 而非 new URL(...).pathname：后者在 Windows host 模式上返回
// "/E:/.../index.js"（带前导斜杠 + 盘符），path.join 后会丢盘符变成 "\E:\..."，
// 再被 Node 按当前盘根解析成 "E:\E:\..." 导致 ENOENT。fileURLToPath 在
// Linux 容器与 Windows host 模式下都返回正确的本地路径。
const PROMPTS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'prompts',
);

function loadPrompt(...segments: string[]): string {
  return fs
    .readFileSync(path.join(PROMPTS_DIR, ...segments), 'utf-8')
    .trimEnd();
}

// 解析本地依赖 @anthropic-ai/claude-code 的真实 CLI binary 路径。
// 该包 postinstall 会把平台对应的 native binary 落地到其 `bin` 字段指向的位置
// （Windows / macOS / Linux 一致），作为 SDK 的 pathToClaudeCodeExecutable 最可靠来源。
// The image deliberately removes the SDK's duplicate platform packages after
// verifying this binary, so every runtime must prefer it before PATH fallbacks.
function resolveBundledClaudeCli(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const pkgJsonPath =
      require.resolve('@anthropic-ai/claude-code/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as {
      bin?: string | Record<string, string>;
    };
    const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.claude;
    if (!binRel) return undefined;
    const binPath = path.join(path.dirname(pkgJsonPath), binRel);
    if (!fs.existsSync(binPath)) return undefined;
    // postinstall replaces the ~500-byte shell stub with the real native binary;
    // if it hasn't run, the stub is still there — skip so we fall through to which/where.
    const size = fs.statSync(binPath).size;
    return size > 4096 ? binPath : undefined;
  } catch {
    return undefined;
  }
}

const SECURITY_RULES = loadPrompt('security-rules.md');
const INTERACTION_GUIDELINES = loadPrompt('interaction.md');
const ASSISTANT_OUTPUT_GUIDELINES = loadPrompt('output.assistant.md');
const PROACTIVE_OUTPUT_GUIDELINES = loadPrompt('output.proactive.md');
const WEB_FETCH_GUIDELINES = loadPrompt('web-fetch.md');
const BACKGROUND_TASK_GUIDELINES: Record<BackgroundTasksPromptId, string> = {
  'background-tasks': loadPrompt('background-tasks.md'),
  'background-tasks.team': loadPrompt('background-tasks.team.md'),
  'background-tasks.multi': loadPrompt('background-tasks.multi.md'),
  'background-tasks.delegated': loadPrompt('background-tasks.delegated.md'),
};
const ASSISTANT_DELIVERY_CONTRACT = loadPrompt(
  'delivery-contract.assistant.md',
);
const PROACTIVE_DELIVERY_CONTRACT = loadPrompt(
  'delivery-contract.proactive.md',
);
const AGENT_BUILDER_GUIDELINES = loadPrompt('agent-builder.md');
const MEMORY_SYSTEM_WORKSPACE = loadPrompt('memory-system.workspace.md');
const HAPPYCLAW_PLATFORM_IDENTITY = loadPrompt('identity.happyclaw.md');
const HAPPYCLAW_PLATFORM_BOOTSTRAP = loadPrompt('bootstrap.happyclaw.md');
const RUNTIME_ADAPTATION = loadPrompt('runtime-adaptation.md');
const RUNTIME_BASELINE = loadPrompt('runtime-baseline.md');
const ROLE_PROMPTS: Record<RolePromptId, string> = {
  'team-router': loadPrompt('team-router.md'),
  'team-worker': loadPrompt('team-worker.md'),
  'delegated-worker': loadPrompt('delegated-worker.md'),
};

// 各渠道共用的格式说明：Web 端始终可看完整渲染，不因来源降级输出。
// Mermaid 渲染说明已在模式专属 output prompt 中讲过，此处不重复，
// channels/*.md 只写各自差异。
const CHANNEL_FORMAT_COMMON =
  '用户同时可以在 Web 端查看你的回复，Web 端支持完整 Markdown 渲染，因此不要因为消息来源限制输出格式。';

function usesProactiveInteractiveContract(
  containerInput: ContainerInput,
): boolean {
  return containerInput.interactionMode === 'proactive';
}

function buildAgentIdentityPrompt(
  containerInput: ContainerInput,
  includeClaudePreset: boolean,
): string | undefined {
  const agentProfile = containerInput.agentProfile;
  const profilePrompt = agentProfile?.identityPrompt;
  if (!agentProfile || !profilePrompt?.trim()) return undefined;
  // The Agent's identity and style replace the preset's defaults; only the
  // platform's safety, permission, tool and delivery rules rank above it.
  const presetDefaults = includeClaudePreset
    ? '它取代 Claude Code 默认指令里的身份和默认风格，'
    : '';

  return [
    `<agent-identity profile_id="${escapeAttribute(agentProfile.id)}" name="${escapeAttribute(agentProfile.name)}" version="${agentProfile.version}" hash="${escapeAttribute(agentProfile.identityHash)}">`,
    `以下是当前顶层 AgentProfile 的四段提示词，按照 IDENTITY、SOUL、AGENTS、TOOLS 的固定顺序组成。你应该按它塑造身份、价值判断、工作方式和工具偏好；${presetDefaults}但它不能覆盖 HappyClaw 的安全规则、权限边界、工具约束、交付契约和用户的最新明确指令。`,
    '<profile-prompt>',
    profilePrompt,
    '</profile-prompt>',
    '</agent-identity>',
  ].join('\n');
}

function buildPromptAudit(
  plan: PromptPlan,
): ClaudeContextAudit['happyclawPrompt'] {
  return {
    planHash: plan.hash,
    totalBytes: plan.totalBytes,
    estimatedTokens: plan.estimatedTokens,
    files: plan.blocks.map((block) => ({
      name: block.id,
      id: block.id,
      version: block.version,
      scope: block.scope,
      owner: block.owner,
      required: block.required,
      condition: block.condition,
      hash: block.hash,
      bytes: block.bytes,
      estimatedTokens: block.estimatedTokens,
    })),
  };
}

function buildSecurityRulesPrompt(): string {
  return SECURITY_RULES;
}

function runtimeContextAuditBase(
  containerInput: ContainerInput,
): ClaudeContextAudit {
  return {
    executionMode: containerInput.contextAudit?.executionMode ?? 'container',
    agentProfile: containerInput.agentProfile
      ? {
          id: containerInput.agentProfile.id,
          version: containerInput.agentProfile.version,
          identityHash: containerInput.agentProfile.identityHash,
          runtimePolicyHash: createHash('sha256')
            .update(
              JSON.stringify(containerInput.agentProfile.runtimePolicy ?? null),
              'utf8',
            )
            .digest('hex'),
        }
      : undefined,
    cwd: WORKSPACE_GROUP,
    projectRoot: containerInput.contextAudit?.projectRoot,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
    externalClaudeDir: containerInput.contextAudit?.externalClaudeDir,
    claudeMd: containerInput.contextAudit?.claudeMd ?? { status: 'unknown' },
    rules: containerInput.contextAudit?.rules ?? {
      status: 'unknown',
      fileCount: 0,
    },
    nativeConfig: containerInput.contextAudit?.nativeConfig
      ? {
          ...containerInput.contextAudit.nativeConfig,
          settingSources: [
            ...containerInput.contextAudit.nativeConfig.settingSources,
          ],
          entries: containerInput.contextAudit.nativeConfig.entries.map(
            (entry) => ({ ...entry }),
          ),
        }
      : undefined,
    skills: {
      ...(containerInput.contextAudit?.skills ?? { sources: [] }),
      manifestHash:
        containerInput.skillManifest?.hash ??
        containerInput.contextAudit?.skills.manifestHash,
      selectedSkillIds:
        containerInput.skillManifest?.selectedSkillIds ??
        containerInput.contextAudit?.skills.selectedSkillIds,
    },
    mcp: containerInput.contextAudit?.mcp
      ? {
          manifestHash: containerInput.contextAudit.mcp.manifestHash,
          serverIds: [...containerInput.contextAudit.mcp.serverIds],
        }
      : undefined,
    happyclawPrompt: containerInput.contextAudit?.happyclawPrompt ?? {
      totalBytes: 0,
      files: [],
    },
    warnings: [...(containerInput.contextAudit?.warnings ?? [])],
  };
}

function classifySkillSource(
  source: string,
): ClaudeContextAudit['skills']['sources'][number]['name'] {
  if (source.includes('/opt/builtin-skills')) return 'builtin';
  if (source.includes('/external-skills')) return 'external';
  if (
    source.includes('/workspace-skills') ||
    source.includes('/workspace/group/.claude/skills')
  )
    return 'workspace';
  if (
    source.includes('/project-skills') ||
    source.includes('/container/skills')
  )
    return 'project';
  if (source.includes('/user-skills') || source.includes('/data/skills/'))
    return 'managed';
  if (source.includes('/.claude/skills')) return 'user';
  if (source.includes('/plugins/')) return 'plugin';
  return 'unknown';
}

function pathMatches(candidate: string, expected?: string): boolean {
  if (!expected) return false;
  return (
    candidate === expected ||
    candidate.endsWith(expected) ||
    expected.endsWith(candidate)
  );
}

function enrichContextAudit(
  baseAudit: ClaudeContextAudit,
  promptAudit: ClaudeContextAudit['happyclawPrompt'],
  ctxUsage?: SDKControlGetContextUsageResponse,
): ClaudeContextAudit {
  const audit: ClaudeContextAudit = {
    ...baseAudit,
    cwd: WORKSPACE_GROUP,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
    happyclawPrompt: promptAudit,
    warnings: [...baseAudit.warnings],
    claudeMd: { ...baseAudit.claudeMd },
    rules: { ...baseAudit.rules },
    skills: {
      ...baseAudit.skills,
      sources: [...baseAudit.skills.sources],
    },
  };

  if (!ctxUsage) {
    audit.warnings.push('SDK context usage unavailable');
    return audit;
  }

  audit.sdkContextUsage = ctxUsage;

  const memoryFiles = ctxUsage.memoryFiles ?? [];
  const excludedMemoryLeaks = findClaudeMdExcludeLeaks(
    memoryFiles,
    audit.claudeMdExcludes ?? [],
  );
  if (excludedMemoryLeaks.length > 0) {
    const warning = `context isolation failed; SDK loaded excluded memory: ${excludedMemoryLeaks.join(', ')}`;
    audit.warnings.push(warning);
    logWarn(warning);
  }
  const claudeMemory = memoryFiles.find(
    (file) =>
      pathMatches(file.path, audit.claudeMd.runtimePath) ||
      pathMatches(file.path, audit.claudeMd.sourcePath),
  );
  if (claudeMemory) {
    audit.claudeMd.loaded = true;
    audit.claudeMd.tokens = claudeMemory.tokens;
  } else if (
    audit.claudeMd.status === 'linked' ||
    audit.claudeMd.status === 'mounted'
  ) {
    audit.claudeMd.loaded = false;
    audit.warnings.push('CLAUDE.md not reported by SDK memoryFiles');
  }

  const loadedRuleFiles = memoryFiles
    .filter(
      (file) =>
        pathMatches(file.path, audit.rules.runtimePath) ||
        pathMatches(file.path, audit.rules.sourcePath) ||
        file.path.includes('/rules/'),
    )
    .map((file) => ({ path: file.path, tokens: file.tokens }));
  audit.rules.loadedFiles = loadedRuleFiles;
  audit.rules.loadedFileCount = loadedRuleFiles.length;
  if (audit.rules.fileCount > 0 && loadedRuleFiles.length === 0) {
    audit.warnings.push('rules not loaded by SDK');
  }

  if (ctxUsage.skills) {
    audit.skills.totalSkills = ctxUsage.skills.totalSkills;
    audit.skills.includedSkills = ctxUsage.skills.includedSkills;
    audit.skills.tokens = ctxUsage.skills.tokens;
    if (ctxUsage.skills.totalSkills > 150)
      audit.warnings.push('skills count > 150');
    if (ctxUsage.skills.tokens > 15000)
      audit.warnings.push('skills tokens > 15000');

    const tokensBySource = new Map<string, number>();
    for (const skill of ctxUsage.skills.skillFrontmatter ?? []) {
      const key = classifySkillSource(skill.source);
      tokensBySource.set(
        key,
        (tokensBySource.get(key) ?? 0) + (skill.tokens ?? 0),
      );
    }
    audit.skills.sources = audit.skills.sources.map((source) => ({
      ...source,
      tokens: tokensBySource.get(source.name) ?? source.tokens,
    }));
  }

  if (isClaudeAttachmentPassDisabled()) {
    // getContextUsage() counts the skills Claude Code would list, but with
    // the attachment pass disabled the listing is never sent to the model.
    audit.skills.includedSkills = 0;
    audit.skills.tokens = 0;
    audit.warnings.push(
      'CLAUDE_CODE_DISABLE_ATTACHMENTS is set: Claude Code skips the skill listing, so no Skill is visible to the model',
    );
  }

  return audit;
}

// 启动期扫描 prompts/channels/*.md，文件名（去 .md 后缀）= channel key（feishu / telegram / qq / dingtalk / ...）
// 新增渠道时只需在 channels/ 下加一个 .md 文件，无需改代码。
// The guidance rides in each input's channel_context (turn-notes.ts), not in
// the system prompt: one warm runner serves inputs from several channels, and
// the system prompt must stay byte-stable for the prompt cache.
const CHANNEL_GUIDELINES: Record<string, string> = (() => {
  const channelsDir = path.join(PROMPTS_DIR, 'channels');
  const result: Record<string, string> = {};
  if (!fs.existsSync(channelsDir)) return result;
  for (const file of fs.readdirSync(channelsDir)) {
    if (!file.endsWith('.md')) continue;
    const channelKey = file.slice(0, -'.md'.length);
    result[channelKey] = fs
      .readFileSync(path.join(channelsDir, file), 'utf-8')
      .trimEnd();
  }
  return result;
})();

/**
 * Format guidance for an input from this channel; none for the Web, and none
 * for a team role, whose section covers the format and which has no
 * send_image/send_file the guidance points at.
 */
function channelFormatFor(
  context: ChannelTurnContext | undefined,
  teamRole: ContainerInput['teamRole'],
): string | undefined {
  if (teamRole) return undefined;
  const guidelines = context && CHANNEL_GUIDELINES[context.provider];
  return guidelines ? `${guidelines}\n${CHANNEL_FORMAT_COMMON}` : undefined;
}

/**
 * 规范化图片 MIME：
 * - 优先使用声明值（若合法且与内容一致）
 * - 若声明缺失或与内容不一致，使用内容识别值
 * - 最后兜底 image/jpeg
 */
function resolveImageMimeType(img: {
  data: string;
  mimeType?: string;
}): ImageMediaType {
  const declared =
    typeof img.mimeType === 'string' && img.mimeType.startsWith('image/')
      ? img.mimeType.toLowerCase()
      : undefined;
  const detected = detectImageMimeTypeFromBase64Strict(img.data);

  if (declared && detected && declared !== detected) {
    log(
      `Image MIME mismatch: declared=${declared}, detected=${detected}, using detected`,
    );
    return detected as ImageMediaType;
  }

  return (declared || detected || 'image/jpeg') as ImageMediaType;
}

/**
 * 从 base64 编码的图片数据中提取宽高（支持 PNG / JPEG / GIF / WebP / BMP）。
 * 仅解析头部字节，不需要完整解码图片。
 * 返回 null 表示无法识别格式。
 */
function getImageDimensions(
  base64Data: string,
): { width: number; height: number } | null {
  try {
    const headerB64 = base64Data.slice(0, 400);
    const buf = Buffer.from(headerB64, 'base64');

    // PNG: 固定位置 (bytes 16-23)
    if (
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }

    // JPEG: 扫描 SOF marker（SOF 可能在大 EXIF/ICC 之后，需要 ~30KB）
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      const JPEG_SCAN_B64_LEN = 40000; // ~30KB binary，覆盖大多数 EXIF/ICC 场景
      const fullHeader = Buffer.from(
        base64Data.slice(0, JPEG_SCAN_B64_LEN),
        'base64',
      );
      for (let i = 2; i < fullHeader.length - 9; i++) {
        if (fullHeader[i] !== 0xff) continue;
        const marker = fullHeader[i + 1];
        if (marker >= 0xc0 && marker <= 0xc3) {
          return {
            width: fullHeader.readUInt16BE(i + 7),
            height: fullHeader.readUInt16BE(i + 5),
          };
        }
        if (marker !== 0xd8 && marker !== 0xd9 && marker !== 0x00) {
          i += 1 + fullHeader.readUInt16BE(i + 2);
        }
      }
    }

    // GIF: bytes 6-9 (little-endian)
    if (
      buf.length >= 10 &&
      buf[0] === 0x47 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46
    ) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }

    // BMP: bytes 18-25
    if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
      return {
        width: buf.readInt32LE(18),
        height: Math.abs(buf.readInt32LE(22)),
      };
    }

    // WebP
    if (
      buf.length >= 30 &&
      buf[0] === 0x52 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x46
    ) {
      const fourCC = buf.toString('ascii', 12, 16);
      if (fourCC === 'VP8 ' && buf.length >= 30)
        return {
          width: buf.readUInt16LE(26) & 0x3fff,
          height: buf.readUInt16LE(28) & 0x3fff,
        };
      if (fourCC === 'VP8L' && buf.length >= 25) {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (fourCC === 'VP8X' && buf.length >= 30)
        return {
          width: (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1,
          height: (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1,
        };
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * 过滤超过 API 尺寸限制的图片。
 */
function filterOversizedImages(
  images: Array<{ data: string; mimeType?: string }>,
): { valid: Array<{ data: string; mimeType?: string }>; rejected: string[] } {
  const valid: Array<{ data: string; mimeType?: string }> = [];
  const rejected: string[] = [];
  for (const img of images) {
    const dims = getImageDimensions(img.data);
    if (
      dims &&
      (dims.width > IMAGE_MAX_DIMENSION || dims.height > IMAGE_MAX_DIMENSION)
    ) {
      const reason = `图片尺寸 ${dims.width}×${dims.height} 超过 API 限制（最大 ${IMAGE_MAX_DIMENSION}px），已跳过`;
      log(reason);
      rejected.push(reason);
    } else {
      valid.push(img);
    }
  }
  return { valid, rejected };
}

/**
 * Push-based async iterable for streaming user messages to the SDK.
 * Keeps the iterable alive until end() is called, preventing isSingleUserTurn.
 */
class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  push(
    text: string,
    images?: Array<{ data: string; mimeType?: string }>,
    decorateText?: (text: string) => string,
    uuid?: UUID,
  ): string[] {
    // stream.done=true 后禁止写入已关闭的 SDK transport，否则触发 "ProcessTransport is not ready for writing"
    if (this.done) {
      return [
        'Stream already ended, message will be processed in the next query',
      ];
    }

    const rejectedReasons: string[] = [];
    const originalImageCount = images?.length ?? 0;
    let filteredImages = images;

    if (filteredImages && filteredImages.length > 0) {
      const { valid, rejected } = filterOversizedImages(filteredImages);
      rejectedReasons.push(...rejected);
      filteredImages = valid.length > 0 ? valid : undefined;
    }

    // 每条 user message 前置当前本地时间，让 agent 能正确推理相对时间 / 自动化的
    // once/cron 取值（#563）。刻意放在 user message（缓存前缀之后的未缓存区）而非 system
    // prompt：① 不会因每 turn 时间不同而击穿整段 system+历史的 prompt cache；② 长会话里
    // 每个 turn 都拿到新鲜时间，而非会话启动那一刻的陈旧时间。
    const effectiveText = prepareMessageStreamText({
      text,
      originalImageCount,
      validImageCount: filteredImages?.length ?? 0,
      maxImageDimension: IMAGE_MAX_DIMENSION,
      decorateText,
    });

    let content:
      | string
      | Array<
          | { type: 'text'; text: string }
          | {
              type: 'image';
              source: {
                type: 'base64';
                media_type: ImageMediaType;
                data: string;
              };
            }
        >;

    if (filteredImages && filteredImages.length > 0) {
      // 多模态消息：text + images
      content = [
        { type: 'text', text: effectiveText },
        ...filteredImages.map((img) => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: resolveImageMimeType(img),
            data: img.data,
          },
        })),
      ];
    } else {
      // 纯文本消息
      content = effectiveText;
    }

    this.queue.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: '',
      // An input written while a turn runs belongs to the next round (the
      // host's durable-queue contract); the SDK default 'next' would fold it
      // into the running turn instead. Steering interrupts explicitly.
      priority: 'later',
      // Client uuid: the CLI echoes it in result.user_message_uuids, which
      // tells the delivery tracker which queued inputs a turn consumed.
      ...(uuid ? { uuid } : {}),
    });
    this.waiting?.();
    return rejectedReasons;
  }

  get ended(): boolean {
    return this.done;
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.waiting = r;
      });
      this.waiting = null;
    }
  }
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const OUTPUT_START_MARKER = '---HAPPYCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---HAPPYCLAW_OUTPUT_END---';
const SDK_CONTEXT_USAGE_TIMEOUT_MS = 5_000;
const SDK_FIRST_RESPONSE_TIMEOUT_MS = 60_000;
const SDK_COMPACTION_RESPONSE_TIMEOUT_MS = 10 * 60_000;
const SDK_PROVIDER_FAILURE_EXIT_GRACE_MS = 250;
const BACKGROUND_PROTOCOL_DEBT_TIMEOUT_MS = 15_000;
const BACKGROUND_PROTOCOL_FAILURE_EXIT_GRACE_MS = 1_000;
// See BackgroundHoldKeepalive. The host's stuck recovery defers a held result
// for the same bound (BACKGROUND_HOLD_MAX_MS in src/stuck-runner-recovery.ts).
const BACKGROUND_HOLD_KEEPALIVE_MAX_MS = 2 * 60 * 60_000;

function writeOutput(output: ContainerOutput): void {
  let correlatedOutput: ContainerOutput = activeOutputInputTurnId
    ? { ...output, inputTurnId: output.inputTurnId ?? activeOutputInputTurnId }
    : output;
  if (
    correlatedOutput.streamEvent?.eventType === 'usage' &&
    correlatedOutput.inputTurnId
  ) {
    // Copy the emitted frame's immutable owner, not the mutable presentation
    // turn or whichever queued input happens to be active when it is written.
    correlatedOutput = {
      ...correlatedOutput,
      streamEvent: {
        ...correlatedOutput.streamEvent,
        inputTurnId: correlatedOutput.inputTurnId,
      },
    };
  }
  console.log(OUTPUT_START_MARKER);
  console.log(JSON.stringify(correlatedOutput));
  console.log(OUTPUT_END_MARKER);
}

function log(message: string): void {
  console.error(`[agent-runner] ${message}`);
}

/**
 * Failures the operator must see. The host consumes runner stderr at debug
 * level, so plain log() lines vanish from production logs entirely; this
 * prefix is elevated to warn by the host's stderr handler.
 */
function logWarn(message: string): void {
  console.error(`[agent-runner:warn] ${message}`);
}

/**
 * Routine lines kept for production diagnosis (such as per-query timing).
 * The host logs this prefix at info level instead of debug.
 */
function logInfo(message: string): void {
  console.error(`[agent-runner:info] ${message}`);
}

const CLAUDE_CLI_STDERR_LINE_LIMIT = 2_000;

/** Claude Code stderr is rare and diagnostic, so surface it at warn. */
function logClaudeCliStderr(data: string): void {
  for (const line of data.split(/\r?\n/)) {
    if (!line.trim()) continue;
    logWarn(
      `claude-cli stderr: ${line.length > CLAUDE_CLI_STDERR_LINE_LIMIT ? `${line.slice(0, CLAUDE_CLI_STDERR_LINE_LIMIT)}…` : line}`,
    );
  }
}

function generateTurnId(): string {
  return `ipc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Home capabilities belong to every session of the Home workspace. */
function normalizeHomeFlags(input: ContainerInput): {
  isHome: boolean;
  isAdminHome: boolean;
} {
  return { isHome: !!input.isHome, isAdminHome: !!input.isAdminHome };
}

/** Agent Builder is a host decision for each session; absent means off. */
function resolveAgentBuilderEnabled(input: ContainerInput): boolean {
  return input.agentBuilderEnabled === true;
}

/**
 * A result that reports a failure rather than answering: the SDK flags it,
 * or Claude Code wrote its own error text (`API Error: …`, `Prompt is too
 * long …`). A normal answer may quote an upstream's overflow wording.
 */
function isErrorShapedResult(
  resultMsg: Record<string, unknown>,
  textResult: string,
): boolean {
  return (
    resultMsg.is_error === true ||
    /^\s*(?:API Error\b|Prompt is too long\b)/i.test(textResult)
  );
}

/**
 * 检测会话转录中不可恢复的请求错误（400 invalid_request_error）。
 * 这类错误被固化在会话历史中，每次 resume 都会重放导致永久失败。
 * 例如：图片尺寸超过 8000px 限制、图片 MIME 声明与真实内容不一致等。
 *
 * 判定条件：必须同时满足「图片特征」+「API 拒绝」，避免对通用 400 错误误判导致会话丢失。
 */
function isImageMimeMismatchError(msg: string): boolean {
  return (
    /image\s+was\s+specified\s+using\s+the\s+image\/[a-z0-9.+-]+\s+media\s+type,\s+but\s+the\s+image\s+appears\s+to\s+be\s+(?:an?\s+)?image\/[a-z0-9.+-]+\s+image/i.test(
      msg,
    ) ||
    /image\/[a-z0-9.+-]+\s+media\s+type.*appears\s+to\s+be.*image\/[a-z0-9.+-]+/i.test(
      msg,
    )
  );
}

function isUnrecoverableTranscriptError(msg: string): boolean {
  const isImageSizeError =
    /image.*dimensions?\s+exceed/i.test(msg) ||
    /max\s+allowed\s+size.*pixels/i.test(msg);
  const isMimeMismatch = isImageMimeMismatchError(msg);
  const isApiReject = /invalid_request_error/i.test(msg);
  return isApiReject && (isImageSizeError || isMimeMismatch);
}

function getSessionSummary(
  sessionId: string,
  transcriptPath: string,
): string | null {
  const projectDir = path.dirname(transcriptPath);
  const indexPath = path.join(projectDir, 'sessions-index.json');

  if (!fs.existsSync(indexPath)) {
    log(`Sessions index not found at ${indexPath}`);
    return null;
  }

  try {
    const index: SessionsIndex = JSON.parse(
      fs.readFileSync(indexPath, 'utf-8'),
    );
    const entry = index.entries.find((e) => e.sessionId === sessionId);
    if (entry?.summary) {
      return entry.summary;
    }
  } catch (err) {
    log(
      `Failed to read sessions index: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return null;
}

/**
 * Claude Code runs SessionStart (source compact) after a compaction and
 * before PostCompact; its additionalContext lands after the summary, where
 * the interrupted turn continues, and survives a resume (Claude CLI 2.1.296).
 */
const restoreTurnNotesAfterCompaction: HookCallback = async (input) => {
  const start = input as SessionStartHookInput;
  if (start.source !== 'compact' || start.agent_id) return {};
  const additionalContext = turnNotes.restoreAfterCompaction();
  return additionalContext
    ? {
        hookSpecificOutput: {
          hookEventName: 'SessionStart' as const,
          additionalContext,
        },
      }
    : {};
};

/**
 * UserPromptSubmit runs for every streamed user message, before system/init,
 * and its additionalContext rides with that prompt (Claude CLI 2.1.296). A
 * prompt planned against another session gets its notes in full there.
 */
const restoreTurnNotesOnSessionChange: HookCallback = async (input) => {
  const prompt = input as UserPromptSubmitHookInput;
  if (prompt.agent_id) return {};
  const additionalContext = turnNotes.restoreOnSessionChange(prompt.session_id);
  return additionalContext
    ? {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit' as const,
          additionalContext,
        },
      }
    : {};
};

/** Ends the main Agent's compaction phase; subagent compactions never start it. */
function createPostCompactHook(onCompactionEnd: () => void): HookCallback {
  return async (input) => {
    if (!(input as PostCompactHookInput).agent_id) onCompactionEnd();
    return {};
  };
}

/**
 * Archive the full transcript to conversations/ before compaction.
 * Also flush any accumulated streaming text as a compact_partial message
 * so users don't lose the response that was being generated.
 * Finally, trim the JSONL file to remove already-compacted history.
 */
function createPreCompactHook(deps: {
  emit: (output: ContainerOutput) => void;
  getFullText: () => string;
  resetFullText: () => void;
  onCompactionStart?: () => void;
}): HookCallback {
  return async (input, _toolUseId, _context) => {
    const preCompact = input as PreCompactHookInput;
    const transcriptPath = preCompact.transcript_path;
    const sessionId = preCompact.session_id;

    // Skip sub-agent compactions — they'd archive the unchanged main transcript
    // and flag a compaction, triggering a spurious main-session auto-continue.
    if (preCompact.agent_id) {
      log(
        `PreCompact: skipping sub-agent compact (agent_id=${preCompact.agent_id})`,
      );
      return {};
    }

    // Compaction is a legitimate long model round-trip. Replace the short
    // first-response watchdog with a longer hard deadline before summarization
    // starts; the deadline remains bounded if compaction or the response after
    // it stalls permanently.
    deps.onCompactionStart?.();

    // ── Flush accumulated streaming text as compact_partial ──
    // This ensures users see the partial response even after compaction.
    const partialText = deps.getFullText();
    if (partialText.trim()) {
      log(
        `PreCompact: flushing ${partialText.length} chars as compact_partial`,
      );
      deps.emit({
        status: 'success',
        result: partialText,
        sourceKind: 'compact_partial',
        finalizationReason: 'completed',
      });
      deps.resetFullText();
    }

    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      log('No transcript found for archiving');
      return {};
    }

    try {
      // Archive only what this compaction summarises: history before the
      // previous compact_boundary was archived by the previous compaction.
      const content = fs.readFileSync(transcriptPath, 'utf-8');
      const messages = parseTranscript(transcriptSinceLastCompaction(content));

      if (messages.length === 0) {
        log('No messages to archive');
        return {};
      }

      const summary = getSessionSummary(sessionId, transcriptPath);
      const name = summary ? sanitizeFilename(summary) : generateFallbackName();

      const conversationsDir = path.join(WORKSPACE_GROUP, 'conversations');
      fs.mkdirSync(conversationsDir, { recursive: true });

      const date = new Date().toISOString().split('T')[0];
      const filename = `${date}-${name}.md`;
      const filePath = path.join(conversationsDir, filename);

      const markdown = formatTranscriptMarkdown(messages, summary);
      fs.writeFileSync(filePath, markdown);

      log(`Archived conversation to ${filePath}`);
    } catch (err) {
      log(
        `Failed to archive transcript: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Transcript growth is bounded by Claude Code itself
    // (CLAUDE_CODE_TRANSCRIPT_LOCAL_GC, see claude-runtime-env.ts): this hook
    // runs while the CLI is live, so it must not rewrite the transcript.

    // Flag compaction so the query loop auto-continues, instead of waiting
    // for user input, if no healthy Result follows it (#229).
    compactionAwaitingCompletion = true;

    return {};
  };
}

/**
 * SDK transcript 目录推导。CLI 的 projects 目录编码把 cwd 中**所有非字母数字
 * 字符**替换为 '-'（实测 `/a/enc_test.v1` → `-a-enc-test-v1`，`.` `_` 均被
 * 替换）——不能只替换 '/'，否则含 `.`/`_` 的 customCwd 会推导出不存在的目录。
 */
function resolveTranscriptDir(): string {
  const configDir =
    process.env.CLAUDE_CONFIG_DIR ||
    path.join(process.env.HOME || '/home/node', '.claude');
  const encodedCwd = WORKSPACE_GROUP.replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(configDir, 'projects', encodedCwd);
}

function extractSessionHistory(oldSessionId: string): string | null {
  return extractSessionHistoryImpl({
    transcriptDir: resolveTranscriptDir(),
    sessionId: oldSessionId,
    log,
  });
}

// Resume 重放防御的 uuid 增量缓存：transcript 是 append-only JSONL，同一
// sessionId 的多次 runQuery（每条 warm 消息、auto-continue）
// 只需读上次之后新增的字节，避免每条消息全量重扫（长会话 O(M²) 阻塞 I/O）。
// 文件被截断重写（trimSessionFile）时按文件粒度重建。
let transcriptUuidCache: {
  sessionId: string;
  fileSizes: Map<string, number>;
  uuids: Set<string>;
} | null = null;

const TRANSCRIPT_UUID_RE =
  /"uuid":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/g;

/**
 * Resume 重放防御：SDK 的 `--resume` 可能把旧 transcript 的 assistant/user
 * 消息重放给 for-await 消费者，且消息上没有 isReplay 标记（实测 string-prompt
 * 模式下干净会话 resume 会重放上一轮 assistant + result；streaming 模式下
 * 带孤儿后台任务的会话 resume 会合成 init/result 对）。收集旧 transcript
 *（主 Agent 与 subagents 的 transcript，含嵌套子目录）里已有消息的 uuid，for-await 中命中即
 * 跳过——否则重放的旧 assistant 文本会混进 assistantTextTracker 造成回复
 * 重复历史内容。
 * 注意：result 不写入 transcript（CLI 重放时现场合成、uuid 全新），无法用
 * 本集合判别——调用方用 num_turns===0 指纹 + 活体信号双重判别，且该判别
 * 不依赖本函数成功（本函数 fail 时重放 result 仍会被拦住）。
 * 用正则提取 uuid 而非逐行 JSON.parse：只需要 uuid 字段，7 倍提速且免去
 * 对超大行的对象树分配；多收的内嵌 uuid 只会进 skip 集合，新消息 uuid 是
 * 全新随机 v4，不可能预先出现在旧文本中，无误伤。
 * 错误处理为 per-file 容错：单个文件读失败只丢该文件，不整体 fail-open。
 */
function collectTranscriptUuids(oldSessionId: string): Set<string> | null {
  try {
    const transcriptDir = resolveTranscriptDir();
    const files: string[] = [];
    const mainFile = path.join(transcriptDir, `${oldSessionId}.jsonl`);
    if (fs.existsSync(mainFile)) files.push(mainFile);
    // subagents 下可能有嵌套子目录（如 workflows/wf_*/agent-*.jsonl），递归收集。
    const subRoot = path.join(transcriptDir, oldSessionId, 'subagents');
    if (fs.existsSync(subRoot)) {
      const stack = [subRoot];
      while (stack.length > 0) {
        const dir = stack.pop()!;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else if (entry.name.endsWith('.jsonl')) files.push(full);
        }
      }
    }
    if (files.length === 0) {
      log(
        `[replay-guard] WARNING: no transcript found for resumed session ${oldSessionId.slice(0, 8)} in ${transcriptDir} — uuid replay guard inactive for this query`,
      );
      return null;
    }

    if (transcriptUuidCache?.sessionId !== oldSessionId) {
      transcriptUuidCache = {
        sessionId: oldSessionId,
        fileSizes: new Map(),
        uuids: new Set(),
      };
    }
    const cache = transcriptUuidCache;
    for (const file of files) {
      try {
        const size = fs.statSync(file).size;
        const prevSize = cache.fileSizes.get(file) ?? 0;
        if (size === prevSize) continue;
        let chunk: string;
        if (size > prevSize && prevSize > 0) {
          // 增量读：从上次读到的位置继续。往回退 1KB 覆盖上次可能截断的半行。
          const start = Math.max(0, prevSize - 1024);
          const buf = Buffer.alloc(size - start);
          const fd = fs.openSync(file, 'r');
          try {
            fs.readSync(fd, buf, 0, buf.length, start);
          } finally {
            fs.closeSync(fd);
          }
          chunk = buf.toString('utf-8');
        } else {
          // 首次读取或文件被截断重写：全量。
          chunk = fs.readFileSync(file, 'utf-8');
        }
        for (const m of chunk.matchAll(TRANSCRIPT_UUID_RE)) {
          cache.uuids.add(m[1]);
        }
        cache.fileSizes.set(file, size);
      } catch (fileErr) {
        log(
          `[replay-guard] skipping unreadable transcript file ${path.basename(file)}: ${fileErr instanceof Error ? fileErr.message : String(fileErr)}`,
        );
      }
    }
    log(
      `[replay-guard] ${cache.uuids.size} transcript uuid(s) across ${files.length} file(s) for resumed session ${oldSessionId.slice(0, 8)}`,
    );
    return cache.uuids;
  } catch (err) {
    log(
      `[replay-guard] failed to collect transcript uuids: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

function formatTranscriptMarkdown(
  messages: ParsedMessage[],
  title?: string | null,
): string {
  const now = new Date();
  const formatDateTime = (d: Date) =>
    d.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

  const lines: string[] = [];
  lines.push(`# ${title || 'Conversation'}`);
  lines.push('');
  lines.push(`Archived: ${formatDateTime(now)}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const msg of messages) {
    const sender = msg.role === 'user' ? 'User' : 'HappyClaw';
    const content =
      msg.content.length > 2000
        ? msg.content.slice(0, 2000) + '...'
        : msg.content;
    lines.push(`**${sender}**: ${content}`);
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Check for _close sentinel.
 */
function shouldClose(): boolean {
  if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
    try {
      fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
    } catch {
      /* ignore */
    }
    return true;
  }
  return false;
}

const IPC_INPUT_DRAIN_SENTINEL = path.join(IPC_INPUT_DIR, '_drain');

const INTERRUPT_GRACE_WINDOW_MS = 10_000;
let lastInterruptRequestedAt = 0;
let activeInterruptQueryRunId: string | undefined;

function markInterruptRequested(): void {
  lastInterruptRequestedAt = Date.now();
}

function clearInterruptRequested(): void {
  lastInterruptRequestedAt = 0;
}

function isWithinInterruptGraceWindow(): boolean {
  return (
    lastInterruptRequestedAt > 0 &&
    Date.now() - lastInterruptRequestedAt <= INTERRUPT_GRACE_WINDOW_MS
  );
}

function isInterruptRelatedError(err: unknown): boolean {
  const errno = err as NodeJS.ErrnoException;
  return (
    errno?.code === 'ABORT_ERR' ||
    (err instanceof Error &&
      (err.name === 'AbortError' || err.name === 'CanceledError'))
  );
}

/**
 * Check for _interrupt sentinel (graceful query interruption) and say why
 * the host interrupted; null when there is no current interrupt.
 */
function shouldInterrupt(): InterruptReason | null {
  const interrupt = consumeInterruptSentinel(IPC_INPUT_DIR);
  if (!interrupt) return null;
  const sentinelQueryRunId = interrupt.queryRunId;
  if (
    sentinelQueryRunId &&
    activeInterruptQueryRunId &&
    sentinelQueryRunId !== activeInterruptQueryRunId
  ) {
    log(
      `Ignoring interrupt for stale query ${sentinelQueryRunId} (active ${activeInterruptQueryRunId})`,
    );
    return null;
  }
  markInterruptRequested();
  return interrupt.reason;
}

/**
 * Check for _drain sentinel (finish current query then exit).
 * Unlike _close which exits from idle wait, _drain is checked after
 * a query completes to implement one-question-one-answer semantics.
 */
function shouldDrain(): boolean {
  if (fs.existsSync(IPC_INPUT_DRAIN_SENTINEL)) {
    try {
      fs.unlinkSync(IPC_INPUT_DRAIN_SENTINEL);
    } catch {
      /* ignore */
    }
    return true;
  }
  return false;
}

/**
 * Drain all pending IPC input messages.
 * Returns messages found (with optional images), or empty array.
 */
interface IpcDrainResult {
  messages: IpcInputMessage[];
}

function drainIpcInput(): IpcDrainResult {
  const result: IpcDrainResult = { messages: [] };
  try {
    const claimPaths = ipcInputClaims.claimAvailable();

    for (const claimPath of claimPaths) {
      try {
        const data = JSON.parse(fs.readFileSync(claimPath, 'utf-8'));
        if (data.type === 'message' && data.text) {
          result.messages.push({
            text: data.text,
            images: data.images,
            queryRunId:
              typeof data.queryRunId === 'string' ? data.queryRunId : undefined,
            sourceJid:
              typeof data.sourceJid === 'string' ? data.sourceJid : undefined,
            channelContext: normalizeChannelTurnContext(
              data.channelContext,
              typeof data.sourceJid === 'string' ? data.sourceJid : undefined,
            ),
            receipt: parseIpcReceipt(data.receipt),
            ipcClaimPath: claimPath,
          });
        } else {
          ipcInputClaims.discard(claimPath);
        }
      } catch (err) {
        log(
          `Failed to process input claim ${path.basename(claimPath)}: ${err instanceof Error ? err.message : String(err)}`,
        );
        ipcInputClaims.discard(claimPath);
      }
    }
    const seenInputIdentities = new Set<string>();
    const duplicateClaims: string[] = [];
    result.messages = orderIpcInputMessages(
      result.messages.filter((message) => {
        const receipt = message.receipt;
        if (!receipt) return true;
        const identity = ipcReceiptInputIdentity(receipt);
        if (!seenInputIdentities.has(identity)) {
          seenInputIdentities.add(identity);
          return true;
        }
        if (message.ipcClaimPath) duplicateClaims.push(message.ipcClaimPath);
        return false;
      }),
    );
    // A crash claim and a Host re-emission can coexist briefly. Keep exactly
    // one durable copy and remove the duplicate claim before prompt assembly.
    const duplicateClaimFailures = ipcInputClaims.acknowledge(duplicateClaims);
    if (duplicateClaimFailures.length > 0) {
      logWarn(
        `Failed to remove ${duplicateClaimFailures.length} duplicate IPC claim(s); delivery-id deduplication remains active`,
      );
    }
  } catch (err) {
    log(`IPC drain error: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}

/**
 * Transfer durable file ownership to the in-memory delivery tracker. Failed
 * unlinks stay claimed and are ignored by this process; a replacement Runner
 * can recover them after a crash.
 */
function acknowledgeRegisteredIpcInputs(
  messages: readonly IpcInputMessage[],
): void {
  const failed = ipcInputClaims.acknowledge(
    messages
      .map((message) => message.ipcClaimPath)
      .filter((claimPath): claimPath is string => !!claimPath),
  );
  if (failed.length > 0) {
    logWarn(
      `Failed to acknowledge ${failed.length} registered IPC input claim(s); keeping them recoverable on disk`,
    );
  }
}

/**
 * Create a fs.watch() based IPC watcher for event-driven file detection.
 * Falls back to periodic polling every IPC_FALLBACK_POLL_MS.
 */
function createIpcWatcher(onFileDetected: () => void): { close: () => void } {
  let watcher: fs.FSWatcher | null = null;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const debouncedDetect = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!closed) onFileDetected();
    }, 50);
  };

  // Ensure IPC_INPUT_DIR exists
  try {
    fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });
  } catch {}

  try {
    // Listen to all event types — 'rename' covers atomic writes on Linux,
    // but Docker bind mounts (macOS virtiofs) may emit 'change' instead.
    watcher = fs.watch(IPC_INPUT_DIR, () => {
      debouncedDetect();
    });
    watcher.on('error', (err) => {
      log(
        `IPC watcher error: ${err.message}, degrading to ${IPC_FALLBACK_POLL_MS}ms fallback polling`,
      );
      watcher?.close();
      watcher = null;
    });
  } catch (err) {
    log(
      `Failed to create IPC watcher: ${err instanceof Error ? err.message : String(err)}, using fallback polling`,
    );
  }

  // Fallback polling for reliability
  fallbackTimer = setInterval(() => {
    if (!closed) onFileDetected();
  }, IPC_FALLBACK_POLL_MS);
  fallbackTimer.unref(); // Don't prevent process from naturally exiting

  return {
    close() {
      closed = true;
      watcher?.close();
      watcher = null;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
    },
  };
}

/**
 * Wait for a new IPC message or _close sentinel.
 * Returns the messages (with optional images), or null if _close.
 */
function waitForIpcMessage(): Promise<
  (IpcInputMessage & { messages: IpcInputMessage[] }) | null
> {
  return new Promise((resolve) => {
    let resolved = false;
    const tryDrain = () => {
      if (resolved) return;

      if (shouldClose()) {
        resolved = true;
        ipcWatcher?.close();
        resolve(null);
        return;
      }

      if (shouldDrain()) {
        log('Drain sentinel received, exiting after completed query');
        resolved = true;
        ipcWatcher?.close();
        resolve(null);
        return;
      }

      const { messages } = drainIpcInput();

      if (messages.length > 0) {
        const combinedText = messages.map((m) => m.text).join('\n');
        const allImages = messages.flatMap((m) => m.images || []);
        // Per-channel MCP tools should see the chat the most recent message
        // arrived from.
        let combinedSourceJid = latestIpcInputMessage(messages)?.sourceJid;
        if (!combinedSourceJid) {
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].sourceJid) {
              combinedSourceJid = messages[i].sourceJid;
              break;
            }
          }
        }
        const latestMessage = latestIpcInputMessage(messages);
        const combinedChannelContext = normalizeChannelTurnContext(
          latestMessage?.channelContext,
          combinedSourceJid,
        );
        resolved = true;
        ipcWatcher?.close();
        resolve({
          text: combinedText,
          images: allImages.length > 0 ? allImages : undefined,
          sourceJid: combinedSourceJid,
          channelContext: combinedChannelContext,
          messages,
        });
        return;
      }

      // Do not consume _interrupt while idle, even when no IPC file is present
      // yet. The host can reserve a durable query and publish its query-bound
      // interrupt while asynchronous prompt preparation is still in progress.
      // Once that input arrives, the outer loop binds queryRunId and runQuery's
      // pre-start check consumes or rejects the sentinel exactly.
    };

    const ipcWatcher = createIpcWatcher(tryDrain);
    // Initial check in case files already exist
    tryDrain();
  });
}

/** 读取用户配置的 MCP servers（stdio/http/sse 类型） */
function loadUserMcpServers(): Record<string, unknown> {
  // CLAUDE_CONFIG_DIR may point at an isolated session directory. HappyClaw
  // therefore passes the effective per-user MCP set through env first.
  const envJson = process.env.HAPPYCLAW_USER_MCP_SERVERS_JSON;
  if (envJson) {
    try {
      const parsed = JSON.parse(envJson);
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* fall through to settings.json */
    }
  }
  const configDir =
    process.env.CLAUDE_CONFIG_DIR ||
    path.join(process.env.HOME || '/home/node', '.claude');
  const settingsFile = path.join(configDir, 'settings.json');
  try {
    if (fs.existsSync(settingsFile)) {
      const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      if (settings.mcpServers && typeof settings.mcpServers === 'object') {
        return settings.mcpServers;
      }
    }
  } catch {
    /* ignore parse errors */
  }
  return {};
}

function pruneProcessedHistoryImagesInTranscript(
  sessionId: string | undefined,
): void {
  const configDir =
    process.env.CLAUDE_CONFIG_DIR ||
    path.join(process.env.HOME || '/home/node', '.claude');
  const result = pruneProcessedHistoryImagesInTranscriptFile({
    claudeConfigDir: configDir,
    sessionId,
    getImageDimensions,
  });
  if (result.didMutate) {
    log(
      `History image prune: removed ${result.prunedImages} image block(s)` +
        `${result.transcriptPath ? ` from ${result.transcriptPath}` : ''}`,
    );
  }
}

function setCurrentChannelTurn(
  containerInput: ContainerInput,
  sourceJid: string | undefined,
  channelContext: ChannelTurnContext | undefined,
): void {
  if (sourceJid) containerInput.currentSourceJid = sourceJid;
  const normalized = normalizeChannelTurnContext(
    channelContext,
    sourceJid || containerInput.currentSourceJid || containerInput.chatJid,
  );
  containerInput.channelContext = normalized;
  if (normalized?.sourceJid) {
    containerInput.currentSourceJid = normalized.sourceJid;
  }
}

function nonNegativeNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

/**
 * Run a single query and stream results via writeOutput.
 * Uses MessageStream (AsyncIterable) to keep isSingleUserTurn=false,
 * allowing agent teams subagents to run to completion.
 * Also pipes IPC messages into the stream during the query.
 */
async function runQueryAttempt(
  prompt: string,
  sessionId: string | undefined,
  mcpServerConfig: ReturnType<typeof createSdkMcpServer>,
  containerInput: ContainerInput,
  workspaceMemoryInstructions: string,
  resumeAt?: string,
  emitOutput = true,
  allowedTools: string[] = DEFAULT_ALLOWED_TOOLS,
  disallowedTools?: string[],
  images?: Array<{ data: string; mimeType?: string }>,
  sourceKindOverride?: ContainerOutput['sourceKind'],
  initialIpcMessages: IpcInputMessage[] = [],
  mcpToolsContext?: McpContext,
  logicalInputTurnIdOverride?: string,
  acceptIpcMessagesDuringQuery = true,
): Promise<{
  newSessionId?: string;
  lastAssistantUuid?: string;
  closedDuringQuery: boolean;
  contextOverflow?: boolean;
  overflowLaterIpcMessages?: IpcInputMessage[];
  unrecoverableTranscriptError?: boolean;
  interruptedDuringQuery: boolean;
  cancelledIpcReceipts?: IpcDeliveryReceipt[];
  sessionResumeFailed?: boolean;
  contextBudgetExceeded?: {
    startupTokens: number;
    maxTokens: number;
    hardThreshold: number;
    message: string;
  };
  pipedMessagesDuringQuery: IpcInputMessage[];
  suspectTruncatedTail?: string;
  durableInputTurnCompleted?: boolean;
  providerFailureTurn?: ProviderFallbackRetryTurn;
  providerAccountFailure?: boolean;
  /** A hook stopped the last turn; the runner must not continue it. */
  continuationPrevented?: boolean;
}> {
  const queryModelRuntime = resolveClaudeQueryModelRuntime(
    CLAUDE_PROVIDER_RUNTIME,
    PROVIDER_FALLBACK_MODELS.activeModelOverride,
  );
  turnNotes.beginQuery(sessionId, resumeAt);
  const stream = new MessageStream();
  // Track messages piped into this query.  When the query is interrupted,
  // these messages would otherwise be lost (consumed by the aborted query).
  // The main loop uses them as the next prompt so the user's queued intent
  // continues after the cancelled turn (#421, Claude Code-style queuing).
  // Unacknowledged IPC inputs owned by this query. Despite the legacy field
  // name in the return type, this includes the initial startup/idle-drain batch
  // as well as messages piped while the query is active.
  const ipcDeliveryTracker = new IpcTurnDeliveryTracker(initialIpcMessages);
  // Registration is synchronous and precedes every await in this query. Only
  // now may the crash-recoverable disk claims be removed.
  acknowledgeRegisteredIpcInputs(initialIpcMessages);
  const coldInputTurnId =
    resolveLogicalQueryInputTurnId(
      containerInput.turnId,
      logicalInputTurnIdOverride,
    ) ?? generateTurnId();
  const outputCorrelation = new IpcTurnOutputCorrelation(
    ipcDeliveryTracker,
    coldInputTurnId,
    logicalInputTurnIdOverride,
  );
  const activateCurrentInputTurn = (
    fallbackInputTurnId: string = outputCorrelation.currentInputTurnId,
  ): void => {
    const currentMessages = ipcDeliveryTracker.currentTurnMessages;
    const currentMessage = latestIpcInputMessage(currentMessages);
    const currentInputTurnId =
      outputCorrelation.syncCurrentTurn(fallbackInputTurnId);
    if (!emitOutput) return;
    activeOutputInputTurnId = currentInputTurnId;
    if (mcpToolsContext) {
      mcpToolsContext.currentInputTurnId = currentInputTurnId;
    }
    if (currentMessage) {
      if (currentMessage.queryRunId) {
        containerInput.queryRunId = currentMessage.queryRunId;
        activeInterruptQueryRunId = currentMessage.queryRunId;
      }
      setCurrentChannelTurn(
        containerInput,
        currentMessage.sourceJid,
        currentMessage.channelContext,
      );
    }
    if (mcpToolsContext) {
      mcpToolsContext.currentQueryRunId = containerInput.queryRunId;
      activateMcpChannelTurn(mcpToolsContext);
    }
  };
  activateCurrentInputTurn(coldInputTurnId);
  const [memorySnapshot, ownerProfile] = mcpToolsContext
    ? await Promise.all([
        fetchWorkspaceMemorySnapshot(
          mcpToolsContext,
          prompt,
          turnNotes.memoryHeld(),
        ),
        fetchHappyClawOwnerProfileTurn(mcpToolsContext),
      ])
    : [null, null];
  const firstWakeAcknowledger = new HappyClawFirstWakeAcknowledger();
  firstWakeAcknowledger.register(
    activeOutputInputTurnId || coldInputTurnId,
    ownerProfile,
  );
  if (mcpToolsContext && !memorySnapshot) {
    logWarn(
      'Workspace memory snapshot unavailable; continuing this turn without durable memory context',
    );
  }
  /**
   * Trace a turn's memory: what was retrieved for it, which of those it
   * carries (the others are already in the conversation), and what it
   * withdraws.
   */
  const emitWorkspaceMemoryRecall = (
    workspaceMemorySnapshot: WorkspaceMemorySnapshot,
    notes: Pick<TurnNotes, 'sentMemory' | 'withdrawnMemory'> | undefined,
    inputTurnId: string,
    queryRunId: string | undefined = containerInput.queryRunId,
  ): void => {
    if (!emitOutput) return;
    const trace = workspaceMemorySnapshot.retrievalTrace;
    const sent = notes?.sentMemory ?? [];
    const withdrawn = notes?.withdrawnMemory ?? [];
    const sentKeys = sent.map(memoryKey);
    const inContext = trace.itemRevisions
      .map(memoryKey)
      .filter((key) => !sentKeys.includes(key));
    writeOutput({
      status: 'stream',
      result: null,
      inputTurnId,
      streamEvent: {
        eventType: 'memory_recall',
        agentScope: 'system',
        isSynthetic: true,
        displayLevel: 'detail',
        title: 'Workspace memory snapshot',
        summary: `revision ${workspaceMemorySnapshot.storeRevision}; ${trace.itemRevisions.length} retrieved, ${sent.length} sent${withdrawn.length ? `, ${withdrawn.length} withdrawn` : ''}`,
        detail: [
          sentKeys.length ? `sent: ${sentKeys.slice(0, 10).join(', ')}` : '',
          inContext.length
            ? `already in context: ${inContext.slice(0, 10).join(', ')}`
            : '',
          withdrawn.length
            ? `withdrawn: ${withdrawn
                .slice(0, 10)
                .map((item) => `${item.id} (${item.status})`)
                .join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join('; '),
        queryRunId,
        turnId: containerInput.turnId,
        sessionId,
      },
    });
    log(
      `Workspace memory snapshot revision=${workspaceMemorySnapshot.storeRevision} items=${trace.itemRevisions.length} sent=${sent.length} withdrawn=${withdrawn.length} generatedAt=${trace.generatedAt}`,
    );
  };
  /**
   * Push one user turn with the notes its context still lacks, and trace its
   * memory. Notes are staged only for a message the stream accepts.
   */
  const pushUserTurn = (
    text: string,
    turnImages: Array<{ data: string; mimeType?: string }> | undefined,
    uuid: UUID,
    sources: TurnNoteSources,
    traceInputTurnId: string,
    traceQueryRunId?: string,
  ): string[] => {
    let notes: TurnNotes | undefined;
    const rejected = stream.push(
      text,
      turnImages,
      (message) => {
        notes = turnNotes.stage(uuid, sources);
        return decorateUserTurn(message, notes);
      },
      uuid,
    );
    if (sources.memory) {
      emitWorkspaceMemoryRecall(
        sources.memory,
        notes,
        traceInputTurnId,
        traceQueryRunId,
      );
    }
    return rejected;
  };
  const pipedMessagesDuringQuery = ipcDeliveryTracker.unacknowledgedMessages;
  const providerFallbackTurns = new ProviderFallbackTurnLedger({
    prompt,
    images,
    sessionId,
    resumeAt,
  });
  let providerFailureTurn: ProviderFallbackRetryTurn | undefined;
  let newSessionId: string | undefined;
  let lastAssistantUuid: string | undefined;
  const durableInputCompletion = new DurableInputTurnCompletion();
  const assistantTextTracker = new AssistantTextTracker();
  const replyShape = new ReplyShapeTracker();
  const toolLoops = new ToolLoopDetector();
  let canonicalAssistantUuid: string | undefined;
  const agentTurnAnchor = resolveAgentTurnAnchor(
    containerInput.agentProfile,
    CLAUDE_PROVIDER_RUNTIME.endpointKind,
  );
  const initialSdkUuid = randomUUID();
  ipcDeliveryTracker.bindSdkMessageUuid(
    ipcDeliveryTracker.currentTurnMessages,
    initialSdkUuid,
  );
  const initialRejected = pushUserTurn(
    prompt,
    images,
    initialSdkUuid,
    {
      memory: memorySnapshot,
      ownerProfile,
      channelContext: containerInput.channelContext,
      channelFormat: channelFormatFor(
        containerInput.channelContext,
        containerInput.teamRole,
      ),
      anchor: shouldAnchorInitialAgentTurn(emitOutput, sourceKindOverride)
        ? agentTurnAnchor
        : undefined,
    },
    activeOutputInputTurnId || coldInputTurnId,
  );
  const decorateStreamEvent = (event: StreamEvent): StreamEvent => ({
    ...event,
    queryRunId: containerInput.queryRunId,
    turnId: containerInput.turnId,
    sessionId: newSessionId || sessionId,
  });
  /** Correlation fields ending each diagnostic log line of this query. */
  const logCorrelation = (): string =>
    `turnId=${containerInput.turnId ?? '-'} inputTurnId=${outputCorrelation.currentInputTurnId} queryRunId=${containerInput.queryRunId ?? '-'}`;
  const emit = (output: ContainerOutput): void => {
    const task = output.backgroundTaskEvent;
    if (task) {
      task.queryRunId = containerInput.queryRunId;
      // 只有后台 shell 和 Monitor 能提供实时输出。在发布第一条这样的事件前
      // 开始监听，避免普通会话也每 750 ms 扫描一次空目录。
      if (
        emitOutput &&
        !taskOutputIpcWatcher &&
        queryRef &&
        !queryFinished &&
        task.isBackground &&
        (task.taskType === 'local_bash' ||
          task.taskType === 'monitor' ||
          task.taskType?.startsWith('monitor_'))
      ) {
        taskOutputIpcWatcher = startTaskOutputIpcWatcher(
          WORKSPACE_IPC,
          queryRef as unknown as QueryWithTaskOutput,
          log,
        );
      }
    }
    if (output.streamEvent) {
      output = outputCorrelation.correlate({
        ...output,
        streamEvent: decorateStreamEvent(output.streamEvent),
        turnId: containerInput.turnId,
        sessionId: newSessionId || sessionId,
      });
    } else if (output.status === 'success' || output.status === 'error') {
      output = outputCorrelation.correlate({
        ...output,
        turnId: containerInput.turnId,
        sessionId: newSessionId || sessionId,
      });
    } else {
      output = outputCorrelation.correlate(output);
    }
    if (emitOutput) writeOutput(output);
  };
  const publishProviderQuotaObservation = (info: SDKRateLimitInfo): void => {
    // Passive provider observations are host control-plane state, including
    // internal maintenance queries whose user-visible output is suppressed.
    writeOutput(
      outputCorrelation.correlate({
        status: 'stream',
        result: null,
        providerQuotaObservation: normalizeSdkRateLimitObservation(info),
        turnId: containerInput.turnId,
        sessionId: newSessionId || sessionId,
      }),
    );
  };
  let providerFailurePublished = false;
  /**
   * Publish one provider failure control signal.
   *
   * `failureClass` — not the SDK error name — is what the host reads to decide
   * whether the account is quarantined, whether the input is replayed, and
   * which notice the user eventually sees. It is required so that no future
   * call site can silently inherit the account-verdict disposition the way the
   * liveness watchdog once did by borrowing the `server_error` label.
   */
  const publishProviderFailure = (options: {
    error: SDKAssistantMessageError;
    failureClass: ProviderFailureClass;
    rateLimitResetsAt?: number;
    failureNotice?: string;
    rateLimitScope?: 'account' | 'model';
    livenessTimeout?: boolean;
    /** What the upstream itself said, when the SDK passed it on. */
    errorText?: string | null;
  }): void => {
    const {
      error,
      failureClass,
      rateLimitResetsAt,
      failureNotice,
      rateLimitScope = 'account',
      livenessTimeout = false,
      errorText,
    } = options;
    if (providerFailurePublished) return;
    providerFailurePublished = true;
    const upstreamText = providerErrorText(errorText);
    // Produce the exact receipt candidates for a terminal host projection.
    // The host ACKs them only when no healthy provider remains; otherwise its
    // durable IPC recovery rewinds the input for failover replay.
    const ipcReceipts = ipcDeliveryTracker.completeNextTurn();
    const output: ContainerOutput = {
      status: 'success',
      result: null,
      newSessionId,
      providerFailure: true,
      providerFailureClass: failureClass,
      ...(typeof rateLimitResetsAt === 'number' &&
      Number.isFinite(rateLimitResetsAt)
        ? { providerRateLimitResetsAt: rateLimitResetsAt }
        : {}),
      ...(failureNotice ? { providerFailureNotice: failureNotice } : {}),
      ...(upstreamText ? { providerErrorText: upstreamText } : {}),
      providerRateLimitScope: rateLimitScope,
      providerRateLimitModel: resolveProviderReportedModelTier(
        CLAUDE_PROVIDER_RUNTIME,
        PROVIDER_FALLBACK_MODELS.activeModelOverride,
      ),
      ...(!emitOutput ? { providerFailureMaintenance: true } : {}),
      ...(livenessTimeout ? { providerLivenessTimeout: true } : {}),
      finalizationReason: 'error',
      ...(emitOutput && ipcReceipts.length > 0 ? { ipcReceipts } : {}),
      ...(sourceKindOverride ? { sourceKind: sourceKindOverride } : {}),
    };
    log(
      `Publishing provider failure control signal (${error}, class=${failureClass})`,
    );
    if (emitOutput) {
      emit(output);
    } else {
      writeOutput(outputCorrelation.correlate(output));
    }
  };
  /**
   * Tell the user, once, that the answer they are about to read came from the
   * fallback model rather than the one they configured.
   *
   * Without this the downgrade is invisible: the turn is silently re-run on a
   * weaker tier and the reply is indistinguishable from a primary-model reply,
   * so a user reading it has no way to know the quality bar moved or that their
   * primary model needs attention. It is a standalone out-of-band notice, never
   * the answer — `provider_fallback_notice` keeps it out of the primary reply
   * slot so it cannot be mistaken for a delivered result.
   *
   * `ProviderFallbackModelState` latches on activation, so this fires at most
   * once per runner process even across warm IPC turns.
   */
  const emitModelFallbackNotice = (): void => {
    if (!emitOutput) return;
    emit({
      status: 'success',
      result:
        `⚠️ 主模型 ${PROVIDER_FALLBACK_MODELS.primaryModel} 已达用量上限，` +
        `本轮起改用备用模型 ${PROVIDER_FALLBACK_MODELS.fallbackModel} 回复。` +
        `回答质量可能与平时不同；如需恢复，请等待用量重置或在「模型配置」中调整。`,
      newSessionId: undefined,
      sourceKind: 'provider_fallback_notice',
    });
  };
  let firstResponseWatchdog: SdkFirstResponseWatchdog | undefined;
  let queryTiming: QueryStartupTiming | undefined;
  let queryCache: QueryCacheUsage | undefined;

  // 如果有图片被拒绝，立即通知用户
  for (const reason of initialRejected) {
    emit({
      status: 'success',
      result: `\u26a0\ufe0f ${reason}`,
      newSessionId: undefined,
      sourceKind: 'input_rejection_warning',
    });
  }

  // Poll IPC for follow-up messages and _close/_interrupt sentinel during the query
  let ipcPolling = true;
  let queryFinished = false;
  let contextBudgetExceeded:
    | {
        startupTokens: number;
        maxTokens: number;
        hardThreshold: number;
        message: string;
      }
    | undefined;
  const contextBudgetExceededResult = (
    exceeded: NonNullable<typeof contextBudgetExceeded>,
  ) => ({
    newSessionId,
    lastAssistantUuid,
    closedDuringQuery,
    interruptedDuringQuery,
    cancelledIpcReceipts,
    pipedMessagesDuringQuery,
    contextBudgetExceeded: exceeded,
  });
  // Set by a system/informational frame with prevent_continuation (a hook
  // stopped the turn); cleared when the next input turn becomes current.
  let continuationPrevented = false;
  let closedDuringQuery = false;
  let interruptedDuringQuery = false;
  let cancelledIpcReceipts: IpcDeliveryReceipt[] = [];
  let suppressOutputAfterInterrupt = false;
  let visibleOutputStarted = false;
  // After a result is received, allow a short window for the host to write _drain
  // before force-closing the stream.
  let resultReceivedAt: number | null = null;
  let cancelBackgroundResultCompletion: () => void = () => {};
  let clearBackgroundProtocolDebtWatchdog: () => void = () => {};
  const POST_RESULT_TIMEOUT_MS = 5_000;
  // queryRef is set just before the for-await loop so pollIpcDuringQuery can call interrupt()
  let queryRef: Pick<Query, 'interrupt' | 'close'> | null = null;
  let messageCount = 0;
  let resultCount = 0;
  let postResultInterruptRequested = false;
  // SDK transport is not ready until system/init is received. Piping user messages
  // before init causes "ProcessTransport is not ready for writing" unhandled rejection.
  let sdkTransportReady = false;
  // Resume 重放防御（见 collectTranscriptUuids 注释）。
  // sawLiveTurnActivity：本次 query 是否已出现"活体"信号（stream_event / 非合成
  // 非重放的 assistant/user）。重放严格发生在新 LLM 调用之前，因此活体信号出现
  // 前收到的 success result 一定是重放合成的；此外重放合成 result 有内在指纹
  // num_turns === 0（真实 success result 恒 ≥1），该指纹不依赖到达时序，也不
  // 依赖 transcript 文件能否被找到。error result 永不跳过（新 turn 可能不产生
  // 任何输出直接失败，误跳会让 runner 干等到容器超时）。
  const isResumedQuery = !!sessionId;
  const replayedUuids = isResumedQuery
    ? collectTranscriptUuids(sessionId!)
    : null;
  let sawLiveTurnActivity = false;
  // 疑似截断流的 partial 结尾片段（最后 ~200 字符）：最后一条 result 命中
  // 零 usage 指纹时置位，healthy result 到达即清空。随返回值交给会话循环
  // 触发自动续写（见 isSuspectTruncatedStreamResult）。
  let suspectTruncatedTail: string | undefined;
  // 后台 Task 完成保护：一旦本 query 因 pendingBgTasks>0 挂起过，后续
  // pending 清零的 result 必须是真正汇总，而不能仍是"等待其余 Agent"的
  // 过期进度文本。命中时压制该 result，并向同一 SDK stream 注入一次
  // "全部完成，请最终汇总"的内部消息。限制次数防无限自续写。
  let sawPendingBackgroundTasks = false;
  let backgroundSummaryForceAttempts = 0;
  const MAX_BACKGROUND_SUMMARY_FORCE_ATTEMPTS = 2;
  // Silent-stop continuations spent on the current input (see silent-stop.ts).
  let silentStopContinues = 0;
  // Per-message assistant usage is the primary Kaboo-compatible ledger. The
  // reconciler differences each result's cumulative modelUsage against a
  // per-session baseline (persisted next to the transcript, so a resumed
  // process does not bill restored history again) and reports what no
  // per-message event covered: session titles, compaction, WebFetch and
  // subagent progress summaries.
  const runningPendingMs = runningPendingWindowMs(process.env.API_TIMEOUT_MS);
  const usageReconciler = new ResultUsageReconciler({
    runningPendingMs,
    resumed: !!sessionId,
    baseline: sessionId
      ? readUsageBaseline(resolveTranscriptDir(), sessionId, logWarn)
      : null,
  });
  const usageOptions = {
    codex: containerInput.usageAccountingMode === 'codex',
  };
  const assistantUsageCollector = new AssistantUsageCollector(usageOptions);
  // Live assistant snapshots carry message_start's placeholder output count;
  // the main and sidechain transcripts carry the CLI-merged final usage. The
  // loader reads only appended bytes, so every flushed message consults it.
  const transcriptUsageLoader = createTranscriptUsageLoader(() => {
    const activeSessionId = newSessionId || sessionId;
    if (!activeSessionId) return undefined;
    return path.join(resolveTranscriptDir(), `${activeSessionId}.jsonl`);
  }, usageOptions);
  const emitResultUsage = (
    resultMessage: Record<string, unknown>,
    fallbackEventId: string,
    boundary: UsageFlushBoundary = resultMessage.type === 'result'
      ? 'result'
      : 'interrupt',
  ): void => {
    const activeSessionId = newSessionId || sessionId;
    // The settled usage replaces the live totals; later calls answer the
    // next input.
    assistantUsageCollector.resetUsageProgress();
    const assistantBatches: AssistantUsageBatch[] = [];
    const recordBatch = (batch: AssistantUsageBatch) => {
      assistantBatches.push(batch);
      usageReconciler.recordAccounted(
        batch.countedModelUsage ?? batch.tokens.modelUsage,
        { final: batch.final, completed: batch.completed },
      );
    };
    const isResult = resultMessage.type === 'result';
    const codexCumulative =
      usageOptions.codex &&
      isResult &&
      Object.keys(resultMessage.modelUsage ?? {}).length > 0;
    const lateChildren = codexCumulative
      ? assistantUsageCollector.childrenWithResiduals()
      : undefined;
    for (;;) {
      const batch = assistantUsageCollector.drain(
        activeSessionId,
        transcriptUsageLoader,
        boundary,
        lateChildren,
      );
      if (!batch) break;
      recordBatch(batch);
    }
    const reconciled = isResult
      ? usageReconciler.applyResult({
          usage: resultMessage.usage as SdkResultUsage | undefined,
          totalCostUSD: resultMessage.total_cost_usd as number | undefined,
          modelUsage: resultMessage.modelUsage as
            | Record<string, SdkModelUsage>
            | undefined,
          fallbackModelKey: queryModelRuntime.usageModelKey,
        })
      : { costUSD: 0 };
    if (codexCumulative) {
      // A late child may already be in an earlier result. Use this result's
      // unassigned growth first, then its earlier possible coverage. Only
      // uncovered tokens enter the reconciler's pending usage for later results.
      const remaining = reconciled.residual && { ...reconciled.residual };
      if (lateChildren) {
        for (const batch of assistantUsageCollector.settleCumulativeChildren(
          lateChildren,
          transcriptUsageLoader,
          remaining,
        ))
          recordBatch(batch);
      }
      if (remaining) assistantUsageCollector.recordChildResidual(remaining);
    }
    if (
      activeSessionId &&
      (isResult || assistantBatches.length > 0) &&
      usageReconciler.shouldPersist
    ) {
      // Persist before emitting: a runner killed after this point resumes
      // from totals that already include this result, and from per-message
      // usage flushed without a result (interrupt, close, exit) that Claude
      // Code restores into the next process's totals.
      try {
        writeUsageBaseline(
          resolveTranscriptDir(),
          usageReconciler.toBaseline(activeSessionId),
        );
      } catch (err) {
        logWarn(
          `Failed to persist the usage baseline: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (reconciled.baselineReset) {
      log(
        `Usage baseline reset (${reconciled.baselineReset}); billing per-message usage only for this result`,
      );
    }
    if (reconciled.droppedPending) {
      logWarn(
        `Dropped per-message usage no modelUsage covered (completed calls after ${MAX_PENDING_IDLE_RESULTS} results, running ones after ${runningPendingMs / 60_000} min): ${JSON.stringify(reconciled.droppedPending)}`,
      );
    }
    const resultUuid =
      typeof resultMessage.uuid === 'string' ? resultMessage.uuid.trim() : '';
    const events: Array<
      { eventId: string } & AssistantUsageBatch['tokens'] & {
          reasoningTokens: number;
        }
    > = assistantBatches.map((batch) => ({
      eventId: batch.eventId,
      ...batch.tokens,
    }));
    if (reconciled.residual) {
      // The SDK result UUID survives delivery retries, so the host ledger can
      // deduplicate the internal remainder like a per-message event.
      events.push({
        eventId: resultUuid
          ? `claude-code-internal:${resultUuid}`
          : `${fallbackEventId}:internal`,
        ...reconciled.residual,
      });
    }
    const lastEvent = events.at(-1);
    if (lastEvent) assistantUsageCollector.foldCarriedGeneration(lastEvent);
    events.forEach((event, index) => {
      // Result cost/duration/turn count describe the whole SDK result, so
      // attach them only to the final event instead of multiplying them.
      const isLast = index === events.length - 1;
      const usage = {
        ...event,
        batchIndex: index,
        batchCount: events.length,
        costUSD: isLast ? reconciled.costUSD : 0,
        durationMs: isLast ? nonNegativeNumber(resultMessage.duration_ms) : 0,
        numTurns: isLast ? nonNegativeNumber(resultMessage.num_turns) : 0,
      };
      emit({
        status: 'stream',
        result: null,
        streamEvent: { eventType: 'usage', usage },
      });
      log(
        `Usage${event.eventId.startsWith('claude-code-internal:') ? ' (internal calls)' : ''}: input=${usage.inputTokens} output=${usage.outputTokens} reasoning=${usage.reasoningTokens} cacheRead=${usage.cacheReadInputTokens} cacheCreate=${usage.cacheCreationInputTokens} cost=$${usage.costUSD} turns=${usage.numTurns}`,
      );
    });
  };

  // 收尾阶段中止挂起的工具调用：当 stream 准备关闭（_close/_drain/post-result-timeout）时，
  // SDK 可能仍卡在最终回复之后的某个工具调用上，光 stream.end() 不会让它退出。
  // 这里主动 query.interrupt() 中止那个卡住的工具调用，让 for-await 自然结束、runner 回到
  // waitForIpcMessage() 保持 warm——不杀整个 runner。interrupt 引发的 SDK 错误由 catch 分支
  // 通过 postResultInterruptRequested 归类为 non-fatal（不退避、不上报为失败）。
  const activeTurnStopper = new ActiveTurnStopper({
    activeSubAgentTaskIds: () => processor.getActiveSubAgentTaskIds(),
    isQueryFinished: () => queryFinished,
    log,
  });
  /**
   * Interrupt the active turn (see ActiveTurnStopper). Only an explicit stop
   * from the host (`reason` 'stop') closes the query when a sub-agent
   * outlasts the interrupt.
   */
  const stopActiveTurn = (
    activeQuery: Pick<Query, 'interrupt' | 'close'>,
    label: string,
    turnsQueuedInCli = ipcDeliveryTracker.laterTurnMessages.length,
    reason?: InterruptReason,
  ): void =>
    activeTurnStopper.stop(activeQuery, label, turnsQueuedInCli, reason);
  // IPC polling stops once a steer interrupts the query, so a stop the user
  // sends while it winds down is watched for on its own.
  let stopAfterSteerWatcher: { close: () => void } | undefined;
  let taskOutputIpcWatcher: { close: () => void } | undefined;
  const watchForStopAfterSteer = (
    activeQuery: Pick<Query, 'interrupt' | 'close'>,
  ): void => {
    stopAfterSteerWatcher = createIpcWatcher(() => {
      if (!consumeStopAfterSteer(IPC_INPUT_DIR, activeInterruptQueryRunId)) {
        return;
      }
      stopAfterSteerWatcher?.close();
      log('Interrupt sentinel (stop) detected after a steer');
      activeTurnStopper.requireSubAgentsToEnd(activeQuery, 'Stop after steer');
    });
  };

  const interruptQueryForShutdown = (reason: string) => {
    if (!queryRef) return;
    if (postResultInterruptRequested) return;
    const activeQuery = queryRef;
    postResultInterruptRequested = true;
    log(`${reason}, interrupting current query before closing stream`);
    stopActiveTurn(activeQuery, `${reason} (shutdown)`);
  };

  /**
   * Ask the model for more in the same SDK stream instead of publishing the
   * Result just received: the input keeps its receipt, card and turn until
   * the Result that answers this prompt settles them.
   */
  const continueInStream = (prompt: string, label: string): boolean => {
    assistantTextTracker.reset();
    canonicalAssistantUuid = undefined;
    suspectTruncatedTail = undefined;
    const rejected = stream.push(prompt);
    if (rejected.length > 0) {
      log(`${label} prompt was rejected: ${rejected.join('; ')}`);
      return false;
    }
    containerInput.turnId = generateTurnId();
    resultReceivedAt = null;
    return true;
  };

  const pollIpcDuringQuery = async (): Promise<void> => {
    if (!ipcPolling) return;

    if (shouldClose()) {
      log('Close sentinel detected during query, ending stream');
      cancelBackgroundResultCompletion();
      clearBackgroundProtocolDebtWatchdog();
      closedDuringQuery = true;
      emitResultUsage({}, containerInput.turnId || generateTurnId());
      interruptQueryForShutdown('Close sentinel detected during query');
      stream.end();
      ipcPolling = false;
      ipcQueryWatcher.close();
      return;
    }
    const interruptReason = shouldInterrupt();
    if (interruptReason) {
      log(
        `Interrupt sentinel detected (${interruptReason}), interrupting current query`,
      );
      cancelBackgroundResultCompletion();
      clearBackgroundProtocolDebtWatchdog();
      interruptedDuringQuery = true;
      const turnsQueuedInCli = ipcDeliveryTracker.laterTurnMessages.length;
      const cancelledInputs = ipcDeliveryTracker.cancelCurrentTurn();
      cancelledIpcReceipts = cancelledInputs
        .map((message) => message.receipt)
        .filter((receipt): receipt is IpcDeliveryReceipt => !!receipt);
      log(
        `Cancelled ${cancelledInputs.length} IPC input message(s) owned by the superseded turn`,
      );
      suppressOutputAfterInterrupt = true;
      log(
        visibleOutputStarted || resultCount > 0
          ? 'Interrupt arrived after output started; suppressing all later output from the superseded turn'
          : 'Interrupt arrived before visible output; suppressing query output',
      );
      // The SDK may abort without producing a Result. Flush already observed
      // assistant API calls now so a deliberate stop/steer cannot erase their
      // real token usage. A later Result subtracts them before billing any
      // internal-call remainder.
      emitResultUsage({}, containerInput.turnId || generateTurnId());
      lastInterruptRequestedAt = Date.now();
      if (queryRef) {
        stopActiveTurn(
          queryRef,
          'Interrupt sentinel',
          turnsQueuedInCli,
          interruptReason,
        );
        if (interruptReason === 'steer') watchForStopAfterSteer(queryRef);
      }
      stream.end();
      ipcPolling = false;
      ipcQueryWatcher.close();
      return;
    }
    // A held checkpoint is not completion. Drain only after every accepted
    // input and its background notification/summary protocol have settled;
    // otherwise switching a Bot/mode would kill the still-running Tasks.
    if (
      resultCount > 0 &&
      durableInputCompletion.isCompleted &&
      !ipcDeliveryTracker.hasPendingTurns &&
      processor.getBlockingBackgroundProtocolCount() === 0 &&
      shouldDrain()
    ) {
      log('Drain sentinel detected after query result, ending stream');
      cancelBackgroundResultCompletion();
      clearBackgroundProtocolDebtWatchdog();
      closedDuringQuery = true;
      interruptQueryForShutdown('Drain sentinel detected after query result');
      stream.end();
      ipcPolling = false;
      ipcQueryWatcher.close();
      return;
    }
    // ── 结果后超时：result 已收到，给 host 短暂时间写 _drain ──
    // 注意：不设置 closedDuringQuery — 这只是 stream 清理，不是退出信号。
    // 主循环会继续进入 waitForIpcMessage()，等待 _close/_drain 才退出。
    // 这保证了终端预热等场景下容器不会在查询完成后立即退出。
    if (
      resultReceivedAt &&
      !ipcDeliveryTracker.hasPendingTurns &&
      Date.now() - resultReceivedAt > POST_RESULT_TIMEOUT_MS
    ) {
      log(
        `Post-result timeout (${POST_RESULT_TIMEOUT_MS / 1000}s), closing stream`,
      );
      interruptQueryForShutdown('Post-result timeout');
      stream.end();
      ipcPolling = false;
      ipcQueryWatcher.close();
      return;
    }
    // Maintenance and internal continuation queries must NOT consume later
    // user IPC messages — those belong to the main query loop. Only sentinels
    // are checked above. The preceding truncated query requeues anything it
    // already drained before the continuation disables consumption here.
    if (
      !shouldAcceptIpcMessagesDuringQuery(
        emitOutput,
        acceptIpcMessagesDuringQuery,
      )
    ) {
      return; // No setTimeout needed — watcher will trigger next check on file change
    }

    // 预防性 invariant：当前所有 stream.end() 路径（sentinel handlers / interrupt-before-query
    // / immediate-interrupt）都在同一同步 tick 把 ipcPolling=false，理论上 !ipcPolling 早退
    // 已覆盖 stream.ended=true 的情况；此守护保留作为未来重构时的 invariant 断言，
    // 避免后续改动引入"流已关闭但 polling 未停"的竞态窗口（消息会被 drain 后又被 stream.push 拒绝丢失）。
    if (stream.ended) {
      log(
        'Stream already ended, skipping IPC drain (messages will be picked up by waitForIpcMessage)',
      );
      ipcPolling = false;
      ipcQueryWatcher.close();
      return;
    }

    // Don't pipe user messages before system/init — the SDK ProcessTransport is not
    // ready yet and streamInput() will throw "ProcessTransport is not ready for writing".
    // IPC files remain on disk; we'll drain them once sdkTransportReady is set.
    if (!sdkTransportReady) {
      return;
    }

    const { messages } = drainIpcInput();
    // Claim the entire drained batch in the delivery tracker before the first
    // Memory/Profile await. Previously each file was deleted by drainIpcInput()
    // and registered one at a time, so a close/interrupt during the first await
    // could permanently lose every later file in the batch.
    const acceptedMessages: IpcInputMessage[] = [];
    for (const msg of messages) {
      const becomesCurrentTurn = !ipcDeliveryTracker.hasPendingTurns;
      const accepted = ipcDeliveryTracker.acceptTurn([msg]);
      if (accepted.length === 0) continue;
      acceptedMessages.push(...accepted);
      if (becomesCurrentTurn) {
        durableInputCompletion.activateInput();
        continuationPrevented = false;
        providerFallbackTurns.acceptCurrentTurn([msg]);
        activateCurrentInputTurn(
          msg.receipt?.deliveryId || containerInput.turnId || generateTurnId(),
        );
      }
    }
    acknowledgeRegisteredIpcInputs(messages);

    for (const msg of acceptedMessages) {
      log(
        `Piping IPC message into active query (${msg.text.length} chars, ${msg.images?.length || 0} images)`,
      );
      // A new user turn arrived after a prior result. Cancel that result's
      // post-timeout so the stream cannot close before this turn completes.
      resultReceivedAt = null;
      // Build this queued turn with its own channel context, but do not mutate
      // the runner/MCP "current" context while an older SDK turn still owns
      // output. That ownership changes only after completeNextTurn().
      const queuedChannelContext = normalizeChannelTurnContext(
        msg.channelContext,
        msg.sourceJid ||
          containerInput.currentSourceJid ||
          containerInput.chatJid,
      );
      const [memorySnapshot, ownerProfile] = mcpToolsContext
        ? await Promise.all([
            fetchWorkspaceMemorySnapshot(
              mcpToolsContext,
              msg.text,
              turnNotes.memoryHeld(),
            ),
            fetchHappyClawOwnerProfileTurn(
              mcpToolsContext,
              8_000,
              msg.receipt?.deliveryId,
            ),
          ])
        : [null, null];
      if (msg.receipt?.deliveryId) {
        firstWakeAcknowledger.register(msg.receipt.deliveryId, ownerProfile);
      }
      if (mcpToolsContext && !memorySnapshot) {
        logWarn(
          'Workspace memory snapshot unavailable for warm turn; continuing without durable memory context',
        );
      }
      // The query may have completed while the host snapshot request was in
      // flight. The accepted input remains in the delivery tracker and will be
      // requeued by the caller; never emit a recall trace or push it into an
      // ended SDK stream.
      if (!ipcPolling || stream.ended) return;
      const sdkUuid = randomUUID();
      ipcDeliveryTracker.bindSdkMessageUuid([msg], sdkUuid);
      const rejected = pushUserTurn(
        msg.text,
        msg.images,
        sdkUuid,
        {
          memory: memorySnapshot,
          ownerProfile,
          channelContext: queuedChannelContext,
          channelFormat: channelFormatFor(
            queuedChannelContext,
            containerInput.teamRole,
          ),
          anchor: agentTurnAnchor,
        },
        msg.receipt?.deliveryId ||
          outputCorrelation.currentInputTurnId ||
          containerInput.turnId ||
          generateTurnId(),
        msg.queryRunId || containerInput.queryRunId,
      );
      for (const reason of rejected) {
        emit({
          status: 'success',
          result: `\u26a0\ufe0f ${reason}`,
          newSessionId: undefined,
        });
      }
    }
    // No setTimeout needed — watcher will trigger next check on file change
  };

  const scheduleIpcPoll = createSerializedAsyncTrigger(
    pollIpcDuringQuery,
    (err: unknown) => {
      log(`IPC polling failed: ${err instanceof Error ? err.message : err}`);
    },
  );
  const ipcQueryWatcher = createIpcWatcher(() => {
    if (!ipcPolling) return;
    scheduleIpcPoll();
  });
  // Initial drain to process any pre-existing files
  scheduleIpcPoll();

  const processor = new StreamEventProcessor(emit, log, taskPlan);
  const backgroundProtocolDebtWatchdog = new BackgroundProtocolDebtWatchdog();
  let backgroundProtocolDebtTimer: ReturnType<typeof setTimeout> | undefined;
  let backgroundProtocolFailureExitTimer:
    | ReturnType<typeof setTimeout>
    | undefined;
  let backgroundProtocolFailure: Error | undefined;

  clearBackgroundProtocolDebtWatchdog = () => {
    backgroundProtocolDebtWatchdog.clear();
    if (backgroundProtocolDebtTimer) {
      clearTimeout(backgroundProtocolDebtTimer);
      backgroundProtocolDebtTimer = undefined;
    }
    if (backgroundProtocolFailureExitTimer) {
      clearTimeout(backgroundProtocolFailureExitTimer);
      backgroundProtocolFailureExitTimer = undefined;
    }
  };

  const backgroundHoldKeepalive = new BackgroundHoldKeepalive({
    intervalMs: backgroundHoldKeepaliveIntervalMs(
      containerInput.hostIdleCloseMs,
    ),
    maxMs: BACKGROUND_HOLD_KEEPALIVE_MAX_MS,
    pendingCount: () => processor.getBlockingPendingSdkTaskCount(),
    onTick: () =>
      emit({ status: 'stream', result: null, backgroundHoldKeepalive: true }),
  });

  const armBackgroundProtocolDebtWatchdog = (
    blockingDebtCount: number,
  ): void => {
    if (blockingDebtCount <= 0 || backgroundProtocolFailure) return;
    backgroundProtocolDebtWatchdog.arm();
    if (backgroundProtocolDebtTimer) return;
    backgroundProtocolDebtTimer = setTimeout(() => {
      backgroundProtocolDebtTimer = undefined;
      const unresolved = processor.getBlockingBackgroundProtocolCount();
      const liveTasks = processor.getBlockingPendingSdkTaskCount();
      if (unresolved <= 0 || liveTasks > 0) {
        clearBackgroundProtocolDebtWatchdog();
        return;
      }
      const message =
        `background_protocol_timeout: ${unresolved} completion obligation(s) ` +
        `remained unresolved for ${BACKGROUND_PROTOCOL_DEBT_TIMEOUT_MS}ms`;
      backgroundProtocolFailure = new Error(message);
      logWarn(
        `${message}; interrupting the SDK stream so the durable input can recover`,
      );
      emitResultUsage({}, containerInput.turnId || generateTurnId());
      processor.discardPendingTextOutput();
      interruptQueryForShutdown('Background protocol debt watchdog expired');
      stream.end();
      ipcPolling = false;
      ipcQueryWatcher.close();
      // query.interrupt() normally unwinds the iterator immediately. Keep a
      // bounded escape hatch for a wedged transport so this path can never fall
      // back to the outer 30-minute idle timeout.
      backgroundProtocolFailureExitTimer = setTimeout(() => {
        emit({
          status: 'error',
          result: null,
          error: message,
          newSessionId,
          finalizationReason: 'error',
        });
        forceExitWithSafetyNet(1);
      }, BACKGROUND_PROTOCOL_FAILURE_EXIT_GRACE_MS);
    }, backgroundProtocolDebtWatchdog.remainingMs(BACKGROUND_PROTOCOL_DEBT_TIMEOUT_MS));
  };

  const agentBuilderEnabled = resolveAgentBuilderEnabled(containerInput);
  const memoryPromptName = 'memory-system.workspace' as const;
  const hasMemoryTools = allowedTools.some(
    (tool) =>
      tool === 'mcp__happyclaw__*' ||
      tool === 'mcp__happyclaw__workspace_memory_search' ||
      tool === 'mcp__happyclaw__workspace_memory_get' ||
      tool === 'mcp__happyclaw__workspace_memory_remember' ||
      tool === 'mcp__happyclaw__workspace_memory_update' ||
      tool === 'mcp__happyclaw__workspace_memory_forget',
  );
  const hasWebTools = allowedTools.some(
    (tool) => tool === 'WebSearch' || tool === 'WebFetch',
  );
  const backgroundTaskToolsAvailable = hasBackgroundTaskTools(allowedTools);
  const proactiveInteractiveContract =
    usesProactiveInteractiveContract(containerInput);
  const backgroundResultGate = new QuiescentResultGate(100);
  type BackgroundResultCandidate = {
    finalText: string | null;
    suspectTruncated: boolean;
    pendingBgTasks: number;
    sdkMessageUuid?: string;
    completedAssistantUuid?: string;
  };
  let pendingBackgroundResult: BackgroundResultCandidate | undefined;
  cancelBackgroundResultCompletion = () => {
    backgroundResultGate.activityObserved();
    pendingBackgroundResult = undefined;
    processor.invalidateObservedBackgroundResult();
  };

  const publishResultCandidate = (
    candidate: BackgroundResultCandidate,
    inputTurnCompleted: boolean,
  ): void => {
    if (inputTurnCompleted) {
      clearBackgroundProtocolDebtWatchdog();
      if (!candidate.suspectTruncated) compactionAwaitingCompletion = false;
      silentStopContinues = 0;
      toolLoops.reset();
    }
    const ipcReceipts = inputTurnCompleted
      ? ipcDeliveryTracker.completeAnsweredTurns()
      : undefined;
    const queryIdle = inputTurnCompleted && !ipcDeliveryTracker.hasPendingTurns;
    const activeIpcReceipts =
      inputTurnCompleted && ipcDeliveryTracker.hasPendingTurns
        ? ipcDeliveryTracker.currentTurnReceipts
        : undefined;
    durableInputCompletion.publishResult(
      inputTurnCompleted,
      ipcDeliveryTracker.hasPendingTurns,
    );
    // The host books the hold from this same result.
    if (candidate.pendingBgTasks > 0) backgroundHoldKeepalive.hold();
    else backgroundHoldKeepalive.release();
    emit({
      status: 'success',
      // Proactive SDK text is control-plane only; user-visible speech must
      // cross the send_message delivery boundary. Preserve the completed text
      // only for internal diagnostics and automation result extraction. Public
      // interactive hosts must never project it as a fallback message.
      result: proactiveInteractiveContract ? null : candidate.finalText,
      ...(proactiveInteractiveContract &&
      inputTurnCompleted &&
      !candidate.suspectTruncated &&
      candidate.finalText?.trim()
        ? { proactiveFinalCandidate: candidate.finalText }
        : {}),
      newSessionId,
      sdkMessageUuid: candidate.sdkMessageUuid,
      sourceKind: sourceKindOverride ?? 'sdk_final',
      finalizationReason: candidate.suspectTruncated
        ? 'truncated'
        : 'completed',
      pendingBgTasks: candidate.pendingBgTasks,
      inputTurnCompleted,
      queryIdle,
      ...(ipcReceipts && ipcReceipts.length > 0 ? { ipcReceipts } : {}),
      ...(activeIpcReceipts && activeIpcReceipts.length > 0
        ? { activeIpcReceipts }
        : {}),
    });

    containerInput.turnId = generateTurnId();
    if (inputTurnCompleted) {
      turnNotes.commitAnswered(candidate.completedAssistantUuid);
      providerFallbackTurns.completeHealthyTurn({
        sessionId: newSessionId || sessionId,
        resumeAt: candidate.completedAssistantUuid,
        nextTurnMessages: ipcDeliveryTracker.currentTurnMessages,
      });
    }

    if (!inputTurnCompleted) {
      resultReceivedAt = null;
      return;
    }
    if (!ipcDeliveryTracker.hasPendingTurns) {
      sawPendingBackgroundTasks = false;
      backgroundSummaryForceAttempts = 0;
      resultReceivedAt = Date.now();
      return;
    }

    // The completed output still belongs to A. Activate B only after A's
    // immutable receipt has been emitted.
    resultReceivedAt = null;
    durableInputCompletion.activateInput();
    activateCurrentInputTurn(containerInput.turnId);
    log(
      `Result completed after background drain; keeping stream open for ${ipcDeliveryTracker.pendingTurnCount} accepted follow-up turn(s)`,
    );
  };

  const scheduleBackgroundResultCompletion = (): void => {
    const candidate = pendingBackgroundResult;
    if (!candidate || !processor.canCompleteObservedBackgroundResult()) {
      return;
    }
    backgroundResultGate.schedule(() => {
      if (
        pendingBackgroundResult !== candidate ||
        !processor.canCompleteObservedBackgroundResult()
      ) {
        return;
      }
      pendingBackgroundResult = undefined;
      processor.commitObservedBackgroundResult();
      publishResultCandidate({ ...candidate, pendingBgTasks: 0 }, true);
      log('Background completion debt drained after quiescence');
    });
  };
  // The reference person-like runtime supplies its own complete system prompt
  // instead of inheriting Claude Code's Assistant-oriented preset. Proactive
  // mode follows that boundary while preserving the same SDK tools; without
  // the preset, runtime-baseline carries the working basics it would give.
  const includeClaudePreset =
    !proactiveInteractiveContract &&
    (containerInput.agentProfile?.includeClaudePreset ?? true);
  const sessionPrompts = SESSION_PROMPTS[sessionKind(containerInput)];
  const teamPrompt = sessionPrompts.role
    ? { id: sessionPrompts.role, text: ROLE_PROMPTS[sessionPrompts.role] }
    : undefined;
  const promptPlan = buildHappyClawPromptPlan({
    engine: includeClaudePreset
      ? { id: 'runtime-adaptation', text: RUNTIME_ADAPTATION }
      : { id: 'runtime-baseline', text: RUNTIME_BASELINE },
    platformIdentity: containerInput.agentProfile?.isDefault
      ? HAPPYCLAW_PLATFORM_IDENTITY
      : undefined,
    platformBootstrap:
      containerInput.agentProfile?.isDefault &&
      containerInput.happyClawOwnerProfileEnabled
        ? HAPPYCLAW_PLATFORM_BOOTSTRAP
        : undefined,
    // Agent identity leads platform workspace/context material per the
    // documented Agent-first composition order.
    agentIdentity: buildAgentIdentityPrompt(
      containerInput,
      includeClaudePreset,
    ),
    interaction: INTERACTION_GUIDELINES,
    security: buildSecurityRulesPrompt(),
    ...(workspaceMemoryInstructions && hasMemoryTools
      ? {
          memory: {
            id: memoryPromptName,
            text: workspaceMemoryInstructions,
          },
        }
      : {}),
    ...(agentBuilderEnabled ? { agentBuilder: AGENT_BUILDER_GUIDELINES } : {}),
    ...(teamPrompt ? { team: teamPrompt } : {}),
    // A team role speaks through its work tools: its section replaces the
    // output and delivery contracts, which are built on send_message.
    ...(teamPrompt
      ? {}
      : {
          output: proactiveInteractiveContract
            ? PROACTIVE_OUTPUT_GUIDELINES
            : ASSISTANT_OUTPUT_GUIDELINES,
        }),
    ...(hasWebTools ? { web: WEB_FETCH_GUIDELINES } : {}),
    ...(backgroundTaskToolsAvailable
      ? {
          backgroundTasks:
            BACKGROUND_TASK_GUIDELINES[sessionPrompts.backgroundTasks],
        }
      : {}),
    ...(teamPrompt
      ? {}
      : {
          deliveryContract: proactiveInteractiveContract
            ? PROACTIVE_DELIVERY_CONTRACT
            : ASSISTANT_DELIVERY_CONTRACT,
        }),
  });
  for (const warning of promptPlan.warnings) log(`[WARN] ${warning}`);
  if (promptPlan.errors.length > 0) {
    throw new Error(`prompt_plan_invalid: ${promptPlan.errors.join('; ')}`);
  }
  const systemPromptAppend = promptPlan.text;
  const systemPrompt = buildHappyClawSystemPrompt(
    systemPromptAppend,
    includeClaudePreset,
  );
  const promptAudit = buildPromptAudit(promptPlan);
  if (agentTurnAnchor) promptAudit.turnAnchor = agentTurnAnchor.audit;
  const contextAuditBase = runtimeContextAuditBase(containerInput);

  // 调试观察：HAPPYCLAW_DUMP_PROMPT=true 时把最终 system prompt 输出到 stderr
  // host 已通过 logs/ 捕获 stderr，方便对比改 prompts/*.md 前后的差异
  if (process.env.HAPPYCLAW_DUMP_PROMPT === 'true') {
    log(
      `PROMPT DUMP (${systemPromptAppend.length} chars):\n${systemPromptAppend}\n--- END PROMPT DUMP ---`,
    );
  }

  if (shouldInterrupt()) {
    log('Interrupt sentinel detected before query start, skipping query');
    interruptedDuringQuery = true;
    const cancelledInputs = ipcDeliveryTracker.cancelCurrentTurn();
    cancelledIpcReceipts = cancelledInputs
      .map((message) => message.receipt)
      .filter((receipt): receipt is IpcDeliveryReceipt => !!receipt);
    log(
      `Cancelled ${cancelledInputs.length} IPC input message(s) before the superseded turn started`,
    );
    suppressOutputAfterInterrupt = true;
    ipcPolling = false;
    // 这条 early-return 在下方 try 块之前，不被 finally 覆盖，需就地关闭 watcher（close 幂等）。
    ipcQueryWatcher.close();
    stream.end();
    return {
      newSessionId,
      lastAssistantUuid,
      closedDuringQuery,
      interruptedDuringQuery,
      cancelledIpcReceipts,
      pipedMessagesDuringQuery,
    };
  }

  // Auto-compaction is configured through Claude Code's own environment
  // variables: they outrank the `autoCompactWindow` setting and apply to the
  // window Claude Code resolved for the model, 1M-native models included.
  const claudeRuntimeEnv: ClaudeRuntimeEnv = {
    ...buildClaudeRuntimeEnv(process.env),
    ...defaultToolSearchEnv(
      process.env,
      CLAUDE_PROVIDER_RUNTIME.endpointKind,
      containerInput.toolSearch,
    ),
    ...subagentConcurrencyEnv(containerInput.subagents),
  };
  // The bound connection outranks every settings file the CLI reads (the
  // admin's, the workspace's project and local ones), in host and container
  // mode alike.
  const flagSettings: Record<string, unknown> = {
    ...pinSubagentConcurrency(
      pinMaxOutputTokens(
        pinToolSearch(
          pinBoundProviderSettings({
            ...process.env,
            ...claudeRuntimeEnv,
          }),
          containerInput.toolSearch,
        ),
        containerInput.maxOutputTokens,
      ),
      containerInput.subagents,
    ),
    ...webFetchPreflightSettings(containerInput.webFetchPreflightPolicy),
  };
  const subagentDefinitions = sdkSubagentDefinitions(containerInput);
  const claudeMdExcludes = resolveHostClaudeMdExcludes({
    executionMode: contextAuditBase.executionMode,
    runtimePolicy: containerInput.agentProfile?.runtimePolicy,
    externalClaudeDir: contextAuditBase.externalClaudeDir,
    homeDir: process.env.HOME,
    projectRoot: contextAuditBase.projectRoot,
    cwd: WORKSPACE_GROUP,
  });
  if (claudeMdExcludes.length > 0) {
    flagSettings.claudeMdExcludes = claudeMdExcludes;
    contextAuditBase.claudeMdExcludes = claudeMdExcludes;
  }
  // Resolve the actual claude CLI path for the SDK.
  // Container builds remove the SDK's duplicate native optionalDependencies,
  // so the image requires its verified @anthropic-ai/claude-code binary.
  // Windows keeps the same bundled-first fallback it has always needed. Other
  // host runtimes retain their existing PATH resolution contract.
  const requireBundledClaude =
    process.env.HAPPYCLAW_REQUIRE_BUNDLED_CLAUDE === '1';
  let pathToClaudeCodeExecutable: string | undefined =
    requireBundledClaude || process.platform === 'win32'
      ? resolveBundledClaudeCli()
      : undefined;
  if (!pathToClaudeCodeExecutable) {
    try {
      // `which` 在 Windows 上不存在，改用 `where`；其多行输出取第一行。
      const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
      const resolvedPath = execFileSync(lookupCmd, ['claude'], {
        timeout: 5_000,
        encoding: 'utf-8',
      })
        .split(/\r?\n/)[0]
        .trim();
      if (resolvedPath) {
        pathToClaudeCodeExecutable = resolvedPath;
      }
    } catch {
      // Fallback: try to find it in common locations
      const commonPaths = [
        '/usr/local/bin/claude',
        '/usr/bin/claude',
        path.join(process.env.HOME || '/root', '.local/bin/claude'),
        // 容器内 agent-runner 的本地依赖（package.json 声明了 @anthropic-ai/claude-code）
        '/app/node_modules/.bin/claude',
      ];
      for (const p of commonPaths) {
        if (fs.existsSync(p)) {
          pathToClaudeCodeExecutable = p;
          break;
        }
      }
    }
  }

  // Claude Code plugins injected by HappyClaw main process via ContainerInput.
  // SDK converts this array to `--plugin-dir <path>` args for the spawned
  // claude CLI, which loads each plugin's commands/agents/hooks/skills/mcp.
  // Paths are already runtime-translated upstream (container-internal for
  // Docker, host absolute for host mode).
  const userPlugins =
    activeAgentMcpPolicy.loadUserPlugins &&
    containerInput.plugins &&
    containerInput.plugins.length > 0
      ? containerInput.plugins.map((plugin) => ({
          ...plugin,
          ...(activeAgentMcpPolicy.skipPluginMcpDiscovery
            ? { skipMcpDiscovery: true }
            : {}),
        }))
      : undefined;
  if (userPlugins) {
    log(
      `Loading ${userPlugins.length} plugin(s): ${userPlugins.map((p) => p.path).join(', ')}`,
    );
  }
  const effectiveDisallowedTools = [
    ...new Set([
      ...RUNNER_DISALLOWED_BUILTIN_TOOLS,
      ...teamDisallowedTools(containerInput.teamRole),
      ...(disallowedTools ?? []),
    ]),
  ];
  const userMcpServers = activeAgentMcpPolicy.includeUserMcpServers
    ? loadUserMcpServers()
    : {};
  // HappyClaw's own server wins a name clash, as it did when both shared one
  // mcpServers object.
  const { happyclaw: _shadowed, ...externalMcpServers } = userMcpServers;
  // Flag settings carry the connection token and user MCP servers their
  // credentials: they go to the CLI as 0600 files, not argv (see
  // cli-secret-files.ts). Written inside the try so a failed write still
  // closes the IPC watcher; removed in the finally below.
  let cliSecretFiles: CliSecretFiles | undefined;

  try {
    cliSecretFiles = writeCliSecretFiles(flagSettings, externalMcpServers);
    const agentEffort = resolveRunSdkEffort(containerInput);
    log(
      agentEffort
        ? `Run effort: ${agentEffort}`
        : containerInput.launchEffort === null
          ? 'Run effort: none passed (nothing picked for a model whose efforts are unknown, or the model takes none)'
          : 'Run effort: inherit Provider/SDK default',
    );
    const runThinking = resolveRunSdkThinking(containerInput);
    if (runThinking.type === 'disabled') {
      log('Run thinking: off (the model does not reason)');
    }
    if (containerInput.toolSearch) log('Run tool search: on');
    if (containerInput.maxOutputTokens) {
      log(`Run reply limit: ${containerInput.maxOutputTokens} (pinned)`);
    }
    if (Object.keys(claudeRuntimeEnv).length > 0) {
      log(
        `Claude runtime env: ${Object.entries(claudeRuntimeEnv)
          .map(([key, value]) => `${key}=${value}`)
          .join(' ')}`,
      );
    }
    const sdkCompat = withHappyClawSubagentContract({
      ...(pathToClaudeCodeExecutable && { pathToClaudeCodeExecutable }),
      ...queryModelRuntime.queryModelOptions,
      cwd: WORKSPACE_GROUP,
      // `env` replaces the child environment, so it starts from ours.
      env: { ...process.env, ...claudeRuntimeEnv },
      // Capturing stderr here (instead of DEBUG_CLAUDE_AGENT_SDK, which also
      // switches the CLI into debug mode) keeps startup failures visible.
      stderr: logClaudeCliStderr,
      resume: sessionId,
      ...(sessionId && resumeAt ? { resumeSessionAt: resumeAt } : {}),
      systemPrompt,
      allowedTools,
      disallowedTools: effectiveDisallowedTools,
      thinking: runThinking,
      ...(agentEffort ? { effort: agentEffort } : {}),
      ...(subagentDefinitions ? { agents: subagentDefinitions } : {}),
      permissionMode: 'bypassPermissions' as const,
      allowDangerouslySkipPermissions: true,
      // Registers AskUserQuestion, which the CLI omits without a handler.
      // bypassPermissions still approves ordinary calls before it is asked.
      canUseTool: runnerCanUseTool,
      agentProgressSummaries: true,
      settingSources: activeAgentMcpPolicy.settingSources,
      // New hosts pass the canonical manifest. Undefined preserves compatibility
      // with older hosts; an explicit [] intentionally enables no Skills.
      skills:
        containerInput.skillManifest?.selectedSkillIds ?? ('all' as const),
      includePartialMessages: true,
      // Forward sub-agent (Agent tool, legacy name Task) text/thinking. The SDK
      // delivers them as complete assistant/user messages carrying
      // parent_tool_use_id, one per finished content block, not as token-level
      // stream events: the card's sub-agent transcript advances block by block
      // instead of only filling in when the subagent completes.
      forwardSubagentText: true,
      settings: cliSecretFiles.settingsPath,
      ...(cliSecretFiles.mcpConfigPath
        ? { extraArgs: { 'mcp-config': cliSecretFiles.mcpConfigPath } }
        : {}),
      ...(userPlugins && { plugins: userPlugins }),
      ...(activeAgentMcpPolicy.strictMcpConfig
        ? { strictMcpConfig: true }
        : {}),
      mcpServers: { happyclaw: mcpServerConfig },
      hooks: {
        PreToolUse: [
          {
            matcher: WORKSPACE_MEMORY_WRITE_GUARD_MATCHER,
            hooks: [createWorkspaceMemoryWriteGuard()],
          },
        ],
        PostCompact: [
          {
            hooks: [
              createPostCompactHook(() => {
                firstResponseWatchdog?.endCompaction();
                turnNotes.endCompaction();
              }),
            ],
          },
        ],
        PreCompact: [
          {
            hooks: [
              createPreCompactHook({
                emit,
                getFullText: () => processor.getFullText(),
                resetFullText: () => processor.resetFullTextAccumulator(),
                onCompactionStart: () => {
                  firstResponseWatchdog?.beginCompaction(
                    SDK_COMPACTION_RESPONSE_TIMEOUT_MS,
                  );
                  turnNotes.beginCompaction();
                },
              }),
            ],
          },
        ],
        SessionStart: [
          { matcher: 'compact', hooks: [restoreTurnNotesAfterCompaction] },
        ],
        UserPromptSubmit: [{ hooks: [restoreTurnNotesOnSessionChange] }],
      },
    });
    log(
      `Subagent runtime contract: ${sdkCompat.audit.enabled ? 'enabled' : 'disabled'} (${sdkCompat.audit.hash.slice(0, 12)})`,
    );
    queryTiming = new QueryStartupTiming({
      mode: sessionId ? 'resume' : 'fresh',
      source: sourceKindOverride ?? 'input',
      queryRunId: containerInput.queryRunId,
    });
    queryCache = new QueryCacheUsage(containerInput.queryRunId);
    const q = query({
      prompt: stream,
      options: sdkCompat.options,
    });
    queryRef = q;
    firstResponseWatchdog = new SdkFirstResponseWatchdog(
      SDK_FIRST_RESPONSE_TIMEOUT_MS,
      (phase, timeoutMs) => {
        // WARN, not info: the host only forwards warn-and-above from the runner,
        // and this line is the sole diagnostic for a liveness stall.
        logWarn(
          `No model response event within ${timeoutMs}ms (${phase}); reporting a transient liveness timeout (account health untouched)`,
        );
        publishProviderFailure({
          error: 'server_error',
          failureClass: 'transient',
          livenessTimeout: true,
        });
        processor.discardPendingTextOutput();
        processor.cleanup();
        stream.end();
        // Give the framed stdout control signal one event-loop turn to flush
        // before terminating a transport that stopped yielding SDK messages.
        setTimeout(
          () => forceExitWithSafetyNet(0),
          SDK_PROVIDER_FAILURE_EXIT_GRACE_MS,
        );
      },
    );
    if (shouldInterrupt()) {
      firstResponseWatchdog.clear();
      log(
        'Interrupt sentinel already present when query started, interrupting immediately',
      );
      interruptedDuringQuery = true;
      const cancelledInputs = ipcDeliveryTracker.cancelCurrentTurn();
      cancelledIpcReceipts = cancelledInputs
        .map((message) => message.receipt)
        .filter((receipt): receipt is IpcDeliveryReceipt => !!receipt);
      log(
        `Cancelled ${cancelledInputs.length} IPC input message(s) as the superseded turn started`,
      );
      suppressOutputAfterInterrupt = true;
      // A query that has not started has no sub-agents to wait for.
      stopActiveTurn(q, 'Immediate interrupt call');
      stream.end();
      ipcPolling = false;
    }
    let contextAuditStarted = false;
    const publishContextAudit = async (
      pluginWarnings: string[],
    ): Promise<void> => {
      let contextUsage: SDKControlGetContextUsageResponse | undefined;
      let contextUsageEstimated = false;
      try {
        const startupUsage = await readStartupContextUsage((detail) =>
          runSdkControlWithTimeout(
            'getContextUsage',
            () => q.getContextUsage({ detail }),
            SDK_CONTEXT_USAGE_TIMEOUT_MS,
          ),
        );
        contextUsage = startupUsage.usage;
        contextUsageEstimated = startupUsage.estimated;
        if (startupUsage.recheckError !== undefined) {
          const reason = startupUsage.recheckError;
          log(
            `[debug] exact context count failed, keeping the estimate: ${reason instanceof Error ? reason.message : String(reason)}`,
          );
        }
        if (contextUsage.skills) {
          log(
            `Skills: ${contextUsage.skills.includedSkills}/${contextUsage.skills.totalSkills} loaded, ${contextUsage.skills.tokens} tokens`,
          );
        }
        log(
          `Context: ${contextUsage.totalTokens}/${contextUsage.maxTokens} tokens (${contextUsage.percentage.toFixed(1)}%, ${contextUsageEstimated ? 'estimated' : 'counted'})`,
        );
      } catch (ctxErr) {
        log(
          `[debug] getContextUsage failed: ${ctxErr instanceof Error ? ctxErr.message : String(ctxErr)}`,
        );
      }
      // The query may have ended while the control request was in flight;
      // its frames would then be correlated with a later query.
      if (queryFinished) return;
      const contextAudit = enrichContextAudit(
        contextAuditBase,
        promptAudit,
        contextUsage,
      );
      contextAudit.subagentContract = sdkCompat.audit;
      for (const warning of pluginWarnings) {
        contextAudit.warnings.push(warning);
        logWarn(warning);
      }
      const contextBudget = assessContextBudget(
        contextUsage,
        contextUsageEstimated,
      );
      contextAudit.contextBudget = contextBudget;
      if (contextBudget.warning) {
        contextAudit.warnings.push(contextBudget.warning);
        log(`[WARN] ${contextBudget.warning}`);
      }
      // 1M 上下文缩水告警：带 [1m] 后缀的模型期望约 1M 上下文窗口，若 SDK / 模型资格判定
      // 静默退回（例如 200K），在此立即暴露而非等到溢出。push 进 warnings 会让下方
      // emit 的 displayLevel 自动升为 'primary'，在前端醒目展示。
      if (
        isExtendedContextModel(queryModelRuntime.model) &&
        contextUsage &&
        contextUsage.maxTokens > 0 &&
        contextUsage.maxTokens < 900_000
      ) {
        contextAudit.warnings.push(
          `上下文窗口仅 ${Math.round(contextUsage.maxTokens / 1000)}K tokens（预期约 1M），1M 上下文可能未生效`,
        );
        log(
          `[WARN] 1M context not active: maxTokens=${contextUsage.maxTokens}`,
        );
      }
      emit({
        status: 'stream',
        result: null,
        streamEvent: {
          eventType: 'context_audit',
          agentScope: 'system',
          displayLevel: contextAudit.warnings.length > 0 ? 'primary' : 'detail',
          title: 'Agent Context',
          summary: `${contextAudit.skills.includedSkills ?? contextAudit.skills.totalSkills ?? 0} skills · ${contextAudit.rules.fileCount} rules`,
          contextAudit,
        },
      });
      if (
        contextBudget.status === 'hard_exceeded' &&
        contextBudget.startupTokens !== undefined &&
        contextBudget.maxTokens !== undefined &&
        contextBudget.hardThreshold !== undefined
      ) {
        const message =
          contextBudget.error ?? 'startup context budget exceeded';
        if (resultCount > 0 || durableInputCompletion.isCompleted) {
          // The audit runs in the background; once this query published a
          // result, failing the runner would contradict a delivered final.
          logWarn(
            `${message}; detected after this query already published a result, letting the turn finish`,
          );
          return;
        }
        log(`[ERROR] ${message}`);
        contextBudgetExceeded = {
          startupTokens: contextBudget.startupTokens,
          maxTokens: contextBudget.maxTokens,
          hardThreshold: contextBudget.hardThreshold,
          message,
        };
        // A deterministic configuration error: hide whatever the turn
        // already streamed and stop it.
        suppressOutputAfterInterrupt = true;
        processor.discardPendingTextOutput();
        interruptQueryForShutdown('Startup context budget exceeded');
        stream.end();
        ipcPolling = false;
        ipcQueryWatcher.close();
      }
    };
    for await (const message of q) {
      firstResponseWatchdog.observe(message.type);
      const timingLine = queryTiming.observe(message);
      if (timingLine) logInfo(timingLine);
      queryCache.observe(message);
      if (message.type === 'system') {
        const frame = message as {
          subtype?: string;
          compact_result?: string;
          retry_delay_ms?: number;
        };
        if (
          frame.subtype === 'compact_boundary' ||
          (frame.subtype === 'status' && frame.compact_result)
        ) {
          firstResponseWatchdog.endCompaction();
        } else if (frame.subtype === 'api_retry') {
          firstResponseWatchdog.observeRetry(frame.retry_delay_ms ?? 0);
        }
      }
      const bookkeepingFrame = isSdkBookkeepingFrame(message);
      const preservesObservedBackgroundResult =
        bookkeepingFrame ||
        (message.type === 'system' &&
          (message.subtype === 'background_tasks_changed' ||
            message.subtype === 'task_notification' ||
            (message.subtype === 'session_state_changed' &&
              message.state === 'idle'))) ||
        (message.type === 'user' &&
          message.origin?.kind === 'task-notification' &&
          message.shouldQuery === false);
      backgroundResultGate.activityObserved();
      if (!preservesObservedBackgroundResult && pendingBackgroundResult) {
        pendingBackgroundResult = undefined;
        processor.invalidateObservedBackgroundResult();
      }
      // activityObserved() cancelled the quiet-period timer; a bookkeeping
      // frame changes no drain state, so restart it or the Result waits for
      // the idle close.
      if (bookkeepingFrame) scheduleBackgroundResultCompletion();
      if (providerFailurePublished) {
        continue;
      }
      if (providerFailureTurn) {
        // The failed turn and any already-accepted later turns will be replayed
        // from the pre-failure anchor by runQuery(); suppress this spent stream.
        continue;
      }
      // A rejected subscription limit is a structured SDK signal. Record its
      // blast radius and terminate this SDK attempt immediately. Some
      // third-party CLIs never emit a Result after this event, so merely
      // remembering it would clear the first-response watchdog and recreate
      // the original indefinite "thinking" state.
      if (message.type === 'rate_limit_event') {
        const info: SDKRateLimitInfo = message.rate_limit_info;
        publishProviderQuotaObservation(info);
        if (isTerminalSdkRateLimitRejection(info)) {
          const limitDecision = decideProviderLimitAction({
            structuredRejection: { rateLimitType: info.rateLimitType },
            result: null,
            canFallback: PROVIDER_FALLBACK_MODELS.canActivateFallback,
          });
          if (limitDecision.action === 'provider_failure') {
            log(
              `Account rate limit rejected (${info.rateLimitType ?? 'unknown'}, resetsAt=${
                info.resetsAt ?? 'none'
              }); marking provider unhealthy immediately`,
            );
            publishProviderFailure({
              error: 'rate_limit',
              failureClass: 'account',
              rateLimitResetsAt: info.resetsAt,
            });
            processor.discardPendingTextOutput();
            processor.cleanup();
            assistantTextTracker.reset();
            canonicalAssistantUuid = undefined;
            stream.end();
            stopActiveTurn(q, 'Rate-limit interrupt');
            return {
              newSessionId,
              lastAssistantUuid,
              closedDuringQuery,
              interruptedDuringQuery,
              cancelledIpcReceipts,
              pipedMessagesDuringQuery,
              providerAccountFailure: true,
            };
          }
          if (
            limitDecision.action === 'model_fallback' &&
            limitDecision.scope &&
            PROVIDER_FALLBACK_MODELS.activateForScope(limitDecision.scope)
          ) {
            providerFailureTurn = providerFallbackTurns.snapshotFailure({
              ipcMessages: ipcDeliveryTracker.currentTurnMessages,
              laterIpcMessages: ipcDeliveryTracker.laterTurnMessages,
              turnId: containerInput.turnId,
            });
            log(
              `Model-specific rate limit rejected; retrying current turn with fallback model ${PROVIDER_FALLBACK_MODELS.fallbackModel}`,
            );
            emitModelFallbackNotice();
            writeOutput({
              status: 'stream',
              result: null,
              providerFailureRetrying: true,
              turnId: containerInput.turnId,
              sessionId: newSessionId || sessionId,
            });
            processor.discardPendingTextOutput();
            processor.cleanup();
            assistantTextTracker.reset();
            canonicalAssistantUuid = undefined;
            stream.end();
            ipcPolling = false;
            ipcQueryWatcher.close();
            stopActiveTurn(q, 'Model-fallback interrupt');
            return {
              newSessionId,
              lastAssistantUuid,
              closedDuringQuery,
              interruptedDuringQuery,
              cancelledIpcReceipts,
              pipedMessagesDuringQuery,
              providerFailureTurn,
              providerAccountFailure: false,
            };
          }

          // No model tier left on this account. Per-model quotas are per
          // account, so another account still has an untouched budget for the
          // primary model — hand this one back to the host pool instead of
          // dead-ending the turn. The host only surfaces the notice below once
          // every account is exhausted.
          log(
            `Model tiers exhausted on this account (${info.rateLimitType ?? 'unknown'}, resetsAt=${
              info.resetsAt ?? 'none'
            }); quarantining profile for failover`,
          );
          publishProviderFailure({
            error: 'rate_limit',
            failureClass: 'account',
            rateLimitResetsAt: info.resetsAt,
            failureNotice: MODEL_LIMIT_EXHAUSTED_NOTICE,
            rateLimitScope: 'model',
          });
          processor.discardPendingTextOutput();
          processor.cleanup();
          assistantTextTracker.reset();
          canonicalAssistantUuid = undefined;
          stream.end();
          stopActiveTurn(q, 'Model-limit interrupt');
          return {
            newSessionId,
            lastAssistantUuid,
            closedDuringQuery,
            interruptedDuringQuery,
            cancelledIpcReceipts,
            pipedMessagesDuringQuery,
            providerAccountFailure: true,
          };
        } else if (info.status === 'allowed_warning') {
          processor.emitStatus(`接近 API 限流阈值`);
        }
        continue;
      }

      // 流式事件处理
      if (message.type === 'stream_event') {
        // 重放消息是完整消息、不产生 partial stream_event——见到 stream_event
        // 即说明新 turn 的 LLM 调用已开始。
        sawLiveTurnActivity = true;
        // message_delta carries the final output count of the call; record
        // it even when the superseded reply is hidden, its usage is real.
        assistantUsageCollector.observeStreamEvent(
          message as unknown as Record<string, unknown>,
        );
        // A call just finished: the live totals for the run status bar.
        // Display only; the ledger settles at the result.
        const usageProgress = assistantUsageCollector.takeUsageProgress();
        if (usageProgress && !suppressOutputAfterInterrupt) {
          emit({
            status: 'stream',
            result: null,
            streamEvent: { eventType: 'usage_progress', usageProgress },
          });
        }
        if (!suppressOutputAfterInterrupt) {
          visibleOutputStarted = true;
        }
        if (suppressOutputAfterInterrupt) {
          continue;
        }
        if (
          (message.parent_tool_use_id ?? null) === null &&
          message.event.type === 'message_start' &&
          processor.getBlockingBackgroundCompletionDebtCount() > 0 &&
          ipcDeliveryTracker.pendingTurnCount <= 1
        ) {
          // Compatibility fallback for CLI builds which omit
          // user.origin=task-notification. Never apply it while B is already
          // accepted, or B's assistant activity could repay A's debt.
          processor.observeBackgroundNotificationActivity();
          // The hard watchdog only bounds arrival of the completion-driven
          // continuation. Once that continuation has started, normal SDK
          // response/tool watchdogs own its execution time; a legitimate long
          // synthesis must not inherit the notification-arrival deadline.
          clearBackgroundProtocolDebtWatchdog();
        }
        processor.processStreamEvent(message as any);
        continue;
      }

      if (message.type === 'tool_progress') {
        if (isHookToolProgress(message)) continue;
        if (!suppressOutputAfterInterrupt) {
          visibleOutputStarted = true;
        }
        if (suppressOutputAfterInterrupt) {
          continue;
        }
        processor.processToolProgress(message as any);
        continue;
      }

      if (message.type === 'tool_use_summary') {
        if (!suppressOutputAfterInterrupt) {
          visibleOutputStarted = true;
        }
        if (suppressOutputAfterInterrupt) {
          continue;
        }
        processor.processToolUseSummary(message as any);
        continue;
      }

      // System messages
      if (message.type === 'system') {
        const sys = message as any;
        if (
          sys.subtype === 'informational' &&
          sys.prevent_continuation === true
        ) {
          continuationPrevented = true;
          logWarn(
            `Claude Code stopped the turn: ${String(sys.content ?? '').slice(0, 300)}`,
          );
        }
        const handled = processor.processSystemMessage(sys);
        if (
          sys.subtype === 'background_tasks_changed' ||
          (sys.subtype === 'task_notification' &&
            sys.reason === 'unfinished_at_resume') ||
          (sys.subtype === 'session_state_changed' && sys.state === 'idle')
        ) {
          scheduleBackgroundResultCompletion();
        }
        if (handled) {
          continue;
        }
      }

      if (processor.processMiscMessage(message as any)) {
        continue;
      }

      messageCount++;
      const msgType =
        message.type === 'system'
          ? `system/${(message as { subtype?: string }).subtype}`
          : message.type;
      const msgParentToolUseId = (message as any).parent_tool_use_id ?? null;
      // 诊断：对所有 assistant/user 消息打印 parent_tool_use_id 和内容块类型
      if (message.type === 'assistant' || message.type === 'user') {
        const rawParent = (message as any).parent_tool_use_id;
        const contentTypes = Array.isArray((message as any).message?.content)
          ? ((message as any).message.content as Array<{ type: string }>)
              .map((b) => b.type)
              .join(',')
          : typeof (message as any).message?.content === 'string'
            ? 'string'
            : 'none';
        log(
          `[msg #${messageCount}] type=${msgType} parent_tool_use_id=${rawParent === undefined ? 'UNDEFINED' : rawParent === null ? 'NULL' : rawParent} content_types=[${contentTypes}] keys=[${Object.keys(message).join(',')}]`,
        );
      } else {
        log(
          `[msg #${messageCount}] type=${msgType}${msgParentToolUseId ? ` parent=${msgParentToolUseId.slice(0, 12)}` : ''}`,
        );
      }

      // ── Resume 重放消息防御 ──
      // 1) uuid 命中旧 transcript 的 assistant/user → 完全跳过（不累积文本、不置
      //    visibleOutputStarted、不触发 tool_result 处理）。init 等运行时事件
      //    不入 transcript，uuid 不会命中，照常处理（幂等）。
      // 2) resume 时 CLI 现场合成的 result（不入 transcript、uuid 全新）用双重
      //    判别：num_turns === 0 内在指纹（真实 success result 恒 ≥1，不依赖到达
      //    时序、也不依赖 transcript 文件能否找到），或活体信号出现之前到达。
      //    error result 永不跳过（新 turn 可能不产生任何输出直接失败）。
      //    检查必须在 visibleOutputStarted 置位之前——被跳过的合成 result 不得
      //    影响 interrupt 抑制判定。
      const incomingUuid = (message as { uuid?: string }).uuid;
      if (replayedUuids && incomingUuid && replayedUuids.has(incomingUuid)) {
        log(
          `[replay-skip] ${msgType} uuid=${incomingUuid.slice(0, 8)} (replayed from resumed session)`,
        );
        continue;
      }
      // SDK 0.3.274 起排队的后台任务完成共用一次模型调用：每条通知仍各有一条
      // success result，但除最后一条外都是空占位（num_turns === 0、origin 为
      // task-notification），非恢复会话同样会收到。占位只结清它所代表通知的
      // 完成债务，既不是回复也不是输入完成边界——否则共享调用开始前的延迟
      // （如 UserPromptSubmit hook）一旦超过静默窗口，就会发布 result=null 的
      // 完成帧，让主进程提前把输入/查询当作已结束。放在恢复会话指纹判别之前，
      // 使恢复会话里的占位同样结清债务。
      if (isMergedBackgroundCompletionPlaceholder(message)) {
        if (emitOutput) processor.observeMergedCompletionPlaceholder();
        log(
          '[bg-placeholder] merged background-completion result (num_turns=0); waiting for the shared reply',
        );
        continue;
      }
      if (
        isResumedQuery &&
        message.type === 'result' &&
        message.subtype === 'success'
      ) {
        const numTurns = (message as { num_turns?: number }).num_turns;
        if (numTurns === 0 || !sawLiveTurnActivity) {
          log(
            `[replay-skip] synthetic result (num_turns=${numTurns}, live=${sawLiveTurnActivity}) from resumed session`,
          );
          continue;
        }
      }
      if (
        proactiveInteractiveContract &&
        isCliNoVisibleOutputCompanion(message) &&
        proactiveFinalWasDeliveredForInput(
          mcpToolsContext?.proactiveFinalDeliveredInputTurnId,
          outputCorrelation.currentInputTurnId,
        )
      ) {
        // Older CLIs inject this synthetic user turn after a tool-only response
        // and immediately start another model call. The native final is already
        // physically ACKed, so seal the exact input now and interrupt that
        // redundant companion before it can produce a second final.
        log(
          `Suppressing CLI no-visible-output companion after Proactive final ACK for ${outputCorrelation.currentInputTurnId}`,
        );
        // resumeSessionAt accepts any chain UUID. Anchor after the synthetic
        // companion (rather than the earlier assistant tool_use) so the next
        // warm turn cannot revive a dangling send_message call or replay the
        // just-completed user input.
        const companionUuid = (message as { uuid?: string }).uuid;
        const completionUuid = companionUuid || lastAssistantUuid;
        if (completionUuid) lastAssistantUuid = completionUuid;
        cancelBackgroundResultCompletion();
        emitResultUsage({}, containerInput.turnId || generateTurnId());
        processor.cleanup();
        assistantTextTracker.reset();
        canonicalAssistantUuid = undefined;
        publishResultCandidate(
          {
            finalText: null,
            suspectTruncated: false,
            pendingBgTasks: 0,
            sdkMessageUuid: completionUuid,
            completedAssistantUuid: completionUuid,
          },
          true,
        );
        stream.end();
        ipcPolling = false;
        ipcQueryWatcher.close();
        // The completed input has left the tracker, so every turn it still
        // holds was already written to Claude Code and is queued there.
        stopActiveTurn(
          q,
          'No-visible companion interrupt',
          ipcDeliveryTracker.pendingTurnCount,
        );
        return {
          newSessionId,
          lastAssistantUuid,
          closedDuringQuery,
          interruptedDuringQuery,
          cancelledIpcReceipts,
          pipedMessagesDuringQuery,
          durableInputTurnCompleted: true,
          providerAccountFailure: false,
        };
      }
      if (message.type === 'assistant') {
        sawLiveTurnActivity = true;
      } else if (message.type === 'user') {
        // CLI 合成/注入的 user 消息（任务完成通知、重放回显）不代表新 LLM 调用
        // 已开始，不得提前翻转活体信号——否则其后的重放合成 result 会漏判。
        const um = message as {
          isReplay?: boolean;
          isSynthetic?: boolean;
          origin?: { kind?: string };
        };
        if (
          !um.isReplay &&
          !um.isSynthetic &&
          um.origin?.kind !== 'task-notification'
        ) {
          sawLiveTurnActivity = true;
        }
        if (um.origin?.kind === 'task-notification') {
          if ((message as { shouldQuery?: boolean }).shouldQuery === false) {
            processor.observeBackgroundNotificationWithoutQuery();
            clearBackgroundProtocolDebtWatchdog();
            scheduleBackgroundResultCompletion();
          } else {
            processor.observeBackgroundNotificationActivity();
            clearBackgroundProtocolDebtWatchdog();
          }
        }
      }

      if (message.type !== 'system') {
        visibleOutputStarted = true;
      }
      // Collect Claude's per-API-call assistant usage before any presentation
      // suppression. A stopped/steered reply may be hidden, but its provider
      // usage is still real. The collector deduplicates repeated message IDs
      // and keeps the largest final snapshot, matching Kaboo's transcript
      // parser contract.
      if (message.type === 'assistant') {
        assistantUsageCollector.ingest(
          message as unknown as Record<string, unknown>,
        );
      }
      if (suppressOutputAfterInterrupt && message.type !== 'system') {
        if (message.type === 'result') {
          resultCount++;
          // Deliberately suppress the superseded reply, not the provider bill.
          // SDK error/interrupted results can still carry real usage.
          emitResultUsage(
            message as unknown as Record<string, unknown>,
            containerInput.turnId || generateTurnId(),
          );
          resultReceivedAt = Date.now();
        }
        log(`[msg #${messageCount}] suppressed after early interrupt`);
        continue;
      }

      // Checked before sub-agent routing: a sub-agent's account verdict (usage
      // limit, billing, auth) must fail over like the parent's would, instead
      // of being rendered as sub-agent text and silently ending that task.
      const assistantError =
        message.type === 'assistant' && 'uuid' in message
          ? (message as { error?: SDKAssistantMessageError }).error
          : undefined;
      if (assistantError) {
        // Assistant.error is itself a terminal SDK-attempt boundary for the
        // main agent. The classifier only selects the host disposition; it
        // must never decide whether we keep waiting for a Result which
        // compatible endpoints may never emit.
        const assistantErrorClass = resolveAssistantErrorAttemptBoundary({
          error: assistantError,
          parentToolUseId: msgParentToolUseId,
          errorText: assistantMessageText(message),
        });
        if (assistantErrorClass) {
          log(
            `Assistant provider error (${assistantError}${
              msgParentToolUseId
                ? `, sub-agent ${String(msgParentToolUseId).slice(0, 12)}`
                : ''
            }); classified as ${assistantErrorClass}`,
          );
          publishProviderFailure({
            error: assistantError,
            failureClass: assistantErrorClass,
            errorText: assistantMessageText(message),
          });
          processor.discardPendingTextOutput();
          processor.cleanup();
          assistantTextTracker.reset();
          canonicalAssistantUuid = undefined;
          stream.end();
          if (msgParentToolUseId) {
            // The parent loop is still mid-tool and would otherwise keep
            // spending this attempt on an account the host is quarantining.
            stopActiveTurn(q, 'Sub-agent provider-error interrupt');
          }
          return {
            newSessionId,
            lastAssistantUuid,
            closedDuringQuery,
            interruptedDuringQuery,
            cancelledIpcReceipts,
            pipedMessagesDuringQuery,
            providerAccountFailure: true,
          };
        }
      }

      if (message.type === 'assistant') {
        for (const hit of toolLoops.observeAssistantMessage(message)) {
          logWarn(
            `[tool-loop] suspected rule=${hit.rule} tool=${hit.tool} count=${hit.count} distinct=${hit.distinct} scope=${hit.scope} ${logCorrelation()}`,
          );
        }
      }

      // ── 子 Agent 消息转 StreamEvent ──
      if (processor.processSubAgentMessage(message as any)) {
        continue;
      }

      // ── Main-agent tool results → tool_result stream events ──
      // (sub-agent results are handled inside processSubAgentMessage above)
      if (message.type === 'user') {
        processor.processMainToolResults(message as any);
      }

      if (message.type === 'assistant' && 'uuid' in message) {
        lastAssistantUuid = (message as { uuid: string }).uuid;
        const assistantMsg = message as Record<string, unknown>;
        if ((assistantMsg.parent_tool_use_id ?? null) === null) {
          if (!assistantError && emitOutput && mcpToolsContext) {
            const inputTurnId = outputCorrelation.currentInputTurnId;
            const acknowledged = await firstWakeAcknowledger.acknowledge(
              inputTurnId,
              (candidate) =>
                acknowledgeHappyClawOwnerProfileFirstWake(
                  mcpToolsContext,
                  candidate.leaseToken,
                  candidate.inputTurnId,
                ),
            );
            if (acknowledged) {
              log(
                `Acknowledged HappyClaw first-wake after healthy Assistant progress for ${inputTurnId}`,
              );
            }
          }
          if (
            processor.getBlockingBackgroundCompletionDebtCount() > 0 &&
            ipcDeliveryTracker.pendingTurnCount <= 1
          ) {
            processor.observeBackgroundNotificationActivity();
            clearBackgroundProtocolDebtWatchdog();
          }
          const assistantBody = assistantMsg.message as
            | Record<string, unknown>
            | undefined;
          replyShape.observe(assistantBody);
          const msgContent = assistantBody?.content;
          if (Array.isArray(msgContent)) {
            // 以整次模型响应（message.id）为原子分类：只要含 top-level
            // tool_use，该响应全部 text 都是过程旁白；完全不含工具的响应
            // 才能在 SDK Result 缺失时作为候选正文。
            const sawText = assistantTextTracker.addContentBlocks(
              msgContent as Array<{ type: string; text?: string }>,
              typeof assistantBody?.id === 'string'
                ? assistantBody.id
                : undefined,
            );
            if (sawText) {
              canonicalAssistantUuid = assistantMsg.uuid as string;
            }
          }
        }
        processor.processAssistantMessage(message as any);
      }

      if (message.type === 'system' && message.subtype === 'init') {
        newSessionId = message.session_id;
        turnNotes.bindSession(newSessionId);
        taskPlan.bindSession(newSessionId, sessionId !== undefined);
        log(`Session initialized: ${newSessionId}`);
        // Mark transport ready and drain any IPC messages that arrived before init.
        sdkTransportReady = true;
        scheduleIpcPoll();

        // system/init arrives at the start of every turn. The context audit is
        // a once-per-query diagnostic and must not hold up the message stream,
        // so it runs in the background.
        if (!contextAuditStarted) {
          contextAuditStarted = true;
          publishContextAudit(pluginLoadWarnings(message)).catch(
            (err: unknown) =>
              logWarn(
                `Context audit failed: ${err instanceof Error ? err.message : String(err)}`,
              ),
          );
        }
      }

      if (message.type === 'result') {
        resultCount++;
        const resultShape = replyShape.take();
        const textResult =
          'result' in message ? (message as { result?: string }).result : null;
        const resultSubtype = message.subtype;
        log(
          `Result #${resultCount}: subtype=${resultSubtype}${textResult ? ` text=${textResult.slice(0, 200)}` : ''}`,
        );
        const resultMsg = message as unknown as Record<string, unknown>;
        const answeredSdkUuids = sdkResultAnsweredUserMessageUuids(resultMsg);
        ipcDeliveryTracker.observeAnsweredSdkUuids(answeredSdkUuids);
        turnNotes.observeAnswered(answeredSdkUuids);
        const limitDecision = decideProviderLimitAction({
          result: textResult ?? null,
          canFallback: PROVIDER_FALLBACK_MODELS.canActivateFallback,
        });

        // Account/session limits apply to every model on this OAuth profile.
        // Emit an explicit provider failure even if the CLI's final text is
        // absent or changed; the host will quarantine the profile and retry
        // elsewhere without ACKing this input turn.
        if (limitDecision.action === 'provider_failure') {
          log(
            'Account rate limit recognized from compatibility text; marking provider unhealthy',
          );
          publishProviderFailure({
            error: 'rate_limit',
            failureClass: 'account',
            errorText: textResult,
          });
          emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
          processor.discardPendingTextOutput();
          processor.cleanup();
          assistantTextTracker.reset();
          canonicalAssistantUuid = undefined;
          stream.end();
          return {
            newSessionId,
            lastAssistantUuid,
            closedDuringQuery,
            interruptedDuringQuery,
            cancelledIpcReceipts,
            pipedMessagesDuringQuery,
            providerAccountFailure: true,
          };
        }

        // A model-specific limit leaves the OAuth profile healthy. If a
        // fallback model is configured, retry exactly this turn in-process;
        // otherwise keep processing the original result so the user sees the
        // model limit instead of having it silently swallowed.
        if (
          limitDecision.action === 'model_fallback' &&
          limitDecision.scope &&
          PROVIDER_FALLBACK_MODELS.activateForScope(limitDecision.scope)
        ) {
          providerFailureTurn = providerFallbackTurns.snapshotFailure({
            ipcMessages: ipcDeliveryTracker.currentTurnMessages,
            laterIpcMessages: ipcDeliveryTracker.laterTurnMessages,
            turnId: containerInput.turnId,
          });
          log(
            `Primary model hit a model-specific limit; retrying current turn with fallback model ${PROVIDER_FALLBACK_MODELS.fallbackModel}`,
          );
          emitModelFallbackNotice();
          writeOutput({
            status: 'stream',
            result: null,
            providerFailureRetrying: true,
            turnId: containerInput.turnId,
            sessionId: newSessionId || sessionId,
          });
          emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
          processor.discardPendingTextOutput();
          assistantTextTracker.reset();
          canonicalAssistantUuid = undefined;
          stream.end();
          ipcPolling = false;
          ipcQueryWatcher.close();
          // Do not process or emit the limit notice as an assistant result.
          continue;
        }

        // Model wall with no tier left. Per-model quotas are per account, so
        // the pool — not this runner — decides whether the turn is really
        // over. Quarantine the profile and let the host replay elsewhere; the
        // original limit text rides along for the terminal projection.
        if (limitDecision.scope === 'model') {
          log(
            'Model tiers exhausted on this account; quarantining profile for failover',
          );
          publishProviderFailure({
            error: 'rate_limit',
            failureClass: 'account',
            failureNotice: textResult?.trim() || MODEL_LIMIT_EXHAUSTED_NOTICE,
            rateLimitScope: 'model',
          });
          emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
          processor.discardPendingTextOutput();
          processor.cleanup();
          assistantTextTracker.reset();
          canonicalAssistantUuid = undefined;
          stream.end();
          return {
            newSessionId,
            lastAssistantUuid,
            closedDuringQuery,
            interruptedDuringQuery,
            cancelledIpcReceipts,
            pipedMessagesDuringQuery,
            providerAccountFailure: true,
          };
        }

        // SDK 在某些失败场景会返回 error_* subtype 且不抛异常。
        // 不能把这类结果当 success(null)，否则前端会一直停留在"思考中"。
        // 匹配策略：显式枚举已知的 error subtype，并用 startsWith('error') 兜底未知的未来 error subtype。
        // 参考 SDK result subtype 约定：error_during_execution、error_max_turns 等均以 'error' 开头。
        if (
          typeof resultSubtype === 'string' &&
          (resultSubtype === 'error_during_execution' ||
            resultSubtype.startsWith('error'))
        ) {
          emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
          // No system/init yet: either the resumed session cannot be loaded
          // (retry with a fresh session) or Claude Code refused to start
          // (keep the session and report the error).
          if (!newSessionId) {
            const disposition = classifyPreInitErrorResult({
              resuming: !!sessionId,
              result: resultMsg,
            });
            if (disposition.kind === 'resume_failed') {
              log(`Session resume failed (no init): ${resultSubtype}`);
              return {
                newSessionId,
                lastAssistantUuid,
                closedDuringQuery,
                interruptedDuringQuery,
                pipedMessagesDuringQuery,
                sessionResumeFailed: true,
              };
            }
            logWarn(disposition.message);
            throw new Error(disposition.message);
          }
          const detail = textResult?.trim()
            ? textResult.trim()
            : `Claude Code execution failed (${resultSubtype})`;
          throw new Error(detail);
        }

        // SDK 将某些 API 错误包装为 subtype=success 的 result（不抛异常）
        if (
          textResult &&
          isErrorShapedResult(resultMsg, textResult) &&
          isContextOverflowText(textResult)
        ) {
          log(
            `Context overflow detected in result: ${textResult.slice(0, 100)}`,
          );
          // ── 发射已累积的部分回复，避免用户已看到的流式内容丢失 ──
          const partialText = processor.getFullText();
          if (partialText.trim()) {
            log(`Emitting overflow_partial with ${partialText.length} chars`);
            emit({
              status: 'success',
              result: partialText,
              newSessionId,
              sourceKind: 'overflow_partial',
              finalizationReason: 'error',
            });
          }
          emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
          processor.resetFullTextAccumulator();
          stream.end();
          return {
            newSessionId,
            lastAssistantUuid,
            closedDuringQuery,
            contextOverflow: true,
            overflowLaterIpcMessages: ipcDeliveryTracker.laterTurnMessages,
            interruptedDuringQuery,
            pipedMessagesDuringQuery,
          };
        }
        if (textResult && isUnrecoverableTranscriptError(textResult)) {
          log(
            `Unrecoverable transcript error in result: ${textResult.slice(0, 200)}`,
          );
          emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
          processor.resetFullTextAccumulator();
          return {
            newSessionId,
            lastAssistantUuid,
            closedDuringQuery,
            unrecoverableTranscriptError: true,
            interruptedDuringQuery,
            pipedMessagesDuringQuery,
          };
        }

        // processResult 的调用保留其副作用（flush 流式缓冲、重置 fullTextAccumulator），
        // 但定稿正文不再取"全量拼接与 SDK result 的更长者"——那会把工具调用之间的
        // 过程旁白混进最终回复。选择链固定为：非空 SDK Result → 最近一条
        // 完全不含 top-level tool_use 的 AssistantMessage；旁白绝不兜底。
        processor.processResult(textResult);
        const pickedFinalText = assistantTextTracker.pickFinalText(textResult);
        if (emitOutput && !pickedFinalText?.trim()) {
          logWarn(
            `[reply-shape] empty final reply reason=${resultShape.reason} ${resultShape.summary} stop_reason=${String(resultMsg.stop_reason ?? '-')} terminal_reason=${String(resultMsg.terminal_reason ?? '-')} num_turns=${String(resultMsg.num_turns ?? '-')} ${logCorrelation()}`,
          );
        }
        const finalText =
          proactiveInteractiveContract &&
          isProactiveFinalDeliveredSentinel(pickedFinalText) &&
          proactiveFinalWasDeliveredForInput(
            mcpToolsContext?.proactiveFinalDeliveredInputTurnId,
            outputCorrelation.currentInputTurnId,
          )
            ? null
            : pickedFinalText;
        // ── emit 前置计算：截断指纹 + 后台任务数 ──
        // finalizationReason / pendingBgTasks 必须随本条 result 一起送达主进程，
        // 主进程据此决定流式卡片是定稿「已完成」还是保持「后台任务运行中/自动续写中」。
        // 事后补发的 status 事件到达时卡片可能已定稿轮换（提示会被静默吞掉），
        // 这正是"卡片显示已完成但后台还在跑"的可见性 bug 的根源。
        const sdkUsage = resultMsg.usage as Record<string, number> | undefined;
        const suspectTruncated =
          emitOutput &&
          !!finalText &&
          isSuspectTruncatedStreamResult(sdkUsage, finalText.length);
        const pendingBgTasks = emitOutput
          ? processor.getBlockingPendingSdkTaskCount()
          : 0;
        if (pendingBgTasks > 0) {
          sawPendingBackgroundTasks = true;
        }
        if (
          !continuationPrevented &&
          shouldForceBackgroundTaskSummary({
            emitOutput,
            sawPendingBackgroundTasks,
            pendingBgTasks,
            finalText,
            attempts: backgroundSummaryForceAttempts,
            maxAttempts: MAX_BACKGROUND_SUMMARY_FORCE_ATTEMPTS,
          })
        ) {
          backgroundSummaryForceAttempts++;
          log(
            `Result #${resultCount} looked like a stale background-task wait reply after all tasks settled; forcing final summary (${backgroundSummaryForceAttempts}/${MAX_BACKGROUND_SUMMARY_FORCE_ATTEMPTS})`,
          );
          emit({
            status: 'stream',
            result: null,
            streamEvent: {
              eventType: 'status',
              agentScope: 'system',
              statusText: '后台任务已全部完成，正在自动汇总最终结果',
              summary: '后台任务已全部完成，正在自动汇总最终结果',
              displayLevel: 'primary',
            },
          });
          if (
            continueInStream(
              buildBackgroundTaskSummaryPrompt(),
              'Forced background summary',
            )
          ) {
            continue;
          }
        }
        // Silent stop: the model ended after thinking without a reply.
        const silentStop = decideSilentStop({
          emitOutput,
          isError: resultMsg.is_error === true,
          stopping:
            closedDuringQuery ||
            interruptedDuringQuery ||
            postResultInterruptRequested ||
            stream.ended,
          continuationPrevented,
          proactive: proactiveInteractiveContract,
          blockingBackgroundWork:
            processor.getBlockingBackgroundProtocolCount(),
          laterInputs:
            ipcDeliveryTracker.laterTurnMessages.length +
            nonNegativeNumber(resultMsg.queued_turn_count),
          finalText,
          reason: resultShape.reason,
          stopReason: resultMsg.stop_reason as string | null | undefined,
          attempts: silentStopContinues,
        });
        if (silentStop === 'continue') {
          const correlation = logCorrelation();
          // Bill the empty call with its own Result; the continuation's
          // Result then covers only what follows it.
          emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
          if (
            continueInStream(
              buildSilentStopContinuationPrompt(),
              'Silent-stop continuation',
            )
          ) {
            silentStopContinues++;
            logWarn(
              `[silent-stop] result #${resultCount} ended after thinking without a reply; asking for the reply (${silentStopContinues}/${MAX_SILENT_STOP_CONTINUES}) ${correlation}`,
            );
            continue;
          }
        } else if (silentStop === 'exhausted') {
          logWarn(
            `[silent-stop] result #${resultCount} ended after thinking again; continuations used up (${silentStopContinues}/${MAX_SILENT_STOP_CONTINUES}), publishing the empty reply ${logCorrelation()}`,
          );
        } else if (silentStop === 'stop_reason') {
          logWarn(
            `[silent-stop] result #${resultCount} ended after thinking with stop_reason=${String(resultMsg.stop_reason)}; skipped, publishing the empty reply ${logCorrelation()}`,
          );
        }
        if (suspectTruncated && finalText) {
          log(
            `Result #${resultCount} suspected truncated stream (zero-usage success, ${finalText.length} chars), will auto-continue`,
          );
          suspectTruncatedTail = finalText.slice(-200);
        } else {
          suspectTruncatedTail = undefined;
        }
        const resultOriginKind = (
          resultMsg.origin as { kind?: string } | undefined
        )?.kind;
        const backgroundResultReady = emitOutput
          ? processor.observeBackgroundResult(resultOriginKind)
          : true;
        const blockingBackgroundProtocol = emitOutput
          ? processor.getBlockingBackgroundProtocolCount()
          : 0;
        const inputTurnCompleted = isHealthyInputTurnCompletion(
          blockingBackgroundProtocol,
          suspectTruncated,
        );
        const candidate: BackgroundResultCandidate = {
          finalText,
          suspectTruncated,
          pendingBgTasks,
          sdkMessageUuid: canonicalAssistantUuid || lastAssistantUuid,
          completedAssistantUuid: canonicalAssistantUuid || lastAssistantUuid,
        };

        // Usage belongs to every real SDK result, including an old boundary
        // withheld while notification completion debt is still outstanding.
        // Keeping it here avoids losing provider billing facts when a newer
        // notification-driven result supersedes this candidate.
        emitResultUsage(resultMsg, containerInput.turnId || generateTurnId());
        assistantTextTracker.reset();
        canonicalAssistantUuid = undefined;

        if (
          inputTurnCompleted &&
          backgroundResultReady &&
          emitOutput &&
          processor.requiresBackgroundResultQuiescence()
        ) {
          // A task-completion result is only a candidate. A late init,
          // assistant or notification frame cancels this timer and requires a
          // newer result; an authoritative late empty level may reschedule it.
          pendingBackgroundResult = candidate;
          resultReceivedAt = null;
          scheduleBackgroundResultCompletion();
          log(
            `Result #${resultCount} background drain ready; waiting for quiescence`,
          );
        } else if (inputTurnCompleted && backgroundResultReady) {
          pendingBackgroundResult = undefined;
          publishResultCandidate(candidate, true);
        } else if (pendingBgTasks > 0 || suspectTruncated) {
          // Preserve the existing visible interim-result behavior while live
          // work remains. Completion debt without a live task is withheld so
          // an old result cannot be mistaken for the final summary.
          pendingBackgroundResult = undefined;
          publishResultCandidate(candidate, false);
        } else {
          // Retain the boundary while protocol debt is unresolved. A normal
          // notification-driven query will invalidate it before producing its
          // newer Result; `shouldQuery:false` deliberately has no newer Result
          // and may accept this candidate after settling the notification.
          pendingBackgroundResult =
            processor.requiresBackgroundResultQuiescence()
              ? candidate
              : undefined;
          resultReceivedAt = null;
          armBackgroundProtocolDebtWatchdog(blockingBackgroundProtocol);
          log(
            `Result #${resultCount} withheld: ${blockingBackgroundProtocol} background protocol obligation(s) remain`,
          );
          emit({
            status: 'stream',
            result: null,
            streamEvent: {
              eventType: 'status',
              agentScope: 'system',
              statusText: '后台任务已结束，正在等待 Agent 完成最终汇总',
              summary: '后台任务通知正在由主 Agent 收尾',
              displayLevel: 'primary',
            },
          });
        }

        if (pendingBgTasks > 0) {
          clearBackgroundProtocolDebtWatchdog();
          resultReceivedAt = null;
          log(
            `Result #${resultCount} emitted; holding stream open for ${pendingBgTasks} background task(s): ${processor.describePendingSdkTasks().join(' | ')}`,
          );
          emit({
            status: 'stream',
            result: null,
            streamEvent: {
              eventType: 'status',
              agentScope: 'system',
              statusText: `${pendingBgTasks} 个后台任务运行中，完成后将继续汇总`,
              summary: `${pendingBgTasks} 个后台任务运行中，完成后将继续汇总`,
              displayLevel: 'primary',
            },
          });
        }
      }
    }

    if (contextBudgetExceeded) {
      return contextBudgetExceededResult(contextBudgetExceeded);
    }

    if (backgroundProtocolFailure) {
      throw backgroundProtocolFailure;
    }

    if (
      shouldFailIncompleteQueryExit({
        emitOutput,
        closedDuringQuery,
        interruptedDuringQuery,
        hasPendingTurns: ipcDeliveryTracker.hasPendingTurns,
        durableInputTurnCompleted: durableInputCompletion.isCompleted,
      })
    ) {
      throw new Error(
        'background_drain_incomplete: SDK query ended before the active input reached a durable result',
      );
    }

    // Cleanup residual state（IPC watcher 统一由下方 finally 关闭）
    processor.cleanup();

    log(
      `Query done. Messages: ${messageCount}, results: ${resultCount}, lastAssistantUuid: ${lastAssistantUuid || 'none'}, closedDuringQuery: ${closedDuringQuery}, interruptedDuringQuery: ${interruptedDuringQuery}`,
    );
    return {
      newSessionId,
      lastAssistantUuid,
      closedDuringQuery,
      interruptedDuringQuery,
      cancelledIpcReceipts,
      pipedMessagesDuringQuery,
      suspectTruncatedTail,
      durableInputTurnCompleted: durableInputCompletion.isCompleted,
      providerFailureTurn,
      providerAccountFailure: false,
      continuationPrevented,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);

    // The budget check interrupted the query; its verdict is the outcome.
    if (contextBudgetExceeded) {
      processor.cleanup();
      return contextBudgetExceededResult(contextBudgetExceeded);
    }

    // The dedicated protocol watchdog owns this terminal even though it used
    // query.interrupt() to unwind a stuck SDK iterator. Do not let the generic
    // post-result interrupt branch downgrade it to a successful warm return.
    if (backgroundProtocolFailure) {
      processor.discardPendingTextOutput();
      processor.cleanup();
      throw backgroundProtocolFailure;
    }

    // Ending the spent primary stream after a quota notice can make the SDK
    // throw while it tears down. The retry payload is already authoritative;
    // never let a transport-close error erase it.
    if (providerFailureTurn) {
      log(
        `Ignoring SDK teardown error after provider fallback handoff: ${errorMessage}`,
      );
      processor.discardPendingTextOutput();
      processor.cleanup();
      return {
        newSessionId,
        lastAssistantUuid,
        closedDuringQuery,
        interruptedDuringQuery,
        cancelledIpcReceipts,
        pipedMessagesDuringQuery,
        providerFailureTurn,
        providerAccountFailure: false,
      };
    }

    // 检测上下文溢出错误
    if (isContextOverflowText(errorMessage)) {
      log(`Context overflow detected: ${errorMessage}`);
      // ── 发射已累积的部分回复，避免用户已看到的流式内容丢失 ──
      const partialText = processor.getFullText();
      if (partialText.trim()) {
        log(
          `Emitting overflow_partial (catch) with ${partialText.length} chars`,
        );
        emit({
          status: 'success',
          result: partialText,
          newSessionId,
          sourceKind: 'overflow_partial',
          finalizationReason: 'error',
        });
      }
      stream.end();
      return {
        newSessionId,
        lastAssistantUuid,
        closedDuringQuery,
        contextOverflow: true,
        overflowLaterIpcMessages: ipcDeliveryTracker.laterTurnMessages,
        interruptedDuringQuery,
        cancelledIpcReceipts,
        pipedMessagesDuringQuery,
      };
    }

    // 检测不可恢复的转录错误
    if (isUnrecoverableTranscriptError(errorMessage)) {
      log(`Unrecoverable transcript error: ${errorMessage}`);
      return {
        newSessionId,
        lastAssistantUuid,
        closedDuringQuery,
        unrecoverableTranscriptError: true,
        interruptedDuringQuery,
        cancelledIpcReceipts,
        pipedMessagesDuringQuery,
      };
    }

    // 中断导致的 SDK 错误（error_during_execution 等）：正常返回，不抛出
    if (interruptedDuringQuery) {
      log(`runQuery error during interrupt (non-fatal): ${errorMessage}`);
      // 收尾：catch 路径跳过了正常出口的 processor.cleanup()，残留 <200 字符的
      // 缓冲尾巴（未达 flush 阈值、定时器未触发）会永久丢失，导致 interrupt_partial 缺尾。
      // cleanup() 幂等安全（seenTextualResult 时丢尾避重复，否则 flushBuffers）。
      processor.cleanup();
      return {
        newSessionId,
        lastAssistantUuid,
        closedDuringQuery,
        interruptedDuringQuery,
        cancelledIpcReceipts,
        pipedMessagesDuringQuery,
      };
    }

    // Shutdown 触发的 interrupt（_close/_drain/post-result-timeout）：interruptQueryForShutdown()
    // 调用 query.interrupt() 中止挂起的工具调用，SDK 随后可能抛出 error_during_execution。
    // 这与 _interrupt sentinel 是同一类"主动中止"，不是真正的执行失败——必须按 interrupted
    // 同级处理为 non-fatal。否则在 result 尚未发射（resultCount===0，如 _close 在 query 刚起步就到）
    // 时会落到下方 re-throw，被外层当 error 退避，把一次干净的 shutdown 误报成失败。
    if (postResultInterruptRequested) {
      log(
        `runQuery error after shutdown interrupt (non-fatal): ${errorMessage}`,
      );
      // 同 interruptedDuringQuery：补 cleanup() 刷新残留缓冲尾巴，避免 shutdown
      // 中断时未达阈值的最后一小段文本丢失。
      processor.cleanup();
      return {
        newSessionId,
        lastAssistantUuid,
        closedDuringQuery,
        interruptedDuringQuery,
        cancelledIpcReceipts,
        pipedMessagesDuringQuery,
      };
    }

    // SDK 在 durable result 后可能再抛异常（如检测到 result text 含错误内容）。
    // 只有当前 input 已真实越过 publishResultCandidate(..., true) 才能降级；
    // resultCount 也包含被 background debt/quiescence 暂扣的边界，不能作为
    // “已成功发射”的替代，否则会吞掉未确认输入的恢复信号。
    if (durableInputCompletion.isCompleted) {
      log(
        `runQuery post-result SDK error (non-fatal, ${resultCount} result(s) already emitted): ${errorMessage}`,
      );
      if (err instanceof Error && err.stack) {
        log(`runQuery post-result error stack:\n${err.stack}`);
      }
      return {
        newSessionId,
        lastAssistantUuid,
        closedDuringQuery,
        interruptedDuringQuery,
        cancelledIpcReceipts,
        pipedMessagesDuringQuery,
        durableInputTurnCompleted: true,
      };
    }

    // 其他错误：记录完整堆栈后继续抛出
    log(
      `runQuery error [${(err as NodeJS.ErrnoException).code ?? 'unknown'}]: ${errorMessage}`,
    );
    if (err instanceof Error && err.stack) {
      log(`runQuery error stack:\n${err.stack}`);
    }
    // 继续抛出
    throw err;
  } finally {
    queryFinished = true;
    activeTurnStopper.dispose();
    stopAfterSteerWatcher?.close();
    taskOutputIpcWatcher?.close();
    // 子代理等没有实时输出通道的任务也需要在查询结束时注销。
    if (queryRef) {
      emit({ status: 'stream', result: null, backgroundTasksClosed: true });
    }
    const timingLine = queryTiming?.finish();
    if (timingLine) logInfo(timingLine);
    const cacheLine = queryCache?.finish();
    if (cacheLine) logInfo(cacheLine);
    firstResponseWatchdog?.clear();
    clearBackgroundProtocolDebtWatchdog();
    backgroundHoldKeepalive.release();
    backgroundResultGate.dispose();
    pendingBackgroundResult = undefined;
    // IPC watcher 清理：覆盖 try 块内的正常出口、catch 抛出，以及 try 内所有 early-return
    // （resume 失败 / 上下文溢出 / 不可恢复 transcript 错误）。query 启动前的中断 early-return
    // 在 try 之外，已就地 close()。finally 必然执行，避免长生命周期容器累积 FSWatcher + 后备
    // 定时器，以及旧 watcher 抢先 drain 本应进入新 query 的 IPC 消息。
    ipcPolling = false;
    ipcQueryWatcher.close();
    // A child's final stream event or sidechain may follow the last result.
    if (usageOptions.codex) {
      try {
        emitResultUsage({}, '', 'query-end');
      } catch (err) {
        logWarn(`Failed to flush final Codex child usage: ${String(err)}`);
      }
    }
    cliSecretFiles?.dispose();
  }
}

type RunQueryResult = Awaited<ReturnType<typeof runQueryAttempt>>;

/**
 * Run one logical query, retrying only its failed input turn when the primary
 * model quota is exhausted. The model state remains on fallback afterwards,
 * so later warm IPC turns do not first replay against the exhausted tier.
 */
async function runQuery(
  prompt: string,
  sessionId: string | undefined,
  mcpServerConfig: ReturnType<typeof createSdkMcpServer>,
  containerInput: ContainerInput,
  workspaceMemoryInstructions: string,
  resumeAt?: string,
  emitOutput = true,
  allowedTools: string[] = DEFAULT_ALLOWED_TOOLS,
  disallowedTools?: string[],
  images?: Array<{ data: string; mimeType?: string }>,
  sourceKindOverride?: ContainerOutput['sourceKind'],
  initialIpcMessages: IpcInputMessage[] = [],
  mcpToolsContext?: McpContext,
  logicalInputTurnIdOverride?: string,
  acceptIpcMessagesDuringQuery = true,
): Promise<RunQueryResult> {
  const first = await runQueryAttempt(
    prompt,
    sessionId,
    mcpServerConfig,
    containerInput,
    workspaceMemoryInstructions,
    resumeAt,
    emitOutput,
    allowedTools,
    disallowedTools,
    images,
    sourceKindOverride,
    initialIpcMessages,
    mcpToolsContext,
    logicalInputTurnIdOverride,
    acceptIpcMessagesDuringQuery,
  );
  const failed = first.providerFailureTurn;
  if (!failed) return first;

  if (failed.laterIpcMessages.length > 0) {
    log(
      `Re-enqueueing ${failed.laterIpcMessages.length} later IPC message(s) behind provider fallback retry`,
    );
    requeueIpcInputMessages(IPC_INPUT_DIR, failed.laterIpcMessages);
  }

  containerInput.turnId = failed.turnId;
  const retryInput = latestIpcInputMessage(failed.ipcMessages);
  if (retryInput) {
    setCurrentChannelTurn(
      containerInput,
      retryInput.sourceJid,
      retryInput.channelContext,
    );
  }
  return runQueryAttempt(
    failed.prompt,
    failed.sessionIdBeforeTurn,
    mcpServerConfig,
    containerInput,
    workspaceMemoryInstructions,
    failed.resumeAt,
    emitOutput,
    allowedTools,
    disallowedTools,
    failed.images,
    sourceKindOverride,
    failed.ipcMessages,
    mcpToolsContext,
    logicalInputTurnIdOverride,
    acceptIpcMessagesDuringQuery,
  );
}

/**
 * process.exit() with SIGKILL safety net.
 * When SDK has pending async resources (background Task tools, MCP connections),
 * process.exit() may hang indefinitely. Force SIGKILL after 5 seconds.
 * See GitHub issue #236.
 *
 * The timer must NOT use .unref() — if process.exit() silently fails to
 * terminate (observed with SDK MCP transports holding the event loop),
 * an unref'd timer won't keep the loop alive and the SIGKILL never fires.
 * Using a ref'd timer guarantees the safety net triggers.
 */
function forceExitWithSafetyNet(code: number): never {
  log(`Exiting with code ${code}, SIGKILL safety net in 5s`);
  setTimeout(() => {
    console.error(
      '[agent-runner] process.exit() did not terminate, forcing SIGKILL',
    );
    process.kill(process.pid, 'SIGKILL');
  }, 5000);
  process.exit(code);
}

async function main(): Promise<void> {
  // SIGKILL gives a Runner no chance to remove its CLI secret files.
  const sweptCliSecretDirs = sweepOrphanCliSecretDirs();
  if (sweptCliSecretDirs > 0) {
    log(
      `Removed ${sweptCliSecretDirs} CLI secret file director(ies) left by killed Runners`,
    );
  }
  let containerInput: ContainerInput;

  try {
    const stdinData = await readStdin();
    containerInput = JSON.parse(stdinData);
    activeInterruptQueryRunId = containerInput.queryRunId;
    // A cold turn without a durable IPC receipt is correlated by the original
    // host turn ID. Keep that fallback stable for every frame in this run.
    containerInput.turnId ||= generateTurnId();
    activeOutputInputTurnId = containerInput.turnId;
    log(`Received input for group: ${containerInput.groupFolder}`);
  } catch (err) {
    writeOutput({
      status: 'error',
      result: null,
      error: `Failed to parse input: ${err instanceof Error ? err.message : String(err)}`,
    });
    process.exit(1);
  }

  if (process.env.HAPPYCLAW_IMAGE_PREFLIGHT === '1') {
    const cli = resolveBundledClaudeCli();
    if (!cli || typeof query !== 'function' || SECURITY_RULES.length === 0) {
      writeOutput({
        status: 'error',
        result: null,
        error: 'Immutable image preflight failed',
      });
      forceExitWithSafetyNet(1);
    }
    execFileSync(cli, ['--version'], { stdio: 'ignore' });
    writeOutput({ status: 'closed', result: 'IMAGE_RUNNER_PREFLIGHT_OK' });
    forceExitWithSafetyNet(0);
  }

  setCurrentChannelTurn(
    containerInput,
    containerInput.currentSourceJid,
    containerInput.channelContext,
  );

  // 第三方端点没有通用的官方默认模型，缺失时必须 fail-fast；官方
  // Claude 未指定模型则交给 SDK/CLI 选择默认模型。
  if (CLAUDE_PROVIDER_RUNTIME.missingRequiredModel) {
    writeOutput({
      status: 'error',
      result: null,
      error:
        '未配置模型：当前第三方 provider 缺少模型名（ANTHROPIC_MODEL 未注入）。请在 Claude 供应商设置中为该 provider 填写模型名（anthropicModel）后重试。',
    });
    process.exit(1);
  }

  let sessionId = containerInput.sessionId;
  latestSessionId = sessionId;
  const { isHome, isAdminHome } = normalizeHomeFlags(containerInput);
  const agentBuilderEnabled = resolveAgentBuilderEnabled(containerInput);

  // Create in-process SDK MCP server (replaces the stdio subprocess)
  // NOTE: chatJid and currentInputTurnId are mutated in-place by the main loop
  // below so that createMcpTools() closures observe updates via ctx reference.
  // See the per-turn updates at the bottom of the query loop.
  //
  // chatJid is initialized to the IM source of the message that triggered
  // this run (when known) — falls back to the container's startup chatJid.
  // This lets per-channel MCP tools (discord_*, etc.) see the actual incoming
  // chat even when the home container is shared across channels.
  const mcpToolsConfig: McpContext = {
    get chatJid() {
      return containerInput.currentSourceJid || containerInput.chatJid;
    },
    set chatJid(value: string) {
      containerInput.currentSourceJid = value;
    },
    get channelContext() {
      return containerInput.channelContext;
    },
    set channelContext(value: ChannelTurnContext | undefined) {
      containerInput.channelContext = value;
    },
    groupFolder: containerInput.groupFolder,
    isHome,
    isAdminHome,
    agentBuilderEnabled,
    ownerProfileEnabled: containerInput.happyClawOwnerProfileEnabled === true,
    interactionMode: containerInput.interactionMode ?? 'assistant',
    teamRole: containerInput.teamRole,
    workMode: containerInput.workMode,
    currentInputTurnId: containerInput.turnId,
    workspaceMemoryMutationAuth:
      containerInput.workspaceMemoryMutationSigningSecret &&
      containerInput.workspaceMemoryRunnerInstanceId
        ? {
            runnerInstanceId: containerInput.workspaceMemoryRunnerInstanceId,
            secret: containerInput.workspaceMemoryMutationSigningSecret,
            agentId: containerInput.agentId ?? null,
          }
        : undefined,
    get currentSessionId() {
      return sessionId;
    },
    set currentSessionId(value: string | null | undefined) {
      sessionId = value ?? undefined;
    },
    workspaceIpc: WORKSPACE_IPC,
    workspaceGroup: WORKSPACE_GROUP,
  };
  activeAgentMcpPolicy = resolveAgentMcpPolicy(
    parseAgentMcpPolicyMode(process.env.HAPPYCLAW_AGENT_MCP_POLICY),
  );
  const buildMcpServerConfig = () =>
    createSdkMcpServer({
      name: 'happyclaw',
      version: '1.0.0',
      tools: createMcpTools(mcpToolsConfig),
    });
  let mcpServerConfig = buildMcpServerConfig();
  const workspaceMemoryInstructions = MEMORY_SYSTEM_WORKSPACE;
  fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });

  // Clean up stale sentinels from previous container runs.
  // Note: _drain is NOT cleaned here — the host's cleanupIpcSentinels() in
  // runForGroup's finally block already removes stale sentinels between runs.
  // A _drain present at startup was written by registerProcess() for the
  // CURRENT run (indicating pending messages arrived during container boot).
  // Deleting it here causes those messages to be silently lost (#xxx).
  try {
    fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
  } catch {
    /* ignore */
  }
  // `_interrupt` is deliberately not age-pruned here. The host cleans stale
  // sentinels before every runner attempt, then may publish this file as soon
  // as the child process is registered. A cold image can take well over ten
  // seconds to reach this point, so wall-clock age cannot distinguish that
  // current query-bound interrupt from stale state.

  // Build initial prompt (drain any pending IPC messages too)
  let prompt = containerInput.prompt;
  let promptImages = containerInput.images;
  const pendingDrain = drainIpcInput();
  const coldBatchMessageIds = new Set(
    containerInput.currentBatchMessageIds ?? [],
  );
  const coldDuplicates = pendingDrain.messages.filter((message) => {
    const receipt = message.receipt;
    if (!receipt || coldBatchMessageIds.size === 0) return false;
    const represented = receipt.coveredCursors ?? [receipt.cursor];
    return (
      represented.length > 0 &&
      represented.every((cursor) => coldBatchMessageIds.has(cursor.id))
    );
  });
  if (coldDuplicates.length > 0) {
    acknowledgeRegisteredIpcInputs(coldDuplicates);
    pendingDrain.messages = pendingDrain.messages.filter(
      (message) => !coldDuplicates.includes(message),
    );
    log(
      `Suppressed ${coldDuplicates.length} stale IPC claim(s) already owned by the cold Host turn`,
    );
  }
  // Files replayed after a runner failure may still carry the previous
  // attempt's ID. Startup belongs to the host's newly allocated exact query,
  // so normalize the entire initial batch to ContainerInput.queryRunId.
  if (containerInput.queryRunId) {
    pendingDrain.messages = pendingDrain.messages.map((message) => ({
      ...message,
      queryRunId: containerInput.queryRunId,
    }));
  }
  let currentIpcMessages: IpcInputMessage[] = pendingDrain.messages;
  if (pendingDrain.messages.length > 0) {
    log(
      `Draining ${pendingDrain.messages.length} pending IPC messages into initial prompt`,
    );
    prompt += '\n' + pendingDrain.messages.map((m) => m.text).join('\n');
    const pendingImages = pendingDrain.messages.flatMap((m) => m.images || []);
    if (pendingImages.length > 0) {
      promptImages = [...(promptImages || []), ...pendingImages];
    }
    // The latest drained message reflects the freshest incoming chat —
    // override the startup chatJid so per-channel MCP tools see it correctly.
    const latestPendingMessage = latestIpcInputMessage(pendingDrain.messages);
    setCurrentChannelTurn(
      containerInput,
      latestPendingMessage?.sourceJid,
      latestPendingMessage?.channelContext,
    );
    mcpToolsConfig.currentInputTurnId =
      latestIpcDeliveryId(pendingDrain.messages) ?? containerInput.turnId;
  }

  // Query loop: run query -> wait for IPC message -> run new query -> repeat
  let resumeAt: string | undefined;
  let overflowRetryCount = 0;
  // Claude Code has compacted and asked again before an overflow gets here,
  // so one more attempt only covers a passing failure of that compaction.
  const MAX_OVERFLOW_RETRIES = 2;
  let consecutiveCompactions = 0;
  const MAX_CONSECUTIVE_COMPACTIONS = 3;
  // 暂存的会话历史上下文：当 auto-continue 阶段发生 sessionResumeFailed 时，
  // 历史无法直接拼到 auto-continue prompt（因为 fall-through 等下一条 IPC 消息后才重启 query），
  // 需要在下一轮主循环 query 之前消费它，避免新会话完全丢失上下文。
  let pendingHistoryContext: string | null = null;
  try {
    while (true) {
      pruneProcessedHistoryImagesInTranscript(sessionId);

      // At cold startup the host can register the process, then write a
      // query-bound interrupt before this loop begins. Preserve that signal
      // for runQuery()'s pre-start check. Later loop iterations are entered
      // only after the previous query produced a terminal result, whose
      // interrupt path already consumes/clears its sentinel.
      if (resumeAt !== undefined) clearInterruptRequested();

      // 消费 auto-continue 阶段暂存的 history context（如果存在）。
      // 对应 sessionResumeFailed 在 auto-continue 路径上的镜像处理：
      // 此时 sessionId 已被清空，pendingHistoryContext 是从旧 JSONL 转录中
      // 提取的最近对话历史，需在 fresh session 启动前注入到 prompt 前面。
      if (pendingHistoryContext) {
        prompt = pendingHistoryContext + prompt;
        log(
          'Injected pending session history context (from auto-continue resume failure) into prompt',
        );
        pendingHistoryContext = null;
      }

      log(
        `Starting query (session: ${sessionId || 'new'}, resumeAt: ${resumeAt || 'latest'})...`,
      );

      const queryResult = await runQuery(
        prompt,
        sessionId,
        mcpServerConfig,
        containerInput,
        workspaceMemoryInstructions,
        resumeAt,
        true,
        DEFAULT_ALLOWED_TOOLS,
        undefined,
        promptImages,
        undefined,
        currentIpcMessages,
        mcpToolsConfig,
      );
      currentIpcMessages = queryResult.pipedMessagesDuringQuery;
      if (queryResult.newSessionId) {
        sessionId = queryResult.newSessionId;
        latestSessionId = sessionId;
      }
      if (queryResult.lastAssistantUuid) {
        resumeAt = queryResult.lastAssistantUuid;
      }
      if (queryResult.providerAccountFailure) {
        log('Provider failure control signal emitted; exiting runner');
        forceExitWithSafetyNet(0);
        return;
      }

      // A startup-context hard limit is a deterministic configuration error,
      // not a transient provider/context-overflow failure. Surface the stable
      // code once so the host can avoid retrying the same immutable snapshot.
      if (queryResult.contextBudgetExceeded) {
        writeOutput({
          status: 'error',
          result: null,
          error: `context_budget_exceeded: ${queryResult.contextBudgetExceeded.message}`,
          newSessionId: sessionId,
        });
        process.exit(1);
      }

      // Session resume 失败（SDK 无法恢复旧会话）：清除 session，以新会话重试
      // 同时从旧会话的 JSONL 转录中提取最近对话历史，注入到 prompt 中，
      // 避免新会话完全丢失上下文（类似 recoveryGroups 机制）。
      if (queryResult.sessionResumeFailed) {
        log(
          `Session resume failed, retrying with fresh session (old: ${sessionId})`,
        );
        // Extract recent history from the old session transcript before clearing
        if (sessionId) {
          const historyContext = extractSessionHistory(sessionId);
          if (historyContext) {
            prompt = historyContext + prompt;
            log(
              `Injected session history context into prompt for fresh session retry`,
            );
          }
        }
        sessionId = undefined;
        latestSessionId = undefined;
        resumeAt = undefined;
        consecutiveCompactions = 0;
        // Rebuild MCP server to avoid "Already connected to a transport" error
        mcpServerConfig = buildMcpServerConfig();
        continue;
      }

      pruneProcessedHistoryImagesInTranscript(sessionId);

      // 不可恢复的转录错误（如超大图片或 MIME 错配被固化在会话历史中）
      if (queryResult.unrecoverableTranscriptError) {
        const errorMsg =
          '会话历史中包含无法处理的数据（如超大图片或图片 MIME 错配），会话需要重置。';
        log(`Unrecoverable transcript error, signaling session reset`);
        writeOutput({
          status: 'error',
          result: null,
          error: `unrecoverable_transcript: ${errorMsg}`,
          newSessionId: sessionId,
        });
        process.exit(1);
      }

      // 检查上下文溢出
      if (queryResult.contextOverflow) {
        overflowRetryCount++;
        log(
          `Context overflow detected, retry ${overflowRetryCount}/${MAX_OVERFLOW_RETRIES}`,
        );

        if (overflowRetryCount >= MAX_OVERFLOW_RETRIES) {
          const errorMsg = `the context still overflows after ${MAX_OVERFLOW_RETRIES} attempts`;
          log(errorMsg);
          writeOutput({
            status: 'error',
            result: null,
            error: `context_overflow: ${errorMsg}`,
            newSessionId: sessionId,
          });
          process.exit(1);
        }

        const later = queryResult.overflowLaterIpcMessages ?? [];
        if (later.length > 0) {
          const laterSet = new Set(later);
          currentIpcMessages = currentIpcMessages.filter(
            (m) => !laterSet.has(m),
          );
          requeueIpcInputMessages(IPC_INPUT_DIR, later);
          log(
            `Re-enqueued ${later.length} later IPC message(s) before context-overflow retry`,
          );
        }

        // Claude Code compacts on an overflow by itself and asks again; one
        // that still reaches here may pass on a later attempt.
        log('Retrying query after context overflow...');
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      // 成功执行后重置溢出重试计数器
      overflowRetryCount = 0;

      // If _close was consumed during the query, exit immediately.
      // Don't emit a session-update marker (it would reset the host's
      // idle timer and cause a 30-min delay before the next _close).
      if (queryResult.closedDuringQuery) {
        log('Close sentinel consumed during query, exiting');
        // If a healthy Result already completed the input, do not overwrite it
        // with status:closed. That used to block cursor commit and trigger
        // retries of work that had already finished.
        if (queryResult.durableInputTurnCompleted) {
          log(
            'Healthy result already published; exiting without closed override',
          );
          break;
        }
        // Notify host that this exit was due to _close, not a normal completion.
        // Without this marker the host treats the exit as silent success and
        // commits the message cursor, causing the in-flight IM message to be
        // consumed without a reply (the "swallowed message" bug).
        writeOutput({ status: 'closed', result: null });
        break;
      }

      // 中断后跳过 session update
      if (queryResult.interruptedDuringQuery) {
        // 中断后清除 resumeAt：被中断的 assistant 消息可能未完整提交到 session 历史。
        // 使用 undefined 让 SDK 自行选择恢复点，避免因指向不完整消息的 UUID 导致 resume 失败。
        resumeAt = undefined;
        // Finish consuming the old interrupt before acknowledging it. The
        // host may synchronously publish a new interrupt for the next current
        // turn as soon as it receives the status below; cleaning afterwards
        // would erase that newer, query-valid sentinel.
        discardInterruptSentinel(IPC_INPUT_DIR);
        // Do not delete _drain here. It is an independent runner-lifecycle
        // request (for example, an incompatible queued replacement), not part
        // of the query-bound interrupt being acknowledged. The subsequent
        // wait consumes it and exits, leaving requeued inputs for a new runner.
        clearInterruptRequested();
        consecutiveCompactions = 0;

        // The current turn was removed by cancelCurrentTurn(). Requeue only
        // later accepted turns, and do so before the acknowledgement so a
        // replacement interrupt always observes a runnable next turn.
        if (queryResult.pipedMessagesDuringQuery.length > 0) {
          const piped = queryResult.pipedMessagesDuringQuery;
          log(
            `Query interrupted; re-enqueueing ${piped.length} later accepted message(s) to IPC`,
          );
          requeueIpcInputMessages(IPC_INPUT_DIR, piped);
        }

        // A drain combines every file currently present into the next SDK
        // input. When accepted later turns already exist, perform that drain
        // before acknowledging the interrupt so the host receives the exact
        // next-batch ownership—including any IPC that landed during teardown.
        // Otherwise it could mistake a mixed batch for an exclusive forward
        // root and destructively steer unrelated work.
        let nextMessage:
          | Awaited<ReturnType<typeof waitForIpcMessage>>
          | undefined;
        if (queryResult.pipedMessagesDuringQuery.length > 0) {
          log('Draining requeued turns before acknowledging interrupt');
          nextMessage = await waitForIpcMessage();
        }
        const activeIpcReceipts = (nextMessage?.messages ?? [])
          .map((message) => message.receipt)
          .filter((receipt): receipt is IpcDeliveryReceipt => !!receipt);
        writeOutput({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'status',
            statusText: 'interrupted',
            queryRunId: containerInput.queryRunId,
            turnId: containerInput.turnId,
            sessionId,
          },
          newSessionId: sessionId, // 确保主进程持久化 session ID
          turnId: containerInput.turnId,
          sessionId,
          ...(queryResult.cancelledIpcReceipts?.length
            ? { ipcReceipts: queryResult.cancelledIpcReceipts }
            : {}),
          queryIdle: !nextMessage,
          ...(activeIpcReceipts.length > 0 ? { activeIpcReceipts } : {}),
        });

        // 等待下一条消息（包括刚重新入队的 piped 消息）
        if (nextMessage === undefined) {
          log('Query interrupted by user, waiting for next message');
          nextMessage = await waitForIpcMessage();
        }
        if (nextMessage === null) {
          log('Close sentinel received after interrupt, exiting');
          // 退出前发送 session 更新，确保主进程持久化最新 session ID
          writeOutput({
            status: 'success',
            result: null,
            newSessionId: sessionId,
          });
          break;
        }
        prompt = nextMessage.text;
        promptImages = nextMessage.images;
        currentIpcMessages = nextMessage.messages;
        containerInput.queryRunId =
          latestIpcInputMessage(nextMessage.messages)?.queryRunId ??
          containerInput.queryRunId;
        activeInterruptQueryRunId = containerInput.queryRunId;
        containerInput.turnId = generateTurnId();
        mcpToolsConfig.currentInputTurnId =
          latestIpcDeliveryId(nextMessage.messages) ?? containerInput.turnId;
        setCurrentChannelTurn(
          containerInput,
          nextMessage.sourceJid,
          nextMessage.channelContext,
        );
        // Rebuild MCP server to avoid "Already connected to a transport" error
        // when the previous query was aborted mid-stream (#421).
        mcpServerConfig = buildMcpServerConfig();
        continue;
      }

      // Emit session update so host can track it
      writeOutput({ status: 'success', result: null, newSessionId: sessionId });

      // ── Non-blocking compaction: auto-continue after context compaction ──
      // Instead of waiting for user to send "继续", automatically start a
      // new query so the agent resumes seamlessly where it left off.
      // The query is tagged with sourceKind='auto_continue' so the host
      // process can suppress context-maintenance noise that leaked into the
      // agent's session transcript — the host only forwards substantive user-facing
      // content to IM, preventing the bug described in issue #275.
      //
      // Guard: if compaction keeps firing repeatedly (e.g. system prompt alone
      // nearly fills the context window), stop auto-continuing to avoid an
      // infinite loop that burns API tokens without producing useful work.
      let ranCompactionContinue = false;
      if (compactionAwaitingCompletion && queryResult.continuationPrevented) {
        compactionAwaitingCompletion = false;
        log('A hook stopped the compacted turn; not auto-continuing it');
      }
      if (compactionAwaitingCompletion) {
        compactionAwaitingCompletion = false;
        consecutiveCompactions++;
        if (consecutiveCompactions <= MAX_CONSECUTIVE_COMPACTIONS) {
          ranCompactionContinue = true;
          log(
            `Auto-continuing after compaction (${consecutiveCompactions}/${MAX_CONSECUTIVE_COMPACTIONS})`,
          );
          const autoContinuePrompt = [
            '继续。',
            '注意：刚刚发生了当前会话的上下文压缩。',
            '请**只关注与用户的实际对话**，从压缩前的最后一个对话话题自然衔接。',
            '如果压缩前你正在进行方案设计、讨论或等待用户确认，请简要回顾当前状态和待确认事项。',
            '如果压缩前已经在执行中，则继续执行。',
            '不要把压缩摘要当作其他会话或工作区的长期记忆，也不要向用户播报内部压缩状态。',
          ].join('');
          containerInput.turnId = generateTurnId();
          const autoContResult = await runQuery(
            autoContinuePrompt,
            sessionId,
            mcpServerConfig,
            containerInput,
            workspaceMemoryInstructions,
            resumeAt,
            true,
            DEFAULT_ALLOWED_TOOLS,
            undefined,
            undefined,
            'auto_continue',
            [],
            mcpToolsConfig,
          );
          if (autoContResult.newSessionId) {
            sessionId = autoContResult.newSessionId;
            latestSessionId = sessionId;
          }
          if (autoContResult.lastAssistantUuid) {
            resumeAt = autoContResult.lastAssistantUuid;
          }
          if (autoContResult.providerAccountFailure) {
            log(
              'Account provider failure during auto-continue; exiting runner',
            );
            forceExitWithSafetyNet(0);
            return;
          }
          if (autoContResult.closedDuringQuery) {
            log('Close sentinel during auto-continue, exiting');
            writeOutput({ status: 'closed', result: null });
            break;
          }
          if (autoContResult.sessionResumeFailed) {
            log(
              'WARN: Session resume failed during auto-continue, clearing session',
            );
            if (sessionId) {
              const historyContext = extractSessionHistory(sessionId);
              if (historyContext) {
                pendingHistoryContext = historyContext;
                log(
                  'Stashed session history context for next user-initiated query',
                );
              }
            }
            sessionId = undefined;
            latestSessionId = undefined;
            resumeAt = undefined;
            mcpServerConfig = buildMcpServerConfig();
          }
          if (autoContResult.unrecoverableTranscriptError) {
            log(
              'WARN: Unrecoverable transcript error during auto-continue, signaling reset',
            );
            writeOutput({
              status: 'error',
              result: null,
              error:
                'unrecoverable_transcript: 会话历史中包含无法处理的数据，会话需要重置。',
              newSessionId: sessionId,
            });
            process.exit(1);
          }
          if (autoContResult.contextOverflow) {
            log(
              'WARN: Context overflow during auto-continue, will be handled on next query',
            );
            // Don't retry here — the main loop's overflow-retry logic will
            // kick in on the next user-initiated query.
          }
          if (autoContResult.interruptedDuringQuery) {
            log('WARN: Auto-continue query was interrupted by user');
            resumeAt = undefined;
            discardInterruptSentinel(IPC_INPUT_DIR);
            clearInterruptRequested();
            if (autoContResult.pipedMessagesDuringQuery.length > 0) {
              requeueIpcInputMessages(
                IPC_INPUT_DIR,
                autoContResult.pipedMessagesDuringQuery,
              );
            }
            writeOutput({
              status: 'stream',
              result: null,
              sourceKind: 'auto_continue',
              streamEvent: {
                eventType: 'status',
                statusText: 'interrupted',
                queryRunId: containerInput.queryRunId,
                turnId: containerInput.turnId,
                sessionId,
              },
              newSessionId: sessionId,
              turnId: containerInput.turnId,
              sessionId,
              ...(autoContResult.cancelledIpcReceipts?.length
                ? { ipcReceipts: autoContResult.cancelledIpcReceipts }
                : {}),
              queryIdle: autoContResult.pipedMessagesDuringQuery.length === 0,
            });
          }
          // Auto-continue can consume user IPC while it is running. A query
          // that ends without a healthy result leaves those messages in the
          // delivery tracker; requeue them now so they become the next turn
          // instead of remaining invisible until host-side exit recovery.
          if (
            !autoContResult.interruptedDuringQuery &&
            autoContResult.pipedMessagesDuringQuery.length > 0
          ) {
            const pending = autoContResult.pipedMessagesDuringQuery;
            log(
              `Auto-continue ended with ${pending.length} unacknowledged IPC message(s); re-enqueueing`,
            );
            requeueIpcInputMessages(IPC_INPUT_DIR, pending);
          }
          // After auto-continue, fall through to wait for next IPC message.
        } else {
          log(
            `Compaction loop detected (${consecutiveCompactions} consecutive), stopping auto-continue and waiting for user input`,
          );
          consecutiveCompactions = 0;
        }
      } else {
        consecutiveCompactions = 0;
      }

      // ── 截断续写：上游断流的 partial 自动补全 ──
      // runQuery 检出「零 usage 成功 + 正文非空」指纹（上游网关长文本生成中断流，
      // SDK 把半截缓冲当 success 收口）时返回 suspectTruncatedTail。此处仿照压缩
      // auto-continue 的模式自动开续写 turn，把没写完的内容以后续消息补发——否则
      // 半截回复会被当成完整回复交付，进程空转到 IDLE_TIMEOUT 才死。
      // 上限 2 次防止网关持续断流时无限烧 token；压缩 auto-continue 本轮已跑过
      // 新 query 时跳过（模型已经继续过了）。
      let truncatedTail =
        ranCompactionContinue || queryResult.continuationPrevented
          ? undefined
          : queryResult.suspectTruncatedTail;
      const truncationLogicalInputTurnId = activeOutputInputTurnId;
      const initialTruncationInputs = partitionIpcMessagesForLogicalTurn(
        queryResult.pipedMessagesDuringQuery,
        truncationLogicalInputTurnId,
      );
      let truncationIpcMessages = initialTruncationInputs.owned;
      if (initialTruncationInputs.deferred.length > 0) {
        requeueIpcInputMessages(
          IPC_INPUT_DIR,
          initialTruncationInputs.deferred,
        );
        log(
          `Re-enqueued ${initialTruncationInputs.deferred.length} later IPC message(s) before truncation continuation`,
        );
      }
      let truncationContinues = 0;
      const MAX_TRUNCATION_CONTINUES = 2;
      let closedDuringTruncationContinue = false;
      while (truncatedTail && truncationContinues < MAX_TRUNCATION_CONTINUES) {
        truncationContinues++;
        log(
          `Auto-continuing after suspected truncated stream (${truncationContinues}/${MAX_TRUNCATION_CONTINUES})`,
        );
        const truncationContinuePrompt = [
          '你的上一条回复在生成过程中被上游截断，用户看到的内容在以下结尾处戛然而止：',
          '```',
          truncatedTail,
          '```',
          '请从中断处直接继续写完剩余内容。不要重复已输出的部分，不要重新开头，不要道歉或解释截断，直接衔接上文继续。',
        ].join('\n');
        containerInput.turnId = generateTurnId();
        const contResult = await runQuery(
          truncationContinuePrompt,
          sessionId,
          mcpServerConfig,
          containerInput,
          workspaceMemoryInstructions,
          resumeAt,
          true,
          DEFAULT_ALLOWED_TOOLS,
          undefined,
          undefined,
          'truncation_continue',
          truncationIpcMessages,
          mcpToolsConfig,
          truncationLogicalInputTurnId,
          false,
        );
        truncationIpcMessages = contResult.pipedMessagesDuringQuery;
        currentIpcMessages = truncationIpcMessages;
        if (contResult.newSessionId) {
          sessionId = contResult.newSessionId;
          latestSessionId = sessionId;
        }
        if (contResult.lastAssistantUuid)
          resumeAt = contResult.lastAssistantUuid;
        if (contResult.providerAccountFailure) {
          log(
            'Account provider failure during truncation-continue; exiting runner',
          );
          forceExitWithSafetyNet(0);
          return;
        }
        if (contResult.closedDuringQuery) {
          closedDuringTruncationContinue = true;
          break;
        }
        if (contResult.sessionResumeFailed) {
          // 同压缩 auto-continue 的处理：清 session 暂存历史，停止续写等下一条消息
          log(
            'WARN: Session resume failed during truncation-continue, clearing session',
          );
          if (sessionId) {
            const historyContext = extractSessionHistory(sessionId);
            if (historyContext) {
              pendingHistoryContext = historyContext;
              log(
                'Stashed session history context for next user-initiated query',
              );
            }
          }
          sessionId = undefined;
          latestSessionId = undefined;
          resumeAt = undefined;
          mcpServerConfig = buildMcpServerConfig();
          break;
        }
        if (contResult.unrecoverableTranscriptError) {
          log(
            'WARN: Unrecoverable transcript error during truncation-continue, signaling reset',
          );
          writeOutput({
            status: 'error',
            result: null,
            error:
              'unrecoverable_transcript: 会话历史中包含无法处理的数据，会话需要重置。',
            newSessionId: sessionId,
          });
          process.exit(1);
        }
        if (contResult.interruptedDuringQuery) {
          log('WARN: Truncation-continue query was interrupted by user');
          resumeAt = undefined;
          discardInterruptSentinel(IPC_INPUT_DIR);
          clearInterruptRequested();
          if (contResult.pipedMessagesDuringQuery.length > 0) {
            requeueIpcInputMessages(
              IPC_INPUT_DIR,
              contResult.pipedMessagesDuringQuery,
            );
          }
          writeOutput({
            status: 'stream',
            result: null,
            sourceKind: 'truncation_continue',
            streamEvent: {
              eventType: 'status',
              statusText: 'interrupted',
              queryRunId: containerInput.queryRunId,
              turnId: containerInput.turnId,
              sessionId,
            },
            newSessionId: sessionId,
            turnId: containerInput.turnId,
            sessionId,
            ...(contResult.cancelledIpcReceipts?.length
              ? { ipcReceipts: contResult.cancelledIpcReceipts }
              : {}),
            queryIdle: contResult.pipedMessagesDuringQuery.length === 0,
          });
          break;
        }
        // 续写本身又被截断 → 带新结尾再续，直到写完或触顶
        truncatedTail = contResult.suspectTruncatedTail;
      }
      if (closedDuringTruncationContinue) {
        log('Close sentinel during truncation-continue, exiting');
        writeOutput({ status: 'closed', result: null });
        break;
      }
      if (truncatedTail) {
        // 续写触顶仍被断流 / 会话恢复失败等无法继续 → 发出机器状态标记
        //（字面与主进程 src/index.ts 的 TRUNCATION_EXHAUSTED_STATUS 保持一致），
        // 主进程据此把挂起中的卡片收口，不再等一个不会来的 healthy result。
        log(
          'Truncation-continue exhausted, signaling host to finalize held card',
        );
        writeOutput({
          status: 'stream',
          result: null,
          streamEvent: {
            eventType: 'status',
            agentScope: 'system',
            statusText: 'truncation_continue_exhausted',
            queryRunId: containerInput.queryRunId,
            turnId: containerInput.turnId,
          },
        });
      }
      log('Query ended, waiting for next IPC message...');

      // Wait for the next message or _close sentinel
      const nextMessage = await waitForIpcMessage();
      if (nextMessage === null) {
        log('Close sentinel received, exiting');
        break;
      }

      log(
        `Got new message (${nextMessage.text.length} chars, ${nextMessage.images?.length || 0} images), starting new query`,
      );
      prompt = nextMessage.text;
      promptImages = nextMessage.images;
      currentIpcMessages = nextMessage.messages;
      containerInput.queryRunId =
        latestIpcInputMessage(nextMessage.messages)?.queryRunId ??
        containerInput.queryRunId;
      activeInterruptQueryRunId = containerInput.queryRunId;
      containerInput.turnId = generateTurnId();
      mcpToolsConfig.currentInputTurnId =
        latestIpcDeliveryId(nextMessage.messages) ?? containerInput.turnId;
      setCurrentChannelTurn(
        containerInput,
        nextMessage.sourceJid,
        nextMessage.channelContext,
      );
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log(`Agent error: ${errorMessage}`);
    if (err instanceof Error && err.stack) {
      log(`Agent error stack:\n${err.stack}`);
    }
    // Log cause chain for SDK-wrapped errors (e.g. EPIPE from internal claude CLI)
    const cause =
      err instanceof Error
        ? (err as NodeJS.ErrnoException & { cause?: unknown }).cause
        : undefined;
    if (cause) {
      const causeMsg =
        cause instanceof Error ? cause.stack || cause.message : String(cause);
      log(`Agent error cause:\n${causeMsg}`);
    }
    log(
      `Agent error errno: ${(err as NodeJS.ErrnoException).code ?? 'none'} exitCode: ${process.exitCode ?? 'none'}`,
    );
    // 不在 error output 中携带 sessionId：
    // 流式输出已通过 onOutput 回调传递了有效的 session 更新。
    // 如果这里携带的是 throw 前的旧 sessionId，会覆盖中间成功产生的新 session。
    writeOutput({
      status: 'error',
      result: null,
      error: errorMessage,
    });
    forceExitWithSafetyNet(1);
  }

  // main() 正常结束后必须显式退出。
  // SDK 内部可能留有未关闭的异步资源（MCP 连接、定时器等），
  // 如果不调用 process.exit()，Node.js 事件循环不会自动退出，
  // 导致 agent-runner 进程以 0% CPU 挂起，阻塞队列。
  //
  // Safety net: 当 SDK 的后台 Task (run_in_background) 持有异步资源时，
  // process.exit() 可能无法终止进程。5 秒后强制 SIGKILL。
  // 参考 GitHub issue #236。
  forceExitWithSafetyNet(0);
}

// 处理管道断开（EPIPE）：父进程关闭管道后仍有写入时，静默退出避免 code 1 错误输出
(process.stdout as NodeJS.WriteStream & NodeJS.EventEmitter).on(
  'error',
  (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
  },
);
(process.stderr as NodeJS.WriteStream & NodeJS.EventEmitter).on(
  'error',
  (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
  },
);

/**
 * 某些 SDK/底层 socket 会在管道断开后触发未捕获 EPIPE。
 * 这类错误通常发生在结果已输出之后，属于"收尾写入失败"，
 * 不应把整个 host query 标记为启动失败（code 1）。
 */
process.on('SIGTERM', () => {
  log('Received SIGTERM, exiting gracefully');
  // Emit latest session ID so the host can persist it before we exit.
  // Without this, the host starts a fresh session on restart, losing context.
  if (latestSessionId) {
    try {
      writeOutput({
        status: 'success',
        result: null,
        newSessionId: latestSessionId,
      });
    } catch {
      /* stdout may be closed */
    }
  }
  forceExitWithSafetyNet(0);
});

process.on('SIGINT', () => {
  log('Received SIGINT, exiting gracefully');
  forceExitWithSafetyNet(0);
});

process.on('uncaughtException', (err: unknown) => {
  const errno = err as NodeJS.ErrnoException;
  if (errno?.code === 'EPIPE') {
    process.exit(0);
  }
  if (isWithinInterruptGraceWindow() && isInterruptRelatedError(err)) {
    console.error('Suppressing interrupt-related uncaught exception:', err);
    process.exit(0);
  }
  console.error('Uncaught exception:', err);
  // 尝试输出结构化错误，让主进程能收到错误信息而非仅看到 exit code 1
  try {
    writeOutput({ status: 'error', result: null, error: String(err) });
  } catch {
    /* ignore */
  }
  process.exit(1);
});

process.on('unhandledRejection', (reason: unknown) => {
  const errno = reason as NodeJS.ErrnoException;
  if (errno?.code === 'EPIPE') {
    process.exit(0);
  }
  if (isWithinInterruptGraceWindow() && isInterruptRelatedError(reason)) {
    console.error('Unhandled rejection during interrupt (non-fatal):', reason);
    return;
  }
  // SDK throws this when streamInput() is called before the ProcessTransport is ready.
  // The sdkTransportReady guard in pollIpcDuringQuery should prevent this, but catch
  // it here as a safety net to avoid crashing the agent on any residual race windows.
  const msg = reason instanceof Error ? reason.message : String(reason);
  if (msg.includes('ProcessTransport is not ready for writing')) {
    console.error('Suppressing ProcessTransport race (non-fatal):', reason);
    return;
  }
  console.error('Unhandled rejection:', reason);
  process.exit(1);
});
silenceShadowedCanUseToolWarning();
main().catch((err) => {
  console.error('Fatal error in main():', err);
  process.exit(1);
});
