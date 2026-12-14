import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { PiRpcCommandClient } from '../src/rpc/client.js';
import type { CommandTransport } from '../src/rpc/client.js';
import { RpcError } from '../src/rpc/errors.js';
import { ProcessTransport } from '../src/transport/process-transport.js';
import type { TransportEvent } from '../src/transport/process-transport.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-rpc-child.mjs', import.meta.url));

/** Transports a test spawned; each one is shut down before the next test. */
const created: ProcessTransport[] = [];

interface Harness {
  readonly transport: ProcessTransport;
  readonly client: PiRpcCommandClient;
  readonly events: TransportEvent[];
}

interface HarnessOptions {
  readonly args?: readonly string[];
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

/** Starts one fixture child and binds a client to it, exactly like #8 will. */
async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const transport = new ProcessTransport({
    executable: FIXTURE,
    workspaceRoot: process.cwd(),
    args: [...(options.args ?? [])],
    startupTimeoutMs: 2_000,
    shutdownGraceMs: 500,
    killGraceMs: 500,
    requestTimeoutMs: 2_000,
  });
  const events: TransportEvent[] = [];
  transport.subscribe((event) => {
    events.push(event);
  });
  created.push(transport);
  await transport.start();

  const client = new PiRpcCommandClient({
    sessionId: options.sessionId ?? 'session-a',
    transport,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  return { transport, client, events };
}

/** Every protocol record routed to subscribers, in emission order. */
function records(events: readonly TransportEvent[]): Record<string, unknown>[] {
  return events.flatMap((event) => (event.kind === 'record' ? [event.record] : []));
}

/** Lets the event loop dispatch whatever the child already wrote. */
async function settleStreams(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(async () => {
  for (const transport of created.splice(0)) {
    await transport.shutdown();
  }
});

describe('PiRpcCommandClient prompt', () => {
  it('returns acceptance promptly and leaves completion to later events', async () => {
    const { client, transport, events } = await createHarness();

    const result = await client.prompt({ message: 'run the failing test' });

    expect(result).toMatchObject({
      sessionId: 'session-a',
      command: 'prompt',
      state: 'accepted',
      disposition: 'started',
    });
    expect(result.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(result.settledAt)).toBeGreaterThanOrEqual(Date.parse(result.submittedAt));

    const accepted = structuredClone(result);

    // A later completion-shaped event is the only possible completion evidence,
    // and it must not rewrite what the command already reported.
    await transport.send({ type: 'event', name: 'agent_end' });
    await expect
      .poll(() => records(events).some((record) => record['name'] === 'agent_end'))
      .toBe(true);

    expect(result).toEqual(accepted);
    expect(result).not.toHaveProperty('completed');
    expect(result).not.toHaveProperty('done');
  });

  it('hands the transport the documented frame exactly once, without rewriting the text', async () => {
    const frames: Record<string, unknown>[] = [];
    const seam: CommandTransport = {
      request: (frame) => {
        frames.push(frame);
        return Promise.resolve({
          id: frame['id'],
          type: 'response',
          command: 'prompt',
          success: true,
          data: { disposition: 'started' },
        });
      },
    };
    const client = new PiRpcCommandClient({ sessionId: 'session-seam', transport: seam });

    const result = await client.prompt({ message: '  keep\nthis\texactly — ✓  ' });

    expect(frames).toEqual([
      { id: result.requestId, type: 'prompt', message: '  keep\nthis\texactly — ✓  ' },
    ]);
    expect(result.state).toBe('accepted');
  });

  it('forwards the documented streamingBehavior while a run is in progress', async () => {
    const { client } = await createHarness();

    const result = await client.prompt({
      message: 'queue this',
      streamingBehavior: 'followUp',
    });

    expect(result).toMatchObject({ state: 'accepted', disposition: 'started' });
  });
});

describe('PiRpcCommandClient steering and abort', () => {
  it('steers only the session whose transport it holds', async () => {
    const first = await createHarness({ sessionId: 'session-a' });
    const second = await createHarness({ sessionId: 'session-b', args: ['--streaming'] });

    const result = await first.client.steer({ message: 'go left' });

    expect(result).toMatchObject({ sessionId: 'session-a', command: 'steer', state: 'accepted' });
    await settleStreams();

    // The other session answers its own status and shows no trace of the steer.
    expect(second.transport.pendingRequests).toBe(0);
    expect(records(second.events)).toEqual([]);
    const status = await second.client.getState();
    expect(status).toMatchObject({ sessionId: 'session-b', state: 'observed' });
  });

  it('aborts without claiming that the work stopped', async () => {
    const { client } = await createHarness();

    const result = await client.abort();

    expect(result).toMatchObject({ sessionId: 'session-a', command: 'abort', state: 'accepted' });
    expect(result).not.toHaveProperty('disposition');
    expect(result).not.toHaveProperty('completed');
    expect(JSON.stringify(result)).not.toContain('stopped');
  });

  it('mints a fresh request id for every command', async () => {
    const { client } = await createHarness();

    const [first, second] = await Promise.all([client.getState(), client.getState()]);

    expect(first.requestId).not.toBe(second.requestId);
    expect(first.state).toBe('observed');
    expect(second.state).toBe('observed');
  });
});

describe('PiRpcCommandClient failures', () => {
  it('reports a command the child does not support as rejected', async () => {
    const { client } = await createHarness({ args: ['--reject'] });

    for (const result of [
      await client.prompt({ message: 'hi' }),
      await client.steer({ message: 'hi' }),
      await client.abort(),
    ]) {
      expect(result.state).toBe('rejected');
      expect(result.error?.code).toBe('command_rejected');
      expect(result.error?.message).toContain('not supported');
    }
  });

  it('never turns a response timeout into acceptance', async () => {
    const { client, transport } = await createHarness({ args: ['--hang'], timeoutMs: 40 });

    const result = await client.prompt({ message: 'hi' });

    expect(result.state).toBe('unknown');
    expect(result.error?.code).toBe('request_timeout');
    expect(transport.pendingRequests).toBe(0);

    // The child stays alive and remains usable, which a timeout must not claim.
    expect(transport.state).not.toBe('failed');
    expect((await client.getState()).state).toBe('observed');
  });

  it('discards a late response instead of re-matching it', async () => {
    const { client, transport } = await createHarness({ args: ['--delay=120'], timeoutMs: 30 });

    const result = await client.prompt({ message: 'hi' });
    expect(result.state).toBe('unknown');
    expect(result.error?.code).toBe('request_timeout');

    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(transport.pendingRequests).toBe(0);
    expect(transport.state === 'ready' || transport.state === 'idle').toBe(true);
    expect(result.state).toBe('unknown');
  });

  it('reports a session that died mid-command as unknown', async () => {
    const { client } = await createHarness({ args: ['--exit-on-command'] });

    const result = await client.prompt({ message: 'hi' });

    expect(result.state).toBe('unknown');
    expect(result.error?.code).toBe('process_exit');
    expect(result).not.toHaveProperty('completed');
  });

  it('cancels only the wait when the caller aborts', async () => {
    const { client, transport } = await createHarness({ args: ['--hang'] });
    const controller = new AbortController();

    const pending = client.prompt({ message: 'hi' }, { signal: controller.signal });
    await expect.poll(() => transport.pendingRequests).toBe(1);
    controller.abort();

    const result = await pending;

    expect(result.state).toBe('unknown');
    expect(result.error?.code).toBe('cancelled');
    expect(JSON.stringify(result)).not.toContain('stopped');
  });

  it('refuses commands on a closed session as provably unsent', async () => {
    const { client, transport } = await createHarness();
    await transport.shutdown();

    const result = await client.prompt({ message: 'hi' });

    expect(result.state).toBe('rejected');
    expect(result.error?.code).toBe('shutting_down');
  });
});

describe('PiRpcCommandClient status', () => {
  it('reports an observed status without republishing child payloads', async () => {
    const { client } = await createHarness({ args: ['--streaming'] });

    const result = await client.getState();

    expect(result).toMatchObject({
      sessionId: 'session-a',
      command: 'get_state',
      state: 'observed',
      status: {
        isStreaming: true,
        isCompacting: false,
        messageCount: 5,
        pendingMessageCount: 2,
      },
    });
    expect(result).not.toHaveProperty('disposition');
    expect(JSON.stringify(result)).not.toContain('fake-provider');
    expect(JSON.stringify(result)).not.toContain('fake-session.jsonl');
  });

  it('never writes an invalid command to the transport', async () => {
    const frames: Record<string, unknown>[] = [];
    const seam: CommandTransport = {
      request: (frame) => {
        frames.push(frame);
        return Promise.resolve({});
      },
    };
    const client = new PiRpcCommandClient({ sessionId: 'session-seam', transport: seam });

    for (const invalid of [
      client.prompt({ message: '' }),
      client.prompt({ message: 42 as unknown as string }),
      client.steer({ message: 'go', rewrite: true } as unknown as { message: string }),
    ]) {
      await expect(invalid).rejects.toBeInstanceOf(RpcError);
    }

    expect(frames).toEqual([]);
  });

  it('refuses a non-positive timeout with a typed error instead of a raw TypeError', async () => {
    const seam: CommandTransport = { request: () => Promise.resolve({}) };

    expect(
      () => new PiRpcCommandClient({ sessionId: 's', transport: seam, timeoutMs: 0 }),
    ).toThrowError(RpcError);

    const client = new PiRpcCommandClient({ sessionId: 's', transport: seam });
    await expect(client.prompt({ message: 'hi' }, { timeoutMs: -5 })).rejects.toBeInstanceOf(
      RpcError,
    );
    await expect(client.getState({ timeoutMs: 1.5 })).rejects.toBeInstanceOf(RpcError);
  });

  it('refuses an empty session id instead of holding no target', () => {
    const seam: CommandTransport = { request: () => Promise.resolve({}) };

    expect(() => new PiRpcCommandClient({ sessionId: '  ', transport: seam })).toThrowError(
      RpcError,
    );
  });
});
