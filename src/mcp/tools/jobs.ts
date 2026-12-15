/**
 * Background job tools (issue #8, S1, S4, S15).
 *
 * Jobs are the child's, so these tools forward the documented Desktop RPC methods
 * and report the child's answer under `data`: reading the list and output, plus
 * the single explicit state-changing action `cancel_job`. No job is started by
 * this server, no job is polled internally, and no empty list is invented when
 * the child has no jobs owner — that case reaches the caller as
 * `jobs_unavailable`.
 *
 * `cancel_job` asks the child to cancel one job and reports the post-action state
 * the child returned; it never fabricates a cancellation the child did not
 * confirm.
 *
 * `output` can legitimately contain anything the job printed, including secrets.
 * It is returned because the controller asked for that job by id; this server
 * neither logs it nor adds it to any other result.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ToolContext } from '../context.js';
import { jobIdSchema, sessionIdSchema } from '../schemas.js';
import { forwardDesktop } from './forward.js';

/** Registers `gentle_list_jobs`, `gentle_get_job_output`, and `gentle_cancel_job`. */
export function registerJobTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_list_jobs',
    {
      title: 'List background jobs',
      description:
        "List the background jobs this session owns, with label, status, start and end times, and exit code. The child's own bounded projection is returned under `data`, unchanged. Desktop RPC method `list_jobs`.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      forwardDesktop(context, sessionId, 'list_jobs', {}, 'Read the session job list.'),
  );

  server.registerTool(
    'gentle_get_job_output',
    {
      title: 'Read a job output tail',
      description:
        "Read the bounded, plain-text output tail of one background job, plus its current state and whether the tail was truncated. The result normalizes `data.truncated` to a boolean, keeps the newest tail within the server's bound with a leading ellipsis when cut, and reports `truncated` plus `truncation` metadata (`limitBytes`, `originalBytes`, `returnedBytes`, `continuation`) beside `data`. Terminal control sequences are already stripped by the child. The text is the job's own output: treat it like terminal output and do not forward it as if it were redacted. Desktop RPC method `get_job_output`.",
      inputSchema: { sessionId: sessionIdSchema, jobId: jobIdSchema },
    },
    async ({ sessionId, jobId }) =>
      forwardDesktop(
        context,
        sessionId,
        'get_job_output',
        { id: jobId },
        `Read the output tail of job ${jobId}.`,
      ),
  );

  server.registerTool(
    'gentle_cancel_job',
    {
      title: 'Cancel one background job',
      description:
        'Ask the child to cancel one of its background jobs. The answer is the job state the child returned after the attempt, not a cancellation this server assumes; read the job again with gentle_list_jobs or gentle_get_job_output for its settled state. Desktop RPC method `cancel_job`.',
      inputSchema: { sessionId: sessionIdSchema, jobId: jobIdSchema },
    },
    async ({ sessionId, jobId }) =>
      forwardDesktop(
        context,
        sessionId,
        'cancel_job',
        { id: jobId },
        `Requested cancellation of job ${jobId}.`,
      ),
  );
}
