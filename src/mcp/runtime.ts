/**
 * The per-session control plane the tools operate on (issue #8, S6, S7).
 *
 * The session layer owns the child and its lifecycle; it deliberately owns no
 * command semantics and no retained event history. A tool call needs all three
 * for one session at once, so this module binds them in one object:
 *
 * - one {@link SessionEventStream}, attached to the session's transport events,
 *   which is the only place `gentle_get_events` and `gentle_wait_for_event` read;
 * - one {@link PiRpcCommandClient}, which is the only writer of `prompt`, `steer`,
 *   and `abort`;
 * - one lazily created {@link DesktopRpcClient}, which advertises the session's
 *   Desktop RPC capabilities and is created only when a tool actually calls it.
 *
 * The registry keeps exactly one runtime per live session id. Closing a session
 * goes session first and runtime second, so the runtime's last retirement pass sees
 * the settled dialog table before the stream closes; shutting everything down does
 * the same thing in the same order.
 */
import { DEFAULT_DESKTOP_REQUEST_TIMEOUT_MS, DesktopRpcClient } from '../desktop/client.js';
import type { DesktopLogLevel } from '../desktop/client.js';
import type { DiagnosticFields } from '../diagnostics.js';
import { DesktopRpcError } from '../desktop/errors.js';
import type { DesktopParams } from '../desktop/envelope.js';
import { createSessionEventStream } from '../events/stream.js';
import { attachSessionEvents } from '../events/attach.js';
import { attachDesktopEvents } from '../events/desktop-sync.js';
import type { SessionEventStream } from '../events/stream.js';
import { PiRpcCommandClient } from '../rpc/client.js';
import type { CreateSessionInput, SessionShutdownSummary } from '../sessions/manager.js';
import { isTerminalState } from '../sessions/session.js';
import type { ManagedSession, SessionSnapshot } from '../sessions/session.js';

/**
 * The slice of the session manager the registry needs.
 *
 * Structural on purpose, exactly like the other seams in this repository: the
 * shipped `SessionManager` satisfies it without an adapter, and a test drives the
 * tool surface with a lookup of its own. Nothing here closes a session, so a
 * lookup cannot leak a lifecycle decision the manager owns.
 */
export interface SessionLookup {
  create(input: CreateSessionInput): Promise<ManagedSession>;
  require(id: string): ManagedSession;
  list(): readonly SessionSnapshot[];
  close(id: string): Promise<SessionSnapshot>;
  /** The manager's own summary: it resolves with failures instead of rejecting. */
  shutdown(): Promise<SessionShutdownSummary>;
}

/** One diagnostic sink, structurally compatible with every layer's own log type. */
export type RuntimeLog = (
  level: DesktopLogLevel,
  message: string,
  fields?: DiagnosticFields,
) => void;

/** Bounds the tools apply to one session's runtime. */
export interface RuntimeBounds {
  /** Events retained before the oldest are dropped. */
  readonly eventCapacity?: number;
  /** Ceiling for one `prompt`/`steer`/`abort` round trip. */
  readonly commandTimeoutMs?: number;
  /** Ceiling for one Desktop RPC round trip. */
  readonly desktopRequestTimeoutMs?: number;
  /** Injectable clock for the event stream, in milliseconds. */
  readonly now?: () => number;
  /**
   * How many finished runtimes keep their retained history.
   *
   * A closed runtime is kept so a read after the close still answers from the
   * events it retained, which means memory would otherwise grow with the lifetime
   * session count. The oldest finished runtime is dropped first, and a live one is
   * never dropped. Defaults to {@link DEFAULT_MAX_RETAINED_RUNTIMES}.
   */
  readonly maxRetainedRuntimes?: number;
}

/** How many finished runtimes keep their history unless the caller says otherwise. */
const DEFAULT_MAX_RETAINED_RUNTIMES = 32;

/** One live session and the control objects bound to it. */
export class SessionRuntime {
  readonly session: ManagedSession;
  /** Retained, sequence-numbered events of this session. */
  readonly stream: SessionEventStream;
  /** The Pi RPC command surface (`prompt`, `steer`, `abort`). */
  readonly commands: PiRpcCommandClient;

  readonly #bounds: RuntimeBounds;
  readonly #detach: () => void;
  readonly #log: RuntimeLog | undefined;
  #desktop: DesktopRpcClient | null = null;
  #detachDesktop: (() => void) | null = null;
  #closed = false;

  constructor(session: ManagedSession, bounds: RuntimeBounds, log?: RuntimeLog) {
    this.session = session;
    this.#bounds = bounds;
    this.#log = log;
    this.stream = createSessionEventStream({
      sessionId: session.id,
      ...(bounds.eventCapacity === undefined ? {} : { capacity: bounds.eventCapacity }),
      ...(bounds.now === undefined ? {} : { now: bounds.now }),
      ...(log === undefined ? {} : { log }),
    });
    this.commands = new PiRpcCommandClient({
      sessionId: session.id,
      transport: session.transport,
      ...(bounds.commandTimeoutMs === undefined ? {} : { timeoutMs: bounds.commandTimeoutMs }),
      // The command plane takes no log seam of its own, so `log` is deliberately
      // not passed here: spreading it would compile and be silently discarded.
    });
    this.#detach = attachSessionEvents(session, this.stream);

    // A runtime built for a session that already ended has no past to replay:
    // the bridge forwards future events only. Closing it here means a read is an
    // empty page it can explain and a wait resolves `closed` instead of burning
    // its whole budget waiting for an event that can never arrive.
    if (isTerminalState(session.state)) {
      this.close();
      return;
    }

    // A child can also end on its own — a crash, a kill, a self-termination — and
    // no registry call happens then. Waiting for the terminal transition keeps a
    // stream that can no longer produce anything from staying open, and makes the
    // finished runtime eligible for eviction.
    void session
      .waitForTerminal()
      .catch(() => undefined)
      .then(() => {
        // Give failure observers one event-loop turn to publish an uncertainty
        // boundary into the stream before a terminal close makes it unwritable.
        setImmediate(() => {
          try {
            this.close();
          } catch (error: unknown) {
            // A cleanup failure must not escape during a normal child exit.
            const cause = error instanceof Error ? error.message : 'an unknown failure';
            this.#log?.(
              'error',
              `could not close session ${this.id} after its child ended: ${cause}`,
            );
          }
        });
      });
  }

  /** The session id, so callers never re-read `session.id`. */
  get id(): string {
    return this.session.id;
  }

  /** True once the runtime released its stream and clients. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * The ceiling this runtime applies to one Desktop RPC round trip.
   *
   * Exposed so a caller that imposes its own shorter bound composes it with this
   * one instead of overriding it: `probeCapabilities({timeoutMs})` replaces the
   * client's configured ceiling rather than capping it.
   */
  get desktopRequestTimeoutMs(): number {
    return this.#bounds.desktopRequestTimeoutMs ?? DEFAULT_DESKTOP_REQUEST_TIMEOUT_MS;
  }

  /**
   * Re-syncs the stream's derived pending list with the dialog table.
   *
   * The table is the authority. A dialog can leave it without an answer passing
   * through this server — an expiry sweep, a session close, or a child that
   * settled it itself — and only the answer path publishes a retirement. Rather
   * than leaving the two views to disagree, the tools that report pending dialogs
   * call this first: anything the table no longer holds as pending is retired
   * here, so a caller never sees a dialog the session is not actually waiting on.
   */
  reconcileDialogs(): void {
    if (this.#closed) {
      return;
    }
    this.#retireSettledDialogs();
  }

  /**
   * Retires every dialog the table no longer holds as pending.
   *
   * Called while the stream is still open, from {@link reconcileDialogs} on a live
   * runtime and from {@link close} just before the stream closes.
   */
  #retireSettledDialogs(): void {
    // A terminal session settles every dialog it still knew about, whatever the
    // table has recorded so far: after a crash the table can lag behind the end.
    const sessionEnded = isTerminalState(this.session.state);
    for (const pending of this.stream.status().pendingDialogs) {
      const dialogId = pending.dialogId;
      // A pending entry without an id is a dialog the child never identified: it
      // cannot be looked up in the table, so it is left exactly as the stream has it.
      if (dialogId === null) {
        continue;
      }
      if (!sessionEnded) {
        const view = this.session.dialogs.get(dialogId);
        if (view !== null && view.state === 'pending') {
          continue;
        }
      }
      try {
        this.stream.retireDialog(dialogId);
      } catch (error) {
        const cause = error instanceof Error ? error.message : 'an unknown failure';
        this.#log?.(
          'warn',
          `could not retire dialog ${dialogId} in the stream of session ${this.id}: ${cause}`,
        );
      }
    }
  }

  /**
   * The Desktop RPC client of this session, created on first use.
   *
   * Creation is lazy because most sessions never answer a Desktop RPC call, and
   * the client subscribes to the transport for the duration of its life. Its
   * observations (widget records, sequence gaps, resync outcomes) are bridged
   * into this session's stream, so `desktop_event`, `desktop_sequence_gap`, and
   * `desktop_resync` are retained and filterable like any other event instead of
   * being dropped.
   */
  desktop(log?: RuntimeLog): DesktopRpcClient {
    if (this.#closed) {
      throw new DesktopRpcError({
        code: 'client_closed',
        message: `session ${this.id} is closed, so it has no Desktop RPC surface`,
      });
    }
    if (this.#desktop === null) {
      const sink = log ?? this.#log;
      const client = new DesktopRpcClient({
        transport: this.session.transport,
        ...(this.#bounds.desktopRequestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: this.#bounds.desktopRequestTimeoutMs }),
        ...(sink === undefined ? {} : { log: sink }),
      });
      this.#desktop = client;
      this.#detachDesktop = attachDesktopEvents(
        this.stream,
        client,
        sink === undefined ? {} : { log: sink },
      );
    }
    return this.#desktop;
  }

  /**
   * Calls one Desktop RPC method, discovering the contract first when needed.
   *
   * The client refuses any method before discovery succeeds, so a tool that
   * skipped this would fail on its first call with `capabilities_unavailable` and
   * only work after some other call happened to probe. Discovery is a per-session
   * fact (`docs/protocols.md` §5.5), so it is resolved here, once, before the
   * method is forwarded — and a session that does not advertise the method is
   * still refused locally with `unsupported_method`.
   */
  async callDesktop(
    method: string,
    params: DesktopParams = {},
    log?: RuntimeLog,
  ): Promise<unknown> {
    const client = this.desktop(log);
    // A failed probe is not retried here: the client already refuses every other
    // method with `capabilities_unavailable`, and paying the probe's full wait on
    // every forwarding call would make the tools unusable against a session that
    // simply has no Desktop surface.
    if (client.capabilities === null && client.capabilityState !== 'failed') {
      await client.probeCapabilities();
    }
    return client.call(method, params);
  }

  /**
   * Releases the stream and the Desktop RPC client.
   *
   * Idempotent: closing twice keeps the first outcome. The child is not touched —
   * only the session manager owns starting and destroying one.
   */
  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#detach();
    // A session can close with a dialog still pending: the table settles it, and
    // the stream would keep listing it for ever if nothing retired it. This is the
    // last moment the stream is still open, so it is the only chance to write.
    this.#retireSettledDialogs();
    // The desktop bridge publishes into the stream, so it detaches before the
    // stream closes; otherwise a late observation would be this close's problem.
    this.#detachDesktop?.();
    this.#detachDesktop = null;
    // `DesktopRpcClient.close()` is async: a rejection here would otherwise go
    // unobserved, so it is reported instead of escaping.
    const closing = this.#desktop?.close();
    void closing?.catch((error: unknown) => {
      const cause = error instanceof Error ? error.message : 'an unknown failure';
      this.#log?.('warn', `closing the Desktop RPC client of session ${this.id} failed: ${cause}`);
    });
    this.#desktop = null;
    this.stream.close('the session closed');
  }
}

/** The runtime registry's construction input. */
export interface SessionRuntimeRegistryOptions {
  readonly sessions: SessionLookup;
  readonly bounds?: RuntimeBounds;
  readonly log?: RuntimeLog;
}

/**
 * One runtime per live session, plus the open and close paths a tool needs.
 *
 * Every tool resolves its `sessionId` through {@link SessionRuntimeRegistry.runtime},
 * which asks the session manager first: an unknown or foreign id is refused with
 * the manager's own `session_not_found`, never by reaching into another session.
 */
export class SessionRuntimeRegistry {
  readonly #sessions: SessionLookup;
  readonly #bounds: RuntimeBounds;
  readonly #log: RuntimeLog | undefined;
  readonly #maxRetainedRuntimes: number;
  readonly #runtimes = new Map<string, SessionRuntime>();

  constructor(options: SessionRuntimeRegistryOptions) {
    this.#sessions = options.sessions;
    this.#bounds = options.bounds ?? {};
    this.#log = options.log;
    this.#maxRetainedRuntimes =
      options.bounds?.maxRetainedRuntimes ?? DEFAULT_MAX_RETAINED_RUNTIMES;
  }

  /** The session lookup this registry is bound to. */
  get sessions(): SessionLookup {
    return this.#sessions;
  }

  /**
   * Creates a session and registers its runtime.
   *
   * The runtime exists before the caller can observe the id, so the first event
   * a client reads is never one the stream missed while the tool was returning.
   */
  async open(input: CreateSessionInput): Promise<SessionRuntime> {
    const session = await this.#sessions.create(input);
    try {
      return this.#register(session);
    } catch (error) {
      // The child is already spawned at this point. A registration failure must not
      // leave it running with no id to address it by, so the session is closed on
      // the way out and the caller is left with only the error.
      await this.#sessions.close(session.id).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The runtime of one known session.
   *
   * A closed runtime is returned as it is: its stream keeps its retained events
   * and stays readable, which is what makes a read after `gentle_close_session`
   * answer from history instead of from an empty new stream. Only a session whose
   * runtime was never registered gets a fresh one.
   */
  runtime(sessionId: string): SessionRuntime {
    const session = this.#sessions.require(sessionId);
    const existing = this.#runtimes.get(session.id);
    if (existing !== undefined) {
      return existing;
    }
    return this.#register(session);
  }

  /**
   * Closes the session, then its runtime.
   *
   * The session goes first so its dialog table is settled before the runtime
   * retires the dialogs it still lists: the runtime has one last chance to write
   * into an open stream, and it must see the table's final answer to do it right.
   * A waiter is resolved when the stream closes a moment later.
   */
  async close(sessionId: string): Promise<SessionSnapshot> {
    const snapshot = await this.#sessions.close(sessionId);
    this.#runtimes.get(sessionId)?.close();
    // Finishing runtimes still consume the retention bound, so the bound is
    // enforced here too: waiting for the next registration would let a client that
    // only creates and closes sessions grow the map without limit.
    this.#evictFinished();
    return snapshot;
  }

  /** Shuts every session down, then releases every runtime. */
  async dispose(): Promise<void> {
    // Sessions first, for the same reason `close()` does it: the shutdown settles
    // each dialog table, and the runtime's retirement pass needs the final answer.
    const summary = await this.#sessions.shutdown();
    for (const runtime of this.#runtimes.values()) {
      runtime.close();
    }
    this.#runtimes.clear();
    // The manager collects a failed close into its summary instead of rejecting,
    // so a silent resolve here would report success for a child that may still be
    // running. Callers turn this into a non-zero exit.
    if (summary.failures.length > 0) {
      throw new Error(
        `${String(summary.failures.length)} session(s) could not be confirmed closed during shutdown`,
      );
    }
  }

  #register(session: ManagedSession): SessionRuntime {
    const runtime = new SessionRuntime(session, this.#bounds, this.#log);
    this.#runtimes.set(session.id, runtime);
    this.#evictFinished();
    return runtime;
  }

  /**
   * Drops the oldest finished runtimes once the retention bound is exceeded.
   *
   * A runtime is a candidate once its session reached a terminal state, whether
   * this registry closed it or the child ended on its own. A live runtime owns a
   * child and a stream its callers are still using, so it is never a candidate.
   * Eviction gives up that session's retained history, which is the documented
   * price of the bound; a later read of an evicted session still answers, with an
   * empty page from a runtime that closes immediately.
   */
  #evictFinished(): void {
    if (this.#runtimes.size <= this.#maxRetainedRuntimes) {
      return;
    }
    for (const [id, runtime] of this.#runtimes) {
      if (this.#runtimes.size <= this.#maxRetainedRuntimes) {
        return;
      }
      if (runtime.closed || isTerminalState(runtime.session.state)) {
        this.#runtimes.delete(id);
      }
    }
  }
}
