/**
 * The pending-dialog table: admission, inspection, one-time consumption and
 * expiry of every headless UI dialog of one session (issue #6).
 *
 * ## Why a table, not a ring
 *
 * `docs/architecture.md:311`: a dialog request is never dropped. The transport's
 * handoff queue evicts non-critical events first and fails closed when only
 * critical ones remain; this table is the store that makes a dialog survive a
 * slow consumer at all. It is bounded by a deadline and an explicit capacity
 * (`docs/architecture.md:321`), never by "however many the child sends": an
 * unbounded table would be the same defect as an unbounded queue.
 *
 * ## One answer, validated first
 *
 * `respond` proves five things before a byte is written, in this order: the
 * dialog exists in this session, it is still pending, it has not expired, the
 * answer kind matches the advertised method, and it has not been answered
 * before. Only then is the dialog consumed and the frame handed to the transport
 * (S6). A dialog is consumed *before* the write, because a write that may have
 * been partially applied must never be retried; the one exception is a transport
 * refusal with outcome `not-sent`, where the frame provably never reached the
 * child and the dialog returns to pending (D5).
 *
 * ## Expiry is state, never an answer
 *
 * A dialog whose deadline passed is settled as `expired` and reported. No frame
 * is written for it, no default is chosen, and the child's own auto-resolution is
 * never inferred (`docs/architecture.md:437`, `docs/security.md:119-148`). A late
 * answer is refused with `dialog_expired`, not forwarded to whatever dialog
 * happens to be current.
 */

import { TransportError } from '../transport/errors.js';
import type { TransportLog } from '../transport/process-transport.js';

import {
  buildDialogResponseFrame,
  parseDialogRecord,
  type DialogAnswer,
  type DialogContext,
  type DialogMethod,
  type DialogRequest,
} from './dialog-frame.js';
import { DialogError } from './errors.js';

/** How long a dialog may wait for an answer by default (`docs/architecture.md:437`). */
export const DEFAULT_DIALOG_TIMEOUT_MS = 300_000;

/** How many dialogs may be pending at once by default (`docs/architecture.md:321`). */
export const DEFAULT_MAX_PENDING_DIALOGS = 16;

/**
 * How many settled dialogs are remembered for a late answer.
 *
 * Keeping them is what turns "answered twice" into `dialog_already_answered`
 * instead of `dialog_not_found`; the bound is what keeps that memory finite.
 */
export const DEFAULT_MAX_SETTLED_DIALOGS = 64;

/**
 * How many settled ids are remembered so a reused id is never mistaken for a
 * fresh one, even after its settled record was pruned (S11, D12).
 */
export const DIALOG_ID_MEMORY = 256;

/** Lifecycle of one tracked dialog. */
export type DialogState = 'pending' | 'answered' | 'cancelled' | 'expired' | 'closed';

/** Whether a consumed dialog's answer provably reached the child. */
export type DialogAnswerOutcome = 'sent' | 'unknown';

/** The inspectable view of one dialog, returned by every read path. */
export interface DialogView {
  readonly id: string;
  /** The owning session; a controller never answers another session's dialog. */
  readonly sessionId: string;
  /**
   * Monotonic admission number of this exact request.
   *
   * An answer must name it when the child reused an id it had already settled,
   * so a stale answer cannot be forwarded to a newer, different question (S11).
   */
  readonly incarnation: number;
  readonly method: DialogMethod;
  readonly title: string;
  /** `confirm.message`, or `null` for another method. */
  readonly message: string | null;
  /** `select.options`, or `null` for another method. */
  readonly options: readonly string[] | null;
  /** `input.placeholder`, or `null`. */
  readonly placeholder: string | null;
  /** `editor.prefill`, or `null`. */
  readonly prefill: string | null;
  readonly advertisedTimeoutMs: number | null;
  readonly multiSelect: boolean | null;
  readonly context: DialogContext;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly receivedAt: string;
  /** When this server stops accepting an answer; never a child-side deadline. */
  readonly deadlineAt: string;
  readonly state: DialogState;
  readonly settledAt: string | null;
  readonly answer: DialogAnswer | null;
  readonly answerOutcome: DialogAnswerOutcome | null;
  readonly raw: Readonly<Record<string, unknown>>;
}

/** Why a dialog request was not tracked. */
export type DialogRefusalCode =
  | 'invalid_request'
  | 'unsupported_method'
  | 'duplicate_id'
  | 'capacity_exceeded'
  | 'session_closed';

/** A request this table saw but will not track, reported instead of hidden (S23). */
export interface DialogRefusal {
  readonly code: DialogRefusalCode;
  readonly reason: string;
  readonly dialogId: string | null;
  readonly method: string | null;
  readonly raw: Readonly<Record<string, unknown>> | null;
}

/** What one incoming record did. */
export type DialogAdmission =
  | { readonly kind: 'admitted'; readonly dialog: DialogView }
  | { readonly kind: 'ignored' }
  | { readonly kind: 'refused'; readonly refusal: DialogRefusal };

/** One observed dialog-plane fact; the controller turns these into stream events. */
export type DialogSettlement =
  | { readonly kind: 'admitted'; readonly dialog: DialogView }
  | { readonly kind: 'answered'; readonly dialog: DialogView }
  | { readonly kind: 'cancelled'; readonly dialog: DialogView }
  | { readonly kind: 'expired'; readonly dialog: DialogView }
  | { readonly kind: 'closed'; readonly dialog: DialogView }
  | { readonly kind: 'answer_unknown'; readonly dialog: DialogView }
  | { readonly kind: 'refused'; readonly refusal: DialogRefusal };

/** What a successful answer observed. */
export interface DialogAnswerResult {
  readonly sessionId: string;
  readonly dialogId: string;
  readonly state: DialogState;
  readonly answeredAt: string;
  /** The exact record written to the child's stdin. */
  readonly frame: Readonly<Record<string, unknown>>;
  /** The settled view, including the answer already written. */
  readonly dialog: DialogView;
}

/** Per-call options for one answer. */
export interface DialogAnswerOptions {
  /**
   * The `incarnation` the caller saw on the dialog view.
   *
   * Only required when the child reused an id it had already settled; in that
   * case an answer without this number is refused instead of being forwarded to
   * a newer question (S11).
   */
  readonly incarnation?: number;
}

/** Derived counts of one table, for the session snapshot (consumer (c)). */
export interface DialogRegistrySnapshot {
  readonly sessionId: string;
  readonly pending: number;
  readonly answered: number;
  readonly cancelled: number;
  readonly expired: number;
  readonly closed: number;
  readonly tracked: number;
  readonly capacityExceeded: number;
  readonly closedAt: string | null;
  readonly closedReason: string | null;
}

/** Construction input for {@link DialogRegistry}. */
export interface DialogRegistryOptions {
  readonly sessionId: string;
  /** Writes one record to the child; the only I/O this table performs. */
  readonly write: (frame: Record<string, unknown>) => Promise<void>;
  /** Records a settlement; must not throw back into the table. */
  readonly emit: (settlement: DialogSettlement) => void;
  readonly dialogTimeoutMs?: number;
  readonly maxPendingDialogs?: number;
  readonly maxSettledDialogs?: number;
  readonly now?: () => Date;
  readonly log?: TransportLog;
}

interface DialogEntry {
  readonly sessionId: string;
  readonly request: DialogRequest;
  /** Admission number; see {@link DialogView.incarnation}. */
  readonly incarnation: number;
  /** True when this entry took an id the child had already settled. */
  readonly reused: boolean;
  /** Effective intake window: `min(configured, advertised)` (D6). */
  readonly deadlineMs: number;
  readonly deadlineAtMs: number;
  state: DialogState;
  settledAt: string | null;
  answer: DialogAnswer | null;
  answerOutcome: DialogAnswerOutcome | null;
  timer: NodeJS.Timeout | null;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return resolved;
}

/** Longest id fragment a retained refusal reason repeats. */
const MAX_DESCRIBED_ID_CHARS = 200;

/**
 * Renders an id quoted and bounded.
 *
 * Refusal reasons are retained in critical queue events, so a hostile id of
 * protocol size must not be copied whole into one (JD-A-003).
 */
function boundedId(id: string): string {
  const quoted = JSON.stringify(id);
  return quoted.length > MAX_DESCRIBED_ID_CHARS
    ? `${quoted.slice(0, MAX_DESCRIBED_ID_CHARS)}…`
    : quoted;
}

/** Freezes the effective intake window: the first deadline to pass wins. */
function deadlineMsOf(request: DialogRequest, configuredTimeoutMs: number): number {
  const advertised = request.advertisedTimeoutMs;
  return advertised === null ? configuredTimeoutMs : Math.min(configuredTimeoutMs, advertised);
}

/** A frozen copy of the answer, so a settled view cannot be rewritten by the caller. */
function frozenAnswer(answer: DialogAnswer): DialogAnswer {
  if (answer.kind === 'cancel') return Object.freeze({ kind: 'cancel' });
  if (answer.kind === 'confirm') {
    return Object.freeze({ kind: 'confirm', confirmed: answer.confirmed });
  }
  return Object.freeze({ kind: 'value', value: answer.value });
}

export class DialogRegistry {
  readonly #sessionId: string;
  readonly #write: (frame: Record<string, unknown>) => Promise<void>;
  readonly #emit: (settlement: DialogSettlement) => void;
  readonly #timeoutMs: number;
  readonly #maxPending: number;
  readonly #maxSettled: number;
  readonly #now: () => Date;
  readonly #log: TransportLog | undefined;
  readonly #entries = new Map<string, DialogEntry>();
  /** Ids whose dialog settled; survives pruning of the settled records. */
  readonly #retired = new Set<string>();
  #incarnation = 0;
  #capacityExceeded = 0;
  #closedAt: string | null = null;
  #closedReason: string | null = null;

  constructor(options: DialogRegistryOptions) {
    this.#sessionId = requiredString(options.sessionId, 'sessionId');
    if (typeof options.write !== 'function') {
      throw new TypeError('write must be a function returning a promise');
    }
    if (typeof options.emit !== 'function') {
      throw new TypeError('emit must be a function');
    }
    this.#write = options.write;
    this.#emit = options.emit;
    this.#timeoutMs = positiveInteger(
      options.dialogTimeoutMs,
      DEFAULT_DIALOG_TIMEOUT_MS,
      'dialogTimeoutMs',
    );
    this.#maxPending = positiveInteger(
      options.maxPendingDialogs,
      DEFAULT_MAX_PENDING_DIALOGS,
      'maxPendingDialogs',
    );
    this.#maxSettled = positiveInteger(
      options.maxSettledDialogs,
      DEFAULT_MAX_SETTLED_DIALOGS,
      'maxSettledDialogs',
    );
    this.#now = options.now ?? ((): Date => new Date());
    this.#log = options.log;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  /** Dialogs that can be answered right now; settled and overdue ones are not counted. */
  get pendingCount(): number {
    const nowMs = this.#now().getTime();
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (entry.state === 'pending' && entry.deadlineAtMs > nowMs) count += 1;
    }
    return count;
  }

  /** Requests refused because the table was full (S23: reported, never answered). */
  get capacityExceeded(): number {
    return this.#capacityExceeded;
  }

  /** Whether this table stopped tracking new dialogs, and why. */
  get closure(): { readonly at: string; readonly reason: string } | null {
    if (this.#closedAt === null) return null;
    return { at: this.#closedAt, reason: this.#closedReason ?? 'the session ended' };
  }

  /**
   * Parses and tracks one incoming record.
   *
   * Never throws: a malformed or unsupported request is reported as a refusal so
   * the caller cannot mistake silence for "no dialog". A fire-and-forget request
   * is ignored — it was never a question.
   */
  admit(record: Readonly<Record<string, unknown>>): DialogAdmission {
    const now = this.#now();
    // Sweep before deciding capacity: a table full of overdue entries must not
    // refuse a live question (JD-A-004).
    this.#sweep();
    const parsed = parseDialogRecord(record, now.toISOString());

    if (parsed.kind === 'ignored') return { kind: 'ignored' };
    if (parsed.kind === 'invalid') {
      const refusal: DialogRefusal = {
        code: parsed.code === 'unsupported_method' ? 'unsupported_method' : 'invalid_request',
        reason: `${parsed.code}: ${parsed.reason}`,
        dialogId: parsed.id,
        method: parsed.method,
        raw: parsed.raw,
      };
      this.#emit({ kind: 'refused', refusal });
      return { kind: 'refused', refusal };
    }

    const request = parsed.request;
    const closure = this.closure;
    if (closure !== null) {
      const refusal: DialogRefusal = {
        code: 'session_closed',
        reason: `the session dialog table closed at ${closure.at} (${closure.reason})`,
        dialogId: request.id,
        method: request.method,
        raw: request.raw,
      };
      this.#emit({ kind: 'refused', refusal });
      return { kind: 'refused', refusal };
    }

    const existing = this.#entries.get(request.id);
    // A settled id is remembered independently of its record, so pruning the
    // settled history cannot make a stale id look unused (S11, D12).
    const reused = this.#retired.has(request.id);
    if (existing !== undefined) {
      if (existing.state === 'pending') {
        // Two live requests with one id cannot both be answered; the first is
        // the one the child is waiting on, so it keeps the id.
        const refusal: DialogRefusal = {
          code: 'duplicate_id',
          reason: `a dialog with id ${boundedId(request.id)} is already pending`,
          dialogId: request.id,
          method: request.method,
          raw: request.raw,
        };
        this.#emit({ kind: 'refused', refusal });
        return { kind: 'refused', refusal };
      }
      // A settled id that the child reuses is a new request. The settled record is
      // retained only so a late answer is reported, never silently forwarded to
      // the new question (S11), which is why the new incarnation must be named.
      this.#entries.delete(request.id);
    }

    if (this.pendingCount >= this.#maxPending) {
      this.#capacityExceeded += 1;
      const refusal: DialogRefusal = {
        code: 'capacity_exceeded',
        reason: `the table already holds ${this.#maxPending} pending dialog(s); this one is reported unanswered`,
        dialogId: request.id,
        method: request.method,
        raw: request.raw,
      };
      this.#log?.(
        'error',
        `session ${this.#sessionId} refused dialog ${request.id}: the pending table is full (${this.#maxPending})`,
      );
      this.#emit({ kind: 'refused', refusal });
      return { kind: 'refused', refusal };
    }

    const deadlineMs = deadlineMsOf(request, this.#timeoutMs);
    this.#incarnation += 1;
    const entry: DialogEntry = {
      sessionId: this.#sessionId,
      request,
      incarnation: this.#incarnation,
      reused,
      deadlineMs,
      deadlineAtMs: now.getTime() + deadlineMs,
      state: 'pending',
      settledAt: null,
      answer: null,
      answerOutcome: null,
      timer: null,
    };
    this.#entries.set(request.id, entry);
    this.#pruneSettled();

    const dialog = this.#view(entry);
    // Admission is published before the deadline is armed: a zero advertised
    // timeout expires synchronously, and the expiry must follow its admission.
    this.#emit({ kind: 'admitted', dialog });
    this.#arm(entry);
    return { kind: 'admitted', dialog };
  }

  /**
   * The detail view of one dialog, pending or settled-because-consumed.
   *
   * Returns `null` for an id this session never tracked, which is exactly what a
   * caller of another session's id sees: the table is per session (S6).
   */
  get(id: string): DialogView | null {
    this.#sweep();
    const entry = this.#entries.get(id);
    return entry === undefined ? null : this.#view(entry);
  }

  /**
   * Every dialog still waiting for an answer, in admission (incarnation) order.
   *
   * Only `pending` entries are returned, and every read sweeps overdue deadlines
   * first, so an expired dialog can never appear as answerable. Each call returns
   * fresh frozen views; this table only ever exposes its own session's dialogs.
   */
  listPending(): readonly DialogView[] {
    this.#sweep();
    const pending: DialogView[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.state === 'pending') pending.push(this.#view(entry));
    }
    return pending;
  }

  /**
   * Answers one pending dialog exactly once (S5-S7).
   *
   * Throws a `DialogError` for every refusal; the code names the observed state,
   * so "expired" and "already answered" are never collapsed into "not found".
   */
  async respond(
    id: string,
    answer: DialogAnswer,
    options: DialogAnswerOptions = {},
  ): Promise<DialogAnswerResult> {
    const now = this.#now();
    this.#sweep();
    const entry = this.#entries.get(id);

    // The explicit annotation is what lets TypeScript treat a call as unreachable
    // control flow; an inferred arrow does not narrow the caller's branches.
    const refuseInState: (state: DialogState | null) => never = (state) => {
      const message = `dialog ${JSON.stringify(id)} in session ${JSON.stringify(this.#sessionId)} is ${state ?? 'not tracked'}`;
      if (state === 'expired') {
        throw new DialogError({
          code: 'dialog_expired',
          message,
          sessionId: this.#sessionId,
          dialogId: id,
          dialogState: 'expired',
        });
      }
      if (state === 'answered' || state === 'cancelled') {
        throw new DialogError({
          code: 'dialog_already_answered',
          message,
          sessionId: this.#sessionId,
          dialogId: id,
          dialogState: state,
        });
      }
      if (state === 'closed') {
        throw new DialogError({
          code: 'dialog_session_closed',
          message,
          sessionId: this.#sessionId,
          dialogId: id,
          dialogState: 'closed',
        });
      }
      throw new DialogError({
        code: 'dialog_not_found',
        message,
        sessionId: this.#sessionId,
        dialogId: id,
      });
    };

    if (entry === undefined) refuseInState(null);
    if (entry.sessionId !== this.#sessionId) refuseInState(null);
    if (entry.state !== 'pending') refuseInState(entry.state);

    // A reused id names a newer question. An answer that does not name that
    // incarnation was formed against the settled one and must not be forwarded
    // (S11): re-reading the pending view is the only way to answer it.
    if (entry.reused && options.incarnation !== entry.incarnation) {
      throw new DialogError({
        code: 'dialog_superseded',
        message: `dialog ${JSON.stringify(id)} in session ${JSON.stringify(this.#sessionId)} was reused by a newer request (incarnation ${entry.incarnation}); re-read it before answering`,
        sessionId: this.#sessionId,
        dialogId: id,
        dialogState: 'pending',
      });
    }

    // Validation happens before consumption: a mismatched answer must neither
    // consume the dialog nor reach the child.
    const frame = buildDialogResponseFrame(entry.request, answer);

    const terminal: DialogState = answer.kind === 'cancel' ? 'cancelled' : 'answered';
    entry.state = terminal;
    entry.settledAt = now.toISOString();
    // Store a frozen copy: a caller must not be able to rewrite a settled answer
    // through the object it passed in or through a later view.
    entry.answer = frozenAnswer(answer);
    entry.answerOutcome = null;
    this.#clearTimer(entry);
    // The id counts as settled from the moment the dialog is consumed, because no
    // later answer for it can be accepted. A reuse that arrives while the write is
    // still in flight is therefore already a new incarnation (JD-A-002).
    this.#retire(id);

    try {
      await this.#write(frame);
    } catch (cause) {
      if (cause instanceof TransportError && cause.outcome === 'not-sent') {
        const restoredState = this.#restoreUnsent(entry);
        throw new DialogError({
          code: 'dialog_write_failed',
          message:
            restoredState === null
              ? `the answer to dialog ${JSON.stringify(id)} was not sent, and the dialog was superseded or pruned while the answer was in flight: ${cause.message}`
              : `the answer to dialog ${JSON.stringify(id)} was not sent: ${cause.message}`,
          sessionId: this.#sessionId,
          dialogId: id,
          ...(restoredState === null ? {} : { dialogState: restoredState }),
          outcome: 'not-sent',
          cause,
        });
      }

      // Possibly applied: the dialog stays consumed and is never retried.
      entry.answerOutcome = 'unknown';
      const dialog = this.#view(entry);
      this.#emit({ kind: 'answer_unknown', dialog });
      throw new DialogError({
        code: 'dialog_write_unknown',
        message: `the answer to dialog ${JSON.stringify(id)} may or may not have reached the child: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        sessionId: this.#sessionId,
        dialogId: id,
        dialogState: terminal,
        outcome: 'unknown',
        cause,
      });
    }

    entry.answerOutcome = 'sent';
    const dialog = this.#view(entry);
    this.#emit({ kind: terminal === 'cancelled' ? 'cancelled' : 'answered', dialog });
    return {
      sessionId: this.#sessionId,
      dialogId: id,
      state: terminal,
      answeredAt: entry.settledAt ?? now.toISOString(),
      frame: Object.freeze({ ...frame }),
      dialog,
    };
  }

  /**
   * Stops accepting dialogs and answers, and settles everything still pending as
   * `closed` (S18).
   *
   * Idempotent, like the session plane: a child exit, a session close and a
   * server shutdown may all reach here, and the first reason wins.
   */
  close(reason = 'the session ended'): void {
    if (this.#closedAt !== null) return;
    this.#closedAt = this.#now().toISOString();
    this.#closedReason = reason;

    for (const entry of this.#entries.values()) {
      if (entry.state !== 'pending') continue;
      entry.state = 'closed';
      entry.settledAt = this.#closedAt;
      this.#clearTimer(entry);
      this.#retire(entry.request.id);
      this.#emit({ kind: 'closed', dialog: this.#view(entry) });
    }
  }

  /** Derived counts for the session snapshot; reads no dialog content. */
  snapshot(): DialogRegistrySnapshot {
    const nowMs = this.#now().getTime();
    const counts: Record<DialogState, number> = {
      pending: 0,
      answered: 0,
      cancelled: 0,
      expired: 0,
      closed: 0,
    };
    for (const entry of this.#entries.values()) {
      // An overdue entry is reported expired here without settling it: the
      // snapshot is a read, and it must agree with pendingCount and listPending.
      if (entry.state === 'pending' && entry.deadlineAtMs <= nowMs) counts.expired += 1;
      else counts[entry.state] += 1;
    }
    return {
      sessionId: this.#sessionId,
      pending: counts.pending,
      answered: counts.answered,
      cancelled: counts.cancelled,
      expired: counts.expired,
      closed: counts.closed,
      tracked: this.#entries.size,
      capacityExceeded: this.#capacityExceeded,
      closedAt: this.#closedAt,
      closedReason: this.#closedReason,
    };
  }

  /**
   * Remembers an id whose dialog settled, so a later admission under that id is
   * a reuse even after the settled record was pruned (D12).
   *
   * The memory is bounded like the transport's settled-id memory: an id retired
   * longer than this many settlements ago is no longer guarded, which is why a
   * caller answers from a freshly read view rather than from a cached id.
   */
  #retire(id: string): void {
    this.#retired.delete(id);
    this.#retired.add(id);
    while (this.#retired.size > DIALOG_ID_MEMORY) {
      const oldest = this.#retired.values().next().value;
      if (oldest === undefined) return;
      this.#retired.delete(oldest);
    }
  }

  /**
   * Restores a dialog whose answer was provably never sent (D5).
   *
   * Returns the state the caller must report, or `null` when this entry is no
   * longer the table's entry for its id: a reuse or a prune during the awaited
   * write replaced it, and touching the newer state would expire or close a
   * question that was never involved (JD-A-001). A table closed during the write
   * settles this entry as `closed` instead of returning it to pending.
   */
  #restoreUnsent(entry: DialogEntry): DialogState | null {
    if (this.#entries.get(entry.request.id) !== entry) return null;
    if (this.#closedAt !== null) {
      entry.state = 'closed';
      entry.settledAt = this.#closedAt;
      this.#emit({ kind: 'closed', dialog: this.#view(entry) });
      return 'closed';
    }
    entry.state = 'pending';
    entry.settledAt = null;
    entry.answer = null;
    entry.answerOutcome = null;
    // Re-arms only this entry; a deadline that passed during the write settles it
    // expired here, and the error reports that state.
    this.#arm(entry);
    return entry.state;
  }

  #arm(entry: DialogEntry): void {
    this.#clearTimer(entry);
    if (entry.state !== 'pending') return;
    // Never arm an entry the table no longer holds: a timer that settled by id
    // would expire a newer incarnation at this entry's deadline (JD-A-001).
    if (this.#entries.get(entry.request.id) !== entry) return;
    const remainingMs = entry.deadlineAtMs - this.#now().getTime();
    if (remainingMs <= 0) {
      this.#expireEntry(entry);
      return;
    }
    const timer = setTimeout(() => {
      entry.timer = null;
      this.#expireEntry(entry);
    }, remainingMs);
    // A pending dialog must not decide how long the server process lives; the MCP
    // transport owns that, and `close()` clears every timer anyway.
    timer.unref();
    entry.timer = timer;
  }

  #clearTimer(entry: DialogEntry): void {
    if (entry.timer === null) return;
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  /**
   * Expires one entry if it is still the table's pending entry for its id.
   *
   * Identity is checked on purpose: a settled, pruned or replaced entry must not
   * expire whatever request now holds that id.
   */
  #expireEntry(entry: DialogEntry): void {
    if (entry.state !== 'pending') return;
    if (this.#entries.get(entry.request.id) !== entry) return;
    entry.state = 'expired';
    entry.settledAt = this.#now().toISOString();
    this.#clearTimer(entry);
    this.#retire(entry.request.id);
    this.#emit({ kind: 'expired', dialog: this.#view(entry) });
  }

  /**
   * Settles every overdue pending entry.
   *
   * Timers are best-effort with an injected clock (a test never waits a real
   * deadline), and a read path must never report a dialog as answerable after its
   * deadline, so every read sweeps before it answers.
   */
  #sweep(): void {
    const nowMs = this.#now().getTime();
    for (const entry of this.#entries.values()) {
      if (entry.state === 'pending' && entry.deadlineAtMs <= nowMs) {
        this.#expireEntry(entry);
      }
    }
  }

  /** Keeps the settled history bounded, oldest first. */
  #pruneSettled(): void {
    let settled = 0;
    for (const entry of this.#entries.values()) {
      if (entry.state !== 'pending') settled += 1;
    }
    for (const [id, entry] of this.#entries) {
      if (settled <= this.#maxSettled) return;
      if (entry.state === 'pending') continue;
      this.#entries.delete(id);
      settled -= 1;
    }
  }

  /**
   * One immutable view of the entry.
   *
   * Every call returns a fresh frozen object, so a caller that mutates what it
   * received cannot change what the next reader sees. `raw`, `metadata`,
   * `context` and a select's `options` are frozen where they are produced.
   */
  #view(entry: DialogEntry): DialogView {
    const request = entry.request;
    return Object.freeze({
      id: request.id,
      sessionId: entry.sessionId,
      incarnation: entry.incarnation,
      method: request.method,
      title: request.title,
      message: request.method === 'confirm' ? request.message : null,
      options: request.method === 'select' ? request.options : null,
      placeholder: request.method === 'input' ? request.placeholder : null,
      prefill: request.method === 'editor' ? request.prefill : null,
      advertisedTimeoutMs: request.advertisedTimeoutMs,
      multiSelect: request.multiSelect,
      context: request.context,
      metadata: request.metadata,
      receivedAt: request.receivedAt,
      deadlineAt: new Date(entry.deadlineAtMs).toISOString(),
      state: entry.state,
      settledAt: entry.settledAt,
      answer: entry.answer,
      answerOutcome: entry.answerOutcome,
      raw: request.raw,
    });
  }
}
