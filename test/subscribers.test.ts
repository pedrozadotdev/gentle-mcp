import { describe, expect, it } from 'vitest';

import { Subscribers } from '../src/transport/subscribers.js';

describe('Subscribers fan-out', () => {
  it('delivers every event to every subscriber in subscription order', () => {
    const subscribers = new Subscribers<string>();
    const first: string[] = [];
    const second: string[] = [];

    subscribers.subscribe((event) => first.push(`a:${event}`));
    subscribers.subscribe((event) => first.push(`b:${event}`));
    subscribers.subscribe((event) => second.push(event));

    subscribers.emit('one');
    subscribers.emit('two');

    expect(first).toEqual(['a:one', 'b:one', 'a:two', 'b:two']);
    expect(second).toEqual(['one', 'two']);
    expect(subscribers.size).toBe(3);
  });

  it('keeps delivering after a subscriber throws', () => {
    const subscribers = new Subscribers<string>();
    const delivered: string[] = [];
    const failures: string[] = [];

    subscribers.subscribe(() => {
      throw new Error('subscriber bug');
    });
    subscribers.subscribe((event) => delivered.push(event));

    subscribers.emit('one', (error) => failures.push(String(error)));

    expect(delivered).toEqual(['one']);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('subscriber bug');
  });

  it('removes a subscriber through its unsubscribe handle, idempotently', () => {
    const subscribers = new Subscribers<string>();
    const received: string[] = [];

    const unsubscribe = subscribers.subscribe((event) => received.push(event));
    expect(subscribers.size).toBe(1);

    unsubscribe();
    unsubscribe();
    subscribers.emit('one');

    expect(received).toEqual([]);
    expect(subscribers.size).toBe(0);
  });

  it('does not deliver to a subscriber removed during the same emit', () => {
    const subscribers = new Subscribers<string>();
    const received: string[] = [];
    let unsubscribeSecond = (): void => {};

    subscribers.subscribe((event) => {
      received.push(`first:${event}`);
      unsubscribeSecond();
    });
    unsubscribeSecond = subscribers.subscribe((event) => received.push(`second:${event}`));

    subscribers.emit('one');

    expect(received).toEqual(['first:one']);
    expect(subscribers.size).toBe(1);
  });

  it('reports nothing after every subscriber is gone', () => {
    const subscribers = new Subscribers<string>();
    const unsubscribe = subscribers.subscribe(() => {
      throw new Error('never called');
    });

    unsubscribe();
    subscribers.emit('one');

    expect(subscribers.size).toBe(0);
  });
});
