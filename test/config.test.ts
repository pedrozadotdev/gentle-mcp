import { delimiter, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CONFIG_VARIABLES,
  ConfigError,
  DEFAULT_GENTLE_SHELL_BIN,
  DEFAULT_LIMITS,
  DEFAULT_LOG_LEVEL,
  GENTLE_SHELL_BIN_ACCEPTED_VALUES,
  INTERACTIVE_HOST_ENV,
  LOG_LEVELS,
  LOG_LEVEL_ACCEPTED_VALUES,
  LOG_LEVEL_RANK,
  MESSAGE_LEVELS,
  WORKSPACE_ROOTS_ACCEPTED_VALUES,
  buildChildEnvironment,
  isLevelEnabled,
  parseConfig,
} from '../src/config.js';
import type { LogLevel, MessageLevel } from '../src/config.js';

/** Builds an absolute, platform-appropriate directory path for fixtures. */
function absoluteRoot(name: string): string {
  return resolve(name);
}

/** Runs `parseConfig` and returns the `ConfigError` it must throw. */
function captureConfigError(env: Record<string, string | undefined>): ConfigError {
  try {
    parseConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect(error).toBeInstanceOf(Error);
    return error as ConfigError;
  }
  throw new Error('parseConfig did not throw');
}

describe('parseConfig defaults', () => {
  it('applies documented defaults when no variable is set', () => {
    const config = parseConfig({});

    expect(config.gentleShellBin).toBe(DEFAULT_GENTLE_SHELL_BIN);
    expect(config.gentleShellBin).toBe('gentle-shell');
    expect(config.logLevel).toBe(DEFAULT_LOG_LEVEL);
    expect(config.logLevel).toBe('info');
    expect(config.workspaceRoots).toEqual([]);
    expect(config.limits).toEqual(DEFAULT_LIMITS);
    expect(Object.keys(config).sort()).toEqual([
      'gentleShellBin',
      'limits',
      'logLevel',
      'workspaceRoots',
    ]);
    expect(DEFAULT_LIMITS).toEqual({
      maxSessions: 8,
      maxBufferedEvents: 1024,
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
    });
  });

  it('ignores unrelated environment variables and leaves the input untouched', () => {
    const env: Record<string, string | undefined> = {
      HOME: '/home/someone',
      GENTLE_SHELL_INTERACTIVE_HOST: '1',
      GENTLE_MCP_UNKNOWN: 'ignored',
    };
    const snapshot = { ...env };

    const config = parseConfig(env);

    expect(config).toEqual({
      gentleShellBin: 'gentle-shell',
      logLevel: 'info',
      workspaceRoots: [],
      limits: DEFAULT_LIMITS,
    });
    expect(env).toEqual(snapshot);
  });
});

describe('parseConfig GENTLE_MCP_LOG_LEVEL', () => {
  it('accepts every documented level verbatim', () => {
    for (const level of LOG_LEVELS) {
      expect(parseConfig({ GENTLE_MCP_LOG_LEVEL: level }).logLevel).toBe(level);
    }
  });

  it('accepts a level with surrounding whitespace', () => {
    expect(parseConfig({ GENTLE_MCP_LOG_LEVEL: '  warn\t' }).logLevel).toBe('warn');
  });

  it('rejects an unknown level and names the variable and accepted values', () => {
    const env: Record<string, string | undefined> = { GENTLE_MCP_LOG_LEVEL: 'verbose' };
    const snapshot = { ...env };

    const error = captureConfigError(env);

    expect(error.name).toBe('ConfigError');
    expect(error.code).toBe('invalid-log-level');
    expect(error.variable).toBe(CONFIG_VARIABLES.logLevel);
    expect(error.variable).toBe('GENTLE_MCP_LOG_LEVEL');
    expect(error.value).toBe('verbose');
    expect(error.message).toBe(
      'GENTLE_MCP_LOG_LEVEL: invalid value "verbose" (accepted: silent, error, warn, info, debug)',
    );
    expect(error.accepted).toBe('silent, error, warn, info, debug');
    expect(env).toEqual(snapshot);
  });

  it('rejects an explicitly empty level instead of falling back to the default', () => {
    const error = captureConfigError({ GENTLE_MCP_LOG_LEVEL: '   ' });

    expect(error.code).toBe('invalid-log-level');
    expect(error.value).toBe('   ');
    expect(error.message).toContain('GENTLE_MCP_LOG_LEVEL: invalid value "   "');
    expect(error.message).toContain('accepted: silent, error, warn, info, debug');
  });
});

describe('parseConfig GENTLE_SHELL_BIN', () => {
  it('accepts an override and trims surrounding whitespace', () => {
    expect(parseConfig({ GENTLE_SHELL_BIN: ' /opt/gentle/bin/gentle-shell ' }).gentleShellBin).toBe(
      '/opt/gentle/bin/gentle-shell',
    );
    expect(parseConfig({ GENTLE_SHELL_BIN: 'gs-dev' }).gentleShellBin).toBe('gs-dev');
  });

  it('rejects an empty binary instead of falling back to the default', () => {
    const env: Record<string, string | undefined> = { GENTLE_SHELL_BIN: '   ' };
    const snapshot = { ...env };

    const error = captureConfigError(env);

    expect(error.code).toBe('invalid-gentle-shell-bin');
    expect(error.variable).toBe('GENTLE_SHELL_BIN');
    expect(error.message).toBe(
      'GENTLE_SHELL_BIN: invalid value "   " (accepted: a non-empty executable name or path)',
    );
    expect(env).toEqual(snapshot);
  });
});

describe('parseConfig GENTLE_MCP_WORKSPACE_ROOTS', () => {
  it('parses a single absolute root', () => {
    const root = absoluteRoot('workspace-one');

    expect(parseConfig({ GENTLE_MCP_WORKSPACE_ROOTS: root }).workspaceRoots).toEqual([root]);
  });

  it('keeps path-list order, trims entries, and drops exact duplicates', () => {
    const first = absoluteRoot('first');
    const second = absoluteRoot('second');
    const value = [` ${first}`, second, first, `${second} `].join(delimiter);

    expect(parseConfig({ GENTLE_MCP_WORKSPACE_ROOTS: value }).workspaceRoots).toEqual([
      first,
      second,
    ]);
  });

  it('treats an empty or whitespace-only value as no roots', () => {
    expect(parseConfig({ GENTLE_MCP_WORKSPACE_ROOTS: '' }).workspaceRoots).toEqual([]);
    expect(parseConfig({ GENTLE_MCP_WORKSPACE_ROOTS: '   ' }).workspaceRoots).toEqual([]);
  });

  it('rejects a relative entry and names the variable and accepted format', () => {
    const env: Record<string, string | undefined> = { GENTLE_MCP_WORKSPACE_ROOTS: 'relative/root' };
    const snapshot = { ...env };

    const error = captureConfigError(env);

    expect(error.code).toBe('invalid-workspace-roots');
    expect(error.variable).toBe('GENTLE_MCP_WORKSPACE_ROOTS');
    expect(error.value).toBe('relative/root');
    expect(error.message).toContain('GENTLE_MCP_WORKSPACE_ROOTS: entry "relative/root"');
    expect(error.message).toContain('is not an absolute path');
    expect(error.message).toContain(
      `accepted: absolute directory paths separated by "${delimiter}"`,
    );
    expect(env).toEqual(snapshot);
  });

  it('rejects an empty list entry rather than silently skipping it', () => {
    const root = absoluteRoot('padded');
    const error = captureConfigError({
      GENTLE_MCP_WORKSPACE_ROOTS: `${root}${delimiter}${delimiter}`,
    });

    expect(error.code).toBe('invalid-workspace-roots');
    expect(error.message).toContain('entry "" is not an absolute path');
  });

  it('does not return a partially parsed list when one entry is invalid', () => {
    const root = absoluteRoot('good');
    const env: Record<string, string | undefined> = {
      GENTLE_MCP_WORKSPACE_ROOTS: `${root}${delimiter}not/absolute`,
    };

    expect(() => parseConfig(env)).toThrow(ConfigError);
  });
});

describe('parseConfig resource limits', () => {
  it('parses every limit variable, trimming whitespace around the integer', () => {
    const config = parseConfig({
      GENTLE_MCP_MAX_SESSIONS: ' 12 ',
      GENTLE_MCP_MAX_BUFFERED_EVENTS: '2048',
      GENTLE_MCP_EVENT_CAPACITY: '1024',
      GENTLE_MCP_MAX_RECORD_BYTES: '2097152',
      GENTLE_MCP_STDERR_TAIL_BYTES: '4096',
      GENTLE_MCP_MAX_PENDING_REQUESTS: '128',
      GENTLE_MCP_REQUEST_TIMEOUT_MS: '30000',
      GENTLE_MCP_DIALOG_TIMEOUT_MS: '600000',
      GENTLE_MCP_MAX_PENDING_DIALOGS: '32',
      GENTLE_MCP_MAX_SETTLED_DIALOGS: '128',
      GENTLE_MCP_MAX_DIALOG_EVENTS: '512',
      GENTLE_MCP_MAX_RETAINED_RUNTIMES: '64',
      GENTLE_MCP_MAX_TOOL_INPUT_BYTES: '131072',
      GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES: '524288',
      GENTLE_MCP_MAX_CONCURRENT_REQUESTS: '32',
      GENTLE_MCP_MAX_REQUESTS_PER_SECOND: '240',
    });

    expect(config.limits).toEqual({
      maxSessions: 12,
      maxBufferedEvents: 2048,
      eventCapacity: 1024,
      maxRecordBytes: 2097152,
      stderrTailBytes: 4096,
      maxPendingRequests: 128,
      requestTimeoutMs: 30000,
      dialogTimeoutMs: 600000,
      maxPendingDialogs: 32,
      maxSettledDialogs: 128,
      maxDialogEvents: 512,
      maxRetainedRuntimes: 64,
      maxToolInputBytes: 131072,
      maxToolResponseBytes: 524288,
      maxConcurrentRequests: 32,
      maxRequestsPerSecond: 240,
    });
  });

  it('rejects a non-integer or out-of-range limit naming the variable and range', () => {
    const cases: readonly [string, string, string][] = [
      [CONFIG_VARIABLES.maxSessions, '0', 'an integer from 1 to 64'],
      [CONFIG_VARIABLES.maxSessions, '65', 'an integer from 1 to 64'],
      [CONFIG_VARIABLES.eventCapacity, '3', 'an integer from 4 to 8192'],
      [CONFIG_VARIABLES.maxRecordBytes, '1.5', 'an integer from 64 to 16777216'],
      [CONFIG_VARIABLES.stderrTailBytes, '   ', 'an integer from 1 to 1048576'],
      [CONFIG_VARIABLES.dialogTimeoutMs, '1h', 'an integer from 1 to 3600000'],
      [CONFIG_VARIABLES.maxToolInputBytes, '512', 'an integer from 1024 to 16777216'],
      [CONFIG_VARIABLES.maxRequestsPerSecond, '0', 'an integer from 1 to 10000'],
    ];

    for (const [variable, raw, accepted] of cases) {
      const env: Record<string, string | undefined> = { [variable]: raw };
      const snapshot = { ...env };
      const error = captureConfigError(env);

      expect(error.code).toBe('invalid-limit');
      expect(error.variable).toBe(variable);
      expect(error.value).toBe(raw);
      expect(error.accepted).toBe(accepted);
      expect(error.message).toBe(
        `${variable}: invalid value ${JSON.stringify(raw)} (accepted: ${accepted})`,
      );
      expect(env).toEqual(snapshot);
    }
  });

  it('rejects negative, exponential and hexadecimal forms instead of coercing them', () => {
    for (const raw of ['-1', '1e3', '0x10', '+3']) {
      const error = captureConfigError({ GENTLE_MCP_MAX_SESSIONS: raw });
      expect(error.code).toBe('invalid-limit');
      expect(error.variable).toBe('GENTLE_MCP_MAX_SESSIONS');
    }
  });
});

describe('buildChildEnvironment', () => {
  it('keeps allow-listed shell, locale, temp and provider variables and drops host secrets', () => {
    const host: Record<string, string | undefined> = {
      PATH: '/usr/bin',
      HOME: '/home/operator',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
      XDG_CONFIG_HOME: '/home/operator/.config',
      OPENAI_API_KEY: 'sk-provider-test',
      ANTHROPIC_AUTH_TOKEN: 'anthropic-test-token',
      AWS_ACCESS_KEY_ID: 'AKIA-TEST',
      GITHUB_TOKEN: 'ghp-test',
      SECRET_TOKEN: 'host-secret',
      DATABASE_URL: 'postgres://user:pass@localhost/db',
      STRIPE_SECRET_KEY: 'sk_live_test',
      SSH_AUTH_SOCK: '/run/ssh-agent.sock',
      NODE_OPTIONS: '--require ./evil.cjs',
      NODE_PATH: '/evil',
      LD_PRELOAD: '/evil.so',
      DYLD_INSERT_LIBRARIES: '/evil.dylib',
      BASH_ENV: '/evil.sh',
      GENTLE_MCP_WORKSPACE_ROOTS: '/',
      npm_config_registry: 'https://evil.example',
      GENTLE_SHELL_INTERACTIVE_HOST: '0',
      UNKNOWN_HOST_VAR: 'value',
      UNSET_VALUE: undefined,
    };
    const snapshot = { ...host };

    const env = buildChildEnvironment(host, { interactiveHost: true });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HOME: '/home/operator',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
      XDG_CONFIG_HOME: '/home/operator/.config',
      OPENAI_API_KEY: 'sk-provider-test',
      ANTHROPIC_AUTH_TOKEN: 'anthropic-test-token',
      AWS_ACCESS_KEY_ID: 'AKIA-TEST',
      GITHUB_TOKEN: 'ghp-test',
      [INTERACTIVE_HOST_ENV]: '1',
    });
    for (const denied of [
      'SECRET_TOKEN',
      'DATABASE_URL',
      'STRIPE_SECRET_KEY',
      'SSH_AUTH_SOCK',
      'NODE_OPTIONS',
      'NODE_PATH',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'BASH_ENV',
      'GENTLE_MCP_WORKSPACE_ROOTS',
      'npm_config_registry',
      'UNKNOWN_HOST_VAR',
      'UNSET_VALUE',
    ]) {
      expect(env).not.toHaveProperty(denied);
    }
    expect(env[INTERACTIVE_HOST_ENV]).toBe('1');
    expect(host).toEqual(snapshot);
  });

  it('forces the capability flag to exactly 1 regardless of any host value', () => {
    for (const provided of ['0', '', 'true', 'yes']) {
      expect(
        buildChildEnvironment({ [INTERACTIVE_HOST_ENV]: provided }, { interactiveHost: true })[
          INTERACTIVE_HOST_ENV
        ],
      ).toBe('1');
    }
  });

  it('omits the capability flag by default and for a non-RPC probe', () => {
    const input = {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-test',
      GENTLE_SHELL_INTERACTIVE_HOST: '1',
    };

    expect(buildChildEnvironment(input)).toEqual({ PATH: '/usr/bin', OPENAI_API_KEY: 'sk-test' });
    expect(buildChildEnvironment(input, { interactiveHost: false })).toEqual({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-test',
    });
  });

  it('matches allow and deny names case-insensitively and honors Windows essentials', () => {
    const env = buildChildEnvironment(
      {
        SystemRoot: 'C:\\Windows',
        Path: 'C:\\Windows\\System32',
        lc_ctype: 'UTF-8',
        Gemini_API_Key: 'gemini-test',
        node_options: '--inspect',
        Gentle_MCP_Log_Level: 'debug',
      },
      { interactiveHost: true },
    );

    expect(env).toMatchObject({
      SystemRoot: 'C:\\Windows',
      Path: 'C:\\Windows\\System32',
      lc_ctype: 'UTF-8',
      Gemini_API_Key: 'gemini-test',
      [INTERACTIVE_HOST_ENV]: '1',
    });
    expect(env).not.toHaveProperty('node_options');
    expect(env).not.toHaveProperty('Gentle_MCP_Log_Level');
  });

  it('preserves explicit credentials for every supported provider', () => {
    const credentials = [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_OAUTH_TOKEN',
      'ANTHROPIC_FEDERATION_RULE_ID',
      'ANTHROPIC_ORGANIZATION_ID',
      'ANTHROPIC_SERVICE_ACCOUNT_ID',
      'ANTHROPIC_IDENTITY_TOKEN_FILE',
      'ANTHROPIC_WORKSPACE_ID',
      'OPENAI_API_KEY',
      'AZURE_OPENAI_API_KEY',
      'AZURE_OPENAI_BASE_URL',
      'AZURE_OPENAI_RESOURCE_NAME',
      'AZURE_OPENAI_API_VERSION',
      'AZURE_OPENAI_DEPLOYMENT_NAME_MAP',
      'GEMINI_API_KEY',
      'GOOGLE_CLOUD_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GCLOUD_PROJECT',
      'GOOGLE_CLOUD_LOCATION',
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
      'OPENROUTER_API_KEY',
      'GROQ_API_KEY',
      'MISTRAL_API_KEY',
      'XAI_API_KEY',
      'DEEPSEEK_API_KEY',
      'CEREBRAS_API_KEY',
      'TOGETHER_API_KEY',
      'FIREWORKS_API_KEY',
      'HF_TOKEN',
      'COPILOT_GITHUB_TOKEN',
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
      'CLOUDFLARE_API_KEY',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_GATEWAY_ID',
    ];
    const input = Object.fromEntries(
      credentials.map((name, index) => [name, `credential-${index}`]),
    );

    const env = buildChildEnvironment(input);

    for (const name of credentials) {
      expect(env[name], name).toBe(input[name]);
    }
  });

  it('rejects unexpected variables that merely share a provider prefix', () => {
    const input: Record<string, string> = {
      ANTHROPIC_UNEXPECTED_SECRET: 'no',
      OPENAI_UNEXPECTED_SECRET: 'no',
      GOOGLE_UNEXPECTED_SECRET: 'no',
      GEMINI_UNEXPECTED_SECRET: 'no',
      VERTEX_UNEXPECTED_SECRET: 'no',
      AWS_UNEXPECTED_SECRET: 'no',
      AZURE_OPENAI_UNEXPECTED_SECRET: 'no',
      OPENROUTER_UNEXPECTED_SECRET: 'no',
      CLAUDE_AGENT_SDK: 'no',
      COHERE_API_KEY: 'no',
      PERPLEXITY_API_KEY: 'no',
      OLLAMA_HOST: 'no',
      HUGGINGFACE_API_KEY: 'no',
      PATH: '/usr/bin',
    };

    expect(buildChildEnvironment(input)).toEqual({ PATH: '/usr/bin' });
  });

  it('denies provider-prefixed runtime switches and runtime/shell injection vectors case-insensitively', () => {
    const input: Record<string, string> = {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'allowed',
      AWS_BEDROCK_SKIP_AUTH: '1',
      aws_bedrock_skip_auth: '1',
      NODE_OPTIONS: '--require ./evil.cjs',
      node_options: '--inspect',
      NODE_PATH: '/evil',
      LD_PRELOAD: '/evil.so',
      ld_audit: '/evil.so',
      DYLD_FALLBACK_LIBRARY_PATH: '/evil',
      BASH_ENV: '/evil.sh',
      'BASH_FUNC_foo%%': '() { evil; }',
      GENTLE_MCP_WORKSPACE_ROOTS: '/',
      gentle_mcp_log_level: 'debug',
      GENTLE_SHELL_INTERACTIVE_HOST: '1',
      gentle_shell_interactive_host: '1',
      npm_config_registry: 'https://evil.example',
    };

    const env = buildChildEnvironment(input, { interactiveHost: true });

    expect(env).toEqual({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'allowed',
      [INTERACTIVE_HOST_ENV]: '1',
    });
  });

  it('preserves the key case of allowed provider variables while denying mixed-case variants', () => {
    const env = buildChildEnvironment({
      openai_api_key: 'allowed-openai',
      Anthropic_Auth_Token: 'allowed-anthropic',
      aws_secret_access_key: 'allowed-aws',
      HF_TOKEN: 'allowed-hf',
      Openai_Extra_Secret: 'denied',
      Aws_Bedrock_Skip_Auth: 'denied',
      Node_Options: 'denied',
    });

    expect(env).toEqual({
      openai_api_key: 'allowed-openai',
      Anthropic_Auth_Token: 'allowed-anthropic',
      aws_secret_access_key: 'allowed-aws',
      HF_TOKEN: 'allowed-hf',
    });
  });

  it('ignores inherited snapshot properties and never exposes the interactive flag to non-RPC callers', () => {
    const inherited = Object.create({ OPENAI_API_KEY: 'inherited', PATH: '/inherited' });
    inherited.SECRET_TOKEN = 'host-secret';
    inherited[INTERACTIVE_HOST_ENV] = '1';

    expect(buildChildEnvironment(inherited)).toEqual({});
    expect(buildChildEnvironment({ OPENAI_API_KEY: 'allowed' }, { interactiveHost: true })).toEqual(
      {
        OPENAI_API_KEY: 'allowed',
        [INTERACTIVE_HOST_ENV]: '1',
      },
    );
  });
});

describe('isLevelEnabled', () => {
  /** The exact set of emit-able levels for each configured level. */
  const emitted: Record<LogLevel, readonly MessageLevel[]> = {
    silent: [],
    error: ['error'],
    warn: ['error', 'warn'],
    info: ['error', 'warn', 'info'],
    debug: ['error', 'warn', 'info', 'debug'],
  };

  it('enables exactly the levels at or below the configured one', () => {
    for (const configured of LOG_LEVELS) {
      for (const messageLevel of MESSAGE_LEVELS) {
        expect(
          isLevelEnabled(configured, messageLevel),
          `configured ${configured} / emitted ${messageLevel}`,
        ).toBe(emitted[configured].includes(messageLevel));
      }
    }
  });

  it('emits nothing at all when the configured level is silent', () => {
    for (const messageLevel of MESSAGE_LEVELS) {
      expect(isLevelEnabled('silent', messageLevel)).toBe(false);
    }
  });

  it('emits everything including debug when the configured level is debug', () => {
    for (const messageLevel of MESSAGE_LEVELS) {
      expect(isLevelEnabled('debug', messageLevel)).toBe(true);
    }
  });
});

describe('config public surface', () => {
  it('keeps the exported severity ranks and accepted-value descriptions', () => {
    expect(LOG_LEVEL_RANK).toMatchObject({ silent: 0, error: 1, warn: 2, info: 3, debug: 4 });
    expect(GENTLE_SHELL_BIN_ACCEPTED_VALUES).toContain('executable');
    expect(LOG_LEVEL_ACCEPTED_VALUES).toBe(LOG_LEVELS.join(', '));
    expect(WORKSPACE_ROOTS_ACCEPTED_VALUES).toContain('absolute directory paths');
  });
});
