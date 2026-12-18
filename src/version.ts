/**
 * Runtime version source (issue #13, S8).
 *
 * `package.json` is the single version truth: `--version` and MCP server
 * metadata read it at runtime instead of carrying a second hard-coded value
 * that release tags could drift from.
 */
import { readFileSync } from 'node:fs';

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![\s\S])/;

/** Validates the `version` string from a package manifest. */
export function parsePackageVersion(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown parse failure';
    throw new Error(`package.json is not valid JSON: ${detail}`, { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('package.json must contain a JSON object');
  }
  const version = (parsed as Record<string, unknown>).version;
  if (version === undefined) {
    throw new Error('package.json has no "version" field');
  }
  if (typeof version !== 'string') {
    throw new Error(`package.json version ${JSON.stringify(version)} is not a string`);
  }
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(
      `package.json version ${JSON.stringify(version)} is not a valid semantic version`,
    );
  }
  return version;
}

/** Reads and validates the repository/package version from `package.json`. */
export function readPackageVersion(): string {
  const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return parsePackageVersion(manifest);
}
