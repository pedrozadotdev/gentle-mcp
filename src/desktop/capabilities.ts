/**
 * The capability contract of one managed session.
 *
 * Discovery is mandatory before any method is called (`docs/protocols.md:351`,
 * `:364`): "Clients must never infer support from the spec version string", and
 * `methods`/`events` are per-session facts (`:365`). This module is the parsed,
 * immutable form of that contract plus the two predicates that gate every call.
 *
 * The router's built-in defaults — used only when the child supplies no method
 * list at all — are exactly `capabilities` and `get_snapshot`
 * (`docs/protocols.md:369`).
 */

import { DESKTOP_RPC_COMMAND, DESKTOP_RPC_METHOD_PATTERN, DESKTOP_RPC_WIDGET } from './envelope.js';
import { DesktopRpcError } from './errors.js';

/** The router's built-in method list, used only when the child advertises none. */
export const DESKTOP_RPC_ROUTER_DEFAULT_METHODS = ['capabilities', 'get_snapshot'] as const;

/** One session's advertised contract. */
export interface DesktopCapabilities {
  readonly schema: string;
  readonly command: string;
  readonly widget: string;
  readonly methods: readonly string[];
  readonly events: readonly string[];
}

function malformed(message: string): DesktopRpcError {
  return new DesktopRpcError({ code: 'malformed_payload', message });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Keeps only the entries a method could ever be called with.
 *
 * An entry that does not match the method pattern cannot name a callable method,
 * so dropping it advertises nothing extra; duplicate entries are collapsed
 * because support is a set, not a list.
 */
function methodNames(value: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const entry of value) {
    if (
      typeof entry === 'string' &&
      DESKTOP_RPC_METHOD_PATTERN.test(entry) &&
      !names.includes(entry)
    ) {
      names.push(entry);
    }
  }
  return names;
}

function eventNames(value: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry !== '' && !names.includes(entry)) {
      names.push(entry);
    }
  }
  return names;
}

function optionalString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Parses the `data` of a successful `capabilities` reply.
 *
 * A missing method list is the one case the protocol defines a default for; any
 * other shape is `malformed_payload` (`unknown`). The parser is deliberately
 * lenient about *entries* and strict about *containers*: a newer child that adds
 * a method must not break an older client, but a field that claims to be a list
 * and is not one is a defect that has to stay visible.
 */
export function parseCapabilities(payload: unknown): DesktopCapabilities {
  if (!isPlainObject(payload)) {
    throw malformed('capabilities payload must be a JSON object');
  }

  const rawMethods = payload['methods'];
  if (rawMethods !== undefined && !Array.isArray(rawMethods)) {
    throw malformed('capabilities methods must be a list when present');
  }

  const rawEvents = payload['events'];
  if (rawEvents !== undefined && !Array.isArray(rawEvents)) {
    throw malformed('capabilities events must be a list when present');
  }

  return {
    schema: optionalString(payload['schema'], ''),
    command: optionalString(payload['command'], DESKTOP_RPC_COMMAND),
    widget: optionalString(payload['widget'], DESKTOP_RPC_WIDGET),
    methods:
      rawMethods === undefined
        ? [...DESKTOP_RPC_ROUTER_DEFAULT_METHODS]
        : methodNames(rawMethods as readonly unknown[]),
    events: rawEvents === undefined ? [] : eventNames(rawEvents as readonly unknown[]),
  };
}

/** Whether this session advertised `method` (`docs/protocols.md:450`, S12). */
export function isSupportedMethod(capabilities: DesktopCapabilities, method: string): boolean {
  return capabilities.methods.includes(method);
}

/** Whether this session advertised `event`. */
export function isAdvertisedEvent(capabilities: DesktopCapabilities, event: string): boolean {
  return capabilities.events.includes(event);
}
