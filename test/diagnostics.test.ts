import { describe, expect, it } from 'vitest';

import { DesktopRpcError } from '../src/desktop/errors.js';
import {
  MAX_DIAGNOSTIC_MESSAGE_CHARS,
  REDACTED,
  createRedactor,
  createStructuredLogger,
  formatDiagnostic,
  formatDiagnosticRecord,
  truncateText,
  withLogFields,
} from '../src/diagnostics.js';
import { toolErrorResult } from '../src/mcp/errors.js';
import { TransportError } from '../src/transport/errors.js';

const ENVIRONMENT = {
  OPENAI_API_KEY: 'sk-env-secret-value',
  DATABASE_URL: 'postgres://operator:dbpass@localhost/app',
  SECRET_TOKEN: 'host-sentinel-token',
  PGPASSWORD: 'pg-env-secret-value',
  AWS_SECRETS: 'aws-secrets-env-value',
  SSH_AUTH_SOCK: '/tmp/ssh-agent-nonsecret-path',
  XAUTHORITY: '/tmp/xauthority-nonsecret-path',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/dbus-nonsecret',
  LANG: 'en_US.UTF-8',
};

describe('createRedactor', () => {
  it('redacts credential-looking JSON members and prompt fields', () => {
    const redactor = createRedactor();

    const redacted = redactor.redactText(
      '{"apiKey":"sk-json-123456","nested":{"token":"abc"},"prompt":"do the thing","message":"hello"}',
    );

    expect(redacted).toBe(
      '{"apiKey":"[redacted]","nested":{"token":"[redacted]"},"prompt":"[redacted]","message":"hello"}',
    );
  });

  it('redacts full header lines including cookie tails and cross-line bearer values', () => {
    const redactor = createRedactor();

    const cookie = redactor.redactText('Cookie: a=1; session=cookie-session-secret; theme=dark');
    expect(cookie).not.toContain('cookie-session-secret');
    expect(cookie).not.toContain('a=1');
    expect(cookie).toContain('[redacted]');

    const crossLine = redactor.redactText(
      'Authorization: Bearer\nheader-line-secret\nstatus: still readable',
    );
    expect(crossLine).not.toContain('header-line-secret');
    expect(crossLine).toContain('status: still readable');
    expect(crossLine).toContain('[redacted]');
  });

  it('redacts headers, bearer tokens, URL userinfo, key values and token shapes', () => {
    const redactor = createRedactor();

    const redacted = redactor.redactText(
      [
        'Authorization: Bearer header-token-123',
        'Bearer bearer-token-456',
        'https://user:password@example.test/path',
        'api_key=key-value-789',
        'OPENAI_API_KEY=opaque-env-secret',
        'MY_SECRET_TOKEN=my-secret-value',
        'x_auth_token: inline-secret-000',
        'token: inline-token-111',
        'leak ghp_abcdefghijklmnopqrstuvwxyz and sk-abcdefghijklmnop',
      ].join('\n'),
    );

    expect(redacted).not.toContain('header-token-123');
    expect(redacted).not.toContain('bearer-token-456');
    expect(redacted).not.toContain('password@');
    expect(redacted).not.toContain('key-value-789');
    expect(redacted).not.toContain('opaque-env-secret');
    expect(redacted).not.toContain('my-secret-value');
    expect(redacted).not.toContain('inline-secret-000');
    expect(redacted).not.toContain('inline-token-111');
    expect(redacted).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');
    expect(redacted).not.toContain('sk-abcdefghijklmnop');
    expect(redacted).toContain('[redacted]');
  });

  it('redacts exact values of sensitive host environment variables only', () => {
    const redactor = createRedactor(ENVIRONMENT);

    const redacted = redactor.redactText(
      'failed with host-sentinel-token and sk-env-secret-value plus pg-env-secret-value and aws-secrets-env-value while LANG is en_US.UTF-8; paths /tmp/ssh-agent-nonsecret-path /tmp/xauthority-nonsecret-path unix:path=/tmp/dbus-nonsecret',
    );

    expect(redacted).not.toContain('host-sentinel-token');
    expect(redacted).not.toContain('sk-env-secret-value');
    expect(redacted).not.toContain('pg-env-secret-value');
    expect(redacted).not.toContain('aws-secrets-env-value');
    expect(redacted).toContain('[redacted]');
    expect(redacted).toContain('en_US.UTF-8');
    expect(redacted).toContain('/tmp/ssh-agent-nonsecret-path');
    expect(redacted).toContain('/tmp/xauthority-nonsecret-path');
    expect(redacted).toContain('unix:path=/tmp/dbus-nonsecret');
  });

  it('redacts cross-line credential patterns while preserving line structure', () => {
    const redactor = createRedactor();

    const redacted = redactor.redactText(
      'password:\nhunter2\nBearer\nbearer-line-token\n{\n"password":\n"json-line-secret"\n}',
    );

    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('bearer-line-token');
    expect(redacted).not.toContain('json-line-secret');
    expect(redacted).toContain('password:');
    expect(redacted).toContain('Bearer');
    expect(redacted).toContain('\n');
    expect(redacted).toContain('[redacted]');
  });

  it('leaves ordinary diagnostic text readable', () => {
    const redactor = createRedactor(ENVIRONMENT);

    expect(redactor.redactText('the child exited with code 1')).toBe(
      'the child exited with code 1',
    );
  });

  it('sanitizes fields, replaces sensitive or non-scalar values, and bounds strings', () => {
    const redactor = createRedactor(ENVIRONMENT);

    const fields = redactor.redactFields({
      sessionId: 'sess-1',
      apiKey: 'sk-raw',
      prompt: 'private prompt',
      count: 3,
      nested: { secret: 'value' },
      long: 'x'.repeat(700),
    });

    expect(fields['sessionId']).toBe('sess-1');
    expect(fields['apiKey']).toBe(REDACTED);
    expect(fields['prompt']).toBe(REDACTED);
    expect(fields['count']).toBe(3);
    expect(fields['nested']).toBe('[omitted]');
    expect(String(fields['long'])).not.toContain('x'.repeat(600));

    const shorter = redactor.redactFields({ long: 'x'.repeat(50) }, 10);
    expect(String(shorter['long'])).toBe('xxxxxxxxxx… (50 chars)');
  });

  it('redacts an unfinished credential in describeRecord without leaking its value prefix', () => {
    const redactor = createRedactor();
    const raw = `"password":"${'S'.repeat(5_000)}`;

    const described = redactor.describeRecord(raw, 40);

    expect(described).not.toContain('SSSSSSSS');
    expect(described).toContain('[redacted]');
    expect(described).toContain('chars)');
  });

  it('redacts large records without leaking a secret at the preview boundary', () => {
    const redactor = createRedactor(ENVIRONMENT);
    const raw = `${'a'.repeat(49)}host-sentinel-token${'b'.repeat(100_000)}`;

    const described = redactor.describeRecord(raw, 70);

    expect(described).not.toContain('host-sentinel-token');
    expect(described).not.toContain('host-sentinel');
    expect(described).toContain('[redacted]');
  });

  it('truncates describeRecord with the full character count', () => {
    const redactor = createRedactor(ENVIRONMENT);

    const described = redactor.describeRecord(
      `{"token":"raw-secret","pad":"${'y'.repeat(100)}"}`,
      40,
    );

    expect(described).not.toContain('raw-secret');
    expect(described).toContain('chars)');
    expect(described.length).toBeLessThan(80);
  });

  it('applies textual patterns and env secrets to raw record previews', () => {
    const redactor = createRedactor(ENVIRONMENT);
    const raw =
      'Authorization: Bearer raw-header-token; postgres://u:raw-password@host/db OPENAI_API_KEY=raw-key-value host-sentinel-token';

    expect(redactor.describeRecord(raw, 2048)).not.toMatch(
      /raw-header-token|raw-password|raw-key-value|host-sentinel-token/,
    );
    const line = redactor.redactText(raw);
    expect(line).not.toMatch(/raw-header-token|raw-password|raw-key-value|host-sentinel-token/);
  });
});

describe('formatDiagnostic', () => {
  it('emits one JSON object with structured correlation fields', () => {
    const redactor = createRedactor(ENVIRONMENT);
    const record = formatDiagnosticRecord(
      'warn',
      'session failed with host-sentinel-token',
      { component: 'manager', sessionId: 'sess-123', correlationId: 'req-9', attempts: 2 },
      { redactor, now: () => new Date('2026-01-02T03:04:05.000Z') },
    );

    expect(record).toMatchObject({
      timestamp: '2026-01-02T03:04:05.000Z',
      level: 'warn',
      component: 'manager',
      sessionId: 'sess-123',
      correlationId: 'req-9',
      attempts: 2,
    });
    expect(String(record['message'])).not.toContain('host-sentinel-token');
    expect(String(record['message'])).toContain('[redacted]');
  });

  it('bounds a long or newline-bearing message without breaking JSON framing', () => {
    const line = formatDiagnostic('error', `${'a'.repeat(5_000)}\nforged line`, {
      sessionId: 'sess-1',
    });
    const parsed = JSON.parse(line) as Record<string, unknown>;

    expect(line).not.toContain('\n');
    expect(String(parsed['message'])).not.toContain('forged line\n');
    expect(String(parsed['message']).length).toBeLessThan(MAX_DIAGNOSTIC_MESSAGE_CHARS + 40);
    expect(String(parsed['message']).endsWith('chars)')).toBe(true);
  });

  it('does not let a later field override the formatted message or correlation fields', () => {
    const record = formatDiagnosticRecord(
      'info',
      'safe message',
      { sessionId: 'sess-real', correlationId: 'corr-real', message: 'forged', level: 'error' },
      { redactor: createRedactor() },
    );

    expect(record['message']).toBe('safe message');
    expect(record['level']).toBe('info');
    expect(record['sessionId']).toBe('sess-real');
    expect(record['correlationId']).toBe('corr-real');
  });

  it('redacts child-supplied correlation identifiers and threads maxFieldChars to extras', () => {
    const record = formatDiagnosticRecord(
      'warn',
      'message',
      {
        sessionId: 'sess-1',
        correlationId: 'Bearer child-token-123',
        detail: 'a'.repeat(50),
      },
      { redactor: createRedactor(), maxFieldChars: 24 },
    );

    expect(String(record['correlationId'])).not.toContain('child-token-123');
    expect(String(record['correlationId'])).toContain('[redacted]');
    expect(record['detail']).toBe(`${'a'.repeat(24)}… (50 chars)`);
  });
});

describe('createStructuredLogger', () => {
  it('honors configured levels exactly, including silent and pre-configuration', () => {
    const lines: string[] = [];
    let configured = null as 'silent' | 'error' | 'warn' | 'info' | 'debug' | null;
    const log = createStructuredLogger({
      write: (line) => lines.push(line),
      configuredLevel: () => configured,
      component: 'test',
    });

    log('debug', 'before configuration');
    expect(lines).toHaveLength(1);

    configured = 'silent';
    log('error', 'silent error');
    expect(lines).toHaveLength(1);

    configured = 'warn';
    log('warn', 'warn line');
    log('info', 'info line');
    log('error', 'error line');
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => JSON.parse(line)['level'])).toEqual(['debug', 'warn', 'error']);
    expect(lines.every((line) => line.endsWith('\n'))).toBe(true);
  });

  it('merges base session fields and lets call-specific fields win', () => {
    const seen: unknown[] = [];
    const base = createStructuredLogger({
      write: (line) => seen.push(JSON.parse(line)),
      component: 'session',
      redactor: createRedactor(),
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    const scoped = withLogFields(base, { sessionId: 'sess-base' });

    scoped?.('info', 'first');
    scoped?.('info', 'second', { correlationId: 'req-1', sessionId: 'sess-override' });

    expect(seen).toEqual([
      expect.objectContaining({ sessionId: 'sess-base', component: 'session' }),
      expect.objectContaining({
        sessionId: 'sess-override',
        correlationId: 'req-1',
        component: 'session',
      }),
    ]);
  });

  it('returns undefined for an absent sink instead of creating a writer', () => {
    expect(withLogFields(undefined, { sessionId: 'sess-1' })).toBeUndefined();
  });
});

describe('truncateText', () => {
  it('keeps short text unchanged and rejects an unusable bound', () => {
    expect(truncateText('short', 10)).toBe('short');
    expect(truncateText('abcdef', 4)).toBe('abcd… (6 chars)');
    expect(() => truncateText('x', 0)).toThrow(TypeError);
  });

  it('truncates large astral text by code point without splitting surrogate pairs', () => {
    expect(truncateText('😀😀😀', 3)).toBe('😀😀😀');
    expect(truncateText('😀'.repeat(100_000), 3)).toBe('😀😀😀… (100000 chars)');
  });
});

describe('tool error redaction', () => {
  it('redacts credential-looking child text in error content and structured content', () => {
    const result = toolErrorResult(
      new TransportError({
        code: 'protocol_desync',
        message: 'child said Authorization: Bearer secret-token-123 in {"apiKey":"sk-inline-999"}',
      }),
    );
    const parsed = result.structuredContent as {
      error: { message: string };
    };
    const text = JSON.stringify(result.content);

    expect(parsed.error.message).not.toContain('secret-token-123');
    expect(parsed.error.message).not.toContain('sk-inline-999');
    expect(parsed.error.message).toContain('[redacted]');
    expect(text).not.toContain('secret-token-123');
    expect(text).not.toContain('sk-inline-999');
  });

  it('redacts child-derived remoteCode and capability entries', () => {
    const result = toolErrorResult(
      new DesktopRpcError({
        code: 'remote_error',
        message: 'failed',
        remoteCode: 'OPENAI_API_KEY=remote-secret-value',
        method: 'capabilities',
        capabilities: {
          state: 'ready',
          methods: ['Bearer method-token-123'],
          events: ['token=event-secret-456', 'normal_event'],
        },
      }),
    );
    const parsed = result.structuredContent as {
      error: { remoteCode: string; capabilities: { methods: string[]; events: string[] } };
    };

    expect(parsed.error.remoteCode).not.toContain('remote-secret-value');
    expect(parsed.error.capabilities.methods.join(' ')).not.toContain('method-token-123');
    expect(parsed.error.capabilities.events.join(' ')).not.toContain('event-secret-456');
    expect(parsed.error.capabilities.events).toContain('normal_event');
  });

  it('caps capability entries copied into an error body', () => {
    const many: string[] = Array.from({ length: 200 }, (_, index) => `entry_${index}`);
    const result = toolErrorResult(
      new DesktopRpcError({
        code: 'remote_error',
        message: 'failed',
        capabilities: { state: 'ready', methods: many, events: many },
      }),
    );
    const parsed = result.structuredContent as {
      error: { capabilities: { methods: string[]; events: string[] } };
    };

    expect(parsed.error.capabilities.methods).toHaveLength(32);
    expect(parsed.error.capabilities.events).toHaveLength(32);
    expect(parsed.error.capabilities.methods[0]).toBe('entry_0');
  });
});
