/**
 * Typed refusals of the events plane.
 *
 * Every refusal is one of the codes below so a caller can branch without
 * parsing a message, and none of them is a task outcome: an event-stream problem
 * says nothing about what the child did (`docs/architecture.md` §7).
 */

/** The closed set of reasons the events plane refuses a request. */
export type EventsErrorCode =
  /** A capacity, dialog bound, or waiter bound that cannot hold anything. */
  | 'invalid_bound'
  /** A cursor, limit, or timeout the plane cannot honour. */
  | 'invalid_query'
  /** The stream was closed; no further observations will be appended. */
  | 'stream_closed'
  /** The stream already holds the maximum number of concurrent waits. */
  | 'waiter_limit';

/** The outcome table: what each code says about the request (`docs/architecture.md` §7). */
const OUTCOMES: Readonly<Record<EventsErrorCode, string>> = {
  invalid_bound: 'no effect; the stream was not created',
  invalid_query: 'no effect; nothing was read or awaited',
  stream_closed: 'no effect; the stream is closed',
  waiter_limit: 'no effect; the wait was refused',
};

/** A typed events-plane refusal. */
export class EventsError extends Error {
  readonly code: EventsErrorCode;
  /** What the refusal says about the request, from the outcome table. */
  readonly outcome: string;

  constructor(code: EventsErrorCode, message: string) {
    super(message);
    this.name = 'EventsError';
    this.code = code;
    this.outcome = OUTCOMES[code];
  }
}
