/**
 * End-to-end lifecycle, concurrency, capability discovery, and shutdown tests.
 *
 * The MCP client, MCP server, session manager, version probe, and child
 * transport are all real; only the host executable is the deterministic fake.
 * Every synchronization point is a protocol event returned by an MCP tool, so
 * no test sleeps or polls.
 */
import type { DesktopSnapshot } from '../src/desktop/index.js';
import type { DialogView, SessionEvent, SessionEventStatus } from '../src/events/index.js';
import type { ToolErrorBody } from '../src/mcp/errors.js';
import { afterEach, describe, expect, it } from 'vitest';

import { openE2eHarness, type E2eHarness } from './e2e-harness.js';

const DESKTOP_METHODS = [
  'capabilities',
  'get_snapshot',
  'list_jobs',
  'get_job_output',
  'list_subagents',
  'get_subagent_thread',
] as const;
const DESKTOP_EVENTS = ['session_snapshot'] as const;

interface CommandToolPayload {
  readonly sessionId: string;
  readonly accepted: boolean;
  readonly state: string;
  readonly command: {
    readonly command: string;
    readonly state: string;
    readonly disposition?: string;
  };
}

interface DesktopStatusPayload {
  readonly state: string;
  readonly capabilities: {
    readonly methods: readonly string[];
    readonly events: readonly string[];
  } | null;
  readonly snapshot?: DesktopSnapshot;
  readonly snapshotError?: ToolErrorBody;
  readonly capabilitiesError?: ToolErrorBody;
}

interface StatusPayload {
  readonly session: {
    readonly id: string;
    readonly pid: number | null;
    readonly state: string;
  };
  readonly events: SessionEventStatus;
  readonly desktop: DesktopStatusPayload;
}

interface SessionPayload {
  readonly session: {
    readonly id: string;
    readonly state: string;
    readonly pid: number | null;
    readonly exit: {
      readonly code: number | null;
      readonly signal: string | null;
      readonly at: string;
    } | null;
  };
}

interface PendingDialogsPayload {
  readonly pendingCount: number;
  readonly dialogs: readonly DialogView[];
}

interface DialogPayload {
  readonly dialog: DialogView;
}

interface DialogAnswerPayload {
  readonly sessionId: string;
  readonly dialogId: string;
  readonly state: string;
  readonly outcome: string;
  readonly frame: Readonly<Record<string, unknown>>;
  readonly dialog: DialogView;
}

interface WaitPayload {
  readonly outcome: string;
  readonly events: readonly SessionEvent[];
  readonly cursor: number;
  readonly status: SessionEventStatus;
}

interface EventsPagePayload {
  readonly events: readonly SessionEvent[];
  readonly status: SessionEventStatus;
}

const openHarnesses: E2eHarness[] = [];

async function openHarness(): Promise<E2eHarness> {
  const harness = await openE2eHarness();
  openHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (openHarnesses.length > 0) {
    const harness = openHarnesses.pop();
    if (harness !== undefined) {
      await harness.cleanup();
    }
  }
});

function first<T>(items: readonly T[]): T {
  const [value] = items;
  if (value === undefined) {
    throw new Error('expected at least one item');
  }
  return value;
}

function childRecordOf(event: SessionEvent): Record<string, unknown> {
  if (event.kind !== 'child_record') {
    throw new Error(`expected a child_record event, received ${event.kind}`);
  }
  return event.record;
}

function dialogRequestedOf(event: SessionEvent) {
  if (event.kind !== 'dialog_requested') {
    throw new Error(`expected a dialog_requested event, received ${event.kind}`);
  }
  return event;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

async function waitForEvent(
  harness: E2eHarness,
  sessionId: string,
  eventTypes: readonly string[],
  afterSequence?: number,
): Promise<WaitPayload> {
  const args: Record<string, unknown> = {
    sessionId,
    eventTypes,
    timeoutMs: 2_000,
  };
  if (afterSequence !== undefined) {
    args['afterSequence'] = afterSequence;
  }
  const payload = harness.payloadOf<WaitPayload>(
    await harness.callTool('gentle_wait_for_event', args),
  );
  expect(payload.outcome).toBe('matched');
  return payload;
}

describe('end-to-end session lifecycle', () => {
  it('runs prompt, progress, dialog, answer, completion record, status, and shutdown', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('lifecycle');

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:lifecycle A',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');
    expect(started.command.disposition).toBe('started');

    const progress = await waitForEvent(harness, sessionId, ['child_record'], 0);
    const progressEvent = first(progress.events);
    expect(childRecordOf(progressEvent)).toEqual({ type: 'agent_start', tag: 'A' });

    const dialogWait = await waitForEvent(
      harness,
      sessionId,
      ['dialog_requested'],
      progressEvent.seq,
    );
    const dialogEvent = dialogRequestedOf(first(dialogWait.events));
    expect(dialogEvent.dialogId).toBe('dialog-A');
    expect(dialogEvent.method).toBe('select');
    expect(dialogEvent.record).toMatchObject({
      type: 'extension_ui_request',
      id: 'dialog-A',
      method: 'select',
      title: 'Continue task A?',
      options: ['Continue', 'Stop'],
    });

    const pending = harness.payloadOf<PendingDialogsPayload>(
      await harness.callTool('gentle_get_pending_dialogs', { sessionId }),
    );
    expect(pending.pendingCount).toBe(1);
    const pendingDialog = first(pending.dialogs);
    expect(pendingDialog).toMatchObject({
      id: 'dialog-A',
      method: 'select',
      title: 'Continue task A?',
      options: ['Continue', 'Stop'],
      state: 'pending',
    });

    const readDialog = harness.payloadOf<DialogPayload>(
      await harness.callTool('gentle_get_dialog', {
        sessionId,
        dialogId: 'dialog-A',
      }),
    );
    expect(readDialog.dialog.incarnation).toBe(pendingDialog.incarnation);

    const answered = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId,
        dialogId: 'dialog-A',
        incarnation: pendingDialog.incarnation,
        answer: { kind: 'value', value: 'Continue' },
      }),
    );
    expect(answered.outcome).toBe('sent');
    expect(answered.state).toBe('answered');
    expect(answered.frame).toMatchObject({
      type: 'extension_ui_response',
      id: 'dialog-A',
      value: 'Continue',
    });

    const answerWait = await waitForEvent(harness, sessionId, ['child_record'], dialogEvent.seq);
    const answerEvent = first(answerWait.events);
    expect(childRecordOf(answerEvent)).toMatchObject({
      type: 'dialog_answer',
      answer: {
        type: 'extension_ui_response',
        id: 'dialog-A',
        value: 'Continue',
      },
    });

    const endWait = await waitForEvent(harness, sessionId, ['child_record'], answerEvent.seq);
    const endEvent = first(endWait.events);
    expect(childRecordOf(endEvent)).toMatchObject({ type: 'agent_end', tag: 'A' });

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', {
        sessionId,
        sections: ['project', 'model', 'activity'],
      }),
    );
    expect(status.desktop.state).toBe('ready');
    expect(status.desktop.capabilities?.methods).toEqual([...DESKTOP_METHODS]);
    expect(status.desktop.capabilities?.events).toEqual([...DESKTOP_EVENTS]);
    const snapshot = status.desktop.snapshot;
    expect(snapshot).toBeDefined();
    if (snapshot === undefined) {
      throw new Error('expected a Desktop snapshot');
    }
    expect(snapshot.requested).toEqual(['project', 'model', 'activity']);
    expect(snapshot.missing).toEqual([]);
    expect(snapshot.sections.activity).toEqual({ status: 'completed' });
    // The fake host's scripted completion is observable above, while the MCP
    // task derivation remains non-terminal (Issue #7 D4, Issue #12 S6).
    expect(status.events.task.state).toBe('running');
    expect(status.events.task.state).not.toBe('completed');
    expect(status.events.task.terminal).toBe(false);

    const pid = status.session.pid;
    if (pid === null) {
      throw new Error('expected the session to report a pid');
    }
    expect(pid).toBeGreaterThan(0);

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.state).toBe('stopped');
    expect(closed.session.exit).not.toBeNull();
    expect(processExists(pid)).toBe(false);

    await harness.cleanup();
  });

  it('treats prompt acceptance as acceptance, never as completion', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('accepted');

    // Discover capabilities before starting the run: the capability widget is a
    // fire-and-forget child record and would otherwise be task progress evidence.
    const preflight = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(preflight.desktop.state).toBe('ready');

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:accepted B',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');
    expect(started.command.disposition).toBe('started');

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(status.events.task.state).toBe('accepted');
    expect(status.events.task.terminal).toBe(false);
    expect(status.events.task.state).not.toBe('completed');

    const page = harness.payloadOf<EventsPagePayload>(
      await harness.callTool('gentle_get_events', { sessionId }),
    );
    const childRecords = page.events
      .filter((event) => event.kind === 'child_record')
      .map(childRecordOf);
    expect(childRecords.some((record) => record['type'] === 'agent_end')).toBe(false);
    const taskStates = page.events.flatMap((event) => (event.kind === 'task' ? [event.state] : []));
    expect(taskStates).not.toContain('completed');
    expect(taskStates).not.toContain('aborted');
  });

  it('isolates concurrent sessions, pending dialogs, and answers', async () => {
    const harness = await openHarness();
    const sessionA = await harness.createSession('alpha');
    const sessionB = await harness.createSession('beta');

    const startedA = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId: sessionA,
        prompt: 'e2e:lifecycle A',
      }),
    );
    const startedB = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId: sessionB,
        prompt: 'e2e:lifecycle B',
      }),
    );
    expect(startedA.state).toBe('accepted');
    expect(startedB.state).toBe('accepted');

    const dialogWaitA = await waitForEvent(harness, sessionA, ['dialog_requested'], 0);
    const dialogWaitB = await waitForEvent(harness, sessionB, ['dialog_requested'], 0);
    const dialogEventA = dialogRequestedOf(first(dialogWaitA.events));
    const dialogEventB = dialogRequestedOf(first(dialogWaitB.events));
    expect(dialogEventA.dialogId).toBe('dialog-A');
    expect(dialogEventB.dialogId).toBe('dialog-B');
    expect(dialogEventA.record).toMatchObject({
      title: 'Continue task A?',
      options: ['Continue', 'Stop'],
    });
    expect(dialogEventB.record).toMatchObject({
      title: 'Continue task B?',
      options: ['Continue', 'Stop'],
    });

    const pendingA = harness.payloadOf<PendingDialogsPayload>(
      await harness.callTool('gentle_get_pending_dialogs', { sessionId: sessionA }),
    );
    const pendingB = harness.payloadOf<PendingDialogsPayload>(
      await harness.callTool('gentle_get_pending_dialogs', { sessionId: sessionB }),
    );
    expect(pendingA.dialogs.map((dialog) => dialog.id)).toEqual(['dialog-A']);
    expect(pendingB.dialogs.map((dialog) => dialog.id)).toEqual(['dialog-B']);
    const dialogA = first(pendingA.dialogs);
    const dialogB = first(pendingB.dialogs);

    const foreign = await harness.callTool('gentle_answer_dialog', {
      sessionId: sessionB,
      dialogId: 'dialog-A',
      incarnation: dialogA.incarnation,
      answer: { kind: 'value', value: 'Continue' },
    });
    const foreignError = harness.errorOf(foreign);
    expect(foreignError.code).toBe('dialog_not_found');
    expect(foreignError.dialogId).toBe('dialog-A');

    const pendingBAfter = harness.payloadOf<PendingDialogsPayload>(
      await harness.callTool('gentle_get_pending_dialogs', { sessionId: sessionB }),
    );
    expect(pendingBAfter.dialogs.map((dialog) => dialog.id)).toEqual(['dialog-B']);
    expect(first(pendingBAfter.dialogs).state).toBe('pending');

    const answerB = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId: sessionB,
        dialogId: 'dialog-B',
        incarnation: dialogB.incarnation,
        answer: { kind: 'value', value: 'Continue' },
      }),
    );
    expect(answerB.outcome).toBe('sent');

    const answerBWait = await waitForEvent(harness, sessionB, ['child_record'], dialogEventB.seq);
    const answerBEvent = first(answerBWait.events);
    expect(childRecordOf(answerBEvent)).toMatchObject({
      type: 'dialog_answer',
      answer: { id: 'dialog-B', value: 'Continue' },
    });
    const endBWait = await waitForEvent(harness, sessionB, ['child_record'], answerBEvent.seq);
    const endBEvent = first(endBWait.events);
    expect(childRecordOf(endBEvent)).toMatchObject({ type: 'agent_end', tag: 'B' });

    const pageA = harness.payloadOf<EventsPagePayload>(
      await harness.callTool('gentle_get_events', { sessionId: sessionA }),
    );
    const recordsA = pageA.events
      .filter((event) => event.kind === 'child_record')
      .map(childRecordOf);
    expect(recordsA.some((record) => record['tag'] === 'B')).toBe(false);
    expect(recordsA.some((record) => record['type'] === 'dialog_answer')).toBe(false);
    expect(recordsA.some((record) => record['type'] === 'agent_end')).toBe(false);

    const pageB = harness.payloadOf<EventsPagePayload>(
      await harness.callTool('gentle_get_events', { sessionId: sessionB }),
    );
    const recordsB = pageB.events
      .filter((event) => event.kind === 'child_record')
      .map(childRecordOf);
    expect(recordsB.some((record) => record['tag'] === 'A')).toBe(false);
    expect(
      recordsB.some(
        (record) =>
          record['type'] === 'dialog_answer' &&
          (record['answer'] as { readonly id?: unknown }).id === 'dialog-A',
      ),
    ).toBe(false);
    expect(
      recordsB.some(
        (record) =>
          record['type'] === 'dialog_answer' &&
          (record['answer'] as { readonly id?: unknown }).id === 'dialog-B',
      ),
    ).toBe(true);

    const answerA = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId: sessionA,
        dialogId: 'dialog-A',
        incarnation: dialogA.incarnation,
        answer: { kind: 'value', value: 'Continue' },
      }),
    );
    expect(answerA.outcome).toBe('sent');
    const answerAWait = await waitForEvent(harness, sessionA, ['child_record'], dialogEventA.seq);
    const answerAEvent = first(answerAWait.events);
    expect(childRecordOf(answerAEvent)).toMatchObject({
      type: 'dialog_answer',
      answer: { id: 'dialog-A', value: 'Continue' },
    });
    const endAWait = await waitForEvent(harness, sessionA, ['child_record'], answerAEvent.seq);
    expect(childRecordOf(first(endAWait.events))).toMatchObject({
      type: 'agent_end',
      tag: 'A',
    });

    const closedA = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId: sessionA }),
    );
    const closedB = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId: sessionB }),
    );
    expect(closedA.session.state).toBe('stopped');
    expect(closedB.session.state).toBe('stopped');
  });

  it('discovers capabilities, refuses unadvertised methods locally, and serves supported ones', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('capabilities');

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(status.desktop.state).toBe('ready');
    expect(status.desktop.capabilitiesError).toBeUndefined();
    expect(status.desktop.capabilities?.methods).toEqual([...DESKTOP_METHODS]);
    expect(status.desktop.capabilities?.events).toEqual([...DESKTOP_EVENTS]);
    expect(status.desktop.capabilities?.methods).not.toContain('get_changes');
    expect(status.desktop.capabilities?.methods).not.toContain('get_change_diff');
    expect(status.desktop.capabilities?.methods).not.toContain('switch_session');

    const refused = await harness.callTool('gentle_get_changes', { sessionId });
    const refusedError = harness.errorOf(refused);
    expect(refusedError.code).toBe('unsupported_method');
    expect(refusedError.method).toBe('get_changes');
    expect(refusedError.outcome).toBe('not-sent');
    expect(refusedError.remoteCode).toBeUndefined();
    expect(refused.structuredContent).not.toHaveProperty('data');

    const listed = harness.payloadOf<{
      readonly sessionId: string;
      readonly method: string;
      readonly data: unknown;
      readonly truncated: boolean;
    }>(await harness.callTool('gentle_list_jobs', { sessionId }));
    expect(listed.sessionId).toBe(sessionId);
    expect(listed.method).toBe('list_jobs');
    expect(listed.truncated).toBe(false);
    expect(listed.data).toEqual({ jobs: [{ id: 'job-1', status: 'running' }] });
  });
});
