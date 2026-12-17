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
  CONFIG_FILE_VARIABLE,
  CONFIG_VARIABLES,
  DEFAULT_GENTLE_SHELL_BIN,
  DEFAULT_LOG_LEVEL,
  LIMIT_VARIABLES,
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
  | { readonly kind: 'run'; readonly configPath?: string }
  | { readonly kind: 'unknown'; readonly argument: string }
  | { readonly kind: 'invalid'; readonly argument: string; readonly detail: string };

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
  return `${SERVER_NAME} ${version}

An MCP server that lets an MCP client drive Gentle Shell sessions over stdio.

Usage:
  ${SERVER_NAME} [--config <path>] [options]

Options:
  -h, --help       Print this help and exit.
  -v, --version    Print the version and exit.
  --config <path>  Load a strict JSON configuration file.

Environment:
  ${CONFIG_FILE_VARIABLE.padEnd(27)} JSON config file when --config is absent.
  ${CONFIG_VARIABLES.gentleShellBin.padEnd(27)} Gentle Shell executable (default: ${DEFAULT_GENTLE_SHELL_BIN})
  ${CONFIG_VARIABLES.logLevel.padEnd(27)} ${levels} (default: ${DEFAULT_LOG_LEVEL})
  ${CONFIG_VARIABLES.workspaceRoots.padEnd(27)} Required. Directories a session may use, separated
                              by the OS path list separator (":" on POSIX, ";"
                              on Windows). Startup is refused when neither this
                              nor the config file sets a root.
  Resource limits (integers; defaults and ranges in README):
${renderToolNames(LIMIT_VARIABLES)}

Tools:
${renderToolNames()}

stdout carries the MCP protocol; every diagnostic goes to stderr.
`;
}

/** Immediate flag outcomes that do not depend on other arguments. */
const CLI_FLAG_INTENTS: ReadonlyMap<string, CliIntent> = new Map([
  ['--help', { kind: 'help' }],
  ['-h', { kind: 'help' }],
  ['--version', { kind: 'version' }],
  ['-v', { kind: 'version' }],
]);

function invalidConfigIntent(argument: string, detail: string): CliIntent {
  return { kind: 'invalid', argument, detail };
}

function runIntent(configPath: string | undefined): CliIntent {
  return configPath === undefined ? { kind: 'run' } : { kind: 'run', configPath };
}

function isConfigOption(argument: string): boolean {
  return argument === '--config' || argument.startsWith('--config=');
}

/** Returns a flag or unknown-argument outcome, or undefined for a config option. */
function immediateIntent(argument: string): CliIntent | undefined {
  const flag = CLI_FLAG_INTENTS.get(argument);
  if (flag !== undefined) {
    return flag;
  }
  return isConfigOption(argument) ? undefined : { kind: 'unknown', argument };
}

interface ConfigArgument {
  readonly value: string | undefined;
  readonly nextIndex: number;
}

function extractConfigArgument(
  argv: readonly string[],
  index: number,
  argument: string,
): ConfigArgument {
  if (argument === '--config') {
    return { value: argv[index + 1], nextIndex: index + 2 };
  }
  return { value: argument.slice('--config='.length), nextIndex: index + 1 };
}

interface ConfigStep {
  readonly configPath: string;
  readonly nextIndex: number;
}

function parseConfigOption(
  argv: readonly string[],
  index: number,
  argument: string,
  currentPath: string | undefined,
): ConfigStep | CliIntent {
  if (currentPath !== undefined) {
    return invalidConfigIntent(argument, '--config may be given only once');
  }
  const extracted = extractConfigArgument(argv, index, argument);
  if (
    extracted.value === undefined ||
    extracted.value.trim() === '' ||
    CLI_FLAG_INTENTS.has(extracted.value) ||
    isConfigOption(extracted.value)
  ) {
    return invalidConfigIntent('--config', '--config requires a non-empty path');
  }
  return { configPath: extracted.value, nextIndex: extracted.nextIndex };
}

function classifyFrom(
  argv: readonly string[],
  index: number,
  configPath: string | undefined,
): CliIntent {
  const argument = argv[index];
  if (argument === undefined) {
    return runIntent(configPath);
  }
  const immediate = immediateIntent(argument);
  if (immediate !== undefined) {
    return immediate;
  }
  const step = parseConfigOption(argv, index, argument, configPath);
  if ('kind' in step) {
    return step;
  }
  return classifyFrom(argv, step.nextIndex, step.configPath);
}

/** Classifies the arguments the bin was started with. */
export function classifyCliArgs(argv: readonly string[]): CliIntent {
  return classifyFrom(argv, 0, undefined);
}
