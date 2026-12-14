import { describe, expect, it } from 'vitest';

import { DialogEventQueue, type DialogEventKind } from '../src/events/dialog-queue.js';
import type { DialogRefusal, DialogView } from '../src/events/dialog-registry.js';

const SESSION = 'sess-queue';

function view(id: string): DialogView {
  return {
    id,
    sessionId: SESSION,
    incarnation: 1,
    method: 'confirm',
    title: 'Proceed?',
    message: 'Really?',
    options: null,
    placeholder: null,
    prefill: null,
    advertisedTimeoutMs: null,
    multiSelect: null,
    context: { toolName: null, toolCallId: null, questionIndex: null },
    metadata: {},
    receivedAt: '2026-01-01T00:00:00.000Z',
    deadlineAt: '2026-01-01T00:05:00.000Z',
    state: 'pending',
    settledAt: null,
    answer: null,
    answerOutcome: null,
    raw: { type: 'extension_ui_request', id },
  };
}

function refusal(id: string): DialogRefusal {
  return {
    code: 'capacity_exceeded',
    reason: 'the table is full',
    dialogId: id,
    method: 'select',
    raw: null,
  };
}

function queue(maxEvents = 8): DialogEventQueue {
  return new DialogEventQueue({
    sessionId: SESSION,
    maxEvents,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });
}

describe('DialogEventQueue', () => {
  it('assigns sequence numbers in arrival order and pages by cursor', () => {
    const events = queue();
    events.push({ kind: 'admitted', dialog: view('a') });
    events.push({ kind: 'answered', dialog: view('a') });
    events.push({ kind: 'refused', refusal: refusal('b') });

    const page = events.since(0);
    expect(page.events.map((event) => [event.seq, event.kind, event.dialogId])).toEqual([
      [1, 'admitted', 'a'],
      [2, 'answered', 'a'],
      [3, 'refused', 'b'],
    ]);
    expect(page.nextSeq).toBe(3);
    expect(page.events[2]?.dialog).toBeNull();
    expect(page.events[2]?.refusal?.reason).toBe('the table is full');
    expect(page.events[0]?.sessionId).toBe(SESSION);
    expect(page.lost).toEqual({ count: 0, firstSeq: null, lastSeq: null });

    expect(events.since(2).events.map((event) => event.seq)).toEqual([3]);
    expect(events.since(3).events).toEqual([]);
  });

  it('evicts settled events first and reports the loss with its range', () => {
    const events = queue(2);
    events.push({ kind: 'admitted', dialog: view('a') });
    events.push({ kind: 'answered', dialog: view('a') });
    events.push({ kind: 'expired', dialog: view('b') });

    // The admission is critical and stays; the settled answer is the one evicted.
    expect(events.since(0).events.map((event) => event.kind)).toEqual(['admitted', 'expired']);
    expect(events.lost).toEqual({ count: 1, firstSeq: 2, lastSeq: 2 });
    expect(events.size).toBe(2);
  });

  it('never grows past its bound even when every event is critical', () => {
    const events = queue(2);
    events.push({ kind: 'admitted', dialog: view('a') });
    events.push({ kind: 'admitted', dialog: view('b') });
    events.push({ kind: 'refused', refusal: refusal('c') });

    // The oldest admission is the one evicted, and the loss is explicit rather
    // than a silent hole; the pending table still holds every dialog.
    expect(events.size).toBe(2);
    expect(events.lost.count).toBe(1);
    expect(events.lost.firstSeq).toBe(1);
    expect(events.since(0).events.map((event) => event.dialogId)).toEqual(['b', 'c']);
  });

  it('wakes a waiter the moment an event is pushed', async () => {
    const events = queue();
    const waiting = events.wait({ timeoutMs: 2_000 });
    await Promise.resolve();
    events.push({ kind: 'admitted', dialog: view('late') });

    const result = await waiting;
    expect(result.kind).toBe('events');
    if (result.kind !== 'events') return;
    expect(result.events.map((event) => event.dialogId)).toEqual(['late']);
    expect(result.closed).toBe(false);
  });

  it('reports the whole lost range when priority evicts out of sequence order', () => {
    const events = queue(2);
    events.push({ kind: 'admitted', dialog: view('a') });
    events.push({ kind: 'answered', dialog: view('a') });
    events.push({ kind: 'admitted', dialog: view('b') });
    events.push({ kind: 'refused', refusal: refusal('c') });

    // Seq 2 goes first, then seq 1 because only critical events remain: the loss
    // record must cover the whole gap, not only the newest eviction.
    expect(events.lost).toEqual({ count: 2, firstSeq: 1, lastSeq: 2 });
    expect(events.since(0).events.map((event) => event.seq)).toEqual([3, 4]);
  });

  it('returns buffered events immediately and otherwise times out without polling', async () => {
    const events = queue();
    events.push({ kind: 'admitted', dialog: view('a') });

    const immediate = await events.wait({ afterSeq: 0, timeoutMs: 2_000 });
    expect(immediate.kind).toBe('events');
    if (immediate.kind === 'events') expect(immediate.events).toHaveLength(1);

    const startedAt = Date.now();
    const timedOut = await events.wait({ afterSeq: events.lastSeq, timeoutMs: 20 });
    expect(timedOut.kind).toBe('timeout');
    expect(timedOut.events).toEqual([]);
    expect(timedOut.nextSeq).toBe(1);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(15);
  });

  it('settles immediately when the wait signal is already aborted', async () => {
    const events = queue();
    const controller = new AbortController();
    controller.abort();

    let guard: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      events.wait({ timeoutMs: 50, signal: controller.signal }),
      new Promise<null>((resolve) => {
        guard = setTimeout(() => resolve(null), 100);
      }),
    ]);
    if (guard !== undefined) clearTimeout(guard);

    expect(result?.kind).toBe('aborted');
  });

  it('aborts one wait without mutating the queue', async () => {
    const events = queue();
    const controller = new AbortController();
    const waiting = events.wait({
      afterSeq: events.lastSeq,
      timeoutMs: 2_000,
      signal: controller.signal,
    });
    controller.abort();

    const result = await waiting;
    expect(result.kind).toBe('aborted');
    expect(events.lastSeq).toBe(0);
    expect(events.closed).toBe(false);
  });

  it('resolves a waiter with closed when no event can arrive any more', async () => {
    const events = queue();
    const waiting = events.wait({ afterSeq: events.lastSeq, timeoutMs: 2_000 });
    events.close();

    const result = await waiting;
    expect(result.kind).toBe('closed');
    expect(result.closed).toBe(true);
    expect((await events.wait({ timeoutMs: 2_000 })).kind).toBe('closed');
  });

  it('delivers the event that woke a waiter and reports closure on the next wait', async () => {
    const events = queue();
    const waiting = events.wait({ afterSeq: events.lastSeq, timeoutMs: 2_000 });
    events.push({ kind: 'closed', dialog: view('a') });
    events.close();

    const result = await waiting;
    expect(result.kind).toBe('events');
    if (result.kind === 'events')
      expect(result.events.map((event) => event.kind)).toEqual(['closed']);
    // The queue was still open when it settled the waiter, and the next wait says
    // so explicitly instead of hiding the closure behind a timeout.
    expect(result.closed).toBe(false);
    expect((await events.wait({ timeoutMs: 2_000 })).kind).toBe('closed');
  });

  it('rejects a cursor or bound that cannot be one', () => {
    const events = queue();
    expect(() => events.since(-1)).toThrow(TypeError);
    expect(() => events.since(1.5)).toThrow(TypeError);
    expect(() => events.wait({ timeoutMs: 0 })).toThrow(TypeError);
  });

  it('keeps every kind addressable by name', () => {
    const kinds: readonly DialogEventKind[] = [
      'admitted',
      'answered',
      'cancelled',
      'expired',
      'closed',
      'answer_unknown',
      'refused',
    ];
    for (const kind of kinds) {
      const events = queue();
      const event =
        kind === 'refused'
          ? events.push({ kind, refusal: refusal('r') })
          : events.push({ kind, dialog: view('d') });
      expect(event.kind).toBe(kind);
      expect(event.seq).toBe(1);
    }
  });
});
