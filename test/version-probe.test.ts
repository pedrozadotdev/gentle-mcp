import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import type { CompatibilityResult } from '../src/compat.js';
import type { SpawnFunction, SpawnOptionsShape } from '../src/transport/index.js';
import {
  probeShellVersion,
  type VersionProbeOptions,
  type VersionProbeResult,
} from '../src/sessions/version-probe.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-version-probe.mjs', import.meta.url));
const created: string[] = [];

async function probe(
  mode: string,
  overrides: Partial<VersionProbeOptions> = {},
): Promise<{ result: VersionProbeResult; argvFile: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-probe-'));
  created.push(directory);
  const argvFile = join(directory, 'argv.json');
  const result = await probeShellVersion({
    executable: FIXTURE,
    env: { ANTHROPIC_PROBE_MODE: mode, ANTHROPIC_PROBE_ARGV_FILE: argvFile },
    timeoutMs: 5_000,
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
  const directories = created.splice(0);
  await Promise.all(
    directories.map(async (directory) => rm(directory, { recursive: true, force: true })),
  );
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

  it('bounds the wait, then kills and reaps a probe that never finishes', async () => {
    const children: ChildProcess[] = [];
    const closed: Promise<unknown>[] = [];
    const spawnSeam: SpawnFunction = (executable, args, options) => {
      const child = nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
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
      return nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
    };

    const { result } = await probe('ok', {
      env: {
        PATH: process.env.PATH,
        SECRET_TOKEN: 'host-secret',
        NODE_OPTIONS: '--require ./evil.cjs',
        GENTLE_SHELL_INTERACTIVE_HOST: '1',
        ANTHROPIC_PROBE_MODE: 'ok',
      },
      spawn: spawnSeam,
    });

    expect(verdictOf(result).kind).toBe('compatible');
    expect(seen['ANTHROPIC_PROBE_MODE']).toBe('ok');
    expect(seen['PATH']).toBe(process.env.PATH);
    expect(seen).not.toHaveProperty('SECRET_TOKEN');
    expect(seen).not.toHaveProperty('NODE_OPTIONS');
    expect(seen).not.toHaveProperty('GENTLE_SHELL_INTERACTIVE_HOST');
    expect(seenOptions?.shell).toBe(false);
    // The test injects a spawn seam, so the probe must not claim a process group.
    expect(seenOptions?.detached).toBe(false);
  });

  it('bounds the payload instead of truncating it into a verdict', async () => {
    const { result } = await probe('flood', {
      maxOutputBytes: 1_024,
      env: { ANTHROPIC_PROBE_MODE: 'flood', ANTHROPIC_PROBE_FLOOD_BYTES: '65536' },
    });

    expect(failureOf(result)).toEqual({
      code: 'probe_output_too_large',
      reason: 'the version probe wrote more than 1024 bytes to stdout',
    });
  });
});
