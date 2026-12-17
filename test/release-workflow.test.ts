import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve('.');

const temporaryRoots: string[] = [];

function makeTemporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function createReleaseFixture(): string {
  const root = makeTemporaryRoot('gentle-release-');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  cpSync(join(REPO_ROOT, 'scripts/build-release.sh'), join(root, 'scripts/build-release.sh'));
  writeFile(
    join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'gentle-mcp',
        version: '1.2.3',
        files: ['dist', 'examples', 'README.md', 'CHANGELOG.md'],
      },
      null,
      2,
    )}\n`,
  );
  writeFile(join(root, 'dist/index.js'), '#!/usr/bin/env node\n');
  writeFile(join(root, 'src/index.ts'), 'export const value = 1;\n');
  writeFile(join(root, 'examples/nested/example.txt'), 'example\n');
  writeFile(join(root, 'examples/example.txt'), 'example\n');
  writeFile(join(root, 'README.md'), '# gentle-mcp\n');
  writeFile(
    join(root, 'CHANGELOG.md'),
    [
      '# Changelog',
      '',
      '## [1.2.3] - 2026-01-01',
      '',
      '### Added',
      '',
      '- Current release.',
      '',
      '## [1.2.2] - 2025-12-01',
      '',
      '- Previous release.',
      '',
    ].join('\n'),
  );
  const oldTime = new Date(1_600_000_000_000);
  const builtTime = new Date(1_600_000_100_000);
  utimesSync(join(root, 'src/index.ts'), oldTime, oldTime);
  utimesSync(join(root, 'dist/index.js'), builtTime, builtTime);
  return root;
}

function runReleaseScript(
  root: string,
  overrides: Record<string, string> = {},
): ReturnType<typeof spawnSync> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SOURCE_DATE_EPOCH: '1700000000',
    ...overrides,
  };
  if (!('GITHUB_REF_NAME' in overrides)) {
    delete env.GITHUB_REF_NAME;
  }
  if (!('RELEASE_TAG' in overrides)) {
    delete env.RELEASE_TAG;
  }
  return spawnSync('bash', ['scripts/build-release.sh'], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function setupPublishFixture(): { root: string; log: string; bin: string } {
  const root = makeTemporaryRoot('gentle-publish-');
  writeFile(join(root, 'release/gentle-mcp-1.2.3.tgz'), 'tarball');
  writeFile(join(root, 'release/SHA256SUMS'), 'checksum  gentle-mcp-1.2.3.tgz\n');
  writeFile(join(root, 'release-notes.md'), '## [1.2.3] - 2026-01-01\n\n- Current release.\n');
  const bin = join(root, 'bin');
  const log = join(root, 'gh.log');
  writeFile(
    join(bin, 'gh'),
    [
      '#!/usr/bin/env bash',
      'printf \'%s\\n\' "$*" >> "$GH_LOG"',
      'if [[ "${1:-}" == "release" && "${2:-}" == "view" ]]; then',
      '  exit "${GH_VIEW_STATUS:-1}"',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(join(bin, 'gh'), 0o755);
  return { root, log, bin };
}

function runPublishScript(
  root: string,
  bin: string,
  log: string,
  extraEnv: Record<string, string>,
  args: string[] = ['v1.2.3', 'release-notes.md'],
): ReturnType<typeof spawnSync> {
  return spawnSync('bash', [join(REPO_ROOT, 'scripts/publish-release.sh'), ...args], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      GH_LOG: log,
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

describe('release artifact script', () => {
  it('rejects GITHUB_REF_NAME and RELEASE_TAG mismatches before creating release output', () => {
    const root = createReleaseFixture();
    for (const overrides of [{ GITHUB_REF_NAME: 'v9.9.9' }, { RELEASE_TAG: 'v9.9.9' }]) {
      const result = runReleaseScript(root, overrides);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('does not match package version v1.2.3');
      expect(existsSync(join(root, 'release'))).toBe(false);
    }
  });

  it('packs the manifest and listed files with a matching checksum and permissions', () => {
    const root = createReleaseFixture();
    const result = runReleaseScript(root, { GITHUB_REF_NAME: 'v1.2.3' });
    expect(result.status).toBe(0);

    const tarball = join(root, 'release/gentle-mcp-1.2.3.tgz');
    const checksumFile = join(root, 'release/SHA256SUMS');
    expect(existsSync(tarball)).toBe(true);
    expect(readFileSync(checksumFile, 'utf8')).toBe(`${sha256(tarball)}  gentle-mcp-1.2.3.tgz\n`);

    const listing = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
    expect(listing.status).toBe(0);
    for (const entry of [
      'package/package.json',
      'package/dist/index.js',
      'package/examples/example.txt',
      'package/examples/nested/example.txt',
      'package/README.md',
      'package/CHANGELOG.md',
    ]) {
      expect(listing.stdout.split('\n')).toContain(entry);
    }
    expect(listing.stdout).not.toContain('package/src/');
    expect(listing.stdout).not.toContain('package/scripts/');

    const verbose = spawnSync('tar', ['-tvzf', tarball], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    });
    expect(verbose.status).toBe(0);
    const lines = verbose.stdout.split('\n');
    expect(lines.find((line) => line.endsWith(' package/dist/index.js'))).toContain('-rwxr-xr-x');
    expect(lines.find((line) => line.endsWith(' package/package.json'))).toContain('-rw-r--r--');
  });

  it('produces byte-identical artifacts across repeated runs and different umasks', () => {
    const root = createReleaseFixture();
    const first = runReleaseScript(root, { GITHUB_REF_NAME: 'v1.2.3' });
    expect(first.status).toBe(0);
    const firstHash = sha256(join(root, 'release/gentle-mcp-1.2.3.tgz'));

    const second = runReleaseScript(root, { GITHUB_REF_NAME: 'v1.2.3' });
    expect(second.status).toBe(0);
    const secondHash = sha256(join(root, 'release/gentle-mcp-1.2.3.tgz'));
    expect(secondHash).toBe(firstHash);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SOURCE_DATE_EPOCH: '1700000000',
      GITHUB_REF_NAME: 'v1.2.3',
    };
    delete env.RELEASE_TAG;
    const umaskRun = spawnSync('bash', ['-c', 'umask 002 && bash scripts/build-release.sh'], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    expect(umaskRun.status).toBe(0);
    expect(sha256(join(root, 'release/gentle-mcp-1.2.3.tgz'))).toBe(firstHash);
  });

  it('refuses a missing or stale dist build', () => {
    const missingRoot = createReleaseFixture();
    rmSync(join(missingRoot, 'dist'), { recursive: true, force: true });
    const missing = runReleaseScript(missingRoot, { GITHUB_REF_NAME: 'v1.2.3' });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('dist/index.js is missing');

    const staleRoot = createReleaseFixture();
    const newer = new Date(1_600_000_200_000);
    utimesSync(join(staleRoot, 'src/index.ts'), newer, newer);
    const stale = runReleaseScript(staleRoot, { GITHUB_REF_NAME: 'v1.2.3' });
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain('dist is stale');
  });
});

describe('release notes extraction', () => {
  it('extracts only the requested version section and rejects a missing version', () => {
    const root = createReleaseFixture();
    const notesPath = join(root, 'release-notes.md');
    const ok = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, 'scripts/extract-release-notes.mjs'),
        'v1.2.3',
        join(root, 'CHANGELOG.md'),
        notesPath,
      ],
      { encoding: 'utf8' },
    );
    expect(ok.status).toBe(0);
    expect(readFileSync(notesPath, 'utf8')).toBe(
      '## [1.2.3] - 2026-01-01\n\n### Added\n\n- Current release.\n',
    );

    const missing = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, 'scripts/extract-release-notes.mjs'),
        'v9.9.9',
        join(root, 'CHANGELOG.md'),
        notesPath,
      ],
      { encoding: 'utf8' },
    );
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('has no section');

    const usage = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts/extract-release-notes.mjs')],
      { encoding: 'utf8' },
    );
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('usage:');
  });
});

describe('release publishing', () => {
  it('creates a release with both assets when none exists', () => {
    const { root, bin, log } = setupPublishFixture();
    const result = runPublishScript(root, bin, log, { GH_VIEW_STATUS: '1' });
    expect(result.status).toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'release view v1.2.3',
      'release create v1.2.3 release/gentle-mcp-1.2.3.tgz release/SHA256SUMS --title v1.2.3 --notes-file release-notes.md',
    ]);
  });

  it('updates an existing release idempotently with clobbered asset uploads', () => {
    const { root, bin, log } = setupPublishFixture();
    const result = runPublishScript(root, bin, log, { GH_VIEW_STATUS: '0' });
    expect(result.status).toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'release view v1.2.3',
      'release upload v1.2.3 release/gentle-mcp-1.2.3.tgz release/SHA256SUMS --clobber',
      'release edit v1.2.3 --notes-file release-notes.md',
    ]);
  });

  it('rejects missing assets or notes before calling gh', () => {
    const { root, bin, log } = setupPublishFixture();
    rmSync(join(root, 'release/gentle-mcp-1.2.3.tgz'));
    const missingAsset = runPublishScript(root, bin, log, { GH_VIEW_STATUS: '1' });
    expect(missingAsset.status).not.toBe(0);
    expect(missingAsset.stderr).toContain('expected exactly one');
    expect(existsSync(log)).toBe(false);

    const { root: notesRoot, bin: notesBin, log: notesLog } = setupPublishFixture();
    rmSync(join(notesRoot, 'release-notes.md'));
    const missingNotes = runPublishScript(notesRoot, notesBin, notesLog, {
      GH_VIEW_STATUS: '1',
    });
    expect(missingNotes.status).not.toBe(0);
    expect(missingNotes.stderr).toContain('release notes file not found');
    expect(existsSync(notesLog)).toBe(false);
  });
});

describe('release workflow wiring', () => {
  it('wires unreleased tag triggers through frozen gates, packing, notes, and publish scripts', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
    expect(workflow).toContain("tags:\n      - 'v*'");
    expect(workflow).toContain('contents: write');
    expect(workflow).toContain('concurrency:');
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).toContain('timeout-minutes: 30');
    expect(workflow).toContain('pnpm/action-setup@fc06bc1257f339d1d5d8b3a19a8cae5388b55320');
    expect(workflow).toContain('pnpm install --frozen-lockfile');

    const orderedSteps = [
      'pnpm format:check',
      'pnpm lint',
      'pnpm typecheck',
      'pnpm test',
      'pnpm build',
      'pnpm release:pack',
      'node scripts/extract-release-notes.mjs "$GITHUB_REF_NAME" CHANGELOG.md release-notes.md',
      'bash scripts/publish-release.sh "$GITHUB_REF_NAME" release-notes.md',
    ];
    let previous = -1;
    for (const step of orderedSteps) {
      const at = workflow.indexOf(step);
      expect(at, `missing workflow step: ${step}`).toBeGreaterThan(-1);
      expect(at, `step out of order: ${step}`).toBeGreaterThan(previous);
      previous = at;
    }
    expect(workflow).not.toContain('npm publish');
    expect(workflow).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}');

    expect(
      spawnSync('bash', ['-n', 'scripts/build-release.sh', 'scripts/publish-release.sh']).status,
    ).toBe(0);
    expect(
      spawnSync(process.execPath, ['--check', 'scripts/extract-release-notes.mjs']).status,
    ).toBe(0);
  });
});
