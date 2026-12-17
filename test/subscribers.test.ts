import { describe, expect, it } from 'vitest';

import { DEFAULT_MAX_BUFFERED_EVENTS, Subscribers } from '../src/transport/subscribers.js';

/** Collects what the fan-out reports instead of throwing. */
function harness(options: { maxBufferedEvents?: number } = {}): {
  subscribers: Subscribers<string>;
  errors: unknown[];
  drops: { count: number; critical: boolean }[];
} {
  const errors: unknown[] = [];
  const drops: { count: number; critical: boolean }[] = [];
  const subscribers = new Subscribers<string>({
    ...options,
    onError: (error) => errors.push(error),
    onDropped: (dropped) => drops.push(dropped),
  });
  return { subscribers, errors, drops };
}

/** One check-phase turn, after a scheduled dispatch turn can run. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe('Subscribers handoff', () => {
  it('returns immediately and delivers in a later turn', async () => {
    const { subscribers } = harness();
    const received: string[] = [];
    subscribers.subscribe((event) => received.push(event));

    subscribers.emit('one');

    expect(received).toEqual([]);
    expect(subscribers.pending).toBe(1);

    await settle();

    expect(received).toEqual(['one']);
    expect(subscribers.pending).toBe(0);
  });

  it('delivers every event to every subscriber in subscription order', async () => {
    const { subscribers } = harness();
    const first: string[] = [];
    const second: string[] = [];

    subscribers.subscribe((event) => first.push(`a:${event}`));
    subscribers.subscribe((event) => first.push(`b:${event}`));
    subscribers.subscribe((event) => second.push(event));

    subscribers.emit('one');
    subscribers.emit('two');
    await subscribers.flush();

    expect(first).toEqual(['a:one', 'b:one', 'a:two', 'b:two']);
    expect(second).toEqual(['one', 'two']);
  });

  it('keeps delivering after a synchronous subscriber throws', async () => {
    const { subscribers, errors } = harness();
    const delivered: string[] = [];

    subscribers.subscribe(() => {
      throw new Error('subscriber bug');
    });
    subscribers.subscribe((event) => delivered.push(event));

    subscribers.emit('one');
    await subscribers.flush();

    expect(delivered).toEqual(['one']);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('subscriber bug');
  });

  it('does not wait for an asynchronous subscriber before the next event', async () => {
    const { subscribers } = harness();
    const delivered: string[] = [];

    subscribers.subscribe(async (event) => {
      await new Promise<void>(() => {
        // Never resolves: awaiting this would stall the fan-out forever.
      });
      delivered.push(event);
    });

    subscribers.emit('one');
    subscribers.emit('two');
    await settle();

    // The unattached handler never resumed, and the queue still drained.
    expect(delivered).toEqual([]);
    expect(subscribers.pending).toBe(0);
  });

  it('reports a rejected asynchronous subscriber instead of an unhandled rejection', async () => {
    const { subscribers, errors } = harness();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      subscribers.subscribe(async () => {
        throw new Error('async subscriber bug');
      });

      subscribers.emit('one');
      await subscribers.flush();
      await settle();

      expect(unhandled).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain('async subscriber bug');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Subscribers removal', () => {
  it('removes a subscriber through its handle, idempotently', async () => {
    const { subscribers } = harness();
    const received: string[] = [];

    const unsubscribe = subscribers.subscribe((event) => received.push(event));
    expect(subscribers.size).toBe(1);

    unsubscribe();
    unsubscribe();
    subscribers.emit('one');
    await subscribers.flush();

    expect(received).toEqual([]);
    expect(subscribers.size).toBe(0);
  });

  it('does not deliver to a subscriber removed by an earlier handler in the same turn', async () => {
    const { subscribers } = harness();
    const received: string[] = [];
    let unsubscribeSecond = (): void => {};

    subscribers.subscribe((event) => {
      received.push(`first:${event}`);
      unsubscribeSecond();
    });
    unsubscribeSecond = subscribers.subscribe((event) => received.push(`second:${event}`));

    subscribers.emit('one');
    await subscribers.flush();

    expect(received).toEqual(['first:one']);
    expect(subscribers.size).toBe(1);
  });

  it('reports nothing after every subscriber is gone', async () => {
    const { subscribers } = harness();
    const unsubscribe = subscribers.subscribe(() => {
      throw new Error('never called');
    });

    unsubscribe();
    subscribers.emit('one');
    await subscribers.flush();

    expect(subscribers.size).toBe(0);
    expect(subscribers.dropped).toBe(0);
  });
});

describe('Subscribers bounds and overflow', () => {
  it('drops the oldest non-critical event when the buffer is full', async () => {
    const { subscribers, drops } = harness({ maxBufferedEvents: 2 });
    const received: string[] = [];
    subscribers.subscribe((event) => received.push(event));

    subscribers.emit('one');
    subscribers.emit('two');
    subscribers.emit('three');

    // The bound holds synchronously; losses are reported on the dispatch turn.
    expect(subscribers.pending).toBe(2);
    expect(subscribers.dropped).toBe(1);

    await subscribers.flush();

    expect(drops).toEqual([{ count: 1, critical: false }]);
    expect(received).toEqual(['two', 'three']);
  });

  it('evicts an ordinary record rather than a buffered dialog', async () => {
    const { subscribers, drops } = harness({ maxBufferedEvents: 2 });
    const received: string[] = [];
    subscribers.subscribe((event) => received.push(event));

    subscribers.emit('ordinary-1');
    subscribers.emit('dialog', { critical: true });
    subscribers.emit('ordinary-2');

    expect(subscribers.dropped).toBe(1);
    expect(subscribers.droppedCritical).toBe(0);

    await subscribers.flush();

    expect(drops).toEqual([{ count: 1, critical: false }]);
    expect(received).toEqual(['dialog', 'ordinary-2']);
  });

  it('reports a critical drop when only critical events are buffered', async () => {
    const { subscribers, drops } = harness({ maxBufferedEvents: 1 });
    const received: string[] = [];
    subscribers.subscribe((event) => received.push(event));

    subscribers.emit('dialog-1', { critical: true });
    subscribers.emit('dialog-2', { critical: true });

    // Bounded memory wins, but never in silence: the loss is counted and
    // reported as critical so the transport can log it at error level.
    expect(subscribers.dropped).toBe(1);
    expect(subscribers.droppedCritical).toBe(1);

    await subscribers.flush();

    expect(drops).toEqual([{ count: 1, critical: true }]);
    expect(received).toEqual(['dialog-2']);
  });

  it('flushes everything still queued on demand', async () => {
    const { subscribers } = harness();
    const received: string[] = [];
    subscribers.subscribe((event) => received.push(event));

    subscribers.emit('one');
    await subscribers.flush();

    expect(received).toEqual(['one']);
    expect(subscribers.pending).toBe(0);
  });

  it('never exceeds the bound when a drop callback emits a critical event', async () => {
    const drops: { count: number; critical: boolean }[] = [];
    const pendingDuringCallback: number[] = [];
    let subscribers: Subscribers<string> | null = null;

    subscribers = new Subscribers<string>({
      maxBufferedEvents: 1,
      onDropped: (dropped) => {
        drops.push(dropped);
        // The callback that used to re-enter the enqueue path between the
        // eviction and the push, pushing the queue one past its bound.
        subscribers?.emit('nested', { critical: true });
        pendingDuringCallback.push(subscribers?.pending ?? -1);
      },
    });

    subscribers.emit('dialog-1', { critical: true });
    subscribers.emit('dialog-2', { critical: true });

    // Synchronous, before any dispatch turn: the bound held through the drop.
    expect(subscribers.pending).toBeLessThanOrEqual(1);

    await subscribers.flush();

    expect(drops.length).toBeGreaterThan(0);
    expect(drops.every((dropped) => dropped.critical)).toBe(true);
    expect(pendingDuringCallback.length).toBeGreaterThan(0);
    // And it held while the callback ran, not only after everything settled.
    expect(Math.max(...pendingDuringCallback)).toBeLessThanOrEqual(1);
    expect(subscribers.pending).toBeLessThanOrEqual(1);
    expect(subscribers.droppedCritical).toBeGreaterThanOrEqual(1);
  });

  it('rejects an unusable bound instead of buffering without one', () => {
    expect(DEFAULT_MAX_BUFFERED_EVENTS).toBe(1024);
    expect(() => new Subscribers({ maxBufferedEvents: 0 })).toThrow(TypeError);
    expect(() => new Subscribers({ maxBufferedEvents: 1.5 })).toThrow(TypeError);
  });
});
