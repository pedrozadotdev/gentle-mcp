import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CompatibilityResult } from '../src/compat.js';
import type { SpawnFunction, SpawnOptionsShape } from '../src/transport/index.js';
import {
  DEFAULT_PROBE_MAX_OUTPUT_BYTES,
  DEFAULT_PROBE_TIMEOUT_MS,
  PROBE_ARGS,
  probeShellVersion,
  type VersionProbeOptions,
  type VersionProbeResult,
} from '../src/sessions/index.js';

const childProcessCalls = vi.hoisted(() => ({ spawn: [] as unknown[][] }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => {
      childProcessCalls.spawn.push(args);
      if (typeof args[0] === 'string' && args[0].toLowerCase().includes('taskkill')) {
        return { on: () => undefined, unref: () => undefined };
      }
      return (actual.spawn as (...spawnArgs: unknown[]) => unknown)(...args);
    },
  };
});

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-version-probe.mjs', import.meta.url));
const created: string[] = [];

/** Runs the Node fixture explicitly so the same script works on Windows too. */
const spawnNodeFixture: SpawnFunction = (executable, args, options) =>
  nodeSpawn(process.execPath, [executable, ...args], {
    ...options,
    stdio: [...options.stdio],
  });

async function probe(
  mode: string,
  overrides: Partial<VersionProbeOptions> = {},
): Promise<{ result: VersionProbeResult; argvFile: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-probe-'));
  created.push(directory);
  const argvFile = join(directory, 'argv.json');
  const result = await probeShellVersion({
    executable: FIXTURE,
    env: { ANTHROPIC_API_KEY: mode, OPENAI_API_KEY: argvFile },
    timeoutMs: 5_000,
    ...(process.platform === 'win32' ? { spawn: spawnNodeFixture } : {}),
    ...overrides,
  });
  return { result, argvFile };
}

function verdictOf(result: VersionProbeResult): CompatibilityResult {
  if (result.kind !== 'verdict') {
    throw new Error(`expected a verdict, received ${result.code}: ${result.reason}`);
  }
  return result.verdict;
}

function failureOf(result: VersionProbeResult): { code: string; reason: string } {
  if (result.kind !== 'failed') {
    throw new Error(`expected a failure, received ${JSON.stringify(result.verdict)}`);
  }
  return { code: result.code, reason: result.reason };
}

afterEach(async () => {
  childProcessCalls.spawn.splice(0);
  const directories = created.splice(0);
  await Promise.all(
    directories.map(async (directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('version probe public contract', () => {
  it('re-exports the probe arguments and defaults through the sessions barrel', () => {
    expect(PROBE_ARGS).toEqual(['--version', '--json']);
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_PROBE_MAX_OUTPUT_BYTES).toBe(64 * 1024);
  });
});

describe('probeShellVersion', () => {
  it('runs the exact --version --json probe and reports a compatible verdict', async () => {
    const { result, argvFile } = await probe('ok');

    expect(JSON.parse(await readFile(argvFile, 'utf8'))).toEqual(['--version', '--json']);
    expect(verdictOf(result)).toMatchObject({
      kind: 'compatible',
      code: 'supported',
      shellVersion: '5.3.0',
      piVersion: '1.10.0',
    });
  });

  it('reports an outdated shell as incompatible instead of usable', async () => {
    const { result } = await probe('old');
    expect(verdictOf(result)).toMatchObject({
      kind: 'incompatible',
      code: 'shell-too-old',
      shellVersion: '5.0.0',
    });
  });

  it('reports a null pi version as incompatible', async () => {
    const { result } = await probe('pi-null');
    expect(verdictOf(result)).toMatchObject({
      kind: 'incompatible',
      code: 'pi-missing',
      piVersion: null,
    });
  });

  it('reports unparseable output as unknown, never as compatible', async () => {
    const { result } = await probe('unparseable');
    expect(verdictOf(result)).toMatchObject({ kind: 'unknown', code: 'invalid-payload' });
  });

  it('reports empty output as unknown, never as compatible', async () => {
    const { result } = await probe('empty');
    expect(verdictOf(result)).toMatchObject({ kind: 'unknown', code: 'invalid-payload' });
  });

  it('reports a non-zero exit as a probe failure and never uses its stderr as a payload', async () => {
    const { result } = await probe('fail');
    const failure = failureOf(result);
    expect(failure.code).toBe('probe_exit');
    expect(failure.reason).toBe('the version probe exited with code 3');
  });

  it('reports a missing binary as a probe failure naming the executable', async () => {
    const executable = join(tmpdir(), 'gentle-mcp-missing-shell');
    const result = await probeShellVersion({ executable, timeoutMs: 2_000 });
    const failure = failureOf(result);
    expect(failure.code).toBe('binary_missing');
    expect(failure.reason).toContain(executable);
  });

  it('kills an injected-spawn probe directly on Windows instead of spawning taskkill', async () => {
    const kill = vi.fn(() => true);
    const child = Object.assign(new EventEmitter(), {
      pid: 4321,
      stdout: new EventEmitter(),
      stdin: { end: vi.fn() },
      kill,
    });
    let seenOptions: SpawnOptionsShape | undefined;
    const spawnSeam: SpawnFunction = (_executable, _args, options) => {
      seenOptions = options;
      return child as unknown as ChildProcess;
    };
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const result = await probeShellVersion({
        executable: 'gentle-shell',
        timeoutMs: 25,
        spawn: spawnSeam,
      });
      expect(failureOf(result).code).toBe('probe_timeout');
      expect(kill).toHaveBeenCalledWith('SIGKILL');
      expect(seenOptions).toMatchObject({ detached: false, shell: false });
      expect(childProcessCalls.spawn).toEqual([]);
    } finally {
      if (originalPlatform !== undefined) {
        Object.defineProperty(process, 'platform', originalPlatform);
      }
    }
  });

  it('bounds the wait, then kills and reaps a probe that never finishes', async () => {
    const children: ChildProcess[] = [];
    const closed: Promise<unknown>[] = [];
    const spawnSeam: SpawnFunction = (executable, args, options) => {
      const child = spawnNodeFixture(executable, args, options);
      children.push(child);
      closed.push(new Promise((resolve) => child.once('close', resolve)));
      return child;
    };

    const { result } = await probe('hang', { timeoutMs: 250, spawn: spawnSeam });

    expect(failureOf(result)).toEqual({
      code: 'probe_timeout',
      reason: 'the version probe did not finish within 250 ms',
    });
    expect(children).toHaveLength(1);
    await expect(closed[0]).resolves.toBeDefined();
  });

  it('sanitizes the probe environment and omits the interactive-host flag', async () => {
    let seen: Readonly<Record<string, string | undefined>> = {};
    let seenOptions: SpawnOptionsShape | undefined;
    const spawnSeam: SpawnFunction = (executable, args, options) => {
      seen = options.env;
      seenOptions = options;
      return spawnNodeFixture(executable, args, options);
    };

    const { result } = await probe('ok', {
      env: {
        PATH: process.env.PATH,
        SECRET_TOKEN: 'host-secret',
        NODE_OPTIONS: '--require ./evil.cjs',
        GENTLE_SHELL_INTERACTIVE_HOST: '1',
        ANTHROPIC_API_KEY: 'ok',
        OPENAI_UNEXPECTED_SECRET: 'must-not-pass',
      },
      spawn: spawnSeam,
    });

    expect(verdictOf(result).kind).toBe('compatible');
    expect(seen['ANTHROPIC_API_KEY']).toBe('ok');
    expect(seen['PATH']).toBe(process.env.PATH);
    expect(seen).not.toHaveProperty('SECRET_TOKEN');
    expect(seen).not.toHaveProperty('NODE_OPTIONS');
    expect(seen).not.toHaveProperty('GENTLE_SHELL_INTERACTIVE_HOST');
    expect(seen).not.toHaveProperty('OPENAI_UNEXPECTED_SECRET');
    expect(seenOptions?.shell).toBe(false);
    // The test injects a spawn seam, so the probe must not claim a process group.
    expect(seenOptions?.detached).toBe(false);
  });

  it('bounds the payload instead of truncating it into a verdict and reaps the child', async () => {
    const children: ChildProcess[] = [];
    const closed: Promise<unknown>[] = [];
    const spawnSeam: SpawnFunction = (executable, args, options) => {
      const child = spawnNodeFixture(executable, args, options);
      children.push(child);
      closed.push(new Promise((resolve) => child.once('close', resolve)));
      return child;
    };
    const { result } = await probe('flood', {
      maxOutputBytes: 1_024,
      env: { ANTHROPIC_API_KEY: 'flood', GEMINI_API_KEY: '65536' },
      spawn: spawnSeam,
    });

    expect(failureOf(result)).toEqual({
      code: 'probe_output_too_large',
      reason: 'the version probe wrote more than 1024 bytes to stdout',
    });
    expect(children).toHaveLength(1);
    await expect(closed[0]).resolves.toBeDefined();
  });
});
