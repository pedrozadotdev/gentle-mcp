/**
 * The bridges from the transport and the command plane into one session's event
 * stream (issue #7, S2, S11, S12, S13).
 *
 * An attachment is deliberately thin: it subscribes to a session's transport
 * events, publishes the normalized projection of each one, and hands the same
 * evidence to the stream so a controller can wait for a task transition instead
 * of reading raw frames (`docs/architecture.md` §6, consumer (b)).
 *
 * Nothing here decides what happened and nothing here keeps state. The stream
 * stamps and orders, and it holds the one task observation that the reducer in
 * `./lifecycle.ts` advances, so whichever bridge observed the evidence the same
 * observation moves: an accepted prompt cannot be recorded in a copy nobody
 * reads. A session that never reported completion ends as `unknown` (D4, S12,
 * S13).
 */
import type { CommandResult } from '../rpc/index.js';
import type { TransportEvent } from '../transport/index.js';
import {
  isFireAndForgetUiMethod,
  normalizeCommandResult,
  normalizeTransportEvent,
  taskEvidenceForCommand,
} from './normalize.js';
import type { SessionEventStream } from './stream.js';
import type { TaskEvidence } from './types.js';

/**
 * The slice of a session this module needs.
 *
 * Structural on purpose, exactly like the transport seams elsewhere: the shipped
 * {@link ManagedSession} satisfies it without an adapter, and a test drives it
 * with a fake. It carries no identity field: the stream it publishes into already
 * owns the session id, so re-reading one would add a failure mode without
 * observing anything new.
 */
export interface SessionEventSource {
  subscribe(
    handler: (event: { readonly sessionId: string; readonly event: TransportEvent }) => void,
  ): () => void;
}

/**
 * Attaches one session's transport events to one event stream.
 *
 * Each transport event is published in the order the session delivered it, and
 * the task evidence it carries is applied right after, so a `task` event follows
 * the event it explains. `stream.trackTask` is the only writer of task state, so
 * an evidence source cannot leave the stream's observation behind. The returned
 * function detaches: publishing stops, and nothing that arrives later reaches
 * the stream.
 *
 * An event that arrives after the stream closed is dropped rather than thrown:
 * a session can outlive its stream by a few frames, and a bridge must not turn
 * that into a failure the child never caused.
 */
export function attachSessionEvents(
  source: SessionEventSource,
  stream: SessionEventStream,
): () => void {
  let detached = false;

  const unsubscribe = source.subscribe((incoming) => {
    if (detached || stream.closed) {
      return;
    }
    const published = stream.publishAll(normalizeTransportEvent(incoming.event));
    const evidence = taskEvidenceForTransportEvent(incoming.event);
    if (evidence === null) {
      return;
    }
    const last = published.at(-1);
    stream.trackTask(evidence, last === undefined ? null : last.seq);
  });

  return (): void => {
    if (detached) {
      return;
    }
    detached = true;
    unsubscribe();
  };
}

/**
 * Publishes one command result and the task evidence it carries (S2, S13).
 *
 * The `command` event is published first, so the evidence it produces cites an
 * event that is already retained. A rejected command publishes only the refusal:
 * nothing started, so there is no task to observe.
 *
 * The evidence goes to `stream.trackTask`, the same writer {@link
 * attachSessionEvents} uses: an accepted prompt reaches the stream's single task
 * observation whether or not an attachment exists yet, and a later attachment
 * advances that same run instead of starting a second one.
 *
 * Unlike {@link attachSessionEvents}, this call refuses a closed stream by
 * throwing the stream's own typed error: it is a direct call whose result the
 * caller is about to report, so a lost event would be a silent lie, whereas a
 * frame that arrives while a bridge is attached has no caller to tell.
 */
export function publishCommandResult(stream: SessionEventStream, result: CommandResult): void {
  const event = stream.publish(normalizeCommandResult(result));
  const evidence = taskEvidenceForCommand(result);
  if (evidence !== null) {
    stream.trackTask(evidence, event.seq);
  }
}

/**
 * The task evidence one transport event carries.
 *
 * This mirrors the branches of `normalizeTransportEvent` on purpose: the model
 * must agree with what was published, and keeping the two next to each other in
 * one review surface is the point. `stderr` and `truncated` are diagnostics, not
 * work, so they carry none (D5).
 */
function taskEvidenceForTransportEvent(event: TransportEvent): TaskEvidence | null {
  switch (event.kind) {
    case 'record':
      if (event.record.type === 'extension_ui_request') {
        return isFireAndForgetUiMethod(event.record.method) ? 'child_record' : 'dialog_requested';
      }
      if (event.record.type === 'response') {
        return null;
      }
      return 'child_record';
    case 'state':
      if (event.state === 'busy') {
        return 'child_busy';
      }
      if (event.state === 'idle') {
        return 'child_idle';
      }
      if (event.state === 'failed') {
        return 'session_failed';
      }
      return null;
    case 'exit':
      return 'child_exit';
    case 'desync':
      // A desync is the session's failure, not a task outcome (`docs/architecture.md` §9).
      return 'session_failed';
    case 'stderr':
    case 'truncated':
      return null;
    default:
      return null;
  }
}
