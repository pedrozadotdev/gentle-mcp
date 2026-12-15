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
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { Redactor } from '../diagnostics.js';
import { createToolLimiter, type ToolLimiterOptions } from './limits.js';
import { toolErrorResult } from './errors.js';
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
  readonly redactor: Redactor;
  /** Operational size, rate, and concurrency bounds for the tool surface. */
  readonly toolLimits?: ToolLimiterOptions;
}

/** The minimal registrar shape wrapped so every tool call passes the limiter. */
interface ToolRegistrar {
  registerTool(
    name: string,
    config: Record<string, unknown>,
    callback: (args: unknown, extra: unknown) => Promise<CallToolResult> | CallToolResult,
  ): void;
}

/**
 * Builds one MCP server with every tool registered.
 *
 * The caller owns the transport and the shutdown: this function starts nothing
 * and spawns nothing.
 */
export function createGentleMcpServer(options: GentleMcpServerOptions): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: options.version });
  const limiter = createToolLimiter(options.toolLimits);
  // SAFETY: McpServer.registerTool is overloaded by the SDK; this structural view
  // matches its runtime (name, config, callback) form and only wraps the callback.
  const registrar = server as unknown as ToolRegistrar;
  const register = registrar.registerTool.bind(server);
  registrar.registerTool = (name, config, callback) =>
    register(name, config, async (args, extra) => {
      let release: (() => void) | undefined;
      try {
        release = limiter.begin(name, args);
        const result = await Promise.resolve(callback(args, extra));
        limiter.checkResponse(name, result);
        return result;
      } catch (error) {
        return toolErrorResult(
          error,
          (unexpected) => {
            const cause = unexpected instanceof Error ? unexpected.message : 'an unknown failure';
            options.log('error', `tool ${name} failed unexpectedly: ${cause}`);
          },
          options.redactor,
        );
      } finally {
        release?.();
      }
    });
  registerTools(server, {
    runtimes: options.runtimes,
    log: options.log,
    redactor: options.redactor,
  });
  return server;
}
