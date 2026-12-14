/**
 * The bounded, ordered dialog event queue and its long-poll wait (issue #6, S9).
 *
 * ## Bounded, and loss is explicit
 *
 * `docs/architecture.md:314`: unbounded queues are forbidden. The queue therefore
 * has a fixed capacity. When it is full, the oldest *settled* event is evicted
 * first, because history is cheaper to lose than an admission: the pending table
 * is the authoritative store, so a lost `admitted` event never hides a question
 * the controller could have answered — `listPending()` still returns it. Every
 * eviction is counted and the gap is reported with the first and last lost
 * sequence number, so a client can tell "nothing happened" from "I lost events"
 * (`docs/architecture.md:316`).
 *
 * ## Waiting without polling
 *
 * {@link DialogEventQueue.wait} registers a promise and resolves it the moment an
 * event is pushed or the queue closes. It never polls and never spins: the only
 * timer is the caller's own bound. Cursors are the last sequence number a caller
 * has seen; sequence numbers are assigned exactly once, in arrival order
 * (`docs/architecture.md:308`).
 *
 * Session-level sequencing, retention, task waiters and MCP retrieval stay in
 * #7; this queue is dialog-scoped so that layer can compose it instead of
 * reimplementing it.
 */

import type { AbortSignalLike } from '../transport/request-correlator.js';

import type { DialogRefusal, DialogView } from './dialog-registry.js';

/** How many dialog events are retained by default. */
export const DEFAULT_MAX_DIALOG_EVENTS = 256;

/** How long one wait may block by default. */
export const DEFAULT_DIALOG_WAIT_MS = 30_000;

/** Kinds a dialog event can have; each mirrors one settlement the table reports. */
export type DialogEventKind =
  'admitted' | 'answered' | 'cancelled' | 'expired' | 'closed' | 'answer_unknown' | 'refused';

/** One observed dialog fact, with the sequence number that orders it. */
export interface DialogEvent {
  readonly seq: number;
  readonly at: string;
  readonly sessionId: string;
  readonly kind: DialogEventKind;
  readonly dialogId: string | null;
  /** The dialog view at settlement time; `null` for a refusal. */
  readonly dialog: DialogView | null;
  /** What was refused; `null` for any other kind. */
  readonly refusal: DialogRefusal | null;
}

/** Explicit account of events evicted before a caller could read them. */
export interface DialogLoss {
  readonly count: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number | null;
}

/** What a caller sees after a cursor. */
export interface DialogEventPage {
  readonly events: readonly DialogEvent[];
  /** The last sequence number assigned; pass it back as the next `afterSeq`. */
  readonly nextSeq: number;
  /** Every eviction this queue ever made, not only the ones after the cursor. */
  readonly lost: DialogLoss;
}

/** Input of one wait; every field is optional and bounded. */
export interface DialogWaitInput {
  /** The last seen sequence number; defaults to the current tail. */
  readonly afterSeq?: number;
  /** Bound for this wait only; defaults to {@link DEFAULT_DIALOG_WAIT_MS}. */
  readonly timeoutMs?: number;
  /** Cancels the wait only; it never answers or closes a dialog. */
  readonly signal?: AbortSignalLike;
}

/** Why a wait returned, always carrying the cursor it reached. */
export type DialogWaitResult =
  | {
      readonly kind: 'events';
      readonly events: readonly DialogEvent[];
      readonly nextSeq: number;
      readonly lost: DialogLoss;
      readonly closed: boolean;
    }
  | {
      readonly kind: 'timeout';
      readonly events: readonly [];
      readonly nextSeq: number;
      readonly lost: DialogLoss;
      readonly closed: boolean;
    }
  | {
      readonly kind: 'aborted';
      readonly events: readonly [];
      readonly nextSeq: number;
      readonly lost: DialogLoss;
      readonly closed: boolean;
    }
  | {
      readonly kind: 'closed';
      readonly events: readonly [];
      readonly nextSeq: number;
      readonly lost: DialogLoss;
      readonly closed: true;
    };

/** Construction input for {@link DialogEventQueue}. */
export interface DialogEventQueueOptions {
  readonly sessionId: string;
  readonly maxEvents?: number;
  readonly now: () => Date;
}

/** One event before the queue assigns its sequence number and timestamp. */
export type DialogEventInput =
  | {
      readonly kind: Exclude<DialogEventKind, 'refused'>;
      readonly dialog: DialogView;
    }
  | { readonly kind: 'refused'; readonly refusal: DialogRefusal };

interface Waiter {
  readonly afterSeq: number;
  readonly resolve: (result: DialogWaitResult) => void;
  timer: NodeJS.Timeout | null;
  readonly signal: AbortSignalLike | undefined;
  onAbort: (() => void) | undefined;
}

/** Kinds that are never evicted while a settled event can be. */
function isCritical(kind: DialogEventKind): boolean {
  return kind === 'admitted' || kind === 'refused';
}

function cursor(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return resolved;
}

export class DialogEventQueue {
  readonly #sessionId: string;
  readonly #maxEvents: number;
  readonly #now: () => Date;
  readonly #events: DialogEvent[] = [];
  readonly #waiters = new Set<Waiter>();
  #lastSeq = 0;
  #lostCount = 0;
  #lostFirstSeq: number | null = null;
  #lostLastSeq: number | null = null;
  #closed = false;

  constructor(options: DialogEventQueueOptions) {
    if (typeof options.sessionId !== 'string' || options.sessionId.trim() === '') {
      throw new TypeError('sessionId must be a non-empty string');
    }
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_DIALOG_EVENTS;
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1) {
      throw new TypeError('maxEvents must be a positive integer');
    }
    this.#sessionId = options.sessionId;
    this.#maxEvents = maxEvents;
    this.#now = options.now;
  }

  /** The last sequence number assigned; `0` before the first event. */
  get lastSeq(): number {
    return this.#lastSeq;
  }

  /** Events retained right now. */
  get size(): number {
    return this.#events.length;
  }

  get lost(): DialogLoss {
    return { count: this.#lostCount, firstSeq: this.#lostFirstSeq, lastSeq: this.#lostLastSeq };
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Appends one event, trims to the bound, and wakes every waiter. */
  push(input: DialogEventInput): DialogEvent {
    this.#lastSeq += 1;
    const event: DialogEvent =
      input.kind === 'refused'
        ? {
            seq: this.#lastSeq,
            at: this.#now().toISOString(),
            sessionId: this.#sessionId,
            kind: 'refused',
            dialogId: input.refusal.dialogId,
            dialog: null,
            refusal: input.refusal,
          }
        : {
            seq: this.#lastSeq,
            at: this.#now().toISOString(),
            sessionId: this.#sessionId,
            kind: input.kind,
            dialogId: input.dialog.id,
            dialog: input.dialog,
            refusal: null,
          };

    this.#events.push(event);
    this.#trim();
    this.#settleWaiters();
    return event;
  }

  /** Everything retained after `afterSeq`, without blocking. */
  since(afterSeq: number): DialogEventPage {
    const from = cursor(afterSeq, 0, 'afterSeq');
    return {
      events: this.#events.filter((event) => event.seq > from),
      nextSeq: this.#lastSeq,
      lost: this.lost,
    };
  }

  /**
   * Resolves as soon as an event after the cursor exists, on timeout, on abort,
   * or when the queue closes with nothing left to deliver.
   *
   * A wait never observes the child, never answers a dialog, and never mutates
   * dialog state; it only waits for the queue.
   */
  wait(input: DialogWaitInput = {}): Promise<DialogWaitResult> {
    const afterSeq = cursor(input.afterSeq, this.#lastSeq, 'afterSeq');
    const timeoutMs = input.timeoutMs ?? DEFAULT_DIALOG_WAIT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new TypeError('timeoutMs must be a positive integer');
    }

    if (this.#lastSeq > afterSeq) {
      return Promise.resolve({
        kind: 'events',
        events: this.#events.filter((event) => event.seq > afterSeq),
        nextSeq: this.#lastSeq,
        lost: this.lost,
        closed: this.#closed,
      });
    }
    if (this.#closed) {
      return Promise.resolve({
        kind: 'closed',
        events: [],
        nextSeq: this.#lastSeq,
        lost: this.lost,
        closed: true,
      });
    }

    return new Promise<DialogWaitResult>((resolve) => {
      const waiter: Waiter = {
        afterSeq,
        resolve,
        timer: null,
        signal: input.signal,
        onAbort: undefined,
      };

      const settle = (result: DialogWaitResult): void => {
        if (!this.#releaseWaiter(waiter)) return;
        resolve(result);
      };

      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        settle({
          kind: 'timeout',
          events: [],
          nextSeq: this.#lastSeq,
          lost: this.lost,
          closed: this.#closed,
        });
      }, timeoutMs);
      waiter.timer.unref();

      if (input.signal !== undefined) {
        const signal = input.signal;
        const onAbort = (): void => {
          settle({
            kind: 'aborted',
            events: [],
            nextSeq: this.#lastSeq,
            lost: this.lost,
            closed: this.#closed,
          });
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort);
        if (signal.aborted) {
          // A signal that is already aborted never fires; settle immediately.
          onAbort();
          return;
        }
      }

      this.#waiters.add(waiter);
    });
  }

  /**
   * Marks the queue closed and wakes every waiter.
   *
   * Events already buffered are still delivered to a waiter whose cursor is
   * behind them; a waiter with nothing left receives `closed`, which is how a
   * controller learns that no dialog can arrive any more instead of timing out
   * on a process that is already gone (S18).
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#settleWaiters();
  }

  #settleWaiters(): void {
    for (const waiter of [...this.#waiters]) {
      if (this.#lastSeq > waiter.afterSeq) {
        this.#resolveWaiter(waiter, 'events');
        continue;
      }
      if (this.#closed) this.#resolveWaiter(waiter, 'closed');
    }
  }

  /**
   * Detaches one waiter: removes it, clears its bound and its abort listener.
   *
   * Returns `false` when it already settled, which is what makes a race between a
   * timeout, an abort and a push resolve exactly once.
   */
  #releaseWaiter(waiter: Waiter): boolean {
    if (!this.#waiters.delete(waiter)) return false;
    if (waiter.timer !== null) clearTimeout(waiter.timer);
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    return true;
  }

  #resolveWaiter(waiter: Waiter, kind: 'events' | 'closed'): void {
    if (!this.#releaseWaiter(waiter)) return;
    const events = this.#events.filter((event) => event.seq > waiter.afterSeq);
    if (kind === 'closed') {
      waiter.resolve({
        kind: 'closed',
        events: [],
        nextSeq: this.#lastSeq,
        lost: this.lost,
        closed: true,
      });
      return;
    }
    waiter.resolve({
      kind: 'events',
      events,
      nextSeq: this.#lastSeq,
      lost: this.lost,
      closed: this.#closed,
    });
  }

  /**
   * Evicts until the queue is within its bound.
   *
   * Settled events go first; when nothing but critical events remains, one of
   * those is evicted too, because an unbounded queue is not an option. Either way
   * the eviction is accounted for in {@link lost}.
   */
  #trim(): void {
    while (this.#events.length > this.#maxEvents) {
      const settled = this.#events.findIndex((event) => !isCritical(event.kind));
      const index = settled === -1 ? 0 : settled;
      const removed = this.#events.splice(index, 1)[0];
      if (removed === undefined) return;

      this.#lostCount += 1;
      // The first eviction may be followed by an older one when only critical
      // events remain, so the range is the min/max of every lost sequence, not
      // the first and last in eviction order.
      this.#lostFirstSeq =
        this.#lostFirstSeq === null ? removed.seq : Math.min(this.#lostFirstSeq, removed.seq);
      this.#lostLastSeq =
        this.#lostLastSeq === null ? removed.seq : Math.max(this.#lostLastSeq, removed.seq);
    }
  }
}
