/**
 * Tool error mapping (issue #8, S13).
 *
 * A tool handler never throws out of the MCP layer: every failure becomes a
 * `CallToolResult` with `isError: true` and a stable, documented shape. The
 * external controller reads `structuredContent.error.code` and decides what to
 * do next; the free-text `content` repeats the same two fields for clients that
 * render nothing else.
 *
 * Nothing here copies a stack trace, a child process payload, or an environment
 * value. A message that came from the child is the one this server already
 * validated when it built the error, and an unrecognized failure is reported as
 * `internal_error` with a fixed sentence, never with `String(unknown)` — a
 * thrown value is not guaranteed to be safe or small.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { ConfigError } from '../config.js';
import {
  MAX_DIAGNOSTIC_MESSAGE_CHARS,
  createRedactor,
  truncateText,
  type Redactor,
} from '../diagnostics.js';
import { DesktopRpcError, type DesktopCapabilitySnapshot } from '../desktop/errors.js';
import { DialogError, EventsError } from '../events/errors.js';
import { RpcError } from '../rpc/errors.js';
import { ToolLimitError } from './limits.js';
import { SessionError } from '../sessions/errors.js';
import { TransportError } from '../transport/errors.js';

/** The failure envelope every failing tool call carries. */
export interface ToolErrorBody {
  /** The stable machine code, taken from whichever layer failed. */
  readonly code: string;
  /** One actionable sentence. Never a stack trace. */
  readonly message: string;
  /**
   * Whether the command may have reached the child.
   *
   * `not-sent` means retrying is safe; `unknown` means the controller must not
   * replay it blindly. Only the layers that track this distinction report it.
   */
  readonly outcome?: 'not-sent' | 'unknown';
  /** The session the failure belongs to, when one is known. */
  readonly sessionId?: string;
  /** The dialog the failure belongs to, when one is known. */
  readonly dialogId?: string;
  /** The Desktop RPC method that failed, when one was called. */
  readonly method?: string;
  /** The code the child reported, distinct from this server's own code. */
  readonly remoteCode?: string;
  /** The session's capability snapshot at failure time, when known (S10). */
  readonly capabilities?: DesktopCapabilitySnapshot;
}

const DEFAULT_REDACTOR = createRedactor();
const MAX_ERROR_FIELD_CHARS = 512;
const MAX_ERROR_CAPABILITY_ENTRIES = 32;

/** The MCP error result, as the SDK expects it. */
function errorResult(body: ToolErrorBody): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: `${body.code}: ${body.message}` }],
    structuredContent: { error: body },
  };
}

/** Redacts child-derived text fields before an error body reaches MCP content or logs. */
function redactBody(body: ToolErrorBody, redactor: Redactor): ToolErrorBody {
  const bounded = (text: string, limit: number = MAX_DIAGNOSTIC_MESSAGE_CHARS): string =>
    truncateText(redactor.redactText(text), limit);
  const field = (text: string): string => bounded(text, MAX_ERROR_FIELD_CHARS);
  return {
    ...body,
    message: bounded(body.message),
    ...(body.sessionId === undefined ? {} : { sessionId: field(body.sessionId) }),
    ...(body.dialogId === undefined ? {} : { dialogId: field(body.dialogId) }),
    ...(body.method === undefined ? {} : { method: field(body.method) }),
    ...(body.remoteCode === undefined ? {} : { remoteCode: field(body.remoteCode) }),
    ...(body.capabilities === undefined
      ? {}
      : {
          capabilities: {
            state: body.capabilities.state,
            methods: body.capabilities.methods.slice(0, MAX_ERROR_CAPABILITY_ENTRIES).map(field),
            events: body.capabilities.events.slice(0, MAX_ERROR_CAPABILITY_ENTRIES).map(field),
          },
        }),
  };
}

/** Projects one Desktop RPC failure without leaking undefined optional keys. */
function desktopErrorBody(error: DesktopRpcError): ToolErrorBody {
  const { method, remoteCode, capabilities } = error;
  return {
    code: error.code,
    message: error.message,
    outcome: error.outcome,
    ...(typeof method === 'string' ? { method } : {}),
    ...(typeof remoteCode === 'string' ? { remoteCode } : {}),
    ...(capabilities === undefined
      ? {}
      : {
          capabilities: {
            state: capabilities.state,
            methods: [...capabilities.methods],
            events: [...capabilities.events],
          },
        }),
  };
}

/**
 * Maps one thrown value to the stable error envelope.
 *
 * A field is copied only when it has a value: `exactOptionalPropertyTypes` treats
 * an explicit `undefined` as a different thing from an absent key, and the wire
 * shape must stay identical across both optional layers.
 */
export function toToolErrorBody(
  error: unknown,
  onUnexpected?: (error: unknown) => void,
  redactor: Redactor = DEFAULT_REDACTOR,
): ToolErrorBody {
  return redactBody(toUnredactedToolErrorBody(error, onUnexpected), redactor);
}

function mapSessionPlaneError(error: unknown): ToolErrorBody | null {
  if (error instanceof SessionError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof DialogError) {
    const { sessionId, dialogId, outcome } = error;
    return {
      code: error.code,
      message: error.message,
      ...(typeof outcome === 'string' ? { outcome } : {}),
      ...(typeof sessionId === 'string' ? { sessionId } : {}),
      ...(typeof dialogId === 'string' ? { dialogId } : {}),
    };
  }
  if (error instanceof DesktopRpcError) {
    return desktopErrorBody(error);
  }
  if (error instanceof TransportError) {
    return { code: error.code, message: error.message, outcome: error.outcome };
  }
  return null;
}

function mapToolPlaneError(error: unknown): ToolErrorBody | null {
  if (error instanceof RpcError) {
    return { code: error.code, message: error.message };
  }
  // `EventsError.outcome` is a sentence describing the failure, not the
  // transport `not-sent`/`unknown` pair, so it is deliberately not mapped.
  if (error instanceof EventsError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof ToolLimitError) {
    return {
      code: error.code,
      message: error.message,
      // A response cap is checked after the handler ran, so side effects may
      // exist and a retry is not proven safe; pre-handler refusals are not-sent.
      outcome: error.code === 'response_too_large' ? 'unknown' : 'not-sent',
    };
  }
  if (error instanceof ConfigError) {
    return { code: error.code, message: error.message };
  }
  return null;
}

function toUnredactedToolErrorBody(
  error: unknown,
  onUnexpected?: (error: unknown) => void,
): ToolErrorBody {
  const known = mapSessionPlaneError(error) ?? mapToolPlaneError(error);
  if (known !== null) {
    return known;
  }
  onUnexpected?.(error);
  return {
    code: 'internal_error',
    message: 'gentle-mcp hit an unexpected failure; see its stderr log for the cause',
  };
}

/** Turns any thrown value into the MCP error result, logging the unrecognized ones. */
export function toolErrorResult(
  error: unknown,
  onUnexpected?: (error: unknown) => void,
  redactor: Redactor = DEFAULT_REDACTOR,
): CallToolResult {
  return errorResult(toToolErrorBody(error, onUnexpected, redactor));
}
