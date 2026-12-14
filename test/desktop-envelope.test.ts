import { describe, expect, it } from 'vitest';

import {
  DESKTOP_RPC_COMMAND,
  DESKTOP_RPC_MAX_REQUEST_BYTES,
  DESKTOP_RPC_PROMPT_PREFIX,
  DESKTOP_RPC_SCHEMA,
  DESKTOP_RPC_WIDGET,
  buildDesktopRequest,
  encodeDesktopCall,
  encodeDesktopRequest,
  isDesktopWidgetRecord,
  parseDesktopEnvelope,
  readWidgetLines,
} from '../src/desktop/index.js';
import { DesktopRpcError } from '../src/desktop/index.js';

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

describe('buildDesktopRequest', () => {
  it('builds the documented envelope with the protocol schema', () => {
    const request = buildDesktopRequest({
      requestId: 'desktop-42',
      method: 'get_snapshot',
      params: { sections: ['project'] },
    });

    expect(request).toEqual({
      schema: DESKTOP_RPC_SCHEMA,
      requestId: 'desktop-42',
      method: 'get_snapshot',
      params: { sections: ['project'] },
    });
    expect(DESKTOP_RPC_SCHEMA).toBe('gentle-shell.desktop-rpc/v1');
    expect(DESKTOP_RPC_COMMAND).toBe('gentle:desktop');
    expect(DESKTOP_RPC_WIDGET).toBe('gentle-desktop-rpc');
    expect(DESKTOP_RPC_PROMPT_PREFIX).toBe('/gentle:desktop ');
  });

  it('treats omitted params as an empty object', () => {
    const request = buildDesktopRequest({ requestId: 'desktop-1', method: 'capabilities' });

    expect(request.params).toEqual({});
  });

  it('accepts the documented method shape and rejects anything else', () => {
    for (const method of ['capabilities', 'get_snapshot', 'set_config', 'a0_']) {
      expect(buildDesktopRequest({ requestId: 'desktop-1', method }).method).toBe(method);
    }

    for (const method of [
      'Get_Snapshot',
      '1snapshot',
      '_snapshot',
      'snapshot-diff',
      'snapshot diff',
      '',
    ]) {
      expectCode(() => buildDesktopRequest({ requestId: 'desktop-1', method }), 'invalid_request');
    }

    // The documented pattern caps the method at 64 characters.
    expectCode(
      () => buildDesktopRequest({ requestId: 'desktop-1', method: `a${'b'.repeat(64)}` }),
      'invalid_request',
    );
    expect(
      buildDesktopRequest({ requestId: 'desktop-1', method: `a${'b'.repeat(63)}` }).method,
    ).toHaveLength(64);
  });

  it('rejects a requestId outside 1-128 characters', () => {
    for (const requestId of ['', 'a'.repeat(129), 42 as unknown as string]) {
      expectCode(
        () => buildDesktopRequest({ requestId, method: 'capabilities' }),
        'invalid_request',
      );
    }

    expect(
      buildDesktopRequest({ requestId: 'a'.repeat(128), method: 'capabilities' }).requestId,
    ).toHaveLength(128);
  });

  it('rejects params that are not a plain object', () => {
    for (const params of [null, [], 'value', 7] as unknown as Array<Record<string, unknown>>) {
      expectCode(
        () => buildDesktopRequest({ requestId: 'desktop-1', method: 'capabilities', params }),
        'invalid_request',
      );
    }
  });
});

describe('encodeDesktopRequest', () => {
  it('serializes the request into one prompt command with the literal prefix', () => {
    const encoded = encodeDesktopCall({
      requestId: 'desktop-42',
      method: 'capabilities',
      params: { echo: true },
    });

    expect(encoded.prompt.startsWith(DESKTOP_RPC_PROMPT_PREFIX)).toBe(true);
    const payload = encoded.prompt.slice(DESKTOP_RPC_PROMPT_PREFIX.length);
    expect(payload).toBe(encoded.json);
    expect(JSON.parse(payload)).toEqual({
      schema: DESKTOP_RPC_SCHEMA,
      requestId: 'desktop-42',
      method: 'capabilities',
      params: { echo: true },
    });
    expect(encoded.bytes).toBe(Buffer.byteLength(encoded.json, 'utf8'));
    expect(encoded.prompt).toBe(`${DESKTOP_RPC_PROMPT_PREFIX}${encoded.json}`);
  });

  it('refuses an oversized request locally instead of sending it', () => {
    const request = buildDesktopRequest({
      requestId: 'desktop-big',
      method: 'set_config',
      params: { blob: 'x'.repeat(DESKTOP_RPC_MAX_REQUEST_BYTES) },
    });

    expectCode(() => encodeDesktopRequest(request), 'request_too_large');

    const encoded = encodeDesktopCall({
      requestId: 'desktop-fit',
      method: 'set_config',
      params: { blob: 'x'.repeat(DESKTOP_RPC_MAX_REQUEST_BYTES - 256) },
    });
    expect(encoded.bytes).toBeLessThanOrEqual(DESKTOP_RPC_MAX_REQUEST_BYTES);
  });

  it('counts the bytes of the JSON request, multi-byte characters included', () => {
    const encoded = encodeDesktopCall({
      requestId: 'desktop-utf8',
      method: 'set_config',
      params: { label: 'ñandú' },
    });

    expect(encoded.bytes).toBe(Buffer.byteLength(encoded.json, 'utf8'));
    expect(encoded.bytes).toBeGreaterThan(encoded.json.length);
  });
});

describe('parseDesktopEnvelope', () => {
  it('parses a success response envelope with its requestId and data', () => {
    const envelope = parseDesktopEnvelope(
      JSON.stringify({
        schema: DESKTOP_RPC_SCHEMA,
        kind: 'response',
        requestId: 'desktop-42',
        ok: true,
        data: { methods: ['capabilities'], events: [] },
      }),
    );

    expect(envelope).toEqual({
      kind: 'response',
      requestId: 'desktop-42',
      ok: true,
      data: { methods: ['capabilities'], events: [] },
    });
  });

  it('parses an error response, including the documented null requestId', () => {
    const envelope = parseDesktopEnvelope(
      JSON.stringify({
        schema: DESKTOP_RPC_SCHEMA,
        kind: 'response',
        requestId: null,
        ok: false,
        error: { code: 'invalid_request', message: 'Invalid Desktop RPC request' },
      }),
    );

    expect(envelope).toEqual({
      kind: 'response',
      requestId: null,
      ok: false,
      error: { code: 'invalid_request', message: 'Invalid Desktop RPC request' },
    });
  });

  it('parses an event envelope with an integer seq', () => {
    const envelope = parseDesktopEnvelope(
      JSON.stringify({
        schema: DESKTOP_RPC_SCHEMA,
        kind: 'event',
        seq: 12,
        event: 'config_changed',
        data: { reason: 'profile' },
      }),
    );

    expect(envelope).toEqual({
      kind: 'event',
      seq: 12,
      event: 'config_changed',
      data: { reason: 'profile' },
    });
  });

  it('defaults absent event data to an empty object', () => {
    const envelope = parseDesktopEnvelope(
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq: 1, event: 'ready' }),
    );

    expect(envelope).toEqual({ kind: 'event', seq: 1, event: 'ready', data: {} });
  });

  it('rejects malformed payloads with a typed error instead of guessing', () => {
    const cases = [
      'not json',
      '',
      '[]',
      'null',
      '"string"',
      JSON.stringify({ kind: 'response', requestId: 'x', ok: true, data: {} }),
      JSON.stringify({ schema: 'other/v1', kind: 'response', requestId: 'x', ok: true }),
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'unknown', requestId: 'x' }),
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'response', ok: true, data: {} }),
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'response', requestId: '', ok: true }),
      JSON.stringify({
        schema: DESKTOP_RPC_SCHEMA,
        kind: 'response',
        requestId: 'x',
        ok: false,
      }),
      JSON.stringify({
        schema: DESKTOP_RPC_SCHEMA,
        kind: 'response',
        requestId: 'x',
        ok: false,
        error: { code: '', message: 'x' },
      }),
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq: '12', event: 'x' }),
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq: 1.5, event: 'x' }),
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq: -1, event: 'x' }),
      JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, kind: 'event', seq: 1, event: '' }),
    ];

    for (const text of cases) {
      expectCode(() => parseDesktopEnvelope(text), 'malformed_payload');
    }
  });
});

describe('widget record reading', () => {
  it('recognizes only the documented setWidget record', () => {
    expect(
      isDesktopWidgetRecord({
        type: 'extension_ui_request',
        id: 'ui-7',
        method: 'setWidget',
        widgetKey: DESKTOP_RPC_WIDGET,
        widgetLines: ['{}'],
      }),
    ).toBe(true);

    expect(
      isDesktopWidgetRecord({
        type: 'extension_ui_request',
        id: 'ui-7',
        method: 'setStatus',
        widgetKey: DESKTOP_RPC_WIDGET,
        widgetLines: ['{}'],
      }),
    ).toBe(false);

    expect(
      isDesktopWidgetRecord({
        type: 'extension_ui_request',
        id: 'ui-7',
        method: 'setWidget',
        widgetKey: 'other-widget',
        widgetLines: ['{}'],
      }),
    ).toBe(false);

    expect(
      isDesktopWidgetRecord({
        type: 'response',
        id: 'pi-42',
        command: 'prompt',
        success: true,
      }),
    ).toBe(false);

    expect(isDesktopWidgetRecord({ type: 'extension_ui_request' })).toBe(false);
  });

  it('returns every widget line verbatim so a malformed line stays visible', () => {
    const record = {
      type: 'extension_ui_request',
      id: 'ui-7',
      method: 'setWidget',
      widgetKey: DESKTOP_RPC_WIDGET,
      widgetLines: ['{"ok":true}', 42, ''],
    };

    expect(readWidgetLines(record)).toEqual({
      kind: 'lines',
      lines: ['{"ok":true}', 42, ''],
    });
    expect(
      readWidgetLines({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'other' }),
    ).toBeNull();
  });

  it('treats absent widgetLines as an empty list, never as a payload', () => {
    const record = {
      type: 'extension_ui_request',
      id: 'ui-8',
      method: 'setWidget',
      widgetKey: DESKTOP_RPC_WIDGET,
    };

    expect(readWidgetLines(record)).toEqual({ kind: 'lines', lines: [] });
    expect(readWidgetLines({ ...record, widgetLines: [] })).toEqual({ kind: 'lines', lines: [] });
  });

  it('refuses a widgetLines value that is not an array instead of normalizing it', () => {
    const base = {
      type: 'extension_ui_request',
      id: 'ui-9',
      method: 'setWidget',
      widgetKey: DESKTOP_RPC_WIDGET,
    };

    for (const widgetLines of ['{"ok":true}', 42, { line: '{}' }, null, true]) {
      const widget = readWidgetLines({ ...base, widgetLines });
      expect(widget?.kind).toBe('malformed');
      expect((widget as { reason: string }).reason).toContain('widgetLines');
    }
  });
});
