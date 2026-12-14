import { describe, expect, it } from 'vitest';

import {
  buildDialogResponseFrame,
  isUiRequestRecord,
  parseDialogRecord,
  type DialogRequest,
} from '../src/events/dialog-frame.js';
import { DialogError } from '../src/events/errors.js';

const AT = '2026-01-01T00:00:00.000Z';

function dialogOf(record: Record<string, unknown>): DialogRequest {
  const parsed = parseDialogRecord(record, AT);
  if (parsed.kind !== 'dialog') {
    throw new Error(`expected a dialog, received ${parsed.kind}`);
  }
  return parsed.request;
}

function refusalOf(narrow: () => unknown): DialogError {
  try {
    narrow();
  } catch (error) {
    expect(error).toBeInstanceOf(DialogError);
    return error as DialogError;
  }
  throw new Error('the call did not refuse');
}

describe('parseDialogRecord', () => {
  it('parses a select request and preserves every field it does not own', () => {
    const request = dialogOf({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'select',
      title: 'Which branch?',
      options: ['main', 'feature/x'],
      timeout: 1_500,
      multiSelect: true,
      toolName: 'ask_user_question',
      toolCallId: 'call-7',
      questionIndex: 2,
      initialValue: 'main',
    });

    expect(request).toMatchObject({
      id: 'q1',
      method: 'select',
      title: 'Which branch?',
      options: ['main', 'feature/x'],
      receivedAt: AT,
      advertisedTimeoutMs: 1_500,
      multiSelect: true,
      context: { toolName: 'ask_user_question', toolCallId: 'call-7', questionIndex: 2 },
      metadata: { initialValue: 'main' },
    });
    // Known fields are never duplicated into metadata, and nothing is invented.
    expect(Object.keys(request.metadata)).toEqual(['initialValue']);
    expect(request.raw).toEqual({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'select',
      title: 'Which branch?',
      options: ['main', 'feature/x'],
      timeout: 1_500,
      multiSelect: true,
      toolName: 'ask_user_question',
      toolCallId: 'call-7',
      questionIndex: 2,
      initialValue: 'main',
    });
    expect(Object.isFrozen(request.metadata)).toBe(true);
    expect(Object.isFrozen(request.raw)).toBe(true);
  });

  it('parses input, confirm and editor requests with their documented fields', () => {
    const input = dialogOf({
      type: 'extension_ui_request',
      id: 'q-input',
      method: 'input',
      title: 'Name',
      placeholder: 'feature/x',
    });
    const confirm = dialogOf({
      type: 'extension_ui_request',
      id: 'q-confirm',
      method: 'confirm',
      title: 'Proceed?',
      message: 'This rewrites history.',
    });
    const editor = dialogOf({
      type: 'extension_ui_request',
      id: 'q-editor',
      method: 'editor',
      title: 'Message',
      prefill: 'hello',
    });

    expect(input).toMatchObject({ method: 'input', placeholder: 'feature/x' });
    expect(confirm).toMatchObject({ method: 'confirm', message: 'This rewrites history.' });
    expect(editor).toMatchObject({ method: 'editor', prefill: 'hello' });
    expect(confirm.metadata).toEqual({});
  });

  it('reports an advertised multi-select flag only when the child sent one', () => {
    const none = dialogOf({
      type: 'extension_ui_request',
      id: 'q-none',
      method: 'select',
      title: 'Pick',
      options: ['a'],
    });
    const multiple = dialogOf({
      type: 'extension_ui_request',
      id: 'q-multi',
      method: 'select',
      title: 'Pick',
      options: ['a'],
      multiple: true,
    });

    expect(none.multiSelect).toBeNull();
    expect(multiple.multiSelect).toBe(true);
  });

  it('ignores records that are not UI requests and fire-and-forget methods', () => {
    expect(parseDialogRecord({ type: 'event', name: 'agent_start' }, AT)).toEqual({
      kind: 'ignored',
    });
    expect(
      parseDialogRecord(
        { type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'hi' },
        AT,
      ),
    ).toEqual({ kind: 'ignored' });
    expect(
      parseDialogRecord({ type: 'extension_ui_request', id: 'w1', method: 'setWidget' }, AT),
    ).toEqual({ kind: 'ignored' });
    expect(isUiRequestRecord({ type: 'extension_ui_request', id: 'w1', method: 'setWidget' })).toBe(
      true,
    );
    expect(isUiRequestRecord({ type: 'response', id: 'w1' })).toBe(false);
  });

  it('refuses malformed requests with a reason instead of dropping them', () => {
    const cases: readonly [Record<string, unknown>, string][] = [
      [
        { type: 'extension_ui_request', method: 'select', title: 't', options: ['a'] },
        'missing_id',
      ],
      [{ type: 'extension_ui_request', id: ' ', method: 'select', title: 't' }, 'missing_id'],
      [{ type: 'extension_ui_request', id: 'a', method: 42 }, 'invalid_method'],
      [
        { type: 'extension_ui_request', id: 'a', method: 'teleport', title: 't' },
        'unsupported_method',
      ],
      [
        { type: 'extension_ui_request', id: 'a', method: 'select', options: ['a'] },
        'invalid_title',
      ],
      [
        { type: 'extension_ui_request', id: 'a', method: 'select', title: 't', options: [] },
        'invalid_options',
      ],
      [
        { type: 'extension_ui_request', id: 'a', method: 'select', title: 't', options: ['a', 1] },
        'invalid_options',
      ],
      [{ type: 'extension_ui_request', id: 'a', method: 'confirm', title: 't' }, 'invalid_message'],
      [
        { type: 'extension_ui_request', id: 'a', method: 'input', title: 't', placeholder: 1 },
        'invalid_placeholder',
      ],
      [
        { type: 'extension_ui_request', id: 'a', method: 'editor', title: 't', prefill: false },
        'invalid_prefill',
      ],
      [
        {
          type: 'extension_ui_request',
          id: 'a',
          method: 'select',
          title: 't',
          options: ['x'],
          timeout: -1,
        },
        'invalid_timeout',
      ],
      [
        {
          type: 'extension_ui_request',
          id: 'a',
          method: 'select',
          title: 't',
          options: ['x'],
          timeout: 'soon',
        },
        'invalid_timeout',
      ],
    ];

    for (const [record, code] of cases) {
      const parsed = parseDialogRecord(record, AT);
      expect(parsed.kind).toBe('invalid');
      if (parsed.kind !== 'invalid') continue;
      expect(parsed.code).toBe(code);
      expect(parsed.reason.length).toBeGreaterThan(0);
      // The raw record is kept so the refusal can be reported, never answered.
      expect(parsed.raw).toEqual(record);
    }
  });
});

describe('dialog metadata and context contract', () => {
  function confirmRecord(extra: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return {
      type: 'extension_ui_request',
      id: 'm1',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Really?',
      ...extra,
    };
  }

  it('normalizes multiSelect to a tri-state and keeps both raw fields exact', () => {
    const absent = dialogOf(confirmRecord({}));
    const explicitFalse = dialogOf(confirmRecord({ multiSelect: false }));
    const explicitTrue = dialogOf(confirmRecord({ multiSelect: true }));
    const alias = dialogOf(confirmRecord({ multiple: true }));
    const aliasFalse = dialogOf(confirmRecord({ multiple: false }));
    const both = dialogOf(confirmRecord({ multiSelect: false, multiple: true }));

    // absent, false and true are three distinct states.
    expect(absent.multiSelect).toBeNull();
    expect(explicitFalse.multiSelect).toBe(false);
    expect(explicitTrue.multiSelect).toBe(true);
    expect(alias.multiSelect).toBe(true);
    expect(aliasFalse.multiSelect).toBe(false);
    // A conflicting pair normalizes to true, while raw keeps the exact fields.
    expect(both.multiSelect).toBe(true);
    expect(both.raw['multiSelect']).toBe(false);
    expect(both.raw['multiple']).toBe(true);
    expect(absent.raw).not.toHaveProperty('multiSelect');
    expect(absent.raw).not.toHaveProperty('multiple');
  });

  it('normalizes a non-boolean flag to false but keeps the exact value in raw', () => {
    const request = dialogOf(confirmRecord({ multiSelect: 'yes' }));
    expect(request.multiSelect).toBe(false);
    expect(request.raw['multiSelect']).toBe('yes');
  });

  it('excludes normalized fields from metadata and keeps raw exact', () => {
    const record = confirmRecord({
      multiSelect: true,
      multiple: false,
      toolName: 'ask_user_question',
      toolCallId: 'call-1',
      questionIndex: 2,
      providerToken: 'opaque',
      initialValue: 'yes',
      nested: { depth: 1 },
    });
    const request = dialogOf(record);

    // Only the fields this layer does not read are metadata.
    expect(request.metadata).toEqual({
      providerToken: 'opaque',
      initialValue: 'yes',
      nested: { depth: 1 },
    });
    expect(request.raw).toEqual(record);
    expect(request.context).toEqual({
      toolName: 'ask_user_question',
      toolCallId: 'call-1',
      questionIndex: 2,
    });
  });

  it('treats context as passive: absent fields are null and unknown fields stay in metadata', () => {
    const request = dialogOf(confirmRecord({ toolResult: 'ok', step: 3 }));

    expect(request.context).toEqual({
      toolName: null,
      toolCallId: null,
      questionIndex: null,
    });
    expect(request.metadata).toEqual({ toolResult: 'ok', step: 3 });
  });

  it('never lets metadata or context change the answer protocol', () => {
    const select = dialogOf({
      type: 'extension_ui_request',
      id: 's1',
      method: 'select',
      title: 'Pick',
      options: ['Allow', 'Deny'],
      providerToken: 'opaque-provider-token',
      toolName: 'ask_user_question',
      questionIndex: 0,
      multiSelect: true,
    });

    const frame = buildDialogResponseFrame(select, { kind: 'value', value: 'Allow' });
    expect(frame).toEqual({ type: 'extension_ui_response', id: 's1', value: 'Allow' });
    expect(Object.keys(frame).sort()).toEqual(['id', 'type', 'value']);
    expect(select.raw['providerToken']).toBe('opaque-provider-token');
  });
});

describe('buildDialogResponseFrame', () => {
  it('builds exactly the frames Pi documents', () => {
    const select = dialogOf({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'select',
      title: 'Pick',
      options: ['Allow', 'Deny'],
    });
    const confirm = dialogOf({
      type: 'extension_ui_request',
      id: 'q2',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Really?',
    });
    const input = dialogOf({
      type: 'extension_ui_request',
      id: 'q3',
      method: 'input',
      title: 'Name',
    });
    const editor = dialogOf({
      type: 'extension_ui_request',
      id: 'q4',
      method: 'editor',
      title: 'Message',
    });

    expect(buildDialogResponseFrame(select, { kind: 'value', value: 'Allow' })).toEqual({
      type: 'extension_ui_response',
      id: 'q1',
      value: 'Allow',
    });
    expect(buildDialogResponseFrame(confirm, { kind: 'confirm', confirmed: false })).toEqual({
      type: 'extension_ui_response',
      id: 'q2',
      confirmed: false,
    });
    expect(buildDialogResponseFrame(confirm, { kind: 'cancel' })).toEqual({
      type: 'extension_ui_response',
      id: 'q2',
      cancelled: true,
    });
    expect(buildDialogResponseFrame(input, { kind: 'value', value: '' })).toEqual({
      type: 'extension_ui_response',
      id: 'q3',
      value: '',
    });
    expect(buildDialogResponseFrame(editor, { kind: 'value', value: 'text' })).toEqual({
      type: 'extension_ui_response',
      id: 'q4',
      value: 'text',
    });
  });

  it('refuses an answer kind the advertised method does not accept', () => {
    const select = dialogOf({
      type: 'extension_ui_request',
      id: 'q1',
      method: 'select',
      title: 'Pick',
      options: ['Allow'],
    });
    const confirm = dialogOf({
      type: 'extension_ui_request',
      id: 'q2',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Really?',
    });

    expect(
      refusalOf(() => buildDialogResponseFrame(select, { kind: 'confirm', confirmed: true })).code,
    ).toBe('invalid_dialog_answer');
    expect(
      refusalOf(() => buildDialogResponseFrame(confirm, { kind: 'value', value: 'yes' })).code,
    ).toBe('invalid_dialog_answer');
    expect(
      refusalOf(() =>
        buildDialogResponseFrame(confirm, {
          kind: 'confirm',
          confirmed: 'yes' as unknown as boolean,
        }),
      ).code,
    ).toBe('invalid_dialog_answer');
    expect(
      refusalOf(() => buildDialogResponseFrame(select, { kind: 'value', value: 'Maybe' })).code,
    ).toBe('invalid_dialog_answer');
  });
});
