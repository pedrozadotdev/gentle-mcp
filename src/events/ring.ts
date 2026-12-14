/**
 * The bounded, ordered history of one session's stream.
 *
 * The ring holds the most recent `capacity` events in sequence order. It never
 * grows past that bound (S7), and when it must drop something it reports exactly
 * what it dropped so the stream can account for it as one loss range.
 *
 * Dialog events are protected from eviction while fewer than `maxProtected`
 * dialog events are retained (D3): a dialog request is never discarded to make
 * room for an ordinary event (S6). When every retained event is protected the
 * ring still stays bounded and reports the eviction as critical.
 */
import { EventsError } from './errors.js';
import type { SessionEvent } from './types.js';

/** One retained event plus the reason it may not be evicted. */
interface RingSlot {
  readonly event: SessionEvent;
  readonly protectedSlot: boolean;
}

/**
 * What one {@link EventRing.reserve} call removed.
 *
 * It carries no criticality flag on purpose. Whether losing an event is critical is
 * a fact about the event itself — a dialog of either kind is, an ordinary record is
 * not — so the stream classifies each contiguous run from its members. A batch-level
 * flag would make one protected dialog taken with ordinary records report the
 * records as dialog losses too (S7, D3).
 */
export interface RingEviction {
  readonly events: readonly SessionEvent[];
}

/**
 * A fixed-capacity, ordered event ring.
 *
 * It is deliberately dumb: it knows capacity, order, and protection, and nothing
 * about cursors, waiters, or loss records. Those are the stream's accounting.
 */
export class EventRing {
  readonly capacity: number;
  readonly maxProtected: number;
  #slots: RingSlot[] = [];
  #protectedCount = 0;

  constructor(capacity: number, maxProtected: number) {
    this.capacity = capacity;
    this.maxProtected = maxProtected;
  }

  get size(): number {
    return this.#slots.length;
  }

  get protectedCount(): number {
    return this.#protectedCount;
  }

  /** The oldest retained sequence number, or `null` when nothing is retained. */
  get firstSeq(): number | null {
    return this.#slots[0]?.event.seq ?? null;
  }

  /** The newest retained sequence number, or `null` when nothing is retained. */
  get lastSeq(): number | null {
    return this.#slots.at(-1)?.event.seq ?? null;
  }

  /** Every retained event, oldest first. Callers must not mutate the result. */
  all(): readonly SessionEvent[] {
    return this.#slots.map((slot) => slot.event);
  }

  /** The retained events whose sequence number is greater than `after`. */
  since(after: number): readonly SessionEvent[] {
    const events: SessionEvent[] = [];
    for (const slot of this.#slots) {
      if (slot.event.seq > after) {
        events.push(slot.event);
      }
    }
    return events;
  }

  /**
   * Frees `slots` places, evicting the oldest events.
   *
   * Eviction is batched — one wave is at least `slots` and at least an eighth of
   * the capacity — so a sustained overflow produces loss records at a readable
   * rate instead of one per evicted event. Each wave prefers unprotected slots;
   * only when nothing else can be evicted does it take a protected dialog slot,
   * and it says so (D3).
   */
  reserve(slots: number): readonly RingEviction[] {
    const evictions: RingEviction[] = [];
    const wave = Math.max(1, Math.ceil(this.capacity / 8));
    while (this.#slots.length + slots > this.capacity) {
      const eviction = this.#evict(wave);
      if (eviction.events.length === 0) {
        break;
      }
      evictions.push(eviction);
    }
    return evictions;
  }

  /**
   * Appends one event, after the caller reserved room with
   * {@link EventRing.reserve}.
   *
   * A push into a full ring is a programming error, not a recoverable state: the
   * ring cannot both keep its bound and take the event, and evicting on its own
   * would drop an event nobody accounted for — including a protected dialog, which
   * would then be missing from the loss history. It refuses instead, so the bound
   * and the accounting can never disagree (S7, D3).
   */
  push(event: SessionEvent, options: { readonly protect?: boolean } = {}): void {
    if (this.#slots.length >= this.capacity) {
      throw new EventsError(
        'invalid_bound',
        `EventRing.push needs a reserved slot: ${String(this.#slots.length)} events retained at capacity ${String(this.capacity)}`,
      );
    }
    const protect = options.protect === true && this.#protectedCount < this.maxProtected;
    if (protect) {
      this.#protectedCount += 1;
    }
    this.#slots.push({ event, protectedSlot: protect });
  }

  /** Removes one batch, unprotected slots first, and reports what it took. */
  #evict(count: number): RingEviction {
    const events: SessionEvent[] = [];
    for (let index = 0; index < count; index += 1) {
      const victim = this.#pickVictim();
      if (victim < 0) {
        break;
      }
      const [slot] = this.#slots.splice(victim, 1);
      if (slot === undefined) {
        break;
      }
      if (slot.protectedSlot) {
        this.#protectedCount -= 1;
      }
      events.push(slot.event);
    }
    return { events };
  }

  /** The oldest unprotected index, falling back to the oldest slot. */
  #pickVictim(): number {
    if (this.#slots.length === 0) {
      return -1;
    }
    for (let index = 0; index < this.#slots.length; index += 1) {
      if (this.#slots[index]?.protectedSlot !== true) {
        return index;
      }
    }
    return 0;
  }
}
