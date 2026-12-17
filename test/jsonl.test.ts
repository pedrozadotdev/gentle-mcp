import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_RECORD_BYTES,
  JsonlReader,
  MAX_LOGGED_RECORD_CHARS,
  describeRawRecord,
  encodeRecord,
} from '../src/transport/jsonl.js';
import { TransportError } from '../src/transport/errors.js';
import { redactRawRecord as barrelRedactRawRecord } from '../src/transport/index.js';
import type { JsonlReaderEvent } from '../src/transport/jsonl.js';

/** The parsed values of every `record` event, in emission order. */
function values(events: readonly JsonlReaderEvent[]): unknown[] {
  return events.filter((event) => event.kind === 'record').map((event) => event.value);
}

/** The `kind` of every event, in emission order. */
function kinds(events: readonly JsonlReaderEvent[]): string[] {
  return events.map((event) => event.kind);
}

/** Feeds each chunk in order and concatenates every emitted event. */
function feedAll(reader: JsonlReader, chunks: readonly (string | Buffer)[]): JsonlReaderEvent[] {
  const events: JsonlReaderEvent[] = [];
  for (const chunk of chunks) {
    events.push(...reader.feed(chunk));
  }
  return events;
}

describe('JsonlReader framing', () => {
  it('splits one chunk carrying several records from the trailing fragment', () => {
    const reader = new JsonlReader();

    const events = reader.feed('{"id":"a"}\n{"id":"b"}\n{"id":"c"}');

    expect(kinds(events)).toEqual(['record', 'record']);
    expect(values(events)).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(reader.bufferedBytes).toBe(Buffer.byteLength('{"id":"c"}'));
    expect(reader.feed('\n')).toEqual([{ kind: 'record', value: { id: 'c' } }]);
    expect(reader.bufferedBytes).toBe(0);
  });

  it('reassembles a record split across chunk boundaries', () => {
    const reader = new JsonlReader();

    const events = feedAll(reader, ['{"id":"re', 'q-1","type":"res', 'ponse"}\n']);

    expect(kinds(events)).toEqual(['record']);
    expect(values(events)).toEqual([{ id: 'req-1', type: 'response' }]);
  });

  it('preserves a multi-byte code point split across two chunks', () => {
    const record = { message: 'ñandú ✓' };
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
    const cut = bytes.indexOf(Buffer.from('ú', 'utf8')) + 1;
    const reader = new JsonlReader();

    const events = feedAll(reader, [bytes.subarray(0, cut), bytes.subarray(cut)]);

    expect(kinds(events)).toEqual(['record']);
    expect(values(events)).toEqual([record]);
  });

  it('strips a single CR before the LF so CRLF input parses', () => {
    const reader = new JsonlReader();

    const events = feedAll(reader, ['{"a":1}\r\n{"b":2}\r', '\n']);

    expect(values(events)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(kinds(events)).toEqual(['record', 'record']);
  });

  it('keeps U+2028 and U+2029 inside a JSON string instead of splitting on them', () => {
    const record = { message: 'line\u2028separator\u2029paragraph' };
    const reader = new JsonlReader();

    const events = reader.feed(`${JSON.stringify(record)}\n`);

    expect(kinds(events)).toEqual(['record']);
    expect(values(events)).toEqual([record]);
  });

  it('ignores blank and whitespace-only lines without reporting a desync', () => {
    const reader = new JsonlReader();

    const events = feedAll(reader, ['\n', '   \n', '\t\r\n', '{"a":1}\n', '\n']);

    expect(kinds(events)).toEqual(['record']);
    expect(values(events)).toEqual([{ a: 1 }]);
    expect(reader.quarantined).toBe(false);
  });

  it('ignores an empty chunk and reports nothing', () => {
    const reader = new JsonlReader();

    expect(reader.feed('')).toEqual([]);
    expect(reader.feed(Buffer.alloc(0))).toEqual([]);
    expect(reader.bufferedBytes).toBe(0);
  });
});

describe('JsonlReader malformed input', () => {
  it('reports an unparseable line as invalid with its raw text and then quarantines', () => {
    const reader = new JsonlReader();

    const events = feedAll(reader, ['not json\n{"ok":true}\n']);

    expect(kinds(events)).toEqual(['invalid']);
    expect(events[0]).toEqual({
      kind: 'invalid',
      raw: 'not json',
      reason: expect.stringContaining('not valid JSON'),
    });
    expect(reader.quarantined).toBe(true);
    expect(reader.feed('{"later":1}\n')).toEqual([]);
  });

  it('reports a parseable non-object record as invalid', () => {
    const reader = new JsonlReader();

    const events = reader.feed('[1,2]\n');

    expect(kinds(events)).toEqual(['invalid']);
    expect(events[0]).toEqual({
      kind: 'invalid',
      raw: '[1,2]',
      reason: expect.stringContaining('not a JSON object'),
    });
  });

  it('rejects a line that is not valid UTF-8 instead of decoding a corrupt frame', () => {
    const reader = new JsonlReader();
    const line = Buffer.concat([
      Buffer.from('{"type":"event","name":"', 'utf8'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}\n', 'utf8'),
    ]);

    const events = reader.feed(line);

    // A lossy decode would turn these bytes into U+FFFD and hand a frame the
    // child never wrote to the correlator.
    expect(kinds(events)).toEqual(['invalid']);
    expect(events[0]).toEqual({
      kind: 'invalid',
      raw: '',
      reason: expect.stringContaining('not valid UTF-8'),
    });
    expect(reader.quarantined).toBe(true);
  });

  it('reports a record above the cap as oversize without waiting for its LF', () => {
    const reader = new JsonlReader({ maxRecordBytes: 16 });

    const events = reader.feed('{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}');

    expect(kinds(events)).toEqual(['oversize']);
    expect(events[0]).toEqual({ kind: 'oversize', bytes: 39 });
    expect(reader.quarantined).toBe(true);
    expect(reader.bufferedBytes).toBe(0);
  });

  it('accepts a record whose bytes equal the cap and rejects the next byte', () => {
    const reader = new JsonlReader({ maxRecordBytes: 7 });

    expect(values(reader.feed('{"a":1}\n'))).toEqual([{ a: 1 }]);

    const strict = new JsonlReader({ maxRecordBytes: 7 });
    expect(kinds(strict.feed('{"a":10}'))).toEqual(['oversize']);
    expect(strict.feed('\n')).toEqual([]);
  });

  it('refuses a huge unterminated write without buffering it first', () => {
    const reader = new JsonlReader({ maxRecordBytes: 64 });

    const events = reader.feed('x'.repeat(4096));

    expect(kinds(events)).toEqual(['oversize']);
    expect(events[0]).toEqual({ kind: 'oversize', bytes: 4096 });
    expect(reader.bufferedBytes).toBe(0);
    expect(reader.quarantined).toBe(true);
  });

  it('counts a trailing CR toward the record, never the terminator', () => {
    const atCap = new JsonlReader({ maxRecordBytes: 8 });
    expect(values(atCap.feed('{"a":1}\r\n'))).toEqual([{ a: 1 }]);

    const tooSmall = new JsonlReader({ maxRecordBytes: 7 });
    expect(kinds(tooSmall.feed('{"a":1}\r\n'))).toEqual(['oversize']);
  });

  it('reports trailing bytes at EOF as truncated and never parses them', () => {
    const reader = new JsonlReader();

    const events = feedAll(reader, ['{"a":1}\n{"partial"']);

    expect(values(events)).toEqual([{ a: 1 }]);
    expect(reader.flush()).toEqual([{ kind: 'truncated', bytes: 10 }]);
    expect(reader.flush()).toEqual([]);
    expect(reader.bufferedBytes).toBe(0);
  });

  it('reports nothing at EOF when the last record ended with its LF', () => {
    const reader = new JsonlReader();

    feedAll(reader, ['{"a":1}\n']);

    expect(reader.flush()).toEqual([]);
  });

  it('defaults the cap to one mebibyte', () => {
    const reader = new JsonlReader();
    const payload = `{"pad":"${'x'.repeat(DEFAULT_MAX_RECORD_BYTES)}"}`;

    expect(kinds(reader.feed(payload))).toEqual(['oversize']);
  });

  it('rejects an unusable cap instead of silently buffering without a bound', () => {
    expect(() => new JsonlReader({ maxRecordBytes: 0 })).toThrow(TypeError);
    expect(() => new JsonlReader({ maxRecordBytes: 1.5 })).toThrow(TypeError);
  });
});

describe('encodeRecord', () => {
  it('emits exactly one LF-terminated line for a record', () => {
    expect(encodeRecord({ id: 'req-1', type: 'prompt' })).toBe('{"id":"req-1","type":"prompt"}\n');
  });

  it('escapes a newline inside a string so it cannot break framing', () => {
    const line = encodeRecord({ message: 'first\nsecond' });

    expect(line).toBe('{"message":"first\\nsecond"}\n');
    expect(line.trimEnd().split('\n')).toHaveLength(1);
  });

  it('refuses a record that is not a JSON object', () => {
    const cases: unknown[] = [null, ['a'], 'text', 42, undefined];

    for (const value of cases) {
      expect(() => encodeRecord(value as Record<string, unknown>)).toThrow(TransportError);
    }
  });

  it('refuses a record that cannot be serialized', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    expect(() => encodeRecord(circular)).toThrow(TransportError);
    expect(() => encodeRecord({ big: 1n as unknown })).toThrow(TransportError);
  });
});

describe('describeRawRecord', () => {
  it('keeps redactRawRecord on the transport public barrel', () => {
    expect(barrelRedactRawRecord('Authorization: Bearer leak-token-123')).not.toContain(
      'leak-token-123',
    );
  });

  it('redacts credential-looking values before a line reaches a log', () => {
    const raw = '{"apiKey":"sk-live-123","nested":{"token":"abc"},"message":"hello"}';

    const described = describeRawRecord(raw);

    expect(described).toBe(
      '{"apiKey":"[redacted]","nested":{"token":"[redacted]"},"message":"hello"}',
    );
  });

  it('truncates a long line and reports the full length', () => {
    const raw = `{"pad":"${'y'.repeat(4000)}"}`;

    const described = describeRawRecord(raw);

    expect(described.length).toBeLessThan(MAX_LOGGED_RECORD_CHARS + 40);
    expect(described.startsWith(`{"pad":"yyyy`)).toBe(true);
    expect(described.endsWith(`chars)`)).toBe(true);
  });

  it('leaves a short line untouched', () => {
    expect(describeRawRecord('not json')).toBe('not json');
  });
});
