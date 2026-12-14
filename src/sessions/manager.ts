/**
 * Session registry and workspace lifecycle: the only component allowed to create
 * or destroy children (`docs/architecture.md:155`).
 *
 * What it guarantees, in the order a creation passes through them:
 *
 * 1. the requested workspace is validated against the canonical allow-list before
 *    anything is spawned (`docs/security.md` §5.1, S17);
 * 2. the session limit and the duplicate-workspace policy are checked in the same
 *    synchronous turn that reserves the workspace, so two concurrent creations can
 *    never both pass (S10);
 * 3. `gentle-shell --version --json` gates the spawn, and an incompatible or
 *    unknown verdict starts nothing (`docs/architecture.md:558`);
 * 4. exactly one child is spawned per session (`docs/architecture.md:144`);
 * 5. a terminal child is reconciled into a terminal record whose waiters are
 *    notified, and shutdown is idempotent (`docs/architecture.md` §8.3).
 */
import { randomUUID } from 'node:crypto';

import type { CompatibilityResult } from '../compat.js';
import { ProcessTransport, type TransportLog, type TransportOptions } from '../transport/index.js';
import { SessionError, describeValue } from './errors.js';
import { ManagedSession, isTerminalState, type SessionSnapshot } from './session.js';
import { probeShellVersion, type VersionProbe, type VersionProbeResult } from './version-probe.js';
import { resolveAllowedWorkspace, resolveWorkspaceRoots } from './workspace.js';

/**
 * How many sessions may be live at once.
 *
 * Each child is a complete Pi runtime holding the operator's provider
 * credentials, so the default is small and explicit rather than "unlimited"
 * (`docs/security.md` §7).
 */
export const DEFAULT_MAX_SESSIONS = 8;

/** Construction input for {@link SessionManager.open}. */
export interface SessionManagerOptions {
  /** `GENTLE_SHELL_BIN`: the binary every session child is spawned from. */
  readonly executable: string;
  /** `GENTLE_MCP_WORKSPACE_ROOTS`: the canonical allow-list, already absolute. */
  readonly workspaceRoots: readonly string[];
  /** Live sessions allowed at once, `DEFAULT_MAX_SESSIONS` when omitted. */
  readonly maxSessions?: number;
  /** Opt in to several sessions on one workspace; refused by default (S3). */
  readonly allowSharedWorkspace?: boolean;
  /**
   * Transport bounds for every session child.
   *
   * `executable`, `workspaceRoot`, and `env` are excluded on purpose: the first
   * two are per session, and the environment allow-list is #11's deliverable
   * (`docs/security.md` §5.4), so this layer never assembles one.
   */
  readonly transport?: Partial<Omit<TransportOptions, 'executable' | 'workspaceRoot' | 'env'>>;
  /** The compat gate; the real `gentle-shell --version --json` probe by default. */
  readonly probe?: VersionProbe;
  /** How many session events may wait for a subscriber before the oldest drops. */
  readonly maxBufferedSessionEvents?: number;
  /** The clock behind every timestamp; injectable so a test can be exact. */
  readonly now?: () => Date;
  /** Diagnostics sink; nothing is ever written to stdout. */
  readonly log?: TransportLog;
}

/** Input of {@link SessionManager.create}. */
export interface CreateSessionInput {
  /** The requested workspace; validated and canonicalized before any spawn. */
  readonly workspaceRoot: string;
}

/** One session that could not be closed cleanly during shutdown. */
export interface SessionShutdownFailure {
  readonly id: string;
  readonly message: string;
}

/** What {@link SessionManager.shutdown} observed. */
export interface SessionShutdownSummary {
  readonly sessions: readonly SessionSnapshot[];
  readonly failures: readonly SessionShutdownFailure[];
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function optionalPositiveInteger(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  return positiveInteger(value, name);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class SessionManager {
  readonly #executable: string;
  readonly #roots: readonly string[];
  readonly #maxSessions: number;
  readonly #allowSharedWorkspace: boolean;
  readonly #probe: VersionProbe;
  readonly #transportOptions: Partial<
    Omit<TransportOptions, 'executable' | 'workspaceRoot' | 'env'>
  >;
  readonly #maxBufferedEvents: number | undefined;
  readonly #now: () => Date;
  readonly #log: TransportLog | undefined;

  readonly #sessions = new Map<string, ManagedSession>();
  /** Canonical workspaces with a creation in flight, counted per workspace. */
  readonly #reservations = new Map<string, number>();
  #reservedSlots = 0;
  #generation = 0;
  #closing = false;
  #shutdown: Promise<SessionShutdownSummary> | undefined;

  private constructor(options: SessionManagerOptions, roots: readonly string[]) {
    this.#executable = requiredString(options.executable, 'executable');
    this.#roots = roots;
    this.#maxSessions = positiveInteger(options.maxSessions ?? DEFAULT_MAX_SESSIONS, 'maxSessions');
    this.#allowSharedWorkspace = options.allowSharedWorkspace === true;
    this.#probe = options.probe ?? probeShellVersion;
    this.#transportOptions = options.transport ?? {};
    this.#maxBufferedEvents = optionalPositiveInteger(
      options.maxBufferedSessionEvents,
      'maxBufferedSessionEvents',
    );
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log;
  }

  /**
   * Opens the registry and canonicalizes the allow-list.
   *
   * The allow-list is validated here and not later (`docs/security.md:167`), and
   * an empty one is refused rather than defaulted (`docs/security.md:168`). This
   * is the composition boundary #8 calls; nothing spawns before it resolves.
   */
  static async open(options: SessionManagerOptions): Promise<SessionManager> {
    const roots = await resolveWorkspaceRoots(options.workspaceRoots ?? []);
    return new SessionManager(options, roots);
  }

  /** How many sessions may be live at once. */
  get maxSessions(): number {
    return this.#maxSessions;
  }

  /** True once shutdown began; no session can be created afterwards. */
  get closing(): boolean {
    return this.#closing;
  }

  /**
   * Creates one session: validates, gates, spawns, and registers.
   *
   * Every rejection is a typed {@link SessionError} and leaves no record behind —
   * a failed creation is not a session (`S20`). The workspace reservation is
   * released on every path, so one failure never locks a workspace out.
   */
  async create(input: CreateSessionInput): Promise<ManagedSession> {
    this.#assertOpen();

    const workspaceRoot = await resolveAllowedWorkspace(input?.workspaceRoot, this.#roots);
    this.#reserve(workspaceRoot);

    try {
      const compat = await this.#gate();
      const session = await this.#spawn(workspaceRoot, compat);
      this.#sessions.set(session.id, session);
      this.#log?.('debug', `session ${session.id} is ready on ${workspaceRoot}`);
      return session;
    } finally {
      this.#release(workspaceRoot);
    }
  }

  /** The session with this id, live or terminal, or `undefined`. */
  get(id: string): ManagedSession | undefined {
    return this.#sessions.get(id);
  }

  /** The session with this id, or a typed `session_not_found`. */
  require(id: string): ManagedSession {
    const session = this.#sessions.get(id);
    if (session === undefined) {
      throw new SessionError({
        code: 'session_not_found',
        message: `unknown session: ${describeValue(id)}`,
      });
    }
    return session;
  }

  /** Every known session, in creation order, terminal records included. */
  list(): readonly SessionSnapshot[] {
    return [...this.#sessions.values()].map((session) => session.snapshot());
  }

  /**
   * Closes one session and returns its terminal snapshot.
   *
   * Only that session's child is shut down (`S15`), and closing a session that is
   * already terminal is a no-op that reports the recorded cause.
   */
  async close(id: string): Promise<SessionSnapshot> {
    const session = this.require(id);
    if (!isTerminalState(session.state)) await session.close();
    return session.snapshot();
  }

  /**
   * Stops accepting creations and closes every session, once.
   *
   * Idempotent: concurrent and repeated calls await the same cascade, and one
   * session that fails to close does not prevent the others from closing — it is
   * reported in `failures`.
   */
  async shutdown(): Promise<SessionShutdownSummary> {
    this.#closing = true;
    this.#shutdown ??= this.#closeAll();
    return this.#shutdown;
  }

  async #closeAll(): Promise<SessionShutdownSummary> {
    const sessions = [...this.#sessions.values()];
    const results = await Promise.allSettled(
      sessions.map(async (session) => {
        await session.close();
      }),
    );
    const failures: SessionShutdownFailure[] = [];
    sessions.forEach((session, index) => {
      const result = results[index];
      if (result?.status === 'rejected') {
        failures.push({ id: session.id, message: describeError(result.reason) });
      }
    });

    const summary: SessionShutdownSummary = { sessions: this.list(), failures };
    this.#log?.(
      failures.length === 0 ? 'info' : 'error',
      `closed ${sessions.length - failures.length} of ${sessions.length} session(s)`,
    );
    return summary;
  }

  /**
   * Takes the workspace slot and the session slot before anything is spawned.
   *
   * Synchronous on purpose: the checks and the reservation must be one turn, or
   * two concurrent creations could both observe a free workspace (`S10`).
   */
  #reserve(workspaceRoot: string): void {
    this.#assertOpen();

    const inFlight = this.#reservations.get(workspaceRoot) ?? 0;
    if (!this.#allowSharedWorkspace) {
      if (inFlight > 0) {
        throw new SessionError({
          code: 'workspace_in_use',
          message: `a session is already starting for this workspace: ${describeValue(workspaceRoot)}`,
        });
      }
      const liveWorkspaces = new Set(this.#liveSessions().map((session) => session.workspaceRoot));
      if (liveWorkspaces.has(workspaceRoot)) {
        throw new SessionError({
          code: 'workspace_in_use',
          message: `a session already controls this workspace: ${describeValue(workspaceRoot)}`,
        });
      }
    }
    if (this.#liveSessions().length + this.#reservedSlots >= this.#maxSessions) {
      throw new SessionError({
        code: 'session_limit_reached',
        message: `the session limit of ${this.#maxSessions} is reached`,
      });
    }

    this.#reservations.set(workspaceRoot, inFlight + 1);
    this.#reservedSlots += 1;
  }

  /**
   * Gives the workspace slot back, on every creation path.
   *
   * Without this the workspace would look busy forever after one failed attempt,
   * which is the only way a rejected creation could lock real work out.
   */
  #release(workspaceRoot: string): void {
    const inFlight = this.#reservations.get(workspaceRoot) ?? 0;
    if (inFlight <= 1) this.#reservations.delete(workspaceRoot);
    else this.#reservations.set(workspaceRoot, inFlight - 1);
    if (this.#reservedSlots > 0) this.#reservedSlots -= 1;
  }

  /** Runs the compat gate; an incompatible or unproven shell starts nothing. */
  async #gate(): Promise<CompatibilityResult> {
    let result: VersionProbeResult;
    try {
      result = await this.#probe({ executable: this.#executable });
    } catch (cause) {
      throw new SessionError({
        code: 'shell_probe_failed',
        message: `the shell version probe failed: ${describeError(cause)}`,
        cause,
      });
    }

    if (result.kind === 'failed') {
      throw new SessionError({
        code: 'shell_probe_failed',
        message: `the shell version probe failed (${result.code}): ${result.reason}`,
      });
    }
    if (result.verdict.kind !== 'compatible') {
      throw new SessionError({
        code: 'shell_incompatible',
        message: `the shell is not usable (${result.verdict.code}): ${result.verdict.reason}`,
      });
    }
    return result.verdict;
  }

  /** Spawns the one child this session will ever own. */
  async #spawn(workspaceRoot: string, compat: CompatibilityResult): Promise<ManagedSession> {
    const createdAt = this.#timestamp();
    this.#generation += 1;

    const transport = new ProcessTransport({
      ...this.#transportOptions,
      executable: this.#executable,
      workspaceRoot,
    });
    const session = new ManagedSession({
      id: `sess-${randomUUID()}`,
      workspaceRoot,
      transport,
      lifecycleToken: { generation: this.#generation, startedAt: createdAt },
      compat,
      createdAt,
      maxBufferedEvents: this.#maxBufferedEvents,
      log: this.#log,
      now: this.#now,
    });

    try {
      await transport.start();
    } catch (cause) {
      // A child that failed to become ready must not outlive the attempt; the
      // spawn failure is what the caller needs to see, so a cleanup failure is
      // not allowed to replace it.
      try {
        await transport.shutdown();
      } catch {
        // Nothing else can be done with a handle that already failed to start.
      }
      throw new SessionError({
        code: 'spawn_failed',
        message: `the session child could not start: ${describeError(cause)}`,
        cause,
      });
    }

    session.markReady(this.#timestamp());
    return session;
  }

  #assertOpen(): void {
    if (this.#closing) {
      throw new SessionError({
        code: 'shutting_down',
        message: 'the session manager is shutting down',
      });
    }
  }

  #liveSessions(): readonly ManagedSession[] {
    return [...this.#sessions.values()].filter((session) => !isTerminalState(session.state));
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}
