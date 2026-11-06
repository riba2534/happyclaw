/**
 * Feishu Streaming Card Controller
 *
 * Three-level degradation chain:
 *   Level 0: Streaming mode — cardElement.content() with native typewriter effect
 *   Level 1: CardKit v1 — card.update() full JSON replacement (≥1000ms interval)
 *   Level 2: Legacy — im.message.create + im.message.patch
 *
 * Features:
 * - Native typewriter effect via Feishu streaming_mode (Level 0)
 * - Dual-track flushing: text (600ms) / auxiliary (1500ms) in streaming mode
 * - Auto-degradation on API failures (streaming → v1 → legacy)
 * - Code-block-safe text splitting (no truncation inside fenced code blocks)
 * - Schema 2.0 card format with body.elements
 * - Multi-card support for extremely long outputs (auto-split at ~45 elements)
 * - Measured CardKit capacity with lossless, adaptive continuation pages
 */
import * as lark from '@larksuiteoapi/node-sdk';
import { createHash, randomUUID } from 'crypto';
import { logger } from './logger.js';
import {
  buildAgentReplyCard,
  buildStreamingAgentCard,
  buildStreamingContentElements,
  feishuCardMarkdown,
  STREAMING_CONFIG,
} from './feishu-cards/builder.js';
import {
  countMarkdownTables,
  findMarkdownBlocks,
  isMarkdownTableDelimiter,
  markdownFenceOpener,
  splitCardPages,
  type CardPage,
} from './feishu-cards/pagination.js';
import {
  CARDKIT_JSON_MAX_BYTES,
  CARDKIT_MARKDOWN_MAX_TABLES,
  fitsCardCapacity,
} from './feishu-cards/capacity.js';
import { feishuErrorCode, neutralizeFeishuMentions } from './feishu-errors.js';
import {
  blocksFeishuCardFallback,
  classifyFeishuCardError,
  feishuMessageUuid,
  feishuRateLimitRetryDelayMs,
  neutralizeRejectedCardMarkdown,
  withFeishuRateLimitRetry,
} from './feishu-card-delivery.js';
import type {
  AskCardInput,
  EscalationButtonInput,
  AskQuestionView,
  CardStatus,
  ToolCallStat,
} from './feishu-cards/types.js';
import {
  formatFeishuUsageNote,
  type FeishuUsageNoteInput,
} from './feishu-usage-display.js';
import {
  definitiveFeishuHttpRejection,
  definitiveFeishuPreAcceptanceFailure,
} from './feishu-capability.js';
import { PartialChannelDeliveryError } from './im-delivery-progress.js';
import { reopenedFenceInfo } from './markdown-fence-split.js';
import {
  explicitImDeliveryPhase,
  ImDeliveryPhaseError,
} from './im-send-retry-policy.js';
import {
  CARD_ELEMENT_IDS,
  statusHeadline,
  buildStatusBannerText,
  buildProgressListText,
  buildToolsTimelineText,
  buildThinkingBlockquote,
  buildAskQuestionElements,
  ASK_BLOCK_ELEMENT_ID,
  collectAskQuestions,
  buildTimelineText,
  buildStreamingDetails,
  escapeFeishuPanelInline,
  formatRuntimeDetail,
  type StreamingPhase,
  type TodoItemView,
  type ToolCallView,
} from './feishu-cards/sections.js';

// ─── Types ────────────────────────────────────────────────────

type StreamingState =
  | 'idle'
  | 'creating'
  | 'streaming'
  | 'completed'
  | 'aborted'
  | 'error';

export interface StreamingCardOptions {
  /** Lark SDK client instance */
  client: lark.Client;
  /** Chat ID to send the card to */
  chatId: string;
  /** Reply to this message ID (optional) */
  replyToMsgId?: string;
  /** When replying to a Feishu topic/thread, keep the card inside that thread. */
  replyInThread?: boolean;
  /** Called when the card is created or streaming fails */
  onFallback?: () => void;
  /** Called when the initial card is created and messageId is available */
  onCardCreated?: (messageId: string) => void;
  /** Durable lifecycle observer. Failures are isolated from provider delivery. */
  lifecycle?: StreamingCardLifecycle;
  /**
   * Stable durable identity of this logical card (e.g. the streaming-card
   * record id). Every card message gets a Feishu `uuid` derived from it plus
   * the page index, so an ambiguous create/reply can be replayed safely
   * within Feishu's one-hour dedupe window. Falls back to
   * `lifecycle.idempotencyKey`, then to a per-controller random key.
   *
   * CardKit card messages carry the CardKit `card_id` in their content, and
   * Feishu requires a new uuid for new content, so their uuid also includes
   * the card_id: it deduplicates replays of the same card message (within one
   * process — a restarted process never re-sends an earlier card). The legacy
   * interactive card's uuid depends only on this key and the card content,
   * so it is identical across processes.
   */
  idempotencyKey?: string;
  /**
   * Fixed header title for every card of this reply (an automation run shows
   * the automation's name). Without it the header is a status word.
   */
  title?: string;
  /**
   * Put the escalate button on the completed card (an enabled group chat of
   * an account with an escalation webhook; docs/escalation-webhook.md).
   * Live and interrupted cards never carry it.
   */
  escalation?: EscalationButtonInput;
}

export interface StreamingCardLifecycleSnapshot {
  text: string;
  /** Visible page only; canonical text remains available separately. */
  visibleText?: string;
  /**
   * Offset of `visibleText` within `text` when the visible card is a later
   * page. Crash recovery rewrites only that page's slice of the reply.
   */
  visibleRawStart?: number;
  thinking: string;
  state: StreamingState;
  backendMode: 'streaming' | 'v1' | 'legacy';
}

export interface StreamingCardLifecycleEvent {
  status:
    | 'creating'
    | 'streaming'
    | 'waiting_user'
    | 'running'
    | 'finalizing'
    | 'completed'
    | 'aborted'
    | 'failed';
  messageId: string | null;
  cardId: string | null;
  version: number;
  /**
   * Omitted on high-frequency streaming flushes: the durable record keeps its
   * previous snapshot while provider identity and version still advance. The
   * full text is persisted at most every few seconds and at every status
   * change (including finalizing and terminal states).
   */
  snapshot?: StreamingCardLifecycleSnapshot;
  error?: string;
}

export interface StreamingCardLifecycle {
  onEvent(event: StreamingCardLifecycleEvent): void;
  /** Optional durable identity used to derive Feishu message uuids. */
  readonly idempotencyKey?: string;
}

/**
 * The final card body was explicitly refused by Feishu (table limits, @all
 * not allowed, invalid image key, oversized legacy card …) on a card that was
 * already visible, and a neutral re-rendering was refused as well. The card
 * has been terminalized on the same card_id to a minimal notice ("内容无法以
 * 卡片展示，完整回复见下方消息"), so it no longer shows a live skeleton.
 *
 * Contract for the host: this is NOT an uncertain delivery. The body was not
 * shown on the card; send `undeliveredText` (the self-contained text the
 * rejected card(s) should have shown, fence openers / table headers included
 * — the whole reply for a single-page card) as static messages. Earlier pages
 * that were accepted stay visible and are not part of `undeliveredText`.
 * Only a body refusal (content_rejected or a known card-schema code) leads
 * here; sequence conflicts, interaction locks, expiry and permission errors
 * keep the ordinary delivery-error path.
 */
export class FeishuCardContentRejectedError extends ImDeliveryPhaseError {
  readonly code = 'FEISHU_CARD_CONTENT_REJECTED';
  readonly undeliveredText: string;
  /** Feishu business code of the rejection, when known. */
  readonly feishuCode?: number;
  /**
   * True when the minimal notice was acknowledged on every refused page.
   * False when even that update failed: the card may still show its live
   * skeleton, so the durable card record is left non-terminal for crash
   * recovery (which writes only a notice once the host has marked the
   * record `staticFallbackDelivered`). The refused body is not on the card
   * in either case.
   */
  readonly cardTerminalized: boolean;
  /**
   * Set when another page's final update failed in a way that is not a body
   * refusal (e.g. an ambiguous timeout): that page's final state is unknown.
   * The refused pages already show the notice (see `cardTerminalized`), so
   * the host should still deliver `undeliveredText`, and may additionally
   * flag the reply as unconfirmed. Only the refused pages are in
   * `undeliveredText`; the other page's text was streamed onto its card.
   */
  readonly uncertainCause?: unknown;

  constructor(options: {
    cause: unknown;
    undeliveredText: string;
    cardTerminalized?: boolean;
    uncertainCause?: unknown;
  }) {
    const feishuCode = classifyFeishuCardError(options.cause).code;
    super(
      'rejected',
      `Feishu rejected the final card body${feishuCode !== undefined ? ` (code=${feishuCode})` : ''}; the reply must be sent as static messages`,
      { cause: options.cause },
    );
    this.name = 'FeishuCardContentRejectedError';
    this.undeliveredText = options.undeliveredText;
    this.feishuCode = feishuCode;
    this.cardTerminalized = options.cardTerminalized !== false;
    if (options.uncertainCause !== undefined)
      this.uncertainCause = options.uncertainCause;
  }
}

export interface InterruptedStreamingCardInput {
  messageId: string | null;
  cardId: string | null;
  version: number;
  snapshot?: unknown;
  reason?: string;
}

const DEFAULT_INTERRUPT_REASON = '上次服务中断，本次任务未完成';

/** Visible body stored on a leftover streaming-card snapshot. */
export function streamingCardSnapshotText(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const data = snapshot as { text?: unknown; visibleText?: unknown };
  const text =
    typeof data.visibleText === 'string' ? data.visibleText : data.text;
  return typeof text === 'string' ? text.trim() : '';
}

function streamingCardRecoveryCompleted(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const recovery = (snapshot as { recovery?: { completed?: unknown } })
    .recovery;
  return recovery?.completed === true;
}

/** Crash recovery rewrite: only an explicitly completed recovery looks done. */
export function resolveInterruptedStreamingCardRewrite(input: {
  snapshot?: unknown;
  reason?: string;
}): { text: string; status: 'done' | 'warning'; hasBody: boolean } {
  const body = streamingCardSnapshotText(input.snapshot);
  if (streamingCardRecoveryCompleted(input.snapshot)) {
    return { text: body, status: 'done', hasBody: body.length > 0 };
  }
  const reason = input.reason?.trim() || DEFAULT_INTERRUPT_REASON;
  return {
    text: body ? `${body}\n\n> ⚠️ ${reason}` : `> ⚠️ ${reason}`,
    status: 'warning',
    hasBody: body.length > 0,
  };
}

function isReplyInThreadUnsupported(value: unknown): boolean {
  const code = feishuErrorCode(value);
  if (code === 230071 || code === 230072) return true;
  // Some SDK paths only surface the provider code inside the message text.
  const message = (value as { message?: unknown } | null)?.message;
  return typeof message === 'string' && /\b(230071|230072)\b/.test(message);
}

/**
 * Reply in a topic when requested. Some Feishu chat/message combinations
 * reject `reply_in_thread` with 230071/230072 even though an ordinary reply to
 * the same message is legal. Retry exactly once without the flag; all other
 * errors remain fail-closed and bubble to the existing degradation/fallback.
 */
async function replyInteractiveCard(
  client: lark.Client,
  messageId: string,
  content: string,
  replyInThread: boolean,
  uuid?: string,
): Promise<any> {
  const send = (inThread: boolean) =>
    client.im.message.reply({
      path: { message_id: messageId },
      data: {
        content,
        msg_type: 'interactive',
        ...(inThread ? { reply_in_thread: true } : {}),
        // The thread fallback only runs after an explicit rejection, so the
        // same uuid still yields at most one visible reply.
        ...(uuid ? { uuid } : {}),
      },
    });

  try {
    const response = await send(replyInThread);
    if (replyInThread && isReplyInThreadUnsupported(response)) {
      logger.warn(
        { messageId, code: feishuErrorCode(response) },
        'reply_in_thread unsupported for streaming card, retrying plain reply',
      );
      return send(false);
    }
    return response;
  } catch (error) {
    if (!replyInThread || !isReplyInThreadUnsupported(error)) throw error;
    logger.warn(
      { messageId, code: feishuErrorCode(error) },
      'reply_in_thread unsupported for streaming card, retrying plain reply',
    );
    return send(false);
  }
}

/**
 * Send (or reply with) one interactive card message. Explicit rate limits are
 * waited out with the same request; an ambiguous transport failure is
 * replayed once with the same Feishu `uuid`, which Feishu deduplicates for an
 * hour, so the replay either returns the one message or creates it. Only a
 * provider message_id resolves that ambiguity; a rejected replay keeps the
 * original uncertain error.
 */
async function sendInteractiveCardMessage(
  client: lark.Client,
  input: {
    chatId: string;
    replyToMsgId?: string;
    replyInThread: boolean;
    content: string;
    uuid?: string;
    operation: string;
  },
): Promise<string> {
  const attempt = async (): Promise<string> => {
    const response = input.replyToMsgId
      ? await replyInteractiveCard(
          client,
          input.replyToMsgId,
          input.content,
          input.replyInThread,
          input.uuid,
        )
      : await client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: input.chatId,
            msg_type: 'interactive',
            content: input.content,
            ...(input.uuid ? { uuid: input.uuid } : {}),
          },
        });
    return requireFeishuCardMessageId(response, input.operation);
  };
  try {
    return await withFeishuRateLimitRetry(attempt);
  } catch (error) {
    const ambiguous =
      input.uuid !== undefined &&
      !(error instanceof CardKitRejectedError) &&
      !definitiveFeishuPreAcceptanceFailure(error) &&
      classifyFeishuCardError(error).kind === 'transient';
    if (!ambiguous)
      throw feishuVisibleCardMutationError(input.operation, error);
    try {
      const messageId = await withFeishuRateLimitRetry(attempt);
      logger.info(
        { chatId: input.chatId, operation: input.operation },
        'Ambiguous Feishu card send resolved by idempotent uuid replay',
      );
      return messageId;
    } catch {
      throw feishuVisibleCardMutationError(input.operation, error);
    }
  }
}

// ─── Code-Block-Safe Splitting ───────────────────────────────

interface CodeBlockRange {
  open: number;
  /** Offset just after the closing fence (before its newline), or text end. */
  close: number;
  /** Opener line to replay on a continuation, e.g. "```c++" or "~~~py". */
  opener: string;
  /** Closing marker matching the opener (``` / ~~~ / ````…). */
  marker: string;
  closed: boolean;
}

/**
 * Fenced code block ranges, using the same CommonMark fence parser as card
 * pagination: ```c++ / ~~~ / 4-backtick fences and info strings are all
 * recognised, and an inner shorter fence does not close an outer one.
 */
function findCodeBlockRanges(text: string): CodeBlockRange[] {
  return findMarkdownBlocks(text)
    .filter((block) => block.kind === 'fence')
    .map((block) => {
      const end = Math.min(block.end, text.length);
      return {
        open: block.start,
        close: block.closed && text[end - 1] === '\n' ? end - 1 : end,
        opener: block.prefix.replace(/\r?\n$/, ''),
        marker: block.marker,
        closed: block.closed,
      };
    });
}

/**
 * Check if a position falls inside any code block range.
 * Returns the range if found, null otherwise.
 */
function findContainingBlock(
  pos: number,
  ranges: CodeBlockRange[],
): CodeBlockRange | null {
  for (const r of ranges) {
    if (pos > r.open && pos < r.close) return r;
  }
  return null;
}

/** Never cut between the two UTF-16 halves of an astral character. */
function surrogateSafeIndex(text: string, index: number): number {
  const code = text.charCodeAt(index - 1);
  return index > 0 && code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
}

/**
 * Split text respecting fenced code block boundaries — never truncates inside
 * a code block without properly closing/reopening the fence.
 */
export function splitCodeBlockSafe(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    // Recompute ranges on current remaining text each iteration.
    // This handles synthetic reopeners correctly since all positions
    // are relative to `remaining`, not the original text.
    const ranges = findCodeBlockRanges(remaining);

    // Find a split point around maxLen
    let idx = remaining.lastIndexOf('\n\n', maxLen);
    if (idx < maxLen * 0.3) idx = remaining.lastIndexOf('\n', maxLen);
    if (idx < maxLen * 0.3) idx = surrogateSafeIndex(remaining, maxLen);

    const block = findContainingBlock(idx, ranges);

    if (block) {
      // Split point is inside a code block
      if (block.open > 0 && block.open > maxLen * 0.3) {
        // Retreat to just before the code block opening
        const retreatIdx = remaining.lastIndexOf('\n', block.open);
        idx = retreatIdx > maxLen * 0.3 ? retreatIdx : block.open;
        chunks.push(remaining.slice(0, idx).trimEnd());
        remaining = remaining.slice(idx).replace(/^\n+/, '');
      } else {
        // Block starts too early to retreat — split inside but close/reopen fence.
        // Cap the replayed info string (surrogate-safe, leading whitespace trimmed)
        // and require strict progress so oversized openers/markers or tiny maxLen
        // can never prevent `remaining` from shrinking.
        const chunk = remaining.slice(0, idx).trimEnd() + `\n${block.marker}`;
        chunks.push(chunk);
        const tail = remaining.slice(idx).replace(/^\n/, '');
        const markerPos = block.opener.indexOf(block.marker);
        const prefix =
          markerPos >= 0
            ? block.opener.slice(0, markerPos + block.marker.length)
            : block.marker;
        const info =
          markerPos >= 0
            ? block.opener.slice(markerPos + block.marker.length)
            : '';
        const reopened = `${prefix}${reopenedFenceInfo(info)}`;
        const nextRemaining = `${reopened}\n${tail}`;
        remaining =
          tail && nextRemaining.length < remaining.length
            ? nextRemaining
            : tail;
      }
    } else {
      chunks.push(remaining.slice(0, idx).trimEnd());
      remaining = remaining.slice(idx).replace(/^\n+/, '');
    }
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Feishu rejects a Markdown element holding more than four GFM tables. Cut a
 * chunk before every fifth table (tables start on a line boundary).
 */
function splitByTableLimit(
  chunk: string,
  maxTables = CARDKIT_MARKDOWN_MAX_TABLES,
): string[] {
  const tables = findMarkdownBlocks(chunk).filter(
    (block) => block.kind === 'table',
  );
  if (tables.length <= maxTables) return [chunk];
  const parts: string[] = [];
  let cursor = 0;
  for (let i = maxTables; i < tables.length; i += maxTables) {
    const cut = tables[i].start;
    if (cut <= cursor) continue;
    parts.push(chunk.slice(cursor, cut).trimEnd());
    cursor = cut;
  }
  parts.push(chunk.slice(cursor));
  return parts.filter((part) => part.trim());
}

const CARD_MD_LIMIT = 4000;
const CARD_SIZE_LIMIT = 25 * 1024; // Feishu limit ~30KB, 5KB safety margin
/**
 * Per-card BODY byte budget for rollover/finalize splitting. Must be measured
 * in UTF-8 BYTES, not chars: CJK is 3 bytes/char, so an 18000-CHAR budget
 * yields ~54KB cards that the Feishu ~30KB API rejects — the exact failure
 * that made long Chinese replies finalize into a zombie「生成中」card. Leaves
 * headroom under CARD_SIZE_LIMIT for the card skeleton + JSON escaping.
 */
const FREEZE_SLICE_BYTES = 16 * 1024;

const byteLen = (s: string): number => Buffer.byteLength(s, 'utf-8');

export function extractTitleAndBody(text: string): {
  title: string;
  body: string;
} {
  const lines = text.split('\n');
  let title = '';
  let bodyStartIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    // A fence opener or table row is structure, not a title: consuming it
    // would leave an unbalanced fence or a headless table in the body.
    if (
      markdownFenceOpener(lines[i]) ||
      isMarkdownTableDelimiter(lines[i]) ||
      (lines[i].includes('|') &&
        lines[i + 1] !== undefined &&
        isMarkdownTableDelimiter(lines[i + 1]))
    ) {
      return { title: 'Reply', body: text.trim() };
    }
    if (/^#{1,3}\s+/.test(lines[i])) {
      title = lines[i].replace(/^#+\s*/, '').trim();
    } else {
      const firstLine = lines[i].replace(/[*_`#\[\]]/g, '').trim();
      title =
        firstLine.length > 40 ? firstLine.slice(0, 37) + '...' : firstLine;
    }
    bodyStartIdx = i + 1;
    break;
  }

  const body = lines.slice(bodyStartIdx).join('\n').trim();

  if (!title) title = 'Reply';

  return { title, body };
}

// ─── Shared Card Content Builder ─────────────────────────────

interface CardContentResult {
  title: string;
  contentElements: Array<Record<string, unknown>>;
}

/**
 * Build the content elements shared by both Legacy and Schema 2.0 card builders.
 * Splits long text, handles `---` section dividers, and extracts the title.
 * Applies optimizeMarkdownStyle() for proper Feishu rendering.
 */
function buildCardContent(
  text: string,
  splitFn: (text: string, maxLen: number) => string[],
  overrideTitle?: string,
): CardContentResult {
  const { title: extractedTitle, body } = extractTitleAndBody(text);
  const title = overrideTitle || extractedTitle;
  // When the auto-extracted title is the first line, body excludes that line so
  // we don't echo it back into the content area (issue #488). With an
  // overrideTitle the first line is ordinary content (e.g. mid-stream text on a
  // continuation card, possibly a ``` fence line) — dropping it would silently
  // lose content, so render the full text instead.
  const rendered = overrideTitle ? text : body;
  const contentToRender = rendered ? feishuCardMarkdown(rendered) : '';
  const elements: Array<Record<string, unknown>> = [];

  // Keep --- as markdown content instead of using { tag: 'hr' } because
  // Schema 2.0 (CardKit) does not support the hr tag.
  const chunks =
    contentToRender.length > CARD_MD_LIMIT
      ? splitFn(contentToRender, CARD_MD_LIMIT)
      : contentToRender
        ? [contentToRender]
        : [];
  for (const chunk of chunks)
    for (const part of splitByTableLimit(chunk))
      elements.push({ tag: 'markdown', content: part });

  return {
    title: neutralizeFeishuMentions(title, 'text'),
    contentElements: elements,
  };
}

// ─── Interrupt Button Element ────────────────────────────────

/**
 * Schema 2.0 standalone button — used by every card path (legacy + CardKit).
 * Interrupting is a routine user choice, not a destructive action, so the button
 * stays a neutral `default` button. Reserve the red `danger` accent for genuine
 * error states (failed/timeout cards) so red keeps its "something went wrong"
 * meaning instead of glowing on every in-progress reply.
 */
const INTERRUPT_BUTTON_V2 = {
  tag: 'button',
  text: { tag: 'plain_text', content: '⏹ 中断回复' },
  type: 'default',
  value: { action: 'interrupt_stream' },
} as const;

// ─── Streaming Mode Constants ─────────────────────────────────

const ELEMENT_IDS = {
  MAIN_CONTENT: 'main_content',
  INTERRUPT_BTN: 'interrupt_btn',
  STATUS_NOTE: 'status_note',
} as const;

const STREAMING_PLACEHOLDER = '> 正在处理请求…';

/**
 * CardKit closes streaming_mode 10 minutes after it was (re-)enabled. Renew
 * a minute early so a long run never pays a rejected push or a re-typed body.
 */
const STREAMING_MODE_RENEW_AFTER_MS = 9 * 60_000;

/**
 * Live pushes that still find streaming mode closed after the in-push
 * re-enable. Beyond this the controller switches to full card updates.
 */
const MAX_STREAMING_CLOSED_FAILURES = 2;

/** Minimum spacing of full-text lifecycle snapshots while streaming. */
const LIFECYCLE_SNAPSHOT_INTERVAL_MS = 5_000;

/**
 * CardKit capacity scale learned from explicit 200860 rejections, per Bot
 * client (one lark.Client per channel account). New replies start at the
 * learned scale instead of re-learning it through a series of rejections.
 * Entries expire so a transient rejection cannot shrink pages forever.
 */
const LEARNED_SCALE_TTL_MS = 6 * 60 * 60_000;
const learnedNativeScales = new WeakMap<
  object,
  { scale: number; at: number }
>();

function learnedNativeCapacityScale(client: lark.Client): number {
  const entry = learnedNativeScales.get(client);
  if (!entry || Date.now() - entry.at > LEARNED_SCALE_TTL_MS) return 1;
  return entry.scale;
}

function rememberNativeCapacityScale(client: lark.Client, scale: number): void {
  const current = learnedNativeScales.get(client);
  if (
    current &&
    Date.now() - current.at <= LEARNED_SCALE_TTL_MS &&
    current.scale <= scale
  ) {
    current.at = Date.now();
    return;
  }
  learnedNativeScales.set(client, { scale, at: Date.now() });
}

function cardStreamingModeEnabled(cardJson: object): boolean {
  const config = (cardJson as { config?: { streaming_mode?: unknown } }).config;
  return config?.streaming_mode === true;
}

// ─── Tool Progress & Elapsed Helpers ─────────────────────────

/** Extended tool call state with timing and parameter summary */
interface ToolCallState {
  name: string;
  status: 'running' | 'complete' | 'error';
  startTime: number;
  endTime?: number;
  toolInputSummary?: string;
  /** When wrapping a Skill, the concrete skill name for display. */
  skillName?: string;
  /** True for tool calls spawned inside a Task sub-agent. */
  isNested?: boolean;
  /** Raw tool input, needed for AskUserQuestion structured rendering. */
  toolInput?: Record<string, unknown>;
}

interface TaskRunState {
  id: string;
  title: string;
  status: 'running' | 'completed' | 'error' | 'backgrounded';
  subagentType?: string;
  lastToolName?: string;
  summary?: string;
  updatedAt: number;
}

/** Extra metadata a caller can attach to a running tool call. */
export interface ToolCallMeta {
  skillName?: string;
  isNested?: boolean;
  toolInput?: Record<string, unknown>;
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${Math.floor(sec % 60)}s`;
}

// ─── Auxiliary State & Builder ────────────────────────────────

const MAX_THINKING_CHARS = 2000;
const MAX_RECENT_EVENTS = 20;
const MAX_TOOL_DISPLAY = 5;
const MAX_TODO_DISPLAY = 10;
const MAX_TOOL_SUMMARY_CHARS = 60;
const MAX_ELEMENT_CHARS = 4000;
const MAX_COMPLETED_TOOL_AGE = 30000; // 30s — purge completed tools after this

export interface AuxiliaryState {
  thinkingText: string;
  isThinking: boolean;
  toolCalls: Map<string, ToolCallState>;
  systemStatus: string | null;
  activeHook: { hookName: string; hookEvent: string } | null;
  todos: Array<{ id: string; content: string; status: string }> | null;
  recentEvents: Array<{ text: string }>;
  tasks: Map<string, TaskRunState>;
}

/** Prefix of at most `max` code points; never leaves a lone surrogate. */
function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

/** Suffix of at most `max` code points; never starts with a lone surrogate. */
function codePointTail(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(-max).join('');
}

/** A tool/skill name rendered inside a `code span`. */
function codeSpanText(value: string): string {
  return neutralizeFeishuMentions(value.replace(/[`\r\n]/g, ' '), 'card');
}

/**
 * Timeline entries are composed by the host and may carry intended markup
 * (grey font, code spans) around raw tool output. Keep the markup, but never
 * let the raw part @ anyone or break the list item across lines.
 */
function timelineEventText(text: string): string {
  return neutralizeFeishuMentions(text.replace(/\r?\n|\r/g, ' '), 'card');
}

/**
 * Build auxiliary markdown elements for the streaming card.
 * Returns elements to insert before and after the main text content.
 */
function buildAuxiliaryElements(aux: AuxiliaryState): {
  before: Array<Record<string, unknown>>;
  after: Array<Record<string, unknown>>;
} {
  const before: Array<Record<string, unknown>> = [];
  const after: Array<Record<string, unknown>> = [];

  // ① System Status
  if (aux.systemStatus) {
    before.push({
      tag: 'markdown',
      content: truncateCodePoints(
        `⏳ ${escapeFeishuPanelInline(aux.systemStatus)}`,
        MAX_ELEMENT_CHARS,
      ),
      text_size: 'notation',
    });
  }

  // ② Thinking — v2-styled with text_tag + blockquote so the legacy degraded
  // path mirrors the structured thinking panel used in streaming mode.
  if (aux.isThinking && aux.thinkingText) {
    const truncated =
      aux.thinkingText.length > MAX_THINKING_CHARS
        ? '…' + codePointTail(aux.thinkingText, MAX_THINKING_CHARS - 1)
        : aux.thinkingText;
    const quoted = neutralizeFeishuMentions(truncated, 'card')
      .split('\n')
      .map((l) => (l.trim() ? `> ${l}` : '>'))
      .join('\n');
    before.push({
      tag: 'markdown',
      content: truncateCodePoints(
        `<text_tag color='blue'>思考中</text_tag> 🧠 <font color='grey'>正在推理…</font>\n${quoted}`,
        MAX_ELEMENT_CHARS,
      ),
      text_size: 'notation',
    });
  } else if (aux.isThinking) {
    before.push({
      tag: 'markdown',
      content:
        "<text_tag color='blue'>思考中</text_tag> 🧠 <font color='grey'>正在推理…</font>",
      text_size: 'notation',
    });
  }

  // ③ Active Tools (running first, then recent completed, max MAX_TOOL_DISPLAY)
  const now = Date.now();
  const running: Array<[string, ToolCallState]> = [];
  const completed: Array<[string, ToolCallState]> = [];
  for (const [id, tc] of aux.toolCalls) {
    if (tc.status === 'running') running.push([id, tc]);
    else completed.push([id, tc]);
  }
  // Show running tools first, fill remaining slots with latest completed
  const display = [
    ...running,
    ...completed.slice(-Math.max(0, MAX_TOOL_DISPLAY - running.length)),
  ].slice(0, MAX_TOOL_DISPLAY);

  if (display.length > 0) {
    const lines = display.map(([, tc]) => {
      const icon =
        tc.status === 'running' ? '🔄' : tc.status === 'complete' ? '✅' : '❌';
      const elapsed = formatElapsed((tc.endTime ?? now) - tc.startTime);
      let summary = '';
      if (tc.toolInputSummary) {
        const s =
          tc.toolInputSummary.length > MAX_TOOL_SUMMARY_CHARS
            ? truncateCodePoints(tc.toolInputSummary, MAX_TOOL_SUMMARY_CHARS) +
              '...'
            : tc.toolInputSummary;
        summary = `  ${escapeFeishuPanelInline(s)}`;
      }
      return `${icon} \`${codeSpanText(tc.name)}\` (${elapsed})${summary}`;
    });
    before.push({
      tag: 'markdown',
      content: truncateCodePoints(lines.join('\n'), MAX_ELEMENT_CHARS),
      text_size: 'notation',
    });
  }

  // ④ Task / sub-agent status
  if (aux.tasks.size > 0) {
    const tasks = Array.from(aux.tasks.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8);
    const lines = tasks.map((task) => {
      const icon =
        task.status === 'running'
          ? '🔄'
          : task.status === 'completed'
            ? '✅'
            : task.status === 'backgrounded'
              ? '🌙'
              : '❌';
      const type = task.subagentType
        ? ` <font color='grey'>${escapeFeishuPanelInline(task.subagentType)}</font>`
        : '';
      const last = task.lastToolName
        ? ` [${escapeFeishuPanelInline(task.lastToolName)}]`
        : '';
      const summary = task.summary
        ? `\n  <font color='grey'>${escapeFeishuPanelInline(truncateCodePoints(task.summary, 160))}</font>`
        : '';
      return `${icon} **${escapeFeishuPanelInline(truncateCodePoints(task.title, 80))}**${type}${last}${summary}`;
    });
    before.push({
      tag: 'markdown',
      content: truncateCodePoints(
        `🤖 **子 Agent / Task**\n${lines.join('\n')}`,
        MAX_ELEMENT_CHARS,
      ),
      text_size: 'notation',
    });
  }

  // ⑤ Hook Status
  if (aux.activeHook) {
    before.push({
      tag: 'markdown',
      content: `🔗 Hook: ${escapeFeishuPanelInline(aux.activeHook.hookName || aux.activeHook.hookEvent)}`,
      text_size: 'notation',
    });
  }

  // ⑥ Todo Progress
  if (aux.todos && aux.todos.length > 0) {
    const total = aux.todos.length;
    const done = aux.todos.filter((t) => t.status === 'completed').length;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const header = `📋 **${done}/${total} (${pct}%)**`;
    const items = aux.todos.slice(0, MAX_TODO_DISPLAY).map((t) => {
      const icon =
        t.status === 'completed'
          ? '✅'
          : t.status === 'in_progress'
            ? '⏳'
            : '○';
      return `${icon} ${escapeFeishuPanelInline(t.content)}`;
    });
    const extra =
      total > MAX_TODO_DISPLAY ? `\n... +${total - MAX_TODO_DISPLAY} 项` : '';
    before.push({
      tag: 'markdown',
      content: truncateCodePoints(
        `${header}\n${items.join('\n')}${extra}`,
        MAX_ELEMENT_CHARS,
      ),
      text_size: 'notation',
    });
  }

  // ⑦ Recent Events (call trace)
  if (aux.recentEvents.length > 0) {
    const lines = aux.recentEvents.map((e) => `- ${timelineEventText(e.text)}`);
    after.push({
      tag: 'markdown',
      content: truncateCodePoints(
        `📝 **调用轨迹**\n${lines.join('\n')}`,
        MAX_ELEMENT_CHARS,
      ),
      text_size: 'notation',
    });
  }

  return { before, after };
}

// ─── Legacy Card Builder (Schema 2.0, im.v1.message.patch path) ──────
//
// Used when CardKit streaming_mode / updateCard are unavailable and we fall
// back to patching the full interactive card JSON via im.v1.message.patch.
// The shape is v2 throughout — no `action`/`note` containers, no
// `wide_screen_mode` — so Feishu clients render it with the same look as the
// CardKit-driven path. Layout stays flat (no collapsible panels) because each
// patch resends the full card JSON and we want payloads to stay small.

function buildStreamingCard(
  text: string,
  state: 'streaming' | 'completed' | 'aborted',
  footerNote?: string,
  ask?: AskCardInput,
  title?: string,
): object {
  // Terminal states delegate to the structured v2 builder, which drives the
  // header off status: `done` drops the header so short replies aren't reduced
  // to a truncated title (issue #488), while `aborted`→warning keeps an orange
  // status header. Body, metadata slot and grey-notation footer match every
  // other reply.
  if (state === 'completed') {
    return buildAgentReplyCard({
      status: 'done',
      text,
      title,
      footer: footerNote,
      ask,
    });
  }
  if (state === 'aborted') {
    return buildAgentReplyCard({
      status: 'warning',
      text,
      title,
      footer: footerNote,
    });
  }

  // Streaming state — flat v2 layout for cheap full-card patches. The header is
  // a fixed status word ("生成中"), never the reply's first line: keeping the
  // body intact (first line stays in MAIN_CONTENT) means the streaming→terminal
  // transition no longer shuffles the first line between header and body.
  const optimized = feishuCardMarkdown(text || STREAMING_PLACEHOLDER);
  const streamingTitle = title?.trim() || statusHeadline('running');
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: optimized,
      element_id: CARD_ELEMENT_IDS.MAIN_CONTENT,
    },
    ...buildAskQuestionElements(ask),
    { ...INTERRUPT_BUTTON_V2, element_id: CARD_ELEMENT_IDS.INTERRUPT_BTN },
    {
      tag: 'markdown',
      content: '⏳ 生成中...',
      element_id: CARD_ELEMENT_IDS.STATUS_NOTE,
      text_size: 'notation',
    },
  ];
  if (footerNote) {
    elements.push({
      tag: 'markdown',
      content: footerNote,
      text_size: 'notation',
      element_id: CARD_ELEMENT_IDS.FOOTER_NOTE,
    });
  }
  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      summary: { content: streamingTitle },
    },
    header: {
      title: { tag: 'plain_text', content: streamingTitle },
      template: 'blue',
    },
    body: { elements },
  };
}

// ─── Schema 2.0 Card Builder ─────────────────────────────────

type Schema2State = 'streaming' | 'completed' | 'aborted' | 'frozen';

const SCHEMA2_NOTE_MAP: Record<Schema2State, string> = {
  streaming: '⏳ 生成中...',
  completed: '',
  aborted: '⚠️ 已中断',
  frozen: '',
};

const SCHEMA2_HEADER_MAP: Record<Schema2State, string> = {
  streaming: 'blue',
  completed: 'violet',
  aborted: 'orange',
  frozen: 'grey',
};

function buildSchema2Card(
  text: string,
  state: Schema2State,
  titlePrefix = '',
  overrideTitle?: string,
  auxiliaryState?: AuxiliaryState,
  footerNote?: string,
  ask?: AskCardInput,
): object {
  const { title, contentElements } = buildCardContent(
    text,
    splitCodeBlockSafe,
    overrideTitle,
  );
  if (
    state === 'streaming' &&
    text === STREAMING_PLACEHOLDER &&
    contentElements.length === 0
  ) {
    contentElements.push({
      tag: 'markdown',
      content: STREAMING_PLACEHOLDER,
      element_id: CARD_ELEMENT_IDS.MAIN_CONTENT,
    });
  }
  const displayTitle = titlePrefix ? `${titlePrefix}${title}` : title;

  // Answer, open questions, then the auxiliary sections around them.
  const { before, after } = auxiliaryState
    ? buildAuxiliaryElements(auxiliaryState)
    : { before: [], after: [] };
  const elements: Array<Record<string, unknown>> = [
    ...before,
    ...contentElements,
    ...buildAskQuestionElements(ask),
    ...after,
  ];

  if (state === 'streaming') {
    elements.push(INTERRUPT_BUTTON_V2);
  }

  if (SCHEMA2_NOTE_MAP[state]) {
    elements.push({
      tag: 'markdown',
      content: SCHEMA2_NOTE_MAP[state],
      text_size: 'notation',
    });
  }

  if (footerNote) {
    elements.push({
      tag: 'markdown',
      content: footerNote,
      text_size: 'notation',
    });
  }

  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      summary: { content: displayTitle },
    },
    header: {
      title: { tag: 'plain_text', content: displayTitle },
      template: SCHEMA2_HEADER_MAP[state],
    },
    body: { elements },
  };
}

/**
 * Terminal card used when Feishu refused both the reply body and its neutral
 * rendering: no live skeleton, no interrupt button, no body to reject. A
 * completed reply is then sent as static messages by the host; an aborted
 * one is not, so it points to the Web record instead.
 */
function buildMinimalTerminalCard(state: 'completed' | 'aborted'): object {
  const card = buildAgentReplyCard({
    status: 'warning',
    title: state === 'aborted' ? '已中断' : '内容无法以卡片展示',
    text:
      state === 'aborted'
        ? '> 已中断；内容无法以卡片展示，完整记录请在 Web 端查看。'
        : '> 内容无法以卡片展示，完整回复见下方消息。',
  });
  (card.body as { elements: object[] }).elements.push({
    tag: 'markdown',
    element_id: CARD_ELEMENT_IDS.FOOTER_NOTE,
    text_size: 'notation',
    content: '',
  });
  return card;
}

/**
 * Pick the primary model name from a per-model usage breakdown — the model that
 * produced the most output tokens (the one that actually generated the reply,
 * not a cheap summarizer/router model). Falls back to the first key.
 */
function pickPrimaryModel(
  modelUsage: Record<string, { outputTokens?: number }> | undefined,
): string | undefined {
  if (!modelUsage) return undefined;
  const entries = Object.entries(modelUsage);
  if (entries.length === 0) return undefined;
  let best = entries[0][0];
  let bestOut = entries[0][1]?.outputTokens ?? 0;
  for (const [name, mu] of entries) {
    const out = mu?.outputTokens ?? 0;
    if (out > bestOut) {
      best = name;
      bestOut = out;
    }
  }
  return best;
}

// ─── Streaming Mode Card Builder ──────────────────────────────

function buildStreamingModeCard(initialText: string, title?: string): object {
  // Delegate to the shared rich skeleton: STATUS_BANNER + PROGRESS / TOOLS /
  // THINKING collapsible_panels + MAIN_CONTENT (typewriter) + INTERRUPT button
  // + FOOTER_NOTE. Each panel wraps a markdown element with its own element_id
  // so the controller can patch slots independently.
  return buildStreamingAgentCard({ initialText, rich: true, title });
}

// ─── Flush Controller ─────────────────────────────────────────

class FlushController {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushTime = 0;
  private lastFlushedLength = 0;
  private pendingFlush: (() => Promise<void>) | null = null;

  /** Minimum interval between flushes (ms) */
  private readonly minInterval: number;
  /** Minimum text change to trigger a flush (chars) */
  private readonly minDelta: number;

  constructor(minInterval = 1200, minDelta = 50) {
    this.minInterval = minInterval;
    this.minDelta = minDelta;
  }

  /**
   * Schedule a flush. If a flush is already pending, replace it.
   * The flush function will be called after the minimum interval.
   */
  schedule(currentLength: number, flushFn: () => Promise<void>): void {
    // Check text change threshold
    if (currentLength - this.lastFlushedLength < this.minDelta) {
      // Still schedule in case no more text comes (ensure eventual flush)
      if (!this.timer) {
        this.pendingFlush = flushFn;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.executeFlush();
        }, this.minInterval);
      } else {
        this.pendingFlush = flushFn;
      }
      return;
    }

    // Enough text change — schedule or execute
    this.pendingFlush = flushFn;
    const elapsed = Date.now() - this.lastFlushTime;
    if (elapsed >= this.minInterval) {
      // Can flush immediately
      this.clearTimer();
      this.executeFlush();
    } else if (!this.timer) {
      // Schedule for remaining interval
      this.timer = setTimeout(() => {
        this.timer = null;
        this.executeFlush();
      }, this.minInterval - elapsed);
    }
    // else: timer already running, will pick up pendingFlush
  }

  private async executeFlush(): Promise<void> {
    const fn = this.pendingFlush;
    this.pendingFlush = null;
    if (!fn) return;
    this.lastFlushTime = Date.now();
    try {
      await fn();
    } catch (err) {
      logger.debug({ err }, 'FlushController: flush failed');
    }
  }

  markFlushed(length: number): void {
    this.lastFlushedLength = length;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.clearTimer();
    this.pendingFlush = null;
  }
}

// ─── CardKit Backend ──────────────────────────────────────────

function quickHash(data: string): string {
  return createHash('md5').update(data).digest('hex');
}

class CardKitRejectedError extends Error {
  readonly code: number;

  constructor(operation: string, code: number, message: string) {
    super(
      `${operation} was rejected by CardKit (code=${code}, msg=${message})`,
    );
    this.name = 'CardKitRejectedError';
    this.code = code;
  }
}

function standaloneFeishuProviderErrorCode(value: unknown): number | undefined {
  if (
    value &&
    typeof value === 'object' &&
    (value as { response?: unknown }).response
  ) {
    // HTTP 408/5xx responses are deliberately excluded by
    // definitiveFeishuHttpRejection: their body code must not re-authorize a
    // second presentation after an intermediary/upstream ambiguous response.
    return undefined;
  }
  return feishuErrorCode(value);
}

function feishuCardResourceError(operation: string, error: unknown): Error {
  const phase = explicitImDeliveryPhase(error);
  if (phase) return error as Error;
  const rejection =
    error instanceof CardKitRejectedError
      ? error
      : definitiveFeishuHttpRejection(error);
  return new ImDeliveryPhaseError(
    rejection ? 'rejected' : 'pre_accept',
    `${operation} failed before any visible Feishu card message was sent`,
    { cause: rejection ?? error },
  );
}

function feishuVisibleCardMutationError(
  operation: string,
  error: unknown,
): Error {
  const phase = explicitImDeliveryPhase(error);
  if (phase) return error as Error;
  const preAccept = definitiveFeishuPreAcceptanceFailure(error);
  if (preAccept) {
    return new ImDeliveryPhaseError(
      'pre_accept',
      `${operation} failed before Feishu could accept the card message`,
      { cause: preAccept },
    );
  }
  const rejection =
    error instanceof CardKitRejectedError
      ? error
      : definitiveFeishuHttpRejection(error);
  if (rejection || standaloneFeishuProviderErrorCode(error) !== undefined) {
    return new ImDeliveryPhaseError(
      'rejected',
      `${operation} was definitively rejected by Feishu`,
      { cause: rejection ?? error },
    );
  }
  return new ImDeliveryPhaseError(
    'uncertain',
    `${operation} may have been accepted; refusing a second card presentation`,
    { cause: error },
  );
}

function definitiveCardNonAcceptance(error: unknown): boolean {
  const phase = explicitImDeliveryPhase(error);
  if (phase) return phase === 'pre_accept' || phase === 'rejected';
  return Boolean(
    error instanceof CardKitRejectedError ||
    definitiveFeishuPreAcceptanceFailure(error) ||
    definitiveFeishuHttpRejection(error) ||
    standaloneFeishuProviderErrorCode(error) !== undefined,
  );
}

function isNativeCardCapacityRejection(error: unknown): boolean {
  if (!definitiveCardNonAcceptance(error)) return false;
  let cause: unknown = error;
  for (let depth = 0; cause && depth < 8; depth++) {
    if (feishuErrorCode(cause) === 200860) return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether a definitive rejection may be answered by another card backend or
 * a simpler format. Rate limits and unreachable targets apply to every
 * backend alike: switching only multiplies requests against the same limit.
 */
function canSwitchFeishuCardBackend(error: unknown): boolean {
  return definitiveCardNonAcceptance(error) && !blocksFeishuCardFallback(error);
}

/** CardKit closed streaming mode (10 minutes after it was last enabled). */
function isStreamingModeClosed(error: unknown): boolean {
  return classifyFeishuCardError(error).kind === 'streaming_closed';
}

/**
 * Feishu business codes in an error's cause chain, including the `ErrCode: N`
 * that 230099 ("Failed to create card content") embeds in its message, and
 * the provider message text used to tell 11310 table limits from locks.
 */
function cardFailureDetail(error: unknown): {
  codes: number[];
  message: string;
} {
  const codes: number[] = [];
  const messages: string[] = [];
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (
    let depth = 0;
    current && typeof current === 'object' && !seen.has(current) && depth < 8;
    depth++
  ) {
    seen.add(current);
    const node = current as {
      msg?: unknown;
      message?: unknown;
      data?: { msg?: unknown };
      response?: { data?: { msg?: unknown } };
      cause?: unknown;
    };
    const code = feishuErrorCode(node);
    if (code !== undefined) codes.push(code);
    for (const text of [
      node.response?.data?.msg,
      node.data?.msg,
      node.msg,
      node.message,
    ]) {
      if (typeof text !== 'string' || !text) continue;
      messages.push(text);
      for (const match of text.matchAll(/ErrCode:\s*(\d+)/g))
        codes.push(Number(match[1]));
    }
    current = node.cause;
  }
  return { codes, message: messages.join(' ') };
}

/**
 * A card update refused because the card is locked by an ongoing user
 * interaction (200810, or 11310 when it is not a table-limit report). The
 * lock is transient: never treat it as a body problem.
 */
function isCardInteractionLock(error: unknown): boolean {
  const { codes, message } = cardFailureDetail(error);
  return (
    codes.includes(200810) || (codes.includes(11310) && !/table/i.test(message))
  );
}

/** Card-schema codes a neutral re-rendering of the same body can cure. */
function isCardSchemaCode(code: number): boolean {
  return (
    code === 200570 || // invalid image key
    code === 200220 || // failed to generate card content
    (code >= 200600 && code < 200700) // card JSON errors, e.g. 200621
  );
}

/**
 * The provider explicitly refused this card body (table limit, @all not
 * allowed, invalid image key, malformed card JSON …). Resending the same
 * body cannot succeed, but a neutral rendering on the same card can. Every
 * other refusal — capacity (200860, answered by smaller pages), sequence
 * conflicts (300317), interaction locks, expiry, permissions — keeps the
 * original path and never degrades the reply to the neutral rendering.
 */
function isCardContentRejection(error: unknown): boolean {
  if (!definitiveCardNonAcceptance(error)) return false;
  if (isNativeCardCapacityRejection(error)) return false;
  if (isCardInteractionLock(error)) return false;
  if (cardFailureDetail(error).codes.some(isCardSchemaCode)) return true;
  return classifyFeishuCardError(error).kind === 'content_rejected';
}

function requireFeishuCardMessageId(
  response: unknown,
  operation: string,
): string {
  const code = feishuErrorCode(response);
  if (code !== undefined && code !== 0) {
    throw new CardKitRejectedError(
      operation,
      code,
      String((response as { msg?: unknown })?.msg ?? ''),
    );
  }
  const messageId = (response as { data?: { message_id?: unknown } })?.data
    ?.message_id;
  if (typeof messageId !== 'string' || !messageId.trim()) {
    throw new Error(`${operation} returned no provider message_id`);
  }
  return messageId.trim();
}

function visibleFeishuCardProgressError(error: unknown): Error {
  if (
    error &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === 'CHANNEL_DELIVERY_PARTIAL'
  ) {
    return error as Error;
  }
  return new PartialChannelDeliveryError(1, 2, error);
}

function assertCardKitAcknowledged(response: unknown, operation: string): void {
  const envelope = response as { code?: unknown; msg?: unknown } | undefined;
  if (envelope?.code === undefined || envelope.code === null) {
    throw new ImDeliveryPhaseError(
      'uncertain',
      `${operation} returned no explicit provider acknowledgement`,
      { cause: response },
    );
  }
  const code = Number(envelope.code);
  if (!Number.isFinite(code)) {
    throw new ImDeliveryPhaseError(
      'uncertain',
      `${operation} returned an invalid provider acknowledgement`,
      { cause: response },
    );
  }
  if (code !== 0) {
    throw new CardKitRejectedError(operation, code, String(envelope.msg ?? ''));
  }
}

function cardMutationUuid(
  cardId: string,
  sequence: number,
  operation: string,
  payloadHash: string,
): string {
  return `hc_${quickHash(`${cardId}:${sequence}:${operation}:${payloadHash}`)}`;
}

function collectElementContentHashes(
  value: unknown,
  hashes: Map<string, string>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectElementContentHashes(item, hashes);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (
    typeof record.element_id === 'string' &&
    typeof record.content === 'string'
  ) {
    hashes.set(record.element_id, quickHash(record.content));
  }
  for (const child of Object.values(record)) {
    collectElementContentHashes(child, hashes);
  }
}

/** Per-card request pacing, including diagnostic fallback and interaction-lock retries. */
class CardMutationGate {
  private lastStartedAt = 0;

  async request<T>(send: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const delay = Math.max(0, 120 - (Date.now() - this.lastStartedAt));
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      this.lastStartedAt = Date.now();
      try {
        const response = await send();
        assertCardKitAcknowledged(response, 'CardKit mutation');
        return response;
      } catch (error) {
        const code = feishuErrorCode(error);
        // These are explicit non-acceptance responses, so the identical
        // mutation (same sequence and uuid) may be resent. Do not retry
        // ambiguous network errors or schema/auth failures. Rate limits wait
        // for the provider's reset hint, bounded inside this operation.
        const rateLimitDelay = feishuRateLimitRetryDelayMs(error, attempt);
        const delay =
          rateLimitDelay ??
          (code === 200810 || code === 99991401
            ? 250 * 2 ** attempt
            : undefined);
        if (attempt >= 3 || delay === undefined) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}

class CardKitBackend {
  private cardId: string | null = null;
  private _messageId: string | null = null;
  private sequence = 0;
  private acknowledgedSequence = 0;
  private lastContentHash = '';
  private readonly client: lark.Client;
  /**
   * Serializes update requests for this card. Flush controllers can overlap
   * (a slow request still in flight when the next flush fires); without
   * serialization the later sequence can land first and Feishu rejects the
   * stale one, inflating patch failure counts with phantom errors.
   */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    client: lark.Client,
    readonly mutations = new CardMutationGate(),
  ) {
    this.client = client;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  get messageId(): string | null {
    return this._messageId;
  }

  getCardId(): string | null {
    return this.cardId;
  }

  getSequence(): number {
    return this.acknowledgedSequence;
  }

  /**
   * Create a CardKit card instance.
   * Returns the card_id for subsequent updates.
   */
  async createCard(cardJson: object): Promise<string> {
    let cardId: string;
    try {
      cardId = await withFeishuRateLimitRetry(async () => {
        const resp = await this.client.cardkit.v1.card.create({
          data: {
            type: 'card_json',
            data: JSON.stringify(cardJson),
          },
        });

        const rawCardId = resp?.data?.card_id;
        if (!rawCardId) {
          const code = (resp as any)?.code;
          const msg = (resp as any)?.msg;
          if (typeof code === 'number' && code !== 0) {
            throw new CardKitRejectedError('CardKit card.create', code, msg);
          }
          throw new Error(
            `CardKit card.create returned no card_id (code=${code}, msg=${msg})`,
          );
        }
        return rawCardId;
      });
    } catch (error) {
      throw feishuCardResourceError('CardKit card.create', error);
    }

    this.cardId = cardId;
    this.sequence = 1;
    this.acknowledgedSequence = 1;
    this.lastContentHash = quickHash(JSON.stringify(cardJson));
    logger.debug({ cardId }, 'CardKit card created');
    return cardId;
  }

  /**
   * Send the card as a message (referencing card_id).
   * Returns the message_id.
   */
  async sendCard(
    chatId: string,
    replyToMsgId?: string,
    replyInThread = false,
    uuidSeed?: string,
  ): Promise<string> {
    if (!this.cardId) {
      throw new Error('Cannot sendCard before createCard');
    }

    const content = JSON.stringify({
      type: 'card',
      data: { card_id: this.cardId },
    });

    const messageId = await sendInteractiveCardMessage(this.client, {
      chatId,
      replyToMsgId,
      replyInThread,
      content,
      uuid: uuidSeed
        ? feishuMessageUuid(`${uuidSeed}:${this.cardId}`)
        : undefined,
      operation: 'CardKit sendCard',
    });

    this._messageId = messageId;
    return messageId;
  }

  /**
   * Update the card via CardKit card.update with sequence-based optimistic locking.
   * Skips if content hash is unchanged.
   */
  async updateCard(cardJson: object): Promise<void> {
    if (!this.cardId) return;

    const dataStr = JSON.stringify(cardJson);
    return this.enqueue(async () => {
      const hash = quickHash(dataStr);
      if (hash === this.lastContentHash) return; // no change

      const sequence = ++this.sequence;
      const response = await this.mutations.request(() =>
        this.client.cardkit.v1.card.update({
          path: { card_id: this.cardId! },
          data: {
            card: { type: 'card_json', data: dataStr },
            sequence,
            uuid: cardMutationUuid(this.cardId!, sequence, 'card.update', hash),
          },
        }),
      );
      assertCardKitAcknowledged(response, 'card.update');
      this.acknowledgedSequence = sequence;

      this.lastContentHash = hash;
    });
  }
}

// ─── Streaming Mode Backend ───────────────────────────────────

const NO_ASK_BLOCK: { ids: string[]; hash: string } = {
  ids: [],
  hash: quickHash('[]'),
};

const DETAIL_CONTENT_IDS: Set<string> = new Set([
  CARD_ELEMENT_IDS.PROGRESS_CONTENT,
  CARD_ELEMENT_IDS.TASK_CONTENT,
  CARD_ELEMENT_IDS.TOOLS_CONTENT,
  CARD_ELEMENT_IDS.THINKING_CONTENT,
  CARD_ELEMENT_IDS.TIMELINE_CONTENT,
]);

class StreamingModeBackend {
  private cardId: string | null = null;
  private _messageId: string | null = null;
  private sequence = 0;
  /** Highest provider-acknowledged sequence exposed to durable lifecycle. */
  private acknowledgedSequence = 0;
  private readonly richSlotHashes = new Map<string, string>();
  private readonly client: lark.Client;
  /**
   * Serializes all CardKit calls for this card. The text flush (300-600ms) and
   * aux flush (800-1500ms) controllers fire independently; without a single
   * in-flight chain their requests can reach Feishu out of sequence order and
   * the stale sequence gets rejected — phantom failures that push
   * patchFailCount toward degradation even though nothing is wrong.
   */
  private chain: Promise<unknown> = Promise.resolve();
  /** An unresolved auxiliary ACK also fences work already queued behind it. */
  private uncertainAuxiliaryError: unknown;
  /**
   * When streaming_mode was last (re-)enabled. CardKit closes it 10 minutes
   * after enabling; content pushes renew it shortly before that.
   */
  private streamingEnabledAt: number | null = null;
  /** The AskUserQuestion block currently on the card. */
  private askBlock = NO_ASK_BLOCK;

  hasRuntimeDetails(): boolean {
    return this.richSlotHashes.has(CARD_ELEMENT_IDS.PROGRESS_CONTENT);
  }

  constructor(
    client: lark.Client,
    readonly mutations = new CardMutationGate(),
  ) {
    this.client = client;
  }

  private enqueue<T>(
    fn: () => Promise<T>,
    fenceUncertainAuxiliary = false,
  ): Promise<T> {
    const execute = async (): Promise<T> => {
      if (this.uncertainAuxiliaryError !== undefined)
        throw this.uncertainAuxiliaryError;
      try {
        return await fn();
      } catch (error) {
        if (fenceUncertainAuxiliary && !definitiveCardNonAcceptance(error))
          this.uncertainAuxiliaryError ??= error;
        throw error;
      }
    };
    const run = this.chain.then(execute, execute);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  get messageId(): string | null {
    return this._messageId;
  }

  getCardId(): string | null {
    return this.cardId;
  }

  getSequence(): number {
    return this.acknowledgedSequence;
  }

  private nextSequence(): number {
    return ++this.sequence;
  }

  private mutationIdentity(
    operation: string,
    payloadHash: string,
  ): { sequence: number; uuid: string } {
    const sequence = this.nextSequence();
    return {
      sequence,
      uuid: cardMutationUuid(this.cardId!, sequence, operation, payloadHash),
    };
  }

  /**
   * Create a CardKit card instance with streaming_mode enabled.
   */
  async createCard(cardJson: object): Promise<string> {
    let cardId: string;
    try {
      cardId = await withFeishuRateLimitRetry(async () => {
        const resp = await this.client.cardkit.v1.card.create({
          data: {
            type: 'card_json',
            data: JSON.stringify(cardJson),
          },
        });

        const rawCardId = resp?.data?.card_id;
        if (!rawCardId) {
          const code = (resp as any)?.code;
          const msg = (resp as any)?.msg;
          if (typeof code === 'number' && code !== 0) {
            throw new CardKitRejectedError('Streaming card.create', code, msg);
          }
          throw new Error(
            `Streaming card.create returned no card_id (code=${code}, msg=${msg})`,
          );
        }
        return rawCardId;
      });
    } catch (error) {
      throw feishuCardResourceError('Streaming card.create', error);
    }

    this.cardId = cardId;
    this.sequence = 1;
    this.acknowledgedSequence = 1;
    this.streamingEnabledAt = cardStreamingModeEnabled(cardJson)
      ? Date.now()
      : null;
    collectElementContentHashes(cardJson, this.richSlotHashes);
    this.trackAskBlock(cardJson);
    logger.debug({ cardId }, 'Streaming mode card created');
    return cardId;
  }

  private trackAskBlock(cardJson: object): void {
    const elements = (cardJson as { body?: { elements?: unknown } }).body
      ?.elements;
    const block = (Array.isArray(elements) ? elements : []).filter(
      (element: { element_id?: unknown }) =>
        typeof element?.element_id === 'string' &&
        ASK_BLOCK_ELEMENT_ID.test(element.element_id),
    );
    this.askBlock = {
      ids: block.map((element) => String(element.element_id)),
      hash: quickHash(JSON.stringify(block)),
    };
  }

  private async batchUpdate(operation: string, actions: object[]) {
    const data = JSON.stringify(actions);
    const mutation = this.mutationIdentity(operation, quickHash(data));
    const response = await this.mutations.request(() =>
      this.client.cardkit.v1.card.batchUpdate({
        path: { card_id: this.cardId! },
        data: { actions: data, ...mutation },
      }),
    );
    assertCardKitAcknowledged(response, operation);
    this.acknowledgedSequence = mutation.sequence;
  }

  /**
   * Show `elements` as the AskUserQuestion block: after the answer, before
   * the execution details and the stop button. A changed block is removed
   * and inserted again as two separate mutations.
   */
  async syncAskBlock(elements: Array<Record<string, unknown>>): Promise<void> {
    if (!this.cardId) return;
    return this.enqueue(async () => {
      const hash = quickHash(JSON.stringify(elements));
      if (hash === this.askBlock.hash) return;
      if (this.askBlock.ids.length) {
        await this.batchUpdate('card.batchUpdate:ask-remove', [
          {
            action: 'delete_elements',
            params: { element_ids: this.askBlock.ids },
          },
        ]);
        this.askBlock = NO_ASK_BLOCK;
      }
      if (!elements.length) return;
      await this.batchUpdate('card.batchUpdate:ask-insert', [
        {
          action: 'add_elements',
          params: {
            type: 'insert_before',
            target_element_id: this.hasRuntimeDetails()
              ? CARD_ELEMENT_IDS.DETAILS_PANEL
              : CARD_ELEMENT_IDS.INTERRUPT_BTN,
            elements,
          },
        },
      ]);
      this.askBlock = {
        ids: elements.map((element) => String(element.element_id)),
        hash,
      };
    }, true);
  }

  /**
   * Send the card as a message. Returns message_id.
   */
  async sendCard(
    chatId: string,
    replyToMsgId?: string,
    replyInThread = false,
    uuidSeed?: string,
  ): Promise<string> {
    if (!this.cardId) throw new Error('Cannot sendCard before createCard');

    const content = JSON.stringify({
      type: 'card',
      data: { card_id: this.cardId },
    });

    const messageId = await sendInteractiveCardMessage(this.client, {
      chatId,
      replyToMsgId,
      replyInThread,
      content,
      uuid: uuidSeed
        ? feishuMessageUuid(`${uuidSeed}:${this.cardId}`)
        : undefined,
      operation: 'Streaming mode sendCard',
    });

    this._messageId = messageId;
    return messageId;
  }

  /**
   * Stream text content via cardElement.content() — platform renders typewriter effect.
   * MD5 dedup to avoid redundant pushes.
   * Auto-retries once on streaming timeout/closed errors.
   */
  async streamBody(text: string): Promise<void> {
    const elements = buildStreamingContentElements(text);
    await this.enqueue(async () => {
      const ids = elements.map((element) => String(element.element_id));
      const existing = [...this.richSlotHashes.keys()].filter(
        (id) =>
          id === ELEMENT_IDS.MAIN_CONTENT || /^main_content_\d+$/.test(id),
      );
      const missing = elements.filter(
        (element) => !this.richSlotHashes.has(String(element.element_id)),
      );
      const removed = existing.filter((id) => !ids.includes(id));
      const actions: object[] = [];
      if (missing.length)
        actions.push({
          action: 'add_elements',
          params: {
            type: 'insert_after',
            target_element_id: existing.at(-1) ?? ELEMENT_IDS.MAIN_CONTENT,
            elements: missing.map((element) => ({ ...element, content: '' })),
          },
        });
      if (removed.length)
        actions.push({
          action: 'delete_elements',
          params: { element_ids: removed },
        });
      if (!actions.length) return;
      await this.batchUpdate('card.batchUpdate:body-slots', actions);
      for (const element of missing)
        this.richSlotHashes.set(String(element.element_id), quickHash(''));
      for (const id of removed) this.richSlotHashes.delete(id);
    });
    for (const element of elements)
      await this.streamContent(
        String(element.content),
        String(element.element_id),
      );
  }

  async streamContent(
    text: string,
    elementId: string = ELEMENT_IDS.MAIN_CONTENT,
  ): Promise<void> {
    if (!this.cardId) return;

    // The controller budgets the complete page against measured CardKit limits.
    // Never truncate an accepted canonical page inside the transport.
    const content = text;

    return this.enqueue(async () => {
      const hash = quickHash(content);
      if (hash === this.richSlotHashes.get(elementId)) return;
      await this.pushElementContent(elementId, content, hash);
      this.richSlotHashes.set(elementId, hash);
    });
  }

  /**
   * Chain-internal cardElement.content with streaming-mode upkeep. CardKit
   * closes streaming_mode 10 minutes after it was enabled and then rejects
   * content pushes with HTTP 400 (200850 / 300309 / 200510; the Lark SDK
   * throws an AxiosError whose Feishu code sits in response.data.code). Renew
   * the mode shortly before that deadline, and if the provider closed it
   * anyway, re-enable and push once more with a newer sequence. The rejected
   * push was explicitly not accepted, so the retry cannot duplicate output.
   */
  private async pushElementContent(
    elementId: string,
    content: string,
    hash: string,
    operation = `cardElement.content:${elementId}`,
  ): Promise<void> {
    if (
      this.streamingEnabledAt !== null &&
      Date.now() - this.streamingEnabledAt >= STREAMING_MODE_RENEW_AFTER_MS
    ) {
      logger.info(
        { cardId: this.cardId },
        'Renewing CardKit streaming mode before its 10-minute expiry',
      );
      await this.enableStreamingModeRaw();
    }
    const push = async (label: string) => {
      const mutation = this.mutationIdentity(label, hash);
      const response = await this.mutations.request(() =>
        this.client.cardkit.v1.cardElement.content({
          path: { card_id: this.cardId!, element_id: elementId },
          data: { content, ...mutation },
        }),
      );
      assertCardKitAcknowledged(response, 'cardElement.content');
      this.acknowledgedSequence = mutation.sequence;
    };
    try {
      await push(operation);
    } catch (err) {
      if (!isStreamingModeClosed(err)) throw err;
      logger.info(
        { code: feishuErrorCode(err), cardId: this.cardId },
        'Streaming mode expired, re-enabling',
      );
      // Raw call (not the public wrapper) — we're already inside the chain;
      // enqueueing here would deadlock on ourselves. Re-enabling consumes a
      // newer sequence, so the replacement push uses a sequence after it.
      await this.enableStreamingModeRaw();
      await push(`${operation}:reenabled`);
    }
  }

  /**
   * Patch a single markdown element's text content (cardElement.content()).
   * Works for any markdown element in the card tree, including ones nested
   * inside collapsible_panel.
   */
  async updateMarkdownContent(
    elementId: string,
    content: string,
  ): Promise<void> {
    if (!this.cardId) return;
    return this.enqueue(async () => {
      const hash = quickHash(content);
      if (this.richSlotHashes.get(elementId) === hash) return;
      await this.pushElementContent(elementId, content, hash);
      this.richSlotHashes.set(elementId, hash);
    });
  }

  /**
   * Update a set of rich markdown slots on the shared per-card queue. Each
   * slot is acknowledged independently so one malformed optional panel cannot
   * suppress later critical status/footer updates.
   */
  async updateMarkdownContents(
    patches: ReadonlyArray<{ elementId: string; content: string }>,
    details?: object | null,
  ): Promise<{ updated: string[]; failed: string[] }> {
    if (!this.cardId) return { updated: [], failed: [] };
    return this.enqueue(async () => {
      const hadDetails = this.richSlotHashes.has(
        CARD_ELEMENT_IDS.PROGRESS_CONTENT,
      );
      const inserting =
        details !== undefined && details !== null && !hadDetails;
      const removing = details === null && hadDetails;
      const structural: Array<Record<string, unknown>> = inserting
        ? [
            {
              action: 'add_elements',
              params: {
                type: 'insert_before',
                target_element_id: CARD_ELEMENT_IDS.INTERRUPT_BTN,
                elements: [details],
              },
            },
          ]
        : removing
          ? [
              {
                action: 'delete_elements',
                params: { element_ids: [CARD_ELEMENT_IDS.DETAILS_PANEL] },
              },
            ]
          : [];
      const changed = patches
        .map((patch) => ({
          ...patch,
          content:
            details !== undefined && DETAIL_CONTENT_IDS.has(patch.elementId)
              ? formatRuntimeDetail(patch.elementId, patch.content)
              : patch.content,
        }))
        .filter(
          (patch) =>
            details === undefined ||
            !DETAIL_CONTENT_IDS.has(patch.elementId) ||
            (!inserting && !removing && hadDetails),
        )
        .map((patch) => ({ ...patch, hash: quickHash(patch.content) }))
        .filter(
          (patch) => this.richSlotHashes.get(patch.elementId) !== patch.hash,
        );
      if (changed.length === 0 && structural.length === 0)
        return { updated: [], failed: [] };

      // Normal path: one CardKit mutation for every auxiliary slot. This
      // prevents a single semantic event from becoming an 8-request QPS burst.
      const actions = JSON.stringify([
        ...structural,
        ...changed.map((patch) => ({
          action: 'partial_update_element',
          params: {
            element_id: patch.elementId,
            partial_element: { content: patch.content },
          },
        })),
      ]);
      const mutation = this.mutationIdentity(
        'card.batchUpdate:rich-slots',
        quickHash(actions),
      );
      const runBatch = async (): Promise<void> => {
        const response = await this.mutations.request(() =>
          this.client.cardkit.v1.card.batchUpdate({
            path: { card_id: this.cardId! },
            data: { actions, ...mutation },
          }),
        );
        assertCardKitAcknowledged(response, 'card.batchUpdate');
      };

      let batchFailure: unknown;
      try {
        await runBatch();
      } catch (firstError) {
        if (
          firstError instanceof CardKitRejectedError ||
          classifyFeishuCardError(firstError).kind !== 'transient'
        ) {
          // A non-zero response code or a received 4xx is a deterministic
          // provider rejection (11310/230099 content, 230020 limits …).
          // Sending the identical batch again only burns QPS.
          batchFailure = firstError;
        } else {
          try {
            // Same logical request, same sequence and UUID: safe when the first
            // call reached CardKit but its acknowledgement was lost.
            await runBatch();
          } catch (retryError) {
            // A rejected retry cannot prove the first request was rejected.
            // Only an ACK for the identical mutation resolves its uncertainty.
            batchFailure = definitiveCardNonAcceptance(firstError)
              ? retryError
              : firstError;
          }
        }
      }

      if (batchFailure !== undefined) {
        // A structural batch must not fall back to content requests against
        // slots that have not been created (or may have been removed).
        if (
          structural.length > 0 ||
          isNativeCardCapacityRejection(batchFailure) ||
          !canSwitchFeishuCardBackend(batchFailure)
        )
          throw batchFailure;
        logger.debug(
          {
            err: batchFailure,
            cardId: this.cardId,
            slots: changed.map((patch) => patch.elementId),
          },
          'CardKit rich-slot batch failed; isolating slots',
        );
        // Diagnostic fallback: update slots independently. One invalid
        // optional panel then cannot block status/footer visibility.
        const updated: string[] = [];
        const failed: string[] = [];
        for (const patch of changed) {
          try {
            await this.pushElementContent(
              patch.elementId,
              patch.content,
              patch.hash,
              `cardElement.content:${patch.elementId}:batch-fallback`,
            );
            this.richSlotHashes.set(patch.elementId, patch.hash);
            updated.push(patch.elementId);
          } catch (error) {
            if (!definitiveCardNonAcceptance(error)) throw error;
            failed.push(patch.elementId);
            logger.debug(
              {
                err: error,
                cardId: this.cardId,
                elementId: patch.elementId,
              },
              'CardKit rich slot update failed; continuing remaining slots',
            );
          }
        }
        return { updated, failed };
      }

      this.acknowledgedSequence = mutation.sequence;
      if (inserting) collectElementContentHashes(details, this.richSlotHashes);
      if (removing) {
        for (const id of DETAIL_CONTENT_IDS) this.richSlotHashes.delete(id);
      }
      for (const patch of changed) {
        this.richSlotHashes.set(patch.elementId, patch.hash);
      }
      return {
        updated: [
          ...changed.map((patch) => patch.elementId),
          ...(structural.length ? [CARD_ELEMENT_IDS.DETAILS_PANEL] : []),
        ],
        failed: [],
      };
    }, true);
  }

  /** Enable streaming mode via card.settings() — chain-internal raw call. */
  private async enableStreamingModeRaw(): Promise<void> {
    if (!this.cardId) return;
    const settings = JSON.stringify({
      config: {
        streaming_mode: true,
        streaming_config: STREAMING_CONFIG,
      },
    });
    const mutation = this.mutationIdentity(
      'card.settings:enable',
      quickHash(settings),
    );
    const response = await this.mutations.request(() =>
      this.client.cardkit.v1.card.settings({
        path: { card_id: this.cardId! },
        data: {
          settings,
          ...mutation,
        },
      }),
    );
    assertCardKitAcknowledged(response, 'card.settings enable');
    this.acknowledgedSequence = mutation.sequence;
    this.streamingEnabledAt = Date.now();
  }

  /**
   * Disable streaming mode via card.settings().
   */
  async disableStreamingMode(): Promise<void> {
    if (!this.cardId) return;
    return this.enqueue(async () => {
      const settings = JSON.stringify({
        config: { streaming_mode: false },
      });
      const mutation = this.mutationIdentity(
        'card.settings:disable',
        quickHash(settings),
      );
      const response = await this.mutations.request(() =>
        this.client.cardkit.v1.card.settings({
          path: { card_id: this.cardId! },
          data: {
            settings,
            ...mutation,
          },
        }),
      );
      assertCardKitAcknowledged(response, 'card.settings disable');
      this.acknowledgedSequence = mutation.sequence;
      this.streamingEnabledAt = null;
    });
  }

  /**
   * Full card update (used for final state after disabling streaming).
   */
  async updateCardFull(cardJson: object): Promise<void> {
    if (!this.cardId) return;
    return this.enqueue(async () => {
      const data = JSON.stringify(cardJson);
      const mutation = this.mutationIdentity('card.update', quickHash(data));
      const response = await this.mutations.request(() =>
        this.client.cardkit.v1.card.update({
          path: { card_id: this.cardId! },
          data: {
            card: { type: 'card_json', data },
            ...mutation,
          },
        }),
      );
      assertCardKitAcknowledged(response, 'card.update');
      this.acknowledgedSequence = mutation.sequence;
      // Keep the earliest known enable time: renewing early is harmless,
      // renewing late costs a rejected push.
      this.streamingEnabledAt = cardStreamingModeEnabled(cardJson)
        ? (this.streamingEnabledAt ?? Date.now())
        : null;
      this.richSlotHashes.clear();
      collectElementContentHashes(cardJson, this.richSlotHashes);
      this.trackAskBlock(cardJson);
    });
  }

  async drain(): Promise<void> {
    await this.chain;
  }
}

// ─── Multi-Card Manager ───────────────────────────────────────

class MultiCardManager {
  private cards: CardKitBackend[] = [];
  private readonly client: lark.Client;
  private readonly chatId: string;
  private readonly replyToMsgId?: string;
  private readonly replyInThread: boolean;
  private readonly onCardCreated?: (messageId: string) => void;
  private cardIndex = 0;
  private readonly MAX_ELEMENTS = 45; // safety margin (Feishu limit ~50)
  /**
   * Chars of the full accumulated text already frozen into previous cards.
   * commitContent() always receives the FULL text (the controller re-renders
   * the whole state on every flush); after a split, only the unfrozen tail
   * belongs to the current card. Without this offset every post-split flush
   * would re-exceed the size limit and split again — one duplicate card per
   * flush, i.e. a message flood.
   */
  private frozenPrefixChars = 0;
  /** Fence reopener when a freeze boundary fell inside a ``` code block. */
  private continuationPrefix = '';
  /**
   * Serializes commitContent calls. rollover() is a multi-await
   * read-modify-write of frozenPrefixChars; two overlapping flushes (a slow
   * one still in flight when the next fires) would double-freeze the same
   * slice — losing ~16KB of text, duplicating (续) cards, and stranding a
   * zombie「生成中」card. One in-flight chain makes the whole commit atomic.
   */
  private commitChain: Promise<unknown> = Promise.resolve();
  /** Stable seed for the Feishu uuid of every card message this manager sends. */
  private readonly uuidSeed?: string;
  private sentCards = 0;
  /**
   * The terminal rendering of the last card, once written. Later terminal
   * commits (the usage footer arriving after complete()) only re-render this
   * card with the new footer; re-running the tail split would rebuild the
   * last card from the first group and open duplicate continuation cards.
   */
  private terminalTail: {
    text: string;
    titlePrefix: string;
    overrideTitle?: string;
  } | null = null;

  constructor(
    client: lark.Client,
    chatId: string,
    replyToMsgId?: string,
    replyInThread = false,
    onCardCreated?: (messageId: string) => void,
    uuidSeed?: string,
    private readonly fixedTitle?: string,
  ) {
    this.client = client;
    this.chatId = chatId;
    this.replyToMsgId = replyToMsgId;
    this.replyInThread = replyInThread;
    this.onCardCreated = onCardCreated;
    this.uuidSeed = uuidSeed;
  }

  private sendNewCard(card: CardKitBackend): Promise<string> {
    const index = this.sentCards++;
    return card.sendCard(
      this.chatId,
      this.replyToMsgId,
      this.replyInThread,
      this.uuidSeed ? `${this.uuidSeed}:v1:${index}` : undefined,
    );
  }

  /** The unfrozen tail represented by this manager's current card. */
  getVisibleText(fullText: string): string {
    return this.activeView(fullText);
  }

  /** Source offset where the current card's text starts. */
  getVisibleRawStart(): number {
    return this.frozenPrefixChars;
  }

  /** The slice of the full text still owned by the current (last) card. */
  private activeView(fullText: string): string {
    return this.frozenPrefixChars > 0
      ? this.continuationPrefix + fullText.slice(this.frozenPrefixChars)
      : fullText;
  }

  /**
   * Create the first card and send it as a message.
   * Returns the initial messageId.
   */
  async initialize(initialText: string): Promise<string> {
    const card = new CardKitBackend(this.client);
    const cardJson = buildSchema2Card(
      initialText,
      'streaming',
      '',
      this.fixedTitle,
    );
    await card.createCard(cardJson);
    const messageId = await this.sendNewCard(card);
    this.cards.push(card);
    this.cardIndex = 0;
    return messageId;
  }

  /**
   * Commit content: update the current card, auto-splitting if needed.
   */
  async commitContent(
    text: string,
    state: 'streaming' | 'completed' | 'aborted',
    auxiliaryState?: AuxiliaryState,
    footerNote?: string,
    contentMode: 'normal' | 'neutral' = 'normal',
    ask?: AskCardInput,
  ): Promise<void> {
    // Serialize: rollover's frozenPrefixChars RMW must not interleave with
    // another flush or a terminal patchCard.
    const run = this.commitChain.then(() =>
      this.commitContentInner(
        text,
        state,
        auxiliaryState,
        footerNote,
        contentMode,
        ask,
      ),
    );
    this.commitChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Replace the current (last) card with a minimal terminal notice after its
   * body was explicitly rejected twice. Returns the body the card was meant
   * to show, which the host must deliver as static messages instead.
   */
  async renderMinimalTerminal(state: 'completed' | 'aborted'): Promise<void> {
    const run = this.commitChain.then(async () => {
      const currentCard = this.cards[this.cards.length - 1];
      if (currentCard)
        await currentCard.updateCard(buildMinimalTerminalCard(state));
      this.terminalTail = null;
    });
    this.commitChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The text the current (last) card is responsible for showing. */
  getTerminalText(fullText: string): string {
    return this.terminalTail?.text ?? this.activeView(fullText);
  }

  private async commitContentInner(
    text: string,
    state: 'streaming' | 'completed' | 'aborted',
    auxiliaryState?: AuxiliaryState,
    footerNote?: string,
    contentMode: 'normal' | 'neutral' = 'normal',
    ask?: AskCardInput,
  ): Promise<void> {
    const render = (value: string) =>
      contentMode === 'neutral' ? neutralizeRejectedCardMarkdown(value) : value;
    if (state !== 'streaming' && this.terminalTail) {
      // Terminal content is already on the cards: only the last card's
      // footer (usage, trace link) may still change.
      const currentCard = this.cards[this.cards.length - 1];
      if (!currentCard) return;
      await currentCard.updateCard(
        buildSchema2Card(
          render(this.terminalTail.text),
          state,
          this.terminalTail.titlePrefix,
          this.terminalTail.overrideTitle,
          undefined,
          footerNote,
          ask,
        ),
      );
      return;
    }
    // Roll over whenever the current card would exceed limits — for streaming
    // AND terminal states. A long reply's final append can push past the byte
    // budget and then immediately complete()/abort(); without terminal-state
    // rollover that produces one oversized card the Feishu API rejects (the
    // CJK >30KB zombie-card case). rollover() freezes prior cards and leaves
    // the unfrozen tail for the current card; the terminal render below then
    // applies `state` only to that bounded tail.
    if (this.needsRollover(text, auxiliaryState, footerNote, ask)) {
      await this.rollover(text);
    }

    const currentCard = this.cards[this.cards.length - 1];
    if (!currentCard) return;

    const titlePrefix = this.cardIndex > 0 ? '(续) ' : '';
    // Continuation cards keep the title extracted from the FULL text so all
    // cards of one reply share a consistent header.
    const overrideTitle =
      this.fixedTitle ??
      (this.cardIndex > 0 ? extractTitleAndBody(text).title : undefined);

    // After rollover the tail may STILL exceed one card (rollover caps at 8
    // freezes, and the final unfrozen slice can be a full budget). For terminal
    // states render the tail across as many cards as needed so nothing is
    // dropped and no single card overflows.
    const activeText = this.activeView(text);
    if (
      state !== 'streaming' &&
      (byteLen(activeText) > FREEZE_SLICE_BYTES ||
        countMarkdownTables(activeText) > CARDKIT_MARKDOWN_MAX_TABLES)
    ) {
      await this.renderTerminalTail(
        activeText,
        state,
        titlePrefix,
        overrideTitle,
        footerNote,
        render,
        ask,
      );
      return;
    }

    const cardJson = buildSchema2Card(
      render(activeText),
      state,
      titlePrefix,
      overrideTitle,
      auxiliaryState,
      footerNote,
      ask,
    );
    await currentCard.updateCard(cardJson);
    if (state !== 'streaming')
      this.terminalTail = { text: activeText, titlePrefix, overrideTitle };
  }

  /**
   * Render an over-budget terminal tail across multiple cards: the current card
   * + fresh continuation cards, each within FREEZE_SLICE_BYTES, only the last
   * carrying the real terminal `state` and the open questions.
   */
  private async renderTerminalTail(
    tail: string,
    state: 'completed' | 'aborted',
    firstTitlePrefix: string,
    overrideTitle: string | undefined,
    footerNote: string | undefined,
    render: (value: string) => string,
    ask: AskCardInput | undefined,
  ): Promise<void> {
    const chunks = splitCodeBlockSafe(tail, CARD_MD_LIMIT).flatMap((chunk) =>
      splitByTableLimit(chunk),
    );
    const groups: string[][] = [];
    let cur: string[] = [];
    let curBytes = 0;
    let curTables = 0;
    for (const chunk of chunks) {
      const cb = byteLen(chunk);
      const tables = countMarkdownTables(chunk);
      if (
        cur.length > 0 &&
        (curBytes + cb > FREEZE_SLICE_BYTES ||
          curTables + tables > CARDKIT_MARKDOWN_MAX_TABLES)
      ) {
        groups.push(cur);
        cur = [];
        curBytes = 0;
        curTables = 0;
      }
      cur.push(chunk);
      curBytes += cb;
      curTables += tables;
    }
    if (cur.length > 0) groups.push(cur);

    for (let i = 0; i < groups.length; i++) {
      const isLast = i === groups.length - 1;
      const groupText = groups[i].join('\n\n');
      const groupState = isLast ? state : ('frozen' as const);
      const prefix = i === 0 ? firstTitlePrefix : '(续) ';
      const titleOverride =
        i === 0
          ? overrideTitle
          : (this.fixedTitle ?? extractTitleAndBody(tail).title);
      const card = buildSchema2Card(
        render(groupText),
        groupState,
        prefix,
        titleOverride,
        undefined,
        isLast ? footerNote : undefined,
        isLast ? ask : undefined,
      );
      if (i === 0) {
        const currentCard = this.cards[this.cards.length - 1];
        if (!currentCard) return;
        await currentCard.updateCard(card);
      } else {
        const contCard = new CardKitBackend(this.client);
        await contCard.createCard(card);
        const newMsgId = await this.sendNewCard(contCard);
        this.cards.push(contCard);
        this.onCardCreated?.(newMsgId);
      }
      if (isLast)
        this.terminalTail = {
          text: groupText,
          titlePrefix: prefix,
          overrideTitle: titleOverride,
        };
    }
  }

  /** Whether the current card would exceed element-count or byte limits. */
  private needsRollover(
    fullText: string,
    auxiliaryState?: AuxiliaryState,
    footerNote?: string,
    ask?: AskCardInput,
  ): boolean {
    const activeText = this.activeView(fullText);
    const { contentElements } = buildCardContent(
      activeText,
      splitCodeBlockSafe,
    );
    const auxCount = auxiliaryState
      ? (() => {
          const { before, after } = buildAuxiliaryElements(auxiliaryState);
          return before.length + after.length;
        })()
      : 0;
    // button + note + optional footer + open questions
    const fixedCount =
      2 + (footerNote ? 1 : 0) + buildAskQuestionElements(ask).length;
    if (contentElements.length + auxCount + fixedCount > this.MAX_ELEMENTS) {
      return true;
    }
    // Markdown tables count toward Feishu's per-card/per-element table
    // limits; a v1 card holds at most four so no element can exceed them.
    if (countMarkdownTables(activeText) > CARDKIT_MARKDOWN_MAX_TABLES)
      return true;
    const cardJson = buildSchema2Card(
      activeText,
      'streaming',
      this.cardIndex > 0 ? '(续) ' : '',
      undefined,
      auxiliaryState,
      footerNote,
      ask,
    );
    return (
      Buffer.byteLength(JSON.stringify(cardJson), 'utf-8') > CARD_SIZE_LIMIT
    );
  }

  /**
   * Pick a freeze boundary near FREEZE_SLICE_BYTES (UTF-8) on a paragraph/line
   * break. Byte-based so CJK content (3 bytes/char) doesn't overshoot the card
   * size limit — a char-based budget would freeze ~3x too much per card.
   */
  private pickSliceEnd(active: string): number {
    if (byteLen(active) <= FREEZE_SLICE_BYTES)
      return this.tableLimitEnd(active);
    // Binary-search the char index whose UTF-8 prefix fits the byte budget.
    let lo = 0;
    let hi = active.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (byteLen(active.slice(0, mid)) <= FREEZE_SLICE_BYTES) lo = mid;
      else hi = mid - 1;
    }
    const budgetEnd = surrogateSafeIndex(active, lo); // largest fitting prefix
    // Prefer a paragraph/line break at or before budgetEnd for clean splits.
    let idx = active.lastIndexOf('\n\n', budgetEnd);
    if (idx < budgetEnd * 0.3) idx = active.lastIndexOf('\n', budgetEnd);
    if (idx < budgetEnd * 0.3) idx = budgetEnd;
    return Math.min(idx, this.tableLimitEnd(active));
  }

  /** Start of the first table a card may not hold (tables start on lines). */
  private tableLimitEnd(active: string): number {
    const tables = findMarkdownBlocks(active).filter(
      (block) => block.kind === 'table',
    );
    const cut = tables[CARDKIT_MARKDOWN_MAX_TABLES]?.start;
    return cut !== undefined && cut > 0 ? cut : active.length;
  }

  /** Whether the active (unfrozen) view still exceeds one card's budget. */
  private activeExceedsBudget(fullText: string): boolean {
    const active = this.activeView(fullText);
    return (
      byteLen(active) > FREEZE_SLICE_BYTES ||
      countMarkdownTables(active) > CARDKIT_MARKDOWN_MAX_TABLES
    );
  }

  /**
   * Freeze the current card's pending text and open a fresh card for the
   * remainder. Advances frozenPrefixChars so subsequent commits only render
   * the unfrozen tail — each split happens exactly once per ~18K chars of NEW
   * text, never repeatedly for the same content.
   */
  private async rollover(fullText: string): Promise<void> {
    const title = this.fixedTitle ?? extractTitleAndBody(fullText).title;
    // A degradation handover can dump a large backlog in one commit; freeze it
    // across multiple cards. Guard caps pathological loops.
    let guard = 0;
    do {
      const active = this.activeView(fullText);
      const sliceEnd = this.pickSliceEnd(active);
      let frozenText = active.slice(0, sliceEnd);

      // Freeze boundary inside a fenced code block → close the fence here and
      // reopen it (same opener, e.g. ```c++ / ~~~) on the next card.
      let reopener = '';
      const ranges = findCodeBlockRanges(frozenText);
      const last = ranges[ranges.length - 1];
      if (last && !last.closed) {
        frozenText += `\n${last.marker}`;
        reopener = `${last.opener}\n`;
      }

      // Open the fresh card FIRST. If createCard/sendCard throws, nothing has
      // been mutated yet — the next flush simply retries the rollover. The old
      // order (advance offsets → create card) lost the frozen slice when card
      // creation failed: the offset had moved, so subsequent flushes rendered
      // only the tail into the OLD card, overwriting the frozen content.
      const newCard = new CardKitBackend(this.client);
      const newCardJson = buildSchema2Card('...', 'streaming', '(续) ', title);
      await newCard.createCard(newCardJson);
      const newMessageId = await this.sendNewCard(newCard);

      // Freeze the old card (best-effort — on failure it keeps its last
      // streamed view; the content is still readable).
      // Card 0 keeps the strip-first-line-as-title behavior (#488); continuation
      // cards get the override title so their first line stays in the body.
      const frozenCard = buildSchema2Card(
        frozenText,
        'frozen',
        this.cardIndex > 0 ? '(续) ' : '',
        this.cardIndex > 0 || this.fixedTitle ? title : undefined,
      );
      const currentCard = this.cards[this.cards.length - 1];
      if (currentCard) {
        try {
          await currentCard.updateCard(frozenCard);
        } catch (err) {
          logger.debug(
            { err, chatId: this.chatId },
            'MultiCard freeze update failed (non-fatal, continuing rollover)',
          );
        }
      }

      // Commit: advance the frozen offset by the chars consumed from the full
      // text (sliceEnd is measured on `active`, which starts with the reopener
      // prefix from the previous split), then adopt the new card.
      this.frozenPrefixChars += Math.max(
        0,
        sliceEnd - this.continuationPrefix.length,
      );
      this.continuationPrefix = reopener;
      this.cardIndex++;
      this.cards.push(newCard);
      // Register the new card's messageId for interrupt button routing
      this.onCardCreated?.(newMessageId);
    } while (this.activeExceedsBudget(fullText) && ++guard < 8);
  }

  getAllMessageIds(): string[] {
    return this.cards
      .map((c) => c.messageId)
      .filter((id): id is string => id !== null);
  }

  getLatestMessageId(): string | null {
    for (let i = this.cards.length - 1; i >= 0; i--) {
      if (this.cards[i].messageId) return this.cards[i].messageId;
    }
    return null;
  }

  getLatestCardId(): string | null {
    return this.cards[this.cards.length - 1]?.getCardId() ?? null;
  }

  getLatestVersion(): number {
    return this.cards[this.cards.length - 1]?.getSequence() ?? 0;
  }
}

// ─── Streaming Card Controller ────────────────────────────────

export class StreamingCardController {
  private state: StreamingState = 'idle';
  private messageId: string | null = null;
  private accumulatedText = '';
  private flushCtrl: FlushController;
  private patchFailCount = 0;
  private maxPatchFailures = 2;
  private readonly client: lark.Client;
  private readonly chatId: string;
  private readonly replyToMsgId?: string;
  private readonly replyInThread: boolean;
  private readonly onFallback?: () => void;
  private readonly onCardCreated?: (messageId: string) => void;
  private readonly lifecycle?: StreamingCardLifecycle;
  private readonly title?: string;
  private readonly escalation?: EscalationButtonInput;

  // CardKit mode
  private useCardKit = false;
  private multiCard: MultiCardManager | null = null;

  // Streaming mode (Level 0)
  private streamingBackend: StreamingModeBackend | null = null;
  private backendTransition: Promise<void> | null = null;
  private nativeCards: Array<{
    backend: StreamingModeBackend;
    text: string;
    streaming: boolean;
    rawStart: number;
    rawEnd: number;
  }> = [];
  private nativeCanonicalText = '';
  private nativeCapacityScale: number;
  private nativePageChain: Promise<unknown> = Promise.resolve();
  private nativeFullUpdates = false;
  /** Hidden provider rendering limits may require omitting optional details. */
  private nativeSuppressDetails = false;
  private textFlushCtrl: FlushController | null = null;
  private auxFlushCtrl: FlushController | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** Usage that arrived before finalize settled, parked for redelivery. */
  private pendingUsage: FeishuUsageNoteInput | null = null;
  /** True once complete() has finished writing the terminal card(s). */
  private finalizeSettled = false;
  /** Serializes legacy im.v1.message.patch calls — that API has no sequence
   * number, so an in-flight「生成中」patch landing AFTER the terminal patch
   * would permanently revert the card to streaming state. */
  private legacyPatchChain: Promise<unknown> = Promise.resolve();
  /** In-flight createInitialCard() — complete() awaits it so a creation that
   * fails AFTER complete() returned doesn't end as "no card AND no static
   * fallback" (silent reply loss). */
  private creationPromise: Promise<void> | null = null;
  /** Sticky physical-delivery evidence. Once a visible card mutation becomes
   * uncertain, neither complete(), abort(), nor a backend switch may create a
   * second presentation for the same logical reply. */
  private terminalDeliveryError: unknown;

  // Streaming state
  private thinking = false;
  private thinkingText = '';
  private toolCalls = new Map<string, ToolCallState>();
  private toolTotals = new Map<string, number>();
  private countedToolIds = new Set<string>();
  private tasks = new Map<string, TaskRunState>();
  /**
   * The last AskUserQuestion call's questions. They stay open after the tool
   * ends: the runner has no answer channel, so the user answers with the next
   * message, usually after this turn ends. The completed card keeps them.
   */
  private askQuestions: AskQuestionView[] = [];
  /** Lowered when Feishu refuses the live block: buttons, then text, then none. */
  private askRendering: 'buttons' | 'text' | 'off' = 'buttons';
  private startTime = 0;
  private backendMode: 'streaming' | 'v1' | 'legacy' = 'v1';

  // Auxiliary display state
  private systemStatus: string | null = null;
  /** 挂起完成状态：本 turn 回复已送达但后台任务/截断续写未结束，卡片保持
   * 打开等待追加。pendingTasks=null 表示截断自动续写中。任何新 turn 活动
   * （append/appendThinking/startTool）自动清除。 */
  private heldOpen: { pendingTasks: number | null } | null = null;
  private activeHook: { hookName: string; hookEvent: string } | null = null;
  private todos: Array<{ id: string; content: string; status: string }> | null =
    null;
  private recentEvents: Array<{ text: string }> = [];
  private traceUrl: string | null = null;
  private stateVersion = 0;
  /** Seed of every Feishu message uuid sent for this logical card. */
  private readonly idempotencyKey: string;
  /**
   * Live text pushes stopped after an explicit content rejection (or after
   * full-update degradation kept failing). Finalization still runs and owns
   * the neutral/minimal terminal fallback.
   */
  private liveUpdatesSuspended = false;
  /** Consecutive live text flushes deferred by rate limits/streaming expiry. */
  private deferredTextFlushes = 0;
  /** Consecutive live failures with streaming mode closed after a re-enable. */
  private streamingClosedFailures = 0;
  /** Raw spans whose final card body Feishu refused (shown nowhere). */
  private rejectedFinalSpans: Array<{
    text: string;
    cause: unknown;
    terminalized: boolean;
  }> = [];
  /** Throttle for full-text lifecycle snapshots during streaming. */
  private lastSnapshotPersistAt = 0;
  private lastSnapshotIdentity = '';

  constructor(opts: StreamingCardOptions) {
    this.client = opts.client;
    this.chatId = opts.chatId;
    this.replyToMsgId = opts.replyToMsgId;
    this.replyInThread = opts.replyInThread === true;
    this.onFallback = opts.onFallback;
    this.onCardCreated = opts.onCardCreated;
    this.lifecycle = opts.lifecycle;
    this.title = opts.title?.trim() || undefined;
    this.escalation = opts.escalation;
    this.idempotencyKey =
      opts.idempotencyKey?.trim() ||
      opts.lifecycle?.idempotencyKey?.trim() ||
      randomUUID();
    this.nativeCapacityScale = learnedNativeCapacityScale(opts.client);
    this.flushCtrl = new FlushController();
  }

  private lifecycleIdentity(): {
    messageId: string | null;
    cardId: string | null;
    version: number;
  } {
    if (this.streamingBackend) {
      return {
        messageId: this.streamingBackend.messageId,
        cardId: this.streamingBackend.getCardId(),
        version: this.streamingBackend.getSequence(),
      };
    }
    if (this.multiCard) {
      return {
        messageId: this.multiCard.getLatestMessageId(),
        cardId: this.multiCard.getLatestCardId(),
        version: this.multiCard.getLatestVersion(),
      };
    }
    return { messageId: this.messageId, cardId: null, version: 0 };
  }

  private emitLifecycle(
    status: StreamingCardLifecycleEvent['status'],
    error?: unknown,
  ): void {
    if (!this.lifecycle) return;
    const identity = this.lifecycleIdentity();
    // Streaming flushes run every 600ms and heartbeats every 5s. Persisting
    // the full reply (plus visible page and thinking) on each of them wrote
    // tens of MB of WAL for one long answer. Provider identity and version
    // are always persisted; the text snapshot at most every few seconds, on
    // a page/identity change, and on every other status.
    const identityKey = `${identity.cardId ?? ''}:${identity.messageId ?? ''}`;
    const now = Date.now();
    const persistSnapshot =
      status !== 'streaming' ||
      identityKey !== this.lastSnapshotIdentity ||
      now - this.lastSnapshotPersistAt >= LIFECYCLE_SNAPSHOT_INTERVAL_MS;
    let snapshot: StreamingCardLifecycleSnapshot | undefined;
    if (persistSnapshot) {
      const nativePage =
        this.backendMode === 'streaming' && this.nativeCards.length > 0
          ? this.nativeCards.find(
              (page) => page.backend === this.streamingBackend,
            )
          : undefined;
      const visibleText = nativePage
        ? nativePage.text
        : this.backendMode === 'v1' && this.multiCard
          ? this.multiCard.getVisibleText(this.accumulatedText)
          : undefined;
      const visibleRawStart = nativePage
        ? nativePage.rawStart
        : this.backendMode === 'v1' && this.multiCard
          ? this.multiCard.getVisibleRawStart()
          : undefined;
      snapshot = {
        text: this.accumulatedText,
        ...(typeof visibleText === 'string' &&
        visibleText !== this.accumulatedText
          ? { visibleText }
          : {}),
        ...(visibleRawStart !== undefined && visibleRawStart > 0
          ? { visibleRawStart }
          : {}),
        thinking: this.thinkingText,
        state: this.state,
        backendMode: this.backendMode,
      };
    }
    try {
      this.lifecycle.onEvent({
        status,
        ...identity,
        ...(snapshot ? { snapshot } : {}),
        ...(error !== undefined
          ? { error: error instanceof Error ? error.message : String(error) }
          : {}),
      });
      if (snapshot) {
        this.lastSnapshotPersistAt = now;
        this.lastSnapshotIdentity = identityKey;
      }
    } catch (lifecycleError) {
      logger.error(
        { err: lifecycleError, chatId: this.chatId, status },
        'Streaming card lifecycle hook failed; stopping provider mutation',
      );
      throw lifecycleError;
    }
  }

  private beginCreation(): void {
    this.state = 'creating';
    this.emitLifecycle('creating');
    this.creationPromise = this.createInitialCard();
    this.creationPromise.catch((err) => {
      this.terminalDeliveryError ??= err;
      logger.warn(
        { err, chatId: this.chatId },
        'Streaming card: initial create failed',
      );
      this.state = 'error';
      this.emitLifecycle('failed', err);
      this.onFallback?.();
    });
  }

  get currentState(): StreamingState {
    return this.state;
  }

  get currentMessageId(): string | null {
    if (this.streamingBackend) return this.streamingBackend.messageId;
    if (this.multiCard) return this.multiCard.getLatestMessageId();
    return this.messageId;
  }

  isActive(): boolean {
    return (
      this.state === 'streaming' ||
      this.state === 'creating' ||
      (this.state === 'error' && this.terminalDeliveryError !== undefined)
    );
  }

  /**
   * Get all messageIds across all cards (for multi-card cleanup).
   */
  getAllMessageIds(): string[] {
    if (this.backendMode === 'streaming' && this.nativeCards.length)
      return this.nativeCards
        .map((page) => page.backend.messageId!)
        .filter(Boolean);
    if (this.streamingBackend?.messageId)
      return [this.streamingBackend.messageId];
    if (this.multiCard) return this.multiCard.getAllMessageIds();
    return this.messageId ? [this.messageId] : [];
  }

  getAcknowledgedProviderOutputCount(): number {
    return this.getAllMessageIds().length;
  }

  /**
   * Signal that the agent is in thinking state (before text arrives).
   */
  setThinking(): void {
    this.thinking = true;
    if (this.state === 'idle') {
      // Create card immediately with thinking placeholder.
      this.beginCreation();
    }
  }

  /**
   * Signal that a tool has started executing.
   */
  startTool(toolId: string, toolName: string): void {
    this.heldOpen = null; // 新 turn 活动，退出挂起态
    if (toolName === 'AskUserQuestion') {
      // The model has yielded control to the user. Preserve thinkingText for
      // the terminal audit panel, but do not leave the live state marked as
      // thinking while the card is explicitly waiting for input.
      this.thinking = false;
      this.emitLifecycle('waiting_user');
    }
    if (
      !this.countedToolIds.has(toolId) &&
      toolName !== 'Task' &&
      !toolName.startsWith('Task:')
    ) {
      this.countedToolIds.add(toolId);
      this.toolTotals.set(toolName, (this.toolTotals.get(toolName) ?? 0) + 1);
    }
    this.toolCalls.set(toolId, {
      name: toolName,
      status: 'running',
      startTime: Date.now(),
    });
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Attach extra metadata to an already-started tool call. Called separately
   * from startTool() so the cross-IM StreamingSession union doesn't need to
   * widen its common signature. A no-op if the toolId is unknown.
   */
  setToolMeta(toolId: string, meta: ToolCallMeta): void {
    const tc = this.toolCalls.get(toolId);
    if (!tc) return;
    if (meta.skillName !== undefined) tc.skillName = meta.skillName;
    if (meta.isNested !== undefined) tc.isNested = meta.isNested;
    if (meta.toolInput !== undefined) {
      tc.toolInput = meta.toolInput;
      const questions =
        tc.name === 'AskUserQuestion'
          ? collectAskQuestions(meta.toolInput)
          : [];
      if (questions.length) this.askQuestions = questions;
    }
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Signal that a tool has finished executing.
   */
  endTool(toolId: string, isError: boolean): void {
    const tc = this.toolCalls.get(toolId);
    if (tc) {
      const wasWaiting =
        tc.name === 'AskUserQuestion' && tc.status === 'running';
      tc.status = isError ? 'error' : 'complete';
      tc.endTime ??= Date.now();
      if (wasWaiting) this.emitLifecycle('running');
      this.stateVersion++;
      this.purgeOldTools();
      if (this.state === 'streaming') {
        this.backendMode === 'streaming'
          ? this.scheduleAuxFlush()
          : this.schedulePatch();
      }
    }
  }

  /**
   * Purge completed/error tools older than MAX_COMPLETED_TOOL_AGE to prevent unbounded growth.
   */
  private purgeOldTools(): void {
    const cutoff = Date.now() - MAX_COMPLETED_TOOL_AGE;
    for (const [id, tc] of this.toolCalls) {
      if (tc.status !== 'running' && (tc.endTime ?? tc.startTime) < cutoff) {
        this.toolCalls.delete(id);
      }
    }
  }

  /**
   * Append thinking text (accumulated, tail-truncated at MAX_THINKING_CHARS).
   */
  appendThinking(text: string): void {
    this.heldOpen = null; // 新 turn 活动，退出挂起态
    this.thinkingText += text;
    if (this.thinkingText.length > MAX_THINKING_CHARS) {
      this.thinkingText =
        '...' + this.thinkingText.slice(-(MAX_THINKING_CHARS - 3));
    }
    this.thinking = true;
    this.stateVersion++;
    if (this.state === 'idle') {
      this.beginCreation();
    } else if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Set or clear system status text (e.g. "上下文压缩中").
   */
  setSystemStatus(status: string | null): void {
    this.systemStatus = status;
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * 标记卡片进入「挂起完成」态：本 turn 回复已送达，但后台任务（异步 Agent /
   * backgrounded Bash）或截断自动续写仍在进行，卡片不定稿、状态横幅切到
   * 「后台任务运行中 ⏳」。pendingTasks 为后台任务数，null 表示截断续写中。
   * 下一 turn 的任何活动（append/appendThinking/startTool）自动清除该态，
   * 恢复正常的 phase 推导。
   */
  setHeldOpen(pendingTasks: number | null): void {
    this.heldOpen = { pendingTasks };
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Set or clear active hook state.
   */
  setHook(hook: { hookName: string; hookEvent: string } | null): void {
    this.activeHook = hook;
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Set the todo list for progress panel display.
   */
  setTodos(
    todos: Array<{ id: string; content: string; status: string }>,
  ): void {
    this.todos = todos;
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  updateTask(
    taskId: string,
    patch: Partial<Omit<TaskRunState, 'id' | 'updatedAt'>>,
  ): void {
    const existing = this.tasks.get(taskId);
    const next: TaskRunState = {
      id: taskId,
      title: patch.title || existing?.title || 'Task',
      status: patch.status || existing?.status || 'running',
      subagentType: patch.subagentType ?? existing?.subagentType,
      lastToolName: patch.lastToolName ?? existing?.lastToolName,
      summary: patch.summary ?? existing?.summary,
      updatedAt: Date.now(),
    };
    this.tasks.set(taskId, next);
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Push a recent event to the call trace log (FIFO, max MAX_RECENT_EVENTS).
   * Does NOT trigger schedulePatch — piggybacks on other events.
   */
  pushRecentEvent(text: string): void {
    this.recentEvents.push({ text });
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents = this.recentEvents.slice(-MAX_RECENT_EVENTS);
    }
  }

  /**
   * Update a tool's input summary (displayed as parameter hint).
   */
  updateToolSummary(toolId: string, summary: string): void {
    const tc = this.toolCalls.get(toolId);
    if (tc) {
      tc.toolInputSummary = summary;
      this.stateVersion++;
      if (this.state === 'streaming') {
        this.backendMode === 'streaming'
          ? this.scheduleAuxFlush()
          : this.schedulePatch();
      }
    }
  }

  /**
   * Get tool info by ID (for building call trace text).
   */
  getToolInfo(toolId: string): { name: string } | undefined {
    const tc = this.toolCalls.get(toolId);
    return tc ? { name: tc.name } : undefined;
  }

  /**
   * Append text to the streaming card.
   * Creates the card on first call, then patches on subsequent calls.
   */
  append(text: string): void {
    if (this.terminalDeliveryError !== undefined) return;
    this.heldOpen = null; // 新 turn 文本到达，退出挂起态
    this.accumulatedText = text;
    this.thinking = false; // Text arrived, no longer just thinking

    if (this.state === 'idle') {
      this.beginCreation();
      return;
    }

    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleTextFlush()
        : this.schedulePatch();
    }
    // If 'creating', the text will be picked up after creation completes
  }

  /**
   * Complete the streaming card with final text.
   */
  async complete(finalText: string): Promise<void> {
    await this.backendTransition;
    if (
      this.terminalDeliveryError !== undefined &&
      (this.state === 'error' ||
        this.state === 'aborted' ||
        this.terminalDeliveryError instanceof FeishuCardContentRejectedError)
    ) {
      throw this.terminalDeliveryError;
    }
    if (this.state !== 'streaming' && this.state !== 'creating') return;

    // Card creation still in flight — wait for it to settle first. Returning
    // "success" while the creation later fails would leave NO card and NO
    // static fallback (the caller marks the IM delivery as handled), silently
    // losing the reply.
    if (this.state === 'creating' && this.creationPromise) {
      await this.creationPromise.catch(() => {});
      if ((this.state as StreamingState) === 'error') {
        throw (
          this.terminalDeliveryError ??
          new Error('streaming card creation failed during complete()')
        );
      }
    }
    if (this.state !== 'streaming' && this.state !== 'creating') return;

    this.accumulatedText = finalText;
    this.emitLifecycle('finalizing');
    this.state = 'completed';
    this.flushCtrl.dispose();
    this.textFlushCtrl?.dispose();
    this.auxFlushCtrl?.dispose();
    this.stopHeartbeat();

    try {
      if (this.backendMode === 'streaming' && this.streamingBackend) {
        await this.finalizeStreamingCard('completed');
      } else if (this.messageId || this.multiCard) {
        await this.finalizePatchedCard('completed', this.traceFooterLink());
      }
      this.emitLifecycle('completed');
    } catch (err) {
      if (err instanceof FeishuCardContentRejectedError) {
        // Not uncertain: the body is not on the card and the host must
        // deliver `undeliveredText` statically. No later mutation may touch
        // the card. If even the notice failed, keep the durable record
        // non-terminal so crash recovery closes the card after a restart.
        this.terminalDeliveryError ??= err;
        if (err.cardTerminalized) this.emitLifecycle('failed', err);
        throw err;
      }
      const deliveryError =
        this.messageId || this.streamingBackend?.messageId || this.multiCard
          ? visibleFeishuCardProgressError(err)
          : err;
      this.terminalDeliveryError ??= deliveryError;
      // A provider-visible card already exists. Keep abort() from issuing a
      // second terminal mutation after an unknown final ACK.
      this.state = 'error';
      this.emitLifecycle('failed', deliveryError);
      throw deliveryError;
    }

    this.finalizeSettled = true;
    if (this.pendingUsage) {
      const parked = this.pendingUsage;
      this.pendingUsage = null;
      await this.patchUsageNote(parked);
    }
  }

  /**
   * Patch a completed card to append a usage note at the bottom.
   * Called AFTER complete() because agent-runner emits usage after the final result.
   */
  async patchUsageNote(usage: FeishuUsageNoteInput): Promise<void> {
    if (this.state === 'aborted' || this.state === 'error') {
      this.pendingUsage = null;
      return;
    }
    if (this.state !== 'completed' || !this.finalizeSettled) {
      this.pendingUsage = usage;
      return;
    }

    try {
      if (this.backendMode === 'streaming' && this.streamingBackend) {
        const note = this.mergeFooterNote(formatFeishuUsageNote(usage));
        if (!note) return;
        // The terminal skeleton reserves this footer. Updating only its
        // content keeps the answer, scroll position and expanded details intact.
        await this.streamingBackend.updateMarkdownContents([
          {
            elementId: CARD_ELEMENT_IDS.FOOTER_NOTE,
            content: `<font color='grey'>${note}</font>`,
          },
        ]);
      } else if (this.messageId || this.multiCard) {
        const note = this.mergeFooterNote(formatFeishuUsageNote(usage));
        if (!note) return;
        await this.patchCard('completed', note);
      }
    } catch (err) {
      logger.warn(
        { err, chatId: this.chatId },
        'Streaming card: patchUsageNote failed (non-fatal)',
      );
    }
  }

  /**
   * Abort the streaming card (e.g., user interrupted).
   */
  async abort(reason?: string): Promise<void> {
    await this.backendTransition;
    if (this.terminalDeliveryError instanceof FeishuCardContentRejectedError) {
      // Already terminalized with the minimal notice; nothing left to close.
      this.pendingUsage = null;
      throw this.terminalDeliveryError;
    }
    if (this.terminalDeliveryError !== undefined) {
      this.state = 'aborted';
      this.pendingUsage = null;
      this.flushCtrl.dispose();
      this.textFlushCtrl?.dispose();
      this.auxFlushCtrl?.dispose();
      this.stopHeartbeat();
      this.emitLifecycle('failed', this.terminalDeliveryError);
      throw this.terminalDeliveryError;
    }
    if (this.state === 'completed' || this.state === 'aborted') return;

    const wasActive = this.isActive();
    const creationInFlight =
      this.state === 'creating' ? this.creationPromise : null;
    this.state = 'aborted';
    this.pendingUsage = null;
    this.flushCtrl.dispose();
    this.textFlushCtrl?.dispose();
    this.auxFlushCtrl?.dispose();
    this.stopHeartbeat();

    if (reason) {
      this.accumulatedText += `\n\n---\n*${reason}*`;
    }

    this.emitLifecycle('finalizing');
    let finalizationError: unknown;

    // If provider creation was in-flight, finishCardCreation observes the
    // aborted state and leaves finalization to this method. Awaiting it closes
    // the crash window where persistence said "aborted" while Feishu still
    // showed a newly-created "生成中" card.
    if (creationInFlight) {
      try {
        await creationInFlight;
      } catch (error) {
        finalizationError = error;
      }
    }

    if (
      finalizationError === undefined &&
      this.backendMode === 'streaming' &&
      this.streamingBackend &&
      wasActive
    ) {
      try {
        await this.finalizeStreamingCard('aborted');
      } catch (err) {
        finalizationError = err;
        logger.debug(
          { err, chatId: this.chatId },
          'Streaming card: abort finalize failed',
        );
      }
    } else if (
      finalizationError === undefined &&
      (this.messageId || this.multiCard) &&
      wasActive
    ) {
      try {
        await this.finalizePatchedCard('aborted');
      } catch (err) {
        finalizationError = err;
        logger.debug(
          { err, chatId: this.chatId },
          'Streaming card: abort patch failed',
        );
      }
    }
    if (finalizationError !== undefined) {
      const deliveryError =
        finalizationError instanceof FeishuCardContentRejectedError ||
        !(this.messageId || this.streamingBackend?.messageId || this.multiCard)
          ? finalizationError
          : visibleFeishuCardProgressError(finalizationError);
      this.terminalDeliveryError ??= deliveryError;
      if (
        !(deliveryError instanceof FeishuCardContentRejectedError) ||
        deliveryError.cardTerminalized
      )
        this.emitLifecycle('failed', this.terminalDeliveryError);
      throw this.terminalDeliveryError;
    }
    this.emitLifecycle('aborted');
  }

  dispose(): void {
    this.flushCtrl.dispose();
    this.textFlushCtrl?.dispose();
    this.auxFlushCtrl?.dispose();
    this.stopHeartbeat();
  }

  // ─── Internal Methods ──────────────────────────────────

  private async createInitialCard(): Promise<void> {
    // Keep the independent fallback transports on their existing small budget.
    const initialText = splitCardPages(
      this.accumulatedText || STREAMING_PLACEHOLDER,
      { maxBytes: 12000 },
    )[0].text;

    // ── Level 0: Try streaming mode (cardElement.content typewriter) ──
    try {
      const backend = new StreamingModeBackend(this.client);
      let page: CardPage;
      for (;;) {
        page = this.planNativePages(
          this.accumulatedText || STREAMING_PLACEHOLDER,
        )[0];
        try {
          await backend.createCard(
            buildStreamingModeCard(page.text, this.title),
          );
          break;
        } catch (error) {
          if (!this.reduceNativeCapacity(error)) throw error;
        }
      }
      const messageId = await backend.sendCard(
        this.chatId,
        this.replyToMsgId,
        this.replyInThread,
        this.nativePageUuidSeed(0),
      );

      this.streamingBackend = backend;
      this.nativeCards = [
        {
          backend,
          text: page.text,
          streaming: true,
          rawStart: 0,
          rawEnd: this.accumulatedText ? page.rawEnd : 0,
        },
      ];
      this.nativeCanonicalText = this.accumulatedText;
      this.messageId = messageId;
      this.backendMode = 'streaming';
      this.useCardKit = true;
      this.startTime = Date.now();
      // Streaming mode: 600ms text flush, 1500ms aux flush.
      // Keep ordinary traffic below the per-card 10 QPS ceiling; text (1.7/s) + aux
      // (banner/footer/panels, ≤2-3 calls per flush after hash dedup) must
      // stay under that together, or pushes start failing and the controller
      // wrongly degrades. The native typewriter effect keeps 600ms smooth.
      this.textFlushCtrl = new FlushController(600, 30);
      this.auxFlushCtrl = new FlushController(1500, 0);
      this.maxPatchFailures = 3;

      logger.info(
        { chatId: this.chatId, messageId, mode: 'streaming' },
        'Streaming card created via streaming mode',
      );

      this.finishCardCreation();
      return;
    } catch (streamingErr) {
      // Rate limits and unreachable targets hit every backend alike; only a
      // format/capability rejection may fall through to another backend.
      if (!canSwitchFeishuCardBackend(streamingErr)) throw streamingErr;
      logger.info(
        { err: streamingErr, chatId: this.chatId },
        'Streaming mode was rejected before visibility, falling back to CardKit v1',
      );
      this.streamingBackend = null;
    }

    // ── Level 1: Try CardKit v1 full-update (card.update with full JSON) ──
    try {
      this.multiCard = new MultiCardManager(
        this.client,
        this.chatId,
        this.replyToMsgId,
        this.replyInThread,
        this.onCardCreated,
        this.idempotencyKey,
        this.title,
      );
      const messageId = await this.multiCard.initialize(initialText);

      this.messageId = messageId;
      this.backendMode = 'v1';
      this.useCardKit = true;
      this.startTime = Date.now();
      // CardKit v1 mode: 1000ms interval, bump failure tolerance
      this.flushCtrl.dispose();
      this.flushCtrl = new FlushController(1000, 50);
      this.maxPatchFailures = 3;

      logger.info(
        { chatId: this.chatId, messageId, mode: 'cardkit-v1' },
        'Streaming card created via CardKit v1',
      );
    } catch (v1Err) {
      if (!canSwitchFeishuCardBackend(v1Err)) throw v1Err;
      // ── Level 2: Legacy message.create + message.patch ──
      logger.info(
        { err: v1Err, chatId: this.chatId },
        'CardKit full-update was rejected before visibility, falling back to message.patch',
      );
      this.multiCard = null;
      this.useCardKit = false;
      this.backendMode = 'legacy';
      this.startTime = Date.now();

      await this.createLegacyCard(initialText);
      return;
    }

    // Handle state changes during await (same logic for both paths)
    this.finishCardCreation();
  }

  private async createLegacyCard(initialText: string): Promise<void> {
    const card = buildStreamingCard(
      initialText,
      'streaming',
      undefined,
      undefined,
      this.title,
    );
    const content = JSON.stringify(card);

    try {
      this.messageId = await sendInteractiveCardMessage(this.client, {
        chatId: this.chatId,
        replyToMsgId: this.replyToMsgId,
        replyInThread: this.replyInThread,
        content,
        uuid: feishuMessageUuid(
          `${this.idempotencyKey}:legacy:${quickHash(content)}`,
        ),
        operation: 'Legacy streaming card create',
      });

      logger.info(
        { chatId: this.chatId, messageId: this.messageId, mode: 'legacy' },
        'Streaming card created via legacy path',
      );

      this.finishCardCreation();
    } catch (err) {
      this.state = 'error';
      throw feishuVisibleCardMutationError('Legacy streaming card create', err);
    }
  }

  private finishCardCreation(): void {
    // Check if state changed while we were awaiting the API call.
    if (this.state !== 'creating') {
      const finalState = this.state as 'completed' | 'aborted';
      logger.debug(
        { chatId: this.chatId, messageId: this.messageId, finalState },
        'Streaming card created but state already changed, patching to final',
      );
      // abort() owns and awaits the provider finalization after this creation
      // promise resolves. Starting an untracked patch here would let durable
      // state reach terminal before the provider update is acknowledged.
      return;
    }

    this.state = 'streaming';
    if (this.backendMode === 'streaming') this.startHeartbeat();
    this.emitLifecycle('streaming');
    if (this.messageId) {
      this.onCardCreated?.(this.messageId);
    }

    if (this.backendMode === 'streaming') {
      // Replace the skeleton's neutral preparation state with the current
      // deterministic phase even when the model has emitted no text delta.
      this.scheduleAuxFlush();
    }

    // If text accumulated while creating, schedule a flush/patch
    if (this.accumulatedText.length > 3) {
      this.backendMode === 'streaming'
        ? this.scheduleTextFlush()
        : this.schedulePatch();
    }
  }

  private fenceVisibleCardMutation(error: unknown): Error {
    const deliveryError = visibleFeishuCardProgressError(error);
    this.terminalDeliveryError ??= deliveryError;
    if (this.state === 'streaming' || this.state === 'creating') {
      this.state = 'error';
      this.flushCtrl.dispose();
      this.textFlushCtrl?.dispose();
      this.auxFlushCtrl?.dispose();
      this.stopHeartbeat();
      this.emitLifecycle('failed', this.terminalDeliveryError);
      this.onFallback?.();
    }
    return this.terminalDeliveryError as Error;
  }

  private schedulePatch(): void {
    // Terminal guard: a late/in-flight flush failure after complete()/abort()
    // must never re-render the finalized card back to「生成中」(the patchCard
    // callback below hardcodes 'streaming').
    if (this.state === 'completed' || this.state === 'aborted') return;
    if (this.liveUpdatesSuspended) return;
    if (this.patchFailCount >= this.maxPatchFailures) {
      logger.info(
        { chatId: this.chatId, useCardKit: this.useCardKit },
        'Streaming card: too many patch failures, fencing visible delivery',
      );
      this.fenceVisibleCardMutation(
        new Error('too many streaming card patch failures'),
      );
      return;
    }

    // Use effectiveLength so FlushController detects non-text state changes
    // (thinking, tool status, system status, etc.)
    const effectiveLength =
      this.accumulatedText.length + this.stateVersion * 1000;
    this.flushCtrl.schedule(effectiveLength, async () => {
      // Execution-time terminal guard: the callback runs after a delay, during
      // which complete()/abort() may have finalized the card. Without this the
      // v1 path (unlike scheduleTextFlush/scheduleAuxFlush) could repaint a
      // finalized card back to「生成中」.
      if (this.state !== 'streaming' && this.state !== 'creating') return;
      await this.patchCard('streaming');
    });
  }

  private getAuxiliaryState(): AuxiliaryState {
    return {
      thinkingText: this.thinkingText,
      isThinking: this.thinking,
      toolCalls: this.toolCalls,
      systemStatus: this.systemStatus,
      activeHook: this.activeHook,
      todos: this.todos,
      recentEvents: this.recentEvents,
      tasks: this.tasks,
    };
  }

  /**
   * The canonical reducer is allowed to retract provisional narration back to
   * an empty string when the same assistant message turns into a tool call.
   * Provider projections must keep a visible neutral surface during that
   * transition without mutating canonical accumulatedText.
   */
  private liveDisplayText(): string {
    return this.accumulatedText || STREAMING_PLACEHOLDER;
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.state !== 'streaming') return;
      // Elapsed time is bucketed by buildRichPanelPatches(), so this remains a
      // low-frequency liveness signal rather than an update storm.
      this.scheduleAuxFlush();
    }, 5000);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  setTraceUrl(url: string | null): void {
    this.traceUrl = url;
  }

  private traceFooterLink(): string | undefined {
    return this.traceUrl ? `[查看完整运行轨迹](${this.traceUrl})` : undefined;
  }

  /**
   * The open questions for a card. An interrupted card drops them (the run
   * stopped; the card says why); a neutral rendering (after Feishu refused a
   * card body) lists the options as text.
   */
  private openQuestions(
    state: 'streaming' | 'completed' | 'aborted' = 'streaming',
    neutral = false,
  ): AskCardInput | undefined {
    const escalation = state === 'completed' ? this.escalation : undefined;
    if (
      state === 'aborted' ||
      !this.askQuestions.length ||
      this.askRendering === 'off'
    ) {
      return escalation
        ? { questions: [], buttons: false, escalation }
        : undefined;
    }
    return {
      questions: this.askQuestions,
      buttons: this.askRendering === 'buttons' && !neutral,
      ...(escalation ? { escalation } : {}),
    };
  }

  private mergeFooterNote(note?: string): string | undefined {
    const trace = this.traceFooterLink();
    if (note && trace) return `${note}\n${trace}`;
    return note || trace;
  }

  // ─── Streaming Mode Methods ──────────────────────────────

  private nativePageUuidSeed(pageIndex: number): string {
    return `${this.idempotencyKey}:native:${pageIndex}`;
  }

  /**
   * A live (non-terminal) update failed with an explicit rejection. Decide
   * whether it may count toward full-update degradation. Streaming-mode
   * expiry is repaired inside the push; rate limits are waited out by the
   * transport and simply retried by the next flush; a refused body cannot be
   * fixed by resending it, so live pushes stop and finalization takes over.
   * Returns true when the failure was absorbed here.
   */
  private absorbLiveUpdateRejection(error: unknown, mode: string): boolean {
    const kind = classifyFeishuCardError(error).kind;
    if (kind === 'streaming_closed') {
      // The push already re-enabled streaming mode and retried once. If the
      // mode keeps closing, the typewriter path is unusable: hand over to
      // full updates instead of silently freezing the body.
      if (++this.streamingClosedFailures > MAX_STREAMING_CLOSED_FAILURES) {
        logger.warn(
          { err: error, chatId: this.chatId, mode },
          'CardKit streaming mode keeps closing after re-enable; switching to full updates',
        );
        this.streamingClosedFailures = 0;
        this.degradeToV1();
        return true;
      }
      logger.info(
        { err: error, chatId: this.chatId, kind, mode },
        'Streaming card live update deferred; not counted toward degradation',
      );
      return true;
    }
    if (kind === 'rate_limited' || isCardInteractionLock(error)) {
      logger.info(
        { err: error, chatId: this.chatId, kind, mode },
        'Streaming card live update deferred; not counted toward degradation',
      );
      return true;
    }
    if (mode === 'streaming' && isCardContentRejection(error)) {
      if (!this.liveUpdatesSuspended) {
        this.liveUpdatesSuspended = true;
        logger.warn(
          { err: error, chatId: this.chatId, mode },
          'Feishu refused the live card body; pausing live text until finalization',
        );
      }
      return true;
    }
    return false;
  }

  /**
   * Schedule a text content flush for streaming mode.
   * Falls back to schedulePatch() if streaming backend is not available.
   */
  private scheduleTextFlush(): void {
    if (!this.streamingBackend || !this.textFlushCtrl) {
      this.schedulePatch();
      return;
    }
    if (this.liveUpdatesSuspended) return;

    this.textFlushCtrl.schedule(this.accumulatedText.length, async () => {
      // Terminal guard: the controller may have completed/aborted between
      // scheduling and execution — don't push stale streaming content, and
      // never let a post-finalize failure count toward degradation.
      if (
        this.state !== 'streaming' ||
        !this.streamingBackend ||
        this.backendTransition ||
        this.liveUpdatesSuspended
      )
        return;
      try {
        const run = this.nativePageChain.then(async () => {
          if (this.terminalDeliveryError !== undefined)
            throw this.terminalDeliveryError;
          if (this.state !== 'streaming' || this.backendTransition) return;
          await this.syncNativePages(this.liveDisplayText());
        });
        this.nativePageChain = run.catch((error) => {
          // A continuation send can lose its ACK while complete()/abort() is
          // waiting for this drain. Record uncertainty before resolving the
          // drain; terminal guards must not erase that visible-send boundary.
          if (!definitiveCardNonAcceptance(error)) {
            this.terminalDeliveryError ??=
              visibleFeishuCardProgressError(error);
          }
        });
        await run;
        this.textFlushCtrl!.markFlushed(this.accumulatedText.length);
        this.patchFailCount = 0;
        this.deferredTextFlushes = 0;
        this.streamingClosedFailures = 0;
        this.emitLifecycle('streaming');
      } catch (err) {
        if (this.state !== 'streaming') return;
        if (!definitiveCardNonAcceptance(err)) {
          this.fenceVisibleCardMutation(err);
          return;
        }
        if (this.absorbLiveUpdateRejection(err, 'streaming')) {
          // The text was not accepted; make sure it is pushed again even if
          // no further delta arrives (the flush controller keeps spacing).
          if (!this.liveUpdatesSuspended && ++this.deferredTextFlushes <= 5)
            this.scheduleTextFlush();
          return;
        }
        this.patchFailCount++;
        logger.debug(
          {
            err,
            chatId: this.chatId,
            failCount: this.patchFailCount,
            mode: 'streaming',
          },
          'Streaming content push failed',
        );
        if (this.patchFailCount >= this.maxPatchFailures) {
          this.degradeToV1();
        }
      }
    });
  }

  /**
   * Schedule an auxiliary content flush for streaming mode.
   * Falls back to schedulePatch() if streaming backend is not available.
   */
  /** Explicit platform size rejections are safe to repartition; uncertain
   * visible ACKs must escape unchanged to the existing sticky delivery fence. */
  private reduceNativeCapacity(error: unknown): boolean {
    if (
      !isNativeCardCapacityRejection(error) ||
      this.nativeCapacityScale < 0.08
    )
      return false;
    this.nativeCapacityScale *= 0.8;
    rememberNativeCapacityScale(this.client, this.nativeCapacityScale);
    logger.info(
      { chatId: this.chatId, code: 200860, scale: this.nativeCapacityScale },
      'CardKit rejected page capacity; retrying smaller canonical pages',
    );
    return true;
  }

  /** Size optional diagnostics against the actual visible answer, including
   * JSON escaping. Growing process details must not evict accepted prose. */
  private nativePanelPatches(text: string) {
    const panels = this.buildRichPanelPatches();
    const keys = [
      'progressContent',
      'taskContent',
      'toolsContent',
      'thinkingContent',
      'timelineContent',
    ] as const;
    if (this.nativeSuppressDetails || keys.every((key) => !panels[key])) {
      for (const key of keys) panels[key] = '';
      return panels;
    }
    const budget =
      Math.floor(CARDKIT_JSON_MAX_BYTES * this.nativeCapacityScale) - 3000;
    const card = buildStreamingAgentCard({
      initialText: text,
      panels,
      ask: this.openQuestions(),
    });
    const body = card.body as { elements: Array<Record<string, unknown>> };
    for (let attempt = 0; attempt < 7; attempt++) {
      if (attempt === 6) {
        for (const key of keys) panels[key] = '';
        return panels;
      }
      if (fitsCardCapacity(card, { maxBytes: budget })) return panels;
      for (const key of keys) {
        const plain = (panels[key] ?? '').replace(/<[^>]*>/g, '');
        const points = Array.from(plain);
        panels[key] =
          points.length > 80
            ? points.slice(0, Math.floor(points.length / 2)).join('') + '…'
            : '';
      }
      body.elements = body.elements.filter(
        (element) => element.element_id !== CARD_ELEMENT_IDS.DETAILS_PANEL,
      );
      body.elements.push(...buildStreamingDetails(panels));
    }
    return panels;
  }

  private planNativePages(
    text: string,
    frozenBoundaries: number[] = [],
  ): CardPage[] {
    const budget = Math.floor(
      CARDKIT_JSON_MAX_BYTES * this.nativeCapacityScale,
    );
    return splitCardPages(text, {
      frozenBoundaries,
      preserveFrozenCapacity: true,
      // The live answer is one Markdown element: at most four GFM tables.
      maxTables: CARDKIT_MARKDOWN_MAX_TABLES,
      fits: (pageText) => {
        if (byteLen(JSON.stringify(pageText)) > budget - 3000) return false;
        if (countMarkdownTables(pageText) > CARDKIT_MARKDOWN_MAX_TABLES)
          return false;
        const live = buildStreamingAgentCard({
          initialText: pageText,
          panels: this.nativePanelPatches(pageText),
          ask: this.openQuestions(),
        });
        const final = this.buildStructuredFinalCard(
          'completed',
          undefined,
          pageText,
        );
        // Current diagnostics are measured; reserve room for later diagnostic
        // growth, the warning state and the in-place usage/footer update.
        return (
          fitsCardCapacity(live, { maxBytes: budget - 3000 }) &&
          fitsCardCapacity(final, { maxBytes: budget - 3000 })
        );
      },
    });
  }

  /** Keep accepted prefix boundaries stable on append. On a definite size
   * rejection only the rejected page and following pages are repartitioned. */
  private async syncNativePages(
    text: string,
    terminal?: 'completed' | 'aborted',
  ): Promise<void> {
    let boundaries = text.startsWith(this.nativeCanonicalText)
      ? this.nativeCards
          .filter((entry) => entry.text !== '')
          .slice(0, -1)
          .map((entry) => entry.rawEnd)
      : [];
    let retryFrom = 0;
    for (;;) {
      const pages = this.planNativePages(text, boundaries);
      let pageIndex = 0;
      try {
        await this.applyNativePages(pages, terminal, retryFrom, (index) => {
          pageIndex = index;
        });
        this.nativeCanonicalText = text;
        return;
      } catch (error) {
        if (!this.reduceNativeCapacity(error)) throw error;
        boundaries = pages.slice(0, pageIndex).map((page) => page.rawEnd);
        retryFrom = pageIndex;
      }
    }
  }

  private async applyNativePages(
    pages: CardPage[],
    terminal: 'completed' | 'aborted' | undefined,
    startAt: number,
    onPage: (index: number) => void,
  ): Promise<void> {
    for (let i = startAt; i < pages.length; i++) {
      onPage(i);
      const page = pages[i];
      const tail = i === pages.length - 1;
      const live = tail && !terminal;
      let entry = this.nativeCards[i];
      if (!entry) {
        const backend = new StreamingModeBackend(this.client);
        await backend.createCard(
          buildStreamingAgentCard({ initialText: page.text }),
        );
        const messageId = await backend.sendCard(
          this.chatId,
          this.replyToMsgId,
          this.replyInThread,
          this.nativePageUuidSeed(i),
        );
        entry = {
          backend,
          text: page.text,
          streaming: true,
          rawStart: page.rawStart,
          rawEnd: page.rawEnd,
        };
        this.nativeCards.push(entry);
        this.streamingBackend = backend;
        this.messageId = messageId;
        this.onCardCreated?.(messageId);
        this.emitLifecycle('streaming');
      }
      if (!live) {
        const wasStreaming = entry.streaming;
        if (entry.streaming) {
          await entry.backend.drain();
          await entry.backend.disableStreamingMode();
          entry.streaming = false;
        }
        if (terminal || wasStreaming || entry.text !== page.text) {
          const buildCard = (text: string, neutral?: boolean) =>
            tail && terminal
              ? this.buildStructuredFinalCard(
                  terminal,
                  undefined,
                  text,
                  neutral,
                )
              : buildAgentReplyCard({
                  text,
                  status:
                    terminal === 'aborted'
                      ? 'warning'
                      : terminal
                        ? 'done'
                        : 'running',
                  title: terminal ? undefined : '回复继续中',
                  footer: terminal
                    ? undefined
                    : '后续内容将在下一张卡片继续显示',
                });
          if (terminal)
            await this.updateTerminalNativePage(
              entry.backend,
              page,
              terminal,
              buildCard,
            );
          else await entry.backend.updateCardFull(buildCard(page.text));
        }
      } else if (!entry.streaming || this.nativeFullUpdates) {
        const card = buildStreamingAgentCard({
          initialText: page.text,
          panels: this.nativePanelPatches(page.text),
          ask: this.openQuestions(),
        });
        if (this.nativeFullUpdates) {
          (card.config as Record<string, unknown>).streaming_mode = false;
        }
        await entry.backend.updateCardFull(card);
        entry.streaming = !this.nativeFullUpdates;
      } else {
        if (entry.backend.hasRuntimeDetails()) {
          // Existing details occupy provider capacity until their shrink is
          // acknowledged. Reserve space before increasing the main body.
          const candidates = [entry.text, page.text].map((text) => {
            const panels = this.nativePanelPatches(text);
            const details = buildStreamingDetails(panels)[0] ?? null;
            return { panels, details, size: byteLen(JSON.stringify(details)) };
          });
          const { panels, details } = candidates.sort(
            (a, b) => a.size - b.size,
          )[0];
          try {
            await entry.backend.updateMarkdownContents(
              [
                {
                  elementId: CARD_ELEMENT_IDS.PROGRESS_CONTENT,
                  content: panels.progressContent ?? '',
                },
                {
                  elementId: CARD_ELEMENT_IDS.TASK_CONTENT,
                  content: panels.taskContent,
                },
                {
                  elementId: CARD_ELEMENT_IDS.TOOLS_CONTENT,
                  content: panels.toolsContent,
                },
                {
                  elementId: CARD_ELEMENT_IDS.THINKING_CONTENT,
                  content: panels.thinkingContent ?? '',
                },
                {
                  elementId: CARD_ELEMENT_IDS.TIMELINE_CONTENT,
                  content: panels.timelineContent ?? '',
                },
              ],
              details,
            );
          } catch (error) {
            if (!isNativeCardCapacityRejection(error)) throw error;
            // Hidden Markdown expansion can reject even the locally bounded
            // detail projection. Drop diagnostics before shrinking prose.
            this.nativeSuppressDetails = true;
            await entry.backend.updateMarkdownContents([], null);
          }
        }
        await entry.backend.streamBody(page.text);
      }
      entry.text = page.text;
      entry.rawStart = page.rawStart;
      entry.rawEnd = page.rawEnd;
    }
    // The canonical reducer can retract provisional text. Never leave stale
    // output on previously visible continuation cards after such a revision.
    for (let i = pages.length; i < this.nativeCards.length; i++) {
      const entry = this.nativeCards[i];
      if (entry.text === '') continue;
      if (entry.streaming) await entry.backend.disableStreamingMode();
      await entry.backend.updateCardFull(
        buildAgentReplyCard({
          text: '此页内容已更新，请查看前面的回复。',
          status: 'done',
        }),
      );
      entry.text = '';
      entry.streaming = false;
    }
    const tail = this.nativeCards[pages.length - 1];
    this.streamingBackend = tail.backend;
    this.messageId = tail.backend.messageId;
  }

  /**
   * Write one page's terminal card. When Feishu explicitly refuses the body
   * on this already visible card, the same card_id is retried once with a
   * neutral rendering (tags/mentions escaped, tables as text, images
   * removed), and otherwise closed with the minimal notice; the span is then
   * recorded so complete() can hand it to the host for static delivery.
   * Capacity, rate-limit and uncertain failures propagate unchanged.
   */
  private async updateTerminalNativePage(
    backend: StreamingModeBackend,
    page: CardPage,
    terminal: 'completed' | 'aborted',
    buildCard: (text: string, neutral?: boolean) => object,
  ): Promise<void> {
    try {
      await backend.updateCardFull(buildCard(page.text));
      return;
    } catch (error) {
      if (!isCardContentRejection(error)) throw error;
      logger.warn(
        { err: error, chatId: this.chatId, cardId: backend.getCardId() },
        'Feishu refused the final card body; retrying a neutral rendering',
      );
      try {
        await backend.updateCardFull(
          buildCard(neutralizeRejectedCardMarkdown(page.text), true),
        );
        return;
      } catch (neutralError) {
        if (!isCardContentRejection(neutralError)) throw neutralError;
        logger.warn(
          {
            err: neutralError,
            chatId: this.chatId,
            cardId: backend.getCardId(),
          },
          'Feishu refused the neutral card body; closing the card with a notice',
        );
      }
      // Both bodies were explicitly refused, so this page's text is not on
      // the card whatever happens next. Try to close the card; even if that
      // fails the span still goes to the host for static delivery.
      let terminalized = true;
      try {
        await backend.updateCardFull(buildMinimalTerminalCard(terminal));
      } catch (noticeError) {
        terminalized = false;
        logger.warn(
          {
            err: noticeError,
            chatId: this.chatId,
            cardId: backend.getCardId(),
          },
          'Could not close the refused card with a notice; leaving it to recovery',
        );
      }
      // The page text is self-contained (a fence opener or table header is
      // re-added when the page starts inside one), so it can be sent as is.
      this.rejectedFinalSpans.push({
        text: page.text,
        cause: error,
        terminalized,
      });
    }
  }

  private derivePhase(): StreamingPhase {
    // 挂起完成态优先：本 turn 已答复、等后台任务/续写。放在最前是有意的——
    // backgrounded Bash 等工具的 tool_use 可能永远等不到 end 事件而滞留
    // 'running'，若 tooling 优先会把挂起期一直显示成「调用工具」。
    // 新 turn 的任何活动（append/appendThinking/startTool）会清除 heldOpen。
    if (this.heldOpen) return 'waiting_bg';
    // A live AskUserQuestion is not an ordinary tool call. It is a protocol
    // boundary where the agent has yielded and is waiting for the user. Keep
    // it ahead of tooling/thinking so the banner can never claim 「思考中」and
    // 「等待输入」both at once.
    for (const tc of this.toolCalls.values()) {
      if (tc.name === 'AskUserQuestion' && tc.status === 'running') {
        return 'waiting';
      }
    }
    // Priority: active tool > hook > thinking > streaming text > working > idle
    for (const tc of this.toolCalls.values()) {
      if (tc.status === 'running') return 'tooling';
    }
    if (this.activeHook) return 'hook';
    if (this.thinking && !this.accumulatedText) return 'thinking';
    if (this.accumulatedText) return 'streaming';
    if (this.systemStatus) return 'working';
    return 'idle';
  }

  private deriveBannerDetail(phase: StreamingPhase): string | undefined {
    if (phase === 'tooling') {
      const running = Array.from(this.toolCalls.values()).filter(
        (tc) => tc.status === 'running',
      );
      if (running.length === 0) return undefined;
      const primary = running[0];
      const name = codeSpanText(
        primary.name === 'Skill' && primary.skillName
          ? primary.skillName
          : primary.name,
      );
      const summary = primary.toolInputSummary
        ? `: ${escapeFeishuPanelInline(truncateCodePoints(primary.toolInputSummary, 40))}`
        : '';
      const extra =
        running.length > 1
          ? ` <text_tag color='blue'>+${running.length - 1}</text_tag>`
          : '';
      return `\`${name}\`${summary}${extra}`;
    }
    if (phase === 'hook') {
      return this.activeHook
        ? escapeFeishuPanelInline(
            this.activeHook.hookName || this.activeHook.hookEvent,
          )
        : undefined;
    }
    if (phase === 'streaming') {
      const chars = this.accumulatedText.length;
      return `已输出 ${chars} 字`;
    }
    if (phase === 'waiting_bg') {
      if (this.systemStatus) return escapeFeishuPanelInline(this.systemStatus);
      const n = this.heldOpen?.pendingTasks;
      return n ? `${n} 个后台任务运行中，完成后将继续汇总` : '自动续写中…';
    }
    if (phase === 'working') {
      return this.systemStatus
        ? escapeFeishuPanelInline(this.systemStatus)
        : undefined;
    }
    return undefined;
  }

  private buildRichPanelPatches(): {
    statusBanner: string;
    progressContent?: string;
    taskContent: string;
    toolsContent: string;
    thinkingContent?: string;
    timelineContent?: string;
    footerNote: string;
  } {
    this.purgeOldTools();
    const phase = this.derivePhase();
    // Bucket elapsed to 5s so the banner text doesn't change on every single
    // aux flush — sub-second precision would defeat the hash dedup and turn
    // each flush into 2 guaranteed API calls (banner + footer echo).
    const elapsedMs =
      this.startTime > 0
        ? Math.floor((Date.now() - this.startTime) / 5000) * 5000
        : 0;
    const statusBanner = buildStatusBannerText({
      phase,
      detail: this.deriveBannerDetail(phase),
      elapsedMs,
    });
    const footerNote = this.traceFooterLink() ?? '';

    const progressContent =
      this.todos && this.todos.length > 0
        ? buildProgressListText(
            this.todos.map((t) => ({
              content: t.content,
              status: t.status as TodoItemView['status'],
            })),
          )
        : undefined;

    const now = Date.now();
    const taskViews = Array.from(this.tasks.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 10);
    const taskContent =
      taskViews.length > 0
        ? taskViews
            .map((task) => {
              const tagColor =
                task.status === 'running'
                  ? 'blue'
                  : task.status === 'completed'
                    ? 'green'
                    : task.status === 'backgrounded'
                      ? 'grey'
                      : 'red';
              const tagText =
                task.status === 'running'
                  ? '运行'
                  : task.status === 'completed'
                    ? '完成'
                    : task.status === 'backgrounded'
                      ? '后台'
                      : '失败';
              const type = task.subagentType
                ? ` <font color='grey'>${escapeFeishuPanelInline(task.subagentType)}</font>`
                : '';
              const last = task.lastToolName
                ? ` <font color='grey'>[${escapeFeishuPanelInline(task.lastToolName)}]</font>`
                : '';
              const summary = task.summary
                ? `\n  <font color='grey'>${escapeFeishuPanelInline(truncateCodePoints(task.summary, 180))}</font>`
                : '';
              return `<text_tag color='${tagColor}'>${tagText}</text_tag> **${escapeFeishuPanelInline(truncateCodePoints(task.title, 80))}**${type}${last}${summary}`;
            })
            .join('\n')
        : '';

    // Filter out AskUserQuestion from the tools timeline — it gets its own block.
    const toolViews: ToolCallView[] = Array.from(this.toolCalls.values())
      .filter((tc) => tc.name !== 'AskUserQuestion')
      .map((tc) => ({
        name: tc.name,
        status: tc.status,
        durationMs: (tc.endTime ?? now) - tc.startTime,
        summary: tc.toolInputSummary,
        skillName: tc.skillName,
        isNested: tc.isNested,
      }));
    const toolsContent = toolViews.length
      ? buildToolsTimelineText(toolViews)
      : '';

    const thinkingContent = this.thinkingText
      ? buildThinkingBlockquote(this.thinkingText)
      : undefined;

    const timelineContent =
      this.recentEvents.length > 0
        ? buildTimelineText(this.recentEvents.map((e) => ({ text: e.text })))
        : undefined;

    const bounded = (content: string | undefined): string => {
      if (!content) return '';
      if (byteLen(content) <= 1800) return content;
      let prefix = '';
      // Truncated diagnostic text must not leave an unterminated Feishu tag.
      const plain = content.replace(/<[^>]*>/g, '');
      for (const point of plain) {
        if (byteLen(prefix + point) > 1650) break;
        prefix += point;
      }
      return `${prefix}\n… 已省略部分过程详情`;
    };
    // Every panel is projected into card Markdown: never let model, tool or
    // web content @ anyone (or get the card rejected where @all is off).
    const card = (content: string) => neutralizeFeishuMentions(content, 'card');
    return {
      statusBanner: card(statusBanner),
      progressContent: card(bounded(progressContent)),
      taskContent: card(bounded(taskContent)),
      toolsContent: card(bounded(toolsContent)),
      thinkingContent: card(bounded(thinkingContent)),
      timelineContent: card(bounded(timelineContent)),
      footerNote: card(footerNote),
    };
  }

  private scheduleAuxFlush(): void {
    if (!this.streamingBackend || !this.auxFlushCtrl) {
      this.schedulePatch();
      return;
    }

    this.auxFlushCtrl.schedule(this.stateVersion * 1000, async () => {
      await this.nativePageChain;
      // Terminal guard — mirror of scheduleTextFlush.
      if (
        this.state !== 'streaming' ||
        !this.streamingBackend ||
        this.backendTransition
      )
        return;
      if (!(await this.syncLiveAskBlock(this.streamingBackend))) return;
      const visibleText =
        this.nativeCards.find(
          (entry) => entry.backend === this.streamingBackend,
        )?.text ?? this.liveDisplayText();
      const patches = this.nativePanelPatches(visibleText);
      const details = buildStreamingDetails(patches)[0] ?? null;

      let result: { updated: string[]; failed: string[] };
      try {
        result = await this.streamingBackend!.updateMarkdownContents(
          [
            {
              elementId: CARD_ELEMENT_IDS.STATUS_BANNER,
              content: patches.statusBanner,
            },
            {
              elementId: CARD_ELEMENT_IDS.PROGRESS_CONTENT,
              content: patches.progressContent ?? '',
            },
            {
              elementId: CARD_ELEMENT_IDS.TASK_CONTENT,
              content: patches.taskContent,
            },
            {
              elementId: CARD_ELEMENT_IDS.TOOLS_CONTENT,
              content: patches.toolsContent,
            },
            {
              elementId: CARD_ELEMENT_IDS.THINKING_CONTENT,
              content: patches.thinkingContent ?? '',
            },
            {
              elementId: CARD_ELEMENT_IDS.TIMELINE_CONTENT,
              content: patches.timelineContent ?? '',
            },
            {
              elementId: CARD_ELEMENT_IDS.FOOTER_NOTE,
              content: patches.footerNote,
            },
          ],
          details,
        );
      } catch (error) {
        // complete()/abort() may already be draining this auxiliary mutation.
        // Preserve unknown acceptance before applying the terminal-state guard.
        if (!definitiveCardNonAcceptance(error)) {
          this.fenceVisibleCardMutation(error);
          return;
        }
        if (this.state !== 'streaming') return;
        if (isNativeCardCapacityRejection(error)) {
          if (!this.nativeSuppressDetails) {
            this.nativeSuppressDetails = true;
            this.scheduleAuxFlush();
            return;
          }
          if (this.reduceNativeCapacity(error)) {
            // The text path owns native page changes and preserves its sticky
            // unknown-ACK fence. Never hand a capacity-only failure to v1.
            this.scheduleTextFlush();
            return;
          }
          this.fenceVisibleCardMutation(error);
          return;
        }
        if (this.absorbLiveUpdateRejection(error, 'auxiliary')) return;
        this.patchFailCount++;
        if (this.patchFailCount >= this.maxPatchFailures) this.degradeToV1();
        return;
      }
      if (result.updated.length > 0) {
        // Persist the provider-acknowledged sequence. Without this, a crash
        // after heartbeat/auxiliary mutations would leave recovery using an
        // older sequence that CardKit correctly rejects as stale.
        this.emitLifecycle('streaming');
      }
      if (result.failed.length > 0) {
        logger.debug(
          {
            chatId: this.chatId,
            mode: 'streaming',
            failedSlots: result.failed,
          },
          'Some rich panel slots failed to update (non-fatal)',
        );
      }
    });
  }

  /**
   * Keep the live card's AskUserQuestion block current. A refused block is
   * simplified (buttons, then text, then none) without counting toward
   * degradation. Returns false once the card has been fenced.
   */
  private async syncLiveAskBlock(
    backend: StreamingModeBackend,
  ): Promise<boolean> {
    try {
      await backend.syncAskBlock(
        buildAskQuestionElements(this.openQuestions()),
      );
      return true;
    } catch (error) {
      if (!definitiveCardNonAcceptance(error)) {
        this.fenceVisibleCardMutation(error);
        return false;
      }
      // Anything but a refused block is retried by the next flush/heartbeat.
      if (
        !isCardContentRejection(error) &&
        !isNativeCardCapacityRejection(error)
      )
        return true;
      this.askRendering = this.askRendering === 'buttons' ? 'text' : 'off';
      logger.warn(
        { err: error, chatId: this.chatId, askRendering: this.askRendering },
        'Feishu refused the AskUserQuestion block; simplifying it',
      );
      this.scheduleAuxFlush();
      return true;
    }
  }

  /**
   * Degrade from streaming mode to v1 full-update mode.
   */
  private degradeToV1(): void {
    if (!this.streamingBackend || this.backendTransition) return;
    if (this.state !== 'streaming' && this.state !== 'creating') return;
    if (this.nativeFullUpdates) {
      // Full updates already replace the typewriter path and still keep
      // failing: stop live text instead of cycling transitions forever.
      // complete()/abort() still finalize (with their own rejection policy).
      this.liveUpdatesSuspended = true;
      this.patchFailCount = 0;
      logger.warn(
        { chatId: this.chatId },
        'Streaming card full updates keep failing; pausing live text until finalization',
      );
      return;
    }
    this.textFlushCtrl?.dispose();
    this.auxFlushCtrl?.dispose();
    this.stopHeartbeat();

    // Keep a single owner until every old mutation, including settings, has
    // been acknowledged. Degradation keeps the native page plan: pages the
    // provider already accepted (up to ~300KB each) are updated in place
    // with full card updates. Re-splitting them on the v1 16KB budget turned
    // one long reply into a flood of new messages.
    this.backendTransition = (async () => {
      try {
        await this.nativePageChain;
        if (this.terminalDeliveryError !== undefined)
          throw this.terminalDeliveryError;
        const backend = this.streamingBackend;
        if (!backend) return;
        await backend.drain();
        await backend.disableStreamingMode();
        if (this.state !== 'streaming' && this.state !== 'creating') return;
        for (const entry of this.nativeCards) {
          if (entry.backend === backend) entry.streaming = false;
        }
        this.nativeFullUpdates = true;
        this.textFlushCtrl = new FlushController(1000, 30);
        this.auxFlushCtrl = new FlushController(1500, 0);
        this.patchFailCount = 0;
        logger.warn(
          { chatId: this.chatId, pages: this.nativeCards.length },
          'Streaming card handed over to full updates',
        );
      } catch (error) {
        this.fenceVisibleCardMutation(error);
      }
    })().finally(() => {
      this.backendTransition = null;
      if (this.state === 'streaming' && this.nativeFullUpdates) {
        this.startHeartbeat();
        this.scheduleTextFlush();
      }
    });
  }

  /**
   * Build a structured terminal card from the controller's accumulated state.
   * Reuses the shared v2 builder so the visual surface matches non-streaming
   * replies (metadata row, collapsible thinking/tool panels, grey footer). The
   * builder keeps a compact status header and places execution details after
   * the answer in both live and terminal layouts.
   */
  private buildStructuredFinalCard(
    finalState: 'completed' | 'aborted',
    usage?: {
      inputTokens: number;
      outputTokens: number;
      costUSD: number;
      durationMs: number;
      numTurns: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      reasoningTokens?: number;
      modelUsage?: Record<string, { outputTokens?: number }>;
    },
    text = this.accumulatedText,
    neutral = false,
  ): object {
    const status: CardStatus = finalState === 'aborted' ? 'warning' : 'done';
    const toolCalls: ToolCallStat[] = Array.from(
      this.toolTotals,
      ([name, count]) => ({ name, count }),
    );
    const thinking = this.thinkingText.trim() || undefined;
    const ask = this.openQuestions(finalState, neutral);
    const build = (askInput: AskCardInput | undefined) => {
      const card = buildAgentReplyCard({
        status,
        text: text || '> ⚠️ 本次运行没有生成可展示的最终内容。',
        title: this.title,
        thinking,
        ask: askInput,
        meta: {
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          durationMs: usage?.durationMs,
          model: pickPrimaryModel(usage?.modelUsage),
          inputTokens: usage?.inputTokens,
          outputTokens: usage?.outputTokens,
          cacheReadInputTokens: usage?.cacheReadInputTokens,
          cacheCreationInputTokens: usage?.cacheCreationInputTokens,
          reasoningTokens: usage?.reasoningTokens,
          costUSD: usage?.costUSD,
          numTurns: usage?.numTurns,
        },
      });
      (card.body as { elements: object[] }).elements.push({
        tag: 'markdown',
        element_id: CARD_ELEMENT_IDS.FOOTER_NOTE,
        text_size: 'notation',
        content: this.traceFooterLink() ?? '',
      });
      return card;
    };
    const dropDetails = (card: ReturnType<typeof build>) => {
      const body = card.body as { elements: Array<Record<string, unknown>> };
      body.elements = body.elements.filter(
        (element) => element.element_id !== CARD_ELEMENT_IDS.DETAILS_PANEL,
      );
      return card;
    };
    const budget =
      Math.floor(CARDKIT_JSON_MAX_BYTES * this.nativeCapacityScale) - 3000;
    const fits = (card: object) => fitsCardCapacity(card, { maxBytes: budget });
    const card = build(ask);
    if (!this.nativeSuppressDetails && fits(card)) return card;
    // Optional details go first; answer buttons then fall back to text.
    dropDetails(card);
    return !ask?.buttons || fits(card)
      ? card
      : dropDetails(build({ ...ask, buttons: false }));
  }

  /**
   * Finalize a streaming card: disable streaming mode, then set final state.
   * A body Feishu explicitly refuses is retried once in a neutral rendering
   * and otherwise replaced by the minimal notice on the same card (see
   * updateTerminalNativePage); the refused text then surfaces as
   * FeishuCardContentRejectedError so the host can send it statically.
   */
  private async finalizeStreamingCard(
    finalState: 'completed' | 'aborted',
  ): Promise<void> {
    await this.nativePageChain;
    if (this.terminalDeliveryError !== undefined)
      throw this.terminalDeliveryError;
    this.rejectedFinalSpans = [];
    try {
      await this.syncNativePages(this.accumulatedText, finalState);
    } catch (error) {
      // A refused page already shows the notice instead of its text. Another
      // page failing afterwards must not swallow that text: hand the refused
      // pages to the host and report the other failure alongside.
      if (this.rejectedFinalSpans.length === 0) throw error;
      throw this.finalContentRejection(error);
    }
    if (this.rejectedFinalSpans.length > 0) throw this.finalContentRejection();
  }

  private finalContentRejection(
    uncertainCause?: unknown,
  ): FeishuCardContentRejectedError {
    return new FeishuCardContentRejectedError({
      cause: this.rejectedFinalSpans[0].cause,
      undeliveredText: this.rejectedFinalSpans
        .map((span) => span.text)
        .join('\n\n'),
      cardTerminalized: this.rejectedFinalSpans.every(
        (span) => span.terminalized,
      ),
      ...(uncertainCause !== undefined ? { uncertainCause } : {}),
    });
  }

  /**
   * Terminal update for the v1 / legacy transports with the same explicit
   * rejection policy as native pages: the original body, then a neutral
   * rendering, then the minimal notice. Uncertain, rate-limited and
   * target-unavailable failures propagate unchanged.
   */
  private async finalizePatchedCard(
    finalState: 'completed' | 'aborted',
    footerNote?: string,
  ): Promise<void> {
    let rejection: unknown;
    try {
      await this.patchCard(finalState, footerNote);
      return;
    } catch (error) {
      if (!isCardContentRejection(error)) throw error;
      rejection = error;
    }
    logger.warn(
      { err: rejection, chatId: this.chatId, mode: this.backendMode },
      'Feishu refused the final card body; retrying a neutral rendering',
    );
    try {
      await this.patchCard(finalState, footerNote, 'neutral');
      return;
    } catch (error) {
      if (!isCardContentRejection(error)) throw error;
    }
    const undeliveredText = this.multiCard
      ? this.multiCard.getTerminalText(this.accumulatedText)
      : this.accumulatedText;
    let cardTerminalized = true;
    try {
      if (this.multiCard)
        await this.multiCard.renderMinimalTerminal(finalState);
      else await this.patchLegacyCard(buildMinimalTerminalCard(finalState));
    } catch (noticeError) {
      cardTerminalized = false;
      logger.warn(
        { err: noticeError, chatId: this.chatId, mode: this.backendMode },
        'Could not close the refused card with a notice; leaving it to recovery',
      );
    }
    throw new FeishuCardContentRejectedError({
      cause: rejection,
      undeliveredText,
      cardTerminalized,
    });
  }

  /** Live v1/legacy patch failures that must not count toward fencing. */
  private absorbLivePatchFailure(
    displayState: 'streaming' | 'completed' | 'aborted',
    error: unknown,
  ): boolean {
    return (
      displayState === 'streaming' &&
      definitiveCardNonAcceptance(error) &&
      this.absorbLiveUpdateRejection(error, 'streaming')
    );
  }

  /** Serialized im.message.patch of the legacy card (rate limits backed off). */
  private async patchLegacyCard(card: object): Promise<void> {
    const messageId = this.messageId;
    if (!messageId) return;
    const content = JSON.stringify(card);
    const run = this.legacyPatchChain.then(() =>
      withFeishuRateLimitRetry(async () => {
        const response = await this.client.im.v1.message.patch({
          path: { message_id: messageId },
          data: { content },
        });
        assertCardKitAcknowledged(response, 'im.message.patch');
      }),
    );
    this.legacyPatchChain = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  private async patchCard(
    displayState: 'streaming' | 'completed' | 'aborted',
    footerNote?: string,
    contentMode: 'normal' | 'neutral' = 'normal',
  ): Promise<void> {
    const displayText =
      displayState === 'streaming'
        ? this.liveDisplayText()
        : this.accumulatedText;
    const ask = this.openQuestions(displayState, contentMode === 'neutral');
    if (this.useCardKit && this.multiCard) {
      // CardKit v1 path — pass auxiliary state for rich display
      const auxState =
        displayState === 'streaming' ? this.getAuxiliaryState() : undefined;
      try {
        await this.multiCard.commitContent(
          displayText,
          displayState,
          auxState,
          footerNote,
          contentMode,
          ask,
        );
        this.flushCtrl.markFlushed(this.accumulatedText.length);
        this.patchFailCount = 0;
        if (displayState === 'streaming') this.emitLifecycle('streaming');
      } catch (err) {
        if (!this.absorbLivePatchFailure(displayState, err))
          this.patchFailCount++;
        logger.debug(
          {
            err,
            chatId: this.chatId,
            failCount: this.patchFailCount,
            mode: 'cardkit',
          },
          'CardKit card update failed',
        );
        throw definitiveCardNonAcceptance(err)
          ? err
          : this.fenceVisibleCardMutation(err);
      }
    } else {
      // Legacy message.patch path (no auxiliary content)
      if (!this.messageId) return;

      const card = buildStreamingCard(
        contentMode === 'neutral'
          ? neutralizeRejectedCardMarkdown(displayText)
          : displayText,
        displayState,
        footerNote,
        ask,
        this.title,
      );

      try {
        await this.patchLegacyCard(card);
        this.flushCtrl.markFlushed(this.accumulatedText.length);
        this.patchFailCount = 0;
        if (displayState === 'streaming') this.emitLifecycle('streaming');
      } catch (err) {
        if (!this.absorbLivePatchFailure(displayState, err))
          this.patchFailCount++;
        logger.debug(
          {
            err,
            chatId: this.chatId,
            failCount: this.patchFailCount,
            mode: 'legacy',
          },
          'Streaming card patch failed',
        );
        throw definitiveCardNonAcceptance(err)
          ? err
          : this.fenceVisibleCardMutation(err);
      }
    }
  }
}

/**
 * Sequence headroom for crash recovery. The persisted version trails the
 * provider whenever a crash lands between lifecycle emits: finalization
 * (settings + update), body-slot inserts and streaming re-enables each
 * advance the sequence by more than one. CardKit only requires a strictly
 * increasing sequence, so recovery jumps far ahead instead of guessing.
 */
const RECOVERY_SEQUENCE_JUMP = 1000;

/**
 * Set by the host on a card record after it sent the reply as static
 * messages (FeishuCardContentRejectedError with an unterminalized card).
 */
export function staticFallbackDelivered(snapshot: unknown): boolean {
  return (
    !!snapshot &&
    typeof snapshot === 'object' &&
    (snapshot as { staticFallbackDelivered?: unknown })
      .staticFallbackDelivered === true
  );
}

function buildStaticDeliveredNoticeCard(): object {
  return buildAgentReplyCard({
    status: 'warning',
    title: '内容无法以卡片展示',
    text: '> 内容无法以卡片展示，完整回复已通过下方消息发送。',
  });
}

/** Terminal notice used when the provider refuses the recovered body. */
function buildRecoveryNoticeCard(
  status: 'done' | 'warning',
  reason: string,
): object {
  return buildAgentReplyCard({
    status,
    text:
      status === 'done'
        ? '> 回复内容无法以卡片展示，完整记录请在 Web 端查看。'
        : `> ⚠️ ${reason}；卡片内容无法展示，完整记录请在 Web 端查看。`,
  });
}

/**
 * Close a card left non-terminal by a dead process. This deliberately updates
 * the original card/message; creating a replacement would leave two active
 * cards for the same logical turn after SIGKILL recovery. A body the provider
 * explicitly refuses is retried in a neutral rendering and finally replaced
 * by a short notice, so recovery never leaves a live skeleton behind.
 */
export async function reconcileInterruptedStreamingCard(
  client: lark.Client,
  input: InterruptedStreamingCardInput,
): Promise<{ version: number; method: 'cardkit' | 'message_patch' }> {
  const rewrite = resolveInterruptedStreamingCardRewrite(input);
  const reason = input.reason?.trim() || DEFAULT_INTERRUPT_REASON;
  // The host already delivered the reply as static messages after Feishu
  // refused the card body: writing the body again would show it twice.
  const cards = staticFallbackDelivered(input.snapshot)
    ? [() => buildStaticDeliveredNoticeCard()]
    : [
        () =>
          buildAgentReplyCard({ status: rewrite.status, text: rewrite.text }),
        () =>
          buildAgentReplyCard({
            status: rewrite.status,
            text: neutralizeRejectedCardMarkdown(rewrite.text),
          }),
        () => buildRecoveryNoticeCard(rewrite.status, reason),
      ];
  const writeWithFallback = async (
    write: (card: object) => Promise<void>,
  ): Promise<void> => {
    for (let i = 0; ; i++) {
      try {
        await write(cards[i]());
        return;
      } catch (error) {
        const refused =
          isCardContentRejection(error) || isNativeCardCapacityRejection(error);
        if (!refused || i === cards.length - 1) throw error;
        logger.warn(
          { err: error, cardId: input.cardId, messageId: input.messageId },
          'Recovered card body was refused; trying a simpler terminal card',
        );
      }
    }
  };

  if (input.cardId) {
    const cardId = input.cardId;
    let version =
      Math.max(0, Math.trunc(input.version)) + RECOVERY_SEQUENCE_JUMP;
    const mutate = async (
      operation: string,
      payloadHash: string,
      send: (sequence: number, uuid: string) => Promise<unknown>,
    ): Promise<void> => {
      for (let attempt = 0; ; attempt++) {
        const sequence = ++version;
        try {
          await withFeishuRateLimitRetry(async () => {
            const response = await send(
              sequence,
              cardMutationUuid(cardId, sequence, operation, payloadHash),
            );
            assertCardKitAcknowledged(response, operation);
          });
          return;
        } catch (error) {
          // 300317: the provider already holds a newer sequence than our
          // guess. Leap further ahead with growing steps.
          if (feishuErrorCode(error) !== 300317 || attempt >= 3) throw error;
          version += RECOVERY_SEQUENCE_JUMP * 2 ** (attempt + 1);
        }
      }
    };
    try {
      const settings = JSON.stringify({ config: { streaming_mode: false } });
      await mutate(
        'reconcile:settings',
        quickHash(settings),
        (sequence, uuid) =>
          client.cardkit.v1.card.settings({
            path: { card_id: cardId },
            data: { settings, sequence, uuid },
          }),
      );
    } catch (error) {
      // A provider may report that streaming already expired. The original
      // card can still accept a full update, so do not create a second card.
      logger.debug(
        { err: error, cardId },
        'Interrupted card streaming disable failed; trying full update',
      );
    }
    await writeWithFallback(async (card) => {
      const data = JSON.stringify(card);
      await mutate('reconcile:update', quickHash(data), (sequence, uuid) =>
        client.cardkit.v1.card.update({
          path: { card_id: cardId },
          data: { card: { type: 'card_json', data }, sequence, uuid },
        }),
      );
    });
    return { version, method: 'cardkit' };
  }

  if (!input.messageId) {
    throw new Error('Interrupted streaming card has no cardId or messageId');
  }
  const messageId = input.messageId;
  await writeWithFallback((card) =>
    withFeishuRateLimitRetry(async () => {
      const response = await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
      assertCardKitAcknowledged(response, 'im.message.patch reconcile');
    }),
  );
  return {
    version: Math.max(0, Math.trunc(input.version)),
    method: 'message_patch',
  };
}

// ─── MessageId → ChatJid Mapping ─────────────────────────────
// Reverse lookup for card callback: given a Feishu messageId from a button click,
// find which chatJid (streaming session) it belongs to.

const messageIdToChatJid = new Map<string, string>();

/**
 * Register a messageId → chatJid mapping for card callback routing.
 */
export function registerMessageIdMapping(
  messageId: string,
  chatJid: string,
): void {
  messageIdToChatJid.set(messageId, chatJid);
}

/**
 * Resolve a chatJid from a Feishu messageId.
 */
export function resolveJidByMessageId(messageId: string): string | undefined {
  return messageIdToChatJid.get(messageId);
}

/**
 * Remove a messageId mapping.
 */
export function unregisterMessageId(messageId: string): void {
  messageIdToChatJid.delete(messageId);
}

// ─── Streaming Session Registry ───────────────────────────────

/**
 * Minimal interface for any streaming card session (Feishu, DingTalk, etc.)
 * Both StreamingCardController and DingTalkStreamingCardController implement this.
 */
export interface IStreamingSession {
  isActive(): boolean;
  abort(reason?: string): Promise<void>;
  getAllMessageIds(): string[];
}

// Global registry for tracking active streaming sessions.
// Used by shutdown hooks to abort all active sessions.
const activeSessions = new Map<string, IStreamingSession>();

/**
 * Register a streaming session for a chatJid.
 * Replaces any existing session for the same chatJid.
 */
export function registerStreamingSession(
  chatJid: string,
  session: IStreamingSession,
): void {
  const existing = activeSessions.get(chatJid);
  if (existing && existing !== session) {
    if (existing.isActive()) {
      // Abort (not just dispose) so the old card shows "已中断" instead of stuck "生成中..."
      existing.abort('新的回复已开始').catch(() => {});
    }
    // Drop the replaced card's messageId routing entries — its interrupt
    // button is gone after abort, so keeping them only leaks the Map.
    for (const msgId of existing.getAllMessageIds()) {
      unregisterMessageId(msgId);
    }
  }
  activeSessions.set(chatJid, session);
}

/**
 * Remove a streaming session from the registry.
 * Also cleans up all messageId → chatJid mappings (including multi-card).
 * With `expected`, this is a compare-and-delete: a late cleanup of an old
 * session never removes a newer session registered for the same chatJid.
 */
export function unregisterStreamingSession(
  chatJid: string,
  expected?: IStreamingSession,
): void {
  const session = activeSessions.get(chatJid);
  if (expected !== undefined && session !== expected) return;
  if (session) {
    for (const msgId of session.getAllMessageIds()) {
      unregisterMessageId(msgId);
    }
  }
  activeSessions.delete(chatJid);
}

/**
 * Get the active streaming session for a chatJid.
 */
export function getStreamingSession(
  chatJid: string,
): IStreamingSession | undefined {
  return activeSessions.get(chatJid);
}

/**
 * Check if there's an active streaming session for a chatJid.
 */
export function hasActiveStreamingSession(chatJid: string): boolean {
  const session = activeSessions.get(chatJid);
  return session?.isActive() ?? false;
}

/**
 * Abort all active streaming sessions.
 * Called during graceful shutdown.
 */
export async function abortAllStreamingSessions(
  reason = '服务维护中',
): Promise<void> {
  const promises: Promise<void>[] = [];
  for (const [chatJid, session] of activeSessions.entries()) {
    if (session.isActive()) {
      promises.push(
        session.abort(reason).catch((err) => {
          logger.debug(
            { err, chatJid },
            'Failed to abort streaming session during shutdown',
          );
        }),
      );
    }
  }
  await Promise.allSettled(promises);
  // Clean up messageId → chatJid mappings before clearing sessions
  for (const session of activeSessions.values()) {
    for (const msgId of session.getAllMessageIds()) {
      unregisterMessageId(msgId);
    }
  }
  activeSessions.clear();
  logger.info({ count: promises.length }, 'All streaming sessions aborted');
}
