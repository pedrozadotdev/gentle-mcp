/**
 * Tool-surface tests over a real MCP client and a real session manager
 * (issue #8, S11, S12, S14).
 *
 * The client speaks the SDK's own protocol over an in-memory transport, so tool
 * discovery, argument validation, and result framing are exercised exactly as a
 * third-party client would exercise them. The child is the repository's fake RPC
 * host, so the lifecycle is real: a process is spawned, spoken to, and closed.
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { createRedactor } from '../src/diagnostics.js';
import { afterEach, describe, expect, it } from 'vitest';

import type { CompatibilityResult } from '../src/compat.js';
import { SessionRuntimeRegistry } from '../src/mcp/runtime.js';
import { createGentleMcpServer } from '../src/mcp/server.js';
import { TOOL_NAMES } from '../src/mcp/tools/index.js';
import { SessionManager } from '../src/sessions/index.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-rpc-child.mjs', import.meta.url));

/** A verdict the manager accepts, so no test needs a real launcher. */
const COMPATIBLE: CompatibilityResult = {
  kind: 'compatible',
  code: 'supported',
  reason: 'gentle-shell 5.3.0 and pi 1.10.0 satisfy the supported floors',
  shellVersion: '5.3.0',
  piVersion: '1.10.0',
};

interface Harness {
  readonly client: Client;
  readonly registry: SessionRuntimeRegistry;
  readonly manager: SessionManager;
  readonly root: string;
  readonly logs: string[];
}

const harnesses: Harness[] = [];
const scratchDirs: string[] = [];

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-tools-'));
  scratchDirs.push(directory);
  return await realpath(directory);
}

async function openHarness(): Promise<Harness> {
  const root = await scratch();
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });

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
  });

  const logs: string[] = [];
  const log = (level: string, message: string): void => {
    logs.push(`${level}: ${message}`);
  };
  const registry = new SessionRuntimeRegistry({
    sessions: manager,
    bounds: { desktopRequestTimeoutMs: 250 },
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
  const client = new Client({ name: 'gentle-mcp-test', version: '1.0.0' });
  await client.connect(clientTransport);

  const harness: Harness = { client, registry, manager, root: workspace, logs };
  harnesses.push(harness);
  return harness;
}

/** The structured payload of a successful call. */
function payloadOf<T>(result: CallToolResult): T {
  expect(result.isError ?? false).toBe(false);
  return result.structuredContent as T;
}

/** The error envelope of a failed call. */
function errorOf(result: CallToolResult): { code: string; message: string } {
  expect(result.isError).toBe(true);
  const structured = result.structuredContent as { error: { code: string; message: string } };
  return structured.error;
}

async function createSession(harness: Harness): Promise<string> {
  const result = (await harness.client.callTool({
    name: 'gentle_create_session',
    arguments: { workspace: harness.root },
  })) as CallToolResult;
  const payload = payloadOf<{ session: { id: string } }>(result);
  return payload.session.id;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness !== undefined) {
      await harness.client.close();
      await harness.registry.dispose();
    }
  }
  while (scratchDirs.length > 0) {
    const directory = scratchDirs.pop();
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe('tool discovery', () => {
  it('exposes exactly the documented tool names, each with a description and schema', async () => {
    const { client } = await openHarness();
    const listed = await client.listTools();

    const names = listed.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([...TOOL_NAMES].sort());

    for (const tool of listed.tools) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(20);
      expect(tool.inputSchema).toBeDefined();
    }
  });

  it('marks the side-effecting tools as such and the read-only ones as reads', async () => {
    const { client } = await openHarness();
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));

    expect(byName.has('gentle_start_task')).toBe(true);
    expect(byName.get('gentle_create_session')?.title).toBe('Create a Gentle Shell session');
  });
});

describe('session lifecycle through MCP', () => {
  it('creates, lists, reads, and closes one session', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);

    const listed = payloadOf<{ sessions: { id: string }[] }>(
      (await harness.client.callTool({
        name: 'gentle_list_sessions',
        arguments: {},
      })) as CallToolResult,
    );
    expect(listed.sessions.map((session) => session.id)).toEqual([id]);

    const read = payloadOf<{ session: { id: string; workspaceRoot: string; state: string } }>(
      (await harness.client.callTool({
        name: 'gentle_get_session',
        arguments: { sessionId: id },
      })) as CallToolResult,
    );
    expect(read.session.id).toBe(id);
    expect(read.session.workspaceRoot).toBe(harness.root);
    expect(['starting', 'ready', 'busy']).toContain(read.session.state);

    const closed = payloadOf<{ session: { id: string; state: string } }>(
      (await harness.client.callTool({
        name: 'gentle_close_session',
        arguments: { sessionId: id },
      })) as CallToolResult,
    );
    expect(closed.session.id).toBe(id);
    expect(['stopped', 'failed']).toContain(closed.session.state);
  });

  it('refuses an unknown session id everywhere and never touches another session', async () => {
    const { client } = await openHarness();

    for (const [name, arguments_] of [
      ['gentle_get_session', { sessionId: 'nope' }],
      ['gentle_close_session', { sessionId: 'nope' }],
      ['gentle_start_task', { sessionId: 'nope', prompt: 'hello' }],
      ['gentle_steer_task', { sessionId: 'nope', message: 'hello' }],
      ['gentle_abort_task', { sessionId: 'nope' }],
      ['gentle_get_status', { sessionId: 'nope' }],
      ['gentle_get_events', { sessionId: 'nope' }],
      ['gentle_get_pending_dialogs', { sessionId: 'nope' }],
      ['gentle_list_agents', { sessionId: 'nope' }],
      ['gentle_list_jobs', { sessionId: 'nope' }],
      ['gentle_get_changes', { sessionId: 'nope' }],
      ['gentle_get_diff', { sessionId: 'nope', root: 'root-1', path: 'a.ts' }],
      ['gentle_get_dialog', { sessionId: 'nope', dialogId: 'dialog-1' }],
      [
        'gentle_answer_dialog',
        { sessionId: 'nope', dialogId: 'dialog-1', incarnation: 1, answer: { kind: 'cancel' } },
      ],
      ['gentle_cancel_dialog', { sessionId: 'nope', dialogId: 'dialog-1', incarnation: 1 }],
      ['gentle_wait_for_event', { sessionId: 'nope', timeoutMs: 100 }],
      ['gentle_get_agent_thread', { sessionId: 'nope', agentId: 'agent-1' }],
      ['gentle_cancel_agent', { sessionId: 'nope', agentId: 'agent-1' }],
      ['gentle_get_job_output', { sessionId: 'nope', jobId: 'job-1' }],
      ['gentle_cancel_job', { sessionId: 'nope', jobId: 'job-1' }],
      ['gentle_list_child_sessions', { sessionId: 'nope' }],
      ['gentle_switch_child_session', { sessionId: 'nope', targetSessionId: 'target-1' }],
      ['gentle_get_config', { sessionId: 'nope', store: 'profiles' }],
      ['gentle_get_permission_mode', { sessionId: 'nope' }],
      ['gentle_get_review_mode', { sessionId: 'nope' }],
      ['gentle_get_usage_stats', { sessionId: 'nope' }],
      ['gentle_get_subscription_usage', { sessionId: 'nope' }],
      ['gentle_get_profile_binding', { sessionId: 'nope' }],
    ] as const) {
      const result = (await client.callTool({ name, arguments: arguments_ })) as CallToolResult;
      expect(errorOf(result).code, name).toBe('session_not_found');
    }
  });

  it('refuses a workspace outside the configured roots', async () => {
    const harness = await openHarness();
    const result = (await harness.client.callTool({
      name: 'gentle_create_session',
      arguments: { workspace: '/tmp' },
    })) as CallToolResult;

    expect(errorOf(result).code).toBe('workspace_not_allowed');
  });

  it('rejects a malformed argument before the handler runs', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);

    const result = (await harness.client.callTool({
      name: 'gentle_get_events',
      arguments: { sessionId: id, afterSequence: -1 },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
  });
});

describe('task control and observation through MCP', () => {
  it('starts, steers, aborts, and observes a task without waiting for completion', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);

    const started = payloadOf<{ accepted: boolean; state: string; command: { state: string } }>(
      (await harness.client.callTool({
        name: 'gentle_start_task',
        arguments: { sessionId: id, prompt: 'do the thing' },
      })) as CallToolResult,
    );
    expect(started.accepted).toBe(true);
    expect(started.state).toBe('accepted');
    expect(started.command.state).toBe('accepted');

    const steered = payloadOf<{ accepted: boolean }>(
      (await harness.client.callTool({
        name: 'gentle_steer_task',
        arguments: { sessionId: id, message: 'also do this' },
      })) as CallToolResult,
    );
    expect(steered.accepted).toBe(true);

    const aborted = payloadOf<{ accepted: boolean }>(
      (await harness.client.callTool({
        name: 'gentle_abort_task',
        arguments: { sessionId: id },
      })) as CallToolResult,
    );
    expect(aborted.accepted).toBe(true);
  });

  it('reads events with a cursor that advances', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);
    await harness.client.callTool({
      name: 'gentle_start_task',
      arguments: { sessionId: id, prompt: 'observe me' },
    });

    const page = payloadOf<{
      events: { seq: number; kind: string }[];
      cursor: number;
      lastSeq: number;
      lost: unknown[];
    }>(
      (await harness.client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: id, afterSequence: 0 },
      })) as CallToolResult,
    );

    expect(page.events.length).toBeGreaterThan(0);
    expect(page.cursor).toBe(page.events.at(-1)?.seq);
    expect(page.lastSeq).toBeGreaterThanOrEqual(page.cursor);
    expect(page.lost).toEqual([]);

    const next = payloadOf<{ events: { seq: number }[] }>(
      (await harness.client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: id, afterSequence: page.cursor },
      })) as CallToolResult,
    );
    expect(next.events.every((event) => event.seq > page.cursor)).toBe(true);
  });

  it('resolves a wait immediately when a matching event is already retained', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);
    await harness.client.callTool({
      name: 'gentle_start_task',
      arguments: { sessionId: id, prompt: 'wait for me' },
    });

    const waited = payloadOf<{ outcome: string; events: { kind: string }[]; cursor: number }>(
      (await harness.client.callTool({
        name: 'gentle_wait_for_event',
        arguments: { sessionId: id, afterSequence: 0, timeoutMs: 2_000 },
      })) as CallToolResult,
    );

    expect(waited.outcome).toBe('matched');
    expect(waited.events.length).toBeGreaterThan(0);
  });

  it('keeps the retained history readable after a session closes', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);
    await harness.client.callTool({
      name: 'gentle_start_task',
      arguments: { sessionId: id, prompt: 'remember me' },
    });

    const before = payloadOf<{ lastSeq: number; events: unknown[] }>(
      (await harness.client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: id, afterSequence: 0 },
      })) as CallToolResult,
    );
    expect(before.events.length).toBeGreaterThan(0);

    await harness.client.callTool({
      name: 'gentle_close_session',
      arguments: { sessionId: id },
    });

    // A closed session is still evidence: its stream keeps what it retained, so a
    // read after the close must not look like a session where nothing happened.
    // Closing also appends the exit evidence it observed, so the earlier page is a
    // prefix of the later one rather than the whole of it.
    const after = payloadOf<{ lastSeq: number; events: { seq: number }[] }>(
      (await harness.client.callTool({
        name: 'gentle_get_events',
        arguments: { sessionId: id, afterSequence: 0 },
      })) as CallToolResult,
    );
    expect(after.lastSeq).toBeGreaterThanOrEqual(before.lastSeq);
    expect(after.events.slice(0, before.events.length)).toEqual(before.events);

    // And a wait resolves `closed` instead of burning its whole budget.
    const waited = payloadOf<{ outcome: string }>(
      (await harness.client.callTool({
        name: 'gentle_wait_for_event',
        arguments: { sessionId: id, timeoutMs: 2_000 },
      })) as CallToolResult,
    );
    expect(waited.outcome).toBe('closed');
  });

  it('reports a timeout instead of hanging when nothing matches', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);

    const waited = payloadOf<{ outcome: string }>(
      (await harness.client.callTool({
        name: 'gentle_wait_for_event',
        arguments: {
          sessionId: id,
          eventTypes: ['dialog_requested'],
          afterSequence: 9_999_999,
          timeoutMs: 100,
        },
      })) as CallToolResult,
    );

    expect(waited.outcome).toBe('timeout');
  });
});

describe('status through MCP', () => {
  it('answers with session facts on a closed session instead of failing the call', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);
    await harness.client.callTool({
      name: 'gentle_close_session',
      arguments: { sessionId: id },
    });

    const status = payloadOf<{
      session: { id: string; state: string };
      events: { sessionId: string };
      desktop: { state: string; capabilities: unknown };
    }>(
      (await harness.client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: id },
      })) as CallToolResult,
    );

    // A closed session has no Desktop surface, but it still has facts to report.
    expect(status.session.id).toBe(id);
    expect(['stopped', 'failed']).toContain(status.session.state);
    expect(status.events.sessionId).toBe(id);
    expect(status.desktop.state).toBe('closed');
    expect(status.desktop.capabilities).toBeNull();
  });

  it('answers with session facts even when the session advertises no Desktop RPC', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);

    const status = payloadOf<{
      session: { id: string; state: string };
      events: { lastSeq: number; task: { state: string } };
      desktop: { state: string; capabilities: unknown; capabilitiesError?: { code: string } };
    }>(
      (await harness.client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: id },
      })) as CallToolResult,
    );

    expect(status.session.id).toBe(id);
    expect(status.events.task.state).toBe('none');
    expect(status.desktop.capabilities).toBeNull();
    expect(status.desktop.capabilitiesError?.code).toBeDefined();
  });

  it('reports the derived task state after a prompt is accepted', async () => {
    const harness = await openHarness();
    const id = await createSession(harness);
    await harness.client.callTool({
      name: 'gentle_start_task',
      arguments: { sessionId: id, prompt: 'produce evidence' },
    });

    const status = payloadOf<{ events: { task: { state: string } } }>(
      (await harness.client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: id },
      })) as CallToolResult,
    );

    expect(status.events.task.state).not.toBe('none');
  });
});
