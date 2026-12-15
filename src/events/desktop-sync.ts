/**
 * Desktop RPC sequence-gap recovery for the session event stream (S14, S15).
 *
 * `src/desktop/client.ts` owns the Desktop RPC sequence tracker: it rejects an
 * out-of-range event `seq` and reports `sequence_gap` on its own diagnostic
 * channel, and it exposes `resync()` so a caller can prove a new baseline. What
 * the client does not own is durability or scheduling: one gap is a diagnostic
 * line rather than a history, and nothing re-baselines the tracker by itself.
 * This module is that bridge and nothing else:
 *
 * - it republishes the Desktop RPC observations the stream owns —
 *   `desktop_event`, `desktop_sequence_gap`, and `desktop_resync` — in the
 *   client's own order, so a gap is always published before the event it
 *   explains (`docs/architecture.md` §6.3, `docs/protocols.md` §5.4);
 * - it requests exactly one fresh snapshot per desynchronisation, coalesces every
 *   gap observed while that request is in flight into a single follow-up attempt,
 *   and stops asking after a bounded number of consecutive failures;
 * - it reports the outcome it observed and stops there. `applied` is published
 *   only for an answer that carried a numeric `seq`, because that is the only
 *   answer that proves a baseline; `unsupported` and `failed` leave the gap open
 *   and say so, and no failed recovery is ever published as a repaired stream
 *   (`docs/architecture.md` §9, `docs/protocols.md` §8).
 *
 * Capability gating stays where the protocol puts it: `resync()` is the only
 * client method this module calls, and the client's own gate refuses it with
 * `unsupported_method` when the session does not advertise `get_snapshot` and
 * with `capabilities_unavailable` when discovery has not run yet. The bridge does
 * not duplicate that check — it reports what the client answered, and only
 * `unsupported_method` is published as `unsupported`, because that is the one
 * answer that says something about the session itself. `capabilities_unavailable`
 * is a local refusal that proves nothing about the advertised contract, so it is
 * published as `failed` with its own code (S15, `docs/protocols.md` §5.5).
 */
import { DesktopRpcError } from '../desktop/errors.js';
import type {
  DesktopClientEvent,
  DesktopSwitchAttempt,
  DesktopSwitchBoundary,
} from '../desktop/index.js';

import { EventsError } from './errors.js';
import type { SessionEventStream } from './stream.js';
import type {
  DesktopResyncOutcome,
  EventsLog,
  SessionEventError,
  SessionEventPayload,
} from './types.js';

/** How many consecutive recovery attempts one desynchronisation gets by default. */
export const DEFAULT_MAX_RESYNC_ATTEMPTS = 3;

/**
 * The log a bridge uses when the caller supplies none.
 *
 * Silent on purpose: the module is a library, `docs/architecture.md` §5 keeps
 * diagnostics off every protocol plane, and a caller that wants a trace passes
 * {@link DesktopSyncOptions.log}.
 */
const SILENT_LOG: EventsLog = () => {
  // Intentionally empty: no sink, no output.
};

/** A detach function for a bridge that was never attached or is already stopped. */
const NOOP_DETACH = (): void => {
  // Nothing is subscribed, so nothing has to be released.
};

/**
 * The structural subset of a Desktop RPC client this bridge needs.
 *
 * Structural on purpose: a test drives it with a hand-written double, and the
 * real `DesktopRpcClient` satisfies it without this module depending on one. The
 * assignability of the real client is checked by `tsc` in
 * `test/desktop-sync.test.ts`; no value is constructed to prove it.
 *
 * `sequence` is read for diagnostics only — the bridge never derives a gap
 * itself, because the client's tracker is the only thing that classifies a
 * `seq`. `resync(options?)` is called with no arguments so the client keeps
 * owning the `get_snapshot` payload and its deadline.
 */
export interface DesktopSyncSource {
  readonly sequence: { readonly desynced: boolean; readonly lastSeq: number | null };
  subscribe(handler: (event: DesktopClientEvent) => void): () => void;
  /** Synchronous ordered observation hook when the source provides one. */
  subscribeSync?(handler: (event: DesktopClientEvent) => void): () => void;
  resync(options?: unknown): Promise<{ readonly seq: number | null }>;
}

/** Construction options for {@link DesktopSequenceSync}. */
export interface DesktopSyncOptions {
  /**
   * How many consecutive recovery attempts one desynchronisation may use before
   * the bridge stops asking for a snapshot. Defaults to
   * {@link DEFAULT_MAX_RESYNC_ATTEMPTS}.
   */
  readonly maxResyncAttempts?: number;
  /** Where recovery diagnostics go; silent when omitted. */
  readonly log?: EventsLog;
}

/** One attempt's outcome, as the stream records it. */
interface ResyncFailure {
  readonly outcome: DesktopResyncOutcome;
  readonly error: SessionEventError;
}

/**
 * The outcome of a `resync()` that resolved without a baseline.
 *
 * `get_snapshot` may answer with `seq: null`, and applying that answer clears the
 * client's `desynced` flag without proving a position
 * (`src/desktop/sequence.ts` `applySnapshot`). The bridge therefore reports
 * `failed` and keeps the attempt budget spent: a snapshot that names no `seq`
 * settles state, not the stream, so no baseline was proven (S14).
 */
const SNAPSHOT_WITHOUT_SEQ: ResyncFailure = {
  outcome: 'failed',
  error: {
    code: 'snapshot_without_seq',
    message: 'the snapshot carried no seq, so no baseline was proven',
  },
};

/**
 * Describes a `resync()` rejection without inventing an outcome for it.
 *
 * `unsupported_method` is the session's own answer that `get_snapshot` is not
 * advertised, so it is the only code reported as `unsupported` (S15). Every other
 * rejection is `failed` with the code the client reported, `capabilities_unavailable`
 * included: that code is the client's local refusal because discovery has not run,
 * which proves nothing about what the session advertises. A rejection that is not
 * a {@link DesktopRpcError} keeps the code `unknown` rather than borrowing a code
 * nobody observed.
 */
function describeFailure(error: unknown): ResyncFailure {
  if (error instanceof DesktopRpcError) {
    return {
      outcome: error.code === 'unsupported_method' ? 'unsupported' : 'failed',
      error: { code: error.code, message: error.message },
    };
  }
  return {
    outcome: 'failed',
    error: {
      code: 'unknown',
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

/** Renders a snapshot baseline for a log line; `null` stays explicitly unknown. */
function describeBaseline(seq: number | null): string {
  return seq === null ? 'none (the snapshot carried no seq)' : String(seq);
}

/**
 * Bridges one session's Desktop RPC client into that session's event stream.
 *
 * One instance belongs to one client and one stream: {@link attach} subscribes,
 * publishes every observation the stream owns, and returns the detach function.
 * After detach nothing is published and no further snapshot is requested, so a
 * session teardown cannot be surprised by a late observation from a client it
 * stopped watching.
 */
export class DesktopSequenceSync {
  readonly #stream: SessionEventStream;
  readonly #source: DesktopSyncSource;
  readonly #maxAttempts: number;
  readonly #log: EventsLog;

  #detach: (() => void) | null = null;
  #unsubscribe: (() => void) | null = null;
  /** True while one `resync()` is outstanding; this flag is the single-flight latch. */
  #running = false;
  /** True when at least one gap arrived while an attempt was in flight. */
  #followUp = false;
  /** Attempts made since the last settled baseline (see `#onClientEvent`). */
  #attempts = 0;
  /** True after detach or close: nothing is published or requested any more. */
  #stopped = false;
  #closed = false;

  constructor(
    stream: SessionEventStream,
    source: DesktopSyncSource,
    options: DesktopSyncOptions = {},
  ) {
    const maxAttempts = options.maxResyncAttempts ?? DEFAULT_MAX_RESYNC_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new EventsError(
        'invalid_bound',
        `maxResyncAttempts must be a positive integer, received ${String(maxAttempts)}`,
      );
    }
    this.#stream = stream;
    this.#source = source;
    this.#maxAttempts = maxAttempts;
    this.#log = options.log ?? SILENT_LOG;
  }

  /** The attempt bound this bridge enforces, for a caller that reports its config. */
  get maxResyncAttempts(): number {
    return this.#maxAttempts;
  }

  /** True once {@link close} ran. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Subscribes to the client and returns the function that detaches again.
   *
   * Idempotent: a second call returns the detach already handed out instead of
   * subscribing twice. Detach is terminal — a later {@link attach} has nothing
   * to resume, because publishing after a detach would break the promise that
   * detaching silences the bridge — so it returns a function that releases
   * nothing rather than reopening the bridge.
   */
  attach(): () => void {
    const attached = this.#detach;
    if (attached !== null) {
      return attached;
    }
    if (this.#stopped) {
      return NOOP_DETACH;
    }
    const subscribe =
      this.#source.subscribeSync !== undefined
        ? this.#source.subscribeSync.bind(this.#source)
        : this.#source.subscribe.bind(this.#source);
    this.#unsubscribe = subscribe((event) => {
      this.#onClientEvent(event);
    });
    const detach = (): void => {
      this.#stop();
    };
    this.#detach = detach;
    return detach;
  }

  /**
   * Detaches and stops publishing; idempotent.
   *
   * Present so a session teardown can stop the bridge without holding the
   * function {@link attach} returned. Recovery already in flight resolves to
   * silence: it publishes nothing and requests nothing further.
   */
  close(): void {
    this.#closed = true;
    this.#stop();
  }

  /** The terminal state that detach and `close` share; both routes end here once. */
  #stop(): void {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.#followUp = false;
    this.#detach = null;
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = null;
    unsubscribe?.();
  }

  /**
   * Handles one client observation, in the order the client emitted it.
   *
   * Only the stream observations below are published, and the rest are ignored
   * on purpose. `out_of_order_event`, `duplicate_event`, `malformed_payload`,
   * `unknown_response`, `capabilities_changed`, and `closed` are diagnostics the
   * client already reports on its own channel; none of them is a gap this stream
   * could close, and republishing them would put a second copy of the client's
   * diagnostics on the protocol plane (`docs/architecture.md` §5). A duplicate
   * `seq` in particular is not a gap: the protocol defines the stream as
   * monotonic, so a repeat is a defect the client reports, not missing data.
   */
  #publishSwitchAttempt(event: DesktopSwitchAttempt): void {
    this.#publish({
      kind: 'session_switch_attempt',
      state: event.state,
      sessionId: this.#stream.sessionId,
      targetSessionId: event.targetSessionId,
    });
  }

  #publishSwitchBoundary(event: DesktopSwitchBoundary): void {
    this.#publish({
      kind: 'session_switched',
      outcome: event.outcome,
      sessionId: this.#stream.sessionId,
      targetSessionId: event.targetSessionId,
      currentSessionId: event.currentSessionId,
    });
  }

  #onClientEvent(event: DesktopClientEvent): void {
    switch (event.kind) {
      case 'switch_attempt':
        this.#publishSwitchAttempt(event);
        return;
      case 'switch_boundary':
        this.#publishSwitchBoundary(event);
        return;
      case 'event':
        this.#publish({
          kind: 'desktop_event',
          event: event.event.event,
          known: event.known,
          data: event.event.data,
        });
        return;
      case 'sequence_gap':
        // The gap is published before recovery starts, so a reader never sees a
        // resync outcome for a gap it has not been told about (S14,
        // `docs/architecture.md` §6.3).
        this.#publish({
          kind: 'desktop_sequence_gap',
          expected: event.expected,
          received: event.received,
        });
        this.#log(
          'debug',
          `desktop sequence gap ${String(event.expected)}-${String(event.received)}; the client's last seq is ${String(this.#source.sequence.lastSeq)} and its tracker is ${this.#source.sequence.desynced ? 'desynchronised' : 'synchronised'}`,
        );
        this.#requestResync();
        return;
      case 'desync_settled':
        // The client emits this from its own `resync()`, before that request
        // settles — including for a snapshot that carried no `seq`, because
        // `applySnapshot(null)` clears `desynced` without proving a position
        // (`src/desktop/sequence.ts`). A settlement that answers an attempt this
        // bridge started therefore proves no baseline, so it must not give the
        // budget back: the attempt's own outcome is what says whether one was
        // proven. A settlement that answers no attempt of ours is an external
        // re-baseline, and that one does restore the whole budget.
        if (this.#running) {
          this.#log(
            'debug',
            `desktop sequence settlement at ${describeBaseline(event.state.lastSeq)} answers the attempt in flight; that attempt's outcome decides the budget`,
          );
          return;
        }
        this.#attempts = 0;
        this.#log(
          'debug',
          `desktop sequence baseline settled at ${describeBaseline(event.state.lastSeq)} after ${String(event.state.gaps)} gap(s)`,
        );
        return;
      default:
        return;
    }
  }

  /**
   * Appends one observation unless the bridge is detached or the stream is
   * closed.
   *
   * `SessionEventStream.publish` throws `stream_closed`, and that throw would
   * surface inside the client's fan-out, where every other handler is
   * failure-isolated. A session whose stream is already closed is a fact, not a
   * fault of this bridge, so the observation is dropped instead of thrown.
   */
  #publish(payload: SessionEventPayload): void {
    if (this.#stopped) {
      this.#log('debug', `desktop ${payload.kind} suppressed: the bridge is detached`);
      return;
    }
    if (this.#stream.closed) {
      this.#log('debug', `desktop ${payload.kind} suppressed: the session stream is closed`);
      return;
    }
    this.#stream.publish(payload);
  }

  /**
   * Requests one snapshot, or coalesces the gap into a single follow-up attempt.
   *
   * `#running` is the single-flight latch: a gap that arrives while a request is
   * outstanding never starts a second one, and it is not dropped either — it
   * schedules exactly one more attempt after the current one settles. The attempt
   * bound is a consecutive-failure bound: a proven baseline, or a `desync_settled`
   * that answers no attempt of this bridge's own, clears it, so a session that
   * recovers is never left unable to recover again.
   */
  #requestResync(): void {
    // A closed stream cannot record the outcome of a snapshot, so requesting one
    // would be an unobservable call: nothing is published and nothing is asked.
    if (this.#stopped || this.#stream.closed) {
      return;
    }
    if (this.#running) {
      this.#followUp = true;
      return;
    }
    if (this.#attempts >= this.#maxAttempts) {
      // The gap stays open and was already published; the log is the only place
      // left to say that no further snapshot will be requested for it.
      this.#log(
        'warn',
        `desktop sequence recovery gave up after ${String(this.#attempts)} consecutive failed attempt(s); the gap stays open`,
      );
      return;
    }
    this.#attempts += 1;
    this.#running = true;
    const settled = (): void => {
      this.#running = false;
      if (!this.#stopped && this.#followUp) {
        this.#followUp = false;
        this.#requestResync();
      }
    };
    // `#runAttempt` never rejects; the second handler exists only so a defect in
    // it could never wedge the single-flight latch shut.
    void this.#runAttempt().then(settled, settled);
  }

  /**
   * One `resync()` attempt, published as it happened.
   *
   * It never rejects: a rejection is an outcome of the attempt, so it becomes a
   * `desktop_resync` event instead of an unhandled rejection inside a fan-out
   * that does not await handlers (`docs/architecture.md` §6). Only an answer that
   * carried a numeric `seq` is `applied`, and only that answer earns the attempt
   * budget back: a snapshot without one proves no baseline, so it is published as
   * `failed` and leaves the budget spent.
   */
  async #runAttempt(): Promise<void> {
    this.#log(
      'debug',
      `requesting a fresh desktop snapshot (attempt ${String(this.#attempts)} of ${String(this.#maxAttempts)})`,
    );
    try {
      // No arguments: the client owns the get_snapshot payload and its deadline.
      const snapshot = await this.#source.resync();
      if (snapshot.seq === null) {
        this.#publishFailure(SNAPSHOT_WITHOUT_SEQ);
        return;
      }
      // A fresh snapshot is a proven baseline, so the budget is whole again.
      this.#attempts = 0;
      this.#publish({
        kind: 'desktop_resync',
        outcome: 'applied',
        requested: true,
        snapshotSeq: snapshot.seq,
        error: null,
      });
      this.#log(
        'info',
        `desktop snapshot became the new baseline: ${describeBaseline(snapshot.seq)}`,
      );
      return;
    } catch (error) {
      this.#publishFailure(describeFailure(error));
    }
  }

  /**
   * Publishes one non-applied attempt outcome and says so in the log.
   *
   * The event comes first so a reader always has the recorded outcome, then the
   * diagnostic names the same facts for a caller that watches the log. The gap
   * is never touched: it was published when it was observed and stays open until a
   * snapshot proves a baseline (S15).
   */
  #publishFailure(failure: ResyncFailure): void {
    this.#publish({
      kind: 'desktop_resync',
      outcome: failure.outcome,
      requested: true,
      snapshotSeq: null,
      error: failure.error,
    });
    this.#log(
      'warn',
      `desktop sequence recovery is ${failure.outcome} (${failure.error.code}): ${failure.error.message}`,
    );
  }
}

/**
 * Attaches a new bridge to `stream` and `source`; the returned function detaches
 * it.
 *
 * Sugar so a caller that only needs the wiring does not have to name the class.
 */
export function attachDesktopEvents(
  stream: SessionEventStream,
  source: DesktopSyncSource,
  options: DesktopSyncOptions = {},
): () => void {
  return new DesktopSequenceSync(stream, source, options).attach();
}
