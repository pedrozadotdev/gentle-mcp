/**
 * The Desktop RPC client: one managed session's structured status and control.
 *
 * The two correlation layers of `docs/protocols.md` §6 stay separate here, and
 * that separation is the whole design:
 *
 * - The outer Pi `id` correlates the `prompt` command this client writes with
 *   the child's `response` frame. That frame is command acceptance only, and the
 *   client reads it for one fact: a rejected prompt (`success: false`) means the
 *   domain method never ran.
 * - The inner Desktop RPC `requestId` correlates the domain answer, which arrives
 *   independently as a `setWidget` record. A domain reply never satisfies an outer
 *   request and an outer response never satisfies a domain call.
 *
 * Because the outer frame is written with `send()` rather than `request()`, the
 * transport does not register it and its `response` reaches this client as an
 * ordinary record — which is exactly what makes both arrival orders (outer first
 * or widget first) equivalent.
 *
 * Capability discovery is mandatory (`docs/protocols.md:351`): until it succeeds,
 * every method except `capabilities` is refused locally with
 * `capabilities_unavailable`, and once it succeeds an unadvertised method is
 * refused with `unsupported_method` without writing anything. A method the child
 * refuses despite advertising it triggers one capability refresh, so a version
 * difference degrades the client instead of failing the session.
 */

import { createStructuredLogger } from '../diagnostics.js';
import type { DiagnosticFields } from '../diagnostics.js';
import type { AbortSignalLike, TransportEvent } from '../transport/index.js';
import { Subscribers } from '../transport/index.js';

import { isSupportedMethod, parseCapabilities, type DesktopCapabilities } from './capabilities.js';
import {
  encodeDesktopCall,
  parseDesktopEnvelope,
  readWidgetLines,
  type DesktopEventEnvelope,
  type DesktopParams,
  type EncodedDesktopRequest,
} from './envelope.js';
import {
  DesktopRpcError,
  desktopErrorFromRemote,
  emptyCapabilitySnapshot,
  type DesktopCapabilitySnapshot,
  type DesktopCapabilityState,
  type DesktopRpcErrorOptions,
  type DesktopRpcErrorOutcome,
} from './errors.js';
export type { DesktopCapabilityState } from './errors.js';
import { DesktopSequenceTracker, type DesktopSequenceState } from './sequence.js';
import {
  buildSnapshotParams,
  normalizeSnapshotSections,
  parseSnapshot,
  type DesktopSnapshot,
  type DesktopSnapshotSection,
} from './snapshot.js';

/** Default per-request deadline, matching the transport's own default. */
export const DEFAULT_DESKTOP_REQUEST_TIMEOUT_MS = 60_000;
/** Default bound on calls in flight; the transport's correlator uses the same one. */
export const DEFAULT_DESKTOP_MAX_PENDING_REQUESTS = 64;
/** How many settled request ids are remembered to recognise a late reply. */
export const DESKTOP_SETTLED_ID_MEMORY = 1024;
/** Prefix of the ids this client mints. */
export const DEFAULT_DESKTOP_REQUEST_ID_PREFIX = 'desktop';

/** Log levels, matching the transport's. */
export type DesktopLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** One diagnostic line; a caller may route it to stderr or a logger. */
export type DesktopLog = (
  level: DesktopLogLevel,
  message: string,
  fields?: DiagnosticFields,
) => void;

/**
 * The slice of the transport this client needs.
 *
 * Structural on purpose: a test drives it with a fake, and #8 hands it a real
 * `ProcessTransport`. `send` writes without correlating, which is what keeps the
 * outer frame out of the transport's pending table; `subscribe` delivers the
 * widget records the transport never matches.
 */
export interface DesktopRpcTransport {
  send(frame: Record<string, unknown>): Promise<void>;
  subscribe(handler: (event: TransportEvent) => void): () => void;
}

/** Construction options. */
export interface DesktopRpcClientOptions {
  readonly transport: DesktopRpcTransport;
  readonly requestTimeoutMs?: number;
  readonly maxPendingRequests?: number;
  readonly requestIdPrefix?: string;
  readonly log?: DesktopLog;
}

/** Per-call overrides. */
export interface DesktopCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignalLike;
}

/** A snapshot request's options: the call overrides plus the section selection. */
export interface DesktopSnapshotOptions extends DesktopCallOptions {
  readonly sections?: readonly string[];
}

/** One observed child-session switch boundary. */
export interface DesktopSwitchBoundary {
  readonly kind: 'switch_boundary';
  readonly outcome: 'confirmed' | 'unknown';
  readonly targetSessionId: string | null;
  readonly currentSessionId: string | null;
}

/** The dispatch or non-boundary closure of a child-session switch attempt. */
export interface DesktopSwitchAttempt {
  readonly kind: 'switch_attempt';
  readonly state: 'pending' | 'closed';
  readonly targetSessionId: string | null;
}

/**
 * Everything the client tells a subscriber.
 *
 * Events and diagnostics share one channel so a caller cannot accidentally keep
 * the stream and lose the gaps: a `sequence_gap` is delivered before the event
 * it explains.
 */
export type DesktopClientEvent =
  | { readonly kind: 'event'; readonly event: DesktopEventEnvelope; readonly known: boolean }
  | { readonly kind: 'sequence_gap'; readonly expected: number; readonly received: number }
  | { readonly kind: 'out_of_order_event'; readonly expected: number; readonly received: number }
  | { readonly kind: 'duplicate_event'; readonly seq: number }
  | { readonly kind: 'malformed_payload'; readonly reason: string }
  | { readonly kind: 'unknown_response'; readonly requestId: string | null }
  | DesktopSwitchAttempt
  | DesktopSwitchBoundary
  | {
      readonly kind: 'capabilities_changed';
      readonly state: DesktopCapabilityState;
      readonly capabilities: DesktopCapabilities | null;
    }
  | { readonly kind: 'desync_settled'; readonly state: DesktopSequenceState }
  | { readonly kind: 'closed' };

interface PendingEntry {
  readonly requestId: string;
  readonly piId: string;
  readonly method: string;
  readonly targetSessionId: string | null;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: DesktopRpcError) => void;
  readonly signal: AbortSignalLike | undefined;
  onAbort: (() => void) | undefined;
  timer: NodeJS.Timeout | null;
  /**
   * True once the prompt frame was handed to the transport. It is the only fact
   * that can tell a cancellation that provably never left this process
   * (`not-sent`) from one that may already have executed (`unknown`).
   */
  writeStarted: boolean;
  settled: boolean;
}

/** Writes default diagnostics through the structured, redacted stderr formatter. */
const stderrLog: DesktopLog = createStructuredLogger({
  write: (line) => {
    process.stderr.write(line);
  },
  component: 'desktop',
  environment: process.env,
});

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer, received ${JSON.stringify(value)}`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when a successful switch reply explicitly reports that no switch happened. */
function reportsNoSwitch(data: unknown): boolean {
  return isPlainObject(data) && (data['changed'] === false || data['cancelled'] === true);
}

function switchTarget(params: DesktopParams): string | null {
  const id = params['id'];
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * Classifies a successful switch reply into the boundary it proves, or null for
 * an explicit no-op/cancellation. Only `changed: true` is a confirmed switch;
 * missing switch facts are ambiguous, never confirmation.
 */
function switchBoundaryForSuccess(
  data: unknown,
): { readonly outcome: 'confirmed' | 'unknown'; readonly currentSessionId: string | null } | null {
  if (reportsNoSwitch(data)) {
    return null;
  }
  if (!isPlainObject(data) || data['changed'] !== true) {
    return { outcome: 'unknown', currentSessionId: null };
  }
  return {
    outcome: 'confirmed',
    currentSessionId: typeof data['id'] === 'string' ? data['id'] : null,
  };
}

/** Keep a transport's known refusal; an unproven write outcome is unknown. */
function outcomeOf(error: unknown): DesktopRpcErrorOutcome {
  if (error instanceof Error && (error as { outcome?: unknown }).outcome === 'not-sent') {
    return 'not-sent';
  }
  return 'unknown';
}

/**
 * One session's Desktop RPC client.
 *
 * The client owns no process and no stdin: it writes `prompt` commands through
 * the transport it is given and reads widget records from it. Every method that
 * is not `capabilities` is gated on the capability contract of this session.
 */
export class DesktopRpcClient {
  readonly #transport: DesktopRpcTransport;
  readonly #requestTimeoutMs: number;
  readonly #maxPendingRequests: number;
  readonly #requestIdPrefix: string;
  readonly #log: DesktopLog;
  readonly #syncHandlers = new Set<(event: DesktopClientEvent) => void>();
  readonly #events = new Subscribers<DesktopClientEvent>({
    onError: (error: unknown) => {
      this.#log('error', `desktop subscriber threw: ${String(error)}`);
    },
    onDropped: (dropped: { readonly count: number; readonly critical: boolean }) => {
      this.#log('warn', `desktop events dropped: ${String(dropped.count)}`);
    },
  });

  readonly #pending = new Map<string, PendingEntry>();
  /** Ids that already settled, so a late reply is recognised, not rematched. */
  readonly #settled = new Set<string>();
  readonly #settledOrder: string[] = [];
  readonly #sequence = new DesktopSequenceTracker();

  #capabilityState: DesktopCapabilityState = 'unknown';
  #capabilities: DesktopCapabilities | null = null;
  #probeInFlight: Promise<DesktopCapabilities> | null = null;
  #unsubscribe: (() => void) | null = null;
  #requestCounter = 0;
  #closed = false;

  constructor(options: DesktopRpcClientOptions) {
    this.#transport = options.transport;
    this.#requestTimeoutMs = requirePositiveInteger(
      options.requestTimeoutMs ?? DEFAULT_DESKTOP_REQUEST_TIMEOUT_MS,
      'requestTimeoutMs',
    );
    this.#maxPendingRequests = requirePositiveInteger(
      options.maxPendingRequests ?? DEFAULT_DESKTOP_MAX_PENDING_REQUESTS,
      'maxPendingRequests',
    );
    this.#requestIdPrefix = options.requestIdPrefix ?? DEFAULT_DESKTOP_REQUEST_ID_PREFIX;
    if (typeof this.#requestIdPrefix !== 'string' || this.#requestIdPrefix === '') {
      throw new TypeError('requestIdPrefix must be a non-empty string');
    }
    this.#log = options.log ?? stderrLog;
    this.#unsubscribe = this.#transport.subscribe((event) => {
      this.#onTransportEvent(event);
    });
  }

  /** Where capability discovery stands. */
  get capabilityState(): DesktopCapabilityState {
    return this.#capabilityState;
  }

  /** The cached contract, or `null` before discovery succeeds. */
  get capabilities(): DesktopCapabilities | null {
    return this.#capabilities;
  }

  /** Calls in flight right now. */
  get pendingRequests(): number {
    return this.#pending.size;
  }

  /** The event stream's sequence state. */
  get sequence(): DesktopSequenceState {
    return this.#sequence.state;
  }

  /** True while events are known to be missing. */
  get desynced(): boolean {
    return this.#sequence.desynced;
  }

  /** True once {@link close} ran. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Subscribes to events and diagnostics; the returned function unsubscribes. */
  subscribe(handler: (event: DesktopClientEvent) => void): () => void {
    return this.#events.subscribe(handler);
  }

  /**
   * Subscribes to client observations synchronously, in processing order, before
   * a later widget line can be processed. Returns the unsubscribe function.
   */
  subscribeSync(handler: (event: DesktopClientEvent) => void): () => void {
    this.#syncHandlers.add(handler);
    return () => {
      this.#syncHandlers.delete(handler);
    };
  }

  /**
   * Discovers the session's contract (`capabilities`), replacing any cached one.
   *
   * The probe is the one call that never needs a prior contract: it is the call
   * that produces one (`docs/protocols.md:351`).
   */
  async probeCapabilities(options: DesktopCallOptions = {}): Promise<DesktopCapabilities> {
    if (this.#probeInFlight !== null) {
      return this.#probeInFlight;
    }

    const probe = this.#runProbe(options);
    this.#probeInFlight = probe;
    try {
      return await probe;
    } finally {
      if (this.#probeInFlight === probe) {
        this.#probeInFlight = null;
      }
    }
  }

  /**
   * Calls one Desktop RPC method.
   *
   * Refusals happen before anything is written: a closed client, an undiscovered
   * contract, an unadvertised method, a bad payload, an oversized request, and a
   * full pending table all settle as `not-sent`.
   */
  async call(
    method: string,
    params: DesktopParams = {},
    options: DesktopCallOptions = {},
  ): Promise<unknown> {
    if (this.#closed) {
      throw this.#createError({ code: 'client_closed', message: 'the client is closed', method });
    }

    // Built and validated first: an invalid method name is `invalid_request`, not
    // an unadvertised method, and an oversized payload never reaches the child.
    const requestId = this.#nextRequestId();
    let encoded: EncodedDesktopRequest;
    try {
      encoded = encodeDesktopCall({ requestId, method, params });
    } catch (error) {
      if (error instanceof DesktopRpcError) {
        throw this.#withCapabilities(error);
      }
      throw error;
    }

    this.#requireSupported(method);

    if (this.#pending.size >= this.#maxPendingRequests) {
      throw this.#createError({
        code: 'queue_full',
        message: `too many Desktop RPC calls in flight (${String(this.#maxPendingRequests)}); request ${requestId} was not sent`,
        requestId,
        method,
      });
    }

    const piId = `pi-${requestId}`;
    const signal = options.signal;

    // A cancellation that already happened never registers and never writes:
    // a mutating method must not run after its caller was told it was cancelled.
    // It is provably `not-sent` because this branch is the only path that
    // returns before the frame reaches the transport.
    if (signal !== undefined && signal.aborted) {
      throw this.#createError({
        code: 'cancelled',
        message: `the caller cancelled ${method} (${requestId}) before it was written`,
        outcome: 'not-sent',
        requestId,
        method,
      });
    }

    const promise = this.#register(requestId, piId, method, options, params);

    // Registration can settle synchronously from a signal that aborted between
    // the check above and the listener installation. If it did, the entry is
    // already gone and this call writes nothing.
    if (signal !== undefined && signal.aborted) {
      return promise;
    }

    // The outer frame is relayed, not correlated: its outcome never decides the
    // domain call, but a refused write must settle the pending entry. The write
    // is started synchronously below, so an abort delivered after `call()`
    // returns always sees `writeStarted` and stays `unknown`.
    void (async () => {
      const pending = this.#pending.get(requestId);
      if (pending === undefined) {
        return;
      }
      pending.writeStarted = true;
      if (pending.method === 'switch_session') {
        this.#emitSwitchAttempt(pending, 'pending');
      }
      try {
        await this.#transport.send({ id: piId, type: 'prompt', message: encoded.prompt });
      } catch (error) {
        const entry = this.#pending.get(requestId);
        if (entry === undefined) {
          return;
        }
        this.#settle(
          entry,
          this.#createError({
            code: 'prompt_rejected',
            message: `the transport refused the desktop prompt (${String(error)})`,
            outcome: outcomeOf(error),
            requestId,
            method,
            cause: error,
          }),
        );
      }
    })();

    return promise;
  }

  /**
   * Retrieves a snapshot with the caller's own section selection (S9).
   *
   * Unknown section names are refused locally, and an absent selection sends the
   * documented default request (`{}`), never a selection the caller did not make.
   */
  async getSnapshot(options: DesktopSnapshotOptions = {}): Promise<DesktopSnapshot> {
    let requested: DesktopSnapshotSection[];
    try {
      requested = normalizeSnapshotSections(options.sections);
    } catch (error) {
      if (error instanceof DesktopRpcError) {
        throw this.#withCapabilities(error);
      }
      throw error;
    }
    const data = await this.call('get_snapshot', buildSnapshotParams(requested), {
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const snapshot = parseSnapshot(data, requested);
    if (snapshot.unparsed) {
      this.#log('warn', 'get_snapshot answered with a payload that is not an object');
    }
    return snapshot;
  }

  /**
   * Proves a new sequence baseline with a fresh snapshot (S17).
   *
   * A failed snapshot leaves the stream desynchronised; nothing is invented from
   * silence (`docs/protocols.md:449`).
   */
  async resync(options: DesktopSnapshotOptions = {}): Promise<DesktopSnapshot> {
    const snapshot = await this.getSnapshot(options);
    const state = this.#sequence.applySnapshot(snapshot.seq);
    this.#emit({ kind: 'desync_settled', state }, true);
    return snapshot;
  }

  /**
   * Closes the client: cancels every call in flight and stops listening.
   *
   * Idempotent. The transport is not shut down — its owner decides that, because
   * one child may serve a session that outlives this client.
   */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = null;

    for (const entry of [...this.#pending.values()]) {
      this.#settle(
        entry,
        this.#createError({
          code: 'cancelled',
          outcome: entry.writeStarted ? 'unknown' : 'not-sent',
          message: entry.writeStarted
            ? 'the client closed after the desktop prompt was written; its outcome is unknown'
            : 'the client closed before the desktop prompt was written',
          requestId: entry.requestId,
          method: entry.method,
        }),
      );
    }
    this.#emit({ kind: 'closed' }, true);
  }

  // --- capability discovery -------------------------------------------------

  async #runProbe(options: DesktopCallOptions): Promise<DesktopCapabilities> {
    const cachedCapabilities = this.#capabilities;
    // A background refresh keeps the known contract ready so the normal method
    // gate continues to check that contract. Only first discovery has no
    // contract to gate against and enters `discovering`.
    if (cachedCapabilities === null) {
      this.#setCapabilityState('discovering', null);
    }
    try {
      const data = await this.call('capabilities', {}, options);
      const capabilities = parseCapabilities(data);
      this.#setCapabilityState('ready', capabilities);
      return capabilities;
    } catch (error) {
      const failure =
        error instanceof DesktopRpcError
          ? error
          : this.#createError({
              code: 'capability_probe_failed',
              message: `capability probe failed: ${String(error)}`,
              cause: error,
            });
      const alreadyProbeFailure = failure.code === 'capability_probe_failed';
      this.#setCapabilityState(
        cachedCapabilities === null ? 'failed' : 'ready',
        cachedCapabilities,
      );
      throw this.#createError({
        code: 'capability_probe_failed',
        message: alreadyProbeFailure
          ? failure.message
          : `capability probe failed: ${failure.message}`,
        outcome: failure.outcome,
        requestId: failure.requestId,
        method: failure.method,
        cause: alreadyProbeFailure ? failure.cause : failure,
        capabilities: this.#capabilitySnapshot(),
      });
    }
  }

  /**
   * Re-reads the contract after the child refused an advertised method.
   *
   * Fire-and-forget by design (`docs/protocols.md:450`): the caller already has a
   * typed error, and a refresh that fails leaves the cached contract untouched
   * rather than throwing from a response handler.
   */
  async #refreshCapabilities(): Promise<boolean> {
    try {
      await this.probeCapabilities();
      return true;
    } catch (error) {
      this.#log(
        'warn',
        `capability refresh after unsupported_method failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  #emitSwitchAttempt(entry: PendingEntry, state: 'pending' | 'closed'): void {
    const event: DesktopSwitchAttempt = {
      kind: 'switch_attempt',
      state,
      targetSessionId: entry.targetSessionId,
    };
    this.#emit(event, true);
  }

  #emitSwitchBoundary(
    entry: PendingEntry,
    outcome: 'confirmed' | 'unknown',
    currentSessionId: string | null,
  ): void {
    const event: DesktopSwitchBoundary = {
      kind: 'switch_boundary',
      outcome,
      targetSessionId: entry.targetSessionId,
      currentSessionId: outcome === 'confirmed' ? currentSessionId : null,
    };
    this.#emit(event, true);
  }

  #resetAfterSwitch(): void {
    this.#sequence.reset();
    this.#setCapabilityState('unknown', null);
  }

  #setCapabilityState(
    state: DesktopCapabilityState,
    capabilities: DesktopCapabilities | null,
  ): void {
    this.#capabilityState = state;
    this.#capabilities = capabilities;
    this.#emit({ kind: 'capabilities_changed', state, capabilities }, true);
  }

  #capabilitySnapshot(): DesktopCapabilitySnapshot {
    if (this.#capabilities === null) {
      return emptyCapabilitySnapshot(this.#capabilityState);
    }
    return {
      state: this.#capabilityState,
      methods: [...this.#capabilities.methods],
      events: [...this.#capabilities.events],
    };
  }

  /**
   * Builds a client-owned failure carrying the session's capability snapshot.
   * Every error raised by the client includes it when known (issue #9, D4), so
   * an external agent can adapt its next call instead of guessing.
   */
  #createError(
    options: Omit<DesktopRpcErrorOptions, 'capabilities'> & {
      readonly capabilities?: DesktopCapabilitySnapshot | undefined;
    },
  ): DesktopRpcError {
    return new DesktopRpcError({
      ...options,
      capabilities: options.capabilities ?? this.#capabilitySnapshot(),
    });
  }

  /** Adds the current capability snapshot to an error that arrived without one. */
  #withCapabilities(error: DesktopRpcError): DesktopRpcError {
    if (error.capabilities !== undefined) {
      return error;
    }
    return this.#createError({
      code: error.code,
      message: error.baseMessage,
      outcome: error.outcome,
      requestId: error.requestId,
      remoteCode: error.remoteCode,
      method: error.method,
      cause: error,
    });
  }

  #requireSupported(method: string): void {
    if (method === 'capabilities') {
      return;
    }
    if (this.#capabilityState !== 'ready' || this.#capabilities === null) {
      throw this.#createError({
        code: 'capabilities_unavailable',
        message: `capabilities must be discovered before calling ${method} (state: ${this.#capabilityState})`,
        method,
        capabilities: this.#capabilitySnapshot(),
      });
    }
    if (!isSupportedMethod(this.#capabilities, method)) {
      throw this.#createError({
        code: 'unsupported_method',
        message: `${method} is not advertised by this session's capabilities`,
        method,
        capabilities: this.#capabilitySnapshot(),
      });
    }
  }

  // --- pending table --------------------------------------------------------

  #nextRequestId(): string {
    this.#requestCounter += 1;
    return `${this.#requestIdPrefix}-${String(this.#requestCounter)}`;
  }

  #register(
    requestId: string,
    piId: string,
    method: string,
    options: DesktopCallOptions,
    params: DesktopParams,
  ): Promise<unknown> {
    const timeoutMs = requirePositiveInteger(
      options.timeoutMs ?? this.#requestTimeoutMs,
      'timeoutMs',
    );

    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingEntry = {
        requestId,
        piId,
        method,
        targetSessionId: method === 'switch_session' ? switchTarget(params) : null,
        resolve,
        reject,
        signal: options.signal,
        onAbort: undefined,
        timer: null,
        writeStarted: false,
        settled: false,
      };
      // Registered before the timer and the abort listener so a synchronous
      // abort or timeout cannot settle an entry that is not in the table yet.
      this.#pending.set(requestId, entry);

      entry.timer = setTimeout(() => {
        this.#settle(
          entry,
          this.#createError({
            code: 'request_timeout',
            message: `no desktop reply for ${method} (${requestId}) within ${String(timeoutMs)}ms; its outcome is unknown`,
            requestId,
            method,
          }),
        );
      }, timeoutMs);
      entry.timer.unref();

      const signal = options.signal;
      if (signal !== undefined) {
        const onAbort = (): void => {
          this.#settle(
            entry,
            this.#createError({
              code: 'cancelled',
              // The frame may already be in the child's stdin, so a cancellation
              // after the write can never claim the method did not run.
              outcome: entry.writeStarted ? 'unknown' : 'not-sent',
              message: entry.writeStarted
                ? `the caller cancelled ${method} (${requestId}) after its prompt was written; its outcome is unknown`
                : `the caller cancelled ${method} (${requestId}) before it was written`,
              requestId,
              method,
            }),
          );
        };
        entry.onAbort = onAbort;
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort);
        }
      }
    });
  }

  #settle(entry: PendingEntry, error: DesktopRpcError | null, value?: unknown): void {
    if (entry.settled) {
      return;
    }
    entry.settled = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.onAbort !== undefined && entry.signal !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    this.#pending.delete(entry.requestId);
    this.#rememberSettled(entry.requestId);

    if (error !== null) {
      const rejection = this.#withCapabilities(error);
      if (entry.method === 'switch_session') {
        if (rejection.outcome === 'unknown') {
          // The child may already have switched, so the old sequence baseline and
          // contract can no longer describe the session. Publish the uncertainty
          // boundary before any later widget event in the same dispatch can enter
          // the stream.
          this.#emitSwitchBoundary(entry, 'unknown', null);
          this.#resetAfterSwitch();
        } else if (entry.writeStarted) {
          this.#emitSwitchAttempt(entry, 'closed');
        }
      }
      entry.reject(rejection);
      return;
    }
    entry.resolve(value);
  }

  #rememberSettled(requestId: string): void {
    this.#settled.add(requestId);
    this.#settledOrder.push(requestId);
    while (this.#settledOrder.length > DESKTOP_SETTLED_ID_MEMORY) {
      const evicted = this.#settledOrder.shift();
      if (evicted !== undefined) {
        this.#settled.delete(evicted);
      }
    }
  }

  // --- incoming records -----------------------------------------------------

  #onTransportEvent(event: TransportEvent): void {
    switch (event.kind) {
      case 'record':
        this.#onRecord(event.record);
        return;
      case 'exit':
        this.#failAll(
          this.#createError({
            code: 'transport_failure',
            message: `the child exited before answering ${String(this.#pending.size)} desktop call(s)`,
            cause: event.exit,
          }),
        );
        return;
      case 'desync':
        this.#failAll(
          this.#createError({
            code: 'transport_failure',
            message: `the child stream desynchronised (${event.cause}); in-flight desktop calls are unknown`,
            cause: event.detail,
          }),
        );
        return;
      default:
        // stderr, state, and truncation are the transport's own business.
        return;
    }
  }

  #onRecord(record: Record<string, unknown>): void {
    const widget = readWidgetLines(record);
    if (widget !== null) {
      if (widget.kind === 'malformed') {
        // A structurally invalid record is a child defect, never a payload: it
        // is reported and dropped so it cannot settle a pending call.
        this.#diagnose('malformed_payload', widget.reason);
        return;
      }
      for (const line of widget.lines) {
        this.#onWidgetLine(line);
      }
      return;
    }

    // The outer layer. Only a rejected prompt for one of this client's own ids
    // matters; every other record belongs to the command surface (#4) or to the
    // event router (#7).
    if (record['type'] === 'response' && record['success'] === false) {
      this.#onOuterFailure(record);
    }
  }

  #onOuterFailure(record: Record<string, unknown>): void {
    const id = record['id'];
    if (typeof id !== 'string') {
      return;
    }
    for (const entry of this.#pending.values()) {
      if (entry.piId !== id) {
        continue;
      }
      this.#settle(
        entry,
        this.#createError({
          code: 'prompt_rejected',
          message: `the child rejected the desktop prompt for ${entry.method} (${entry.requestId})`,
          requestId: entry.requestId,
          method: entry.method,
          outcome: 'not-sent',
          cause: record['error'],
        }),
      );
      return;
    }
    this.#log('debug', `prompt failure for an unknown Pi id ${JSON.stringify(id)} ignored`, {
      correlationId: id,
    });
  }

  #onWidgetLine(line: unknown): void {
    if (typeof line !== 'string') {
      this.#diagnose('malformed_payload', 'a widget line is not a string');
      return;
    }

    let envelope;
    try {
      envelope = parseDesktopEnvelope(line);
    } catch (error) {
      this.#diagnose(
        'malformed_payload',
        `a widget line could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    if (envelope.kind === 'event') {
      this.#onEvent(envelope);
      return;
    }
    this.#onDomainResponse(envelope);
  }

  #onDomainResponse(envelope: {
    readonly requestId: string | null;
    readonly ok: boolean;
    readonly data?: unknown;
    readonly error?: { readonly code: string; readonly message: string };
  }): void {
    const requestId = envelope.requestId;
    const entry = requestId === null ? undefined : this.#pending.get(requestId);

    if (requestId === null || entry === undefined) {
      // `docs/protocols.md:448`: discard it, log it, and never satisfy another
      // request with it.
      this.#describeUnknown(requestId);
      return;
    }

    if (envelope.ok) {
      if (entry.method === 'switch_session') {
        const boundary = switchBoundaryForSuccess(envelope.data);
        if (boundary !== null) {
          this.#emitSwitchBoundary(entry, boundary.outcome, boundary.currentSessionId);
          this.#resetAfterSwitch();
        } else {
          this.#emitSwitchAttempt(entry, 'closed');
        }
      }
      this.#settle(entry, null, envelope.data);
      return;
    }

    const error = desktopErrorFromRemote(
      requestId,
      entry.method,
      envelope.error ?? { code: 'remote_error', message: 'failed response without an error' },
      this.#capabilitySnapshot(),
    );
    this.#settle(entry, error);
    if (error.code === 'unsupported_method') {
      void this.#refreshCapabilities();
    }
  }

  #describeUnknown(requestId: string | null): void {
    if (requestId !== null && this.#settled.has(requestId)) {
      this.#log('debug', `late or duplicate desktop reply for ${requestId} discarded`, {
        correlationId: requestId,
      });
    } else {
      this.#log(
        'warn',
        `desktop reply for unknown requestId ${JSON.stringify(requestId)} discarded`,
        requestId === null ? {} : { correlationId: requestId },
      );
    }
    this.#emit({ kind: 'unknown_response', requestId }, true);
  }

  #onEvent(event: DesktopEventEnvelope): void {
    const verdict = this.#sequence.accept(event.seq);
    switch (verdict.kind) {
      case 'duplicate':
        this.#emit({ kind: 'duplicate_event', seq: verdict.seq }, true);
        return;
      case 'out_of_order':
        this.#emit(
          { kind: 'out_of_order_event', expected: verdict.expected, received: verdict.received },
          true,
        );
        return;
      case 'gap':
        this.#emit(
          { kind: 'sequence_gap', expected: verdict.expected, received: verdict.received },
          true,
        );
        break;
      case 'accepted':
        break;
    }

    const known =
      this.#capabilityState === 'ready' && this.#capabilities !== null
        ? this.#capabilities.events.includes(event.event)
        : false;
    if (!known) {
      this.#log(
        'debug',
        `desktop event ${event.event} at seq ${String(event.seq)} is not advertised`,
      );
    }
    this.#emit({ kind: 'event', event, known });
  }

  #failAll(error: DesktopRpcError): void {
    for (const entry of [...this.#pending.values()]) {
      this.#settle(
        entry,
        this.#createError({
          code: error.code,
          outcome: error.outcome,
          message: error.message,
          requestId: entry.requestId,
          method: entry.method,
          cause: error,
        }),
      );
    }
  }

  #diagnose(kind: 'malformed_payload', reason: string): void {
    this.#log('warn', reason);
    this.#emit({ kind, reason }, true);
  }

  #emit(event: DesktopClientEvent, critical = false): void {
    for (const handler of [...this.#syncHandlers]) {
      try {
        handler(event);
      } catch (error) {
        this.#log(
          'error',
          `a synchronous desktop subscriber threw: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.#events.emit(event, { critical });
  }
}
