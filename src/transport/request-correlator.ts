/**
 * Correlation of outer Pi RPC responses by request `id`.
 *
 * ## What it does and does not know
 *
 * `docs/protocols.md:144`: "Every command may carry an optional string `id`; the
 * matching `response` repeats it." That is the only rule this module applies. It
 * never reads `command`, `data`, or any other field, so it cannot interpret RPC
 * semantics — in particular it never treats a `response` as task completion
 * (`docs/protocols.md:164-177`: a successful `prompt` response is acceptance, not
 * completion). The caller receives the whole response record and decides.
 *
 * ## Why the type check is not optional (S11)
 *
 * `extension_ui_request` also carries a required `id`, in its own namespace. If
 * correlation used the `id` alone, a dialog whose id collided with a pending
 * request would resolve that request with a dialog record. A record therefore
 * correlates only when its `type` is `"response"` **and** its `id` matches a
 * pending request; everything else is reported as `not-a-response` and left for
 * the event router.
 *
 * ## Settled is settled (`docs/architecture.md:386`)
 *
 * A response that arrives after its request timed out, was cancelled, or already
 * resolved is reported as `unmatched` and discarded. It is never re-matched to a
 * later request, even if the id were reused, because a late answer describes a
 * command whose effect is already unknown. For that reason a settled id is
 * refused on registration instead of being silently accepted into a second wait.
 *
 * ## A timeout does not cancel the write
 *
 * The deadline starts at registration, while the frame may still be waiting
 * behind stdin backpressure. A timed-out frame can therefore still reach the
 * child: its outcome is `unknown`, never `not-sent`, and a caller must not retry
 * a timed-out command as if it never ran.
 */
import { TransportError } from './errors.js';

/** How long a command may wait for its response by default. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** How many commands may be outstanding at once by default. */
export const DEFAULT_MAX_PENDING_REQUESTS = 64;

/**
 * How many settled request ids are remembered so they cannot be reused.
 *
 * A response is matched by id alone, so reusing an id would let the answer to a
 * command that already timed out resolve an unrelated later command. Refusing
 * the reuse is what makes "settled is settled" a property of this table instead
 * of a promise the caller has to keep. The memory is bounded: an id retired
 * longer than this many commands ago is no longer guarded, which is why callers
 * still mint a fresh id per command.
 */
export const SETTLED_ID_MEMORY = 1024;

/**
 * The part of an `AbortSignal` this correlator uses.
 *
 * Structural and native-compatible, so callers pass a real `AbortSignal` while a
 * test can observe that the listener was removed when the request settled.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** Construction options for {@link RequestCorrelator}. */
export interface RequestCorrelatorOptions {
  readonly requestTimeoutMs?: number;
  readonly maxPendingRequests?: number;
}

/** Per-request overrides. */
export interface PendingRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignalLike;
}

/** What a record meant for the pending table. */
export type CorrelationResult =
  | { readonly kind: 'matched'; readonly id: string }
  | { readonly kind: 'not-a-response' }
  | { readonly kind: 'unmatched'; readonly id: string };

interface PendingEntry {
  readonly settle: (error: TransportError | null, record?: Record<string, unknown>) => void;
}

/**
 * A live registration.
 *
 * Returned instead of a bare promise so the caller can (a) hand the
 * `promise` upward and (b) abandon the registration when the frame turns out
 * never to have reached the child, without guessing whether the id is still
 * pending.
 */
export interface PendingRequestHandle {
  readonly id: string;
  readonly promise: Promise<Record<string, unknown>>;
  /** Settles this registration with `error`; a no-op once it settled already. */
  fail(error: TransportError): void;
}

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer, received ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Pending-request table: one promise per outstanding command, settled by a
 * response, a timeout, a cancellation, or a process failure.
 */
export class RequestCorrelator {
  readonly #requestTimeoutMs: number;
  readonly #maxPendingRequests: number;
  readonly #pending = new Map<string, PendingEntry>();
  /** Ids of commands that already settled, in settle order, bounded. */
  readonly #settled = new Set<string>();

  constructor(options: RequestCorrelatorOptions = {}) {
    this.#requestTimeoutMs = requirePositiveInteger(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      'requestTimeoutMs',
    );
    this.#maxPendingRequests = requirePositiveInteger(
      options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS,
      'maxPendingRequests',
    );
  }

  /** Outstanding commands right now. */
  get size(): number {
    return this.#pending.size;
  }

  /** The ids of the outstanding commands, in registration order. */
  pendingIds(): string[] {
    return [...this.#pending.keys()];
  }

  /**
   * Starts waiting for the response to `id`.
   *
   * Refusals are **synchronous throws**, not rejections: a caller that is
   * refused must be able to decide, in the same tick, that the frame is not
   * worth writing. Only outcomes that happen over time (response, timeout,
   * cancellation, process failure) arrive on the returned promise.
   *
   * @throws {TransportError} with code `invalid_record` (bad or duplicate id),
   * `queue_full` (too many outstanding), or `cancelled` (already aborted).
   */
  register(id: string, options: PendingRequestOptions = {}): PendingRequestHandle {
    if (id === '') {
      throw new TransportError({
        code: 'invalid_record',
        message: 'a request id must be a non-empty string',
      });
    }

    if (this.#pending.has(id)) {
      throw new TransportError({
        code: 'invalid_record',
        message: `request id ${JSON.stringify(id)} is already pending`,
      });
    }

    if (this.#settled.has(id)) {
      throw new TransportError({
        code: 'invalid_record',
        message: `request id ${JSON.stringify(id)} was already used by a settled request; ids must be unique`,
      });
    }

    if (this.#pending.size >= this.#maxPendingRequests) {
      throw new TransportError({
        code: 'queue_full',
        message: `refused request ${JSON.stringify(id)}: ${this.#pending.size} requests are outstanding (limit ${this.#maxPendingRequests})`,
      });
    }

    const signal = options.signal;
    if (signal?.aborted === true) {
      throw new TransportError({
        code: 'cancelled',
        message: `request ${JSON.stringify(id)} was cancelled before it was sent`,
      });
    }

    const timeoutMs = requirePositiveInteger(
      options.timeoutMs ?? this.#requestTimeoutMs,
      'timeoutMs',
    );

    // Set inside the executor, which runs synchronously, so the handle can fail
    // the registration as soon as `register` returns.
    let fail: (error: TransportError) => void = () => {};

    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;

      const onAbort = (): void => {
        settle(
          new TransportError({
            code: 'cancelled',
            message: `request ${JSON.stringify(id)} was cancelled`,
          }),
        );
      };

      const settle = (error: TransportError | null, record?: Record<string, unknown>): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.#pending.delete(id);
        this.#rememberSettled(id);

        if (error === null) {
          resolve(record ?? {});
        } else {
          reject(error);
        }
      };

      // Not unref'd: a command timeout is a fact the caller is waiting for.
      const timer = setTimeout(() => {
        settle(
          new TransportError({
            code: 'request_timeout',
            message: `no response to request ${JSON.stringify(id)} within ${timeoutMs}ms; its outcome is unknown`,
          }),
        );
      }, timeoutMs);

      this.#pending.set(id, { settle });
      signal?.addEventListener('abort', onAbort);
      fail = (error: TransportError): void => {
        settle(error);
      };
    });

    return {
      id,
      promise,
      fail: (error: TransportError): void => {
        fail(error);
      },
    };
  }

  /** Settles the pending request a record belongs to, if any. */
  resolve(record: Record<string, unknown>): CorrelationResult {
    if (record['type'] !== 'response') {
      return { kind: 'not-a-response' };
    }

    const id = record['id'];
    if (typeof id !== 'string' || id === '') {
      return { kind: 'not-a-response' };
    }

    const pending = this.#pending.get(id);
    if (pending === undefined) {
      return { kind: 'unmatched', id };
    }

    pending.settle(null, record);
    return { kind: 'matched', id };
  }

  /**
   * Rejects every pending request with `error` and empties the table.
   *
   * Used when the child exits, a protocol desync locks the stream, or a shutdown
   * starts: no caller may be left waiting on a process that is gone (S15).
   */
  failAll(error: TransportError): void {
    for (const pending of [...this.#pending.values()]) {
      pending.settle(error);
    }
  }

  #rememberSettled(id: string): void {
    this.#settled.add(id);

    while (this.#settled.size > SETTLED_ID_MEMORY) {
      const oldest = this.#settled.values().next();
      if (oldest.done === true) {
        return;
      }
      this.#settled.delete(oldest.value);
    }
  }
}
