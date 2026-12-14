/**
 * The task/run lifecycle model of issue #7 (S11, S12, S13).
 *
 * A task observation is derived from evidence, never from the absence of it:
 * {@link applyTaskEvidence} maps one observation plus one new piece of evidence
 * to the next observation, and to `null` when the evidence changes nothing, so a
 * bridge publishes one `task` event per real transition instead of one per
 * transport frame (`docs/architecture.md` §6, §7).
 *
 * Two rules shape every transition below:
 *
 * 1. **A state needs evidence.** A state that the child never reported stays
 *    absent, and `unknown` is a value rather than a gap to fill (`S11`, `S12`).
 * 2. **No terminal state is invented (D4).** The supported contract documents no
 *    child record that reports completion or abort, so this derivation never
 *    produces `completed` or `aborted`. A child that reports `idle` is reported
 *    as `unknown`, never as a job well done (`S13`).
 * 3. **A session that ended outranks a task that ended.** `process_exited` and
 *    `failed` say the session that could produce further evidence is gone, so no
 *    later evidence starts work: a `prompt` result that resolves after the child
 *    exited is a real command observation, but it may not resurrect a run
 *    ({@link isSessionTerminalState}). `completed` and `aborted` say only that a
 *    task is over; a session that reported one is still alive and may start the
 *    next run.
 *
 * Every function here is a pure function of its arguments. Identity is part of
 * that: a run is named by the sequence number its evidence carried (`run-7`),
 * never by a counter, so two sessions cannot influence each other's ids and the
 * same input always produces the same observation.
 */
import type { TaskEvidence, TaskRunObservation, TaskRunState } from './types.js';

/** The states in which a run is still open, so later evidence can advance it. */
const OPEN_STATES: readonly TaskRunState[] = [
  'accepted',
  'running',
  'waiting_for_input',
  'unknown',
];

/**
 * The states no later task evidence can leave, because each one is carried by an
 * observed fact rather than by a guess (D4).
 *
 * `completed` and `aborted` are part of the vocabulary — a child record could
 * define them one day — but the shipped derivation never reaches either, so a
 * value in one of them can only come from a caller that supplied it.
 */
const TERMINAL_STATES: readonly TaskRunState[] = [
  'completed',
  'aborted',
  'failed',
  'process_exited',
];

/**
 * The states in which the session itself is gone, as opposed to only its task.
 *
 * `process_exited` and `failed` are the two observed ends of a session: the child
 * is no longer running, or the session can no longer be believed
 * (`docs/architecture.md` §9). No later evidence can come from either, so no later
 * evidence may open a run — that is the difference from {@link TERMINAL_STATES},
 * whose `completed` and `aborted` end one task while the session is still able to
 * start another.
 */
const SESSION_TERMINAL_STATES: readonly TaskRunState[] = ['process_exited', 'failed'];

/** What each state means, in one short sentence for tool output (S11). */
const DESCRIPTIONS: Readonly<Record<TaskRunState, string>> = {
  none: 'No task has been started for this session.',
  accepted: 'The child accepted a prompt; it has not reported work yet.',
  running: 'The child reported work in progress.',
  waiting_for_input: 'The child is waiting for an answer to a dialog request.',
  completed: 'The child reported that the task completed.',
  aborted: 'The child reported that the task was aborted.',
  failed: 'The session failed; the task outcome is unknown.',
  process_exited: 'The child process exited; the task outcome is unknown.',
  unknown: 'The child stopped reporting work without a completion signal; the outcome is unknown.',
};

/**
 * The observation of a session that has produced no task evidence yet.
 *
 * `state` is `none` rather than `unknown`: nothing was started, so nothing is
 * indeterminate (`S12`). No run id exists either, because no evidence has named
 * one — an observation only ever carries an identity its evidence supplied.
 */
export function initialTaskObservation(at: string): TaskRunObservation {
  return {
    runId: null,
    state: 'none',
    evidence: null,
    terminal: false,
    at,
    seq: null,
  };
}

/**
 * Applies one piece of evidence to the latest observation.
 *
 * Returns `null` when the observation does not change, which is the only way a
 * bridge can tell a real transition from a repeat of the same fact: a busy child
 * that stays busy is one observation, not one per frame.
 *
 * `seq` is the sequence number of the event that delivered the evidence; it
 * names the run a `prompt_accepted` starts, so a controller can cite the event it
 * read (`docs/architecture.md` §6). It is required, not optional: the stream
 * always has assigned one by the time it holds evidence, and a reducer that
 * invented an id when it lacked one would be reading state it does not own.
 */
export function applyTaskEvidence(
  current: TaskRunObservation,
  input: {
    readonly evidence: TaskEvidence;
    readonly at: string;
    readonly seq: number;
  },
): TaskRunObservation | null {
  const { evidence, at, seq } = input;
  switch (evidence) {
    case 'prompt_accepted': {
      // Acceptance starts a new run and says nothing else about it: the child
      // acknowledged the prompt, not the work (`docs/architecture.md` §7).
      //
      // Except when there is no session left to do the work. A `prompt` result
      // can settle after the child exited or after the session failed, and a
      // fresh non-terminal run would then claim that a process that is gone is
      // working again. The observation stays as it was — same run id, same
      // terminal fact — so a late acceptance is an observed command (the bridge
      // published it) that moves no task state (S11). A task-terminal
      // `completed` or `aborted` does not block: that session can start another
      // run, and blocking it would make acceptance depend on history the
      // controller cannot see.
      if (isSessionTerminalState(current.state)) {
        return null;
      }
      return { runId: runIdFor(seq), state: 'accepted', evidence, terminal: false, at, seq };
    }
    case 'child_busy':
    case 'child_record':
      // A tracked command outstanding or a record arriving is progress evidence:
      // the run is running, and a repeat of the same state is not a transition.
      return advance(current, { state: 'running', evidence, at, seq });
    case 'dialog_requested':
      return advance(current, { state: 'waiting_for_input', evidence, at, seq });
    case 'child_idle':
      // `idle` is the absence of an outstanding command, not proof that the task
      // finished (S13). The run stays open and indeterminate.
      return advance(current, { state: 'unknown', evidence, at, seq });
    case 'child_exit':
      // The process is gone: that is observed, and it is terminal for the run.
      return settle(current, { state: 'process_exited', evidence, at, seq });
    case 'session_failed':
      return settle(current, { state: 'failed', evidence, at, seq });
    case 'command_rejected':
      // A refused command never became a task, and it does not end a run that is
      // already open: the child's work continues, so nothing changes here.
      return null;
    default:
      return null;
  }
}

/** Whether no later evidence can move this state (D4). */
export function isTerminalTaskState(state: TaskRunState): boolean {
  return TERMINAL_STATES.includes(state);
}

/**
 * Whether the session that could produce further evidence is gone; no later task
 * evidence may open a run.
 *
 * It is stricter than {@link isTerminalTaskState} on purpose. `completed` and
 * `aborted` end a task, and a live session that reported either may start the
 * next one; `process_exited` and `failed` end the session, so a `prompt_accepted`
 * that arrives afterwards is a command the transport delivered late, never work
 * beginning. Keeping the two vocabularies separate is what lets
 * {@link applyTaskEvidence} decline one without ignoring the other.
 */
export function isSessionTerminalState(state: TaskRunState): boolean {
  return SESSION_TERMINAL_STATES.includes(state);
}

/** One short human sentence for a state, used in later tool output (S11). */
export function describeTaskState(state: TaskRunState): string {
  return DESCRIPTIONS[state];
}

/** One non-terminal transition: the state it reaches and the evidence for it. */
interface TaskTransition {
  readonly state: TaskRunState;
  readonly evidence: TaskEvidence;
  readonly at: string;
  readonly seq: number;
}

/**
 * The run id evidence with sequence `seq` names.
 *
 * The sequence is the identity: it was assigned once, at publish time (S3), so
 * the id is reproducible from the event a controller can read back, and nothing
 * outside the arguments can change it.
 */
function runIdFor(seq: number): string {
  return `run-${String(seq)}`;
}

/** Advances an open run, or reports no change when it cannot or already is there. */
function advance(
  current: TaskRunObservation,
  transition: TaskTransition,
): TaskRunObservation | null {
  if (!isOpen(current) || current.state === transition.state) {
    return null;
  }
  return {
    runId: current.runId,
    state: transition.state,
    evidence: transition.evidence,
    terminal: false,
    at: transition.at,
    seq: transition.seq,
  };
}

/**
 * Applies terminal evidence, keeping the run id the observation already had.
 *
 * The newest terminal fact wins, and the earlier one is not lost: both arrived as
 * their own `task` events, so the stream still shows that the session failed
 * before its process exited.
 */
function settle(
  current: TaskRunObservation,
  transition: TaskTransition,
): TaskRunObservation | null {
  if (current.state === transition.state && current.terminal) {
    return null;
  }
  return {
    runId: current.runId,
    state: transition.state,
    evidence: transition.evidence,
    terminal: true,
    at: transition.at,
    seq: transition.seq,
  };
}

/** Whether a run exists and can still be advanced by task evidence. */
function isOpen(observation: TaskRunObservation): boolean {
  return (
    observation.runId !== null && OPEN_STATES.includes(observation.state) && !observation.terminal
  );
}
