/**
 * Typed failures of the session plane.
 *
 * Every rejection a caller can observe carries a stable `code`, so a tool layer
 * can map it to a result without matching on message text, and a message that
 * names the offending workspace or session rather than a raw OS error
 * (`docs/security.md:246`).
 */
export const SESSION_ERROR_CODES = [
  'invalid_workspace_path',
  'workspace_root_required',
  'workspace_root_invalid',
  'workspace_not_found',
  'workspace_not_a_directory',
  'workspace_not_allowed',
  'workspace_changed',
  'workspace_in_use',
  'session_limit_reached',
  'session_not_found',
  'shutting_down',
  'shell_incompatible',
  'shell_probe_failed',
  'spawn_failed',
] as const;

/** Longest value fragment a diagnostic repeats back to the caller. */
const MAX_DESCRIBED_VALUE_CHARS = 200;

/**
 * Renders a value for a diagnostic: quoted and escaped, so control bytes never
 * reach a log line, and bounded, so a hostile argument cannot inflate one.
 */
export function describeValue(value: unknown): string {
  const text =
    typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value));
  return text.length > MAX_DESCRIBED_VALUE_CHARS
    ? `${text.slice(0, MAX_DESCRIBED_VALUE_CHARS)}…`
    : text;
}

export type SessionErrorCode = (typeof SESSION_ERROR_CODES)[number];

/** Construction input for {@link SessionError}. */
export interface SessionErrorOptions {
  readonly code: SessionErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * Raised for every session-plane failure.
 *
 * The message carries the code so a log line is identifiable on its own; the
 * fields carry the same facts structurally. This mirrors `TransportError`
 * (`src/transport/errors.ts`), because both planes feed the same tool results.
 */
export class SessionError extends Error {
  readonly code: SessionErrorCode;

  constructor(options: SessionErrorOptions) {
    // `cause` is the ES2022 native slot, so a wrapper keeps the original error
    // inspectable without redeclaring the base member.
    super(`${options.message} [${options.code}]`, { cause: options.cause });
    this.name = 'SessionError';
    this.code = options.code;
  }
}
