import { describe, expect, it } from 'vitest';

import {
  MAX_DIFF_BYTES,
  MAX_FORWARDED_JSON_BYTES,
  MAX_FORWARDED_PREVIEW_BYTES,
  MAX_JOB_OUTPUT_BYTES,
  normalizeChangeDiff,
  normalizeDesktopOutput,
  normalizeForwardedData,
  normalizeJobOutput,
} from '../src/mcp/output.js';

describe('job output normalization', () => {
  it('defaults missing truncated to false and preserves job and other fields', () => {
    const normalized = normalizeJobOutput({
      job: { id: 'job-1', label: 'build' },
      output: 'hello',
      extra: { state: 'running' },
    });

    expect(normalized.data).toEqual({
      job: { id: 'job-1', label: 'build' },
      output: 'hello',
      extra: { state: 'running' },
      truncated: false,
    });
    expect(normalized.truncated).toBe(false);
    expect(normalized.truncation).toBeUndefined();
  });

  it('caps a large output to the newest tail with a leading ellipsis and explicit metadata', () => {
    const original = `old-${'a'.repeat(MAX_JOB_OUTPUT_BYTES)}-newest`;
    const normalized = normalizeJobOutput({ job: { id: 'job-1' }, output: original });
    const data = normalized.data as { output: string; truncated: boolean; job: unknown };

    expect(data.job).toEqual({ id: 'job-1' });
    expect(data.output.length).toBeLessThanOrEqual(MAX_JOB_OUTPUT_BYTES);
    expect(data.output.startsWith('…')).toBe(true);
    expect(data.output.endsWith('-newest')).toBe(true);
    expect(data.truncated).toBe(true);
    expect(normalized.truncated).toBe(true);
    expect(normalized.truncation).toMatchObject({
      limitBytes: MAX_JOB_OUTPUT_BYTES,
      originalBytes: Buffer.byteLength(original, 'utf8'),
      returnedBytes: Buffer.byteLength(data.output, 'utf8'),
    });
    expect(typeof normalized.truncation?.continuation).toBe('string');
    expect(normalized.truncation?.continuation.length).toBeGreaterThan(0);
  });

  it('keeps a child truncated flag when the text is already within the cap', () => {
    const normalized = normalizeJobOutput({ output: 'tail', truncated: true });
    expect(normalized.data).toMatchObject({ output: 'tail', truncated: true });
    expect(normalized.truncated).toBe(true);
    expect(normalized.truncation).toBeDefined();
  });

  it('does not split a surrogate pair when taking the tail', () => {
    const original = `${'😀'.repeat(MAX_JOB_OUTPUT_BYTES)}tail`;
    const normalized = normalizeJobOutput({ output: original });
    const data = normalized.data as { output: string };
    expect(data.output.startsWith('…')).toBe(true);
    expect(data.output.endsWith('tail')).toBe(true);
    expect(Buffer.byteLength(data.output, 'utf8')).toBeLessThanOrEqual(MAX_JOB_OUTPUT_BYTES);
    // No lone surrogate at the start of the tail after the ellipsis.
    const firstCode = data.output.charCodeAt(1);
    expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true);
  });

  it('keeps a surrogate pair whole when the tail budget ends exactly before it', () => {
    const emoji = '😀';
    const budget = MAX_JOB_OUTPUT_BYTES - Buffer.byteLength('…', 'utf8');
    const keptPairs = Math.floor(budget / Buffer.byteLength(emoji, 'utf8'));
    const original = `prefix-${emoji.repeat(keptPairs + 1)}`;
    const normalized = normalizeJobOutput({ output: original });
    const data = normalized.data as { output: string };

    expect(data.output).toBe(`…${emoji.repeat(keptPairs)}`);
    expect(Buffer.byteLength(data.output, 'utf8')).toBeLessThanOrEqual(MAX_JOB_OUTPUT_BYTES);
    expect(normalized.truncation?.returnedBytes).toBe(Buffer.byteLength(data.output, 'utf8'));
  });

  it('bounds non-ASCII output in UTF-8 bytes so returnedBytes never exceeds limitBytes', () => {
    const original = `${'😀'.repeat(MAX_JOB_OUTPUT_BYTES)}newest`;
    const normalized = normalizeJobOutput({ output: original });
    const data = normalized.data as { output: string; truncated: boolean };
    const returned = Buffer.byteLength(data.output, 'utf8');

    expect(data.output.startsWith('…')).toBe(true);
    expect(data.output.endsWith('newest')).toBe(true);
    expect(returned).toBeLessThanOrEqual(MAX_JOB_OUTPUT_BYTES);
    expect(Buffer.from(data.output, 'utf8').toString('utf8')).toBe(data.output);
    expect(normalized.truncation).toEqual({
      limitBytes: MAX_JOB_OUTPUT_BYTES,
      originalBytes: Buffer.byteLength(original, 'utf8'),
      returnedBytes: returned,
      continuation: expect.any(String),
    });
    expect(normalized.truncation?.returnedBytes).toBeLessThanOrEqual(
      normalized.truncation?.limitBytes ?? 0,
    );
  });

  it('does not promise that dropped job output is retrievable', () => {
    const original = `old-${'a'.repeat(MAX_JOB_OUTPUT_BYTES)}-newest`;
    const normalized = normalizeJobOutput({ output: original });
    expect(normalized.truncation?.continuation).toContain('newer output');
    expect(normalized.truncation?.continuation).toContain('gone');

    const childCut = normalizeJobOutput({ output: 'tail', truncated: true });
    expect(childCut.truncation?.continuation).toBe('not supported');
  });

  it('treats non-string job output and diff text as empty instead of coercing them', () => {
    const job = normalizeJobOutput({ output: 42 });
    expect((job.data as { output: string }).output).toBe('');

    const diff = normalizeChangeDiff({ diff: { text: 'x' } }, { root: 'r', path: 'p' });
    expect((diff.data as { diff: string }).diff).toBe('');
    expect((diff.data as { bytes: number }).bytes).toBe(0);
  });
});

describe('diff normalization', () => {
  it('fills root, path, truncated, and UTF-8 bytes while preserving child fields', () => {
    const normalized = normalizeChangeDiff(
      { diff: 'abc', added: 3, removed: 1 },
      { root: 'root-1', path: 'src/a.ts' },
    );

    expect(normalized.data).toEqual({
      diff: 'abc',
      added: 3,
      removed: 1,
      root: 'root-1',
      path: 'src/a.ts',
      truncated: false,
      bytes: 3,
    });
    expect(normalized.truncated).toBe(false);
    expect(normalized.truncation).toBeUndefined();
  });

  it('caps an oversized diff on a valid UTF-8 character boundary and marks truncation', () => {
    const original = `${'a'.repeat(MAX_DIFF_BYTES - 1)}${'😀'.repeat(10)}`;
    const normalized = normalizeChangeDiff(
      { diff: original },
      { root: 'root-1', path: 'src/emoji.ts' },
    );
    const data = normalized.data as {
      diff: string;
      truncated: boolean;
      bytes: number;
      root: string;
      path: string;
    };

    expect(Buffer.byteLength(data.diff, 'utf8')).toBeLessThanOrEqual(MAX_DIFF_BYTES);
    expect(Buffer.from(data.diff, 'utf8').toString('utf8')).toBe(data.diff);
    expect(data.diff).toBe('a'.repeat(MAX_DIFF_BYTES - 1));
    expect(data.bytes).toBe(Buffer.byteLength(data.diff, 'utf8'));
    expect(data.truncated).toBe(true);
    expect(data.root).toBe('root-1');
    expect(data.path).toBe('src/emoji.ts');
    expect(normalized.truncated).toBe(true);
    expect(normalized.truncation).toEqual({
      limitBytes: MAX_DIFF_BYTES,
      originalBytes: Buffer.byteLength(original, 'utf8'),
      returnedBytes: Buffer.byteLength(data.diff, 'utf8'),
      continuation: expect.any(String),
    });
  });
});

describe('generic forwarded data bounds', () => {
  it('leaves a small list payload untouched and untruncated', () => {
    const data = { jobs: [{ id: 'job-1' }], truncated: false };
    const normalized = normalizeForwardedData(data);
    expect(normalized.data).toBe(data);
    expect(normalized.truncated).toBe(false);
    expect(normalized.truncation).toBeUndefined();
  });

  it('mirrors a child truncated flag on a small payload with explicit metadata', () => {
    const data = { jobs: [{ id: 'job-1' }], truncated: true };
    const normalized = normalizeForwardedData(data);
    expect(normalized.data).toBe(data);
    expect(normalized.truncated).toBe(true);
    expect(normalized.truncation).toEqual({
      limitBytes: MAX_FORWARDED_JSON_BYTES,
      originalBytes: Buffer.byteLength(JSON.stringify(data), 'utf8'),
      returnedBytes: Buffer.byteLength(JSON.stringify(data), 'utf8'),
      continuation: 'not supported',
    });
  });

  it('replaces oversized forwarded JSON with a bounded preview and explicit metadata', () => {
    const data = { blob: 'x'.repeat(MAX_FORWARDED_JSON_BYTES + 10_000) };
    const normalized = normalizeForwardedData(data);
    const serialized = JSON.stringify(data);
    const bounded = normalized.data as {
      truncated: boolean;
      preview: string;
      originalBytes: number;
      limitBytes: number;
    };

    expect(bounded.truncated).toBe(true);
    expect(bounded.originalBytes).toBe(Buffer.byteLength(serialized, 'utf8'));
    expect(bounded.limitBytes).toBe(MAX_FORWARDED_JSON_BYTES);
    expect(Buffer.byteLength(bounded.preview, 'utf8')).toBeLessThanOrEqual(
      MAX_FORWARDED_PREVIEW_BYTES,
    );
    expect(Buffer.from(bounded.preview, 'utf8').toString('utf8')).toBe(bounded.preview);
    expect(serialized.startsWith(bounded.preview)).toBe(true);
    expect(normalized.truncated).toBe(true);
    expect(normalized.truncation).toEqual({
      limitBytes: MAX_FORWARDED_JSON_BYTES,
      originalBytes: Buffer.byteLength(serialized, 'utf8'),
      returnedBytes: Buffer.byteLength(bounded.preview, 'utf8'),
      continuation: expect.any(String),
    });
  });

  it('reports a child nextCursor in continuation and never invents one', () => {
    const base = { items: Array.from({ length: 20_000 }, (_, i) => ({ id: `item-${i}` })) };
    const withCursor = normalizeForwardedData({
      ...base,
      nextCursor: 'cursor-abc',
    });
    expect(withCursor.truncated).toBe(true);
    expect(withCursor.truncation?.continuation).toContain('cursor-abc');

    const withoutCursor = normalizeForwardedData(base);
    expect(withoutCursor.truncated).toBe(true);
    expect(withoutCursor.truncation?.continuation).toContain('not supported');
    expect(withoutCursor.truncation?.continuation).not.toContain('cursor-');
  });

  it('dispatches job and diff methods to their specific normalization', () => {
    const job = normalizeDesktopOutput('get_job_output', { output: 'ok' }, { id: 'job-1' });
    expect(job.data).toEqual({ output: 'ok', truncated: false });

    const diff = normalizeDesktopOutput(
      'get_change_diff',
      { diff: 'ok' },
      { root: 'root-1', path: 'a.ts' },
    );
    expect(diff.data).toEqual({
      diff: 'ok',
      root: 'root-1',
      path: 'a.ts',
      truncated: false,
      bytes: 2,
    });
  });
});
