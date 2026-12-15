/**
 * Capability-gated Desktop RPC tool tests (issue #8, T6, S4, S15).
 *
 * The capability contract is a per-session fact (`docs/protocols.md:351`), so the
 * only honest way to prove "tools follow what the session advertises" is to let
 * the test write the advertisement. The session here is real and so is the
 * Desktop RPC client; only the child is a fake, which answers one scripted
 * `capabilities` contract and one scripted answer per advertised method.
 *
 * That boundary proves the two things S4 and S15 ask for:
 *
 * - a method the session advertises is forwarded and the child's `data` reaches
 *   the caller unchanged;
 * - a method the session does not advertise is refused locally with
 *   `unsupported_method`, and nothing is written to the child — so no tool can
 *   fabricate an empty list for a capability a version does not have.
 *
 * `gentle_get_status` reports the session's contract, and every Desktop-backed
 * tool resolves it through the same client before forwarding a method: a tool
 * works as the first call of a fresh session, without the caller having to probe
 * first. The tests below cover both orders.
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
  type DesktopSnapshot,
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

/** The `desktop` block of a `gentle_get_status` payload. */
interface DesktopStatus {
  readonly state: string;
  readonly capabilities: { readonly methods: readonly string[] } | null;
  readonly snapshot?: DesktopSnapshot;
  readonly snapshotError?: ToolError;
  readonly capabilitiesError?: ToolError;
}

/** The stable failure envelope every failing tool call carries. */
interface ToolError {
  readonly code: string;
  readonly message: string;
  readonly method?: string;
  readonly remoteCode?: string;
  readonly capabilities?: {
    readonly state: string;
    readonly methods: readonly string[];
    readonly events: readonly string[];
  };
}

/** The `gentle_get_status` payload, narrowed to the fields these tests read. */
interface StatusPayload {
  readonly session: { readonly id: string; readonly state: string };
  readonly events: { readonly sessionId: string; readonly retained: number };
  readonly desktop: DesktopStatus;
}

interface FakeDesktopOptions {
  /** The methods this session advertises, exactly as the child would list them. */
  readonly advertised: readonly string[];
  /** One scripted answer per advertised method, keyed by Desktop RPC method name. */
  readonly answers?: ReadonlyMap<string, DesktopAnswer>;
  /** Never answers a Desktop RPC request, the way a session without that surface behaves. */
  readonly silent?: boolean;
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
  readonly #silent: boolean;

  constructor(options: FakeDesktopOptions) {
    this.#advertised = options.advertised;
    this.#answers = options.answers ?? new Map();
    this.#silent = options.silent ?? false;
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

  /** The methods this session advertises, so a test can state its own contract. */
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
    if (this.#silent) {
      return;
    }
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

  /**
   * Publishes one sequenced desktop event, the way the child's own publisher does.
   *
   * A method reply is not an event: only an `{kind:'event', seq, event}` envelope
   * is, which is why this is separate from {@link #reply}.
   */
  emitDesktopEvent(seq: number, event: string, data: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq, event, data });
    this.emit({
      type: 'extension_ui_request',
      id: `ui-event-${String(seq)}`,
      method: 'setWidget',
      widgetKey: DESKTOP_RPC_WIDGET,
      widgetLines: [line],
    });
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
    // A method this child was not scripted for is reported as a remote failure,
    // never as data: a test that reaches it must see that the server forwarded
    // something the session did not advertise.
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

async function openHarness(
  sessions: readonly SessionUnderTest[],
  bounds: { readonly desktopRequestTimeoutMs?: number } = { desktopRequestTimeoutMs: 1_000 },
): Promise<Harness> {
  const registry = new SessionRuntimeRegistry({
    sessions: lookupOf(sessions.map((entry) => entry.session)),
    bounds,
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

/**
 * The contract a controller learns before choosing a tool.
 *
 * `gentle_get_status` is the one tool that probes the session's capabilities, so
 * reading it first is the documented way to discover what this version supports.
 */
async function discover(client: Client, sessionId: string): Promise<DesktopStatus> {
  const status = payloadOf<StatusPayload>(
    (await client.callTool({
      name: 'gentle_get_status',
      arguments: { sessionId },
    })) as CallToolResult,
  );
  expect(status.desktop.state).toBe('ready');
  return status.desktop;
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

describe('capability-gated Desktop RPC tools', () => {
  it('forwards an advertised method and returns the child data unchanged', async () => {
    const childData = {
      jobs: [{ id: 'job-1', label: 'build', status: 'running' }],
      truncated: false,
    };
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_snapshot', 'list_jobs'],
      answers: new Map([['list_jobs', { ok: true, data: childData }]]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const desktop = await discover(client, 'session-1');
    expect(desktop.capabilities?.methods).toContain('list_jobs');

    const listed = payloadOf<{ sessionId: string; method: string; data: unknown }>(
      (await client.callTool({
        name: 'gentle_list_jobs',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );

    expect(listed.sessionId).toBe('session-1');
    expect(listed.method).toBe('list_jobs');
    expect(listed.data).toEqual(childData);
    // The probe and the tool call are the only things written: the tool forwarded
    // the one method it owns and added nothing of its own.
    expect(transport.desktopMethods()).toEqual(['capabilities', 'list_jobs']);
  });

  it('discovers the contract on the first Desktop tool call', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'list_jobs'],
      answers: new Map([['list_jobs', { ok: true, data: { jobs: [], truncated: false } }]]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    // No `gentle_get_status` first: a controller may call the tool it needs
    // straight away, and the capability refusal must not be a discovery artefact.
    const listed = payloadOf<{ method: string }>(
      (await client.callTool({
        name: 'gentle_list_jobs',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );

    expect(listed.method).toBe('list_jobs');
    expect(transport.desktopMethods()).toEqual(['capabilities', 'list_jobs']);
  });

  it('refuses a method the session does not advertise without calling it', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_snapshot', 'list_jobs'],
      answers: new Map([['list_jobs', { ok: true, data: { jobs: [] } }]]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    await discover(client, 'session-1');

    const result = (await client.callTool({
      name: 'gentle_list_agents',
      arguments: { sessionId: 'session-1' },
    })) as CallToolResult;

    const error = errorOf(result);
    expect(error.code).toBe('unsupported_method');
    expect(error.method).toBe('list_subagents');
    // Only `capabilities` was written: a refused method never reaches the child,
    // which is why the refusal is explicit instead of a fabricated empty list.
    expect(transport.desktopMethods()).toEqual(['capabilities']);
    expect(Object.keys(result.structuredContent ?? {})).toEqual(['error']);
  });

  it('reads the snapshot sections the caller selected', async () => {
    const jobsSection = [{ id: 'job-1', label: 'build', status: 'running' }];
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_snapshot', 'list_jobs'],
      answers: new Map([['get_snapshot', { ok: true, data: { jobs: jobsSection, seq: 12 } }]]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const status = payloadOf<StatusPayload>(
      (await client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: 'session-1', sections: ['jobs'] },
      })) as CallToolResult,
    );

    expect(status.desktop.state).toBe('ready');
    expect(status.desktop.snapshotError).toBeUndefined();
    expect(status.desktop.snapshot?.requested).toEqual(['jobs']);
    expect(status.desktop.snapshot?.sections['jobs']).toEqual(jobsSection);
    expect(status.desktop.snapshot?.missing).toEqual([]);
    expect(status.desktop.snapshot?.unparsed).toBe(false);
    expect(status.desktop.snapshot?.seq).toBe(12);
    // The caller's own selection is what the child was asked for.
    expect(transport.lastDesktopParams('get_snapshot')).toEqual({ sections: ['jobs'] });
  });

  it('still reports the session when the snapshot method is not advertised', async () => {
    const transport = new FakeDesktopTransport({ advertised: ['capabilities', 'list_jobs'] });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const result = (await client.callTool({
      name: 'gentle_get_status',
      arguments: { sessionId: 'session-1', sections: ['jobs'] },
    })) as CallToolResult;

    const status = payloadOf<StatusPayload>(result);
    // The session facts are always available, so a missing capability is reported
    // inside the desktop block instead of failing the call.
    expect(status.session.id).toBe('session-1');
    expect(status.session.state).toBe('ready');
    expect(status.events.sessionId).toBe('session-1');
    expect(status.events.retained).toBeGreaterThanOrEqual(0);
    expect(status.desktop.capabilities?.methods).toEqual(['capabilities', 'list_jobs']);
    expect(status.desktop.snapshot).toBeUndefined();
    expect(status.desktop.snapshotError?.code).toBe('unsupported_method');
    expect(status.desktop.capabilitiesError).toBeUndefined();
    // Nothing asked for a snapshot this session never advertised.
    expect(transport.desktopMethods()).toEqual(['capabilities']);
  });

  it('refuses changes instead of inventing an empty change list', async () => {
    const transport = new FakeDesktopTransport({ advertised: ['capabilities', 'get_snapshot'] });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    await discover(client, 'session-1');

    const result = (await client.callTool({
      name: 'gentle_get_changes',
      arguments: { sessionId: 'session-1' },
    })) as CallToolResult;

    const error = errorOf(result);
    expect(error.code).toBe('unsupported_method');
    expect(error.method).toBe('get_changes');
    expect(result.structuredContent).not.toHaveProperty('data');
    expect(transport.desktopMethods()).toEqual(['capabilities']);
  });

  it('retains a published desktop event in the session event stream', async () => {
    const transport = new FakeDesktopTransport({ advertised: ['capabilities'] });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    // Any Desktop-backed tool creates the client, and the runtime attaches the
    // bridge when it does; status is the one that works on a bare contract.
    await client.callTool({ name: 'gentle_get_status', arguments: { sessionId: 'session-1' } });
    transport.emitDesktopEvent(1, 'session_snapshot', { branch: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const page = payloadOf<{ events: { kind: string }[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1', afterSequence: 0 },
      })) as CallToolResult,
    );

    // Desktop observations are evidence like any other: the runtime bridges them
    // into the stream instead of dropping them, which is what makes the advertised
    // `desktop_event` filter reachable at all.
    expect(page.events.map((event) => event.kind)).toContain('desktop_event');
  });

  it('stops re-probing a session that never answers capabilities', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'list_jobs'],
      silent: true,
    });
    // A tight runtime ceiling: the status probe must compose with it instead of
    // overriding it with its own bound.
    const { client } = await openHarness([buildSession('session-1', transport)], {
      desktopRequestTimeoutMs: 150,
    });

    const startedAt = Date.now();
    const first = (await client.callTool({
      name: 'gentle_list_jobs',
      arguments: { sessionId: 'session-1' },
    })) as CallToolResult;
    expect(first.isError).toBe(true);
    expect(transport.desktopMethods()).toEqual(['capabilities']);

    const second = (await client.callTool({
      name: 'gentle_list_jobs',
      arguments: { sessionId: 'session-1' },
    })) as CallToolResult;
    expect(second.isError).toBe(true);

    const status = payloadOf<StatusPayload>(
      (await client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(status.desktop.state).toBe('failed');
    expect(status.desktop.capabilities).toBeNull();

    // One probe, ever: a failed one is neither retried by the forwarding tools nor
    // by a status read, and no call waited the client's 60 s default.
    expect(transport.desktopMethods()).toEqual(['capabilities']);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });

  it('reports a probe in flight as discovery, not as a failure', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'list_jobs'],
      silent: true,
    });
    // A long bound, so the status read is guaranteed to land while the probe the
    // forwarding call started is still in flight.
    const { client } = await openHarness([buildSession('session-1', transport)], {
      desktopRequestTimeoutMs: 1_000,
    });

    const forwarding = client.callTool({
      name: 'gentle_list_jobs',
      arguments: { sessionId: 'session-1' },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const status = payloadOf<StatusPayload>(
      (await client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );

    // Someone else owns the probe, so this read says so. Calling it a failure —
    // and telling the caller to reopen the session — would be wrong while a probe
    // that may still succeed is running.
    expect(status.desktop.state).toBe('discovering');
    expect(status.desktop.capabilitiesError).toBeUndefined();

    await forwarding;
  });

  it('normalizes job output and diff replies while preserving child fields', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_job_output', 'get_change_diff'],
      answers: new Map<string, DesktopAnswer>([
        [
          'get_job_output',
          { ok: true, data: { job: { id: 'job-1', status: 'done' }, output: 'tail' } },
        ],
        [
          'get_change_diff',
          {
            ok: true,
            data: { diff: 'line\n', added: 1, root: 'child-root' },
          },
        ],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const job = payloadOf<{
      data: { output: string; truncated: boolean; job: unknown };
      truncated: boolean;
      truncation?: unknown;
    }>(
      (await client.callTool({
        name: 'gentle_get_job_output',
        arguments: { sessionId: 'session-1', jobId: 'job-1' },
      })) as CallToolResult,
    );
    expect(job.data).toEqual({
      job: { id: 'job-1', status: 'done' },
      output: 'tail',
      truncated: false,
    });
    expect(job.truncated).toBe(false);
    expect(job.truncation).toBeUndefined();

    const diff = payloadOf<{
      data: {
        diff: string;
        root: string;
        path: string;
        truncated: boolean;
        bytes: number;
        added: number;
      };
      truncated: boolean;
    }>(
      (await client.callTool({
        name: 'gentle_get_diff',
        arguments: { sessionId: 'session-1', root: 'req-root', path: 'src/a.ts' },
      })) as CallToolResult,
    );
    expect(diff.data).toEqual({
      diff: 'line\n',
      added: 1,
      root: 'child-root',
      path: 'src/a.ts',
      truncated: false,
      bytes: 5,
    });
    expect(diff.truncated).toBe(false);
  });

  it('bounds a large forwarded payload and exposes truncation metadata', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'list_jobs'],
      answers: new Map<string, DesktopAnswer>([
        ['list_jobs', { ok: true, data: { jobs: [], blob: 'x'.repeat(400_000) } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const result = (await client.callTool({
      name: 'gentle_list_jobs',
      arguments: { sessionId: 'session-1' },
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
    expect(payload.truncation.continuation).toContain('not supported');
    expect(payload.data.truncated).toBe(true);
    expect(payload.data.originalBytes).toBe(payload.truncation.originalBytes);
    expect(payload.data.limitBytes).toBe(256 * 1024);
    expect(Buffer.byteLength(payload.data.preview, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    // Both the structured payload and the text rendering stay bounded.
    expect(JSON.stringify(result).length).toBeLessThan(256 * 1024);
  });

  it('includes capability metadata in the tool error for an unadvertised method', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'get_snapshot', 'list_jobs'],
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);
    await discover(client, 'session-1');

    const error = errorOf(
      (await client.callTool({
        name: 'gentle_list_agents',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );

    expect(error.capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'get_snapshot', 'list_jobs'],
      events: [],
    });
  });

  it('forwards the documented parameter names of every method it owns', async () => {
    const transport = new FakeDesktopTransport({
      advertised: [
        'capabilities',
        'get_subagent_thread',
        'cancel_subagent',
        'get_job_output',
        'get_change_diff',
      ],
      answers: new Map<string, DesktopAnswer>([
        ['get_subagent_thread', { ok: true, data: { items: [] } }],
        ['cancel_subagent', { ok: true, data: { agent: { id: 'agent-1' } } }],
        ['get_job_output', { ok: true, data: { output: '' } }],
        ['get_change_diff', { ok: true, data: { diff: '' } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    await client.callTool({
      name: 'gentle_get_agent_thread',
      arguments: { sessionId: 'session-1', agentId: 'agent-1', sinceVersion: 7 },
    });
    expect(transport.lastDesktopParams('get_subagent_thread')).toEqual({
      id: 'agent-1',
      sinceVersion: 7,
    });

    await client.callTool({
      name: 'gentle_cancel_agent',
      arguments: { sessionId: 'session-1', agentId: 'agent-2' },
    });
    expect(transport.lastDesktopParams('cancel_subagent')).toEqual({ id: 'agent-2' });

    await client.callTool({
      name: 'gentle_get_job_output',
      arguments: { sessionId: 'session-1', jobId: 'job-1' },
    });
    expect(transport.lastDesktopParams('get_job_output')).toEqual({ id: 'job-1' });

    await client.callTool({
      name: 'gentle_get_diff',
      arguments: { sessionId: 'session-1', root: 'root-1', path: 'src/a.ts' },
    });
    expect(transport.lastDesktopParams('get_change_diff')).toEqual({
      root: 'root-1',
      path: 'src/a.ts',
    });
  });
});
