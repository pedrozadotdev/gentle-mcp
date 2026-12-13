#!/usr/bin/env node
/**
 * gentle-mcp entry point.
 *
 * Wave 0 skeleton: validates the environment configuration and starts an MCP
 * server over stdio with no tools registered yet. The tool surface lands in a
 * later wave, so the only thing this binary proves today is that the package,
 * the SDK, and the configuration contract fit together.
 *
 * stdout belongs to the MCP protocol. Every diagnostic in this file goes to
 * stderr with `process.stderr.write`, never to `console.log`.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { ConfigError, parseConfig } from './config.js';
import type { GentleMcpConfig } from './config.js';

const SERVER_NAME = 'gentle-mcp';
const SERVER_VERSION = '0.0.0';

function log(message: string): void {
  process.stderr.write(`gentle-mcp: ${message}\n`);
}

/** Validates the process environment, or reports the error on stderr. */
function loadConfig(): GentleMcpConfig | null {
  try {
    return parseConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      log(`configuration error: ${error.message}`);
      return null;
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (config === null) {
    process.exitCode = 1;
    return;
  }

  const roots = config.workspaceRoots.length === 0 ? 'none' : config.workspaceRoots.join(', ');
  log(`configuration: log level ${config.logLevel}, workspace roots ${roots}`);
  log(`starting ${SERVER_NAME} ${SERVER_VERSION} (gentle-shell: ${config.gentleShellBin})`);

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  log('connected over stdio; no tools are registered in this build');
}

await main().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  log(`fatal: ${message}`);
  process.exitCode = 1;
});
