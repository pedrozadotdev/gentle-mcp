/**
 * Opt-in live integration smoke test against an installed Gentle Shell CLI.
 *
 * It is skipped unless the explicit flag `GENTLE_MCP_LIVE_SMOKE=1` is set and
 * the configured executable (`GENTLE_SHELL_BIN`, or `gentle-shell` on `PATH`) is
 * a local spawnable file. Normal CI leaves the flag unset, so this file spawns
 * nothing there and requires neither Gentle Shell nor model/provider credentials.
 *
 * The smoke never sends a prompt, Desktop RPC command, or any other request that
 * could make an external model call. It proves only the local real-CLI contract:
 * the `--version --json` compatibility gate, session creation, listing/reading,
 * clean close, and shutdown.
 *
 * Run it explicitly:
 *   GENTLE_MCP_LIVE_SMOKE=1 pnpm exec vitest run test/live-smoke.test.ts
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { createRedactor } from '../src/diagnostics.js';
import { resolveExecutable } from '../src/mcp/health.js';
import { SessionRuntimeRegistry } from '../src/mcp/runtime.js';
import { createGentleMcpServer } from '../src/mcp/server.js';
import { SessionManager } from '../src/sessions/index.js';
import { describe, expect, it } from 'vitest';

const enabled = process.env.GENTLE_MCP_LIVE_SMOKE === '1';
const requestedBinary = process.env.GENTLE_SHELL_BIN?.trim() || 'gentle-shell';
const resolvedBinary = enabled ? resolveExecutable(requestedBinary) : null;
const live = enabled && resolvedBinary !== null;

interface SessionSnapshotPayload {
  readonly id: string;
  readonly state: string;
  readonly pid: number | null;
  readonly exit: { readonly code: number | null; readonly signal: string | null } | null;
}

interface CommandPayload<T> {
  readonly session?: T;
  readonly sessions?: readonly T[];
}

function payloadOf<T>(result: CallToolResult, tool: string): T {
  if (result.isError === true) {
    throw new Error(`live smoke tool ${tool} failed: ${JSON.stringify(result.structuredContent)}`);
  }
  if (result.structuredContent === undefined) {
    throw new Error(`live smoke tool ${tool} returned no structuredContent`);
  }
  return result.structuredContent as T;
}

const describeLive = live ? describe : describe.skip;

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

describeLive('live Gentle Shell CLI smoke (opt-in)', () => {
  it('starts, observes, and closes one real session without a model call', async () => {
    if (resolvedBinary === null) {
      throw new Error('live smoke reached its body without a resolved Gentle Shell executable');
    }

    const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-live-'));
    const root = await realpath(directory);
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });

    const logs: string[] = [];
    const log = (level: string, message: string): void => {
      logs.push(`${level}: ${message}`);
    };

    const manager = await SessionManager.open({
      executable: resolvedBinary,
      workspaceRoots: [root],
      transport: {
        startupTimeoutMs: 30_000,
        shutdownGraceMs: 5_000,
        killGraceMs: 5_000,
      },
      log,
    });
    const registry = new SessionRuntimeRegistry({
      sessions: manager,
      bounds: { desktopRequestTimeoutMs: 2_000 },
      log,
    });
    const server = createGentleMcpServer({
      runtimes: registry,
      log,
      version: '0.0.0',
      redactor: createRedactor(),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'gentle-mcp-live-smoke', version: '1.0.0' });
    await client.connect(clientTransport);

    try {
      const createdResult = (await client.callTool({
        name: 'gentle_create_session',
        arguments: { workspace },
      })) as CallToolResult;
      const created = payloadOf<CommandPayload<SessionSnapshotPayload>>(
        createdResult,
        'gentle_create_session',
      );
      const session = created.session;
      if (session === undefined) {
        throw new Error('live smoke create returned no session payload');
      }
      expect(session.id.length).toBeGreaterThan(0);
      expect(['starting', 'ready', 'busy']).toContain(session.state);

      const listedResult = (await client.callTool({
        name: 'gentle_list_sessions',
        arguments: {},
      })) as CallToolResult;
      const listed = payloadOf<CommandPayload<SessionSnapshotPayload>>(
        listedResult,
        'gentle_list_sessions',
      );
      expect(listed.sessions?.map((entry) => entry.id)).toContain(session.id);

      const readResult = (await client.callTool({
        name: 'gentle_get_session',
        arguments: { sessionId: session.id },
      })) as CallToolResult;
      const read = payloadOf<CommandPayload<SessionSnapshotPayload>>(
        readResult,
        'gentle_get_session',
      );
      expect(read.session?.id).toBe(session.id);
      expect(read.session?.state).toBe(session.state);

      const closedResult = (await client.callTool({
        name: 'gentle_close_session',
        arguments: { sessionId: session.id },
      })) as CallToolResult;
      const closed = payloadOf<CommandPayload<SessionSnapshotPayload>>(
        closedResult,
        'gentle_close_session',
      );
      // A real Gentle Shell CLI may exit on stdin EOF (stopped) or ignore both
      // EOF and SIGTERM and require the transport's forced termination (failed
      // with a SIGKILL exit record). Both are honest terminal outcomes; the
      // smoke requires a terminal state, a recorded exit, and no live child.
      expect(['stopped', 'failed']).toContain(closed.session?.state);
      expect(closed.session?.exit).not.toBeNull();
      const closedPid = closed.session?.pid ?? null;
      if (closedPid !== null) {
        expect(processExists(closedPid)).toBe(false);
      }
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await registry.dispose().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);
});
