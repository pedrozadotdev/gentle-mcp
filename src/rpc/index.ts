/**
 * Public surface of the Pi RPC command plane.
 *
 * `src/rpc/` turns a caller's `prompt`, `steer`, `abort`, or `get_state` into the
 * documented Pi RPC frame, sends it through one session's transport, and reports
 * acceptance — never completion (`docs/architecture.md` §7). Callers import from
 * this barrel instead of from the individual modules.
 */
export * from './client.js';
export * from './commands.js';
export * from './errors.js';
