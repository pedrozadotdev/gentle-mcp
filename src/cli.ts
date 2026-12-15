/**
 * The command-line surface of the bin (issue #8, S10).
 *
 * Kept out of `src/index.ts` on purpose: that module runs `main()` on load, so
 * nothing in it can be imported by a test. Everything here is pure — it renders
 * text and classifies arguments, and it touches neither stdout nor the process —
 * so the flags, their exit codes, and the help layout are covered by ordinary
 * tests instead of only by a manual smoke run.
 */
import {
  CONFIG_VARIABLES,
  DEFAULT_GENTLE_SHELL_BIN,
  DEFAULT_LOG_LEVEL,
  LOG_LEVELS,
} from './config.js';
import { SERVER_NAME } from './mcp/server.js';
import { TOOL_NAMES } from './mcp/tools/index.js';

export { SERVER_NAME };

/**
 * Re-exported so the CLI and the health check share one renderer for untrusted
 * values, and so existing importers keep their entry point.
 */
export { describeArgument } from './mcp/describe.js';

/** The widest help line, so the rendered tool list stays readable. */
export const HELP_WIDTH = 78;

/** What one invocation asks for. */
export type CliIntent =
  | { readonly kind: 'help' }
  | { readonly kind: 'version' }
  | { readonly kind: 'run' }
  | { readonly kind: 'unknown'; readonly argument: string };

/**
 * Renders the tool list for `--help` from {@link TOOL_NAMES}.
 *
 * Derived rather than typed out: a tool added, renamed, or removed then cannot
 * leave `--help` describing a surface this build does not have.
 */
export function renderToolNames(toolNames: readonly string[] = TOOL_NAMES): string {
  const indent = '  ';
  const lines: string[] = [];
  let line = indent;
  for (const name of toolNames) {
    const candidate = line === indent ? `${line}${name}` : `${line}, ${name}`;
    // One column is reserved for the comma a wrapped line carries, so an emitted
    // line is inside the width by construction rather than by luck.
    if (candidate.length + 1 > HELP_WIDTH && line !== indent) {
      lines.push(`${line},`);
      line = `${indent}${name}`;
      continue;
    }
    line = candidate;
  }
  lines.push(line);
  return lines.join('\n');
}

/** The usage text `--help` prints. */
export function renderHelpText(version: string): string {
  const levels = LOG_LEVELS.join(' | ');
  const limitVariables = [
    CONFIG_VARIABLES.maxSessions,
    CONFIG_VARIABLES.maxBufferedEvents,
    CONFIG_VARIABLES.eventCapacity,
    CONFIG_VARIABLES.maxRecordBytes,
    CONFIG_VARIABLES.stderrTailBytes,
    CONFIG_VARIABLES.maxPendingRequests,
    CONFIG_VARIABLES.requestTimeoutMs,
    CONFIG_VARIABLES.dialogTimeoutMs,
    CONFIG_VARIABLES.maxPendingDialogs,
    CONFIG_VARIABLES.maxSettledDialogs,
    CONFIG_VARIABLES.maxDialogEvents,
    CONFIG_VARIABLES.maxRetainedRuntimes,
  ];
  return `${SERVER_NAME} ${version}

An MCP server that lets an MCP client drive Gentle Shell sessions over stdio.

Usage:
  ${SERVER_NAME} [options]

Options:
  -h, --help       Print this help and exit.
  -v, --version    Print the version and exit.

Environment:
  ${CONFIG_VARIABLES.gentleShellBin.padEnd(27)} Gentle Shell executable (default: ${DEFAULT_GENTLE_SHELL_BIN})
  ${CONFIG_VARIABLES.logLevel.padEnd(27)} ${levels} (default: ${DEFAULT_LOG_LEVEL})
  ${CONFIG_VARIABLES.workspaceRoots.padEnd(27)} Required. Directories a session may use, separated
                              by the OS path list separator (":" on POSIX, ";"
                              on Windows). Startup is refused when it is unset.
  Resource limits (integers; defaults and ranges in README):
${renderToolNames(limitVariables)}

Tools:
${renderToolNames()}

stdout carries the MCP protocol; every diagnostic goes to stderr.
`;
}

/** Classifies the arguments the bin was started with. */
export function classifyCliArgs(argv: readonly string[]): CliIntent {
  const first = argv[0];
  if (first === undefined) {
    return { kind: 'run' };
  }
  if (first === '--help' || first === '-h') {
    return { kind: 'help' };
  }
  if (first === '--version' || first === '-v') {
    return { kind: 'version' };
  }
  return { kind: 'unknown', argument: first };
}
