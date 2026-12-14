/**
 * Task control tools (issue #8, S1, S6, S12).
 *
 * These three tools carry the Pi RPC command surface — nothing else may send one
 * (`docs/protocols.md` §7). Each call resolves when the child accepts or rejects
 * the command, which is command acceptance and deliberately **not** task
 * completion: progress and completion come from the event tools.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { CommandResult } from '../../rpc/commands.js';
import { publishCommandResult } from '../../events/attach.js';
import type { ToolContext } from '../context.js';
import { guarded, publishSafely } from '../context.js';
import type { SessionRuntime } from '../runtime.js';
import { toolResultWithSummary } from '../results.js';
import { messageSchema, sessionIdSchema } from '../schemas.js';

/** One command result, projected as the child reported it. */
function commandPayload(result: CommandResult): Record<string, unknown> {
  return { ...result };
}

/**
 * One command outcome as the tools report it.
 *
 * Built in one place so the three command tools cannot drift apart: the stable
 * fields are the session the command went to, the acknowledgement flag, the
 * tri-state `state`, and the child's own projected result.
 */
function commandToolPayload(
  runtime: SessionRuntime,
  result: CommandResult,
): Record<string, unknown> {
  return {
    sessionId: runtime.id,
    accepted: accepted(result),
    state: result.state,
    command: commandPayload(result),
  };
}

/**
 * Whether the child demonstrably took the command.
 *
 * Only `accepted` is an acknowledgement. `rejected` is a refusal, and `unknown`
 * means the command may have reached the child without its end state being
 * observed — the caller must not read either as acceptance.
 */
function accepted(result: CommandResult): boolean {
  return result.state === 'accepted';
}

/**
 * Records one settled command in the session stream.
 *
 * The stream is the only writer of the derived task observation, and a command
 * result is the evidence a task was accepted or rejected. Without this the
 * controller could call `gentle_get_status` after a successful start and be told
 * nothing had happened. The write is best-effort: the command already settled, so
 * a stream that closed concurrently must not turn a real outcome into an error.
 */
function recordCommand(context: ToolContext, runtime: SessionRuntime, result: CommandResult): void {
  publishSafely(context.log, 'the command result', () => {
    publishCommandResult(runtime.stream, result);
  });
}

/** A one-line summary of one accepted-or-rejected command. */
function commandSummary(verb: string, result: CommandResult): string {
  const detail =
    result.disposition === undefined
      ? `state ${result.state}`
      : `disposition ${result.disposition}`;
  return `${verb} settled with ${detail}.`;
}

/** Registers `gentle_start_task`, `gentle_steer_task`, `gentle_abort_task`. */
export function registerTaskTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_start_task',
    {
      title: 'Start a task in a session',
      description:
        'Send one prompt to a session. The call returns as soon as the child accepts or rejects it: acceptance is not task completion, so observe progress with gentle_wait_for_event and gentle_get_events, and read the derived task state with gentle_get_status. Use gentle_steer_task to add a message to a running task and gentle_abort_task to stop it.',
      inputSchema: { sessionId: sessionIdSchema, prompt: messageSchema },
    },
    async ({ sessionId, prompt }) =>
      guarded(context, async () => {
        const runtime = context.runtimes.runtime(sessionId);
        const result = await runtime.commands.prompt({ message: prompt });
        recordCommand(context, runtime, result);
        return toolResultWithSummary(
          commandSummary('prompt', result),
          commandToolPayload(runtime, result),
        );
      }),
  );

  server.registerTool(
    'gentle_steer_task',
    {
      title: 'Steer a running task',
      description:
        'Deliver one steering message into the session that is already running, without starting a second task. The call returns when the child accepts or rejects the message; it does not wait for the session to act on it.',
      inputSchema: { sessionId: sessionIdSchema, message: messageSchema },
    },
    async ({ sessionId, message }) =>
      guarded(context, async () => {
        const runtime = context.runtimes.runtime(sessionId);
        const result = await runtime.commands.steer({ message });
        recordCommand(context, runtime, result);
        return toolResultWithSummary(
          commandSummary('steer', result),
          commandToolPayload(runtime, result),
        );
      }),
  );

  server.registerTool(
    'gentle_abort_task',
    {
      title: 'Abort the running task',
      description:
        'Ask the child to abort whatever it is running. The call returns when the child accepts or rejects the abort; it does not wait for the task to reach a terminal state, so confirm with gentle_wait_for_event or gentle_get_status.',
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      guarded(context, async () => {
        const runtime = context.runtimes.runtime(sessionId);
        const result = await runtime.commands.abort();
        recordCommand(context, runtime, result);
        return toolResultWithSummary(
          commandSummary('abort', result),
          commandToolPayload(runtime, result),
        );
      }),
  );
}
