/**
 * One managed session: the record that binds an opaque server-minted id to one
 * child process, one canonical workspace, one lifecycle token, and one compat
 * verdict (`docs/architecture.md` §4.3).
 *
 * The session owns no command semantics (`src/rpc/` is #4) and assigns no state
 * of its own: `state` is the transport's state, and the session adds only what it
 * can observe — timestamps, the terminal latch, and the waiters that transition
 * resolves (`docs/architecture.md` §4.2).
 */
import type { CompatibilityResult } from '../compat.js';
import { SessionDialogs, isUiRequestRecord } from '../events/index.js';
import {
  DEFAULT_MAX_BUFFERED_EVENTS,
  Subscribers,
  type ExitInfo,
  type ProcessState,
  type ProcessTransport,
  type TransportEvent,
  type TransportLog,
} from '../transport/index.js';

/** Session states are the locked lifecycle table (`docs/architecture.md` §4.2). */
export type SessionState = ProcessState;

/** True for the two states a session never leaves. */
export function isTerminalState(state: ProcessState): boolean {
  return state === 'stopped' || state === 'failed';
}

/**
 * Spawn generation plus start timestamp, unique per child incarnation and
 * recorded with the id so a recycled pid can never be mistaken for a session
 * (`docs/architecture.md` §4.3).
 */
export interface LifecycleToken {
  readonly generation: number;
  readonly startedAt: string;
}

/**
 * One observed transport event, tagged with the session that owns the child.
 *
 * Sequence numbers, retention, and cursors are the events layer's (#7); this is
 * only the per-session hand-off.
 */
export interface SessionEvent {
  readonly sessionId: string;
  readonly event: TransportEvent;
}

/** The latest-known, derived view of one session. */
export interface SessionSnapshot {
  readonly id: string;
  readonly workspaceRoot: string;
  /** The pid observed at spawn; a liveness hint, never identity. */
  readonly pid: number | null;
  readonly state: SessionState;
  readonly createdAt: string;
  readonly readyAt: string | null;
  readonly stoppedAt: string | null;
  readonly lifecycleToken: LifecycleToken;
  readonly compat: CompatibilityResult;
  readonly exit: ExitInfo | null;
  readonly pendingRequests: number;
  /** Dialogs waiting for an answer; `docs/architecture.md:335` consumer (c). */
  readonly pendingDialogs: number;
  /** Transport events this session could not hand to a subscriber. */
  readonly droppedEvents: number;
}

/** Dialog bounds and the clock seam of one session's dialog controller. */
export interface ManagedSessionDialogsOptions {
  readonly dialogTimeoutMs?: number;
  readonly maxPendingDialogs?: number;
  readonly maxSettledDialogs?: number;
  readonly maxDialogEvents?: number;
}

/** Construction input for {@link ManagedSession}; the manager is the only caller. */
export interface ManagedSessionInit {
  readonly id: string;
  readonly workspaceRoot: string;
  readonly transport: ProcessTransport;
  readonly lifecycleToken: LifecycleToken;
  readonly compat: CompatibilityResult;
  readonly createdAt: string;
  readonly maxBufferedEvents?: number | undefined;
  /** Dialog bounds; absent keeps the events-plane defaults (issue #6, D6). */
  readonly dialogs?: ManagedSessionDialogsOptions | undefined;
  readonly log?: TransportLog | undefined;
  readonly now: () => Date;
}

/** What the session manager holds for each live- or terminal-recorded session. */
export class ManagedSession {
  readonly id: string;
  readonly workspaceRoot: string;
  /**
   * The child handle, for writing frames (`#4` correlates responses).
   *
   * Lifecycle stays here: starting and destroying a child is the manager's alone
   * (`docs/architecture.md:155`), so a caller must never call `start` or
   * `shutdown` on it.
   */
  readonly transport: ProcessTransport;
  readonly lifecycleToken: LifecycleToken;
  readonly compat: CompatibilityResult;
  readonly createdAt: string;
  /**
   * The pending-dialog table and dialog event queue of this session (issue #6).
   *
   * One controller per child, because a pending table is state and a dialog id is
   * only meaningful to the child that minted it (`docs/architecture.md:113`).
   */
  readonly dialogs: SessionDialogs;

  readonly #now: () => Date;
  readonly #subscribers: Subscribers<SessionEvent>;
  readonly #waiters = new Set<(snapshot: SessionSnapshot) => void>();
  #readyAt: string | null = null;
  #stoppedAt: string | null = null;
  #terminal = false;

  constructor(init: ManagedSessionInit) {
    this.id = init.id;
    this.workspaceRoot = init.workspaceRoot;
    this.transport = init.transport;
    this.lifecycleToken = init.lifecycleToken;
    this.compat = init.compat;
    this.createdAt = init.createdAt;
    this.#now = init.now;
    this.#subscribers = new Subscribers<SessionEvent>({
      maxBufferedEvents: init.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS,
      onError: (error) => {
        init.log?.('error', `a subscriber of session ${this.id} failed: ${describeError(error)}`);
      },
      onDropped: (dropped) => {
        init.log?.(
          'warn',
          `session ${this.id} dropped ${dropped.count} buffered event(s): no subscriber kept up with the child`,
        );
      },
    });

    // The controller subscribes to the transport directly: a dialog is routed to
    // the pending table, not into a lossy ring (`docs/architecture.md:311`).
    this.dialogs = new SessionDialogs({
      sessionId: this.id,
      transport: this.transport,
      now: this.#now,
      ...(init.log === undefined ? {} : { log: init.log }),
      ...(init.dialogs ?? {}),
    });

    this.transport.subscribe((event) => {
      this.#observe(event);
    });
  }

  /** Where the child is right now, derived from transport evidence alone. */
  get state(): SessionState {
    return this.transport.state;
  }

  /** The pid observed at spawn, or `null` before spawn. */
  get pid(): number | null {
    return this.transport.pid ?? null;
  }

  /** Transport events this session could not deliver to a subscriber. */
  get droppedEvents(): number {
    return this.#subscribers.dropped;
  }

  /** The latest-known, derived view (`docs/architecture.md` §6, consumer (c)). */
  snapshot(): SessionSnapshot {
    return {
      id: this.id,
      workspaceRoot: this.workspaceRoot,
      pid: this.pid,
      state: this.state,
      createdAt: this.createdAt,
      readyAt: this.#readyAt,
      stoppedAt: this.#stoppedAt,
      lifecycleToken: this.lifecycleToken,
      compat: this.compat,
      exit: this.transport.exitInfo,
      pendingRequests: this.transport.pendingRequests,
      pendingDialogs: this.dialogs.pendingCount,
      droppedEvents: this.droppedEvents,
    };
  }

  /**
   * Subscribes to this session's transport events.
   *
   * Delivery is bounded and never blocks the child's stdout reader: a subscriber
   * that falls behind loses events, which are counted in the snapshot. The
   * authoritative state is {@link snapshot} and {@link waitForTerminal}; neither
   * depends on this queue.
   */
  subscribe(handler: (event: SessionEvent) => void): () => void {
    return this.#subscribers.subscribe(handler);
  }

  /**
   * Resolves with the terminal snapshot, including when it already happened.
   *
   * This is the waiter primitive `docs/architecture.md` §4.2 requires: a crashed
   * or cleanly stopped session notifies everyone waiting instead of leaving them
   * to poll the child.
   */
  async waitForTerminal(): Promise<SessionSnapshot> {
    if (this.#terminal) return this.snapshot();
    return new Promise<SessionSnapshot>((resolve) => {
      this.#waiters.add(resolve);
    });
  }

  /**
   * Records the readiness the transport reported after a successful spawn.
   *
   * Called by the manager, once, when `transport.start()` resolves.
   */
  markReady(at: string): void {
    this.#readyAt ??= at;
  }

  /**
   * Runs the transport's shutdown cascade and settles the terminal latch.
   *
   * Idempotent, like the transport's own `shutdown()`: closing a session that is
   * already terminal returns without touching a pid (`docs/architecture.md` §8.3).
   */
  async close(): Promise<void> {
    // Settle the dialogs first: after this point no answer may be written, even
    // if the child is still draining (`docs/security.md:277`).
    this.dialogs.close('the session was closed');
    await this.transport.shutdown();
    this.#settleTerminal();
  }

  #observe(event: TransportEvent): void {
    // A UI request must not be evicted while an ordinary record still can be; the
    // transport already classifies it that way, and the session fan-out mirrors
    // the rule for its own subscribers (`docs/architecture.md:311`).
    this.#subscribers.emit(
      { sessionId: this.id, event },
      { critical: event.kind === 'record' && isUiRequestRecord(event.record) },
    );
    if (event.kind === 'state' && isTerminalState(event.state)) this.#settleTerminal();
  }

  #settleTerminal(): void {
    if (this.#terminal || !isTerminalState(this.transport.state)) return;
    this.#terminal = true;
    // The transport's exit record is the observed fact; the clock is only the
    // fallback for a child that was never spawned (shutdown before readiness).
    this.#stoppedAt = this.transport.exitInfo?.at ?? this.#now().toISOString();

    const snapshot = this.snapshot();
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const resolve of waiters) resolve(snapshot);
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
