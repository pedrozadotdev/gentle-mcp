/**
 * Startup health check (issue #8, S10).
 *
 * The server refuses to start when the configuration it was handed cannot work,
 * and names every check it made so the operator does not have to guess which
 * prerequisite failed. Nothing here spawns a child: a health check must not have
 * the side effects of a session.
 *
 * Every check is fatal, because that is what the next line does: the session
 * manager resolves every workspace root before it opens, so a root that is absent
 * here fails startup a moment later. A check that reported itself as survivable
 * would contradict the outcome the operator is about to see.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

import { describeArgument } from './describe.js';

/** One prerequisite and what was observed about it. */
export interface HealthCheck {
  /** The prerequisite that was checked, such as `gentle-shell` or a root path. */
  readonly name: string;
  readonly ok: boolean;
  /** One sentence naming what was observed. Never contains a secret. */
  readonly detail: string;
}

/** The whole startup check. */
export interface HealthReport {
  /** True when every check passed. */
  readonly ok: boolean;
  readonly checks: readonly HealthCheck[];
}

/** What to check. */
export interface HealthCheckOptions {
  /** The configured Gentle Shell executable, a path or a bare command name. */
  readonly gentleShellBin: string;
  /** The configured workspace roots. */
  readonly workspaceRoots: readonly string[];
  /** The Node major version, defaulting to the running process. */
  readonly nodeVersion?: string;
}

/** The oldest Node major this package supports, matching `engines`. */
export const MINIMUM_NODE_MAJOR = 22;

/** True when the path exists, is a regular file, and is executable. */
function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves a configured executable to a concrete path.
 *
 * Only a file this process can actually spawn is certified. A path-like value must
 * therefore be absolute — the child is spawned with `cwd` set to the session's
 * workspace root, so a relative path would resolve somewhere else — and on Windows
 * it must carry a spawnable image suffix, because a batch shim cannot be executed
 * with `shell: false`. A bare command name is searched on `PATH`, which is what
 * spawning it later would do.
 */
export function resolveExecutable(bin: string): string | null {
  if (isPathLike(bin)) {
    if (!isAbsolute(bin) || !hasSpawnableSuffix(bin)) {
      return null;
    }
    return isExecutableFile(bin) ? bin : null;
  }
  const searchPath = process.env.PATH ?? '';
  const names = candidateNames(bin);
  for (const directory of searchPath.split(delimiter)) {
    // A relative entry would resolve against this server's working directory,
    // while the child is spawned with `cwd` set to its workspace root. The
    // workspace may not hold what this process can see, so only an absolute entry
    // can certify a binary the spawn will actually find.
    if (directory === '' || !isAbsolute(directory)) {
      continue;
    }
    for (const name of names) {
      const candidate = join(directory, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/** True for a value that names a path rather than a bare command. */
function isPathLike(bin: string): boolean {
  return isAbsolute(bin) || bin.includes('/') || bin.includes('\\');
}

/**
 * Whether this platform can execute a file with that name without a shell.
 *
 * On POSIX every name is a candidate; on Windows only PE and COM images are, since
 * Node refuses to spawn a `.cmd`/`.bat` shim when `shell` is false.
 */
function hasSpawnableSuffix(bin: string): boolean {
  if (process.platform !== 'win32') {
    return true;
  }
  const lower = bin.toLowerCase();
  return lower.endsWith('.exe') || lower.endsWith('.com');
}

/**
 * The file-name suffixes a bare command may carry on this platform.
 *
 * Windows batch shims (`.cmd`, `.bat`) are deliberately excluded: the child is
 * spawned with `shell: false`, and Node cannot execute a batch file that way, so
 * resolving one would certify a binary that fails on its first spawn — exactly the
 * false positive this check exists to prevent.
 */
function executableSuffixes(): readonly string[] {
  if (process.platform !== 'win32') {
    return [];
  }
  const spawnable = new Set(['.exe', '.com']);
  const extensions = (process.env.PATHEXT ?? '.EXE;.COM')
    .split(';')
    .map((extension) => extension.toLowerCase())
    .filter((extension) => spawnable.has(extension));
  return extensions.length === 0 ? ['.exe'] : extensions;
}

/**
 * The names to try for a bare command, most specific first.
 *
 * When the platform has spawnable suffixes, a bare name is tried only with them:
 * falling back to the bare name would re-admit a `.cmd`/`.bat` shim that the
 * suffix filter just excluded, and a batch file cannot be spawned without a shell.
 */
function candidateNames(bin: string): readonly string[] {
  const suffixes = executableSuffixes();
  if (suffixes.some((suffix) => bin.toLowerCase().endsWith(suffix))) {
    return [bin];
  }
  return suffixes.length === 0 ? [bin] : suffixes.map((suffix) => `${bin}${suffix}`);
}

/** Runs every startup check and reports the outcome. */
export function checkHealth(options: HealthCheckOptions): HealthReport {
  const checks: HealthCheck[] = [];

  const nodeVersion = options.nodeVersion ?? process.versions.node;
  // A caller may forward `process.version`, which carries a `v` prefix.
  const bareVersion = nodeVersion.startsWith('v') ? nodeVersion.slice(1) : nodeVersion;
  // A version always has at least one segment, but `noUncheckedIndexedAccess`
  // types the index as possibly absent, so the fallback keeps the parse total.
  const nodeMajor = Number.parseInt(bareVersion.split('.')[0] ?? '', 10);
  const nodeOk = Number.isInteger(nodeMajor) && nodeMajor >= MINIMUM_NODE_MAJOR;
  checks.push({
    name: 'node',
    ok: nodeOk,
    detail: nodeOk
      ? `node ${nodeVersion} satisfies the >=${MINIMUM_NODE_MAJOR} requirement`
      : `node ${nodeVersion} does not satisfy the >=${MINIMUM_NODE_MAJOR} requirement`,
  });

  const resolved = resolveExecutable(options.gentleShellBin);
  checks.push({
    name: 'gentle-shell',
    ok: resolved !== null,
    detail:
      resolved === null
        ? `the configured Gentle Shell executable was not resolved to an absolute, spawnable file: ${describeArgument(options.gentleShellBin)}`
        : `resolved the Gentle Shell executable to ${describeArgument(resolved)}`,
  });

  if (options.workspaceRoots.length === 0) {
    checks.push({
      name: 'workspace-roots',
      ok: false,
      detail:
        'no workspace roots are configured, so no session could ever be opened and the session manager refuses to start',
    });
  }

  for (const root of options.workspaceRoots) {
    let directory = false;
    try {
      directory = statSync(root).isDirectory();
    } catch {
      // A missing or unreadable root is reported as one that is not a directory.
    }
    checks.push({
      name: `workspace-root ${describeArgument(root)}`,
      ok: directory,
      // Fatal, because the session manager resolves every root before it opens:
      // a root that does not exist here would fail startup one line later with a
      // stack trace, so reporting it as survivable would contradict the outcome.
      detail: directory
        ? 'the workspace root exists and is a directory'
        : 'the workspace root does not exist or is not a directory',
    });
  }

  return { ok: checks.every((check) => check.ok), checks };
}
