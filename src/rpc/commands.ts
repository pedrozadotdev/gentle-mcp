/**
 * The Pi RPC command vocabulary of issue #4: `prompt`, `steer`, `abort`, and the
 * `get_state` status read.
 *
 * Two rules shape every function here:
 *
 * 1. The submitted text is the caller's text. Validation rejects, it never
 *    rewrites — no trimming, no normalization, no planner
 *    (`docs/protocols.md:175`).
 * 2. A response is acceptance, not completion. A command result therefore has a
 *    `state` that can say `accepted`, `rejected`, `observed`, or `unknown`, and
 *    never a "done" (`docs/architecture.md:427`).
 *
 * The frames themselves are the documented ones and nothing else: an
 * undocumented field is a bug, not a convenience (`pi-coding-agent/docs/rpc-commands.md`).
 */

import type { TransportErrorOutcome } from '../transport/errors.js';

import { RpcError } from './errors.js';

/** The prompt dispositions the installed protocol documents. */
export const PROMPT_DISPOSITIONS = ['started', 'queued', 'handled'] as const;
export type PromptDisposition = (typeof PROMPT_DISPOSITIONS)[number];

/** The documented ways to submit a prompt while the agent is already running. */
export const STREAMING_BEHAVIORS = ['steer', 'followUp'] as const;
export type StreamingBehavior = (typeof STREAMING_BEHAVIORS)[number];

export interface PromptInput {
  readonly message: string;
  readonly streamingBehavior?: StreamingBehavior;
}

export interface SteerInput {
  readonly message: string;
}

/** One requested command, before it has an id or a frame. */
export type CommandRequest =
  | { readonly command: 'prompt'; readonly input: PromptInput }
  | { readonly command: 'steer'; readonly input: SteerInput }
  | { readonly command: 'abort' }
  | { readonly command: 'get_state' };

export type CommandName = CommandRequest['command'];

/**
 * What the plane knows about a command.
 *
 * `accepted` — the child acknowledged it; work may or may not follow.
 * `rejected` — the child refused it, or it provably never left this process.
 * `observed` — a status read answered; it describes a moment, not an outcome.
 * `unknown` — it may have reached the child and its end state was not observed.
 */
export type CommandState = 'accepted' | 'rejected' | 'observed' | 'unknown';

export interface CommandError {
  readonly code: string;
  readonly message: string;
}

/**
 * The bounded status projection returned by `get_state`.
 *
 * Model, thinking level, and session file are deliberately absent: raw child
 * payloads are not republished (`docs/architecture.md:377`), and richer
 * inspection is #9.
 */
export interface AgentStatus {
  readonly isStreaming: boolean;
  readonly isCompacting: boolean;
  readonly messageCount: number;
  readonly pendingMessageCount: number;
}

/** The identity and timing every result carries (`docs/architecture.md:360`). */
export interface CommandContext {
  readonly sessionId: string;
  readonly requestId: string;
  readonly submittedAt: string;
  readonly settledAt: string;
}

/** The stable caller-facing result of one command (issue #4, S7). */
export interface CommandResult {
  readonly sessionId: string;
  readonly requestId: string;
  readonly command: CommandName;
  readonly state: CommandState;
  readonly submittedAt: string;
  readonly settledAt: string;
  readonly disposition?: PromptDisposition;
  readonly status?: AgentStatus;
  readonly error?: CommandError;
}

/** A transport failure, projected without a second copy of its outcome table. */
export interface CommandFailure {
  readonly code: string;
  readonly outcome: TransportErrorOutcome;
  readonly message: string;
}

/** Longest child-supplied rejection text this plane republishes. */
const MAX_ERROR_CHARS = 200;

/** The request keys each command accepts; anything else is a caller bug. */
const REQUEST_KEYS: Readonly<Record<CommandName, readonly string[]>> = {
  prompt: ['command', 'input'],
  steer: ['command', 'input'],
  abort: ['command'],
  get_state: ['command'],
};

/**
 * Documented request fields this plane deliberately does not accept yet.
 *
 * They are refused with a capability message rather than the generic
 * "undocumented" one, because telling a controller that `images` is not part of
 * the protocol would be false (`docs/protocols.md:157`).
 */
const UNSUPPORTED_DOCUMENTED_KEYS: Readonly<Record<'prompt' | 'steer', readonly string[]>> = {
  prompt: ['images'],
  steer: [],
};

/** The input keys each message-bearing command accepts. */
const INPUT_KEYS: Readonly<Record<'prompt' | 'steer', readonly string[]>> = {
  prompt: ['message', 'streamingBehavior'],
  steer: ['message'],
};

function describeValue(value: unknown): string {
  const text = typeof value === 'string' ? JSON.stringify(value) : String(value);
  return text.length <= MAX_ERROR_CHARS ? text : `${text.slice(0, MAX_ERROR_CHARS)}…`;
}

function refuse(message: string): never {
  throw new RpcError({ code: 'invalid_command_input', message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuseUnsupportedDocumented(
  record: Readonly<Record<string, unknown>>,
  command: 'prompt' | 'steer',
): void {
  for (const key of UNSUPPORTED_DOCUMENTED_KEYS[command]) {
    if (Object.hasOwn(record, key)) {
      refuse(
        `the field ${JSON.stringify(key)} is documented by the Pi RPC reference but not accepted by this command plane yet`,
      );
    }
  }
}

function refuseUnknownKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      refuse(`the field ${JSON.stringify(key)} is not part of the documented command`);
    }
  }
}

function validateMessage(command: 'prompt' | 'steer', value: unknown): string {
  if (typeof value !== 'string') {
    refuse(`${command} needs a string message, received ${describeValue(value)}`);
  }
  if (value === '') {
    refuse(`${command} needs a non-empty message`);
  }
  // Returned untouched on purpose: the caller's bytes are the prompt (S9).
  return value;
}

function validateStreamingBehavior(value: unknown): StreamingBehavior {
  if (typeof value !== 'string' || !STREAMING_BEHAVIORS.includes(value as StreamingBehavior)) {
    refuse(
      `streamingBehavior must be one of ${STREAMING_BEHAVIORS.join(', ')}, received ${describeValue(value)}`,
    );
  }
  return value as StreamingBehavior;
}

function validateInput(request: CommandRequest): void {
  refuseUnknownKeys(request, REQUEST_KEYS[request.command]);

  if (request.command === 'abort' || request.command === 'get_state') {
    return;
  }

  const input: unknown = request.input;
  if (!isRecord(input)) {
    refuse(`${request.command} needs an input object, received ${describeValue(input)}`);
  }
  refuseUnsupportedDocumented(input, request.command);
  refuseUnknownKeys(input, INPUT_KEYS[request.command]);

  // Validation runs for its effect; the frame builder reads the same values.
  validateMessage(request.command, input.message);
  if (request.command === 'prompt' && input.streamingBehavior !== undefined) {
    validateStreamingBehavior(input.streamingBehavior);
  }
}

/**
 * Builds the wire frame for one command.
 *
 * The id is minted by the caller because the transport correlates on it
 * (`docs/protocols.md:143`); an empty one could never be matched to a response.
 */
export function buildCommandFrame(
  request: CommandRequest,
  requestId: string,
): Record<string, unknown> {
  if (typeof requestId !== 'string' || requestId === '') {
    refuse(`a command needs a non-empty string id, received ${describeValue(requestId)}`);
  }
  if (!isRecord(request) || typeof request.command !== 'string') {
    refuse(`a command needs a documented command name, received ${describeValue(request)}`);
  }
  if (!Object.hasOwn(REQUEST_KEYS, request.command)) {
    refuse(`the command ${describeValue(request.command)} is not documented`);
  }

  validateInput(request);

  switch (request.command) {
    case 'prompt': {
      const frame: Record<string, unknown> = {
        id: requestId,
        type: 'prompt',
        message: request.input.message,
      };
      if (request.input.streamingBehavior !== undefined) {
        frame['streamingBehavior'] = validateStreamingBehavior(request.input.streamingBehavior);
      }
      return frame;
    }
    case 'steer':
      return { id: requestId, type: 'steer', message: request.input.message };
    case 'abort':
      return { id: requestId, type: 'abort' };
    case 'get_state':
      return { id: requestId, type: 'get_state' };
  }
}

/** The dispositions each command documents; `abort` documents none (S31). */
const DISPOSITIONS_BY_COMMAND: Readonly<Record<CommandName, readonly PromptDisposition[]>> = {
  prompt: PROMPT_DISPOSITIONS,
  steer: ['queued', 'handled'],
  abort: [],
  get_state: [],
};

function boundedText(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    return fallback;
  }
  return value.length <= MAX_ERROR_CHARS ? value : value.slice(0, MAX_ERROR_CHARS);
}

function baseResult(request: CommandRequest, context: CommandContext): CommandResult {
  return {
    sessionId: context.sessionId,
    requestId: context.requestId,
    command: request.command,
    state: 'unknown',
    submittedAt: context.submittedAt,
    settledAt: context.settledAt,
  };
}

function invalidResponseResult(
  request: CommandRequest,
  context: CommandContext,
  reason: string,
): CommandResult {
  return {
    ...baseResult(request, context),
    state: 'unknown',
    error: { code: 'invalid_response', message: reason },
  };
}

function rejectedResult(
  request: CommandRequest,
  context: CommandContext,
  message: string,
): CommandResult {
  return {
    ...baseResult(request, context),
    state: 'rejected',
    error: {
      code: 'command_rejected',
      message: boundedText(message, 'the child rejected the command'),
    },
  };
}

function readDisposition(command: CommandName, data: unknown): PromptDisposition | undefined {
  const documented = DISPOSITIONS_BY_COMMAND[command];
  if (!isRecord(data)) {
    return undefined;
  }
  const disposition = data['disposition'];
  return typeof disposition === 'string' && documented.includes(disposition as PromptDisposition)
    ? (disposition as PromptDisposition)
    : undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Reads the documented `get_state` fields, or reports why they cannot be read. */
function readStatus(data: unknown): { readonly status: AgentStatus } | { readonly reason: string } {
  if (!isRecord(data)) {
    return { reason: 'the get_state answer carries no data object' };
  }
  const { isStreaming, isCompacting, messageCount, pendingMessageCount } = data;
  if (typeof isStreaming !== 'boolean' || typeof isCompacting !== 'boolean') {
    return { reason: 'the get_state answer is missing boolean isStreaming/isCompacting' };
  }
  if (!isCount(messageCount) || !isCount(pendingMessageCount)) {
    return { reason: 'the get_state answer is missing integer messageCount/pendingMessageCount' };
  }
  return { status: { isStreaming, isCompacting, messageCount, pendingMessageCount } };
}

/**
 * Projects one received response record onto the stable result shape.
 *
 * Everything is checked before it is trusted: a record that is not the
 * response for this exact id, or that is not shaped like a response, is
 * `unknown` — the command may have run, and nothing here may claim it did not
 * (`docs/architecture.md:355`).
 */
export function projectCommandResponse(
  request: CommandRequest,
  context: CommandContext,
  record: Record<string, unknown>,
): CommandResult {
  if (record['type'] !== 'response') {
    return invalidResponseResult(
      request,
      context,
      'the child answered with a record that is not a response',
    );
  }
  if (record['id'] !== context.requestId) {
    return invalidResponseResult(
      request,
      context,
      'the response id does not match the submitted request id',
    );
  }
  if (record['command'] !== request.command) {
    return invalidResponseResult(
      request,
      context,
      'the response command does not match the submitted command',
    );
  }

  const success = record['success'];
  if (typeof success !== 'boolean') {
    return invalidResponseResult(request, context, 'the response has no boolean success field');
  }
  if (!success) {
    const reason = record['error'];
    return rejectedResult(request, context, typeof reason === 'string' ? reason : '');
  }

  if (request.command === 'get_state') {
    const read = readStatus(record['data']);
    if ('reason' in read) {
      return invalidResponseResult(request, context, read.reason);
    }
    return { ...baseResult(request, context), state: 'observed', status: read.status };
  }

  const result: CommandResult = { ...baseResult(request, context), state: 'accepted' };
  const disposition = readDisposition(request.command, record['data']);
  return disposition === undefined ? result : { ...result, disposition };
}

/**
 * Projects a transport failure.
 *
 * The transport already classifies each code as `not-sent` or `unknown`
 * (`src/transport/errors.ts:59`), so this cannot disagree with it: only a
 * provably unsent command is `rejected`, and everything else stays `unknown`.
 */
export function projectCommandFailure(
  request: CommandRequest,
  context: CommandContext,
  failure: CommandFailure,
): CommandResult {
  return {
    ...baseResult(request, context),
    state: failure.outcome === 'not-sent' ? 'rejected' : 'unknown',
    error: { code: failure.code, message: boundedText(failure.message, failure.code) },
  };
}
