/**
 * The one shape every capability-gated forwarding tool shares (issue #8, S4, S5).
 *
 * Seven tools do the same four things: resolve the session, forward exactly one
 * documented Desktop RPC method, normalize and bound the child's `data` at the
 * MCP boundary, and map any failure through the shared envelope. Keeping that
 * in one place means the result shape, the capability refusal, and the
 * diagnostic sink cannot drift between them, and a tool module is left with
 * only its own method name and text.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DesktopParams } from '../../desktop/envelope.js';
import type { ToolContext } from '../context.js';
import { guarded } from '../context.js';
import { normalizeDesktopOutput, type NormalizedOutput } from '../output.js';
import { toolResultWithSummary } from '../results.js';

/**
 * Optional per-tool extension of the shared forwarding result.
 *
 * It receives the raw child answer before normalization so a tool can report
 * facts honestly even when an oversized payload was replaced by a preview, and
 * may override the summary or add payload fields merged before the standard
 * envelope fields (so the standard envelope always wins on collisions).
 */
export type ForwardDesktopExtender = (
  rawData: unknown,
  normalized: NormalizedOutput,
) => {
  readonly summary?: string;
  readonly extra?: Record<string, unknown>;
};

/** Observes a Desktop RPC failure before the shared error envelope is built. */
export type ForwardDesktopErrorObserver = (error: unknown) => void;

function notifyFailure(
  context: ToolContext,
  observeError: ForwardDesktopErrorObserver | undefined,
  error: unknown,
): void {
  if (observeError === undefined) {
    return;
  }
  try {
    observeError(error);
  } catch (observerError) {
    context.log(
      'warn',
      `a failure observer did not complete: ${observerError instanceof Error ? observerError.message : 'unknown'}`,
    );
  }
}

/**
 * Forwards one Desktop RPC method and reports the normalized child answer.
 *
 * The child's documented payload is preserved under `data` when it fits, while
 * `get_job_output`/`get_change_diff` normalize their fields and oversized replies
 * are bounded with explicit `truncated`/`truncation` metadata (issue #9, D5).
 * A method the session does not advertise is refused by the client with
 * `unsupported_method`, which reaches the caller as an explicit tool error.
 */
export async function forwardDesktop(
  context: ToolContext,
  sessionId: string,
  method: string,
  params: DesktopParams,
  summary: string,
  extend?: ForwardDesktopExtender,
  observeError?: ForwardDesktopErrorObserver,
): Promise<CallToolResult> {
  return guarded(context, async () => {
    const runtime = context.runtimes.runtime(sessionId);
    let data: unknown;
    try {
      data = await runtime.callDesktop(method, params, context.log);
    } catch (error) {
      notifyFailure(context, observeError, error);
      throw error;
    }
    const normalized = normalizeDesktopOutput(method, data, params);
    const extension = extend?.(data, normalized);
    return toolResultWithSummary(extension?.summary ?? summary, {
      ...extension?.extra,
      sessionId: runtime.id,
      method,
      data: normalized.data,
      truncated: normalized.truncated,
      ...(normalized.truncation === undefined ? {} : { truncation: normalized.truncation }),
    });
  });
}
