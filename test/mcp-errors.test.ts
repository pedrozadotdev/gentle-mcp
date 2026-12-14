/**
 * Tool error-mapping tests (issue #8, S13).
 *
 * The contract under test is narrow and load-bearing: a client sees a stable
 * code, one sentence, and the delivery outcome when the layer tracks one. It
 * never sees a stack trace, an internal path, or the raw value a handler threw.
 */
import { describe, expect, it, vi } from 'vitest';

import { DesktopRpcError } from '../src/desktop/index.js';
import { DialogError } from '../src/events/index.js';
import { toToolErrorBody, toolErrorResult } from '../src/mcp/errors.js';
import { RpcError } from '../src/rpc/index.js';
import { SessionError } from '../src/sessions/index.js';
import { TransportError } from '../src/transport/index.js';

/** The serialized form a client actually receives. */
function serialize(result: { structuredContent?: unknown; content?: unknown }): string {
  return JSON.stringify({ structured: result.structuredContent, content: result.content });
}

describe('toToolErrorBody', () => {
  it('maps a session refusal to its own code', () => {
    const body = toToolErrorBody(new SessionError({ code: 'session_not_found', message: 'gone' }));
    expect(body).toEqual({ code: 'session_not_found', message: 'gone [session_not_found]' });
  });

  it('maps a dialog refusal with its session, dialog, and delivery outcome', () => {
    const body = toToolErrorBody(
      new DialogError({
        code: 'dialog_already_answered',
        message: 'already settled',
        sessionId: 'session-1',
        dialogId: 'dialog-1',
        outcome: 'not-sent',
      }),
    );
    expect(body).toEqual({
      code: 'dialog_already_answered',
      message: 'already settled [dialog_already_answered]',
      sessionId: 'session-1',
      dialogId: 'dialog-1',
      outcome: 'not-sent',
    });
  });

  it('omits the optional dialog fields when the refusal does not carry them', () => {
    const body = toToolErrorBody(new DialogError({ code: 'dialog_not_found', message: 'gone' }));
    expect(body).toEqual({ code: 'dialog_not_found', message: 'gone [dialog_not_found]' });
    expect(Object.hasOwn(body, 'sessionId')).toBe(false);
    expect(Object.hasOwn(body, 'outcome')).toBe(false);
  });

  it('maps a desktop refusal with its method and remote code', () => {
    const body = toToolErrorBody(
      new DesktopRpcError({
        code: 'remote_error',
        message: 'child said no',
        method: 'list_jobs',
        remoteCode: 'jobs_unavailable',
      }),
    );
    expect(body).toEqual({
      code: 'remote_error',
      message: 'child said no [remote_error]',
      method: 'list_jobs',
      remoteCode: 'jobs_unavailable',
      outcome: 'unknown',
    });
  });

  it('copies a desktop capability snapshot only when the error carries one', () => {
    const capabilities = {
      state: 'ready' as const,
      methods: ['capabilities', 'list_jobs'],
      events: ['session_snapshot'],
    };
    const withCapabilities = toToolErrorBody(
      new DesktopRpcError({
        code: 'unsupported_method',
        message: 'not advertised',
        method: 'set_config',
        capabilities,
      }),
    );
    expect(withCapabilities).toEqual({
      code: 'unsupported_method',
      message: 'not advertised [unsupported_method]',
      method: 'set_config',
      outcome: 'not-sent',
      capabilities,
    });

    const withoutCapabilities = toToolErrorBody(
      new DesktopRpcError({
        code: 'unsupported_method',
        message: 'not advertised',
        method: 'set_config',
      }),
    );
    expect(Object.hasOwn(withoutCapabilities, 'capabilities')).toBe(false);
  });

  it('maps a transport and a command refusal with their own codes', () => {
    expect(
      toToolErrorBody(new RpcError({ code: 'invalid_command_input', message: 'bad' })),
    ).toEqual({ code: 'invalid_command_input', message: 'bad [invalid_command_input]' });

    const transport = toToolErrorBody(
      new TransportError({ code: 'request_timeout', message: 'timed out' }),
    );
    expect(transport.code).toBe('request_timeout');
    expect(transport.outcome).toBe('unknown');
  });

  it('reports an unrecognized failure as a fixed internal error and hands it to the sink', () => {
    const onUnexpected = vi.fn();
    const body = toToolErrorBody(new Error('boom at /secret/path'), onUnexpected);

    expect(body).toEqual({
      code: 'internal_error',
      message: 'gentle-mcp hit an unexpected failure; see its stderr log for the cause',
    });
    expect(onUnexpected).toHaveBeenCalledOnce();
    expect(JSON.stringify(body)).not.toContain('/secret/path');
  });

  it('never echoes a thrown non-Error value', () => {
    const onUnexpected = vi.fn();
    const body = toToolErrorBody({ secret: 'value' }, onUnexpected);
    expect(body.code).toBe('internal_error');
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(onUnexpected).toHaveBeenCalledOnce();
  });
});

describe('tool error results', () => {
  it('carries the same body in structured content and in text, and marks the result failed', () => {
    const result = toolErrorResult(
      new SessionError({ code: 'session_not_found', message: 'gone' }),
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: { code: 'session_not_found', message: 'gone [session_not_found]' },
    });
    const first = result.content?.[0];
    expect(first?.type).toBe('text');
    if (first?.type === 'text') {
      expect(first.text).toBe('session_not_found: gone [session_not_found]');
    }
  });

  it('leaks neither a stack trace nor an error name into the client payload', () => {
    const result = toolErrorResult(new Error('with a stack'));
    const text = serialize(result);
    expect(text).not.toContain('at ');
    expect(text).not.toContain('Error:');
  });
});
