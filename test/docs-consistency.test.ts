import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SUPPORTED_GENTLE_SHELL_MIN, SUPPORTED_PI_MIN } from '../src/compat.js';
import {
  CONFIG_FILE_VARIABLE,
  CONFIG_VARIABLES,
  DEFAULT_GENTLE_SHELL_BIN,
  DEFAULT_LIMITS,
  DEFAULT_LOG_LEVEL,
} from '../src/config.js';
import { TOOL_NAMES } from '../src/mcp/tools/index.js';

describe('documentation consistency', () => {
  it('documents every registered MCP tool exactly once in docs/mcp-tools.md', () => {
    const doc = readFileSync(resolve('docs/mcp-tools.md'), 'utf8');
    const headings = [...doc.matchAll(/^### (gentle_[a-z_]+)$/gm)].map((match) => match[1]);
    expect(headings.sort()).toEqual([...TOOL_NAMES].sort());
  });

  it('documents every configuration variable and documented default in README', () => {
    const readme = readFileSync(resolve('README.md'), 'utf8');
    for (const variable of [CONFIG_FILE_VARIABLE, ...Object.values(CONFIG_VARIABLES)]) {
      expect(readme, variable).toContain(`\`${variable}\``);
    }

    const rows = readme.split('\n');
    const rowFor = (variable: string): string => {
      const row = rows.find((line) => line.startsWith(`| \`${variable}\``));
      if (row === undefined) {
        throw new Error(`README has no row for ${variable}`);
      }
      return row;
    };

    expect(rowFor(CONFIG_VARIABLES.gentleShellBin)).toContain(`\`${DEFAULT_GENTLE_SHELL_BIN}\``);
    expect(rowFor(CONFIG_VARIABLES.logLevel)).toContain(`\`${DEFAULT_LOG_LEVEL}\``);
    for (const [field, value] of Object.entries(DEFAULT_LIMITS)) {
      const variable = CONFIG_VARIABLES[field as keyof typeof CONFIG_VARIABLES];
      expect(rowFor(variable), variable).toContain(`\`${value}\``);
    }
  });

  it('keeps documented prerequisites, interactive-host behavior, controller policy, and troubleshooting aligned', () => {
    const readme = readFileSync(resolve('README.md'), 'utf8');
    const operations = readFileSync(resolve('docs/operations.md'), 'utf8');
    const controller = readFileSync(resolve('docs/controller-guide.md'), 'utf8');
    const tools = readFileSync(resolve('docs/mcp-tools.md'), 'utf8');

    for (const doc of [readme, operations]) {
      expect(doc).toContain(SUPPORTED_GENTLE_SHELL_MIN);
      expect(doc).toContain(SUPPORTED_PI_MIN);
      expect(doc).toContain('GENTLE_SHELL_INTERACTIVE_HOST=1');
    }
    expect(controller).toContain('GENTLE_SHELL_INTERACTIVE_HOST=1');
    for (const escalation of [
      'provider consent',
      'maintenance authorization',
      'production deploy',
      'destructive',
      'secret',
      'preference',
      'outside the granted task scope',
    ]) {
      expect(controller.toLowerCase()).toContain(escalation);
    }
    for (const symptom of [
      'Server exits before connecting',
      'RPC protocol mismatch',
      'Desktop feature reports unsupported method',
      'Dialog stays pending',
      'Child exited unexpectedly',
      'Workspace permission or path error',
    ]) {
      expect(operations).toContain(symptom);
    }
    expect(tools).toContain('ToolErrorBody');
    expect(operations).toContain('## 8. Release, upgrade, and rollback');
  });
});
