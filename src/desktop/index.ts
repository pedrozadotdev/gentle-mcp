/**
 * Public surface of the Desktop RPC plane.
 *
 * `src/desktop/` owns the Gentle Shell Desktop RPC protocol and nothing above it
 * (`docs/protocols.md` §5-§7): callers import from this barrel instead of from
 * the individual modules, so the rule that the domain reply is correlated by the
 * inner `requestId` — never by the outer Pi request `id` — has one visible entry
 * point.
 */
export * from './capabilities.js';
export * from './client.js';
export * from './envelope.js';
export * from './errors.js';
export * from './sequence.js';
export * from './snapshot.js';
