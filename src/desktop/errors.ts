/**
 * Typed failures of the Gentle Shell Desktop RPC client.
 *
 * Every failure a caller can observe is a {@link DesktopRpcError} with a stable
 * `code`, so an upper layer (`src/desktop/client.ts`, `src/mcp/`) can react
 * without matching message text. `outcome` answers the only question the caller
 * may not guess: did the domain method reach the child?
 *
 * - `not-sent` — the request provably never reached the child: it was refused
 *   locally (a bad method name, an oversized payload, an unadvertised method, a
 *   read-only capability state) or the child refused it before running the
 *   method (`unsupported_method`, `invalid_request`, a `session_switching`
 *   refusal).
 * - `unknown` — the request may or may not have been handled. A timed-out,
 *   cancelled, malformed, or remotely failed request keeps the state the
 *   protocol document requires (`docs/protocols.md:449`): `unknown`, never
 *   success and never idle.
 *
 * The four codes the protocol itself defines (`invalid_request`,
 * `unsupported_method`, `internal_error`, `session_switching`) are preserved
 * verbatim, because `docs/protocols.md:450-451` prescribes a different reaction
 * for each. Any other remote code is reported as `remote_error` with the
 * original string in `remoteCode`, so an unknown vendor code can never be
 * mistaken for one of the frozen four.
 */

/** Every failure the Desktop RPC client reports. */
export type DesktopRpcErrorCode =
  // Codes defined by the Desktop RPC protocol (`docs/protocols.md:320-328`).
  | 'invalid_request'
  | 'unsupported_method'
  | 'internal_error'
  | 'session_switching'
  // A remote code outside the frozen set, preserved in `remoteCode`.
  | 'remote_error'
  // Local refusals: nothing was written.
  | 'request_too_large'
  | 'invalid_section'
  | 'capabilities_unavailable'
  | 'queue_full'
  | 'client_closed'
  // Observed defects.
  | 'malformed_payload'
  | 'request_timeout'
  | 'cancelled'
  | 'prompt_rejected'
  | 'capability_probe_failed'
  | 'transport_failure';

/** Whether the domain method could have reached the child. */
export type DesktopRpcErrorOutcome = 'not-sent' | 'unknown';

/** The outcome each code implies; the table is the contract, not a guess. */
export const DESKTOP_RPC_ERROR_OUTCOMES: Readonly<
  Record<DesktopRpcErrorCode, DesktopRpcErrorOutcome>
> = {
  invalid_request: 'not-sent',
  unsupported_method: 'not-sent',
  internal_error: 'unknown',
  session_switching: 'not-sent',
  remote_error: 'unknown',
  request_too_large: 'not-sent',
  invalid_section: 'not-sent',
  capabilities_unavailable: 'not-sent',
  queue_full: 'not-sent',
  client_closed: 'not-sent',
  malformed_payload: 'unknown',
  request_timeout: 'unknown',
  cancelled: 'unknown',
  prompt_rejected: 'unknown',
  capability_probe_failed: 'unknown',
  transport_failure: 'unknown',
};

/** The protocol's own error codes, in the order the document lists them. */
export const DESKTOP_PROTOCOL_ERROR_CODES = [
  'invalid_request',
  'unsupported_method',
  'internal_error',
  'session_switching',
] as const satisfies readonly DesktopRpcErrorCode[];

/** One of the four codes the protocol defines. */
export type DesktopProtocolErrorCode = (typeof DESKTOP_PROTOCOL_ERROR_CODES)[number];

/** Narrows an arbitrary remote code to one the protocol defines. */
export function isDesktopProtocolErrorCode(code: string): code is DesktopProtocolErrorCode {
  return (DESKTOP_PROTOCOL_ERROR_CODES as readonly string[]).includes(code);
}

/** Documented remote refusals that prove the method did not run. */
const REMOTE_PRE_EXECUTION_CODES = new Set(['not_found', 'sessions_unavailable']);

/** Where capability discovery stood when a failure was raised. */
export type DesktopCapabilityState = 'unknown' | 'discovering' | 'ready' | 'failed';

/**
 * The session's capability state and advertised contract at failure time (issue
 * #9, D4). An external agent reads it to adapt its next call instead of guessing
 * which method the session actually supports.
 */
export interface DesktopCapabilitySnapshot {
  readonly state: DesktopCapabilityState;
  readonly methods: readonly string[];
  readonly events: readonly string[];
}

/** An empty capability snapshot for a session with no discovered contract. */
export function emptyCapabilitySnapshot(state: DesktopCapabilityState): DesktopCapabilitySnapshot {
  return { state, methods: [], events: [] };
}

/** Construction input for {@link DesktopRpcError}. */
export interface DesktopRpcErrorOptions {
  readonly code: DesktopRpcErrorCode;
  readonly message: string;
  /**
   * Overrides the table. A rejected prompt write keeps the transport's own
   * verdict: a local refusal is `not-sent`, a partial write is `unknown`, and
   * only the transport can tell them apart.
   */
  readonly outcome?: DesktopRpcErrorOutcome | undefined;
  /** The inner Desktop RPC id this failure belongs to, when there is one. */
  readonly requestId?: string | null | undefined;
  /** The remote code, when `code` is `remote_error`. */
  readonly remoteCode?: string | undefined;
  /** The method whose call failed, when the failure belongs to a call. */
  readonly method?: string | undefined;
  /** The session's capability snapshot at the time of failure, when known. */
  readonly capabilities?: DesktopCapabilitySnapshot | undefined;
  readonly cause?: unknown;
}

/**
 * Raised for every Desktop RPC failure.
 *
 * The message carries the code so a log line is identifiable on its own; the
 * fields carry the same facts structurally. `baseMessage` keeps the message
 * before the code suffix so wrapping the error never has to parse `message`.
 */
export class DesktopRpcError extends Error {
  readonly code: DesktopRpcErrorCode;
  readonly outcome: DesktopRpcErrorOutcome;
  readonly requestId: string | null | undefined;
  readonly remoteCode: string | undefined;
  readonly method: string | undefined;
  readonly capabilities: DesktopCapabilitySnapshot | undefined;
  /** The caller-supplied message without the trailing ` [code]` suffix. */
  readonly baseMessage: string;

  constructor(options: DesktopRpcErrorOptions) {
    // `cause` is the ES2022 native slot, so a wrapper keeps the original error
    // inspectable without redeclaring the base member.
    super(`${options.message} [${options.code}]`, { cause: options.cause });
    this.name = 'DesktopRpcError';
    this.code = options.code;
    this.outcome = options.outcome ?? DESKTOP_RPC_ERROR_OUTCOMES[options.code];
    this.requestId = options.requestId;
    this.remoteCode = options.remoteCode;
    this.method = options.method;
    this.capabilities = options.capabilities;
    this.baseMessage = options.message;
  }
}

/**
 * Turns a protocol error payload into a typed failure.
 *
 * `docs/protocols.md:450` requires `unsupported_method` to be read as
 * "unavailable, re-read capabilities", and `:451` requires `invalid_request` to
 * be read as a client bug that is never retried unchanged; both reactions start
 * from the preserved code, which is why an unknown remote code is not folded
 * into either of them.
 */
export function desktopErrorFromRemote(
  requestId: string | null,
  method: string | undefined,
  error: { readonly code: string; readonly message: string },
  capabilities?: DesktopCapabilitySnapshot,
): DesktopRpcError {
  const shared = {
    message: error.message === '' ? `remote ${error.code} without a message` : error.message,
    requestId,
    method,
    ...(capabilities === undefined ? {} : { capabilities }),
  };
  if (isDesktopProtocolErrorCode(error.code)) {
    return new DesktopRpcError({ ...shared, code: error.code });
  }
  return new DesktopRpcError({
    ...shared,
    code: 'remote_error',
    remoteCode: error.code,
    ...(REMOTE_PRE_EXECUTION_CODES.has(error.code) ? { outcome: 'not-sent' } : {}),
  });
}
