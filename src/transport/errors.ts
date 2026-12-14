/**
 * Typed failures of the managed child-process transport.
 *
 * Every failure a caller can observe is a {@link TransportError} with a stable
 * `code`, so an upper layer (`src/rpc/`, `src/sessions/`) can react without
 * matching message text. `outcome` answers the only question the caller may not
 * guess: did the command reach the child?
 *
 * - `not-sent` — the command provably never reached the child's stdin: it was
 *   refused locally, before or instead of a write.
 * - `unknown` — the command may or may not have been handled. A timed-out,
 *   cancelled, partially written, or desynced command keeps the state the
 *   protocol document requires (`docs/protocols.md:451`, `:452`): `unknown`,
 *   never success and never idle.
 *
 * A `cancelled` command is `unknown` because cancellation races an in-flight
 * write: the transport cannot prove the child never saw the frame.
 *
 * `shutting_down` and `shutdown_abandoned` split a shutdown along the same line:
 * the first is a refusal raised before anything was written (`not-sent`), the
 * second settles a command whose frame was already queued or written, which a
 * session layer must never retry.
 *
 * `event_overflow` means delivery itself failed: the bounded subscriber queue had
 * to discard a critical event (a dialog, a desync, a lifecycle fact), so the
 * session's view of its child is incomplete. It is `unknown`, not a refusal — the
 * child may be waiting for an answer nobody will send.
 */

/** Every failure the transport reports, grouped by the layer that raises it. */
export type TransportErrorCode =
  // Local misuse and refusal: nothing was written.
  | 'invalid_record'
  | 'queue_full'
  | 'not_ready'
  | 'shutting_down'
  // Spawn and readiness.
  | 'spawn_failed'
  | 'startup_timeout'
  // Writing to the child.
  | 'write_timeout'
  | 'stdin_closed'
  // Reading from the child.
  | 'protocol_desync'
  | 'record_too_large'
  // Process and request lifetime.
  | 'process_exit'
  | 'request_timeout'
  | 'cancelled'
  // A shutdown whose frames were already handed to the child.
  | 'shutdown_abandoned'
  // Delivery itself failed: a critical event was discarded before a subscriber saw it.
  | 'event_overflow';

/** Whether a command could have reached the child. */
export type TransportErrorOutcome = 'not-sent' | 'unknown';

/** The outcome each code implies; the table is the contract, not a guess. */
export const TRANSPORT_ERROR_OUTCOMES: Readonly<Record<TransportErrorCode, TransportErrorOutcome>> =
  {
    invalid_record: 'not-sent',
    queue_full: 'not-sent',
    not_ready: 'not-sent',
    shutting_down: 'not-sent',
    spawn_failed: 'not-sent',
    startup_timeout: 'not-sent',
    write_timeout: 'unknown',
    stdin_closed: 'unknown',
    protocol_desync: 'unknown',
    record_too_large: 'unknown',
    process_exit: 'unknown',
    request_timeout: 'unknown',
    cancelled: 'unknown',
    shutdown_abandoned: 'unknown',
    event_overflow: 'unknown',
  };

/** Construction input for {@link TransportError}. */
export interface TransportErrorOptions {
  readonly code: TransportErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * Raised for every transport failure.
 *
 * The message carries the code so a log line is identifiable on its own; the
 * fields carry the same facts structurally.
 */
export class TransportError extends Error {
  readonly code: TransportErrorCode;
  readonly outcome: TransportErrorOutcome;

  constructor(options: TransportErrorOptions) {
    // `cause` is the ES2022 native slot, so a wrapper keeps the original error
    // inspectable without redeclaring the base member.
    super(`${options.message} [${options.code}]`, { cause: options.cause });
    this.name = 'TransportError';
    this.code = options.code;
    this.outcome = TRANSPORT_ERROR_OUTCOMES[options.code];
  }
}
