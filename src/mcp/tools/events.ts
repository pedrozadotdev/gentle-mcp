/**
 * Observation tools (issue #8, S1, S6).
 *
 * The external AI never polls a child directly: `gentle_get_events` reads the
 * retained, sequence-numbered history and `gentle_wait_for_event` blocks until a
 * matching observation exists or the bounded wait ends. Both report the loss
 * ranges the stream already knows about, so a controller can tell "nothing
 * happened" apart from "something was dropped".
 *
 * Neither tool changes anything, and neither answers for the child: an `unknown`
 * task state stays unknown.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { SessionEventKind, WaitTarget } from '../../events/types.js';
import type { ToolContext } from '../context.js';
import { guarded } from '../context.js';
import { toolResultWithSummary } from '../results.js';
import {
  afterSequenceSchema,
  eventTypesSchema,
  limitSchema,
  sessionIdSchema,
  timeoutMsSchema,
} from '../schemas.js';

/** The wait target for one call: the named kinds, or any event when none were named. */
function waitTarget(kinds: readonly SessionEventKind[] | undefined): WaitTarget {
  if (kinds === undefined || kinds.length === 0) {
    return { kind: 'any' };
  }
  return { kind: 'event_kinds', kinds };
}

/** Registers `gentle_get_events` and `gentle_wait_for_event`. */
export function registerEventTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_get_events',
    {
      title: 'Read retained session events',
      description:
        "Read this session's retained events in sequence order, optionally after a cursor. The page reports `cursor` to pass as the next `afterSequence`, `truncated` and `lost` when older events were dropped, and the derived `status`. Reading never changes task state. Filtering by kind is available on gentle_wait_for_event.",
      inputSchema: {
        sessionId: sessionIdSchema,
        afterSequence: afterSequenceSchema,
        limit: limitSchema,
      },
    },
    async ({ sessionId, afterSequence, limit }) =>
      guarded(context, () => {
        const runtime = context.runtimes.runtime(sessionId);
        // A dialog can leave the table without an answer passing through here, so
        // the derived pending list is reconciled before it is reported.
        runtime.reconcileDialogs();
        const page = runtime.stream.read({
          ...(afterSequence === undefined ? {} : { after: afterSequence }),
          ...(limit === undefined ? {} : { limit }),
        });
        return toolResultWithSummary(
          `${page.events.length} event(s) through sequence ${page.cursor}.`,
          { ...page },
        );
      }),
  );

  server.registerTool(
    'gentle_wait_for_event',
    {
      title: 'Wait for the next session event',
      description:
        'Wait until a matching event exists, or until the bounded timeout ends. Returns outcome "matched" with the events, "timeout" when nothing matched in time, "cursor_lost" when the requested history was already dropped, and "closed" when the stream ended. A wait only observes: it never aborts the task. To keep waiting, pass the `seq` of the last returned event as `afterSequence` — the returned `cursor` is your own `since`, not the match, so reusing it returns the same event again.',
      inputSchema: {
        sessionId: sessionIdSchema,
        afterSequence: afterSequenceSchema,
        eventTypes: eventTypesSchema,
        timeoutMs: timeoutMsSchema,
      },
    },
    async ({ sessionId, afterSequence, eventTypes, timeoutMs }) =>
      guarded(context, async () => {
        const runtime = context.runtimes.runtime(sessionId);
        // A pending dialog the table already settled would otherwise match a
        // `dialog_pending` wait that has nothing left to wait for.
        runtime.reconcileDialogs();
        const result = await runtime.stream.wait({
          ...(afterSequence === undefined ? {} : { since: afterSequence }),
          target: waitTarget(eventTypes),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
        // A wait can last minutes, and a dialog can expire or be settled by the
        // child meanwhile. The status the wait captured when it settled would still
        // list it, so the derived view is reconciled and re-read here: a caller must
        // not go and answer a dialog the session already dropped.
        runtime.reconcileDialogs();
        const status = runtime.stream.status();
        return toolResultWithSummary(
          `Wait ended with outcome "${result.outcome}" after ${result.elapsedMs} ms.`,
          { ...result, status },
        );
      }),
  );
}
