/**
 * Bounded tail of a child's stderr.
 *
 * The child's stderr is diagnostics, never protocol (`docs/protocols.md:138`),
 * so it is safe to read for the operator but unsafe to retain without a bound:
 * a noisy or looping child would otherwise grow the server's heap forever
 * (`docs/security.md:262` fixes a byte ring and delegates the size to #2).
 *
 * This buffer keeps the **most recent** bytes up to `maxBytes`, drops the oldest
 * first, and counts what it dropped so a report can say the tail is incomplete
 * instead of implying it is the whole story. Bytes are kept as bytes; only
 * {@link StderrTail.snapshot} decodes them, so a chunk that splits a multi-byte
 * character at the cap degrades to a replacement character instead of throwing.
 */

/** Retained stderr bytes by default. */
export const DEFAULT_STDERR_TAIL_BYTES = 8192;

/** Construction options for {@link StderrTail}. */
export interface StderrTailOptions {
  readonly maxBytes?: number;
}

/** What the tail holds right now, plus how much it had to forget. */
export interface StderrTailSnapshot {
  /** Retained bytes decoded as UTF-8; may start or end mid-character. */
  readonly text: string;
  /** Retained bytes. */
  readonly bytes: number;
  /** Bytes evicted since the buffer was created. */
  readonly droppedBytes: number;
  /** Bytes ever appended, retained or not. */
  readonly totalBytes: number;
}

/**
 * Retention ring over the child's stderr.
 *
 * Dropping is measured in bytes rather than lines so a single pathological line
 * cannot push the buffer over its bound.
 */
export class StderrTail {
  readonly #maxBytes: number;
  readonly #chunks: Buffer[] = [];
  #retained = 0;
  #dropped = 0;
  #total = 0;

  constructor(options: StderrTailOptions = {}) {
    const max = options.maxBytes ?? DEFAULT_STDERR_TAIL_BYTES;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new TypeError(`maxBytes must be a positive integer, received ${JSON.stringify(max)}`);
    }
    this.#maxBytes = max;
  }

  /** Largest number of retained bytes. */
  get maxBytes(): number {
    return this.#maxBytes;
  }

  /** Appends one stderr chunk, evicting the oldest bytes past the cap. */
  append(chunk: string | Buffer): void {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (bytes.length === 0) {
      return;
    }

    this.#total += bytes.length;
    this.#retained += bytes.length;
    this.#chunks.push(bytes);
    this.#trim();
  }

  /** The retained tail plus its accounting. */
  snapshot(): StderrTailSnapshot {
    return {
      text: Buffer.concat(this.#chunks).toString('utf8'),
      bytes: this.#retained,
      droppedBytes: this.#dropped,
      totalBytes: this.#total,
    };
  }

  #trim(): void {
    while (this.#retained > this.#maxBytes) {
      const head = this.#chunks[0];
      if (head === undefined) {
        return;
      }

      const excess = this.#retained - this.#maxBytes;
      if (head.length <= excess) {
        this.#chunks.shift();
        this.#retained -= head.length;
        this.#dropped += head.length;
        continue;
      }

      // Copy rather than subarray so the evicted prefix is not retained by the
      // slice, which would keep a large stderr chunk alive for a small tail.
      this.#chunks[0] = Buffer.from(head.subarray(excess));
      this.#retained -= excess;
      this.#dropped += excess;
    }
  }
}
