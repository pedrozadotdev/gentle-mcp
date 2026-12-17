/**
 * `gentle-shell --version --json` probe, run before every session's child is
 * spawned (`docs/architecture.md:566`).
 *
 * The verdict is `src/compat.ts`'s, unchanged: this module only executes the
 * probe, bounds it, and refuses to turn a failure into a compatible answer
 * (`docs/architecture.md:558`). It never uses a shell and never interpolates a
 * caller's string into argv (`docs/security.md` §5.3).
 */
import { spawn } from 'node:child_process';

import { checkCompatibility, type CompatibilityResult } from '../compat.js';
import { buildChildEnvironment } from '../config.js';
import {
  planTermination,
  sendTerminationSignal,
  type SpawnFunction,
  type SpawnOptionsShape,
} from '../transport/index.js';

/** The only accepted probe (`docs/architecture.md:547`). */
export const PROBE_ARGS = ['--version', '--json'] as const;

/** How long the probe may take before it is killed and reported as failed. */
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/** How much stdout the probe may write before the payload is rejected. */
export const DEFAULT_PROBE_MAX_OUTPUT_BYTES = 64 * 1024;

/** Why a probe could not produce a verdict at all. */
export type VersionProbeFailureCode =
  | 'binary_missing'
  | 'probe_spawn_failed'
  | 'probe_timeout'
  | 'probe_output_too_large'
  | 'probe_exit';

/**
 * A verdict to gate a spawn on, or the reason no verdict exists.
 *
 * `verdict` is never synthesized: `unknown` stays unknown and blocks a spawn the
 * same way `incompatible` does.
 */
export type VersionProbeResult =
  | { readonly kind: 'verdict'; readonly verdict: CompatibilityResult }
  | { readonly kind: 'failed'; readonly code: VersionProbeFailureCode; readonly reason: string };

/** Construction input for {@link probeShellVersion}. */
export interface VersionProbeOptions {
  /** `GENTLE_SHELL_BIN`: an executable name resolved on `PATH`, or a path. */
  readonly executable: string;
  /**
   * Additional host environment entries merged over `process.env` and filtered
   * through the child allow-list; the probe is not an RPC child, so it receives
   * no interactive-host capability flag.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Spawns the probe; the default is `node:child_process`, tests pass a fake. */
  readonly spawn?: SpawnFunction;
}

/** Injection seam for the session manager (tests supply a stub verdict). */
export type VersionProbe = (options: VersionProbeOptions) => Promise<VersionProbeResult>;

const defaultSpawn: SpawnFunction = (executable, args, options) =>
  spawn(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: [...options.stdio],
    detached: options.detached,
    shell: false,
  });

/** Kills the probe tree on timeout or output overflow, POSIX group or Windows tree. */
function killProbe(
  child: ReturnType<SpawnFunction>,
  processGroup: boolean,
  treeAllowed: boolean,
): void {
  const plan = planTermination(process.platform, processGroup, child.pid, {
    environment: process.env,
    treeAllowed,
  });
  sendTerminationSignal(child, 'SIGKILL', plan);
}

/** Prints what happened with a bounded stderr tail, without repeating the payload. */
function describeFailure(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) return `signal ${signal}`;
  return `code ${code === null ? 'unknown' : code}`;
}

/**
 * Runs the probe once and resolves with a verdict or a typed failure.
 *
 * Never rejects: a caller branches on `kind`, so a spawn error, a timeout, a
 * non-zero exit, and an oversized payload are all reported instead of thrown.
 * The child's stdin is closed immediately and its stdout is the only payload
 * source — stderr is never read into a verdict.
 */
export async function probeShellVersion(options: VersionProbeOptions): Promise<VersionProbeResult> {
  const { executable } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_PROBE_MAX_OUTPUT_BYTES;
  const spawnChild = options.spawn ?? defaultSpawn;
  // An injected spawn seam is unattributable: it cannot be proven to lead the
  // process group or tree, so it only receives direct-child signalling on any
  // platform (matching ProcessTransport).
  const treeAllowed = options.spawn === undefined;
  const useProcessGroup = treeAllowed && process.platform !== 'win32';
  const spawnOptions: SpawnOptionsShape = {
    cwd: options.cwd ?? process.cwd(),
    env: buildChildEnvironment({ ...process.env, ...options.env }, { interactiveHost: false }),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: useProcessGroup,
    shell: false,
  };

  return new Promise<VersionProbeResult>((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;

    const finish = (result: VersionProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child: ReturnType<SpawnFunction>;
    try {
      child = spawnChild(executable, PROBE_ARGS, spawnOptions);
    } catch (cause) {
      resolve({
        kind: 'failed',
        code: 'probe_spawn_failed',
        reason: `could not start ${executable}: ${describeFailure(cause)}`,
      });
      return;
    }

    const timer = setTimeout(() => {
      killProbe(child, useProcessGroup, treeAllowed);
      finish({
        kind: 'failed',
        code: 'probe_timeout',
        reason: `the version probe did not finish within ${timeoutMs} ms`,
      });
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        killProbe(child, useProcessGroup, treeAllowed);
        finish({
          kind: 'failed',
          code: 'probe_output_too_large',
          reason: `the version probe wrote more than ${maxOutputBytes} bytes to stdout`,
        });
        return;
      }
      chunks.push(chunk);
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      const missing = error.code === 'ENOENT';
      finish({
        kind: 'failed',
        code: missing ? 'binary_missing' : 'probe_spawn_failed',
        reason: `could not start ${executable}: ${describeFailure(error)}`,
      });
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        finish({
          kind: 'failed',
          code: 'probe_exit',
          reason: `the version probe exited with ${describeExit(code, signal)}`,
        });
        return;
      }
      finish({
        kind: 'verdict',
        verdict: checkCompatibility(Buffer.concat(chunks).toString('utf8')),
      });
    });

    // The probe never reads stdin; closing it keeps a child that waits on EOF
    // from outliving the timeout.
    child.stdin?.end();
  });
}
