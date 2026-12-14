/**
 * The tool registry (issue #8, S1, S4).
 *
 * One place registers every tool, grouped by capability, so the surface is
 * checkable at a glance: four session tools, three task tools, one status tool,
 * two event tools, four dialog tools, three subagent tools, two job tools, and
 * two change tools — the exact list the issue names, and nothing beyond it.
 *
 * `TOOL_NAMES` is the documented surface, not the registration order: it is what
 * `--help` renders and what the discovery test compares against, so it must be
 * updated whenever a capability module changes.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ToolContext } from '../context.js';
import { registerAgentTools } from './agents.js';
import { registerChangeTools } from './changes.js';
import { registerDialogTools } from './dialogs.js';
import { registerEventTools } from './events.js';
import { registerJobTools } from './jobs.js';
import { registerSessionTools } from './sessions.js';
import { registerStatusTool } from './status.js';
import { registerTaskTools } from './tasks.js';

/** Every tool name this server documents, in the order `--help` renders. */
export const TOOL_NAMES = [
  'gentle_create_session',
  'gentle_list_sessions',
  'gentle_get_session',
  'gentle_close_session',
  'gentle_start_task',
  'gentle_steer_task',
  'gentle_abort_task',
  'gentle_get_status',
  'gentle_wait_for_event',
  'gentle_get_events',
  'gentle_get_pending_dialogs',
  'gentle_get_dialog',
  'gentle_answer_dialog',
  'gentle_cancel_dialog',
  'gentle_list_agents',
  'gentle_get_agent_thread',
  'gentle_cancel_agent',
  'gentle_list_jobs',
  'gentle_get_job_output',
  'gentle_get_changes',
  'gentle_get_diff',
] as const;

/** Registers the whole tool surface on one server. */
export function registerTools(server: McpServer, context: ToolContext): void {
  registerSessionTools(server, context);
  registerTaskTools(server, context);
  registerStatusTool(server, context);
  registerEventTools(server, context);
  registerDialogTools(server, context);
  registerAgentTools(server, context);
  registerJobTools(server, context);
  registerChangeTools(server, context);
}
