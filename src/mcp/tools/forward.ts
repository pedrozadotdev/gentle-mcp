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
import { normalizeDesktopOutput } from '../output.js';
import { toolResultWithSummary } from '../results.js';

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
): Promise<CallToolResult> {
  return guarded(context, async () => {
    const runtime = context.runtimes.runtime(sessionId);
    const data = await runtime.callDesktop(method, params, context.log);
    const normalized = normalizeDesktopOutput(method, data, params);
    return toolResultWithSummary(summary, {
      sessionId: runtime.id,
      method,
      data: normalized.data,
      truncated: normalized.truncated,
      ...(normalized.truncation === undefined ? {} : { truncation: normalized.truncation }),
    });
  });
}
