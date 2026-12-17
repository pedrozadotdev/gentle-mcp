import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { VERSION_SCHEMA, checkCompatibility, parseVersionPayload } from '../src/compat.js';
import {
  DESKTOP_RPC_COMMAND,
  DESKTOP_RPC_PROMPT_PREFIX,
  DESKTOP_RPC_SCHEMA,
  DESKTOP_RPC_WIDGET,
  isDesktopWidgetRecord,
  parseDesktopEnvelope,
  readWidgetLines,
} from '../src/desktop/index.js';
import {
  FIRE_AND_FORGET_METHODS,
  buildDialogResponseFrame,
  parseDialogRecord,
  type DialogAnswer,
  type DialogRequest,
} from '../src/events/dialog-frame.js';
import { JsonlReader, encodeRecord, type JsonlReaderEvent } from '../src/transport/jsonl.js';

type ProtocolRecord = Record<string, unknown>;

const FIXTURE_DIR = new URL('./fixtures/protocol/', import.meta.url);
const AT = '2026-01-01T00:00:00.000Z';
const JSONL_FIXTURES = ['pi-rpc.jsonl', 'desktop-rpc.jsonl', 'refusals.jsonl'] as const;
const FIXTURE_FILES = ['version.json', ...JSONL_FIXTURES] as const;

function readFixture(name: string): string {
  return readFileSync(new URL(name, FIXTURE_DIR), 'utf8');
}

function isRecord(value: unknown): value is ProtocolRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonlFixture(name: string): readonly ProtocolRecord[] {
  const text = readFixture(name);
  expect(text.endsWith('\n')).toBe(true);
  expect(text.includes('\r')).toBe(false);
  const lines = text.slice(0, -1).split('\n');
  return lines.map((line) => {
    expect(line.length).toBeGreaterThan(0);
    const parsed: unknown = JSON.parse(line);
    expect(isRecord(parsed)).toBe(true);
    return parsed as ProtocolRecord;
  });
}

function findRecord(
  records: readonly ProtocolRecord[],
  predicate: (record: ProtocolRecord) => boolean,
  label: string,
): ProtocolRecord {
  const found = records.find(predicate);
  if (found === undefined) {
    throw new Error(`missing fixture record: ${label}`);
  }
  return found;
}

function recordValues(events: readonly JsonlReaderEvent[]): readonly unknown[] {
  return events.map((event) => {
    if (event.kind !== 'record') {
      throw new Error(`unexpected JSONL event ${event.kind}`);
    }
    return event.value;
  });
}

function dialogOf(record: ProtocolRecord): DialogRequest {
  const parsed = parseDialogRecord(record, AT);
  if (parsed.kind !== 'dialog') {
    throw new Error(`expected a dialog fixture, received ${parsed.kind}`);
  }
  return parsed.request;
}

function singleWidgetLine(record: ProtocolRecord): string {
  const widget = readWidgetLines(record);
  if (widget === null || widget.kind !== 'lines') {
    throw new Error('expected a valid Desktop RPC widget record');
  }
  expect(widget.lines).toHaveLength(1);
  const line = widget.lines[0];
  if (typeof line !== 'string') {
    throw new Error('expected the Desktop RPC widget line to be a string');
  }
  return line;
}

describe('protocol fixtures', () => {
  describe('version report', () => {
    it('parses the sanitized link-home report as compatible 5.3.0/1.10.0', () => {
      const text = readFixture('version.json');
      const parsed = parseVersionPayload(text);
      expect(parsed.kind).toBe('ok');
      if (parsed.kind !== 'ok') return;
      expect(parsed.version).toEqual({
        schema: VERSION_SCHEMA,
        shell: '5.3.0',
        pi: '1.10.0',
        home: { mode: 'link', dir: '/home/example/.gentle-shell' },
      });

      expect(checkCompatibility(text)).toMatchObject({
        kind: 'compatible',
        code: 'supported',
        shellVersion: '5.3.0',
        piVersion: '1.10.0',
      });
    });
  });

  describe('JSONL framing', () => {
    for (const name of JSONL_FIXTURES) {
      it(`frames every ${name} line as one LF-terminated record`, () => {
        const records = readJsonlFixture(name);
        expect(records.length).toBeGreaterThan(0);

        const reader = new JsonlReader();
        const events = reader.feed(readFixture(name));
        expect(events).toHaveLength(records.length);
        expect(recordValues(events)).toEqual(records);
        expect(reader.flush()).toEqual([]);
        expect(reader.quarantined).toBe(false);
        expect(reader.bufferedBytes).toBe(0);

        const encoded = records.map((record) => encodeRecord(record)).join('');
        const roundTrip = new JsonlReader();
        const roundTripEvents = roundTrip.feed(encoded);
        expect(recordValues(roundTripEvents)).toEqual(records);
        expect(roundTrip.flush()).toEqual([]);
        expect(roundTrip.quarantined).toBe(false);

        const crlf = new JsonlReader();
        const crlfEvents = crlf.feed(readFixture(name).replace(/\n/g, '\r\n'));
        expect(recordValues(crlfEvents)).toEqual(records);
        expect(crlf.flush()).toEqual([]);
        expect(crlf.quarantined).toBe(false);

        for (const record of records) {
          const line = encodeRecord(record);
          expect(line.endsWith('\n')).toBe(true);
          expect(line.slice(0, -1)).not.toContain('\n');
          expect(JSON.parse(line)).toEqual(record);
        }
      });
    }
  });

  describe('Pi RPC records', () => {
    it('covers prompt, steer, abort, disposition, and failure response shapes', () => {
      const records = readJsonlFixture('pi-rpc.jsonl');

      expect(
        findRecord(
          records,
          (record) => record['type'] === 'prompt' && record['id'] === 'example-prompt-1',
          'prompt request',
        ),
      ).toEqual({
        id: 'example-prompt-1',
        type: 'prompt',
        message: 'Summarize the example project status',
      });
      expect(
        findRecord(
          records,
          (record) => record['type'] === 'response' && record['id'] === 'example-prompt-1',
          'prompt response',
        ),
      ).toEqual({
        id: 'example-prompt-1',
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      });

      expect(
        findRecord(
          records,
          (record) => record['type'] === 'steer' && record['id'] === 'example-steer-1',
          'steer request',
        ),
      ).toEqual({
        id: 'example-steer-1',
        type: 'steer',
        message: 'Focus on the example test',
      });
      expect(
        findRecord(
          records,
          (record) => record['type'] === 'response' && record['id'] === 'example-steer-1',
          'steer response',
        ),
      ).toEqual({
        id: 'example-steer-1',
        type: 'response',
        command: 'steer',
        success: true,
        data: { disposition: 'queued' },
      });

      expect(
        findRecord(
          records,
          (record) => record['type'] === 'abort' && record['id'] === 'example-abort-1',
          'abort request',
        ),
      ).toEqual({ id: 'example-abort-1', type: 'abort' });
      expect(
        findRecord(
          records,
          (record) => record['type'] === 'response' && record['id'] === 'example-abort-1',
          'abort response',
        ),
      ).toEqual({
        id: 'example-abort-1',
        type: 'response',
        command: 'abort',
        success: true,
      });

      expect(
        findRecord(
          records,
          (record) => record['type'] === 'prompt' && record['id'] === 'example-prompt-failure-1',
          'failure prompt request',
        ),
      ).toEqual({
        id: 'example-prompt-failure-1',
        type: 'prompt',
        message: 'Trigger the example failure',
      });
      expect(
        findRecord(
          records,
          (record) => record['type'] === 'response' && record['id'] === 'example-prompt-failure-1',
          'failure response',
        ),
      ).toEqual({
        id: 'example-prompt-failure-1',
        type: 'response',
        command: 'prompt',
        success: false,
        error: 'example command rejected',
      });
    });

    it('carries the Desktop outer prompt request and outer prompt response', () => {
      const records = readJsonlFixture('pi-rpc.jsonl');
      const request = findRecord(
        records,
        (record) => record['type'] === 'prompt' && record['id'] === 'example-pi-desktop-1',
        'desktop outer prompt request',
      );
      expect(request['type']).toBe('prompt');
      const message = request['message'];
      expect(typeof message).toBe('string');
      if (typeof message !== 'string') return;
      expect(message.startsWith(DESKTOP_RPC_PROMPT_PREFIX)).toBe(true);
      const payload: unknown = JSON.parse(message.slice(DESKTOP_RPC_PROMPT_PREFIX.length));
      expect(payload).toEqual({
        schema: DESKTOP_RPC_SCHEMA,
        requestId: 'example-desktop-1',
        method: 'capabilities',
        params: {},
      });

      expect(
        findRecord(
          records,
          (record) => record['type'] === 'response' && record['id'] === 'example-pi-desktop-1',
          'desktop outer prompt response',
        ),
      ).toEqual({
        id: 'example-pi-desktop-1',
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'handled' },
      });
    });
  });

  describe('dialog fixtures', () => {
    it('classifies blocking methods with normalized fields, options, timeout, and context', () => {
      const records = readJsonlFixture('pi-rpc.jsonl');
      const selectRecord = findRecord(
        records,
        (record) =>
          record['type'] === 'extension_ui_request' &&
          record['method'] === 'select' &&
          record['id'] === 'example-ui-select-1',
        'select dialog',
      );
      const select = dialogOf(selectRecord);
      expect(select).toMatchObject({
        id: 'example-ui-select-1',
        method: 'select',
        title: 'Which example environment?',
        options: ['example-staging', 'example-production'],
        receivedAt: AT,
        advertisedTimeoutMs: 1500,
        multiSelect: true,
        context: {
          toolName: 'ask_user_question',
          toolCallId: 'example-call-7',
          questionIndex: 0,
        },
        metadata: { initialValue: 'example-staging' },
      });
      expect(select.raw).toEqual(selectRecord);

      const confirmRecord = findRecord(
        records,
        (record) =>
          record['type'] === 'extension_ui_request' &&
          record['method'] === 'confirm' &&
          record['id'] === 'example-ui-confirm-1',
        'confirm dialog',
      );
      const confirm = dialogOf(confirmRecord);
      expect(confirm).toMatchObject({
        id: 'example-ui-confirm-1',
        method: 'confirm',
        title: 'Proceed with example action?',
        message: 'This example confirmation requires approval.',
        receivedAt: AT,
        advertisedTimeoutMs: 60000,
        multiSelect: null,
        context: { toolName: null, toolCallId: null, questionIndex: null },
        metadata: {},
      });
      expect(confirm.raw).toEqual(confirmRecord);

      const inputRecord = findRecord(
        records,
        (record) =>
          record['type'] === 'extension_ui_request' &&
          record['method'] === 'input' &&
          record['id'] === 'example-ui-input-1',
        'input dialog',
      );
      const input = dialogOf(inputRecord);
      expect(input).toMatchObject({
        id: 'example-ui-input-1',
        method: 'input',
        title: 'Enter an example label',
        placeholder: 'example-label',
        receivedAt: AT,
        advertisedTimeoutMs: null,
        multiSelect: null,
        context: { toolName: null, toolCallId: null, questionIndex: null },
        metadata: {},
      });
      expect(input.raw).toEqual(inputRecord);

      const editorRecord = findRecord(
        records,
        (record) =>
          record['type'] === 'extension_ui_request' &&
          record['method'] === 'editor' &&
          record['id'] === 'example-ui-editor-1',
        'editor dialog',
      );
      const editor = dialogOf(editorRecord);
      expect(editor).toMatchObject({
        id: 'example-ui-editor-1',
        method: 'editor',
        title: 'Edit the example message',
        prefill: 'example draft',
        receivedAt: AT,
        advertisedTimeoutMs: null,
        multiSelect: null,
        context: { toolName: null, toolCallId: null, questionIndex: null },
        metadata: {},
      });
      expect(editor.raw).toEqual(editorRecord);
    });

    it('classifies every fire-and-forget method as ignored, not a tracked dialog', () => {
      const records = readJsonlFixture('pi-rpc.jsonl');
      for (const method of FIRE_AND_FORGET_METHODS) {
        const record = findRecord(
          records,
          (candidate) =>
            candidate['type'] === 'extension_ui_request' && candidate['method'] === method,
          `fire-and-forget ${method}`,
        );
        expect(parseDialogRecord(record, AT)).toEqual({ kind: 'ignored' });
      }
    });

    it('reports typed failures for malformed and unsupported refusal records', () => {
      const records = readJsonlFixture('refusals.jsonl');
      const expected = [
        { id: null, method: 'select', code: 'missing_id' },
        { id: 'example-unsupported-method', method: 'teleport', code: 'unsupported_method' },
        { id: 'example-invalid-options', method: 'select', code: 'invalid_options' },
        { id: 'example-invalid-timeout', method: 'confirm', code: 'invalid_timeout' },
        { id: 'example-missing-message', method: 'confirm', code: 'invalid_message' },
      ];
      expect(records).toHaveLength(expected.length);

      const observed: Array<{ id: string | null; method: string | null; code: string }> = [];
      for (const record of records) {
        const parsed = parseDialogRecord(record, AT);
        expect(parsed.kind).toBe('invalid');
        if (parsed.kind !== 'invalid') continue;
        expect(parsed.reason.length).toBeGreaterThan(0);
        expect(parsed.raw).toEqual(record);
        observed.push({ id: parsed.id, method: parsed.method, code: parsed.code });
      }
      expect(observed).toEqual(expected);
    });

    it('builds exactly the sanitized response fixture for each method and answer kind', () => {
      const records = readJsonlFixture('pi-rpc.jsonl');
      const cases: readonly { requestId: string; answer: DialogAnswer }[] = [
        {
          requestId: 'example-ui-select-1',
          answer: { kind: 'value', value: 'example-staging' },
        },
        { requestId: 'example-ui-input-1', answer: { kind: 'value', value: 'example-label' } },
        {
          requestId: 'example-ui-editor-1',
          answer: { kind: 'value', value: 'example draft updated' },
        },
        {
          requestId: 'example-ui-confirm-1',
          answer: { kind: 'confirm', confirmed: true },
        },
        {
          requestId: 'example-ui-confirm-deny-1',
          answer: { kind: 'confirm', confirmed: false },
        },
        { requestId: 'example-ui-select-cancel-1', answer: { kind: 'cancel' } },
      ];

      for (const { requestId, answer } of cases) {
        const requestRecord = findRecord(
          records,
          (record) => record['type'] === 'extension_ui_request' && record['id'] === requestId,
          `request ${requestId}`,
        );
        const responseRecord = findRecord(
          records,
          (record) => record['type'] === 'extension_ui_response' && record['id'] === requestId,
          `response ${requestId}`,
        );
        expect(buildDialogResponseFrame(dialogOf(requestRecord), answer)).toEqual(responseRecord);
      }
    });
  });

  describe('Desktop RPC fixtures', () => {
    it('recognizes every outer setWidget record and extracts its widgetLines', () => {
      const records = readJsonlFixture('desktop-rpc.jsonl');
      expect(records).toHaveLength(3);
      for (const record of records) {
        expect(isDesktopWidgetRecord(record)).toBe(true);
        const widget = readWidgetLines(record);
        expect(widget?.kind).toBe('lines');
        if (widget?.kind !== 'lines') throw new Error('expected widget lines');
        expect(widget.lines).toHaveLength(1);
        expect(typeof widget.lines[0]).toBe('string');
      }

      const piRecords = readJsonlFixture('pi-rpc.jsonl');
      const genericWidget = findRecord(
        piRecords,
        (record) => record['type'] === 'extension_ui_request' && record['method'] === 'setWidget',
        'generic setWidget record',
      );
      expect(isDesktopWidgetRecord(genericWidget)).toBe(false);
      expect(readWidgetLines(genericWidget)).toBeNull();
    });

    it('parses the success response widget line with preserved requestId, ok, and data', () => {
      const records = readJsonlFixture('desktop-rpc.jsonl');
      const record = findRecord(
        records,
        (candidate) => candidate['id'] === 'example-ui-desktop-success-1',
        'desktop success widget record',
      );
      expect(isDesktopWidgetRecord(record)).toBe(true);
      expect(parseDesktopEnvelope(singleWidgetLine(record))).toEqual({
        kind: 'response',
        requestId: 'example-desktop-1',
        ok: true,
        data: {
          schema: DESKTOP_RPC_SCHEMA,
          command: DESKTOP_RPC_COMMAND,
          widget: DESKTOP_RPC_WIDGET,
          methods: ['capabilities', 'get_snapshot'],
          events: ['session_snapshot'],
        },
      });
    });

    it('parses the failure response widget line with its error envelope', () => {
      const records = readJsonlFixture('desktop-rpc.jsonl');
      const record = findRecord(
        records,
        (candidate) => candidate['id'] === 'example-ui-desktop-failure-1',
        'desktop failure widget record',
      );
      expect(isDesktopWidgetRecord(record)).toBe(true);
      expect(parseDesktopEnvelope(singleWidgetLine(record))).toEqual({
        kind: 'response',
        requestId: 'example-desktop-failure-1',
        ok: false,
        error: { code: 'unsupported_method', message: 'Unsupported Desktop RPC method' },
      });
    });

    it('parses the session_snapshot event widget line with schema, seq, event, and data', () => {
      const records = readJsonlFixture('desktop-rpc.jsonl');
      const record = findRecord(
        records,
        (candidate) => candidate['id'] === 'example-ui-desktop-event-1',
        'desktop event widget record',
      );
      expect(isDesktopWidgetRecord(record)).toBe(true);
      const line = singleWidgetLine(record);
      expect(JSON.parse(line)).toMatchObject({ schema: DESKTOP_RPC_SCHEMA });
      expect(parseDesktopEnvelope(line)).toEqual({
        kind: 'event',
        seq: 12,
        event: 'session_snapshot',
        data: {
          sessionId: 'example-session-1',
          activity: { status: 'completed' },
        },
      });
    });
  });

  describe('fixture hygiene', () => {
    it('contains no credential, token, or private-path markers', () => {
      const forbidden = ['sk-', 'Bearer ', 'API_KEY=', '/root/', '/Users/', '-----BEGIN'];
      for (const name of FIXTURE_FILES) {
        const text = readFixture(name);
        for (const marker of forbidden) {
          if (text.includes(marker)) {
            throw new Error(`${name} contains forbidden fixture marker ${JSON.stringify(marker)}`);
          }
        }
        const homePaths = text.match(/\/home\/[^\s"']*/g) ?? [];
        for (const homePath of homePaths) {
          expect(homePath.startsWith('/home/example/')).toBe(true);
        }
      }
    });

    it('parses every JSON fixture document and every JSONL line', () => {
      const version: unknown = JSON.parse(readFixture('version.json'));
      expect(isRecord(version)).toBe(true);
      for (const name of JSONL_FIXTURES) {
        expect(readJsonlFixture(name).length).toBeGreaterThan(0);
      }
    });
  });
});
