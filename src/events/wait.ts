/**
 * Pure matching rules for wait targets (S8, S9).
 *
 * Kept free of the stream so a caller can reason about one wait without owning a
 * history: every function here is a predicate over one already-published event.
 */
import type { LossRange, SessionEvent, WaitTarget } from './types.js';

/**
 * Whether one published event is the condition a waiter is watching for.
 *
 * `dialog_pending` matches the arrival only; whether the dialog is still pending
 * is derived from retained events, because a retired dialog must not resolve a
 * fresh wait.
 */
export function matchesTarget(target: WaitTarget, event: SessionEvent): boolean {
  switch (target.kind) {
    case 'any':
      return true;
    case 'event_kinds':
      return target.kinds.includes(event.kind);
    case 'task':
      return event.kind === 'task' && target.states.includes(event.state);
    case 'dialog_pending':
      return event.kind === 'dialog_requested';
    case 'session_state':
      return event.kind === 'session_state' && target.states.includes(event.state);
    case 'process_exit':
      return event.kind === 'process_exit';
    default:
      return false;
  }
}

/**
 * The lost ranges a caller's cursor depends on, oldest sequence first.
 *
 * `window` is the half-open range of sequence numbers the caller cannot observe
 * any more: everything after its cursor that is no longer retained. A wait can
 * only answer `cursor_lost` when this is non-empty, so a wait is never reported
 * as "nothing happened" when in fact something was dropped (S7).
 *
 * The order is guaranteed by this function, not by the caller: a loss history may
 * record its ranges in eviction order (a protected dialog can leave after the newer
 * records around it), and a caller replaying a gap has to walk `lost` forwards, so the
 * list is sorted here even though it holds at most `MAX_LOSS_RANGES` entries
 * (`docs/architecture.md` §6.1).
 */
export function lostWithin(
  losses: readonly LossRange[],
  since: number,
  lastSeq: number,
): readonly LossRange[] {
  if (lastSeq <= since) {
    return [];
  }
  return losses
    .filter((loss) => loss.to > since && loss.from <= lastSeq)
    .sort((left, right) => left.from - right.from);
}
