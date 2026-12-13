import { delimiter, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CONFIG_VARIABLES,
  ConfigError,
  DEFAULT_GENTLE_SHELL_BIN,
  DEFAULT_LOG_LEVEL,
  LOG_LEVELS,
  MESSAGE_LEVELS,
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
    expect(Object.keys(config).sort()).toEqual(['gentleShellBin', 'logLevel', 'workspaceRoots']);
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
