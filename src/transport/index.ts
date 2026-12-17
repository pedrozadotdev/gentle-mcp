/**
 * Public surface of the transport plane.
 *
 * `src/transport/` owns the child's stdin, stdout, and stderr and nothing else
 * (`docs/architecture.md:134`): callers import from this barrel instead of from
 * the individual modules, so the ownership rule has one visible entry point.
 */
export * from './errors.js';
export * from './jsonl.js';
export * from './process-transport.js';
export * from './process-tree.js';
export * from './request-correlator.js';
export * from './stderr-tail.js';
export * from './subscribers.js';
export * from './write-queue.js';
