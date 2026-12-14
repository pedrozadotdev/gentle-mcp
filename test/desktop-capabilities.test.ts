import { describe, expect, it } from 'vitest';

import {
  DESKTOP_RPC_ROUTER_DEFAULT_METHODS,
  DesktopRpcError,
  isAdvertisedEvent,
  isSupportedMethod,
  parseCapabilities,
} from '../src/desktop/index.js';

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(DesktopRpcError);
    expect((error as DesktopRpcError).code).toBe(code);
    return;
  }
  throw new Error(`expected a DesktopRpcError with code ${code}, nothing was thrown`);
}

describe('parseCapabilities', () => {
  it('reads the advertised methods and events of one session', () => {
    const capabilities = parseCapabilities({
      schema: 'gentle-shell.desktop-rpc/v1',
      command: 'gentle:desktop',
      widget: 'gentle-desktop-rpc',
      methods: ['capabilities', 'get_snapshot', 'list_jobs'],
      events: ['session_snapshot', 'config_changed'],
    });

    expect(capabilities.methods).toEqual(['capabilities', 'get_snapshot', 'list_jobs']);
    expect(capabilities.events).toEqual(['session_snapshot', 'config_changed']);
    expect(capabilities.schema).toBe('gentle-shell.desktop-rpc/v1');
  });

  it('falls back to the router defaults only when no method list is supplied', () => {
    const capabilities = parseCapabilities({ commands: 'not a list' });

    expect(capabilities.methods).toEqual([...DESKTOP_RPC_ROUTER_DEFAULT_METHODS]);
    expect(capabilities.events).toEqual([]);
    expect(DESKTOP_RPC_ROUTER_DEFAULT_METHODS).toEqual(['capabilities', 'get_snapshot']);
  });

  it('drops entries a method name could never match instead of inventing support', () => {
    const capabilities = parseCapabilities({
      methods: ['capabilities', 'Get_Snapshot', '', 7, null, 'get_snapshot', 'capabilities'],
      events: ['session_snapshot', '', 3, 'session_snapshot'],
    });

    expect(capabilities.methods).toEqual(['capabilities', 'get_snapshot']);
    expect(capabilities.events).toEqual(['session_snapshot']);
  });

  it('rejects a payload that is not a capabilities object', () => {
    for (const payload of [null, undefined, 'text', 42, [], { methods: 'capabilities' }]) {
      expectCode(() => parseCapabilities(payload), 'malformed_payload');
    }
  });

  it('gates every method on the advertised list', () => {
    const capabilities = parseCapabilities({ methods: ['capabilities', 'get_snapshot'] });

    expect(isSupportedMethod(capabilities, 'capabilities')).toBe(true);
    expect(isSupportedMethod(capabilities, 'get_snapshot')).toBe(true);
    expect(isSupportedMethod(capabilities, 'set_config')).toBe(false);
    // The spec version never implies support (`docs/protocols.md:364`).
    expect(isSupportedMethod(capabilities, 'cancel_job')).toBe(false);
  });

  it('gates events the same way, so an unadvertised event is never assumed', () => {
    const capabilities = parseCapabilities({ events: ['session_snapshot'] });

    expect(isAdvertisedEvent(capabilities, 'session_snapshot')).toBe(true);
    expect(isAdvertisedEvent(capabilities, 'telemetry_changed')).toBe(false);
  });
});
