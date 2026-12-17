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
import { CallToolRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';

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

/** The subset of the SDK protocol needed to intercept raw tool arguments. */
interface RequestHandlerSetter {
  setRequestHandler(
    schema: unknown,
    handler: (request: unknown, extra: unknown) => Promise<CallToolResult>,
  ): void;
}

/** Reads the tool name and raw arguments out of an untrusted MCP request. */
function readRawToolCall(request: unknown): { name: string; args: unknown } | null {
  if (typeof request !== 'object' || request === null) return null;
  const params = (request as { readonly params?: unknown }).params;
  if (typeof params !== 'object' || params === null) return null;
  const name = (params as { readonly name?: unknown }).name;
  if (typeof name !== 'string') return null;
  const args = (params as { readonly arguments?: unknown }).arguments;
  return { name, args: args === undefined ? {} : args };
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
  // SAFETY: the SDK protocol stores request handlers by schema; this structural
  // view wraps its CallTool handler so raw arguments are measured before zod
  // parsing can strip unknown keys or accept an empty schema.
  const protocol = server.server as unknown as RequestHandlerSetter;
  const setRequestHandler = protocol.setRequestHandler.bind(server.server);
  protocol.setRequestHandler = (schema, handler) => {
    if (schema !== CallToolRequestSchema) {
      setRequestHandler(schema, handler);
      return;
    }
    setRequestHandler(schema, async (request, extra) => {
      const call = readRawToolCall(request);
      if (call !== null) {
        try {
          limiter.checkInput(call.name, call.args);
        } catch (error) {
          return toolErrorResult(
            error,
            (unexpected) => {
              const cause = unexpected instanceof Error ? unexpected.message : 'an unknown failure';
              options.log('error', `tool input validation failed unexpectedly: ${cause}`);
            },
            options.redactor,
          );
        }
      }
      return await handler(request, extra);
    });
  };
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
        // Measure the tool payload rather than the MCP envelope, which repeats it
        // in both `content` and `structuredContent` and would halve the contract
        // budget of results that already carry truncation metadata.
        limiter.checkResponse(name, result.structuredContent ?? result);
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
