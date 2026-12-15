/**
 * Child-session observation and switch tests (issue #9, T4, S5, S8, S9, S10,
 * S11, S12, S15, S18, D8).
 *
 * The session and Desktop RPC client are real and only the child is fake. The
 * fake advertises the capability contract of the current child session and can
 * change it between calls, so a switch can be checked to re-probe the replacement
 * contract instead of reusing the old one.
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
import { MAX_FORWARDED_JSON_BYTES, MAX_FORWARDED_PREVIEW_BYTES } from '../src/mcp/output.js';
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
  readonly outcome?: 'not-sent' | 'unknown';
  readonly method?: string;
  readonly remoteCode?: string;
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
  /** Methods whose request is recorded but never answered (timeout/cancel cases). */
  readonly silent?: readonly string[];
  /** Methods whose outer prompt is rejected before the domain method runs. */
  readonly rejectPrompt?: readonly string[];
  /** A Desktop event emitted in its own widget record before one method's reply. */
  readonly eventBeforeReply?: {
    readonly method: string;
    readonly event: string;
    readonly seq: number;
    readonly data?: Record<string, unknown>;
  };
  /** A Desktop event appended to the same widget record as one method's reply. */
  readonly eventAfterReply?: {
    readonly method: string;
    readonly event: string;
    readonly seq: number;
    readonly data?: Record<string, unknown>;
  };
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
  #advertised: string[];
  readonly #answers: ReadonlyMap<string, DesktopAnswer>;
  readonly #silent: Set<string>;
  readonly #rejectPrompt: Set<string>;
  readonly #eventBeforeReply: FakeDesktopOptions['eventBeforeReply'];
  readonly #eventAfterReply: FakeDesktopOptions['eventAfterReply'];
  #processState: 'ready' | 'failed' = 'ready';
  #exitInfo: {
    readonly code: number | null;
    readonly signal: 'SIGKILL' | null;
    readonly at: string;
  } | null = null;

  constructor(options: FakeDesktopOptions) {
    this.#advertised = [...options.advertised];
    this.#answers = options.answers ?? new Map();
    this.#silent = new Set(options.silent ?? []);
    this.#rejectPrompt = new Set(options.rejectPrompt ?? []);
    this.#eventBeforeReply = options.eventBeforeReply;
    this.#eventAfterReply = options.eventAfterReply;
  }

  get state(): 'ready' | 'failed' {
    return this.#processState;
  }

  get pid(): number {
    return 4_242;
  }

  get exitInfo(): {
    readonly code: number | null;
    readonly signal: 'SIGKILL' | null;
    readonly at: string;
  } | null {
    return this.#exitInfo;
  }

  get pendingRequests(): number {
    return 0;
  }

  get advertised(): readonly string[] {
    return this.#advertised;
  }

  /** Changes the contract the fake child advertises for the next probe. */
  advertise(methods: readonly string[]): void {
    this.#advertised = [...methods];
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
    if (this.#rejectPrompt.has(request.method)) {
      this.emit({
        type: 'response',
        id: frame['id'],
        command: 'prompt',
        success: false,
        error: 'rejected before execution',
      });
      return;
    }
    if (this.#silent.has(request.method)) {
      return;
    }
    if (this.#eventBeforeReply?.method === request.method) {
      this.emit({
        type: 'extension_ui_request',
        id: `ui-before-${request.requestId}`,
        method: 'setWidget',
        widgetKey: DESKTOP_RPC_WIDGET,
        widgetLines: [this.#eventLine(this.#eventBeforeReply)],
      });
    }
    const answer = this.#answerFor(request);
    if (this.#eventAfterReply?.method === request.method) {
      this.emit({
        type: 'extension_ui_request',
        id: `ui-${request.requestId}`,
        method: 'setWidget',
        widgetKey: DESKTOP_RPC_WIDGET,
        widgetLines: [
          this.#responseLine(request.requestId, answer),
          this.#eventLine(this.#eventAfterReply),
        ],
      });
      return;
    }
    this.#reply(request.requestId, answer);
  }

  #eventLine(event: {
    readonly event: string;
    readonly seq: number;
    readonly data?: Record<string, unknown>;
  }): string {
    return JSON.stringify({
      schema: DESKTOP_RPC_SCHEMA,
      kind: 'event',
      seq: event.seq,
      event: event.event,
      data: event.data ?? {},
    });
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

  /** Simulates a child exit while requests are in flight. */
  fail(): void {
    this.#processState = 'failed';
    const at = '2026-01-01T00:00:00.000Z';
    this.#exitInfo = { code: null, signal: 'SIGKILL', at };
    for (const handler of this.#handlers) {
      handler({ kind: 'state', state: 'failed', previous: 'ready' });
      handler({
        kind: 'exit',
        exit: this.#exitInfo,
        stderr: { text: '', bytes: 0, droppedBytes: 0, totalBytes: 0 },
        state: 'failed',
      });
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

  #responseLine(requestId: string, answer: DesktopAnswer): string {
    return JSON.stringify(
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
  }

  #reply(requestId: string, answer: DesktopAnswer): void {
    this.emit({
      type: 'extension_ui_request',
      id: `ui-${requestId}`,
      method: 'setWidget',
      widgetKey: DESKTOP_RPC_WIDGET,
      widgetLines: [this.#responseLine(requestId, answer)],
    });
  }
}

interface SessionUnderTest {
  readonly session: ManagedSession;
  readonly transport: FakeDesktopTransport;
}

function buildSession(
  id: string,
  transport: FakeDesktopTransport,
  workspaceRoot = '/tmp',
): SessionUnderTest {
  const session = new ManagedSession({
    id,
    workspaceRoot,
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
  options: { readonly desktopRequestTimeoutMs?: number } = {},
): Promise<Harness> {
  const registry = new SessionRuntimeRegistry({
    sessions: lookupOf(sessions.map((entry) => entry.session)),
    bounds: { desktopRequestTimeoutMs: options.desktopRequestTimeoutMs ?? 1_000 },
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

interface ChildSessionListPayload {
  readonly sessionId: string;
  readonly method: string;
  readonly data: { readonly sessions?: unknown; readonly nextCursor?: unknown };
  readonly truncated: boolean;
}

interface ChildSessionSwitchPayload {
  readonly sessionId: string;
  readonly method: string;
  readonly data: unknown;
  readonly truncated: boolean;
  readonly child: {
    readonly targetSessionId: string;
    readonly currentSessionId: string | null;
    readonly changed: boolean | null;
    readonly cancelled: boolean | null;
  };
  readonly truncation?: {
    readonly limitBytes: number;
    readonly originalBytes: number;
    readonly returnedBytes: number;
    readonly continuation: string;
  };
}

describe('child-session observation and switch tools', () => {
  it('forwards list_sessions with empty params when selectors are omitted and returns nextCursor', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'list_sessions'],
      answers: new Map<string, DesktopAnswer>([
        [
          'list_sessions',
          {
            ok: true,
            data: { sessions: [{ id: 'saved-1' }], nextCursor: 'cursor-2' },
          },
        ],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const payload = payloadOf<ChildSessionListPayload>(
      (await client.callTool({
        name: 'gentle_list_child_sessions',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );

    expect(payload.sessionId).toBe('session-1');
    expect(payload.method).toBe('list_sessions');
    expect(payload.data).toEqual({ sessions: [{ id: 'saved-1' }], nextCursor: 'cursor-2' });
    expect(payload.truncated).toBe(false);
    expect(transport.lastDesktopParams('list_sessions')).toEqual({});
    expect(transport.desktopMethods()).toEqual(['capabilities', 'list_sessions']);
  });

  it('forwards every supplied list selector and preserves child pagination metadata', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'list_sessions'],
      answers: new Map<string, DesktopAnswer>([
        [
          'list_sessions',
          {
            ok: true,
            data: { sessions: [{ id: 'saved-2' }], nextCursor: 'page-2' },
          },
        ],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const payload = payloadOf<ChildSessionListPayload>(
      (await client.callTool({
        name: 'gentle_list_child_sessions',
        arguments: {
          sessionId: 'session-1',
          scope: 'all',
          limit: 25,
          cursor: 'page-1',
        },
      })) as CallToolResult,
    );

    expect(payload.data.nextCursor).toBe('page-2');
    expect(transport.lastDesktopParams('list_sessions')).toEqual({
      scope: 'all',
      limit: 25,
      cursor: 'page-1',
    });
  });

  it('refuses list_sessions with unsupported_method and capability metadata when absent', async () => {
    const transport = new FakeDesktopTransport({ advertised: ['capabilities'] });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const result = (await client.callTool({
      name: 'gentle_list_child_sessions',
      arguments: { sessionId: 'session-1' },
    })) as CallToolResult;

    const error = errorOf(result);
    expect(error.code).toBe('unsupported_method');
    expect(error.method).toBe('list_sessions');
    expect(error.capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities'],
      events: [],
    });
    expect(transport.desktopMethods()).toEqual(['capabilities']);
  });

  it('switches the child session with exact params and keeps the managed MCP session id', async () => {
    const childData = {
      id: 'child-target-2',
      changed: true,
      cancelled: false,
      state: { active: true },
    };
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([['switch_session', { ok: true, data: childData }]]),
    });
    const { client, registry } = await openHarness([buildSession('session-1', transport)]);
    const before = registry.runtime('session-1').session.snapshot();

    const result = (await client.callTool({
      name: 'gentle_switch_child_session',
      arguments: {
        sessionId: 'session-1',
        targetSessionId: 'saved-2',
        scope: 'project',
      },
    })) as CallToolResult;
    const payload = payloadOf<ChildSessionSwitchPayload>(result);

    expect(payload.sessionId).toBe('session-1');
    expect(payload.sessionId).not.toBe('saved-2');
    expect(payload.sessionId).not.toBe('child-target-2');
    expect(payload.method).toBe('switch_session');
    expect(payload.data).toEqual(childData);
    expect(payload.truncated).toBe(false);
    expect(payload.child).toEqual({
      targetSessionId: 'saved-2',
      currentSessionId: 'child-target-2',
      changed: true,
      cancelled: false,
    });
    expect(transport.lastDesktopParams('switch_session')).toEqual({
      id: 'saved-2',
      scope: 'project',
    });

    const after = registry.runtime('session-1').session.snapshot();
    expect(after.id).toBe(before.id);
    expect(after.workspaceRoot).toBe(before.workspaceRoot);
    expect(after).toEqual(before);
  });

  it('marks the switch boundary in the event stream so prior history stays prior', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([
        ['switch_session', { ok: true, data: { id: 'child-target-2', changed: true } }],
      ]),
    });
    const { client, registry } = await openHarness([buildSession('session-1', transport)]);
    // Materialize the runtime and its stream before emitting the prior record.
    registry.runtime('session-1');

    transport.emit({ type: 'custom_event', marker: 'before-switch' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    payloadOf<ChildSessionSwitchPayload>(
      (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
      })) as CallToolResult,
    );

    transport.emit({ type: 'custom_event', marker: 'after-switch' });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const page = payloadOf<{
      events: {
        kind: string;
        state?: string;
        outcome?: string;
        sessionId?: string;
        targetSessionId?: string;
        currentSessionId?: string | null;
        record?: { marker?: string };
      }[];
    }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    const beforeIndex = page.events.findIndex(
      (event) => event.kind === 'child_record' && event.record?.marker === 'before-switch',
    );
    const attemptIndex = page.events.findIndex(
      (event) => event.kind === 'session_switch_attempt' && event.state === 'pending',
    );
    const markerIndex = page.events.findIndex((event) => event.kind === 'session_switched');
    const afterIndex = page.events.findIndex(
      (event) => event.kind === 'child_record' && event.record?.marker === 'after-switch',
    );
    expect(beforeIndex).toBeGreaterThanOrEqual(0);
    expect(attemptIndex).toBeGreaterThan(beforeIndex);
    expect(markerIndex).toBeGreaterThan(attemptIndex);
    expect(afterIndex).toBeGreaterThan(markerIndex);
    expect(page.events[attemptIndex]).toMatchObject({
      kind: 'session_switch_attempt',
      state: 'pending',
      sessionId: 'session-1',
      targetSessionId: 'saved-2',
    });
    expect(page.events[markerIndex]).toMatchObject({
      kind: 'session_switched',
      outcome: 'confirmed',
      sessionId: 'session-1',
      targetSessionId: 'saved-2',
      currentSessionId: 'child-target-2',
    });
  });

  it('publishes the switch boundary before a replacement Desktop event in the same widget record', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([
        ['switch_session', { ok: true, data: { id: 'child-target-2', changed: true } }],
      ]),
      eventAfterReply: {
        method: 'switch_session',
        event: 'session_snapshot',
        seq: 1,
        data: { marker: 'replacement-session' },
      },
    });
    const { client, registry } = await openHarness([buildSession('session-1', transport)]);
    const observed: string[] = [];
    const unsubscribe = registry
      .runtime('session-1')
      .desktop()
      .subscribeSync((event) => {
        if (event.kind === 'switch_attempt') {
          observed.push(`attempt:${event.state}`);
        }
        if (event.kind === 'switch_boundary') {
          observed.push(`boundary:${event.outcome}`);
        }
      });

    payloadOf<ChildSessionSwitchPayload>(
      (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
      })) as CallToolResult,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    unsubscribe();

    expect(observed).toEqual(['attempt:pending', 'boundary:confirmed']);

    const page = payloadOf<{ events: Record<string, unknown>[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    const attemptIndex = page.events.findIndex(
      (event) => event['kind'] === 'session_switch_attempt' && event['state'] === 'pending',
    );
    const markerIndex = page.events.findIndex((event) => event['kind'] === 'session_switched');
    const eventIndex = page.events.findIndex((event) => event['kind'] === 'desktop_event');
    expect(attemptIndex).toBeGreaterThanOrEqual(0);
    expect(markerIndex).toBeGreaterThan(attemptIndex);
    expect(eventIndex).toBeGreaterThan(markerIndex);
    expect(page.events[markerIndex]).toMatchObject({
      kind: 'session_switched',
      outcome: 'confirmed',
      sessionId: 'session-1',
      targetSessionId: 'saved-2',
      currentSessionId: 'child-target-2',
    });
    expect(page.events[eventIndex]).toMatchObject({
      kind: 'desktop_event',
      event: 'session_snapshot',
      data: { marker: 'replacement-session' },
    });
  });

  it('attaches an early Desktop event to the pending switch attempt before the response', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([
        ['switch_session', { ok: true, data: { id: 'child-target-2', changed: true } }],
      ]),
      eventBeforeReply: {
        method: 'switch_session',
        event: 'session_snapshot',
        seq: 1,
        data: { marker: 'early-event' },
      },
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    payloadOf<ChildSessionSwitchPayload>(
      (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
      })) as CallToolResult,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    const page = payloadOf<{ events: Record<string, unknown>[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    const attemptIndex = page.events.findIndex(
      (event) => event['kind'] === 'session_switch_attempt' && event['state'] === 'pending',
    );
    const eventIndex = page.events.findIndex(
      (event) =>
        event['kind'] === 'desktop_event' &&
        (event['data'] as { marker?: string } | undefined)?.marker === 'early-event',
    );
    const markerIndex = page.events.findIndex((event) => event['kind'] === 'session_switched');
    expect(attemptIndex).toBeGreaterThanOrEqual(0);
    expect(eventIndex).toBeGreaterThan(attemptIndex);
    expect(markerIndex).toBeGreaterThan(eventIndex);
    expect(page.events[markerIndex]).toMatchObject({ outcome: 'confirmed' });
  });

  it('does not mark a switch boundary for explicit no-op or cancellation answers', async () => {
    const cases = [
      { label: 'no-op', childData: { id: 'target-1', changed: false, cancelled: false } },
      { label: 'cancelled', childData: { changed: true, cancelled: true } },
    ] as const;

    for (const entry of cases) {
      const transport = new FakeDesktopTransport({
        advertised: ['capabilities', 'switch_session'],
        answers: new Map<string, DesktopAnswer>([
          ['switch_session', { ok: true, data: entry.childData }],
        ]),
      });
      const { client } = await openHarness([buildSession('session-1', transport)]);

      payloadOf<ChildSessionSwitchPayload>(
        (await client.callTool({
          name: 'gentle_switch_child_session',
          arguments: { sessionId: 'session-1', targetSessionId: 'target-1' },
        })) as CallToolResult,
      );
      const page = payloadOf<{ events: Record<string, unknown>[] }>(
        (await client.callTool({
          name: 'gentle_get_events',
          arguments: { sessionId: 'session-1' },
        })) as CallToolResult,
      );
      expect(
        page.events.some((event) => event['kind'] === 'session_switched'),
        entry.label,
      ).toBe(false);
      expect(
        page.events
          .filter((event) => event['kind'] === 'session_switch_attempt')
          .map((event) => event['state']),
        entry.label,
      ).toEqual(['pending', 'closed']);
    }
  });

  it('marks an ambiguous boundary when a successful answer lacks switch facts', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([
        ['switch_session', { ok: true, data: { id: 'child-target-2', cancelled: false } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const payload = payloadOf<ChildSessionSwitchPayload>(
      (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
      })) as CallToolResult,
    );
    expect(payload.child).toEqual({
      targetSessionId: 'saved-2',
      currentSessionId: 'child-target-2',
      changed: null,
      cancelled: false,
    });

    const page = payloadOf<{ events: Record<string, unknown>[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(page.events.find((event) => event['kind'] === 'session_switched')).toMatchObject({
      kind: 'session_switched',
      outcome: 'unknown',
      sessionId: 'session-1',
      targetSessionId: 'saved-2',
      currentSessionId: null,
    });
  });

  it('marks an ambiguous boundary after a switch request times out post-write', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      silent: ['switch_session'],
    });
    const { client } = await openHarness([buildSession('session-1', transport)], {
      desktopRequestTimeoutMs: 40,
    });

    const result = (await client.callTool({
      name: 'gentle_switch_child_session',
      arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
    })) as CallToolResult;
    const error = errorOf(result);
    expect(error.code).toBe('request_timeout');
    expect(error.outcome).toBe('unknown');
    expect(error.capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'switch_session'],
      events: [],
    });
    expect(transport.desktopMethods()).toEqual(['capabilities', 'switch_session']);

    const page = payloadOf<{ events: Record<string, unknown>[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(page.events.find((event) => event['kind'] === 'session_switched')).toMatchObject({
      kind: 'session_switched',
      outcome: 'unknown',
      sessionId: 'session-1',
      targetSessionId: 'saved-2',
      currentSessionId: null,
    });
  });

  it('marks an ambiguous boundary when a written switch request is cancelled', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      silent: ['switch_session'],
    });
    const { client, registry } = await openHarness([buildSession('session-1', transport)]);

    const pending = client.callTool({
      name: 'gentle_switch_child_session',
      arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
    }) as Promise<CallToolResult>;
    await expect.poll(() => transport.desktopMethods().includes('switch_session')).toBe(true);
    await registry.runtime('session-1').desktop().close();

    const error = errorOf(await pending);
    expect(error.code).toBe('cancelled');
    expect(error.outcome).toBe('unknown');
    const page = payloadOf<{ events: Record<string, unknown>[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(page.events.find((event) => event['kind'] === 'session_switched')).toMatchObject({
      kind: 'session_switched',
      outcome: 'unknown',
      sessionId: 'session-1',
      targetSessionId: 'saved-2',
      currentSessionId: null,
    });
  });

  it('marks an ambiguous boundary on a transport failure with unknown outcome', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      silent: ['switch_session'],
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const pending = client.callTool({
      name: 'gentle_switch_child_session',
      arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
    }) as Promise<CallToolResult>;
    await expect.poll(() => transport.desktopMethods().includes('switch_session')).toBe(true);
    transport.fail();

    const error = errorOf(await pending);
    expect(error.code).toBe('transport_failure');
    expect(error.outcome).toBe('unknown');
    const page = payloadOf<{ events: Record<string, unknown>[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(page.events.find((event) => event['kind'] === 'session_switched')).toMatchObject({
      kind: 'session_switched',
      outcome: 'unknown',
      sessionId: 'session-1',
      targetSessionId: 'saved-2',
      currentSessionId: null,
    });
  });

  it('does not mark a boundary when the prompt is rejected before execution', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      rejectPrompt: ['switch_session'],
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const result = (await client.callTool({
      name: 'gentle_switch_child_session',
      arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
    })) as CallToolResult;
    const error = errorOf(result);
    expect(error.code).toBe('prompt_rejected');
    expect(error.outcome).toBe('not-sent');
    expect(error.capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'switch_session'],
      events: [],
    });
    const page = payloadOf<{ events: Record<string, unknown>[] }>(
      (await client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(page.events.some((event) => event['kind'] === 'session_switched')).toBe(false);
    expect(
      page.events
        .filter((event) => event['kind'] === 'session_switch_attempt')
        .map((event) => event['state']),
    ).toEqual(['pending', 'closed']);
  });

  it('closes the attempt without a boundary for known pre-execution failures', async () => {
    const cases = [
      { code: 'not_found', expectedCode: 'remote_error', remoteCode: 'not_found' },
      {
        code: 'sessions_unavailable',
        expectedCode: 'remote_error',
        remoteCode: 'sessions_unavailable',
      },
      { code: 'invalid_request', expectedCode: 'invalid_request', remoteCode: undefined },
      { code: 'session_switching', expectedCode: 'session_switching', remoteCode: undefined },
    ] as const;

    for (const entry of cases) {
      const transport = new FakeDesktopTransport({
        advertised: ['capabilities', 'switch_session', 'list_sessions'],
        answers: new Map<string, DesktopAnswer>([
          [
            'switch_session',
            { ok: false, error: { code: entry.code, message: `refused: ${entry.code}` } },
          ],
          ['list_sessions', { ok: true, data: { sessions: [] } }],
        ]),
      });
      const { client } = await openHarness([buildSession('session-1', transport)]);

      const result = (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
      })) as CallToolResult;
      const error = errorOf(result);
      expect(error.code, entry.code).toBe(entry.expectedCode);
      expect(error.remoteCode, entry.code).toBe(entry.remoteCode);
      expect(error.outcome, entry.code).toBe('not-sent');
      expect(error.capabilities, entry.code).toEqual({
        state: 'ready',
        methods: ['capabilities', 'switch_session', 'list_sessions'],
        events: [],
      });

      const page = payloadOf<{ events: Record<string, unknown>[] }>(
        (await client.callTool({
          name: 'gentle_get_events',
          arguments: { sessionId: 'session-1' },
        })) as CallToolResult,
      );
      expect(
        page.events.some((event) => event['kind'] === 'session_switched'),
        entry.code,
      ).toBe(false);
      expect(
        page.events
          .filter((event) => event['kind'] === 'session_switch_attempt')
          .map((event) => event['state']),
        entry.code,
      ).toEqual(['pending', 'closed']);

      payloadOf<ChildSessionListPayload>(
        (await client.callTool({
          name: 'gentle_list_child_sessions',
          arguments: { sessionId: 'session-1' },
        })) as CallToolResult,
      );
      // A pre-execution refusal did not reset capabilities, so no second probe ran.
      expect(transport.desktopMethods(), entry.code).toEqual([
        'capabilities',
        'switch_session',
        'list_sessions',
      ]);
    }
  });

  it('isolates a session switch to the addressed managed session and omits absent scope', async () => {
    const firstTransport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([
        ['switch_session', { ok: true, data: { id: 'shared-target', changed: true } }],
      ]),
    });
    const secondTransport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([
        ['switch_session', { ok: true, data: { id: 'shared-target', changed: true } }],
      ]),
    });
    const { client, registry } = await openHarness([
      buildSession('session-a', firstTransport, '/workspace-a'),
      buildSession('session-b', secondTransport, '/workspace-b'),
    ]);
    const before = registry.runtime('session-a').session.snapshot();

    const payload = payloadOf<ChildSessionSwitchPayload>(
      (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-a', targetSessionId: 'shared-target' },
      })) as CallToolResult,
    );

    expect(payload.sessionId).toBe('session-a');
    expect(payload.child.targetSessionId).toBe('shared-target');
    expect(firstTransport.lastDesktopParams('switch_session')).toEqual({ id: 'shared-target' });
    expect(firstTransport.desktopMethods()).toEqual(['capabilities', 'switch_session']);
    expect(secondTransport.desktopMethods()).toEqual([]);

    const after = registry.runtime('session-a').session.snapshot();
    expect(after.id).toBe('session-a');
    expect(after.workspaceRoot).toBe('/workspace-a');
    expect(after).toEqual(before);
  });

  it('rejects malformed switch and list inputs by schema before any Desktop request', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session', 'list_sessions'],
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const invalidCalls = [
      ['gentle_switch_child_session', { sessionId: 'session-1', targetSessionId: '' }],
      ['gentle_switch_child_session', { sessionId: 'session-1', targetSessionId: 't'.repeat(257) }],
      [
        'gentle_switch_child_session',
        { sessionId: 'session-1', targetSessionId: 'saved-2', scope: 'invalid' },
      ],
      ['gentle_list_child_sessions', { sessionId: 'session-1', scope: 'invalid' }],
      ['gentle_list_child_sessions', { sessionId: 'session-1', limit: 0 }],
      ['gentle_list_child_sessions', { sessionId: 'session-1', limit: 51 }],
      ['gentle_list_child_sessions', { sessionId: 'session-1', cursor: '' }],
      ['gentle_list_child_sessions', { sessionId: 'session-1', cursor: 'c'.repeat(513) }],
    ] as const;

    for (const [name, arguments_] of invalidCalls) {
      const result = (await client.callTool({ name, arguments: arguments_ })) as CallToolResult;
      expect(result.isError, `${name} ${JSON.stringify(arguments_)}`).toBe(true);
    }
    expect(transport.desktopMethods()).toEqual([]);
  });

  it('re-probes capabilities after a switch and gates the next call on the new contract', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session', 'list_jobs'],
      answers: new Map<string, DesktopAnswer>([
        ['list_jobs', { ok: true, data: { jobs: [] } }],
        ['switch_session', { ok: true, data: { id: 'target-1', changed: true, cancelled: false } }],
        ['list_sessions', { ok: true, data: { sessions: [], nextCursor: null } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    payloadOf<Record<string, unknown>>(
      (await client.callTool({
        name: 'gentle_list_jobs',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(transport.desktopMethods()).toEqual(['capabilities', 'list_jobs']);

    payloadOf<ChildSessionSwitchPayload>(
      (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-1', targetSessionId: 'target-1' },
      })) as CallToolResult,
    );
    expect(transport.desktopMethods()).toEqual(['capabilities', 'list_jobs', 'switch_session']);

    // The replacement child session advertises a different contract.
    transport.advertise(['capabilities', 'switch_session', 'list_sessions']);

    const refused = (await client.callTool({
      name: 'gentle_list_jobs',
      arguments: { sessionId: 'session-1' },
    })) as CallToolResult;
    const error = errorOf(refused);
    expect(error.code).toBe('unsupported_method');
    expect(error.method).toBe('list_jobs');
    expect(error.capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'switch_session', 'list_sessions'],
      events: [],
    });
    expect(transport.desktopMethods()).toEqual([
      'capabilities',
      'list_jobs',
      'switch_session',
      'capabilities',
    ]);

    const listed = payloadOf<ChildSessionListPayload>(
      (await client.callTool({
        name: 'gentle_list_child_sessions',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(listed.data).toEqual({ sessions: [], nextCursor: null });
    expect(transport.desktopMethods()).toEqual([
      'capabilities',
      'list_jobs',
      'switch_session',
      'capabilities',
      'list_sessions',
    ]);
  });

  it('reports a no-op or cancelled child answer honestly without claiming success', async () => {
    const cases = [
      {
        label: 'no-op',
        childData: { id: 'target-1', changed: false, cancelled: false },
        expected: {
          currentSessionId: 'target-1',
          changed: false,
          cancelled: false,
        },
      },
      {
        label: 'cancelled',
        childData: { cancelled: true },
        expected: {
          currentSessionId: null,
          changed: null,
          cancelled: true,
        },
      },
    ] as const;

    for (const entry of cases) {
      const transport = new FakeDesktopTransport({
        advertised: ['capabilities', 'switch_session'],
        answers: new Map<string, DesktopAnswer>([
          ['switch_session', { ok: true, data: entry.childData }],
        ]),
      });
      const { client } = await openHarness([buildSession('session-1', transport)]);

      const result = (await client.callTool({
        name: 'gentle_switch_child_session',
        arguments: { sessionId: 'session-1', targetSessionId: 'target-1' },
      })) as CallToolResult;
      const payload = payloadOf<ChildSessionSwitchPayload>(result);

      expect(payload.child, entry.label).toEqual({
        targetSessionId: 'target-1',
        ...entry.expected,
      });
      expect(result.content[0]?.type, entry.label).toBe('text');
      expect(
        result.content[0]?.type === 'text' ? result.content[0].text : '',
        entry.label,
      ).not.toMatch(/Switched child session/);
    }
  });

  it('keeps a non-boolean cancelled field honest and treats only true as cancelled', async () => {
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([
        ['switch_session', { ok: true, data: { id: 'target-1', changed: true, cancelled: 'yes' } }],
      ]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const result = (await client.callTool({
      name: 'gentle_switch_child_session',
      arguments: { sessionId: 'session-1', targetSessionId: 'target-1' },
    })) as CallToolResult;
    const payload = payloadOf<ChildSessionSwitchPayload>(result);

    expect(payload.child).toEqual({
      targetSessionId: 'target-1',
      currentSessionId: 'target-1',
      changed: true,
      cancelled: null,
    });
    expect(result.content[0]?.type).toBe('text');
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toMatch(
      /Switched child session to target-1\./,
    );
  });

  it('keeps child switch facts from the raw answer when the payload is truncated', async () => {
    const childData = {
      id: 'child-target-2',
      changed: true,
      cancelled: false,
      blob: 'x'.repeat(MAX_FORWARDED_JSON_BYTES + 10_000),
    };
    const transport = new FakeDesktopTransport({
      advertised: ['capabilities', 'switch_session'],
      answers: new Map<string, DesktopAnswer>([['switch_session', { ok: true, data: childData }]]),
    });
    const { client } = await openHarness([buildSession('session-1', transport)]);

    const result = (await client.callTool({
      name: 'gentle_switch_child_session',
      arguments: { sessionId: 'session-1', targetSessionId: 'saved-2' },
    })) as CallToolResult;
    const payload = payloadOf<ChildSessionSwitchPayload>(result);

    expect(payload.child).toEqual({
      targetSessionId: 'saved-2',
      currentSessionId: 'child-target-2',
      changed: true,
      cancelled: false,
    });
    expect(payload.truncated).toBe(true);
    expect(payload.truncation).toMatchObject({ limitBytes: MAX_FORWARDED_JSON_BYTES });
    expect(payload.data).toMatchObject({
      truncated: true,
      limitBytes: MAX_FORWARDED_JSON_BYTES,
    });
    const bounded = payload.data as {
      readonly preview?: unknown;
      readonly originalBytes?: unknown;
    };
    expect(typeof bounded.preview).toBe('string');
    expect(Buffer.byteLength(bounded.preview as string, 'utf8')).toBeLessThanOrEqual(
      MAX_FORWARDED_PREVIEW_BYTES,
    );
    expect(bounded.originalBytes as number).toBeGreaterThan(MAX_FORWARDED_JSON_BYTES);
    expect(result.content[0]?.type).toBe('text');
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toMatch(
      /Switched child session to saved-2\./,
    );
  });
});
