/**
 * End-to-end harness for the deterministic fake Gentle Shell host.
 *
 * Every layer above the child is real: the MCP client speaks the SDK protocol
 * over an in-memory transport to `createGentleMcpServer`, the session runtime
 * registry drives a real `SessionManager`, and the manager performs the real
 * `gentle-shell --version --json` compatibility probe before spawning the fake
 * executable. Only the host behind the executable is fake.
 *
 * The scratch workspace root lives under the system temp directory and is
 * removed by `cleanup()`, which is idempotent so a test can dispose explicitly
 * and still leave `afterEach` safe.
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { createRedactor } from '../src/diagnostics.js';
import type { DiagnosticFields } from '../src/diagnostics.js';
import type { ToolErrorBody } from '../src/mcp/errors.js';
import { SessionRuntimeRegistry } from '../src/mcp/runtime.js';
import { createGentleMcpServer } from '../src/mcp/server.js';
import { SessionManager } from '../src/sessions/index.js';
import type { ManagedSessionDialogsOptions } from '../src/sessions/index.js';

/** The one fixture executable every session child is launched from. */
const FIXTURE = fileURLToPath(new URL('./fixtures/fake-gentle-shell.mjs', import.meta.url));

/** Options that bound the harness's runtime and session manager. */
export interface E2eHarnessOptions {
  /** Events retained per session before the oldest are dropped. */
  readonly eventCapacity?: number;
  /** Ceiling for one `prompt`/`steer`/`abort` round trip. */
  readonly commandTimeoutMs?: number;
  /** Ceiling for one Desktop RPC round trip and status probe. */
  readonly desktopRequestTimeoutMs?: number;
  /** Ceiling for spawning the fake child and completing its startup handshake. */
  readonly startupTimeoutMs?: number;
  /** Grace before a shutdown escalates, and before escalation becomes SIGKILL. */
  readonly shutdownGraceMs?: number;
  readonly killGraceMs?: number;
  /** Dialog table bounds passed through to every session's controller. */
  readonly dialogs?: ManagedSessionDialogsOptions;
  /** Whether several sessions may share one workspace. */
  readonly allowSharedWorkspace?: boolean;
  /** How many sessions may be live at once. */
  readonly maxSessions?: number;
}

/** One open end-to-end harness. */
export interface E2eHarness {
  readonly client: Client;
  readonly manager: SessionManager;
  readonly registry: SessionRuntimeRegistry;
  /** Canonical scratch root under the system temp directory. */
  readonly root: string;
  /** Diagnostics collected from every layer, never written to stdout. */
  readonly logs: readonly string[];
  /** Creates one workspace under the root and opens a session there. */
  createSession(name?: string): Promise<string>;
  /** Calls one MCP tool and returns the raw SDK result. */
  callTool(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  /** Returns the structured payload of a successful tool result. */
  payloadOf<T>(result: CallToolResult): T;
  /** Returns the error envelope of a failing tool result. */
  errorOf(result: CallToolResult): ToolErrorBody;
  /** Closes the client, disposes sessions, and removes the scratch root. */
  cleanup(): Promise<void>;
}

/** The structured payload of a successful call, failing loudly on an error. */
function payloadOf<T>(result: CallToolResult): T {
  if (result.isError === true) {
    throw new Error(
      `expected a successful tool result, received ${JSON.stringify(result.structuredContent)}`,
    );
  }
  if (result.structuredContent === undefined) {
    throw new Error('the successful tool result carried no structuredContent');
  }
  return result.structuredContent as T;
}

/** The stable error envelope of a failed call, failing loudly on success. */
function errorOf(result: CallToolResult): ToolErrorBody {
  if (result.isError !== true) {
    throw new Error(
      `expected a failing tool result, received ${JSON.stringify(result.structuredContent)}`,
    );
  }
  const structured = result.structuredContent as { readonly error?: ToolErrorBody } | undefined;
  if (structured?.error === undefined) {
    throw new Error('the failing tool result carried no error envelope');
  }
  return structured.error;
}

/**
 * Opens one real MCP server + client + session manager over the fake host.
 *
 * No probe is injected: session creation runs the real `--version --json`
 * executable path, which is one of the facts these end-to-end tests prove.
 */
export async function openE2eHarness(options: E2eHarnessOptions = {}): Promise<E2eHarness> {
  const directory = await mkdtemp(join(tmpdir(), 'gentle-mcp-e2e-'));
  const root = await realpath(directory);
  const logs: string[] = [];
  const log = (level: string, message: string, fields?: DiagnosticFields): void => {
    const context =
      fields === undefined || Object.keys(fields).length === 0 ? '' : ` ${JSON.stringify(fields)}`;
    logs.push(`${level}: ${message}${context}`);
  };

  const commandTimeoutMs = options.commandTimeoutMs ?? 2_000;
  const desktopRequestTimeoutMs = options.desktopRequestTimeoutMs ?? 2_000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 2_000;
  const shutdownGraceMs = options.shutdownGraceMs ?? 500;
  const killGraceMs = options.killGraceMs ?? 500;

  let manager: SessionManager | undefined;
  let registry: SessionRuntimeRegistry | undefined;
  let server: ReturnType<typeof createGentleMcpServer> | undefined;
  let client: Client | undefined;

  try {
    manager = await SessionManager.open({
      executable: FIXTURE,
      workspaceRoots: [root],
      log,
      transport: {
        startupTimeoutMs,
        shutdownGraceMs,
        killGraceMs,
        requestTimeoutMs: commandTimeoutMs,
      },
      ...(options.maxSessions === undefined ? {} : { maxSessions: options.maxSessions }),
      ...(options.allowSharedWorkspace === undefined
        ? {}
        : { allowSharedWorkspace: options.allowSharedWorkspace }),
      ...(options.dialogs === undefined ? {} : { dialogs: options.dialogs }),
    });

    registry = new SessionRuntimeRegistry({
      sessions: manager,
      bounds: {
        ...(options.eventCapacity === undefined ? {} : { eventCapacity: options.eventCapacity }),
        commandTimeoutMs,
        desktopRequestTimeoutMs,
      },
      log,
    });

    server = createGentleMcpServer({
      runtimes: registry,
      log,
      version: '0.0.0',
      redactor: createRedactor(),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'gentle-mcp-e2e', version: '1.0.0' });
    await client.connect(clientTransport);
  } catch (error) {
    if (client !== undefined) {
      try {
        await client.close();
      } catch {
        // Cleanup is best-effort while propagating the setup failure.
      }
    }
    if (registry !== undefined) {
      try {
        await registry.dispose();
      } catch {
        // Cleanup is best-effort while propagating the setup failure.
      }
    } else if (manager !== undefined) {
      try {
        await manager.shutdown();
      } catch {
        // Cleanup is best-effort while propagating the setup failure.
      }
    }
    if (server !== undefined) {
      try {
        await server.close();
      } catch {
        // Cleanup is best-effort while propagating the setup failure.
      }
    }
    try {
      await rm(root, { recursive: true, force: true });
    } catch {
      // Cleanup is best-effort while propagating the setup failure.
    }
    throw error;
  }

  if (
    manager === undefined ||
    registry === undefined ||
    server === undefined ||
    client === undefined
  ) {
    throw new Error('end-to-end harness setup did not complete');
  }
  const [openedManager, openedRegistry, openedServer, openedClient] = [
    manager,
    registry,
    server,
    client,
  ] as const;

  let sequence = 0;
  let pendingCleanup: Promise<void> | undefined;

  const callTool = async (
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<CallToolResult> =>
    (await openedClient.callTool({ name, arguments: args })) as CallToolResult;

  const createSession = async (name?: string): Promise<string> => {
    sequence += 1;
    const workspaceName = name ?? `workspace-${String(sequence)}`;
    if (
      workspaceName === '' ||
      workspaceName === '.' ||
      workspaceName === '..' ||
      workspaceName.includes('/') ||
      workspaceName.includes('\\')
    ) {
      throw new Error(`workspace name must be a single path segment: ${workspaceName}`);
    }
    const workspacePath = join(root, workspaceName);
    await mkdir(workspacePath, { recursive: true });
    const workspace = await realpath(workspacePath);
    const result = await callTool('gentle_create_session', { workspace });
    const payload = payloadOf<{ readonly session: { readonly id: string } }>(result);
    return payload.session.id;
  };

  const cleanup = async (): Promise<void> => {
    pendingCleanup ??= (async () => {
      let failure: unknown;
      const remember = (error: unknown): void => {
        if (failure === undefined) {
          failure = error;
        }
      };
      try {
        await openedClient.close();
      } catch (error) {
        remember(error);
      }
      try {
        await openedRegistry.dispose();
      } catch (error) {
        remember(error);
      }
      try {
        await openedServer.close();
      } catch (error) {
        remember(error);
      }
      try {
        await rm(root, { recursive: true, force: true });
      } catch (error) {
        remember(error);
      }
      if (failure !== undefined) {
        throw failure;
      }
    })();
    const attempt = pendingCleanup;
    try {
      await attempt;
    } catch (error) {
      if (pendingCleanup === attempt) {
        pendingCleanup = undefined;
      }
      throw error;
    }
  };

  return {
    client: openedClient,
    manager: openedManager,
    registry: openedRegistry,
    root,
    logs,
    createSession,
    callTool,
    payloadOf,
    errorOf,
    cleanup,
  };
}
