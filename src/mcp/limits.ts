/**
 * Tool input, response, rate, and concurrency limits (issue #11).
 *
 * Every MCP tool call passes through one limiter before its handler runs and
 * its result is measured before it crosses the protocol boundary. Breaches fail
 * closed with a typed error (`not-sent`, because nothing reached the child)
 * rather than allowing unbounded memory, work, or payloads.
 */
import { Buffer } from 'node:buffer';

import { DEFAULT_LIMITS } from '../config.js';
import { describeArgument } from './describe.js';

/** Stable codes for a request refused by the operational limits. */
export type ToolLimitErrorCode =
  'input_too_large' | 'response_too_large' | 'rate_limited' | 'too_many_requests';

/** Construction input for {@link ToolLimitError}. */
export interface ToolLimitErrorOptions {
  readonly code: ToolLimitErrorCode;
  readonly message: string;
  readonly limit?: number;
  readonly actual?: number;
}

/** A request refused locally by a configured size, rate, or concurrency bound. */
export class ToolLimitError extends Error {
  readonly code: ToolLimitErrorCode;
  readonly limit?: number;
  readonly actual?: number;

  constructor(options: ToolLimitErrorOptions) {
    super(`${options.message} [${options.code}]`);
    this.name = 'ToolLimitError';
    this.code = options.code;
    if (options.limit !== undefined) this.limit = options.limit;
    if (options.actual !== undefined) this.actual = options.actual;
  }
}

/** Default bound on live per-tool token buckets held by one limiter. */
export const DEFAULT_MAX_LIMITER_BUCKETS = 128;

/** Construction options for a tool limiter; absent fields use safe defaults. */
export interface ToolLimiterOptions {
  /** Largest UTF-8 JSON tool input accepted before the handler runs. */
  readonly maxInputBytes?: number;
  /** Largest UTF-8 JSON tool result returned to the client. */
  readonly maxResponseBytes?: number;
  /** Live tool handlers allowed at once across the server. */
  readonly maxConcurrentRequests?: number;
  /** Token-bucket rate per tool name, in requests per second. */
  readonly requestsPerSecond?: number;
  /** Maximum live per-tool token buckets; oldest buckets are evicted first. */
  readonly maxBuckets?: number;
  /** Injectable clock for rate-limit tests. */
  readonly now?: () => number;
}

/** One limiter shared by the whole MCP server. */
export interface ToolLimiter {
  /** Refuses an input whose serialized UTF-8 size exceeds the configured cap. */
  checkInput(toolName: string, args: unknown): void;
  /** Reserves one handler slot; returns an idempotent release callback. */
  begin(toolName: string, args: unknown): () => void;
  /** Refuses a result that would exceed the configured response byte cap. */
  checkResponse(toolName: string, result: unknown): void;
  /** Number of live per-tool token buckets currently retained (bounded by maxBuckets). */
  bucketCount(): number;
}

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer, received ${JSON.stringify(value)}`);
  }
  return value;
}

function byteLength(value: unknown): number | null {
  let text: string | undefined;
  try {
    text = JSON.stringify(value ?? {});
  } catch {
    return null;
  }
  return text === undefined ? null : Buffer.byteLength(text, 'utf8');
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Builds the per-server limiter.
 *
 * Size and concurrency checks run before the rate token is consumed, so a
 * refused request never spends rate budget or leaves an in-flight count behind.
 */
export function createToolLimiter(options: ToolLimiterOptions = {}): ToolLimiter {
  const maxInputBytes = requirePositiveInteger(
    options.maxInputBytes ?? DEFAULT_LIMITS.maxToolInputBytes,
    'maxInputBytes',
  );
  const maxResponseBytes = requirePositiveInteger(
    options.maxResponseBytes ?? DEFAULT_LIMITS.maxToolResponseBytes,
    'maxResponseBytes',
  );
  const maxConcurrentRequests = requirePositiveInteger(
    options.maxConcurrentRequests ?? DEFAULT_LIMITS.maxConcurrentRequests,
    'maxConcurrentRequests',
  );
  const requestsPerSecond = requirePositiveInteger(
    options.requestsPerSecond ?? DEFAULT_LIMITS.maxRequestsPerSecond,
    'requestsPerSecond',
  );
  const maxBuckets = requirePositiveInteger(
    options.maxBuckets ?? DEFAULT_MAX_LIMITER_BUCKETS,
    'maxBuckets',
  );
  const now = options.now ?? (() => Date.now());
  const buckets = new Map<string, Bucket>();
  let inFlight = 0;

  const consumeToken = (toolName: string): boolean => {
    const current = now();
    const existing = buckets.get(toolName);
    const bucket = existing ?? { tokens: requestsPerSecond, updatedAt: current };
    if (existing) {
      // Refresh insertion order so the least-recently-used bucket is evicted.
      buckets.delete(toolName);
      buckets.set(toolName, bucket);
    } else {
      if (buckets.size >= maxBuckets) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      buckets.set(toolName, bucket);
    }
    const elapsed = Math.max(0, current - bucket.updatedAt);
    if (elapsed > 0) {
      bucket.tokens = Math.min(
        requestsPerSecond,
        bucket.tokens + (elapsed / 1_000) * requestsPerSecond,
      );
      bucket.updatedAt = current;
    }
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  };

  const checkInput = (toolName: string, args: unknown): void => {
    const name = describeArgument(toolName);
    const inputBytes = byteLength(args);
    if (inputBytes === null) {
      throw new ToolLimitError({
        code: 'input_too_large',
        message: `the ${name} input cannot be serialized for size validation`,
        limit: maxInputBytes,
      });
    }
    if (inputBytes > maxInputBytes) {
      throw new ToolLimitError({
        code: 'input_too_large',
        message: `the ${name} input is ${inputBytes} bytes, above the ${maxInputBytes} byte limit`,
        limit: maxInputBytes,
        actual: inputBytes,
      });
    }
  };

  return {
    checkInput,
    begin(toolName: string, args: unknown): () => void {
      checkInput(toolName, args);

      if (inFlight >= maxConcurrentRequests) {
        throw new ToolLimitError({
          code: 'too_many_requests',
          message: `the server already has ${inFlight} tool request(s) in flight (limit ${maxConcurrentRequests})`,
          limit: maxConcurrentRequests,
          actual: inFlight,
        });
      }

      if (!consumeToken(toolName)) {
        throw new ToolLimitError({
          code: 'rate_limited',
          message: `the ${describeArgument(toolName)} rate limit of ${requestsPerSecond} request(s) per second is reached`,
          limit: requestsPerSecond,
        });
      }

      inFlight += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight -= 1;
      };
    },

    checkResponse(toolName: string, result: unknown): void {
      const responseBytes = byteLength(result);
      if (responseBytes === null || responseBytes > maxResponseBytes) {
        const name = describeArgument(toolName);
        throw new ToolLimitError({
          code: 'response_too_large',
          message:
            responseBytes === null
              ? `the ${name} result cannot be serialized within the response bound`
              : `the ${name} result is ${responseBytes} bytes, above the ${maxResponseBytes} byte response limit`,
          limit: maxResponseBytes,
          ...(responseBytes === null ? {} : { actual: responseBytes }),
        });
      }
    },

    bucketCount(): number {
      return buckets.size;
    },
  };
}
