/**
 * Output bounds and normalization at the MCP boundary (issue #9, D5, S9, S13, S19).
 *
 * The child already bounds its own payloads, but an external agent must be able
 * to rely on the MCP answer alone: `truncated` is always a boolean, an oversized
 * payload is replaced by a bounded preview with explicit byte counts, and a
 * `continuation` note says whether more content can be fetched without ever
 * inventing a cursor the child did not return.
 */
import type { DesktopParams } from '../desktop/envelope.js';

/**
 * Maximum UTF-8 bytes of job output returned by `get_job_output`. The child
 * already tails job output around 40k; this boundary enforces the same round
 * bound in UTF-8 bytes so returned/limit metadata always uses one unit.
 */
export const MAX_JOB_OUTPUT_BYTES = 40 * 1024;
/** Maximum UTF-8 bytes of diff text returned by `get_change_diff`. */
export const MAX_DIFF_BYTES = 256 * 1024;
/** Maximum serialized JSON bytes kept for a generic forwarded answer. */
export const MAX_FORWARDED_JSON_BYTES = 256 * 1024;
/** Maximum UTF-8 bytes of the safe preview kept for an oversized answer. */
export const MAX_FORWARDED_PREVIEW_BYTES = 32 * 1024;

/** Explicit metadata attached beside a truncated tool result. */
export interface TruncationMetadata {
  readonly limitBytes: number;
  readonly originalBytes: number;
  readonly returnedBytes: number;
  readonly continuation: string;
}

/** One normalized child answer plus its boundary truncation facts. */
export interface NormalizedOutput {
  readonly data: unknown;
  readonly truncated: boolean;
  readonly truncation?: TruncationMetadata;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * Returns the longest prefix of `value` whose UTF-8 encoding fits `maxBytes`,
 * never splitting a code point.
 */
function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  let result = '';
  let bytes = 0;
  for (const char of value) {
    const size = utf8ByteLength(char);
    if (bytes + size > maxBytes) {
      break;
    }
    result += char;
    bytes += size;
  }
  return result;
}

/** Reads an optional text field strictly: only a string is text, never a coercion. */
function textValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function utf8UnitBytes(codeUnit: number): number {
  if (codeUnit <= 0x7f) {
    return 1;
  }
  if (codeUnit <= 0x7ff) {
    return 2;
  }
  return 3;
}

/** Costs the code point ending at `end` (exclusive), keeping a surrogate pair whole. */
function codePointBefore(value: string, end: number): { start: number; bytes: number } {
  const low = value.charCodeAt(end - 1);
  if (low >= 0xdc00 && low <= 0xdfff && end >= 2) {
    const high = value.charCodeAt(end - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return { start: end - 2, bytes: 4 };
    }
  }
  return { start: end - 1, bytes: utf8UnitBytes(low) };
}

/**
 * Keeps the newest tail of `value` within `maxBytes` UTF-8 bytes with a leading
 * ellipsis, never splitting a code point. The ellipsis counts toward the budget.
 */
function utf8Tail(value: string, maxBytes: number): { text: string; cut: boolean; bytes: number } {
  const totalBytes = utf8ByteLength(value);
  if (totalBytes <= maxBytes) {
    return { text: value, cut: false, bytes: totalBytes };
  }
  const ellipsis = '…';
  const budget = maxBytes - utf8ByteLength(ellipsis);
  if (budget < 0) {
    return { text: '', cut: true, bytes: 0 };
  }
  let start = value.length;
  let bytes = 0;
  while (start > 0) {
    const point = codePointBefore(value, start);
    if (bytes + point.bytes > budget) {
      break;
    }
    bytes += point.bytes;
    start = point.start;
  }
  // Only the kept tail is sliced and measured; the full payload is not copied.
  const text = `${ellipsis}${value.slice(start)}`;
  return { text, cut: true, bytes: utf8ByteLength(text) };
}

function safeSerialize(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 'null' : serialized;
  } catch {
    return '[unserializable payload]';
  }
}

function knownBytes(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function continuationFor(data: unknown): string {
  if (isPlainObject(data)) {
    const nextCursor = data['nextCursor'];
    if (
      (typeof nextCursor === 'string' && nextCursor !== '') ||
      (typeof nextCursor === 'number' && Number.isFinite(nextCursor))
    ) {
      return `Use nextCursor ${JSON.stringify(String(nextCursor))} to request the next page.`;
    }
  }
  return 'not supported';
}

/**
 * Normalizes a `get_job_output` reply: `truncated` is always boolean and the
 * output keeps the newest tail within {@link MAX_JOB_OUTPUT_BYTES} UTF-8 bytes.
 */
export function normalizeJobOutput(response: unknown): NormalizedOutput {
  const base: Record<string, unknown> = isPlainObject(response) ? response : {};
  const originalOutput = textValue(base['output']);
  const {
    text: output,
    cut,
    bytes: returnedBytes,
  } = utf8Tail(originalOutput, MAX_JOB_OUTPUT_BYTES);
  const childTruncated = base['truncated'] === true;
  const truncated = cut || childTruncated;
  const data = { ...base, output, truncated };
  if (!truncated) {
    return { data, truncated: false };
  }
  const originalBytes = cut
    ? utf8ByteLength(originalOutput)
    : knownBytes(base['originalBytes'], returnedBytes);
  return {
    data,
    truncated: true,
    truncation: {
      limitBytes: MAX_JOB_OUTPUT_BYTES,
      originalBytes,
      returnedBytes,
      continuation: cut
        ? 'poll gentle_get_job_output for newer output only; already-dropped earlier output is gone'
        : 'not supported',
    },
  };
}

/** Normalizes a `get_change_diff` reply and caps the diff on a UTF-8 boundary. */
export function normalizeChangeDiff(
  response: unknown,
  request: { readonly root?: string; readonly path?: string },
): NormalizedOutput {
  const base: Record<string, unknown> = isPlainObject(response) ? response : {};
  const root = typeof base['root'] === 'string' ? base['root'] : (request.root ?? '');
  const path = typeof base['path'] === 'string' ? base['path'] : (request.path ?? '');
  const originalDiff = textValue(base['diff']);
  const originalBytes = utf8ByteLength(originalDiff);
  const cut = originalBytes > MAX_DIFF_BYTES;
  const diff = cut ? utf8Prefix(originalDiff, MAX_DIFF_BYTES) : originalDiff;
  const returnedBytes = cut ? utf8ByteLength(diff) : originalBytes;
  const childTruncated = base['truncated'] === true;
  const truncated = cut || childTruncated;
  const data = { ...base, root, path, diff, truncated, bytes: returnedBytes };
  if (!truncated) {
    return { data, truncated: false };
  }
  const reportedOriginal = cut ? originalBytes : knownBytes(base['originalBytes'], returnedBytes);
  return {
    data,
    truncated: true,
    truncation: {
      limitBytes: MAX_DIFF_BYTES,
      originalBytes: reportedOriginal,
      returnedBytes,
      continuation: 'not supported',
    },
  };
}

/**
 * Bounds any other forwarded answer whose serialized JSON exceeds
 * {@link MAX_FORWARDED_JSON_BYTES}, leaving smaller payloads untouched.
 */
export function normalizeForwardedData(data: unknown): NormalizedOutput {
  const serialized = safeSerialize(data);
  const originalBytes = utf8ByteLength(serialized);
  if (originalBytes <= MAX_FORWARDED_JSON_BYTES) {
    const childTruncated = isPlainObject(data) && data['truncated'] === true;
    if (!childTruncated) {
      return { data, truncated: false };
    }
    return {
      data,
      truncated: true,
      truncation: {
        limitBytes: MAX_FORWARDED_JSON_BYTES,
        originalBytes: knownBytes(
          isPlainObject(data) ? data['originalBytes'] : undefined,
          originalBytes,
        ),
        returnedBytes: originalBytes,
        continuation: continuationFor(data),
      },
    };
  }
  const preview = utf8Prefix(serialized, MAX_FORWARDED_PREVIEW_BYTES);
  const returnedBytes = utf8ByteLength(preview);
  return {
    data: {
      truncated: true,
      preview,
      originalBytes,
      limitBytes: MAX_FORWARDED_JSON_BYTES,
    },
    truncated: true,
    truncation: {
      limitBytes: MAX_FORWARDED_JSON_BYTES,
      originalBytes,
      returnedBytes,
      continuation: continuationFor(data),
    },
  };
}

/** Picks the method-specific normalization, then the generic bound. */
export function normalizeDesktopOutput(
  method: string,
  data: unknown,
  params: DesktopParams = {},
): NormalizedOutput {
  if (method === 'get_job_output') {
    return normalizeJobOutput(data);
  }
  if (method === 'get_change_diff') {
    const root = params['root'];
    const path = params['path'];
    return normalizeChangeDiff(data, {
      ...(typeof root === 'string' ? { root } : {}),
      ...(typeof path === 'string' ? { path } : {}),
    });
  }
  return normalizeForwardedData(data);
}
