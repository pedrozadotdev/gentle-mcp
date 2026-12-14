import { describe, expect, it } from 'vitest';

import { TransportError } from '../src/transport/errors.js';
import {
  DEFAULT_MAX_PENDING_REQUESTS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  RequestCorrelator,
  SETTLED_ID_MEMORY,
} from '../src/transport/request-correlator.js';
import type { AbortSignalLike } from '../src/transport/request-correlator.js';

/** An abort signal whose listener count the test can inspect. */
class FakeSignal implements AbortSignalLike {
  aborted = false;
  #listeners = new Set<() => void>();

  get listenerCount(): number {
    return this.#listeners.size;
  }

  addEventListener(_type: 'abort', listener: () => void): void {
    this.#listeners.add(listener);
  }

  removeEventListener(_type: 'abort', listener: () => void): void {
    this.#listeners.delete(listener);
  }

  abort(): void {
    if (this.aborted) {
      return;
    }
    this.aborted = true;
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}

/** A minimal `response` record for `id`. */
function response(id: string, data: unknown = null): Record<string, unknown> {
  return { id, type: 'response', command: 'prompt', success: true, data };
}

/** The TransportError a synchronous refusal throws. */
function refusal(run: () => unknown): TransportError {
  try {
    run();
  } catch (error) {
    if (error instanceof TransportError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to be refused');
}

describe('RequestCorrelator matching', () => {
  it('resolves responses that arrive out of order to their own request', async () => {
    const correlator = new RequestCorrelator();
    const first = correlator.register('req-1').promise;
    const second = correlator.register('req-2').promise;
    const third = correlator.register('req-3').promise;

    expect(correlator.size).toBe(3);
    expect(correlator.resolve(response('req-3', { n: 3 }))).toEqual({
      kind: 'matched',
      id: 'req-3',
    });
    expect(correlator.resolve(response('req-1', { n: 1 }))).toEqual({
      kind: 'matched',
      id: 'req-1',
    });
    expect(correlator.resolve(response('req-2', { n: 2 }))).toEqual({
      kind: 'matched',
      id: 'req-2',
    });

    await expect(first).resolves.toMatchObject({ id: 'req-1', data: { n: 1 } });
    await expect(second).resolves.toMatchObject({ id: 'req-2', data: { n: 2 } });
    await expect(third).resolves.toMatchObject({ id: 'req-3', data: { n: 3 } });
    expect(correlator.size).toBe(0);
    expect(correlator.pendingIds()).toEqual([]);
  });

  it('reports an unknown or already settled id as unmatched and never re-matches', async () => {
    const correlator = new RequestCorrelator();
    const request = correlator.register('req-1').promise;

    expect(correlator.resolve(response('req-1'))).toEqual({ kind: 'matched', id: 'req-1' });
    await request;

    expect(correlator.resolve(response('req-1'))).toEqual({ kind: 'unmatched', id: 'req-1' });
    expect(correlator.resolve(response('never-sent'))).toEqual({
      kind: 'unmatched',
      id: 'never-sent',
    });
    expect(correlator.size).toBe(0);
  });

  it('does not correlate a dialog record that happens to reuse a pending id', () => {
    const correlator = new RequestCorrelator();
    const request = correlator.register('shared-id').promise;

    expect(
      correlator.resolve({ id: 'shared-id', type: 'extension_ui_request', method: 'confirm' }),
    ).toEqual({ kind: 'not-a-response' });
    expect(correlator.size).toBe(1);

    expect(correlator.resolve({ id: 'shared-id', type: 'event', name: 'agent_start' })).toEqual({
      kind: 'not-a-response',
    });
    expect(correlator.size).toBe(1);

    correlator.resolve(response('shared-id'));
    return request;
  });

  it('reports a response without a string id as not-a-response', () => {
    const correlator = new RequestCorrelator();
    correlator.register('req-1');

    expect(correlator.resolve({ type: 'response', id: 7 })).toEqual({ kind: 'not-a-response' });
    expect(correlator.resolve({ type: 'response' })).toEqual({ kind: 'not-a-response' });
    expect(correlator.resolve({ type: 'response', id: '' })).toEqual({ kind: 'not-a-response' });
    expect(correlator.size).toBe(1);
  });

  it('resolves a failed command response instead of rejecting the request', async () => {
    const correlator = new RequestCorrelator();
    const request = correlator.register('req-1').promise;

    correlator.resolve({
      id: 'req-1',
      type: 'response',
      command: 'steer',
      success: false,
      error: 'nope',
    });

    await expect(request).resolves.toMatchObject({ success: false, error: 'nope' });
  });
});

describe('RequestCorrelator timeouts and cancellation', () => {
  it('rejects a request that never receives a response as request_timeout', async () => {
    const correlator = new RequestCorrelator({ requestTimeoutMs: 20 });
    const request = correlator.register('req-1').promise;

    await expect(request).rejects.toBeInstanceOf(TransportError);
    await expect(request).rejects.toMatchObject({
      code: 'request_timeout',
      outcome: 'unknown',
    });
    expect(correlator.size).toBe(0);
    expect(correlator.resolve(response('req-1'))).toEqual({ kind: 'unmatched', id: 'req-1' });
  });

  it('honors a per-request timeout over the correlator default', async () => {
    const correlator = new RequestCorrelator({ requestTimeoutMs: 10_000 });

    const started = Date.now();
    await expect(correlator.register('req-1', { timeoutMs: 20 }).promise).rejects.toMatchObject({
      code: 'request_timeout',
    });

    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('cancels a pending request through its signal and drops the listener', async () => {
    const correlator = new RequestCorrelator();
    const signal = new FakeSignal();
    const request = correlator.register('req-1', { signal }).promise;

    expect(signal.listenerCount).toBe(1);

    signal.abort();

    await expect(request).rejects.toMatchObject({ code: 'cancelled', outcome: 'unknown' });
    expect(signal.listenerCount).toBe(0);
    expect(correlator.size).toBe(0);
    expect(correlator.resolve(response('req-1'))).toEqual({ kind: 'unmatched', id: 'req-1' });
  });

  it('refuses an already aborted signal without registering the request', () => {
    const correlator = new RequestCorrelator();
    const signal = new FakeSignal();
    signal.abort();

    expect(refusal(() => correlator.register('req-1', { signal }))).toMatchObject({
      code: 'cancelled',
      outcome: 'unknown',
    });
    expect(correlator.size).toBe(0);
    expect(signal.listenerCount).toBe(0);
  });

  it('removes the signal listener once the response arrived', async () => {
    const correlator = new RequestCorrelator();
    const signal = new FakeSignal();
    const request = correlator.register('req-1', { signal }).promise;

    correlator.resolve(response('req-1'));
    await request;
    expect(signal.listenerCount).toBe(0);

    signal.abort();
    expect(correlator.size).toBe(0);
  });
});

describe('RequestCorrelator bounds and process failure', () => {
  it('refuses a request past the pending bound without disturbing the others', async () => {
    const correlator = new RequestCorrelator({ maxPendingRequests: 1 });
    const first = correlator.register('req-1').promise;

    expect(refusal(() => correlator.register('req-2'))).toMatchObject({
      code: 'queue_full',
      outcome: 'not-sent',
    });

    correlator.resolve(response('req-1'));
    await first;
    expect(correlator.size).toBe(0);
  });

  it('refuses a duplicate id instead of silently replacing the first request', async () => {
    const correlator = new RequestCorrelator();
    const first = correlator.register('req-1').promise;

    expect(refusal(() => correlator.register('req-1'))).toMatchObject({ code: 'invalid_record' });
    expect(correlator.pendingIds()).toEqual(['req-1']);

    correlator.resolve(response('req-1', { n: 1 }));
    await expect(first).resolves.toMatchObject({ data: { n: 1 } });
  });

  it('abandons one registration through its handle without touching the others', async () => {
    const correlator = new RequestCorrelator();
    const handle = correlator.register('req-1');
    const other = correlator.register('req-2').promise;

    handle.fail(new TransportError({ code: 'write_timeout', message: 'stalled' }));
    handle.fail(new TransportError({ code: 'process_exit', message: 'already settled' }));

    await expect(handle.promise).rejects.toMatchObject({ code: 'write_timeout' });
    expect(correlator.pendingIds()).toEqual(['req-2']);

    correlator.resolve(response('req-2'));
    await other;
  });

  it('refuses to reuse a settled id so a late response can never resolve it', async () => {
    const correlator = new RequestCorrelator();
    const first = correlator.register('same-id', { timeoutMs: 10 }).promise;

    await expect(first).rejects.toMatchObject({ code: 'request_timeout' });

    expect(refusal(() => correlator.register('same-id'))).toMatchObject({
      code: 'invalid_record',
      outcome: 'not-sent',
    });
    expect(correlator.resolve(response('same-id'))).toEqual({ kind: 'unmatched', id: 'same-id' });
    expect(correlator.size).toBe(0);
    expect(SETTLED_ID_MEMORY).toBe(1024);
  });

  it('fails every pending request on child exit and leaves none behind', async () => {
    const correlator = new RequestCorrelator();
    const requests = ['req-1', 'req-2', 'req-3'].map((id) => correlator.register(id).promise);
    const outcome = new TransportError({ code: 'process_exit', message: 'the child exited' });

    correlator.failAll(outcome);

    for (const request of requests) {
      await expect(request).rejects.toBe(outcome);
    }
    expect(correlator.size).toBe(0);
    expect(correlator.pendingIds()).toEqual([]);
    expect(correlator.resolve(response('req-1'))).toEqual({ kind: 'unmatched', id: 'req-1' });
  });

  it('rejects an unusable bound or timeout instead of guessing one', () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(60000);
    expect(DEFAULT_MAX_PENDING_REQUESTS).toBe(64);
    expect(() => new RequestCorrelator({ requestTimeoutMs: 0 })).toThrow(TypeError);
    expect(() => new RequestCorrelator({ maxPendingRequests: 0 })).toThrow(TypeError);
    expect(() => correlatorWithTimeout(0)).toThrow(TypeError);
  });
});

/** Registers one request with an invalid per-request timeout. */
function correlatorWithTimeout(timeoutMs: number): void {
  new RequestCorrelator().register('req-1', { timeoutMs });
}
