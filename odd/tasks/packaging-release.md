# Feature: package, configure, document, and release gentle-mcp (Issue #13, Roadmap Wave 6)

Packaging, safe configuration, operator documentation, MCP client examples, protocol verification
script, versioning, changelog, and release workflow for the first distributable `gentle-mcp`
release. Requirements are quoted verbatim from Issue #13 and the roadmap (Issue #14).

## Specs

### S1 — Goal (Issue #13, verbatim)

Make the MCP server straightforward to install, configure, operate, and upgrade.

### S2 — Scope (Issue #13, verbatim)

- Provide a CLI entry point with `--version`, `--help`, config file/environment support, and clear startup errors.
- Ship an example configuration with executable path, workspace allowlist, session/resource limits, timeouts, log level, and environment policy.
- Document installation/build/run with MCP clients and example server configuration snippets.
- Document required Gentle Shell installation/version and `GENTLE_SHELL_INTERACTIVE_HOST=1` behavior.
- Document the complete external-bot control loop, autonomous dialog answering, escalation responsibility, and safety boundaries.
- Document all MCP tools and result/error schemas.
- Add release packaging appropriate to the selected runtime (binaries or package distribution), versioning, changelog, and release workflow.
- Add operational troubleshooting for process startup, RPC protocol mismatch, unsupported Desktop RPC capabilities, pending dialogs, child exits, and workspace permissions.
- Provide a minimal sample client/test script for protocol verification.

### S3 — Acceptance criteria (Issue #13, verbatim)

- A user can install the server, configure a workspace, connect an MCP client, start a task, observe progress, answer a routine dialog, and shut down cleanly by following the docs.
- Release artifacts are reproducible and versioned.
- Configuration defaults are safe and documented.
- Documentation accurately describes limitations and capability/version behavior.

### S4 — Dependencies (Issue #13, verbatim)

Waves 4–6 implementation and hardening.

### S5 — Roadmap decisions that bind this work (Issue #14, verbatim)

- Run a long-lived `gentle-shell --mode rpc` child process for each managed session/workspace. Do not launch a new process for each MCP call.
- Set `GENTLE_SHELL_INTERACTIVE_HOST=1` in the managed child environment so Gentle Shell exposes RPC-host UI dialogs and its Desktop RPC surface.
- Use Pi RPC JSONL over child stdin/stdout as the process transport. Keep child stdout isolated from MCP server stdout; route diagnostics to stderr.
- Use Gentle Shell Desktop RPC for structured status and supported supervision methods. Discover capabilities at runtime and never assume a method exists on every Gentle Shell version.
- Handle `ask_user_question` / `ask_user_choice` using the Pi RPC `extension_ui_request` / `extension_ui_response` channel. The external AI should answer routine engineering and low-risk reversible questions autonomously.
- Do not add human chat integrations or an LLM to this repository. If a question requires a user preference, secret, provider consent, maintenance authorization, production deployment approval, or destructive/irreversible action, the external controller asks the human via its own channel and later supplies the authorized answer.
- `GENTLE_SHELL_INTERACTIVE_HOST=1` is a capability flag, not authentication, authorization, or evidence of human consent.
- Initial server transport is MCP stdio. Remote deployment/authentication is outside the initial release; never expose an unauthenticated remote control endpoint.

### S6 — Global acceptance criteria and definition of done (Issue #14, verbatim excerpts)

- A standards-compliant MCP client can manage multiple isolated Gentle Shell sessions.
- The server can start, observe, answer, steer, and abort work through Gentle Shell's RPC protocols.
- Dialogs are answered without a terminal/TUI; routine technical questions can be answered by the external AI without human intervention.
- The external controller retains responsibility for asking the human when the choice genuinely belongs to them. The MCP server never fabricates consent or approval.
- Capability discovery gates optional Desktop RPC features.
- Prompt acceptance is never misrepresented as task completion.
- Child stdout and MCP stdio remain protocol-clean.
- Failures, timeouts, event loss, and unsupported protocol features are explicit and recoverable where possible.
- There is no second orchestrator, LLM integration, or human chat integration in `gentle-mcp`.
- Milestone D — Safe, tested, distributable release: Workspace boundaries and resource limits are enforced, consent responsibilities are documented, deterministic end-to-end tests pass, and users can install/configure the server from the documentation.

### S7 — Configuration and environment-policy contract

The config file is strict JSON and is selected by `--config <path>` / `--config=<path>` or
`GENTLE_MCP_CONFIG`, with the CLI option taking precedence over the environment variable. Relative
config paths resolve from the current working directory. Unknown fields, wrong types, out-of-range
limits, relative workspace roots, and malformed JSON are startup errors naming the source and
field; there are no silent fallbacks. Environment variables override individual config-file values.
The config file can set executable path, workspace allowlist, log level, every resource limit and
timeout, and an explicit environment-policy declaration. The policy declaration only accepts the
shipped allow-list policy; it cannot enable arbitrary host-environment passthrough, and managed
children still receive only allow-listed variables with `GENTLE_SHELL_INTERACTIVE_HOST=1` forced
for RPC children.

### S8 — Versioning and release contract

`package.json` is the single version source: `--version` reads it at runtime. The package is
distributable as an npm-compatible tarball built from the tested `dist/` output with a
conventional `bin`, and a tag-triggered release workflow verifies the tag matches the package
version, runs the cheap gates, packs the tarball, emits a SHA-256 checksum, and publishes the
versioned artifacts with the changelog. `CHANGELOG.md` records each release.

## Locked decisions

- **D1 — Strict config file, env overrides, no silent fallbacks.** Extend the existing pure config
  plane with JSON file parsing; keep `parseConfig(env)` behavior unchanged for existing callers.
  CLI config selection and file I/O stay thin in `src/index.ts`; validation remains pure/tested.
- **D2 — Fixed child environment policy.** The example config declares the shipped allow-list
  policy explicitly, but the server does not add arbitrary environment passthrough. Provider
  credentials remain controlled by the server's own environment as documented in `docs/security.md`.
- **D3 — Runtime version from `package.json`.** `src/version.ts` reads and validates the package
  version; tests pin it to `package.json` and semver shape.
- **D4 — Package distribution, not standalone binaries.** The selected runtime is Node >= 22, so
  release packaging is an npm-compatible tarball plus checksum and changelog in GitHub Releases.
- **D5 — Documentation split by reader task.** `docs/operations.md` owns install, configuration,
  MCP client snippets, required Gentle Shell/version and interactive-host behavior, troubleshooting,
  and release/upgrade; `docs/controller-guide.md` owns the complete external-controller loop,
  autonomous answering, escalation, and safety boundaries; `docs/mcp-tools.md` owns every tool input,
  result, and error schema. README links them and summarizes the quick start.
- **D6 — Sample client is repository-runnable.** `examples/sample-client.mjs` uses the real MCP SDK
  client over stdio against the built server and the deterministic fake host to verify the protocol,
  plus documented environment overrides for a real Gentle Shell binary.

## Tasks

| ID | Specs | Route | Commit | Status |
| --- | --- | --- | --- | --- |
| T1 | S1, S2, S3, S7 | inline | pending | pending |
| T2 | S1, S2, S3, S8 | inline | pending | pending |
| T3 | S2, S3, S5, S6 | inline | pending | pending |
| T4 | S2, S3, S5, S6 | inline | pending | pending |
| T5 | S2, S3, S5 | inline | pending | pending |
| T6 | S3, S8 | inline | pending | pending |

- **T1** — Config-file parsing, CLI `--config` selection, example configuration, startup-error
  tests, and configuration docs updates (D1, D2).
- **T2** — Runtime version from `package.json`, package metadata/scripts, `CHANGELOG.md`, and
  reproducible tag-triggered release workflow with version/checksum verification (D3, D4).
- **T3** — `docs/operations.md` and README quick start: install/build/run, MCP client snippets,
  Gentle Shell prerequisites/version/`GENTLE_SHELL_INTERACTIVE_HOST=1`, config reference with safe
  defaults, troubleshooting matrix, limitations.
- **T4** — `docs/controller-guide.md` and `docs/mcp-tools.md`: complete controller loop, autonomous
  dialog policy, escalation, safety boundaries, and every MCP tool input/result/error schema.
- **T5** — `examples/sample-client.mjs` protocol verification script and documentation links.
- **T6** — Cheap gates, per-slice OCR review evidence, and accepted findings recorded in this log.

## Log

### L1 — User request (verbatim)

Implement Issue #${1} following the roadmap (Issue #14) in this repository.

## Scope and workflow

1. Follow Organic Driven Development. Explore what already exists before writing. For a large
   change, create the feature document under `odd/tasks/` with verbatim specs, task rows, and a
   log. Treat the issue text and its acceptance criteria as the requirements and keep them verbatim.
2. Work in reviewable slices. Each slice ends with a conventional commit on the feature branch,
   with tests and docs alongside the behavior. Never leave a slice uncommitted for review.
3. Before any OCR pass, make the cheap gates green: `pnpm format:check`, `pnpm lint`,
   `pnpm typecheck`, `pnpm test`, `pnpm build`, and `npx fallow audit` when the repo is TypeScript.
   These strip mechanical findings (dead exports, unused class members, import errors) so the paid
   review only sees what needs judgment.

## Review with the open-code-review skill, per commit and bounded

- Review each commit slice on its own with `ocr review --commit <sha>`, never the whole workspace
  and never the whole diff from main. A workspace review re-reviews every uncommitted line on
  every pass; that is what made a previous run cost 2h40m for one issue.
- First pass of a slice, with analysis:
  `ocr review --commit <sha> --audience agent --analysis --format json --output /tmp/ocr-${1}-<sha>-1.json --background "<what this slice does and the contract it must keep>"`.
- Treat every finding as a claim: verify it against the code first, fix what is real, and record why
  for anything you reject. Fix all verified findings of any severity in one batch, then commit the
  fixes as their own commit (same slice scope).
- Confirmation pass, WITHOUT `--analysis`, on that fix commit only:
  `ocr review --commit <fix-sha> --audience agent --format json --output /tmp/ocr-${1}-<fix-sha>-2.json`.
- Hard limits: at most 2 OCR passes per commit slice, at most 6 passes total for the issue. Never
  start a third pass on a slice. Never re-run a pass that returned no findings or only low-severity
  findings.
- Stop rule: after a slice's second pass, fix only medium and high findings; record any remaining
  low findings in the feature document's log as accepted and stop. Report them instead of looping.
- Skip OCR for commits that only touch docs, the ODD feature document, or a single test assertion;
  say so in the report.
- If a concern genuinely spans slices, run one whole-branch pass at the very end with
  `ocr review --from main --to HEAD --audience agent --format json`, at most once.
- Record the review evidence in the feature document's log: each pass, its findings, and what
  changed.

## Report at the end, in this order

1. What shipped per slice, with commit hashes and the test evidence for each.
2. Every OCR finding: severity, verified or rejected with the reason, and what changed.
3. The OCR passes you ran, their durations, and the total time.
4. Any finding left open, and any check that could not run.

Do not push or open a pull request unless I ask.
