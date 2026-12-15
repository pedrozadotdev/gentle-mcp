/**
 * Safe child-session observation and switching (issue #9, T4, S5, S8, S9, S11,
 * S12, S15, S18, D8).
 *
 * `list_sessions` and `switch_session` act on the saved Gentle Shell sessions
 * inside one managed child, not on the managed MCP sessions this server owns.
 * A switch changes the underlying Gentle Shell session while the managed MCP
 * `sessionId`, the child process, and the workspace stay the same: the tool
 * reports the child's answer honestly and never remaps the session manager or
 * invents a `changed`/`currentSessionId` the child did not send.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { DesktopParams } from '../../desktop/envelope.js';
import type { ToolContext } from '../context.js';
import { guarded } from '../context.js';
import { normalizeDesktopOutput } from '../output.js';
import { toolResultWithSummary } from '../results.js';
import {
  childSessionCursorSchema,
  childSessionIdSchema,
  childSessionLimitSchema,
  childSessionScopeSchema,
  sessionIdSchema,
} from '../schemas.js';
import { forwardDesktop } from './forward.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Registers `gentle_list_child_sessions` and `gentle_switch_child_session`. */
export function registerChildSessionTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_list_child_sessions',
    {
      title: 'List saved child sessions',
      description:
        "List the saved Gentle Shell sessions inside the managed child; these are not the managed MCP sessions this server owns (use gentle_list_sessions for those). Optionally pass scope (project or all), limit (1-50), and an opaque cursor. The child's bounded answer is returned under `data`, forwarding `nextCursor` unchanged so it can be passed back as `cursor` for the next page. Desktop RPC method `list_sessions`.",
      inputSchema: {
        sessionId: sessionIdSchema,
        scope: childSessionScopeSchema,
        limit: childSessionLimitSchema,
        cursor: childSessionCursorSchema,
      },
    },
    async ({ sessionId, scope, limit, cursor }) => {
      const params: Record<string, unknown> = {};
      if (scope !== undefined) {
        params['scope'] = scope;
      }
      if (limit !== undefined) {
        params['limit'] = limit;
      }
      if (cursor !== undefined) {
        params['cursor'] = cursor;
      }
      return forwardDesktop(
        context,
        sessionId,
        'list_sessions',
        params,
        'Read the child session list.',
      );
    },
  );

  server.registerTool(
    'gentle_switch_child_session',
    {
      title: 'Switch the child session',
      description:
        "Switch the underlying Gentle Shell session inside the same managed child and workspace. The managed MCP `sessionId` is the stable handle and never changes, and the session manager mapping is not altered; only which saved Gentle Shell session the child is showing changes. `targetSessionId` is a saved session id from gentle_list_child_sessions. Returns the unchanged MCP `sessionId`, the child's normalized `data`, and a `child` block (`targetSessionId`, `currentSessionId`, `changed`, `cancelled`) taken from the child answer without fabricating a switch; a no-op or cancelled answer is reported as such. After a switch, refresh observations with gentle_get_status and `sections`, because the replacement session may advertise a different Desktop RPC contract. Desktop RPC method `switch_session`.",
      inputSchema: {
        sessionId: sessionIdSchema,
        targetSessionId: childSessionIdSchema,
        scope: childSessionScopeSchema,
      },
    },
    async ({ sessionId, targetSessionId, scope }) =>
      guarded(context, async () => {
        const runtime = context.runtimes.runtime(sessionId);
        const params: DesktopParams = {
          id: targetSessionId,
          ...(scope === undefined ? {} : { scope }),
        };
        const data = await runtime.callDesktop('switch_session', params, context.log);
        const normalized = normalizeDesktopOutput('switch_session', data, params);
        const childData = isPlainObject(normalized.data) ? normalized.data : {};
        const currentSessionId = typeof childData['id'] === 'string' ? childData['id'] : null;
        const changed = typeof childData['changed'] === 'boolean' ? childData['changed'] : null;
        const cancelled = childData['cancelled'] === true;
        const summary = cancelled
          ? `Child session switch to ${targetSessionId} was cancelled.`
          : changed === true
            ? `Switched child session to ${targetSessionId}.`
            : changed === false
              ? `Child session switch to ${targetSessionId} did not change the session.`
              : `Requested a child session switch to ${targetSessionId}; inspect child.currentSessionId to confirm.`;
        return toolResultWithSummary(summary, {
          sessionId: runtime.id,
          method: 'switch_session',
          data: normalized.data,
          truncated: normalized.truncated,
          ...(normalized.truncation === undefined ? {} : { truncation: normalized.truncation }),
          child: {
            targetSessionId,
            currentSessionId,
            changed,
            cancelled,
          },
        });
      }),
  );
}
