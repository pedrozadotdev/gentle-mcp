#!/usr/bin/env node
/**
 * gentle-mcp entry point.
 *
 * Starts the MCP server over stdio with the full tool surface registered
 * (issue #8). Three things happen before the transport connects:
 *
 * 1. `--help` and `--version` answer on stdout and exit, because a CLI answer is
 *    not a protocol stream and the client never sees this phase;
 * 2. the environment is parsed, and a configuration error exits non-zero;
 * 3. the startup health check runs, so a missing Gentle Shell binary is reported
 *    once at startup instead of once per session.
 *
 * stdout belongs to the MCP protocol from the moment the transport connects.
 * Every diagnostic in this file goes to stderr with `process.stderr.write`, never
 * to `console.log`, and respects `GENTLE_MCP_LOG_LEVEL` through `isLevelEnabled`.
 *
 * The pure pieces — argument classification, help rendering — live in
 * `src/cli.ts`, and the shutdown controller lives in `src/mcp/shutdown.ts`, so both
 * are covered by tests instead of only by a manual run.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { classifyCliArgs, describeArgument, renderHelpText, SERVER_NAME } from './cli.js';
import { CONFIG_FILE_VARIABLE, ConfigError, parseConfig, parseConfigFile } from './config.js';
import type { ConfigFileValues, GentleMcpConfig, LogLevel, MessageLevel } from './config.js';
import { createRedactor, createStructuredLogger } from './diagnostics.js';
import { checkHealth } from './mcp/health.js';
import type { HealthCheck } from './mcp/health.js';
import { SessionRuntimeRegistry } from './mcp/runtime.js';
import { createGentleMcpServer } from './mcp/server.js';
import { createShutdownController, flushStderrAndExit, hookProtocolClose } from './mcp/shutdown.js';
import { SessionManager } from './sessions/manager.js';
import type { SessionManagerOptions } from './sessions/manager.js';
import { readPackageVersion } from './version.js';

/**
 * The level parsed from the environment, or `null` while configuration is
 * still unknown. Until then, diagnostics are always written: a configuration
 * failure may be the log level itself, so there is no level to honor yet.
 */
let configuredLevel: LogLevel | null = null;

/** One redactor instance shared by log lines and MCP error envelopes. */
const redactor = createRedactor(process.env);

/** Structured JSON-lines diagnostic sink on stderr, redacted and level-gated. */
const log = createStructuredLogger({
  write: (line) => {
    process.stderr.write(line);
  },
  configuredLevel: () => configuredLevel,
  component: SERVER_NAME,
  redactor,
});

/** One sentence describing one failure, safe to write to stderr. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'an unknown failure';
}

/** The largest config file accepted at startup (1 MiB). */
const MAX_CONFIG_FILE_BYTES = 1_048_576;

/** Reads a regular file from one descriptor with an explicit byte ceiling. */
function readBoundedConfigFile(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error('not a regular file');
    }
    if (info.size > MAX_CONFIG_FILE_BYTES) {
      throw new Error(`file is larger than ${MAX_CONFIG_FILE_BYTES} bytes`);
    }
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(16_384);
    let total = 0;
    for (;;) {
      const remaining = MAX_CONFIG_FILE_BYTES + 1 - total;
      const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (bytes === 0) {
        break;
      }
      total += bytes;
      if (total > MAX_CONFIG_FILE_BYTES) {
        throw new Error(`file is larger than ${MAX_CONFIG_FILE_BYTES} bytes`);
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytes)));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Reads and parses the selected config file, or reports the failure on stderr. */
function readConfigFile(configPath: string): ConfigFileValues | null {
  const trimmed = configPath.trim();
  if (trimmed === '') {
    log('error', 'configuration error: the config file path is empty');
    return null;
  }
  const absolute = resolve(trimmed);
  const displaySource = describeArgument(absolute);
  let content: string;
  try {
    content = readBoundedConfigFile(absolute);
  } catch (error) {
    log(
      'error',
      `configuration error: could not read config file ${displaySource}: ${describeArgument(messageOf(error))}`,
    );
    return null;
  }
  try {
    return parseConfigFile(content, displaySource);
  } catch (error) {
    if (error instanceof ConfigError) {
      log('error', `configuration error: ${error.message}`);
      return null;
    }
    throw error;
  }
}

/** Validates config file and process environment, or reports the error on stderr. */
function loadConfig(cliConfigPath: string | undefined): GentleMcpConfig | null {
  const envConfigPath = process.env[CONFIG_FILE_VARIABLE];
  const selectedConfigPath = cliConfigPath ?? envConfigPath;
  let file: ConfigFileValues | undefined;
  if (selectedConfigPath !== undefined) {
    const parsed = readConfigFile(selectedConfigPath);
    if (parsed === null) {
      return null;
    }
    file = parsed;
  }
  try {
    return parseConfig(process.env, file);
  } catch (error) {
    if (error instanceof ConfigError) {
      log('error', `configuration error: ${error.message}`);
      return null;
    }
    throw error;
  }
}

interface CliFlagOutcome {
  readonly stop: boolean;
  readonly configPath?: string;
}

/** Answers a CLI flag without starting the server, or returns config selection. */
function handleCliFlag(argv: readonly string[], version: string): CliFlagOutcome {
  const intent = classifyCliArgs(argv);
  if (intent.kind === 'help') {
    process.stdout.write(renderHelpText(version));
    return { stop: true };
  }
  if (intent.kind === 'version') {
    process.stdout.write(`${version}\n`);
    return { stop: true };
  }
  if (intent.kind === 'unknown') {
    log('error', `unknown argument: ${describeArgument(intent.argument)}. Try --help.`);
    process.exitCode = 2;
    return { stop: true };
  }
  if (intent.kind === 'invalid') {
    log(
      'error',
      `invalid argument: ${describeArgument(intent.argument)}: ${intent.detail}. Try --help.`,
    );
    process.exitCode = 2;
    return { stop: true };
  }
  if (intent.kind === 'run' && intent.configPath !== undefined) {
    return { stop: false, configPath: intent.configPath };
  }
  return { stop: false };
}

/** Which stream level one health check reports at. */
function healthLevel(check: HealthCheck): MessageLevel {
  return check.ok ? 'info' : 'error';
}

/** Runs the startup health check and reports every prerequisite it examined. */
function runHealthCheck(config: GentleMcpConfig): boolean {
  const report = checkHealth({
    gentleShellBin: config.gentleShellBin,
    workspaceRoots: config.workspaceRoots,
  });
  for (const check of report.checks) {
    log(healthLevel(check), `health check ${check.name}: ${check.detail}`);
  }
  return report.ok;
}

async function main(): Promise<void> {
  const version = readPackageVersion();
  const cli = handleCliFlag(process.argv.slice(2), version);
  if (cli.stop) {
    return;
  }

  const config = loadConfig(cli.configPath);
  if (config === null) {
    process.exitCode = 1;
    return;
  }

  configuredLevel = config.logLevel;

  if (!runHealthCheck(config)) {
    log('error', 'refusing to start: the startup health check failed');
    process.exitCode = 1;
    return;
  }

  const managerOptions: SessionManagerOptions = {
    executable: config.gentleShellBin,
    workspaceRoots: config.workspaceRoots,
    maxSessions: config.limits.maxSessions,
    maxBufferedSessionEvents: config.limits.maxBufferedEvents,
    transport: {
      maxBufferedEvents: config.limits.maxBufferedEvents,
      maxRecordBytes: config.limits.maxRecordBytes,
      stderrTailBytes: config.limits.stderrTailBytes,
      maxPendingRequests: config.limits.maxPendingRequests,
      requestTimeoutMs: config.limits.requestTimeoutMs,
    },
    dialogs: {
      dialogTimeoutMs: config.limits.dialogTimeoutMs,
      maxPendingDialogs: config.limits.maxPendingDialogs,
      maxSettledDialogs: config.limits.maxSettledDialogs,
      maxDialogEvents: config.limits.maxDialogEvents,
    },
    log,
  };
  let sessions: SessionManager;
  try {
    sessions = await SessionManager.open(managerOptions);
  } catch (error) {
    // The manager resolves every root and gate before it opens, so this is a
    // startup refusal like any other: report it and exit, without a stack trace.
    log('error', `refusing to start: could not open the session manager: ${messageOf(error)}`);
    process.exitCode = 1;
    return;
  }

  const runtimes = new SessionRuntimeRegistry({
    sessions,
    log,
    bounds: {
      eventCapacity: config.limits.eventCapacity,
      commandTimeoutMs: config.limits.requestTimeoutMs,
      maxRetainedRuntimes: config.limits.maxRetainedRuntimes,
    },
  });
  const server: McpServer = createGentleMcpServer({
    runtimes,
    log,
    version,
    redactor,
    toolLimits: {
      maxInputBytes: config.limits.maxToolInputBytes,
      maxResponseBytes: config.limits.maxToolResponseBytes,
      maxConcurrentRequests: config.limits.maxConcurrentRequests,
      requestsPerSecond: config.limits.maxRequestsPerSecond,
    },
  });
  const transport = new StdioServerTransport();

  const shutdown = createShutdownController({
    log,
    release: async () => {
      await runtimes.dispose();
      await server.close();
    },
    exit: (code) => {
      flushStderrAndExit(code);
    },
  });

  // Three independent ways to lose the client, all of them landing on the same
  // memoized release. `on` rather than `once`: a listener registered with `once`
  // is removed before it runs, so a second signal would reach Node's default
  // handler and kill the process in the middle of the cleanup reaping children.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      shutdown.trigger(signal);
    });
  }
  // The documented way to notice a client that went away without signalling.
  process.stdin.on('end', () => {
    shutdown.trigger('stdin closed');
  });
  process.stdin.on('close', () => {
    shutdown.trigger('stdin closed');
  });

  await server.connect(transport);
  // The protocol's own close, which covers an in-process client. It is hooked after
  // the connection because the SDK assigns `transport.onclose` while connecting.
  hookProtocolClose(server.server, shutdown);
  log('info', `${SERVER_NAME} connected over stdio with the full tool surface`);
}

await main().catch((error: unknown) => {
  // A startup failure is reported as a sentence, not as a stack: by this point the
  // server may still hold listeners, so the process is ended here rather than left
  // to a later exit code that a clean shutdown would overwrite with 0.
  log('error', `fatal: ${messageOf(error)}`);
  if (error instanceof Error && error.stack !== undefined) {
    log('debug', error.stack);
  }
  flushStderrAndExit(1);
});
