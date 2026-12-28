/**
 * Claude Code 2.1.274 / claude-agent-sdk 0.3.274 answer background-task
 * completions that are already queued with one shared model call. Each
 * completion still gets its own success Result, but every one except the last
 * is an empty placeholder (`num_turns: 0`, `origin.kind: 'task-notification'`)
 * and only the last Result carries the reply. This arrives in fresh sessions
 * too, not only in resumed ones.
 */
export function isMergedBackgroundCompletionPlaceholder(
  message: unknown,
): boolean {
  if (!message || typeof message !== 'object') return false;
  const result = message as {
    type?: unknown;
    subtype?: unknown;
    num_turns?: unknown;
    result?: unknown;
    origin?: { kind?: unknown } | null;
  };
  return (
    result.type === 'result' &&
    result.subtype === 'success' &&
    result.num_turns === 0 &&
    result.origin?.kind === 'task-notification' &&
    (typeof result.result !== 'string' || result.result.trim() === '')
  );
}

/**
 * SDK frames that may trail a Result without being Agent activity:
 * - `command_lifecycle`: the CLI reports the queue lifecycle of every
 *   uuid-stamped user message, and its `completed` frame follows the Result.
 * - `system` hook frames: Stop hooks settle before the Result, so a hook frame
 *   after it is a late async hook (e.g. an async SessionStart hook).
 * - `system/informational`: status lines and notices Claude Code 2.1.283+
 *   forwards (they were dropped before); a notice is not Agent activity.
 * They must neither invalidate a drain-ready Result candidate nor leave it
 * unscheduled, or the Result waits for the idle close.
 */
export function isSdkBookkeepingFrame(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const frame = message as { type?: unknown; subtype?: unknown };
  if (frame.type === 'command_lifecycle') return true;
  return (
    frame.type === 'system' &&
    (frame.subtype === 'hook_started' ||
      frame.subtype === 'hook_progress' ||
      frame.subtype === 'hook_response' ||
      frame.subtype === 'informational')
  );
}

/**
 * Tracks the protocol gap between "a background task is no longer live" and
 * "the main Agent has consumed that completion notification and finished its
 * follow-up turn".
 *
 * The SDK exposes both edge signals (task_started/task_notification) and a
 * replace-semantics background_tasks_changed level. Their relative ordering is
 * deliberately unspecified. A vanished task therefore creates a completion
 * debt; only notification-driven main-Agent activity followed by a result may
 * repay it.
 */
export class BackgroundTaskDrainTracker {
  private readonly pending = new Set<string>();
  private readonly completionDebts = new Set<string>();
  private readonly settledBeforeLevel = new Set<string>();
  private readonly notifiedTasks = new Set<string>();
  private readonly nonBlockingTasks = new Set<string>();
  private readonly knownBackgroundTasks = new Set<string>();
  private readonly quiescenceTaskIds = new Set<string>();
  private readonly notificationActivityTaskIds = new Set<string>();
  /**
   * Terminal edges which have not yet been classified as foreground or
   * background. They do not create durable debt by themselves, but force the
   * observed Result through the quiet-period gate so a late notification/level
   * can still classify the task before the input is committed.
   */
  private readonly provisionalTerminalTasks = new Set<string>();
  private hasLevelSignal = false;
  private notificationTurnActivity = false;
  private observedResult = false;

  taskStarted(taskId: string, blocking = true): void {
    if (!taskId) return;
    if (!blocking) {
      this.markNonBlocking(taskId);
      return;
    }
    if (!this.hasLevelSignal) this.pending.add(taskId);
    this.observedResult = false;
  }

  markNonBlocking(taskId: string): void {
    if (!taskId) return;
    this.nonBlockingTasks.add(taskId);
    this.pending.delete(taskId);
    this.completionDebts.delete(taskId);
    this.settledBeforeLevel.delete(taskId);
    this.notifiedTasks.delete(taskId);
    this.notificationActivityTaskIds.delete(taskId);
    this.quiescenceTaskIds.delete(taskId);
    this.provisionalTerminalTasks.delete(taskId);
  }

  /** Clear per-task drain state when an SDK task ID starts a fresh run_id. */
  resetTask(taskId: string): void {
    if (!taskId) return;
    this.nonBlockingTasks.delete(taskId);
    this.knownBackgroundTasks.delete(taskId);
    this.pending.delete(taskId);
    this.completionDebts.delete(taskId);
    this.settledBeforeLevel.delete(taskId);
    this.notifiedTasks.delete(taskId);
    this.notificationActivityTaskIds.delete(taskId);
    this.quiescenceTaskIds.delete(taskId);
    this.provisionalTerminalTasks.delete(taskId);
  }

  markBackground(taskId: string): void {
    if (!taskId || this.nonBlockingTasks.has(taskId)) return;
    this.knownBackgroundTasks.add(taskId);
    this.quiescenceTaskIds.add(taskId);
    if (this.provisionalTerminalTasks.has(taskId)) {
      this.establishCompletionDebt(taskId);
    }
  }

  /**
   * A terminal task_updated is sufficient to remove a foreground task from
   * the live set. It creates a completion debt only when a level signal has
   * already proven that this was background work.
   */
  taskTerminal(taskId: string): void {
    if (!taskId || this.nonBlockingTasks.has(taskId)) {
      this.pending.delete(taskId);
      return;
    }
    this.pending.delete(taskId);
    if (this.knownBackgroundTasks.has(taskId)) {
      this.establishCompletionDebt(taskId);
    } else {
      this.provisionalTerminalTasks.add(taskId);
      this.quiescenceTaskIds.add(taskId);
    }
  }

  taskNotification(taskId: string): void {
    if (!taskId || this.nonBlockingTasks.has(taskId)) {
      this.pending.delete(taskId);
      return;
    }
    this.quiescenceTaskIds.add(taskId);
    this.knownBackgroundTasks.add(taskId);
    this.provisionalTerminalTasks.delete(taskId);
    if (!this.hasLevelSignal) this.pending.delete(taskId);
    if (!this.settledBeforeLevel.has(taskId)) {
      this.establishCompletionDebt(taskId);
    }
    this.notifiedTasks.add(taskId);
  }

  /**
   * Replace-semantics level update. The first level establishes authority and
   * intentionally does not infer disappearance from earlier task_started
   * edges, because those edges also include foreground Tasks.
   */
  replaceBackgroundTasks(taskIds: readonly string[]): boolean {
    const next = new Set(
      taskIds.filter((taskId) => !this.nonBlockingTasks.has(taskId)),
    );
    for (const taskId of next) {
      this.markBackground(taskId);
    }

    if (!this.hasLevelSignal) {
      this.pending.clear();
      for (const taskId of next) this.pending.add(taskId);
      this.hasLevelSignal = true;
      this.observedResult = false;
      return this.canCompleteObservedResult();
    }

    for (const taskId of this.pending) {
      if (next.has(taskId)) continue;
      if (this.settledBeforeLevel.delete(taskId)) continue;
      this.establishCompletionDebt(taskId);
    }
    this.pending.clear();
    for (const taskId of next) this.pending.add(taskId);
    return this.canCompleteObservedResult();
  }

  /**
   * Records activity belonging to the notification-driven main-Agent turn.
   * An unscoped activity snapshot may repay several task debts with one result.
   */
  notificationActivityObserved(taskId?: string): void {
    if (taskId !== undefined) {
      if (this.notifiedTasks.has(taskId) && this.completionDebts.has(taskId)) {
        this.notificationTurnActivity = true;
        this.notificationActivityTaskIds.add(taskId);
      }
      return;
    }
    if (this.completionDebts.size === 0) return;
    this.notificationTurnActivity = true;
    for (const pendingDebt of this.completionDebts) {
      this.notificationActivityTaskIds.add(pendingDebt);
    }
  }

  /**
   * Consume a result boundary. A result without notification activity cannot
   * repay completion debt, which prevents an older result racing with
   * task_notification from prematurely completing the user input.
   */
  resultObserved(originKind?: string): boolean {
    if (originKind === 'task-notification' || this.notificationTurnActivity) {
      const observed = [...this.notificationActivityTaskIds].filter((taskId) =>
        this.completionDebts.has(taskId),
      );
      const repaid =
        observed.length > 0
          ? observed
          : originKind === 'task-notification'
            ? [
                this.completionDebts.values().next().value as
                  | string
                  | undefined,
              ].filter((taskId): taskId is string => taskId !== undefined)
            : [];
      for (const taskId of repaid) {
        this.completionDebts.delete(taskId);
        this.notifiedTasks.delete(taskId);
        if (this.pending.has(taskId)) this.settledBeforeLevel.add(taskId);
      }
    }
    this.notificationTurnActivity = false;
    this.notificationActivityTaskIds.clear();
    this.observedResult = true;
    return this.canCompleteObservedResult();
  }

  /**
   * A merged-completion placeholder stands for one queued notification whose
   * reply is the shared call's final Result. It settles that notification's
   * debt as its own Result did before the calls were merged, so completion
   * accounting still balances when no activity can be attributed; but it is
   * never a completion boundary, because the shared call has not run yet.
   */
  placeholderResultObserved(): void {
    this.resultObserved('task-notification');
    this.observedResult = false;
  }

  /**
   * Any main-Agent/notification activity after a candidate result invalidates
   * that boundary. A later result must establish a fresh completion candidate.
   */
  invalidateObservedResult(): void {
    this.observedResult = false;
  }

  /**
   * `shouldQuery:false` means the notification is transcript-only: no
   * assistant Result will follow to repay its debt. Accept the already
   * observed boundary and let an authoritative empty level (if one exists)
   * perform the remaining live-set reconciliation.
   */
  notificationWillNotQuery(): void {
    for (const taskId of this.notifiedTasks) {
      this.completionDebts.delete(taskId);
      if (this.pending.has(taskId)) this.settledBeforeLevel.add(taskId);
      this.notificationActivityTaskIds.delete(taskId);
      if (!this.pending.has(taskId)) this.quiescenceTaskIds.delete(taskId);
    }
    this.notifiedTasks.clear();
    this.notificationTurnActivity = false;
    this.observedResult = true;
  }

  /** Forget quiet-period-only classifications after the candidate is sealed. */
  commitObservedResult(): void {
    if (!this.canCompleteObservedResult()) return;
    for (const taskId of [...this.quiescenceTaskIds]) {
      if (
        this.pending.has(taskId) ||
        this.completionDebts.has(taskId) ||
        this.notifiedTasks.has(taskId)
      ) {
        continue;
      }
      this.quiescenceTaskIds.delete(taskId);
      this.provisionalTerminalTasks.delete(taskId);
      this.knownBackgroundTasks.delete(taskId);
      this.settledBeforeLevel.delete(taskId);
    }
  }

  canCompleteObservedResult(): boolean {
    return (
      this.observedResult &&
      this.pending.size === 0 &&
      this.completionDebts.size === 0
    );
  }

  get pendingBlockingCount(): number {
    return this.pending.size;
  }

  get completionDebtCount(): number {
    return this.completionDebts.size;
  }

  get requiresQuiescence(): boolean {
    return this.quiescenceTaskIds.size > 0;
  }

  private establishCompletionDebt(taskId: string): void {
    if (this.nonBlockingTasks.has(taskId)) return;
    this.provisionalTerminalTasks.delete(taskId);
    this.quiescenceTaskIds.add(taskId);
    this.completionDebts.add(taskId);
    this.observedResult = false;
  }
}

/**
 * Delays a drain-ready result for a short quiet period. Every later SDK frame
 * cancels the candidate; callers must schedule again at a newer result (or a
 * late authoritative empty level).
 */
export class QuiescentResultGate {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly quiescenceMs: number) {}

  schedule(onQuiescent: () => void): void {
    this.activityObserved();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      onQuiescent();
    }, this.quiescenceMs);
  }

  activityObserved(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.activityObserved();
  }
}

/**
 * Hard deadline for a Result withheld solely by protocol completion debt.
 * Re-observing the same debt never extends the original boundary; otherwise a
 * stream of unrelated SDK frames could postpone terminal recovery forever.
 */
export class BackgroundProtocolDebtWatchdog {
  private armedAt: number | undefined;

  arm(now: number = Date.now()): number {
    this.armedAt ??= now;
    return this.armedAt;
  }

  clear(): void {
    this.armedAt = undefined;
  }

  isExpired(timeoutMs: number, now: number = Date.now()): boolean {
    return this.armedAt !== undefined && now - this.armedAt >= timeoutMs;
  }

  remainingMs(timeoutMs: number, now: number = Date.now()): number {
    if (this.armedAt === undefined) return timeoutMs;
    return Math.max(0, timeoutMs - (now - this.armedAt));
  }

  get isArmed(): boolean {
    return this.armedAt !== undefined;
  }
}

/**
 * Tracks whether the input currently owning Runner output has crossed a
 * healthy, durable result boundary.
 *
 * A warm query can publish A and then admit B without restarting the SDK
 * stream. The state must return to false as soon as B becomes current; an
 * exception after that point belongs to B and cannot be downgraded merely
 * because A emitted a result earlier.
 */
export class DurableInputTurnCompletion {
  private completed = false;

  activateInput(): void {
    this.completed = false;
  }

  publishResult(inputTurnCompleted: boolean, hasPendingTurns: boolean): void {
    this.completed = inputTurnCompleted && !hasPendingTurns;
  }

  get isCompleted(): boolean {
    return this.completed;
  }
}

export interface IncompleteQueryExitState {
  emitOutput: boolean;
  closedDuringQuery: boolean;
  interruptedDuringQuery: boolean;
  hasPendingTurns: boolean;
  durableInputTurnCompleted: boolean;
}

/**
 * A clean SDK iterator EOF is not a healthy Runner terminal while an accepted
 * input still lacks a durable result. Escalating it lets the host replay from
 * its durable cursor instead of leaving the query warm and silently replacing
 * the unacknowledged input when the next IPC message arrives.
 */
export function shouldFailIncompleteQueryExit(
  state: IncompleteQueryExitState,
): boolean {
  return (
    state.emitOutput &&
    !state.closedDuringQuery &&
    !state.interruptedDuringQuery &&
    state.hasPendingTurns &&
    !state.durableInputTurnCompleted
  );
}

/** The longest interval between keepalives while a result is held. */
const BACKGROUND_HOLD_KEEPALIVE_MAX_INTERVAL_MS = 5 * 60_000;

/**
 * How often a held result tells the host it is alive: three times within the
 * shortest silence the host tolerates (`ContainerInput.hostIdleCloseMs`, its
 * idle close; the process watchdog is never shorter), and at least every five
 * minutes. Null when the host did not say: an older host has no use for the
 * keepalive frame, so none is sent.
 */
export function backgroundHoldKeepaliveIntervalMs(
  hostIdleCloseMs: number | undefined,
): number | null {
  if (
    typeof hostIdleCloseMs !== 'number' ||
    !Number.isFinite(hostIdleCloseMs) ||
    hostIdleCloseMs <= 0
  ) {
    return null;
  }
  return Math.max(
    1_000,
    Math.min(
      BACKGROUND_HOLD_KEEPALIVE_MAX_INTERVAL_MS,
      Math.floor(hostIdleCloseMs / 3),
    ),
  );
}

/**
 * Keeps the host's idle close and process watchdog off while a result is held
 * for background work. A held result emits nothing until the work settles, and
 * a sub-agent waiting on the network or a long command is silent too; the host
 * would read that silence as a hung runner and close it with its tasks.
 *
 * The hold runs from the first held result to the next result that holds
 * nothing (or the end of the query attempt), as the host counts it
 * (GroupQueue.markRunnerBackgroundHold). Ticks stop once no background task is
 * live, and for good `maxMs` after the hold began, so a task that never ends
 * still lets the runner go silent and the host close it; the host's stuck
 * recovery defers for the same bound. A hold that ends and comes back counts
 * from its own start.
 */
export class BackgroundHoldKeepalive {
  private timer: ReturnType<typeof setInterval> | undefined;
  private heldSince: number | null = null;

  constructor(
    private readonly options: {
      /** Null sends no keepalive at all. */
      intervalMs: number | null;
      maxMs: number;
      pendingCount: () => number;
      onTick: () => void;
      now?: () => number;
    },
  ) {}

  /** A result was published while background work holds it. */
  hold(): void {
    const intervalMs = this.options.intervalMs;
    if (intervalMs === null) return;
    const now = this.now();
    this.heldSince ??= now;
    if (this.timer || now - this.heldSince >= this.options.maxMs) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  /** A result holds nothing any more, or the query attempt ended. */
  release(): void {
    this.clearTimer();
    this.heldSince = null;
  }

  get running(): boolean {
    return this.timer !== undefined;
  }

  private tick(): void {
    if (
      this.options.pendingCount() <= 0 ||
      this.now() - (this.heldSince ?? 0) >= this.options.maxMs
    ) {
      // The hold itself lasts until a result says so; only the ticks stop.
      this.clearTimer();
      return;
    }
    this.options.onTick();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
