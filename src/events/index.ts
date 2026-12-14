/**
 * Public surface of the events plane.
 *
 * `src/events/` owns one session's ordered history and the waits over it, and
 * nothing above them (`docs/architecture.md` §6): callers import from this barrel
 * instead of from the individual modules, so the rule that a sequence number is
 * assigned once, at publish time, has one visible entry point.
 *
 * The ring and the target matchers stay internal on purpose: a ring that a caller
 * can push into without reserving room breaks the bound, and a matcher is only
 * meaningful against the stream that owns the history.
 */
export * from './attach.js';
export * from './desktop-sync.js';
export * from './errors.js';
export * from './lifecycle.js';
export * from './normalize.js';
export * from './stream.js';
export * from './types.js';
