import { describe, expect, it } from 'vitest';

import { RpcError } from '../src/rpc/errors.js';
import {
  buildCommandFrame,
  projectCommandFailure,
  projectCommandResponse,
  type CommandContext,
} from '../src/rpc/commands.js';

const context: CommandContext = {
  sessionId: 'session-7',
  requestId: 'req-7',
  submittedAt: '2026-01-01T00:00:00.000Z',
  settledAt: '2026-01-01T00:00:01.000Z',
};

function response(record: Record<string, unknown>): Record<string, unknown> {
  return { id: context.requestId, type: 'response', ...record };
}

function rejectsWith(promise: () => unknown, code: string): void {
  expect(promise).toThrowError(RpcError);
  try {
    promise();
  } catch (error) {
    expect((error as RpcError).code).toBe(code);
  }
}

describe('command frame builders', () => {
  it('builds a prompt frame with the caller message and the minted id', () => {
    expect(
      buildCommandFrame(
        { command: 'prompt', input: { message: 'Explain the failing test' } },
        'req-7',
      ),
    ).toEqual({ id: 'req-7', type: 'prompt', message: 'Explain the failing test' });
  });

  it('preserves the message byte for byte instead of trimming or normalizing it', () => {
    const message = '  keep\n\tthis  exactly — ✓ /skill:x {"a":1}  ';

    expect(buildCommandFrame({ command: 'prompt', input: { message } }, 'req-7')).toMatchObject({
      message,
    });
    expect(
      buildCommandFrame({ command: 'prompt', input: { message: '   ' } }, 'req-7'),
    ).toMatchObject({
      message: '   ',
    });
  });

  it('forwards a documented streamingBehavior and sends nothing else', () => {
    const frame = buildCommandFrame(
      { command: 'prompt', input: { message: 'queue me', streamingBehavior: 'followUp' } },
      'req-7',
    );

    expect(frame).toEqual({
      id: 'req-7',
      type: 'prompt',
      message: 'queue me',
      streamingBehavior: 'followUp',
    });
  });

  it('refuses an empty or non-string message before anything is written', () => {
    rejectsWith(
      () => buildCommandFrame({ command: 'prompt', input: { message: '' } }, 'req-7'),
      'invalid_command_input',
    );
    rejectsWith(
      () =>
        buildCommandFrame(
          { command: 'steer', input: { message: 42 as unknown as string } },
          'req-7',
        ),
      'invalid_command_input',
    );
    rejectsWith(
      () => buildCommandFrame({ command: 'prompt', input: {} as { message: string } }, 'req-7'),
      'invalid_command_input',
    );
  });

  it('refuses an undocumented key or streamingBehavior instead of inventing a field', () => {
    rejectsWith(
      () =>
        buildCommandFrame(
          {
            command: 'prompt',
            input: { message: 'hi', rewrite: true } as unknown as { message: string },
          },
          'req-7',
        ),
      'invalid_command_input',
    );
    rejectsWith(
      () =>
        buildCommandFrame(
          {
            command: 'prompt',
            input: { message: 'hi', streamingBehavior: 'later' as unknown as 'steer' },
          },
          'req-7',
        ),
      'invalid_command_input',
    );
  });

  it('names a documented-but-unsupported field as a capability limit, not an invention', () => {
    let caught: RpcError | null = null;
    try {
      buildCommandFrame(
        {
          command: 'prompt',
          input: { message: 'hi', images: [] } as unknown as { message: string },
        },
        'req-7',
      );
    } catch (error) {
      caught = error as RpcError;
    }

    expect(caught).toBeInstanceOf(RpcError);
    expect(caught?.code).toBe('invalid_command_input');
    expect(caught?.message).toContain('images');
    expect(caught?.message).toContain('not accepted');
    expect(caught?.message).not.toContain('not part of the documented command');
  });

  it('builds steer and abort frames with the documented shapes', () => {
    expect(buildCommandFrame({ command: 'steer', input: { message: 'go left' } }, 'req-8')).toEqual(
      {
        id: 'req-8',
        type: 'steer',
        message: 'go left',
      },
    );
    expect(buildCommandFrame({ command: 'abort' }, 'req-9')).toEqual({
      id: 'req-9',
      type: 'abort',
    });
  });

  it('builds a get_state frame that carries no fields of its own', () => {
    expect(buildCommandFrame({ command: 'get_state' }, 'req-10')).toEqual({
      id: 'req-10',
      type: 'get_state',
    });
  });
});

describe('command response projection', () => {
  it('projects a success response as accepted with its documented disposition', () => {
    const result = projectCommandResponse(
      { command: 'prompt', input: { message: 'hi' } },
      context,
      response({ command: 'prompt', success: true, data: { disposition: 'started' } }),
    );

    expect(result).toEqual({
      sessionId: 'session-7',
      requestId: 'req-7',
      command: 'prompt',
      state: 'accepted',
      submittedAt: '2026-01-01T00:00:00.000Z',
      settledAt: '2026-01-01T00:00:01.000Z',
      disposition: 'started',
    });
  });

  it('reports acceptance only, never a completion or progress field', () => {
    const result = projectCommandResponse(
      { command: 'prompt', input: { message: 'hi' } },
      context,
      response({ command: 'prompt', success: true, data: { disposition: 'queued' } }),
    );

    expect(Object.keys(result).toSorted()).toEqual([
      'command',
      'disposition',
      'requestId',
      'sessionId',
      'settledAt',
      'state',
      'submittedAt',
    ]);
    expect(result).not.toHaveProperty('completed');
    expect(result).not.toHaveProperty('done');
    expect(result).not.toHaveProperty('taskState');
  });

  it('accepts an abort answer with no data and an extra disposition', () => {
    const bare = projectCommandResponse(
      { command: 'abort' },
      context,
      response({ command: 'abort', success: true }),
    );
    const extra = projectCommandResponse(
      { command: 'abort' },
      context,
      response({ command: 'abort', success: true, data: { disposition: 'none' } }),
    );

    expect(bare.state).toBe('accepted');
    expect(bare).not.toHaveProperty('disposition');
    expect(extra.state).toBe('accepted');
    expect(extra).not.toHaveProperty('disposition');
  });

  it('reports only the dispositions the submitted command documents', () => {
    const abortStarted = projectCommandResponse(
      { command: 'abort' },
      context,
      response({ command: 'abort', success: true, data: { disposition: 'started' } }),
    );
    const steerStarted = projectCommandResponse(
      { command: 'steer', input: { message: 'go left' } },
      context,
      response({ command: 'steer', success: true, data: { disposition: 'started' } }),
    );
    const steerQueued = projectCommandResponse(
      { command: 'steer', input: { message: 'go left' } },
      context,
      response({ command: 'steer', success: true, data: { disposition: 'queued' } }),
    );

    expect(abortStarted.state).toBe('accepted');
    expect(abortStarted).not.toHaveProperty('disposition');
    expect(steerStarted.state).toBe('accepted');
    expect(steerStarted).not.toHaveProperty('disposition');
    expect(steerQueued.disposition).toBe('queued');
  });

  it('projects a success:false answer as a typed rejection with a bounded message', () => {
    const result = projectCommandResponse(
      { command: 'steer', input: { message: 'go left' } },
      context,
      response({ command: 'steer', success: false, error: `refused: ${'x'.repeat(500)}` }),
    );

    expect(result.state).toBe('rejected');
    expect(result.error?.code).toBe('command_rejected');
    expect(result.error?.message.length).toBeLessThanOrEqual(200);
    expect(result.error?.message.startsWith('refused: xxx')).toBe(true);
  });

  it('projects a malformed or mismatched response as unknown, never accepted', () => {
    for (const record of [
      response({ command: 'prompt' }),
      response({ command: 'prompt', success: 'yes' }),
      response({ command: 'steer', success: true }),
      { id: context.requestId, success: true },
    ]) {
      const result = projectCommandResponse(
        { command: 'prompt', input: { message: 'hi' } },
        context,
        record,
      );

      expect(result.state).toBe('unknown');
      expect(result.error?.code).toBe('invalid_response');
    }
  });

  it('projects a transport failure by its own outcome, not by a guessed cause', () => {
    const refused = projectCommandFailure(
      { command: 'prompt', input: { message: 'hi' } },
      context,
      { code: 'shutting_down', outcome: 'not-sent', message: 'the session is closed' },
    );
    const lost = projectCommandFailure({ command: 'prompt', input: { message: 'hi' } }, context, {
      code: 'request_timeout',
      outcome: 'unknown',
      message: 'no response arrived',
    });

    expect(refused.state).toBe('rejected');
    expect(refused.error).toEqual({ code: 'shutting_down', message: 'the session is closed' });
    expect(lost.state).toBe('unknown');
    expect(lost.error).toEqual({ code: 'request_timeout', message: 'no response arrived' });
  });

  it('projects a documented get_state answer as a bounded observation', () => {
    const result = projectCommandResponse(
      { command: 'get_state' },
      context,
      response({
        command: 'get_state',
        success: true,
        data: {
          isStreaming: true,
          isCompacting: false,
          messageCount: 5,
          pendingMessageCount: 2,
          model: { provider: 'secret-provider', id: 'secret-model' },
          sessionFile: '/home/someone/.gentle/session.jsonl',
        },
      }),
    );

    expect(result.state).toBe('observed');
    expect(result.status).toEqual({
      isStreaming: true,
      isCompacting: false,
      messageCount: 5,
      pendingMessageCount: 2,
    });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('does not republish a structured child error as an object string', () => {
    const structured = projectCommandResponse(
      { command: 'prompt', input: { message: 'hi' } },
      context,
      response({
        command: 'prompt',
        success: false,
        error: { code: 'streaming', message: 'a run is in progress' },
      }),
    );
    const missing = projectCommandResponse(
      { command: 'prompt', input: { message: 'hi' } },
      context,
      response({ command: 'prompt', success: false }),
    );

    for (const result of [structured, missing]) {
      expect(result.state).toBe('rejected');
      expect(result.error?.code).toBe('command_rejected');
      expect(result.error?.message).toBe('the child rejected the command');
      expect(result.error?.message).not.toContain('[object Object]');
    }
  });

  it('refuses a get_state answer that lacks documented fields instead of observing it', () => {
    for (const data of [
      null,
      {},
      { isStreaming: true },
      { isStreaming: 'yes', isCompacting: false },
    ]) {
      const result = projectCommandResponse(
        { command: 'get_state' },
        context,
        response({ command: 'get_state', success: true, data }),
      );

      expect(result.state).toBe('unknown');
      expect(result.error?.code).toBe('invalid_response');
    }
  });
});
