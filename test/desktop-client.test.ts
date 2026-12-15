import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_DESKTOP_MAX_PENDING_REQUESTS,
  DEFAULT_DESKTOP_REQUEST_ID_PREFIX,
  DEFAULT_DESKTOP_REQUEST_TIMEOUT_MS,
  DESKTOP_RPC_SCHEMA,
  DESKTOP_SETTLED_ID_MEMORY,
  DESKTOP_SNAPSHOT_SECTIONS,
  DesktopRpcClient,
  DesktopRpcError,
  type DesktopClientEvent,
  type DesktopRpcClientOptions,
  type DesktopRpcTransport,
} from '../src/desktop/index.js';
import {
  ProcessTransport,
  type AbortSignalLike,
  type TransportEvent,
  type TransportOptions,
} from '../src/transport/index.js';

const FIXTURE = new URL('./fixtures/fake-desktop-child.mjs', import.meta.url).pathname;

/** Transports and clients a test created; every one is closed before the next. */
const createdTransport: ProcessTransport[] = [];
const createdClient: DesktopRpcClient[] = [];

interface Harness {
  readonly transport: ProcessTransport;
  readonly client: DesktopRpcClient;
  readonly events: DesktopClientEvent[];
  readonly logs: string[];
}

function transportOptions(): TransportOptions {
  return {
    executable: FIXTURE,
    workspaceRoot: process.cwd(),
    startupTimeoutMs: 2_000,
    shutdownGraceMs: 500,
    killGraceMs: 500,
    requestTimeoutMs: 2_000,
  };
}

async function createHarness(overrides: Partial<DesktopRpcClientOptions> = {}): Promise<Harness> {
  const logs: string[] = [];
  const transport = new ProcessTransport({
    ...transportOptions(),
    log: (level, message) => {
      logs.push(`transport ${level}: ${message}`);
    },
  });
  createdTransport.push(transport);
  await transport.start();

  const client = new DesktopRpcClient({
    transport,
    requestTimeoutMs: 1_000,
    maxPendingRequests: 4,
    log: (level, message) => {
      logs.push(`client ${level}: ${message}`);
    },
    ...overrides,
  });
  createdClient.push(client);

  const events: DesktopClientEvent[] = [];
  client.subscribe((event) => {
    events.push(event);
  });
  return { transport, client, events, logs };
}

/** Counts methods sent through the client's Desktop RPC prompt surface. */
function observeDesktopMethods(transport: ProcessTransport): string[] {
  const methods: string[] = [];
  const send = transport.send.bind(transport);
  transport.send = async (frame) => {
    const message = frame['message'];
    const prefix = '/gentle:desktop ';
    if (typeof message === 'string' && message.startsWith(prefix)) {
      const request = JSON.parse(message.slice(prefix.length)) as { method?: unknown };
      if (typeof request.method === 'string') {
        methods.push(request.method);
      }
    }
    await send(frame);
  };
  return methods;
}

/** Scripts the fake child (a plan, advertised capabilities, or an injected widget). */
async function control(
  transport: ProcessTransport,
  command: Record<string, unknown>,
): Promise<void> {
  await transport.send(command);
}

/** Settles a promise into its value or typed error, so a pending call can be awaited twice. */
async function outcome(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (value) => value,
    (error: unknown) => error,
  );
}

async function waitFor<T>(read: () => T | undefined, label: string, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Uploads a widget line the client never asked for. */
function rawWidget(lines: unknown): Record<string, unknown> {
  return { type: 'desktop_raw', lines };
}

function responseLine(requestId: string | null, data: unknown, ok = true): string {
  return JSON.stringify(
    ok
      ? { schema: DESKTOP_RPC_SCHEMA, kind: 'response', requestId, ok: true, data }
      : {
          schema: DESKTOP_RPC_SCHEMA,
          kind: 'response',
          requestId,
          ok: false,
          error: data,
        },
  );
}

function createWriteFailureTransport(
  outcome: 'not-sent' | 'unknown' | undefined,
): DesktopRpcTransport {
  let subscriber: ((event: TransportEvent) => void) | undefined;
  return {
    async send(frame) {
      const message = frame['message'];
      if (typeof message !== 'string') {
        throw new Error('expected a Desktop RPC prompt');
      }
      const request = JSON.parse(message.slice('/gentle:desktop '.length)) as {
        requestId: string;
        method: string;
      };
      if (request.method === 'capabilities') {
        subscriber?.({
          kind: 'record',
          record: {
            type: 'extension_ui_request',
            id: 'ui-capabilities',
            method: 'setWidget',
            widgetKey: 'gentle-desktop-rpc',
            widgetLines: [
              JSON.stringify({
                schema: DESKTOP_RPC_SCHEMA,
                kind: 'response',
                requestId: request.requestId,
                ok: true,
                data: {
                  schema: DESKTOP_RPC_SCHEMA,
                  command: 'gentle:desktop',
                  widget: 'gentle-desktop-rpc',
                  methods: ['capabilities', 'list_jobs'],
                  events: [],
                },
              }),
            ],
          },
        });
        return;
      }
      throw Object.assign(new Error('stdin write failed'), {
        ...(outcome === undefined ? {} : { outcome }),
      });
    },
    subscribe(handler) {
      subscriber = handler;
      return () => {
        subscriber = undefined;
      };
    },
  };
}

function eventLine(seq: number, event: string, data: unknown = {}): string {
  return JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq, event, data });
}

/**
 * A structural `AbortSignalLike` whose `aborted` answer is scripted and whose
 * listeners are observable, so the cancellation ordering can be driven
 * deterministically instead of raced with a real timer.
 */
interface TrackedSignal {
  readonly signal: AbortSignalLike;
  readonly listeners: Set<() => void>;
  readonly reads: number;
  abort(): void;
}

function createTrackedSignal(script?: (readIndex: number) => boolean): TrackedSignal {
  const listeners = new Set<() => void>();
  let reads = 0;
  let aborted = false;

  const signal: AbortSignalLike = {
    get aborted(): boolean {
      reads += 1;
      return script === undefined ? aborted : script(reads);
    },
    addEventListener(_type: 'abort', listener: () => void): void {
      listeners.add(listener);
    },
    removeEventListener(_type: 'abort', listener: () => void): void {
      listeners.delete(listener);
    },
  };

  return {
    signal,
    listeners,
    get reads(): number {
      return reads;
    },
    abort(): void {
      aborted = true;
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

afterEach(async () => {
  await Promise.all(createdClient.splice(0).map(async (client) => client.close()));
  await Promise.all(createdTransport.splice(0).map(async (transport) => transport.shutdown()));
});

describe('DesktopRpcClient documented defaults', () => {
  it('keeps the public pending, settled-id and request-id defaults stable', () => {
    expect(DEFAULT_DESKTOP_MAX_PENDING_REQUESTS).toBe(64);
    expect(DESKTOP_SETTLED_ID_MEMORY).toBe(1024);
    expect(DEFAULT_DESKTOP_REQUEST_ID_PREFIX).toBe('desktop');
  });
});

describe('DesktopRpcClient capability discovery', () => {
  it('refuses every other method until capabilities are discovered', async () => {
    const { transport, client } = await createHarness();
    // If the refused call had been written, this plan would turn it into an
    // internal_error instead of a local refusal.
    await control(transport, {
      type: 'desktop_plan',
      method: 'get_snapshot',
      ok: false,
      error: { code: 'internal_error', message: 'should not be reached yet' },
    });

    const refused = await outcome(client.call('get_snapshot'));
    expect(refused).toBeInstanceOf(DesktopRpcError);
    expect((refused as DesktopRpcError).code).toBe('capabilities_unavailable');
    expect(client.capabilityState).toBe('unknown');
    expect(client.pendingRequests).toBe(0);

    await control(transport, {
      type: 'desktop_plan',
      method: 'capabilities',
      delayMs: 100,
    });
    const discovery = client.probeCapabilities();
    await waitFor(
      () => (client.capabilityState === 'discovering' ? true : undefined),
      'first capability discovery to start',
    );
    const refusedDuringDiscovery = await outcome(client.call('get_snapshot'));
    expect((refusedDuringDiscovery as DesktopRpcError).code).toBe('capabilities_unavailable');
    expect(client.pendingRequests).toBe(1);

    const capabilities = await discovery;
    expect(capabilities.methods).toContain('get_snapshot');
    expect(client.capabilityState).toBe('ready');

    // The same plan is still waiting, proving the refused call wrote nothing.
    const reached = await outcome(client.call('get_snapshot'));
    expect((reached as DesktopRpcError).code).toBe('internal_error');
  });

  it('gates an unadvertised method locally and re-gates after a re-probe', async () => {
    const { transport, client } = await createHarness();
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot'],
    });
    await client.probeCapabilities();

    const refused = await outcome(client.call('set_config', { key: 'x' }));
    expect((refused as DesktopRpcError).code).toBe('unsupported_method');
    expect((refused as DesktopRpcError).outcome).toBe('not-sent');
    expect((refused as DesktopRpcError).method).toBe('set_config');
    expect(client.pendingRequests).toBe(0);

    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot', 'set_config'],
    });
    await client.probeCapabilities();

    const allowed = await client.call('set_config', { key: 'x' });
    expect(allowed).toMatchObject({ method: 'set_config', params: { key: 'x' } });
  });

  it('reports a failed probe as a typed error and recovers on the next probe', async () => {
    const { transport, client } = await createHarness();
    await control(transport, {
      type: 'desktop_plan',
      method: 'capabilities',
      ok: false,
      error: { code: 'internal_error', message: 'probe exploded' },
    });

    const failed = await outcome(client.probeCapabilities());
    expect((failed as DesktopRpcError).code).toBe('capability_probe_failed');
    expect(client.capabilityState).toBe('failed');
    expect(client.capabilities).toBeNull();

    const gated = await outcome(client.call('get_snapshot'));
    expect((gated as DesktopRpcError).code).toBe('capabilities_unavailable');

    const recovered = await client.probeCapabilities();
    expect(recovered.methods).toContain('capabilities');
    expect(client.capabilityState).toBe('ready');
  });

  it('reports state and empty methods when capabilities have not been discovered', async () => {
    const { client } = await createHarness();

    const refused = await outcome(client.call('get_snapshot'));
    expect(refused).toBeInstanceOf(DesktopRpcError);
    expect((refused as DesktopRpcError).code).toBe('capabilities_unavailable');
    expect((refused as DesktopRpcError).capabilities).toEqual({
      state: 'unknown',
      methods: [],
      events: [],
    });
  });

  it('reports advertised methods and events on a local unsupported_method', async () => {
    const { transport, client } = await createHarness();
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot', 'list_jobs'],
      events: ['session_snapshot', 'config_changed'],
    });
    await client.probeCapabilities();

    const refused = await outcome(client.call('set_config'));
    expect((refused as DesktopRpcError).code).toBe('unsupported_method');
    expect((refused as DesktopRpcError).capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'get_snapshot', 'list_jobs'],
      events: ['session_snapshot', 'config_changed'],
    });
  });

  it('reports cached capabilities on remote errors and the resulting state on probe failures', async () => {
    const { transport, client } = await createHarness();
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'list_jobs'],
      events: ['session_snapshot'],
    });
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_plan',
      method: 'list_jobs',
      ok: false,
      error: { code: 'unsupported_method', message: 'Unsupported Desktop RPC method' },
    });

    const remote = await outcome(client.call('list_jobs'));
    expect((remote as DesktopRpcError).capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'list_jobs'],
      events: ['session_snapshot'],
    });

    const failedHarness = await createHarness();
    await control(failedHarness.transport, {
      type: 'desktop_plan',
      method: 'capabilities',
      ok: false,
      error: { code: 'internal_error', message: 'probe exploded' },
    });
    const failed = await outcome(failedHarness.client.probeCapabilities());
    expect((failed as DesktopRpcError).code).toBe('capability_probe_failed');
    expect((failed as DesktopRpcError).capabilities).toEqual({
      state: 'failed',
      methods: [],
      events: [],
    });
  });

  it('refreshes the contract after the child refuses an advertised method at the pending limit', async () => {
    const { transport, client } = await createHarness({ maxPendingRequests: 1 });
    const promptedMethods = observeDesktopMethods(transport);
    await client.probeCapabilities();
    expect(promptedMethods.filter((method) => method === 'capabilities')).toHaveLength(1);
    expect(client.capabilities?.methods).toContain('set_config');

    // The child now advertises less and refuses the method it used to advertise.
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot'],
    });
    await control(transport, {
      type: 'desktop_plan',
      method: 'set_config',
      ok: false,
      error: { code: 'unsupported_method', message: 'Unsupported Desktop RPC method' },
    });

    const refused = await outcome(client.call('set_config'));
    expect((refused as DesktopRpcError).code).toBe('unsupported_method');

    await waitFor(
      () => (client.capabilities?.methods.includes('set_config') === false ? true : undefined),
      'the refreshed capability contract',
    );
    expect(promptedMethods.filter((method) => method === 'capabilities')).toHaveLength(2);

    const gatedAgain = await outcome(client.call('set_config'));
    expect((gatedAgain as DesktopRpcError).code).toBe('unsupported_method');
    expect(client.pendingRequests).toBe(0);
  });

  it('keeps the cached gate active while an automatic capability refresh is in flight', async () => {
    const { transport, client } = await createHarness({ maxPendingRequests: 1 });
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot', 'list_jobs'],
    });
    const cachedCapabilities = await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot', 'list_jobs', 'set_config'],
    });
    await control(transport, {
      type: 'desktop_plan',
      method: 'get_snapshot',
      ok: false,
      error: { code: 'unsupported_method', message: 'Unsupported Desktop RPC method' },
    });
    await control(transport, { type: 'desktop_plan', method: 'capabilities', delayMs: 200 });

    const refusedByChild = await outcome(client.call('get_snapshot'));
    expect((refusedByChild as DesktopRpcError).code).toBe('unsupported_method');
    await waitFor(
      () => (client.pendingRequests === 1 ? true : undefined),
      'the automatic capability refresh to remain in flight',
    );

    // The refresh keeps ready and the cached contract installed, so the normal
    // gate decides this call from that contract instead of allowing discovery.
    expect(client.capabilityState).toBe('ready');
    expect(client.capabilities).toBe(cachedCapabilities);
    const gatedDuringRefresh = await outcome(client.call('set_config'));
    expect((gatedDuringRefresh as DesktopRpcError).code).toBe('unsupported_method');
    expect(client.pendingRequests).toBe(1);

    await waitFor(
      () => (client.capabilities?.methods.includes('set_config') ? true : undefined),
      'the refreshed contract to advertise set_config',
    );
    expect(await client.call('set_config')).toMatchObject({ method: 'set_config' });
  });

  it('keeps the cached contract when automatic capability refresh fails at the pending limit', async () => {
    const { transport, client, logs } = await createHarness({ maxPendingRequests: 1 });
    const promptedMethods = observeDesktopMethods(transport);
    const cachedCapabilities = await client.probeCapabilities();
    expect(promptedMethods.filter((method) => method === 'capabilities')).toHaveLength(1);
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot'],
    });
    await control(transport, {
      type: 'desktop_plan',
      method: 'set_config',
      ok: false,
      error: { code: 'unsupported_method', message: 'Unsupported Desktop RPC method' },
    });
    await control(transport, {
      type: 'desktop_plan',
      method: 'capabilities',
      ok: false,
      error: { code: 'internal_error', message: 'refresh failed' },
    });

    const refused = await outcome(client.call('set_config'));
    expect((refused as DesktopRpcError).code).toBe('unsupported_method');
    await waitFor(
      () =>
        logs.some((line) => line.includes('capability refresh after unsupported_method failed'))
          ? true
          : undefined,
      'the failed automatic capability refresh',
    );
    expect(promptedMethods.filter((method) => method === 'capabilities')).toHaveLength(2);

    expect(client.capabilityState).toBe('ready');
    expect(client.capabilities).toBe(cachedCapabilities);
    expect(await client.call('list_jobs')).toMatchObject({ method: 'list_jobs' });
  });
});

describe('DesktopRpcClient correlation', () => {
  it('correlates the domain reply by requestId whatever order the frames arrive in', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();

    await control(transport, { type: 'desktop_plan', method: 'set_config', outer: 'before' });
    const beforeWidget = await client.call('set_config', { key: 'a' });
    expect(beforeWidget).toMatchObject({ method: 'set_config', params: { key: 'a' } });

    await control(transport, { type: 'desktop_plan', method: 'list_jobs', outer: 'after' });
    const afterWidget = await client.call('list_jobs');
    expect(afterWidget).toMatchObject({ method: 'list_jobs' });
  });

  it('keeps out-of-order inner responses attached to their own call', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();

    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 80 });
    await control(transport, { type: 'desktop_plan', method: 'get_snapshot', delayMs: 5 });

    const [jobs, snapshot] = await Promise.all([
      client.call('list_jobs'),
      client.call('get_snapshot'),
    ]);

    expect(jobs).toMatchObject({ method: 'list_jobs' });
    expect(snapshot).toMatchObject({ method: 'get_snapshot' });
    expect(client.pendingRequests).toBe(0);
  });

  it('discards a reply whose requestId has no pending entry', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();

    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 60 });
    const call = client.call('list_jobs');
    await control(transport, rawWidget([responseLine('ghost', { ghost: true })]));

    const result = await call;
    expect(result).toMatchObject({ method: 'list_jobs' });
    expect(result).not.toMatchObject({ ghost: true });

    const diagnostic = await waitFor(
      () => events.find((event) => event.kind === 'unknown_response'),
      'the unknown_response diagnostic',
    );
    expect(diagnostic).toEqual({ kind: 'unknown_response', requestId: 'ghost' });
  });

  it('settles a call once and reports a second reply for the same id as unknown', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();

    // Ids are minted in order: the probe is `desktop-1`, this call `desktop-2`.
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 80 });
    const call = client.call('list_jobs');
    await control(transport, rawWidget([responseLine('desktop-2', { replaced: true })]));

    const result = await call;
    expect(result).toMatchObject({ replaced: true });

    const late = await waitFor(
      () => events.find((event) => event.kind === 'unknown_response'),
      'the late-reply diagnostic',
    );
    expect(late).toEqual({ kind: 'unknown_response', requestId: 'desktop-2' });
  });

  it('settles a rejected prompt without waiting for a domain reply', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', outer: 'reject' });

    const rejected = await outcome(client.call('list_jobs'));
    expect((rejected as DesktopRpcError).code).toBe('prompt_rejected');
    expect((rejected as DesktopRpcError).outcome).toBe('not-sent');
    expect(client.pendingRequests).toBe(0);
  });

  it('preserves the transport outcome when a prompt write rejects', async () => {
    for (const [transportOutcome, expectedOutcome] of [
      ['unknown', 'unknown'],
      ['not-sent', 'not-sent'],
      [undefined, 'unknown'],
    ] as const) {
      const client = new DesktopRpcClient({
        transport: createWriteFailureTransport(transportOutcome),
        log: () => undefined,
      });
      try {
        await client.probeCapabilities();
        const rejected = await outcome(client.call('list_jobs'));
        expect((rejected as DesktopRpcError).code).toBe('prompt_rejected');
        expect((rejected as DesktopRpcError).outcome).toBe(expectedOutcome);
      } finally {
        await client.close();
      }
    }
  });
});

describe('DesktopRpcClient isolation from malformed frames', () => {
  it('reports malformed widget lines and keeps serving calls', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();

    await control(
      transport,
      rawWidget([
        'not json at all',
        42,
        JSON.stringify({ schema: 'other/v1', kind: 'response', requestId: 'x', ok: true }),
        JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq: 'nope', event: 'x' }),
      ]),
    );

    await waitFor(
      () =>
        events.filter((event) => event.kind === 'malformed_payload').length >= 4 ? true : undefined,
      'four malformed_payload diagnostics',
    );
    expect(client.capabilityState).toBe('ready');
    expect(client.sequence.lastSeq).toBeNull();

    const after = await client.call('list_jobs');
    expect(after).toMatchObject({ method: 'list_jobs' });
  });

  it('maps an unknown remote error code without losing it', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_plan',
      method: 'list_jobs',
      ok: false,
      error: { code: 'vendor_new_code', message: 'a newer child said no' },
    });

    const failed = await outcome(client.call('list_jobs'));
    expect((failed as DesktopRpcError).code).toBe('remote_error');
    expect((failed as DesktopRpcError).remoteCode).toBe('vendor_new_code');
    expect((failed as DesktopRpcError).outcome).toBe('unknown');
  });

  it('treats a session_switching refusal as a retryable not-sent remote refusal', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_plan',
      method: 'list_jobs',
      ok: false,
      error: { code: 'session_switching', message: 'A session switch is in flight' },
    });

    const refused = await outcome(client.call('list_jobs'));
    expect((refused as DesktopRpcError).code).toBe('session_switching');
    expect((refused as DesktopRpcError).outcome).toBe('not-sent');

    const after = await client.call('list_jobs');
    expect(after).toMatchObject({ method: 'list_jobs' });
  });
});

describe('DesktopRpcClient deadlines and bounds', () => {
  it('times out as unknown and never accepts the late reply', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 120 });

    const timedOut = await outcome(client.call('list_jobs', {}, { timeoutMs: 40 }));
    expect((timedOut as DesktopRpcError).code).toBe('request_timeout');
    expect((timedOut as DesktopRpcError).outcome).toBe('unknown');
    expect(client.pendingRequests).toBe(0);

    const late = await waitFor(
      () => events.find((event) => event.kind === 'unknown_response'),
      'the late reply diagnostic',
    );
    expect(late).toEqual({ kind: 'unknown_response', requestId: 'desktop-2' });
  });

  it('attaches the capability snapshot to local timeout and queue_full failures', async () => {
    const { transport, client } = await createHarness({ maxPendingRequests: 1 });
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'list_jobs'],
      events: ['session_snapshot'],
    });
    await client.probeCapabilities();

    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 120 });
    const timedOut = await outcome(client.call('list_jobs', {}, { timeoutMs: 30 }));
    expect((timedOut as DesktopRpcError).code).toBe('request_timeout');
    expect((timedOut as DesktopRpcError).capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'list_jobs'],
      events: ['session_snapshot'],
    });

    await control(transport, {
      type: 'desktop_plan',
      method: 'list_jobs',
      omitWidget: true,
      delayMs: 5_000,
    });
    const pending = client.call('list_jobs', {}, { timeoutMs: 5_000 });
    const pendingOutcome = outcome(pending);
    const queued = await outcome(client.call('list_jobs'));
    expect((queued as DesktopRpcError).code).toBe('queue_full');
    expect((queued as DesktopRpcError).capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'list_jobs'],
      events: ['session_snapshot'],
    });
    await client.close();
    await pendingOutcome;
  });

  it('cancels through an AbortSignal and reports it as unknown', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 200 });

    const controller = new AbortController();
    const call = client.call('list_jobs', {}, { signal: controller.signal });
    controller.abort();

    const cancelled = await outcome(call);
    expect((cancelled as DesktopRpcError).code).toBe('cancelled');
    expect((cancelled as DesktopRpcError).outcome).toBe('unknown');
    expect(client.pendingRequests).toBe(0);
  });

  it('bounds the pending table and refuses beyond it without writing', async () => {
    const { transport, client } = await createHarness({ maxPendingRequests: 2 });
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_plan',
      method: 'list_jobs',
      omitWidget: true,
      delayMs: 5_000,
    });
    await control(transport, {
      type: 'desktop_plan',
      method: 'list_jobs',
      omitWidget: true,
      delayMs: 5_000,
    });

    const first = client.call('list_jobs', {}, { timeoutMs: 5_000 });
    const second = client.call('list_jobs', {}, { timeoutMs: 5_000 });
    const firstOutcome = outcome(first);
    const secondOutcome = outcome(second);

    const refused = await outcome(client.call('list_jobs'));
    expect((refused as DesktopRpcError).code).toBe('queue_full');
    expect((refused as DesktopRpcError).outcome).toBe('not-sent');
    expect(client.pendingRequests).toBe(2);

    await client.close();
    expect(((await firstOutcome) as DesktopRpcError).code).toBe('cancelled');
    expect(((await secondOutcome) as DesktopRpcError).code).toBe('cancelled');
    expect(client.pendingRequests).toBe(0);
  });

  it('closes idempotently and refuses later calls', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 60 });
    const pending = client.call('list_jobs');
    const pendingOutcome = outcome(pending);

    await client.close();
    await client.close();

    expect(((await pendingOutcome) as DesktopRpcError).code).toBe('cancelled');
    const afterClose = await outcome(client.call('list_jobs'));
    expect((afterClose as DesktopRpcError).code).toBe('client_closed');
    expect(client.closed).toBe(true);
    await waitFor(
      () => (events.some((event) => event.kind === 'closed') ? true : undefined),
      'the closed diagnostic',
    );
  });

  it('defaults the deadline to the documented value', () => {
    expect(DEFAULT_DESKTOP_REQUEST_TIMEOUT_MS).toBe(60_000);
  });
});

describe('DesktopRpcClient snapshots', () => {
  it('requests only the sections the caller selected and reports what is missing', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_plan',
      method: 'get_snapshot',
      data: { project: { root: '/work' }, jobs: [1, 2] },
    });

    const snapshot = await client.getSnapshot({ sections: ['project', 'jobs', 'model'] });

    expect(snapshot.requested).toEqual(['project', 'jobs', 'model']);
    expect(snapshot.sections['project']).toEqual({ root: '/work' });
    expect(snapshot.sections['jobs']).toEqual([1, 2]);
    expect(snapshot.missing).toEqual(['model']);
    expect(snapshot.unparsed).toBe(false);
  });

  it('sends the documented empty params when no section is selected', async () => {
    const { client } = await createHarness();
    await client.probeCapabilities();

    const echoed = await client.call('get_snapshot');
    expect(echoed).toMatchObject({ method: 'get_snapshot', params: {} });
  });

  it('refuses an unknown section locally', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_plan',
      method: 'get_snapshot',
      ok: false,
      error: { code: 'internal_error', message: 'should not be reached' },
    });

    const refused = await outcome(client.getSnapshot({ sections: ['project', 'nope'] }));
    expect((refused as DesktopRpcError).code).toBe('invalid_section');
    expect(client.pendingRequests).toBe(0);

    // The plan is untouched, so the refusal never sent a request.
    const reached = await outcome(client.getSnapshot({ sections: ['project'] }));
    expect((reached as DesktopRpcError).code).toBe('internal_error');
  });

  it('attaches capabilities to a local error without duplicating its code suffix or losing its cause', async () => {
    const { transport, client } = await createHarness();
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot'],
      events: ['session_snapshot'],
    });
    await client.probeCapabilities();

    const refused = await outcome(client.getSnapshot({ sections: ['nope'] }));
    const error = refused as DesktopRpcError;
    const base = `unknown snapshot section "nope"; the supported sections are ${DESKTOP_SNAPSHOT_SECTIONS.join(', ')}`;

    expect(error.code).toBe('invalid_section');
    expect(error.baseMessage).toBe(base);
    expect(error.message).toBe(`${base} [invalid_section]`);
    expect(error.message.match(/\[invalid_section\]/g)).toHaveLength(1);
    expect(error.capabilities).toEqual({
      state: 'ready',
      methods: ['capabilities', 'get_snapshot'],
      events: ['session_snapshot'],
    });
    expect(error.cause).toBeInstanceOf(DesktopRpcError);
    expect((error.cause as DesktopRpcError).code).toBe('invalid_section');
    expect((error.cause as DesktopRpcError).capabilities).toBeUndefined();
    expect(typeof (error.cause as Error).stack).toBe('string');
  });

  it('flags a snapshot payload it cannot read instead of inventing sections', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_plan',
      method: 'get_snapshot',
      data: 'not an object',
    });

    const snapshot = await client.getSnapshot({ sections: ['project'] });
    expect(snapshot.unparsed).toBe(true);
    expect(snapshot.sections).toEqual({});
    expect(snapshot.missing).toEqual(['project']);
    expect(snapshot.seq).toBeNull();
  });
});

describe('DesktopRpcClient event stream', () => {
  it('delivers the session_snapshot stream, reports gaps, and resyncs', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    expect(client.capabilities?.events).toContain('session_snapshot');

    await control(transport, { type: 'desktop_event', seq: 5, event: 'session_snapshot' });
    await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 5),
      'the first event',
    );
    expect(client.desynced).toBe(false);

    // A jump loses events 6 and 7.
    await control(transport, { type: 'desktop_event', seq: 8, event: 'session_snapshot' });
    const gap = await waitFor(
      () => events.find((event) => event.kind === 'sequence_gap'),
      'the sequence gap diagnostic',
    );
    expect(gap).toEqual({ kind: 'sequence_gap', expected: 6, received: 8 });
    expect(client.desynced).toBe(true);
    expect(client.sequence.gaps).toBe(1);

    await control(transport, {
      type: 'desktop_plan',
      method: 'get_snapshot',
      data: { project: {}, seq: 8 },
    });
    const snapshot = await client.resync();
    expect(snapshot.sections['project']).toEqual({});
    expect(client.desynced).toBe(false);
    expect(client.sequence.lastSeq).toBe(8);

    await control(transport, { type: 'desktop_event', seq: 9, event: 'session_snapshot' });
    await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 9),
      'the event after resync',
    );
    expect(client.desynced).toBe(false);
  });

  it('resets the sequence baseline after a successful session switch', async () => {
    const { transport, client, events } = await createHarness();
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'get_snapshot', 'switch_session'],
      events: ['session_snapshot'],
    });
    await client.probeCapabilities();

    await control(transport, { type: 'desktop_event', seq: 100, event: 'session_snapshot' });
    await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 100),
      'the old session event',
    );

    await client.call('switch_session');
    expect(client.sequence.lastSeq).toBeNull();
    expect(client.desynced).toBe(false);

    await control(transport, { type: 'desktop_event', seq: 1, event: 'session_snapshot' });
    const nextSessionEvent = await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 1),
      'the new session event',
    );
    expect(nextSessionEvent).toMatchObject({ kind: 'event', event: { seq: 1 } });
    expect(client.sequence.lastSeq).toBe(1);
    expect(client.desynced).toBe(false);
  });

  it('clears cached capabilities after a successful switch and probes the replacement contract', async () => {
    const { transport, client, events } = await createHarness();
    const promptedMethods = observeDesktopMethods(transport);
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'switch_session', 'list_jobs'],
      events: ['session_snapshot'],
    });
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_event', seq: 200, event: 'session_snapshot' });
    await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 200),
      'the pre-switch event',
    );
    await control(transport, {
      type: 'desktop_plan',
      method: 'switch_session',
      data: { id: 'replacement', changed: true, cancelled: false },
    });

    await client.call('switch_session', { id: 'saved-2' });

    expect(client.sequence.lastSeq).toBeNull();
    expect(client.capabilities).toBeNull();
    expect(client.capabilityState).toBe('unknown');
    const resetEvent = await waitFor(
      () =>
        events.find(
          (event) =>
            event.kind === 'capabilities_changed' &&
            event.state === 'unknown' &&
            event.capabilities === null,
        ),
      'the capability reset event',
    );
    expect(resetEvent).toEqual({
      kind: 'capabilities_changed',
      state: 'unknown',
      capabilities: null,
    });
    const gated = await outcome(client.call('list_jobs'));
    expect((gated as DesktopRpcError).code).toBe('capabilities_unavailable');

    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'switch_session', 'get_snapshot'],
      events: ['session_snapshot'],
    });
    const replacement = await client.probeCapabilities();
    expect(replacement.methods).toEqual(['capabilities', 'switch_session', 'get_snapshot']);
    expect(client.capabilityState).toBe('ready');
    expect(promptedMethods.filter((method) => method === 'capabilities')).toHaveLength(2);

    const snapshot = await client.call('get_snapshot');
    expect(snapshot).toMatchObject({ method: 'get_snapshot' });
  });

  it('treats a switch answer without changed or cancelled fields as a switch and re-probes next', async () => {
    const { transport, client, events } = await createHarness();
    const promptedMethods = observeDesktopMethods(transport);
    await control(transport, {
      type: 'desktop_capabilities',
      methods: ['capabilities', 'switch_session', 'list_jobs'],
      events: ['session_snapshot'],
    });
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_event', seq: 100, event: 'session_snapshot' });
    await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 100),
      'the pre-switch event',
    );

    await client.call('switch_session');

    expect(client.sequence.lastSeq).toBeNull();
    expect(client.desynced).toBe(false);
    expect(client.capabilities).toBeNull();
    expect(client.capabilityState).toBe('unknown');

    const capabilities = await client.probeCapabilities();
    expect(capabilities.methods).toContain('list_jobs');
    expect(client.capabilityState).toBe('ready');
    expect(promptedMethods.filter((method) => method === 'capabilities')).toHaveLength(2);
  });

  it('does not reset sequence or capabilities when switch_session reports no switch', async () => {
    for (const data of [{ changed: false }, { cancelled: true }] as const) {
      const { transport, client, events } = await createHarness();
      await control(transport, {
        type: 'desktop_capabilities',
        methods: ['capabilities', 'switch_session', 'list_jobs'],
        events: ['session_snapshot'],
      });
      await client.probeCapabilities();
      const cachedCapabilities = client.capabilities;
      await control(transport, { type: 'desktop_event', seq: 100, event: 'session_snapshot' });
      await waitFor(
        () => events.find((event) => event.kind === 'event' && event.event.seq === 100),
        'the pre-switch event',
      );
      const capabilityEvents = events.filter(
        (event) => event.kind === 'capabilities_changed',
      ).length;

      await control(transport, { type: 'desktop_plan', method: 'switch_session', data });
      await client.call('switch_session', { id: 'saved-2' });

      expect(client.sequence.lastSeq, JSON.stringify(data)).toBe(100);
      expect(client.desynced, JSON.stringify(data)).toBe(false);
      expect(client.capabilities, JSON.stringify(data)).toBe(cachedCapabilities);
      expect(client.capabilityState, JSON.stringify(data)).toBe('ready');
      expect(
        events.filter((event) => event.kind === 'capabilities_changed'),
        JSON.stringify(data),
      ).toHaveLength(capabilityEvents);

      await control(transport, { type: 'desktop_event', seq: 101, event: 'session_snapshot' });
      await waitFor(
        () => events.find((event) => event.kind === 'event' && event.event.seq === 101),
        'the event after the no-op switch',
      );
      expect(client.desynced, JSON.stringify(data)).toBe(false);

      const listed = await client.call('list_jobs');
      expect(listed, JSON.stringify(data)).toMatchObject({ method: 'list_jobs' });
      expect(client.capabilities, JSON.stringify(data)).toBe(cachedCapabilities);
    }
  });

  it('resets sequence and capabilities when a switch failure may already have run', async () => {
    const cases = [
      {
        label: 'remote internal error',
        expectedCode: 'internal_error',
        plan: {
          type: 'desktop_plan',
          method: 'switch_session',
          ok: false,
          error: { code: 'internal_error', message: 'switch exploded' },
        },
      },
      {
        label: 'timeout after write',
        expectedCode: 'request_timeout',
        plan: { type: 'desktop_plan', method: 'switch_session', delayMs: 300 },
      },
    ] as const;

    for (const entry of cases) {
      const { transport, client, events } = await createHarness({ requestTimeoutMs: 100 });
      await control(transport, {
        type: 'desktop_capabilities',
        methods: ['capabilities', 'switch_session', 'list_jobs'],
        events: ['session_snapshot'],
      });
      await client.probeCapabilities();
      await control(transport, { type: 'desktop_event', seq: 100, event: 'session_snapshot' });
      await waitFor(
        () => events.find((event) => event.kind === 'event' && event.event.seq === 100),
        'the pre-switch event',
      );

      await control(transport, entry.plan);
      const failure = await outcome(client.call('switch_session', { id: 'saved-2' }));

      expect(failure, entry.label).toBeInstanceOf(DesktopRpcError);
      expect((failure as DesktopRpcError).code, entry.label).toBe(entry.expectedCode);
      expect((failure as DesktopRpcError).outcome, entry.label).toBe('unknown');
      expect(client.sequence.lastSeq, entry.label).toBeNull();
      expect(client.capabilities, entry.label).toBeNull();
      expect(client.capabilityState, entry.label).toBe('unknown');
      const resetEvent = await waitFor(
        () =>
          events.find(
            (event) =>
              event.kind === 'capabilities_changed' &&
              event.state === 'unknown' &&
              event.capabilities === null,
          ),
        `the capability reset event (${entry.label})`,
      );
      expect(resetEvent, entry.label).toEqual({
        kind: 'capabilities_changed',
        state: 'unknown',
        capabilities: null,
      });
      const gated = await outcome(client.call('list_jobs'));
      expect((gated as DesktopRpcError).code, entry.label).toBe('capabilities_unavailable');
    }
  });

  it('preserves sequence and capabilities when a switch failure was not sent', async () => {
    const cases = [
      {
        label: 'rejected prompt',
        expectedCode: 'prompt_rejected',
        plan: { type: 'desktop_plan', method: 'switch_session', outer: 'reject' },
      },
      {
        label: 'remote refusal',
        expectedCode: 'session_switching',
        plan: {
          type: 'desktop_plan',
          method: 'switch_session',
          ok: false,
          error: { code: 'session_switching', message: 'already switching' },
        },
      },
    ] as const;

    for (const entry of cases) {
      const { transport, client, events } = await createHarness();
      await control(transport, {
        type: 'desktop_capabilities',
        methods: ['capabilities', 'switch_session', 'list_jobs'],
        events: ['session_snapshot'],
      });
      await client.probeCapabilities();
      const cachedCapabilities = client.capabilities;
      await control(transport, { type: 'desktop_event', seq: 100, event: 'session_snapshot' });
      await waitFor(
        () => events.find((event) => event.kind === 'event' && event.event.seq === 100),
        'the pre-switch event',
      );
      const capabilityEvents = events.filter(
        (event) => event.kind === 'capabilities_changed',
      ).length;

      await control(transport, entry.plan);
      const failure = await outcome(client.call('switch_session', { id: 'saved-2' }));

      expect(failure, entry.label).toBeInstanceOf(DesktopRpcError);
      expect((failure as DesktopRpcError).code, entry.label).toBe(entry.expectedCode);
      expect((failure as DesktopRpcError).outcome, entry.label).toBe('not-sent');
      expect(client.sequence.lastSeq, entry.label).toBe(100);
      expect(client.desynced, entry.label).toBe(false);
      expect(client.capabilities, entry.label).toBe(cachedCapabilities);
      expect(client.capabilityState, entry.label).toBe('ready');
      expect(
        events.filter((event) => event.kind === 'capabilities_changed'),
        entry.label,
      ).toHaveLength(capabilityEvents);

      await control(transport, { type: 'desktop_event', seq: 101, event: 'session_snapshot' });
      await waitFor(
        () => events.find((event) => event.kind === 'event' && event.event.seq === 101),
        `the event after the not-sent switch failure (${entry.label})`,
      );
      expect(client.desynced, entry.label).toBe(false);

      const listed = await client.call('list_jobs');
      expect(listed, entry.label).toMatchObject({ method: 'list_jobs' });
    }
  });

  it('flags an unadvertised event instead of dropping it', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, {
      type: 'desktop_event',
      seq: 1,
      event: 'mystery_event',
      data: { a: 1 },
    });

    const delivered = await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.event === 'mystery_event'),
      'the unknown event',
    );
    expect(delivered).toMatchObject({ kind: 'event', known: false });
  });

  it('flags events as unadvertised until discovery succeeds', async () => {
    const { transport, client, events } = await createHarness();
    await control(transport, { type: 'desktop_event', seq: 1, event: 'config_changed' });

    const delivered = await waitFor(
      () => events.find((event) => event.kind === 'event'),
      'the early event',
    );
    expect(delivered).toMatchObject({ kind: 'event', known: false });
    expect(client.capabilityState).toBe('unknown');
  });

  it('reports a duplicate seq without delivering the event twice', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_event', seq: 3, event: 'session_snapshot' });
    await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 3),
      'the first event',
    );

    await control(transport, { type: 'desktop_event', seq: 3, event: 'session_snapshot' });
    const duplicate = await waitFor(
      () => events.find((event) => event.kind === 'duplicate_event'),
      'the duplicate diagnostic',
    );
    expect(duplicate).toEqual({ kind: 'duplicate_event', seq: 3 });
    expect(events.filter((event) => event.kind === 'event')).toHaveLength(1);
  });

  it('reports an out-of-order event and keeps the highest baseline', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_event', seq: 9, event: 'session_snapshot' });
    await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 9),
      'the first event',
    );

    await control(transport, { type: 'desktop_event', seq: 4, event: 'session_snapshot' });
    const outOfOrder = await waitFor(
      () => events.find((event) => event.kind === 'out_of_order_event'),
      'the out-of-order diagnostic',
    );
    expect(outOfOrder).toEqual({ kind: 'out_of_order_event', expected: 10, received: 4 });
    expect(client.sequence.lastSeq).toBe(9);
    expect(client.desynced).toBe(true);
  });
});

describe('DesktopRpcClient cancellation before the write', () => {
  it('refuses an already-aborted signal without writing anything', async () => {
    const { client } = await createHarness();
    await client.probeCapabilities();
    const controller = new AbortController();
    controller.abort();

    const refused = await outcome(client.call('list_jobs', {}, { signal: controller.signal }));

    expect((refused as DesktopRpcError).code).toBe('cancelled');
    expect((refused as DesktopRpcError).outcome).toBe('not-sent');
    expect(client.pendingRequests).toBe(0);

    // The fixture counts every desktop prompt it received: the refused call was
    // never written, so the next one is the second prompt of the session.
    const after = await client.call('list_jobs');
    expect(after).toMatchObject({ method: 'list_jobs', received: 2 });
  });

  it('never writes when the signal aborts between the pre-check and the write', async () => {
    const { client, events } = await createHarness();
    await client.probeCapabilities();
    const tracked = createTrackedSignal((readIndex) => readIndex >= 2);

    const refused = await outcome(client.call('list_jobs', {}, { signal: tracked.signal }));

    expect((refused as DesktopRpcError).code).toBe('cancelled');
    expect((refused as DesktopRpcError).outcome).toBe('not-sent');
    expect(client.pendingRequests).toBe(0);
    expect(tracked.listeners.size).toBe(0);

    const after = await client.call('list_jobs');
    expect(after).toMatchObject({ method: 'list_jobs', received: 2 });
    // Nothing was written, so no late reply and no unknown_response diagnostic.
    expect(events.filter((event) => event.kind === 'unknown_response')).toEqual([]);
  });

  it('reports cancellation after the write as unknown, never as not-sent', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 120 });

    const controller = new AbortController();
    const call = client.call('list_jobs', {}, { signal: controller.signal });
    controller.abort();

    const cancelled = await outcome(call);
    expect((cancelled as DesktopRpcError).code).toBe('cancelled');
    expect((cancelled as DesktopRpcError).outcome).toBe('unknown');
    expect(client.pendingRequests).toBe(0);

    // The prompt did reach the child, so the late reply is discarded as unknown.
    const late = await waitFor(
      () => events.find((event) => event.kind === 'unknown_response'),
      'the late reply diagnostic',
    );
    expect(late).toEqual({ kind: 'unknown_response', requestId: 'desktop-2' });

    const after = await client.call('list_jobs');
    expect(after).toMatchObject({ method: 'list_jobs', received: 3 });
  });

  it('removes the abort listener and the pending entry on both paths', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();

    // Path 1: the call settles normally.
    const settled = createTrackedSignal();
    await client.call('list_jobs', {}, { signal: settled.signal });
    expect(settled.listeners.size).toBe(0);
    expect(client.pendingRequests).toBe(0);

    // Path 2: the call is cancelled in flight.
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 200 });
    const cancelled = createTrackedSignal();
    const call = client.call('list_jobs', {}, { signal: cancelled.signal });
    expect(cancelled.listeners.size).toBe(1);
    cancelled.abort();
    await outcome(call);
    expect(cancelled.listeners.size).toBe(0);
    expect(client.pendingRequests).toBe(0);

    // Path 3: the call is refused before registration.
    const refused = createTrackedSignal(() => true);
    const refusedOutcome = await outcome(client.call('list_jobs', {}, { signal: refused.signal }));
    expect((refusedOutcome as DesktopRpcError).outcome).toBe('not-sent');
    expect(refused.listeners.size).toBe(0);
    expect(client.pendingRequests).toBe(0);

    // The client still works after all three paths.
    const after = await client.call('list_jobs');
    expect(after).toMatchObject({ method: 'list_jobs' });
  });
});

describe('DesktopRpcClient strict widgetLines', () => {
  it('settles a call from a one-entry widgetLines array', async () => {
    const { transport, client } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', omitWidget: true });

    const call = client.call('list_jobs');
    await control(transport, rawWidget([responseLine('desktop-2', { oneEntry: true })]));

    await expect(call).resolves.toEqual({ oneEntry: true });
  });

  it('processes every entry of a multi-entry widgetLines array', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', omitWidget: true });

    const call = client.call('list_jobs');
    await control(
      transport,
      rawWidget([
        eventLine(1, 'session_snapshot', { seqInfo: 1 }),
        responseLine('desktop-2', { multi: true }),
      ]),
    );

    await expect(call).resolves.toEqual({ multi: true });
    const delivered = await waitFor(
      () => events.find((event) => event.kind === 'event' && event.event.seq === 1),
      'the event carried beside the response',
    );
    expect(delivered).toMatchObject({ kind: 'event' });
  });

  it('does not settle a call from a scalar widgetLines, even when it holds a valid reply', async () => {
    const { transport, client, events, logs } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 80 });

    const call = client.call('list_jobs');
    await control(transport, rawWidget(responseLine('desktop-2', { forged: true })));

    const result = await call;
    expect(result).not.toMatchObject({ forged: true });
    expect(result).toMatchObject({ method: 'list_jobs' });

    const diagnostic = await waitFor(
      () => events.find((event) => event.kind === 'malformed_payload'),
      'the malformed_payload diagnostic',
    );
    expect(diagnostic).toMatchObject({ kind: 'malformed_payload' });
    expect(logs.some((line) => line.includes('widgetLines must be an array'))).toBe(true);
  });

  it('reports a number or an object widgetLines as malformed and keeps serving calls', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();

    await control(transport, rawWidget(42));
    await control(transport, rawWidget({ line: '{}' }));

    await waitFor(
      () =>
        events.filter((event) => event.kind === 'malformed_payload').length >= 2 ? true : undefined,
      'two malformed_payload diagnostics',
    );

    const after = await client.call('list_jobs');
    expect(after).toMatchObject({ method: 'list_jobs' });
  });

  it('treats a record without widgetLines as an empty widget', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', omitWidget: true });

    const call = client.call('list_jobs');
    await control(transport, rawWidget(undefined));
    await control(transport, rawWidget([responseLine('desktop-2', { afterEmpty: true })]));

    await expect(call).resolves.toEqual({ afterEmpty: true });
    expect(events.filter((event) => event.kind === 'malformed_payload')).toEqual([]);
  });

  it('leaves an unrelated pending call intact when a malformed record arrives', async () => {
    const { transport, client, events } = await createHarness();
    await client.probeCapabilities();
    await control(transport, { type: 'desktop_plan', method: 'list_jobs', delayMs: 100 });

    const call = client.call('list_jobs');
    await control(
      transport,
      rawWidget(
        '{"schema":"gentle-shell.desktop-rpc/v1","kind":"response","requestId":"desktop-2","ok":true,"data":{"forged":true}}',
      ),
    );

    expect(client.pendingRequests).toBe(1);
    const result = await call;
    expect(result).toMatchObject({ method: 'list_jobs' });
    expect(result).not.toMatchObject({ forged: true });
    expect(client.pendingRequests).toBe(0);
    await waitFor(
      () => events.find((event) => event.kind === 'malformed_payload'),
      'the malformed diagnostic',
    );
  });
});
