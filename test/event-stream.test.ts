/**
 * The ordered, bounded event stream (issue #7, S1-S7).
 *
 * These tests pin the properties a controller depends on: monotonic local
 * sequence numbers, explicit loss accounting, bounded memory, and a dialog that
 * survives an ordinary-event overflow.
 */
import { describe, expect, it } from 'vitest';

import { EventsError } from '../src/events/errors.js';
import { SessionEventStream } from '../src/events/stream.js';
import type { LossRange, SessionEventPayload } from '../src/events/types.js';

const SESSION_ID = 'session-1';
const BASE_MS = 1_700_000_000_000;
/** How many loss ranges the stream's bounded loss history keeps. */
const LOSS_RANGE_LIMIT = 32;

function clock(): { now: () => number; tick: (ms?: number) => void } {
  let current = BASE_MS;
  return {
    now: () => current,
    tick: (ms = 1) => {
      current += ms;
    },
  };
}

function record(index: number): SessionEventPayload {
  return { kind: 'child_record', record: { type: 'note', index } };
}

function sessionState(): SessionEventPayload {
  return { kind: 'session_state', state: 'busy', previous: 'idle' };
}

function dialog(dialogId: string): SessionEventPayload {
  return {
    kind: 'dialog_requested',
    dialogId,
    method: 'confirm',
    record: { type: 'extension_ui_request', id: dialogId, method: 'confirm' },
  };
}

/**
 * Drives the loss history past its bound.
 *
 * Capacity 8 with every dialog protected: one dialog alternating with one record
 * fills the ring, and after that every publish drops exactly one event. Dropped
 * sequence numbers alternate between a critical dialog and an ordinary record, so
 * no two neighbours share a weight and none can be merged: 80 events drop 72 events
 * as 72 distinct single-sequence ranges, and the bounded loss history keeps only the
 * {@link LOSS_RANGE_LIMIT} highest sequence ones — from seq 41 through seq 78.
 */
function overrunLossHistory(): SessionEventStream {
  const stream = new SessionEventStream({
    sessionId: SESSION_ID,
    capacity: 8,
    protectedDialogs: 8,
  });
  for (let index = 0; index < 40; index += 1) {
    stream.publish(dialog(`dialog-${String(index)}`));
    stream.publish(record(index));
  }
  return stream;
}

/** Every sequence number the stream still retains. */
function retainedSeqs(stream: SessionEventStream): readonly number[] {
  return stream.read({ after: 0, limit: 10_000 }).events.map((event) => event.seq);
}

/** Whether a range the caller is told is lost still covers a readable event (S4, S7). */
function lostCoversRetained(lost: readonly LossRange[], retained: readonly number[]): boolean {
  return lost.some((range) => retained.some((seq) => seq >= range.from && seq <= range.to));
}

/**
 * Pins the shape of a reported loss history (S4, S7).
 *
 * Three properties are asserted together because a caller replays a gap by walking
 * the list forwards: the ranges are ordered by sequence number (independent of the
 * order the ring evicted them), they never overlap or nest, and each range's `count`
 * describes exactly the sequence numbers it spans, so `dropped` stays checkable.
 */
function expectOrderedLosses(losses: readonly LossRange[]): void {
  expect(losses).toEqual([...losses].sort((left, right) => left.from - right.from));
  for (const range of losses) {
    expect(range.count).toBe(range.to - range.from + 1);
  }
  for (const [index, range] of losses.entries()) {
    const previous = index === 0 ? null : (losses[index - 1] ?? null);
    if (previous !== null) {
      expect(range.from).toBeGreaterThan(previous.to);
    }
  }
}

describe('session event stream ordering', () => {
  it('assigns monotonic local sequence numbers and ISO timestamps', () => {
    const time = clock();
    const stream = new SessionEventStream({ sessionId: SESSION_ID, now: time.now });

    const first = stream.publish(record(1));
    time.tick(250);
    const second = stream.publish(record(2));

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(first.at).toBe(new Date(BASE_MS).toISOString());
    expect(second.at).toBe(new Date(BASE_MS + 250).toISOString());
    expect(stream.lastSeq).toBe(2);
  });

  it('preserves publish order in every read, even with a kind filter', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });

    stream.publish(record(1));
    stream.publish(sessionState());
    stream.publish(record(2));

    const page = stream.read();
    expect(page.events.map((event) => event.seq)).toEqual([1, 2, 3]);

    const filtered = stream.read({ kinds: ['child_record'] });
    expect(filtered.events.map((event) => event.seq)).toEqual([1, 3]);
    expect(filtered.cursor).toBe(3);
    expect(filtered.sessionId).toBe(SESSION_ID);
  });

  it('pages from a cursor with a bound and reports the cursor it reached', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publishAll([record(1), record(2), record(3), record(4)]);

    const page = stream.read({ after: 1, limit: 2 });

    expect(page.events.map((event) => event.seq)).toEqual([2, 3]);
    expect(page.cursor).toBe(3);
    expect(page.firstSeq).toBe(1);
    expect(page.lastSeq).toBe(4);
    expect(page.truncated).toBe(false);
    expect(page.lost).toEqual([]);

    const empty = stream.read({ after: 4 });
    expect(empty.events).toEqual([]);
    expect(empty.cursor).toBe(4);
  });

  it('refuses an invalid cursor or limit with a typed error', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });

    expect(() => stream.read({ after: -1 })).toThrow(EventsError);
    expect(() => stream.read({ limit: 0 })).toThrow(EventsError);
  });

  it('refuses a capacity that cannot hold an event plus a loss record', () => {
    expect(() => new SessionEventStream({ sessionId: SESSION_ID, capacity: 3 })).toThrow(
      EventsError,
    );
    expect(() => new SessionEventStream({ sessionId: SESSION_ID, protectedDialogs: -1 })).toThrow(
      EventsError,
    );
    expect(() => new SessionEventStream({ sessionId: SESSION_ID, maxWaiters: 0 })).toThrow(
      EventsError,
    );
  });
});

describe('bounded replay and loss accounting', () => {
  it('keeps the ring bounded and reports exactly what it dropped', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 0,
    });

    for (let index = 0; index < 20; index += 1) {
      stream.publish(record(index));
    }

    const status = stream.status();
    expect(status.capacity).toBe(8);
    expect(status.retained).toBe(8);
    expect(status.lastSeq).toBe(20);
    expect(status.firstSeq).toBe(13);
    expect(status.dropped).toBe(12);
    expect(status.droppedCritical).toBe(0);
    expect(status.losses).toEqual([{ from: 1, to: 12, count: 12, critical: false }]);
    // Nothing was forgotten, so the remembered history is the whole history.
    expect(status.lossesComplete).toBe(true);
    expect(status.lossesFrom).toBe(1);

    const page = stream.read();
    expect(page.truncated).toBe(true);
    expect(page.events.map((event) => event.seq)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    expect(page.lost).toEqual([{ from: 1, to: 12, count: 12, critical: false }]);
    expect(page.lostComplete).toBe(true);
  });

  it('never blocks a consumer: a burst is published and bounded, read later', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 16,
      protectedDialogs: 0,
    });

    for (let index = 0; index < 100; index += 1) {
      stream.publish(record(index));
    }

    const status = stream.status();
    expect(status.retained).toBe(16);
    expect(status.waiters).toBe(0);
    // Every sequence number is either retained or accounted for as dropped.
    expect(status.dropped).toBe(status.lastSeq - status.retained);
    const page = stream.read({ after: 0, limit: 100 });
    expect(page.truncated).toBe(true);
    expect(page.events).toHaveLength(16);
    expect(page.lost).toEqual([{ from: 1, to: 84, count: 84, critical: false }]);
  });

  it('merges adjacent dropped ranges instead of growing the loss history', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 4,
      protectedDialogs: 0,
    });
    for (let index = 0; index < 40; index += 1) {
      stream.publish(record(index));
    }

    const status = stream.status();
    expect(status.losses.length).toBe(1);
    expect(status.losses[0]).toEqual({
      from: 1,
      to: 36,
      count: 36,
      critical: false,
    });
  });

  it('records one range per contiguous drop instead of spanning a retained event', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 16,
      protectedDialogs: 8,
    });

    stream.publish(dialog('dialog-1'));
    stream.publish(record(0));
    stream.publish(dialog('dialog-2'));
    stream.publish(record(1));
    for (let index = 2; index < 14; index += 1) {
      stream.publish(record(index));
    }

    // The next event fills a full ring and evicts the oldest unprotected wave:
    // seqs 2 and 4, while the protected dialog at seq 3 stays retained.
    stream.publish(record(99));

    const status = stream.status();
    expect(status.dropped).toBe(2);
    expect(status.droppedCritical).toBe(0);
    expect(status.losses).toEqual([
      { from: 2, to: 2, count: 1, critical: false },
      { from: 4, to: 4, count: 1, critical: false },
    ]);

    const page = stream.read({ after: 0, limit: 20 });
    expect(page.events.map((event) => event.seq)).toEqual([
      1, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    expect(page.truncated).toBe(true);
    expect(page.lost).toEqual(status.losses);
    expect(page.lost.some((range) => range.from === 2 && range.to === 4)).toBe(false);
  });
});

describe('loss accounting survives a bounded loss history', () => {
  it('never reports a complete loss history once ranges were forgotten', () => {
    const stream = overrunLossHistory();
    const status = stream.status();

    // 80 published events, 8 retained: every publish past the full ring dropped one.
    expect(status.lastSeq).toBe(80);
    expect(status.retained).toBe(8);
    expect(status.dropped).toBe(72);
    expect(status.dropped + status.retained).toBe(status.lastSeq);

    // The bound still holds, so `dropped` can no longer be reconstructed from ranges.
    expect(status.losses).toHaveLength(LOSS_RANGE_LIMIT);
    const remembered = status.losses.reduce((total, range) => total + range.count, 0);
    expect(status.dropped).toBeGreaterThan(remembered);
    expect(remembered).toBe(LOSS_RANGE_LIMIT);

    expect(status.lossesComplete).toBe(false);
    // Ranges alternate weight, so the history is 72 single-sequence ranges. The 40
    // lowest sequence numbers are forgotten, so the remembered list begins at 41 and
    // `lossesFrom` is the earliest range this status can still describe (S4, H-1).
    expectOrderedLosses(status.losses);
    expect(status.losses.map((range) => range.from)).not.toContain(40);
    expect(status.lossesFrom).toBe(status.losses[0]?.from);
    expect(status.lossesFrom).toBe(41);
  });

  it('keeps the forgotten boundary monotone across the whole overrun', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 8,
    });
    const samples: { lossesFrom: number | null; lossesComplete: boolean }[] = [];
    for (let index = 0; index < 40; index += 1) {
      stream.publish(dialog(`dialog-${String(index)}`));
      stream.publish(record(index));
      const status = stream.status();
      expectOrderedLosses(status.losses);
      samples.push({ lossesFrom: status.lossesFrom, lossesComplete: status.lossesComplete });
    }

    const firstForgotten = samples.findIndex((sample) => !sample.lossesComplete);
    expect(firstForgotten).toBeGreaterThanOrEqual(0);
    // A forgotten range can never be recovered, so completeness never returns and the
    // boundary never moves backwards into history the stream already gave up on
    // (S4, H-1).
    const forgotten = samples.slice(firstForgotten);
    expect(forgotten.every((sample) => !sample.lossesComplete)).toBe(true);
    for (let index = 1; index < forgotten.length; index += 1) {
      const previous = forgotten[index - 1]?.lossesFrom ?? null;
      const current = forgotten[index]?.lossesFrom ?? null;
      expect(current).not.toBe(null);
      if (previous !== null && current !== null) {
        expect(current).toBeGreaterThanOrEqual(previous);
      }
    }
  });

  it('separates a cursor inside the forgotten region from one past it', () => {
    const stream = overrunLossHistory();
    const status = stream.status();
    // The highest sequence number the bounded history forgot, given 72 single-sequence
    // ranges and a bound of 32: the forgotten ranges are seq 1 through seq 40.
    const forgottenThrough = 40;

    const inside = stream.read({ after: 10, limit: 100 });
    expect(inside.truncated).toBe(true);
    expect(inside.lostComplete).toBe(false);
    expect(inside.lost.length).toBeGreaterThan(0);
    expectOrderedLosses(inside.lost);
    // The list starts after the gap the page can no longer describe.
    expect(inside.lost[0]?.from ?? 0).toBeGreaterThan(11);

    const past = stream.read({ after: forgottenThrough, limit: 100 });
    expect(past.truncated).toBe(true);
    expect(past.lostComplete).toBe(true);
    expectOrderedLosses(past.lost);
    expect(past.lost).toEqual(status.losses.filter((range) => range.to > forgottenThrough));

    const upToDate = stream.read({ after: stream.lastSeq, limit: 100 });
    expect(upToDate.truncated).toBe(false);
    expect(upToDate.lostComplete).toBe(true);
    expect(upToDate.lost).toEqual([]);
  });

  it('keeps an out-of-order dialog range apart from the ordinary ranges around it', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 17,
      protectedDialogs: 17,
    });

    stream.publish(dialog('older-x')); // seq 1, protected
    stream.publish(record(2)); // seq 2
    stream.publish(dialog('middle-q')); // seq 3, protected
    stream.publish(record(4)); // seq 4
    for (let index = 5; index <= 17; index += 1) {
      stream.publish(dialog(`filler-${String(index)}`)); // seq 5..17, protected
    }
    stream.publish(record(18)); // seq 18

    // One wave takes the two records and then the protected dialog that outlived
    // them, so the dialog's range arrives last — out of sequence order. It is stored
    // at its sequence position, and it is never merged with the records beside it:
    // only the run that holds a dialog is critical (P2, S7).
    const status = stream.status();
    expect(status.dropped).toBe(3);
    expect(status.droppedCritical).toBe(1);
    expect(status.losses).toEqual([
      { from: 1, to: 1, count: 1, critical: true },
      { from: 2, to: 2, count: 1, critical: false },
      { from: 4, to: 4, count: 1, critical: false },
    ]);
    expect(status.lossesFrom).toBe(1);
    expect(stream.read().lost).toEqual(status.losses);
  });

  it('reports an old cursor as incomplete once the forgotten region passes it', () => {
    const stream = overrunLossHistory();
    // The base fixture forgets ranges through exactly seq 40, so cursor 40 is still
    // complete there. Extend the overrun until the forgotten region covers it, which
    // is the case the documentation has to be right about.
    for (let index = 40; index < 240; index += 1) {
      if (!stream.read({ after: 40 }).lostComplete) {
        break;
      }
      stream.publish(dialog(`dialog-${String(index)}`));
      stream.publish(record(index));
    }

    const status = stream.status();
    expect(status.lossesComplete).toBe(false);
    expectOrderedLosses(status.losses);

    const page = stream.read({ after: 40, limit: 100 });
    expect(page.lostComplete).toBe(false);
    expect(page.truncated).toBe(true);
    expectOrderedLosses(page.lost);
    // The list cannot describe what was forgotten before its first entry, and it
    // says so rather than presenting an apparently complete replay.
    expect(page.lost[0]?.from ?? 0).toBeGreaterThan(41);

    // Past the forgotten region the same read is complete and exact.
    const boundary = status.losses[0]?.from ?? 0;
    const complete = stream.read({ after: boundary, limit: 100 });
    expect(complete.lostComplete).toBe(true);
    expect(complete.lost).toEqual(status.losses.filter((range) => range.to > boundary));
    expectOrderedLosses(complete.lost);
  });

  it('reports a recent cursor as complete and lists exactly the ranges it lost', () => {
    const stream = overrunLossHistory();
    const after = 40;

    const page = stream.read({ after, limit: 100 });
    const expected = stream.status().losses.filter((range) => range.to > after);

    expect(page.lostComplete).toBe(true);
    expect(page.lost.length).toBeGreaterThan(0);
    expect(page.lost).toEqual(expected);
    expect(page.truncated).toBe(true);
    // The ranges the page calls lost are unreadable, so the claim is checkable.
    expect(lostCoversRetained(page.lost, retainedSeqs(stream))).toBe(false);

    const nothingAfter = stream.read({ after: stream.lastSeq });
    expect(nothingAfter.lost).toEqual([]);
    expect(nothingAfter.lostComplete).toBe(true);
    expect(nothingAfter.truncated).toBe(false);
  });

  it('never presents a cursor inside the forgotten region as a complete replay', () => {
    const stream = overrunLossHistory();

    // 0 predates every range; 10 sits inside the forgotten region (through seq 33).
    for (const after of [0, 10]) {
      const page = stream.read({ after, limit: 100 });

      expect(page.truncated).toBe(true);
      expect(page.lostComplete).toBe(false);
      expect(page.status.lossesComplete).toBe(false);
      expect(page.lost.length).toBeGreaterThan(0);
      // The page's loss list starts after the gap it can no longer describe, which
      // is exactly the signal that a complete replay is not being offered.
      expect(page.lost[0]?.from ?? 0).toBeGreaterThan(after + 1);
      expect(lostCoversRetained(page.lost, retainedSeqs(stream))).toBe(false);
    }
  });

  it('never lists a dropped range that still contains a retained event', () => {
    const stream = overrunLossHistory();
    expect(lostCoversRetained(stream.status().losses, retainedSeqs(stream))).toBe(false);
  });

  it('keeps sequence order when a protected dialog is evicted after newer records', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 8,
    });

    // Eviction takes the oldest *unprotected* slot, so a protected dialog outlives the
    // records published after it and is dropped last, once the later dialogs have spent
    // the whole protection quota. Its range therefore arrives out of sequence order.
    stream.publish(dialog('dialog-old'));
    for (let index = 0; index < 20; index += 1) {
      stream.publish(record(index));
    }
    for (let index = 0; index < 20; index += 1) {
      stream.publish(dialog(`dialog-late-${String(index)}`));
    }

    const status = stream.status();
    expect(status.lastSeq).toBe(41);
    expect(status.retained).toBe(8);
    // 20 records drop behind the old dialog (seq 2 through seq 21), then the dialog
    // itself, then 12 of the 20 later dialogs (seq 22 through seq 33): 33 drops among
    // the 41 assigned sequence numbers, which retain the tail seq 34 through seq 41.
    expect(status.dropped).toBe(33);
    expect(status.dropped + status.retained).toBe(status.lastSeq);
    expectOrderedLosses(status.losses);
    expect(status.losses).toEqual([
      { from: 1, to: 1, count: 1, critical: true },
      { from: 2, to: 21, count: 20, critical: false },
      { from: 22, to: 33, count: 12, critical: true },
    ]);
    // The out-of-order arrival neither hides the earliest sequence range nor reorders it.
    expect(status.losses[0]?.from).toBe(1);
    expect(status.lossesFrom).toBe(1);
    expect(status.lossesComplete).toBe(true);
    // A dialog is critical wherever it was dropped; a record range stays ordinary.
    expect(status.losses.find((range) => range.from === 1)?.critical).toBe(true);
    expect(status.losses.find((range) => range.from === 2)?.critical).toBe(false);
    expect(status.losses.find((range) => range.from === 22)?.critical).toBe(true);
    expect(status.droppedCritical).toBe(13);

    const page = stream.read({ after: 0, limit: 100 });
    expect(page.lost).toEqual(status.losses);
    expect(page.truncated).toBe(true);
    expect(page.lostComplete).toBe(true);
    // The replayable window is the tail: seq 34 through seq 41.
    expect(page.events.map((event) => event.seq)).toEqual([34, 35, 36, 37, 38, 39, 40, 41]);
  });

  it('reports complete loss metadata when nothing was dropped', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish(record(1));

    const status = stream.status();
    expect(status.dropped).toBe(0);
    expect(status.losses).toEqual([]);
    expect(status.lossesComplete).toBe(true);
    expect(status.lossesFrom).toBe(null);

    const page = stream.read({ after: 0 });
    expect(page.lost).toEqual([]);
    expect(page.lostComplete).toBe(true);
    expect(page.truncated).toBe(false);
  });
});

describe('dialogs are never dropped for ordinary events', () => {
  it('keeps a dialog request retained while ordinary events overflow', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 8,
    });

    const dialog = stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-1',
      method: 'confirm',
      record: { type: 'extension_ui_request', id: 'dialog-1', method: 'confirm' },
    });
    for (let index = 0; index < 20; index += 1) {
      stream.publish(record(index));
    }

    const page = stream.read();
    expect(page.events.some((event) => event.seq === dialog.seq)).toBe(true);
    expect(page.firstSeq).toBe(dialog.seq);
    expect(stream.status().pendingDialogs).toEqual([
      {
        dialogId: 'dialog-1',
        method: 'confirm',
        seq: dialog.seq,
        at: dialog.at,
      },
    ]);
    expect(stream.status().droppedCritical).toBe(0);
  });

  it('reports losses behind a protected dialog even when it remains the oldest event', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-1',
      method: 'confirm',
      record: { type: 'extension_ui_request', id: 'dialog-1', method: 'confirm' },
    });
    for (let index = 0; index < 512; index += 1) {
      stream.publish(record(index));
    }

    const page = stream.read({ after: 1, limit: 10 });
    expect(page.events.map((event) => event.seq)).toEqual([66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(page.truncated).toBe(true);
    expect(page.lost).toEqual([{ from: 2, to: 65, count: 64, critical: false }]);

    const fromStart = stream.read({ after: 0, limit: 2 });
    expect(fromStart.events.map((event) => event.seq)).toEqual([1, 66]);
    expect(fromStart.truncated).toBe(true);
    expect(fromStart.lost).toEqual(page.lost);
  });

  it('does not resurrect a retired dialog when its retirement event is evicted', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 8,
    });
    stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-retired',
      method: 'confirm',
      record: { type: 'extension_ui_request', id: 'dialog-retired', method: 'confirm' },
    });
    stream.retireDialog('dialog-retired');
    for (let index = 0; index < 20; index += 1) {
      stream.publish(record(index));
    }

    expect(stream.status().pendingDialogs).toEqual([]);
    expect(stream.read().events.some((event) => event.kind === 'dialog_retired')).toBe(false);
  });

  it('retires a dialog from the pending set and keeps the history', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-2',
      method: 'select',
      record: { type: 'extension_ui_request', id: 'dialog-2', method: 'select' },
    });

    stream.retireDialog('dialog-2');

    expect(stream.status().pendingDialogs).toEqual([]);
    expect(stream.read().events.map((event) => event.kind)).toEqual([
      'dialog_requested',
      'dialog_retired',
    ]);
  });

  it('stays bounded when every retained event is a protected dialog', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 4,
      protectedDialogs: 4,
    });

    for (let index = 0; index < 6; index += 1) {
      stream.publish({
        kind: 'dialog_requested',
        dialogId: `dialog-${String(index)}`,
        method: 'confirm',
        record: { type: 'extension_ui_request', id: `dialog-${String(index)}` },
      });
    }

    const status = stream.status();
    expect(status.retained).toBe(4);
    expect(status.dropped).toBe(2);
    expect(status.droppedCritical).toBe(2);
    expect(status.losses).toEqual([{ from: 1, to: 2, count: 2, critical: true }]);
    expect(status.firstSeq).toBe(3);
    expect(stream.read().lost).toEqual([{ from: 1, to: 2, count: 2, critical: true }]);
  });

  it('reports a dialog evicted beyond the protection quota as a critical loss', async () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 2,
    });

    // The third dialog is stored in an ordinary slot because the quota is spent,
    // so the ring may evict it — but a discarded dialog is never an ordinary loss.
    stream.publish(dialog('dialog-1'));
    stream.publish(dialog('dialog-2'));
    stream.publish(dialog('dialog-3'));
    for (let index = 0; index < 6; index += 1) {
      stream.publish(record(index));
    }

    const status = stream.status();
    expect(status.dropped).toBe(1);
    expect(status.droppedCritical).toBe(1);
    expect(status.losses).toEqual([{ from: 3, to: 3, count: 1, critical: true }]);

    const page = stream.read({ after: 0, limit: 20 });
    expect(page.events.map((event) => event.seq)).toEqual([1, 2, 4, 5, 6, 7, 8, 9]);
    expect(page.truncated).toBe(true);
    expect(page.lost).toEqual([{ from: 3, to: 3, count: 1, critical: true }]);

    // A consumer can recognise the dialog it missed: the lost dialog is gone from
    // the pending set rather than reported as still waiting, the loss is critical,
    // and no dialog wait can resolve on it (S6, S7).
    expect(status.pendingDialogs.map((pending) => pending.dialogId)).toEqual([
      'dialog-1',
      'dialog-2',
    ]);
    await expect(
      stream.wait({ since: 3, target: { kind: 'dialog_pending' }, timeoutMs: 0 }),
    ).resolves.toMatchObject({ outcome: 'timeout' });
  });
});

describe('closing the stream', () => {
  it('classifies each range of a mixed eviction batch by its own members', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 16,
      protectedDialogs: 15,
    });
    for (let index = 0; index < 15; index += 1) {
      stream.publish(dialog(`dialog-${String(index)}`));
    }
    stream.publish(record(0)); // seq 16
    stream.publish(record(1)); // seq 17

    // One wave takes the ordinary record at seq 16 and then the protected dialog at
    // seq 1. The dialog is a dialog loss; the record beside it is not (S7, D3).
    const status = stream.status();
    expect(status.dropped).toBe(2);
    expect(status.droppedCritical).toBe(1);
    expect(status.losses).toEqual([
      { from: 1, to: 1, count: 1, critical: true },
      { from: 16, to: 16, count: 1, critical: false },
    ]);
    expect(status.pendingDialogs.map((pending) => pending.dialogId)).not.toContain('dialog-0');
    expect(stream.read().lost).toEqual(status.losses);
  });

  it('does not merge dialog runs across a dropped record', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 17,
      protectedDialogs: 16,
    });
    stream.publish(dialog('first')); // seq 1
    stream.publish(record(0)); // seq 2
    stream.publish(dialog('second')); // seq 3
    for (let seq = 4; seq <= 17; seq += 1) {
      stream.publish(dialog(`filler-${String(seq)}`));
    }
    stream.publish(record(1)); // seq 18

    // The dialog, the record and the dialog all leave together. Two dialog ranges
    // never merge across the ordinary one between them (P2, S7).
    expect(stream.status().losses).toEqual([
      { from: 1, to: 1, count: 1, critical: true },
      { from: 2, to: 2, count: 1, critical: false },
      { from: 3, to: 3, count: 1, critical: true },
    ]);
    expect(stream.status().dropped).toBe(3);
    expect(stream.status().droppedCritical).toBe(2);
  });

  it('classifies a request, retirement, and record in one eviction wave', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 24,
      protectedDialogs: 23,
    });
    stream.publish(dialog('retiring')); // seq 1
    stream.retireDialog('retiring'); // seq 2
    stream.publish(record(0)); // seq 3
    for (let seq = 4; seq <= 24; seq += 1) {
      stream.publish(dialog(`filler-${String(seq)}`));
    }
    stream.publish(dialog('new')); // seq 25

    // The request and its retirement are contiguous dialogs, so they are one
    // critical range; the record beside them is its own ordinary range (P2, S7).
    expect(stream.status().losses).toEqual([
      { from: 1, to: 2, count: 2, critical: true },
      { from: 3, to: 3, count: 1, critical: false },
    ]);
    expect(stream.status().dropped).toBe(3);
    expect(stream.status().droppedCritical).toBe(2);
  });

  it('keeps a retirement critical when it shares a batch with an ordinary record', () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 16,
      protectedDialogs: 15,
    });
    stream.publish(dialog('dialog-a')); // seq 1, protected
    stream.retireDialog('dialog-a'); // seq 2, unprotected
    stream.publish(record(0)); // seq 3, unprotected
    for (let index = 0; index < 13; index += 1) {
      stream.publish(dialog(`filler-${String(index)}`)); // seq 4..16, protected
    }
    stream.publish(dialog('dialog-b')); // seq 17

    // The retirement and the record leave together; only the dialog kind is critical.
    const status = stream.status();
    expect(status.dropped).toBe(2);
    expect(status.droppedCritical).toBe(1);
    expect(status.losses).toEqual([
      { from: 2, to: 2, count: 1, critical: true },
      { from: 3, to: 3, count: 1, critical: false },
    ]);
  });

  it('keeps history readable but refuses new events', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish(record(1));

    stream.close('session stopped');

    expect(stream.closed).toBe(true);
    expect(stream.status().closeReason).toBe('session stopped');
    expect(stream.read().events).toHaveLength(1);
    expect(() => stream.publish(record(2))).toThrow(EventsError);
  });

  it('is idempotent', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.close('first');
    stream.close('second');
    expect(stream.status().closeReason).toBe('first');
  });
});

describe('task observations', () => {
  it('publishes one task event per real transition and stays silent once closed', () => {
    const time = clock();
    const stream = new SessionEventStream({ sessionId: SESSION_ID, now: time.now });

    expect(stream.status().task).toEqual({
      runId: null,
      state: 'none',
      evidence: null,
      terminal: false,
      at: new Date(BASE_MS).toISOString(),
      seq: null,
    });

    // Seq 1 carries the evidence; the `task` event it produces is seq 2.
    stream.publish(record(1));
    const accepted = stream.trackTask('prompt_accepted', 1);
    expect(accepted).toMatchObject({
      runId: 'run-1',
      state: 'accepted',
      evidence: 'prompt_accepted',
      terminal: false,
      seq: 2,
    });
    // The stored observation is the one the caller gets back.
    expect(stream.status().task).toEqual(accepted);

    const tasks = stream.read({ kinds: ['task'] }).events;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      kind: 'task',
      runId: 'run-1',
      state: 'accepted',
      evidence: 'prompt_accepted',
      terminal: false,
      seq: 2,
    });

    time.tick();
    expect(stream.trackTask('child_busy')).toMatchObject({ state: 'running', seq: 3 });
    expect(stream.status().task.at).toBe(new Date(BASE_MS + 1).toISOString());
    expect(stream.read({ kinds: ['task'] }).events).toHaveLength(2);

    // A repeat of the same fact is not a transition, so nothing is published.
    expect(stream.trackTask('child_busy')).toBe(null);
    expect(stream.read({ kinds: ['task'] }).events).toHaveLength(2);

    stream.close('session stopped');
    const failed = stream.trackTask('session_failed');
    expect(failed).toMatchObject({ state: 'failed', terminal: true });
    expect(stream.status().task).toEqual(failed);
    expect(stream.read({ kinds: ['task'] }).events).toHaveLength(2);
  });
});
