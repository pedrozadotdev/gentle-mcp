/**
 * Subprocess-free helpers for the supported Gentle Shell CLI contract.
 *
 * ## `gentle-shell --version --json`
 *
 * The launcher prints exactly one line of JSON:
 *
 * ```json
 * {"schema":"gentle-shell.version/v1","gentleShell":"5.3.0","pi":"1.10.0","home":{"mode":"isolated","dir":"/root/.gentle-shell/agent"}}
 * ```
 *
 * Payload shape (`gentle-shell.version/v1`):
 *
 * - `schema`: the literal string `"gentle-shell.version/v1"`.
 * - `gentleShell`: the Gentle Shell (gentle-pi) release, for example `"5.3.0"`.
 * - `pi`: the Pi coding agent release, or `null` when no Pi version can be
 *   resolved.
 * - `home`: `{ mode: "link" | "isolated" | "path", dir: string }`, the resolved
 *   agent home. This is informational only; a payload without it still parses.
 *
 * Verified against gentle-pi 5.3.0 / pi 1.10.0. The parser is tolerant: unknown
 * extra fields are ignored, a missing `home` block is tolerated, and the input
 * is parsed as one JSON document after trimming surrounding whitespace (so a
 * trailing newline is fine). `--json` is launcher-owned only when it is the
 * sole passthrough token and no `--` separator was used, so a caller that also
 * forwards Pi arguments must not expect JSON back. Wave 1 should pin this
 * parser against real output instead of trusting this header.
 *
 * ## Supported ranges
 *
 * - Gentle Shell: `>= 5.2.1`, the oldest release validated at Wave 0 (both
 *   installed builds, 5.2.1-1.10.0 and 5.3.0-1.10.0, satisfy it).
 * - Pi: `>= 1.2.0`, matching the launcher's own `MIN_PI_VERSION`.
 *
 * Both ranges are floors with no upper ceiling: a newer release is compatible.
 * Versions are compared by their numeric `major.minor.patch` triple; a leading
 * `v` and any `-prerelease` / `+build` suffix are ignored. A payload this module
 * cannot interpret is never assumed compatible: it yields
 * `{ kind: 'unknown' }` (cannot decide) or `{ kind: 'incompatible' }` (decided
 * against the supported ranges), always with a human-readable reason.
 */

/** Schema identifier carried by the supported version payload. */
export const VERSION_SCHEMA = 'gentle-shell.version/v1';

interface VersionTriple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const GENTLE_SHELL_FLOOR: VersionTriple = { major: 5, minor: 2, patch: 1 };
const PI_FLOOR: VersionTriple = { major: 1, minor: 2, patch: 0 };

function formatVersion(version: VersionTriple): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/** Oldest supported Gentle Shell release (inclusive). */
export const SUPPORTED_GENTLE_SHELL_MIN = formatVersion(GENTLE_SHELL_FLOOR);

/** Oldest supported Pi release (inclusive). */
export const SUPPORTED_PI_MIN = formatVersion(PI_FLOOR);

/** Resolved agent home reported by the launcher. */
export interface GentleShellHome {
  readonly mode: string;
  readonly dir: string;
}

/** Parsed `gentle-shell.version/v1` payload. */
export interface GentleShellVersionInfo {
  readonly schema: typeof VERSION_SCHEMA;
  readonly shell: string;
  readonly pi: string | null;
  readonly home: GentleShellHome | null;
}

/** Why a payload could not be interpreted. */
export type VersionParseFailureCode =
  | 'empty-input'
  | 'invalid-json'
  | 'not-an-object'
  | 'unsupported-schema'
  | 'missing-shell-version'
  | 'invalid-shell-version'
  | 'invalid-pi-version';

/** Result of {@link parseVersionPayload}. */
export type VersionParseResult =
  | { readonly kind: 'ok'; readonly version: GentleShellVersionInfo }
  | { readonly kind: 'unknown'; readonly code: VersionParseFailureCode; readonly reason: string };

/** A comparable release triple. */
export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

/**
 * Extracts the numeric release triple from a version string.
 *
 * Tolerates a leading `v` and ignores any `-prerelease` / `+build` suffix.
 * Returns `null` when the value is not a release triple.
 */
export function parseVersion(value: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(value);
  if (match === null) {
    return null;
  }

  const [, major, minor, patch] = match;
  if (major === undefined || minor === undefined || patch === undefined) {
    return null;
  }

  return { major: Number(major), minor: Number(minor), patch: Number(patch) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeJsonType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  return `a ${typeof value}`;
}

function describeJsonValue(value: unknown): string {
  if (value === undefined) {
    return 'nothing';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  return JSON.stringify(value) ?? String(value);
}

function unknownParse(code: VersionParseFailureCode, reason: string): VersionParseResult {
  return { kind: 'unknown', code, reason };
}

function readJsonObject(
  text: string,
):
  | { readonly kind: 'object'; readonly value: Record<string, unknown> }
  | { readonly kind: 'failure'; readonly code: VersionParseFailureCode; readonly reason: string } {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { kind: 'failure', code: 'empty-input', reason: 'input is empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: 'failure', code: 'invalid-json', reason: `input is not valid JSON (${detail})` };
  }

  if (!isRecord(parsed)) {
    return {
      kind: 'failure',
      code: 'not-an-object',
      reason: `expected a JSON object, received ${describeJsonType(parsed)}`,
    };
  }

  return { kind: 'object', value: parsed };
}

function readHome(value: unknown): GentleShellHome | null {
  if (!isRecord(value)) {
    return null;
  }

  const mode = value['mode'];
  const dir = value['dir'];
  if (typeof mode !== 'string' || typeof dir !== 'string') {
    return null;
  }

  return { mode, dir };
}

/**
 * Interprets the stdout of `gentle-shell --version --json`.
 *
 * Never throws: malformed, empty, or unrecognized input yields
 * `{ kind: 'unknown', code, reason }` so callers can fail closed instead of
 * assuming compatibility.
 */
export function parseVersionPayload(text: string): VersionParseResult {
  const json = readJsonObject(text);
  if (json.kind === 'failure') {
    return unknownParse(json.code, json.reason);
  }

  const payload = json.value;

  const schema = payload['schema'];
  if (schema !== VERSION_SCHEMA) {
    return unknownParse(
      'unsupported-schema',
      `expected schema ${JSON.stringify(VERSION_SCHEMA)}, received ${describeJsonValue(schema)}`,
    );
  }

  const shellRaw = payload['gentleShell'];
  if (shellRaw === undefined) {
    return unknownParse('missing-shell-version', 'the payload has no "gentleShell" version field');
  }
  if (typeof shellRaw !== 'string' || shellRaw.trim() === '') {
    return unknownParse(
      'invalid-shell-version',
      `"gentleShell" must be a non-empty version string, received ${describeJsonValue(shellRaw)}`,
    );
  }
  const shell = shellRaw.trim();

  const piRaw = payload['pi'];
  let pi: string | null;
  if (piRaw === undefined || piRaw === null) {
    pi = null;
  } else if (typeof piRaw === 'string' && piRaw.trim() !== '') {
    pi = piRaw.trim();
  } else {
    return unknownParse(
      'invalid-pi-version',
      `"pi" must be a version string or null, received ${describeJsonValue(piRaw)}`,
    );
  }

  return {
    kind: 'ok',
    version: {
      schema: VERSION_SCHEMA,
      shell,
      pi,
      home: readHome(payload['home']),
    },
  };
}

interface IncompatibleResult {
  readonly kind: 'incompatible';
  readonly code: 'shell-too-old' | 'pi-missing' | 'pi-too-old';
  readonly reason: string;
  readonly shellVersion: string | null;
  readonly piVersion: string | null;
}

interface UnknownCompatibilityResult {
  readonly kind: 'unknown';
  readonly code: 'invalid-payload' | 'shell-version-unparsable' | 'pi-version-unparsable';
  readonly reason: string;
  readonly shellVersion: string | null;
  readonly piVersion: string | null;
}

/** Result of {@link checkCompatibility}. */
export type CompatibilityResult =
  | {
      readonly kind: 'compatible';
      readonly code: 'supported';
      readonly reason: string;
      readonly shellVersion: string;
      readonly piVersion: string;
    }
  | IncompatibleResult
  | UnknownCompatibilityResult;

function compareVersions(left: ParsedVersion, right: ParsedVersion): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

/**
 * Decides whether a `gentle-shell --version --json` payload is supported.
 *
 * Unknown input is never reported as compatible: an unreadable payload yields
 * `kind: 'unknown'` with a reason, and a readable payload outside the supported
 * ranges yields `kind: 'incompatible'` with the failing bound.
 */
export function checkCompatibility(text: string): CompatibilityResult {
  const parsed = parseVersionPayload(text);
  if (parsed.kind !== 'ok') {
    return {
      kind: 'unknown',
      code: 'invalid-payload',
      reason: `input is not a usable ${VERSION_SCHEMA} payload (${parsed.code}: ${parsed.reason})`,
      shellVersion: null,
      piVersion: null,
    };
  }

  const { shell, pi } = parsed.version;

  const shellVersion = parseVersion(shell);
  if (shellVersion === null) {
    return {
      kind: 'unknown',
      code: 'shell-version-unparsable',
      reason: `cannot interpret the reported gentle-shell version ${JSON.stringify(shell)} as a release triple`,
      shellVersion: shell,
      piVersion: pi,
    };
  }

  if (compareVersions(shellVersion, GENTLE_SHELL_FLOOR) < 0) {
    return {
      kind: 'incompatible',
      code: 'shell-too-old',
      reason: `gentle-shell ${shell} is older than the supported minimum ${SUPPORTED_GENTLE_SHELL_MIN}`,
      shellVersion: shell,
      piVersion: pi,
    };
  }

  if (pi === null) {
    return {
      kind: 'incompatible',
      code: 'pi-missing',
      reason: `the payload reports pi: null, so no Pi release can satisfy the floor; gentle-mcp requires pi >=${SUPPORTED_PI_MIN}`,
      shellVersion: shell,
      piVersion: null,
    };
  }

  const piVersion = parseVersion(pi);
  if (piVersion === null) {
    return {
      kind: 'unknown',
      code: 'pi-version-unparsable',
      reason: `cannot interpret the reported pi version ${JSON.stringify(pi)} as a release triple`,
      shellVersion: shell,
      piVersion: pi,
    };
  }

  if (compareVersions(piVersion, PI_FLOOR) < 0) {
    return {
      kind: 'incompatible',
      code: 'pi-too-old',
      reason: `pi ${pi} is older than the supported minimum ${SUPPORTED_PI_MIN}`,
      shellVersion: shell,
      piVersion: pi,
    };
  }

  return {
    kind: 'compatible',
    code: 'supported',
    reason: `gentle-shell ${shell} and pi ${pi} are supported (gentle-shell >=${SUPPORTED_GENTLE_SHELL_MIN}, pi >=${SUPPORTED_PI_MIN})`,
    shellVersion: shell,
    piVersion: pi,
  };
}
