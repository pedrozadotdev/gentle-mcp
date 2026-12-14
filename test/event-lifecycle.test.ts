/**
 * The task/run lifecycle model and its bridges (issue #7, S2, S11, S12, S13).
 *
 * These tests pin the two properties the roadmap makes non-negotiable: a state
 * exists only when some evidence produced it (`S11`, `S12`), and acceptance is
 * never presented as completion (`S13`). The third group covers the wiring: one
 * transport frame becomes one published event, in the session's order, and the
 * task transition it caused follows it. Both bridges feed the stream's single
 * task observation, so no evidence source can leave it behind.
 */
import { describe, expect, it } from 'vitest';

import {
  attachSessionEvents,
  publishCommandResult,
  type SessionEventSource,
} from '../src/events/attach.js';
import {
  applyTaskEvidence,
  describeTaskState,
  initialTaskObservation,
  isTerminalTaskState,
} from '../src/events/lifecycle.js';
import {
  normalizeCommandResult,
  normalizeTransportEvent,
  taskEvidenceForCommand,
} from '../src/events/normalize.js';
import { createSessionEventStream } from '../src/events/stream.js';
import type {
  SessionEvent,
  TaskEvidence,
  TaskRunObservation,
  TaskRunState,
} from '../src/events/types.js';
import type { CommandResult } from '../src/rpc/index.js';
import type { ManagedSession, SessionEvent as SessionPlaneEvent } from '../src/sessions/index.js';
import type { ProcessState, StderrTailSnapshot, TransportEvent } from '../src/transport/index.js';

const SESSION_ID = 'session-1';
const REQUEST_ID = 'req-1';
const BASE_MS = 1_700_000_000_000;
const AT = new Date(BASE_MS).toISOString();

/** A deterministic clock, so sequence and timestamp ordering never depend on wall time. */
function clock(): { now: () => number; tick: (ms?: number) => void } {
  let current = BASE_MS;
  return {
    now: () => current,
    tick: (ms = 1) => {
      current += ms;
    },
  };
}

function recordEvent(record: Record<string, unknown>): TransportEvent {
  return { kind: 'record', record };
}

function stateEvent(state: ProcessState, previous: ProcessState): TransportEvent {
  return { kind: 'state', state, previous };
}

function stderrTail(): StderrTailSnapshot {
  return { text: '', bytes: 0, droppedBytes: 0, totalBytes: 0 };
}

function exitEvent(): TransportEvent {
  return {
    kind: 'exit',
    exit: { code: 0, signal: null, at: AT },
    stderr: stderrTail(),
    state: 'stopped',
  };
}

function dialogEvent(id: unknown, method: unknown): TransportEvent {
  return recordEvent({ type: 'extension_ui_request', id, method, title: 'Proceed?' });
}

const BASE_COMMAND = {
  sessionId: SESSION_ID,
  requestId: REQUEST_ID,
  submittedAt: AT,
  settledAt: AT,
} as const;

function commandResult(overrides: Partial<Omit<CommandResult, 'disposition'>> = {}): CommandResult {
  return {
    ...BASE_COMMAND,
    command: 'prompt',
    state: 'accepted',
    disposition: 'started',
    ...overrides,
  };
}

/** A refused command: the child answered, so no disposition exists either. */
function rejectedResult(): CommandResult {
  return {
    ...BASE_COMMAND,
    command: 'prompt',
    state: 'rejected',
    error: { code: 'unsupported_command', message: 'prompt is not supported' },
  };
}

function taskStates(events: readonly SessionEvent[]): TaskRunState[] {
  return events.flatMap((event) => (event.kind === 'task' ? [event.state] : []));
}

function kinds(events: readonly SessionEvent[]): string[] {
  return events.map((event) => event.kind);
}

/** The first entry, so an index access cannot be `undefined` under strict settings. */
function first<T>(items: readonly T[]): T {
  const [value] = items;
  if (value === undefined) throw new Error('expected at least one entry');
  return value;
}

/** A stand-in session: the same envelope a {@link ManagedSession} delivers. */
class FakeSource implements SessionEventSource {
  readonly id: string;
  readonly #handlers = new Set<(event: SessionPlaneEvent) => void>();

  constructor(id: string) {
    this.id = id;
  }

  subscribe(handler: (event: SessionPlaneEvent) => void): () => void {
    this.#handlers.add(handler);
    return (): void => {
      this.#handlers.delete(handler);
    };
  }

  get subscribers(): number {
    return this.#handlers.size;
  }

  emit(event: TransportEvent): void {
    for (const handler of [...this.#handlers]) {
      handler({ sessionId: this.id, event });
    }
  }
}

describe('normalizing the transport and command planes', () => {
  it('maps every transport event kind to the payload the stream carries', () => {
    const state = normalizeTransportEvent(stateEvent('busy', 'ready'));
    expect(state).toEqual([{ kind: 'session_state', state: 'busy', previous: 'ready' }]);

    const exit = normalizeTransportEvent(exitEvent());
    expect(exit).toHaveLength(1);
    expect(exit[0]).toMatchObject({
      kind: 'process_exit',
      exit: { code: 0, signal: null, at: AT },
      state: 'stopped',
    });

    const desync = normalizeTransportEvent({
      kind: 'desync',
      cause: 'protocol_desync',
      detail: 'unparseable frame',
      raw: 'not json',
    });
    // The raw frame is evidence of a failure, not something to republish (§6).
    expect(desync).toEqual([
      { kind: 'desync', cause: 'protocol_desync', detail: 'unparseable frame' },
    ]);

    const truncated = normalizeTransportEvent({ kind: 'truncated', bytes: 4_096 });
    expect(truncated).toEqual([{ kind: 'truncated', bytes: 4_096 }]);

    const record = recordEvent({ type: 'event', name: 'tool-execution-start' });
    expect(normalizeTransportEvent(record)).toEqual([
      { kind: 'child_record', record: { type: 'event', name: 'tool-execution-start' } },
    ]);
  });

  it('keeps a dialog unidentified rather than guessing, and never copies its title', () => {
    const event = dialogEvent('dialog-1', 'confirm');
    const [dialog] = normalizeTransportEvent(event);

    expect(dialog).toEqual({
      kind: 'dialog_requested',
      dialogId: 'dialog-1',
      method: 'confirm',
      record: {
        type: 'extension_ui_request',
        id: 'dialog-1',
        method: 'confirm',
        title: 'Proceed?',
      },
    });

    const [unidentified] = normalizeTransportEvent(dialogEvent(7, 12));
    expect(unidentified).toMatchObject({
      kind: 'dialog_requested',
      dialogId: null,
      method: 'unknown',
    });
  });

  it('normalizes documented fire-and-forget UI methods as child records', () => {
    for (const method of ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text']) {
      const incoming = dialogEvent('ui-1', method);
      expect(normalizeTransportEvent(incoming)).toEqual([
        {
          kind: 'child_record',
          record: {
            type: 'extension_ui_request',
            id: 'ui-1',
            method,
            title: 'Proceed?',
          },
        },
      ]);
    }
  });

  it('publishes no stream event for diagnostics or a correlated response', () => {
    // D5: child diagnostics belong to the diagnostics plane (§5).
    expect(normalizeTransportEvent({ kind: 'stderr', text: 'a warning' })).toEqual([]);
    // The command plane already published this answer as a `command` event (S2).
    expect(
      normalizeTransportEvent(
        recordEvent({ id: REQUEST_ID, type: 'response', command: 'prompt', success: true }),
      ),
    ).toEqual([]);
  });

  it('projects a command result without the child payload and without a completion', () => {
    expect(normalizeCommandResult(commandResult())).toEqual({
      kind: 'command',
      command: 'prompt',
      state: 'accepted',
      requestId: REQUEST_ID,
      disposition: 'started',
      error: null,
    });

    const rejected = normalizeCommandResult(rejectedResult());
    expect(rejected).toMatchObject({
      kind: 'command',
      state: 'rejected',
      disposition: null,
      error: { code: 'unsupported_command', message: 'prompt is not supported' },
    });
    expect(rejected).not.toHaveProperty('status');
  });

  it('treats an accepted prompt as acceptance evidence and nothing more', () => {
    expect(taskEvidenceForCommand(commandResult())).toBe('prompt_accepted');
    expect(taskEvidenceForCommand(rejectedResult())).toBe('command_rejected');
    // A status read describes a moment, so it starts no run (S11).
    expect(
      taskEvidenceForCommand({ ...BASE_COMMAND, command: 'get_state', state: 'observed' }),
    ).toBe(null);
    expect(taskEvidenceForCommand(commandResult({ state: 'unknown' }))).toBe(null);
    // An accepted steer belongs to a run that already exists.
    expect(taskEvidenceForCommand(commandResult({ command: 'steer' }))).toBe(null);
  });
});

describe('the task/run lifecycle reducer', () => {
  const open: TaskRunObservation = {
    runId: 'run-1',
    state: 'accepted',
    evidence: 'prompt_accepted',
    terminal: false,
    at: AT,
    seq: 1,
  };

  function apply(
    current: TaskRunObservation,
    evidence: TaskEvidence,
    seq: number | null = 2,
  ): TaskRunObservation | null {
    return applyTaskEvidence(current, { evidence, at: AT, seq });
  }

  it('starts with no run and nothing to report', () => {
    expect(initialTaskObservation(AT)).toEqual({
      runId: null,
      state: 'none',
      evidence: null,
      terminal: false,
      at: AT,
      seq: null,
    });
  });

  it('derives each documented state from its own evidence', () => {
    const accepted = apply(initialTaskObservation(AT), 'prompt_accepted', 5);
    expect(accepted).toMatchObject({
      runId: 'run-5',
      state: 'accepted',
      evidence: 'prompt_accepted',
      terminal: false,
      seq: 5,
    });

    expect(apply(open, 'child_busy')).toMatchObject({ state: 'running', runId: 'run-1' });
    expect(apply(open, 'child_record')).toMatchObject({ state: 'running', terminal: false });
    expect(apply(open, 'dialog_requested')).toMatchObject({ state: 'waiting_for_input' });
    expect(apply(open, 'child_exit')).toMatchObject({
      state: 'process_exited',
      terminal: true,
      runId: 'run-1',
    });
    expect(apply(open, 'session_failed')).toMatchObject({ state: 'failed', terminal: true });
  });

  it('reports child_idle as unknown, never as completed or aborted (S13)', () => {
    const idle = apply(open, 'child_idle');

    expect(idle).toMatchObject({ state: 'unknown', terminal: false, runId: 'run-1' });
    expect(idle?.state).not.toBe('completed');
    expect(idle?.state).not.toBe('aborted');
    expect(isTerminalTaskState('unknown')).toBe(false);
  });

  it('reports no transition when the evidence produced none', () => {
    expect(apply(initialTaskObservation(AT), 'child_busy')).toBe(null);
    expect(apply(initialTaskObservation(AT), 'child_record')).toBe(null);
    expect(apply(initialTaskObservation(AT), 'dialog_requested')).toBe(null);
    expect(apply(initialTaskObservation(AT), 'child_idle')).toBe(null);
    expect(apply(open, 'child_busy')).not.toBe(null);
    // Repeats are the same fact, not a new one.
    expect(apply({ ...open, state: 'running' }, 'child_busy')).toBe(null);
    expect(apply({ ...open, state: 'running' }, 'child_record')).toBe(null);
    expect(apply({ ...open, state: 'waiting_for_input' }, 'dialog_requested')).toBe(null);
    expect(apply({ ...open, state: 'unknown' }, 'child_idle')).toBe(null);
    expect(apply({ ...open, state: 'process_exited', terminal: true }, 'child_exit')).toBe(null);
  });

  it('keeps a run open when a command is rejected', () => {
    // Nothing started: no observation to make.
    expect(apply(initialTaskObservation(AT), 'command_rejected')).toBe(null);
    // A refusal does not end the work already running.
    expect(apply(open, 'command_rejected')).toBe(null);
    expect(apply({ ...open, state: 'running' }, 'command_rejected')).toBe(null);
  });

  it('names a run by its sequence, and counts only when nothing can name it', () => {
    const first = apply(initialTaskObservation(AT), 'prompt_accepted', null);
    const second = apply(initialTaskObservation(AT), 'prompt_accepted', null);

    expect(first?.runId).toMatch(/^run-unknown-\d+$/);
    expect(second?.runId).toMatch(/^run-unknown-\d+$/);
    expect(first?.runId).not.toBe(second?.runId);
    expect(apply(open, 'prompt_accepted', 9)?.runId).toBe('run-9');
  });

  it('never yields completed or aborted from any evidence sequence (S12, S13)', () => {
    const evidences: readonly TaskEvidence[] = [
      'prompt_accepted',
      'child_busy',
      'child_record',
      'child_idle',
      'dialog_requested',
      'child_exit',
      'session_failed',
      'command_rejected',
    ];
    const reached = new Set<TaskRunState>();
    let frontier: TaskRunObservation[] = [initialTaskObservation(AT)];

    for (let step = 0; step <= 3; step += 1) {
      const next = new Map<string, TaskRunObservation>();
      for (const observation of frontier) {
        reached.add(observation.state);
        for (const evidence of evidences) {
          const derived = apply(observation, evidence, step + 1);
          if (derived === null) continue;
          next.set(
            `${derived.runId ?? 'none'}|${derived.state}|${String(derived.terminal)}`,
            derived,
          );
        }
      }
      frontier = [...next.values()];
    }

    expect(reached.has('completed')).toBe(false);
    expect(reached.has('aborted')).toBe(false);
    expect([...reached].sort()).toEqual([
      'accepted',
      'failed',
      'none',
      'process_exited',
      'running',
      'unknown',
      'waiting_for_input',
    ]);
  });

  it('reports terminality and describes every state in one sentence', () => {
    expect(isTerminalTaskState('completed')).toBe(true);
    expect(isTerminalTaskState('aborted')).toBe(true);
    expect(isTerminalTaskState('failed')).toBe(true);
    expect(isTerminalTaskState('process_exited')).toBe(true);
    for (const state of ['none', 'accepted', 'running', 'waiting_for_input', 'unknown'] as const) {
      expect(isTerminalTaskState(state)).toBe(false);
      expect(describeTaskState(state).endsWith('.')).toBe(true);
    }
    expect(describeTaskState('unknown')).toContain('unknown');
  });
});

describe('attaching a session to the event stream', () => {
  it('publishes in the session order, with the stream’s sequence numbers', () => {
    const time = clock();
    const stream = createSessionEventStream({ sessionId: SESSION_ID, now: time.now });
    const source = new FakeSource(SESSION_ID);
    const detach = attachSessionEvents(source, stream);

    publishCommandResult(stream, commandResult());
    time.tick();
    source.emit(stateEvent('busy', 'ready'));
    time.tick();
    source.emit(recordEvent({ type: 'event', name: 'tool-execution-start' }));
    time.tick();
    source.emit(dialogEvent('dialog-1', 'confirm'));
    time.tick();
    source.emit({ kind: 'stderr', text: 'a diagnostic that never enters the stream' });
    source.emit(
      recordEvent({ id: REQUEST_ID, type: 'response', command: 'prompt', success: true }),
    );
    source.emit(stateEvent('idle', 'busy'));

    const events = stream.read({ limit: 100 }).events;
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(kinds(events)).toEqual([
      'command',
      'task',
      'session_state',
      'task',
      'child_record',
      'dialog_requested',
      'task',
      'session_state',
      'task',
    ]);
    // prompt accepted → busy → dialog → idle, with the repeated progress record
    // producing no second `running` event.
    expect(taskStates(events)).toEqual(['accepted', 'running', 'waiting_for_input', 'unknown']);
    // One observation, moved by both bridges: the command started the run and
    // the attached session advanced it.
    expect(stream.status().task).toMatchObject({ runId: 'run-1', state: 'unknown' });
    expect(first(events).at).toBe(AT);

    detach();
  });

  it('does not track setWidget as a pending dialog or waiting-for-input task', async () => {
    const time = clock();
    const stream = createSessionEventStream({ sessionId: SESSION_ID, now: time.now });
    const source = new FakeSource(SESSION_ID);
    const detach = attachSessionEvents(source, stream);

    publishCommandResult(stream, commandResult());
    source.emit(dialogEvent('widget-1', 'setWidget'));

    expect(stream.read().events.at(-2)).toMatchObject({
      kind: 'child_record',
      record: { type: 'extension_ui_request', method: 'setWidget' },
    });
    expect(stream.status().task).toMatchObject({ state: 'running', evidence: 'child_record' });
    expect(stream.status().pendingDialogs).toEqual([]);
    await expect(
      stream.wait({ since: 0, target: { kind: 'dialog_pending' }, timeoutMs: 0 }),
    ).resolves.toMatchObject({ outcome: 'timeout' });

    detach();
  });

  it('stops publishing after detach and never throws once the stream is closed', () => {
    const time = clock();
    const stream = createSessionEventStream({ sessionId: SESSION_ID, now: time.now });
    const source = new FakeSource(SESSION_ID);
    const detach = attachSessionEvents(source, stream);

    publishCommandResult(stream, commandResult());
    source.emit(stateEvent('busy', 'ready'));
    expect(stream.lastSeq).toBe(4);
    expect(source.subscribers).toBe(1);

    detach();
    expect(source.subscribers).toBe(0);
    source.emit(stateEvent('idle', 'busy'));
    expect(stream.lastSeq).toBe(4);

    // Detaching twice is not an error.
    detach();
    expect(stream.lastSeq).toBe(4);

    const late = new FakeSource(SESSION_ID);
    attachSessionEvents(late, stream);
    stream.close('session stopped');
    expect(() => late.emit(stateEvent('busy', 'ready'))).not.toThrow();
    expect(stream.lastSeq).toBe(4);
  });

  it('publishes one command event and one task event for an accepted prompt', () => {
    const time = clock();
    const stream = createSessionEventStream({ sessionId: SESSION_ID, now: time.now });

    publishCommandResult(stream, commandResult());

    const events = stream.read({ limit: 10 }).events;
    expect(kinds(events)).toEqual(['command', 'task']);
    expect(first(events)).toMatchObject({
      kind: 'command',
      command: 'prompt',
      state: 'accepted',
      requestId: REQUEST_ID,
      disposition: 'started',
      error: null,
      seq: 1,
    });
    expect(events[1]).toMatchObject({
      kind: 'task',
      runId: 'run-1',
      state: 'accepted',
      evidence: 'prompt_accepted',
      terminal: false,
      seq: 2,
    });
    expect(stream.status().task).toMatchObject({ runId: 'run-1', state: 'accepted' });
  });

  it('publishes only the refusal for a rejected prompt', () => {
    const time = clock();
    const stream = createSessionEventStream({ sessionId: SESSION_ID, now: time.now });
    const rejected = rejectedResult();

    publishCommandResult(stream, rejected);

    const events = stream.read({ limit: 10 }).events;
    expect(kinds(events)).toEqual(['command']);
    expect(first(events)).toMatchObject({
      state: 'rejected',
      error: { code: 'unsupported_command' },
    });
    expect(taskStates(events)).toEqual([]);
    expect(stream.status().task.state).toBe('none');
  });

  it('tracks one task no matter which bridge published the evidence', () => {
    // The defect this pins: the attach path used a private tracker while the
    // command path took an optional one, so an accepted prompt could reach no
    // observation at all and the session's task state stayed `none`.
    const time = clock();
    const stream = createSessionEventStream({ sessionId: SESSION_ID, now: time.now });
    const source = new FakeSource(SESSION_ID);
    const detach = attachSessionEvents(source, stream);

    publishCommandResult(stream, commandResult());
    time.tick();
    source.emit(stateEvent('busy', 'ready'));

    const events = stream.read({ limit: 10 }).events;
    expect(kinds(events)).toEqual(['command', 'task', 'session_state', 'task']);
    expect(taskStates(events)).toEqual(['accepted', 'running']);

    const task = stream.status().task;
    expect(task).toMatchObject({ state: 'running', evidence: 'child_busy' });
    // Never stuck at `none`, and the run the acceptance started is the run the
    // busy state advanced.
    expect(task.runId).toBe('run-1');

    detach();
  });

  it('accepts a real ManagedSession without an adapter', () => {
    // Type-level only: the compiler rejects this assignment if the structural
    // seam and the shipped session record drift apart. No child is spawned.
    const assign = (session: ManagedSession): SessionEventSource => {
      const check: SessionEventSource = session;
      return check;
    };

    expect(typeof assign).toBe('function');
  });
});
