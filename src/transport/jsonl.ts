/**
 * Newline-delimited JSON codec and streaming reader for a child's stdout.
 *
 * ## Framing (`docs/protocols.md:130`, `:133`)
 *
 * "Exactly one JSON object per record, LF (`\n`) terminated, UTF-8 … An optional
 * preceding CR may be stripped to accept CRLF input." The reader therefore
 * splits on the LF byte only. It deliberately does **not** use `readline`, which
 * also splits on `U+2028`/`U+2029` — both valid inside a JSON string — and would
 * corrupt records.
 *
 * ## Chunk boundaries
 *
 * Bytes are buffered until a LF arrives, so a record split across chunks is
 * reassembled and a multi-byte UTF-8 code point split across two chunks decodes
 * correctly. Text is only decoded once a complete line exists.
 *
 * ## Failure is terminal (`docs/protocols.md:451`, `:452`, `docs/security.md:262`)
 *
 * A line that is not a JSON object is a protocol desync, and a line above
 * `maxRecordBytes` is refused instead of buffered without a bound. Both are
 * fatal: the reader reports one event and then quarantines itself, ignoring
 * every later chunk, because once a frame is lost the intended frame count and
 * ordering can no longer be proven — skipping the line and resuming is exactly
 * what the protocol document forbids. Trailing bytes at EOF are discarded and
 * never parsed.
 *
 * Blank and whitespace-only lines are the one exception: they carry no object,
 * so discarding one cannot hide a lost frame.
 *
 * The cap counts record bytes only — a record exactly at the cap is accepted, and
 * one byte more is not. Detection happens before a chunk is concatenated, so an
 * oversized line is refused without first being buffered in full.
 */
import { TransportError } from './errors.js';

/**
 * Largest record the reader buffers, in bytes counted between LF terminators:
 * the terminator is not part of the record and a trailing CR is.
 *
 * The protocol document fixes no limit; `docs/security.md:262` delegates it to
 * issue #2 and requires that an oversized line fails closed. One mebibyte
 * leaves an order of magnitude over the 64 KiB Desktop RPC request bound while
 * keeping a single record bounded.
 */
export const DEFAULT_MAX_RECORD_BYTES = 1024 * 1024;

/** Longest raw record text that is allowed into a log line. */
export const MAX_LOGGED_RECORD_CHARS = 512;

const LF = 0x0a;
const CR = 0x0d;

/**
 * Strict UTF-8 decoder.
 *
 * `Buffer.toString('utf8')` replaces an invalid sequence with U+FFFD, which can
 * turn a corrupt frame into valid-looking JSON — the transport would then report
 * data the child never wrote. Fatal decoding makes a non-UTF-8 line what it is: a
 * desync. Splitting on LF never splits a code point (no continuation byte is
 * 0x0A), so decoding a complete line cannot fail on a valid stream.
 */
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** One fact the reader reports for a chunk of stdout. */
export type JsonlReaderEvent =
  | { readonly kind: 'record'; readonly value: Record<string, unknown> }
  | { readonly kind: 'invalid'; readonly raw: string; readonly reason: string }
  | { readonly kind: 'oversize'; readonly bytes: number }
  | { readonly kind: 'truncated'; readonly bytes: number };

/** Construction options for {@link JsonlReader}. */
export interface JsonlReaderOptions {
  readonly maxRecordBytes?: number;
}

/**
 * Credential-looking JSON members whose value must never reach a log line.
 *
 * Conservative on purpose: it is applied to text that failed to parse, so it
 * matches the member syntactically instead of relying on a parsed tree.
 */
const CREDENTIAL_MEMBER =
  /("(?:api[_-]?key|token|secret|password|passphrase|authorization|credential|cookie|private[_-]?key)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

/** Replaces the value of every credential-looking JSON member with `[redacted]`. */
export function redactRawRecord(raw: string): string {
  return raw.replace(CREDENTIAL_MEMBER, '$1"[redacted]"');
}

/**
 * Renders a raw record for a diagnostic line: redacted, then truncated.
 *
 * The full length survives truncation as a suffix, so an operator can tell a
 * 600-byte frame from a 600 KiB one without the log line carrying either.
 */
export function describeRawRecord(raw: string, maxChars: number = MAX_LOGGED_RECORD_CHARS): string {
  const redacted = redactRawRecord(raw);
  const chars = [...redacted];
  if (chars.length <= maxChars) {
    return redacted;
  }
  return `${chars.slice(0, maxChars).join('')}… (${chars.length} chars)`;
}

/**
 * Serializes one record into a single LF-terminated line.
 *
 * `JSON.stringify` escapes LF inside strings, so a record can never carry a raw
 * newline into the framing. A value that is not a serializable JSON object is
 * refused before it can corrupt the protocol: this is local misuse, so it is
 * never written.
 *
 * @throws {TransportError} with code `invalid_record`.
 */
export function encodeRecord(record: Record<string, unknown>): string {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw new TransportError({
      code: 'invalid_record',
      message: `a protocol record must be a JSON object, received ${describeKind(record)}`,
    });
  }

  let json: string | undefined;
  try {
    json = JSON.stringify(record);
  } catch (error) {
    throw new TransportError({
      code: 'invalid_record',
      message: 'a protocol record must be JSON-serializable',
      cause: error,
    });
  }

  if (json === undefined) {
    throw new TransportError({
      code: 'invalid_record',
      message: `a protocol record must be JSON-serializable, received ${describeKind(record)}`,
    });
  }

  return `${json}\n`;
}

function describeKind(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  return `a ${typeof value}`;
}

/**
 * Splits a byte stream into JSONL records and reports how it failed.
 *
 * The reader owns no stream and performs no I/O: the transport feeds it child
 * stdout chunks and dispatches the events, which keeps it testable without a
 * child process (S14: one reader per stream is the caller's duty — this class
 * never subscribes to anything).
 */
export class JsonlReader {
  readonly #maxRecordBytes: number;
  #buffer: Buffer = Buffer.alloc(0);
  #fatal = false;
  #finished = false;

  constructor(options: JsonlReaderOptions = {}) {
    const max = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new TypeError(
        `maxRecordBytes must be a positive integer, received ${JSON.stringify(max)}`,
      );
    }
    this.#maxRecordBytes = max;
  }

  /** Bytes of the current, still unterminated record. */
  get bufferedBytes(): number {
    return this.#buffer.length;
  }

  /** True once a fatal event was reported; later chunks are ignored. */
  get quarantined(): boolean {
    return this.#fatal;
  }

  /**
   * True once {@link flush} ran. The stream is over: further chunks are dropped,
   * so the transport can report that instead of losing them silently.
   */
  get finished(): boolean {
    return this.#finished;
  }

  /** Largest record this reader accepts, in bytes. */
  get maxRecordBytes(): number {
    return this.#maxRecordBytes;
  }

  /**
   * Consumes one chunk of stdout and returns the events it completed.
   *
   * Pass a `Buffer` when the caller already has bytes (the child stdout is a
   * byte stream); a string is encoded as UTF-8.
   */
  feed(chunk: string | Buffer): JsonlReaderEvent[] {
    if (this.#fatal || this.#finished) {
      return [];
    }

    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (bytes.length === 0) {
      return [];
    }

    // Refuse an impossible record before concatenating: a single pathological
    // write must not be allocated in full only to be rejected afterwards. The
    // record is the bytes before the first LF, so the terminator is not counted
    // and a trailing CR is.
    const firstLf = bytes.indexOf(LF);
    const projected = this.#buffer.length + (firstLf === -1 ? bytes.length : firstLf);
    if (projected > this.#maxRecordBytes) {
      return [this.#oversize(projected)];
    }

    const working = this.#buffer.length === 0 ? bytes : Buffer.concat([this.#buffer, bytes]);
    this.#buffer = Buffer.alloc(0);

    const events: JsonlReaderEvent[] = [];
    let start = 0;

    for (;;) {
      const lf = working.indexOf(LF, start);
      if (lf === -1) {
        break;
      }

      const endsWithCr = lf > start && working[lf - 1] === CR;
      const line = working.subarray(start, endsWithCr ? lf - 1 : lf);
      start = lf + 1;

      const event = this.#line(line);
      if (event !== null) {
        events.push(event);
      }

      if (this.#fatal) {
        // Quarantine: the rest of this chunk belongs to a stream whose frame
        // ordering can no longer be proven.
        return events;
      }
    }

    const rest = working.subarray(start);
    if (rest.length > this.#maxRecordBytes) {
      events.push(this.#oversize(rest.length));
      return events;
    }

    // Copy so a large chunk is not retained by a small trailing fragment.
    this.#buffer = Buffer.from(rest);

    return events;
  }

  /** Marks the stream as ended and reports an unterminated trailing fragment. */
  flush(): JsonlReaderEvent[] {
    if (this.#finished) {
      return [];
    }
    this.#finished = true;

    const pending = this.#buffer.length;
    this.#buffer = Buffer.alloc(0);

    if (this.#fatal || pending === 0) {
      return [];
    }

    return [{ kind: 'truncated', bytes: pending }];
  }

  #line(line: Buffer): JsonlReaderEvent | null {
    if (line.length > this.#maxRecordBytes) {
      return this.#oversize(line.length);
    }

    if (line.length === 0) {
      return null;
    }

    let text: string;
    try {
      text = UTF8.decode(line);
    } catch {
      // No raw text to log: the bytes are not text, and echoing them would leak
      // whatever a corrupt frame was carrying.
      return this.#invalid('', `the line is not valid UTF-8 (${line.length} bytes)`);
    }

    if (text.trim() === '') {
      return null;
    }

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.#invalid(text, `the line is not valid JSON (${detail})`);
    }

    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return this.#invalid(text, `the record is not a JSON object but ${describeKind(value)}`);
    }

    return { kind: 'record', value: value as Record<string, unknown> };
  }

  #invalid(raw: string, reason: string): JsonlReaderEvent {
    this.#fatal = true;
    this.#buffer = Buffer.alloc(0);
    return { kind: 'invalid', raw, reason };
  }

  #oversize(bytes: number): JsonlReaderEvent {
    this.#fatal = true;
    this.#buffer = Buffer.alloc(0);
    return { kind: 'oversize', bytes };
  }
}
