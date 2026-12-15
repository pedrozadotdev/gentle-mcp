/**
 * The dependency bundle every tool handler receives (issue #8, S5, S7).
 *
 * Handlers do not import singletons: the context is passed in, so a test can
 * drive the whole tool surface against a fake session manager.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { Redactor } from '../diagnostics.js';
import { toolErrorResult } from './errors.js';
import type { SessionRuntimeRegistry, RuntimeLog } from './runtime.js';

/** Everything a tool handler may use. */
export interface ToolContext {
  /** The session registry: creation, listing, and lifecycle. */
  readonly runtimes: SessionRuntimeRegistry;
  /** The stderr diagnostic sink. Never stdout: it belongs to the MCP protocol. */
  readonly log: RuntimeLog;
  /** Redactor for error messages that may carry child-provided text. */
  readonly redactor?: Redactor;
}

/** One sentence for a failure that reached the server instead of a client. */
export function describeFailure(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return 'a non-Error value was thrown';
}

/**
 * Records one bookkeeping event in a session stream without losing the result.
 *
 * A stream refuses an append once it is closed, and a stream can close while a
 * command or an answer is in flight (`gentle_close_session`, or shutdown). The
 * caller already holds a real outcome at that point, so a failed bookkeeping
 * write is reported on stderr and never replaces the outcome about to be
 * reported.
 */
export function publishSafely(log: RuntimeLog, what: string, publish: () => void): void {
  try {
    publish();
  } catch (error) {
    const cause = error instanceof Error ? error.message : 'an unknown failure';
    log('warn', `could not record ${what} in the session stream: ${cause}`);
  }
}

/**
 * Runs one handler and maps any failure to the tool error envelope.
 *
 * Every handler goes through this, so no handler has its own idea of what an
 * error looks like and no `throw` can escape into the MCP framing.
 */
export async function guarded(
  context: ToolContext,
  run: () => Promise<CallToolResult> | CallToolResult,
): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    return toolErrorResult(
      error,
      (unexpected) => {
        context.log('error', `a tool call failed unexpectedly: ${describeFailure(unexpected)}`);
      },
      context.redactor,
    );
  }
}
