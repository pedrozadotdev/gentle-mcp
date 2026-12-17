import { EventEmitter } from 'node:events';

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
