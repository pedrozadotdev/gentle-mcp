# gentle-mcp Wave 5 autonomous dialog handling contract (Issue #10)

Issue #10 of roadmap #14: document and enforce the responsibility split for dialogs — the external
AI decides ordinary questions, genuine human-only authorization is escalated by that external AI
through its own user channel, and the MCP server stays a passive transport adapter.

## Specs

### Issue goal (verbatim, issue #10)

- **S1** — "Document and enforce the correct responsibility split for dialogs: the external AI decides ordinary questions, while genuine human-only authorization is escalated by that external AI through its own user channel."

### Key product decision (verbatim, issue #10)

- **S2** — "The MCP server must not call a human, present a separate user interface, or contain an LLM. It exposes pending dialogs and a response transport. The external bot that operates the MCP tools reads the dialog, decides whether it can answer, and asks its own human through its own chat/bot channel only when necessary."
- **S3** — "Routine `ask_user_question` and `ask_user_choice` dialogs should not require a human by default. The external agent should autonomously resolve technical, implementation, testing, and low-risk reversible decisions within the task scope."

### Issue scope (verbatim, issue #10)

- **S4** — "Document the autonomous-controller contract and sample control loop: 1. start/observe task; 2. inspect pending dialog; 3. classify whether the decision is within authorized task scope; 4. answer with a reasoned option/input or leave pending and escalate through the controller's own channel; 5. continue waiting/observing."
- **S5** — "Ensure MCP tool descriptions do not imply that every dialog must be passed to a human."
- **S6** — "Preserve question/options and dialog provenance so the external AI has enough context to answer."
- **S7** — "Define a controller-side policy recommendation: - Auto-answer engineering/implementation decisions, tests, and low-risk reversible choices within scope. - Escalate user preferences or missing business requirements, secrets/credentials, provider consent, maintenance authorization, production deploys, destructive/irreversible actions, and decisions outside the granted scope."
- **S8** — "Do not silently choose closed provider consent/authorization options or fabricate exact opaque choice tokens."
- **S9** — "Treat `GENTLE_SHELL_INTERACTIVE_HOST=1` as a host capability marker only, never as authentication or proof of human consent."
- **S10** — "Do not automatically answer generic extension `confirm`/select prompts without classifying their provenance and semantics."
- **S11** — "Preserve exact option labels and the original choice envelope. Do not reinterpret a human authorization as an ordinary technical selection."
- **S12** — "Add security tests for session/dialog ownership and attempts to answer unknown, expired, or already consumed dialogs."

### Issue acceptance criteria (verbatim, issue #10)

- **S13** — "Project docs explicitly state MCP is a passive control/transport adapter; the external controller is responsible for decisions and escalation."
- **S14** — "Routine technical questions can be answered by the external agent without involving a human."
- **S15** — "Sensitive consent/authorization is not fabricated or silently approved by the MCP server."
- **S16** — "No LLM/provider integration or human chat integration is added to this repository."

### Issue dependency (verbatim, issue #10)

- **S17** — "Wave 3 dialog transport; Wave 4 MCP tools."

## Tasks

- T1 `docs/autonomous-dialog-contract.md`, `docs/architecture.md`, `docs/security.md`, `README.md` — S1–S11, S13–S16 — inline — `dddad15`
- T2 `src/mcp/dialog-contract.ts`, `src/mcp/tools/dialogs.ts`, `src/mcp/schemas.ts`, `test/mcp-dialogs.test.ts` — S5–S12, S14–S16 — inline — `87a06e7` + fix `a42201e`
- T3 verification: cheap gates + OCR per slice — S12–S16 — verify — gates green, OCR pass 1 (2 findings, fixed) + pass 2 (2 low findings, accepted)

## Log

- L1 (user, verbatim): "Implement Issue #${1} following the roadmap (Issue #14) in this repository."
- L2 (decision, parent): Issue #10 is mostly contract documentation, MCP tool-description guidance,
  and MCP-boundary security tests. The server keeps no semantic classifier and no LLM/chat
  integration; structural checks (session ownership, incarnation, expiry, one-time consumption,
  exact advertised labels, answer-kind matching) stay in `src/events/` and are pinned through the
  MCP surface. New project doc is `docs/autonomous-dialog-contract.md`.
- L3 (evidence, explorer): existing runtime preserves `options`, `context`, `metadata`, and exact
  response frames; existing MCP tests covered only unknown `get_dialog` and foreign `answer_dialog`.
  Missing MCP-level coverage for foreign `get_dialog`/`cancel_dialog`/`get_pending_dialogs`, unknown
  answer, expired answer, cancel-after-consumed, exact-label rejection, and provenance payloads.
  Tool descriptions lacked the autonomous/escalation policy and exact-label/consent guidance.
- L4 (evidence, checks): `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (656 tests
  over 37 files), `pnpm build`, and `npx fallow audit` pass after T2 tests. The docs-only commit
  `dddad15` skipped OCR per the instruction for docs/feature-document commits.
- L5 (evidence, OCR pass 1 on `87a06e7`): 177s, 2 findings, both verified and fixed in the fix
  commit. Low: the answer description's "an exact opaque token" wording implied an exact token
  might be acceptable; reworded to "Never substitute a closed provider consent/authorization option
  or invent an opaque option token; pass the exact advertised option label instead." Medium: the
  escalation/consent policy prose was duplicated across four tool descriptions and the answer
  schema with drifting wording; extracted shared constants into `src/mcp/dialog-contract.ts` and
  reused them from the tool descriptions and schema, updating the description test to the shared
  wording. Analysis noted the change is advisory guidance only (no wire/validation behavior
  change) and controller compliance remains outside the server boundary. Cheap gates rerun green
  after the fix.
- L6 (evidence, OCR pass 2 on `a42201e` without analysis): 134s, 2 low findings, both accepted
  under the stop rule without code changes. Low (style): `The external controller decides:`
  followed by the policy constant repeats "external controller" awkwardly. Low (maintainability):
  `src/mcp/schemas.ts` states the exact-label rule and then appends the shared constant's
  "pass the exact advertised option label instead", a mild redundancy. No medium/high findings.
  Total OCR time for Issue #10: 311s (5m11s) over 2 passes; docs-only commits `dddad15` and the
  final feature-log update skipped OCR, and no cross-slice concern required a whole-branch pass.
- L7 (evidence, final checks): `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`
  (656 tests over 37 files), `pnpm build`, and `npx fallow audit` pass on the final tree. No
  finding left unaddressed beyond the two accepted low pass-2 comments; no check failed or was
  skipped.
