#!/usr/bin/env node
/**
 * Test double for `gentle-shell --version --json`.
 *
 * The session plane gates every spawn on that probe (`docs/architecture.md:566`),
 * so the probe's own failure matrix is exercised here instead of against a real
 * launcher. Test controls use allow-listed provider variable names so the probe
 * exercises the real environment policy: `ANTHROPIC_API_KEY` selects the mode,
 * `OPENAI_API_KEY` holds the argv record path, and `GEMINI_API_KEY` carries the
 * flood byte count. Diagnostics go to stderr only; stdout carries the probe
 * payload only.
 */

import { writeFileSync } from 'node:fs';

const REFERENCE = {
  schema: 'gentle-shell.version/v1',
  gentleShell: '5.3.0',
  pi: '1.10.0',
  home: { mode: 'isolated', dir: '/tmp/gentle-shell-home' },
};

const mode = process.env.ANTHROPIC_API_KEY ?? 'ok';
const argvFile = process.env.OPENAI_API_KEY;
if (argvFile) {
  writeFileSync(argvFile, JSON.stringify(process.argv.slice(2)), 'utf8');
}

const emit = (text) => {
  process.stdout.write(text);
};

switch (mode) {
  case 'ok':
    emit(`${JSON.stringify(REFERENCE)}\n`);
    break;
  case 'old':
    emit(`${JSON.stringify({ ...REFERENCE, gentleShell: '5.0.0' })}\n`);
    break;
  case 'pi-null':
    emit(`${JSON.stringify({ ...REFERENCE, pi: null })}\n`);
    break;
  case 'unparseable':
    emit('this is not json\n');
    break;
  case 'empty':
    break;
  case 'fail':
    process.stderr.write('the version probe is unavailable\n');
    process.exitCode = 3;
    break;
  case 'flood':
    emit('x'.repeat(Number.parseInt(process.env.GEMINI_API_KEY ?? '262144', 10)));
    break;
  case 'hang': {
    // Holds the event loop open so only the probe's killing makes it exit.
    const holdOpen = () => {
      setTimeout(holdOpen, 60_000);
    };
    holdOpen();
    break;
  }
  default:
    process.stderr.write(`unknown probe mode: ${mode}\n`);
    process.exitCode = 64;
}
