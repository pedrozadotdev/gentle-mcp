import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { SessionError } from '../src/sessions/errors.js';
import {
  assertWorkspacePath,
  canonicalizeWorkspace,
  isWithinRoot,
  resolveAllowedWorkspace,
  resolveWorkspaceRoots,
} from '../src/sessions/workspace.js';

const created: string[] = [];
const isPosix = process.platform !== 'win32';

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-workspace-'));
  created.push(directory);
  return realpath(directory);
}

/** Builds `<scratch>/root/{inside}`, `<scratch>/outside` and returns their canonical paths. */
async function roots(): Promise<{ root: string; inside: string; outside: string }> {
  const base = await scratch();
  const root = join(base, 'root');
  const inside = join(root, 'inside');
  const outside = join(base, 'outside');
  await mkdir(inside, { recursive: true });
  await mkdir(outside, { recursive: true });
  return { root, inside, outside };
}

function capture(error: unknown): SessionError {
  expect(error).toBeInstanceOf(SessionError);
  return error as SessionError;
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<SessionError> {
  const error = await promise.then(
    () => {
      throw new Error('the call resolved but a rejection was expected');
    },
    (reason: unknown) => capture(reason),
  );
  expect(error.name).toBe('SessionError');
  expect(error.code).toBe(code);
  return error;
}

afterEach(async () => {
  const directories = created.splice(0);
  await Promise.all(
    directories.map(async (directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('isWithinRoot', () => {
  it('accepts the root itself and its descendants', () => {
    expect(isWithinRoot('/a/b', '/a/b')).toBe(true);
    expect(isWithinRoot('/a/b', '/a/b/c')).toBe(true);
    expect(isWithinRoot('/a/b', '/a/b/c/d')).toBe(true);
  });

  it('rejects a sibling that only shares a string prefix', () => {
    expect(isWithinRoot('/a/b', '/a/bc')).toBe(false);
    expect(isWithinRoot('/a/b', '/a')).toBe(false);
  });
});

describe('assertWorkspacePath', () => {
  it('returns an absolute path unchanged', () => {
    expect(assertWorkspacePath('/a/b/c')).toBe('/a/b/c');
  });

  it('rejects a relative path', () => {
    expect(() => assertWorkspacePath('docs/repo')).toThrow(SessionError);
    try {
      assertWorkspacePath('docs/repo');
    } catch (error) {
      expect(capture(error).code).toBe('invalid_workspace_path');
      expect(capture(error).message).toBe(
        'the workspace path must be absolute: "docs/repo" [invalid_workspace_path]',
      );
    }
  });

  it('rejects an empty or non-string value', () => {
    for (const value of ['', undefined, null, 42]) {
      expect(() => assertWorkspacePath(value as unknown as string)).toThrow(SessionError);
      try {
        assertWorkspacePath(value as unknown as string);
      } catch (error) {
        expect(capture(error).code).toBe('invalid_workspace_path');
        expect(capture(error).message).toBe(
          'the workspace path must be a non-empty absolute path [invalid_workspace_path]',
        );
      }
    }
  });

  it('rejects a whitespace-only value as relative rather than trimming it', () => {
    expect(() => assertWorkspacePath('   ')).toThrow(SessionError);
    try {
      assertWorkspacePath('   ');
    } catch (error) {
      expect(capture(error).code).toBe('invalid_workspace_path');
      expect(capture(error).message).toBe(
        'the workspace path must be absolute: "   " [invalid_workspace_path]',
      );
    }
  });

  it('rejects a NUL byte without embedding it in the message', () => {
    try {
      assertWorkspacePath('/a/b\u0000/c');
      throw new Error('assertWorkspacePath did not throw');
    } catch (error) {
      const sessionError = capture(error);
      expect(sessionError.code).toBe('invalid_workspace_path');
      expect(sessionError.message).toBe(
        'the workspace path contains a NUL byte [invalid_workspace_path]',
      );
      expect(sessionError.message.includes('\u0000')).toBe(false);
    }
  });
});

describe('canonicalizeWorkspace', () => {
  it('returns the resolved path of an existing directory', async () => {
    const { inside } = await roots();
    await expect(canonicalizeWorkspace(inside)).resolves.toBe(inside);
  });

  it('rejects a path that does not exist', async () => {
    const { root } = await roots();
    const error = await rejectsWith(
      canonicalizeWorkspace(join(root, 'missing')),
      'workspace_not_found',
    );
    expect(error.message).toBe(
      `the workspace path does not resolve: "${join(root, 'missing')}" [workspace_not_found]`,
    );
  });

  it('rejects a file', async () => {
    const { root } = await roots();
    const file = join(root, 'file.txt');
    await writeFile(file, 'not a directory');
    const error = await rejectsWith(canonicalizeWorkspace(file), 'workspace_not_a_directory');
    expect(error.message).toBe(
      `the workspace path is not a directory: "${file}" [workspace_not_a_directory]`,
    );
  });
});

describe('resolveWorkspaceRoots', () => {
  it('canonicalizes, deduplicates, and preserves order', async () => {
    const { root, inside } = await roots();
    const link = join(await scratch(), 'root-link');
    if (isPosix) await symlink(root, link);

    const rootsList = await resolveWorkspaceRoots(isPosix ? [link, inside, root] : [inside, root]);
    expect(rootsList).toEqual([root, inside]);
  });

  it('fails closed when no root is configured', async () => {
    const error = await rejectsWith(resolveWorkspaceRoots([]), 'workspace_root_required');
    expect(error.message).toBe(
      'no workspace may be opened: GENTLE_MCP_WORKSPACE_ROOTS is empty [workspace_root_required]',
    );
  });

  it('rejects a relative root', async () => {
    const error = await rejectsWith(
      resolveWorkspaceRoots(['relative/root']),
      'workspace_root_invalid',
    );
    expect(error.message).toBe(
      'the configured workspace root must be an absolute path: "relative/root" [workspace_root_invalid]',
    );
  });

  it('rejects a root that does not resolve to a directory', async () => {
    const { root } = await roots();
    const missing = join(root, 'missing');
    const file = join(root, 'file.txt');
    await writeFile(file, 'not a directory');

    const notFound = await rejectsWith(resolveWorkspaceRoots([missing]), 'workspace_root_invalid');
    expect(notFound.message).toBe(
      `the configured workspace root does not resolve: "${missing}" [workspace_root_invalid]`,
    );

    const notDirectory = await rejectsWith(resolveWorkspaceRoots([file]), 'workspace_root_invalid');
    expect(notDirectory.message).toBe(
      `the configured workspace root is not a directory: "${file}" [workspace_root_invalid]`,
    );
  });
});

describe('resolveAllowedWorkspace', () => {
  it('accepts an allowed root and a descendant', async () => {
    const { root, inside } = await roots();
    await expect(resolveAllowedWorkspace(root, [root])).resolves.toBe(root);
    await expect(resolveAllowedWorkspace(inside, [root])).resolves.toBe(inside);
  });

  it('rejects a descendant of a sibling directory with a shared prefix', async () => {
    const base = await scratch();
    const root = join(base, 'repo');
    const sibling = join(base, 'repo-secrets');
    await mkdir(root);
    await mkdir(sibling);
    const error = await rejectsWith(
      resolveAllowedWorkspace(sibling, [root]),
      'workspace_not_allowed',
    );
    expect(error.message).toBe(
      `the workspace path is outside every allowed root: "${sibling}" [workspace_not_allowed]`,
    );
    await expect(resolveAllowedWorkspace(root, [root])).resolves.toBe(root);
  });

  it('rejects a literal .. traversal outside every root', async () => {
    const { root, outside } = await roots();
    // Built by hand, not with `join`: `join` normalizes the `..` away before the
    // policy ever sees it, and the literal form is what a caller can actually send.
    const traversal = `${root}${sep}..${sep}outside`;
    expect(traversal).toContain(`..${sep}`);

    await rejectsWith(resolveAllowedWorkspace(traversal, [root]), 'workspace_not_allowed');
    await expect(resolveAllowedWorkspace(traversal, [root, outside])).resolves.toBe(outside);
  });

  it('resolves a symlink before the containment check', async () => {
    const { root, outside } = await roots();
    const link = join(root, 'escape');
    await symlink(outside, link);
    const error = await rejectsWith(resolveAllowedWorkspace(link, [root]), 'workspace_not_allowed');
    expect(error.message).toBe(
      `the workspace path is outside every allowed root: "${outside}" [workspace_not_allowed]`,
    );
  });

  it('accepts a symlink that stays inside the root', async () => {
    const { root, inside } = await roots();
    const link = join(root, 'shortcut');
    await symlink(inside, link);
    await expect(resolveAllowedWorkspace(link, [root])).resolves.toBe(inside);
  });

  it('re-validates the filesystem on every call instead of caching a verdict', async () => {
    const { root, inside } = await roots();
    await expect(resolveAllowedWorkspace(inside, [root])).resolves.toBe(inside);
    await rm(inside, { recursive: true });
    await rejectsWith(resolveAllowedWorkspace(inside, [root]), 'workspace_not_found');
  });

  it('fails closed when the allow-list is empty even for an existing directory', async () => {
    const { inside } = await roots();
    await rejectsWith(resolveAllowedWorkspace(inside, []), 'workspace_root_required');
  });
});
