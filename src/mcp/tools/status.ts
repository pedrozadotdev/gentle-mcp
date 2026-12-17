/**
 * The status tool (issue #8, S1, S5, S15).
 *
 * `gentle_get_status` answers one question — "what does this session look like
 * right now?" — from three sources that fail independently:
 *
 * - the session manager's derived snapshot, which is always available;
 * - the event stream's counters, task observation, and pending dialogs, which are
 *   always available;
 * - the Desktop RPC surface, which is capability-gated and may be absent on a
 *   given Gentle Shell version.
 *
 * A missing Desktop RPC surface never fails the call: the desktop block says
 * exactly what was not available, and the session facts still come back. That is
 * what keeps the surface usable against a version that advertises less, and on a
 * session that already closed.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { DesktopCapabilities } from '../../desktop/capabilities.js';
import type { DesktopRpcClient } from '../../desktop/client.js';
import { emptyCapabilitySnapshot } from '../../desktop/errors.js';
import type { DesktopSnapshot } from '../../desktop/snapshot.js';
import type { ToolContext } from '../context.js';
import { describeFailure, guarded } from '../context.js';
import { toToolErrorBody } from '../errors.js';
import type { ToolErrorBody } from '../errors.js';
import type { SessionRuntime } from '../runtime.js';
import { toolResult } from '../results.js';
import { sessionIdSchema, snapshotSectionsSchema } from '../schemas.js';

/**
 * How long a status read waits for a capability probe before reporting the
 * Desktop surface as unavailable.
 *
 * The facts a status read always has — the session snapshot and the event
 * counters — must not wait on a child that does not answer Desktop RPC. The client
 * default is far too long for that, so a probe here is bounded explicitly.
 */
const PROBE_TIMEOUT_MS = 2_000;

/**
 * How long a status read waits for a requested snapshot before reporting it as
 * unavailable.
 *
 * Longer than a probe because a snapshot reads many sections, and still bounded so
 * a session that advertises `get_snapshot` and then stalls cannot hold the whole
 * status response — whose session and event facts are always available.
 */
const SNAPSHOT_TIMEOUT_MS = 5_000;

/** What the desktop half of the status looked like. */
interface DesktopStatus {
  /** The client's capability-probe state, or `closed` when the session has none. */
  readonly state: string;
  /** The advertised contract, or `null` when the session never answered. */
  readonly capabilities: DesktopCapabilities | null;
  /** Present only when `sections` was asked for and the read succeeded. */
  readonly snapshot?: DesktopSnapshot;
  /** Why the snapshot was not read, when it was asked for and failed. */
  readonly snapshotError?: ToolErrorBody;
  /** Why the Desktop RPC surface is unavailable, when it is. */
  readonly capabilitiesError?: ToolErrorBody;
}

/**
 * Maps a Desktop RPC failure without losing an unrecognized one.
 *
 * `internal_error` tells the reader to check stderr for the cause, so the cause is
 * written there: swallowing it would leave an untraceable diagnostic.
 */
function describeDesktopFailure(context: ToolContext, error: unknown): ToolErrorBody {
  return toToolErrorBody(
    error,
    (unexpected) => {
      context.log(
        'error',
        `a Desktop RPC read failed unexpectedly: ${describeFailure(unexpected)}`,
      );
    },
    context.redactor,
  );
}

/**
 * Resolves the advertised capabilities, probing at most once and briefly.
 *
 * Probing is skipped once another caller owns a probe or the probe already failed:
 * `probeCapabilities` returns an in-flight probe and ignores the timeout passed
 * here, so starting a second one could block this read for that other caller's
 * bound.
 */
async function resolveCapabilities(
  context: ToolContext,
  runtime: SessionRuntime,
  desktop: DesktopRpcClient,
): Promise<{ capabilities: DesktopCapabilities | null; error?: ToolErrorBody }> {
  const known = desktop.capabilities;
  if (known !== null) {
    return { capabilities: known };
  }
  if (desktop.capabilityState === 'discovering') {
    // Another caller owns the probe and `probeCapabilities` would hand back its
    // promise, ignoring this call's bound. The state already says a probe is
    // running, so the read reports that instead of calling it a failure.
    return { capabilities: null };
  }
  if (desktop.capabilityState === 'failed') {
    // `failed` can only come from a failed probe, and the client keeps no copy of
    // it, so the reason is derived from the state instead of being lost.
    return {
      capabilities: null,
      error: {
        code: 'capability_probe_failed',
        message:
          'the capability probe of this session already failed, so its Desktop RPC surface is unavailable; reopen the session to probe again',
        capabilities: emptyCapabilitySnapshot('failed'),
      },
    };
  }
  try {
    const capabilities = await desktop.probeCapabilities({
      timeoutMs: Math.min(PROBE_TIMEOUT_MS, runtime.desktopRequestTimeoutMs),
    });
    return { capabilities };
  } catch (error) {
    return { capabilities: null, error: describeDesktopFailure(context, error) };
  }
}

/** Reads the requested snapshot sections, reporting a refusal instead of failing. */
async function readSnapshot(
  context: ToolContext,
  runtime: SessionRuntime,
  desktop: DesktopRpcClient,
  sections: readonly string[] | undefined,
): Promise<{ snapshot?: DesktopSnapshot; error?: ToolErrorBody }> {
  if (sections === undefined) {
    return {};
  }
  try {
    return {
      snapshot: await desktop.getSnapshot({
        sections,
        timeoutMs: Math.min(SNAPSHOT_TIMEOUT_MS, runtime.desktopRequestTimeoutMs),
      }),
    };
  } catch (error) {
    return { error: describeDesktopFailure(context, error) };
  }
}

/**
 * Reads the Desktop half of a status.
 *
 * Every step is optional by design: a closed session has no client, a session
 * without the surface never answers the probe, and a version without
 * `get_snapshot` refuses the snapshot. None of that fails the call.
 */
async function describeDesktop(
  context: ToolContext,
  runtime: SessionRuntime,
  sections: readonly string[] | undefined,
): Promise<DesktopStatus> {
  // Acquiring the client is itself part of the surface that can be absent: a
  // closed session keeps its runtime for history but has no client.
  let desktop: DesktopRpcClient;
  try {
    desktop = runtime.desktop(context.log);
  } catch (error) {
    return {
      state: 'closed',
      capabilities: null,
      capabilitiesError: describeDesktopFailure(context, error),
    };
  }

  const { capabilities, error: capabilitiesError } = await resolveCapabilities(
    context,
    runtime,
    desktop,
  );
  const { snapshot, error: snapshotError } = await readSnapshot(
    context,
    runtime,
    desktop,
    sections,
  );

  return {
    state: String(desktop.capabilityState),
    capabilities,
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(snapshotError === undefined ? {} : { snapshotError }),
    ...(capabilitiesError === undefined ? {} : { capabilitiesError }),
  };
}

/** Registers `gentle_get_status`. */
export function registerStatusTool(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_get_status',
    {
      title: 'Read the status of one session',
      description:
        'Read the derived state of one session: lifecycle snapshot, event counters, the last supported task observation, pending dialogs, and — when the session advertises Desktop RPC — its capability list. Pass `sections` to also read a Desktop snapshot of those sections. A missing or unsupported Desktop RPC surface is reported inside `desktop`, never by failing the call. This server only transports observations; the external AI decides what they mean.',
      inputSchema: { sessionId: sessionIdSchema, sections: snapshotSectionsSchema },
    },
    async ({ sessionId, sections }) =>
      guarded(context, async () => {
        const runtime = context.runtimes.runtime(sessionId);
        const desktop = await describeDesktop(context, runtime, sections);
        // Reconciled after the await, immediately before the derived list is built:
        // the probe or snapshot read can take seconds, and a dialog can expire
        // (settled only in the table) while it runs.
        runtime.reconcileDialogs();
        return toolResult({
          session: { ...runtime.session.snapshot() },
          events: { ...runtime.stream.status() },
          desktop,
        });
      }),
  );
}
