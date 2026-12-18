import { readFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CONFIG_FILE_VARIABLE,
  ConfigError,
  DEFAULT_LIMITS,
  parseConfig,
  parseConfigFile,
} from '../src/config.js';

const SOURCE = '/tmp/gentle-mcp.config.json';
const WORKSPACE = resolve('workspace-one');

function captureConfigError(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error('expected a ConfigError');
}

describe('parseConfigFile', () => {
  it('parses the shipped example configuration with every documented section', () => {
    const content = readFileSync(resolve('examples/gentle-mcp.config.json'), 'utf8');
    const file = parseConfigFile(content, 'examples/gentle-mcp.config.json');

    expect(file.gentleShellBin).toBe('gentle-shell');
    expect(file.workspaceRoots).toEqual(['/absolute/path/to/workspace']);
    expect(file.logLevel).toBe('info');
    expect(file.limits).toEqual(DEFAULT_LIMITS);
    expect(file.environmentPolicy).toEqual({
      mode: 'allowlist',
      providerCredentials: 'host-environment',
      interactiveHost: 'forced-rpc',
    });
  });

  it('parses a minimal file, trims strings, and deduplicates workspace roots', () => {
    const second = resolve('workspace-two');
    const file = parseConfigFile(
      JSON.stringify({
        gentleShellBin: ' gs-dev ',
        logLevel: ' debug ',
        workspaceRoots: [` ${WORKSPACE} `, second, WORKSPACE],
        limits: { maxSessions: 12, requestTimeoutMs: 30000 },
      }),
      SOURCE,
    );

    expect(file).toEqual({
      gentleShellBin: 'gs-dev',
      logLevel: 'debug',
      workspaceRoots: [WORKSPACE, second],
      limits: { maxSessions: 12, requestTimeoutMs: 30000 },
    });
  });

  it('reports malformed JSON naming the source and accepted shape', () => {
    const error = captureConfigError(() => parseConfigFile('{ nope', SOURCE));

    expect(error.code).toBe('invalid-config-file');
    expect(error.variable).toBe(`${SOURCE} ($)`);
    expect(error.message).toContain('malformed JSON');
    expect(error.message).toContain('a JSON object with gentle-mcp configuration fields');
  });

  it('rejects a non-object root and unknown top-level or limit fields', () => {
    const rootError = captureConfigError(() => parseConfigFile('[]', SOURCE));
    expect(rootError.message).toContain('invalid value []');

    const unknownTop = captureConfigError(() =>
      parseConfigFile(JSON.stringify({ extra: true }), SOURCE),
    );
    expect(unknownTop.variable).toBe(`${SOURCE} (extra)`);
    expect(unknownTop.message).toContain('unknown configuration field "extra"');

    const unknownLimit = captureConfigError(() =>
      parseConfigFile(JSON.stringify({ limits: { maxSession: 4 } }), SOURCE),
    );
    expect(unknownLimit.variable).toBe(`${SOURCE} (limits.maxSession)`);
    expect(unknownLimit.message).toContain('unknown configuration field "maxSession"');
  });

  it('reports the index of an invalid whitespace-padded workspace root', () => {
    const error = captureConfigError(() =>
      parseConfigFile(JSON.stringify({ workspaceRoots: ['rel/path'] }), SOURCE),
    );
    expect(error.variable).toBe(`${SOURCE} (workspaceRoots[0])`);
    expect(error.message).toContain('entry "rel/path" is not an absolute path');
  });

  it('rejects wrong types, empty executable, relative roots, and invalid levels', () => {
    for (const [field, value] of [
      ['gentleShellBin', '   '],
      ['logLevel', 'verbose'],
      ['workspaceRoots', ['relative/path']],
      ['workspaceRoots', 'absolute'],
      ['limits', { maxSessions: '4' }],
      ['limits', { maxSessions: 0 }],
      ['limits', { maxRecordBytes: 1.5 }],
      ['environmentPolicy', { mode: 'passthrough' }],
    ] as const) {
      const error = captureConfigError(() =>
        parseConfigFile(JSON.stringify({ [field]: value }), SOURCE),
      );
      expect(error.code).toBe('invalid-config-file');
      expect(error.variable.startsWith(`${SOURCE} (`)).toBe(true);
    }
  });

  it('accepts only the fixed allow-list environment policy declaration', () => {
    const valid = {
      mode: 'allowlist',
      providerCredentials: 'host-environment',
      interactiveHost: 'forced-rpc',
    };
    expect(
      parseConfigFile(JSON.stringify({ environmentPolicy: valid }), SOURCE).environmentPolicy,
    ).toEqual(valid);

    const changed = captureConfigError(() =>
      parseConfigFile(
        JSON.stringify({
          environmentPolicy: { ...valid, providerCredentials: 'all' },
        }),
        SOURCE,
      ),
    );
    expect(changed.variable).toBe(`${SOURCE} (environmentPolicy.providerCredentials)`);
    expect(changed.message).toContain('does not match the shipped allow-list policy');

    const extra = captureConfigError(() =>
      parseConfigFile(JSON.stringify({ environmentPolicy: { ...valid, extra: true } }), SOURCE),
    );
    expect(extra.variable).toBe(`${SOURCE} (environmentPolicy.extra)`);
  });
});

describe('parseConfig with config file values', () => {
  const file = parseConfigFile(
    JSON.stringify({
      gentleShellBin: 'path-from-file',
      logLevel: 'debug',
      workspaceRoots: [WORKSPACE],
      limits: { maxSessions: 12, requestTimeoutMs: 30000, dialogTimeoutMs: 120000 },
    }),
    SOURCE,
  );

  it('uses file values when the environment does not override them', () => {
    const config = parseConfig({}, file);

    expect(config.gentleShellBin).toBe('path-from-file');
    expect(config.logLevel).toBe('debug');
    expect(config.workspaceRoots).toEqual([WORKSPACE]);
    expect(config.limits).toEqual({
      ...DEFAULT_LIMITS,
      maxSessions: 12,
      requestTimeoutMs: 30000,
      dialogTimeoutMs: 120000,
    });
  });

  it('lets individual environment variables override file values and keeps the rest', () => {
    const second = resolve('workspace-two');
    const config = parseConfig(
      {
        GENTLE_SHELL_BIN: 'path-from-env',
        GENTLE_MCP_LOG_LEVEL: 'warn',
        GENTLE_MCP_WORKSPACE_ROOTS: [WORKSPACE, second].join(delimiter),
        GENTLE_MCP_MAX_SESSIONS: '4',
      },
      file,
    );

    expect(config.gentleShellBin).toBe('path-from-env');
    expect(config.logLevel).toBe('warn');
    expect(config.workspaceRoots).toEqual([WORKSPACE, second]);
    expect(config.limits.maxSessions).toBe(4);
    expect(config.limits.requestTimeoutMs).toBe(30000);
    expect(config.limits.dialogTimeoutMs).toBe(120000);
  });

  it('falls back to file roots when the environment variable is explicitly blank', () => {
    const config = parseConfig({ GENTLE_MCP_WORKSPACE_ROOTS: '   ' }, file);
    expect(config.workspaceRoots).toEqual([WORKSPACE]);
  });

  it('rejects a directly constructed invalid environment policy declaration', () => {
    const error = captureConfigError(() =>
      parseConfig(
        {},
        {
          environmentPolicy: {
            mode: 'passthrough',
          } as unknown as NonNullable<typeof file.environmentPolicy>,
        },
      ),
    );
    expect(error.code).toBe('invalid-config-file');
    expect(error.message).toContain('does not match the shipped allow-list policy');
  });

  it('still rejects an invalid environment override instead of storing the file value', () => {
    const error = captureConfigError(() => parseConfig({ GENTLE_MCP_MAX_SESSIONS: '0' }, file));
    expect(error.code).toBe('invalid-limit');
    expect(error.variable).toBe('GENTLE_MCP_MAX_SESSIONS');
  });

  it('exposes the config-file variable name as GENTLE_MCP_CONFIG', () => {
    expect(CONFIG_FILE_VARIABLE).toBe('GENTLE_MCP_CONFIG');
  });
});
