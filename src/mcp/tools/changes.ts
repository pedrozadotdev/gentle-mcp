/**
 * Change inspection tools (issue #8, S1, S4, S15).
 *
 * `gentle_get_changes` lists the session's changed files across its Git roots and
 * `gentle_get_diff` reads one file's diff. Both forward the documented Desktop RPC
 * methods — `get_changes` and `get_change_diff` — and return the child's answer
 * under `data`. `get_change_diff` normalizes `root`, `path`, `diff`, boolean `truncated`,
 * and UTF-8 `bytes`, cutting oversized diffs on a character boundary; both replies
 * pass through the shared MCP output bound with explicit truncation metadata.
 *
 * A root id is opaque and scoped to the child's answer: it is not a path, and a
 * stale one is refused by the child with `not_found` rather than resolved here.
 * The input schemas refuse a path-shaped root and an absolute or escaping path
 * before anything is forwarded, so the boundary matches that description.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ToolContext } from '../context.js';
import { changePathSchema, changeRootSchema, sessionIdSchema } from '../schemas.js';
import { forwardDesktop } from './forward.js';

/** Registers `gentle_get_changes` and `gentle_get_diff`. */
export function registerChangeTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_get_changes',
    {
      title: 'List changed files',
      description:
        "List the files changed in this session's Git roots, with status and added/deleted line counts, plus the opaque root ids to pass to gentle_get_diff. Returns the child's own bounded projection under `data`, including `truncated` when it was cut. Desktop RPC method `get_changes`.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      forwardDesktop(context, sessionId, 'get_changes', {}, 'Read the session change list.'),
  );

  server.registerTool(
    'gentle_get_diff',
    {
      title: 'Read one file diff',
      description:
        "Read the diff of one changed file: pass a `root` id from gentle_get_changes and the file `path` reported with it. Returns the child's answer under `data` normalized with `root`, `path`, `diff`, boolean `truncated`, and UTF-8 `bytes`; oversized diffs are cut on a valid character boundary, and the result carries `truncated` plus `truncation` metadata when cut. An absolute or escaping path is refused here; an unknown root or a path outside the change set is refused by the child with `not_found`. Desktop RPC method `get_change_diff`.",
      inputSchema: {
        sessionId: sessionIdSchema,
        root: changeRootSchema,
        path: changePathSchema,
      },
    },
    async ({ sessionId, root, path }) =>
      forwardDesktop(
        context,
        sessionId,
        'get_change_diff',
        { root, path },
        `Read the diff of ${path}.`,
      ),
  );
}
