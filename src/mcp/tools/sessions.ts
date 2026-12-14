/**
 * Session lifecycle tools (issue #8, S1, S5, S7).
 *
 * These four tools are the only way a client makes a session addressable or
 * releases one. They never answer a question about the task itself — that is
 * `gentle_get_status` and the event tools — and they never decide anything on the
 * client's behalf: the external AI chooses, this server transports.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { SessionSnapshot } from '../../sessions/session.js';
import type { ToolContext } from '../context.js';
import { guarded } from '../context.js';
import { toolResult, toolResultWithSummary } from '../results.js';
import { sessionIdSchema, workspaceSchema } from '../schemas.js';

/** One session as the tools report it: the manager's own derived view. */
function sessionPayload(session: SessionSnapshot): Record<string, unknown> {
  return { ...session };
}

/** Registers `gentle_create_session`, `gentle_list_sessions`, `gentle_get_session`, `gentle_close_session`. */
export function registerSessionTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_create_session',
    {
      title: 'Create a Gentle Shell session',
      description:
        'Start one long-lived Gentle Shell child process in a workspace and return its session id. Every other tool takes that id. Creation returns as soon as the child is launched and validated; it does not wait for a task. The external AI decides when to create a session; gentle-mcp only transports the request.',
      inputSchema: { workspace: workspaceSchema },
    },
    async ({ workspace }) =>
      guarded(context, async () => {
        const runtime = await context.runtimes.open({ workspaceRoot: workspace });
        const session = runtime.session.snapshot();
        return toolResultWithSummary(`Created session ${session.id} in ${session.workspaceRoot}.`, {
          session: sessionPayload(session),
        });
      }),
  );

  server.registerTool(
    'gentle_list_sessions',
    {
      title: 'List Gentle Shell sessions',
      description:
        'List every session this server currently manages, with its lifecycle state and pending counts. The list keeps terminal records: a closed session stays listed with its final state until the server shuts down.',
      inputSchema: {},
    },
    async () =>
      guarded(context, () => {
        const sessions = context.runtimes.sessions.list().map(sessionPayload);
        return toolResultWithSummary(`${sessions.length} session(s).`, { sessions });
      }),
  );

  server.registerTool(
    'gentle_get_session',
    {
      title: 'Read one Gentle Shell session',
      description:
        'Read one session by id: state, pid, lifecycle token, compatibility verdict, pending request and dialog counts, and the exit record. An unknown id is refused; this server never reaches into another session.',
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      guarded(context, () => {
        const runtime = context.runtimes.runtime(sessionId);
        return toolResult({ session: sessionPayload(runtime.session.snapshot()) });
      }),
  );

  server.registerTool(
    'gentle_close_session',
    {
      title: 'Close a Gentle Shell session',
      description:
        'Close one session: release its event stream and clients, then stop the child process. Any waiter is resolved by the close. Closing an already closed session reports the final snapshot instead of failing.',
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      guarded(context, async () => {
        const session = await context.runtimes.close(sessionId);
        return toolResultWithSummary(`Closed session ${session.id}.`, {
          session: sessionPayload(session),
        });
      }),
  );
}
