/**
 * Input-schema tests (issue #8, S3, S7).
 *
 * Every bound is asserted on the refusing side: a schema that accepts a negative
 * cursor, an unbounded timeout, or an unknown event kind would push the check
 * into a layer that reports it late and far from the caller.
 */
import { describe, expect, it } from 'vitest';

import {
  MAX_TOOL_EVENTS,
  MAX_TOOL_TEXT_CHARS,
  MAX_TOOL_WAIT_MS,
  SESSION_EVENT_KINDS,
  afterSequenceSchema,
  agentIdSchema,
  changePathSchema,
  changeRootSchema,
  dialogAnswerSchema,
  dialogIdSchema,
  eventTypesSchema,
  jobIdSchema,
  limitSchema,
  messageSchema,
  sessionIdSchema,
  sinceVersionSchema,
  snapshotSectionsSchema,
  timeoutMsSchema,
  workspaceSchema,
} from '../src/mcp/schemas.js';

describe('session and id schemas', () => {
  it('accepts a non-empty id and refuses an empty one', () => {
    expect(sessionIdSchema.parse('session-1')).toBe('session-1');
    expect(dialogIdSchema.parse('dialog-1')).toBe('dialog-1');
    expect(agentIdSchema.parse('agent-1')).toBe('agent-1');
    expect(jobIdSchema.parse('job-1')).toBe('job-1');

    for (const schema of [sessionIdSchema, dialogIdSchema, agentIdSchema, jobIdSchema]) {
      expect(schema.safeParse('').success).toBe(false);
    }
  });

  it('refuses an id above its bound', () => {
    expect(sessionIdSchema.safeParse('x'.repeat(129)).success).toBe(false);
    expect(dialogIdSchema.safeParse('x'.repeat(257)).success).toBe(false);
  });

  it('requires an absolute-looking workspace path with content', () => {
    expect(workspaceSchema.parse('/tmp/workspace')).toBe('/tmp/workspace');
    expect(workspaceSchema.safeParse('').success).toBe(false);
    expect(workspaceSchema.safeParse('x'.repeat(4097)).success).toBe(false);
  });
});

describe('cursor, limit, and timeout bounds', () => {
  it('accepts only a non-negative integer cursor', () => {
    expect(afterSequenceSchema.parse(0)).toBe(0);
    expect(afterSequenceSchema.parse(42)).toBe(42);
    expect(afterSequenceSchema.parse(undefined)).toBeUndefined();

    expect(afterSequenceSchema.safeParse(-1).success).toBe(false);
    expect(afterSequenceSchema.safeParse(1.5).success).toBe(false);
    expect(afterSequenceSchema.safeParse('3').success).toBe(false);
  });

  it('caps the page size and the wait', () => {
    expect(limitSchema.parse(MAX_TOOL_EVENTS)).toBe(MAX_TOOL_EVENTS);
    expect(limitSchema.safeParse(MAX_TOOL_EVENTS + 1).success).toBe(false);
    expect(limitSchema.safeParse(0).success).toBe(false);

    expect(timeoutMsSchema.parse(MAX_TOOL_WAIT_MS)).toBe(MAX_TOOL_WAIT_MS);
    expect(timeoutMsSchema.safeParse(MAX_TOOL_WAIT_MS + 1).success).toBe(false);
    expect(timeoutMsSchema.safeParse(0).success).toBe(false);
  });

  it('accepts a non-negative thread version', () => {
    expect(sinceVersionSchema.parse(0)).toBe(0);
    expect(sinceVersionSchema.parse(7)).toBe(7);
    expect(sinceVersionSchema.safeParse(-1).success).toBe(false);
  });
});

describe('enumeration schemas', () => {
  it('accepts every known event kind and refuses an unknown one', () => {
    expect(eventTypesSchema.parse([...SESSION_EVENT_KINDS])).toHaveLength(
      SESSION_EVENT_KINDS.length,
    );
    expect(eventTypesSchema.safeParse(['not_a_kind']).success).toBe(false);
    expect(eventTypesSchema.safeParse([]).success).toBe(false);
  });

  it('accepts a known snapshot section and refuses an unknown one', () => {
    expect(snapshotSectionsSchema.parse(['changes', 'agents'])).toEqual(['changes', 'agents']);
    expect(snapshotSectionsSchema.safeParse(['not_a_section']).success).toBe(false);
  });
});

describe('payload schemas', () => {
  it('accepts a non-empty message and refuses an empty one', () => {
    expect(messageSchema.parse('build it')).toBe('build it');
    expect(messageSchema.safeParse('').success).toBe(false);
    expect(messageSchema.safeParse('x'.repeat(MAX_TOOL_TEXT_CHARS + 1)).success).toBe(false);
  });

  it('accepts the three dialog answer shapes and refuses a malformed one', () => {
    expect(dialogAnswerSchema.parse({ kind: 'value', value: 'Allow' })).toEqual({
      kind: 'value',
      value: 'Allow',
    });
    expect(dialogAnswerSchema.parse({ kind: 'confirm', confirmed: true })).toEqual({
      kind: 'confirm',
      confirmed: true,
    });
    expect(dialogAnswerSchema.parse({ kind: 'cancel' })).toEqual({ kind: 'cancel' });

    expect(dialogAnswerSchema.safeParse({ kind: 'value' }).success).toBe(false);
    expect(dialogAnswerSchema.safeParse({ kind: 'confirm', confirmed: 'yes' }).success).toBe(false);
    expect(dialogAnswerSchema.safeParse({ kind: 'other' }).success).toBe(false);
  });

  it('accepts a change root and path, and refuses an empty one', () => {
    expect(changeRootSchema.parse('root-1')).toBe('root-1');
    expect(changePathSchema.parse('src/index.ts')).toBe('src/index.ts');
    expect(changeRootSchema.safeParse('').success).toBe(false);
    expect(changePathSchema.safeParse('').success).toBe(false);
  });

  it('refuses a root that is shaped like a path', () => {
    for (const root of ['/etc/passwd', '../..', 'a/b', 'a\\b', '.', '..', ' root-1']) {
      expect(changeRootSchema.safeParse(root).success, root).toBe(false);
    }
  });

  it('refuses an absolute or escaping change path', () => {
    for (const path of ['/etc/passwd', 'a\\b', '../secret', 'src/../secret', 'src//file', './x']) {
      expect(changePathSchema.safeParse(path).success, path).toBe(false);
    }
    expect(changePathSchema.parse('src/mcp/tools/index.ts')).toBe('src/mcp/tools/index.ts');
  });
});
