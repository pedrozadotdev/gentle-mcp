/**
 * One-line rendering of untrusted text (issue #8, S13).
 *
 * Any value that reaches a diagnostic line comes from outside this process — a
 * CLI argument, an environment variable, a path — and none of it may decide how
 * many lines that diagnostic occupies or how it renders. Every control byte,
 * every Unicode format or separator character, and every lone surrogate is
 * replaced, and the text is cut, so the result is one bounded printable line.
 */

/** How long a rendered value may be before it is cut, by default. */
const DEFAULT_LIMIT = 80;

/**
 * Code points that cannot appear in a one-line diagnostic: control (Cc), format
 * (Cf — bidi overrides and zero-width joiners), line and paragraph separators
 * (Zl, Zp), and surrogates (Cs).
 */
const DISALLOWED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

/**
 * Renders one untrusted value for a single diagnostic line.
 *
 * Truncation counts code points, never UTF-16 units, so a cut cannot leave half
 * of a surrogate pair behind.
 */
export function describeArgument(value: string, limit = DEFAULT_LIMIT): string {
  const kept: string[] = [];
  let truncated = false;
  for (const character of value) {
    if (kept.length >= limit) {
      truncated = true;
      break;
    }
    kept.push(DISALLOWED.test(character) ? '?' : character);
  }
  return truncated ? `${kept.join('')}...` : kept.join('');
}
