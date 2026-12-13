import { describe, expect, it } from 'vitest';

import { TransportError } from '../src/transport/errors.js';
import { DEFAULT_WRITE_TIMEOUT_MS, WriteQueue } from '../src/transport/write-queue.js';
import type { WritableSink } from '../src/transport/write-queue.js';

/** A sink that records whole writes and releases its backpressure on demand. */
class FakeWritable implements WritableSink {
  readonly chunks: string[] = [];
  blocked = false;
  #listeners: (() => void)[] = [];

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.blocked;
  }

  once(_event: 'drain', listener: () => void): this {
    this.#listeners.push(listener);
    return this;
  }

  off(_event: 'drain', listener: () => void): this {
    this.#listeners = this.#listeners.filter((candidate) => candidate !== listener);
    return this;
  }

  /** Emits `drain`, as a real stream does once its buffer empties. */
  drain(): void {
    const listeners = this.#listeners;
    this.#listeners = [];
    for (const listener of listeners) {
      listener();
    }
  }

  /** Number of listeners still waiting for `drain`. */
  get waiting(): number {
    return this.#listeners.length;
  }
}

/** Lets the queue's internal promise chain run one macrotask forward. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('WriteQueue serialization', () => {
  it('writes concurrent records in call order, one record per write', () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink);
    const completed: string[] = [];

    const writes = ['{"id":"a"}\n', '{"id":"b"}\n', '{"id":"c"}\n'].map((record) =>
      queue.write(record).then(() => completed.push(record)),
    );

    return Promise.all(writes).then(() => {
      expect(sink.chunks).toEqual(['{"id":"a"}\n', '{"id":"b"}\n', '{"id":"c"}\n']);
      expect(completed).toEqual(['{"id":"a"}\n', '{"id":"b"}\n', '{"id":"c"}\n']);
      expect(queue.pending).toBe(0);
    });
  });

  it('holds the next record until the sink drains after a refused write', async () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink);
    sink.blocked = true;

    const first = queue.write('one\n');
    await settle();
    expect(sink.chunks).toEqual(['one\n']);
    expect(sink.waiting).toBe(1);

    const second = queue.write('two\n');
    await settle();
    expect(sink.chunks).toEqual(['one\n']);
    expect(queue.pending).toBe(2);

    sink.blocked = false;
    sink.drain();
    await Promise.all([first, second]);

    expect(sink.chunks).toEqual(['one\n', 'two\n']);
    expect(sink.waiting).toBe(0);
    expect(queue.pending).toBe(0);
  });

  it('does not wait for drain when the sink accepts the record', async () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink);

    await queue.write('one\n');

    expect(sink.waiting).toBe(0);
    expect(sink.chunks).toEqual(['one\n']);
  });
});

describe('WriteQueue refusal and failure', () => {
  it('refuses a record past the pending bound with queue_full and writes nothing', async () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink, { maxPendingRecords: 1 });
    sink.blocked = true;

    const first = queue.write('one\n');
    await settle();

    const refused = queue.write('two\n');
    await expect(refused).rejects.toBeInstanceOf(TransportError);
    await expect(queue.write('three\n')).rejects.toMatchObject({
      code: 'queue_full',
      outcome: 'not-sent',
    });

    sink.blocked = false;
    sink.drain();
    await first;

    expect(sink.chunks).toEqual(['one\n']);
    expect(queue.pending).toBe(0);
  });

  it('rejects a write that never drains as write_timeout with an unknown outcome', async () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink, { timeoutMs: 20 });
    sink.blocked = true;

    const pending = queue.write('one\n');

    await expect(pending).rejects.toMatchObject({
      code: 'write_timeout',
      outcome: 'unknown',
    });
    expect(sink.waiting).toBe(0);
    expect(queue.pending).toBe(0);
  });

  it('reports a sink that throws as stdin_closed instead of escaping', async () => {
    const sink: WritableSink = {
      write(): boolean {
        throw new Error('EPIPE');
      },
      once: () => sink,
      off: () => sink,
    };
    const queue = new WriteQueue(sink);

    await expect(queue.write('one\n')).rejects.toMatchObject({
      code: 'stdin_closed',
      outcome: 'unknown',
    });
  });

  it('keeps accepting records after an earlier record failed', async () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink, { timeoutMs: 20 });
    sink.blocked = true;

    await expect(queue.write('lost\n')).rejects.toMatchObject({ code: 'write_timeout' });

    sink.blocked = false;
    await queue.write('next\n');

    expect(sink.chunks).toEqual(['lost\n', 'next\n']);
    expect(queue.pending).toBe(0);
  });

  it('rejects the in-flight and the later records once closed for a child exit', async () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink);
    sink.blocked = true;

    const inFlight = queue.write('one\n');
    await settle();

    queue.close(new TransportError({ code: 'process_exit', message: 'the child exited' }));

    await expect(inFlight).rejects.toMatchObject({ code: 'process_exit', outcome: 'unknown' });
    await expect(queue.write('two\n')).rejects.toMatchObject({ code: 'process_exit' });
    expect(sink.waiting).toBe(0);
    expect(queue.pending).toBe(0);
  });

  it('is idempotent when closed twice and exposes the closing reason', async () => {
    const sink = new FakeWritable();
    const queue = new WriteQueue(sink);
    const first = new TransportError({ code: 'stdin_closed', message: 'stdin closed' });
    const second = new TransportError({ code: 'process_exit', message: 'the child exited' });

    queue.close(first);
    queue.close(second);

    expect(queue.closed).toBe(true);
    await expect(queue.write('one\n')).rejects.toBe(first);
  });

  it('rejects an unusable pending bound or timeout instead of guessing one', () => {
    const sink = new FakeWritable();

    expect(() => new WriteQueue(sink, { maxPendingRecords: 0 })).toThrow(TypeError);
    expect(() => new WriteQueue(sink, { timeoutMs: 0 })).toThrow(TypeError);
    expect(DEFAULT_WRITE_TIMEOUT_MS).toBe(10000);
  });
});
