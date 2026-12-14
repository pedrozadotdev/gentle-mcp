/**
 * The Desktop RPC envelope, exactly as `docs/protocols.md` §5 freezes it.
 *
 * This module is pure: it builds a request and its prompt command, and it parses
 * one response or event envelope. It never touches the transport, so the two
 * correlation layers of §6 stay separate by construction — a parsed reply keeps
 * the inner `requestId` and knows nothing about a Pi request `id`.
 *
 * Everything the document states as a rule is enforced here, locally, before any
 * byte reaches the child:
 *
 * - `schema` is the literal `gentle-shell.desktop-rpc/v1` (§5.2, `:297`)
 * - `requestId` is a required string of 1-128 characters (`:298`)
 * - `method` matches `^[a-z][a-z0-9_]{0,63}$` (`:299`)
 * - `params` is an object and an omitted one is `{}` (`:300`)
 * - the serialized request is at most 64 KiB (`:301`), refused rather than sent
 *   (`:452`: "Refuse locally and never send")
 */

import { DesktopRpcError } from './errors.js';

/** The protocol schema string every request and reply carries. */
export const DESKTOP_RPC_SCHEMA = 'gentle-shell.desktop-rpc/v1';
/** The prompt command that carries a request. */
export const DESKTOP_RPC_COMMAND = 'gentle:desktop';
/** The widget key the publisher answers on. */
export const DESKTOP_RPC_WIDGET = 'gentle-desktop-rpc';
/** The literal prefix of the `prompt` message. */
export const DESKTOP_RPC_PROMPT_PREFIX = '/gentle:desktop ';
/** The documented cap on the serialized request. */
export const DESKTOP_RPC_MAX_REQUEST_BYTES = 64 * 1024;
/** The documented cap on `requestId`. */
export const DESKTOP_RPC_MAX_REQUEST_ID_LENGTH = 128;
/** The documented method shape. */
export const DESKTOP_RPC_METHOD_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** A JSON object as this protocol uses it: named members, unknown values. */
export type DesktopParams = Readonly<Record<string, unknown>>;

/** One Desktop RPC request envelope. */
export interface DesktopRequest {
  readonly schema: typeof DESKTOP_RPC_SCHEMA;
  readonly requestId: string;
  readonly method: string;
  readonly params: DesktopParams;
}

/** Caller input for {@link buildDesktopRequest}. */
export interface DesktopRequestInput {
  readonly requestId: string;
  readonly method: string;
  readonly params?: DesktopParams;
}

/** A request plus everything the transport needs to write it. */
export interface EncodedDesktopRequest {
  readonly request: DesktopRequest;
  /** The compact JSON request, which is also the prompt payload. */
  readonly json: string;
  /** The literal `/gentle:desktop ` prefix followed by `json`. */
  readonly prompt: string;
  /** `Buffer.byteLength(json, 'utf8')`, the size the 64 KiB cap counts. */
  readonly bytes: number;
}

/** A remote failure payload, preserved as the child sent it. */
export interface DesktopRemoteError {
  readonly code: string;
  readonly message: string;
}

/** A successful domain reply. */
export interface DesktopSuccessEnvelope {
  readonly kind: 'response';
  readonly requestId: string;
  readonly ok: true;
  readonly data: unknown;
}

/**
 * A failed domain reply.
 *
 * `requestId` is `null` exactly where the protocol says it can be: a request
 * that was not decodable at all (`docs/protocols.md:324`, `:452`). Such a reply
 * cannot be correlated, which is another reason the client refuses an
 * oversized payload before writing it.
 */
export interface DesktopFailureEnvelope {
  readonly kind: 'response';
  readonly requestId: string | null;
  readonly ok: false;
  readonly error: DesktopRemoteError;
}

/** One session event. Events carry a monotonic `seq` and no `requestId`. */
export interface DesktopEventEnvelope {
  readonly kind: 'event';
  readonly seq: number;
  readonly event: string;
  readonly data: unknown;
}

/** Any parsed Desktop RPC reply. */
export type DesktopEnvelope =
  DesktopSuccessEnvelope | DesktopFailureEnvelope | DesktopEventEnvelope;

function invalid(message: string, cause?: unknown): DesktopRpcError {
  return new DesktopRpcError({ code: 'invalid_request', message, cause });
}

function malformed(message: string, cause?: unknown): DesktopRpcError {
  return new DesktopRpcError({ code: 'malformed_payload', message, cause });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Builds and validates one request envelope.
 *
 * Throws {@link DesktopRpcError} with `invalid_request` (`not-sent`), which is
 * the documented reaction for a payload the child would reject anyway
 * (`docs/protocols.md:451`).
 */
export function buildDesktopRequest(input: DesktopRequestInput): DesktopRequest {
  const { requestId, method, params } = input;

  if (
    typeof requestId !== 'string' ||
    requestId.length < 1 ||
    requestId.length > DESKTOP_RPC_MAX_REQUEST_ID_LENGTH
  ) {
    throw invalid(
      `requestId must be a string of 1-${String(DESKTOP_RPC_MAX_REQUEST_ID_LENGTH)} characters`,
    );
  }

  if (typeof method !== 'string' || !DESKTOP_RPC_METHOD_PATTERN.test(method)) {
    throw invalid('method must match ^[a-z][a-z0-9_]{0,63}$');
  }

  if (params !== undefined && !isPlainObject(params)) {
    throw invalid('params must be a JSON object when present');
  }

  return {
    schema: DESKTOP_RPC_SCHEMA,
    requestId,
    method,
    params: params ?? {},
  };
}

/**
 * Serializes a request and enforces the 64 KiB cap before anything is written.
 *
 * A compact serialization is used on purpose: the cap counts the bytes the child
 * receives, and a pretty-printed payload would be refused for whitespace the
 * protocol never asked for.
 */
export function encodeDesktopRequest(request: DesktopRequest): EncodedDesktopRequest {
  if (request.schema !== DESKTOP_RPC_SCHEMA) {
    throw invalid(`schema must be ${DESKTOP_RPC_SCHEMA}`);
  }

  // The request is re-validated here so a hand-built object cannot skip the
  // local refusals: `encodeDesktopRequest` is public too.
  const normalized = buildDesktopRequest(request);

  let json: string;
  try {
    json = JSON.stringify(normalized);
  } catch (error) {
    throw invalid('request must be JSON-serializable', error);
  }

  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > DESKTOP_RPC_MAX_REQUEST_BYTES) {
    throw new DesktopRpcError({
      code: 'request_too_large',
      message: `request is ${String(bytes)} bytes, over the ${String(DESKTOP_RPC_MAX_REQUEST_BYTES)}-byte cap`,
    });
  }

  return {
    request: normalized,
    json,
    prompt: `${DESKTOP_RPC_PROMPT_PREFIX}${json}`,
    bytes,
  };
}

/** Builds, validates, and encodes one request in a single step. */
export function encodeDesktopCall(input: DesktopRequestInput): EncodedDesktopRequest {
  return encodeDesktopRequest(buildDesktopRequest(input));
}

/**
 * Parses one envelope from a widget line.
 *
 * The parser is total over the documented shapes and refuses everything else
 * with `malformed_payload` (`unknown`): a reply that cannot be read is never
 * converted into a domain answer (`docs/protocols.md:449`).
 */
export function parseDesktopEnvelope(text: string): DesktopEnvelope {
  if (typeof text !== 'string' || text.trim() === '') {
    throw malformed('widget line is empty');
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw malformed('widget line is not JSON', error);
  }

  if (!isPlainObject(value)) {
    throw malformed('widget line is not a JSON object');
  }

  if (value['schema'] !== DESKTOP_RPC_SCHEMA) {
    throw malformed(`widget line schema must be ${DESKTOP_RPC_SCHEMA}`);
  }

  const kind = value['kind'];
  if (kind === 'response') {
    return parseResponse(value);
  }
  if (kind === 'event') {
    return parseEvent(value);
  }
  throw malformed('widget line kind must be "response" or "event"');
}

function requireRequestId(value: unknown, nullable: boolean): string | null {
  if (value === null && nullable) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > DESKTOP_RPC_MAX_REQUEST_ID_LENGTH
  ) {
    throw malformed(
      `response requestId must be a string of 1-${String(DESKTOP_RPC_MAX_REQUEST_ID_LENGTH)} characters${nullable ? ' or null' : ''}`,
    );
  }
  return value;
}

function parseResponse(
  value: Record<string, unknown>,
): DesktopSuccessEnvelope | DesktopFailureEnvelope {
  const ok = value['ok'];
  if (typeof ok !== 'boolean') {
    throw malformed('response ok must be a boolean');
  }

  if (ok) {
    const requestId = requireRequestId(value['requestId'], false);
    // `requestId` cannot be null here: the false branch was not taken.
    return { kind: 'response', requestId: requestId as string, ok: true, data: value['data'] };
  }

  const requestId = requireRequestId(value['requestId'], true);
  const error = value['error'];
  if (!isPlainObject(error)) {
    throw malformed('failed response must carry an error object');
  }
  const code = error['code'];
  const message = error['message'];
  if (typeof code !== 'string' || code === '') {
    throw malformed('error.code must be a non-empty string');
  }
  if (typeof message !== 'string') {
    throw malformed('error.message must be a string');
  }

  return { kind: 'response', requestId, ok: false, error: { code, message } };
}

function parseEvent(value: Record<string, unknown>): DesktopEventEnvelope {
  const seq = value['seq'];
  if (!Number.isSafeInteger(seq) || (seq as number) < 0) {
    throw malformed('event seq must be a non-negative integer');
  }

  const event = value['event'];
  if (typeof event !== 'string' || event === '') {
    throw malformed('event name must be a non-empty string');
  }

  const data = value['data'];
  return { kind: 'event', seq: seq as number, event, data: data === undefined ? {} : data };
}

/**
 * Whether a child record is the publisher's Desktop RPC widget.
 *
 * Only `setWidget` qualifies: `docs/protocols.md:439` makes `notify` and
 * `setStatus` fire-and-forget, and no other method carries a domain reply.
 */
export function isDesktopWidgetRecord(record: Record<string, unknown>): boolean {
  return (
    record['type'] === 'extension_ui_request' &&
    record['method'] === 'setWidget' &&
    record['widgetKey'] === DESKTOP_RPC_WIDGET
  );
}

/** The `widgetLines` payload of a Desktop RPC record, or the reason it is unreadable. */
export type DesktopWidgetLines =
  | { readonly kind: 'lines'; readonly lines: readonly unknown[] }
  | { readonly kind: 'malformed'; readonly reason: string };

function describeWidgetValue(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  return Array.isArray(value) ? 'array' : typeof value;
}

/**
 * The widget lines of a Desktop RPC record, `null` when the record is not one.
 *
 * The protocol types `widgetLines` as `string[] | undefined`, so a missing field
 * is a valid empty widget and every other shape is a defect. A scalar is
 * reported as `malformed` and never wrapped into a list: silently normalizing a
 * broken record would let one malformed frame settle a real call
 * (`docs/protocols.md:448`). The entries of a real array are returned verbatim,
 * malformed ones included, because discarding a bad line here would hide the
 * defect the caller must report.
 */
export function readWidgetLines(record: Record<string, unknown>): DesktopWidgetLines | null {
  if (!isDesktopWidgetRecord(record)) {
    return null;
  }
  const lines = record['widgetLines'];
  if (lines === undefined) {
    return { kind: 'lines', lines: [] };
  }
  if (!Array.isArray(lines)) {
    return {
      kind: 'malformed',
      reason: `widgetLines must be an array of strings, received ${describeWidgetValue(lines)}`,
    };
  }
  return { kind: 'lines', lines };
}
