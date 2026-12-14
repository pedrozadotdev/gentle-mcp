/**
 * Parsing of Pi RPC `extension_ui_request` records and building of the one
 * `extension_ui_response` that answers them (issue #6, S1/S2/S5/S7/S10).
 *
 * The wire contract is frozen in `docs/protocols.md:193-226`: four blocking
 * methods (`select`, `input`, `confirm`, `editor`) and five fire-and-forget ones
 * (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`). Only the
 * blocking ones are dialogs; a fire-and-forget request is observed by the
 * transport and never enters the pending table.
 *
 * ## What is preserved, and what is not invented
 *
 * A dialog keeps the fields Pi documents, plus every unrecognized field verbatim
 * in `metadata`. That is how an initial value, a `multiSelect` flag, or a tool
 * call association survives without this module pretending to know a shape the
 * protocol does not document (S2). In particular no provider token is minted and
 * no array-valued answer is fabricated: `select` answers with the label the child
 * advertised and Gentle Shell maps it (S10).
 *
 * ## A malformed dialog is reported, never answered
 *
 * Parsing never throws. An invalid or unsupported request becomes an `invalid`
 * result carrying its id and the reason, so the controller can report it and
 * leave the child to its own timeout. Silently answering a request this module
 * did not understand would be the worst possible outcome (`docs/security.md:119-148`).
 */

import { DialogError } from './errors.js';

/** The record type of a UI request (`docs/protocols.md:195`). */
export const UI_REQUEST_TYPE = 'extension_ui_request';

/** The record type of the only frame that answers a dialog (`docs/protocols.md:211-219`). */
export const UI_RESPONSE_TYPE = 'extension_ui_response';

/** The blocking dialog methods, in documentation order. */
export const DIALOG_METHODS = ['select', 'input', 'confirm', 'editor'] as const;

/** A UI request that waits for exactly one answer. */
export type DialogMethod = (typeof DIALOG_METHODS)[number];

/** The methods that carry no answer (`docs/protocols.md:203-207`). */
export const FIRE_AND_FORGET_METHODS = [
  'notify',
  'setStatus',
  'setWidget',
  'setTitle',
  'set_editor_text',
] as const;

export type FireAndForgetMethod = (typeof FIRE_AND_FORGET_METHODS)[number];

/** Longest value fragment a refusal repeats back to the caller. */
const MAX_DESCRIBED_VALUE_CHARS = 200;

/** Renders a value quoted and bounded, so a hostile field cannot inflate a log line. */
// Deliberately a local copy of `src/sessions/errors.ts:32`: the dependency direction
// forbids `events` importing `sessions` (`docs/architecture.md:118-127`), and a leaf
// shared by two planes is not worth a new module for eight lines.
function describeValue(value: unknown): string {
  const text =
    typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value));
  return text.length > MAX_DESCRIBED_VALUE_CHARS
    ? `${text.slice(0, MAX_DESCRIBED_VALUE_CHARS)}…`
    : text;
}

/**
 * Tool-call context a dialog may be associated with (S3).
 *
 * Passive enrichment only: each field is copied from a field the child actually
 * sent (`toolName`, `toolCallId`, `questionIndex`) and is `null` when the request
 * carried none, which is the normal case. Nothing is inferred from the Desktop
 * RPC snapshot or any other module, so this plane keeps no dependency on #5.
 *
 * The type is a fixed, small view on purpose: a future caller may expose more
 * observed fields (and they stay in `metadata` until then) without touching the
 * answer protocol, which never reads `context`.
 */
export interface DialogContext {
  readonly toolName: string | null;
  readonly toolCallId: string | null;
  readonly questionIndex: number | null;
}

/** Fields every blocking UI request shares. */
export interface DialogRequestBase {
  /** The opaque Pi request id; the answer must reuse exactly this value (S1). */
  readonly id: string;
  readonly title: string;
  readonly receivedAt: string;
  /** The `timeout` the child advertised, when it advertised one (D6). */
  readonly advertisedTimeoutMs: number | null;
  /**
   * The advertised multi-select flag: `null` when neither `multiSelect` nor
   * `multiple` was sent, `true` when at least one of them is literally `true`,
   * and `false` otherwise. The exact original values stay in {@link raw}, so the
   * absent/false/true distinction and a conflicting pair are never lost (D7).
   */
  readonly multiSelect: boolean | null;
  readonly context: DialogContext;
  /**
   * Provider metadata this layer does not read, verbatim and frozen.
   *
   * The normalized fields are deliberately excluded: `id`, `method`, `title`,
   * `timeout`, `multiSelect`, `multiple`, `toolName`, `toolCallId`,
   * `questionIndex`, and the method's own field (`options`, `message`,
   * `placeholder`, `prefill`). {@link raw} holds the complete original record, so
   * a consumer that needs the exact fields reads it instead of `metadata`.
   */
  readonly metadata: Readonly<Record<string, unknown>>;
  /** The parsed record as received, verbatim and frozen; the exact source of truth. */
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface SelectDialogRequest extends DialogRequestBase {
  readonly method: 'select';
  readonly options: readonly string[];
}

export interface InputDialogRequest extends DialogRequestBase {
  readonly method: 'input';
  readonly placeholder: string | null;
}

export interface ConfirmDialogRequest extends DialogRequestBase {
  readonly method: 'confirm';
  readonly message: string;
}

export interface EditorDialogRequest extends DialogRequestBase {
  readonly method: 'editor';
  readonly prefill: string | null;
}

/** One parsed blocking UI request. */
export type DialogRequest =
  SelectDialogRequest | InputDialogRequest | ConfirmDialogRequest | EditorDialogRequest;

/** Why a request did not become a trackable dialog. */
export type DialogParseFailureCode =
  | 'missing_id'
  | 'invalid_method'
  | 'unsupported_method'
  | 'invalid_title'
  | 'invalid_options'
  | 'invalid_message'
  | 'invalid_placeholder'
  | 'invalid_prefill'
  | 'invalid_timeout';

/** What one incoming record meant. */
export type DialogParseResult =
  | { readonly kind: 'dialog'; readonly request: DialogRequest }
  | { readonly kind: 'ignored' }
  | {
      readonly kind: 'invalid';
      readonly id: string | null;
      readonly method: string | null;
      readonly code: DialogParseFailureCode;
      readonly reason: string;
      readonly raw: Readonly<Record<string, unknown>>;
    };

/**
 * True for any UI-request record, dialog or not.
 *
 * The transport already treats every `extension_ui_request` as critical
 * (`src/transport/process-transport.ts:208`); the session fan-out uses the same
 * rule (`docs/architecture.md:311`: a dialog request is never dropped).
 */
export function isUiRequestRecord(record: Readonly<Record<string, unknown>>): boolean {
  return record['type'] === UI_REQUEST_TYPE;
}

function isDialogMethod(value: string): value is DialogMethod {
  return (DIALOG_METHODS as readonly string[]).includes(value);
}

function isFireAndForgetMethod(value: string): value is FireAndForgetMethod {
  return (FIRE_AND_FORGET_METHODS as readonly string[]).includes(value);
}

/** One field that made a request untrackable. */
interface FieldFailure {
  readonly code: DialogParseFailureCode;
  readonly reason: string;
}

type FieldResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: FieldFailure };

function fieldFailure<T>(code: DialogParseFailureCode, reason: string): FieldResult<T> {
  return { ok: false, failure: { code, reason } };
}

/** Validates the `options` of a select; an empty list can never be answered. */
function selectOptionsOf(
  record: Readonly<Record<string, unknown>>,
): FieldResult<readonly string[]> {
  const options = record['options'];
  const isStringArray =
    Array.isArray(options) &&
    options.length > 0 &&
    options.every((option: unknown) => typeof option === 'string');
  if (!isStringArray) {
    return fieldFailure(
      'invalid_options',
      `options must be a non-empty array of strings, received ${describeValue(options)}`,
    );
  }
  return { ok: true, value: [...(options as string[])] };
}

function placeholderOf(record: Readonly<Record<string, unknown>>): FieldResult<string | null> {
  const placeholder = record['placeholder'];
  if (placeholder === undefined) return { ok: true, value: null };
  if (typeof placeholder === 'string') return { ok: true, value: placeholder };
  return fieldFailure(
    'invalid_placeholder',
    `placeholder must be a string, received ${describeValue(placeholder)}`,
  );
}

function messageOf(record: Readonly<Record<string, unknown>>): FieldResult<string> {
  const message = record['message'];
  if (typeof message === 'string') return { ok: true, value: message };
  return fieldFailure(
    'invalid_message',
    `message must be a string, received ${describeValue(message)}`,
  );
}

function prefillOf(record: Readonly<Record<string, unknown>>): FieldResult<string | null> {
  const prefill = record['prefill'];
  if (prefill === undefined) return { ok: true, value: null };
  if (typeof prefill === 'string') return { ok: true, value: prefill };
  return fieldFailure(
    'invalid_prefill',
    `prefill must be a string, received ${describeValue(prefill)}`,
  );
}

function advertisedTimeoutOf(
  record: Readonly<Record<string, unknown>>,
): FieldResult<number | null> {
  const timeout = record['timeout'];
  if (timeout === undefined) return { ok: true, value: null };
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 0) {
    return { ok: true, value: timeout };
  }
  return fieldFailure(
    'invalid_timeout',
    `timeout must be a non-negative number, received ${describeValue(timeout)}`,
  );
}

/** Fields this module reads and therefore never duplicates in `metadata`. */
function knownFields(method: DialogMethod): ReadonlySet<string> {
  const base = [
    'type',
    'id',
    'method',
    'title',
    'timeout',
    'multiSelect',
    'multiple',
    'toolName',
    'toolCallId',
    'questionIndex',
  ];
  switch (method) {
    case 'select':
      return new Set([...base, 'options']);
    case 'input':
      return new Set([...base, 'placeholder']);
    case 'confirm':
      return new Set([...base, 'message']);
    case 'editor':
      return new Set([...base, 'prefill']);
  }
}

function metadataOf(
  record: Readonly<Record<string, unknown>>,
  method: DialogMethod,
): Readonly<Record<string, unknown>> {
  const known = knownFields(method);
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!known.has(key)) metadata[key] = value;
  }
  return Object.freeze(metadata);
}

/**
 * Deeply freezes a parsed value and everything reachable from it.
 *
 * Iterative on purpose: a hostile record may nest arbitrarily deep within the
 * transport's line cap, and recursion would be a stack-overflow vector. The work
 * is proportional to the record, which the transport already parsed.
 */
function deepFreeze<T>(value: T): T {
  const stack: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== 'object' || current === null) continue;
    if (seen.has(current)) continue;
    seen.add(current);
    Object.freeze(current);
    for (const nested of Object.values(current as Record<string, unknown>)) {
      stack.push(nested);
    }
  }
  return value;
}

/**
 * A frozen private copy of the record.
 *
 * Cloning first is what makes the freeze non-invasive: the transport's parsed
 * record and every other subscriber keep the object they were given, while the
 * dialog keeps a copy that no caller can mutate through a view.
 */
function cloneAndFreeze<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function contextOf(record: Readonly<Record<string, unknown>>): DialogContext {
  const toolName = record['toolName'];
  const toolCallId = record['toolCallId'];
  const questionIndex = record['questionIndex'];
  return Object.freeze({
    toolName: typeof toolName === 'string' ? toolName : null,
    toolCallId: typeof toolCallId === 'string' ? toolCallId : null,
    questionIndex: typeof questionIndex === 'number' ? questionIndex : null,
  });
}

/**
 * Normalizes the advertised multi-select flag to a tri-state.
 *
 * Absent (`null`) is distinct from an explicit `false`; a conflicting pair
 * normalizes to `true` as soon as one field is literally `true`. The exact
 * fields, including a non-boolean value, remain in `raw` (D7).
 */
function multiSelectOf(record: Readonly<Record<string, unknown>>): boolean | null {
  if (!('multiSelect' in record) && !('multiple' in record)) return null;
  return record['multiSelect'] === true || record['multiple'] === true;
}

/**
 * Parses one incoming record.
 *
 * `receivedAt` is the controller's clock, so a dialog's timestamps are testable
 * and never read a clock this module does not own.
 */
export function parseDialogRecord(
  record: Readonly<Record<string, unknown>>,
  receivedAt: string,
): DialogParseResult {
  if (!isUiRequestRecord(record)) return { kind: 'ignored' };

  const raw = cloneAndFreeze(record);
  const methodValue = record['method'];
  const method = typeof methodValue === 'string' ? methodValue : null;

  const invalid = (
    code: DialogParseFailureCode,
    reason: string,
    id: string | null,
    methodName: string | null = method,
  ): DialogParseResult => ({
    kind: 'invalid',
    id,
    method: methodName,
    code,
    reason,
    raw,
  });

  const idValue = record['id'];
  if (typeof idValue !== 'string' || idValue.trim() === '') {
    return invalid(
      'missing_id',
      `a UI request id must be a non-empty string, received ${describeValue(idValue)}`,
      null,
    );
  }
  const id = idValue;

  if (method === null) {
    return invalid(
      'invalid_method',
      `a UI request method must be a string, received ${describeValue(methodValue)}`,
      id,
      null,
    );
  }
  if (isFireAndForgetMethod(method)) return { kind: 'ignored' };
  if (!isDialogMethod(method)) {
    return invalid(
      'unsupported_method',
      `unsupported UI request method ${describeValue(method)}`,
      id,
    );
  }

  const title = record['title'];
  if (typeof title !== 'string') {
    return invalid('invalid_title', `title must be a string, received ${describeValue(title)}`, id);
  }

  const timeout = advertisedTimeoutOf(record);
  if (!timeout.ok) {
    return invalid(timeout.failure.code, timeout.failure.reason, id);
  }

  const base = {
    id,
    title,
    receivedAt,
    advertisedTimeoutMs: timeout.value,
    multiSelect: multiSelectOf(record),
    context: contextOf(record),
    metadata: metadataOf(raw, method),
    raw,
  } as const;

  switch (method) {
    case 'select': {
      const options = selectOptionsOf(record);
      if (!options.ok) return invalid(options.failure.code, options.failure.reason, id);
      return {
        kind: 'dialog',
        request: { ...base, method, options: Object.freeze([...options.value]) },
      };
    }

    case 'input': {
      const placeholder = placeholderOf(record);
      if (!placeholder.ok) return invalid(placeholder.failure.code, placeholder.failure.reason, id);
      return { kind: 'dialog', request: { ...base, method, placeholder: placeholder.value } };
    }

    case 'confirm': {
      const message = messageOf(record);
      if (!message.ok) return invalid(message.failure.code, message.failure.reason, id);
      return { kind: 'dialog', request: { ...base, method, message: message.value } };
    }

    case 'editor': {
      const prefill = prefillOf(record);
      if (!prefill.ok) return invalid(prefill.failure.code, prefill.failure.reason, id);
      return { kind: 'dialog', request: { ...base, method, prefill: prefill.value } };
    }
  }
}

/**
 * One answer a controller may submit (S5, S7).
 *
 * `value` covers `select`, `input` and `editor` because Pi documents one `value`
 * field for all three (`docs/protocols.md:211-219`); the dialog's own method
 * decides which answer kinds are accepted.
 */
export type DialogAnswer =
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'confirm'; readonly confirmed: boolean }
  | { readonly kind: 'cancel' };

/**
 * Validates `answer` against `request` and returns the exact frame to write.
 *
 * Throws a `DialogError` with code `invalid_dialog_answer` before anything is
 * written, so a mismatch can never consume the dialog or reach the child. A
 * `select` value must be one of the advertised labels: answering a label the
 * child never offered would silently answer a different question (S10, S11).
 */
export function buildDialogResponseFrame(
  request: DialogRequest,
  answer: DialogAnswer,
): Record<string, unknown> {
  // The explicit annotation is what lets TypeScript treat a call as unreachable
  // control flow; an inferred arrow does not narrow the following branches.
  const refuse: (reason: string) => never = (reason) => {
    throw new DialogError({
      code: 'invalid_dialog_answer',
      message: reason,
      dialogId: request.id,
    });
  };

  const kind = (answer as { kind?: unknown }).kind;

  if (kind === 'cancel') {
    return { type: UI_RESPONSE_TYPE, id: request.id, cancelled: true };
  }

  if (kind === 'confirm') {
    if (request.method !== 'confirm') {
      refuse(
        `a ${request.method} dialog does not accept a confirm answer; expected a value answer`,
      );
    }
    const confirmed = (answer as { confirmed?: unknown }).confirmed;
    if (typeof confirmed !== 'boolean') {
      refuse(`confirmed must be a boolean, received ${describeValue(confirmed)}`);
    }
    return { type: UI_RESPONSE_TYPE, id: request.id, confirmed };
  }

  if (kind === 'value') {
    if (request.method === 'confirm') {
      refuse('a confirm dialog does not accept a value answer; expected confirmed: boolean');
    }
    const value = (answer as { value?: unknown }).value;
    if (typeof value !== 'string') {
      refuse(`value must be a string, received ${describeValue(value)}`);
    }
    if (request.method === 'select' && !request.options.includes(value)) {
      refuse(`value ${describeValue(value)} is not one of the options the child advertised`);
    }
    return { type: UI_RESPONSE_TYPE, id: request.id, value };
  }

  return refuse(`unsupported answer kind ${describeValue(kind)}`);
}

/** The extra context a dialog detail view exposes (D8); never invented. */
export function dialogContextOf(request: DialogRequest): DialogContext {
  return request.context;
}
