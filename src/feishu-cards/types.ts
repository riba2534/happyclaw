/** Shared input types for live and completed Feishu JSON 2.0 reply cards. */

export type CardStatus = 'running' | 'done' | 'warning' | 'error';

export interface ToolCallStat {
  name: string;
  count: number;
}

export interface CardMeta {
  /** Full model id, e.g. "claude-opus-4-7" — rendered as a short tag. */
  model?: string;
  /** Total wall-clock duration, in milliseconds. */
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Cached prompt tokens read this turn — surfaced so真实成本 isn't underestimated. */
  cacheReadInputTokens?: number;
  /** Prompt tokens written to cache this turn. */
  cacheCreationInputTokens?: number;
  reasoningTokens?: number;
  costUSD?: number;
  numTurns?: number;
  /** Per-tool aggregated counts. Takes precedence over `toolCount`. */
  toolCalls?: ToolCallStat[];
  /** Simpler fallback when per-tool breakdown is not available. */
  toolCount?: number;
}

/** One AskUserQuestion question as the agent sent it. */
export interface AskQuestionView {
  question: string;
  multiSelect?: boolean;
  options?: Array<{ value?: string; label?: string }>;
}

/**
 * Questions an AskUserQuestion call left open. The runner has no answer
 * channel: the user's next message is the answer, and an option button sends
 * that message on the clicker's behalf.
 */
export interface AskCardInput {
  questions: AskQuestionView[];
  /** False lists every option as text instead of buttons. */
  buttons: boolean;
  /**
   * The escalate button (docs/escalation-webhook.md). It rides this block
   * because every card transport already renders the block after the answer
   * on terminal cards; a card with only the button has no questions.
   */
  escalation?: EscalationButtonInput;
}

/** The escalate button of a terminal group-chat reply card. */
export interface EscalationButtonInput {
  /** Button text, already validated (≤ 20 characters). */
  label: string;
}

export interface AgentCardInput {
  /** Main reply body (markdown). Already untreated — builder applies Feishu markdown optimization. */
  text: string;
  /** Status controls header template and tag. */
  status: CardStatus;
  /** Override auto-extracted title. */
  title?: string;
  /** Optional title prefix (e.g. AI name). */
  titlePrefix?: string;
  /** Optional header subtitle (short summary shown under title). */
  subtitle?: string;
  /** Optional metadata block (duration / model / tokens / tools). */
  meta?: CardMeta;
  /** Optional thinking / reasoning dump (rendered as a collapsed panel). */
  thinking?: string;
  /** Optional footer note (source, session id, etc.). Rendered grey at notation size. */
  footer?: string;
  /**
   * Epoch milliseconds when the Agent finished replying. Appended to the
   * footer via Feishu's <local_datetime> tag so each viewer sees their own
   * timezone. Omit (or 0) to skip the timestamp.
   */
  completedAtMs?: number;
  /** Open AskUserQuestion questions, rendered after the answer. */
  ask?: AskCardInput;
}

/** Opaque JSON shape for a Feishu v2 card. Consumers stringify it for the SDK. */
export type FeishuCardV2 = Record<string, unknown>;
