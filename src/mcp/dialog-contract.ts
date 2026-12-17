/**
 * Shared Issue #10 autonomous dialog contract prose.
 *
 * Tool descriptions and the answer schema all expose the same responsibility
 * split to an MCP client. Keeping the text in one place prevents the wording from
 * drifting between surfaces that describe the same consent boundary.
 */

/** The server-side passive boundary, repeated wherever a dialog tool is listed. */
export const DIALOG_PASSIVE_BOUNDARY =
  'This server is a passive transport adapter: it never answers, classifies, or auto-approves a dialog.';

/** Which decisions the external controller may answer itself and which it escalates. */
export const DIALOG_AUTONOMOUS_POLICY =
  'Routine in-scope technical/implementation/testing/low-risk reversible questions are for the external controller to answer itself without involving a human; user preferences, missing requirements, secrets/credentials, provider consent, maintenance authorization, production deploys, destructive/irreversible actions, and out-of-scope choices must be escalated by the controller through its own channel.';

/** Exact-label and no-fabricated-opaque-token rule for select/answer values. */
export const DIALOG_EXACT_OPTION_POLICY =
  'Never substitute a closed provider consent/authorization option or invent an opaque option token; pass the exact advertised option label instead.';

/** Generic extension prompts must be classified before the controller answers them. */
export const DIALOG_GENERIC_PROMPT_POLICY =
  'Classify generic select/confirm prompts before answering.';
