/**
 * Pure parser for the environment configuration of the gentle-mcp server.
 *
 * No I/O and no process access: callers pass the environment object
 * (`process.env` from `src/index.ts`) and receive either a validated, typed
 * config or a `ConfigError` naming the offending variable and the values it
 * accepts. There are no silent fallbacks: a variable that is present but
 * invalid is an error, never a default.
 *
 * Variables:
 *
 * - `GENTLE_SHELL_BIN` (default `gentle-shell`): executable name or path of the
 *   Gentle Shell CLI. Surrounding whitespace is trimmed; an empty value is
 *   invalid.
 * - `GENTLE_MCP_LOG_LEVEL` (default `info`): one of `silent`, `error`, `warn`,
 *   `info`, `debug`. Surrounding whitespace is trimmed; an empty value is
 *   invalid.
 * - `GENTLE_MCP_WORKSPACE_ROOTS` (default none): absolute directory paths
 *   separated by the platform path delimiter (`path.delimiter`). Entries are
 *   trimmed, exact duplicates are dropped in first-seen order, and a relative
 *   or empty entry is an error. An empty or whitespace-only value means no
 *   roots.
 */
import { delimiter, isAbsolute } from 'node:path';

/** Environment variable names accepted by {@link parseConfig}. */
export const CONFIG_VARIABLES = {
  gentleShellBin: 'GENTLE_SHELL_BIN',
  logLevel: 'GENTLE_MCP_LOG_LEVEL',
  workspaceRoots: 'GENTLE_MCP_WORKSPACE_ROOTS',
} as const;

/** Every accepted `GENTLE_MCP_LOG_LEVEL` value, in documentation order. */
export const LOG_LEVELS = ['silent', 'error', 'warn', 'info', 'debug'] as const;

/** A validated `GENTLE_MCP_LOG_LEVEL` value. */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** A level a diagnostic can be emitted at; `silent` configures, it never emits. */
export type MessageLevel = Exclude<LogLevel, 'silent'>;

/** Every level a diagnostic can be emitted at, from most to least severe. */
export const MESSAGE_LEVELS = [
  'error',
  'warn',
  'info',
  'debug',
] as const satisfies readonly MessageLevel[];

/** Severity rank behind {@link isLevelEnabled}; a lower rank is more severe. */
export const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

/**
 * Decides whether a diagnostic at `messageLevel` is emitted by `configured`.
 *
 * A level enables itself and every more severe level: `warn` emits errors and
 * warnings, `debug` emits everything, and `silent` emits nothing at all —
 * including errors, because an operator who asked for silence reads the exit
 * code instead of the log.
 */
export function isLevelEnabled(configured: LogLevel, messageLevel: MessageLevel): boolean {
  return LOG_LEVEL_RANK[messageLevel] <= LOG_LEVEL_RANK[configured];
}

/** Default `GENTLE_SHELL_BIN` value. */
export const DEFAULT_GENTLE_SHELL_BIN = 'gentle-shell';

/** Default `GENTLE_MCP_LOG_LEVEL` value. */
export const DEFAULT_LOG_LEVEL: LogLevel = 'info';

/** Accepted-value description used in `GENTLE_SHELL_BIN` errors. */
export const GENTLE_SHELL_BIN_ACCEPTED_VALUES = 'a non-empty executable name or path';

/** Accepted-value description used in `GENTLE_MCP_LOG_LEVEL` errors. */
export const LOG_LEVEL_ACCEPTED_VALUES = LOG_LEVELS.join(', ');

/** Accepted-value description used in `GENTLE_MCP_WORKSPACE_ROOTS` errors. */
export const WORKSPACE_ROOTS_ACCEPTED_VALUES = `absolute directory paths separated by "${delimiter}"`;

/** Validated configuration of the gentle-mcp server. */
export interface GentleMcpConfig {
  readonly gentleShellBin: string;
  readonly logLevel: LogLevel;
  readonly workspaceRoots: readonly string[];
}

/** Identifies which configuration rule a {@link ConfigError} violated. */
export type ConfigErrorCode =
  'invalid-gentle-shell-bin' | 'invalid-log-level' | 'invalid-workspace-roots';

export interface ConfigErrorOptions {
  readonly code: ConfigErrorCode;
  readonly variable: string;
  readonly value: string;
  readonly accepted: string;
  readonly detail: string;
}

/**
 * Raised when a configuration variable is present but not acceptable.
 *
 * The message always names the variable and the accepted values; the fields
 * expose the same facts for callers that need to report them structurally.
 */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly variable: string;
  readonly value: string;
  readonly accepted: string;

  constructor(options: ConfigErrorOptions) {
    super(`${options.variable}: ${options.detail} (accepted: ${options.accepted})`);
    this.name = 'ConfigError';
    this.code = options.code;
    this.variable = options.variable;
    this.value = options.value;
    this.accepted = options.accepted;
  }
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined) {
    return DEFAULT_LOG_LEVEL;
  }

  const trimmed = raw.trim();
  if (isLogLevel(trimmed)) {
    return trimmed;
  }

  throw new ConfigError({
    code: 'invalid-log-level',
    variable: CONFIG_VARIABLES.logLevel,
    value: raw,
    accepted: LOG_LEVEL_ACCEPTED_VALUES,
    detail: `invalid value ${JSON.stringify(raw)}`,
  });
}

function parseGentleShellBin(raw: string | undefined): string {
  if (raw === undefined) {
    return DEFAULT_GENTLE_SHELL_BIN;
  }

  const trimmed = raw.trim();
  if (trimmed !== '') {
    return trimmed;
  }

  throw new ConfigError({
    code: 'invalid-gentle-shell-bin',
    variable: CONFIG_VARIABLES.gentleShellBin,
    value: raw,
    accepted: GENTLE_SHELL_BIN_ACCEPTED_VALUES,
    detail: `invalid value ${JSON.stringify(raw)}`,
  });
}

function parseWorkspaceRoots(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === '') {
    return [];
  }

  const roots: string[] = [];
  const seen = new Set<string>();

  for (const entry of raw.split(delimiter)) {
    const trimmed = entry.trim();
    if (!isAbsolute(trimmed)) {
      throw new ConfigError({
        code: 'invalid-workspace-roots',
        variable: CONFIG_VARIABLES.workspaceRoots,
        value: raw,
        accepted: WORKSPACE_ROOTS_ACCEPTED_VALUES,
        detail: `entry ${JSON.stringify(trimmed)} is not an absolute path`,
      });
    }

    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      roots.push(trimmed);
    }
  }

  return roots;
}

/**
 * Validates the environment and returns the typed gentle-mcp configuration.
 *
 * @throws {ConfigError} when a present variable has an invalid value.
 */
export function parseConfig(env: Readonly<Record<string, string | undefined>>): GentleMcpConfig {
  return {
    gentleShellBin: parseGentleShellBin(env[CONFIG_VARIABLES.gentleShellBin]),
    logLevel: parseLogLevel(env[CONFIG_VARIABLES.logLevel]),
    workspaceRoots: parseWorkspaceRoots(env[CONFIG_VARIABLES.workspaceRoots]),
  };
}
