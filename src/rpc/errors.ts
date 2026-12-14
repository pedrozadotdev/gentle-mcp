/**
 * Typed failures of the Pi RPC command plane.
 *
 * The plane is the caller-facing half of `docs/architecture.md` §7: a command is
 * validated here before it is written, and the transport stays the only thing
 * that talks to the child's stdio. Local refusals are typed instead of thrown as
 * strings, so "nothing was sent" is a fact a caller can rely on
 * (`docs/security.md:266`).
 */

/** Every way a command can be refused before the child sees it. */
export const RPC_ERROR_CODES = ['invalid_command_input', 'invalid_command_target'] as const;

export type RpcErrorCode = (typeof RPC_ERROR_CODES)[number];

export interface RpcErrorOptions {
  readonly code: RpcErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}

export class RpcError extends Error {
  readonly code: RpcErrorCode;

  constructor(options: RpcErrorOptions) {
    super(
      `${options.message} [${options.code}]`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'RpcError';
    this.code = options.code;
  }
}
