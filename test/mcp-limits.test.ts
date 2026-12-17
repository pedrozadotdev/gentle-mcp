import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRedactor } from '../src/diagnostics.js';
import { SessionError } from '../src/sessions/errors.js';
import { toToolErrorBody, toolErrorResult } from '../src/mcp/errors.js';
import {
  DEFAULT_MAX_LIMITER_BUCKETS,
  ToolLimitError,
  createToolLimiter,
  type ToolLimiterOptions,
} from '../src/mcp/limits.js';
import { createGentleMcpServer } from '../src/mcp/server.js';
import type { SessionRuntimeRegistry } from '../src/mcp/runtime.js';

const open: Array<() => Promise<void>> = [];

afterEach(async () => {
  const closers = open.splice(0).reverse();
  await Promise.all(closers.map(async (close) => close()));
});

function errorOf(result: unknown): { code: string; message: string; outcome?: string } {
  const typed = result as CallToolResult;
  const structured = typed.structuredContent as {
    error?: { code: string; message: string; outcome?: string };
  };
  if (structured.error === undefined) {
    throw new Error('expected a structured tool error');
  }
  return structured.error;
}

async function connectTestServer(toolLimits: ToolLimiterOptions) {
  const sessions = {
    list: vi.fn(() => []),
    create: vi.fn(),
    require: vi.fn(() => {
      throw new SessionError({ code: 'session_not_found', message: 'no such session' });
    }),
    close: vi.fn(),
    shutdown: vi.fn(),
  };
  // SAFETY: only list/require are reached by the tools these tests call; the
  // remaining lookup methods are present as stubs to satisfy the registry shape.
  const registry = { sessions } as unknown as SessionRuntimeRegistry;
  const server = createGentleMcpServer({
    runtimes: registry,
    log: () => {},
    version: '0.0.0',
    redactor: createRedactor(),
    toolLimits,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'gentle-mcp-limits-test', version: '1.0.0' });
  await client.connect(clientTransport);
  open.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, sessions };
}

describe('createToolLimiter', () => {
  it('rejects an oversized input before consuming concurrency or rate budget', () => {
    const limiter = createToolLimiter({
      maxInputBytes: 20,
      maxConcurrentRequests: 1,
      requestsPerSecond: 2,
    });

    expect(() => limiter.begin('gentle_test', { message: 'x'.repeat(40) })).toThrow(ToolLimitError);
    try {
      limiter.begin('gentle_test', { message: 'x'.repeat(40) });
    } catch (error) {
      expect(error).toMatchObject({ code: 'input_too_large', limit: 20 });
    }

    const release = limiter.begin('gentle_test', {});
    release();
    const second = limiter.begin('gentle_test', {});
    second();
  });

  it('refuses unserializable values and bounds hostile tool names in errors', () => {
    const limiter = createToolLimiter({ maxInputBytes: 20, maxResponseBytes: 20 });

    expect(() => limiter.checkInput('gentle_test', () => {})).toThrow(ToolLimitError);
    expect(() => limiter.checkResponse('gentle_test', () => {})).toThrow(ToolLimitError);

    const hostileName = `${'x'.repeat(10_000)}\ncontrol`;
    try {
      limiter.checkInput(hostileName, { message: 'y'.repeat(40) });
      expect.unreachable('oversized input must be refused');
    } catch (error) {
      expect(error).toMatchObject({ code: 'input_too_large' });
      const message = (error as Error).message;
      expect(message.length).toBeLessThan(200);
      expect(message).not.toContain('\n');
      expect(message).not.toContain('x'.repeat(200));
    }
  });

  it('refuses a response above the configured byte ceiling', () => {
    const limiter = createToolLimiter({ maxResponseBytes: 20 });

    expect(() => limiter.checkResponse('gentle_test', { value: 'x'.repeat(30) })).toThrow(
      ToolLimitError,
    );
    try {
      limiter.checkResponse('gentle_test', { value: 'x'.repeat(30) });
    } catch (error) {
      expect(error).toMatchObject({ code: 'response_too_large' });
    }
    expect(() => limiter.checkResponse('gentle_test', { value: 'ok' })).not.toThrow();
  });

  it('bounds concurrent calls and releases idempotently', () => {
    const limiter = createToolLimiter({ maxConcurrentRequests: 1 });
    const release = limiter.begin('gentle_test', {});

    expect(() => limiter.begin('gentle_test', {})).toThrow(
      expect.objectContaining({ code: 'too_many_requests' }),
    );
    release();
    release();
    const next = limiter.begin('gentle_test', {});
    expect(() => limiter.begin('gentle_test', {})).toThrow(
      expect.objectContaining({ code: 'too_many_requests' }),
    );
    next();
  });

  it('rate-limits per tool with a refilling token bucket', () => {
    let now = 0;
    const limiter = createToolLimiter({
      requestsPerSecond: 2,
      now: () => now,
    });

    for (let index = 0; index < 2; index += 1) {
      limiter.begin('gentle_a', {})();
    }
    expect(() => limiter.begin('gentle_a', {})).toThrow(
      expect.objectContaining({ code: 'rate_limited' }),
    );
    // Another tool has its own bucket.
    expect(() => limiter.begin('gentle_b', {})).not.toThrow();

    now = 500;
    expect(() => limiter.begin('gentle_a', {})).not.toThrow();
    expect(() => limiter.begin('gentle_a', {})).toThrow(
      expect.objectContaining({ code: 'rate_limited' }),
    );
  });

  it('bounds token-bucket state for arbitrary tool names and evicts least-recently-used tools', () => {
    const limiter = createToolLimiter({ requestsPerSecond: 1, maxBuckets: 4 });

    for (let index = 0; index < 1_000; index += 1) {
      limiter.begin(`untrusted_${index}`, {})();
    }

    expect(limiter.bucketCount()).toBe(4);
    expect(() => limiter.begin('untrusted_999', {})).toThrow(
      expect.objectContaining({ code: 'rate_limited' }),
    );
    const revived = limiter.begin('untrusted_0', {});
    revived();
    expect(limiter.bucketCount()).toBe(4);
  });

  it('applies the default bucket bound and does not create buckets for rejected inputs', () => {
    const defaultBound = createToolLimiter({ requestsPerSecond: 100 });
    for (let index = 0; index < 2_000; index += 1) {
      defaultBound.begin(`arbitrary_${index}`, {})();
    }
    expect(defaultBound.bucketCount()).toBeLessThanOrEqual(DEFAULT_MAX_LIMITER_BUCKETS);

    const checkedOnly = createToolLimiter({ maxInputBytes: 20, maxBuckets: 2 });
    for (let index = 0; index < 100; index += 1) {
      checkedOnly.checkInput(`checked_${index}`, { ok: 1 });
    }
    expect(() => checkedOnly.checkInput('oversized', { message: 'x'.repeat(40) })).toThrow(
      expect.objectContaining({ code: 'input_too_large' }),
    );
    expect(checkedOnly.bucketCount()).toBe(0);
  });

  it('validates its options instead of accepting an unusable bound', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => createToolLimiter({ maxInputBytes: bad })).toThrow(TypeError);
      expect(() => createToolLimiter({ maxResponseBytes: bad })).toThrow(TypeError);
      expect(() => createToolLimiter({ maxConcurrentRequests: bad })).toThrow(TypeError);
      expect(() => createToolLimiter({ requestsPerSecond: bad })).toThrow(TypeError);
      expect(() => createToolLimiter({ maxBuckets: bad })).toThrow(TypeError);
    }
  });
});

describe('ToolLimitError mapping', () => {
  it('maps to a not-sent tool error with the stable code', () => {
    const result = toolErrorResult(
      new ToolLimitError({ code: 'rate_limited', message: 'too fast', limit: 10 }),
    );

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({ code: 'rate_limited', outcome: 'not-sent' });
    expect(
      toToolErrorBody(new ToolLimitError({ code: 'input_too_large', message: 'big' })),
    ).toEqual(expect.objectContaining({ code: 'input_too_large', outcome: 'not-sent' }));
    expect(
      toToolErrorBody(new ToolLimitError({ code: 'response_too_large', message: 'big result' })),
    ).toEqual(expect.objectContaining({ code: 'response_too_large', outcome: 'unknown' }));
  });
});

describe('MCP tool limiter integration', () => {
  it('rejects an oversized tool input before the handler touches sessions', async () => {
    const { client, sessions } = await connectTestServer({
      maxInputBytes: 40,
      maxResponseBytes: 1_024,
      maxConcurrentRequests: 4,
      requestsPerSecond: 10,
    });

    const result = (await client.callTool({
      name: 'gentle_get_session',
      arguments: { sessionId: 's'.repeat(80) },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({ code: 'input_too_large', outcome: 'not-sent' });
    expect(sessions.require).not.toHaveBeenCalled();
  });

  it('rejects oversized raw arguments even when the schema would strip them', async () => {
    const { client, sessions } = await connectTestServer({
      maxInputBytes: 40,
      maxResponseBytes: 1_024,
      maxConcurrentRequests: 4,
      requestsPerSecond: 10,
    });

    const result = (await client.callTool({
      name: 'gentle_list_sessions',
      arguments: { padding: 'x'.repeat(100) },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({ code: 'input_too_large', outcome: 'not-sent' });
    expect(sessions.list).not.toHaveBeenCalled();
  });

  it('rejects a second call over the per-tool rate limit', async () => {
    const { client } = await connectTestServer({
      maxInputBytes: 1_024,
      maxResponseBytes: 1_024,
      maxConcurrentRequests: 4,
      requestsPerSecond: 1,
    });

    const first = (await client.callTool({
      name: 'gentle_list_sessions',
      arguments: {},
    })) as CallToolResult;
    const second = (await client.callTool({
      name: 'gentle_list_sessions',
      arguments: {},
    })) as CallToolResult;

    expect(first.isError).toBeUndefined();
    expect(second.isError).toBe(true);
    expect(errorOf(second)).toMatchObject({ code: 'rate_limited', outcome: 'not-sent' });
  });

  it('refuses a result payload larger than the response ceiling', async () => {
    const { client } = await connectTestServer({
      maxInputBytes: 1_024,
      maxResponseBytes: 8,
      maxConcurrentRequests: 4,
      requestsPerSecond: 10,
    });

    const result = (await client.callTool({
      name: 'gentle_list_sessions',
      arguments: {},
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({ code: 'response_too_large', outcome: 'unknown' });
  });
});
