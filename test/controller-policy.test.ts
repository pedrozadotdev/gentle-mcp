/**
 * External-controller policy examples through the passive MCP dialog tools.
 *
 * The external controller owns classification and escalation; `gentle-mcp` only
 * transports pending questions and the exact answer the controller supplies.
 * These tests exercise the documented policy examples end to end over the fake
 * host without adding any policy engine, LLM, or human channel.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { DialogView, SessionEvent, SessionEventStatus } from '../src/events/index.js';
import type { ToolErrorBody } from '../src/mcp/errors.js';
import { afterEach, describe, expect, it } from 'vitest';

import { openE2eHarness, type E2eHarness } from './e2e-harness.js';

interface CommandToolPayload {
  readonly sessionId: string;
  readonly accepted: boolean;
  readonly state: string;
}

interface SessionPayload {
  readonly session: {
    readonly id: string;
    readonly state: string;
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

interface StatusPayload {
  readonly events: SessionEventStatus;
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

function toolError(result: CallToolResult): ToolErrorBody {
  expect(result.isError).toBe(true);
  const structured = result.structuredContent as { readonly error?: ToolErrorBody } | undefined;
  if (structured?.error === undefined) {
    throw new Error('expected a tool error envelope');
  }
  return structured.error;
}

function childRecordOf(event: SessionEvent): Record<string, unknown> {
  if (event.kind !== 'child_record') {
    throw new Error(`expected a child_record event, received ${event.kind}`);
  }
  return event.record;
}

function dialogRequestedSeq(event: SessionEvent): number {
  if (event.kind !== 'dialog_requested') {
    throw new Error(`expected a dialog_requested event, received ${event.kind}`);
  }
  return event.seq;
}

function dialogAnswerRecords(events: readonly SessionEvent[]): readonly Record<string, unknown>[] {
  return events
    .filter((event) => event.kind === 'child_record')
    .map((event) => childRecordOf(event))
    .filter((record) => record['type'] === 'dialog_answer');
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

async function pendingDialogs(
  harness: E2eHarness,
  sessionId: string,
): Promise<PendingDialogsPayload> {
  return harness.payloadOf<PendingDialogsPayload>(
    await harness.callTool('gentle_get_pending_dialogs', { sessionId }),
  );
}

async function readDialog(
  harness: E2eHarness,
  sessionId: string,
  dialogId: string,
): Promise<DialogView> {
  const payload = harness.payloadOf<DialogPayload>(
    await harness.callTool('gentle_get_dialog', { sessionId, dialogId }),
  );
  return payload.dialog;
}

async function eventsOf(harness: E2eHarness, sessionId: string): Promise<EventsPagePayload> {
  return harness.payloadOf<EventsPagePayload>(
    await harness.callTool('gentle_get_events', { sessionId }),
  );
}

async function startTask(harness: E2eHarness, sessionId: string, prompt: string): Promise<void> {
  const started = harness.payloadOf<CommandToolPayload>(
    await harness.callTool('gentle_start_task', { sessionId, prompt }),
  );
  expect(started.accepted).toBe(true);
  expect(started.state).toBe('accepted');
}

async function closeSession(harness: E2eHarness, sessionId: string): Promise<void> {
  const closed = harness.payloadOf<SessionPayload>(
    await harness.callTool('gentle_close_session', { sessionId }),
  );
  expect(closed.session.state).toBe('stopped');
}

describe('external controller policy examples over passive MCP dialogs', () => {
  it('answers a routine technical choice with the exact advertised label', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('routine');
    await startTask(harness, sessionId, 'e2e:lifecycle ROUTINE');

    const dialogWait = await waitForEvent(harness, sessionId, ['dialog_requested'], 0);
    const dialogSeq = dialogRequestedSeq(first(dialogWait.events));

    const pending = await pendingDialogs(harness, sessionId);
    expect(pending.pendingCount).toBe(1);
    const pendingDialog = first(pending.dialogs);
    expect(pendingDialog).toMatchObject({
      id: 'dialog-ROUTINE',
      method: 'select',
      options: ['Continue', 'Stop'],
      state: 'pending',
    });

    const dialog = await readDialog(harness, sessionId, 'dialog-ROUTINE');
    expect(dialog.incarnation).toBe(pendingDialog.incarnation);
    expect(
      (await eventsOf(harness, sessionId)).events.some((event) => {
        return event.kind === 'child_record' && event.record['type'] === 'dialog_answer';
      }),
    ).toBe(false);

    const answered = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId,
        dialogId: 'dialog-ROUTINE',
        incarnation: dialog.incarnation,
        answer: { kind: 'value', value: 'Continue' },
      }),
    );
    expect(answered.outcome).toBe('sent');
    expect(answered.state).toBe('answered');
    expect(answered.frame).toEqual({
      type: 'extension_ui_response',
      id: 'dialog-ROUTINE',
      value: 'Continue',
    });

    const answerWait = await waitForEvent(harness, sessionId, ['child_record'], dialogSeq);
    const answerEvent = first(answerWait.events);
    expect(childRecordOf(answerEvent)).toMatchObject({
      type: 'dialog_answer',
      answer: {
        type: 'extension_ui_response',
        id: 'dialog-ROUTINE',
        value: 'Continue',
      },
    });

    const endWait = await waitForEvent(harness, sessionId, ['child_record'], answerEvent.seq);
    expect(childRecordOf(first(endWait.events))).toMatchObject({
      type: 'agent_end',
      tag: 'ROUTINE',
    });

    const status = harness.payloadOf<StatusPayload>(
      await harness.callTool('gentle_get_status', { sessionId }),
    );
    expect(status.events.task.state).not.toBe('completed');
    expect(status.events.task.terminal).toBe(false);

    await closeSession(harness, sessionId);
    await harness.cleanup();
  });

  it('leaves a human-only approval pending until the controller supplies authorized consent', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('deploy');
    await startTask(harness, sessionId, 'e2e:confirm DEPLOY');

    const dialogWait = await waitForEvent(harness, sessionId, ['dialog_requested'], 0);
    const dialogSeq = dialogRequestedSeq(first(dialogWait.events));
    const pending = await pendingDialogs(harness, sessionId);
    const pendingDialog = first(pending.dialogs);
    expect(pendingDialog).toMatchObject({
      id: 'dialog-DEPLOY',
      method: 'confirm',
      state: 'pending',
    });

    const before = await eventsOf(harness, sessionId);
    expect(dialogAnswerRecords(before.events)).toEqual([]);
    expect((await pendingDialogs(harness, sessionId)).pendingCount).toBe(1);

    const dialog = await readDialog(harness, sessionId, 'dialog-DEPLOY');
    const answered = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId,
        dialogId: 'dialog-DEPLOY',
        incarnation: dialog.incarnation,
        answer: { kind: 'confirm', confirmed: true },
      }),
    );
    expect(answered.outcome).toBe('sent');
    expect(answered.state).toBe('answered');
    expect(answered.frame).toEqual({
      type: 'extension_ui_response',
      id: 'dialog-DEPLOY',
      confirmed: true,
    });

    const answerWait = await waitForEvent(harness, sessionId, ['child_record'], dialogSeq);
    const answerEvent = first(answerWait.events);
    expect(childRecordOf(answerEvent)).toMatchObject({
      type: 'dialog_answer',
      answer: {
        type: 'extension_ui_response',
        id: 'dialog-DEPLOY',
        confirmed: true,
      },
    });
    const endWait = await waitForEvent(harness, sessionId, ['child_record'], answerEvent.seq);
    expect(childRecordOf(first(endWait.events))).toMatchObject({
      type: 'agent_end',
      tag: 'DEPLOY',
    });
    expect((await pendingDialogs(harness, sessionId)).pendingCount).toBe(0);

    await closeSession(harness, sessionId);
    await harness.cleanup();
  });

  it('leaves a secret input dialog pending and never fabricates an answer on close', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('secret');
    await startTask(harness, sessionId, 'e2e:input SECRET');

    const dialogWait = await waitForEvent(harness, sessionId, ['dialog_requested'], 0);
    dialogRequestedSeq(first(dialogWait.events));
    const pending = await pendingDialogs(harness, sessionId);
    expect(pending.pendingCount).toBe(1);
    expect(first(pending.dialogs)).toMatchObject({
      id: 'dialog-SECRET',
      method: 'input',
      state: 'pending',
    });
    expect(dialogAnswerRecords((await eventsOf(harness, sessionId)).events)).toEqual([]);

    await closeSession(harness, sessionId);
    const afterClose = await eventsOf(harness, sessionId);
    expect(dialogAnswerRecords(afterClose.events)).toEqual([]);
    await harness.cleanup();
  });

  it('refuses an unadvertised option label and a stale incarnation without writing a frame', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('label');
    await startTask(harness, sessionId, 'e2e:lifecycle LABEL');

    const dialogWait = await waitForEvent(harness, sessionId, ['dialog_requested'], 0);
    const dialogSeq = dialogRequestedSeq(first(dialogWait.events));
    const dialog = await readDialog(harness, sessionId, 'dialog-LABEL');

    const badLabel = await harness.callTool('gentle_answer_dialog', {
      sessionId,
      dialogId: 'dialog-LABEL',
      incarnation: dialog.incarnation,
      answer: { kind: 'value', value: 'Bypass' },
    });
    expect(toolError(badLabel).code).toBe('invalid_dialog_answer');
    expect(dialogAnswerRecords((await eventsOf(harness, sessionId)).events)).toEqual([]);
    expect((await pendingDialogs(harness, sessionId)).pendingCount).toBe(1);

    const staleIncarnation = await harness.callTool('gentle_answer_dialog', {
      sessionId,
      dialogId: 'dialog-LABEL',
      incarnation: dialog.incarnation + 999,
      answer: { kind: 'value', value: 'Stop' },
    });
    expect(toolError(staleIncarnation).code).toBe('dialog_incarnation_mismatch');
    expect(dialogAnswerRecords((await eventsOf(harness, sessionId)).events)).toEqual([]);
    expect((await readDialog(harness, sessionId, 'dialog-LABEL')).state).toBe('pending');

    const answered = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId,
        dialogId: 'dialog-LABEL',
        incarnation: dialog.incarnation,
        answer: { kind: 'value', value: 'Stop' },
      }),
    );
    expect(answered.outcome).toBe('sent');
    expect(answered.frame).toEqual({
      type: 'extension_ui_response',
      id: 'dialog-LABEL',
      value: 'Stop',
    });
    const answerWait = await waitForEvent(harness, sessionId, ['child_record'], dialogSeq);
    expect(childRecordOf(first(answerWait.events))).toMatchObject({
      type: 'dialog_answer',
      answer: {
        type: 'extension_ui_response',
        id: 'dialog-LABEL',
        value: 'Stop',
      },
    });

    await closeSession(harness, sessionId);
    await harness.cleanup();
  });

  it('treats cancellation as dismissal rather than approval and refuses a replay', async () => {
    const harness = await openHarness();
    const sessionId = await harness.createSession('dismiss');
    await startTask(harness, sessionId, 'e2e:lifecycle DISMISS');

    const dialogWait = await waitForEvent(harness, sessionId, ['dialog_requested'], 0);
    const dialogSeq = dialogRequestedSeq(first(dialogWait.events));
    const dialog = await readDialog(harness, sessionId, 'dialog-DISMISS');

    const cancelled = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_cancel_dialog', {
        sessionId,
        dialogId: 'dialog-DISMISS',
        incarnation: dialog.incarnation,
      }),
    );
    expect(cancelled.outcome).toBe('sent');
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.frame).toEqual({
      type: 'extension_ui_response',
      id: 'dialog-DISMISS',
      cancelled: true,
    });
    expect(cancelled.dialog.answerOutcome).toBe('sent');

    const answerWait = await waitForEvent(harness, sessionId, ['child_record'], dialogSeq);
    const answerEvent = first(answerWait.events);
    expect(childRecordOf(answerEvent)).toMatchObject({
      type: 'dialog_answer',
      answer: {
        type: 'extension_ui_response',
        id: 'dialog-DISMISS',
        cancelled: true,
      },
    });
    const cancelledWait = await waitForEvent(harness, sessionId, ['child_record'], answerEvent.seq);
    expect(childRecordOf(first(cancelledWait.events))).toEqual({
      type: 'agent_cancelled',
      tag: 'DISMISS',
    });

    const replay = await harness.callTool('gentle_answer_dialog', {
      sessionId,
      dialogId: 'dialog-DISMISS',
      incarnation: dialog.incarnation,
      answer: { kind: 'value', value: 'Continue' },
    });
    expect(toolError(replay).code).toBe('dialog_already_answered');
    const records = dialogAnswerRecords((await eventsOf(harness, sessionId)).events);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      type: 'dialog_answer',
      answer: { cancelled: true },
    });

    await closeSession(harness, sessionId);
    await harness.cleanup();
  });

  it('keeps dialogs scoped to their own session across concurrent sessions', async () => {
    const harness = await openHarness();
    const sessionA = await harness.createSession('policy-a');
    const sessionB = await harness.createSession('policy-b');
    await startTask(harness, sessionA, 'e2e:lifecycle A');
    await startTask(harness, sessionB, 'e2e:lifecycle B');

    const dialogA = await waitForEvent(harness, sessionA, ['dialog_requested'], 0);
    const dialogB = await waitForEvent(harness, sessionB, ['dialog_requested'], 0);
    const seqA = dialogRequestedSeq(first(dialogA.events));
    const seqB = dialogRequestedSeq(first(dialogB.events));
    const pendingA = first((await pendingDialogs(harness, sessionA)).dialogs);
    const pendingB = first((await pendingDialogs(harness, sessionB)).dialogs);
    expect(pendingA.id).toBe('dialog-A');
    expect(pendingB.id).toBe('dialog-B');

    const foreign = await harness.callTool('gentle_answer_dialog', {
      sessionId: sessionB,
      dialogId: 'dialog-A',
      incarnation: pendingA.incarnation,
      answer: { kind: 'value', value: 'Continue' },
    });
    expect(toolError(foreign).code).toBe('dialog_not_found');
    expect((await pendingDialogs(harness, sessionB)).pendingCount).toBe(1);
    expect(dialogAnswerRecords((await eventsOf(harness, sessionB)).events)).toEqual([]);

    const answerA = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId: sessionA,
        dialogId: 'dialog-A',
        incarnation: pendingA.incarnation,
        answer: { kind: 'value', value: 'Continue' },
      }),
    );
    expect(answerA.outcome).toBe('sent');
    const answerB = harness.payloadOf<DialogAnswerPayload>(
      await harness.callTool('gentle_answer_dialog', {
        sessionId: sessionB,
        dialogId: 'dialog-B',
        incarnation: pendingB.incarnation,
        answer: { kind: 'value', value: 'Stop' },
      }),
    );
    expect(answerB.outcome).toBe('sent');

    const endA = await waitForEvent(harness, sessionA, ['child_record'], seqA);
    expect(childRecordOf(first(endA.events))).toMatchObject({
      type: 'dialog_answer',
      answer: { value: 'Continue' },
    });
    const endB = await waitForEvent(harness, sessionB, ['child_record'], seqB);
    expect(childRecordOf(first(endB.events))).toMatchObject({
      type: 'dialog_answer',
      answer: { value: 'Stop' },
    });

    const recordsA = dialogAnswerRecords((await eventsOf(harness, sessionA)).events);
    const recordsB = dialogAnswerRecords((await eventsOf(harness, sessionB)).events);
    expect(recordsA).toHaveLength(1);
    expect(recordsB).toHaveLength(1);
    expect(JSON.stringify(recordsA)).toContain('dialog-A');
    expect(JSON.stringify(recordsA)).not.toContain('dialog-B');
    expect(JSON.stringify(recordsB)).toContain('dialog-B');
    expect(JSON.stringify(recordsB)).not.toContain('dialog-A');

    await closeSession(harness, sessionA);
    await closeSession(harness, sessionB);
    await harness.cleanup();
  });
});
