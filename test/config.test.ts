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
