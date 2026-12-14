/**
 * Ordered, failure-isolated fan-out for transport events.
 *
 * The child's stdout reader must never be stopped by a subscriber
 * (`docs/architecture.md:298`: "The reader keeps draining"). A subscriber that
 * throws is therefore reported to the caller's error reporter and skipped, and
 * the next subscriber still receives the event.
 *
 * Handlers are synchronous `void` calls made inline on the stdout path: the
 * transport never awaits them, so an *asynchronous* subscriber cannot create
 * backpressure, but a handler that blocks the event loop does delay the reader.
 * Buffering, bounding and dropping belong to the event stream that holds events
 * for an MCP client (`src/events/`, #7) — this fan-out buffers nothing.
 *
 * Removal during an emit is honored: a handler unsubscribed while the fan-out
 * is in progress does not run for that event.
 */

/** Receives one emitted event. Must not throw; throwing is isolated anyway. */
export type Subscriber<T> = (event: T) => void;

/** Records a subscriber failure. */
export type SubscriberErrorReporter = (error: unknown) => void;

/** A fan-out list of subscribers, in subscription order. */
export class Subscribers<T> {
  readonly #handlers = new Set<Subscriber<T>>();

  /** Number of active subscribers. */
  get size(): number {
    return this.#handlers.size;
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
   * Delivers `event` to every subscriber that is still subscribed.
   *
   * Never throws: a subscriber failure goes to `onError` when given, and is
   * otherwise dropped, because this runs on the stdout path where an escaping
   * exception would end the process.
   */
  emit(event: T, onError?: SubscriberErrorReporter): void {
    for (const handler of [...this.#handlers]) {
      if (!this.#handlers.has(handler)) {
        continue;
      }

      try {
        handler(event);
      } catch (error) {
        onError?.(error);
      }
    }
  }
}
