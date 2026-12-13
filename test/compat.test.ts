import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SUPPORTED_GENTLE_SHELL_MIN,
  SUPPORTED_PI_MIN,
  VERSION_SCHEMA,
  checkCompatibility,
  parseVersion,
  parseVersionPayload,
} from '../src/compat.js';

/**
 * The exact single line the launcher prints for `gentle-shell --version --json`
 * (verified against gentle-pi 5.3.0 / pi 1.10.0).
 */
const REAL_PAYLOAD =
  '{"schema":"gentle-shell.version/v1","gentleShell":"5.3.0","pi":"1.10.0","home":{"mode":"isolated","dir":"/root/.gentle-shell/agent"}}';

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: VERSION_SCHEMA,
    gentleShell: '5.3.0',
    pi: '1.10.0',
    home: { mode: 'isolated', dir: '/home/someone/.gentle-shell/agent' },
    ...overrides,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseVersionPayload', () => {
  it('parses the documented gentle-shell.version/v1 payload', () => {
    const result = parseVersionPayload(REAL_PAYLOAD);

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') {
      throw new Error('expected an ok result');
    }
    expect(result.version).toEqual({
      schema: 'gentle-shell.version/v1',
      shell: '5.3.0',
      pi: '1.10.0',
      home: { mode: 'isolated', dir: '/root/.gentle-shell/agent' },
    });
  });

  it('accepts surrounding whitespace, a trailing newline, and pretty-printed JSON', () => {
    const pretty = JSON.stringify(JSON.parse(REAL_PAYLOAD), null, 2);

    for (const input of [`  ${REAL_PAYLOAD}\n`, `\n${pretty}\n`]) {
      const result = parseVersionPayload(input);
      expect(result.kind).toBe('ok');
      if (result.kind === 'ok') {
        expect(result.version.shell).toBe('5.3.0');
        expect(result.version.pi).toBe('1.10.0');
      }
    }
  });

  it('ignores unknown extra fields instead of rejecting the payload', () => {
    const result = parseVersionPayload(
      payload({ futureField: { nested: true }, another: [1, 2, 3] }),
    );

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.version.shell).toBe('5.3.0');
      expect(Object.keys(result.version).sort()).toEqual(['home', 'pi', 'schema', 'shell']);
    }
  });

  it('keeps a null pi version as null', () => {
    const result = parseVersionPayload(payload({ pi: null }));

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.version.pi).toBeNull();
    }
  });

  it('tolerates a missing home block because it is informational only', () => {
    const result = parseVersionPayload(
      '{"schema":"gentle-shell.version/v1","gentleShell":"5.3.0","pi":"1.10.0"}',
    );

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.version.home).toBeNull();
      expect(result.version.shell).toBe('5.3.0');
    }
  });

  it('reports empty input as unknown rather than throwing', () => {
    for (const input of ['', '   ', '\n\t']) {
      const result = parseVersionPayload(input);
      expect(result.kind).toBe('unknown');
      if (result.kind === 'unknown') {
        expect(result.code).toBe('empty-input');
        expect(result.reason.length).toBeGreaterThan(0);
      }
    }
  });

  it('reports malformed JSON as unknown with a reason', () => {
    for (const input of ['not json', '{', '{"schema":']) {
      const result = parseVersionPayload(input);
      expect(result.kind).toBe('unknown');
      if (result.kind === 'unknown') {
        expect(result.code).toBe('invalid-json');
        expect(result.reason.length).toBeGreaterThan(0);
      }
    }
  });

  it('reports JSON that is not an object as unknown', () => {
    for (const input of ['null', '[]', '42', '"gentle-shell"', 'true']) {
      const result = parseVersionPayload(input);
      expect(result.kind).toBe('unknown');
      if (result.kind === 'unknown') {
        expect(result.code).toBe('not-an-object');
      }
    }
  });

  it('reports an unrecognized schema as unknown and never guesses', () => {
    const result = parseVersionPayload(
      '{"schema":"gentle-shell.version/v2","gentleShell":"5.3.0","pi":"1.10.0"}',
    );

    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') {
      expect(result.code).toBe('unsupported-schema');
      expect(result.reason).toContain('gentle-shell.version/v1');
    }
  });

  it('reports a missing gentleShell version as unknown', () => {
    const result = parseVersionPayload('{"schema":"gentle-shell.version/v1","pi":"1.10.0"}');

    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') {
      expect(result.code).toBe('missing-shell-version');
    }
  });

  it('reports a non-string gentleShell version as unknown', () => {
    const result = parseVersionPayload(payload({ gentleShell: 530 }));

    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') {
      expect(result.code).toBe('invalid-shell-version');
    }
  });

  it('reports a non-string, non-null pi version as unknown', () => {
    const result = parseVersionPayload(payload({ pi: 1100 }));

    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') {
      expect(result.code).toBe('invalid-pi-version');
    }
  });

  it('never throws and never reports ok for adversarial input', () => {
    const inputs = [
      '',
      ' ',
      '{',
      'null',
      '[]',
      '{}',
      '{"schema":"gentle-shell.version/v1"}',
      '{"schema":42,"gentleShell":"5.3.0"}',
      '{"schema":"gentle-shell.version/v1","gentleShell":"5.3.0","pi":{}}',
      'gentle-shell 5.3.0',
    ];

    for (const input of inputs) {
      const result = parseVersionPayload(input);
      expect(result.kind).not.toBe('ok');
      if (result.kind === 'unknown') {
        expect(result.reason.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('parseVersion', () => {
  it('parses a release triple and ignores a leading v, prerelease, and build suffixes', () => {
    expect(parseVersion('5.3.0')).toEqual({ major: 5, minor: 3, patch: 0 });
    expect(parseVersion('v5.3.0')).toEqual({ major: 5, minor: 3, patch: 0 });
    expect(parseVersion('5.3.0-1.10.0')).toEqual({ major: 5, minor: 3, patch: 0 });
    expect(parseVersion('1.10.0+build.7')).toEqual({ major: 1, minor: 10, patch: 0 });
  });

  it('returns null for values that are not release triples', () => {
    for (const value of ['', '5', '5.3', '5.3.x', 'latest', ' 5.3.0']) {
      expect(parseVersion(value)).toBeNull();
    }
  });
});

describe('checkCompatibility', () => {
  it('accepts the verified payload as compatible', () => {
    const result = checkCompatibility(REAL_PAYLOAD);

    expect(result.kind).toBe('compatible');
    expect(result.code).toBe('supported');
    expect(result.shellVersion).toBe('5.3.0');
    expect(result.piVersion).toBe('1.10.0');
    expect(result.reason).toContain('gentle-shell 5.3.0');
    expect(result.reason).toContain('pi 1.10.0');
    expect(result.reason).toContain(`gentle-shell >=${SUPPORTED_GENTLE_SHELL_MIN}`);
    expect(result.reason).toContain(`pi >=${SUPPORTED_PI_MIN}`);
  });

  it('accepts a payload exactly at both supported floors', () => {
    const result = checkCompatibility(payload({ gentleShell: '5.2.1', pi: '1.2.0' }));

    expect(result.kind).toBe('compatible');
    expect(result.shellVersion).toBe('5.2.1');
    expect(result.piVersion).toBe('1.2.0');
  });

  it('accepts newer releases because the supported ranges have no upper ceiling', () => {
    const result = checkCompatibility(payload({ gentleShell: '5.4.1', pi: '2.0.0' }));

    expect(result.kind).toBe('compatible');
  });

  it('rejects a Gentle Shell below the supported floor', () => {
    const result = checkCompatibility(payload({ gentleShell: '5.2.0' }));

    expect(result.kind).toBe('incompatible');
    if (result.kind === 'incompatible') {
      expect(result.code).toBe('shell-too-old');
      expect(result.reason).toContain('gentle-shell 5.2.0');
      expect(result.reason).toContain(SUPPORTED_GENTLE_SHELL_MIN);
      expect(result.shellVersion).toBe('5.2.0');
    }
  });

  it('rejects a Pi below the launcher floor', () => {
    const result = checkCompatibility(payload({ pi: '1.1.9' }));

    expect(result.kind).toBe('incompatible');
    if (result.kind === 'incompatible') {
      expect(result.code).toBe('pi-too-old');
      expect(result.reason).toContain('pi 1.1.9');
      expect(result.reason).toContain(SUPPORTED_PI_MIN);
      expect(result.piVersion).toBe('1.1.9');
    }
  });

  it('treats a missing Pi as incompatible with a reason naming pi: null', () => {
    const result = checkCompatibility(payload({ pi: null }));

    expect(result.kind).toBe('incompatible');
    if (result.kind === 'incompatible') {
      expect(result.code).toBe('pi-missing');
      expect(result.reason).toContain('pi: null');
      expect(result.reason).toContain(SUPPORTED_PI_MIN);
      expect(result.piVersion).toBeNull();
      expect(result.shellVersion).toBe('5.3.0');
    }
  });

  it('reports an unparsable Gentle Shell version as unknown, not compatible', () => {
    const result = checkCompatibility(payload({ gentleShell: '5.3' }));

    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') {
      expect(result.code).toBe('shell-version-unparsable');
      expect(result.reason).toContain('5.3');
      expect(result.shellVersion).toBe('5.3');
    }
  });

  it('reports an unparsable Pi version as unknown, not compatible', () => {
    const result = checkCompatibility(payload({ pi: 'one' }));

    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') {
      expect(result.code).toBe('pi-version-unparsable');
      expect(result.reason).toContain('one');
      expect(result.piVersion).toBe('one');
    }
  });

  it('reports a malformed payload as unknown and cites the parse failure', () => {
    for (const [input, expected] of [
      ['not json', 'invalid-json'],
      ['{}', 'unsupported-schema'],
      ['', 'empty-input'],
    ] as const) {
      const result = checkCompatibility(input);
      expect(result.kind).toBe('unknown');
      if (result.kind === 'unknown') {
        expect(result.code).toBe('invalid-payload');
        expect(result.reason).toContain(expected);
        expect(result.shellVersion).toBeNull();
        expect(result.piVersion).toBeNull();
      }
    }
  });

  it('compares prereleases by their numeric triple, as documented', () => {
    const result = checkCompatibility(
      payload({ gentleShell: '5.3.0-1.10.0', pi: '1.10.0-beta.1' }),
    );

    expect(result.kind).toBe('compatible');
  });

  it('never claims compatibility for input it cannot interpret', () => {
    for (const input of ['', '   ', '{}', 'null', '[]', '{', '{"schema":"other"}']) {
      expect(checkCompatibility(input).kind).not.toBe('compatible');
    }
  });
});

describe('purity', () => {
  it('writes nothing to stdout or stderr', () => {
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');

    parseVersionPayload(REAL_PAYLOAD);
    parseVersionPayload('not json');
    checkCompatibility(REAL_PAYLOAD);
    checkCompatibility('not json');
    checkCompatibility(payload({ pi: null }));

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });
});
