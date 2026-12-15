/**
 * Dialog tools (issue #8, S1, S12).
 *
 * A dialog is a question the child asked and is waiting on. This server is the
 * transport for those questions and their answers — it never answers one itself
 * and never decides whether a question needs a human. The external AI reads the
 * pending table, decides, and calls `gentle_answer_dialog` or
 * `gentle_cancel_dialog` with the answer it chose.
 *
 * A dialog id is meaningful only inside the session that minted it: every lookup
 * goes through that session's own dialog table, so an id from another session is
 * reported as not found rather than answered.
 *
 * An answer also retires the dialog in the session's event stream, so the
 * `pendingDialogs` the event tools report cannot disagree with the dialog table
 * that actually holds the answer.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { DialogAnswer } from '../../events/dialog-frame.js';
import type { DialogAnswerResult, DialogView } from '../../events/dialog-registry.js';
import { DialogError } from '../../events/errors.js';
import type { ToolContext } from '../context.js';
import { guarded, publishSafely } from '../context.js';
import type { SessionRuntime } from '../runtime.js';
import { toolResult, toolResultWithSummary } from '../results.js';
import {
  dialogAnswerSchema,
  dialogIdSchema,
  incarnationSchema,
  sessionIdSchema,
} from '../schemas.js';

/**
 * One dialog as the tools report it.
 *
 * `raw` is deliberately not copied: it is the child's own payload, and every fact
 * this surface offers is already carried by a named, bounded field.
 */
function dialogPayload(view: DialogView): Omit<DialogView, 'raw'> {
  return {
    id: view.id,
    sessionId: view.sessionId,
    incarnation: view.incarnation,
    method: view.method,
    title: view.title,
    message: view.message,
    options: view.options,
    placeholder: view.placeholder,
    prefill: view.prefill,
    multiSelect: view.multiSelect,
    context: view.context,
    metadata: view.metadata,
    receivedAt: view.receivedAt,
    deadlineAt: view.deadlineAt,
    advertisedTimeoutMs: view.advertisedTimeoutMs,
    state: view.state,
    settledAt: view.settledAt,
    answer: view.answer,
    answerOutcome: view.answerOutcome,
  };
}

/**
 * One settled answer as the tools report it.
 *
 * The delivery verdict is lifted to the top as `outcome`, because that is the one
 * fact a caller must not have to dig for: `unknown` means the answer may never
 * have reached the child and replaying it blindly is unsafe.
 */
function answerPayload(result: DialogAnswerResult): Record<string, unknown> {
  return {
    sessionId: result.sessionId,
    dialogId: result.dialogId,
    state: result.state,
    outcome: result.dialog.answerOutcome,
    answeredAt: result.answeredAt,
    frame: result.frame,
    dialog: dialogPayload(result.dialog),
  };
}

/**
 * The runtime and dialog this session holds under that id, or a typed refusal.
 *
 * The refusal carries the session and dialog ids so the controller can report a
 * stale id without guessing which one it was.
 */
function requireDialog(
  context: ToolContext,
  sessionId: string,
  dialogId: string,
): { readonly runtime: SessionRuntime; readonly view: DialogView } {
  const runtime = context.runtimes.runtime(sessionId);
  const view = runtime.session.dialogs.get(dialogId);
  if (view === null) {
    throw new DialogError({
      code: 'dialog_not_found',
      message: `session ${sessionId} holds no dialog ${dialogId}`,
      sessionId,
      dialogId,
    });
  }
  return { runtime, view };
}

/**
 * Publishes the retirement after a settled answer.
 *
 * The dialog table is the authority; this keeps the stream's derived pending list
 * from contradicting it. The write is best-effort by design: the answer is
 * already delivered, and a stream that closed mid-answer must not turn that into
 * a failure the caller did not cause.
 */
function retire(context: ToolContext, runtime: SessionRuntime, dialogId: string): void {
  // A duplicate retirement says nothing new and still costs bounded ring capacity,
  // so a refused retry does not append one for an id the stream already dropped.
  const listed = runtime.stream
    .status()
    .pendingDialogs.some((pending) => pending.dialogId === dialogId);
  if (!listed) {
    return;
  }
  publishSafely(context.log, `the retirement of dialog ${dialogId}`, () => {
    runtime.stream.retireDialog(dialogId);
  });
}

/**
 * Retires the dialog only when the table no longer holds it as pending.
 *
 * The guard matters in both directions. The child can reuse an id while an answer
 * is still in flight (`respond` settles the old entry before it awaits the write),
 * and retiring then would drop the new pending dialog from the stream even though
 * the child is blocked on it. A closed runtime needs no retirement either: closing
 * the session already retired everything while the stream was still open.
 */
function retireIfSettled(context: ToolContext, runtime: SessionRuntime, dialogId: string): void {
  if (runtime.closed) {
    return;
  }
  const view = runtime.session.dialogs.get(dialogId);
  if (view !== null && view.state === 'pending') {
    return;
  }
  retire(context, runtime, dialogId);
}

/**
 * Answers one dialog and keeps the stream's pending list in step with the table.
 *
 * `respond` settles the dialog before it reports a write whose outcome is unknown,
 * and it refuses a dialog that is already settled; in both cases the table stops
 * treating the id as pending even though no answer was delivered here. Retiring
 * then is what stops `gentle_get_status` from listing a dialog the table already
 * closed, while still re-throwing the refusal the caller needs to see.
 */
async function answerDialog(
  context: ToolContext,
  runtime: SessionRuntime,
  dialogId: string,
  answer: DialogAnswer,
  incarnation: number,
): Promise<DialogAnswerResult> {
  try {
    const result = await runtime.session.dialogs.respond(dialogId, answer, { incarnation });
    retireIfSettled(context, runtime, dialogId);
    return result;
  } catch (error) {
    retireIfSettled(context, runtime, dialogId);
    throw error;
  }
}

/** Registers the four dialog tools. */
export function registerDialogTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_get_pending_dialogs',
    {
      title: 'List pending session dialogs',
      description:
        "List the dialogs this session is waiting on, in arrival order, with their options, context, metadata, incarnation, deadline, and lifecycle state. This server is a passive transport adapter: it never answers, classifies, or auto-approves a dialog. Routine in-scope technical/implementation/testing/low-risk reversible questions are for the external controller to answer itself; user preferences, missing requirements, secrets, provider consent, maintenance or deployment approval, destructive actions, and out-of-scope decisions must be escalated by the controller through its own channel. An empty list means no question reached this session's pending table; a question the session refused (an unsupported method, a full table) is reported only on its own dialog event queue, which no tool exposes, so an empty list is not proof the child is running freely.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      guarded(context, () => {
        const runtime = context.runtimes.runtime(sessionId);
        const dialogs = runtime.session.dialogs;
        const pending = dialogs.listPending().map(dialogPayload);
        return toolResultWithSummary(`${pending.length} pending dialog(s).`, {
          sessionId: runtime.id,
          pendingCount: dialogs.pendingCount,
          capacityExceeded: dialogs.capacityExceeded,
          dialogs: pending,
        });
      }),
  );

  server.registerTool(
    'gentle_get_dialog',
    {
      title: 'Read one session dialog',
      description:
        'Read one dialog by id, whether it is still pending or already settled, including its exact title, message, options, context, metadata, incarnation, deadline, and delivered answer. Options are the exact labels the child advertised: never fabricate an opaque choice token or substitute a label. The server preserves this provenance but never decides the answer. An id this session does not hold is refused.',
      inputSchema: { sessionId: sessionIdSchema, dialogId: dialogIdSchema },
    },
    async ({ sessionId, dialogId }) =>
      guarded(context, () => {
        const { view } = requireDialog(context, sessionId, dialogId);
        return toolResult({ dialog: dialogPayload(view) });
      }),
  );

  server.registerTool(
    'gentle_answer_dialog',
    {
      title: 'Answer a session dialog',
      description:
        'Deliver one answer to a pending dialog: kind "value" for a selection or typed text, kind "confirm" for a confirmation, kind "cancel" to dismiss it. The external controller decides: route routine in-scope technical/implementation/testing/low-risk reversible questions autonomously without involving a human, and escalate preferences, missing requirements, secrets/credentials, provider consent, maintenance authorization, production deploys, destructive/irreversible actions, or out-of-scope choices through the controller\'s own channel. Classify generic select/confirm prompts before answering; never fabricate a closed provider consent/authorization option or an exact opaque token, and pass the exact advertised option label instead. For a select, the value must match one advertised label; answer kinds must match the method and are never reinterpreted. This server only transports the answer, never decides, defaults, or auto-approves one. Pass the `incarnation` you read with the dialog: it is redeemed once, and an answer carrying a stale one is refused instead of being applied to a dialog the child reused. Exactly one answer is accepted per dialog and the resulting dialog state is reported. The top-level `outcome` is the delivery verdict: "sent" the answer was written, "unknown" it may never have reached the child and must not be replayed blindly.',
      inputSchema: {
        sessionId: sessionIdSchema,
        dialogId: dialogIdSchema,
        incarnation: incarnationSchema,
        answer: dialogAnswerSchema,
      },
    },
    async ({ sessionId, dialogId, incarnation, answer }) =>
      guarded(context, async () => {
        const { runtime } = requireDialog(context, sessionId, dialogId);
        const result = await answerDialog(context, runtime, dialogId, answer, incarnation);
        return toolResultWithSummary(`Dialog ${dialogId} answered.`, answerPayload(result));
      }),
  );

  server.registerTool(
    'gentle_cancel_dialog',
    {
      title: 'Cancel a session dialog',
      description:
        'Dismiss one pending dialog without choosing an option. Equivalent to answering it with kind "cancel", and it reports the same dialog state and delivery `outcome`. Cancellation is not approval and must not be used to fake a negative consent answer; leave human-only dialogs pending and escalate through the controller\'s own channel instead. Pass the `incarnation` you read with the dialog, exactly as gentle_answer_dialog requires it.',
      inputSchema: {
        sessionId: sessionIdSchema,
        dialogId: dialogIdSchema,
        incarnation: incarnationSchema,
      },
    },
    async ({ sessionId, dialogId, incarnation }) =>
      guarded(context, async () => {
        const { runtime } = requireDialog(context, sessionId, dialogId);
        const cancel: DialogAnswer = { kind: 'cancel' };
        const result = await answerDialog(context, runtime, dialogId, cancel, incarnation);
        return toolResultWithSummary(`Dialog ${dialogId} cancelled.`, answerPayload(result));
      }),
  );
}
