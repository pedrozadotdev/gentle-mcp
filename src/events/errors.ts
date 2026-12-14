/**
 * Typed failures of the headless dialog plane (issue #6).
 *
 * Every refusal a controller can observe carries a stable `code`, so the MCP
 * tool layer (#8) maps it to a result without matching message text, and
 * `outcome` answers the only question a caller may not guess: did the answer
 * reach the child? The split is the transport's own (`docs/architecture.md:445`).
 *
 * - `dialog_write_failed` — the frame provably never reached the child
 *   (`not-sent`): the dialog was returned to pending, because the child is still
 *   blocked on it and no answer exists yet.
 * - `dialog_write_unknown` — the frame may or may not have been handled. The
 *   dialog stays consumed and MUST NOT be answered again.
 *
 * Local refusals (`dialog_not_found`, `dialog_expired`, `dialog_already_answered`,
 * `dialog_session_closed`, `invalid_dialog_answer`) are raised before anything is
 * written, so "nothing was sent" is a fact a caller can rely on
 * (`docs/security.md:266`).
 */

/** Every way a dialog answer can be refused. */
export const DIALOG_ERROR_CODES = [
  'invalid_dialog_answer',
  'dialog_not_found',
  'dialog_expired',
  'dialog_already_answered',
  'dialog_incarnation_mismatch',
  'dialog_session_closed',
  'dialog_write_failed',
  'dialog_write_unknown',
] as const;

export type DialogErrorCode = (typeof DIALOG_ERROR_CODES)[number];

/** Whether an answer attempt could have reached the child. */
export type DialogDeliveryOutcome = 'not-sent' | 'unknown';

/** The lifecycle state a refused dialog was observed in, when it exists. */
export type DialogErrorState = 'pending' | 'answered' | 'cancelled' | 'expired' | 'closed';

/** Construction input for {@link DialogError}. */
export interface DialogErrorOptions {
  readonly code: DialogErrorCode;
  readonly message: string;
  readonly sessionId?: string | undefined;
  readonly dialogId?: string | undefined;
  readonly dialogState?: DialogErrorState | undefined;
  readonly outcome?: DialogDeliveryOutcome | undefined;
  readonly cause?: unknown;
}

/**
 * Raised for every dialog-plane failure.
 *
 * The message carries the code so a log line is identifiable on its own; the
 * fields carry the same facts structurally. This mirrors `TransportError`
 * (`src/transport/errors.ts`) and `SessionError` (`src/sessions/errors.ts`),
 * because all three feed the same tool results.
 */
export class DialogError extends Error {
  readonly code: DialogErrorCode;
  readonly sessionId: string | undefined;
  readonly dialogId: string | undefined;
  readonly dialogState: DialogErrorState | undefined;
  readonly outcome: DialogDeliveryOutcome | undefined;

  constructor(options: DialogErrorOptions) {
    // `cause` is the ES2022 native slot, so a wrapper keeps the original error
    // inspectable without redeclaring the base member.
    super(`${options.message} [${options.code}]`, { cause: options.cause });
    this.name = 'DialogError';
    this.code = options.code;
    this.sessionId = options.sessionId;
    this.dialogId = options.dialogId;
    this.dialogState = options.dialogState;
    this.outcome = options.outcome;
  }
}
