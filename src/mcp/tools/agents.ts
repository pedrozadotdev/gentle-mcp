/**
 * Subagent supervision tools (issue #8, S1, S4, S15).
 *
 * Subagents belong to the child, not to this server: these tools forward one
 * documented Desktop RPC method each and report its answer unchanged under
 * `data`. Nothing is inferred or reshaped, and nothing is fabricated — when the
 * session does not advertise the method, the Desktop client refuses with
 * `unsupported_method`, and when the child's owner is absent it answers
 * `agents_unavailable`. Both reach the caller as explicit tool errors.
 *
 * `cancel_agent` asks the child to cancel; it never reports a cancellation the
 * child did not confirm.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ToolContext } from '../context.js';
import { agentIdSchema, sessionIdSchema, sinceVersionSchema } from '../schemas.js';
import { forwardDesktop } from './forward.js';

/** Registers `gentle_list_agents`, `gentle_get_agent_thread`, `gentle_cancel_agent`. */
export function registerAgentTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_list_agents',
    {
      title: 'List session subagents',
      description:
        "List the subagents this session spawned, with their status, routed model, last step, and token usage. Read from the child through Desktop RPC method `list_subagents`; the child's own `data` is returned unchanged. Only ever returns this session's subagents.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      forwardDesktop(context, sessionId, 'list_subagents', {}, 'Read the session subagent list.'),
  );

  server.registerTool(
    'gentle_get_agent_thread',
    {
      title: 'Read one subagent thread',
      description:
        "Read the bounded activity thread of one subagent: text, notes, and tool calls with their arguments and output. Pass `sinceVersion` from the previous read to get an empty `items` list when nothing changed. Text and tool output are the subagent's own data, bounded but not redacted. Desktop RPC method `get_subagent_thread`.",
      inputSchema: {
        sessionId: sessionIdSchema,
        agentId: agentIdSchema,
        sinceVersion: sinceVersionSchema,
      },
    },
    async ({ sessionId, agentId, sinceVersion }) =>
      forwardDesktop(
        context,
        sessionId,
        'get_subagent_thread',
        {
          id: agentId,
          ...(sinceVersion === undefined ? {} : { sinceVersion }),
        },
        `Read the thread of subagent ${agentId}.`,
      ),
  );

  server.registerTool(
    'gentle_cancel_agent',
    {
      title: 'Cancel one subagent',
      description:
        'Ask the child to cancel one of its subagents. The answer is the subagent state the child re-read after the attempt: a queued subagent reports the terminal state at once, a running one keeps reporting that it is still running until its own exit settles it. Desktop RPC method `cancel_subagent`.',
      inputSchema: { sessionId: sessionIdSchema, agentId: agentIdSchema },
    },
    async ({ sessionId, agentId }) =>
      forwardDesktop(
        context,
        sessionId,
        'cancel_subagent',
        { id: agentId },
        `Requested cancellation of subagent ${agentId}.`,
      ),
  );
}
