/**
 * The normalization bridges of issue #7 (S2).
 *
 * Three planes observe the same child, and the stream must not tell their story
 * three times: the transport reports frames and process facts, the command plane
 * reports what a command attempt achieved, and the task/run model reports where
 * the work stands. Each function here is a pure projection from one plane's
 * vocabulary into {@link SessionEventPayload} — no state, no clock, no I/O —
 * because the sequence number and timestamp belong to the stream alone
 * (`docs/architecture.md` §6).
 *
 * Two projections deliberately return nothing:
 *
 * - a `response` record is not a child record. The command plane already
 *   published that answer as a `command` event, and republishing it would count
 *   one fact twice.
 * - `stderr` is never a stream event (D5). Child diagnostics belong to the
 *   diagnostics plane (`docs/architecture.md` §5), and the stream carries
 *   protocol-plane observations only.
 */
import type { CommandResult } from '../rpc/index.js';
import type { TransportEvent } from '../transport/index.js';
import { FIRE_AND_FORGET_METHODS, isUiRequestRecord } from './dialog-frame.js';
import type { SessionEventError, SessionEventPayload, TaskEvidence } from './types.js';

/**
 * Whether a UI request is documented as fire-and-forget rather than blocking.
 *
 * The vocabulary is the dialog plane's, not a second copy of it: `src/events/
 * dialog-frame.ts` owns the method list `docs/protocols.md` §3.4 freezes, so the
 * stream and the answer path cannot disagree about which frames block. The
 * protocol defines exactly two groups, so a method outside both is treated as a
 * blocking dialog: prompting a human about a frame nobody classified is
 * recoverable, while silently discarding a real question is not.
 */
export function isFireAndForgetUiMethod(method: unknown): boolean {
  return (
    typeof method === 'string' && (FIRE_AND_FORGET_METHODS as readonly string[]).includes(method)
  );
}

/**
 * Projects one transport observation into what the stream carries (S2).
 *
 * The list is ordered and may be empty; the transport's `stderr` and a
 * correlated `response` are the two cases that produce nothing.
 */
export function normalizeTransportEvent(event: TransportEvent): readonly SessionEventPayload[] {
  switch (event.kind) {
    case 'record':
      return normalizeRecord(event.record);
    case 'state':
      return [{ kind: 'session_state', state: event.state, previous: event.previous }];
    case 'exit':
      return [{ kind: 'process_exit', exit: event.exit, state: event.state }];
    case 'desync':
      return [{ kind: 'desync', cause: event.cause, detail: event.detail }];
    case 'truncated':
      return [{ kind: 'truncated', bytes: event.bytes }];
    case 'stderr':
      // D5: diagnostics never enter the stream.
      return [];
    default:
      return [];
  }
}

/**
 * Projects one command result into the stream's `command` event (S2).
 *
 * The projection copies the stable fields and the bounded error pair; it never
 * republishes the child's raw answer (`docs/architecture.md` §7).
 */
export function normalizeCommandResult(result: CommandResult): SessionEventPayload {
  return {
    kind: 'command',
    command: result.command,
    state: result.state,
    requestId: result.requestId,
    disposition: result.disposition ?? null,
    error: commandError(result),
  };
}

/**
 * What one command result tells the task model (S2, S11, S13).
 *
 * A `TaskEvidence` value is applied exactly as it stands. The object form exists
 * for the one result whose effect depends on how the child took it: an accepted
 * prompt (see {@link taskEvidenceForCommand}).
 */
export type CommandTaskEvidence =
  | TaskEvidence
  | {
      readonly kind: 'prompt';
      /** Whether this acceptance begins a run of its own (S11). */
      readonly startsRun: boolean;
    };

/**
 * The task evidence a command result carries, if any.
 *
 * Acceptance of a `prompt` is evidence that the child took the work — nothing
 * more. The protocol reports acceptance, never completion, so this evidence
 * starts a run and can never end one (`docs/architecture.md` §7, S13): reading
 * `accepted` as "done" is exactly the misrepresentation #14 forbids.
 *
 * The documented disposition decides what an acceptance is evidence *of*
 * (`docs/protocols.md` §3.2, S11). `queued` is the child's word for work
 * appended to the turn already running, so it belongs to the run that turn owns:
 * a second id would split one turn across two identities and reset the state of
 * the run that is still working. `started` (a turn began) and `handled` (the
 * current turn consumed it) name new work and therefore start a run. A result
 * that reports no disposition is not the documented evidence of queueing, so it
 * is reported as a start rather than guessed to be an append.
 *
 * Whether a run is already open is not known here — this projection is stateless —
 * so the decision travels to the bridge as `startsRun` and `./attach.ts` applies
 * it.
 */
export function taskEvidenceForCommand(result: CommandResult): CommandTaskEvidence | null {
  if (result.state === 'rejected') {
    return 'command_rejected';
  }
  if (result.command === 'prompt' && result.state === 'accepted') {
    return { kind: 'prompt', startsRun: result.disposition !== 'queued' };
  }
  return null;
}

/** Splits one child record into the stream kind it is, or into nothing. */
function normalizeRecord(record: Record<string, unknown>): readonly SessionEventPayload[] {
  if (isUiRequestRecord(record) && isFireAndForgetUiMethod(record['method'])) {
    return [{ kind: 'child_record', record }];
  }
  if (isUiRequestRecord(record)) {
    // The id is the child's correlation token, so it is kept only when it is one:
    // a malformed dialog still arrives, but as an explicitly unidentified one.
    return [
      {
        kind: 'dialog_requested',
        dialogId: typeof record.id === 'string' ? record.id : null,
        method: typeof record.method === 'string' ? record.method : 'unknown',
        record,
      },
    ];
  }
  if (record.type === 'response') {
    // Already published by the command plane as a `command` event (S2).
    return [];
  }
  return [{ kind: 'child_record', record }];
}

/** Copies the stable error pair, so no raw child payload survives the projection. */
function commandError(result: CommandResult): SessionEventError | null {
  const error = result.error;
  if (error === undefined) {
    return null;
  }
  return { code: error.code, message: error.message };
}
