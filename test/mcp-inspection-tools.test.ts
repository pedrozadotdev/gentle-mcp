/**
 * Observation and supervision tool tests (issue #9, T3, S2, S4, S6, S8, S9,
 * S10, S12, S14, S18).
 *
 * Like the issue #8 Desktop tool tests, the session and Desktop RPC client are
 * real and only the child is fake. The fake advertises the exact contract each
 * test wants, records every request it receives, and answers only scripted
 * methods so a forwarded call cannot hide an unadvertised method.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { createRedactor } from '../src/diagnostics.js';
import { afterEach, describe, expect, it } from 'vitest';

import type { CompatibilityResult } from '../src/compat.js';
import {
  DESKTOP_RPC_COMMAND,
  DESKTOP_RPC_PROMPT_PREFIX,
  DESKTOP_RPC_SCHEMA,
  DESKTOP_RPC_WIDGET,
} from '../src/desktop/index.js';
import type { SessionLookup } from '../src/mcp/runtime.js';
import { SessionRuntimeRegistry } from '../src/mcp/runtime.js';
import { createGentleMcpServer } from '../src/mcp/server.js';
import { SessionError } from '../src/sessions/errors.js';
import { ManagedSession } from '../src/sessions/session.js';
import type { ProcessTransport, TransportEvent } from '../src/transport/index.js';

/** A verdict the session accepts; no launcher is involved in this test. */
const COMPATIBLE: CompatibilityResult = {
  kind: 'compatible',
  code: 'supported',
  reason: 'gentle-shell 5.3.0 and pi 1.10.0 satisfy the supported floors',
  shellVersion: '5.3.0',
  piVersion: '1.10.0',
};

/** One scripted Desktop RPC answer: the child's `data`, or the error it reports. */
type DesktopAnswer =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

/** The stable failure envelope every failing tool call carries. */
interface ToolError {
  readonly code: string;
  readonly message: string;
  readonly method?: string;
  readonly capabilities?: {
    readonly state: string;
    readonly methods: readonly string[];
    readonly events: readonly string[];
  };
}

interface FakeDesktopOptions {
  /** The methods this session advertises, exactly as the child would list them. */
  readonly advertised: readonly string[];
  /** One scripted answer per advertised method, keyed by Desktop RPC method name. */
  readonly answers?: ReadonlyMap<string, DesktopAnswer>;
}

/**
 * The transport surface a session uses, with no child behind it.
 *
 * `send` is the only writer: a `/gentle:desktop {json}` prompt is answered the way
 * the child's publisher answers it, with a `setWidget` record carrying one
 * response line, while every other frame is only recorded.
 */
class FakeDesktopTransport {
  readonly sent: Record<string, unknown>[] = [];
  readonly #handlers = new Set<(event: TransportEvent) => void>();
  readonly #advertised: readonly string[];
  readonly #answers: ReadonlyMap<string, DesktopAnswer>;

  constructor(options: FakeDesktopOptions) {
    this.#advertised = options.advertised;
    this.#answers = options.answers ?? new Map();
  }

  get state(): 'ready' {
    return 'ready';
  }

  get pid(): number {
    return 4_242;
  }

  get exitInfo(): null {
    return null;
  }

  get pendingRequests(): number {
    return 0;
  }

  get advertised(): readonly string[] {
    return this.#advertised;
  }

  subscribe(handler: (event: TransportEvent) => void): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  async request(frame: Record<string, unknown>): Promise<unknown> {
    this.sent.push(frame);
    return {};
  }

  async send(frame: Record<string, unknown>): Promise<void> {
    this.sent.push(frame);
    const message = frame['message'];
    if (typeof message !== 'string' || !message.startsWith(DESKTOP_RPC_PROMPT_PREFIX)) {
      return;
    }
    const request = JSON.parse(message.slice(DESKTOP_RPC_PROMPT_PREFIX.length)) as {
      requestId: string;
      method: string;
      params: unknown;
    };
    this.#reply(request.requestId, this.#answerFor(request));
  }

  /** The Desktop RPC methods the server wrote, in the order it wrote them. */
  desktopMethods(): string[] {
    return this.#desktopRequests().map((request) => request.method);
  }

  /** The params of the last request written for `method`, or `undefined`. */
  lastDesktopParams(method: string): unknown {
    return this.#desktopRequests()
      .filter((request) => request.method === method)
      .at(-1)?.params;
  }

  emit(record: Record<string, unknown>): void {
    for (const handler of this.#handlers) {
      handler({ kind: 'record', record });
    }
  }

  #desktopRequests(): { method: string; params: unknown }[] {
    const requests: { method: string; params: unknown }[] = [];
    for (const frame of this.sent) {
      const message = frame['message'];
      if (typeof message !== 'string' || !message.startsWith(DESKTOP_RPC_PROMPT_PREFIX)) {
        continue;
      }
      const request = JSON.parse(message.slice(DESKTOP_RPC_PROMPT_PREFIX.length)) as {
        method?: unknown;
        params?: unknown;
      };
      if (typeof request.method === 'string') {
        requests.push({ method: request.method, params: request.params });
      }
    }
    return requests;
  }

  #answerFor(request: { readonly method: string }): DesktopAnswer {
    if (request.method === 'capabilities') {
      return {
        ok: true,
        data: {
          schema: DESKTOP_RPC_SCHEMA,
          command: DESKTOP_RPC_COMMAND,
          widget: DESKTOP_RPC_WIDGET,
          methods: [...this.#advertised],
          events: [],
        },
      };
    }
    return (
      this.#answers.get(request.method) ?? {
        ok: false,
        error: {
          code: 'internal_error',
          message: `the fake child was asked for unscripted method ${request.method}`,
        },
      }
    );
  }

  #reply(requestId: string, answer: DesktopAnswer): void {
    const line = JSON.stringify(
      answer.ok
        ? { schema: DESKTOP_RPC_SCHEMA, kind: 'response', requestId, ok: true, data: answer.data }
        : {
            schema: DESKTOP_RPC_SCHEMA,
            kind: 'response',
            requestId,
            ok: false,
            error: answer.error,
          },
    );
    this.emit({
      type: 'extension_ui_request',
      id: `ui-${requestId}`,
      method: 'setWidget',
      widgetKey: DESKTOP_RPC_WIDGET,
      widgetLines: [line],
    });
  }
}

interface SessionUnderTest {
  readonly session: ManagedSession;
  readonly transport: FakeDesktopTransport;
}

function buildSession(id: string, transport: FakeDesktopTransport): SessionUnderTest {
  const session = new ManagedSession({
    id,
    workspaceRoot: '/tmp',
    transport: transport as unknown as ProcessTransport,
    lifecycleToken: { generation: 1, startedAt: '2026-01-01T00:00:00.000Z' },
    compat: COMPATIBLE,
    createdAt: '2026-01-01T00:00:00.000Z',
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });
  return { session, transport };
}

/** A lookup over fixed sessions: creation and closing are not under test here. */
function lookupOf(sessions: readonly ManagedSession[]): SessionLookup {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return {
    create: async () => {
      throw new Error('create is not used in this test');
    },
    require: (id: string) => {
      const session = byId.get(id);
      if (session === undefined) {
        throw new SessionError({ code: 'session_not_found', message: `no session ${id}` });
      }
      return session;
    },
    list: () => [],
    close: async () => {
      throw new Error('close is not used in this test');
    },
    shutdown: async () => ({ sessions: [], failures: [] }),
  };
}

interface Harness {
  readonly client: Client;
  readonly registry: SessionRuntimeRegistry;
}

const harnesses: Harness[] = [];

async function openHarness(sessions: readonly SessionUnderTest[]): Promise<Harness> {
  const registry = new SessionRuntimeRegistry({
    sessions: lookupOf(sessions.map((entry) => entry.session)),
    bounds: { desktopRequestTimeoutMs: 1_000 },
    log: () => {},
  });
  const server = createGentleMcpServer({
    runtimes: registry,
    log: () => {},
    version: '0.0.0',
    redactor: createRedactor(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'gentle-mcp-test', version: '1.0.0' });
  await client.connect(clientTransport);

  const harness: Harness = { client, registry };
  harnesses.push(harness);
  return harness;
}

function payloadOf<T>(result: CallToolResult): T {
  expect(result.isError ?? false).toBe(false);
  return result.structuredContent as T;
}

function errorOf(result: CallToolResult): ToolError {
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: ToolError }).error;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness !== undefined) {
      await harness.client.close();
      await harness.registry.dispose();
    }
  }
});

interface ForwardedPayload {
  readonly sessionId: string;
  readonly method: string;
  readonly data: unknown;
  readonly truncated: boolean;
}

const FORWARDING_CASES = [
  {
    tool: 'gentle_cancel_job',
    method: 'cancel_job',
    args: { jobId: 'job-1' },
    params: { id: 'job-1' },
    data: { job: { id: 'job-1', status: 'cancelled' } },
  },
  {
    tool: 'gentle_get_config',
    method: 'get_config',
    args: { store: 'profiles' },
    params: { store: 'profiles' },
    data: { store: 'profiles', config: { active: 'default' } },
  },
  {
    tool: 'gentle_get_permission_mode',
    method: 'get_permission_mode',
    args: {},
    params: {},
    data: { mode: 'ask' },
  },
  {
    tool: 'gentle_get_review_mode',
    method: 'get_review_mode',
    args: {},
    params: {},
    data: { mode: 'normal' },
  },
  {
    tool: 'gentle_get_usage_stats',
    method: 'get_usage_stats',
    args: {},
    params: {},
    data: { inputTokens: 10, outputTokens: 20 },
  },
  {
    tool: 'gentle_get_subscription_usage',
    method: 'get_subscription_usage',
    args: {},
    params: {},
    data: { providers: [] },
  },
  {
    tool: 'gentle_get_profile_binding',
    method: 'get_profile_binding',
    args: {},
    params: {},
    data: { profile: null },
  },
] as const;

const CONFIG_STORES = [
  'profiles',
  'models',
  'profile_fallbacks',
  'subagents',
  'pins',
  'managed_assets',
  'persona',
  'banner',
  'notifications',
  'mcp',
  'pi_settings',
  'claude_bridge',
] as const;

describe('capability-gated observation and supervision tools', () => {
  it('forwards each advertised method with its exact params and normalized metadata', async () => {
    for (const entry of FORWARDING_CASES) {
      const transport = new FakeDesktopTransport({
        advertised: ['capabilities', entry.method],
        answers: new Map([[entry.method, { ok: true, data: entry.data }]]),
      });
      const { client } = await openHarness([buildSession('session-1', transport)]);

      const payload = payloadOf<ForwardedPayload>(
        (await client.callTool({
          name: entry.tool,
          arguments: { sessionId: 'session-1', ...entry.args },
        })) as CallToolResult,
      );

      expect(payload.sessionId, entry.tool).toBe('session-1');
      expect(payload.method, entry.tool).toBe(entry.method);
      expect(payload.data, entry.tool).toEqual(entry.data);
      expect(payload.truncated, entry.tool).toBe(false);
      expect(transport.lastDesktopParams(entry.method), entry.tool).toEqual(entry.params);
      expect(transport.desktopMethods(), entry.tool).toEqual(['capabilities', entry.method]);
    }
  });

  it('forwards supplied usage selectors and subscription provider', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_usage_stats', 'get_subscription_usage'],
      answers: new Map<string, DesktopAnswer>([
        ['get_usage_stats', { ok: true, data: { inputTokens: 1 } }],
        ['get_subscription_usage', { ok: true, data: { providers: [{ id: 'anthropic' }] } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    await client.callTool({
      name: 'gentle_get_usage_stats',
      arguments: { sessionId: 'session-1', range: '30d', scope: 'all' },
    });
    expect(transport.lastDesktopParams('get_usage_stats')).toEqual({
      range: '30d',
      scope: 'all',
    });

    await client.callTool({
      name: 'gentle_get_subscription_usage',
      arguments: { sessionId: 'session-1', provider: 'anthropic' },
    });
    expect(transport.lastDesktopParams('get_subscription_usage')).toEqual({
      provider: 'anthropic',
    });
  });

  it('accepts exactly the documented config stores and rejects an unknown store', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_config'],
      answers: new Map<string, DesktopAnswer>([
        ['get_config', { ok: true, data: { store: 'profiles' } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    for (const store of CONFIG_STORES) {
      const result = (await client.callTool({
        name: 'gentle_get_config',
        arguments: { sessionId: 'session-1', store },
      })) as CallToolResult;
      payloadOf<ForwardedPayload>(result);
      expect(transport.lastDesktopParams('get_config')).toEqual({ store });
    }

    const beforeInvalid = transport.desktopMethods();
    const invalid = (await client.callTool({
      name: 'gentle_get_config',
      arguments: { sessionId: 'session-1', store: 'not_a_store' },
    })) as CallToolResult;
    expect(invalid.isError).toBe(true);
    expect(transport.desktopMethods()).toEqual(beforeInvalid);
  });

  it('refuses every unadvertised method with unsupported_method and capability metadata', async () => {
    const transport = new FakeDesktopTransport({ advertised: ['capabilities'] });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    for (const entry of FORWARDING_CASES) {
      const result = (await client.callTool({
        name: entry.tool,
        arguments: { sessionId: 'session-1', ...entry.args },
      })) as CallToolResult;

      const error = errorOf(result);
      expect(error.code, entry.tool).toBe('unsupported_method');
      expect(error.method, entry.tool).toBe(entry.method);
      expect(error.capabilities, entry.tool).toEqual({
        state: 'ready',
        methods: ['capabilities'],
        events: [],
      });
      // Only the first call probes capabilities; no refused method is written.
      expect(transport.desktopMethods(), entry.tool).not.toContain(entry.method);
    }
    expect(transport.desktopMethods()).toEqual(['capabilities']);
  });

  it('refuses an unknown session id for every new tool', async () => {
    const transport = new FakeDesktopTransport({ advertised: ['capabilities'] });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    for (const entry of FORWARDING_CASES) {
      const result = (await client.callTool({
        name: entry.tool,
        arguments: { sessionId: 'nope', ...entry.args },
      })) as CallToolResult;
      expect(errorOf(result).code, entry.tool).toBe('session_not_found');
    }
    expect(transport.desktopMethods()).toEqual([]);
  });

  it('rejects malformed ids and providers by schema before any Desktop call', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'cancel_job', 'get_config', 'get_subscription_usage'],
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const invalidCalls = [
      ['gentle_cancel_job', { sessionId: 'session-1', jobId: '' }],
      ['gentle_cancel_job', { sessionId: 'session-1', jobId: 'j'.repeat(257) }],
      ['gentle_get_subscription_usage', { sessionId: 'session-1', provider: '' }],
      ['gentle_get_subscription_usage', { sessionId: 'session-1', provider: 'p'.repeat(129) }],
      ['gentle_get_config', { sessionId: 'session-1', store: 'unknown' }],
    ] as const;

    for (const [name, arguments_] of invalidCalls) {
      const result = (await client.callTool({ name, arguments: arguments_ })) as CallToolResult;
      expect(result.isError, `${name} ${JSON.stringify(arguments_)}`).toBe(true);
    }
    expect(transport.desktopMethods()).toEqual([]);
  });

  it('sends cancel_job only to the addressed session when both own the same job id', async () => {
    const firstTransport = new FakeDesktopTransport({
      advertised: ['capabilities', 'cancel_job'],
      answers: new Map<string, DesktopAnswer>([
        ['cancel_job', { ok: true, data: { job: { id: 'job-1', status: 'cancelled' } } }],
      ]),
    });
    const secondTransport = new FakeDesktopTransport({
      advertised: ['capabilities', 'cancel_job'],
      answers: new Map<string, DesktopAnswer>([
        ['cancel_job', { ok: true, data: { job: { id: 'job-1', status: 'running' } } }],
      ]),
    });
    const { client } = await openHarness([
      buildSession('session-1', firstTransport),
      buildSession('session-2', secondTransport),
    ]);

    const first = payloadOf<ForwardedPayload>(
      (await client.callTool({
        name: 'gentle_cancel_job',
        arguments: { sessionId: 'session-1', jobId: 'job-1' },
      })) as CallToolResult,
    );
    expect(first.sessionId).toBe('session-1');
    expect(first.data).toEqual({ job: { id: 'job-1', status: 'cancelled' } });
    expect(firstTransport.desktopMethods()).toEqual(['capabilities', 'cancel_job']);
    expect(secondTransport.desktopMethods()).toEqual([]);

    const second = payloadOf<ForwardedPayload>(
      (await client.callTool({
        name: 'gentle_cancel_job',
        arguments: { sessionId: 'session-2', jobId: 'job-1' },
      })) as CallToolResult,
    );
    expect(second.sessionId).toBe('session-2');
    expect(second.data).toEqual({ job: { id: 'job-1', status: 'running' } });
    expect(firstTransport.desktopMethods()).toEqual(['capabilities', 'cancel_job']);
    expect(secondTransport.desktopMethods()).toEqual(['capabilities', 'cancel_job']);
  });

  it('preserves child truncation metadata on a cancel_job response', async () => {
    const childData = {
      job: { id: 'job-1', status: 'cancelled' },
      output: 'partial tail',
      truncated: true,
      originalBytes: 900,
    };
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'cancel_job'],
      answers: new Map<string, DesktopAnswer>([['cancel_job', { ok: true, data: childData }]]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const payload = payloadOf<{
      data: unknown;
      truncated: boolean;
      truncation: {
        limitBytes: number;
        originalBytes: number;
        returnedBytes: number;
        continuation: string;
      };
    }>(
      (await client.callTool({
        name: 'gentle_cancel_job',
        arguments: { sessionId: 'session-1', jobId: 'job-1' },
      })) as CallToolResult,
    );

    expect(payload.data).toEqual(childData);
    expect(payload.truncated).toBe(true);
    expect(payload.truncation.limitBytes).toBe(256 * 1024);
    expect(payload.truncation.originalBytes).toBe(900);
    expect(payload.truncation.returnedBytes).toBe(Buffer.byteLength(JSON.stringify(childData)));
    expect(payload.truncation.continuation).toBe('not supported');
  });

  it('bounds a large observation payload through the shared output helpers', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_config'],
      answers: new Map<string, DesktopAnswer>([
        ['get_config', { ok: true, data: { store: 'models', blob: 'x'.repeat(400_000) } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const result = (await client.callTool({
      name: 'gentle_get_config',
      arguments: { sessionId: 'session-1', store: 'models' },
    })) as CallToolResult;
    const payload = payloadOf<{
      data: {
        truncated: boolean;
        preview: string;
        originalBytes: number;
        limitBytes: number;
      };
      truncated: boolean;
      truncation: {
        limitBytes: number;
        originalBytes: number;
        returnedBytes: number;
        continuation: string;
      };
    }>(result);

    expect(payload.truncated).toBe(true);
    expect(payload.truncation.limitBytes).toBe(256 * 1024);
    expect(payload.truncation.originalBytes).toBeGreaterThan(256 * 1024);
    expect(payload.truncation.returnedBytes).toBe(Buffer.byteLength(payload.data.preview, 'utf8'));
    expect(payload.truncation.continuation).toBe('not supported');
    expect(payload.data.truncated).toBe(true);
    expect(payload.data.originalBytes).toBe(payload.truncation.originalBytes);
    expect(payload.data.limitBytes).toBe(256 * 1024);
    expect(Buffer.byteLength(payload.data.preview, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(JSON.stringify(result).length).toBeLessThan(256 * 1024);
  });
});
