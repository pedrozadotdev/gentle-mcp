/**
 * The MCP server assembly (issue #8, S2, S9, S11).
 *
 * `createGentleMcpServer` builds a server with the whole tool surface registered
 * and nothing else: the transport is the caller's choice, so the same server can
 * be driven by a test in memory or by stdio in `src/index.ts`.
 *
 * Nothing in this module writes to stdout. In stdio mode that stream belongs to
 * the MCP framing, and one stray `console.log` would corrupt the protocol.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { Redactor } from '../diagnostics.js';
import type { RuntimeLog, SessionRuntimeRegistry } from './runtime.js';
import { registerTools } from './tools/index.js';

/** The name this server reports to an MCP client. */
export const SERVER_NAME = 'gentle-mcp';

/** What one server needs to run. */
export interface GentleMcpServerOptions {
  /** The session registry the tools operate on. */
  readonly runtimes: SessionRuntimeRegistry;
  /** The stderr diagnostic sink. */
  readonly log: RuntimeLog;
  /** The version reported in the MCP handshake. */
  readonly version: string;
  /** Redactor for error messages that may carry child-provided text. */
  readonly redactor?: Redactor;
}

/**
 * Builds one MCP server with every tool registered.
 *
 * The caller owns the transport and the shutdown: this function starts nothing
 * and spawns nothing.
 */
export function createGentleMcpServer(options: GentleMcpServerOptions): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: options.version });
  registerTools(server, {
    runtimes: options.runtimes,
    log: options.log,
    ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
  });
  return server;
}
