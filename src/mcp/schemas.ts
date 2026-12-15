/**
 * Shared MCP input schemas (issue #8, S3, S7).
 *
 * Every bound here is explicit: an id is a bounded opaque string, a sequence
 * cursor is a non-negative integer, and a timeout is capped so a client cannot
 * hold a stdio request open for longer than a reviewable wait. Zod rejects a
 * value before a handler runs, so no layer below has to defend against a
 * negative cursor or an unbounded limit.
 */
import { z } from 'zod';

import { DESKTOP_SNAPSHOT_SECTIONS } from '../desktop/snapshot.js';
import type { SessionEventKind } from '../events/types.js';
import { DIALOG_EXACT_OPTION_POLICY } from './dialog-contract.js';

/**
 * The event kinds this server can filter on.
 *
 * Declared as a value because the events layer exposes the kind as a type only.
 * The two assertions below keep the pair honest: a kind added to
 * `SessionEventKind` without being listed here fails to compile, and a typo here
 * fails too.
 */
export const SESSION_EVENT_KINDS = [
  'session_state',
  'child_record',
  'dialog_requested',
  'dialog_retired',
  'command',
  'task',
  'process_exit',
  'desync',
  'truncated',
  'desktop_event',
  'desktop_sequence_gap',
  'desktop_resync',
  'session_switch_attempt',
  'session_switched',
] as const satisfies readonly SessionEventKind[];

/** Fails to compile if a `SessionEventKind` is missing from {@link SESSION_EVENT_KINDS}. */
type MissingSessionEventKind = Exclude<SessionEventKind, (typeof SESSION_EVENT_KINDS)[number]>;
const eventKindsAreExhaustive: MissingSessionEventKind extends never ? true : never = true;
void eventKindsAreExhaustive;

/** The longest wait one tool call accepts, in milliseconds. */
export const MAX_TOOL_WAIT_MS = 600_000;

/** The most events one read or wait returns. */
export const MAX_TOOL_EVENTS = 200;

/** The largest page of saved child sessions one list call may request. */
export const MAX_CHILD_SESSION_LIMIT = 50;

/** The thread version a subagent read advanced to, for a cheap follow-up read. */
export const sinceVersionSchema = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe(
    'The `version` returned by the previous read of this thread. Pass it to receive an empty item list when nothing changed.',
  );

/** The longest text one tool call accepts, in characters. */
export const MAX_TOOL_TEXT_CHARS = 1_000_000;

/** An opaque server-minted session id. */
export const sessionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .describe('The session id returned by gentle_create_session.');

/** An opaque child-minted dialog id, valid only inside its own session. */
export const dialogIdSchema = z
  .string()
  .min(1)
  .max(256)
  .describe('The dialog id from gentle_get_pending_dialogs or gentle_get_dialog.');

/** An opaque child-minted subagent id, valid only inside its own session. */
export const agentIdSchema = z
  .string()
  .min(1)
  .max(256)
  .describe('The subagent id from gentle_list_agents.');

/** An opaque child-minted background job id, valid only inside its own session. */
export const jobIdSchema = z.string().min(1).max(256).describe('The job id from gentle_list_jobs.');

/** The saved-session scope shared by child-session listing and switching. */
export const childSessionScopeSchema = z
  .enum(['project', 'all'])
  .optional()
  .describe(
    'The saved-session scope (project or all) used when listing or resolving a switch target. Omit to use the child default.',
  );

/** The page size `gentle_list_child_sessions` may ask for. */
export const childSessionLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_CHILD_SESSION_LIMIT)
  .optional()
  .describe(`The maximum number of saved sessions to return, at most ${MAX_CHILD_SESSION_LIMIT}.`);

/** An opaque pagination cursor from a previous `gentle_list_child_sessions` answer. */
export const childSessionCursorSchema = z
  .string()
  .min(1)
  .max(512)
  .optional()
  .describe('The opaque nextCursor returned by a previous gentle_list_child_sessions page.');

/** An opaque child-minted saved session id, valid only inside its own child. */
export const childSessionIdSchema = z
  .string()
  .min(1)
  .max(256)
  .describe('A saved session id from gentle_list_child_sessions.');

/** A sequence cursor: the last event sequence number the caller has seen. */
export const afterSequenceSchema = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe('Return only events after this sequence number. Omit to read the retained history.');

/** A one-shot wait bound. */
export const timeoutMsSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_TOOL_WAIT_MS)
  .optional()
  .describe(
    `How long to wait in milliseconds, at most ${MAX_TOOL_WAIT_MS}. A wait that ends without a match reports outcome "timeout"; call again to keep waiting.`,
  );

/** How many events one read returns. */
export const limitSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_TOOL_EVENTS)
  .optional()
  .describe(`The maximum number of events to return, at most ${MAX_TOOL_EVENTS}.`);

/** The event kinds to filter on. */
export const eventTypesSchema = z
  .array(z.enum(SESSION_EVENT_KINDS))
  .min(1)
  .max(SESSION_EVENT_KINDS.length)
  .optional()
  .describe('Count as a match only these event kinds. Omit to match any event.');

/** The snapshot sections a status call may ask for. */
export const snapshotSectionsSchema = z
  .array(z.enum(DESKTOP_SNAPSHOT_SECTIONS))
  .min(1)
  .max(DESKTOP_SNAPSHOT_SECTIONS.length)
  .optional()
  .describe(
    'Snapshot sections to read from the session, when it advertises get_snapshot. Omit to skip the snapshot entirely.',
  );

/** A prompt or steer message. */
export const messageSchema = z
  .string()
  .min(1)
  .max(MAX_TOOL_TEXT_CHARS)
  .describe('The message text to deliver to the session.');

/** An answer to one pending dialog, in the exact shape the child expects. */
export const dialogAnswerSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('value'),
      value: z.string().max(MAX_TOOL_TEXT_CHARS).describe('The chosen option or typed text.'),
    }),
    z.object({
      kind: z.literal('confirm'),
      confirmed: z.boolean().describe('True to confirm, false to decline.'),
    }),
    z.object({ kind: z.literal('cancel') }),
  ])
  .describe(
    `The answer to deliver. Use kind "value" for select/input/editor, "confirm" for confirmations, and "cancel" to dismiss. For select, value must be an exact advertised option label. ${DIALOG_EXACT_OPTION_POLICY}`,
  );

/** The workspace path one session is bound to. */
export const workspaceSchema = z
  .string()
  .min(1)
  .max(4096)
  .describe(
    'Absolute path of the workspace directory. It must be inside a configured workspace root.',
  );

/**
 * An opaque change-root id from `gentle_get_changes`.
 *
 * Narrow on purpose: a root is an id such as `root-1`, never a path, so a caller
 * cannot smuggle a directory or a traversal into the child's lookup. The leading
 * alphanumeric requirement is also what rules out `.` and `..`.
 */
export const changeRootSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/,
    'a root id starts alphanumerically and contains no path separator',
  )
  .describe('A `root` id from gentle_get_changes. An id, not a path.');

/** True for a control character, covering both the C0 and the C1 ranges. */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** True for a Windows drive-qualified value, absolute or drive-relative. */
function isDriveQualified(value: string): boolean {
  return /^[A-Za-z]:/.test(value);
}

/**
 * A repository-relative path exactly as `gentle_get_changes` reported it.
 *
 * Only the child's own separators are accepted: an absolute POSIX path, a
 * drive-qualified Windows path, a UNC share, a backslash, a control character, or
 * a segment that walks up is refused here, so the boundary enforces what the
 * description promises instead of leaving it entirely to the child's lookup.
 */
export const changePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.startsWith('/'), 'a change path is relative to its root')
  .refine((value) => !isDriveQualified(value), 'a change path carries no drive letter')
  .refine((value) => !value.includes('\\'), 'a change path uses / separators')
  .refine((value) => !hasControlCharacter(value), 'a change path contains no control character')
  .refine(
    (value) =>
      value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
    'a change path contains no empty, current, or parent segment',
  )
  .describe('A `path` from gentle_get_changes, relative to its root and using / separators.');

/** The config stores `gentle_get_config` may read. */
const CONFIG_STORES = [
  'profiles',
  'models',
  'profile_fallbacks',
  'subagents',
  'pins',
  'managed_assets',
  'persona',
  'banner',
  'notifications',
  'mcp',
  'pi_settings',
  'claude_bridge',
] as const;

/** A documented config store for `gentle_get_config`. */
export const configStoreSchema = z
  .enum(CONFIG_STORES)
  .describe('The configuration store to read; only read-only stores are exposed.');

/** The usage-stat window `gentle_get_usage_stats` may ask for. */
export const usageRangeSchema = z
  .enum(['7d', '30d', 'all'])
  .optional()
  .describe('The usage window to read. Omit to use the child default.');

/** The usage-stat scope `gentle_get_usage_stats` may ask for. */
export const usageScopeSchema = z
  .enum(['project', 'all'])
  .optional()
  .describe('The usage scope to read. Omit to use the child default.');

/** An optional subscription provider id for `gentle_get_subscription_usage`. */
export const providerSchema = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('A non-empty provider id to read. Omit to read every provider.');

/**
 * The dialog incarnation the caller read.
 *
 * Required for an answer on purpose: the child can reuse a dialog id, and the
 * incarnation is the only proof that the caller answers the question it actually
 * inspected. Without it, the server would re-read the current dialog and apply an
 * answer formed for a different one.
 */
export const incarnationSchema = z
  .number()
  .int()
  .min(0)
  .describe('The `incarnation` returned with the dialog you read.');
