/**
 * The Pi RPC command client of issue #4.
 *
 * One client is bound to one session's transport — `{ sessionId, transport }` —
 * and nothing else. It holds no registry and no "current session", so a steer or
 * an abort can only ever reach the child it was constructed for
 * (`docs/architecture.md:109` keeps `src/rpc/` unable to import `sessions`).
 *
 * The client composes the three pieces the plane already has: frame building and
 * input validation (`./commands.js`), the transport's correlated `request`, and
 * response projection. Its only policy is that a command result never claims
 * more than acceptance: a lost response, a timeout, or a dead child is `unknown`
 * (`docs/architecture.md:355,444`).
 */

import { randomUUID } from 'node:crypto';

import type { AbortSignalLike, PendingRequestOptions } from '../transport/request-correlator.js';
import { TransportError } from '../transport/errors.js';

import {
  buildCommandFrame,
  projectCommandFailure,
  projectCommandResponse,
  type CommandContext,
  type CommandRequest,
  type CommandResult,
  type PromptInput,
  type SteerInput,
} from './commands.js';
import { RpcError } from './errors.js';

/** The one transport capability a command needs: a correlated request. */
export interface CommandTransport {
  request(
    frame: Record<string, unknown>,
    options?: PendingRequestOptions,
  ): Promise<Record<string, unknown>>;
}

export interface PiRpcCommandClientOptions {
  /** The session this client acts on; echoed in every result (issue #4, S7). */
  readonly sessionId: string;
  /** The transport of that session's child, as `ManagedSession.transport` exposes it. */
  readonly transport: CommandTransport;
  /** Bound for one command's response; absent keeps the transport's default. */
  readonly timeoutMs?: number;
  /** Clock seam so a result's timestamps are testable. */
  readonly now?: () => Date;
}

/** Per-call bounds a tool handler may add on top of the client's own. */
export interface CommandCallOptions {
  readonly timeoutMs?: number;
  /** Cancels this wait only; it never stops the child's work (issue #4, S8). */
  readonly signal?: AbortSignalLike;
}

function requireSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RpcError({
      code: 'invalid_command_target',
      message: `sessionId must be a non-empty string, received ${JSON.stringify(value)}`,
    });
  }
  return value;
}

/**
 * A bound must bound something.
 *
 * The correlator validates too, but it throws a `TypeError`; a caller of this
 * plane gets a typed refusal instead of a raw runtime error (issue #4, D11).
 */
function optionalPositiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RpcError({
      code: 'invalid_command_input',
      message: `${name} must be a positive integer, received ${JSON.stringify(value)}`,
    });
  }
  return value;
}

function requireTransport(value: unknown): CommandTransport {
  const transport = value as CommandTransport | undefined;
  if (transport === undefined || typeof transport.request !== 'function') {
    throw new RpcError({
      code: 'invalid_command_target',
      message: 'transport must expose a request(frame, options) function',
    });
  }
  return transport;
}

export class PiRpcCommandClient {
  readonly #sessionId: string;
  readonly #transport: CommandTransport;
  readonly #timeoutMs: number | undefined;
  readonly #now: () => Date;

  constructor(options: PiRpcCommandClientOptions) {
    this.#sessionId = requireSessionId(options.sessionId);
    this.#transport = requireTransport(options.transport);
    this.#timeoutMs = optionalPositiveInteger(options.timeoutMs, 'timeoutMs');
    this.#now = options.now ?? ((): Date => new Date());
  }

  /** Submits a prompt and returns once the child accepts, queues, or handles it. */
  prompt(input: PromptInput, options: CommandCallOptions = {}): Promise<CommandResult> {
    return this.#run({ command: 'prompt', input }, options);
  }

  /** Redirects the current turn; the child's answer decides whether it did. */
  steer(input: SteerInput, options: CommandCallOptions = {}): Promise<CommandResult> {
    return this.#run({ command: 'steer', input }, options);
  }

  /** Asks the child to stop the current turn; acceptance is not proof it stopped. */
  abort(options: CommandCallOptions = {}): Promise<CommandResult> {
    return this.#run({ command: 'abort' }, options);
  }

  /** Observes the child's state at one moment; never a completion verdict. */
  getState(options: CommandCallOptions = {}): Promise<CommandResult> {
    return this.#run({ command: 'get_state' }, options);
  }

  async #run(request: CommandRequest, options: CommandCallOptions): Promise<CommandResult> {
    // Minted here, never supplied: the id in the result is always the id that
    // was written, and two controllers can never collide (issue #4, S7).
    const callTimeoutMs = optionalPositiveInteger(options.timeoutMs, 'timeoutMs');
    const requestId = randomUUID();
    const submittedAt = this.#now().toISOString();
    // Validation happens before the transport sees anything, so a refused
    // command is provably unsent (issue #4, D11).
    const frame = buildCommandFrame(request, requestId);
    const pendingOptions: PendingRequestOptions = {
      ...(this.#timeoutMs === undefined ? {} : { timeoutMs: this.#timeoutMs }),
      ...(callTimeoutMs === undefined ? {} : { timeoutMs: callTimeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };

    try {
      const record = await this.#transport.request(frame, pendingOptions);
      return projectCommandResponse(request, this.#context(requestId, submittedAt), record);
    } catch (error) {
      if (!(error instanceof TransportError)) {
        throw error;
      }
      return projectCommandFailure(request, this.#context(requestId, submittedAt), {
        code: error.code,
        outcome: error.outcome,
        message: error.message,
      });
    }
  }

  #context(requestId: string, submittedAt: string): CommandContext {
    return {
      sessionId: this.#sessionId,
      requestId,
      submittedAt,
      settledAt: this.#now().toISOString(),
    };
  }
}
