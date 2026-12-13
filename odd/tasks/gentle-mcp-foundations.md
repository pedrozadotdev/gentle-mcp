# gentle-mcp Wave 0 foundations

Issue #1 of roadmap #14: lock runtime/SDK, package skeleton, CI, supported Gentle Shell contract, protocol documentation, threat boundaries, and explicit non-goals. Docs and skeleton only — no runtime implementation (that is Wave 1+#2).

## Specs

- **S1** — "Choose and document the implementation language/runtime and MCP SDK, favoring a maintainable, typed implementation with robust subprocess and streaming support."
- **S2** — "Establish module/package layout, formatting, linting, tests, build, release, and CI conventions."
- **S3** — "Document supported Gentle Shell versions and runtime prerequisites; detect incompatible/missing CLI versions clearly."
- **S4** — "Write an architecture document covering process ownership, session identity, JSONL transport, event routing, MCP tool contracts, timeouts, cancellation, shutdown, and failure recovery."
- **S5** — "Start one long-lived `gentle-shell --mode rpc` child process per managed Gentle Shell session/workspace; do not spawn a fresh process for every MCP call."
- **S6** — "Set `GENTLE_SHELL_INTERACTIVE_HOST=1` for the managed RPC host because this enables Gentle Shell's RPC UI dialogs and Desktop RPC surface."
- **S7** — "Use Pi RPC JSONL over child stdin/stdout as the primary transport."
- **S8** — "Use Gentle Shell Desktop RPC for structured status/control discovery where available, while continuing to use native Pi RPC for prompt/steer/abort and UI responses."
- **S9** — "Discover Desktop RPC capabilities at runtime; do not assume every Gentle Shell version exposes every method."
- **S10** — "Keep stderr separate from protocol stdout."
- **S11** — "Use outer Pi RPC IDs only for outer request/response correlation. Desktop RPC uses its own inner `requestId` and replies asynchronously through `extension_ui_request` with `method: \"setWidget\"` and `widgetKey: \"gentle-desktop-rpc\"`."
- **S12** — "Define explicit non-goals: no LLM/provider integration, no task planning, no independent job scheduler, no replacement for Gentle Shell orchestration, no desktop UI."
- **S13** — "Define configuration and security boundaries, including local stdio MCP as the initial transport and an explicit warning that enabling interactive RPC is not authentication."
- **S14** — Deliverables: "`docs/architecture.md`", "`docs/protocols.md`", "`docs/security.md`", "Initial package/module skeleton and developer instructions.", "CI workflow for formatting, static checks, unit tests, and build."
- **S15** — "The protocol docs distinguish Pi RPC and Gentle Shell Desktop RPC correlation/response channels."
- **S16** — "CI runs on the default branch and validates the project skeleton."
- **S17** — "No application-level orchestration or LLM dependencies are introduced."

### Locked decisions (parent-owned, not open)

- TypeScript, strict, ESM, Node.js >= 22; package manager pnpm; official `@modelcontextprotocol/sdk` with stdio transport; zod for schemas; vitest; ESLint flat config + Prettier; `tsc` build to `dist/`.
- Package name `gentle-mcp`, bin `gentle-mcp`. Layout: `src/` (transport, rpc, sessions, tools, config) mirroring the roadmap waves; `test/`; `docs/`.
- Wave 0 ships skeleton modules and unit tests for pure modules only; no subprocess spawning yet.

## Tasks

- T1 docs/architecture.md — S1, S3, S4, S5, S6, S12, S14 — writer — commit wave0-architecture
- T2 docs/protocols.md — S7, S8, S9, S10, S11, S15 — writer — commit wave0-protocols
- T3 docs/security.md — S12, S13 — writer — commit wave0-security
- T4 project skeleton + tooling — S2, S14 — writer — commit wave0-skeleton
- T5 CI workflow — S14, S16 — writer — commit wave0-ci
- T6 README + developer instructions — S2, S14 — writer — commit wave0-docs-index
- T7 verification (install, lint, format, typecheck, test, build, dependency audit) — S17, all — parent — evidence in Log

## Log

- L1 (user, verbatim): "Following the Roadmap(Issue #14), let's implement Issue #1"
- L2 (evidence): repo at branch `issue-1` contains only `README.md` (13B), `aru.json`, `.atl/`; no source, no CI. Issues #1 and #14 read from `gh`.
- L3 (evidence): local toolchain — node v24.21.0, pnpm 12.8.1, go 1.27.1, gentle-shell at `/root/.local/bin/gentle-shell`, installed versions 5.2.1-1.10.0 and 5.3.0-1.10.0.
