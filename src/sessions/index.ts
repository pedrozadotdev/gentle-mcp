/**
 * Public surface of the session plane.
 *
 * `src/sessions/` owns the registry, the workspace policy, and the compat gate:
 * callers import from this barrel instead of from the individual modules, so the
 * boundary that forbids sharing a child between sessions has one visible entry
 * point (`docs/architecture.md` §3).
 */
export * from './errors.js';
export * from './manager.js';
export * from './session.js';
export * from './version-probe.js';
export * from './workspace.js';
