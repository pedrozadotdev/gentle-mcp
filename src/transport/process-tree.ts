/**
 * Platform-safe child tree termination (issue #11).
 *
 * POSIX signals a detached child's process group with a negative pid; Windows
 * has no process groups, so a process tree is terminated with `taskkill /T /F`
 * spawned directly (never through a shell). Both paths fell back to the direct
 * child handle when the tree mechanism is unavailable, because reporting no
 * delivery attempt would hide a live child.
 */
import { spawn, type ChildProcess } from 'node:child_process';

/** What a termination request should target for one child. */
export type TerminationPlan =
  | { readonly kind: 'posix_group'; readonly pid: number }
  | {
      readonly kind: 'windows_tree';
      readonly pid: number;
      readonly executable: 'taskkill';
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

/**
 * Decides which mechanism terminates a child tree on a platform.
 *
 * Windows always uses the tree-aware taskkill; POSIX uses the process group
 * only when the transport detached the child into its own group, and every
 * other case uses the direct child handle.
 */
export function planTermination(
  platform: NodeJS.Platform,
  processGroup: boolean,
  pid: number | undefined,
): TerminationPlan {
  if (platform === 'win32' && pid !== undefined && pid > 0) {
    return {
      kind: 'windows_tree',
      pid,
      executable: 'taskkill',
      args: ['/PID', String(pid), '/T', '/F'],
    };
  }
  if (platform !== 'win32' && processGroup && pid !== undefined && pid > 0) {
    return { kind: 'posix_group', pid };
  }
  return { kind: 'direct' };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  } else if (plan.kind === 'windows_tree') {
    try {
      const killer = spawnProcess(plan.executable, [...plan.args], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', (error: Error) => {
        onError(`could not run taskkill for the child tree: ${error.message}`);
        try {
          child.kill(signal);
        } catch (fallbackError) {
          onError(`could not send ${signal} to the child: ${describeError(fallbackError)}`);
        }
      });
      killer.unref();
      return true;
    } catch (error) {
      onError(`could not start taskkill for the child tree: ${describeError(error)}`);
    }
  }

  try {
    return child.kill(signal);
  } catch (error) {
    onError(`could not send ${signal} to the child: ${describeError(error)}`);
    return false;
  }
}
