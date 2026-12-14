import { describe, expect, it } from 'vitest';

import { DEFAULT_STDERR_TAIL_BYTES, StderrTail } from '../src/transport/stderr-tail.js';

describe('StderrTail retention', () => {
  it('retains everything appended while it fits under the cap', () => {
    const tail = new StderrTail({ maxBytes: 64 });

    tail.append('first line\n');
    tail.append(Buffer.from('second line\n', 'utf8'));

    expect(tail.snapshot()).toEqual({
      text: 'first line\nsecond line\n',
      bytes: 23,
      droppedBytes: 0,
      totalBytes: 23,
    });
  });

  it('drops the oldest bytes and counts them once the cap is exceeded', () => {
    const tail = new StderrTail({ maxBytes: 10 });

    tail.append('0123456789');
    tail.append('abcdef');

    expect(tail.snapshot()).toEqual({
      text: '6789abcdef',
      bytes: 10,
      droppedBytes: 6,
      totalBytes: 16,
    });
  });

  it('splits a single chunk that overflows the cap and keeps only its tail', () => {
    const tail = new StderrTail({ maxBytes: 8 });

    tail.append('0123456789abcdef');

    expect(tail.snapshot()).toEqual({
      text: '89abcdef',
      bytes: 8,
      droppedBytes: 8,
      totalBytes: 16,
    });
  });

  it('keeps the most recent diagnostics when many small chunks arrive', () => {
    const tail = new StderrTail({ maxBytes: 12 });

    for (const line of ['one\n', 'two\n', 'three\n', 'four\n']) {
      tail.append(line);
    }

    const snapshot = tail.snapshot();
    expect(snapshot.text.endsWith('four\n')).toBe(true);
    expect(snapshot.bytes).toBe(12);
    expect(snapshot.totalBytes).toBe(19);
    expect(snapshot.droppedBytes).toBe(7);
    expect(snapshot.text).toBe('\nthree\nfour\n');
  });

  it('reports an empty tail before anything is appended', () => {
    const tail = new StderrTail();

    expect(tail.snapshot()).toEqual({ text: '', bytes: 0, droppedBytes: 0, totalBytes: 0 });
    expect(DEFAULT_STDERR_TAIL_BYTES).toBe(8192);
  });

  it('does not treat a multi-byte character split by the cap as fatal', () => {
    const tail = new StderrTail({ maxBytes: 3 });

    tail.append('ñandú');

    expect(tail.snapshot()).toEqual({
      text: 'dú',
      bytes: 3,
      droppedBytes: 4,
      totalBytes: 7,
    });
  });

  it('rejects an unusable cap instead of retaining without a bound', () => {
    expect(() => new StderrTail({ maxBytes: 0 })).toThrow(TypeError);
    expect(() => new StderrTail({ maxBytes: 2.5 })).toThrow(TypeError);
  });
});
