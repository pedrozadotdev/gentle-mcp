/**
 * End-to-end failure-matrix tests over the real MCP tool surface.
 *
 * Every scenario runs through the deterministic fake Gentle Shell host, the real
 * MCP server/client transport, and the real session manager. Synchronization is
 * protocol-driven through `gentle_wait_for_event` and dialog answers; only the
 * intentionally bounded timeout cases use a short timeout, and no test sleeps.
 */
import { access } from 'node:fs/promises';

import type {
  DialogView,
  LossRange,
  SessionEvent,
  SessionEventStatus,
} from '../src/events/index.js';
import type { ToolErrorBody } from '../src/mcp/errors.js';
import { afterEach, describe, expect, it } from 'vitest';

import { openE2eHarness, type E2eHarness, type E2eHarnessOptions } from './e2e-harness.js';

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

interface SessionSnapshotInfo {
  readonly id: string;
  readonly pid: number | null;
  readonly state: string;
  readonly pendingRequests: number;
  readonly exit: {
    readonly code: number | null;
    readonly signal: string | null;
    readonly at: string;
  } | null;
}

interface SessionPayload {
  readonly session: SessionSnapshotInfo;
}

interface StatusPayload {
  readonly session: SessionSnapshotInfo;
  readonly events: SessionEventStatus;
  readonly desktop: {
    readonly state: string;
    readonly capabilities: {
      readonly methods: readonly string[];
      readonly events: readonly string[];
    } | null;
    readonly snapshot?: unknown;
    readonly snapshotError?: ToolErrorBody;
    readonly capabilitiesError?: ToolErrorBody;
  };
}

interface PendingDialogsPayload {
  readonly pendingCount: number;
  readonly dialogs: readonly DialogView[];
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
  readonly truncated: boolean;
  readonly lost: readonly LossRange[];
  readonly status: SessionEventStatus;
}

interface JobListPayload {
  readonly sessionId: string;
  readonly method: string;
  readonly data: unknown;
  readonly truncated: boolean;
}

const openHarnesses: E2eHarness[] = [];

async function openHarness(options?: E2eHarnessOptions): Promise<E2eHarness> {
  const harness = await openE2eHarness(options);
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

function desyncOf(event: SessionEvent) {
  if (event.kind !== 'desync') {
    throw new Error(`expected a desync event, received ${event.kind}`);
  }
  return event;
}

function processExitOf(event: SessionEvent) {
  if (event.kind !== 'process_exit') {
    throw new Error(`expected a process_exit event, received ${event.kind}`);
  }
  return event;
}

function sequenceGapOf(event: SessionEvent) {
  if (event.kind !== 'desktop_sequence_gap') {
    throw new Error(`expected a desktop_sequence_gap event, received ${event.kind}`);
  }
  return event;
}

function resyncOf(event: SessionEvent) {
  if (event.kind !== 'desktop_resync') {
    throw new Error(`expected a desktop_resync event, received ${event.kind}`);
  }
  return event;
}

function desktopEventOf(event: SessionEvent) {
  if (event.kind !== 'desktop_event') {
    throw new Error(`expected a desktop_event event, received ${event.kind}`);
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

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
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
  timeoutMs = 2_000,
): Promise<WaitPayload> {
  const args: Record<string, unknown> = {
    sessionId,
    eventTypes,
    timeoutMs,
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

async function waitForOverflowDialog(harness: E2eHarness, sessionId: string): Promise<WaitPayload> {
  // The burst can overflow before the waiter is registered; `cursor_lost` is
  // the stream telling us the burst happened, so re-reading after it settles
  // finds the retained protected dialog without a sleep.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const payload = harness.payloadOf<WaitPayload>(
      await harness.callTool('gentle_wait_for_event', {
        sessionId,
        eventTypes: ['dialog_requested'],
        afterSequence: 0,
        timeoutMs: 2_000,
      }),
    );
    if (payload.outcome === 'matched') {
      return payload;
    }
    expect(payload.outcome).toBe('cursor_lost');
  }
  throw new Error('expected the protected dialog to remain waitable after overflow');
}

async function sessionPid(harness: E2eHarness, sessionId: string): Promise<number> {
  const payload = harness.payloadOf<SessionPayload>(
    await harness.callTool('gentle_get_session', { sessionId }),
  );
  const pid = payload.session.pid;
  if (pid === null) {
    throw new Error('expected the session to report a pid');
  }
  return pid;
}

async function expectPidGone(pid: number): Promise<void> {
  expect(processExists(pid)).toBe(false);
}

async function finishCleanup(harness: E2eHarness, pids: readonly number[]): Promise<void> {
  for (const pid of pids) {
    await expectPidGone(pid);
  }
  await expect(harness.cleanup()).resolves.toBeUndefined();
  expect(await pathExists(harness.root)).toBe(false);
  await expect(harness.cleanup()).resolves.toBeUndefined();
}

describe('end-to-end failure matrix', () => {
  it('reports a malformed stdout record as a protocol desync and fails the session', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('malformed');

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:malformed M',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');

    const desyncWait = await waitForEvent(harness, sessionId, ['desync'], 0);
    const desyncEvent = desyncOf(first(desyncWait.events));
    expect(desyncEvent.cause).toBe('protocol_desync');

    // A terminal failure closes the session stream; the SIGKILL exit is
    // observed by the transport afterwards, so the exit wait ends `closed`
    // rather than retaining a process_exit event on this closed stream.
    const exitWait = harness.payloadOf<WaitPayload>(
      await harness.callTool('gentle_wait_for_event', {
        sessionId,
        eventTypes: ['process_exit'],
        afterSequence: desyncEvent.seq,
        timeoutMs: 2_000,
      }),
    );
    expect(exitWait.outcome).toBe('closed');

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(status.session.state).toBe('failed');
    expect(status.session.pendingRequests).toBe(0);
    const pid = await sessionPid(harness, sessionId);

    const page = harness.payloadOf<EventsPagePayload>(
      await harness.callTool('gentle_get_events', { sessionId }),
    );
    expect(
      page.events.some((event) => event.kind === 'desync' && event.cause === 'protocol_desync'),
    ).toBe(true);
    expect(page.status.pendingDialogs).toEqual([]);

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.exit).not.toBeNull();
    await expectPidGone(pid);
    await finishCleanup(harness, [pid]);
  });

  it('records a child crash with exit code 7 and keeps status answering after the crash', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('crash');

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:crash C',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');

    const exitWait = await waitForEvent(harness, sessionId, ['process_exit'], 0);
    const exitEvent = processExitOf(first(exitWait.events));
    expect(exitEvent.exit.code).toBe(7);
    expect(exitEvent.state).toBe('failed');

    // The runtime closes the stream after the terminal observation; waiting for
    // `closed` synchronizes the after-crash status read without a sleep.
    const closedWait = harness.payloadOf<WaitPayload>(
      await harness.callTool('gentle_wait_for_event', {
        sessionId,
        eventTypes: ['dialog_requested'],
        timeoutMs: 2_000,
      }),
    );
    expect(closedWait.outcome).toBe('closed');

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(status.session.state).toBe('failed');
    expect(status.session.exit?.code).toBe(7);
    expect(status.desktop.state).toBe('closed');
    expect(status.events.task.state).not.toBe('completed');
    const pid = await sessionPid(harness, sessionId);

    const page = harness.payloadOf<EventsPagePayload>(
      await harness.callTool('gentle_get_events', { sessionId }),
    );
    const taskStates = page.events.flatMap((event) => (event.kind === 'task' ? [event.state] : []));
    expect(taskStates).not.toContain('completed');

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.exit?.code).toBe(7);
    await expectPidGone(pid);
    await finishCleanup(harness, [pid]);
  });

  it('returns a bounded unknown command result when the prompt response never arrives', async () => {
    const harness = await openHarness({ commandTimeoutMs: 150 });
    const sessionId = await harness.createSession('command-timeout');
    const pid = await sessionPid(harness, sessionId);

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:hang H',
      }),
    );
    expect(started.accepted).toBe(false);
    expect(started.state).toBe('unknown');
    expect(started.command.state).toBe('unknown');

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(status.events.task.state).not.toBe('completed');
    expect(status.events.task.state).not.toBe('accepted');
    expect(status.events.task.terminal).toBe(false);

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.exit).not.toBeNull();
    await expectPidGone(pid);
    await finishCleanup(harness, [pid]);
  });

  it('returns session facts when a Desktop snapshot request times out', async () => {
    const harness = await openHarness({ desktopRequestTimeoutMs: 150 });
    const sessionId = await harness.createSession('desktop-timeout');

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:desktop-hang D',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', {
        sessionId,
        sections: ['project'],
      }),
    );
    expect(status.session.id).toBe(sessionId);
    expect(status.events.sessionId).toBe(sessionId);
    expect(status.desktop.state).toBe('ready');
    expect(status.desktop.capabilities?.methods).toContain('get_snapshot');
    expect(status.desktop.snapshotError?.code).toBe('request_timeout');
    expect(status.desktop.snapshot).toBeUndefined();
    expect(status.events.task.state).not.toBe('completed');

    const pid = status.session.pid;
    if (pid === null) {
      throw new Error('expected the session to report a pid');
    }
    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.state).toBe('stopped');
    await expectPidGone(pid);
    await finishCleanup(harness, [pid]);
  });

  it('returns outcome timeout when a bounded wait sees no events', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('wait-timeout');
    const pid = await sessionPid(harness, sessionId);

    const waited = harness.payloadOf<WaitPayload>(
      await harness.callTool('gentle_wait_for_event', {
        sessionId,
        eventTypes: ['dialog_requested'],
        timeoutMs: 50,
      }),
    );
    expect(waited.outcome).toBe('timeout');
    expect(waited.events).toEqual([]);
    expect(waited.status.sessionId).toBe(sessionId);

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.state).toBe('stopped');
    await expectPidGone(pid);
    await finishCleanup(harness, [pid]);
  });

  it('keeps abort acceptance non-terminal, cancels a dialog, and closes an active wait', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('cancel');

    const preflight = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(preflight.desktop.state).toBe('ready');
    const pid = await sessionPid(harness, sessionId);

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:lifecycle CANCEL',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');

    const dialogWait = await waitForEvent(harness, sessionId, ['dialog_requested'], 0);
    const dialogEvent = dialogRequestedOf(first(dialogWait.events));
    expect(dialogEvent.dialogId).toBe('dialog-CANCEL');

    const aborted = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_abort_task', { sessionId }),
    );
    expect(aborted.accepted).toBe(true);
    expect(aborted.state).toBe('accepted');

    const afterAbort = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(afterAbort.events.task.state).not.toBe('aborted');
    expect(afterAbort.events.task.state).not.toBe('completed');
    expect(afterAbort.events.task.terminal).toBe(false);

    const pending = harness.payloadOf<PendingDialogsPayload>(
      await harness.callTool('gentle_get_pending_dialogs', { sessionId }),
    );
    expect(pending.pendingCount).toBe(1);
    const pendingDialog = first(pending.dialogs);
    expect(pendingDialog.id).toBe('dialog-CANCEL');

    const cancelled = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId,
        dialogId: 'dialog-CANCEL',
        incarnation: pendingDialog.incarnation,
        answer: { kind: 'cancel' },
      }),
    );
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.outcome).toBe('sent');
    expect(cancelled.frame).toMatchObject({
      type: 'extension_ui_response',
      id: 'dialog-CANCEL',
      cancelled: true,
    });

    const answerWait = await waitForEvent(harness, sessionId, ['child_record'], dialogEvent.seq);
    const answerEvent = first(answerWait.events);
    expect(childRecordOf(answerEvent)).toMatchObject({
      type: 'dialog_answer',
      answer: {
        type: 'extension_ui_response',
        id: 'dialog-CANCEL',
        cancelled: true,
      },
    });
    const agentCancelledWait = await waitForEvent(
      harness,
      sessionId,
      ['child_record'],
      answerEvent.seq,
    );
    expect(childRecordOf(first(agentCancelledWait.events))).toEqual({
      type: 'agent_cancelled',
      tag: 'CANCEL',
    });

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.state).toBe('stopped');
    await expectPidGone(pid);

    const closeWaitSession = await harness.createSession('close-wait');
    const closeWaitPid = await sessionPid(harness, closeWaitSession);
    const [waitResult, closeResult] = await Promise.all([
      harness.callTool('gentle_wait_for_event', {
        sessionId: closeWaitSession,
        eventTypes: ['dialog_requested'],
        timeoutMs: 2_000,
      }),
      harness.callTool('gentle_close_session', { sessionId: closeWaitSession }),
    ]);
    const closeWait = harness.payloadOf<WaitPayload>(waitResult);
    expect(closeWait.outcome).toBe('closed');
    const closeWaitClosed = harness.payloadOf<SessionPayload>(closeResult);
    expect(closeWaitClosed.session.state).toBe('stopped');
    expect(closeWaitClosed.session.exit).not.toBeNull();
    await expectPidGone(closeWaitPid);
    await finishCleanup(harness, [pid, closeWaitPid]);
  });

  it('reports event overflow and keeps the protected pending dialog answerable', async () => {
    const harness = await openHarness({ eventCapacity: 8 });
    const sessionId = await harness.createSession('overflow');
    const pid = await sessionPid(harness, sessionId);

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:overflow O',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');

    const dialogWait = await waitForOverflowDialog(harness, sessionId);
    const dialogEvent = dialogRequestedOf(first(dialogWait.events));
    expect(dialogEvent.dialogId).toBe('dialog-overflow-O');

    const page = harness.payloadOf<EventsPagePayload>(
      await harness.callTool('gentle_get_events', { sessionId }),
    );
    expect(page.truncated).toBe(true);
    expect(page.lost.length).toBeGreaterThan(0);
    expect(page.lost.every((range) => range.count > 0 && range.from <= range.to)).toBe(true);
    expect(page.lost.reduce((total, range) => total + range.count, 0)).toBe(page.status.dropped);
    expect(page.status.dropped).toBeGreaterThan(0);
    expect(page.status.lossesComplete).toBe(true);
    expect(
      page.status.pendingDialogs.some((dialog) => dialog.dialogId === 'dialog-overflow-O'),
    ).toBe(true);

    const pending = harness.payloadOf<PendingDialogsPayload>(
      await harness.callTool('gentle_get_pending_dialogs', { sessionId }),
    );
    expect(pending.pendingCount).toBe(1);
    const pendingDialog = first(pending.dialogs);
    expect(pendingDialog.id).toBe('dialog-overflow-O');
    expect(pendingDialog.state).toBe('pending');

    const cancelled = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_cancel_dialog', {
        sessionId,
        dialogId: 'dialog-overflow-O',
        incarnation: pendingDialog.incarnation,
      }),
    );
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.outcome).toBe('sent');
    expect(cancelled.frame).toMatchObject({
      type: 'extension_ui_response',
      id: 'dialog-overflow-O',
      cancelled: true,
    });

    const answerWait = await waitForEvent(harness, sessionId, ['child_record'], dialogEvent.seq);
    expect(childRecordOf(first(answerWait.events))).toMatchObject({
      type: 'dialog_answer',
      answer: {
        type: 'extension_ui_response',
        id: 'dialog-overflow-O',
        cancelled: true,
      },
    });

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.state).toBe('stopped');
    await expectPidGone(pid);
    await finishCleanup(harness, [pid]);
  });

  it('recovers a Desktop sequence gap with a snapshot resync and retains the observations', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('gap');
    const pid = await sessionPid(harness, sessionId);

    const started = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId,
        prompt: 'e2e:gap G',
      }),
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');

    const listed = harness.payloadOf<JobListPayload>(
      await harness.callTool('gentle_list_jobs', { sessionId }),
    );
    expect(listed.sessionId).toBe(sessionId);
    expect(listed.method).toBe('list_jobs');
    expect(listed.truncated).toBe(false);
    expect(listed.data).toEqual({ jobs: [{ id: 'job-1', status: 'running' }] });

    const gapWait = await waitForEvent(harness, sessionId, ['desktop_sequence_gap'], 0);
    const gapEvent = sequenceGapOf(first(gapWait.events));
    // The injected events are seq 1 then seq 4; the tracker reports the next
    // expected sequence after 1 and the received sequence 4.
    expect(gapEvent.expected).toBe(2);
    expect(gapEvent.received).toBe(4);

    const resyncWait = await waitForEvent(harness, sessionId, ['desktop_resync'], gapEvent.seq);
    const resyncEvent = resyncOf(first(resyncWait.events));
    expect(resyncEvent.outcome).toBe('applied');
    expect(resyncEvent.requested).toBe(true);
    expect(resyncEvent.snapshotSeq).toBe(4);
    expect(resyncEvent.error).toBeNull();

    const page = harness.payloadOf<EventsPagePayload>(
      await harness.callTool('gentle_get_events', { sessionId }),
    );
    const desktopEvents = page.events
      .filter((event) => event.kind === 'desktop_event')
      .map(desktopEventOf);
    expect(desktopEvents).toHaveLength(2);
    expect(
      desktopEvents.every(
        (event) =>
          event.event === 'session_snapshot' &&
          event.known === true &&
          (event.data as { readonly source?: unknown }).source === 'list_jobs',
      ),
    ).toBe(true);
    expect(page.events.some((event) => event.kind === 'desktop_sequence_gap')).toBe(true);
    expect(page.events.some((event) => event.kind === 'desktop_resync')).toBe(true);

    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId }),
    );
    expect(closed.session.state).toBe('stopped');
    await expectPidGone(pid);
    await finishCleanup(harness, [pid]);
  });

  it('cleans up stopped and crashed children and removes the scratch root', async () => {
    const harness = await openHarness();
    const stoppedSession = await harness.createSession('cleanup-stopped');
    const crashedSession = await harness.createSession('cleanup-crashed');

    const stoppedStart = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId: stoppedSession,
        prompt: 'e2e:accepted S',
      }),
    );
    expect(stoppedStart.accepted).toBe(true);
    const stoppedPid = await sessionPid(harness, stoppedSession);
    const closed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId: stoppedSession }),
    );
    expect(closed.session.state).toBe('stopped');
    expect(closed.session.exit).not.toBeNull();
    await expectPidGone(stoppedPid);

    const crashStart = harness.payloadOf<CommandToolPayload>(
      await harness.callTool('gentle_start_task', {
        sessionId: crashedSession,
        prompt: 'e2e:crash C',
      }),
    );
    expect(crashStart.accepted).toBe(true);
    const exitWait = await waitForEvent(harness, crashedSession, ['process_exit'], 0);
    expect(processExitOf(first(exitWait.events)).exit.code).toBe(7);
    const crashedPid = await sessionPid(harness, crashedSession);
    await expectPidGone(crashedPid);
    const crashClosed = harness.payloadOf<SessionPayload>(
      await harness.callTool('gentle_close_session', { sessionId: crashedSession }),
    );
    expect(crashClosed.session.exit?.code).toBe(7);

    await finishCleanup(harness, [stoppedPid, crashedPid]);
  });
});
