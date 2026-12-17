/**
 * Pure parser for the environment configuration of the gentle-mcp server.
 *
 * No I/O and no process access: callers pass the environment object
 * (`process.env` from `src/index.ts`) and receive either a validated, typed
 * config or a `ConfigError` naming the offending variable and the values it
 * accepts. There are no silent fallbacks: a variable that is present but
 * invalid is an error, never a default.
 *
 * The module also owns the child-environment policy (`buildChildEnvironment`):
 * a managed child receives only the allow-listed shell, locale, temp and
 * provider-auth variables from the server's environment, never arbitrary host
 * variables and never a caller-supplied environment. `GENTLE_SHELL_INTERACTIVE_HOST`
 * is a capability flag forced to the exact value `"1"` for managed RPC children
 * and never inherited from the host.
 */
import { delimiter, isAbsolute } from 'node:path';

/** Environment variable names accepted by {@link parseConfig}. */
export const CONFIG_VARIABLES = {
  gentleShellBin: 'GENTLE_SHELL_BIN',
  logLevel: 'GENTLE_MCP_LOG_LEVEL',
  workspaceRoots: 'GENTLE_MCP_WORKSPACE_ROOTS',
  maxSessions: 'GENTLE_MCP_MAX_SESSIONS',
  maxBufferedEvents: 'GENTLE_MCP_MAX_BUFFERED_EVENTS',
  eventCapacity: 'GENTLE_MCP_EVENT_CAPACITY',
  maxRecordBytes: 'GENTLE_MCP_MAX_RECORD_BYTES',
  stderrTailBytes: 'GENTLE_MCP_STDERR_TAIL_BYTES',
  maxPendingRequests: 'GENTLE_MCP_MAX_PENDING_REQUESTS',
  requestTimeoutMs: 'GENTLE_MCP_REQUEST_TIMEOUT_MS',
  dialogTimeoutMs: 'GENTLE_MCP_DIALOG_TIMEOUT_MS',
  maxPendingDialogs: 'GENTLE_MCP_MAX_PENDING_DIALOGS',
  maxSettledDialogs: 'GENTLE_MCP_MAX_SETTLED_DIALOGS',
  maxDialogEvents: 'GENTLE_MCP_MAX_DIALOG_EVENTS',
  maxRetainedRuntimes: 'GENTLE_MCP_MAX_RETAINED_RUNTIMES',
  maxToolInputBytes: 'GENTLE_MCP_MAX_TOOL_INPUT_BYTES',
  maxToolResponseBytes: 'GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES',
  maxConcurrentRequests: 'GENTLE_MCP_MAX_CONCURRENT_REQUESTS',
  maxRequestsPerSecond: 'GENTLE_MCP_MAX_REQUESTS_PER_SECOND',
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

/**
 * Every bounded resource setting parsed from `GENTLE_MCP_*`.
 *
 * The defaults are safe for a local stdio server: eight live children at most,
 * bounded event and stderr buffers, a 1 MiB JSONL record ceiling, finite dialog
 * and command deadlines, and a bounded finished-runtime history.
 */
export interface OperationalLimits {
  readonly maxSessions: number;
  readonly maxBufferedEvents: number;
  readonly eventCapacity: number;
  readonly maxRecordBytes: number;
  readonly stderrTailBytes: number;
  readonly maxPendingRequests: number;
  readonly requestTimeoutMs: number;
  readonly dialogTimeoutMs: number;
  readonly maxPendingDialogs: number;
  readonly maxSettledDialogs: number;
  readonly maxDialogEvents: number;
  readonly maxRetainedRuntimes: number;
  readonly maxToolInputBytes: number;
  readonly maxToolResponseBytes: number;
  readonly maxConcurrentRequests: number;
  readonly maxRequestsPerSecond: number;
}

/** The documented safe defaults of every {@link OperationalLimits} field. */
export const DEFAULT_LIMITS: OperationalLimits = {
  maxSessions: 8,
  maxBufferedEvents: 1_024,
  eventCapacity: 512,
  maxRecordBytes: 1_048_576,
  stderrTailBytes: 8_192,
  maxPendingRequests: 64,
  requestTimeoutMs: 60_000,
  dialogTimeoutMs: 300_000,
  maxPendingDialogs: 16,
  maxSettledDialogs: 64,
  maxDialogEvents: 256,
  maxRetainedRuntimes: 32,
  maxToolInputBytes: 65_536,
  maxToolResponseBytes: 262_144,
  maxConcurrentRequests: 16,
  maxRequestsPerSecond: 120,
};

/** Environment variables that configure resource limits, in documentation order. */
export const LIMIT_VARIABLES: readonly string[] = (
  Object.keys(DEFAULT_LIMITS) as (keyof OperationalLimits)[]
).map((field) => CONFIG_VARIABLES[field]);

/** Validated configuration of the gentle-mcp server. */
export interface GentleMcpConfig {
  readonly gentleShellBin: string;
  readonly logLevel: LogLevel;
  readonly workspaceRoots: readonly string[];
  readonly limits: OperationalLimits;
}

/** Identifies which configuration rule a {@link ConfigError} violated. */
export type ConfigErrorCode =
  'invalid-gentle-shell-bin' | 'invalid-log-level' | 'invalid-workspace-roots' | 'invalid-limit';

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

interface LimitSpec {
  readonly variable: string;
  readonly min: number;
  readonly max: number;
}

/**
 * Bounds for every limit variable.
 *
 * The ceilings stop a typo from turning a bounded resource into an unbounded
 * one; every value is still refused with a typed error rather than clamped.
 */
const LIMIT_SPECS: Readonly<Record<keyof OperationalLimits, LimitSpec>> = {
  maxSessions: { variable: CONFIG_VARIABLES.maxSessions, min: 1, max: 64 },
  maxBufferedEvents: { variable: CONFIG_VARIABLES.maxBufferedEvents, min: 1, max: 16_384 },
  eventCapacity: { variable: CONFIG_VARIABLES.eventCapacity, min: 4, max: 8_192 },
  maxRecordBytes: { variable: CONFIG_VARIABLES.maxRecordBytes, min: 64, max: 16_777_216 },
  stderrTailBytes: { variable: CONFIG_VARIABLES.stderrTailBytes, min: 1, max: 1_048_576 },
  maxPendingRequests: { variable: CONFIG_VARIABLES.maxPendingRequests, min: 1, max: 1_024 },
  requestTimeoutMs: { variable: CONFIG_VARIABLES.requestTimeoutMs, min: 1, max: 3_600_000 },
  dialogTimeoutMs: { variable: CONFIG_VARIABLES.dialogTimeoutMs, min: 1, max: 3_600_000 },
  maxPendingDialogs: { variable: CONFIG_VARIABLES.maxPendingDialogs, min: 1, max: 256 },
  maxSettledDialogs: { variable: CONFIG_VARIABLES.maxSettledDialogs, min: 1, max: 1_024 },
  maxDialogEvents: { variable: CONFIG_VARIABLES.maxDialogEvents, min: 1, max: 4_096 },
  maxRetainedRuntimes: { variable: CONFIG_VARIABLES.maxRetainedRuntimes, min: 1, max: 256 },
  maxToolInputBytes: {
    variable: CONFIG_VARIABLES.maxToolInputBytes,
    min: 1_024,
    max: 16_777_216,
  },
  maxToolResponseBytes: {
    variable: CONFIG_VARIABLES.maxToolResponseBytes,
    min: 1_024,
    max: 16_777_216,
  },
  maxConcurrentRequests: {
    variable: CONFIG_VARIABLES.maxConcurrentRequests,
    min: 1,
    max: 256,
  },
  maxRequestsPerSecond: {
    variable: CONFIG_VARIABLES.maxRequestsPerSecond,
    min: 1,
    max: 10_000,
  },
};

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

function parseLimit(field: keyof OperationalLimits, raw: string | undefined): number {
  const spec = LIMIT_SPECS[field];
  if (raw === undefined) {
    return DEFAULT_LIMITS[field];
  }

  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    if (Number.isSafeInteger(value) && value >= spec.min && value <= spec.max) {
      return value;
    }
  }

  throw new ConfigError({
    code: 'invalid-limit',
    variable: spec.variable,
    value: raw,
    accepted: `an integer from ${spec.min} to ${spec.max}`,
    detail: `invalid value ${JSON.stringify(raw)}`,
  });
}

function parseLimits(env: Readonly<Record<string, string | undefined>>): OperationalLimits {
  return {
    maxSessions: parseLimit('maxSessions', env[CONFIG_VARIABLES.maxSessions]),
    maxBufferedEvents: parseLimit('maxBufferedEvents', env[CONFIG_VARIABLES.maxBufferedEvents]),
    eventCapacity: parseLimit('eventCapacity', env[CONFIG_VARIABLES.eventCapacity]),
    maxRecordBytes: parseLimit('maxRecordBytes', env[CONFIG_VARIABLES.maxRecordBytes]),
    stderrTailBytes: parseLimit('stderrTailBytes', env[CONFIG_VARIABLES.stderrTailBytes]),
    maxPendingRequests: parseLimit('maxPendingRequests', env[CONFIG_VARIABLES.maxPendingRequests]),
    requestTimeoutMs: parseLimit('requestTimeoutMs', env[CONFIG_VARIABLES.requestTimeoutMs]),
    dialogTimeoutMs: parseLimit('dialogTimeoutMs', env[CONFIG_VARIABLES.dialogTimeoutMs]),
    maxPendingDialogs: parseLimit('maxPendingDialogs', env[CONFIG_VARIABLES.maxPendingDialogs]),
    maxSettledDialogs: parseLimit('maxSettledDialogs', env[CONFIG_VARIABLES.maxSettledDialogs]),
    maxDialogEvents: parseLimit('maxDialogEvents', env[CONFIG_VARIABLES.maxDialogEvents]),
    maxRetainedRuntimes: parseLimit(
      'maxRetainedRuntimes',
      env[CONFIG_VARIABLES.maxRetainedRuntimes],
    ),
    maxToolInputBytes: parseLimit('maxToolInputBytes', env[CONFIG_VARIABLES.maxToolInputBytes]),
    maxToolResponseBytes: parseLimit(
      'maxToolResponseBytes',
      env[CONFIG_VARIABLES.maxToolResponseBytes],
    ),
    maxConcurrentRequests: parseLimit(
      'maxConcurrentRequests',
      env[CONFIG_VARIABLES.maxConcurrentRequests],
    ),
    maxRequestsPerSecond: parseLimit(
      'maxRequestsPerSecond',
      env[CONFIG_VARIABLES.maxRequestsPerSecond],
    ),
  };
}

/** Capability flag for managed RPC children (`docs/security.md` §3). */
export const INTERACTIVE_HOST_ENV = 'GENTLE_SHELL_INTERACTIVE_HOST';

/** The exact value of the capability flag when it is set. */
const INTERACTIVE_HOST_ENV_VALUE = '1';

/**
 * Host variables a managed child may inherit, case-insensitively.
 *
 * The list is explicit rather than prefix-based: a working shell environment
 * (PATH, HOME, temp directories, locale, terminal metadata, XDG locations),
 * Windows process essentials, GitHub tokens used by delegated git operations,
 * and only the provider/auth variables Gentle Shell actually reads. Anything
 * not listed is dropped, so arbitrary host secrets (database URLs, unrelated
 * cloud tokens, suffix-sharing credentials) never reach a child.
 */
const ALLOWED_ENV_NAMES: ReadonlySet<string> = new Set([
  // Shell, locale, terminal and platform basics.
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_PAPER',
  'LC_NAME',
  'LC_ADDRESS',
  'LC_TELEPHONE',
  'LC_MEASUREMENT',
  'LC_IDENTIFICATION',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  // GitHub credentials for delegated git-related work and Copilot auth.
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  // Anthropic (API key, bearer token, OAuth, workload identity federation).
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_SERVICE_ACCOUNT_ID',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'ANTHROPIC_WORKSPACE_ID',
  // OpenAI and Azure OpenAI.
  'OPENAI_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_BASE_URL',
  'AZURE_OPENAI_RESOURCE_NAME',
  'AZURE_OPENAI_API_VERSION',
  'AZURE_OPENAI_DEPLOYMENT_NAME_MAP',
  // Google Gemini and Vertex AI.
  'GEMINI_API_KEY',
  'GOOGLE_CLOUD_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  // Amazon Bedrock and the standard AWS credential chain.
  'AWS_PROFILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  // Other providers supported by Gentle Shell/Pi, one explicit variable each.
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'XAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'CEREBRAS_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'HF_TOKEN',
  'ANT_LING_API_KEY',
  'NVIDIA_API_KEY',
  'AI_GATEWAY_API_KEY',
  'ZAI_API_KEY',
  'ZAI_CODING_CN_API_KEY',
  'OPENCODE_API_KEY',
  'RADIUS_API_KEY',
  'TYPESAFE_API_KEY',
  'BASETEN_API_KEY',
  'KIMI_API_KEY',
  'META_API_KEY',
  'MINIMAX_API_KEY',
  'MINIMAX_CN_API_KEY',
  'MOONSHOT_API_KEY',
  'QWEN_TOKEN_PLAN_API_KEY',
  'QWEN_TOKEN_PLAN_CN_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
  'XIAOMI_API_KEY',
  'XIAOMI_TOKEN_PLAN_CN_API_KEY',
  'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  // Cloudflare Workers AI / AI Gateway configuration.
  'CLOUDFLARE_API_KEY',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_GATEWAY_ID',
]);

/**
 * Explicit deny list; deny wins over any allow entry.
 *
 * These variables can change runtime behavior or inject a preloaded library or
 * shell startup file into a child, and the capability flag is never inherited.
 * `AWS_BEDROCK_SKIP_AUTH` is a provider-prefixed unsafe runtime switch that must
 * never pass even if a future allow entry were to name it.
 */
const DENIED_ENV_NAMES: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FALLBACK_FRAMEWORK_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'IFS',
  'CDPATH',
  'GLOBIGNORE',
  'PS4',
  'PROMPT_COMMAND',
  'AWS_BEDROCK_SKIP_AUTH',
  INTERACTIVE_HOST_ENV,
]);

/** Prefixes that are always denied, even if an allow entry could match. */
const DENIED_ENV_PREFIXES: readonly string[] = [
  'NODE_',
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
  'GENTLE_MCP_',
  'GENTLE_SHELL_',
  'NPM_CONFIG_',
];

/** True when `name` is on the child environment allow-list and not denied. */
function isAllowedChildEnvName(name: string): boolean {
  const key = name.toUpperCase();
  if (DENIED_ENV_NAMES.has(key) || DENIED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false;
  }
  return ALLOWED_ENV_NAMES.has(key);
}

/** Options for {@link buildChildEnvironment}. */
export interface ChildEnvironmentOptions {
  /**
   * Set `GENTLE_SHELL_INTERACTIVE_HOST=1`. Defaults to `false`, so only a
   * managed RPC transport opts in explicitly and any other child (including the
   * version probe) never receives the capability flag by accident.
   */
  readonly interactiveHost?: boolean;
}

/**
 * Builds the environment of a child process from the server's environment.
 *
 * Every entry is filtered through the allow/deny policy, never mutated in place,
 * and the capability flag is forced to exactly `"1"` only when the caller opts
 * in with `interactiveHost: true` (managed RPC children), regardless of any
 * host value. Every other caller receives no flag at all.
 */
export function buildChildEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  options: ChildEnvironmentOptions = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !isAllowedChildEnvName(name)) {
      continue;
    }
    result[name] = value;
  }
  if (options.interactiveHost === true) {
    result[INTERACTIVE_HOST_ENV] = INTERACTIVE_HOST_ENV_VALUE;
  }
  return result;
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
    limits: parseLimits(env),
  };
}
