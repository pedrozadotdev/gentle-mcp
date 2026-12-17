import { spawnSync } from 'node:child_process';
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

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

describe('parsePackageVersion', () => {
  it('accepts semantic versions with optional prerelease and build metadata', () => {
    expect(parsePackageVersion('{"version":"0.1.0"}')).toBe('0.1.0');
    expect(parsePackageVersion('{"version":"1.2.3-rc.1+build.7"}')).toBe('1.2.3-rc.1+build.7');
    expect(parsePackageVersion('{"version":"1.2.3-alpha-1"}')).toBe('1.2.3-alpha-1');
  });

  it('rejects malformed JSON, non-object manifests, and missing or non-string versions', () => {
    const malformed = captureError(() => parsePackageVersion('{ nope'));
    expect(malformed.message).toContain('package.json is not valid JSON');
    expect(malformed.cause).toBeInstanceOf(Error);

    expect(captureError(() => parsePackageVersion('[]')).message).toBe(
      'package.json must contain a JSON object',
    );
    expect(captureError(() => parsePackageVersion('{}')).message).toBe(
      'package.json has no "version" field',
    );
    expect(captureError(() => parsePackageVersion('{"version":1}')).message).toContain(
      'is not a string',
    );
  });

  it('rejects non-semver strings including leading-zero prerelease identifiers and newlines', () => {
    for (const version of [
      'v0.1.0',
      '1.2',
      '01.2.3',
      '1.2.3-',
      '1.2.3-01',
      '1.2.3-alpha.01',
      '1.2.3\n',
      '1.2.3 ',
    ]) {
      expect(
        captureError(() => parsePackageVersion(JSON.stringify({ version }))).message,
      ).toContain('is not a valid semantic version');
    }
  });
});

describe('release packaging contract', () => {
  const manifest = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
    version: string;
    bin: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };

  it('reads the runtime version from package.json as a semantic version', () => {
    expect(readPackageVersion()).toBe(manifest.version);
    expect(manifest.version).toMatch(SEMVER);
  });

  it('ships the distributable bin, docs, example config, and release script', () => {
    expect(manifest.bin['gentle-mcp']).toBe('dist/index.js');
    expect(manifest.files).toEqual(
      expect.arrayContaining(['dist', 'examples', 'docs', 'README.md', 'CHANGELOG.md']),
    );
    expect(manifest.scripts['release:pack']).toBe('bash scripts/build-release.sh');

    const changelog = readFileSync(resolve('CHANGELOG.md'), 'utf8');
    expect(changelog).toContain(`## [${manifest.version}]`);
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
    expect(workflow).toContain('tags:');
    expect(workflow).toContain("- 'v*'");
    expect(workflow).toContain('pnpm release:pack');
    expect(workflow).toContain('bash scripts/publish-release.sh');
    const publishScript = readFileSync(resolve('scripts/publish-release.sh'), 'utf8');
    expect(publishScript).toContain('gh release create');
    expect(publishScript).toContain('gh release upload');
  });

  it('rejects a release tag that does not match package.json before packing', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_REF_NAME: 'v9.9.9' };
    delete env.RELEASE_TAG;
    const result = spawnSync('bash', ['scripts/build-release.sh'], {
      cwd: resolve('.'),
      env,
      encoding: 'utf8',
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('does not match package version');
  });
});
