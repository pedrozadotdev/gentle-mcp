import { describe, expect, it } from 'vitest';

import { DesktopSequenceTracker } from '../src/desktop/index.js';

describe('DesktopSequenceTracker', () => {
  it('accepts a monotonic stream without reporting a gap', () => {
    const tracker = new DesktopSequenceTracker();

    expect(tracker.lastSeq).toBeNull();
    expect(tracker.accept(12)).toEqual({ kind: 'accepted', seq: 12 });
    expect(tracker.accept(13)).toEqual({ kind: 'accepted', seq: 13 });
    expect(tracker.accept(14)).toEqual({ kind: 'accepted', seq: 14 });

    expect(tracker.lastSeq).toBe(14);
    expect(tracker.desynced).toBe(false);
    expect(tracker.gaps).toBe(0);
  });

  it('reports a gap with the expected and received seq, and desyncs', () => {
    const tracker = new DesktopSequenceTracker();
    tracker.accept(12);

    expect(tracker.accept(15)).toEqual({ kind: 'gap', expected: 13, received: 15 });
    expect(tracker.desynced).toBe(true);
    expect(tracker.gaps).toBe(1);
    expect(tracker.lastSeq).toBe(15);

    // A second gap is counted and still desynced.
    expect(tracker.accept(20)).toEqual({ kind: 'gap', expected: 16, received: 20 });
    expect(tracker.gaps).toBe(2);
    expect(tracker.lastSeq).toBe(20);
  });

  it('treats a repeated seq as a duplicate, not a gap', () => {
    const tracker = new DesktopSequenceTracker();
    tracker.accept(7);

    expect(tracker.accept(7)).toEqual({ kind: 'duplicate', seq: 7 });
    expect(tracker.gaps).toBe(0);
    expect(tracker.desynced).toBe(false);
    expect(tracker.lastSeq).toBe(7);
  });

  it('treats a decreasing seq as out of order and desyncs', () => {
    const tracker = new DesktopSequenceTracker();
    tracker.accept(9);

    expect(tracker.accept(4)).toEqual({ kind: 'out_of_order', expected: 10, received: 4 });
    expect(tracker.desynced).toBe(true);
    // The baseline never moves backwards.
    expect(tracker.lastSeq).toBe(9);
  });

  it('settles a desync with a snapshot baseline and adopts a newer seq', () => {
    const tracker = new DesktopSequenceTracker();
    tracker.accept(12);
    tracker.accept(18);
    expect(tracker.desynced).toBe(true);

    const state = tracker.applySnapshot(20);

    expect(state).toEqual({ lastSeq: 20, desynced: false, gaps: 1 });
    expect(tracker.desynced).toBe(false);
    expect(tracker.lastSeq).toBe(20);
    expect(tracker.accept(21)).toEqual({ kind: 'accepted', seq: 21 });
  });

  it('does not move the baseline backwards when a snapshot is older', () => {
    const tracker = new DesktopSequenceTracker();
    tracker.accept(12);
    tracker.accept(18);

    const state = tracker.applySnapshot(16);

    expect(state.lastSeq).toBe(18);
    expect(state.desynced).toBe(false);
    expect(tracker.accept(19)).toEqual({ kind: 'accepted', seq: 19 });
  });

  it('settles a desync from a snapshot without a seq, keeping the observed baseline', () => {
    const tracker = new DesktopSequenceTracker();
    tracker.accept(12);
    tracker.accept(18);

    const state = tracker.applySnapshot(null);

    expect(state).toEqual({ lastSeq: 18, desynced: false, gaps: 1 });
    expect(tracker.lastSeq).toBe(18);
    expect(tracker.desynced).toBe(false);
  });

  it('starts a new session from an empty baseline', () => {
    const tracker = new DesktopSequenceTracker();
    tracker.accept(3);
    tracker.accept(10);

    expect(tracker.reset()).toEqual({ lastSeq: null, desynced: false, gaps: 0 });
    expect(tracker.accept(1)).toEqual({ kind: 'accepted', seq: 1 });
    expect(tracker.desynced).toBe(false);
  });

  it('rejects a seq that is not a non-negative integer', () => {
    const tracker = new DesktopSequenceTracker();

    for (const seq of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => tracker.accept(seq)).toThrowError(/non-negative integer/);
    }
    expect(tracker.lastSeq).toBeNull();
  });
});
