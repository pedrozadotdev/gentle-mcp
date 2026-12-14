/**
 * The per-session dialog controller: the one object that answers Gentle Shell's
 * headless UI questions (issue #6).
 *
 * It binds exactly one session's child to exactly one pending table and one
 * bounded event queue. Nothing here knows about another session, so a dialog id
 * minted by a different child is not found by construction (S6), and there is no
 * "current session" to confuse (the same rule as `src/rpc/`, `docs/architecture.md:109`).
 *
 * ## Where its facts come from
 *
 * It subscribes to the transport directly, not to the session's lossy fan-out:
 * the pending table *is* the reserved, non-lossy store dialog frames are routed
 * to (`docs/architecture.md:311`). The session fan-out independently marks UI
 * requests critical, so a higher subscriber cannot lose one either.
 *
 * ## What it never does
 *
 * It never invents an answer, never answers on expiry, never retries an answer
 * whose delivery is unknown, and never writes anything but one
 * `extension_ui_response` per dialog (`docs/protocols.md:221-226`, `:447`).
 */

import type { TransportEvent, TransportLog } from '../transport/process-transport.js';

import { UI_RESPONSE_TYPE, isUiRequestRecord, type DialogAnswer } from './dialog-frame.js';
import {
  DialogEventQueue,
  type DialogEvent,
  type DialogEventPage,
  type DialogLoss,
  type DialogWaitInput,
  type DialogWaitResult,
} from './dialog-queue.js';
import {
  DialogRegistry,
  type DialogAnswerOptions,
  type DialogAnswerResult,
  type DialogAdmission,
  type DialogRefusal,
  type DialogRegistrySnapshot,
  type DialogSettlement,
  type DialogState,
  type DialogView,
} from './dialog-registry.js';

/** The transport capabilities a dialog controller needs; structural on purpose. */
export interface DialogTransport {
  /** Writes one record to the child without correlating a response. */
  send(frame: Record<string, unknown>): Promise<void>;
  /** Observes parsed transport events. */
  subscribe(handler: (event: TransportEvent) => void): () => void;
}

/** Construction input for {@link SessionDialogs}. */
export interface SessionDialogsOptions {
  readonly sessionId: string;
  readonly transport: DialogTransport;
  readonly dialogTimeoutMs?: number;
  readonly maxPendingDialogs?: number;
  readonly maxSettledDialogs?: number;
  readonly maxDialogEvents?: number;
  readonly now?: () => Date;
  readonly log?: TransportLog;
}

/** The table plus the queue, as one shippable snapshot (consumer (c)). */
export interface SessionDialogsSnapshot extends DialogRegistrySnapshot {
  readonly lastSeq: number;
  readonly lostEvents: DialogLoss;
  readonly eventQueueSize: number;
}

/** True for the two states a session never leaves. */
function isTerminalState(state: string): boolean {
  return state === 'stopped' || state === 'failed';
}

function requireSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError('sessionId must be a non-empty string');
  }
  return value;
}

function requireTransport(value: unknown): DialogTransport {
  const transport = value as DialogTransport | undefined;
  if (
    transport === undefined ||
    typeof transport.send !== 'function' ||
    typeof transport.subscribe !== 'function'
  ) {
    throw new TypeError('transport must expose send(frame) and subscribe(handler)');
  }
  return transport;
}

export class SessionDialogs {
  readonly #sessionId: string;
  readonly #transport: DialogTransport;
  readonly #registry: DialogRegistry;
  readonly #queue: DialogEventQueue;
  readonly #log: TransportLog | undefined;
  readonly #unsubscribe: () => void;

  constructor(options: SessionDialogsOptions) {
    this.#sessionId = requireSessionId(options.sessionId);
    this.#transport = requireTransport(options.transport);
    this.#log = options.log;

    const now = options.now ?? ((): Date => new Date());
    this.#queue = new DialogEventQueue({
      sessionId: this.#sessionId,
      now,
      ...(options.maxDialogEvents === undefined ? {} : { maxEvents: options.maxDialogEvents }),
    });
    this.#registry = new DialogRegistry({
      sessionId: this.#sessionId,
      now,
      write: (frame) => this.#transport.send(frame),
      emit: (settlement) => {
        this.#record(settlement);
      },
      ...(options.dialogTimeoutMs === undefined
        ? {}
        : { dialogTimeoutMs: options.dialogTimeoutMs }),
      ...(options.maxPendingDialogs === undefined
        ? {}
        : { maxPendingDialogs: options.maxPendingDialogs }),
      ...(options.maxSettledDialogs === undefined
        ? {}
        : { maxSettledDialogs: options.maxSettledDialogs }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });

    this.#unsubscribe = this.#transport.subscribe((event) => {
      this.#observe(event);
    });
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  /** Dialogs waiting for an answer right now. */
  get pendingCount(): number {
    return this.#registry.pendingCount;
  }

  /** Requests refused because the table was full. */
  get capacityExceeded(): number {
    return this.#registry.capacityExceeded;
  }

  /** Whether this controller stopped tracking dialogs. */
  get closure(): { readonly at: string; readonly reason: string } | null {
    return this.#registry.closure;
  }

  /**
   * Every pending dialog of this session only, in admission (incarnation) order
   * (S4, S20).
   *
   * Overdue deadlines are swept before the list is built, and each view is a
   * fresh frozen object, so a caller can neither see an expired dialog as pending
   * nor mutate what the next reader gets. Another session's dialogs are not
   * reachable from here: the table is per child.
   */
  listPending(): readonly DialogView[] {
    return this.#registry.listPending();
  }

  /** One dialog, pending or consumed-and-retained (S4, S11). */
  get(id: string): DialogView | null {
    return this.#registry.get(id);
  }

  /**
   * Answers one dialog exactly once (S5, S6, S21).
   *
   * Every refusal is a typed `DialogError`; nothing is written unless the dialog
   * existed, was pending, was unexpired, the answer named its current incarnation
   * and the answer kind matched the method.
   */
  respond(
    id: string,
    answer: DialogAnswer,
    options: DialogAnswerOptions,
  ): Promise<DialogAnswerResult> {
    return this.#registry.respond(id, answer, options);
  }

  /** Dialog events retained after `afterSeq`, without blocking. */
  eventsSince(afterSeq = 0): DialogEventPage {
    return this.#queue.since(afterSeq);
  }

  /**
   * Waits for the next dialog event without polling (S9).
   *
   * The default cursor is the current tail, so a caller that has already read the
   * stream waits for what comes next; a caller catching up passes its own cursor.
   */
  waitForChange(input: DialogWaitInput = {}): Promise<DialogWaitResult> {
    return this.#queue.wait(input);
  }

  /** Derived facts for the session snapshot; emits nothing. */
  snapshot(): SessionDialogsSnapshot {
    return {
      ...this.#registry.snapshot(),
      lastSeq: this.#queue.lastSeq,
      lostEvents: this.#queue.lost,
      eventQueueSize: this.#queue.size,
    };
  }

  /**
   * Stops tracking dialogs and settles every pending one as `closed` (S18).
   *
   * Called by the session when the child exits or the session is closed. Late
   * answers are refused with `dialog_session_closed`, never written.
   */
  close(reason = 'the session ended'): void {
    this.#registry.close(reason);
    this.#queue.close();
  }

  /** Stops observing the transport; the table stays as it is. */
  dispose(): void {
    this.#unsubscribe();
  }

  #observe(event: TransportEvent): void {
    if (event.kind === 'record' && isUiRequestRecord(event.record)) {
      try {
        this.#registry.admit(event.record);
      } catch (error) {
        // Admission is written to never throw; a defect must not take the
        // transport's subscriber down with it.
        this.#log?.(
          'error',
          `session ${this.#sessionId} failed to admit a UI request: ${describeError(error)}`,
        );
      }
      return;
    }

    if (event.kind === 'exit' || (event.kind === 'state' && isTerminalState(event.state))) {
      this.close('the session child exited');
    }
  }

  #record(settlement: DialogSettlement): void {
    if (settlement.kind === 'refused') {
      // A refusal may carry a malformed frame of up to the transport's line cap,
      // and refused events are critical and retained; the queued copy keeps the
      // reason and the identifiers only (JD-A-003).
      this.#queue.push({ kind: 'refused', refusal: { ...settlement.refusal, raw: null } });
      this.#logRefusal(settlement.refusal);
      return;
    }
    this.#queue.push({ kind: settlement.kind, dialog: settlement.dialog });
  }

  #logRefusal(refusal: DialogRefusal): void {
    this.#log?.('warn', `session ${this.#sessionId} did not track a dialog: ${refusal.reason}`);
  }
}

/** Exported for the tool layer (#8): the only record type this module writes. */
export const DIALOG_RESPONSE_TYPE = UI_RESPONSE_TYPE;

/** Re-exported so a caller does not import the registry just for the union. */
export type { DialogState, DialogAnswerResult, DialogAdmission, DialogRefusal, DialogEvent };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
