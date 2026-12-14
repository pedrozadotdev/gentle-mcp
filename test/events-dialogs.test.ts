import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import type { DialogAnswer } from '../src/events/dialog-frame.js';
import { SessionDialogs, type DialogTransport } from '../src/events/dialogs.js';
import type { DialogAnswerOptions } from '../src/events/dialog-registry.js';
import { DialogError } from '../src/events/errors.js';
import type { DialogEvent } from '../src/events/dialog-queue.js';
import { ProcessTransport } from '../src/transport/index.js';
import type { TransportEvent } from '../src/transport/index.js';
import { TransportError } from '../src/transport/errors.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-rpc-child.mjs', import.meta.url));

interface Harness {
  readonly transport: ProcessTransport;
  readonly dialogs: SessionDialogs;
  readonly events: TransportEvent[];
}

const created: Harness[] = [];
let requestSeq = 0;

function nextRequestId(prefix: string): string {
  requestSeq += 1;
  return `${prefix}-${requestSeq}`;
}

async function open(
  options: {
    readonly sessionId?: string;
    readonly dialogTimeoutMs?: number;
    readonly maxPendingDialogs?: number;
    readonly maxDialogEvents?: number;
  } = {},
): Promise<Harness> {
  const transport = new ProcessTransport({
    executable: FIXTURE,
    workspaceRoot: process.cwd(),
    startupTimeoutMs: 2_000,
    shutdownGraceMs: 500,
    killGraceMs: 500,
    requestTimeoutMs: 2_000,
  });
  await transport.start();

  const events: TransportEvent[] = [];
  transport.subscribe((event) => events.push(event));

  const dialogs = new SessionDialogs({
    sessionId: options.sessionId ?? 'sess-dialogs',
    transport,
    ...(options.dialogTimeoutMs === undefined ? {} : { dialogTimeoutMs: options.dialogTimeoutMs }),
    ...(options.maxPendingDialogs === undefined
      ? {}
      : { maxPendingDialogs: options.maxPendingDialogs }),
    ...(options.maxDialogEvents === undefined ? {} : { maxDialogEvents: options.maxDialogEvents }),
  });

  const harness: Harness = { transport, dialogs, events };
  created.push(harness);
  return harness;
}

afterEach(async () => {
  const openHarness = created.splice(0);
  for (const harness of openHarness) {
    harness.dialogs.dispose();
    await harness.transport.shutdown();
  }
});

/** Sends one dialog command to the child. */
async function sendDialog(harness: Harness, command: Record<string, unknown>): Promise<void> {
  await harness.transport.send({ type: 'dialog', ...command });
}

/** Sends several dialogs in one stdout write, as a question batch does. */
async function sendBatch(
  harness: Harness,
  requests: readonly Record<string, unknown>[],
): Promise<void> {
  await harness.transport.send({ type: 'dialogs', requests });
}

/** Asks the child what it actually received on stdin. */
async function childAnswers(harness: Harness): Promise<readonly Record<string, unknown>[]> {
  const record = await harness.transport.request({
    id: nextRequestId('ui-answers'),
    type: 'ui_answers',
  });
  const data = record['data'] as { answers?: readonly Record<string, unknown>[] } | null;
  return [...(data?.answers ?? [])];
}

/** The dialog events the controller buffered, in sequence order. */
function eventsOf(harness: Harness): readonly DialogEvent[] {
  return harness.dialogs.eventsSince(0).events;
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<DialogError> {
  const error = await promise.then(
    () => {
      throw new Error('the call resolved but a rejection was expected');
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(DialogError);
  expect((error as DialogError).code).toBe(code);
  return error as DialogError;
}

/** Reads the incarnation a caller must name to answer `id` right now. */
function incarnationOf(
  dialogs: { get(id: string): { readonly incarnation: number } | null },
  id: string,
): number {
  const view = dialogs.get(id);
  if (view === null) throw new Error(`expected dialog ${JSON.stringify(id)} to be tracked`);
  return view.incarnation;
}

describe('dialog answers over the child stdin', () => {
  it('answers a select dialog once with the exact frame Pi documents', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'q1',
      method: 'select',
      title: 'Which branch?',
      options: ['main', 'feature/x'],
      timeout: 60_000,
      extra: {
        multiSelect: true,
        toolName: 'ask_user_question',
        toolCallId: 'call-7',
        initialValue: 'main',
      },
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);

    const pending = harness.dialogs.listPending()[0];
    expect(pending).toMatchObject({
      id: 'q1',
      sessionId: 'sess-dialogs',
      method: 'select',
      title: 'Which branch?',
      options: ['main', 'feature/x'],
      message: null,
      placeholder: null,
      prefill: null,
      advertisedTimeoutMs: 60_000,
      multiSelect: true,
      state: 'pending',
      answer: null,
      context: { toolName: 'ask_user_question', toolCallId: 'call-7', questionIndex: null },
      metadata: { initialValue: 'main' },
    });
    if (pending === undefined) throw new Error('expected a pending dialog');
    expect(new Date(pending.deadlineAt).getTime()).toBeGreaterThan(
      new Date(pending.receivedAt).getTime(),
    );

    const result = await harness.dialogs.respond(
      'q1',
      { kind: 'value', value: 'feature/x' },
      { incarnation: incarnationOf(harness.dialogs, 'q1') },
    );

    expect(result.state).toBe('answered');
    expect(result.frame).toEqual({
      type: 'extension_ui_response',
      id: 'q1',
      value: 'feature/x',
    });
    expect(harness.dialogs.pendingCount).toBe(0);
    expect(harness.dialogs.get('q1')).toMatchObject({
      state: 'answered',
      answer: { kind: 'value', value: 'feature/x' },
      answerOutcome: 'sent',
    });
    expect(await childAnswers(harness)).toEqual([
      { type: 'extension_ui_response', id: 'q1', value: 'feature/x' },
    ]);
    expect(eventsOf(harness).map((event) => [event.kind, event.dialogId])).toEqual([
      ['admitted', 'q1'],
      ['answered', 'q1'],
    ]);
  });

  it('answers an input dialog with free text and preserves the initial value', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'name',
      method: 'input',
      title: 'New branch name',
      placeholder: 'feature/x',
      extra: { initialValue: 'main' },
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);

    expect(harness.dialogs.get('name')).toMatchObject({
      method: 'input',
      placeholder: 'feature/x',
      message: null,
      options: null,
      metadata: { initialValue: 'main' },
    });

    await harness.dialogs.respond(
      'name',
      { kind: 'value', value: 'feat/headless-dialogs' },
      { incarnation: incarnationOf(harness.dialogs, 'name') },
    );

    expect(await childAnswers(harness)).toEqual([
      { type: 'extension_ui_response', id: 'name', value: 'feat/headless-dialogs' },
    ]);
  });

  it('writes confirmed and cancelled exactly as Pi documents them', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'c1',
      method: 'confirm',
      title: 'Proceed?',
      message: 'This rewrites history.',
    });
    await sendDialog(harness, {
      dialogId: 'c2',
      method: 'confirm',
      title: 'Delete the branch?',
      message: 'It cannot be recovered.',
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(2);

    const first = await harness.dialogs.respond(
      'c1',
      { kind: 'confirm', confirmed: false },
      { incarnation: incarnationOf(harness.dialogs, 'c1') },
    );
    const second = await harness.dialogs.respond(
      'c2',
      { kind: 'cancel' },
      { incarnation: incarnationOf(harness.dialogs, 'c2') },
    );

    // The exact key sets matter: Pi's union has no extra field to carry.
    expect(Object.keys(first.frame).sort()).toEqual(['confirmed', 'id', 'type']);
    expect(Object.keys(second.frame).sort()).toEqual(['cancelled', 'id', 'type']);
    expect(await childAnswers(harness)).toEqual([
      { type: 'extension_ui_response', id: 'c1', confirmed: false },
      { type: 'extension_ui_response', id: 'c2', cancelled: true },
    ]);
    expect(harness.dialogs.get('c1')?.state).toBe('answered');
    expect(harness.dialogs.get('c2')?.state).toBe('cancelled');
  });

  it('answers every dialog of one batch independently, out of order', async () => {
    const harness = await open();
    await sendBatch(harness, [
      {
        type: 'extension_ui_request',
        id: 'b1',
        method: 'select',
        title: 'First',
        options: ['a', 'b'],
      },
      {
        type: 'extension_ui_request',
        id: 'b2',
        method: 'select',
        title: 'Second',
        options: ['c', 'd'],
      },
      { type: 'extension_ui_request', id: 'b3', method: 'input', title: 'Third' },
    ]);
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(3);
    expect(harness.dialogs.listPending().map((dialog) => dialog.id)).toEqual(['b1', 'b2', 'b3']);

    await harness.dialogs.respond(
      'b2',
      { kind: 'value', value: 'd' },
      { incarnation: incarnationOf(harness.dialogs, 'b2') },
    );
    await harness.dialogs.respond(
      'b1',
      { kind: 'value', value: 'a' },
      { incarnation: incarnationOf(harness.dialogs, 'b1') },
    );
    await harness.dialogs.respond(
      'b3',
      { kind: 'value', value: 'third answer' },
      { incarnation: incarnationOf(harness.dialogs, 'b3') },
    );

    // A multi-select flow is a sequence of independent select requests; each one
    // is answered with its own single value and its own id.
    expect(await childAnswers(harness)).toEqual([
      { type: 'extension_ui_response', id: 'b2', value: 'd' },
      { type: 'extension_ui_response', id: 'b1', value: 'a' },
      { type: 'extension_ui_response', id: 'b3', value: 'third answer' },
    ]);
    expect(harness.dialogs.pendingCount).toBe(0);
    expect(eventsOf(harness).map((event) => event.kind)).toEqual([
      'admitted',
      'admitted',
      'admitted',
      'answered',
      'answered',
      'answered',
    ]);
  });

  it('refuses a duplicate or late answer without writing a second frame', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'once',
      method: 'select',
      title: 'Pick',
      options: ['Allow', 'Deny'],
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);
    await harness.dialogs.respond(
      'once',
      { kind: 'value', value: 'Allow' },
      { incarnation: incarnationOf(harness.dialogs, 'once') },
    );

    const duplicate = await rejectsWith(
      harness.dialogs.respond(
        'once',
        { kind: 'value', value: 'Deny' },
        { incarnation: incarnationOf(harness.dialogs, 'once') },
      ),
      'dialog_already_answered',
    );
    expect(duplicate.dialogState).toBe('answered');
    expect(await childAnswers(harness)).toHaveLength(1);

    const cancelled = await open();
    await sendDialog(cancelled, {
      dialogId: 'gone',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Now?',
    });
    await expect.poll(() => cancelled.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);
    await cancelled.dialogs.respond(
      'gone',
      { kind: 'cancel' },
      { incarnation: incarnationOf(cancelled.dialogs, 'gone') },
    );

    const late = await rejectsWith(
      cancelled.dialogs.respond(
        'gone',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(cancelled.dialogs, 'gone') },
      ),
      'dialog_already_answered',
    );
    expect(late.dialogState).toBe('cancelled');
    expect(await childAnswers(cancelled)).toEqual([
      { type: 'extension_ui_response', id: 'gone', cancelled: true },
    ]);
  });

  it('refuses a mismatched answer without consuming the dialog', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'pick',
      method: 'select',
      title: 'Pick',
      options: ['Allow', 'Deny'],
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);

    const mismatch = await rejectsWith(
      harness.dialogs.respond(
        'pick',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(harness.dialogs, 'pick') },
      ),
      'invalid_dialog_answer',
    );
    expect(mismatch.dialogId).toBe('pick');
    const unknownLabel = await rejectsWith(
      harness.dialogs.respond(
        'pick',
        { kind: 'value', value: 'Maybe' },
        { incarnation: incarnationOf(harness.dialogs, 'pick') },
      ),
      'invalid_dialog_answer',
    );
    expect(unknownLabel.message).toContain('not one of the options');
    expect(harness.dialogs.pendingCount).toBe(1);
    expect(await childAnswers(harness)).toEqual([]);

    // The dialog was never consumed, so the correct answer still goes through.
    await harness.dialogs.respond(
      'pick',
      { kind: 'value', value: 'Deny' },
      { incarnation: incarnationOf(harness.dialogs, 'pick') },
    );
    expect(await childAnswers(harness)).toEqual([
      { type: 'extension_ui_response', id: 'pick', value: 'Deny' },
    ]);
  });
});

describe('dialog expiry and admission limits', () => {
  it('expires a dialog by deadline and never answers it', async () => {
    const harness = await open({ dialogTimeoutMs: 40 });
    await sendDialog(harness, {
      dialogId: 'slow',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Quickly.',
    });

    await expect
      .poll(() => eventsOf(harness).some((event) => event.kind === 'expired'), { timeout: 2_000 })
      .toBe(true);
    expect(harness.dialogs.listPending()).toEqual([]);
    expect(harness.dialogs.get('slow')?.state).toBe('expired');

    const expired = await rejectsWith(
      harness.dialogs.respond(
        'slow',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(harness.dialogs, 'slow') },
      ),
      'dialog_expired',
    );
    expect(expired.dialogState).toBe('expired');
    // Expiry is a state, never an answer: nothing reached the child.
    expect(await childAnswers(harness)).toEqual([]);
    expect(eventsOf(harness).map((event) => event.kind)).toEqual(['admitted', 'expired']);
  });

  it('honours a timeout the child advertises even when the server bound is longer', async () => {
    const harness = await open({ dialogTimeoutMs: 60_000 });
    await sendDialog(harness, {
      dialogId: 'short',
      method: 'input',
      title: 'Name',
      timeout: 30,
    });

    await expect
      .poll(() => harness.dialogs.get('short')?.state, { timeout: 2_000 })
      .toBe('expired');
    const view = harness.dialogs.get('short');
    if (view === null) throw new Error('expected the dialog to be retained');
    expect(view.advertisedTimeoutMs).toBe(30);
    expect(new Date(view.deadlineAt).getTime() - new Date(view.receivedAt).getTime()).toBe(30);
  });

  it('reports an untrackable request instead of hiding it', async () => {
    const harness = await open();
    await harness.transport.send({
      type: 'emit',
      record: {
        type: 'extension_ui_request',
        id: 'bad-options',
        method: 'select',
        title: 'Pick',
        options: [],
      },
    });
    await expect.poll(() => eventsOf(harness).length, { timeout: 2_000 }).toBe(1);

    const refused = eventsOf(harness)[0];
    expect(refused?.kind).toBe('refused');
    expect(refused?.refusal).toMatchObject({
      code: 'invalid_request',
      dialogId: 'bad-options',
      method: 'select',
    });
    // A queued refusal keeps the reason and the identifiers, never the child's
    // whole record: refusals are critical and retained (JD-A-003).
    expect(refused?.refusal?.raw).toBeNull();
    expect(harness.dialogs.pendingCount).toBe(0);
    expect(harness.dialogs.get('bad-options')).toBeNull();

    // A fire-and-forget request is not a question and is not a refusal either.
    await harness.transport.send({
      type: 'emit',
      record: {
        type: 'extension_ui_request',
        id: 'note',
        method: 'notify',
        message: 'heads up',
      },
    });
    await childAnswers(harness); // a FIFO barrier: the child processed the notify
    expect(eventsOf(harness)).toHaveLength(1);

    await harness.transport.send({
      type: 'emit',
      record: {
        type: 'extension_ui_request',
        id: 'unknown',
        method: 'teleport',
        title: 'Nowhere',
      },
    });
    await expect.poll(() => eventsOf(harness).length, { timeout: 2_000 }).toBe(2);
    expect(eventsOf(harness)[1]?.refusal?.code).toBe('unsupported_method');

    await sendDialog(harness, {
      dialogId: 'twice',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Once.',
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);
    await sendDialog(harness, {
      dialogId: 'twice',
      method: 'confirm',
      title: 'Proceed again?',
      message: 'Twice.',
    });
    await expect
      .poll(() => eventsOf(harness).filter((event) => event.kind === 'refused').length, {
        timeout: 2_000,
      })
      .toBe(3);
    expect(harness.dialogs.get('twice')?.title).toBe('Proceed?');
    expect(eventsOf(harness).at(-1)?.refusal?.code).toBe('duplicate_id');
    expect(harness.dialogs.pendingCount).toBe(1);

    await harness.dialogs.respond(
      'twice',
      { kind: 'cancel' },
      { incarnation: incarnationOf(harness.dialogs, 'twice') },
    );
    expect(await childAnswers(harness)).toEqual([
      { type: 'extension_ui_response', id: 'twice', cancelled: true },
    ]);
  });

  it('reports a full pending table without discarding or answering', async () => {
    const harness = await open({ maxPendingDialogs: 2 });
    await sendBatch(harness, [
      { type: 'extension_ui_request', id: 'd1', method: 'select', title: 'One', options: ['a'] },
      { type: 'extension_ui_request', id: 'd2', method: 'select', title: 'Two', options: ['a'] },
      { type: 'extension_ui_request', id: 'd3', method: 'select', title: 'Three', options: ['a'] },
    ]);
    await expect.poll(() => eventsOf(harness).length, { timeout: 2_000 }).toBe(3);

    expect(harness.dialogs.pendingCount).toBe(2);
    expect(harness.dialogs.listPending().map((dialog) => dialog.id)).toEqual(['d1', 'd2']);
    const refused = eventsOf(harness).find((event) => event.kind === 'refused');
    expect(refused?.refusal).toMatchObject({ code: 'capacity_exceeded', dialogId: 'd3' });
    expect(harness.dialogs.snapshot()).toMatchObject({ pending: 2, capacityExceeded: 1 });
    expect(harness.dialogs.get('d3')).toBeNull();
    await rejectsWith(
      harness.dialogs.respond('d3', { kind: 'value', value: 'a' }, { incarnation: 1 }),
      'dialog_not_found',
    );
    expect(await childAnswers(harness)).toEqual([]);

    await harness.dialogs.respond(
      'd1',
      { kind: 'value', value: 'a' },
      { incarnation: incarnationOf(harness.dialogs, 'd1') },
    );
    expect(await childAnswers(harness)).toEqual([
      { type: 'extension_ui_response', id: 'd1', value: 'a' },
    ]);
  });
});

describe('waiting for dialogs', () => {
  it('resolves a wait that was already running when a dialog arrived', async () => {
    const harness = await open();
    const waiting = harness.dialogs.waitForChange({ timeoutMs: 2_000 });

    await sendDialog(harness, {
      dialogId: 'waited',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Arrived while waiting.',
    });

    const result = await waiting;
    expect(result.kind).toBe('events');
    if (result.kind !== 'events') return;
    expect(result.events.map((event) => [event.kind, event.dialogId])).toEqual([
      ['admitted', 'waited'],
    ]);
    expect(result.closed).toBe(false);

    const idle = await harness.dialogs.waitForChange({
      afterSeq: result.nextSeq,
      timeoutMs: 20,
    });
    expect(idle.kind).toBe('timeout');
    expect(idle.nextSeq).toBe(result.nextSeq);

    const controller = new AbortController();
    const aborted = harness.dialogs.waitForChange({
      afterSeq: result.nextSeq,
      timeoutMs: 2_000,
      signal: controller.signal,
    });
    controller.abort();
    expect((await aborted).kind).toBe('aborted');
    expect(harness.dialogs.get('waited')?.state).toBe('pending');
  });

  it('refuses an answer formed before a settled id was reused', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'reused',
      method: 'select',
      title: 'Pick',
      options: ['Allow'],
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);
    const firstIncarnation = incarnationOf(harness.dialogs, 'reused');
    await harness.dialogs.respond('reused', { kind: 'cancel' }, { incarnation: firstIncarnation });

    // The child reuses an id it already settled: the old id now names a new
    // question, and a stale answer must not be forwarded to it (S11).
    await sendDialog(harness, {
      dialogId: 'reused',
      method: 'select',
      title: 'Pick again',
      options: ['Allow'],
    });
    await expect.poll(() => harness.dialogs.listPending().length, { timeout: 2_000 }).toBe(1);

    const stale = await rejectsWith(
      harness.dialogs.respond(
        'reused',
        { kind: 'value', value: 'Allow' },
        { incarnation: firstIncarnation },
      ),
      'dialog_incarnation_mismatch',
    );
    expect(stale.dialogState).toBe('pending');
    expect(await childAnswers(harness)).toHaveLength(1);

    const fresh = harness.dialogs.listPending()[0];
    if (fresh === undefined) throw new Error('expected the reused dialog to be pending');
    await harness.dialogs.respond(
      'reused',
      { kind: 'value', value: 'Allow' },
      { incarnation: fresh.incarnation },
    );
    expect(await childAnswers(harness)).toHaveLength(2);
  });

  it('publishes admission before a dialog that expires immediately', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'instant',
      method: 'select',
      title: 'Pick',
      options: ['a'],
      timeout: 0,
    });

    await expect.poll(() => eventsOf(harness).length, { timeout: 2_000 }).toBe(2);
    expect(eventsOf(harness).map((event) => event.kind)).toEqual(['admitted', 'expired']);
    expect(harness.dialogs.get('instant')?.state).toBe('expired');
    await rejectsWith(
      harness.dialogs.respond(
        'instant',
        { kind: 'value', value: 'a' },
        { incarnation: incarnationOf(harness.dialogs, 'instant') },
      ),
      'dialog_expired',
    );
    expect(await childAnswers(harness)).toEqual([]);
  });

  it('closes pending dialogs when the child exits and refuses their answers', async () => {
    const harness = await open();
    await sendDialog(harness, {
      dialogId: 'orphan',
      method: 'select',
      title: 'Pick',
      options: ['a'],
    });
    await expect.poll(() => harness.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);

    await harness.transport.send({ type: 'exit' });
    await expect.poll(() => harness.dialogs.closure, { timeout: 2_000 }).not.toBeNull();

    expect(harness.dialogs.closure?.reason).toBe('the session child exited');
    expect(harness.dialogs.get('orphan')?.state).toBe('closed');
    const refused = await rejectsWith(
      harness.dialogs.respond(
        'orphan',
        { kind: 'value', value: 'a' },
        { incarnation: incarnationOf(harness.dialogs, 'orphan') },
      ),
      'dialog_session_closed',
    );
    expect(refused.dialogState).toBe('closed');

    const afterExit = await harness.dialogs.waitForChange({ timeoutMs: 50 });
    expect(afterExit.kind).toBe('closed');
    expect(afterExit.closed).toBe(true);
  });

  it('keeps each session\u2019s pending table and answers separate', async () => {
    const first = await open({ sessionId: 'sess-a' });
    const second = await open({ sessionId: 'sess-b' });

    await sendDialog(first, {
      dialogId: 'shared-id',
      method: 'select',
      title: 'Pick',
      options: ['a', 'b'],
    });
    await expect.poll(() => first.dialogs.pendingCount, { timeout: 2_000 }).toBe(1);

    expect(second.dialogs.pendingCount).toBe(0);
    expect(second.dialogs.get('shared-id')).toBeNull();
    await rejectsWith(
      second.dialogs.respond('shared-id', { kind: 'value', value: 'a' }, { incarnation: 1 }),
      'dialog_not_found',
    );
    expect(await childAnswers(first)).toEqual([]);
    expect(await childAnswers(second)).toEqual([]);

    await first.dialogs.respond(
      'shared-id',
      { kind: 'value', value: 'a' },
      { incarnation: incarnationOf(first.dialogs, 'shared-id') },
    );
    expect(await childAnswers(first)).toEqual([
      { type: 'extension_ui_response', id: 'shared-id', value: 'a' },
    ]);
    expect(await childAnswers(second)).toEqual([]);
  });
});

describe('dialog controller over a controlled transport', () => {
  interface FakeHarness {
    readonly transport: DialogTransport;
    emit(record: Record<string, unknown>): void;
    failWith(error: TransportError | null): void;
    /** Holds every later write until {@link release} is called. */
    hold(): void;
    release(): void;
    readonly attempts: readonly Record<string, unknown>[];
  }

  function fakeTransport(): FakeHarness {
    const handlers = new Set<(event: TransportEvent) => void>();
    const attempts: Record<string, unknown>[] = [];
    let failure: TransportError | null = null;
    let gate: Promise<void> | null = null;
    let open: (() => void) | null = null;
    const transport: DialogTransport = {
      send: async (frame) => {
        attempts.push(frame);
        // The gate is awaited first, so a test can make an in-flight write fail
        // after the child has already reused the id or the deadline passed.
        if (gate !== null) await gate;
        if (failure !== null) throw failure;
      },
      subscribe: (handler) => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
    };
    return {
      transport,
      emit: (record) => {
        for (const handler of handlers) handler({ kind: 'record', record });
      },
      failWith: (error) => {
        failure = error;
      },
      hold: () => {
        gate = new Promise<void>((resolve) => {
          open = resolve;
        });
      },
      release: () => {
        open?.();
        gate = null;
        open = null;
      },
      attempts,
    };
  }

  function openFake(sessionId: string): { fake: FakeHarness; dialogs: SessionDialogs } {
    const { fake, dialogs } = freshFake(sessionId);
    fake.emit({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Really?',
    });
    return { fake, dialogs };
  }

  interface FakeClock {
    advance(ms: number): void;
  }

  /**
   * A controller over a controlled transport and an injected clock, so listing
   * and expiry are asserted without a real deadline and without a timer race.
   */
  function freshFake(
    sessionId: string,
    options: {
      readonly dialogTimeoutMs?: number;
      readonly maxPendingDialogs?: number;
      readonly maxSettledDialogs?: number;
      readonly maxDialogEvents?: number;
    } = {},
  ): { fake: FakeHarness; dialogs: SessionDialogs; clock: FakeClock } {
    const fake = fakeTransport();
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const dialogs = new SessionDialogs({
      sessionId,
      transport: fake.transport,
      now: () => new Date(nowMs),
      ...(options.dialogTimeoutMs === undefined
        ? {}
        : { dialogTimeoutMs: options.dialogTimeoutMs }),
      ...(options.maxPendingDialogs === undefined
        ? {}
        : { maxPendingDialogs: options.maxPendingDialogs }),
      ...(options.maxSettledDialogs === undefined
        ? {}
        : { maxSettledDialogs: options.maxSettledDialogs }),
      ...(options.maxDialogEvents === undefined
        ? {}
        : { maxDialogEvents: options.maxDialogEvents }),
    });
    return {
      fake,
      dialogs,
      clock: {
        advance: (ms: number): void => {
          nowMs += ms;
        },
      },
    };
  }

  /** Emits one ordinary confirm dialog with `id` as its message. */
  function emitRequest(
    fake: FakeHarness,
    id: string,
    extra: Readonly<Record<string, unknown>> = {},
  ): void {
    fake.emit({
      type: 'extension_ui_request',
      id,
      method: 'confirm',
      title: 'Proceed?',
      message: id,
      ...extra,
    });
  }

  describe('pending dialog listing', () => {
    it('returns an empty list when nothing is pending', () => {
      const { dialogs } = freshFake('sess-list-empty');
      expect(dialogs.listPending()).toEqual([]);
      dialogs.close();
    });

    it('lists every pending dialog in admission (incarnation) order', () => {
      const { fake, dialogs } = freshFake('sess-list-many');
      emitRequest(fake, 'second');
      emitRequest(fake, 'first');

      const views = dialogs.listPending();
      expect(views.map((view) => view.id)).toEqual(['second', 'first']);
      expect(views.map((view) => view.incarnation)).toEqual([1, 2]);
      expect(views.every((view) => view.state === 'pending')).toBe(true);
      dialogs.close();
    });

    it('excludes answered, cancelled, expired and closed dialogs', async () => {
      const { fake, dialogs } = freshFake('sess-list-settled', { dialogTimeoutMs: 60_000 });
      emitRequest(fake, 'answered');
      emitRequest(fake, 'cancelled');
      fake.emit({
        type: 'extension_ui_request',
        id: 'expired',
        method: 'select',
        title: 'Pick',
        options: ['a'],
        timeout: 0,
      });
      emitRequest(fake, 'still-pending');

      expect(dialogs.listPending().map((view) => view.id)).toEqual([
        'answered',
        'cancelled',
        'still-pending',
      ]);

      await dialogs.respond(
        'answered',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(dialogs, 'answered') },
      );
      expect(dialogs.listPending().map((view) => view.id)).toEqual(['cancelled', 'still-pending']);

      await dialogs.respond(
        'cancelled',
        { kind: 'cancel' },
        { incarnation: incarnationOf(dialogs, 'cancelled') },
      );
      expect(dialogs.listPending().map((view) => view.id)).toEqual(['still-pending']);
      expect(dialogs.get('expired')?.state).toBe('expired');

      dialogs.close();
      expect(dialogs.listPending()).toEqual([]);
      expect(dialogs.get('still-pending')?.state).toBe('closed');
      expect(dialogs.get('answered')?.state).toBe('answered');
      expect(dialogs.get('cancelled')?.state).toBe('cancelled');
    });

    it('sweeps an overdue deadline before listing, without waiting for a timer', () => {
      const { fake, dialogs, clock } = freshFake('sess-list-sweep', { dialogTimeoutMs: 60_000 });
      emitRequest(fake, 'overdue');
      expect(dialogs.listPending()).toHaveLength(1);

      // The real 60 s timer stays asleep; only the sweep can observe the expiry.
      clock.advance(120_000);
      expect(dialogs.listPending()).toEqual([]);
      expect(dialogs.get('overdue')?.state).toBe('expired');
      expect(
        dialogs
          .eventsSince(0)
          .events.some((event) => event.kind === 'expired' && event.dialogId === 'overdue'),
      ).toBe(true);
      dialogs.close();
    });

    it('lists only its own session\u2019s dialogs', () => {
      const first = freshFake('sess-list-a');
      const second = freshFake('sess-list-b');
      emitRequest(first.fake, 'a-1');
      emitRequest(second.fake, 'b-1');
      emitRequest(second.fake, 'b-2');

      expect(first.dialogs.listPending().map((view) => view.id)).toEqual(['a-1']);
      expect(second.dialogs.listPending().map((view) => view.id)).toEqual(['b-1', 'b-2']);
      expect(first.dialogs.listPending()[0]?.sessionId).toBe('sess-list-a');
      first.dialogs.close();
      second.dialogs.close();
    });

    it('returns frozen views that cannot mutate the table', async () => {
      const { fake, dialogs } = freshFake('sess-list-immutable');
      fake.emit({
        type: 'extension_ui_request',
        id: 'frozen',
        method: 'select',
        title: 'Pick',
        options: ['a', 'b'],
        initialValue: 'a',
        multiSelect: false,
        nested: { depth: { value: 1 } },
      });

      const view = dialogs.listPending()[0];
      if (view === undefined) throw new Error('expected a pending dialog');
      expect(Object.isFrozen(view)).toBe(true);
      expect(Object.isFrozen(view.options)).toBe(true);
      expect(Object.isFrozen(view.context)).toBe(true);
      expect(Object.isFrozen(view.metadata)).toBe(true);
      expect(Object.isFrozen(view.raw)).toBe(true);
      expect(() => {
        (view.options as string[]).push('c');
      }).toThrow(TypeError);
      expect(() => {
        (view as unknown as { state: string }).state = 'answered';
      }).toThrow(TypeError);
      // Nested values are frozen too, so a view cannot rewrite stored dialog data.
      expect(() => {
        const nested = view.raw['nested'] as { depth: { value: number } };
        nested.depth.value = 9;
      }).toThrow(TypeError);
      expect(() => {
        const nested = view.metadata['nested'] as { depth: { value: number } };
        nested.depth.value = 9;
      }).toThrow(TypeError);
      expect(dialogs.get('frozen')?.raw['nested']).toEqual({ depth: { value: 1 } });

      await dialogs.respond(
        'frozen',
        { kind: 'value', value: 'a' },
        { incarnation: incarnationOf(dialogs, 'frozen') },
      );
      const settled = dialogs.get('frozen');
      expect(Object.isFrozen(settled?.answer)).toBe(true);
      expect(() => {
        (settled?.answer as { value: string }).value = 'b';
      }).toThrow(TypeError);
      expect(dialogs.get('frozen')?.answer).toEqual({ kind: 'value', value: 'a' });
      expect(dialogs.listPending()).toEqual([]);
      dialogs.close();
    });

    it('does not report an overdue dialog as pending in the snapshot', () => {
      const { fake, dialogs, clock } = freshFake('sess-overdue-count', { dialogTimeoutMs: 60_000 });
      emitRequest(fake, 'overdue');
      clock.advance(120_000);

      // The count and the snapshot are reads: they must agree with each other and
      // with what an answer would observe, without settling anything early.
      expect(dialogs.pendingCount).toBe(0);
      expect(dialogs.snapshot()).toMatchObject({ pending: 0, expired: 1, tracked: 1 });
      expect(dialogs.listPending()).toEqual([]);
      dialogs.close();
    });

    it('bounds the id retained in a refusal reason', () => {
      const { fake, dialogs } = freshFake('sess-long-id');
      const longId = `dup-${'x'.repeat(5_000)}`;
      emitRequest(fake, longId);
      emitRequest(fake, longId);

      const refusal = dialogs
        .eventsSince(0)
        .events.find((event) => event.kind === 'refused')?.refusal;
      expect(refusal?.code).toBe('duplicate_id');
      expect(refusal?.reason.length).toBeLessThanOrEqual(300);
      dialogs.close();
    });

    it('never expires a new incarnation when a not-sent rollback lands after a reuse', async () => {
      const fake = fakeTransport();
      let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
      const dialogs = new SessionDialogs({
        sessionId: 'sess-late-rollback',
        transport: fake.transport,
        now: () => new Date(nowMs),
        dialogTimeoutMs: 10_000,
      });

      emitRequest(fake, 'late');
      fake.hold();
      const inFlight = dialogs.respond(
        'late',
        { kind: 'cancel' },
        { incarnation: incarnationOf(dialogs, 'late') },
      );

      // The child reuses the id while the cancel write is in flight, and the old
      // deadline passes before that write is refused as provably unsent.
      nowMs += 5_000;
      emitRequest(fake, 'late');
      nowMs += 6_000;
      fake.failWith(new TransportError({ code: 'not_ready', message: 'the child is not ready' }));
      fake.release();

      await rejectsWith(inFlight, 'dialog_write_failed');

      const fresh = dialogs.get('late');
      expect(fresh?.state).toBe('pending');
      expect(dialogs.listPending().map((dialog) => dialog.id)).toEqual(['late']);
      if (fresh === null) throw new Error('expected the reused dialog to be pending');

      fake.failWith(null);
      await dialogs.respond('late', { kind: 'cancel' }, { incarnation: fresh.incarnation });
      expect(fake.attempts).toHaveLength(2);
      dialogs.close();
    });

    it('reports an expiry that happens during a slow write', async () => {
      const fake = fakeTransport();
      let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
      const dialogs = new SessionDialogs({
        sessionId: 'sess-slow-write',
        transport: fake.transport,
        now: () => new Date(nowMs),
        dialogTimeoutMs: 10_000,
      });

      emitRequest(fake, 'slow');
      fake.hold();
      const inFlight = dialogs.respond(
        'slow',
        { kind: 'cancel' },
        { incarnation: incarnationOf(dialogs, 'slow') },
      );
      nowMs += 11_000;
      fake.failWith(new TransportError({ code: 'not_ready', message: 'the child is not ready' }));
      fake.release();

      const error = await rejectsWith(inFlight, 'dialog_write_failed');
      expect(error.dialogState).toBe('expired');
      expect(dialogs.get('slow')?.state).toBe('expired');
      expect(fake.attempts).toHaveLength(1);
      dialogs.close();
    });
  });

  it('writes exactly one frame when two answers race for the same dialog', async () => {
    const { fake, dialogs } = openFake('sess-race');

    // Both calls start in the same turn; the first consumes the dialog before its
    // write settles, so the second must lose without reaching the child.
    const results = await Promise.allSettled([
      dialogs.respond(
        'q1',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(dialogs, 'q1') },
      ),
      dialogs.respond(
        'q1',
        { kind: 'confirm', confirmed: false },
        { incarnation: incarnationOf(dialogs, 'q1') },
      ),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected === undefined || rejected.status !== 'rejected') {
      throw new Error('expected one answer to be refused');
    }
    const reason = rejected.reason as DialogError;
    expect(reason).toBeInstanceOf(DialogError);
    expect(reason.code).toBe('dialog_already_answered');
    expect(fake.attempts).toHaveLength(1);
    dialogs.close();
  });

  it('refuses an answer that does not name its incarnation', async () => {
    const { fake, dialogs } = openFake('sess-no-incarnation');
    const answer = { kind: 'confirm', confirmed: true } as const;
    const invalidOptions: readonly unknown[] = [
      { incarnation: 2 },
      { incarnation: 1.5 },
      { incarnation: Number.NaN },
      { incarnation: '1' },
      {},
      undefined,
      null,
    ];

    for (const options of invalidOptions) {
      const error = await rejectsWith(
        dialogs.respond('q1', answer, options as DialogAnswerOptions),
        'dialog_incarnation_mismatch',
      );
      expect(error).toBeInstanceOf(DialogError);
      expect(error.dialogState).toBe('pending');
    }
    expect(fake.attempts).toHaveLength(0);
    expect(dialogs.get('q1')?.state).toBe('pending');

    // The dialog was not consumed: the answer that names the incarnation works.
    await dialogs.respond(
      'q1',
      { kind: 'confirm', confirmed: true },
      { incarnation: incarnationOf(dialogs, 'q1') },
    );
    expect(fake.attempts).toHaveLength(1);
    dialogs.close();
  });

  it('refuses a concurrent answer that names a different incarnation', async () => {
    const { fake, dialogs } = openFake('sess-race-incarnations');
    const current = incarnationOf(dialogs, 'q1');
    const results = await Promise.allSettled([
      dialogs.respond('q1', { kind: 'confirm', confirmed: true }, { incarnation: current + 1 }),
      dialogs.respond('q1', { kind: 'confirm', confirmed: false }, { incarnation: current }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results[0];
    if (rejected === undefined || rejected.status !== 'rejected') {
      throw new Error('expected the wrong-incarnation answer to be refused');
    }
    expect((rejected.reason as DialogError).code).toBe('dialog_incarnation_mismatch');
    expect(fake.attempts).toHaveLength(1);
    expect(dialogs.get('q1')?.state).toBe('answered');
    dialogs.close();
  });

  it('never accepts a stale answer after far more settlements than the old id window', async () => {
    const { fake, dialogs } = freshFake('sess-memory-window', {
      maxSettledDialogs: 4,
      maxDialogEvents: 4096,
    });

    emitRequest(fake, 'target');
    const staleIncarnation = incarnationOf(dialogs, 'target');
    await dialogs.respond('target', { kind: 'cancel' }, { incarnation: staleIncarnation });

    // 300 settlements: far beyond any bounded historical id memory, and enough
    // for the settled history to prune the target's record several times over.
    for (let index = 0; index < 300; index += 1) {
      const id = `filler-${index}`;
      emitRequest(fake, id);
      await dialogs.respond(id, { kind: 'cancel' }, { incarnation: incarnationOf(dialogs, id) });
    }

    emitRequest(fake, 'target');
    const fresh = incarnationOf(dialogs, 'target');
    expect(fresh).toBeGreaterThan(300);

    const attemptsBefore = fake.attempts.length;
    await rejectsWith(
      dialogs.respond('target', { kind: 'cancel' }, { incarnation: staleIncarnation }),
      'dialog_incarnation_mismatch',
    );
    expect(fake.attempts).toHaveLength(attemptsBefore);

    await dialogs.respond('target', { kind: 'cancel' }, { incarnation: fresh });
    expect(fake.attempts).toHaveLength(attemptsBefore + 1);
    dialogs.close();
  });

  it('remembers a settled id after the settled history is pruned', async () => {
    const fake = fakeTransport();
    const dialogs = new SessionDialogs({
      sessionId: 'sess-pruned',
      transport: fake.transport,
      now: () => new Date(),
      maxSettledDialogs: 1,
    });
    const emitConfirm = (id: string): void => {
      fake.emit({
        type: 'extension_ui_request',
        id,
        method: 'confirm',
        title: 'Proceed?',
        message: id,
      });
    };

    emitConfirm('reused');
    const firstIncarnation = incarnationOf(dialogs, 'reused');
    await dialogs.respond('reused', { kind: 'cancel' }, { incarnation: firstIncarnation });
    emitConfirm('filler');
    await dialogs.respond(
      'filler',
      { kind: 'cancel' },
      { incarnation: incarnationOf(dialogs, 'filler') },
    );

    // Admitting a third id prunes the oldest settled record, so the 'reused'
    // entry is gone from the table before the child reuses its id.
    emitConfirm('trigger');
    expect(dialogs.get('reused')).toBeNull();

    emitConfirm('reused');
    await rejectsWith(
      dialogs.respond(
        'reused',
        { kind: 'confirm', confirmed: true },
        { incarnation: firstIncarnation },
      ),
      'dialog_incarnation_mismatch',
    );
    expect(fake.attempts).toHaveLength(2);

    const fresh = dialogs.get('reused');
    if (fresh === null) throw new Error('expected the reused dialog to be pending');
    await dialogs.respond(
      'reused',
      { kind: 'confirm', confirmed: true },
      { incarnation: fresh.incarnation },
    );
    expect(fake.attempts).toHaveLength(3);
    dialogs.close();
  });

  it('treats a reuse that arrives during an in-flight answer as a new incarnation', async () => {
    const { fake, dialogs } = openFake('sess-inflight');
    fake.hold();
    const firstIncarnation = incarnationOf(dialogs, 'q1');
    const inFlight = dialogs.respond('q1', { kind: 'cancel' }, { incarnation: firstIncarnation });

    // The child reuses the id while the cancel write is still pending, so the
    // settlement is not observable yet; the id must already count as settled.
    fake.emit({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'select',
      title: 'Pick',
      options: ['Allow'],
    });

    await rejectsWith(
      dialogs.respond('q1', { kind: 'value', value: 'Allow' }, { incarnation: firstIncarnation }),
      'dialog_incarnation_mismatch',
    );
    fake.release();
    await inFlight;
    expect(fake.attempts).toHaveLength(1);
    dialogs.close();
  });

  it('sweeps expired dialogs before refusing a new one for capacity', async () => {
    const fake = fakeTransport();
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const dialogs = new SessionDialogs({
      sessionId: 'sess-sweep',
      transport: fake.transport,
      now: () => new Date(nowMs),
      dialogTimeoutMs: 60_000,
      maxPendingDialogs: 1,
    });

    fake.emit({
      type: 'extension_ui_request',
      id: 'first',
      method: 'confirm',
      title: 'Proceed?',
      message: 'One',
    });
    expect(dialogs.pendingCount).toBe(1);

    // The clock jumps past the deadline while the real 60 s timer stays asleep;
    // only a sweep can observe the expiry before the capacity decision.
    nowMs += 120_000;
    fake.emit({
      type: 'extension_ui_request',
      id: 'second',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Two',
    });

    expect(dialogs.get('first')?.state).toBe('expired');
    expect(dialogs.get('second')?.state).toBe('pending');
    await dialogs.respond(
      'second',
      { kind: 'confirm', confirmed: true },
      { incarnation: incarnationOf(dialogs, 'second') },
    );
    dialogs.close();
  });

  it('returns a provably unsent dialog to pending', async () => {
    const { fake, dialogs } = openFake('sess-write-failed');
    fake.failWith(new TransportError({ code: 'not_ready', message: 'the child is not ready' }));

    const failed = await rejectsWith(
      dialogs.respond(
        'q1',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(dialogs, 'q1') },
      ),
      'dialog_write_failed',
    );
    expect(failed.outcome).toBe('not-sent');
    expect(dialogs.get('q1')?.state).toBe('pending');
    expect(fake.attempts).toHaveLength(1);

    fake.failWith(null);
    const answer: DialogAnswer = { kind: 'confirm', confirmed: true };
    await dialogs.respond('q1', answer, { incarnation: incarnationOf(dialogs, 'q1') });
    expect(fake.attempts).toEqual([
      { type: 'extension_ui_response', id: 'q1', confirmed: true },
      { type: 'extension_ui_response', id: 'q1', confirmed: true },
    ]);
    expect(dialogs.get('q1')?.answerOutcome).toBe('sent');
    dialogs.close();
  });

  it('consumes a dialog whose delivery is unknown and never retries it', async () => {
    const { fake, dialogs } = openFake('sess-write-unknown');
    fake.failWith(
      new TransportError({ code: 'write_timeout', message: 'the write may have been applied' }),
    );

    const unknown = await rejectsWith(
      dialogs.respond(
        'q1',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(dialogs, 'q1') },
      ),
      'dialog_write_unknown',
    );
    expect(unknown.outcome).toBe('unknown');
    expect(dialogs.get('q1')).toMatchObject({
      state: 'answered',
      answerOutcome: 'unknown',
    });
    expect(fake.attempts).toHaveLength(1);

    await rejectsWith(
      dialogs.respond(
        'q1',
        { kind: 'confirm', confirmed: true },
        { incarnation: incarnationOf(dialogs, 'q1') },
      ),
      'dialog_already_answered',
    );
    expect(fake.attempts).toHaveLength(1);
    expect(dialogs.eventsSince(0).events.map((event) => event.kind)).toEqual([
      'admitted',
      'answer_unknown',
    ]);
    dialogs.close();
  });
});
