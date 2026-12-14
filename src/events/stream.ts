/**
 * The per-session ordered event stream (issue #7).
 *
 * Publishing is the only write path: it stamps the payload with a local sequence
 * number and an ISO timestamp, appends it to one bounded ring, records whatever
 * the ring had to drop as a loss range, and resolves the waits that now match. Consumer code is never called from `publish` — a consumer reads by
 * cursor or awaits a wait — so a slow MCP client cannot apply backpressure to the
 * child's stdout reader (S5).
 *
 * The stream reports observations, never conclusions: it stores the `task`
 * observations it is given and never derives one itself (`docs/architecture.md`
 * §7).
 */
import { EventsError } from './errors.js';
import { EventRing } from './ring.js';
import {
  DEFAULT_EVENT_CAPACITY,
  DEFAULT_MAX_WAITERS,
  DEFAULT_PROTECTED_DIALOGS,
  DEFAULT_READ_LIMIT,
  DEFAULT_WAIT_TIMEOUT_MS,
} from './types.js';
import type {
  EventsLog,
  LossRange,
  PendingDialog,
  SessionEvent,
  SessionEventKind,
  SessionEventPage,
  SessionEventPayload,
  SessionEventQuery,
  SessionEventStatus,
  TaskRunObservation,
  WaitOutcome,
  WaitQuery,
  WaitResult,
  WaitTarget,
} from './types.js';
import { lostWithin, matchesTarget } from './wait.js';

/** How many loss ranges one status keeps; older ranges are merged into the newest. */
const MAX_LOSS_RANGES = 32;

/** A logger that does nothing: the module is silent unless a caller opts in. */
const SILENT_LOG: EventsLog = () => {
  // Intentionally empty: without a sink there is nothing to write to, and
  // `docs/architecture.md` §5 forbids falling back to the server's stderr.
};

/** Construction input for one session's stream (D6: every bound is an option). */
export interface SessionEventStreamOptions {
  readonly sessionId: string;
  /** Events retained before the oldest are dropped; at least 4. */
  readonly capacity?: number;
  /** Dialog events protected from eviction; `0` disables protection (D3). */
  readonly protectedDialogs?: number;
  readonly maxWaiters?: number;
  /** Injectable clock, so sequence/timestamp ordering is deterministic in tests. */
  readonly now?: () => number;
  readonly log?: EventsLog;
}

/** The pieces one resolution needs; kept in one object so the builder stays readable. */
interface WaitResolution {
  readonly outcome: WaitOutcome;
  readonly events: readonly SessionEvent[];
  readonly since: number;
  readonly startedAt: number;
  readonly lost: readonly LossRange[];
}

/** One registered wait, until it resolves. */
interface Waiter {
  readonly id: number;
  readonly target: WaitTarget;
  readonly since: number;
  readonly limit: number;
  readonly collected: SessionEvent[];
  readonly startedAt: number;
  readonly resolve: (result: WaitResult) => void;
  timer: NodeJS.Timeout | null;
  detachAbort: (() => void) | null;
  settled: boolean;
}

/** The per-session ordered event stream. */
export class SessionEventStream {
  readonly sessionId: string;
  readonly #ring: EventRing;
  readonly #maxWaiters: number;
  readonly #now: () => number;
  readonly #log: EventsLog;
  readonly #waiters = new Map<number, Waiter>();
  readonly #losses: LossRange[] = [];
  /** Retirements that must outlive their ring event while the request is retained. */
  readonly #retiredDialogs = new Set<string>();
  #lastSeq = 0;
  #dropped = 0;
  #droppedCritical = 0;
  #nextWaiterId = 1;
  #closed = false;
  #closeReason: string | null = null;
  #task: TaskRunObservation;

  constructor(options: SessionEventStreamOptions) {
    const capacity = options.capacity ?? DEFAULT_EVENT_CAPACITY;
    const protectedDialogs = options.protectedDialogs ?? DEFAULT_PROTECTED_DIALOGS;
    const maxWaiters = options.maxWaiters ?? DEFAULT_MAX_WAITERS;
    if (!Number.isInteger(capacity) || capacity < 4) {
      throw new EventsError(
        'invalid_bound',
        `capacity must be an integer of at least 4, received ${String(capacity)}`,
      );
    }
    if (!Number.isInteger(protectedDialogs) || protectedDialogs < 0) {
      throw new EventsError(
        'invalid_bound',
        `protectedDialogs must be a non-negative integer, received ${String(protectedDialogs)}`,
      );
    }
    if (!Number.isInteger(maxWaiters) || maxWaiters < 1) {
      throw new EventsError(
        'invalid_bound',
        `maxWaiters must be a positive integer, received ${String(maxWaiters)}`,
      );
    }
    this.sessionId = options.sessionId;
    this.#ring = new EventRing(capacity, protectedDialogs);
    this.#maxWaiters = maxWaiters;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? SILENT_LOG;
    this.#task = {
      runId: null,
      state: 'none',
      evidence: null,
      terminal: false,
      at: this.#iso(),
      seq: null,
    };
  }

  /** The newest sequence number this stream assigned; `0` before the first event. */
  get lastSeq(): number {
    return this.#lastSeq;
  }

  /** True once {@link SessionEventStream.close} ran; no further events are appended. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Appends one normalized observation.
   *
   * Returns the stored event, so a caller can cite the sequence number it will
   * later use as a cursor. A loss record that this publish required is appended
   * first, which is why it carries the lower sequence number.
   */
  publish(payload: SessionEventPayload): SessionEvent {
    if (this.#closed) {
      throw new EventsError(
        'stream_closed',
        `cannot append a ${payload.kind} event to the closed stream of session ${this.sessionId}`,
      );
    }
    // Make room for the new event; whatever had to go is reported as one loss
    // range rather than as a stored marker, so cursors count observations only.
    const evictions = this.#ring.reserve(1);
    const evicted = evictions.flatMap((eviction) => eviction.events);
    if (evicted.length > 0) {
      const critical = evictions.some((eviction) => eviction.critical);
      this.#recordEviction(evicted, critical);
    }
    const event = this.#stamp(payload);
    this.#ring.push(event, { protect: payload.kind === 'dialog_requested' });
    this.#track(event);
    this.#notify(event);
    return event;
  }

  /** Appends every payload in order; returns the stored events. */
  publishAll(payloads: readonly SessionEventPayload[]): readonly SessionEvent[] {
    return payloads.map((payload) => this.publish(payload));
  }

  /** Marks a dialog as no longer pending (issue #6 supplies the answer path). */
  retireDialog(dialogId: string): SessionEvent {
    return this.publish({ kind: 'dialog_retired', dialogId });
  }

  /**
   * Reads one ordered page of retained events.
   *
   * Any dropped event after the cursor is reported explicitly: the page is
   * marked `truncated` and carries the lost ranges the caller skipped (S4), even
   * when a protected older event remains at the head of the ring. It never
   * silently starts from retained history as if the caller had asked for that.
   */
  read(query: SessionEventQuery = {}): SessionEventPage {
    const after = query.after ?? 0;
    if (!Number.isInteger(after) || after < 0) {
      throw new EventsError(
        'invalid_query',
        `cursor must be a non-negative integer, received ${String(after)}`,
      );
    }
    const limit = query.limit ?? DEFAULT_READ_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new EventsError(
        'invalid_query',
        `limit must be a positive integer, received ${String(limit)}`,
      );
    }
    const kinds = query.kinds === undefined ? null : new Set<SessionEventKind>(query.kinds);
    const matching = this.#ring
      .since(after)
      .filter((event) => kinds === null || kinds.has(event.kind));
    const events = matching.slice(0, limit);
    const last = events.at(-1);
    const firstSeq = this.#ring.firstSeq;
    const lost = this.#windowLosses(after);
    return {
      sessionId: this.sessionId,
      events,
      cursor: last === undefined ? after : last.seq,
      firstSeq,
      lastSeq: this.#lastSeq,
      truncated:
        lost.length > 0 || (firstSeq === null ? this.#lastSeq > after : firstSeq > after + 1),
      lost,
      status: this.status(),
    };
  }

  /** The derived, latest-known view: counters, pending dialogs, task observation. */
  status(): SessionEventStatus {
    return {
      sessionId: this.sessionId,
      closed: this.#closed,
      closeReason: this.#closeReason,
      capacity: this.#ring.capacity,
      retained: this.#ring.size,
      firstSeq: this.#ring.firstSeq,
      lastSeq: this.#lastSeq,
      dropped: this.#dropped,
      droppedCritical: this.#droppedCritical,
      losses: [...this.#losses],
      pendingDialogs: this.#pendingDialogs(),
      waiters: this.#waiters.size,
      task: this.#task,
    };
  }

  /**
   * Waits for a matching event, without busy polling (S8).
   *
   * Resolution order is deliberate:
   * 1. an event already retained after `since` resolves immediately;
   * 2. otherwise a cursor whose unseen history includes a dropped range resolves
   *    `cursor_lost` rather than pretending nothing matched;
   * 3. otherwise the wait registers and resolves on a future match, on timeout,
   *    on cancellation, or when the stream closes.
   */
  wait(query: WaitQuery): Promise<WaitResult> {
    const since = query.since ?? this.#lastSeq;
    if (!Number.isInteger(since) || since < 0) {
      throw new EventsError(
        'invalid_query',
        `since must be a non-negative integer, received ${String(since)}`,
      );
    }
    const limit = query.limit ?? 1;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new EventsError(
        'invalid_query',
        `limit must be a positive integer, received ${String(limit)}`,
      );
    }
    const timeoutMs = query.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new EventsError(
        'invalid_query',
        `timeoutMs must be a finite non-negative number, received ${String(timeoutMs)}`,
      );
    }
    const startedAt = this.#now();
    const pending = this.#scanPending(query.target, since);
    if (pending.length >= limit) {
      return Promise.resolve(
        this.#result({
          outcome: 'matched',
          events: pending.slice(0, limit),
          since,
          startedAt,
          lost: [],
        }),
      );
    }
    const lost = this.#windowLosses(since);
    if (lost.length > 0) {
      return Promise.resolve(
        this.#result({ outcome: 'cursor_lost', events: pending, since, startedAt, lost }),
      );
    }
    if (this.#closed) {
      return Promise.resolve(
        this.#result({ outcome: 'closed', events: pending, since, startedAt, lost: [] }),
      );
    }
    if (timeoutMs === 0) {
      return Promise.resolve(
        this.#result({ outcome: 'timeout', events: pending, since, startedAt, lost: [] }),
      );
    }
    if (this.#waiters.size >= this.#maxWaiters) {
      throw new EventsError(
        'waiter_limit',
        `session ${this.sessionId} already holds ${String(this.#waiters.size)} waits`,
      );
    }
    return new Promise<WaitResult>((resolve) => {
      const waiter: Waiter = {
        id: this.#nextWaiterId,
        target: query.target,
        since,
        limit,
        collected: [...pending],
        startedAt,
        resolve,
        timer: null,
        detachAbort: null,
        settled: false,
      };
      this.#nextWaiterId += 1;
      this.#waiters.set(waiter.id, waiter);
      if (waiter.collected.length >= waiter.limit) {
        this.#settle(waiter, 'matched');
        return;
      }
      waiter.timer = setTimeout(() => {
        this.#settle(waiter, 'timeout');
      }, timeoutMs);
      // A pending observation must not keep the server alive on its own; the MCP
      // request that awaits it does (architecture §8.2).
      waiter.timer.unref();
      const signal = query.signal;
      if (signal !== undefined) {
        if (signal.aborted) {
          this.#settle(waiter, 'aborted');
          return;
        }
        const onAbort = (): void => {
          this.#settle(waiter, 'aborted');
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.detachAbort = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }
    });
  }

  /**
   * Closes the stream: retires every pending wait with `closed`.
   *
   * Retained events stay readable, because a closed stream is still evidence of
   * what was observed before the session ended.
   */
  close(reason = 'closed'): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#closeReason = reason;
    for (const waiter of [...this.#waiters.values()]) {
      this.#settle(waiter, 'closed');
    }
  }

  /** The retained events after `since` that already satisfy the target (S8). */
  #scanPending(target: WaitTarget, since: number): readonly SessionEvent[] {
    if (target.kind === 'dialog_pending') {
      const pending = new Set(
        this.#pendingDialogs().map((dialog) => `${dialog.dialogId ?? ''}#${String(dialog.seq)}`),
      );
      return this.#ring
        .since(since)
        .filter(
          (event) =>
            event.kind === 'dialog_requested' &&
            pending.has(`${event.dialogId ?? ''}#${String(event.seq)}`),
        );
    }
    return this.#ring.since(since).filter((event) => matchesTarget(target, event));
  }

  /** The dialog requests still held, applying retirement tombstones in event order. */
  #pendingDialogs(): readonly PendingDialog[] {
    const pending = new Map<string, PendingDialog>();
    for (const event of this.#ring.all()) {
      if (event.kind === 'dialog_requested') {
        if (event.dialogId !== null && this.#retiredDialogs.has(event.dialogId)) {
          continue;
        }
        pending.set(event.dialogId ?? `#${String(event.seq)}`, {
          dialogId: event.dialogId,
          method: event.method,
          seq: event.seq,
          at: event.at,
        });
      } else if (event.kind === 'dialog_retired') {
        pending.delete(event.dialogId);
      }
    }
    return [...pending.values()];
  }

  /** Records one eviction as loss accounting and retires the waits it strands (S7). */
  #recordEviction(evicted: readonly SessionEvent[], critical: boolean): void {
    const sequences = evicted.map((event) => event.seq);
    const from = Math.min(...sequences);
    const to = Math.max(...sequences);
    const count = evicted.length;
    this.#dropped += count;
    if (critical) {
      this.#droppedCritical += count;
    }
    this.#recordLoss({ from, to, count, critical });
    this.#pruneRetiredDialogs();
    this.#log(
      critical ? 'error' : 'warn',
      `session ${this.sessionId} dropped ${String(count)} retained event(s) ${String(from)}-${String(to)}`,
    );
    for (const waiter of [...this.#waiters.values()]) {
      // A wait that started before the dropped range can no longer be answered
      // honestly, so it is told what it lost instead of waiting for a match that
      // may already have been discarded.
      if (to > waiter.since) {
        this.#settle(waiter, 'cursor_lost', [{ from, to, count, critical }]);
      }
    }
  }

  /** Merges one dropped range into the bounded loss history. */
  #recordLoss(range: LossRange): void {
    const last = this.#losses.at(-1);
    if (last !== undefined && last.to + 1 === range.from && last.critical === range.critical) {
      this.#losses.pop();
      this.#losses.push({
        from: last.from,
        to: range.to,
        count: last.count + range.count,
        critical: range.critical,
      });
      return;
    }
    this.#losses.push(range);
    if (this.#losses.length > MAX_LOSS_RANGES) {
      this.#losses.shift();
    }
  }

  /** The lost ranges inside the window this caller cannot observe. */
  #windowLosses(since: number): readonly LossRange[] {
    return lostWithin(this.#losses, since, this.#lastSeq);
  }

  /** Tracks dialog retirements beyond their ring event and the latest task observation. */
  #track(event: SessionEvent): void {
    if (event.kind === 'dialog_requested') {
      if (event.dialogId !== null) {
        this.#retiredDialogs.delete(event.dialogId);
      }
      return;
    }
    if (event.kind === 'dialog_retired') {
      const requestRetained = this.#ring
        .all()
        .some(
          (retained) =>
            retained.kind === 'dialog_requested' && retained.dialogId === event.dialogId,
        );
      if (requestRetained) {
        this.#retiredDialogs.add(event.dialogId);
      }
      return;
    }
    if (event.kind !== 'task') {
      return;
    }
    this.#task = {
      runId: event.runId,
      state: event.state,
      evidence: event.evidence,
      terminal: event.terminal,
      at: event.at,
      seq: event.seq,
    };
  }

  /** Keeps retirement tombstones bounded to requests still present in the ring. */
  #pruneRetiredDialogs(): void {
    if (this.#retiredDialogs.size === 0) {
      return;
    }
    const retainedIds = new Set(
      this.#ring
        .all()
        .flatMap((event) =>
          event.kind === 'dialog_requested' && event.dialogId !== null ? [event.dialogId] : [],
        ),
    );
    for (const dialogId of this.#retiredDialogs) {
      if (!retainedIds.has(dialogId)) {
        this.#retiredDialogs.delete(dialogId);
      }
    }
  }

  /** Resolves every wait the newly published event satisfies. */
  #notify(event: SessionEvent): void {
    for (const waiter of [...this.#waiters.values()]) {
      if (event.seq <= waiter.since || !matchesTarget(waiter.target, event)) {
        continue;
      }
      waiter.collected.push(event);
      if (waiter.collected.length >= waiter.limit) {
        this.#settle(waiter, 'matched');
      }
    }
  }

  /** Resolves one waiter exactly once and releases its timer and abort listener. */
  #settle(waiter: Waiter, outcome: WaitOutcome, lost: readonly LossRange[] = []): void {
    if (waiter.settled) {
      return;
    }
    waiter.settled = true;
    this.#waiters.delete(waiter.id);
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.detachAbort !== null) {
      waiter.detachAbort();
      waiter.detachAbort = null;
    }
    waiter.resolve(
      this.#result({
        outcome,
        events: waiter.collected,
        since: waiter.since,
        startedAt: waiter.startedAt,
        lost,
      }),
    );
  }

  /** Builds one wait result; the cursor never advances past delivered events. */
  #result(resolution: WaitResolution): WaitResult {
    const last = resolution.events.at(-1);
    return {
      outcome: resolution.outcome,
      sessionId: this.sessionId,
      events: resolution.events,
      cursor: last === undefined ? resolution.since : last.seq,
      status: this.status(),
      lost: resolution.lost,
      elapsedMs: this.#now() - resolution.startedAt,
    };
  }

  /** Assigns the next local sequence number and timestamp. */
  #stamp<T extends SessionEventPayload>(payload: T): SessionEvent & { readonly kind: T['kind'] } {
    this.#lastSeq += 1;
    return { ...payload, seq: this.#lastSeq, at: this.#iso() };
  }

  /** The current clock reading as an ISO timestamp. */
  #iso(): string {
    return new Date(this.#now()).toISOString();
  }
}

/** Creates one session's stream; the sugar exists so callers import one symbol. */
export function createSessionEventStream(options: SessionEventStreamOptions): SessionEventStream {
  return new SessionEventStream(options);
}
