/**
 * Tool result helpers (issue #8, S5).
 *
 * Every successful call carries the same payload twice: once as
 * `structuredContent` for a client that parses it, and once as the equivalent
 * JSON text for a client that only renders `content`. Both are produced from the
 * same object, so they can never disagree.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/** One tool payload: a JSON-serializable object with stable field names. */
export type ToolPayload = Record<string, unknown>;

/** Renders a payload as the free-text body every MCP client can show. */
function payloadText(payload: ToolPayload): string {
  return JSON.stringify(payload, null, 2);
}

/** Builds the successful MCP result for one payload. */
export function toolResult(payload: ToolPayload): CallToolResult {
  return {
    content: [{ type: 'text', text: payloadText(payload) }],
    structuredContent: payload,
  };
}

/**
 * Builds the successful MCP result for a payload plus a one-line summary.
 *
 * The summary leads the text body so a client that shows only text still learns
 * what happened before it sees the JSON.
 */
export function toolResultWithSummary(summary: string, payload: ToolPayload): CallToolResult {
  return {
    content: [{ type: 'text', text: `${summary}\n\n${payloadText(payload)}` }],
    structuredContent: payload,
  };
}
