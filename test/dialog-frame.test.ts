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
