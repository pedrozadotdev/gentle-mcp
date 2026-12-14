import { describe, expect, it } from 'vitest';

import {
  DESKTOP_SNAPSHOT_SECTIONS,
  DesktopRpcError,
  buildSnapshotParams,
  normalizeSnapshotSections,
  parseSnapshot,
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

describe('snapshot sections', () => {
  it('carries every section the issue names', () => {
    expect([...DESKTOP_SNAPSHOT_SECTIONS]).toEqual([
      'project',
      'model',
      'context',
      'cost',
      'usage',
      'profiles',
      'permission',
      'todo',
      'changes',
      'agents',
      'jobs',
      'review',
      'stats',
      'activity',
      'pendingQuestion',
      'commands',
    ]);
  });

  it('keeps the caller selection in caller order and de-duplicates it', () => {
    expect(normalizeSnapshotSections(['jobs', 'project', 'jobs'])).toEqual(['jobs', 'project']);
    expect(normalizeSnapshotSections(undefined)).toEqual([]);
    expect(normalizeSnapshotSections([])).toEqual([]);
  });

  it('refuses an unknown section locally instead of sending it', () => {
    expectCode(() => normalizeSnapshotSections(['project', 'nope']), 'invalid_section');
    // Case matters: the protocol's section names are literal.
    expectCode(() => normalizeSnapshotSections(['Project']), 'invalid_section');
  });

  it('sends no section parameter when the caller selected none', () => {
    expect(buildSnapshotParams([])).toEqual({});
    expect(buildSnapshotParams(['project', 'jobs'])).toEqual({ sections: ['project', 'jobs'] });
  });
});

describe('parseSnapshot', () => {
  it('represents the reply as a stable section map plus what is missing', () => {
    const snapshot = parseSnapshot(
      {
        project: { root: '/work' },
        model: { id: 'deepseek' },
        seq: 9,
      },
      ['project', 'model', 'jobs'],
    );

    expect(snapshot.requested).toEqual(['project', 'model', 'jobs']);
    expect(snapshot.sections['project']).toEqual({ root: '/work' });
    expect(snapshot.sections['model']).toEqual({ id: 'deepseek' });
    expect(snapshot.sections['jobs']).toBeUndefined();
    expect(snapshot.missing).toEqual(['jobs']);
    expect(snapshot.unparsed).toBe(false);
    expect(snapshot.seq).toBe(9);
  });

  it('reads the current {sequence, state: {session}} shape', () => {
    const snapshot = parseSnapshot(
      {
        sequence: 17,
        state: {
          config: { permission: 'ask' },
          session: { project: { root: '/work' }, jobs: [1, 2] },
        },
      },
      ['project', 'jobs', 'model'],
    );

    expect(snapshot.sections['project']).toEqual({ root: '/work' });
    expect(snapshot.sections['jobs']).toEqual([1, 2]);
    expect(snapshot.missing).toEqual(['model']);
    expect(snapshot.unparsed).toBe(false);
    expect(snapshot.seq).toBe(17);
  });

  it('prefers seq over sequence and falls back to the flat payload when state.session is not an object', () => {
    expect(parseSnapshot({ seq: 4, sequence: 9, state: { session: {} } }, [])['seq']).toBe(4);
    const flat = parseSnapshot(
      { sequence: 5, state: { session: 'not-an-object' }, project: { root: '/flat' } },
      ['project'],
    );
    expect(flat.sections['project']).toEqual({ root: '/flat' });
    expect(flat.missing).toEqual([]);
    expect(flat.seq).toBe(5);
  });

  it('falls back to sequence when seq is present but not a safe integer', () => {
    expect(parseSnapshot({ seq: null, sequence: 12 }, [])['seq']).toBe(12);
    expect(parseSnapshot({ seq: '3', sequence: 12 }, [])['seq']).toBe(12);
    expect(parseSnapshot({ seq: 3.5, sequence: 12 }, [])['seq']).toBe(12);
  });

  it('reads only the sections the caller asked for', () => {
    const snapshot = parseSnapshot({ project: { root: '/work' }, jobs: [1, 2] }, ['jobs']);

    expect(Object.keys(snapshot.sections)).toEqual(['jobs']);
    expect(snapshot.sections['project']).toBeUndefined();
  });

  it('reads every present section when the caller selected none', () => {
    const snapshot = parseSnapshot({ project: { root: '/work' }, jobs: [1] }, []);

    expect(snapshot.requested).toEqual([]);
    expect(Object.keys(snapshot.sections).sort()).toEqual(['jobs', 'project']);
    expect(snapshot.missing).toEqual([]);
  });

  it('reports an unreadable payload instead of fabricating sections', () => {
    for (const payload of [null, undefined, 'text', 42, []]) {
      const snapshot = parseSnapshot(payload, ['project', 'jobs']);

      expect(snapshot.unparsed).toBe(true);
      expect(snapshot.sections).toEqual({});
      expect(snapshot.missing).toEqual(['project', 'jobs']);
      expect(snapshot.seq).toBeNull();
    }
  });

  it('keeps a present section even when its value is null', () => {
    const snapshot = parseSnapshot({ project: null }, ['project']);

    expect('project' in snapshot.sections).toBe(true);
    expect(snapshot.sections['project']).toBeNull();
    expect(snapshot.missing).toEqual([]);
  });

  it('adopts a numeric seq only when the payload carries one', () => {
    expect(parseSnapshot({ seq: 3 }, [])['seq']).toBe(3);
    expect(parseSnapshot({ seq: '3' }, [])['seq']).toBeNull();
    expect(parseSnapshot({ seq: 3.5 }, [])['seq']).toBeNull();
    expect(parseSnapshot({}, [])['seq']).toBeNull();
  });
});
