/**
 * Dialog tool tests (issue #8, S7, S12).
 *
 * The session here is real and so is the dialog controller inside it; only the
 * transport is a fake, so the test can decide exactly when the child asks a
 * question and can inspect exactly what the server writes back. That boundary is
 * where the two things this issue must prove live: one answer per dialog, and no
 * cross-session answer.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { createRedactor } from '../src/diagnostics.js';
import { afterEach, describe, expect, it } from 'vitest';

import type { CompatibilityResult } from '../src/compat.js';
import { SessionError } from '../src/sessions/errors.js';
import { ManagedSession } from '../src/sessions/session.js';
import type { ProcessTransport, TransportEvent } from '../src/transport/index.js';
import { SessionRuntimeRegistry } from '../src/mcp/runtime.js';
import type { SessionLookup } from '../src/mcp/runtime.js';
import { createGentleMcpServer } from '../src/mcp/server.js';

/** A verdict the session accepts; no launcher is involved in this test. */
const COMPATIBLE: CompatibilityResult = {
  kind: 'compatible',
  code: 'supported',
  reason: 'gentle-shell 5.3.0 and pi 1.10.0 satisfy the supported floors',
  shellVersion: '5.3.0',
  piVersion: '1.10.0',
};

/**
 * The transport surface a session uses, with no child behind it.
 *
 * `send` is how the dialog controller writes one response; `emit` is how the test
 * makes the child ask a question.
 */
class FakeTransport {
  readonly sent: Record<string, unknown>[] = [];
  readonly #handlers = new Set<(event: TransportEvent) => void>();

  get state(): 'ready' {
    return 'ready';
  }

  get pid(): number {
    return 4_242;
  }

  get exitInfo(): null {
    return null;
  }

  get pendingRequests(): number {
    return 0;
  }

  subscribe(handler: (event: TransportEvent) => void): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  async request(frame: Record<string, unknown>): Promise<unknown> {
    this.sent.push(frame);
    return {};
  }

  /** When true, a write reports the outcome a real failed write would: unknown. */
  sendOutcomeUnknown = false;

  async send(frame: Record<string, unknown>): Promise<void> {
    if (this.sendOutcomeUnknown) {
      throw new Error('the write may not have reached the child');
    }
    this.sent.push(frame);
  }

  emit(record: Record<string, unknown>): void {
    for (const handler of this.#handlers) {
      handler({ kind: 'record', record });
    }
  }
}

interface SessionUnderTest {
  readonly session: ManagedSession;
  readonly transport: FakeTransport;
}

function buildSession(
  id: string,
  dialogs?: { readonly dialogTimeoutMs?: number },
): SessionUnderTest {
  const transport = new FakeTransport();
  const session = new ManagedSession({
    id,
    workspaceRoot: '/tmp',
    transport: transport as unknown as ProcessTransport,
    lifecycleToken: { generation: 1, startedAt: '2026-01-01T00:00:00.000Z' },
    compat: COMPATIBLE,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(dialogs === undefined ? {} : { dialogs }),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });
  return { session, transport };
}

/** A lookup over fixed sessions: creation and closing are not under test here. */
function lookupOf(sessions: readonly ManagedSession[]): SessionLookup {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return {
    create: async () => {
      throw new Error('create is not used in this test');
    },
    require: (id: string) => {
      const session = byId.get(id);
      if (session === undefined) {
        throw new SessionError({ code: 'session_not_found', message: `no session ${id}` });
      }
      return session;
    },
    list: () => [],
    close: async () => {
      throw new Error('close is not used in this test');
    },
    shutdown: async () => ({ sessions: [], failures: [] }),
  };
}

interface Harness {
  readonly client: Client;
  readonly registry: SessionRuntimeRegistry;
  readonly first: SessionUnderTest;
  readonly second: SessionUnderTest;
}

const harnesses: Harness[] = [];

async function openHarness(options: { readonly dialogTimeoutMs?: number } = {}): Promise<Harness> {
  const first = buildSession('session-1', options);
  const second = buildSession('session-2', options);
  const registry = new SessionRuntimeRegistry({
    sessions: lookupOf([first.session, second.session]),
    // The fake transport answers no Desktop RPC request, so a short bound keeps
    // a status call's capability probe from stalling the test.
    bounds: { desktopRequestTimeoutMs: 100 },
    log: () => {},
  });
  const server = createGentleMcpServer({
    runtimes: registry,
    log: () => {},
    version: '0.0.0',
    redactor: createRedactor(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'gentle-mcp-test', version: '1.0.0' });
  await client.connect(clientTransport);

  const harness: Harness = { client, registry, first, second };
  harnesses.push(harness);
  return harness;
}

function payloadOf<T>(result: CallToolResult): T {
  expect(result.isError ?? false).toBe(false);
  return result.structuredContent as T;
}

function errorOf(result: CallToolResult): { code: string; message: string } {
  expect(result.isError).toBe(true);
  const structured = result.structuredContent as { error: { code: string; message: string } };
  return structured.error;
}

/** The incarnation a client must pass back, read the way a client reads it. */
async function incarnationOf(client: Client, sessionId: string, dialogId: string): Promise<number> {
  const read = (await client.callTool({
    name: 'gentle_get_dialog',
    arguments: { sessionId, dialogId },
  })) as CallToolResult;
  return payloadOf<{ dialog: { incarnation: number } }>(read).dialog.incarnation;
}

/** Answers one dialog the way a client must: read it, then redeem its incarnation. */
async function answer(
  client: Client,
  sessionId: string,
  dialogId: string,
  payload: { kind: 'value'; value: string } | { kind: 'confirm'; confirmed: boolean },
): Promise<CallToolResult> {
  const incarnation = await incarnationOf(client, sessionId, dialogId);
  return (await client.callTool({
    name: 'gentle_answer_dialog',
    arguments: { sessionId, dialogId, incarnation, answer: payload },
  })) as CallToolResult;
}

/** Cancels one dialog, redeeming the incarnation the caller read. */
async function cancelDialog(
  client: Client,
  sessionId: string,
  dialogId: string,
): Promise<CallToolResult> {
  const incarnation = await incarnationOf(client, sessionId, dialogId);
  return (await client.callTool({
    name: 'gentle_cancel_dialog',
    arguments: { sessionId, dialogId, incarnation },
  })) as CallToolResult;
}

/** The dialog frame the child sends when it wants an answer. */
function selectRequest(id: string): Record<string, unknown> {
  return {
    type: 'extension_ui_request',
    id,
    method: 'select',
    title: 'Pick one',
    options: ['Allow', 'Deny'],
  };
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness !== undefined) {
      await harness.client.close();
    }
  }
});

describe('dialog tools', () => {
  it('lists and reads a pending dialog with its options', async () => {
    const { client, first } = await openHarness();
    first.transport.emit(selectRequest('dialog-1'));

    const listed = payloadOf<{
      pendingCount: number;
      dialogs: { id: string; method: string; options: string[]; state: string }[];
    }>(
      (await client.callTool({
        name: 'gentle_get_pending_dialogs',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(listed.pendingCount).toBe(1);
    expect(listed.dialogs[0]?.id).toBe('dialog-1');
    expect(listed.dialogs[0]?.method).toBe('select');
    expect(listed.dialogs[0]?.options).toEqual(['Allow', 'Deny']);
    expect(listed.dialogs[0]?.state).toBe('pending');

    const read = payloadOf<{ dialog: { id: string; title: string } }>(
      (await client.callTool({
        name: 'gentle_get_dialog',
        arguments: { sessionId: 'session-1', dialogId: 'dialog-1' },
      })) as CallToolResult,
    );
    expect(read.dialog.title).toBe('Pick one');
  });

  it('delivers exactly one answer, then refuses a second one', async () => {
    const { client, first } = await openHarness();
    first.transport.emit(selectRequest('dialog-1'));

    const answered = payloadOf<{
      state: string;
      outcome: string;
      dialog: { state: string; answer: unknown };
    }>(await answer(client, 'session-1', 'dialog-1', { kind: 'value', value: 'Allow' }));
    expect(answered.state).toBe('answered');
    expect(answered.dialog.answer).toEqual({ kind: 'value', value: 'Allow' });
    // The delivery verdict is lifted to the top, where a caller looks for it.
    expect(answered.outcome).toBe('sent');
    // The child's own request record is never republished by this surface.
    expect(JSON.stringify(answered)).not.toContain('"raw"');

    const written = first.transport.sent.at(-1);
    expect(written?.type).toBe('extension_ui_response');
    expect(written?.id).toBe('dialog-1');
    expect(JSON.stringify(written)).toContain('Allow');

    const again = await answer(client, 'session-1', 'dialog-1', { kind: 'value', value: 'Deny' });
    expect(errorOf(again).code).toBe('dialog_already_answered');
    expect(first.transport.sent).toHaveLength(1);
  });

  it('refuses an answer carrying an incarnation the client did not read', async () => {
    const { client, first } = await openHarness();
    first.transport.emit(selectRequest('dialog-1'));

    const incarnation = await incarnationOf(client, 'session-1', 'dialog-1');
    const stale = (await client.callTool({
      name: 'gentle_answer_dialog',
      arguments: {
        sessionId: 'session-1',
        dialogId: 'dialog-1',
        incarnation: incarnation + 1,
        answer: { kind: 'value', value: 'Allow' },
      },
    })) as CallToolResult;

    // The incarnation is the only proof the caller answers the dialog it read, so
    // a mismatched one is refused before anything reaches the child.
    expect(errorOf(stale).code).toBe('dialog_incarnation_mismatch');
    expect(first.transport.sent).toHaveLength(0);
  });

  it('cancels a dialog without choosing an option', async () => {
    const { client, first } = await openHarness();
    first.transport.emit(selectRequest('dialog-2'));

    const cancelled = payloadOf<{ state: string; dialog: { state: string } }>(
      await cancelDialog(client, 'session-1', 'dialog-2'),
    );
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.dialog.state).toBe('cancelled');
    expect(first.transport.sent.at(-1)?.type).toBe('extension_ui_response');
  });

  it('stops reporting an answered dialog as pending in the event stream', async () => {
    const { client, first } = await openHarness();
    first.transport.emit(selectRequest('dialog-1'));

    const before = payloadOf<{ events: { pendingDialogs: { dialogId: string }[] } }>(
      (await client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(before.events.pendingDialogs.map((entry) => entry.dialogId)).toEqual(['dialog-1']);

    await answer(client, 'session-1', 'dialog-1', { kind: 'value', value: 'Allow' });

    const after = payloadOf<{ events: { pendingDialogs: { dialogId: string }[] } }>(
      (await client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    // The stream's derived pending list must agree with the dialog table that
    // already holds the answer, not lag behind it forever.
    expect(after.events.pendingDialogs).toEqual([]);
  });

  it('refuses an unknown dialog id with the ids it was given', async () => {
    const { client } = await openHarness();

    const result = (await client.callTool({
      name: 'gentle_get_dialog',
      arguments: { sessionId: 'session-1', dialogId: 'missing' },
    })) as CallToolResult;

    const error = errorOf(result);
    expect(error.code).toBe('dialog_not_found');
    expect(JSON.stringify(result.structuredContent)).toContain('missing');
  });

  it('never answers a dialog through another session', async () => {
    const { client, first, second } = await openHarness();
    first.transport.emit(selectRequest('dialog-1'));

    const result = (await client.callTool({
      name: 'gentle_answer_dialog',
      arguments: {
        sessionId: 'session-2',
        dialogId: 'dialog-1',
        // Any incarnation: this dialog belongs to another session, so the answer is
        // refused before the incarnation is ever compared.
        incarnation: 1,
        answer: { kind: 'value', value: 'Allow' },
      },
    })) as CallToolResult;

    expect(errorOf(result).code).toBe('dialog_not_found');
    expect(second.transport.sent).toHaveLength(0);
    expect(first.transport.sent).toHaveLength(0);
  });

  it('does not report a dialog that expired while a wait was running', async () => {
    const { client, first } = await openHarness({ dialogTimeoutMs: 300 });
    // The runtime bridges transport records only once it exists, so the session is
    // addressed first and the child asks afterwards.
    await client.callTool({
      name: 'gentle_get_pending_dialogs',
      arguments: { sessionId: 'session-1' },
    });
    first.transport.emit({ ...selectRequest('dialog-1'), timeout: 300 });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const before = payloadOf<{ events: { pendingDialogs: { dialogId: string }[] } }>(
      (await client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );
    expect(before.events.pendingDialogs.map((entry) => entry.dialogId)).toEqual(['dialog-1']);

    // The dialog expires while this wait runs; the wait's own captured status is
    // stale by then, so the returned view must be the reconciled one.
    const waited = payloadOf<{ outcome: string; status: { pendingDialogs: unknown[] } }>(
      (await client.callTool({
        name: 'gentle_wait_for_event',
        arguments: {
          sessionId: 'session-1',
          eventTypes: ['dialog_retired'],
          afterSequence: 9_999_999,
          timeoutMs: 600,
        },
      })) as CallToolResult,
    );

    expect(waited.outcome).toBe('timeout');
    expect(waited.status.pendingDialogs).toEqual([]);
  });

  it('keeps the stream pending list consistent when an answer write fails', async () => {
    const { client, first } = await openHarness();
    first.transport.emit(selectRequest('dialog-1'));
    first.transport.sendOutcomeUnknown = true;

    const failed = await answer(client, 'session-1', 'dialog-1', {
      kind: 'value',
      value: 'Allow',
    });
    expect(failed.isError).toBe(true);

    const view = payloadOf<{ dialog: { state: string } }>(
      (await client.callTool({
        name: 'gentle_get_dialog',
        arguments: { sessionId: 'session-1', dialogId: 'dialog-1' },
      })) as CallToolResult,
    );
    const status = payloadOf<{ events: { pendingDialogs: { dialogId: string }[] } }>(
      (await client.callTool({
        name: 'gentle_get_status',
        arguments: { sessionId: 'session-1' },
      })) as CallToolResult,
    );

    // Whatever the table decided, the stream must agree with it: a dialog the
    // table no longer holds as pending must not stay in the derived list.
    const tablePending = view.dialog.state === 'pending';
    const streamPending = status.events.pendingDialogs.some(
      (entry) => entry.dialogId === 'dialog-1',
    );
    expect(streamPending).toBe(tablePending);
  });

  it('answers a dialog in its own session while another session holds one too', async () => {
    const { client, first, second } = await openHarness();
    first.transport.emit(selectRequest('dialog-1'));
    second.transport.emit({
      type: 'extension_ui_request',
      id: 'dialog-2',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Continue with the plan?',
    });

    const answered = payloadOf<{ state: string }>(
      await answer(client, 'session-2', 'dialog-2', { kind: 'confirm', confirmed: false }),
    );

    expect(answered.state).toBe('answered');
    expect(second.transport.sent).toHaveLength(1);
    expect(first.transport.sent).toHaveLength(0);
  });
});
