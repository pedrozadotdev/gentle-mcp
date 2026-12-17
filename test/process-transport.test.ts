import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../src/transport/errors.js';
import {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  INTERACTIVE_HOST_ENV,
  ProcessTransport,
  RPC_MODE_ARGS,
} from '../src/transport/process-transport.js';
import type {
  ProcessState,
  SpawnFunction,
  TransportEvent,
  TransportOptions,
} from '../src/transport/process-transport.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-rpc-child.mjs', import.meta.url));

/** Transports a test created; every one of them is shut down before the next test. */
const created: ProcessTransport[] = [];

/** One transport plus the observations a test makes through the public API. */
interface Harness {
  readonly transport: ProcessTransport;
  readonly events: TransportEvent[];
  readonly logs: string[];
}

/** The options every test starts from, so only the interesting one differs. */
function createOptions(overrides: Partial<TransportOptions> = {}): TransportOptions {
  return {
    executable: FIXTURE,
    workspaceRoot: process.cwd(),
    startupTimeoutMs: 2_000,
    shutdownGraceMs: 500,
    killGraceMs: 500,
    requestTimeoutMs: 2_000,
    ...overrides,
  };
}

/** Builds a transport that records every event and every log line. */
function createHarness(overrides: Partial<TransportOptions> = {}): Harness {
  const events: TransportEvent[] = [];
  const logs: string[] = [];
  const transport = new ProcessTransport(
    createOptions({
      log: (level, message) => {
        logs.push(`${level}: ${message}`);
      },
      ...overrides,
    }),
  );
  transport.subscribe((event) => {
    events.push(event);
  });
  created.push(transport);
  return { transport, events, logs };
}

/** The `state` of every state event, in emission order. */
function states(events: readonly TransportEvent[]): ProcessState[] {
  return events.flatMap((event) => (event.kind === 'state' ? [event.state] : []));
}

/** Every protocol record that reached the subscribers, in emission order. */
function records(events: readonly TransportEvent[]): Record<string, unknown>[] {
  return events.flatMap((event) => (event.kind === 'record' ? [event.record] : []));
}

/** Every `truncated` event, in emission order. */
function truncations(
  events: readonly TransportEvent[],
): Extract<TransportEvent, { kind: 'truncated' }>[] {
  return events.flatMap((event) => (event.kind === 'truncated' ? [event] : []));
}

/** Waits until a routed record satisfies `predicate`, then returns it. */
async function waitForRecord(
  events: readonly TransportEvent[],
  predicate: (record: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  await expect.poll(() => records(events).some(predicate), { timeout: 2_000 }).toBe(true);

  const found = records(events).find(predicate);
  if (found === undefined) {
    throw new Error('the record disappeared between polling and reading it');
  }
  return found;
}

/** Lets the child's streams deliver the bytes already written to them. */
function settleStreams(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * A `ChildProcess` stand-in whose lifecycle events the test drives by hand.
 *
 * The spawn seam exists for the two cases a real child cannot produce on
 * demand: a process that never reports readiness, and an exact byte sequence
 * that ends without its terminating LF.
 */
class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (signal === 'SIGKILL') {
      // SIGKILL cannot be ignored, so the stand-in dies the way a real child does.
      this.reportExit(null, 'SIGKILL');
    }
    return true;
  }

  /** Reports readiness the way Node does once the child is running. */
  reportSpawn(): void {
    this.emit('spawn');
  }

  /** Reports the exit Node would report for `code` or `signal`. */
  reportExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.emit('exit', code, signal);
  }
}

/** Wraps the stand-in in the `ChildProcess` the seam returns. */
function asChild(fake: FakeChild): ChildProcess {
  return fake as unknown as ChildProcess;
}

afterEach(async () => {
  const transports = created.splice(0);
  await Promise.all(transports.map(async (transport) => transport.shutdown()));
});

describe('ProcessTransport spawn', () => {
  it('spawns with the fixed RPC prefix, the workspace cwd, and the forced capability flag', async () => {
    expect(RPC_MODE_ARGS).toEqual(['--mode', 'rpc']);
    expect(INTERACTIVE_HOST_ENV).toBe('GENTLE_SHELL_INTERACTIVE_HOST');

    const plain = createHarness({
      environment: {
        PATH: process.env.PATH,
        LANG: 'test-locale',
        SECRET_TOKEN: 'host-secret',
        NODE_OPTIONS: '--require ./evil.cjs',
        [INTERACTIVE_HOST_ENV]: '0',
      },
    });
    const started = plain.transport.start();
    expect(plain.transport.start()).toBe(started);
    await started;
    const probe = await plain.transport.request({ id: 'probe-1', type: 'probe' });

    expect(probe).toMatchObject({
      id: 'probe-1',
      type: 'response',
      command: 'probe',
      success: true,
      data: {
        argv: ['--mode', 'rpc'],
        cwd: process.cwd(),
        interactive: '1',
        locale: 'test-locale',
        secret: null,
        nodeOptions: null,
      },
    });

    const withArgs = createHarness({ args: ['--extra'] });
    await withArgs.transport.start();
    const extraProbe = await withArgs.transport.request({ id: 'probe-2', type: 'probe' });

    expect(extraProbe).toMatchObject({ data: { argv: ['--mode', 'rpc', '--extra'] } });
  });

  it('filters an environment snapshot through the explicit allow-list and forces the RPC flag', async () => {
    const plain = createHarness({
      environment: {
        PATH: process.env.PATH,
        LANG: 'snapshot-locale',
        OPENAI_API_KEY: 'sk-allowed-provider-key',
        OPENAI_UNEXPECTED_SECRET: 'must-not-reach-child',
        AWS_BEDROCK_SKIP_AUTH: '1',
        SECRET_TOKEN: 'host-secret',
        NODE_OPTIONS: '--require ./evil.cjs',
        GENTLE_MCP_LOG_LEVEL: 'debug',
        [INTERACTIVE_HOST_ENV]: '0',
      },
    });
    await plain.transport.start();
    const probe = await plain.transport.request({ id: 'snapshot-probe', type: 'probe' });

    expect(probe).toMatchObject({
      data: {
        interactive: '1',
        locale: 'snapshot-locale',
        openaiKey: 'sk-allowed-provider-key',
        openaiUnexpected: null,
        awsSkipAuth: null,
        secret: null,
        nodeOptions: null,
      },
    });
  });

  it('spawns directly without a shell and keeps hostile prompt text out of argv', async () => {
    const seen: {
      executable?: string;
      args?: readonly string[];
      options?: Parameters<SpawnFunction>[2];
    } = {};
    const spawnSeam: SpawnFunction = (executable, args, options) => {
      seen.executable = executable;
      seen.args = args;
      seen.options = options;
      return nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
    };
    const { transport } = createHarness({ spawn: spawnSeam });
    await transport.start();

    const hostile = '; touch /tmp/pwned; $(id) `id`';
    const response = await transport.request({
      id: 'injection-probe',
      type: 'prompt',
      message: hostile,
    });

    expect(response).toMatchObject({ id: 'injection-probe', type: 'response', success: true });
    expect(seen.executable).toBe(FIXTURE);
    expect(seen.args).toEqual(['--mode', 'rpc']);
    expect(seen.options?.shell).toBe(false);
    expect(seen.args).not.toContain(hostile);
    await transport.shutdown();
  });

  it('reports a spawn that never becomes ready as startup_timeout and kills it', async () => {
    const fake = new FakeChild();
    const { transport } = createHarness({
      spawn: () => asChild(fake),
      startupTimeoutMs: 20,
      processGroup: false,
    });

    await expect(transport.start()).rejects.toMatchObject({
      code: 'startup_timeout',
      outcome: 'not-sent',
    });

    expect(transport.state).toBe('failed');
    expect(fake.signals).toEqual(['SIGKILL']);
  });

  it('reports a missing executable as spawn_failed without fabricating an exit', async () => {
    const { transport } = createHarness({ executable: 'gentle-mcp-definitely-missing-binary' });

    await expect(transport.start()).rejects.toMatchObject({
      code: 'spawn_failed',
      outcome: 'not-sent',
    });

    expect(transport.state).toBe('failed');
    expect(transport.exitInfo).toBeNull();
    expect(transport.pid).toBeUndefined();
  });
});

describe('ProcessTransport command exchange', () => {
  it('exchanges a prompt and moves busy then idle around the outstanding request', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    expect(transport.state).toBe('ready');

    const request = transport.request({
      id: 'req-1',
      type: 'prompt',
      message: 'Explain the failing test',
    });

    // Busy means "a command line was written" (`docs/architecture.md:153`), so the
    // registration alone does not claim it.
    expect(transport.state).toBe('ready');
    expect(transport.pendingRequests).toBe(1);

    await expect(request).resolves.toMatchObject({
      id: 'req-1',
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'started' },
    });

    expect(transport.state).toBe('idle');
    expect(transport.pendingRequests).toBe(0);
    // State events reach subscribers on the dispatch turn, a macrotask later.
    await settleStreams();
    expect(states(events)).toEqual(['ready', 'busy', 'idle']);
    expect(events).toContainEqual({ kind: 'state', state: 'busy', previous: 'ready' });
    expect(events).toContainEqual({ kind: 'state', state: 'idle', previous: 'busy' });
  });

  it('does not claim busy for a frame that was never written', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    const cyclic: Record<string, unknown> = { id: 'cyclic-1', type: 'prompt' };
    cyclic['self'] = cyclic;

    await expect(transport.request(cyclic)).rejects.toMatchObject({ code: 'invalid_record' });
    await settleStreams();

    expect(states(events)).toEqual(['ready']);
    expect(transport.state).toBe('ready');
    expect(transport.pendingRequests).toBe(0);
  });

  it('does not treat a prompt response as completion and still routes later events', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    const accepted = await transport.request({ id: 'prompt-1', type: 'prompt', message: 'go' });
    await transport.send({ type: 'event', name: 'agent_start' });
    const event = await waitForRecord(events, (record) => record['type'] === 'event');

    expect(accepted).toMatchObject({ success: true, data: { disposition: 'started' } });
    expect(event).toEqual({ type: 'event', name: 'agent_start' });
    expect(transport.state).toBe('idle');
    expect(states(events)).toEqual(['ready', 'busy', 'idle']);
  });

  it('resolves out-of-order responses to their own request', async () => {
    const { transport } = createHarness();
    await transport.start();

    const slow = transport.request({
      id: 'slow',
      type: 'prompt',
      message: 'slow one',
      delayMs: 100,
    });
    const fast = transport.request({ id: 'fast', type: 'prompt', message: 'fast one' });

    await expect(fast).resolves.toMatchObject({ id: 'fast', data: { echo: 'fast one' } });
    await expect(slow).resolves.toMatchObject({ id: 'slow', data: { echo: 'slow one' } });

    expect(transport.pendingRequests).toBe(0);
    expect(transport.state).toBe('idle');
  });

  it('reassembles a split response and a coalesced event plus response', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    const split = await transport.request({
      id: 'split-1',
      type: 'prompt',
      message: 'split me',
      split: true,
    });

    expect(split).toMatchObject({
      id: 'split-1',
      success: true,
      data: { disposition: 'started', echo: 'split me' },
    });

    const coalesced = await transport.request({
      id: 'coalesce-1',
      type: 'prompt',
      message: 'two in one',
      coalesce: true,
    });
    const event = await waitForRecord(events, (record) => record['type'] === 'event');

    expect(coalesced).toMatchObject({
      id: 'coalesce-1',
      success: true,
      data: { echo: 'two in one' },
    });
    expect(event).toEqual({ type: 'event', name: 'agent_start' });
  });

  it('resolves twenty concurrent requests with their own responses', async () => {
    const { transport } = createHarness();
    await transport.start();

    const requests = Array.from({ length: 20 }, (_, index) =>
      transport.request({ id: `bulk-${index}`, type: 'prompt', message: `message ${index}` }),
    );

    const responses = await Promise.all(requests);

    expect(responses).toHaveLength(20);
    responses.forEach((response, index) => {
      expect(response).toMatchObject({
        id: `bulk-${index}`,
        success: true,
        data: { echo: `message ${index}` },
      });
    });
    expect(transport.pendingRequests).toBe(0);
    await expect.poll(() => transport.state, { timeout: 2_000 }).toBe('idle');
  });
});

describe('ProcessTransport record routing', () => {
  it('routes events and dialogs to subscribers without blocking later requests', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    await transport.send({ type: 'event', name: 'agent_start' });
    const event = await waitForRecord(events, (record) => record['type'] === 'event');

    await transport.send({ type: 'dialog', dialogId: 'dialog-7' });
    const dialog = await waitForRecord(events, (record) => record['id'] === 'dialog-7');

    expect(event).toEqual({ type: 'event', name: 'agent_start' });
    expect(dialog).toEqual({
      type: 'extension_ui_request',
      id: 'dialog-7',
      method: 'confirm',
      title: 'Proceed?',
    });

    const after = await transport.request({
      id: 'after-routing',
      type: 'prompt',
      message: 'still alive',
    });
    expect(after).toMatchObject({
      id: 'after-routing',
      success: true,
      data: { echo: 'still alive' },
    });
    expect(transport.state).toBe('idle');
  });

  it('isolates a throwing subscriber from the reader and from later requests', async () => {
    const { transport, logs } = createHarness();
    await transport.start();
    transport.subscribe(() => {
      throw new Error('subscriber bug');
    });

    await transport.send({ type: 'event', name: 'agent_start' });
    const response = await transport.request({ id: 'after-throw', type: 'prompt', message: 'ok' });

    expect(response).toMatchObject({ id: 'after-throw', success: true, data: { echo: 'ok' } });
    expect(transport.state).toBe('idle');
    await settleStreams();
    expect(logs.some((line) => line.startsWith('error: a transport subscriber failed'))).toBe(true);
  });
});

describe('ProcessTransport protocol failures', () => {
  it('fails a pending request as unknown when the child dies mid-frame', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    const request = transport.request({ id: 'crash-1', type: 'crash', code: 9 });
    const failure = expect(request).rejects.toMatchObject({
      code: 'process_exit',
      outcome: 'unknown',
    });

    await failure;
    await expect.poll(() => transport.exitInfo?.code, { timeout: 2_000 }).toBe(9);
    await expect
      .poll(() => transport.stderrTail().text, { timeout: 2_000 })
      .toContain('dying mid-frame');

    expect(transport.state).toBe('failed');
    expect(transport.exitInfo).toMatchObject({ code: 9, signal: null });
    expect(transport.pendingRequests).toBe(0);

    await settleStreams();
    const exitEvents = events.filter((event) => event.kind === 'exit');
    expect(exitEvents).toHaveLength(1);
    expect(exitEvents[0]).toMatchObject({
      exit: { code: 9, signal: null },
      state: 'failed',
      stderr: { text: expect.stringContaining('dying mid-frame') },
    });
  });

  it('fails closed on a malformed stdout line and kills the child', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    const request = transport.request({ id: 'desync-1', type: 'malformed' });
    const failure = expect(request).rejects.toMatchObject({
      code: 'protocol_desync',
      outcome: 'unknown',
    });

    await failure;
    await expect.poll(() => transport.exitInfo !== null, { timeout: 2_000 }).toBe(true);

    expect(events.filter((event) => event.kind === 'desync')).toEqual([
      {
        kind: 'desync',
        cause: 'protocol_desync',
        detail: expect.any(String),
        raw: 'this is not json',
      },
    ]);
    expect(transport.state).toBe('failed');
    expect(transport.pendingRequests).toBe(0);

    const result = await transport.shutdown();
    expect(result.exit).not.toBeNull();
    expect(result.state).toBe('failed');
  });

  it('fails closed on an oversized stdout record and kills the child', async () => {
    const { transport, events } = createHarness({ maxRecordBytes: 128 });
    await transport.start();

    const request = transport.request({ id: 'oversize-1', type: 'oversize', bytes: 4_096 });
    const failure = expect(request).rejects.toMatchObject({
      code: 'record_too_large',
      outcome: 'unknown',
    });

    await failure;

    await settleStreams();
    expect(events.filter((event) => event.kind === 'desync')).toEqual([
      { kind: 'desync', cause: 'record_too_large', detail: expect.any(String), raw: null },
    ]);
    expect(transport.state).toBe('failed');
    await expect.poll(() => transport.exitInfo !== null, { timeout: 2_000 }).toBe(true);
  });

  it('still delivers a complete record that arrives after the exit event', async () => {
    const fake = new FakeChild();
    const { transport, events } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    fake.reportExit(0, null);
    await settleStreams();

    // Node can deliver a pipe's last bytes after 'exit'; the frame stream ends at
    // 'end', so the child's final record is not lost.
    fake.stdout.write(`${JSON.stringify({ type: 'event', name: 'agent_end' })}\n`);
    await settleStreams();

    expect(records(events)).toContainEqual({ type: 'event', name: 'agent_end' });
  });

  it('reports an unterminated trailing record at EOF instead of parsing it', async () => {
    const fake = new FakeChild();
    const { transport, events, logs } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    const fragment = '{"id":"partial-1","type":"resp';
    fake.stdout.write(fragment);
    await settleStreams();

    // The frame sequence ends when the stream ends, not when the process does.
    fake.stdout.end();
    await settleStreams();

    fake.reportExit(0, null);

    expect(truncations(events)).toEqual([
      { kind: 'truncated', bytes: Buffer.byteLength(fragment) },
    ]);
    expect(logs.some((line) => line.startsWith('warn:') && line.includes('unterminated'))).toBe(
      true,
    );
    expect(records(events)).toEqual([]);
    expect(transport.state).toBe('failed');
    expect(transport.exitInfo).toMatchObject({ code: 0, signal: null });
  });
});

describe('ProcessTransport timeouts, cancellation, and refusal', () => {
  it('rejects a silent command as request_timeout and stays usable', async () => {
    const { transport } = createHarness();
    await transport.start();

    await expect(
      transport.request({ id: 'silent-1', type: 'silent' }, { timeoutMs: 50 }),
    ).rejects.toMatchObject({ code: 'request_timeout', outcome: 'unknown' });

    await expect(
      transport.request({ id: 'after-timeout', type: 'prompt', message: 'still here' }),
    ).resolves.toMatchObject({ id: 'after-timeout', success: true, data: { echo: 'still here' } });

    expect(transport.state).toBe('idle');
    expect(transport.pendingRequests).toBe(0);
  });

  it('cancels a pending request through its abort signal and stays usable', async () => {
    const { transport } = createHarness();
    await transport.start();

    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 20);

    await expect(
      transport.request({ id: 'cancel-1', type: 'silent' }, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'cancelled', outcome: 'unknown' });

    await expect(
      transport.request({ id: 'after-cancel', type: 'prompt', message: 'still here' }),
    ).resolves.toMatchObject({ id: 'after-cancel', success: true });

    expect(transport.state).toBe('idle');
    expect(transport.pendingRequests).toBe(0);
  });

  it('refuses requests locally before spawning anything', async () => {
    const spawned: string[] = [];
    const spawnStub: SpawnFunction = (executable) => {
      spawned.push(executable);
      throw new Error('the transport must not spawn for a refused request');
    };
    const { transport } = createHarness({ spawn: spawnStub });

    await expect(transport.request({ id: 'early-1', type: 'prompt' })).rejects.toMatchObject({
      code: 'not_ready',
      outcome: 'not-sent',
    });
    await expect(transport.request({ type: 'prompt' })).rejects.toMatchObject({
      code: 'invalid_record',
      outcome: 'not-sent',
    });
    await expect(transport.request({ id: '', type: 'prompt' })).rejects.toMatchObject({
      code: 'invalid_record',
    });
    await expect(transport.send({ type: 'event', name: 'agent_start' })).rejects.toMatchObject({
      code: 'not_ready',
    });

    expect(spawned).toEqual([]);
    expect(transport.pid).toBeUndefined();
    expect(transport.state).toBe('starting');
  });
});

describe('ProcessTransport shutdown', () => {
  it('stops a child that drains stdin without sending a signal', async () => {
    const { transport, events } = createHarness();
    await transport.start();
    await transport.request({ id: 'before-shutdown', type: 'prompt', message: 'work' });

    const result = await transport.shutdown();

    expect(result).toEqual({
      exit: { code: 0, signal: null, at: expect.any(String) },
      signals: [],
      state: 'stopped',
    });
    expect(transport.state).toBe('stopped');
    expect(transport.pendingRequests).toBe(0);
    await settleStreams();
    expect(states(events).at(-1)).toBe('stopped');
    expect(events.filter((event) => event.kind === 'exit')).toHaveLength(1);
    await expect(transport.shutdown()).resolves.toEqual(result);
  });

  it('escalates to SIGTERM then SIGKILL when the child ignores the drain', async () => {
    const { transport } = createHarness({ args: ['--ignore-signals'], killGraceMs: 200 });
    await transport.start();
    await transport.request({ id: 'stubborn-1', type: 'prompt', message: 'work' });

    const result = await transport.shutdown();

    expect(result.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result.exit).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(result.state).toBe('failed');
    expect(transport.state).toBe('failed');
    expect(transport.pendingRequests).toBe(0);
  });

  it('fails pending requests with shutting_down instead of leaving them waiting', async () => {
    const { transport } = createHarness();
    await transport.start();

    const pending = transport.request({ id: 'pending-1', type: 'silent' });
    // The frame may already be in the child's stdin, so the settlement must not
    // claim `not-sent`: a session layer retrying that would re-run the command.
    const failure = expect(pending).rejects.toMatchObject({
      code: 'shutdown_abandoned',
      outcome: 'unknown',
    });

    const result = await transport.shutdown();

    await failure;
    expect(result.state).toBe('stopped');
    expect(transport.pendingRequests).toBe(0);
  });

  it('escalates through SIGTERM and SIGKILL against a child that outlives the drain', async () => {
    const fake = new FakeChild();
    const { transport } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
      killGraceMs: 200,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    const result = await transport.shutdown();

    expect(result.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result.exit).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(result.state).toBe('failed');
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('fails the drain when the child exits abnormally on its own', async () => {
    const fake = new FakeChild();
    const { transport } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
      shutdownGraceMs: 50,
      killGraceMs: 10,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    const stopping = transport.shutdown();
    await settleStreams();
    // The child dies by itself, with a status the drain never asked for.
    fake.reportExit(3, null);

    const result = await stopping;

    expect(result.exit).toMatchObject({ code: 3, signal: null });
    expect(result.signals).toEqual([]);
    expect(result.state).toBe('failed');
  });

  it('joins a re-entrant shutdown instead of escalating twice', async () => {
    const fake = new FakeChild();
    const { transport } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
      shutdownGraceMs: 10,
      killGraceMs: 10,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    let reentered = 0;
    transport.subscribe((event) => {
      if (event.kind === 'state' && event.state === 'draining' && reentered === 0) {
        reentered += 1;
        void transport.shutdown();
      }
    });

    const result = await transport.shutdown();

    expect(reentered).toBe(1);
    // One cascade, not two: the same two signals, never doubled.
    expect(result.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('refuses the unsafe combination of a custom spawn and process-group signalling', () => {
    const fake = new FakeChild();

    expect(() => createHarness({ spawn: () => asChild(fake), processGroup: true })).toThrow(
      TypeError,
    );
  });

  it('does not invent an exit when the child handle errors without a status', async () => {
    const fake = new FakeChild();
    const { transport } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
      shutdownGraceMs: 10,
      killGraceMs: 10,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    const pending = transport.request({ id: 'in-flight', type: 'silent' });

    // What node emits when a signal could not be delivered: no exit code, no
    // signal code, and a child that may still be alive.
    fake.emit('error', new Error('kill EPERM'));

    await expect(pending).rejects.toMatchObject({ code: 'process_exit', outcome: 'unknown' });
    expect(transport.exitInfo).toBeNull();
    expect(transport.state).toBe('failed');
    expect(transport.pendingRequests).toBe(0);
  });

  it('fails the request when the registered frame never reaches the child', async () => {
    const fake = new FakeChild();
    const { transport } = createHarness({ spawn: () => asChild(fake), processGroup: false });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    vi.spyOn(fake.stdin, 'write').mockImplementation(() => {
      throw new Error('EPIPE');
    });

    await expect(
      transport.request({ id: 'never-sent', type: 'prompt', message: 'x' }),
    ).rejects.toMatchObject({ code: 'stdin_closed', outcome: 'unknown' });
    expect(transport.pendingRequests).toBe(0);

    await transport.shutdown();
  });

  it('reports a failed shutdown with no exit when no signal could be delivered', async () => {
    const fake = new FakeChild();
    const childKill = vi.spyOn(fake, 'kill').mockReturnValue(false);
    const { transport } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
      shutdownGraceMs: 10,
      killGraceMs: 10,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    const result = await transport.shutdown();

    expect(childKill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result).toEqual({ exit: null, signals: [], state: 'failed' });
    expect(transport.state).toBe('failed');
  });
});

describe('ProcessTransport subscriber isolation', () => {
  it('correlates a response that shares a chunk with an event while a subscriber blocks', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    const delivered: string[] = [];
    transport.subscribe((event) => {
      if (event.kind !== 'record') {
        return;
      }
      // A synchronous handler that blocks the dispatch turn. Parsing and
      // correlation of the chunk it came from are already finished by then.
      const until = Date.now() + 40;
      while (Date.now() < until) {
        // deliberately busy
      }
      delivered.push(String(event.record['name'] ?? ''));
    });

    // The fixture writes the event and its response in a single write, so both
    // records are parsed in one turn.
    const response = await transport.request({
      id: 'coalesced-1',
      type: 'prompt',
      message: 'go',
      coalesce: true,
    });

    expect(response).toMatchObject({ id: 'coalesced-1', success: true });
    await waitForRecord(events, (record) => record['name'] === 'agent_start');
    expect(delivered).toContain('agent_start');
  });

  it('correlates a response that arrives after an unsolicited event', async () => {
    const { transport } = createHarness();
    await transport.start();

    await transport.send({ type: 'event', name: 'agent_start' });
    const response = await transport.request({
      id: 'after-event',
      type: 'prompt',
      message: 'go',
    });

    expect(response).toMatchObject({ id: 'after-event', data: { echo: 'go' } });
  });

  it('keeps processing later stdout chunks while an async subscriber is unresolved', async () => {
    const fake = new FakeChild();
    const { transport } = createHarness({ spawn: () => asChild(fake), processGroup: false });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    let resumed = false;
    transport.subscribe(async () => {
      // Never resolves: awaiting this would stall every later record.
      await new Promise<void>(() => {});
      resumed = true;
    });

    const pending = transport.request({ id: 'cross-chunk', type: 'prompt', message: 'go' });

    // The unsolicited event arrives in one stdout write, the response in a later
    // one, so the second chunk is parsed after the subscriber was invoked.
    fake.stdout.write(`${JSON.stringify({ type: 'event', name: 'agent_start' })}\n`);
    await settleStreams();
    fake.stdout.write(
      `${JSON.stringify({
        id: 'cross-chunk',
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })}\n`,
    );

    await expect(pending).resolves.toMatchObject({ id: 'cross-chunk', success: true });
    expect(resumed).toBe(false);
  });

  it('fails closed when a dialog cannot be delivered at all', async () => {
    const fake = new FakeChild();
    const { transport, logs } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
      maxBufferedEvents: 1,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    let captured: unknown = null;
    const inFlight = transport.request({ id: 'dialog-wait', type: 'silent' }).catch((error) => {
      captured = error;
      return null;
    });
    // The frame is written and `busy` has been dispatched, so the queue is empty
    // and nothing else is in flight when the dialogs arrive.
    await settleStreams();

    // Two dialogs in one stdout write with a buffer of one: neither is evictable
    // as an ordinary record, so the transport cannot keep both and must not
    // pretend it did.
    fake.stdout.write(
      `${JSON.stringify({ type: 'extension_ui_request', id: 'dialog-a', method: 'confirm', title: 'A' })}\n${JSON.stringify({ type: 'extension_ui_request', id: 'dialog-b', method: 'confirm', title: 'B' })}\n`,
    );

    await inFlight;
    expect(captured).toMatchObject({ code: 'event_overflow', outcome: 'unknown' });
    expect(transport.state).toBe('failed');
    expect(logs.some((line) => line.includes('a critical transport event was discarded'))).toBe(
      true,
    );
  });

  it('keeps a dialog when a burst of records overflows the handoff buffer', async () => {
    const { transport, events, logs } = createHarness({ maxBufferedEvents: 1 });
    await transport.start();

    // Four ordinary events and a dialog arrive in one write. With a buffer of
    // one, every ordinary record is evictable and the dialog is not.
    await transport.send({ type: 'burst', count: 4, dialog: true, dialogId: 'dialog-1' });

    const dialog = await waitForRecord(
      events,
      (record) => record['type'] === 'extension_ui_request',
    );
    expect(dialog['id']).toBe('dialog-1');
    expect(
      records(events).some((record) => String(record['name'] ?? '').startsWith('burst-')),
    ).toBe(false);
    // Overflow is reported, never silent.
    expect(logs.some((line) => line.startsWith('warn:') && line.includes('dropped'))).toBe(true);
  });
});

describe('ProcessTransport purity', () => {
  it('never writes to the server stdout or stderr and logs only through its option', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write');
    const stderrSpy = vi.spyOn(process.stderr, 'write');

    try {
      const { transport, events, logs } = createHarness();
      await transport.start();

      const probe = await transport.request({ id: 'purity-probe', type: 'probe' });
      await transport.request({ id: 'purity-prompt', type: 'prompt', message: 'purity' });
      await transport.request({ id: 'purity-stderr', type: 'stderr', text: 'diagnostic line\n' });
      const result = await transport.shutdown();

      expect(probe).toMatchObject({ id: 'purity-probe', success: true });
      expect(events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))).toEqual([
        'diagnostic line\n',
      ]);
      // The text itself is never logged: `docs/security.md:239` keeps prompt and
      // dialog text out of log fields, and free text cannot be redacted reliably,
      // so the safe diagnostic is its size.
      expect(logs.some((line) => line.startsWith('debug:') && line.includes('16 bytes'))).toBe(
        true,
      );
      expect(logs.join('\n')).not.toContain('diagnostic line');
      expect(result.state).toBe('stopped');
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(stderrSpy).not.toHaveBeenCalled();
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });

  it('redacts credential and prompt text the child quotes on its own stderr', async () => {
    const { transport, events, logs } = createHarness();
    await transport.start();

    await transport.request({
      id: 'secret-stderr',
      type: 'stderr',
      text: 'prompt=SECRET_SENTINEL OPENAI_API_KEY=sk-live-1234567890abcdef\n',
    });

    const said = events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : []));
    const exposed = said.join('');
    expect(exposed).toContain('[redacted]');
    expect(exposed).not.toContain('SECRET_SENTINEL');
    expect(exposed).not.toContain('sk-live-1234567890abcdef');
    expect(transport.stderrTail().text).toContain('[redacted]');
    expect(transport.stderrTail().text).not.toContain('SECRET_SENTINEL');
    expect(transport.stderrTail().text).not.toContain('sk-live-1234567890abcdef');
    expect(logs.join('\n')).not.toContain('SECRET_SENTINEL');

    await transport.shutdown();
  });

  it('redacts exact sensitive host environment values from child stderr', async () => {
    const { transport, events } = createHarness({
      environment: { PATH: process.env.PATH, SECRET_TOKEN: 'host-secret-value-123' },
    });
    await transport.start();

    await transport.request({
      id: 'env-secret-stderr',
      type: 'stderr',
      text: 'diagnostic host-secret-value-123 appeared\n',
    });

    const exposed = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(exposed).toContain('diagnostic');
    expect(exposed).toContain('[redacted]');
    expect(exposed).not.toContain('host-secret-value-123');
    expect(transport.stderrTail().text).not.toContain('host-secret-value-123');

    await transport.shutdown();
  });

  it('emits CR-only stderr lines before a newline arrives', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    await transport.request({ id: 'cr-progress', type: 'stderr', text: 'loading\rready\r' });
    await expect
      .poll(() => events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : [])).join(''))
      .toContain('ready');

    await transport.request({
      id: 'cr-secret',
      type: 'stderr',
      text: 'password:\rhunter2\r',
      split: true,
      splitAt: Buffer.byteLength('password:\r', 'utf8'),
    });
    await expect
      .poll(() => events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : [])).join(''))
      .toContain('password:');
    const exposed = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(exposed).not.toContain('hunter2');
    expect(transport.stderrTail().text).not.toContain('hunter2');

    await transport.shutdown();
  });

  it('redacts a cross-line Authorization Bearer header on stderr', async () => {
    const { transport, events } = createHarness();
    await transport.start();

    await transport.request({
      id: 'bearer-stderr',
      type: 'stderr',
      text: 'Authorization: Bearer\nheader-line-secret\nstatus: ok\n',
    });
    await expect
      .poll(() => events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : [])).join(''))
      .toContain('status: ok');

    const exposed = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(exposed).not.toContain('header-line-secret');
    expect(exposed).toContain('[redacted]');
    expect(transport.stderrTail().text).not.toContain('header-line-secret');

    await transport.shutdown();
  });

  it('treats a CRLF credential line like LF when holding suspicious tails', async () => {
    const fake = new FakeChild();
    const { transport, events } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    fake.stderr.write('password:\r\n');
    await settleStreams();
    fake.stderr.write('hunter2\r\n');
    await settleStreams();

    const exposed = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(exposed).not.toContain('hunter2');
    expect(exposed).toContain('[redacted]');
    expect(transport.stderrTail().text).not.toContain('hunter2');

    await transport.shutdown();
  });

  it('keeps a UTF-16 surrogate pair intact across an oversized stderr cut', async () => {
    const fake = new FakeChild();
    const { transport, events } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    fake.stderr.write(`${'a'.repeat(15_360)}😀`);
    await settleStreams();
    fake.stderr.write('b'.repeat(1_023));
    await settleStreams();

    const stderrEvents = events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : []));
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(stderrEvents.length).toBeGreaterThan(0);
    expect(stderrEvents.every((text) => !loneSurrogate.test(text))).toBe(true);
    expect(loneSurrogate.test(transport.stderrTail().text)).toBe(false);

    await transport.shutdown();
  });

  it('does not emit prefixes of oversized unterminated credential values', async () => {
    const fake = new FakeChild();
    const { transport, events } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    const secret = 'J'.repeat(20_000);
    fake.stderr.write(`"password":"${secret.slice(0, 10_000)}`);
    await settleStreams();
    fake.stderr.write(secret.slice(10_000));
    await settleStreams();

    const emitted = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(emitted).not.toContain('JJJJJJJJ');
    expect(transport.stderrTail().text).not.toContain('JJJJJJJJ');

    fake.stderr.write('"\n');
    await settleStreams();
    const completed = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(completed).not.toContain('JJJJJJJJ');
    expect(completed).toContain('[redacted]');

    await transport.shutdown();
  });

  it('keeps a partial oversized environment secret out of emitted stderr', async () => {
    const fake = new FakeChild();
    const envSecret = 'E'.repeat(5_000);
    const { transport, events } = createHarness({
      spawn: () => asChild(fake),
      processGroup: false,
      environment: { PATH: process.env.PATH, SECRET_TOKEN: envSecret },
    });

    const started = transport.start();
    fake.reportSpawn();
    await started;

    fake.stderr.write(`${'a'.repeat(15_000)}${envSecret.slice(0, 2_000)}`);
    await settleStreams();
    const emitted = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(emitted).not.toContain('EEEEEEEE');

    fake.stderr.write(`${envSecret.slice(2_000)}\n`);
    await settleStreams();
    const completed = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(completed).not.toContain('EEEEEEEE');
    expect(completed).toContain('[redacted]');
    expect(transport.stderrTail().text).not.toContain('EEEEEEEE');

    await transport.shutdown();
  });

  it('redacts a secret split across stderr chunks and preserves split UTF-8', async () => {
    const { transport, events } = createHarness({
      environment: { PATH: process.env.PATH, SECRET_TOKEN: 'split-secret-value-123' },
    });
    await transport.start();

    const secretText = 'value split-secret-value-123 says hello\n';
    const secretSplitAt = Buffer.byteLength('value split-sec', 'utf8');
    await transport.request({
      id: 'split-secret-stderr',
      type: 'stderr',
      text: secretText,
      split: true,
      splitAt: secretSplitAt,
    });
    await expect
      .poll(() => events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : [])).join(''))
      .toContain('hello');

    const emojiText = 'emoji ✓ done\n';
    const emojiSplitAt = Buffer.byteLength('emoji ', 'utf8') + 1;
    await transport.request({
      id: 'split-emoji-stderr',
      type: 'stderr',
      text: emojiText,
      split: true,
      splitAt: emojiSplitAt,
    });
    await expect
      .poll(() => events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : [])).join(''))
      .toContain('done');

    const exposed = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(exposed).toContain('[redacted]');
    expect(exposed).not.toContain('split-secret-value-123');
    expect(exposed).toContain('✓');
    expect(transport.stderrTail().text).not.toContain('split-secret-value-123');
    expect(transport.stderrTail().text).toContain('✓');

    const multilineText = 'password:\nhunter2\n';
    await transport.request({
      id: 'split-multiline-stderr',
      type: 'stderr',
      text: multilineText,
      split: true,
      splitAt: Buffer.byteLength('password:\n', 'utf8'),
    });
    await expect
      .poll(() => events.flatMap((event) => (event.kind === 'stderr' ? [event.text] : [])).join(''))
      .toContain('password:');
    const exposedMultiline = events
      .flatMap((event) => (event.kind === 'stderr' ? [event.text] : []))
      .join('');
    expect(exposedMultiline).not.toContain('hunter2');
    expect(transport.stderrTail().text).not.toContain('hunter2');

    await transport.shutdown();
  });
});

describe('ProcessTransport defaults', () => {
  it('publishes the documented timeouts', () => {
    expect(DEFAULT_STARTUP_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_SHUTDOWN_GRACE_MS).toBe(5_000);
    expect(DEFAULT_KILL_GRACE_MS).toBe(5_000);
  });

  it('rejects an unusable numeric option instead of guessing one', () => {
    const unusable: Partial<TransportOptions>[] = [
      { startupTimeoutMs: 0 },
      { startupTimeoutMs: 1.5 },
      { shutdownGraceMs: 0 },
      { killGraceMs: -1 },
      { writeTimeoutMs: 0 },
      { requestTimeoutMs: 0 },
      { maxPendingRequests: 0 },
      { maxRecordBytes: 0 },
      { stderrTailBytes: 0 },
    ];

    for (const options of unusable) {
      expect(() => new ProcessTransport(createOptions(options))).toThrow(TypeError);
    }
  });

  it('rejects the removed env override option explicitly instead of ignoring it', () => {
    expect(
      () =>
        new ProcessTransport({
          ...createOptions(),
          env: { SECRET_TOKEN: 'override-secret' },
        } as unknown as TransportOptions),
    ).toThrow(TypeError);
  });

  it('reports a refusal as a transport error with a stable code and outcome', async () => {
    const { transport } = createHarness();

    const error = await transport
      .request({ id: 'early-1', type: 'prompt' })
      .catch((cause) => cause);

    expect(error).toBeInstanceOf(TransportError);
    expect(error).toMatchObject({ code: 'not_ready', outcome: 'not-sent' });
  });
});
