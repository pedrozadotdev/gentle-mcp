/**
 * The managed Gentle Shell RPC child process: spawn, wire, correlate, terminate.
 *
 * ## What this module owns
 *
 * One child per instance, its three pipes, and the transport-visible lifecycle
 * (`docs/architecture.md:144`: "The child command line is fixed at
 * `gentle-shell --mode rpc`", run in the session's workspace root at `:149`).
 * It knows nothing about RPC semantics: it never reads a command name and never
 * derives task state, so a `prompt` response is only ever the answer to a
 * request (`docs/protocols.md:164`, `docs/architecture.md:318`).
 *
 * ## Why the protocol plane cannot be the server's own stdio
 *
 * `docs/architecture.md:240`: "The transport MUST NOT inherit stdio: the child
 * is spawned with piped stdin/stdout/stderr, never with `stdio: "inherit"`, and
 * its stdout MUST NOT be wired to the server's stdout." The child's stdout is
 * therefore read by exactly one {@link JsonlReader} (S14), and this module never
 * writes to `process.stdout`/`process.stderr`: every diagnostic goes through
 * {@link TransportOptions.log}, which defaults to a no-op.
 *
 * ## Failure is a state, not an exception
 *
 * A desync, an unexpected exit, a spawn error, or a shutdown that needed a
 * signal ends in `failed` (`docs/architecture.md:153`, `:189`). Terminal states
 * are never left again, no pending request is ever resolved as success because
 * the process died, and a whole record is never guessed from a partial frame
 * (`docs/protocols.md:451`, `:452`).
 */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { buildChildEnvironment, INTERACTIVE_HOST_ENV } from '../config.js';
import { createRedactor } from '../diagnostics.js';
import type { DiagnosticFields, Redactor } from '../diagnostics.js';
import { TransportError } from './errors.js';
import { JsonlReader, encodeRecord } from './jsonl.js';
import { planTermination, sendTerminationSignal } from './process-tree.js';
import { RequestCorrelator } from './request-correlator.js';
import { StderrTail } from './stderr-tail.js';
import { Subscribers } from './subscribers.js';
import { WriteQueue } from './write-queue.js';
import type { ChildProcess } from 'node:child_process';
import type { JsonlReaderEvent } from './jsonl.js';
import type {
  PendingRequestHandle,
  PendingRequestOptions,
  RequestCorrelatorOptions,
} from './request-correlator.js';
import type { StderrTailSnapshot } from './stderr-tail.js';

/**
 * Capability flag forced onto every managed child (`docs/security.md:102`).
 *
 * The policy lives in `src/config.ts`, which forces the exact value `"1"` and
 * never accepts a host- or client-supplied value for it.
 */
export { INTERACTIVE_HOST_ENV };

/** The fixed RPC prefix, before any caller-supplied argument (`docs/architecture.md:145`). */
export const RPC_MODE_ARGS = ['--mode', 'rpc'] as const;

/** How long the child has to report readiness before it is killed. */
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

/** How long a closing child has to exit after stdin closes (`docs/architecture.md:396`). */
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

/** How long each signal escalation waits for the child to die (`docs/architecture.md:396`). */
export const DEFAULT_KILL_GRACE_MS = 5_000;

/** Maximum pending stderr text before a newline is seen, in characters. */
const MAX_PENDING_STDERR_CHARS = 16_384;

/** Carry kept when flushing an oversized unterminated stderr chunk. */
const STDERR_REDACTION_CARRY_CHARS = 1_024;

/**
 * Where the child is in its transport lifecycle (`docs/architecture.md:153`).
 *
 * The vocabulary is the §4.2 one, read as "managed session process": every
 * trigger below is a transport-observable fact, never an RPC meaning.
 * `starting` is also the state of a transport that has not spawned yet, because
 * no readiness evidence exists either way.
 */
export type ProcessState =
  'starting' | 'ready' | 'busy' | 'idle' | 'draining' | 'stopped' | 'failed';

/** How the child died, retained after it is gone (`docs/architecture.md:189`). */
export interface ExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** ISO timestamp of the observation, so a report can order exits without a clock. */
  readonly at: string;
}

/** Severity of a transport diagnostic (`docs/security.md:235`). */
export type TransportLogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Where transport diagnostics go.
 *
 * Required instead of `console`/`process.stderr` because
 * `docs/architecture.md:240` keeps every non-protocol byte off the protocol
 * planes and because a test asserts the module is silent by default.
 */
export type TransportLog = (
  level: TransportLogLevel,
  message: string,
  fields?: DiagnosticFields,
) => void;

/** One observable transport fact, fanned out to subscribers in frame order. */
export type TransportEvent =
  | { readonly kind: 'record'; readonly record: Record<string, unknown> }
  | { readonly kind: 'stderr'; readonly text: string }
  | { readonly kind: 'state'; readonly state: ProcessState; readonly previous: ProcessState }
  | {
      readonly kind: 'desync';
      readonly cause: 'protocol_desync' | 'record_too_large';
      readonly detail: string;
      readonly raw: string | null;
    }
  | { readonly kind: 'truncated'; readonly bytes: number }
  | {
      readonly kind: 'exit';
      readonly exit: ExitInfo;
      readonly stderr: StderrTailSnapshot;
      readonly state: ProcessState;
    };

/** The spawn arguments the transport fixes, exposed so a seam stays structural. */
export interface SpawnOptionsShape {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdio: readonly ['pipe', 'pipe', 'pipe'];
  readonly detached: boolean;
  readonly shell: false;
}

/** Spawns the child; the default is `node:child_process`, tests pass a fake. */
export type SpawnFunction = (
  executable: string,
  args: readonly string[],
  options: SpawnOptionsShape,
) => ChildProcess;

/** Everything the transport needs to own one child (S2). */
export interface TransportOptions {
  readonly executable: string;
  /** The child's cwd: the canonical workspace root of its session (`docs/architecture.md:149`). */
  readonly workspaceRoot: string;
  /** Appended after {@link RPC_MODE_ARGS}, so the RPC mode can never be displaced. */
  readonly args?: readonly string[];
  /**
   * Host environment snapshot filtered through the child allow/deny policy;
   * defaults to `process.env` captured at construction. Arbitrary overrides are
   * refused, so no caller can inject a denied variable or secret.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /**
   * Removed arbitrary environment override from earlier transport options.
   * Supplying it is rejected explicitly instead of being silently ignored.
   */
  readonly env?: never;
  readonly startupTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly killGraceMs?: number;
  /** Forwarded to {@link WriteQueue} when defined. */
  readonly writeTimeoutMs?: number;
  /** Forwarded to {@link RequestCorrelator} when defined. */
  readonly requestTimeoutMs?: number;
  /** Forwarded to {@link RequestCorrelator} when defined (`docs/security.md:266`). */
  readonly maxPendingRequests?: number;
  /** Forwarded to {@link JsonlReader} when defined (`docs/security.md:264`). */
  readonly maxRecordBytes?: number;
  /** Forwarded to {@link StderrTail} when defined (`docs/security.md:246`). */
  readonly stderrTailBytes?: number;
  /**
   * How many transport events may wait for a subscriber before the oldest
   * non-critical one is dropped (and reported). Session history and retention are
   * the events layer's job (#7); this is only the handoff buffer.
   */
  readonly maxBufferedEvents?: number;
  /**
   * Signal the child's process group instead of the direct handle.
   *
   * Defaults to POSIX only: a negative pid does not exist on Windows.
   */
  readonly processGroup?: boolean;
  readonly log?: TransportLog;
  /** Test seam; defaults to `node:child_process` `spawn`. */
  readonly spawn?: SpawnFunction;
}

/** What a finished {@link ProcessTransport.shutdown} observed. */
export interface ShutdownResult {
  /** `null` only when no exit was observed; never fabricated. */
  readonly exit: ExitInfo | null;
  /** Every signal this transport sent, in order (`docs/architecture.md:396`). */
  readonly signals: readonly NodeJS.Signals[];
  readonly state: ProcessState;
}

/** A logger that does nothing: the module is silent unless a caller opts in. */
const SILENT_LOG: TransportLog = () => {
  // Intentionally empty: without a sink there is nothing to write to, and
  // `docs/architecture.md:240` forbids falling back to the server's stderr.
};

/** The production spawn: pipes fixed here so `"inherit"` cannot be configured in. */
const defaultSpawn: SpawnFunction = (executable, args, options) =>
  spawn(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: [...options.stdio],
    detached: options.detached,
    shell: false,
  });

/** Rejects a number that cannot bound anything, quoting it like the sibling modules. */
/**
 * Lifecycle facts, desyncs and dialog requests are never evicted while an
 * ordinary record can be; losing one of them silently would hide a question the
 * controller still has to answer.
 */
function isCriticalEvent(event: TransportEvent): boolean {
  switch (event.kind) {
    case 'state':
    case 'desync':
    case 'exit':
      return true;
    case 'record':
      return event.record['type'] === 'extension_ui_request';
    case 'stderr':
    case 'truncated':
      return false;
  }
}

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer, received ${JSON.stringify(value)}`);
  }
  return value;
}

/** True for the first UTF-16 code unit of a surrogate pair. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** True for the second UTF-16 code unit of a surrogate pair. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Validates an optional bound and keeps `undefined` meaning "use the collaborator default". */
function optionalPositiveInteger(value: number | undefined, name: string): number | undefined {
  return value === undefined ? undefined : requirePositiveInteger(value, name);
}

/** `stopped` and `failed` are terminal (`docs/architecture.md:189`). */
function isTerminal(state: ProcessState): boolean {
  return state === 'stopped' || state === 'failed';
}

/** Renders an observed exit for a message without implying more than was seen. */
function describeExit(exit: ExitInfo): string {
  const code = exit.code === null ? 'no exit code' : `code ${exit.code}`;
  const signal = exit.signal === null ? 'no signal' : `signal ${exit.signal}`;
  return `${code}, ${signal}`;
}

/** Turns an unknown thrown value into a message, for diagnostics only. */
function describeCause(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns one `gentle-shell --mode rpc` child from spawn to recorded exit.
 *
 * The single-use lifetime mirrors `docs/architecture.md:144`: one long-lived
 * child per managed session, spawned once and reused for every command. A
 * transport is therefore never restarted after a terminal state; a new child
 * means a new transport (`docs/architecture.md:189`).
 */
export class ProcessTransport {
  readonly #executable: string;
  readonly #workspaceRoot: string;
  readonly #args: readonly string[];
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #startupTimeoutMs: number;
  readonly #shutdownGraceMs: number;
  readonly #killGraceMs: number;
  readonly #writeTimeoutMs: number | undefined;
  readonly #processGroup: boolean;
  readonly #log: TransportLog;
  readonly #redactor: Redactor;
  readonly #spawnImpl: SpawnFunction;
  readonly #treeAttributable: boolean;
  readonly #correlator: RequestCorrelator;
  readonly #reader: JsonlReader;
  readonly #stderr: StderrTail;
  readonly #stderrDecoder = new StringDecoder('utf8');
  readonly #subscribers: Subscribers<TransportEvent>;
  #stderrPending = '';
  #stderrEnded = false;
  /** Signals sent over the transport's whole lifetime, in order. */
  readonly #signals: NodeJS.Signals[] = [];
  /** Callbacks waiting for an exit observation, used by shutdown only. */
  readonly #exitWatchers = new Set<() => void>();

  #state: ProcessState = 'starting';
  #child: ChildProcess | null = null;
  #queue: WriteQueue | null = null;
  #startPromise: Promise<void> | null = null;
  #settleStart: ((error: TransportError | null) => void) | null = null;
  #shutdownPromise: Promise<ShutdownResult> | null = null;
  /** Set synchronously when shutdown is asked for, before its body runs. */
  #shutdownRequested = false;
  /** Reported once, so an overflow cascade cannot log itself in circles. */
  #overflowed = false;
  #startupTimer: NodeJS.Timeout | null = null;
  #exitInfo: ExitInfo | null = null;

  constructor(options: TransportOptions) {
    if ('env' in options) {
      throw new TypeError(
        'env is not supported as an arbitrary child environment override; pass a sanitized host snapshot as environment',
      );
    }

    this.#executable = options.executable;
    this.#workspaceRoot = options.workspaceRoot;
    this.#args = options.args ?? [];
    this.#environment = { ...(options.environment ?? process.env) };

    // Validated eagerly: a bound that cannot bound anything is a caller bug, and
    // finding it at spawn time would hide it behind a process that already ran.
    this.#startupTimeoutMs = requirePositiveInteger(
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      'startupTimeoutMs',
    );
    this.#shutdownGraceMs = requirePositiveInteger(
      options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
      'shutdownGraceMs',
    );
    this.#killGraceMs = requirePositiveInteger(
      options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      'killGraceMs',
    );
    this.#writeTimeoutMs = optionalPositiveInteger(options.writeTimeoutMs, 'writeTimeoutMs');

    // A custom spawn is a test seam, and this transport cannot prove which
    // process a seam-supplied handle names: signaling "its group" could reach an
    // unrelated group, including this server's own. The unsafe combination is
    // refused rather than guessed at, and a seam defaults to the direct child.
    if (options.spawn !== undefined && options.processGroup === true) {
      throw new TypeError(
        'processGroup cannot be combined with a custom spawn: the transport cannot prove which process group such a child leads',
      );
    }
    this.#processGroup =
      options.processGroup ?? (options.spawn === undefined && process.platform !== 'win32');
    this.#log = options.log ?? SILENT_LOG;
    this.#redactor = createRedactor(this.#environment);
    this.#spawnImpl = options.spawn ?? defaultSpawn;
    this.#treeAttributable = options.spawn === undefined;

    const requestTimeoutMs = optionalPositiveInteger(options.requestTimeoutMs, 'requestTimeoutMs');
    const maxPendingRequests = optionalPositiveInteger(
      options.maxPendingRequests,
      'maxPendingRequests',
    );
    const maxRecordBytes = optionalPositiveInteger(options.maxRecordBytes, 'maxRecordBytes');
    const stderrTailBytes = optionalPositiveInteger(options.stderrTailBytes, 'stderrTailBytes');
    const maxBufferedEvents = optionalPositiveInteger(
      options.maxBufferedEvents,
      'maxBufferedEvents',
    );

    // Conditional spreads keep an absent option absent, so the collaborator's own
    // documented default applies instead of a second copy of it living here.
    const correlatorOptions: RequestCorrelatorOptions = {
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
      ...(maxPendingRequests === undefined ? {} : { maxPendingRequests }),
    };
    this.#correlator = new RequestCorrelator(correlatorOptions);
    this.#reader = new JsonlReader(maxRecordBytes === undefined ? {} : { maxRecordBytes });
    this.#stderr = new StderrTail(
      stderrTailBytes === undefined ? {} : { maxBytes: stderrTailBytes },
    );

    // Built last, because its reporters log through `#log`.
    this.#subscribers = new Subscribers<TransportEvent>({
      ...(maxBufferedEvents === undefined ? {} : { maxBufferedEvents }),
      onError: (error) => {
        this.#log('error', `a transport subscriber failed: ${describeCause(error)}`);
      },
      onDropped: (dropped) => {
        if (dropped.critical) {
          this.#failOnCriticalOverflow(dropped.count);
          return;
        }

        // Ordinary records stay bounded and reported, never silent.
        this.#log(
          'warn',
          `dropped ${dropped.count} buffered transport event(s): no subscriber kept up with the child`,
        );
      },
    });
  }

  /** Where the child is right now (`docs/architecture.md:153`). */
  get state(): ProcessState {
    return this.#state;
  }

  /** The pid observed at spawn; a liveness hint, never session identity. */
  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** How the child died, or `null` while no exit was observed. */
  get exitInfo(): ExitInfo | null {
    return this.#exitInfo;
  }

  /** How many commands are waiting for a response right now. */
  get pendingRequests(): number {
    return this.#correlator.size;
  }

  /** The retained stderr diagnostics, bounded (`docs/security.md:246`). */
  stderrTail(): StderrTailSnapshot {
    return this.#stderr.snapshot();
  }

  /**
   * Spawns the child and resolves once it can accept commands.
   *
   * Idempotent: the first call owns the child, and every later call returns the
   * same promise instead of spawning a second one (`docs/architecture.md:144`).
   */
  start(): Promise<void> {
    this.#startPromise ??= this.#beginStart();
    return this.#startPromise;
  }

  /**
   * Sends one command and resolves with the `response` that echoes its `id`.
   *
   * Local refusals happen before anything is written, so a refused command is
   * provably `not-sent` (`docs/security.md:266`). A write that fails after
   * registration fails the request instead of leaving it to time out.
   */
  request(
    frame: Record<string, unknown>,
    options: PendingRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const id = frame['id'];
    if (typeof id !== 'string' || id === '') {
      return Promise.reject(
        new TransportError({
          code: 'invalid_record',
          message: 'a request frame needs a non-empty string id to be correlated',
        }),
      );
    }

    const refusal = this.#refusal();
    if (refusal !== null) {
      return Promise.reject(refusal);
    }

    const queue = this.#queue;
    if (queue === null) {
      return Promise.reject(
        new TransportError({
          code: 'not_ready',
          message: 'the child was spawned without a writable stdin',
        }),
      );
    }

    let handle: PendingRequestHandle;
    try {
      handle = this.#correlator.register(id, options);
    } catch (error) {
      // A refusal must not race the write: nothing is written for it.
      return Promise.reject(error);
    }

    const settled = handle.promise;
    // The observer settles state; it never replaces the caller's promise, so a
    // rejection the caller ignores cannot become an unhandled one here.
    void settled.then(
      () => {
        this.#onRequestSettled();
      },
      () => {
        this.#onRequestSettled();
      },
    );

    let line: string;
    try {
      line = encodeRecord(frame);
    } catch (error) {
      handle.fail(
        error instanceof TransportError
          ? error
          : new TransportError({
              code: 'invalid_record',
              message: 'the request frame cannot be encoded',
              cause: error,
            }),
      );
      return settled;
    }

    void queue.write(line).then(
      () => {
        // `docs/architecture.md:153`: busy means a command line was written and
        // its response is still outstanding. An unencodable frame or a refused
        // write never claims the state, and a response that already arrived makes
        // it a no-op rather than a stuck busy.
        if (this.#correlator.size > 0 && (this.#state === 'ready' || this.#state === 'idle')) {
          this.#transition('busy');
        }
      },
      (error: unknown) => {
        handle.fail(
          error instanceof TransportError
            ? error
            : new TransportError({
                code: 'stdin_closed',
                message: 'writing the request frame to the child failed',
                cause: error,
              }),
        );
      },
    );

    return settled;
  }

  /**
   * Writes one command without correlating a response (S8).
   *
   * Relay-style commands answer through a later event or widget, so waiting for
   * a `response` would invent a completion the protocol never promises.
   */
  async send(frame: Record<string, unknown>): Promise<void> {
    const refusal = this.#refusal();
    if (refusal !== null) {
      throw refusal;
    }

    const queue = this.#queue;
    if (queue === null) {
      throw new TransportError({
        code: 'not_ready',
        message: 'the child was spawned without a writable stdin',
      });
    }

    await queue.write(encodeRecord(frame));
  }

  /** Subscribes to transport events; the returned function unsubscribes. */
  subscribe(handler: (event: TransportEvent) => void): () => void {
    return this.#subscribers.subscribe(handler);
  }

  /**
   * Closes stdin, then escalates to `SIGTERM` and `SIGKILL`
   * (`docs/architecture.md:396`).
   *
   * Idempotent: the first call owns the termination and later calls return its
   * result. No exit is ever fabricated — a child that outlives `SIGKILL` is
   * reported as `exit: null` with the state it was left in.
   */
  shutdown(): Promise<ShutdownResult> {
    if (this.#shutdownPromise === null) {
      // The latch is set before the deferred body runs, so a re-entrant call —
      // a subscriber reacting to the `draining` state event, for instance — joins
      // this cascade instead of launching a second one and sending every signal
      // twice.
      this.#shutdownRequested = true;
      this.#shutdownPromise = Promise.resolve().then(() => this.#shutdown());
    }
    return this.#shutdownPromise;
  }

  #beginStart(): Promise<void> {
    if (isTerminal(this.#state)) {
      return Promise.reject(
        new TransportError({
          code: 'not_ready',
          message: `the transport is ${this.#state} and cannot start again; a new child needs a new transport`,
        }),
      );
    }

    // The deferred is installed before `spawn` runs, so a spawn that throws
    // synchronously still rejects this call instead of leaving it pending.
    const started = new Promise<void>((resolve, reject) => {
      this.#settleStart = (error: TransportError | null): void => {
        this.#settleStart = null;
        if (error === null) {
          resolve();
          return;
        }
        reject(error);
      };
    });

    this.#spawnChild();
    return started;
  }

  #spawnChild(): void {
    this.#startupTimer = setTimeout(() => {
      this.#onStartupTimeout();
    }, this.#startupTimeoutMs);

    let child: ChildProcess;
    try {
      child = this.#spawnImpl(this.#executable, [...RPC_MODE_ARGS, ...this.#args], {
        cwd: this.#workspaceRoot,
        env: this.#childEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: this.#processGroup,
        shell: false,
      });
    } catch (error) {
      this.#failStart(
        new TransportError({
          code: 'spawn_failed',
          message: `could not spawn ${JSON.stringify(this.#executable)}`,
          cause: error,
        }),
      );
      return;
    }

    this.#child = child;

    // Every path here reads and writes the child's three pipes. A handle without
    // them is unreachable and would otherwise look like a ready session that
    // silently does nothing.
    if (!child.stdin || !child.stdout || !child.stderr) {
      this.#sendSignal('SIGKILL');
      this.#failStart(
        new TransportError({
          code: 'spawn_failed',
          message:
            'the child was spawned without the piped stdin, stdout and stderr the transport requires',
        }),
      );
      return;
    }

    this.#wire(child);
  }

  /** `docs/security.md` §5.4: allow-listed host variables plus the forced flag. */
  #childEnvironment(): NodeJS.ProcessEnv {
    return buildChildEnvironment(this.#environment, { interactiveHost: true });
  }

  #wire(child: ChildProcess): void {
    child.once('spawn', () => {
      this.#onSpawn();
    });
    child.once('error', (error: Error) => {
      this.#onChildError(error);
    });
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      this.#handleExit(code, signal);
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      this.#onStdout(chunk);
    });

    // The stream, not the process, is what ends the frame sequence: an `exit`
    // event can precede the pipe's final bytes, and flushing there would discard
    // the child's last record instead of delivering it.
    child.stdout?.on('end', () => {
      this.#flushReader();
    });
    child.stdout?.on('close', () => {
      this.#flushReader();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.#onStderr(chunk);
    });
    child.stderr?.on('end', () => {
      this.#finishStderr();
    });
    child.stderr?.on('close', () => {
      this.#finishStderr();
    });

    // A stream error is reported, never thrown: an escaping 'error' event would
    // take the whole server down on a child that merely died first.
    child.stdin?.on('error', (error: Error) => {
      this.#log('error', `the child's stdin failed: ${error.message}`);
    });
    child.stdout?.on('error', (error: Error) => {
      this.#log('error', `the child's stdout failed: ${error.message}`);
    });
    child.stderr?.on('error', (error: Error) => {
      this.#log('error', `the child's stderr failed: ${error.message}`);
    });
  }

  #onSpawn(): void {
    const stdin = this.#child?.stdin ?? null;
    if (stdin === null) {
      this.#failStart(
        new TransportError({
          code: 'spawn_failed',
          message: 'the child was spawned without a piped stdin, so no command can be written',
        }),
      );
      this.#sendSignal('SIGKILL');
      return;
    }

    this.#queue = new WriteQueue(
      stdin,
      this.#writeTimeoutMs === undefined ? {} : { timeoutMs: this.#writeTimeoutMs },
    );
    this.#clearStartupTimer();

    if (this.#state !== 'starting') {
      // Shutdown won the race with readiness: the child is already closing.
      this.#settleStart?.(
        new TransportError({
          code: 'shutting_down',
          message: 'the transport shut down before the child became ready',
        }),
      );
      return;
    }

    this.#transition('ready');
    this.#settleStart?.(null);
    this.#log('info', `the child is ready (pid ${String(this.#child?.pid ?? 'unknown')})`);
  }

  #onStartupTimeout(): void {
    this.#startupTimer = null;
    // The verdict is recorded before the kill so an exit observed in the same
    // tick cannot replace the cause with `process_exit`.
    this.#failStart(
      new TransportError({
        code: 'startup_timeout',
        message: `the child did not become ready within ${this.#startupTimeoutMs}ms`,
      }),
    );
    this.#sendSignal('SIGKILL');
  }

  #onChildError(error: Error): void {
    if (this.#settleStart !== null) {
      this.#failStart(
        new TransportError({
          code: 'spawn_failed',
          message: `the child could not be started: ${error.message}`,
          cause: error,
        }),
      );
      return;
    }

    this.#log('error', `the child reported an error: ${error.message}`);

    // An `error` on the handle is not an exit. The common case is a signal that
    // could not be delivered, which means the child is still running: recording
    // an exit here would turn "SIGKILL was refused" into "the child died" and let
    // shutdown() resolve with a live child. Only a status the handle actually
    // reports counts as an observation; anything else fails the transport while
    // leaving `exitInfo` null so the shutdown cascade still runs.
    const code = this.#child?.exitCode ?? null;
    const signal = this.#child?.signalCode ?? null;
    if (code !== null || signal !== null) {
      this.#handleExit(code, signal);
      return;
    }

    const failure = new TransportError({
      code: 'process_exit',
      message: `the child handle reported "${error.message}" with no exit status; its liveness is unknown`,
      cause: error,
    });
    // `#settleStart` is provably null here: the guard above returned whenever a
    // readiness wait was still open, so there is no start() to fail.
    this.#correlator.failAll(failure);
    this.#queue?.close(failure);
    this.#transition('failed');
  }

  #flushReader(): void {
    // An unterminated fragment is discarded, never parsed into a frame
    // (`docs/protocols.md:452`). Idempotent: the reader reports it once.
    for (const event of this.#reader.flush()) {
      this.#dispatchReaderEvent(event);
    }
  }

  #onStdout(chunk: Buffer): void {
    if (this.#reader.finished) {
      // Reported instead of dropped in silence: the bytes reached us after the
      // stream ended, so an operator can see that they were discarded.
      this.#log(
        'debug',
        `dropped ${chunk.length} stdout bytes delivered after the frame stream ended`,
      );
      return;
    }

    // One reader for the whole stream (S14): chunks are handed to the same
    // instance so a record split across reads is reassembled.
    for (const event of this.#reader.feed(chunk)) {
      this.#dispatchReaderEvent(event);
    }
  }

  #dispatchReaderEvent(event: JsonlReaderEvent): void {
    switch (event.kind) {
      case 'record': {
        const correlation = this.#correlator.resolve(event.value);
        if (correlation.kind === 'unmatched') {
          // Not a desync (`docs/architecture.md:381`): the answer arrived after
          // its command timed out or was cancelled, so it is dropped unread.
          this.#log(
            'debug',
            `late or unknown response ${JSON.stringify(correlation.id)} discarded`,
            { correlationId: correlation.id },
          );
        }
        if (correlation.kind === 'matched') {
          // The request owns this record; broadcasting it would deliver the same
          // fact twice.
          return;
        }
        this.#emit({ kind: 'record', record: event.value });
        return;
      }

      case 'invalid':
        this.#log(
          'error',
          `protocol desync: ${event.reason} in ${this.#redactor.describeRecord(event.raw)}`,
        );
        this.#desync('protocol_desync', event.reason, event.raw);
        return;

      case 'oversize':
        this.#desync(
          'record_too_large',
          `${event.bytes} bytes exceed the ${this.#reader.maxRecordBytes} byte record limit`,
          null,
        );
        return;

      case 'truncated':
        this.#log(
          'warn',
          `discarded ${event.bytes} bytes of an unterminated trailing record at EOF`,
        );
        this.#emit({ kind: 'truncated', bytes: event.bytes });
        return;
    }
  }

  /**
   * Fails the transport when a critical event was discarded before delivery.
   *
   * A dropped dialog is not a missing log line: the child is waiting for an answer
   * that will never arrive, and every later `busy`/`idle` fact about that child is
   * suspect. Rather than let a session wait indefinitely on a question nobody can
   * see, the transport fails closed with `event_overflow` so the loss is
   * actionable. The child is deliberately left alive — its stream is intact — and
   * `shutdown()` still runs the full cascade, so this does not orphan anything.
   */
  #failOnCriticalOverflow(count: number): void {
    if (this.#overflowed) {
      return;
    }
    this.#overflowed = true;

    const failure = new TransportError({
      code: 'event_overflow',
      message: `a critical transport event was discarded (${count} lost) because no subscriber kept up; a pending dialog or lifecycle fact may never arrive, so the session cannot continue`,
    });
    this.#log('error', failure.message);
    this.#correlator.failAll(failure);
    this.#queue?.close(failure);
    this.#transition('failed');
  }

  /**
   * Quarantines the stream and kills the child (`docs/protocols.md:451`).
   *
   * There is no graceful phase: once a frame is lost, the intended frame count
   * and ordering cannot be proven, so anything the child would still send is
   * unprovable too. Every pending request keeps its outcome `unknown`.
   */
  #desync(cause: 'protocol_desync' | 'record_too_large', detail: string, raw: string | null): void {
    if (cause === 'record_too_large') {
      this.#log('error', `record too large: ${detail}`);
    }

    const failure = new TransportError({
      code: cause,
      message: `the child's stdout can no longer be read as protocol: ${detail}`,
    });

    this.#correlator.failAll(failure);
    this.#queue?.close(failure);
    this.#emit({ kind: 'desync', cause, detail, raw });
    this.#transition('failed');
    this.#clearStartupTimer();
    this.#settleStart?.(failure);
    this.#sendSignal('SIGKILL');
  }

  #onStderr(chunk: Buffer): void {
    this.#stderrPending += this.#stderrDecoder.write(chunk);
    this.#flushStderrAvailable();
    this.#log('debug', `child stderr: ${chunk.length} bytes`);
  }

  /**
   * Redacts and emits stderr when a bounded buffer is ready: either text ending
   * in a complete line, or an oversized unterminated window. A trailing line
   * that could continue a cross-line credential pattern is held back, and a
   * chunk without a newline is kept whole so a secret split across chunks is
   * redacted once complete.
   */
  #flushStderrAvailable(): void {
    if (this.#stderrPending.length > MAX_PENDING_STDERR_CHARS) {
      // Redact the whole window before cutting so a token straddling the cut is
      // matched once; the retained carry is already redacted and safe to extend.
      // Hold back at least the longest sensitive environment value so a partial
      // secret at the end of the window is never emitted as a prefix.
      const redacted = this.#redactor.redactText(this.#stderrPending);
      const carryChars = Math.max(STDERR_REDACTION_CARRY_CHARS, this.#redactor.maxSecretLength);
      let cut = Math.max(0, redacted.length - carryChars);
      if (
        cut > 0 &&
        cut < redacted.length &&
        isHighSurrogate(redacted.charCodeAt(cut - 1)) &&
        isLowSurrogate(redacted.charCodeAt(cut))
      ) {
        // Keep both halves of a surrogate pair together rather than retaining
        // half a code point in the carry/event boundary.
        cut += 1;
      }
      const piece = redacted.slice(0, cut);
      this.#stderrPending = redacted.slice(cut);
      this.#appendStderrEvent(piece);
      return;
    }

    if (!/[\r\n]$/.test(this.#stderrPending)) {
      return;
    }

    const terminatorLength = this.#stderrPending.endsWith('\r\n') ? 2 : 1;
    const searchEnd = this.#stderrPending.length - terminatorLength - 1;
    const lineBreak =
      searchEnd < 0
        ? -1
        : Math.max(
            this.#stderrPending.lastIndexOf('\n', searchEnd),
            this.#stderrPending.lastIndexOf('\r', searchEnd),
          );
    const lineStart = lineBreak + 1;
    const lastLine = this.#stderrPending.slice(lineStart);
    const content = lastLine.slice(0, lastLine.length - terminatorLength);
    if (/(?:[:=]|\bBearer)\s*$/.test(content)) {
      if (lineStart > 0) {
        this.#emitStderrText(this.#stderrPending.slice(0, lineStart));
        this.#stderrPending = lastLine;
      }
      return;
    }

    const batch = this.#stderrPending;
    this.#stderrPending = '';
    this.#emitStderrText(batch);
  }

  /** Ends the decoder and flushes all remaining stderr once the pipe closes. */
  #finishStderr(): void {
    if (this.#stderrEnded) {
      return;
    }
    this.#stderrEnded = true;
    this.#stderrPending += this.#stderrDecoder.end();
    const remaining = this.#stderrPending;
    this.#stderrPending = '';
    this.#emitStderrText(remaining);
  }

  /** Flushes the buffered text on process exit without ending the pipe decoder. */
  #flushStderrAtExit(): void {
    const pending = this.#stderrPending;
    this.#stderrPending = '';
    if (pending !== '') {
      this.#emitStderrText(pending);
    }
  }

  #emitStderrText(text: string): void {
    this.#appendStderrEvent(this.#redactor.redactText(text));
  }

  #appendStderrEvent(redacted: string): void {
    if (redacted === '') {
      return;
    }
    this.#stderr.append(redacted);
    this.#emit({ kind: 'stderr', text: redacted });
  }

  #handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#exitInfo !== null) {
      // A second report (error then exit, or exit then close) cannot change
      // what was already observed.
      return;
    }

    const exit: ExitInfo = { code, signal, at: new Date().toISOString() };
    this.#exitInfo = exit;
    this.#clearStartupTimer();

    const outcome = new TransportError({
      code: 'process_exit',
      message: `the child exited (${describeExit(exit)}); outstanding requests keep an unknown outcome`,
    });
    this.#correlator.failAll(outcome);
    this.#queue?.close(outcome);

    // `docs/architecture.md:153`: a child that ended a drain **normally** stopped;
    // a nonzero code, an externally delivered signal, or a shutdown that needed a
    // signal of ours all failed. Only a clean, unsignalled exit during draining
    // proves the drain worked.
    if (this.#state === 'draining' && this.#signals.length === 0 && code === 0 && signal === null) {
      this.#transition('stopped');
    } else {
      this.#transition('failed');
    }

    this.#settleStart?.(outcome);
    this.#flushStderrAtExit();
    this.#emit({ kind: 'exit', exit, stderr: this.#stderr.snapshot(), state: this.#state });

    for (const watcher of [...this.#exitWatchers]) {
      watcher();
    }
    this.#exitWatchers.clear();
  }

  #onRequestSettled(): void {
    if (this.#state === 'busy' && this.#correlator.size === 0) {
      this.#transition('idle');
    }
  }

  #transition(next: ProcessState): void {
    if (this.#state === next) {
      return;
    }

    if (isTerminal(this.#state)) {
      // A terminal state is final (`docs/architecture.md:189`): a late exit or a
      // late shutdown observation is reported, but it cannot revive the session.
      this.#log('debug', `ignored transport state ${next}: ${this.#state} is terminal`);
      return;
    }

    const previous = this.#state;
    this.#state = next;
    this.#emit({ kind: 'state', state: next, previous });
  }

  #emit(event: TransportEvent): void {
    // Queued, not invoked: parsing and correlation for this chunk are already
    // done, and the dispatch turn belongs to the check phase (S16).
    this.#subscribers.emit(event, { critical: isCriticalEvent(event) });
  }

  #refusal(): TransportError | null {
    if (this.#shutdownRequested) {
      // Checked before the state, because shutdown() sets the latch one tick
      // before it transitions: a command arriving in that window must still be
      // refused instead of being written to a child that is about to close.
      return new TransportError({
        code: 'shutting_down',
        message: `the transport is shutting down (${this.#state}) and accepts no new commands`,
      });
    }

    switch (this.#state) {
      case 'ready':
      case 'busy':
      case 'idle':
        return null;
      case 'starting':
        return new TransportError({
          code: 'not_ready',
          message: 'the child is not ready for commands yet',
        });
      case 'draining':
        return new TransportError({
          code: 'shutting_down',
          message: 'the transport is draining and accepts no new commands',
        });
      case 'stopped':
      case 'failed':
        return new TransportError({
          code: 'shutting_down',
          message: `the transport is ${this.#state} and accepts no new commands`,
        });
    }
  }

  async #shutdown(): Promise<ShutdownResult> {
    // A terminal state is final, but it only proves there is nothing left to do
    // when the child's exit was observed. A desync or startup failure whose
    // SIGKILL never landed leaves a live child, and skipping the cascade there is
    // exactly how an orphan survives.
    if (isTerminal(this.#state) && (this.#child === null || this.#exitInfo !== null)) {
      return this.#result();
    }

    if (this.#child === null) {
      // Nothing was ever spawned, so there is no process to drain and no exit
      // that could arrive. Waiting for one would delay every refusal path.
      this.#clearStartupTimer();
      this.#transition('stopped');
      return this.#result();
    }

    this.#transition('draining');
    this.#clearStartupTimer();

    // A command whose frame was queued or written may already be running in the
    // child, so it settles `unknown` (`shutdown_abandoned`). Reporting it as
    // `not-sent` would authorise a session layer to retry a prompt the child has
    // already started.
    const abandoned = new TransportError({
      code: 'shutdown_abandoned',
      message:
        'the transport shut down before the response arrived; the child may already have run the command',
    });
    this.#correlator.failAll(abandoned);
    this.#closeStdin(abandoned);

    if (await this.#exitedWithin(this.#shutdownGraceMs)) {
      return this.#result();
    }

    this.#log('info', `the child outlived the ${this.#shutdownGraceMs}ms drain; sending SIGTERM`);
    this.#sendSignal('SIGTERM');
    if (await this.#exitedWithin(this.#killGraceMs)) {
      return this.#result();
    }

    this.#log('warn', `the child ignored SIGTERM; sending SIGKILL (docs/architecture.md:396)`);
    this.#sendSignal('SIGKILL');
    if (await this.#exitedWithin(this.#killGraceMs)) {
      return this.#result();
    }

    // Reporting an exit that was never observed would turn a blind spot into
    // evidence, so the result says so instead.
    this.#log(
      'warn',
      `no exit was observed ${this.#killGraceMs}ms after SIGKILL; the child may still be running`,
    );
    // Reporting `draining` would claim work in progress that nothing is doing,
    // and `docs/architecture.md:153` maps a kill requirement to `failed`.
    this.#transition('failed');
    return this.#result();
  }

  #result(): ShutdownResult {
    return { exit: this.#exitInfo, signals: [...this.#signals], state: this.#state };
  }

  #closeStdin(reason: TransportError): void {
    this.#queue?.close(reason);

    const stdin = this.#child?.stdin;
    if (stdin === null || stdin === undefined) {
      return;
    }

    try {
      stdin.end();
    } catch (error) {
      // The child may already have closed its end; the signal path below owns
      // the outcome, so this is a diagnostic only.
      this.#log('debug', `could not close the child's stdin: ${describeCause(error)}`);
    }
  }

  /** Resolves `true` as soon as an exit is observed, or `false` after `timeoutMs`. */
  #exitedWithin(timeoutMs: number): Promise<boolean> {
    if (this.#exitInfo !== null) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (exited: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.#exitWatchers.delete(watcher);
        resolve(exited);
      };
      const watcher = (): void => {
        finish(true);
      };

      // Not unref'd: a shutdown grace period is exactly the wait that must stay
      // alive long enough to escalate.
      const timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);

      this.#exitWatchers.add(watcher);
    });
  }

  /**
   * Sends `signal` to the child's group or handle, recording what was sent.
   *
   * The group is targeted first on POSIX so a launcher's grandchildren are not
   * orphaned; `ESRCH` (or any refusal) falls back to the direct handle, because
   * a group that is already gone still has to be reported honestly.
   */
  #sendSignal(signal: NodeJS.Signals): boolean {
    if (this.#child === null || this.#exitInfo !== null) {
      return false;
    }

    // Recorded before delivery so an exit observed in the same tick as the
    // signal is classified as an escalated shutdown, not a graceful drain. The
    // record is dropped again when no delivery attempt succeeded.
    this.#signals.push(signal);

    const plan = planTermination(process.platform, this.#processGroup, this.#child.pid, {
      environment: this.#environment,
      treeAllowed: this.#treeAttributable,
    });
    if (
      sendTerminationSignal(this.#child, signal, plan, (message) => {
        this.#log('debug', message);
      })
    ) {
      return true;
    }

    this.#signals.pop();
    return false;
  }

  #failStart(error: TransportError): void {
    this.#clearStartupTimer();
    this.#transition('failed');
    this.#settleStart?.(error);
  }

  #clearStartupTimer(): void {
    if (this.#startupTimer === null) {
      return;
    }
    clearTimeout(this.#startupTimer);
    this.#startupTimer = null;
  }
}
