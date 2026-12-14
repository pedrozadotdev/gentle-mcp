/**
 * The per-session ordered event stream (issue #7).
 *
 * Publishing is the only write path: it stamps the payload with a local sequence
 * number and an ISO timestamp, appends it to one bounded ring, records whatever
 * the ring had to drop as a loss range, and resolves the waits that now match. Consumer code is never called from `publish` — a consumer reads by
 * cursor or awaits a wait — so a slow MCP client cannot apply backpressure to the
 * child's stdout reader (S5).
 *
 * The stream reports observations, never conclusions. Task state is derived in one
 * place: {@link SessionEventStream.trackTask} hands the evidence to the reducer in
 * `./lifecycle.ts` and stores what it returns, so every bridge advances the same
 * observation and a session that never reported completion stays `unknown`
 * (`docs/architecture.md` §6.2, §7).
 */
import { EventsError } from './errors.js';
import { applyTaskEvidence, initialTaskObservation } from './lifecycle.js';
import { EventRing, type RingEviction } from './ring.js';
import {
  DEFAULT_EVENT_CAPACITY,
  DEFAULT_MAX_WAITERS,
  DEFAULT_PROTECTED_DIALOGS,
  DEFAULT_READ_LIMIT,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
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
  TaskEvidence,
  TaskRunObservation,
  WaitOutcome,
  WaitQuery,
  WaitResult,
  WaitTarget,
} from './types.js';
import { lostWithin, matchesTarget } from './wait.js';

/**
 * How many loss ranges one status keeps.
 *
 * The bound is on memory, not on truth: once the history is full the lowest sequence
 * ranges are forgotten, `#forgottenThrough` records how far they reached, and the
 * cumulative counters stay exact (S4, S7).
 */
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
  /**
   * The highest sequence number whose loss range the bounded loss history forgot.
   *
   * `0` until a range is discarded, and monotone afterwards, so it names the
   * boundary between what this stream can still describe and what it only counts
   * (`docs/architecture.md` §6.1). A cursor at or after it can be served a complete
   * loss list; a cursor before it cannot, and must never be told otherwise (S4).
   */
  #forgottenThrough = 0;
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
    this.#task = initialTaskObservation(this.#iso());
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
    // Make room for the new event; whatever had to go is reported as loss ranges
    // rather than as stored markers, so cursors count observations only.
    const evictions = this.#ring.reserve(1);
    if (evictions.length > 0) {
      this.#recordEviction(evictions);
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
   * Applies one piece of task evidence to the observation this stream owns (S11).
   *
   * The stream is the one place task state lives, so every bridge — the attached
   * session, the command plane — advances the same observation and a run cannot
   * diverge between two copies. Evidence that changes nothing publishes nothing: a
   * child that stays busy is one `task` event, not one per frame
   * (`docs/architecture.md` §6.2).
   *
   * `seq` is the sequence number of the event that delivered the evidence, which is
   * what names the run a `prompt_accepted` starts. It is not the sequence number the
   * `task` event itself receives: that one is assigned at publish time, and the
   * returned observation carries it, so a caller can compare the result with
   * {@link SessionEventStream.status} and cite the event it can read back. A caller
   * with no sequence to cite falls back to the newest sequence this stream assigned,
   * so a run id never depends on process-global state and two streams cannot
   * influence each other's identity.
   *
   * Returns `null` when the evidence changed nothing. Evidence that arrives after
   * {@link SessionEventStream.close} is stored and returned but never published: the
   * observation stays current, while no history may grow past the session's end.
   */
  trackTask(evidence: TaskEvidence, seq: number | null = null): TaskRunObservation | null {
    const observed = seq ?? this.#lastSeq;
    const next = applyTaskEvidence(this.#task, {
      evidence,
      at: this.#iso(),
      seq: observed,
    });
    if (next === null) {
      return null;
    }
    this.#task = next;
    if (!this.#closed) {
      this.publish({
        kind: 'task',
        runId: next.runId,
        state: next.state,
        evidence: next.evidence,
        terminal: next.terminal,
      });
    }
    return this.#task;
  }

  /**
   * Reads one ordered page of retained events.
   *
   * Any dropped event after the cursor is reported explicitly: the page is
   * marked `truncated` and carries the lost ranges the caller skipped (S4), even
   * when a protected older event remains at the head of the ring. It never
   * silently starts from retained history as if the caller had asked for that.
   *
   * A cursor older than the bounded loss history is the one case the stream cannot
   * describe: `lost` then lists only the ranges it still remembers and
   * `lostComplete` is `false`, so the page says what it no longer knows instead of
   * presenting a partial loss list as the whole of what was dropped.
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
        lost.length > 0 ||
        (firstSeq === null ? this.#lastSeq > after : firstSeq > after + 1) ||
        this.#forgottenThrough > after,
      lost,
      lostComplete: this.#forgottenThrough <= after,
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
      lossesComplete: this.#forgottenThrough === 0,
      lossesFrom: this.#losses.at(0)?.from ?? null,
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
    // A dialog the stream already holds is the condition a `dialog_pending` wait
    // asks about, so that target reads from the start of retained history unless
    // the caller names a cursor. Every other target defaults to "after everything
    // I have seen", which is what waiting for a future event means.
    const since = query.since ?? (query.target.kind === 'dialog_pending' ? 0 : this.#lastSeq);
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
    if (timeoutMs > MAX_WAIT_TIMEOUT_MS) {
      // Node clamps a longer delay to 1 ms, so accepting this would answer
      // `timeout` immediately for a caller that asked for a long wait.
      throw new EventsError(
        'invalid_query',
        `timeoutMs must be at most ${String(MAX_WAIT_TIMEOUT_MS)} ms, received ${String(timeoutMs)}`,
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

  /**
   * Records one eviction as loss accounting and retires the waits it strands (S7).
   *
   * Each contiguous run of dropped sequence numbers becomes its own
   * {@link LossRange}, because a retained event between two dropped ones is not lost
   * and a single `min..max` range would claim it was
   * (`docs/architecture.md` §6.1). A run is critical when it contains a dialog of
   * either kind — beyond the protection quota a dialog sits in an ordinary slot, and
   * losing it is still a dialog nobody can answer (S6) — or when the ring had to
   * give up a protected slot (D3).
   *
   * The runs are sorted by sequence number before anything is recorded or reported:
   * one eviction wave prefers unprotected slots, so a protected dialog can leave after
   * the newer records around it, and neither the history nor a wait's `lost` list may
   * inherit that order (S4).
   */
  #recordEviction(evictions: readonly RingEviction[]): void {
    // One wave, one classification: the runs are computed over every evicted event at
    // once, so two waves that take neighbours become one range, and each range is
    // critical only for the dialog events it actually contains. A protected dialog
    // taken alongside ordinary records must not lend its weight to them (S7, D3).
    const ranges = lossRanges(evictions.flatMap((eviction) => eviction.events));
    for (const range of ranges) {
      this.#dropped += range.count;
      if (range.critical) {
        this.#droppedCritical += range.count;
      }
      this.#recordLoss(range);
      this.#log(
        range.critical ? 'error' : 'warn',
        `session ${this.sessionId} dropped ${String(range.count)} retained event(s) ${String(range.from)}-${String(range.to)}`,
      );
    }
    this.#pruneRetiredDialogs();
    for (const waiter of [...this.#waiters.values()]) {
      // A wait that started before a dropped range can no longer be answered
      // honestly, so it is told what it lost instead of waiting for a match that
      // may already have been discarded.
      const lost = ranges.filter((range) => range.to > waiter.since);
      if (lost.length > 0) {
        this.#settle(waiter, 'cursor_lost', lost);
      }
    }
  }

  /**
   * Records one dropped range in the sequence-ordered loss history (S7).
   *
   * The history is ordered by sequence number, not by arrival: {@link EventRing}
   * evicts the oldest *unprotected* slot first (D3), so a protected dialog can outlive
   * newer records and be dropped after them. Inserting the range at its sequence
   * position is what lets {@link SessionEventStatus.losses} be walked forwards and
   * {@link SessionEventStatus.lossesFrom} name the earliest sequence range instead of
   * whichever range happened to arrive first.
   *
   * Only the immediate neighbours are merged, and only when they are contiguous and
   * carry the same weight: a gap means a retained event sat between the two drops, and
   * a span across it would report a readable event as lost (`docs/architecture.md`
   * §6.1), while joining a critical and an ordinary range would misdescribe the
   * dialogs inside it (S6, D3).
   */
  #recordLoss(range: LossRange): void {
    const at = this.#losses.findIndex((existing) => existing.from > range.from);
    if (at === -1) {
      this.#losses.push(range);
    } else {
      this.#losses.splice(at, 0, range);
    }
    this.#mergeNeighbours(at === -1 ? this.#losses.length - 1 : at);
    this.#forgetOldestRanges();
  }

  /**
   * Joins one range with its immediate predecessor and successor where allowed.
   *
   * The caller has already placed the range at `index`. Both sides are consulted
   * because joining the predecessor can make the result contiguous with the
   * successor: three dropped events whose middle one arrives last describe one run.
   */
  #mergeNeighbours(index: number): void {
    let at = index;
    const previous = this.#losses[at - 1];
    const current = this.#losses[at];
    if (previous !== undefined && current !== undefined && canMerge(previous, current)) {
      this.#losses.splice(at - 1, 2, joinRanges(previous, current));
      at -= 1;
    }
    const left = this.#losses[at];
    const successor = this.#losses[at + 1];
    if (left !== undefined && successor !== undefined && canMerge(left, successor)) {
      this.#losses.splice(at, 2, joinRanges(left, successor));
    }
  }

  /**
   * Drops the lowest sequence ranges while the history is over its bound.
   *
   * What leaves is named by its boundary rather than forgotten silently:
   * `#forgottenThrough` latches the highest sequence it discarded and never decreases,
   * so a cursor below it is told its loss list is incomplete instead of being offered
   * the remaining ranges as a complete replay — the H-1 defect. `dropped` and
   * `droppedCritical` stay exact and cumulative either way (S4, S7).
   */
  #forgetOldestRanges(): void {
    while (this.#losses.length > MAX_LOSS_RANGES) {
      const forgotten = this.#losses.shift();
      if (forgotten === undefined) {
        return;
      }
      this.#forgottenThrough = Math.max(this.#forgottenThrough, forgotten.to);
    }
    // A range can be recorded inside a region the history already declared
    // forgotten: the ring may evict an old protected dialog only after newer
    // records, and a merge can first shrink the history below its bound. Keeping
    // such a range would make `lossesFrom` report a sequence the completeness
    // flags already call unknowable, so it is absorbed into the forgotten
    // boundary instead. Its events stay counted in `dropped`/`droppedCritical`,
    // and the flags remain conservative: nothing below the boundary is ever
    // claimed to be known (S4, S7).
    while (this.#losses[0] !== undefined && this.#losses[0].from <= this.#forgottenThrough) {
      const absorbed = this.#losses.shift();
      if (absorbed === undefined) {
        return;
      }
      this.#forgottenThrough = Math.max(this.#forgottenThrough, absorbed.to);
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

  /**
   * Builds one wait result.
   *
   * The cursor is the caller's own `since`: a wait observes, it never advances a read
   * cursor, so resuming `read({ after: result.cursor })` still returns the events the
   * wait did not match. A match keeps its own `seq` inside `events`. `lostComplete`
   * says whether `lost` lists every range after that cursor, so a `cursor_lost` for a
   * cursor older than the bounded loss history is never mistaken for the whole gap.
   */
  #result(resolution: WaitResolution): WaitResult {
    return {
      outcome: resolution.outcome,
      sessionId: this.sessionId,
      events: resolution.events,
      cursor: resolution.since,
      status: this.status(),
      lost: resolution.lost,
      lostComplete: this.#forgottenThrough <= resolution.since,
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

/**
 * Whether losing this event is a critical loss.
 *
 * A dialog of either kind is critical even when its slot was not protected: beyond
 * the protection quota (D3) a dialog occupies an ordinary slot, and a controller that
 * never learns it arrived cannot answer it. Counting such a loss as ordinary would
 * hide exactly the observation the dialog contract exists to keep (S6).
 */
function isDialogEvent(event: SessionEvent): boolean {
  return event.kind === 'dialog_requested' || event.kind === 'dialog_retired';
}

/**
 * Whether two sequence-ordered ranges describe one unbroken run of the same weight.
 *
 * Both conditions matter: `previous.to + 1 === next.from` means no retained event sits
 * between them, so joining cannot claim an event that is still readable was lost, and
 * equal `critical` keeps the joined range's severity truthful (S6, D3).
 */
function areContiguous(previous: LossRange, next: LossRange): boolean {
  return previous.to + 1 === next.from && previous.critical === next.critical;
}

/** Two contiguous ranges of equal weight, as the one range they describe. */
function joinRanges(previous: LossRange, next: LossRange): LossRange {
  return {
    from: previous.from,
    to: next.to,
    count: previous.count + next.count,
    critical: previous.critical,
  };
}

/**
 * Whether two neighbouring ranges may become one.
 *
 * Contiguity is necessary but not sufficient: ranges carry one classification, so a
 * run of dialog losses and a run of ordinary losses must stay apart even when their
 * sequence numbers touch. Joining them would lend the dialog's weight to records that
 * were not dialogs (S7, D3) and make `droppedCritical` count events that were never
 * critical.
 */
function canMerge(left: LossRange, right: LossRange): boolean {
  return areContiguous(left, right) && left.critical === right.critical;
}

/**
 * Groups dropped events into one {@link LossRange} per contiguous run of one weight.
 *
 * Eviction can take seqs 2 and 4 while seq 3 stays retained, because seq 3 is a
 * protected dialog; one `2..4` range would then report an event the caller can still
 * read as lost (S4, S7). Runs are ordered by sequence number and carry only their own
 * events, so every range's `count` matches the sequence numbers it spans and
 * `dropped + retained = assigned` stays checkable (`docs/architecture.md` §6.1).
 */
function lossRanges(events: readonly SessionEvent[]): readonly LossRange[] {
  const sorted = [...events].sort((left, right) => left.seq - right.seq);
  const ranges: LossRange[] = [];
  for (const event of sorted) {
    const critical = isDialogEvent(event);
    const previous = ranges.at(-1);
    // A run continues only while the classification holds: a dialog and the ordinary
    // record beside it are lost together but they are not the same kind of loss, and
    // joining them would report the record as a dialog loss (P2, S7, D3).
    if (previous !== undefined && previous.to + 1 === event.seq && previous.critical === critical) {
      ranges.pop();
      ranges.push({
        from: previous.from,
        to: event.seq,
        count: previous.count + 1,
        critical,
      });
      continue;
    }
    ranges.push({ from: event.seq, to: event.seq, count: 1, critical });
  }
  return ranges;
}

/** Creates one session's stream; the sugar exists so callers import one symbol. */
export function createSessionEventStream(options: SessionEventStreamOptions): SessionEventStream {
  return new SessionEventStream(options);
}
