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
 * command whose effect is already unknown.
 */
import { TransportError } from './errors.js';

/** How long a command may wait for its response by default. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** How many commands may be outstanding at once by default. */
export const DEFAULT_MAX_PENDING_REQUESTS = 64;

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

interface PendingRequest {
  readonly settle: (error: TransportError | null, record?: Record<string, unknown>) => void;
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
  readonly #pending = new Map<string, PendingRequest>();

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
   * @throws never — failures arrive as a rejected promise carrying the
   * {@link TransportError} that ended the wait.
   */
  register(id: string, options: PendingRequestOptions = {}): Promise<Record<string, unknown>> {
    if (id === '') {
      return Promise.reject(
        new TransportError({
          code: 'invalid_record',
          message: 'a request id must be a non-empty string',
        }),
      );
    }

    if (this.#pending.has(id)) {
      return Promise.reject(
        new TransportError({
          code: 'invalid_record',
          message: `request id ${JSON.stringify(id)} is already pending`,
        }),
      );
    }

    if (this.#pending.size >= this.#maxPendingRequests) {
      return Promise.reject(
        new TransportError({
          code: 'queue_full',
          message: `refused request ${JSON.stringify(id)}: ${this.#pending.size} requests are outstanding (limit ${this.#maxPendingRequests})`,
        }),
      );
    }

    const signal = options.signal;
    if (signal?.aborted === true) {
      return Promise.reject(
        new TransportError({
          code: 'cancelled',
          message: `request ${JSON.stringify(id)} was cancelled before it was sent`,
        }),
      );
    }

    const timeoutMs = requirePositiveInteger(
      options.timeoutMs ?? this.#requestTimeoutMs,
      'timeoutMs',
    );

    return new Promise<Record<string, unknown>>((resolve, reject) => {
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
    });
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
}
