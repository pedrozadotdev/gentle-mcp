/**
 * Runtime registry tests (issue #8, S7).
 *
 * The registry keeps one runtime per session so a read after a close still
 * answers from the history that runtime retained. Two consequences are load
 * bearing and easy to get wrong, so they are pinned here rather than only through
 * a tool call: a runtime built for a session that already ended must close at
 * once (otherwise a wait blocks on an event that can never arrive), and the
 * number of finished runtimes that keep history must be bounded.
 */
import { describe, expect, it } from 'vitest';

import type { CompatibilityResult } from '../src/compat.js';
import { SessionRuntimeRegistry } from '../src/mcp/runtime.js';
import type { SessionLookup } from '../src/mcp/runtime.js';
import { SessionError } from '../src/sessions/errors.js';
import { ManagedSession } from '../src/sessions/session.js';
import type { ProcessState, ProcessTransport, TransportEvent } from '../src/transport/index.js';

/** A verdict the session accepts; no launcher is involved in these tests. */
const COMPATIBLE: CompatibilityResult = {
  kind: 'compatible',
  code: 'supported',
  reason: 'gentle-shell 5.3.0 and pi 1.10.0 satisfy the supported floors',
  shellVersion: '5.3.0',
  piVersion: '1.10.0',
};

/** The transport surface a session uses, with no child behind it. */
class FakeTransport {
  readonly #handlers = new Set<(event: TransportEvent) => void>();
  #state: ProcessState;

  constructor(state: ProcessState) {
    this.#state = state;
  }

  get state(): ProcessState {
    return this.#state;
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

  subscribe(handler: (event: TransportEvent) => void): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  async request(frame: Record<string, unknown>): Promise<unknown> {
    void frame;
    return {};
  }

  async send(frame: Record<string, unknown>): Promise<void> {
    void frame;
  }

  /** The end of the child, as the session's close path observes it. */
  async shutdown(): Promise<void> {
    this.#state = 'stopped';
  }

  /** Publishes one record, the way the child's stdout reader does. */
  emit(record: Record<string, unknown>): void {
    for (const handler of this.#handlers) {
      handler({ kind: 'record', record });
    }
  }
}

function buildSession(id: string, state: ProcessState): ManagedSession {
  return new ManagedSession({
    id,
    workspaceRoot: '/tmp',
    transport: new FakeTransport(state) as unknown as ProcessTransport,
    lifecycleToken: { generation: 1, startedAt: '2026-01-01T00:00:00.000Z' },
    compat: COMPATIBLE,
    createdAt: '2026-01-01T00:00:00.000Z',
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });
}

/** A lookup over fixed sessions: only `require` is exercised here. */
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
    close: async (id: string) => {
      const session = byId.get(id);
      if (session === undefined) {
        throw new SessionError({ code: 'session_not_found', message: `no session ${id}` });
      }
      await session.close();
      return session.snapshot();
    },
    shutdown: async () => ({ sessions: [], failures: [] }),
  };
}

describe('SessionRuntimeRegistry', () => {
  it('closes a runtime built for a session that already ended', async () => {
    const stopped = buildSession('session-1', 'stopped');
    const registry = new SessionRuntimeRegistry({
      sessions: lookupOf([stopped]),
      log: () => {},
    });

    const runtime = registry.runtime('session-1');
    expect(runtime.closed).toBe(true);
    expect(runtime.stream.closed).toBe(true);

    // A wait on a session that can produce nothing resolves at once, naming the
    // reason, instead of spending its whole timeout.
    const waited = await runtime.stream.wait({ target: { kind: 'any' }, timeoutMs: 5_000 });
    expect(waited.outcome).toBe('closed');
  });

  it('never builds a closed runtime for a session that is still live', () => {
    const ready = buildSession('session-1', 'ready');
    const registry = new SessionRuntimeRegistry({
      sessions: lookupOf([ready]),
      log: () => {},
    });

    const runtime = registry.runtime('session-1');
    expect(runtime.closed).toBe(false);
    expect(runtime.stream.closed).toBe(false);
  });

  it('bounds how many finished runtimes keep their history', () => {
    const first = buildSession('session-1', 'stopped');
    const second = buildSession('session-2', 'stopped');
    const registry = new SessionRuntimeRegistry({
      sessions: lookupOf([first, second]),
      bounds: { maxRetainedRuntimes: 1 },
      log: () => {},
    });

    const kept = registry.runtime('session-1');
    registry.runtime('session-2');
    const afterEviction = registry.runtime('session-1');

    // The second registration pushed the count past the bound, so the oldest
    // finished runtime gave up its history: the same session now answers from a
    // fresh, closed runtime instead of the one it had.
    expect(afterEviction).not.toBe(kept);
    expect(afterEviction.closed).toBe(true);
  });

  it('retires a still-pending dialog when the runtime closes', async () => {
    const live = buildSession('session-1', 'ready');
    const registry = new SessionRuntimeRegistry({
      sessions: lookupOf([live]),
      log: () => {},
    });
    const runtime = registry.runtime('session-1');
    const transport = live.transport as unknown as FakeTransport;
    transport.emit({
      type: 'extension_ui_request',
      id: 'dialog-1',
      method: 'select',
      title: 'Pick one',
      options: ['Allow', 'Deny'],
    });
    // The session hands transport events to its subscribers asynchronously, so the
    // record reaches the stream on a later turn than the emit.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(runtime.stream.status().pendingDialogs).toHaveLength(1);

    const snapshot = await registry.close('session-1');

    // The table settles the dialog as closed when the session ends, and the runtime
    // retires it while the stream is still open, so the two views agree afterwards.
    expect(snapshot.state).toBe('stopped');
    expect(live.dialogs.pendingCount).toBe(0);
    expect(runtime.stream.status().pendingDialogs).toEqual([]);
  });

  it('keeps a live runtime when the bound is exceeded by finished ones', () => {
    const live = buildSession('session-1', 'ready');
    const before = buildSession('session-2', 'stopped');
    const after = buildSession('session-3', 'stopped');
    const registry = new SessionRuntimeRegistry({
      sessions: lookupOf([live, before, after]),
      bounds: { maxRetainedRuntimes: 1 },
      log: () => {},
    });

    const liveRuntime = registry.runtime('session-1');
    registry.runtime('session-2');
    registry.runtime('session-3');

    // Two finished runtimes were registered against a bound of one, and the live
    // one still owns its child and its stream.
    expect(registry.runtime('session-1')).toBe(liveRuntime);
    expect(liveRuntime.closed).toBe(false);
  });

  it('reports an incomplete shutdown instead of resolving', async () => {
    const registry = new SessionRuntimeRegistry({
      sessions: {
        create: async () => {
          throw new Error('create is not used in this test');
        },
        require: () => {
          throw new Error('require is not used in this test');
        },
        list: () => [],
        close: async () => {
          throw new Error('close is not used in this test');
        },
        shutdown: async () => ({
          sessions: [],
          failures: [{ id: 'session-1' } as never],
        }),
      },
      log: () => {},
    });

    // The manager collects a failed close into its summary instead of rejecting, so
    // a silent resolve here would report success for a child that may still run.
    await expect(registry.dispose()).rejects.toThrow(/could not be confirmed closed/);
  });
});
