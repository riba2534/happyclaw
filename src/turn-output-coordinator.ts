import crypto from 'node:crypto';

import { stripAgentInternalTags } from './utils.js';

/**
 * User-visible delivery semantics are deliberately owned by the HappyClaw
 * host, not inferred from the fact that an MCP tool happened to run.
 */
export type TurnMessageDeliveryRole = 'progress' | 'final' | 'separate';

export interface TurnOutputStreamEvent {
  eventType: string;
  text?: string;
  parentToolUseId?: string | null;
  toolName?: string;
  messageUuid?: string;
  rawType?: string;
}

export interface TurnOutputProjection {
  answerText: string;
  answerChanged: boolean;
  visibleAnswerText: string;
  visibleAnswerChanged: boolean;
  narrationDiscarded: boolean;
  provisionalText: string;
}

export interface ResolvedPrimaryAnswer {
  text: string | null;
  source: 'sdk_final' | 'mcp_final' | 'candidate' | 'empty';
}

function normalizeDeliveredText(text: string): string {
  return text.trim().replace(/\r\n?/g, '\n');
}

interface PreparedTurnMessage {
  role: Exclude<TurnMessageDeliveryRole, 'separate'>;
  text: string;
  fingerprint: string;
  duplicate: boolean;
}

/**
 * Pure reducer for one user input turn.
 *
 * Raw SDK text deltas are provisional until the model either calls a tool or
 * reaches its final result. If a top-level tool starts after text was emitted,
 * that text is process narration and is removed from the answer lane. This
 * mirrors Claude Code's assistant-message semantics while still allowing the
 * live card to show a provisional candidate and roll it back deterministically.
 */
export class TurnOutputCoordinator {
  private answerCandidate = '';
  private readonly narrationSegments: string[] = [];
  private activeMessage:
    | {
        id: string;
        text: string;
        hasTopLevelTool: boolean;
      }
    | undefined;
  private implicitMessageCounter = 0;
  private stagedFinal: string | null = null;
  private attemptedFinal: string | null = null;
  private finalized = false;
  private deliveredUtteranceCount = 0;
  private readonly stagedFingerprints = new Set<string>();

  /**
   * Safety fuse for a runaway model loop, not a UX limit. `0` disables it.
   *
   * Proactive mode hands the "how many messages" decision to the model, so the
   * framework needs its own bound on user-visible output; every delivered
   * message is an irreversible side effect in a real chat. The number is
   * deliberately kept out of the prompt so the model cannot treat it as a quota
   * to spend — it only ever learns about it as a `reply_limit_reached` refusal.
   */
  constructor(private readonly maxUtterances = 0) {}

  /** Checked before delivery; recordDeliveredUtterance runs after it succeeds. */
  canDeliverUtterance(): boolean {
    if (this.finalized) return false;
    if (this.maxUtterances <= 0) return true;
    return this.deliveredUtteranceCount < this.maxUtterances;
  }

  reduceStreamEvent(event: TurnOutputStreamEvent): TurnOutputProjection {
    const before = this.answerCandidate;
    const beforeVisible = this.visibleAnswerText;
    let narrationDiscarded = false;
    const isMessageStart =
      event.eventType === 'raw_sdk_event' &&
      event.rawType === 'stream_event/message_start' &&
      !event.parentToolUseId;
    const isMessageStop =
      event.eventType === 'raw_sdk_event' &&
      event.rawType === 'stream_event/message_stop' &&
      !event.parentToolUseId;

    if (isMessageStart) {
      this.activeMessage = {
        id: event.messageUuid || `implicit-${++this.implicitMessageCounter}`,
        text: '',
        hasTopLevelTool: false,
      };
    }

    if (
      event.eventType === 'text_delta' &&
      event.text &&
      !event.parentToolUseId
    ) {
      const message = this.ensureActiveMessage(event.messageUuid);
      message.text += event.text;
    } else if (event.eventType === 'tool_use_start' && !event.parentToolUseId) {
      const message = this.ensureActiveMessage(event.messageUuid);
      message.hasTopLevelTool = true;
    }

    if (isMessageStop && this.activeMessage) {
      if (this.activeMessage.hasTopLevelTool) {
        if (this.activeMessage.text.trim()) {
          this.narrationSegments.push(this.activeMessage.text);
        }
        this.answerCandidate = '';
        narrationDiscarded = true;
      } else {
        this.answerCandidate = this.activeMessage.text;
      }
      this.activeMessage = undefined;
    }

    return {
      answerText: this.answerCandidate,
      answerChanged: before !== this.answerCandidate,
      visibleAnswerText: this.visibleAnswerText,
      visibleAnswerChanged: beforeVisible !== this.visibleAnswerText,
      narrationDiscarded,
      provisionalText: this.activeMessage?.text ?? '',
    };
  }

  private ensureActiveMessage(
    messageUuid?: string,
  ): NonNullable<TurnOutputCoordinator['activeMessage']> {
    if (!this.activeMessage) {
      this.activeMessage = {
        id: messageUuid || `implicit-${++this.implicitMessageCounter}`,
        text: '',
        hasTopLevelTool: false,
      };
    }
    return this.activeMessage;
  }

  get candidateText(): string {
    return this.answerCandidate;
  }

  /**
   * The live card may render a tool-free message provisionally. Once the same
   * AssistantMessage reveals a top-level tool call, this immediately rolls
   * back to the last committed candidate; canonical persistence still waits
   * for message_stop.
   */
  get visibleAnswerText(): string {
    if (this.activeMessage && !this.activeMessage.hasTopLevelTool) {
      return this.activeMessage.text;
    }
    return this.answerCandidate;
  }

  get lastNarration(): string | null {
    return this.narrationSegments.at(-1) ?? null;
  }

  /**
   * Stage a non-separate MCP message into this turn. Returns false after the
   * primary answer has finalized, so a late/replayed IPC file cannot create a
   * sibling answer.
   */
  stageMessage(
    role: Exclude<TurnMessageDeliveryRole, 'separate'>,
    text: string,
  ): { accepted: boolean; duplicate: boolean } {
    const prepared = this.prepareMessage(role, text);
    if (!prepared) {
      return { accepted: false, duplicate: false };
    }
    if (!prepared.duplicate) this.commitPreparedMessage(prepared);
    return { accepted: true, duplicate: prepared.duplicate };
  }

  prepareMessage(
    role: Exclude<TurnMessageDeliveryRole, 'separate'>,
    text: string,
  ): PreparedTurnMessage | null {
    if (this.finalized || !text.trim()) return null;
    const fingerprint = crypto
      .createHash('sha256')
      .update(`${role}\0${text}`)
      .digest('hex');
    return {
      role,
      text,
      fingerprint,
      duplicate: this.stagedFingerprints.has(fingerprint),
    };
  }

  commitPreparedMessage(prepared: PreparedTurnMessage): void {
    if (prepared.duplicate) return;
    this.stagedFingerprints.add(prepared.fingerprint);
    if (prepared.role === 'final') {
      this.stagedFinal = prepared.text;
      this.answerCandidate = prepared.text;
    }
  }

  /**
   * Capture the exact explicit Proactive final before its durable Outbox enters
   * physical provider delivery.
   *
   * This is intentionally separate from recordDeliveredUtterance(): an
   * attempted native send is not a provider acknowledgement. The first final
   * remains authoritative because an uncertain first send fences all later
   * channel mutations for the turn.
   */
  recordAttemptedFinal(text: string): boolean {
    if (this.finalized || !text.trim()) return false;
    if (this.attemptedFinal !== null) {
      return (
        normalizeDeliveredText(this.attemptedFinal) ===
        normalizeDeliveredText(text)
      );
    }
    this.attemptedFinal = text;
    return true;
  }

  /** SDK Result is authoritative when it contains a real final answer. */
  resolvePrimaryAnswer(
    sdkResult: string | null | undefined,
  ): ResolvedPrimaryAnswer {
    const sdkText = sdkResult?.trim() ? sdkResult : null;
    const stagedFinal = this.stagedFinal?.trim() ? this.stagedFinal : null;
    // Result.success.result is the SDK's authoritative answer. Never reject
    // it based on a heuristic comparison with earlier process narration. One
    // with nothing outside its <internal> blocks answers nobody, though: a
    // final staged through send_message is the answer then.
    if (sdkText && !(stagedFinal && !stripAgentInternalTags(sdkText))) {
      return { text: sdkText, source: 'sdk_final' };
    }
    if (stagedFinal) {
      return { text: stagedFinal, source: 'mcp_final' };
    }
    if (this.answerCandidate.trim()) {
      return { text: this.answerCandidate, source: 'candidate' };
    }
    return { text: null, source: 'empty' };
  }

  markFinalized(): void {
    this.finalized = true;
  }

  recordDeliveredUtterance(_input?: {
    role?: TurnMessageDeliveryRole;
    text?: string;
  }): boolean {
    if (this.finalized) return false;
    this.deliveredUtteranceCount += 1;
    return true;
  }

  get deliveredUtterances(): number {
    return this.deliveredUtteranceCount;
  }

  get hasDeliveredUtterance(): boolean {
    return this.deliveredUtteranceCount > 0;
  }

  get attemptedFinalText(): string | null {
    return this.attemptedFinal;
  }
}

export interface ActiveTurnOutputCallbacks {
  onProgress: (text: string) => boolean;
  onFinalCandidate: (text: string) => boolean;
  /**
   * Called only for an acknowledged terminal/user-answer utterance. Progress
   * is still counted by the reply fuse, but must never settle the input turn.
   */
  onUtteranceDelivered?: (delivery: RecordDeliveredUtteranceInput) => void;
  /** Optional observability hook for progress/separate utterances. Unlike
   * onUtteranceDelivered this never settles or advances a durable input. */
  onNonTerminalDelivered?: () => void;
  /**
   * The channel the input came from: `im` when it has a native reply source,
   * `web` when it has none. It decides where a proactive progress goes.
   */
  source?: 'web' | 'im';
  /**
   * The IM route a quiet automation run holds back (its `source` is `web`),
   * and whether the run has been escalated, which opens it for media.
   */
  heldImRoute?: { routeJid: string; isOpen: () => boolean };
}

interface ActiveTurnOutputBinding {
  coordinator: TurnOutputCoordinator;
  callbacks: ActiveTurnOutputCallbacks;
}

export interface StageTurnMessageInput {
  scopeKey: string;
  inputTurnId: string;
  role: Exclude<TurnMessageDeliveryRole, 'separate'>;
  text: string;
}

export interface StageTurnMessageResult {
  accepted: boolean;
  duplicate: boolean;
  reason?: 'inactive_turn' | 'finalized' | 'projection_unavailable';
}

export interface RecordDeliveredUtteranceInput {
  scopeKey: string;
  inputTurnId: string;
  role?: TurnMessageDeliveryRole;
  text?: string;
  /** The actual route at send time. Explicit null means a Web-only send. */
  routeJid?: string | null;
}

export interface RecordAttemptedFinalInput {
  scopeKey: string;
  inputTurnId: string;
  text: string;
}

/**
 * Process-local bridge between the IPC watcher and the foreground Agent turn.
 * The durable Turn/Outbox remains the authority for physical side effects;
 * this registry only ensures progress/final text joins the existing primary
 * projection instead of becoming a second provider message.
 */
export class ActiveTurnOutputRegistry {
  private readonly bindings = new Map<string, ActiveTurnOutputBinding>();
  /**
   * Short process-local bridge for IPC files that arrive just before their
   * warm turn binding is restored. The durable Outbox owns crash recovery;
   * this bounded ledger only prevents a later SDK terminal in the same host
   * process from replacing an explicit final with control-plane text.
   */
  private readonly attemptedFinals = new Map<string, string>();

  constructor(private readonly maxUtterances = 0) {}

  private key(scopeKey: string, inputTurnId: string): string {
    return `${scopeKey}\0${inputTurnId}`;
  }

  bind(
    scopeKey: string,
    inputTurnId: string,
    callbacks: ActiveTurnOutputCallbacks,
    coordinator = new TurnOutputCoordinator(this.maxUtterances),
  ): TurnOutputCoordinator {
    const key = this.key(scopeKey, inputTurnId);
    const attemptedFinal = this.attemptedFinals.get(key);
    if (attemptedFinal) coordinator.recordAttemptedFinal(attemptedFinal);
    this.bindings.set(key, {
      coordinator,
      callbacks,
    });
    return coordinator;
  }

  get(
    scopeKey: string,
    inputTurnId: string,
  ): TurnOutputCoordinator | undefined {
    return this.bindings.get(this.key(scopeKey, inputTurnId))?.coordinator;
  }

  /** The channel the bound input came from, or undefined when unknown. */
  sourceOf(scopeKey: string, inputTurnId: string): 'web' | 'im' | undefined {
    return this.bindings.get(this.key(scopeKey, inputTurnId))?.callbacks.source;
  }

  /** The IM route the bound input's quiet run holds back, if it has one. */
  heldImRouteOf(
    scopeKey: string,
    inputTurnId: string,
  ): { routeJid: string; open: boolean } | undefined {
    const held = this.bindings.get(this.key(scopeKey, inputTurnId))?.callbacks
      .heldImRoute;
    return held && { routeJid: held.routeJid, open: held.isOpen() };
  }

  stage(input: StageTurnMessageInput): StageTurnMessageResult {
    const binding = this.bindings.get(
      this.key(input.scopeKey, input.inputTurnId),
    );
    if (!binding) {
      return {
        accepted: false,
        duplicate: false,
        reason: 'inactive_turn',
      };
    }
    const prepared = binding.coordinator.prepareMessage(input.role, input.text);
    if (!prepared) {
      return { accepted: false, duplicate: false, reason: 'finalized' };
    }
    if (prepared.duplicate) return { accepted: true, duplicate: true };
    const projected =
      input.role === 'progress'
        ? binding.callbacks.onProgress(input.text)
        : binding.callbacks.onFinalCandidate(input.text);
    if (!projected) {
      return {
        accepted: false,
        duplicate: false,
        reason: 'projection_unavailable',
      };
    }
    binding.coordinator.commitPreparedMessage(prepared);
    if (input.role === 'progress') {
      binding.callbacks.onNonTerminalDelivered?.();
    }
    return { accepted: true, duplicate: false };
  }

  /**
   * Record a physical, user-visible independent message against the exact
   * active input turn. Unknown or already-finalized turns are intentionally
   * ignored so a stale IPC acknowledgement cannot settle a newer turn.
   */
  recordDeliveredUtterance(input: RecordDeliveredUtteranceInput): boolean {
    const binding = this.bindings.get(
      this.key(input.scopeKey, input.inputTurnId),
    );
    if (!binding) return false;
    if (!this.recordProjectedUtterance(input)) return false;
    if (input.role === 'final' || input.role === undefined) {
      // Legacy messages and non-text artifacts omit a role. Preserve their
      // historical terminal semantics; explicit progress/separate utterances
      // are never completion signals.
      binding.callbacks.onUtteranceDelivered?.(input);
    } else {
      binding.callbacks.onNonTerminalDelivered?.();
    }
    return true;
  }

  /**
   * Record the authoritative explicit final without claiming either a
   * canonical projection or a native provider acknowledgement.
   */
  recordAttemptedFinal(input: RecordAttemptedFinalInput): boolean {
    if (!input.text.trim()) return false;
    const key = this.key(input.scopeKey, input.inputTurnId);
    const existing = this.attemptedFinals.get(key);
    if (
      existing &&
      normalizeDeliveredText(existing) !== normalizeDeliveredText(input.text)
    ) {
      return false;
    }
    if (!existing) {
      this.attemptedFinals.set(key, input.text);
      if (this.attemptedFinals.size > 512) {
        const oldest = this.attemptedFinals.keys().next().value as
          | string
          | undefined;
        if (oldest) this.attemptedFinals.delete(oldest);
      }
    }
    const binding = this.bindings.get(key);
    return binding?.coordinator.recordAttemptedFinal(input.text) ?? true;
  }

  /**
   * Record a durable user-visible projection without claiming that the native
   * provider acknowledged it. Used when the exact text from an explicit
   * send_message(final) is preserved in Web after native delivery failure.
   */
  recordProjectedUtterance(input: RecordDeliveredUtteranceInput): boolean {
    const binding = this.bindings.get(
      this.key(input.scopeKey, input.inputTurnId),
    );
    return (
      binding?.coordinator.recordDeliveredUtterance({
        role: input.role,
        text: input.text,
      }) ?? false
    );
  }

  /**
   * Whether this turn may still emit user-visible output.
   *
   * Unknown turns return `true`: the reply fuse only governs turns this
   * registry is actually tracking, and callers such as scheduled tasks have
   * their own accounting. Suppression here must never be the reason an
   * untracked delivery path silently stops working.
   */
  canDeliverUtterance(input: RecordDeliveredUtteranceInput): boolean {
    const binding = this.bindings.get(
      this.key(input.scopeKey, input.inputTurnId),
    );
    if (!binding) return true;
    return binding.coordinator.canDeliverUtterance();
  }

  unbind(
    scopeKey: string,
    inputTurnId: string,
    coordinator?: TurnOutputCoordinator,
  ): void {
    const key = this.key(scopeKey, inputTurnId);
    if (coordinator && this.bindings.get(key)?.coordinator !== coordinator) {
      return;
    }
    this.bindings.delete(key);
  }
}
