/**
 * Wait primitives (issue #7, S8-S10).
 *
 * A wait must resolve from retained evidence already in the buffer, from a
 * future event, from a bounded timeout, or from cancellation — and it must say
 * `cursor_lost` when it cannot honestly answer.
 */
import { describe, expect, it } from 'vitest';

import { EventsError } from '../src/events/errors.js';
import { SessionEventStream } from '../src/events/stream.js';
import type { SessionEventPayload } from '../src/events/types.js';

const SESSION_ID = 'session-1';

function record(index: number): SessionEventPayload {
  return { kind: 'child_record', record: { type: 'note', index } };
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
 * Drives the loss history past its bound: capacity 8 with every dialog protected,
 * alternating one dialog with one record so each eviction drops a single event and
 * every drop becomes its own range. Dropped sequence numbers alternate weight, so no
 * two ranges merge: 80 events drop 72 events as 72 ranges, of which the bounded loss
 * history keeps the 32 highest sequence ones, so loss metadata through seq 40 has been
 * forgotten.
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

function exit(): SessionEventPayload {
  return {
    kind: 'process_exit',
    exit: { code: 0, signal: null, at: new Date(0).toISOString() },
    state: 'stopped',
  };
}

describe('wait for a future event', () => {
  it('resolves when a matching event is published', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const pending = stream.wait({
      since: 0,
      target: { kind: 'event_kinds', kinds: ['child_record'] },
      timeoutMs: 1_000,
    });

    stream.publish(record(1));
    const result = await pending;

    expect(result.outcome).toBe('matched');
    expect(result.events.map((event) => event.seq)).toEqual([1]);
    // A wait observes: it reports the caller's cursor, not the match's sequence.
    expect(result.cursor).toBe(0);
    expect(result.status.lastSeq).toBe(1);
    expect(result.lost).toEqual([]);
    expect(result.lostComplete).toBe(true);
  });

  it('collects up to the requested number of matches', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const pending = stream.wait({
      since: 0,
      target: { kind: 'event_kinds', kinds: ['child_record'] },
      limit: 2,
      timeoutMs: 1_000,
    });

    stream.publish(record(1));
    stream.publish(record(2));
    stream.publish(record(3));
    const result = await pending;

    expect(result.outcome).toBe('matched');
    expect(result.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(result.cursor).toBe(0);
  });

  it('reports the cursor it was given so a resume still sees unmatched events', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish(record(1));
    stream.publish(record(2));
    const pending = stream.wait({
      since: 0,
      target: { kind: 'event_kinds', kinds: ['process_exit'] },
      timeoutMs: 1_000,
    });

    const exitEvent = stream.publish(exit());
    const result = await pending;

    expect(result.outcome).toBe('matched');
    expect(result.events.map((event) => event.seq)).toEqual([exitEvent.seq]);
    expect(result.cursor).toBe(0);

    // Resuming from the reported cursor still delivers the events the wait skipped.
    const page = stream.read({ after: result.cursor });
    expect(page.events.map((event) => event.seq)).toEqual([1, 2, exitEvent.seq]);
  });

  it('matches the named lifecycle targets', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const exitWait = stream.wait({
      since: 0,
      target: { kind: 'process_exit' },
      timeoutMs: 1_000,
    });

    stream.publish(exit());
    const result = await exitWait;

    expect(result.outcome).toBe('matched');
    expect(result.events[0]?.kind).toBe('process_exit');
  });

  it('matches a session state transition', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const stateWait = stream.wait({
      since: 0,
      target: { kind: 'session_state', states: ['failed'] },
      timeoutMs: 1_000,
    });

    stream.publish({ kind: 'session_state', state: 'idle', previous: 'busy' });
    stream.publish({ kind: 'session_state', state: 'failed', previous: 'idle' });
    const result = await stateWait;

    expect(result.outcome).toBe('matched');
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.kind).toBe('session_state');
  });
});

describe('wait for an already-pending condition', () => {
  it('returns immediately for a retained match after the cursor', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish(record(1));

    const result = await stream.wait({
      since: 0,
      target: { kind: 'event_kinds', kinds: ['child_record'] },
      timeoutMs: 1_000,
    });

    expect(result.outcome).toBe('matched');
    expect(result.events.map((event) => event.seq)).toEqual([1]);
    // "Immediately" means the wait did not run for its timeout, not that the clock
    // did not tick: a millisecond boundary can fall between the publish and the
    // wait when the suite is under load.
    expect(result.elapsedMs).toBeLessThan(50);
  });

  it('returns immediately for a pending dialog', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-1',
      method: 'confirm',
      record: { type: 'extension_ui_request', id: 'dialog-1', method: 'confirm' },
    });

    const result = await stream.wait({
      since: 0,
      target: { kind: 'dialog_pending' },
      timeoutMs: 1_000,
    });

    expect(result.outcome).toBe('matched');
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.kind).toBe('dialog_requested');
  });

  it('sees a dialog that was already pending when no cursor is given', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-1',
      method: 'confirm',
      record: { type: 'extension_ui_request', id: 'dialog-1', method: 'confirm' },
    });

    const result = await stream.wait({ target: { kind: 'dialog_pending' }, timeoutMs: 25 });

    expect(result.outcome).toBe('matched');
    expect(result.events.map((event) => event.seq)).toEqual([1]);
    expect(stream.status().waiters).toBe(0);
  });

  it('does not resolve for a dialog the caller has already seen', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const dialog = stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-1',
      method: 'confirm',
      record: { type: 'extension_ui_request', id: 'dialog-1', method: 'confirm' },
    });

    const result = await stream.wait({
      since: dialog.seq,
      target: { kind: 'dialog_pending' },
      timeoutMs: 25,
    });

    expect(result.outcome).toBe('timeout');
    expect(result.events).toEqual([]);
  });

  it('does not resolve for a retired dialog', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish({
      kind: 'dialog_requested',
      dialogId: 'dialog-1',
      method: 'confirm',
      record: { type: 'extension_ui_request', id: 'dialog-1', method: 'confirm' },
    });
    stream.retireDialog('dialog-1');

    const result = await stream.wait({
      since: 0,
      target: { kind: 'dialog_pending' },
      timeoutMs: 25,
    });

    expect(result.outcome).toBe('timeout');
  });
});

describe('timeout and cancellation', () => {
  it('reports a timeout with the status the caller may advance to', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish(record(1));

    const result = await stream.wait({
      since: 1,
      target: { kind: 'process_exit' },
      timeoutMs: 20,
    });

    expect(result.outcome).toBe('timeout');
    expect(result.events).toEqual([]);
    expect(result.cursor).toBe(1);
    expect(result.status.lastSeq).toBe(1);
    expect(stream.status().waiters).toBe(0);
  });

  it('resolves a zero-timeout wait without registering it', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const result = await stream.wait({
      since: 0,
      target: { kind: 'process_exit' },
      timeoutMs: 0,
    });

    expect(result.outcome).toBe('timeout');
    expect(stream.status().waiters).toBe(0);
  });

  it('cancels only the observation when its signal aborts', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const controller = new AbortController();
    const pending = stream.wait({
      since: 0,
      target: { kind: 'process_exit' },
      timeoutMs: 1_000,
      signal: controller.signal,
    });

    controller.abort();
    const result = await pending;

    expect(result.outcome).toBe('aborted');
    expect(stream.status().waiters).toBe(0);
    // The stream is untouched: the cancelled observation says nothing about work.
    expect(stream.closed).toBe(false);
    expect(await stream.wait({ since: 0, target: { kind: 'any' }, timeoutMs: 10 })).toMatchObject({
      outcome: 'timeout',
    });
  });

  it('resolves straight away for an already-aborted signal', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const result = await stream.wait({
      since: 0,
      target: { kind: 'process_exit' },
      timeoutMs: 1_000,
      signal: AbortSignal.abort(),
    });

    expect(result.outcome).toBe('aborted');
  });

  it('retires pending waits when the stream closes', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    const pending = stream.wait({
      since: 0,
      target: { kind: 'process_exit' },
      timeoutMs: 1_000,
    });

    stream.close('session stopped');
    const result = await pending;

    expect(result.outcome).toBe('closed');
    expect(result.status.closed).toBe(true);
  });
});

describe('cursor loss is explicit', () => {
  it('answers cursor_lost when the cursor predates retained history', async () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 0,
    });
    for (let index = 0; index < 30; index += 1) {
      stream.publish(record(index));
    }

    const result = await stream.wait({
      since: 0,
      target: { kind: 'process_exit' },
      timeoutMs: 50,
    });

    expect(result.outcome).toBe('cursor_lost');
    expect(result.lost.length).toBeGreaterThan(0);
    expect(result.events).toEqual([]);
    expect(stream.status().dropped).toBeGreaterThan(0);
  });

  it('answers cursor_lost for dropped events behind a retained protected dialog', async () => {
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

    const result = await stream.wait({
      since: 1,
      target: { kind: 'process_exit' },
      timeoutMs: 50,
    });

    expect(result.outcome).toBe('cursor_lost');
    expect(result.lost).toEqual([{ from: 2, to: 65, count: 64, critical: false }]);
  });

  it('does not match a dialog after its retirement event has been evicted', async () => {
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

    const result = await stream.wait({
      since: 0,
      target: { kind: 'dialog_pending' },
      timeoutMs: 50,
    });

    expect(result.outcome).toBe('cursor_lost');
    expect(result.events).toEqual([]);
    expect(result.status.pendingDialogs).toEqual([]);
  });

  it('reports an old wait cursor as incomplete once the forgotten region passes it', async () => {
    const stream = overrunLossHistory();
    for (let index = 40; index < 240; index += 1) {
      if (!stream.read({ after: 40 }).lostComplete) {
        break;
      }
      stream.publish(dialog(`dialog-${String(index)}`));
      stream.publish(record(index));
    }

    const result = await stream.wait({
      since: 40,
      target: { kind: 'process_exit' },
      timeoutMs: 0,
    });

    expect(result.outcome).toBe('cursor_lost');
    expect(result.lostComplete).toBe(false);
    expect(result.status.lossesComplete).toBe(false);
    const froms = result.lost.map((range) => range.from);
    expect(froms).toEqual([...froms].sort((left, right) => left - right));
    expect(result.lost[0]?.from ?? 0).toBeGreaterThan(41);
  });

  it('answers cursor_lost when the range a wait depended on is evicted', async () => {
    const stream = new SessionEventStream({
      sessionId: SESSION_ID,
      capacity: 8,
      protectedDialogs: 0,
      now: () => 0,
    });
    stream.publish(record(0));
    const since = stream.lastSeq;
    const pending = stream.wait({
      since,
      target: { kind: 'process_exit' },
      timeoutMs: 1_000,
    });

    for (let index = 0; index < 30; index += 1) {
      stream.publish(record(index));
    }
    const result = await pending;

    expect(result.outcome).toBe('cursor_lost');
    expect(result.lost[0]?.from).toBeLessThanOrEqual(since + 1);
    expect(stream.status().waiters).toBe(0);
  });

  it('does not answer cursor_lost when the cursor is inside retained history', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });
    stream.publish(record(1));

    const result = await stream.wait({
      since: 1,
      target: { kind: 'process_exit' },
      timeoutMs: 20,
    });

    expect(result.outcome).toBe('timeout');
    expect(result.lost).toEqual([]);
    expect(result.lostComplete).toBe(true);
  });

  it('marks a cursor inside the forgotten region as an incomplete loss list', async () => {
    const stream = overrunLossHistory();

    // 0 predates every range; 10 sits inside the forgotten region (through seq 33).
    for (const since of [0, 10]) {
      const result = await stream.wait({
        since,
        target: { kind: 'process_exit' },
        timeoutMs: 50,
      });

      expect(result.outcome).toBe('cursor_lost');
      expect(result.cursor).toBe(since);
      expect(result.lostComplete).toBe(false);
      expect(result.status.lossesComplete).toBe(false);
      expect(result.lost.length).toBeGreaterThan(0);
      expect(result.lost[0]?.from ?? 0).toBeGreaterThan(since + 1);
    }
  });

  it('keeps a recent cursor complete while still reporting the ranges after it', async () => {
    const stream = overrunLossHistory();
    const since = 40;

    const result = await stream.wait({
      since,
      target: { kind: 'process_exit' },
      timeoutMs: 50,
    });

    expect(result.outcome).toBe('cursor_lost');
    expect(result.lostComplete).toBe(true);
    expect(result.lost).toEqual(stream.status().losses.filter((range) => range.to > since));
    expect(result.lost.length).toBeGreaterThan(0);

    const upToDate = await stream.wait({
      since: stream.lastSeq,
      target: { kind: 'process_exit' },
      timeoutMs: 0,
    });
    expect(upToDate.outcome).toBe('timeout');
    expect(upToDate.lost).toEqual([]);
    expect(upToDate.lostComplete).toBe(true);
  });

  it('reports the ranges behind a forgotten boundary in sequence order', async () => {
    const stream = overrunLossHistory();

    // 10 sits inside the region the bounded loss history gave up on (seq 1 through 40),
    // so the wait must not present its remaining ranges as the whole gap. 40 is that
    // boundary's highest forgotten sequence number, which the caller has already seen.
    for (const [since, lostComplete] of [
      [10, false],
      [40, true],
    ] as const) {
      const result = await stream.wait({
        since,
        target: { kind: 'process_exit' },
        timeoutMs: 50,
      });

      expect(result.outcome).toBe('cursor_lost');
      expect(result.cursor).toBe(since);
      expect(result.lostComplete).toBe(lostComplete);
      expect(result.lost.length).toBeGreaterThan(0);
      // Ascending by construction: the wait orders `lost` itself rather than trusting
      // the eviction order the history was recorded in (S4, S7).
      expect(result.lost).toEqual([...result.lost].sort((left, right) => left.from - right.from));
      for (const [index, range] of result.lost.entries()) {
        expect(range.count).toBe(range.to - range.from + 1);
        const previous = index === 0 ? null : (result.lost[index - 1] ?? null);
        if (previous !== null) {
          expect(range.from).toBeGreaterThan(previous.to);
        }
      }
    }
  });
});

describe('wait admission', () => {
  it('refuses an invalid query with a typed error', () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });

    expect(() => stream.wait({ since: -1, target: { kind: 'any' } })).toThrow(EventsError);
    expect(() => stream.wait({ target: { kind: 'any' }, limit: 0 })).toThrow(EventsError);
    expect(() => stream.wait({ target: { kind: 'any' }, timeoutMs: Number.NaN })).toThrow(
      EventsError,
    );
  });

  it('refuses a timeout longer than setTimeout can honour', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID });

    // Node clamps anything above the maximum to 1 ms, so a longer wait would be
    // reported as an immediate timeout the caller never asked for.
    expect(() =>
      stream.wait({ since: 0, target: { kind: 'any' }, timeoutMs: 2_147_483_648 }),
    ).toThrow(EventsError);
    expect(() =>
      stream.wait({ since: 0, target: { kind: 'any' }, timeoutMs: 2_147_483_648 }),
    ).toThrow(/at most 2147483647/);

    const registered = stream.wait({
      since: 0,
      target: { kind: 'any' },
      timeoutMs: 2_147_483_647,
    });
    expect(stream.status().waiters).toBe(1);

    stream.close('released by the test');
    await expect(registered).resolves.toMatchObject({ outcome: 'closed' });
  });

  it('refuses more concurrent waits than its bound', async () => {
    const stream = new SessionEventStream({ sessionId: SESSION_ID, maxWaiters: 1 });
    const first = stream.wait({
      since: 0,
      target: { kind: 'process_exit' },
      timeoutMs: 1_000,
    });

    expect(() =>
      stream.wait({ since: 0, target: { kind: 'process_exit' }, timeoutMs: 1_000 }),
    ).toThrow(EventsError);
    expect(stream.status().waiters).toBe(1);

    stream.close('done');
    await expect(first).resolves.toMatchObject({ outcome: 'closed' });
  });
});
