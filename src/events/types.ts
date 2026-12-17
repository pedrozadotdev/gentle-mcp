/**
 * Vocabulary of the per-session event stream (`docs/architecture.md` §6).
 *
 * One stream instance belongs to one managed MCP session (one managed child
 * process and workspace), not to a single underlying Gentle Shell session. A
 * dispatched child-session switch publishes a `session_switch_attempt` pending
 * marker, then either a terminal `session_switched` boundary (`confirmed` or
 * `unknown`) or a closed attempt marker when no switch boundary exists. This
 * distinguishes observations received while the switch remains pending, because
 * Gentle Shell documents that a replacement-session event may precede the
 * switch response. The Desktop client observes these events synchronously in
 * widget processing order, so a later Desktop event cannot enter the stream
 * before the boundary, and an event before the response stays after the pending
 * attempt marker. Around a confirmed boundary, earlier events belong to the
 * previous underlying session and later events to the replacement; around an
 * unknown boundary or pending attempt, later events cannot be assumed to belong
 * to the previous session. Sequence numbers are assigned here, once, at publish
 * time, and are never reordered, collapsed, or renumbered (S3): the transport
 * keeps no local ordering field, and the session plane is a lossy hand-off
 * queue, not a history.
 *
 * Every kind below is an observation. None of them is an inference: a state that
 * the child never reported stays absent, and `unknown` is a value, not a gap to
 * fill (`docs/architecture.md` §7, §9).
 */
import type { DiagnosticFields } from '../diagnostics.js';
import type { ExitInfo, ProcessState } from '../transport/index.js';
import type { CommandState } from '../rpc/index.js';

/** How many events one session retains before the oldest are dropped (D6). */
export const DEFAULT_EVENT_CAPACITY = 512;

/** How many dialog events are protected from eviction in the same ring (D3). */
export const DEFAULT_PROTECTED_DIALOGS = 32;

/** Default page size for a cursor read. */
export const DEFAULT_READ_LIMIT = 100;

/** Default bound for one wait, used when the caller supplies none. */
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

/** How many concurrent waits one stream accepts before refusing with a typed error. */
export const DEFAULT_MAX_WAITERS = 256;

/**
 * The largest wait delay `setTimeout` honours.
 *
 * Node clamps a larger delay to 1 ms, so a caller that asked for a longer wait would
 * receive an immediate `timeout` it never asked for. A query above this bound is
 * refused with `invalid_query` instead, and the refusal names the maximum.
 */
export const MAX_WAIT_TIMEOUT_MS = 2_147_483_647;

/** One contiguous range of sequence numbers that was dropped. */
export interface LossRange {
  readonly from: number;
  readonly to: number;
  readonly count: number;
  /**
   * True when the range contained a dialog event of either kind, whether or not the
   * slot was protected, or when the ring had to give up a protected slot (S6, D3).
   */
  readonly critical: boolean;
}

/** A stable error pair safe to republish; raw child payloads are not copied. */
export interface SessionEventError {
  readonly code: string;
  readonly message: string;
}

/** What a child-session switch boundary in the stream represents. */
export type SessionSwitchOutcome = 'confirmed' | 'unknown';

/** What an automatic Desktop RPC resynchronization actually achieved. */
export type DesktopResyncOutcome =
  /** A fresh snapshot was requested and its `seq` became the new baseline. */
  | 'applied'
  /** The session does not advertise `get_snapshot`, so the gap stays open (S15). */
  | 'unsupported'
  /** The request was made and failed; the gap stays open and the reason is reported. */
  | 'failed';

/** Every normalized observation the stream can carry (S2). */
export type SessionEventKind =
  | 'session_state'
  | 'child_record'
  | 'dialog_requested'
  | 'dialog_retired'
  | 'command'
  | 'task'
  | 'process_exit'
  | 'desync'
  | 'truncated'
  | 'desktop_event'
  | 'desktop_sequence_gap'
  | 'desktop_resync'
  | 'session_switch_attempt'
  | 'session_switched';

/** Where a task/run stands, using only states some evidence supports (S11). */
export type TaskRunState =
  | 'none'
  | 'accepted'
  | 'running'
  | 'waiting_for_input'
  | 'completed'
  | 'aborted'
  | 'failed'
  | 'process_exited'
  | 'unknown';

/** The evidence that produced a task observation; `started`/`progress` live here. */
export type TaskEvidence =
  | 'prompt_accepted'
  | 'child_busy'
  | 'child_record'
  | 'child_idle'
  | 'dialog_requested'
  | 'child_exit'
  | 'session_failed'
  | 'command_rejected';

/** The latest task/run observation for one session. */
export interface TaskRunObservation {
  readonly runId: string | null;
  readonly state: TaskRunState;
  readonly evidence: TaskEvidence | null;
  /** True only for a state carried by a documented child signal (D4). */
  readonly terminal: boolean;
  readonly at: string;
  readonly seq: number | null;
}

/** A dialog request the stream is still holding, derived from retained events. */
export interface PendingDialog {
  readonly dialogId: string | null;
  readonly method: string;
  readonly seq: number;
  readonly at: string;
}

/** One normalized observation, before the stream stamps it. */
export type SessionEventPayload =
  | {
      readonly kind: 'session_state';
      readonly state: ProcessState;
      readonly previous: ProcessState;
    }
  | { readonly kind: 'child_record'; readonly record: Record<string, unknown> }
  | {
      readonly kind: 'dialog_requested';
      readonly dialogId: string | null;
      readonly method: string;
      readonly record: Record<string, unknown>;
    }
  | { readonly kind: 'dialog_retired'; readonly dialogId: string }
  | {
      readonly kind: 'command';
      readonly command: string;
      readonly state: CommandState;
      readonly requestId: string;
      readonly disposition: string | null;
      readonly error: SessionEventError | null;
    }
  | {
      readonly kind: 'task';
      readonly runId: string | null;
      readonly state: TaskRunState;
      readonly evidence: TaskEvidence | null;
      readonly terminal: boolean;
    }
  | {
      readonly kind: 'process_exit';
      readonly exit: ExitInfo;
      readonly state: ProcessState;
    }
  | {
      readonly kind: 'desync';
      readonly cause: 'protocol_desync' | 'record_too_large';
      readonly detail: string;
    }
  | { readonly kind: 'truncated'; readonly bytes: number }
  | {
      readonly kind: 'desktop_event';
      readonly event: string;
      readonly known: boolean;
      readonly data: unknown;
    }
  | {
      readonly kind: 'desktop_sequence_gap';
      readonly expected: number;
      readonly received: number;
    }
  | {
      readonly kind: 'desktop_resync';
      readonly outcome: DesktopResyncOutcome;
      readonly requested: boolean;
      /**
       * The `session_snapshot` baseline the client reported, not a stream sequence
       * number: `seq` belongs to this stream's own ordering (S3). `null` when no
       * snapshot was obtained.
       */
      readonly snapshotSeq: number | null;
      readonly error: SessionEventError | null;
    }
  | {
      readonly kind: 'session_switch_attempt';
      /** `pending` at dispatch; `closed` when it ended without a switch boundary. */
      readonly state: 'pending' | 'closed';
      /** The stable managed MCP session id. */
      readonly sessionId: string;
      readonly targetSessionId: string | null;
    }
  | {
      readonly kind: 'session_switched';
      /** Confirmed only when the child explicitly reported `changed: true`. */
      readonly outcome: SessionSwitchOutcome;
      /** The stable managed MCP session id, not the underlying Gentle Shell session id. */
      readonly sessionId: string;
      /** Null only when the client call carried no target session id. */
      readonly targetSessionId: string | null;
      /** Null whenever the switch outcome is unknown or the child did not report an id. */
      readonly currentSessionId: string | null;
    };

/**
 * The local ordering every consumer sees.
 *
 * A dropped range is not an event: it never consumes a sequence number, because
 * a cursor must count observations only. Loss is carried as structured
 * {@link LossRange} data on every page, status, and wait result instead (S7).
 */
export interface SessionEventStamp {
  readonly seq: number;
  readonly at: string;
}

/** One stored event: the caller's payload plus the local sequence and timestamp. */
export type SessionEvent = SessionEventPayload & SessionEventStamp;

/** A cursor read: `after` is the last sequence number the caller has seen. */
export interface SessionEventQuery {
  readonly after?: number;
  readonly limit?: number;
  readonly kinds?: readonly SessionEventKind[];
}

/** One ordered page of retained events plus the loss accounting that explains it. */
export interface SessionEventPage {
  readonly sessionId: string;
  readonly events: readonly SessionEvent[];
  /** The last sequence number this page delivered, or the requested cursor. */
  readonly cursor: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number;
  /**
   * True when this page cannot be a complete picture of what happened after the
   * requested cursor (S4):
   *
   * - a loss range inside that window is listed in {@link SessionEventPage.lost};
   * - retained history begins after a gap (`firstSeq > after + 1`);
   * - loss metadata older than the cursor was forgotten, so even a listed range is
   *   not the whole of what was dropped (`lostComplete` is `false`).
   *
   * `false` therefore means every sequence number after the cursor is either in
   * {@link SessionEventPage.events} or described by a listed loss range — the only
   * case in which the page may be read as a complete replay.
   */
  readonly truncated: boolean;
  /** The lost ranges the caller's cursor depended on, in ascending sequence order. */
  readonly lost: readonly LossRange[];
  /**
   * Whether {@link SessionEventPage.lost} lists every loss range at or after the
   * requested cursor.
   *
   * `true` means the page's loss list is exact for that cursor: summing `lost`
   * accounts for everything dropped after it. `false` means the stream's bounded
   * loss history evicted older ranges (`MAX_LOSS_RANGES`), so a cursor before the
   * forgotten boundary can only be told "something here is gone, and no longer
   * describable": `lost` then starts strictly after the cursor, the ranges below
   * that boundary are unknowable, and only the cumulative
   * {@link SessionEventStatus.dropped} still counts them exactly. A caller must not
   * treat such a page as a complete replay, and must not infer the size of the gap
   * from `lost` (S4, `docs/architecture.md` §6.1).
   */
  readonly lostComplete: boolean;
  readonly status: SessionEventStatus;
}

/** The derived, latest-known view of one session's stream (S1). */
export interface SessionEventStatus {
  readonly sessionId: string;
  readonly closed: boolean;
  readonly closeReason: string | null;
  readonly capacity: number;
  readonly retained: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number;
  /** Every event the ring ever dropped, ordinary and critical. */
  readonly dropped: number;
  /**
   * How many of the dropped events were dialogs of either kind (S6, D3).
   *
   * Ranges never merge across a differing classification, so every critical range is
   * a dialog run and this counter never absorbs an ordinary record that merely sat
   * next to a lost dialog.
   */
  readonly droppedCritical: number;
  /**
   * The loss ranges this stream still remembers, ascending by sequence number and
   * bounded by `MAX_LOSS_RANGES` so a long overflow cannot grow memory without bound
   * (S7).
   *
   * The order is by sequence, not by the order the ring evicted the events: eviction
   * prefers unprotected slots, so a protected dialog can be dropped after the newer
   * records around it. Ranges never overlap and never span a retained event, so a
   * caller that walks them forwards is walking the lost parts of the history.
   */
  readonly losses: readonly LossRange[];
  /**
   * Whether {@link SessionEventStatus.losses} holds every range this stream ever
   * recorded.
   *
   * `true` until the bounded loss history has to evict: `losses` is then the whole
   * history and `dropped` equals the sum of its `count`s. `false` means older ranges
   * were forgotten to keep the bound — the remembered list is a suffix and the
   * forgotten ranges are not reconstructible from it. Only `dropped` and
   * `droppedCritical` stay exact and cumulative in that state, so a caller that needs
   * the size of the gap reads those counters and never assumes a complete list
   * (S4, `docs/architecture.md` §6.1).
   */
  readonly lossesComplete: boolean;
  /**
   * The `from` of the lowest-sequence loss range still remembered, or `null` when
   * nothing was ever dropped.
   *
   * It is the boundary the status can still describe: ranges before it — if any were
   * forgotten, which {@link SessionEventStatus.lossesComplete} reports — are counted
   * in `dropped` only. Comparing it with a cursor is how a caller decides whether its
   * own loss list can be complete.
   */
  readonly lossesFrom: number | null;
  readonly pendingDialogs: readonly PendingDialog[];
  readonly waiters: number;
  readonly task: TaskRunObservation;
}

/**
 * What a waiter is watching for (S8, S9).
 *
 * The named targets exist so the controller never has to re-implement the
 * filtering rules that keep `unknown` honest: `task` matches published task
 * observations, `dialog_pending` matches a dialog the stream is still holding,
 * and `process_exit` matches the child's exit observation.
 */
export type WaitTarget =
  | { readonly kind: 'any' }
  | { readonly kind: 'event_kinds'; readonly kinds: readonly SessionEventKind[] }
  | { readonly kind: 'task'; readonly states: readonly TaskRunState[] }
  | { readonly kind: 'dialog_pending' }
  | { readonly kind: 'session_state'; readonly states: readonly ProcessState[] }
  | { readonly kind: 'process_exit' };

/** One bounded wait request. */
export interface WaitQuery {
  /**
   * Last sequence number the caller has seen; events after it are candidates.
   *
   * Defaults to the stream's `lastSeq`, which is what "wait for the next event"
   * means. The `dialog_pending` target defaults to `0` instead: a dialog the stream
   * already holds is the condition the caller asked about, so waiting for an arrival
   * needs no cursor (`docs/architecture.md` §6.1).
   */
  readonly since?: number;
  readonly target: WaitTarget;
  readonly timeoutMs?: number;
  /** Cancels the observation only; it never aborts the Gentle Shell task (S10). */
  readonly signal?: AbortSignal;
  /** How many matching events to collect before resolving; defaults to 1. */
  readonly limit?: number;
}

/** How a wait ended; only `matched` carries observed evidence. */
export type WaitOutcome = 'matched' | 'timeout' | 'aborted' | 'closed' | 'cursor_lost';

/** The result of one wait, including the status the caller may advance to. */
export interface WaitResult {
  readonly outcome: WaitOutcome;
  readonly sessionId: string;
  readonly events: readonly SessionEvent[];
  /**
   * The caller's own `since`, never a match's sequence number: a wait observes, it
   * never advances a read cursor, so `read({ after: result.cursor })` still returns
   * the events the wait did not match. A match keeps its own `seq` inside `events`.
   */
  readonly cursor: number;
  readonly status: SessionEventStatus;
  /**
   * Non-empty only for `cursor_lost`: what the waiter could not observe, in ascending
   * sequence order, whatever order the stream recorded the ranges in.
   */
  readonly lost: readonly LossRange[];
  /**
   * Whether {@link WaitResult.lost} lists every loss range at or after the cursor
   * this wait was given.
   *
   * A wait reports the caller's own cursor, never a match's sequence number, so the
   * same rule as a page applies: `false` means the loss metadata before this cursor
   * was forgotten, and `lost` is only the suffix the stream still remembers. In that
   * state a `cursor_lost` outcome names a gap it cannot size, so the caller may
   * resume, re-read, or start over, but must not conclude that `lost` is all it
   * missed (S4, S7).
   */
  readonly lostComplete: boolean;
  readonly elapsedMs: number;
}

/** Severity of an events diagnostic (`docs/security.md` §6). */
export type EventsLogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Where events diagnostics go.
 *
 * Required instead of `console` because `docs/architecture.md` §5 keeps every
 * non-protocol byte off the protocol planes and because the module is silent
 * unless a caller opts in.
 */
export type EventsLog = (level: EventsLogLevel, message: string, fields?: DiagnosticFields) => void;
