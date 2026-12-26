import type { SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';

export type ContextBudgetStatus =
  | 'unavailable'
  | 'ok'
  | 'warning'
  | 'hard_exceeded';

export interface ContextBudgetAssessment {
  status: ContextBudgetStatus;
  startupTokens?: number;
  totalTokens?: number;
  maxTokens?: number;
  warningThreshold?: number;
  hardThreshold?: number;
  warning?: string;
  error?: string;
}

export function calculateStaticStartupTokens(
  usage: SDKControlGetContextUsageResponse,
): number {
  const sum = (values: Array<{ tokens: number }> | undefined): number =>
    (values ?? []).reduce((total, value) => total + (value.tokens || 0), 0);

  return (
    sum(usage.memoryFiles) +
    sum(usage.mcpTools.filter((tool) => tool.isLoaded !== false)) +
    sum(usage.deferredBuiltinTools?.filter((tool) => tool.isLoaded)) +
    sum(usage.systemTools) +
    sum(usage.systemPromptSections) +
    sum(usage.agents) +
    (usage.slashCommands?.tokens ?? 0) +
    (usage.skills?.tokens ?? 0)
  );
}

/**
 * Applies the model-aware startup-context policy. min() keeps the policy useful
 * for small context windows instead of assuming every model has 200K+ tokens.
 * An `estimated` usage can only warn: the hard limit stops the turn, and a
 * local estimate is not evidence enough for that.
 */
export function assessContextBudget(
  usage?: SDKControlGetContextUsageResponse,
  estimated = false,
): ContextBudgetAssessment {
  if (
    !usage ||
    !Number.isFinite(usage.totalTokens) ||
    !Number.isFinite(usage.maxTokens) ||
    usage.maxTokens <= 0
  ) {
    return {
      status: 'unavailable',
      warning: 'SDK context budget unavailable or invalid',
    };
  }

  const warningThreshold = Math.floor(Math.min(50_000, usage.maxTokens * 0.25));
  const hardThreshold = Math.floor(Math.min(100_000, usage.maxTokens * 0.4));
  const startupTokens = calculateStaticStartupTokens(usage);
  const common = {
    startupTokens,
    totalTokens: usage.totalTokens,
    maxTokens: usage.maxTokens,
    warningThreshold,
    hardThreshold,
  };

  if (startupTokens >= hardThreshold && !estimated) {
    return {
      ...common,
      status: 'hard_exceeded',
      error: `static startup context ${startupTokens} tokens exceeds hard limit ${hardThreshold} for a ${usage.maxTokens}-token window`,
    };
  }
  if (startupTokens >= warningThreshold) {
    return {
      ...common,
      status: 'warning',
      warning: `static startup context ${startupTokens} tokens exceeds warning limit ${warningThreshold} for a ${usage.maxTokens}-token window`,
    };
  }
  return { ...common, status: 'ok' };
}

/**
 * How close to the warning limit an estimate may come before it is counted.
 * Against cl100k, Claude Code 2.1.354 estimates 1.05x (Chinese) to 1.8x (code)
 * of the real count, never less. The margin covers a tokenizer that needs more
 * tokens than that: an estimate has to be 30% short to hide a warning, and
 * less than half of the real count to hide the hard limit.
 */
const ESTIMATE_RECHECK_RATIO = 0.7;

export interface StartupContextUsage {
  usage: SDKControlGetContextUsageResponse;
  /** The numbers are Claude Code's local estimate, not the upstream's count. */
  estimated: boolean;
  /** Why an estimate near the limits could not be counted. */
  recheckError?: unknown;
}

/**
 * Reads the context usage without asking the upstream to count it. The `full`
 * detail sends a count_tokens request per system prompt section, memory file
 * and tool group on every query, so it is only asked for when the estimate
 * comes near a limit; its counts then replace the estimate.
 */
export async function readStartupContextUsage(
  read: (
    detail: 'summary' | 'full',
  ) => Promise<SDKControlGetContextUsageResponse>,
): Promise<StartupContextUsage> {
  const summary = await read('summary');
  const { startupTokens, warningThreshold } = assessContextBudget(summary);
  if (
    startupTokens === undefined ||
    warningThreshold === undefined ||
    startupTokens < warningThreshold * ESTIMATE_RECHECK_RATIO
  ) {
    return { usage: summary, estimated: true };
  }
  try {
    return { usage: await read('full'), estimated: false };
  } catch (recheckError) {
    return { usage: summary, estimated: true, recheckError };
  }
}
