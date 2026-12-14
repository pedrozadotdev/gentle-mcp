/**
 * Bounded, ordered, failure-isolated handoff between the stdout reader and the
 * transport's subscribers.
 *
 * ## Why dispatch is deferred (S16)
 *
 * The reader must never wait for a subscriber. Parsing, correlation and state
 * transitions are the transport's job; fan-out is not. {@link Subscribers.emit}
 * therefore only appends to a bounded queue and schedules a drain in the **check
 * phase** (`setImmediate`), so every record already delivered by the child is
 * parsed and correlated before any handler runs. That also means a response that
 * arrives in the same chunk as an unsolicited event is correlated first, whatever
 * the subscriber is doing.
 *
 * This is not CPU isolation, and it does not pretend to be: Node is
 * single-threaded, so a handler that blocks the event loop still blocks
 * everything. What the deferral buys is that the blocking happens *after* the
 * bytes we already have are parsed, and never inside the stdout data handler.
 *
 * ## Bounds and overflow
 *
 * The queue is bounded. When it is full, the oldest **non-critical** entry is
 * evicted; if every buffered entry is critical, the oldest critical entry is
 * evicted instead. Every eviction is counted and reported through `onDropped`
 * (and a dropped critical event is reported at error level by the transport), so
 * a loss is never silent. Criticality is the caller's knowledge: lifecycle facts,
 * desyncs, and dialog requests are critical; ordinary records are not.
 *
 * Enqueueing never calls back: {@link Subscribers.emit} pushes and trims, with no
 * user code in between, so a re-entrant `emit` from a reporting callback cannot
 * observe or produce a queue past `maxBufferedEvents`. Losses are reported once
 * per dispatch turn, after the queue drains, which is also what keeps overflow
 * reporting from recursing into itself.
 *
 * ## Subscriber contract
 *
 * A handler runs on the event loop, so it owns a slice of the whole process:
 *
 * - **Do lightweight, non-blocking work** — hand the event to whatever owns the
 *   real work and return.
 * - **Do not perform CPU-intensive synchronous work.** It delays every later turn,
 *   including the reader that would otherwise parse the child's next record.
 * - **Asynchronous work is fine and is never awaited** by the transport; the
 *   returned promise is watched only to report its rejection.
 * - **Handle the promises you create.** The transport reports the one promise a
 *   handler returns; anything else you start is yours.
 * - **CPU-bound work belongs in a worker** or another isolated execution
 *   mechanism, never in a handler.
 *
 * Deferral buys ordering and a clean boundary, **not** CPU isolation: this is one
 * thread, and no scheduling primitive changes that.
 *
 * ## Handlers
 *
 * Handlers are invoked in emit order, inline in one dispatch turn, and never
 * awaited. A handler may return a promise: the dispatcher attaches a rejection
 * handler, so an asynchronous failure reaches `onError` instead of becoming an
 * unhandled rejection, and it cannot affect other subscribers or any pending RPC
 * request. Removal during a drain is honored.
 *
 * Session event history, sequence numbers, retention and MCP client retrieval are
 * **not** here; they belong to the events layer (#7). This is a handoff buffer,
 * not a store.
 */

/**
 * Receives one dispatched event.
 *
 * The return value is ignored, so any expression-bodied handler works — including
 * `array.push(event)`, which returns a number. A returned promise is watched for
 * rejection; a returned value is not awaited.
 */
export type Subscriber<T> = (event: T) => unknown;

/** Records a subscriber failure, synchronous or asynchronous. */
export type SubscriberErrorReporter = (error: unknown) => void;

/** Records that buffered events were discarded instead of delivered. */
export type SubscriberDropReporter = (dropped: {
  readonly count: number;
  readonly critical: boolean;
}) => void;

/** How many events may wait for dispatch by default. */
export const DEFAULT_MAX_BUFFERED_EVENTS = 1024;

/** Construction options for {@link Subscribers}. */
export interface SubscribersOptions {
  readonly maxBufferedEvents?: number;
  readonly onError?: SubscriberErrorReporter;
  readonly onDropped?: SubscriberDropReporter;
}

/** Per-event options for {@link Subscribers.emit}. */
export interface EmitOptions {
  /**
   * Marks the event as one that must not be evicted while a non-critical event
   * is still buffered (a dialog, a desync, a lifecycle fact).
   */
  readonly critical?: boolean;
}

interface BufferedEvent<T> {
  readonly event: T;
  readonly critical: boolean;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/** A bounded fan-out that parses first and delivers after. */
export class Subscribers<T> {
  readonly #handlers = new Set<Subscriber<T>>();
  readonly #maxBufferedEvents: number;
  readonly #onError: SubscriberErrorReporter | undefined;
  readonly #onDropped: SubscriberDropReporter | undefined;
  readonly #queue: BufferedEvent<T>[] = [];
  #scheduled: NodeJS.Immediate | null = null;
  #dropped = 0;
  #droppedCritical = 0;
  /** Evictions not yet reported; reported once per dispatch turn. */
  #unreportedDropped = 0;
  #unreportedDroppedCritical = 0;

  constructor(options: SubscribersOptions = {}) {
    const max = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new TypeError(
        `maxBufferedEvents must be a positive integer, received ${JSON.stringify(max)}`,
      );
    }
    this.#maxBufferedEvents = max;
    this.#onError = options.onError;
    this.#onDropped = options.onDropped;
  }

  /** Number of active subscribers. */
  get size(): number {
    return this.#handlers.size;
  }

  /** Events waiting for the next dispatch turn. */
  get pending(): number {
    return this.#queue.length;
  }

  /** Events discarded because the queue was full. */
  get dropped(): number {
    return this.#dropped + this.#droppedCritical;
  }

  /** Discarded events that were marked critical (a dropped dialog is serious). */
  get droppedCritical(): number {
    return this.#droppedCritical;
  }

  /**
   * Adds a subscriber and returns its unsubscribe handle.
   *
   * The same function subscribed twice is one subscriber: it is identified by
   * identity, so a duplicate subscription cannot be leaked by a missing handle.
   */
  subscribe(handler: Subscriber<T>): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  /**
   * Queues `event` for the next dispatch turn and returns immediately.
   *
   * Never throws, never invokes a handler, and never waits: the stdout reader
   * calls this and moves on to the next record.
   */
  emit(event: T, options: EmitOptions = {}): void {
    // Push first, then trim, with no callback in between: a re-entrant emit from
    // a reporting callback can then never push a queue that is already full past
    // the bound, because trimming has no way to run user code mid-way.
    this.#queue.push({ event, critical: options.critical === true });
    this.#trimToBound();
    this.#schedule();
  }

  /**
   * Drains the queue now instead of waiting for the check phase.
   *
   * Exists for deterministic teardown and tests. It awaits nothing: async
   * handler results stay unattached to the caller, exactly as in a normal turn.
   */
  async flush(): Promise<void> {
    if (this.#scheduled !== null) {
      clearImmediate(this.#scheduled);
      this.#scheduled = null;
    }
    this.#drain();
    // One turn, so an async handler reaches its first await before the caller
    // asserts.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    this.#drain();
  }

  #schedule(): void {
    if (this.#scheduled !== null) {
      return;
    }
    this.#scheduled = setImmediate(() => {
      this.#scheduled = null;
      this.#drain();
    });
  }

  #drain(): void {
    for (;;) {
      const next = this.#queue.shift();
      if (next === undefined) {
        // Not `return`: losses recorded by this turn are still unreported.
        break;
      }

      for (const handler of [...this.#handlers]) {
        if (!this.#handlers.has(handler)) {
          // Unsubscribed by an earlier handler in this same turn.
          continue;
        }

        try {
          const result = handler(next.event);
          if (isPromiseLike(result)) {
            void Promise.resolve(result).then(undefined, (error: unknown) => {
              this.#onError?.(error);
            });
          }
        } catch (error) {
          this.#onError?.(error);
        }
      }
    }

    this.#reportDropped();
  }

  /**
   * Reports evictions made since the last turn, once, after the queue drained.
   *
   * Reporting outside the enqueue path is what stops overflow from recursing: a
   * callback that emits more events (the transport fails the session and emits a
   * state fact) only appends to an empty queue, and anything it evicts is reported
   * on the next turn instead of inside this one.
   */
  #reportDropped(): void {
    const ordinary = this.#unreportedDropped;
    const critical = this.#unreportedDroppedCritical;
    this.#unreportedDropped = 0;
    this.#unreportedDroppedCritical = 0;

    if (ordinary > 0) {
      this.#onDropped?.({ count: ordinary, critical: false });
    }
    if (critical > 0) {
      this.#onDropped?.({ count: critical, critical: true });
    }
  }

  /**
   * Evicts until the queue is within its bound, oldest non-critical first.
   *
   * Must stay free of callbacks: it runs inside {@link Subscribers.emit}, and any
   * user code here could re-enter `emit` between the trim and the push.
   */
  #trimToBound(): void {
    while (this.#queue.length > this.#maxBufferedEvents) {
      const evictable = this.#queue.findIndex((entry) => !entry.critical);
      const index = evictable === -1 ? 0 : evictable;
      const removed = this.#queue.splice(index, 1)[0];
      if (removed === undefined) {
        return;
      }

      if (removed.critical) {
        this.#droppedCritical += 1;
        this.#unreportedDroppedCritical += 1;
      } else {
        this.#dropped += 1;
        this.#unreportedDropped += 1;
      }
    }
  }
}
