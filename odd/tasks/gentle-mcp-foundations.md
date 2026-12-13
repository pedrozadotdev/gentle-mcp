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
- L4 (evidence, explorer): `--mode` is not a launcher flag — every unrecognized token is passthrough to Pi (`gentle-pi/lib/gentle-shell-launcher.ts:76-171`, append at `:1243`), so `gentle-shell --mode rpc` is the managed invocation. Version probe shape is `{"schema":"gentle-shell.version/v1","gentleShell":…,"pi":…|null,"home":{mode,dir}}` (`:1460-1467`). `GENTLE_SHELL_INTERACTIVE_HOST` is honored only as exactly `"1"` with `mode === "rpc"` (`gentle-pi/lib/rpc-host.ts:8,15-17`) and is stripped from subagent children (`:32-35`). Desktop RPC replies ride `setWidget`/`widgetKey: gentle-desktop-rpc` and correlate by the inner `requestId` (`gentle-pi/docs/desktop-rpc.md:17-43`). Launcher floor is `MIN_PI_VERSION = "1.2.0"` (`gentle-shell-launcher.ts:647,660`).
- L5 (decision, parent): gentle-shell floor set to `>= 5.2.1` (oldest installed and validated build) with `>= 1.2.0` for Pi, no upper ceiling; capability discovery, not a version number, gates optional Desktop RPC surfaces.
- L6 (decision, parent): closed writer B's gap that `test/**` was outside `tsc` by adding `tsconfig.test.json` and extending `typecheck` — the CI gate now typechecks tests too.
- L7 (verification, parent, all green): `pnpm install --frozen-lockfile` ok · `pnpm format:check` ok · `pnpm lint` "No issues found" · `pnpm typecheck` (src + tests) ok · `pnpm test` 41/41 in 2 files · `pnpm build` emits `dist/index.js` with shebang. Bin smoke: one `initialize` frame in → exactly 1 JSON line on stdout, 3 diagnostics on stderr, exit 0. Production deps are exactly `@modelcontextprotocol/sdk@1.32.2` and `zod@4.6.7`; zero LLM/provider packages (S17). Docs: 0 broken relative links, 0 broken anchors, every `src/…` path cited as existing resolves. Dependency deviation from the brief: `@types/node` added as a dev dep (strict tsc cannot resolve `node:path` without it).
- L8 (commits, work units on `issue-1`): `10f79fb` chore scaffold+tooling+CI (T4-T6 config half) · `5dafc48` config parser (T4) · `7087b9e` version contract (S3) · `e7d85c0` stdio bin (T4) · `6aa333e` architecture (T1) · `d509748` protocols (T2) · `eba823a` security (T3). Total 2804 authored lines; the three docs (1333) are the slice boundary — publish as one PR for issue #1 or split docs vs code, decided at delivery (row 5 untouched: push/PR/merge remain the user's decision).
- L9 (RDD, docs slice): candidate `e7d85c0..8ce71d0`, lenses readability+risk, lineage `review-b1b5169e434f935c`: **approved**, authority burned. One non-blocking finding `R2-invalid-frame-recovery-conflict` (protocols said skip a non-JSON line and keep reading; architecture says desync terminates the session) — fixed in `02bd88d` by keeping the stricter architecture rule in the protocol matrix.
- L10 (RDD, code slice): the whole-branch candidate first terminated with `lens_context_budget_exceeded` (5011 lines, no authority created); re-scoped. Code slice reviewed in a linked worktree pinned at `e7d85c0`, base `10f79fb`, lineage `review-8933e24851af4b6c`, tier high, correction budget 200. Risk + reliability reviewers plus a refuter confirmed `R3-001` (CRITICAL, deterministic): `GENTLE_MCP_LOG_LEVEL=silent` was accepted by the parser and ignored by the bin. Correction: `isLevelEnabled` in `src/config.ts`, gated diagnostics in `src/index.ts`, level-matrix tests — RED 3 stderr lines under `silent`, GREEN 0 stderr lines with 1 stdout protocol line, `info` still logs 3, invalid level still exits 1; 44 tests. Committed in the candidate as `ef93a28` (101 diff lines) and cherry-picked to `issue-1` as `e05dd30`.
- L11 (incident, open): the correction-plan capture was rejected twice as stale — the provider-emitted binding (identical in string and object form) hashes to `sha256:829ef1a5…` while the facade reports current `sha256:0665557f…` after a fresh STATUS, with no candidate change in between. Not retried further. Consequences: lineage `review-8933e24851af4b6c` remains in `correction_required` with no approved receipt; the corrected tree exists on `issue-1` (`e05dd30`) and is verified locally. Needs maintainer action or a provider fix; nothing was abandoned, reset, or replayed.
- L12 (commit slice): 2894 authored lines across 10 commits. Delivery shape still the user's call: one PR for issue #1, or docs vs code split.
