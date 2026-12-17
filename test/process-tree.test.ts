import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  planTermination,
  sendTerminationSignal,
  type SignalableChild,
} from '../src/transport/process-tree.js';

const WINDOWS_TASKKILL = 'C:\\Windows\\System32\\taskkill.exe';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('planTermination', () => {
  it('uses the POSIX process group only for a detached group', () => {
    expect(planTermination('linux', true, 1234)).toEqual({ kind: 'posix_group', pid: 1234 });
    expect(planTermination('darwin', false, 1234)).toEqual({ kind: 'direct' });
    expect(planTermination('linux', true, undefined)).toEqual({ kind: 'direct' });
  });

  it('uses the system shell-free taskkill tree on Windows from an absolute SystemRoot', () => {
    expect(
      planTermination('win32', false, 4321, {
        environment: { SystemRoot: 'C:\\Windows' },
      }),
    ).toEqual({
      kind: 'windows_tree',
      pid: 4321,
      executable: WINDOWS_TASKKILL,
      args: ['/PID', '4321', '/T', '/F'],
    });
    expect(
      planTermination('win32', false, 4321, {
        environment: { systemroot: 'C:\\Windows' },
      }),
    ).toMatchObject({ executable: WINDOWS_TASKKILL });
    expect(planTermination('win32', true, undefined)).toEqual({ kind: 'direct' });
  });

  it('never falls back to a PATH-resolved taskkill without a trusted SystemRoot', () => {
    expect(planTermination('win32', false, 4321)).toEqual({ kind: 'direct' });
    expect(planTermination('win32', false, 4321, { environment: {} })).toEqual({
      kind: 'direct',
    });
    expect(planTermination('win32', false, 4321, { environment: { SystemRoot: '' } })).toEqual({
      kind: 'direct',
    });
    expect(
      planTermination('win32', false, 4321, { environment: { SystemRoot: 'Windows' } }),
    ).toEqual({ kind: 'direct' });
  });

  it('never targets a tree for an unattributable child', () => {
    expect(planTermination('win32', false, 4321, { treeAllowed: false })).toEqual({
      kind: 'direct',
    });
    expect(planTermination('linux', true, 4321, { treeAllowed: false })).toEqual({
      kind: 'direct',
    });
  });
});

describe('sendTerminationSignal', () => {
  it('signals a POSIX process group directly', () => {
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);
    const child: SignalableChild = { pid: 1234, kill: vi.fn(() => true) };

    expect(sendTerminationSignal(child, 'SIGTERM', { kind: 'posix_group', pid: 1234 })).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('falls back to the direct handle when taskkill exits non-zero', () => {
    const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const child: SignalableChild = { pid: 4321, kill: vi.fn(() => true) };
    const errors: string[] = [];
    const spawnProcess = () => killer as never;

    sendTerminationSignal(
      child,
      'SIGKILL',
      {
        kind: 'windows_tree',
        pid: 4321,
        executable: WINDOWS_TASKKILL,
        args: ['/PID', '4321'],
      },
      (message) => errors.push(message),
      spawnProcess as never,
    );
    killer.emit('close', 1, null);

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(errors.join(' ')).toContain('taskkill for the child tree failed');
  });

  it('spawns taskkill as an argument vector with shell disabled on Windows', () => {
    const calls: unknown[] = [];
    const fakeKiller = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const spawnProcess = (executable: string, args: readonly string[], options: unknown) => {
      calls.push({ executable, args, options });
      return fakeKiller as never;
    };
    const child: SignalableChild = { pid: 4321, kill: vi.fn(() => true) };

    const sent = sendTerminationSignal(
      child,
      'SIGKILL',
      {
        kind: 'windows_tree',
        pid: 4321,
        executable: WINDOWS_TASKKILL,
        args: ['/PID', '4321', '/T', '/F'],
      },
      () => {},
      spawnProcess as never,
    );

    expect(sent).toBe(true);
    expect(calls).toEqual([
      {
        executable: WINDOWS_TASKKILL,
        args: ['/PID', '4321', '/T', '/F'],
        options: { shell: false, stdio: 'ignore', windowsHide: true },
      },
    ]);
    expect(fakeKiller.unref).toHaveBeenCalled();
  });

  it('falls back to the direct handle when a group signal fails', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('ESRCH');
    });
    const child: SignalableChild = { pid: 1234, kill: vi.fn(() => true) };
    const errors: string[] = [];

    expect(
      sendTerminationSignal(child, 'SIGTERM', { kind: 'posix_group', pid: 1234 }, (message) =>
        errors.push(message),
      ),
    ).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(errors.join(' ')).toContain('ESRCH');
  });

  it('reports false when the direct handle also refuses', () => {
    const child: SignalableChild = {
      pid: 1,
      kill: vi.fn(() => {
        throw new Error('EPERM');
      }),
    };
    const errors: string[] = [];

    expect(
      sendTerminationSignal(child, 'SIGKILL', { kind: 'direct' }, (message) =>
        errors.push(message),
      ),
    ).toBe(false);
    expect(errors.join(' ')).toContain('EPERM');
  });
});

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function firstLine(stream: NodeJS.ReadableStream | null): Promise<string> {
  return new Promise((resolve, reject) => {
    if (stream === null) {
      reject(new Error('expected a readable stdout stream'));
      return;
    }
    let text = '';
    const timer = setTimeout(() => reject(new Error('timed out waiting for child output')), 5_000);
    stream.on('data', (chunk: Buffer | string) => {
      text += chunk.toString();
      const newline = text.indexOf('\n');
      if (newline >= 0) {
        clearTimeout(timer);
        resolve(text.slice(0, newline).trim());
      }
    });
    stream.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function killIfAlive(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone is the expected state during cleanup.
  }
}

describe.skipIf(process.platform !== 'win32')('Windows real process-tree termination', () => {
  it('kills a real child and its descendant with the absolute system taskkill', async () => {
    const descendantScript = 'setInterval(() => {}, 1000);';
    const parentScript = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendantScript)}], { stdio: 'ignore' });`,
      "process.stdout.write(String(child.pid) + '\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const parent: ChildProcess = nodeSpawn(process.execPath, ['-e', parentScript], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const descendantPids: number[] = [];
    try {
      await once(parent, 'spawn');
      const descendantPid = Number(await firstLine(parent.stdout));
      expect(descendantPid).toBeGreaterThan(0);
      descendantPids.push(descendantPid);
      expect(parent.pid).toBeGreaterThan(0);

      const plan = planTermination('win32', false, parent.pid, { environment: process.env });
      const systemRoot = Object.entries(process.env).find(
        ([name]) => name.toUpperCase() === 'SYSTEMROOT',
      )?.[1];
      expect(systemRoot).toBeTruthy();
      if (!systemRoot) throw new Error('Windows CI must expose SystemRoot');
      expect(plan).toEqual({
        kind: 'windows_tree',
        pid: parent.pid,
        executable: `${systemRoot}\\System32\\taskkill.exe`,
        args: ['/PID', String(parent.pid), '/T', '/F'],
      });

      const errors: string[] = [];
      const exited = once(parent, 'exit');
      expect(
        sendTerminationSignal(parent, 'SIGKILL', plan, (message) => errors.push(message)),
      ).toBe(true);
      await exited;
      await expect.poll(() => processIsAlive(descendantPid), { timeout: 5_000 }).toBe(false);
      await expect.poll(() => processIsAlive(parent.pid as number), { timeout: 5_000 }).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await killIfAlive(parent.pid);
      for (const pid of descendantPids) await killIfAlive(pid);
    }
  }, 20_000);

  it('falls back to the direct child when the taskkill executable is missing', async () => {
    const child: ChildProcess = nodeSpawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000);'],
      {
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    try {
      await once(child, 'spawn');
      expect(child.pid).toBeGreaterThan(0);
      const pid = child.pid as number;
      const systemRoot = Object.entries(process.env).find(
        ([name]) => name.toUpperCase() === 'SYSTEMROOT',
      )?.[1];
      if (!systemRoot) throw new Error('Windows CI must expose SystemRoot');
      const errors: string[] = [];
      const exited = once(child, 'exit');
      expect(
        sendTerminationSignal(
          child,
          'SIGKILL',
          {
            kind: 'windows_tree',
            pid,
            executable: `${systemRoot}\\System32\\missing-gentle-mcp-taskkill.exe`,
            args: ['/PID', String(pid), '/T', '/F'],
          },
          (message) => errors.push(message),
        ),
      ).toBe(true);
      await exited;
      await expect.poll(() => processIsAlive(pid), { timeout: 5_000 }).toBe(false);
      expect(errors.join(' ')).toContain('could not run taskkill');
    } finally {
      await killIfAlive(child.pid);
    }
  }, 20_000);
});
