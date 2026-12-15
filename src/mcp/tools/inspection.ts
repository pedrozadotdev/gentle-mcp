/**
 * Read-only inspection tools (issue #9, T3, S2, S6, S8, S12, S18).
 *
 * Each tool forwards exactly one documented, read-only Desktop RPC method and
 * returns the child's answer under `data` through the shared capability gate and
 * output bound. No configuration, permission, review, profile, credential, or
 * usage-refresh mutation is exposed: write methods such as `set_config`,
 * `set_permission_mode`, `set_review_mode`, `apply_profile`,
 * `clear_profile_binding`, `refresh_subscription_usage`, and
 * `reload_credentials` stay out of this surface.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ToolContext } from '../context.js';
import {
  configStoreSchema,
  providerSchema,
  sessionIdSchema,
  usageRangeSchema,
  usageScopeSchema,
} from '../schemas.js';
import { forwardDesktop } from './forward.js';

/**
 * Registers the read-only inspection tools: config, permission mode, review
 * mode, usage stats, subscription usage, and profile binding.
 */
export function registerInspectionTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'gentle_get_config',
    {
      title: 'Read one configuration store',
      description:
        "Read one named configuration store from the child. `store` must be one of: profiles, models, profile_fallbacks, subagents, pins, managed_assets, persona, banner, notifications, mcp, pi_settings, claude_bridge. Returns the child's bounded answer under `data`; the child projects safe fields (for example mcp omits env, headers, URLs, and auth values), but configuration text is still the user's own data, so treat it as sensitive and do not forward it blindly. An unknown store is refused before anything is sent. Desktop RPC method `get_config`.",
      inputSchema: { sessionId: sessionIdSchema, store: configStoreSchema },
    },
    async ({ sessionId, store }) =>
      forwardDesktop(context, sessionId, 'get_config', { store }, `Read the ${store} config.`),
  );

  server.registerTool(
    'gentle_get_permission_mode',
    {
      title: 'Read the permission mode',
      description:
        "Read the child session's current permission mode without changing it. Desktop RPC method `get_permission_mode`.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      forwardDesktop(
        context,
        sessionId,
        'get_permission_mode',
        {},
        'Read the session permission mode.',
      ),
  );

  server.registerTool(
    'gentle_get_review_mode',
    {
      title: 'Read the review mode',
      description:
        "Read the child session's current review mode without changing it. Desktop RPC method `get_review_mode`.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      forwardDesktop(context, sessionId, 'get_review_mode', {}, 'Read the session review mode.'),
  );

  server.registerTool(
    'gentle_get_usage_stats',
    {
      title: 'Read usage statistics',
      description:
        'Read usage statistics from the child, optionally narrowed by range (7d, 30d, all) and scope (project, all). Omitted selectors are left out of the request so the child applies its own defaults. Desktop RPC method `get_usage_stats`.',
      inputSchema: {
        sessionId: sessionIdSchema,
        range: usageRangeSchema,
        scope: usageScopeSchema,
      },
    },
    async ({ sessionId, range, scope }) => {
      const params: Record<string, unknown> = {};
      if (range !== undefined) {
        params['range'] = range;
      }
      if (scope !== undefined) {
        params['scope'] = scope;
      }
      return forwardDesktop(
        context,
        sessionId,
        'get_usage_stats',
        params,
        'Read session usage statistics.',
      );
    },
  );

  server.registerTool(
    'gentle_get_subscription_usage',
    {
      title: 'Read subscription usage',
      description:
        'Read subscription usage from the child, optionally for one provider id. Omit provider to read every provider. Desktop RPC method `get_subscription_usage`.',
      inputSchema: { sessionId: sessionIdSchema, provider: providerSchema },
    },
    async ({ sessionId, provider }) =>
      forwardDesktop(
        context,
        sessionId,
        'get_subscription_usage',
        provider === undefined ? {} : { provider },
        'Read subscription usage.',
      ),
  );

  server.registerTool(
    'gentle_get_profile_binding',
    {
      title: 'Read the profile binding',
      description:
        "Read the child session's current profile binding without changing or clearing it. Desktop RPC method `get_profile_binding`.",
      inputSchema: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) =>
      forwardDesktop(
        context,
        sessionId,
        'get_profile_binding',
        {},
        'Read the session profile binding.',
      ),
  );
}
