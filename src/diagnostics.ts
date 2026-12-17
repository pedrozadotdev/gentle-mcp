/**
 * Structured diagnostics, redaction, and bounded log formatting (issue #11).
 *
 * Every diagnostic is one JSON object on stderr. A log entry carries a level, a
 * redacted and bounded message, and optional correlation fields (`sessionId`,
 * `correlationId`, `component`, plus bounded scalar extras). Raw prompt, dialog,
 * and environment content never enters a routine log line: messages and field
 * values pass through {@link Redactor}, which removes credential-shaped data and
 * exact values of sensitive host environment variables.
 *
 * The module is pure: it takes a `write` callback and an optional clock, so tests
 * can assert the exact bytes without touching process stdio.
 */
import type { LogLevel, MessageLevel } from './config.js';
import { isLevelEnabled } from './config.js';

/** Severity of one diagnostic; `silent` configures but never emits. */
export type DiagnosticLevel = MessageLevel;

/** Structured fields attached to one diagnostic line. */
export interface DiagnosticFields {
  readonly component?: string;
  readonly sessionId?: string;
  readonly correlationId?: string;
  readonly [key: string]: unknown;
}

/** One structured diagnostic sink, compatible with the simpler `(level, message)` callbacks. */
export type DiagnosticLog = (
  level: DiagnosticLevel,
  message: string,
  fields?: DiagnosticFields,
) => void;

/** Replacement text for every redacted value. */
export const REDACTED = '[redacted]';

/** Longest diagnostic message kept after redaction, in characters. */
export const MAX_DIAGNOSTIC_MESSAGE_CHARS = 2_048;

/** Longest scalar extra / environment replacement kept, in characters. */
const MAX_DIAGNOSTIC_FIELD_CHARS = 512;

/** Maximum number of sensitive environment values collected by one redactor. */
const MAX_ENVIRONMENT_VALUES = 512;

/** Minimum length of a sensitive environment value substituted by a redactor. */
const MIN_ENVIRONMENT_VALUE_LENGTH = 4;

/**
 * Names whose environment values are treated as secrets.
 *
 * Matched on underscore-delimited segments so non-secret variables such as
 * `SSH_AUTH_SOCK`, `XAUTHORITY`, or `DBUS_SESSION_BUS_ADDRESS` are not turned
 * into global substitution secrets.
 */
const SENSITIVE_ENV_NAME =
  /(?:(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRETS?|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|AUTH_?TOKEN|SESSION_?TOKEN|COOKIE|PRIVATE_?KEY|BEARER|DSN|DATABASE_URL|CONNECTION_STRING)(?:_|$)|(?:PASSWORD|PASSWD|PASSPHRASE|SECRETS?|API_?KEY|PRIVATE_?KEY))/i;

/** Member names whose JSON values are redacted in raw text. */
const CREDENTIAL_JSON_MEMBER =
  /("(?:api[_-]?key|apiKey|token|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|session[_-]?token|sessionToken|secret|client[_-]?secret|clientSecret|password|passwd|passphrase|authorization|credential|credentials|cookie|private[_-]?key|privateKey|prompt|steer|dialog[_-]?answer)"[ \t\r\n]*:[ \t\r\n]*)"(?:[^"\\]|\\.)*"/gi;

/** Credential-like JSON members whose quoted value is not closed before the end of text. */
const CREDENTIAL_JSON_MEMBER_OPEN =
  /("(?:api[_-]?key|apiKey|token|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|session[_-]?token|sessionToken|secret|client[_-]?secret|clientSecret|password|passwd|passphrase|authorization|credential|credentials|cookie|private[_-]?key|privateKey|prompt|steer|dialog[_-]?answer)"[ \t\r\n]*:[ \t\r\n]*)"(?:[^"\\]|\\.)*$/gi;

/** Authorization- and cookie-style header values through the end of the line. */
const HEADER_VALUE =
  /(?<![A-Za-z0-9])(authorization|cookie|set-cookie|x-api-key|api-key)\s*([:=])\s*[^\r\n]+/gi;

/** Standalone bearer tokens. */
const BEARER_TOKEN = /(?<![A-Za-z0-9])(Bearer)(\s+)([A-Za-z0-9._~+/=-]+)/gi;

/** Credentials embedded in a URL (`scheme://user:pass@host`). */
const URL_USERINFO = /(?<![A-Za-z0-9])([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+)(?::([^/\s@]+))?@/gi;

/** URL userinfo that reaches the end of text before its closing `@`. */
const URL_USERINFO_OPEN = /(?<![A-Za-z0-9])([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]*)$/gi;

/** Credential-like quoted values that have not closed yet at the end of the text. */
const CREDENTIAL_KEY_QUOTED_OPEN =
  /(?<![A-Za-z0-9])(api[_-]?key|access[_-]?key|token|secret|password|passwd|passphrase|authorization|cookie|private[_-]?key|client[_-]?secret|prompt|steer|dialog[_-]?answer)([ \t]*[:=][ \t\r\n]*)(?:"(?:[^"\\]|\\.)*|'(?:[^'\\]|\\.)*)$/gi;

/** `name=value` and `name: value` forms for credential-like names (quoted or not). */
const CREDENTIAL_KEY_VALUE =
  /(?<![A-Za-z0-9])(api[_-]?key|access[_-]?key|token|secret|password|passwd|passphrase|authorization|cookie|private[_-]?key|client[_-]?secret|prompt|steer|dialog[_-]?answer)([ \t]*[:=][ \t\r\n]*)("[^"]*"|'[^']*'|[^\s&;,]+)/gi;

/** Known provider token shapes, even when no key name accompanies them. */
const KNOWN_TOKEN_SHAPE =
  /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,})(?![A-Za-z0-9])/g;

/** Field names that must never carry a value into structured output. */
const SENSITIVE_FIELD_NAME =
  /(?:api[_-]?key|token|secret|password|passwd|passphrase|authorization|cookie|credential|private[_-]?key|prompt|steer|dialog[_-]?answer)/i;

/** Reserved top-level keys the formatter writes itself. */
const RESERVED_KEYS = new Set([
  'timestamp',
  'level',
  'message',
  'component',
  'sessionId',
  'correlationId',
]);

/**
 * Applies all textual redaction patterns to a raw child record.
 *
 * The JSON-member pattern is only one case: malformed stdout can also carry
 * headers, bearer tokens, URL userinfo, credential assignments, or provider
 * token shapes, and every one of them must be redacted before a preview.
 */
export function redactRawRecord(raw: string): string {
  return redactPatterns(raw);
}

/** Counts Unicode code points without materializing an array of the whole string. */
function countCodePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length;) {
    const code = text.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

/** Scans code points up to the end, recording the end of the first `maxChars`. */
function scanCodePoints(
  text: string,
  maxChars: number,
): { readonly count: number; readonly prefixEnd: number } {
  let count = 0;
  let prefixEnd = text.length;
  for (let index = 0; index < text.length;) {
    const code = text.codePointAt(index) ?? 0;
    const next = index + (code > 0xffff ? 2 : 1);
    count += 1;
    if (count === maxChars) {
      prefixEnd = next;
    }
    index = next;
  }
  return { count, prefixEnd };
}

/** Truncates text to `maxChars` Unicode code points, preserving the full length as a suffix. */
export function truncateText(text: string, maxChars: number): string {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new TypeError(
      `maxChars must be a positive integer, received ${JSON.stringify(maxChars)}`,
    );
  }
  if (text.length <= maxChars) {
    return text;
  }
  const { count, prefixEnd } = scanCodePoints(text, maxChars);
  if (count <= maxChars) {
    return text;
  }
  return `${text.slice(0, prefixEnd)}… (${count} chars)`;
}

/** A scalar value safe to place in one structured diagnostic field. */
type DiagnosticValue = string | number | boolean | null;

/** Redacts one value under a named field, replacing non-scalar values instead of dumping them. */
function redactFieldValue(
  name: string,
  value: unknown,
  secretValues: readonly string[],
  maxChars: number,
): DiagnosticValue | undefined {
  if (SENSITIVE_FIELD_NAME.test(name)) {
    return REDACTED;
  }
  if (typeof value === 'string') {
    return truncateText(redactWithSecrets(value, secretValues), maxChars);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (typeof value === 'undefined') {
    return undefined;
  }
  return '[omitted]';
}

/** Applies the structural patterns in a deterministic order. */
function redactPatterns(text: string): string {
  return text
    .replace(CREDENTIAL_JSON_MEMBER, `$1"${REDACTED}"`)
    .replace(CREDENTIAL_JSON_MEMBER_OPEN, `$1"${REDACTED}`)
    .replace(BEARER_TOKEN, `$1$2${REDACTED}`)
    .replace(HEADER_VALUE, `$1$2${REDACTED}`)
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(URL_USERINFO_OPEN, `$1${REDACTED}`)
    .replace(CREDENTIAL_KEY_QUOTED_OPEN, `$1$2"${REDACTED}`)
    .replace(CREDENTIAL_KEY_VALUE, `$1$2${REDACTED}`)
    .replace(KNOWN_TOKEN_SHAPE, REDACTED);
}

/** Replaces exact secret environment values after pattern redaction. */
function redactWithSecrets(text: string, secretValues: readonly string[]): string {
  let result = redactPatterns(text);
  for (const secret of secretValues) {
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result;
}

/** True when `text` ends with the first `length` code units of `secret`. */
function endsWithSecretPrefix(text: string, secret: string, length: number): boolean {
  const offset = text.length - length;
  for (let index = 0; index < length; index += 1) {
    if (text.charCodeAt(offset + index) !== secret.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

/** Longest suffix of `text` that is a proper prefix of one of `secrets`. */
function partialSecretSuffixLength(text: string, secrets: readonly string[]): number {
  let longest = 0;
  for (const secret of secrets) {
    const maxLength = Math.min(text.length, secret.length - 1);
    for (let length = maxLength; length > longest; length -= 1) {
      if (text.charCodeAt(text.length - length) !== secret.charCodeAt(0)) {
        continue;
      }
      if (endsWithSecretPrefix(text, secret, length)) {
        longest = length;
        break;
      }
    }
  }
  return longest;
}

/** Sensitive environment values worth substituting, longest first. */
function collectEnvironmentSecrets(
  environment: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(environment)) {
    if (
      typeof value !== 'string' ||
      value.length < MIN_ENVIRONMENT_VALUE_LENGTH ||
      !SENSITIVE_ENV_NAME.test(name)
    ) {
      continue;
    }
    if (/^(?:true|false|null|undefined)$/i.test(value)) {
      continue;
    }
    values.add(value);
    if (values.size >= MAX_ENVIRONMENT_VALUES) {
      break;
    }
  }
  return [...values].sort((left, right) => right.length - left.length);
}

/** Redaction surface shared by log formatting, stderr exposure, and error mapping. */
export interface Redactor {
  /** Longest sensitive environment value substituted, used to bound partial-secret holdback. */
  readonly maxSecretLength: number;
  /** Redacts patterns and exact sensitive environment values from free text. */
  redactText(text: string): string;
  /** Sanitizes structured fields, dropping non-scalar values. */
  redactFields(
    fields: DiagnosticFields | undefined,
    maxFieldChars?: number,
  ): Record<string, unknown>;
  /** Redacts a raw JSON-ish record and truncates it for a diagnostic preview. */
  describeRecord(raw: string, maxChars?: number): string;
}

/**
 * Builds a redactor. Passing the server environment lets it also mask exact
 * values of sensitive variables when they appear in child diagnostics or errors.
 */
export function createRedactor(
  environment: Readonly<Record<string, string | undefined>> = {},
): Redactor {
  const secrets = collectEnvironmentSecrets(environment);
  return {
    maxSecretLength: secrets[0]?.length ?? 0,
    redactText(text: string): string {
      return redactWithSecrets(text, secrets);
    },
    redactFields(
      fields: DiagnosticFields | undefined,
      maxFieldChars: number = MAX_DIAGNOSTIC_FIELD_CHARS,
    ): Record<string, unknown> {
      const result: Record<string, unknown> = {};
      if (fields === undefined) {
        return result;
      }
      for (const [name, value] of Object.entries(fields)) {
        if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
          continue;
        }
        const redacted = redactFieldValue(name, value, secrets, maxFieldChars);
        if (redacted !== undefined) {
          result[name] = redacted;
        }
      }
      return result;
    },
    describeRecord(raw: string, maxChars: number = MAX_DIAGNOSTIC_FIELD_CHARS): string {
      if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
        throw new TypeError(
          `maxChars must be a positive integer, received ${JSON.stringify(maxChars)}`,
        );
      }
      const inputLimit = maxChars * 2 + 256;
      if (raw.length <= inputLimit) {
        return truncateText(redactWithSecrets(raw, secrets), maxChars);
      }

      // Bound redaction input so a huge record cannot make every pattern and
      // secret scan its full length. Anything that could enter the preview is
      // inside this window; a suffix that is only a prefix of a secret is
      // masked rather than emitted.
      let sliceEnd = inputLimit;
      const last = raw.charCodeAt(sliceEnd - 1);
      const next = raw.charCodeAt(sliceEnd);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        sliceEnd -= 1;
      }
      const bounded = raw.slice(0, sliceEnd);
      let redacted = redactWithSecrets(bounded, secrets);
      const partial = partialSecretSuffixLength(redacted, secrets);
      if (partial > 0) {
        redacted = `${redacted.slice(0, redacted.length - partial)}${REDACTED}`;
      }
      const preview =
        redacted.length <= maxChars
          ? redacted
          : (() => {
              const scan = scanCodePoints(redacted, maxChars);
              return scan.count <= maxChars ? redacted : redacted.slice(0, scan.prefixEnd);
            })();
      return `${preview}… (${countCodePoints(raw)} chars)`;
    },
  };
}

/** Options for {@link formatDiagnostic}. */
export interface DiagnosticFormatOptions {
  readonly now?: () => Date;
  readonly redactor?: Redactor;
  readonly maxMessageChars?: number;
  readonly maxFieldChars?: number;
}

/** One diagnostic line as a JSON object, before newline framing. */
export function formatDiagnosticRecord(
  level: DiagnosticLevel,
  message: string,
  fields: DiagnosticFields = {},
  options: DiagnosticFormatOptions = {},
): Record<string, unknown> {
  const redactor = options.redactor ?? createRedactor();
  const now = options.now ?? (() => new Date());
  const maxMessageChars = options.maxMessageChars ?? MAX_DIAGNOSTIC_MESSAGE_CHARS;
  const maxFieldChars = options.maxFieldChars ?? MAX_DIAGNOSTIC_FIELD_CHARS;
  const record: Record<string, unknown> = {
    timestamp: now().toISOString(),
    level,
    message: truncateText(redactor.redactText(message), maxMessageChars),
  };
  if (typeof fields.component === 'string') {
    record['component'] = truncateText(redactor.redactText(fields.component), maxFieldChars);
  }
  if (typeof fields.sessionId === 'string') {
    record['sessionId'] = truncateText(redactor.redactText(fields.sessionId), maxFieldChars);
  }
  if (typeof fields.correlationId === 'string') {
    record['correlationId'] = truncateText(
      redactor.redactText(fields.correlationId),
      maxFieldChars,
    );
  }
  const extras = redactor.redactFields(fields, maxFieldChars);
  for (const [name, value] of Object.entries(extras)) {
    if (RESERVED_KEYS.has(name)) {
      continue;
    }
    record[name] = value;
  }
  return record;
}

/** Formats one diagnostic as a single JSON line (without the trailing newline). */
export function formatDiagnostic(
  level: DiagnosticLevel,
  message: string,
  fields: DiagnosticFields = {},
  options: DiagnosticFormatOptions = {},
): string {
  return JSON.stringify(formatDiagnosticRecord(level, message, fields, options));
}

/** Construction options for {@link createStructuredLogger}. */
export interface StructuredLoggerOptions {
  /** Receives each complete JSON line including its trailing newline. */
  readonly write: (line: string) => void;
  /** Current configured level; `null` means "before configuration, emit everything". */
  readonly configuredLevel?: () => LogLevel | null;
  readonly component?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  readonly redactor?: Redactor;
  readonly maxMessageChars?: number;
  readonly maxFieldChars?: number;
}

/**
 * Builds one level-gated structured logger.
 *
 * The level is read on every call, so a caller can install the logger before
 * configuration and have the configured level apply the moment it is known.
 */
export function createStructuredLogger(options: StructuredLoggerOptions): DiagnosticLog {
  const redactor = options.redactor ?? createRedactor(options.environment);
  const now = options.now ?? (() => new Date());
  return (level, message, fields = {}) => {
    const configured = options.configuredLevel?.() ?? null;
    if (configured !== null && !isLevelEnabled(configured, level)) {
      return;
    }
    const merged: DiagnosticFields =
      options.component === undefined ? fields : { component: options.component, ...fields };
    options.write(
      `${formatDiagnostic(level, message, merged, {
        now,
        redactor,
        ...(options.maxMessageChars === undefined
          ? {}
          : { maxMessageChars: options.maxMessageChars }),
        ...(options.maxFieldChars === undefined ? {} : { maxFieldChars: options.maxFieldChars }),
      })}\n`,
    );
  };
}

/**
 * Wraps a sink so every line carries the given base fields (for example
 * `sessionId`), with call-specific fields taking precedence.
 */
export function withLogFields(
  log: DiagnosticLog | undefined,
  base: DiagnosticFields,
): DiagnosticLog | undefined {
  if (log === undefined) {
    return undefined;
  }
  return (level, message, fields = {}) => {
    log(level, message, { ...base, ...fields });
  };
}
