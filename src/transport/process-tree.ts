/**
 * Platform-safe child tree termination (issue #11).
 *
 * POSIX signals a detached child's process group with a negative pid; Windows
 * has no process groups, so a process tree is terminated with the system
 * `taskkill.exe` spawned directly (never through a shell). Both paths fall back
 * to the direct child handle when the tree mechanism is unavailable, because
 * reporting no delivery attempt would hide a live child.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';

/** What a termination request should target for one child. */
export type TerminationPlan =
  | { readonly kind: 'posix_group'; readonly pid: number }
  | {
      readonly kind: 'windows_tree';
      readonly pid: number;
      readonly executable: string;
      readonly args: readonly string[];
    }
  | { readonly kind: 'direct' };

/** Minimal child shape a termination call needs. */
export interface SignalableChild {
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
}

/** How one signal is delivered to the tree. */
export type SpawnProcess = (
  executable: string,
  args: readonly string[],
  options: {
    readonly shell: false;
    readonly stdio: 'ignore';
    readonly windowsHide: boolean;
  },
) => ChildProcess;

/** Options that affect whether tree-level termination is attributable. */
export interface TerminationPlanOptions {
  /** Host environment, used to resolve the Windows system taskkill path. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /**
   * False when the child came from an injected spawn seam or otherwise cannot
   * be proven to lead a tree; tree-level signalling is then never attempted.
   */
  readonly treeAllowed?: boolean;
}

/**
 * Resolves `%SystemRoot%\System32\taskkill.exe` without relying on PATH.
 *
 * Returns null when no absolute SystemRoot is available so the caller falls
 * back to the direct child handle instead of invoking a PATH-resolved
 * executable.
 */
function windowsTaskkill(environment: Readonly<Record<string, string | undefined>>): string | null {
  for (const [name, value] of Object.entries(environment)) {
    if (
      name.toUpperCase() === 'SYSTEMROOT' &&
      typeof value === 'string' &&
      value !== '' &&
      win32.isAbsolute(value)
    ) {
      return win32.join(value, 'System32', 'taskkill.exe');
    }
  }
  return null;
}

/**
 * Decides which mechanism terminates a child tree on a platform.
 *
 * Windows uses the tree-aware system taskkill only when the child is
 * attributable (`treeAllowed` defaults true); POSIX uses the process group only
 * when the transport detached the child into its own group; every other case
 * uses the direct child handle.
 */
export function planTermination(
  platform: NodeJS.Platform,
  processGroup: boolean,
  pid: number | undefined,
  options: TerminationPlanOptions = {},
): TerminationPlan {
  const treeAllowed = options.treeAllowed ?? true;
  if (platform === 'win32' && treeAllowed && pid !== undefined && pid > 0) {
    const executable = windowsTaskkill(options.environment ?? {});
    if (executable !== null) {
      return {
        kind: 'windows_tree',
        pid,
        executable,
        args: ['/PID', String(pid), '/T', '/F'],
      };
    }
  }
  if (platform !== 'win32' && treeAllowed && processGroup && pid !== undefined && pid > 0) {
    return { kind: 'posix_group', pid };
  }
  return { kind: 'direct' };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Falls back to the direct child handle, reporting both refusal shapes. */
function fallbackToChild(
  child: SignalableChild,
  signal: NodeJS.Signals,
  onError: (message: string) => void,
): boolean {
  try {
    if (child.kill(signal)) {
      return true;
    }
    onError(`the child did not accept ${signal} on its direct handle`);
  } catch (error) {
    onError(`could not send ${signal} to the child: ${describeError(error)}`);
  }
  return false;
}

/**
 * Delivers `signal` according to `plan`.
 *
 * Returns true when a delivery attempt succeeded. A failed group or taskkill
 * attempt falls back to the direct child handle so a refusal is reported
 * honestly instead of claiming an exit that never happened.
 */
export function sendTerminationSignal(
  child: SignalableChild,
  signal: NodeJS.Signals,
  plan: TerminationPlan,
  onError: (message: string) => void = () => {
    // No sink by default: the caller owns diagnostics.
  },
  spawnProcess: SpawnProcess = spawn,
): boolean {
  if (plan.kind === 'posix_group') {
    try {
      process.kill(-plan.pid, signal);
      return true;
    } catch (error) {
      onError(`could not signal the child's group: ${describeError(error)}`);
    }
    return fallbackToChild(child, signal, onError);
  }

  if (plan.kind === 'windows_tree') {
    let fellBack = false;
    const fallback = (reason: string): void => {
      if (fellBack) return;
      fellBack = true;
      onError(reason);
      fallbackToChild(child, signal, onError);
    };
    try {
      const killer = spawnProcess(plan.executable, [...plan.args], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', (error: Error) => {
        fallback(`could not run taskkill for the child tree: ${error.message}`);
      });
      killer.on('close', (code: number | null, closeSignal: NodeJS.Signals | null) => {
        if (code !== 0) {
          const detail = closeSignal === null ? `code ${String(code)}` : `signal ${closeSignal}`;
          fallback(`taskkill for the child tree failed with ${detail}`);
        }
      });
      killer.unref();
      return true;
    } catch (error) {
      onError(`could not start taskkill for the child tree: ${describeError(error)}`);
    }
    return fallbackToChild(child, signal, onError);
  }

  return fallbackToChild(child, signal, onError);
}
