/**
 * Serialized writer for the child's stdin.
 *
 * ## Why a queue exists (S5)
 *
 * Pi RPC is newline-delimited JSON: two records interleaved in one write would
 * produce a corrupt frame that no reader could recover. Every `write` here
 * therefore hands the sink **one complete encoded record** and starts the next
 * record only after the previous one was accepted — or, when the stream refused
 * it, after `drain` (`docs/protocols.md:136`: "honor stdin backpressure when
 * writing").
 *
 * ## Bounds (`docs/security.md:264`)
 *
 * The pending queue is bounded. A caller past the bound is refused with
 * `queue_full` rather than growing memory without a limit, and because nothing
 * was written the error's outcome is `not-sent`.
 *
 * ## Closing
 *
 * {@link WriteQueue.close} fails the in-flight record and every later one with
 * the reason the transport gives (child exit, closing stdin). A write timeout is
 * `unknown`, not `not-sent`: the record may have been partially written before
 * the stream stalled.
 */
import { TransportError } from './errors.js';

/** How long one record may take to be accepted before it is abandoned. */
export const DEFAULT_WRITE_TIMEOUT_MS = 10_000;

/** How many records may wait for the sink at the same time. */
export const DEFAULT_MAX_PENDING_RECORDS = 64;

/**
 * The part of a writable stream this queue needs.
 *
 * Structural, so a test can supply a fake and the transport can pass the
 * child's `stdin` without widening types.
 */
export interface WritableSink {
  write(chunk: string): boolean;
  once(event: 'drain', listener: () => void): void;
  off(event: 'drain', listener: () => void): void;
}

/** Construction options for {@link WriteQueue}. */
export interface WriteQueueOptions {
  readonly timeoutMs?: number;
  readonly maxPendingRecords?: number;
}

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer, received ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Writes encoded records to one sink in call order, one record at a time.
 *
 * A failed write never wedges the queue: the chain swallows the rejection and
 * the next record is attempted, because a transport that stops writing after one
 * timeout can never be used again.
 */
export class WriteQueue {
  readonly #sink: WritableSink;
  readonly #timeoutMs: number;
  readonly #maxPendingRecords: number;
  /** Serializes records: each write is chained after the previous one settled. */
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  #closedReason: TransportError | null = null;
  /** Rejections for records that are open right now, so {@link close} can fire them. */
  readonly #open = new Set<(error: TransportError) => void>();

  constructor(sink: WritableSink, options: WriteQueueOptions = {}) {
    this.#sink = sink;
    this.#timeoutMs = requirePositiveInteger(
      options.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS,
      'timeoutMs',
    );
    this.#maxPendingRecords = requirePositiveInteger(
      options.maxPendingRecords ?? DEFAULT_MAX_PENDING_RECORDS,
      'maxPendingRecords',
    );
  }

  /** Records written, waiting, or in flight right now. */
  get pending(): number {
    return this.#pending;
  }

  /** True once {@link close} ran; no later record is accepted. */
  get closed(): boolean {
    return this.#closedReason !== null;
  }

  /**
   * Writes one encoded record after every earlier record, and resolves once the
   * sink accepted it (or drained its buffer).
   */
  write(record: string): Promise<void> {
    if (this.#closedReason !== null) {
      return Promise.reject(this.#closedReason);
    }

    if (this.#pending >= this.#maxPendingRecords) {
      return Promise.reject(
        new TransportError({
          code: 'queue_full',
          message: `refused a write: ${this.#pending} records are already pending (limit ${this.#maxPendingRecords})`,
        }),
      );
    }

    this.#pending += 1;

    const write = this.#tail.then(() => this.#writeOne(record));
    this.#tail = write.then(
      () => {
        this.#pending -= 1;
      },
      () => {
        this.#pending -= 1;
      },
    );

    return write;
  }

  /** Fails the in-flight record and refuses every later one with `reason`. */
  close(reason: TransportError): void {
    if (this.#closedReason !== null) {
      return;
    }
    this.#closedReason = reason;

    for (const fail of [...this.#open]) {
      fail(reason);
    }
    this.#open.clear();
  }

  #writeOne(record: string): Promise<void> {
    if (this.#closedReason !== null) {
      return Promise.reject(this.#closedReason);
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const onDrain = (): void => {
        finish(null);
      };

      const finish = (error: TransportError | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.#open.delete(fail);
        this.#sink.off('drain', onDrain);
        if (error === null) {
          resolve();
        } else {
          reject(error);
        }
      };

      const fail = (error: TransportError): void => {
        finish(error);
      };

      // Not unref'd on purpose: a stalled write is exactly the case where the
      // process must stay alive long enough to report the timeout.
      const timer = setTimeout(() => {
        finish(
          new TransportError({
            code: 'write_timeout',
            message: `the child's stdin did not accept a record within ${this.#timeoutMs}ms`,
          }),
        );
      }, this.#timeoutMs);

      this.#open.add(fail);

      let accepted: boolean;
      try {
        accepted = this.#sink.write(record);
      } catch (error) {
        finish(
          new TransportError({
            code: 'stdin_closed',
            message: 'writing to the child failed',
            cause: error,
          }),
        );
        return;
      }

      if (accepted) {
        finish(null);
        return;
      }

      this.#sink.once('drain', onDrain);
    });
  }
}
