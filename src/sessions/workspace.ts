/**
 * Workspace policy: the only gate between a requested path and a child process'
 * working directory.
 *
 * Rules are `docs/security.md` §5.1, quoted here as they are enforced:
 *
 * - a requested path MUST be absolute, non-empty, and free of NUL bytes;
 * - it MUST resolve via `realpath`, so a symlink is resolved before the
 *   containment check and cannot escape an allowed root;
 * - the resolved path MUST equal an allowed root or be its descendant, compared
 *   on path-segment boundaries rather than by string prefix;
 * - the checks run for every path, at every session creation, and are never
 *   cached across filesystem changes;
 * - an empty allow-list opens nothing: the plane fails closed.
 */
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, sep } from 'node:path';

import { SessionError } from './errors.js';

/** Longest path fragment a diagnostic repeats back to the caller. */
const MAX_DESCRIBED_PATH_CHARS = 200;

/**
 * Renders a path for a diagnostic: quoted and escaped, so control bytes never
 * reach a log line, and bounded, so a hostile argument cannot inflate one.
 */
function describe(value: unknown): string {
  const text =
    typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value));
  return text.length > MAX_DESCRIBED_PATH_CHARS
    ? `${text.slice(0, MAX_DESCRIBED_PATH_CHARS)}…`
    : text;
}

/**
 * Shape check every path-bearing call performs before touching the filesystem
 * (`docs/security.md:170`): absolute, non-empty, no NUL byte. Relative paths are
 * never resolved against the server's own working directory.
 */
export function assertWorkspacePath(requested: string): string {
  if (typeof requested !== 'string' || requested.length === 0) {
    throw new SessionError({
      code: 'invalid_workspace_path',
      message: 'the workspace path must be a non-empty absolute path',
    });
  }
  if (requested.includes('\u0000')) {
    throw new SessionError({
      code: 'invalid_workspace_path',
      message: 'the workspace path contains a NUL byte',
    });
  }
  if (!isAbsolute(requested)) {
    throw new SessionError({
      code: 'invalid_workspace_path',
      message: `the workspace path must be absolute: ${describe(requested)}`,
    });
  }
  return requested;
}

/**
 * Resolves one requested path to the directory a child would run in.
 *
 * The directory MUST already exist; nothing is created, cloned, or repaired
 * (`docs/security.md:174`).
 */
export async function canonicalizeWorkspace(requested: string): Promise<string> {
  const candidate = assertWorkspacePath(requested);

  let resolved: string;
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    resolved = await realpath(candidate);
    stats = await stat(resolved);
  } catch (cause) {
    throw new SessionError({
      code: 'workspace_not_found',
      message: `the workspace path does not resolve: ${describe(candidate)}`,
      cause,
    });
  }

  if (!stats.isDirectory()) {
    throw new SessionError({
      code: 'workspace_not_a_directory',
      message: `the workspace path is not a directory: ${describe(resolved)}`,
    });
  }
  return resolved;
}

/**
 * True when `candidate` is `root` itself or one of its descendants, compared per
 * path segment so `/repo` never contains `/repo-secrets`.
 */
export function isWithinRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Canonicalizes the configured allow-list once, at session-manager open time.
 *
 * A root that cannot be resolved is a configuration failure, not a warning
 * (`docs/security.md:167`), and an empty list is refused rather than defaulted
 * to anything (`docs/security.md:168`).
 */
export async function resolveWorkspaceRoots(roots: readonly string[]): Promise<readonly string[]> {
  if (roots.length === 0) {
    throw new SessionError({
      code: 'workspace_root_required',
      message: 'no workspace may be opened: GENTLE_MCP_WORKSPACE_ROOTS is empty',
    });
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (
      typeof root !== 'string' ||
      root.length === 0 ||
      root.includes('\u0000') ||
      !isAbsolute(root)
    ) {
      throw new SessionError({
        code: 'workspace_root_invalid',
        message: `the configured workspace root must be an absolute path: ${describe(root)}`,
      });
    }

    let canonical: string;
    let stats: Awaited<ReturnType<typeof stat>>;
    try {
      canonical = await realpath(root);
      stats = await stat(canonical);
    } catch (cause) {
      throw new SessionError({
        code: 'workspace_root_invalid',
        message: `the configured workspace root does not resolve: ${describe(root)}`,
        cause,
      });
    }

    if (!stats.isDirectory()) {
      throw new SessionError({
        code: 'workspace_root_invalid',
        message: `the configured workspace root is not a directory: ${describe(root)}`,
      });
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    resolved.push(canonical);
  }
  return resolved;
}

/**
 * The full gate used by session creation: shape, allow-list, canonicalization,
 * containment (`docs/security.md:169-175`).
 *
 * `roots` are already canonical (`resolveWorkspaceRoots`), and the returned path
 * is what the child runs in, so the caller never sees an unresolved path.
 */
export async function resolveAllowedWorkspace(
  requested: string,
  roots: readonly string[],
): Promise<string> {
  assertWorkspacePath(requested);
  if (roots.length === 0) {
    throw new SessionError({
      code: 'workspace_root_required',
      message: 'no workspace may be opened: GENTLE_MCP_WORKSPACE_ROOTS is empty',
    });
  }

  const resolved = await canonicalizeWorkspace(requested);
  if (!roots.some((root) => isWithinRoot(root, resolved))) {
    throw new SessionError({
      code: 'workspace_not_allowed',
      message: `the workspace path is outside every allowed root: ${describe(resolved)}`,
    });
  }
  return resolved;
}
