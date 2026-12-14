/**
 * The shutdown controller (issue #8, S10).
 *
 * One process can be asked to stop by three different callers — a signal, the MCP
 * transport closing, or stdin ending — and two of them often arrive together. The
 * controller guarantees that the release runs exactly once and that a second
 * request joins the first instead of cutting it short, and it turns an incomplete
 * release into a non-zero exit.
 *
 * It lives here, separate from `src/index.ts`, so the memoization and the exit
 * codes are covered by tests rather than only by a manual run.
 */
import type { RuntimeLog } from './runtime.js';

/** What the controller needs from its owner. */
export interface ShutdownControllerOptions {
  /** The stderr diagnostic sink. */
  readonly log: RuntimeLog;
  /** Releases sessions, clients, and the server. Rejecting means the release failed. */
  readonly release: () => Promise<void>;
  /** Ends the process with the given code. */
  readonly exit: (code: number) => void;
}

/** The controller handed to the bin. */
export interface ShutdownController {
  /** True once a release attempt completed and did not finish cleanly. */
  readonly failed: boolean;
  /**
   * Runs the release exactly once.
   *
   * A repeated call returns the same promise, so a second signal waits for the
   * cleanup in flight instead of resolving early.
   */
  shutdown(reason: string): Promise<void>;
  /** Runs the release, then exits: 0 when it completed, 1 when it did not. */
  trigger(reason: string): void;
}

/**
 * Ends the process after flushing stderr.
 *
 * `process.exit` drops stderr writes that are still queued (a pipe on Windows is
 * asynchronous), and the last diagnostic before an exit is usually the only account
 * of why the code is non-zero. An empty write's callback runs after the queue
 * drained; a synchronous throw or a callback that never fires still exits, so the
 * process can neither hang nor lose the failure silently.
 */
export function flushStderrAndExit(code: number): void {
  let exited = false;
  const exit = (): void => {
    if (exited) {
      return;
    }
    exited = true;
    process.exit(code);
  };
  try {
    process.stderr.write('', exit);
  } catch {
    exit();
  }
}

/** A protocol object whose own close can be observed. */
export interface ProtocolCloseHook {
  onclose?: (() => void) | undefined;
}

/**
 * Hooks the protocol's own close, so a vanished client still releases everything.
 *
 * It must be installed on the protocol object itself, not on the transport: the
 * SDK's `connect()` assigns `transport.onclose` for its own bookkeeping and would
 * replace a handler set there beforehand.
 */
export function hookProtocolClose(
  protocol: ProtocolCloseHook,
  controller: ShutdownController,
  reason = 'the MCP transport closed',
): void {
  protocol.onclose = () => {
    controller.trigger(reason);
  };
}

/** Builds one controller. */
export function createShutdownController(options: ShutdownControllerOptions): ShutdownController {
  let failed = false;
  let shuttingDown: Promise<void> | null = null;
  let exited = false;

  /** Exits once, whichever caller asked last. */
  const exitOnce = (): void => {
    if (exited) {
      return;
    }
    exited = true;
    options.exit(failed ? 1 : 0);
  };

  const shutdown = (reason: string): Promise<void> => {
    shuttingDown ??= (async () => {
      options.log('info', `shutting down: ${reason}`);
      try {
        await options.release();
      } catch (error) {
        failed = true;
        const cause = error instanceof Error ? error.message : 'an unknown failure';
        options.log('error', `shutdown incomplete: ${cause}`);
      }
    })();
    return shuttingDown;
  };

  return {
    get failed(): boolean {
      return failed;
    },
    shutdown,
    trigger(reason: string): void {
      void shutdown(reason).then(exitOnce);
    },
  };
}
