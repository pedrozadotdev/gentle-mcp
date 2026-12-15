/**
 * Snapshot retrieval, with the caller's own section selection.
 *
 * `get_snapshot` is the only method the protocol guarantees beside
 * `capabilities`, and the issue asks for caller-selected sections (S9). The
 * section vocabulary below is the list the issue names, kept verbatim, because
 * the protocol document specifies the envelope and not the payload's field
 * names.
 *
 * That distinction is what makes the internal model honest: instead of inventing
 * `project.title` or `context.tokens`, {@link parseSnapshot} returns the
 * requested-section map the child actually sent, plus which requested sections
 * were absent (`missing`) and whether the payload could be read at all
 * (`unparsed`). Unknown states stay unknown (`docs/protocols.md:457`).
 */

import type { DesktopParams } from './envelope.js';
import { DesktopRpcError } from './errors.js';

/** Every snapshot section the issue names, in its order (S9). */
export const DESKTOP_SNAPSHOT_SECTIONS = [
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
] as const;

/** One selectable snapshot section. */
export type DesktopSnapshotSection = (typeof DESKTOP_SNAPSHOT_SECTIONS)[number];

/** A snapshot as this client represents it. */
export interface DesktopSnapshot {
  /** The sections the caller selected; empty means "whatever the child sends". */
  readonly requested: readonly DesktopSnapshotSection[];
  /** The sections present in the reply, exactly as the child sent them. */
  readonly sections: Readonly<Partial<Record<DesktopSnapshotSection, unknown>>>;
  /** The requested sections the reply did not carry, in request order. */
  readonly missing: readonly DesktopSnapshotSection[];
  /** True when the payload was not an object, so no section could be read. */
  readonly unparsed: boolean;
  /**
   * A sequence baseline from `seq`, or `sequence` when no valid `seq` is
   * present; only a safe integer is adopted. The protocol does not document
   * one, so its absence is normal, not a defect.
   */
  readonly seq: number | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSnapshotSection(value: string): value is DesktopSnapshotSection {
  return (DESKTOP_SNAPSHOT_SECTIONS as readonly string[]).includes(value);
}

/**
 * Validates the caller's section selection.
 *
 * An unknown section is refused locally (`invalid_section`, `not-sent`): the
 * child cannot be asked for a section this client cannot name, and sending the
 * typo would only earn an `invalid_request` with a `null` requestId
 * (`docs/protocols.md:452`) that no pending call could correlate.
 */
export function normalizeSnapshotSections(
  sections: readonly string[] | undefined,
): DesktopSnapshotSection[] {
  if (sections === undefined) {
    return [];
  }

  const normalized: DesktopSnapshotSection[] = [];
  for (const section of sections) {
    if (!isSnapshotSection(section)) {
      throw new DesktopRpcError({
        code: 'invalid_section',
        message: `unknown snapshot section ${JSON.stringify(section)}; the supported sections are ${DESKTOP_SNAPSHOT_SECTIONS.join(', ')}`,
      });
    }
    if (!normalized.includes(section)) {
      normalized.push(section);
    }
  }
  return normalized;
}

/**
 * The `params` of a `get_snapshot` request.
 *
 * With no selection the params are `{}`, which `docs/protocols.md:300` defines as
 * the default request. The selection is only sent when the caller made one, so
 * the client never narrows a reply the caller did not ask to narrow.
 */
export function buildSnapshotParams(sections: readonly DesktopSnapshotSection[]): DesktopParams {
  return sections.length === 0 ? {} : { sections: [...sections] };
}

/**
 * Represents a `get_snapshot` payload as a stable model.
 *
 * With no selection every present documented section is read; with a selection
 * only the requested ones are, and the absent ones are reported instead of being
 * fabricated.
 */
export function parseSnapshot(
  data: unknown,
  requested: readonly DesktopSnapshotSection[],
): DesktopSnapshot {
  const unparsed = !isPlainObject(data);
  const payload: Record<string, unknown> = unparsed ? {} : (data as Record<string, unknown>);
  // Current Gentle Shell snapshots wrap sections in `state.session`; legacy
  // flat payloads keep them at the top level. A non-object `state.session` is
  // treated as absent so the legacy shape stays readable.
  const state = payload['state'];
  const session = isPlainObject(state) ? state['session'] : undefined;
  const source: Record<string, unknown> = isPlainObject(session) ? session : payload;
  const candidates: readonly DesktopSnapshotSection[] =
    requested.length === 0 ? DESKTOP_SNAPSHOT_SECTIONS : requested;

  const sections: Partial<Record<DesktopSnapshotSection, unknown>> = {};
  const missing: DesktopSnapshotSection[] = [];
  for (const section of candidates) {
    if (Object.hasOwn(source, section)) {
      sections[section] = source[section];
    } else if (requested.length > 0) {
      missing.push(section);
    }
  }

  const rawSeq = [payload['seq'], payload['sequence']].find(
    (value): value is number => typeof value === 'number' && Number.isSafeInteger(value),
  );
  const seq = rawSeq ?? null;

  return {
    requested: [...requested],
    sections,
    missing,
    unparsed,
    seq,
  };
}
