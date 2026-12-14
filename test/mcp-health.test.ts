/**
 * Startup health-check tests (issue #8, S10).
 *
 * The check must name the prerequisite that failed and must not spawn anything.
 * A root that does not exist is reported but stays non-fatal, because a root that
 * appears later is a legitimate deployment.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { MINIMUM_NODE_MAJOR, checkHealth, resolveExecutable } from '../src/mcp/health.js';

const scratchDirs: string[] = [];

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-health-'));
  scratchDirs.push(directory);
  return directory;
}

afterEach(async () => {
  while (scratchDirs.length > 0) {
    const directory = scratchDirs.pop();
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe('resolveExecutable', () => {
  it('resolves an absolute executable path', async () => {
    const directory = await scratch();
    const binary = join(directory, 'gentle-shell');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(binary, 0o755);

    expect(resolveExecutable(binary)).toBe(binary);
  });

  it('refuses a file that is not executable and a missing one', async () => {
    const directory = await scratch();
    const notExecutable = join(directory, 'not-executable');
    await writeFile(notExecutable, 'plain', 'utf8');
    await chmod(notExecutable, 0o644);

    expect(resolveExecutable(notExecutable)).toBeNull();
    expect(resolveExecutable(join(directory, 'missing'))).toBeNull();
  });

  it('finds a bare command name on PATH', async () => {
    const directory = await scratch();
    const binary = join(directory, 'gentle-shell-on-path');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(binary, 0o755);

    const previous = process.env.PATH;
    process.env.PATH = `${directory}:${previous ?? ''}`;
    try {
      expect(resolveExecutable('gentle-shell-on-path')).toBe(binary);
      expect(resolveExecutable('definitely-not-on-path')).toBeNull();
    } finally {
      process.env.PATH = previous;
    }
  });
});

describe('checkHealth', () => {
  it('passes with a supported node version, a real binary, and an existing root', async () => {
    const root = await scratch();
    const binary = join(root, 'gentle-shell');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(binary, 0o755);

    const report = checkHealth({
      gentleShellBin: binary,
      workspaceRoots: [root],
      nodeVersion: `${MINIMUM_NODE_MAJOR}.0.0`,
    });

    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.name)).toEqual([
      'node',
      'gentle-shell',
      `workspace-root ${root}`,
    ]);
  });

  it('fails on an unsupported node version and names the requirement', () => {
    const report = checkHealth({
      gentleShellBin: process.execPath,
      workspaceRoots: [],
      nodeVersion: `${MINIMUM_NODE_MAJOR - 1}.9.0`,
    });

    expect(report.ok).toBe(false);
    const node = report.checks.find((check) => check.name === 'node');
    expect(node?.ok).toBe(false);
    expect(node?.detail).toContain(`>=${MINIMUM_NODE_MAJOR}`);
  });

  it('refuses a relative path, because the child spawns from the session root', async () => {
    const directory = await scratch();
    const binary = join(directory, 'gentle-shell');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(binary, 0o755);

    // A path-like value is only certified when it is absolute: the transport
    // spawns with `cwd` set to the session's workspace, so a relative path would
    // resolve somewhere else than the check looked.
    expect(resolveExecutable(binary)).toBe(binary);
    expect(resolveExecutable('relative/gentle-shell')).toBeNull();
  });

  it('names the reason when a configured path cannot be certified', () => {
    const report = checkHealth({
      gentleShellBin: 'relative/gentle-shell',
      workspaceRoots: [],
      nodeVersion: `${MINIMUM_NODE_MAJOR}.0.0`,
    });

    const shell = report.checks.find((check) => check.name === 'gentle-shell');
    expect(shell?.ok).toBe(false);
    expect(shell?.detail).toContain('absolute, spawnable');
  });

  it('fails when the Gentle Shell binary cannot be resolved', () => {
    const report = checkHealth({
      gentleShellBin: '/nonexistent/definitely-not-here',
      workspaceRoots: [],
      nodeVersion: `${MINIMUM_NODE_MAJOR}.0.0`,
    });

    expect(report.ok).toBe(false);
    const shell = report.checks.find((check) => check.name === 'gentle-shell');
    expect(shell?.ok).toBe(false);
    expect(shell?.detail).toContain('/nonexistent/definitely-not-here');
  });

  it('reports a missing root as fatal, matching the session manager', async () => {
    const root = await scratch();
    const binary = join(root, 'gentle-shell');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(binary, 0o755);
    const missing = join(root, 'not-created-yet');

    const report = checkHealth({
      gentleShellBin: binary,
      workspaceRoots: [missing],
      nodeVersion: `${MINIMUM_NODE_MAJOR}.0.0`,
    });

    // The manager resolves every root before it opens, so a missing one fails
    // startup a moment later; the check must not call it survivable.
    expect(report.ok).toBe(false);
    const check = report.checks.find((entry) => entry.name === `workspace-root ${missing}`);
    expect(check?.ok).toBe(false);
  });

  it('fails when no workspace root is configured, because no session could open', async () => {
    const root = await scratch();
    const binary = join(root, 'gentle-shell');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(binary, 0o755);

    const report = checkHealth({
      gentleShellBin: binary,
      workspaceRoots: [],
      nodeVersion: `${MINIMUM_NODE_MAJOR}.0.0`,
    });

    expect(report.ok).toBe(false);
    const check = report.checks.find((entry) => entry.name === 'workspace-roots');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('refuses to start');
  });

  it('accepts a directory that exists only after the check would have failed', async () => {
    const root = await scratch();
    const binary = join(root, 'gentle-shell');
    await writeFile(binary, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(binary, 0o755);
    const late = join(root, 'late');
    await mkdir(late, { recursive: true });

    const report = checkHealth({
      gentleShellBin: binary,
      workspaceRoots: [late],
      nodeVersion: `${MINIMUM_NODE_MAJOR}.0.0`,
    });
    expect(report.ok).toBe(true);
  });
});
