/**
 * CLI surface tests (issue #8, S10).
 *
 * The bin runs `main()` on load, so nothing in `src/index.ts` can be imported by a
 * test. The pure pieces live in `src/cli.ts` and are pinned here: which argument
 * means what, and how the help text lays out the tool list.
 */
import { describe, expect, it } from 'vitest';

import {
  HELP_WIDTH,
  classifyCliArgs,
  describeArgument,
  renderHelpText,
  renderToolNames,
} from '../src/cli.js';
import { CONFIG_VARIABLES, DEFAULT_LIMITS, LIMIT_VARIABLES } from '../src/config.js';
import { TOOL_NAMES } from '../src/mcp/tools/index.js';

describe('classifyCliArgs', () => {
  it('runs the server when no argument is given', () => {
    expect(classifyCliArgs([])).toEqual({ kind: 'run' });
  });

  it('answers the help flags', () => {
    expect(classifyCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(classifyCliArgs(['-h'])).toEqual({ kind: 'help' });
  });

  it('answers the version flags', () => {
    expect(classifyCliArgs(['--version'])).toEqual({ kind: 'version' });
    expect(classifyCliArgs(['-v'])).toEqual({ kind: 'version' });
  });

  it('reports an unknown argument instead of starting', () => {
    expect(classifyCliArgs(['--nope'])).toEqual({ kind: 'unknown', argument: '--nope' });
    expect(classifyCliArgs(['serve'])).toEqual({ kind: 'unknown', argument: 'serve' });
  });

  it('selects a config file with --config or --config=<path>', () => {
    expect(classifyCliArgs(['--config', '/tmp/mcp.json'])).toEqual({
      kind: 'run',
      configPath: '/tmp/mcp.json',
    });
    expect(classifyCliArgs(['--config=/tmp/mcp.json'])).toEqual({
      kind: 'run',
      configPath: '/tmp/mcp.json',
    });
    expect(classifyCliArgs(['--config', '/tmp/mcp.json', '--help'])).toEqual({ kind: 'help' });
  });

  it('rejects a missing, empty, or duplicate config option clearly', () => {
    for (const argv of [
      ['--config'],
      ['--config', '   '],
      ['--config='],
      ['--config', '--help'],
      ['--config', '--config=/x'],
      ['--config', '/a', '--config', '/b'],
    ]) {
      const intent = classifyCliArgs(argv);
      expect(intent.kind).toBe('invalid');
      if (intent.kind === 'invalid') {
        expect(intent.detail).toContain('--config');
      }
    }
  });
});

describe('renderToolNames', () => {
  it('lists every documented tool and nothing else', () => {
    const rendered = renderToolNames();
    for (const name of TOOL_NAMES) {
      expect(rendered).toContain(name);
    }
    const renderedNames = rendered.split(/[,\s]+/).filter((entry) => entry !== '');
    expect(renderedNames.sort()).toEqual([...TOOL_NAMES].sort());
  });

  it('wraps every line to the help width', () => {
    for (const line of renderToolNames().split('\n')) {
      expect(line.length).toBeLessThanOrEqual(HELP_WIDTH);
    }
  });

  it('keeps a line that lands exactly on the width inside it, comma included', () => {
    // Two names whose joined line is exactly HELP_WIDTH characters once the
    // separating comma is appended. The wrap is decided before that comma, so the
    // emitted line stays inside the width instead of one column over it.
    const first = 'a'.repeat(30);
    const second = 'b'.repeat(HELP_WIDTH - 2 - 30 - 2);
    const lines = renderToolNames([first, second]).split('\n');

    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(HELP_WIDTH);
    }
    expect(lines[0]).toBe(`  ${first},`);
  });

  it('keeps one name per line when the names are long, never dropping one', () => {
    const long = ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(20)];
    const lines = renderToolNames(long).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.join('')).toContain('a'.repeat(60));
    expect(lines.join('')).toContain('b'.repeat(60));
  });
});

describe('describeArgument', () => {
  it('replaces control bytes so one argument cannot forge a log line', () => {
    expect(describeArgument('a\nb')).toBe('a?b');
    expect(describeArgument('\u001b[31mred')).toBe('?[31mred');
    expect(describeArgument('tab\there')).toBe('tab?here');
  });

  it('cuts a hostile long value instead of echoing all of it', () => {
    const rendered = describeArgument('x'.repeat(500));
    expect(rendered.length).toBe(83);
    expect(rendered.endsWith('...')).toBe(true);
  });

  it('leaves an ordinary argument alone', () => {
    expect(describeArgument('--nope')).toBe('--nope');
  });
});

describe('renderHelpText', () => {
  it('names the version, the flags, the environment, and the tool list', () => {
    const text = renderHelpText('9.9.9');
    expect(text).toContain('gentle-mcp 9.9.9');
    expect(text).toContain('--help');
    expect(text).toContain('--version');
    expect(text).toContain('--config <path>');
    expect(text).toContain('GENTLE_MCP_CONFIG');
    expect(text).toContain('GENTLE_MCP_WORKSPACE_ROOTS');
    expect(text).toContain('GENTLE_MCP_MAX_SESSIONS');
    expect(text).toContain('GENTLE_MCP_MAX_PENDING_DIALOGS');
    expect(LIMIT_VARIABLES).toEqual(
      Object.keys(DEFAULT_LIMITS).map(
        (field) => CONFIG_VARIABLES[field as keyof typeof CONFIG_VARIABLES],
      ),
    );
    for (const variable of LIMIT_VARIABLES) {
      expect(text).toContain(variable);
    }
    expect(text).toContain('path list separator');
    expect(text).toContain('silent');
    expect(text).toContain('gentle_create_session');
    expect(text).toContain('stdout carries the MCP protocol');
  });
});
