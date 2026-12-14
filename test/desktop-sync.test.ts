import { describe, expect, it } from 'vitest';

import {
  DesktopRpcError,
  type DesktopClientEvent,
  type DesktopRpcClient,
} from '../src/desktop/index.js';
import {
  DEFAULT_MAX_RESYNC_ATTEMPTS,
  DesktopSequenceSync,
  attachDesktopEvents,
  type DesktopSyncSource,
} from '../src/events/desktop-sync.js';
import { createSessionEventStream, type SessionEventStream } from '../src/events/stream.js';
import type { SessionEvent } from '../src/events/types.js';

/** A fixed clock origin, so every `at` in these tests is deterministic. */
const CLOCK_ORIGIN_MS = 1_700_000_000_000;

/** Lets every queued microtask run, so a settled attempt has published. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** The part of a promise a test settles by hand. */
interface PendingResync {
  resolve(value: { readonly seq: number | null }): void;
  reject(error: unknown): void;
}

/**
 * A hand-written `DesktopSyncSource`: it records every `resync()` call and never
 * answers on its own, so a test can hold one request open and observe the
 * bridge's single-flight behaviour. Nothing here spawns a child.
 */
class FakeDesktopSyncSource implements DesktopSyncSource {
  readonly calls: PendingResync[] = [];
  readonly sequence: DesktopSyncSource['sequence'] = { desynced: false, lastSeq: null };

  #handler: ((event: DesktopClientEvent) => void) | null = null;
  #inFlight = 0;
  #peakInFlight = 0;

  /** True while the bridge is subscribed. */
  get listening(): boolean {
    return this.#handler !== null;
  }

  /** How many `resync()` calls the bridge made. */
  get callCount(): number {
    return this.calls.length;
  }

  /** The most `resync()` calls that were ever outstanding at the same time. */
  get peakInFlight(): number {
    return this.#peakInFlight;
  }

  subscribe(handler: (event: DesktopClientEvent) => void): () => void {
    this.#handler = handler;
    return () => {
      if (this.#handler === handler) {
        this.#handler = null;
      }
    };
  }

  resync(): Promise<{ readonly seq: number | null }> {
    this.#inFlight += 1;
    this.#peakInFlight = Math.max(this.#peakInFlight, this.#inFlight);
    return new Promise<{ readonly seq: number | null }>((resolve, reject) => {
      this.calls.push({
        resolve: (value) => {
          this.#inFlight -= 1;
          resolve(value);
        },
        reject: (error) => {
          this.#inFlight -= 1;
          reject(error);
        },
      });
    });
  }

  /** Delivers one client observation to the bridge, as the client's fan-out does. */
  emit(event: DesktopClientEvent): void {
    this.#handler?.(event);
  }

  /** Settles call `index` with a snapshot carrying `seq`. */
  succeed(index: number, seq: number | null): void {
    this.#call(index).resolve({ seq });
  }

  /** Rejects call `index` with `error`. */
  fail(index: number, error: unknown): void {
    this.#call(index).reject(error);
  }

  #call(index: number): PendingResync {
    const call = this.calls[index];
    if (call === undefined) {
      throw new Error(`the bridge made no resync call at index ${String(index)}`);
    }
    return call;
  }
}

interface Harness {
  readonly stream: SessionEventStream;
  readonly source: FakeDesktopSyncSource;
  readonly sync: DesktopSequenceSync;
  readonly detach: () => void;
}

function createHarness(options: { readonly maxResyncAttempts?: number } = {}): Harness {
  let clock = CLOCK_ORIGIN_MS;
  const stream = createSessionEventStream({
    sessionId: 'session-desktop',
    // One tick per read, so ordering assertions never depend on the wall clock.
    now: () => {
      clock += 1_000;
      return clock;
    },
  });
  const source = new FakeDesktopSyncSource();
  const sync = new DesktopSequenceSync(stream, source, options);
  return { stream, source, sync, detach: sync.attach() };
}

/** A retained event observation, as the client would report one. */
function desktopEvent(seq: number, name = 'config_changed', known = true): DesktopClientEvent {
  return { kind: 'event', event: { kind: 'event', seq, event: name, data: { seq } }, known };
}

/** A tracker gap verdict, as the client reports it before the event it explains. */
function gap(expected: number, received: number): DesktopClientEvent {
  return { kind: 'sequence_gap', expected, received };
}

/** The client's baseline-settled diagnostic, which follows a successful snapshot. */
function settled(lastSeq: number | null, gaps = 1): DesktopClientEvent {
  return { kind: 'desync_settled', state: { lastSeq, desynced: false, gaps } };
}

/** Every retained event, in stream order. */
function retained(stream: SessionEventStream): readonly SessionEvent[] {
  return stream.read({ after: 0, limit: 512 }).events;
}

/** The kind of every retained event, for order assertions. */
function kinds(stream: SessionEventStream): readonly string[] {
  return retained(stream).map((event) => event.kind);
}

/** Every `desktop_resync` outcome the stream recorded, in publish order. */
function resyncOutcomes(stream: SessionEventStream): readonly string[] {
  return retained(stream).flatMap((event) =>
    event.kind === 'desktop_resync' ? [event.outcome] : [],
  );
}

/**
 * Runs one attempt that rejects with `rejection` and returns the
 * `desktop_resync` event the bridge published for it.
 */
async function rejectedAttempt(rejection: unknown): Promise<SessionEvent> {
  const { stream, source, detach } = createHarness();
  source.emit(gap(2, 5));
  source.fail(0, rejection);
  await flush();
  const published = retained(stream).find((event) => event.kind === 'desktop_resync');
  detach();
  if (published === undefined) {
    throw new Error('the bridge published no desktop_resync for a rejected attempt');
  }
  return published;
}

/**
 * Settles one outstanding request only after the bridge was stopped.
 *
 * `stop` ends the bridge or its stream while the request is still open, and
 * `settle` delivers the answer afterwards. The `flush()` turn is what makes an
 * escaped rejection observable: an unhandled one fails the test run.
 */
async function answerAfterStop(
  stop: (harness: Harness) => void,
  settle: (source: FakeDesktopSyncSource) => void,
): Promise<Harness> {
  const harness = createHarness();
  harness.source.emit(gap(5, 9));
  expect(harness.source.callCount).toBe(1);
  stop(harness);
  settle(harness.source);
  await flush();
  return harness;
}

/** Asserts a late answer published nothing beyond the gap it answered. */
function expectSilent(harness: Harness): void {
  expect(kinds(harness.stream)).toEqual(['desktop_sequence_gap']);
  expect(harness.stream.lastSeq).toBe(1);
  expect(harness.source.callCount).toBe(1);
  const page = harness.stream.read({ after: 0 });
  expect(page.events).toHaveLength(1);
  expect(page.truncated).toBe(false);
  expect(page.lost).toEqual([]);
  expect(page.status).toMatchObject({ retained: 1, lastSeq: 1, dropped: 0 });
}

describe('DesktopSequenceSync observations', () => {
  it('maps a client event to one desktop_event, keeping known and its payload', () => {
    const { stream, source, detach } = createHarness();

    source.emit(desktopEvent(3, 'config_changed'));
    source.emit({
      kind: 'event',
      event: { kind: 'event', seq: 4, event: 'telemetry_changed', data: { level: 2 } },
      known: false,
    });
    detach();

    expect(retained(stream)).toEqual([
      {
        kind: 'desktop_event',
        event: 'config_changed',
        known: true,
        data: { seq: 3 },
        seq: 1,
        at: expect.any(String),
      },
      {
        kind: 'desktop_event',
        event: 'telemetry_changed',
        known: false,
        data: { level: 2 },
        seq: 2,
        at: expect.any(String),
      },
    ]);
  });

  it('publishes a gap and keeps one resync in flight while it coalesces more gaps', async () => {
    const { stream, source, detach } = createHarness();

    source.emit(gap(5, 9));
    // The gap is published before the request is made (S14).
    expect(retained(stream)).toEqual([
      { kind: 'desktop_sequence_gap', expected: 5, received: 9, seq: 1, at: expect.any(String) },
    ]);
    expect(source.callCount).toBe(1);

    // Two more gaps while that request is open: each is published, and neither
    // starts a parallel request.
    source.emit(gap(9, 12));
    source.emit(gap(12, 15));
    expect(kinds(stream)).toEqual([
      'desktop_sequence_gap',
      'desktop_sequence_gap',
      'desktop_sequence_gap',
    ]);
    expect(source.callCount).toBe(1);
    expect(source.peakInFlight).toBe(1);

    source.succeed(0, 15);
    await flush();

    // The coalesced gaps become exactly one follow-up attempt, never a parallel one.
    expect(source.peakInFlight).toBe(1);
    expect(source.callCount).toBe(2);
    source.succeed(1, 15);
    await flush();
    expect(source.callCount).toBe(2);
    expect(source.peakInFlight).toBe(1);
    detach();
  });

  it('publishes an applied resync with the snapshot baseline and keeps the stream monotonic', async () => {
    const { stream, source, detach } = createHarness();

    source.emit(desktopEvent(1));
    source.emit(gap(2, 4));
    // The real client settles its baseline, then resolves resync with the snapshot.
    source.emit(settled(42));
    source.succeed(0, 42);
    await flush();
    detach();

    const events = retained(stream);
    expect(events.map((event) => event.kind)).toEqual([
      'desktop_event',
      'desktop_sequence_gap',
      'desktop_resync',
    ]);
    // S3: the stream assigns its own `seq` once, at publish time, so the stored
    // order stays dense and monotonic whatever the snapshot reported.
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    // S14: the client's `session_snapshot` baseline is stored beside it, under the
    // name that cannot collide with the stream's own sequence.
    expect(events[2]).toMatchObject({
      kind: 'desktop_resync',
      outcome: 'applied',
      requested: true,
      snapshotSeq: 42,
      error: null,
    });
  });

  it('reports a snapshot without a seq as failed and never as a proven baseline', async () => {
    const { stream, source, detach } = createHarness();

    // Three answers with `seq: null` spend the whole budget: the snapshot was
    // authoritative about state, not about position, so no baseline was proven.
    for (let attempt = 0; attempt < DEFAULT_MAX_RESYNC_ATTEMPTS; attempt += 1) {
      source.emit(gap(attempt + 2, attempt + 4));
      source.succeed(attempt, null);
      await flush();
    }
    expect(source.callCount).toBe(3);

    // Nothing reset the budget, so a fourth gap is published and requests no
    // further snapshot instead of being reported as recovered.
    source.emit(gap(8, 10));
    await flush();
    expect(source.callCount).toBe(3);

    const resyncs = retained(stream).filter((event) => event.kind === 'desktop_resync');
    expect(resyncs).toHaveLength(DEFAULT_MAX_RESYNC_ATTEMPTS);
    for (const event of resyncs) {
      expect(event).toMatchObject({
        kind: 'desktop_resync',
        outcome: 'failed',
        requested: true,
        snapshotSeq: null,
        error: {
          code: 'snapshot_without_seq',
          message: 'the snapshot carried no seq, so no baseline was proven',
        },
      });
    }
    expect(retained(stream).at(-1)).toMatchObject({
      kind: 'desktop_sequence_gap',
      expected: 8,
      received: 10,
    });
    detach();
  });

  it('reports an unadvertised get_snapshot as unsupported and never closes the gap', async () => {
    const { stream, source, detach } = createHarness();

    source.emit(gap(2, 5));
    source.fail(
      0,
      new DesktopRpcError({
        code: 'unsupported_method',
        message: "get_snapshot is not advertised by this session's capabilities",
      }),
    );
    await flush();
    detach();

    // The gap is still on the stream and the outcome says no resync was
    // possible, so nothing reports the gap as closed (S15).
    expect(kinds(stream)).toEqual(['desktop_sequence_gap', 'desktop_resync']);
    expect(retained(stream)[1]).toMatchObject({
      outcome: 'unsupported',
      requested: true,
      snapshotSeq: null,
      error: { code: 'unsupported_method' },
    });
  });

  it('reports a capabilities_unavailable refusal as failed, not as unsupported', async () => {
    const { stream, source, detach } = createHarness();

    // `capabilities_unavailable` is the client's local refusal because discovery
    // has not run: it proves nothing about what the session advertises, so the
    // attempt is `failed` and keeps the code the client reported (S15).
    source.emit(gap(2, 5));
    source.fail(
      0,
      new DesktopRpcError({
        code: 'capabilities_unavailable',
        message: 'capabilities must be discovered before calling get_snapshot (state: unknown)',
      }),
    );
    await flush();
    detach();

    expect(kinds(stream)).toEqual(['desktop_sequence_gap', 'desktop_resync']);
    expect(retained(stream)[1]).toMatchObject({
      outcome: 'failed',
      requested: true,
      snapshotSeq: null,
      error: { code: 'capabilities_unavailable' },
    });
  });

  it('publishes a failed resync with its code and stops after the bounded attempts', async () => {
    const { stream, source, sync, detach } = createHarness();
    expect(sync.maxResyncAttempts).toBe(DEFAULT_MAX_RESYNC_ATTEMPTS);

    // A typed client failure keeps the code the client reported.
    source.emit(gap(2, 4));
    source.fail(
      0,
      new DesktopRpcError({ code: 'request_timeout', message: 'no desktop reply within 1000ms' }),
    );
    await flush();
    // Two attempts rejected with something that is not a client error: the code
    // stays `unknown` instead of borrowing one nobody observed.
    source.emit(gap(4, 6));
    source.fail(1, new Error('transport went away'));
    await flush();
    source.emit(gap(6, 8));
    source.fail(2, new Error('transport went away'));
    await flush();
    expect(source.callCount).toBe(3);

    // The budget is spent: a further gap is published and never silently closed,
    // and no further snapshot is requested.
    source.emit(gap(8, 10));
    await flush();
    expect(source.callCount).toBe(3);

    const events = retained(stream);
    expect(events.filter((event) => event.kind === 'desktop_resync')).toHaveLength(3);
    expect(events[1]).toMatchObject({
      outcome: 'failed',
      requested: true,
      error: { code: 'request_timeout' },
    });
    expect(events[3]).toMatchObject({ outcome: 'failed', error: { code: 'unknown' } });
    expect(events[5]).toMatchObject({ outcome: 'failed', error: { code: 'unknown' } });
    expect(events.at(-1)).toMatchObject({
      kind: 'desktop_sequence_gap',
      expected: 8,
      received: 10,
    });
    detach();
  });

  it('resets the attempt budget when the client settles a baseline', async () => {
    const { stream, source, detach } = createHarness({ maxResyncAttempts: 2 });

    source.emit(gap(2, 4));
    source.fail(0, new DesktopRpcError({ code: 'internal_error', message: 'snapshot failed' }));
    await flush();
    source.emit(gap(4, 6));
    source.fail(1, new DesktopRpcError({ code: 'internal_error', message: 'snapshot failed' }));
    await flush();
    expect(source.callCount).toBe(2);

    // The budget is spent, so the next gap is reported only.
    source.emit(gap(6, 8));
    expect(source.callCount).toBe(2);

    // `desync_settled` is the client's proof that a snapshot became the baseline.
    source.emit(settled(8));
    source.emit(gap(8, 10));
    expect(source.callCount).toBe(3);

    source.succeed(2, 10);
    await flush();
    detach();

    expect(retained(stream).filter((event) => event.kind === 'desktop_resync')).toHaveLength(3);
  });

  it('gives the budget back when a snapshot with a numeric seq becomes the baseline', async () => {
    const { stream, source, detach } = createHarness({ maxResyncAttempts: 2 });

    source.emit(gap(2, 4));
    source.fail(0, new DesktopRpcError({ code: 'internal_error', message: 'snapshot failed' }));
    await flush();

    // The second attempt proves a baseline, which is what earns the budget back.
    source.emit(gap(4, 6));
    source.succeed(1, 6);
    await flush();

    // A numeric `seq` alone resets the budget; no `desync_settled` diagnostic is
    // needed for the next gap to get a fresh attempt.
    source.emit(gap(6, 8));
    expect(source.callCount).toBe(3);
    source.succeed(2, 8);
    await flush();
    detach();

    const resyncs = retained(stream).filter((event) => event.kind === 'desktop_resync');
    expect(resyncs).toHaveLength(3);
    expect(resyncs[1]).toMatchObject({
      outcome: 'applied',
      requested: true,
      snapshotSeq: 6,
      error: null,
    });
    expect(resyncs[2]).toMatchObject({
      outcome: 'applied',
      requested: true,
      snapshotSeq: 8,
      error: null,
    });
  });

  it('stops publishing after detach and does not throw into a closed stream', async () => {
    const { stream, source, sync, detach } = createHarness();

    source.emit(desktopEvent(1));
    source.emit(gap(1, 3));
    expect(source.callCount).toBe(1);

    detach();
    expect(sync.closed).toBe(false);
    expect(source.listening).toBe(false);

    // Recovery that was in flight when the caller detached resolves to silence,
    // and the coalesced follow-up is not started.
    source.emit(gap(3, 7));
    source.succeed(0, 3);
    await flush();
    expect(kinds(stream)).toEqual(['desktop_event', 'desktop_sequence_gap']);
    expect(source.callCount).toBe(1);

    // Detach is idempotent and never throws.
    expect(() => {
      detach();
    }).not.toThrow();

    // `close()` is the same terminal state for an owner that did not keep the
    // detach function.
    const owned = createHarness();
    owned.sync.close();
    expect(owned.sync.closed).toBe(true);
    expect(owned.source.listening).toBe(false);
    expect(() => {
      owned.sync.close();
      owned.source.emit(desktopEvent(4));
    }).not.toThrow();
    expect(retained(owned.stream)).toHaveLength(0);

    // A closed stream is a fact, not a fault: the observation is dropped, and a
    // gap requests nothing because its outcome could not be recorded.
    const stream2 = createSessionEventStream({
      sessionId: 'session-closed',
      now: () => CLOCK_ORIGIN_MS,
    });
    const source2 = new FakeDesktopSyncSource();
    const detach2 = attachDesktopEvents(stream2, source2);
    stream2.close('session ended');
    expect(() => {
      source2.emit(desktopEvent(2));
      source2.emit(gap(2, 5));
    }).not.toThrow();
    expect(retained(stream2)).toHaveLength(0);
    expect(source2.callCount).toBe(0);
    detach2();
  });

  it('accepts a real DesktopRpcClient where a DesktopSyncSource is required', () => {
    // Type-level only: this assignment is what `tsc` checks, and no client is
    // constructed and no child is spawned.
    const asSource = (client: DesktopRpcClient): DesktopSyncSource => client;
    expect(typeof asSource).toBe('function');
  });
});

describe('DesktopSequenceSync recovery properties', () => {
  it('starts exactly one resync for ten gaps delivered while one request is outstanding', async () => {
    const { stream, source, detach } = createHarness();

    for (let index = 0; index < 10; index += 1) {
      source.emit(gap(2 + index, 4 + index));
    }

    // Each gap is still its own observation, in the client's order (S3).
    expect(kinds(stream)).toEqual(Array.from({ length: 10 }, () => 'desktop_sequence_gap'));
    expect(source.callCount).toBe(1);
    expect(source.peakInFlight).toBe(1);

    // The nine gaps seen in flight are one coalesced follow-up, not nine.
    source.succeed(0, 20);
    await flush();
    expect(source.peakInFlight).toBe(1);
    expect(source.callCount).toBe(2);

    source.succeed(1, 20);
    await flush();
    expect(source.callCount).toBe(2);
    expect(source.peakInFlight).toBe(1);
    expect(resyncOutcomes(stream)).toEqual(['applied', 'applied']);
    detach();
  });

  it('coalesces every gap during a request into one follow-up and starts none without a gap', async () => {
    const { stream, source, detach } = createHarness();

    source.emit(gap(2, 4));
    for (let index = 0; index < 5; index += 1) {
      source.emit(gap(4 + index, 6 + index));
    }
    expect(source.callCount).toBe(1);
    expect(kinds(stream).filter((kind) => kind === 'desktop_sequence_gap')).toHaveLength(6);

    // Six observed gaps settle as exactly one follow-up, never one per gap.
    source.fail(
      0,
      new DesktopRpcError({ code: 'request_timeout', message: 'no desktop reply within 1000ms' }),
    );
    await flush();
    expect(source.callCount).toBe(2);
    expect(source.peakInFlight).toBe(1);

    // No gap arrived while the follow-up was open, so nothing claims a third attempt.
    source.succeed(1, 12);
    await flush();
    expect(source.callCount).toBe(2);
    expect(source.peakInFlight).toBe(1);

    // A single later gap gets exactly one attempt of its own, never two.
    source.emit(gap(12, 14));
    expect(source.callCount).toBe(3);
    await flush();
    expect(source.callCount).toBe(3);
    source.succeed(2, 14);
    await flush();
    detach();

    expect(resyncOutcomes(stream)).toEqual(['failed', 'applied', 'applied']);
    const resyncs = retained(stream).filter((event) => event.kind === 'desktop_resync');
    expect(resyncs[1]).toMatchObject({ outcome: 'applied', snapshotSeq: 12, error: null });
    expect(resyncs[2]).toMatchObject({ outcome: 'applied', snapshotSeq: 14, error: null });
  });

  it('publishes an applied baseline, gives the budget back, and recovers again afterwards', async () => {
    // A budget of one: only a proven baseline can authorise a second request.
    const { stream, source, detach } = createHarness({ maxResyncAttempts: 1 });

    source.emit(gap(2, 5));
    source.succeed(0, 42);
    await flush();

    // The snapshot's own `seq` is a baseline, so this later gap recovers again (S14).
    source.emit(gap(43, 45));
    expect(source.callCount).toBe(2);
    source.succeed(1, 45);
    await flush();
    detach();

    expect(kinds(stream)).toEqual([
      'desktop_sequence_gap',
      'desktop_resync',
      'desktop_sequence_gap',
      'desktop_resync',
    ]);
    // The stream keeps its own dense ordering whatever the snapshot reported (S3).
    expect(retained(stream).map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    const resyncs = retained(stream).filter((event) => event.kind === 'desktop_resync');
    expect(resyncs[0]).toMatchObject({
      outcome: 'applied',
      requested: true,
      snapshotSeq: 42,
      error: null,
    });
    expect(resyncs[1]).toMatchObject({
      outcome: 'applied',
      requested: true,
      snapshotSeq: 45,
      error: null,
    });
  });

  it('never treats a snapshot without a seq as recovery, even when the client settles it', async () => {
    const { stream, source, detach } = createHarness();

    // The real client emits `desync_settled` from `resync()` before that request
    // resolves, and `applySnapshot(null)` clears `desynced` for a snapshot that
    // names no position (`src/desktop/sequence.ts`). A settlement answering the
    // bridge's own attempt therefore proves no baseline, so it must not give the
    // attempt budget back.
    for (let attempt = 0; attempt < DEFAULT_MAX_RESYNC_ATTEMPTS; attempt += 1) {
      source.emit(gap(attempt + 2, attempt + 4));
      source.emit(settled(null));
      source.succeed(attempt, null);
      await flush();
    }

    // Three answers with `seq: null` are the whole budget: a fourth gap is
    // published and asks for nothing.
    source.emit(gap(9, 11));
    await flush();
    expect(source.callCount).toBe(DEFAULT_MAX_RESYNC_ATTEMPTS);

    expect(resyncOutcomes(stream)).toEqual(['failed', 'failed', 'failed']);
    for (const event of retained(stream).filter((event) => event.kind === 'desktop_resync')) {
      expect(event).toMatchObject({
        requested: true,
        snapshotSeq: null,
        error: {
          code: 'snapshot_without_seq',
          message: 'the snapshot carried no seq, so no baseline was proven',
        },
      });
    }
    // The gap stays on the stream, unresolved and unclosed (S15).
    expect(retained(stream).at(-1)).toMatchObject({
      kind: 'desktop_sequence_gap',
      expected: 9,
      received: 11,
    });
    detach();
  });

  it('reports unsupported only for an unadvertised method and every other rejection as failed', async () => {
    const unsupported = await rejectedAttempt(
      new DesktopRpcError({
        code: 'unsupported_method',
        message: "get_snapshot is not advertised by this session's capabilities",
      }),
    );
    expect(unsupported).toMatchObject({
      kind: 'desktop_resync',
      outcome: 'unsupported',
      requested: true,
      snapshotSeq: null,
      error: { code: 'unsupported_method' },
    });

    const failures: readonly (readonly [unknown, string])[] = [
      [
        new DesktopRpcError({
          code: 'capabilities_unavailable',
          message: 'capabilities must be discovered before calling get_snapshot (state: unknown)',
        }),
        'capabilities_unavailable',
      ],
      [
        new DesktopRpcError({ code: 'request_timeout', message: 'no desktop reply within 1000ms' }),
        'request_timeout',
      ],
      [
        new DesktopRpcError({ code: 'internal_error', message: 'the snapshot call failed' }),
        'internal_error',
      ],
      [new Error('transport went away'), 'unknown'],
      // A plain object that claims a client code is not a client error: no code
      // nobody observed is borrowed for it.
      [{ code: 'unsupported_method', message: 'not a DesktopRpcError' }, 'unknown'],
    ];
    for (const [rejection, code] of failures) {
      const event = await rejectedAttempt(rejection);
      expect(event).toMatchObject({
        kind: 'desktop_resync',
        outcome: 'failed',
        requested: true,
        snapshotSeq: null,
        error: { code },
      });
    }
  });

  it('leaves the gap unresolved once the bound is spent, without requesting again', async () => {
    const { stream, source, detach } = createHarness({ maxResyncAttempts: 2 });

    source.emit(gap(2, 4));
    source.fail(
      0,
      new DesktopRpcError({ code: 'request_timeout', message: 'no desktop reply within 1000ms' }),
    );
    await flush();
    source.emit(gap(4, 6));
    source.fail(
      1,
      new DesktopRpcError({ code: 'internal_error', message: 'the snapshot call failed' }),
    );
    await flush();
    expect(source.callCount).toBe(2);

    // The budget is spent: every further gap is still observed and published, and
    // none of them is reported as recovered (S14, S15).
    for (let index = 0; index < 3; index += 1) {
      source.emit(gap(6 + index, 8 + index));
    }
    await flush();
    expect(source.callCount).toBe(2);

    expect(kinds(stream)).toEqual([
      'desktop_sequence_gap',
      'desktop_resync',
      'desktop_sequence_gap',
      'desktop_resync',
      'desktop_sequence_gap',
      'desktop_sequence_gap',
      'desktop_sequence_gap',
    ]);
    expect(resyncOutcomes(stream)).toEqual(['failed', 'failed']);
    expect(retained(stream).slice(-3)).toMatchObject([
      { expected: 6, received: 8 },
      { expected: 7, received: 9 },
      { expected: 8, received: 10 },
    ]);
    detach();
  });

  it('publishes nothing when a late answer settles after detach or after the stream closed', async () => {
    const detachedThenAnswered = await answerAfterStop(
      ({ detach }) => {
        detach();
      },
      (source) => {
        source.succeed(0, 7);
      },
    );
    const detachedThenRejected = await answerAfterStop(
      ({ detach }) => {
        detach();
      },
      (source) => {
        source.fail(
          0,
          new DesktopRpcError({ code: 'request_timeout', message: 'late desktop timeout' }),
        );
      },
    );
    const closedThenAnswered = await answerAfterStop(
      ({ stream }) => {
        stream.close('session ended');
      },
      (source) => {
        source.succeed(0, 7);
      },
    );
    const closedThenRejected = await answerAfterStop(
      ({ stream }) => {
        stream.close('session ended');
      },
      (source) => {
        source.fail(0, new Error('late transport failure'));
      },
    );

    for (const harness of [detachedThenAnswered, detachedThenRejected]) {
      expect(harness.stream.closed).toBe(false);
      expectSilent(harness);
    }
    for (const harness of [closedThenAnswered, closedThenRejected]) {
      expect(harness.stream.closed).toBe(true);
      expectSilent(harness);
    }
  });

  it('stays inert when re-attached after a detach that happened during a request', async () => {
    const { stream, source, sync, detach } = createHarness();

    source.emit(gap(2, 4));
    expect(source.callCount).toBe(1);
    detach();
    expect(source.listening).toBe(false);

    // Nothing is left to resume: the bridge stays detached, so the second attach
    // subscribes nothing and starts no request.
    const reattached = sync.attach();
    expect(typeof reattached).toBe('function');
    expect(source.listening).toBe(false);
    expect(source.callCount).toBe(1);

    // The attempt that was in flight when the caller detached resolves to silence.
    source.succeed(0, 7);
    await flush();
    expect(kinds(stream)).toEqual(['desktop_sequence_gap']);
    expect(source.callCount).toBe(1);

    // Emitted directly, since the bridge no longer holds a subscription: neither
    // a gap nor an event is published and no snapshot is requested.
    source.emit(gap(7, 9));
    source.emit(desktopEvent(8));
    await flush();
    expect(kinds(stream)).toEqual(['desktop_sequence_gap']);
    expect(source.callCount).toBe(1);
    expect(() => {
      reattached();
    }).not.toThrow();

    // A detach is terminal and idempotent, so a further attach is equally inert.
    const again = sync.attach();
    expect(source.listening).toBe(false);
    expect(() => {
      again();
    }).not.toThrow();
    expect(source.callCount).toBe(1);
    expect(sync.closed).toBe(false);
  });
});
