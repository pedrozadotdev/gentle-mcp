import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parsePackageVersion, readPackageVersion } from '../src/version.js';

function captureError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error('expected an Error');
}

describe('parsePackageVersion', () => {
  it('accepts semantic versions with optional prerelease and build metadata', () => {
    expect(parsePackageVersion('{"version":"0.1.0"}')).toBe('0.1.0');
    expect(parsePackageVersion('{"version":"1.2.3-rc.1+build.7"}')).toBe('1.2.3-rc.1+build.7');
  });

  it('rejects malformed JSON, non-object manifests, and non-semver versions', () => {
    const malformed = captureError(() => parsePackageVersion('{ nope'));
    expect(malformed.message).toContain('package.json is not valid JSON');
    expect(malformed.cause).toBeInstanceOf(Error);

    expect(captureError(() => parsePackageVersion('[]')).message).toBe(
      'package.json must contain a JSON object',
    );
    for (const version of ['v0.1.0', '1.2', '01.2.3', '1.2.3-']) {
      expect(
        captureError(() => parsePackageVersion(JSON.stringify({ version }))).message,
      ).toContain('is not a valid semantic version');
    }
    expect(captureError(() => parsePackageVersion('{"version":1}')).message).toContain(
      'is not a valid semantic version',
    );
  });
});

describe('release packaging contract', () => {
  const manifest = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
    version: string;
    bin: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };

  it('reads the runtime version from package.json', () => {
    expect(readPackageVersion()).toBe(manifest.version);
    expect(manifest.version).toBe('0.1.0');
  });

  it('ships the distributable bin, docs, example config, and release script', () => {
    expect(manifest.bin['gentle-mcp']).toBe('dist/index.js');
    expect(manifest.files).toEqual(['dist', 'examples', 'docs', 'README.md', 'CHANGELOG.md']);
    expect(manifest.scripts['release:pack']).toBe('bash scripts/build-release.sh');

    const changelog = readFileSync(resolve('CHANGELOG.md'), 'utf8');
    expect(changelog).toContain(`## [${manifest.version}]`);
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
    expect(workflow).toContain('tags:');
    expect(workflow).toContain("- 'v*'");
    expect(workflow).toContain('pnpm release:pack');
    expect(workflow).toContain('gh release create');
  });
});
