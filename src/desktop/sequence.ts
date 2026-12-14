/**
 * Sequence tracking for the `session_snapshot` event stream.
 *
 * `docs/protocols.md:336` freezes the guarantee: events "carry a monotonic `seq`
 * and never precede the response of the request that caused them". This module
 * is the pure state machine that turns that stream into three verdicts — accepted,
 * duplicate, or lost data — so the client can report a gap instead of silently
 * stitching a broken view together (`docs/protocols.md:449`).
 *
 * A sequence baseline is per session and per lifetime: {@link applySnapshot}
 * settles a desynchronisation with the state a fresh snapshot proves, and
 * {@link reset} starts a new stream after a `switch_session`.
 */

/** The observable state of one stream. */
export interface DesktopSequenceState {
  /** The highest accepted `seq`, or `null` before the first event. */
  readonly lastSeq: number | null;
  /** True while events are known to be missing and no resync settled them. */
  readonly desynced: boolean;
  /** How many gaps were observed since the last reset. */
  readonly gaps: number;
}

/** What one incoming `seq` meant for the stream. */
export type DesktopSequenceVerdict =
  | { readonly kind: 'accepted'; readonly seq: number }
  | { readonly kind: 'duplicate'; readonly seq: number }
  | { readonly kind: 'out_of_order'; readonly expected: number; readonly received: number }
  | { readonly kind: 'gap'; readonly expected: number; readonly received: number };

function requireSeq(seq: number): number {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new TypeError(`seq must be a non-negative integer, received ${JSON.stringify(seq)}`);
  }
  return seq;
}

/** Tracks the monotonic `seq` of one session's event stream. */
export class DesktopSequenceTracker {
  #lastSeq: number | null = null;
  #desynced = false;
  #gaps = 0;

  /** The highest accepted `seq`, or `null`. */
  get lastSeq(): number | null {
    return this.#lastSeq;
  }

  /** True while a gap or an out-of-order event is unsettled. */
  get desynced(): boolean {
    return this.#desynced;
  }

  /** How many gaps were observed since the last reset. */
  get gaps(): number {
    return this.#gaps;
  }

  /** The whole state, as one immutable value. */
  get state(): DesktopSequenceState {
    return { lastSeq: this.#lastSeq, desynced: this.#desynced, gaps: this.#gaps };
  }

  /**
   * Classifies one incoming `seq`.
   *
   * A gap is not repaired here: the baseline advances to the received value so a
   * later event is judged against what was actually seen, and `desynced` stays
   * true until {@link applySnapshot} proves a new baseline.
   */
  accept(seq: number): DesktopSequenceVerdict {
    requireSeq(seq);

    if (this.#lastSeq === null) {
      this.#lastSeq = seq;
      return { kind: 'accepted', seq };
    }

    const expected = this.#lastSeq + 1;
    if (seq === this.#lastSeq) {
      return { kind: 'duplicate', seq };
    }
    if (seq < this.#lastSeq) {
      this.#desynced = true;
      return { kind: 'out_of_order', expected, received: seq };
    }
    if (seq > expected) {
      this.#gaps += 1;
      this.#desynced = true;
      this.#lastSeq = seq;
      return { kind: 'gap', expected, received: seq };
    }

    this.#lastSeq = seq;
    return { kind: 'accepted', seq };
  }

  /**
   * Settles the stream against a fresh snapshot.
   *
   * A numeric `seq` on the snapshot becomes the baseline when it is newer than
   * what was observed; without one the highest observed value is kept, because
   * the snapshot is authoritative about state, not about stream position.
   */
  applySnapshot(seq: number | null): DesktopSequenceState {
    if (seq !== null) {
      requireSeq(seq);
      if (this.#lastSeq === null || seq > this.#lastSeq) {
        this.#lastSeq = seq;
      }
    }
    this.#desynced = false;
    return this.state;
  }

  /** Forgets the stream (a new session starts its own sequence). */
  reset(): DesktopSequenceState {
    this.#lastSeq = null;
    this.#desynced = false;
    this.#gaps = 0;
    return this.state;
  }
}
