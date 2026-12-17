import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CompatibilityResult } from '../src/compat.js';
import { INTERACTIVE_HOST_ENV } from '../src/config.js';
import { DialogError } from '../src/events/index.js';
import {
  DEFAULT_MAX_SESSIONS,
  SESSION_ERROR_CODES,
  SessionError,
  SessionManager,
  probeShellVersion,
  type SessionEvent,
  type SessionManagerOptions,
  type VersionProbeResult,
} from '../src/sessions/index.js';
import type { SpawnFunction } from '../src/transport/index.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-rpc-child.mjs', import.meta.url));
const managers: SessionManager[] = [];
const scratchDirs: string[] = [];

/** A verdict the manager accepts, so a test never needs a real launcher. */
const COMPATIBLE: CompatibilityResult = {
  kind: 'compatible',
  code: 'supported',
  reason: 'gentle-shell 5.3.0 and pi 1.10.0 satisfy the supported floors',
  shellVersion: '5.3.0',
  piVersion: '1.10.0',
};

const VERSION_PROBE_FIXTURE = fileURLToPath(
  new URL('./fixtures/fake-version-probe.mjs', import.meta.url),
);

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-sessions-'));
  scratchDirs.push(directory);
  return await realpath(directory);
}

async function openManager(
  overrides: Partial<SessionManagerOptions> = {},
  base?: string,
): Promise<{ manager: SessionManager; base: string }> {
  const root = base ?? (await scratch());
  const manager = await SessionManager.open({
    executable: FIXTURE,
    workspaceRoots: [root],
    probe: async () => ({ kind: 'verdict', verdict: COMPATIBLE }),
    transport: {
      startupTimeoutMs: 2_000,
      shutdownGraceMs: 500,
      killGraceMs: 500,
      requestTimeoutMs: 2_000,
    },
    ...overrides,
  });
  managers.push(manager);
  return { manager, base: root };
}

async function workspace(base: string, name: string): Promise<string> {
  const directory = join(base, name);
  await mkdir(directory, { recursive: true });
  return await realpath(directory);
}

function recordsOf(events: readonly SessionEvent[]): Record<string, unknown>[] {
  return events.flatMap((event) => (event.event.kind === 'record' ? [event.event.record] : []));
}

function statesOf(events: readonly SessionEvent[]): string[] {
  return events.flatMap((event) => (event.event.kind === 'state' ? [event.event.state] : []));
}

/** The first entry, so an index access cannot be `undefined` under strict settings. */
function first<T>(items: readonly T[]): T {
  const [value] = items;
  if (value === undefined) throw new Error('expected at least one entry');
  return value;
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<SessionError> {
  const error = await promise.then(
    () => {
      throw new Error('the call resolved but a rejection was expected');
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SessionError);
  expect((error as SessionError).code).toBe(code);
  return error as SessionError;
}

/** Reads the incarnation a caller must name to answer `id` right now. */
function incarnationOf(
  dialogs: { get(id: string): { readonly incarnation: number } | null },
  id: string,
): number {
  const view = dialogs.get(id);
  if (view === null) throw new Error(`expected dialog ${JSON.stringify(id)} to be tracked`);
  return view.incarnation;
}

afterEach(async () => {
  const open = managers.splice(0);
  await Promise.all(open.map(async (manager) => manager.shutdown()));
  const directories = scratchDirs.splice(0);
  await Promise.all(
    directories.map(async (directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('session error vocabulary', () => {
  it('publishes the stable codes including workspace_changed', () => {
    expect(SESSION_ERROR_CODES).toContain('workspace_changed');
    expect(SESSION_ERROR_CODES).toContain('workspace_not_allowed');
    expect(new Set(SESSION_ERROR_CODES).size).toBe(SESSION_ERROR_CODES.length);
  });
});

describe('SessionManager.open', () => {
  it('fails closed without an allow-list and refuses an unusable root', async () => {
    const base = await scratch();
    const probe = async () => ({ kind: 'verdict' as const, verdict: COMPATIBLE });

    await rejectsWith(
      SessionManager.open({ executable: FIXTURE, workspaceRoots: [], probe }),
      'workspace_root_required',
    );
    await rejectsWith(
      SessionManager.open({ executable: FIXTURE, workspaceRoots: [join(base, 'missing')], probe }),
      'workspace_root_invalid',
    );
  });
});

describe('session registry', () => {
  it('creates, lists, gets, and closes one session', async () => {
    const { manager, base } = await openManager();
    const path = await workspace(base, 'repo');

    const session = await manager.create({ workspaceRoot: path });
    const snapshot = session.snapshot();

    expect(session.id).toMatch(/^sess-/);
    expect(session.workspaceRoot).toBe(path);
    expect(session.state).toBe('ready');
    expect(snapshot).toMatchObject({
      id: session.id,
      workspaceRoot: path,
      state: 'ready',
      lifecycleToken: { generation: 1 },
      compat: COMPATIBLE,
      exit: null,
    });
    expect(snapshot.readyAt).not.toBeNull();
    expect(snapshot.stoppedAt).toBeNull();
    expect(new Date(snapshot.createdAt).toISOString()).toBe(snapshot.createdAt);

    expect(manager.list()).toHaveLength(1);
    expect(manager.list()[0]).toEqual(session.snapshot());
    expect(manager.get(session.id)).toBe(session);
    expect(manager.require(session.id)).toBe(session);
    expect(manager.get('sess-unknown')).toBeUndefined();
    await rejectsWith(
      Promise.resolve().then(() => manager.require('sess-unknown')),
      'session_not_found',
    );
    await rejectsWith(manager.close('sess-unknown'), 'session_not_found');

    const closed = await manager.close(session.id);
    expect(closed.state).toBe('stopped');
    expect(closed.stoppedAt).not.toBeNull();
    expect(closed.exit).not.toBeNull();
    expect(session.state).toBe('stopped');
    expect(manager.list()).toHaveLength(1);
    expect(first(manager.list()).state).toBe('stopped');
  });

  it('never exposes a pid as identity and never reuses a session id', async () => {
    const { manager, base } = await openManager();
    const path = await workspace(base, 'repo');

    const first = await manager.create({ workspaceRoot: path });
    expect(first.snapshot().pid).toBeGreaterThan(0);
    expect(first.id).not.toBe(String(first.snapshot().pid));

    await manager.close(first.id);
    const second = await manager.create({ workspaceRoot: path });

    expect(second.id).not.toBe(first.id);
    expect(second.snapshot().lifecycleToken.generation).toBe(2);
    expect(second.snapshot().lifecycleToken.startedAt).not.toBe(
      first.snapshot().lifecycleToken.startedAt,
    );
  });

  it('serves two workspaces with their own cwd, child, and events', async () => {
    const { manager, base } = await openManager();
    const pathA = await workspace(base, 'repo-a');
    const pathB = await workspace(base, 'repo-b');

    const sessionA = await manager.create({ workspaceRoot: pathA });
    const sessionB = await manager.create({ workspaceRoot: pathB });
    const eventsA: SessionEvent[] = [];
    const eventsB: SessionEvent[] = [];
    sessionA.subscribe((event) => eventsA.push(event));
    sessionB.subscribe((event) => eventsB.push(event));

    const probeA = await sessionA.transport.request({ id: 'probe-a', type: 'probe' });
    const probeB = await sessionB.transport.request({ id: 'probe-b', type: 'probe' });
    expect(probeA).toMatchObject({ data: { cwd: pathA, interactive: '1' } });
    expect(probeB).toMatchObject({ data: { cwd: pathB, interactive: '1' } });
    expect(sessionA.snapshot().pid).not.toBe(sessionB.snapshot().pid);

    await sessionA.transport.send({ type: 'event', name: 'alpha' });
    await sessionB.transport.send({ type: 'event', name: 'beta' });

    await expect.poll(() => recordsOf(eventsA).length, { timeout: 2_000 }).toBeGreaterThan(0);
    await expect.poll(() => recordsOf(eventsB).length, { timeout: 2_000 }).toBeGreaterThan(0);
    expect(recordsOf(eventsA)).toEqual([{ type: 'event', name: 'alpha' }]);
    expect(recordsOf(eventsB)).toEqual([{ type: 'event', name: 'beta' }]);
    for (const event of eventsA) expect(event.sessionId).toBe(sessionA.id);
    for (const event of eventsB) expect(event.sessionId).toBe(sessionB.id);
  });

  it('filters a transport environment snapshot passed around the typed option boundary', async () => {
    const { manager, base } = await openManager({
      transport: {
        startupTimeoutMs: 2_000,
        shutdownGraceMs: 500,
        killGraceMs: 500,
        requestTimeoutMs: 2_000,
        environment: {
          PATH: process.env.PATH,
          OPENAI_API_KEY: 'sk-allowed-provider-key',
          OPENAI_UNEXPECTED_SECRET: 'must-not-reach-child',
          AWS_BEDROCK_SKIP_AUTH: '1',
          SECRET_TOKEN: 'host-secret',
          NODE_OPTIONS: '--require ./evil.cjs',
          [INTERACTIVE_HOST_ENV]: '0',
        },
      } as unknown as NonNullable<SessionManagerOptions['transport']>,
    });
    const session = await manager.create({ workspaceRoot: await workspace(base, 'repo') });
    const probe = await session.transport.request({ id: 'env-probe', type: 'probe' });

    expect(probe).toMatchObject({
      data: {
        interactive: '1',
        openaiKey: 'sk-allowed-provider-key',
        openaiUnexpected: null,
        awsSkipAuth: null,
        secret: null,
        nodeOptions: null,
      },
    });
  });

  it('isolates a throwing subscriber from the session and its peers', async () => {
    const { manager, base } = await openManager();
    const path = await workspace(base, 'repo');

    const session = await manager.create({ workspaceRoot: path });
    const delivered: SessionEvent[] = [];
    session.subscribe(() => {
      throw new Error('subscriber bug');
    });
    session.subscribe((event) => delivered.push(event));

    await session.transport.send({ type: 'event', name: 'alpha' });

    await expect.poll(() => recordsOf(delivered).length, { timeout: 2_000 }).toBeGreaterThan(0);
    expect(session.state).toBe('ready');
    expect(session.snapshot().droppedEvents).toBe(0);
  });
});

describe('session limits and workspace conflicts', () => {
  it('rejects a second session for the same workspace before it spawns a child', async () => {
    const spawns: string[] = [];
    const spawnSeam: SpawnFunction = (executable, args, options) => {
      spawns.push(executable);
      return nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
    };
    const { manager, base } = await openManager({ transport: { spawn: spawnSeam } });
    const path = await workspace(base, 'repo');

    const first = await manager.create({ workspaceRoot: path });
    expect(spawns).toEqual([FIXTURE]);

    await rejectsWith(manager.create({ workspaceRoot: path }), 'workspace_in_use');
    expect(spawns).toEqual([FIXTURE]);

    await manager.close(first.id);
    const second = await manager.create({ workspaceRoot: path });
    expect(second.id).not.toBe(first.id);
    expect(spawns).toEqual([FIXTURE, FIXTURE]);
  });

  it('allows only one of two concurrent creations for the same workspace', async () => {
    const { manager, base } = await openManager();
    const path = await workspace(base, 'repo');

    const results = await Promise.allSettled([
      manager.create({ workspaceRoot: path }),
      manager.create({ workspaceRoot: path }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      name: 'SessionError',
      code: 'workspace_in_use',
    });
    expect(manager.list()).toHaveLength(1);
  });

  it('shares a workspace only when the policy allows it', async () => {
    const { manager, base } = await openManager({ allowSharedWorkspace: true });
    const path = await workspace(base, 'repo');

    const first = await manager.create({ workspaceRoot: path });
    const second = await manager.create({ workspaceRoot: path });

    expect(second.id).not.toBe(first.id);
    expect(manager.list()).toHaveLength(2);
    expect(second.state).toBe('ready');
  });

  it('counts a creation held in the probe against maxSessions: 1', async () => {
    let releaseProbe!: (result: VersionProbeResult) => void;
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    const probeResult = new Promise<VersionProbeResult>((resolve) => {
      releaseProbe = resolve;
    });
    const { manager, base } = await openManager({
      maxSessions: 1,
      probe: async () => {
        signalProbeStarted();
        return await probeResult;
      },
    });
    const pathA = await workspace(base, 'repo-a');
    const pathB = await workspace(base, 'repo-b');

    const creating = manager.create({ workspaceRoot: pathA });
    await probeStarted;
    await rejectsWith(manager.create({ workspaceRoot: pathB }), 'session_limit_reached');
    releaseProbe({ kind: 'verdict', verdict: COMPATIBLE });

    await expect(creating).resolves.toMatchObject({ workspaceRoot: pathA, state: 'ready' });
    expect(manager.list()).toHaveLength(1);
  });

  it('counts two creations held in the probe once each against maxSessions: 2', async () => {
    let releaseProbe!: (result: VersionProbeResult) => void;
    let signalBothProbes!: () => void;
    let probesStarted = 0;
    const bothProbesStarted = new Promise<void>((resolve) => {
      signalBothProbes = resolve;
    });
    const probeResult = new Promise<VersionProbeResult>((resolve) => {
      releaseProbe = resolve;
    });
    const { manager, base } = await openManager({
      maxSessions: 2,
      probe: async () => {
        probesStarted += 1;
        if (probesStarted === 2) signalBothProbes();
        return await probeResult;
      },
    });
    const pathA = await workspace(base, 'repo-a');
    const pathB = await workspace(base, 'repo-b');

    const creations = [
      manager.create({ workspaceRoot: pathA }),
      manager.create({ workspaceRoot: pathB }),
    ];
    await bothProbesStarted;
    releaseProbe({ kind: 'verdict', verdict: COMPATIBLE });

    const sessions = await Promise.all(creations);
    expect(sessions.map((session) => session.workspaceRoot)).toEqual([pathA, pathB]);
    expect(manager.list()).toHaveLength(2);
  });

  it('refuses one of two concurrent creations when only one slot is free', async () => {
    const { manager, base } = await openManager({ maxSessions: 1 });
    const pathA = await workspace(base, 'repo-a');
    const pathB = await workspace(base, 'repo-b');

    const results = await Promise.allSettled([
      manager.create({ workspaceRoot: pathA }),
      manager.create({ workspaceRoot: pathB }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (result) => result.status === 'rejected',
    ) as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'session_limit_reached' });
    expect(manager.list()).toHaveLength(1);
  });

  it('allows concurrent creations for one workspace when the policy allows it', async () => {
    const { manager, base } = await openManager({ allowSharedWorkspace: true });
    const path = await workspace(base, 'repo');

    const results = await Promise.allSettled([
      manager.create({ workspaceRoot: path }),
      manager.create({ workspaceRoot: path }),
    ]);

    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(manager.list()).toHaveLength(2);
    expect(new Set(manager.list().map((snapshot) => snapshot.workspaceRoot))).toEqual(
      new Set([path]),
    );
  });

  it('bounds live sessions and frees the slot on close', async () => {
    const { manager, base } = await openManager({ maxSessions: 1 });
    const pathA = await workspace(base, 'repo-a');
    const pathB = await workspace(base, 'repo-b');

    expect(DEFAULT_MAX_SESSIONS).toBe(8);
    expect(manager.maxSessions).toBe(1);

    const first = await manager.create({ workspaceRoot: pathA });
    await rejectsWith(manager.create({ workspaceRoot: pathB }), 'session_limit_reached');

    await manager.close(first.id);
    await expect(manager.create({ workspaceRoot: pathB })).resolves.toBeDefined();
  });

  it('enforces the allow-list before any child or probe runs', async () => {
    const spawnSpy = vi.fn<SpawnFunction>(() => {
      throw new Error('no child may be spawned');
    });
    const probeSpy = vi.fn(async () => ({ kind: 'verdict' as const, verdict: COMPATIBLE }));
    const { manager, base } = await openManager({
      probe: probeSpy,
      transport: { spawn: spawnSpy },
    });
    const outside = await scratch();

    await rejectsWith(manager.create({ workspaceRoot: outside }), 'workspace_not_allowed');
    await rejectsWith(manager.create({ workspaceRoot: 'relative/repo' }), 'invalid_workspace_path');
    await rejectsWith(
      manager.create({ workspaceRoot: join(base, 'missing') }),
      'workspace_not_found',
    );

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(probeSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });
});

describe('compat gate', () => {
  it('refuses to spawn when the shell contract is incompatible', async () => {
    const spawnSpy = vi.fn<SpawnFunction>(() => {
      throw new Error('no child may be spawned');
    });
    const { manager, base } = await openManager({
      probe: async () => ({
        kind: 'verdict',
        verdict: {
          kind: 'incompatible',
          code: 'shell-too-old',
          reason: 'gentle-shell 5.0.0 is older than 5.2.1',
          shellVersion: '5.0.0',
          piVersion: '1.10.0',
        },
      }),
      transport: { spawn: spawnSpy },
    });

    const error = await rejectsWith(
      manager.create({ workspaceRoot: await workspace(base, 'repo') }),
      'shell_incompatible',
    );
    expect(error.message).toContain('shell-too-old');
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });

  it('refuses to spawn when the version probe returns unknown, not only incompatible', async () => {
    const spawnSpy = vi.fn<SpawnFunction>(() => {
      throw new Error('no child may be spawned');
    });
    const { manager, base } = await openManager({
      probe: () =>
        probeShellVersion({
          executable: VERSION_PROBE_FIXTURE,
          env: { ANTHROPIC_API_KEY: 'unparseable' },
        }),
      transport: { spawn: spawnSpy },
    });

    const error = await rejectsWith(
      manager.create({ workspaceRoot: await workspace(base, 'repo') }),
      'shell_incompatible',
    );
    expect(error.message).toContain('invalid-payload');
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });

  it('refuses to spawn when the probe could not run', async () => {
    const { manager, base } = await openManager({
      probe: async () => ({
        kind: 'failed',
        code: 'binary_missing',
        reason: 'could not start gentle-shell: spawn gentle-shell ENOENT',
      }),
    });

    const error = await rejectsWith(
      manager.create({ workspaceRoot: await workspace(base, 'repo') }),
      'shell_probe_failed',
    );
    expect(error.message).toContain('binary_missing');
    expect(manager.list()).toEqual([]);
  });
});

describe('workspace race revalidation', () => {
  it('rejects a symlink retargeted outside the allowed root during the probe', async () => {
    let releaseProbe!: (result: VersionProbeResult) => void;
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    const pendingProbe = new Promise<VersionProbeResult>((resolve) => {
      releaseProbe = resolve;
    });
    const spawnSpy = vi.fn<SpawnFunction>(() => {
      throw new Error('the retargeted workspace must not spawn');
    });
    const { manager, base } = await openManager({
      probe: async () => {
        signalProbeStarted();
        return await pendingProbe;
      },
      transport: { spawn: spawnSpy },
    });
    const inside = await workspace(base, 'inside');
    const outside = await workspace(await scratch(), 'outside');
    const link = join(base, 'link');
    await symlink(inside, link, 'dir');

    const creating = manager.create({ workspaceRoot: link });
    await probeStarted;
    await rm(link, { force: true });
    await symlink(outside, link, 'dir');
    releaseProbe({ kind: 'verdict', verdict: COMPATIBLE });

    const error = await rejectsWith(creating, 'workspace_not_allowed');
    expect(error.message).toContain('outside every allowed root');
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });

  it('rejects a workspace whose canonical target changes to another allowed directory during the probe', async () => {
    let releaseProbe!: (result: VersionProbeResult) => void;
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    const pendingProbe = new Promise<VersionProbeResult>((resolve) => {
      releaseProbe = resolve;
    });
    const spawnSpy = vi.fn<SpawnFunction>(() => {
      throw new Error('a changed workspace must not spawn');
    });
    const { manager, base } = await openManager({
      probe: async () => {
        signalProbeStarted();
        return await pendingProbe;
      },
      transport: { spawn: spawnSpy },
    });
    const first = await workspace(base, 'first');
    const second = await workspace(base, 'second');
    const link = join(base, 'changing-link');
    await symlink(first, link, 'dir');

    const creating = manager.create({ workspaceRoot: link });
    await probeStarted;
    await rm(link, { force: true });
    await symlink(second, link, 'dir');
    releaseProbe({ kind: 'verdict', verdict: COMPATIBLE });

    const error = await rejectsWith(creating, 'workspace_changed');
    expect(error.message).toContain('the workspace changed while preparing the session');
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });

  it('releases the workspace reservation and allows retry after failed revalidation', async () => {
    let releaseProbe!: (result: VersionProbeResult) => void;
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    const pendingProbe = new Promise<VersionProbeResult>((resolve) => {
      releaseProbe = resolve;
    });
    let allowSpawn = false;
    const spawnSpy = vi.fn<SpawnFunction>((executable, args, options) => {
      if (!allowSpawn) throw new Error('the retargeted workspace must not spawn');
      return nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
    });
    const { manager, base } = await openManager({
      probe: async () => {
        signalProbeStarted();
        return await pendingProbe;
      },
      transport: { spawn: spawnSpy },
    });
    const inside = await workspace(base, 'inside');
    const outside = await workspace(await scratch(), 'outside');
    const link = join(base, 'retry-link');
    await symlink(inside, link, 'dir');

    const creating = manager.create({ workspaceRoot: link });
    await probeStarted;
    await rm(link, { force: true });
    await symlink(outside, link, 'dir');
    releaseProbe({ kind: 'verdict', verdict: COMPATIBLE });

    const error = await rejectsWith(creating, 'workspace_not_allowed');
    expect(error.message).toContain('outside every allowed root');
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);

    await rm(link, { force: true });
    await symlink(inside, link, 'dir');
    allowSpawn = true;
    const retry = await manager.create({ workspaceRoot: link });

    expect(retry.workspaceRoot).toBe(inside);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it('does not spawn when shutdown is requested during the asynchronous probe, even if the workspace changes', async () => {
    let releaseProbe!: (result: VersionProbeResult) => void;
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    const pendingProbe = new Promise<VersionProbeResult>((resolve) => {
      releaseProbe = resolve;
    });
    const spawnSpy = vi.fn<SpawnFunction>(() => {
      throw new Error('shutdown must prevent the child from spawning');
    });
    const { manager, base } = await openManager({
      probe: async () => {
        signalProbeStarted();
        return await pendingProbe;
      },
      transport: { spawn: spawnSpy },
    });
    const inside = await workspace(base, 'inside');
    const outside = await workspace(await scratch(), 'outside');
    const link = join(base, 'shutdown-link');
    await symlink(inside, link, 'dir');

    const creating = manager.create({ workspaceRoot: link });
    await probeStarted;
    const summary = await manager.shutdown();
    await rm(link, { force: true });
    await symlink(outside, link, 'dir');
    releaseProbe({ kind: 'verdict', verdict: COMPATIBLE });

    const error = await rejectsWith(creating, 'shutting_down');
    expect(error.message).toContain('shutting down');
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
    expect(summary.sessions).toEqual([]);
    expect(summary.failures).toEqual([]);
  });
});

describe('failure reconciliation', () => {
  it('reconciles a child crash into a failed session and notifies waiters', async () => {
    const { manager, base } = await openManager();
    const session = await manager.create({ workspaceRoot: await workspace(base, 'repo') });
    const events: SessionEvent[] = [];
    session.subscribe((event) => events.push(event));
    const terminal = session.waitForTerminal();

    await session.transport.send({ type: 'crash', code: 3 });
    const snapshot = await terminal;

    expect(snapshot).toMatchObject({ state: 'failed', exit: { code: 3, signal: null } });
    expect(snapshot.stoppedAt).not.toBeNull();
    expect(first(manager.list()).state).toBe('failed');
    await expect.poll(() => statesOf(events), { timeout: 2_000 }).toContain('failed');

    // A waiter that arrives late still resolves, and close reports the same terminal state.
    await expect(session.waitForTerminal()).resolves.toMatchObject({ state: 'failed' });
    await expect(manager.close(session.id)).resolves.toEqual(session.snapshot());
  });

  it('removes a failed start from the registry and makes the workspace reusable', async () => {
    let failFirstSpawn = true;
    const spawn: SpawnFunction = (executable, args, options) => {
      if (failFirstSpawn) {
        failFirstSpawn = false;
        throw new Error('intentional spawn failure');
      }
      return nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
    };
    const { manager, base } = await openManager({ transport: { spawn } });
    const path = await workspace(base, 'repo');

    const error = await rejectsWith(manager.create({ workspaceRoot: path }), 'spawn_failed');
    expect(error.cause).toBeInstanceOf(Error);
    expect(manager.list()).toEqual([]);

    const retry = await manager.create({ workspaceRoot: path });
    expect(retry.workspaceRoot).toBe(path);
    expect(retry.state).toBe('ready');
    expect(manager.list()).toHaveLength(1);
  });
});

describe('session close and manager shutdown', () => {
  it('does not spawn after shutdown wins while the version probe is pending', async () => {
    let releaseProbe!: (result: VersionProbeResult) => void;
    let signalProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      signalProbeStarted = resolve;
    });
    const probeResult = new Promise<VersionProbeResult>((resolve) => {
      releaseProbe = resolve;
    });
    const spawnSpy = vi.fn<SpawnFunction>(() => {
      throw new Error('shutdown must prevent the child from spawning');
    });
    const { manager, base } = await openManager({
      probe: async () => {
        signalProbeStarted();
        return await probeResult;
      },
      transport: { spawn: spawnSpy },
    });

    const creating = manager.create({ workspaceRoot: await workspace(base, 'repo') });
    await probeStarted;
    const summary = await manager.shutdown();
    releaseProbe({ kind: 'verdict', verdict: COMPATIBLE });

    const [result] = await Promise.allSettled([creating]);
    expect(result?.status).toBe('rejected');
    if (result?.status === 'rejected') {
      expect(result.reason).toBeInstanceOf(SessionError);
      expect(result.reason).toMatchObject({ code: 'shutting_down' });
    }
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
    expect(summary.sessions).toEqual([]);
    expect(summary.failures).toEqual([]);
    await expect(manager.shutdown()).resolves.toBe(summary);
  });

  it('lists a session as starting while transport startup is pending', async () => {
    let signalChildSpawned!: () => void;
    let releaseTransportSpawn: (() => void) | undefined;
    const childSpawned = new Promise<void>((resolve) => {
      signalChildSpawned = resolve;
    });
    const spawn: SpawnFunction = (executable, args, options) => {
      const child = nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
      child.once('spawn', signalChildSpawned);
      return new Proxy(child, {
        get(target, property, receiver) {
          if (property === 'once') {
            return (event: string | symbol, listener: (...args: unknown[]) => void) => {
              if (event === 'spawn') {
                releaseTransportSpawn = () => listener();
                return receiver;
              }
              const once = Reflect.get(target, property, target) as (...args: unknown[]) => unknown;
              return Reflect.apply(once, target, [event, listener]);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const { manager, base } = await openManager({ transport: { spawn } });
    const creating = manager.create({ workspaceRoot: await workspace(base, 'repo') });
    const settled = creating.then(
      (session) => ({ status: 'fulfilled' as const, session }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );

    try {
      await childSpawned;
      expect(manager.list().map((snapshot) => snapshot.state)).toEqual(['starting']);
      expect(releaseTransportSpawn).toBeDefined();
    } finally {
      releaseTransportSpawn?.();
      await settled;
    }

    const result = await settled;
    expect(result.status).toBe('fulfilled');
    if (result.status === 'fulfilled') {
      expect(result.session.state).toBe('ready');
      expect(manager.list().map((snapshot) => snapshot.state)).toEqual(['ready']);
    }
  });

  it('closes a child started while shutdown is waiting for startup', async () => {
    const managerRef: { current?: SessionManager } = {};
    let signalSpawnStarted!: () => void;
    let pid: number | undefined;
    const spawnStarted = new Promise<void>((resolve) => {
      signalSpawnStarted = resolve;
    });
    const spawn: SpawnFunction = (executable, args, options) => {
      const child = nodeSpawn(executable, [...args], { ...options, stdio: [...options.stdio] });
      child.once('spawn', () => {
        pid = child.pid;
        void managerRef.current?.shutdown();
        signalSpawnStarted();
      });
      return child;
    };
    const opened = await openManager({ transport: { spawn } });
    const { manager } = opened;
    managerRef.current = manager;

    const creating = manager.create({ workspaceRoot: await workspace(opened.base, 'repo') });
    const settled = creating.then(
      (session) => ({ status: 'fulfilled' as const, session }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );

    try {
      await spawnStarted;
      const summary = await manager.shutdown();
      expect(pid).toBeGreaterThan(0);
      if (pid === undefined) throw new Error('expected the child to have a pid');
      const childPid = pid;
      expect(() => process.kill(childPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

      const result = await settled;
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(SessionError);
        expect(result.reason).toMatchObject({ code: 'shutting_down' });
      }
      expect(
        manager
          .list()
          .every((snapshot) => snapshot.state === 'stopped' || snapshot.state === 'failed'),
      ).toBe(true);
      expect(summary.failures).toEqual([]);
      await expect(manager.shutdown()).resolves.toBe(summary);
    } finally {
      const result = await settled;
      if (result.status === 'fulfilled') await manager.close(result.session.id);
    }
  });

  it('terminates a child left alive by critical-event overflow when closed', async () => {
    const { manager, base } = await openManager({ transport: { maxBufferedEvents: 1 } });
    const session = await manager.create({ workspaceRoot: await workspace(base, 'repo') });
    const pid = session.snapshot().pid;
    expect(pid).toBeGreaterThan(0);
    if (pid === null) throw new Error('expected the child to have a pid');

    await session.transport.send({ type: 'burst', count: 1100, dialog: true });
    // The burst carries one dialog; queue several dialogs to overflow the critical-only buffer.
    await Promise.allSettled(
      Array.from({ length: 64 }, (_, index) =>
        session.transport.send({ type: 'dialog', dialogId: `overflow-${index}` }),
      ),
    );
    await expect.poll(() => session.state, { timeout: 2_000 }).toBe('failed');
    expect(session.snapshot().exit).toBeNull();
    expect(() => process.kill(pid, 0)).not.toThrow();

    const closed = await manager.close(session.id);

    expect(closed.state).toBe('failed');
    expect(closed.exit).not.toBeNull();
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });

  it("terminates only the closed session's child", async () => {
    const { manager, base } = await openManager();
    const sessionA = await manager.create({ workspaceRoot: await workspace(base, 'repo-a') });
    const sessionB = await manager.create({ workspaceRoot: await workspace(base, 'repo-b') });

    const closed = await manager.close(sessionA.id);

    expect(closed).toMatchObject({ state: 'stopped' });
    expect(closed.exit).not.toBeNull();
    expect(sessionB.state).toBe('ready');
    expect(sessionB.snapshot().exit).toBeNull();
    await expect(
      sessionB.transport.request({ id: 'still-alive', type: 'probe' }),
    ).resolves.toMatchObject({
      id: 'still-alive',
      success: true,
    });
  });

  it('shuts every session down once and refuses new sessions afterwards', async () => {
    const { manager, base } = await openManager();
    const paths = await Promise.all([
      workspace(base, 'a'),
      workspace(base, 'b'),
      workspace(base, 'c'),
    ]);
    const sessions: string[] = [];
    for (const path of paths) sessions.push((await manager.create({ workspaceRoot: path })).id);

    expect(manager.list()).toHaveLength(3);

    const summary = await manager.shutdown();

    expect(summary.failures).toEqual([]);
    expect(summary.sessions).toHaveLength(3);
    for (const snapshot of summary.sessions) {
      expect(snapshot.state).toBe('stopped');
      expect(snapshot.stoppedAt).not.toBeNull();
    }
    expect(manager.closing).toBe(true);
    expect(manager.list()).toHaveLength(3);
    expect(manager.list().every((snapshot) => snapshot.state === 'stopped')).toBe(true);

    await rejectsWith(manager.create({ workspaceRoot: paths[0] }), 'shutting_down');

    const again = await manager.shutdown();
    expect(again.sessions).toEqual(summary.sessions);
    expect(again.failures).toEqual([]);
  });
});

describe('headless dialogs per session', () => {
  it('tracks and answers a dialog, and reports its count in the snapshot', async () => {
    const { manager, base } = await openManager();
    const session = await manager.create({ workspaceRoot: await workspace(base, 'repo') });

    expect(session.snapshot().pendingDialogs).toBe(0);
    await session.transport.send({
      type: 'dialog',
      dialogId: 'sess-q1',
      method: 'select',
      title: 'Pick a branch',
      options: ['main', 'feature/x'],
    });
    await expect.poll(() => session.snapshot().pendingDialogs, { timeout: 2_000 }).toBe(1);
    expect(session.snapshot()).toMatchObject({ pendingDialogs: 1 });

    const answer = await session.dialogs.respond(
      'sess-q1',
      { kind: 'value', value: 'feature/x' },
      { incarnation: incarnationOf(session.dialogs, 'sess-q1') },
    );

    expect(answer.frame).toEqual({
      type: 'extension_ui_response',
      id: 'sess-q1',
      value: 'feature/x',
    });
    expect(session.snapshot().pendingDialogs).toBe(0);
    const received = await session.transport.request({ id: 'answers-1', type: 'ui_answers' });
    expect(received['data']).toEqual({
      count: 1,
      answers: [{ type: 'extension_ui_response', id: 'sess-q1', value: 'feature/x' }],
    });
  });

  it('closes a pending dialog with the session and refuses any later answer', async () => {
    const { manager, base } = await openManager();
    const session = await manager.create({ workspaceRoot: await workspace(base, 'repo') });

    await session.transport.send({
      type: 'dialog',
      dialogId: 'sess-q2',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Now?',
    });
    await expect.poll(() => session.snapshot().pendingDialogs, { timeout: 2_000 }).toBe(1);

    const closed = await manager.close(session.id);

    expect(closed.state).toBe('stopped');
    expect(session.dialogs.closure?.reason).toBe('the session was closed');
    expect(session.dialogs.get('sess-q2')?.state).toBe('closed');
    const error = await session.dialogs
      .respond(
        'sess-q2',
        { kind: 'confirm', confirmed: true },
        {
          incarnation: incarnationOf(session.dialogs, 'sess-q2'),
        },
      )
      .then(
        () => {
          throw new Error('the call resolved but a rejection was expected');
        },
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(DialogError);
    expect((error as DialogError).code).toBe('dialog_session_closed');
  });

  it('keeps a UI request that arrives before an overflow of ordinary events', async () => {
    const { manager, base } = await openManager({ maxBufferedSessionEvents: 1 });
    const session = await manager.create({ workspaceRoot: await workspace(base, 'repo') });
    const events: SessionEvent[] = [];
    session.subscribe((event) => events.push(event));

    // The UI request comes FIRST and the ordinary events follow, so a one-event
    // buffer keeps it only because it is marked critical. Without that flag the
    // first eviction would discard it.
    await session.transport.send({
      type: 'dialogs',
      requests: [
        {
          type: 'extension_ui_request',
          id: 'kept-first',
          method: 'confirm',
          title: 'Proceed?',
          message: 'Now?',
        },
      ],
      then: 4,
    });

    await expect
      .poll(() => recordsOf(events).some((record) => record['id'] === 'kept-first'), {
        timeout: 2_000,
      })
      .toBe(true);
    expect(session.snapshot().droppedEvents).toBeGreaterThan(0);
    expect(session.dialogs.pendingCount).toBe(1);
  });
});
