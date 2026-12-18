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
| T1 | S1, S2, S3, S7 | inline | 076a1d2, f2a6047, 6ca19f4 | done |
| T2 | S1, S2, S3, S8 | inline | 64385f7, f23c60d, d7dcd29 | done |
| T3 | S2, S3, S5, S6 | inline | e5ea150 | done |
| T4 | S2, S3, S5, S6 | inline | 585c1bc | done |
| T5 | S2, S3, S5 | inline | d8dd4a8, 081ea5f | done |
| T6 | S3, S8 | inline | ODD log commit | done |
| T7 | S2, S3, S8 | inline | 49a5ffc | done |
| T8 | S2, S3, S5 | inline | 0da2afa | done |
| T9 | S2, S3 | inline | d88f1bb | done |
| T10 | S2, S3, S5, S6 | inline | 0da2afa | done |
| T11 | S3, S8 | inline | fbca77f + ODD log commit | done |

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

### L2 — Slice plan and implementation evidence

- **T1 (076a1d2):** strict JSON config parsing, `--config`/`--config=<path>` and
  `GENTLE_MCP_CONFIG`, env-over-file precedence, example configuration with fixed allow-list
  policy declaration, bounded/regular-file config read, clear startup errors, docs. Tests:
  `test/config-file.test.ts`, updated `test/config.test.ts` and `test/mcp-cli.test.ts`; full suite
  below (792 passed).
- **T1 first-pass fix (f2a6047):** shared workspace-root validation/dedupe, typed limit object,
  runtime environment-policy assertion, missing-vs-mismatched policy errors, blank env fallback to
  file roots, CLI rejection of flag-like `--config` values, bounded regular-file check, sanitized
  config path diagnostics.
- **T1 second-pass fix (6ca19f4):** callback index propagation for workspace-root errors, single
  shared expected-policy constant, descriptor-based bounded read (fstat + read at 1 MiB + 1).
- **T2 (64385f7):** runtime version from `package.json`, version `0.1.0`, package metadata/files,
  `CHANGELOG.md`, deterministic release tar/gzip script + SHA-256, tag-triggered release workflow.
- **T2 first-pass fix (f23c60d):** version read moved under `main()` guarded startup path, strict
  SemVer prerelease/newline handling and actionable missing-version errors, reproducible
  permission normalization, `files`-driven staging, stale-build guard, workflow concurrency,
  timeout, idempotent publish, version-section notes, pinned pnpm action SHA, architecture drift.
- **T2 second-pass fix (d7dcd29):** always include `package.json` in staged tarball; replace
  `find | grep -q` stale check with `find -print -quit` avoiding pipefail/SIGPIPE.
- **T3 (e5ea150):** `docs/operations.md` plus README quick start, configuration/release/script
  table, architecture/security status links. Docs-only slice; OCR skipped by rule.
- **T4 (585c1bc):** `docs/controller-guide.md` and `docs/mcp-tools.md` (30 tools exactly once,
  shared envelopes/errors/result shapes, controller loop and escalation policy). Docs-only
  slice; OCR skipped by rule.
- **T5 (d8dd4a8):** `examples/sample-client.mjs` deterministic fake-host protocol verification and
  `--live` mode, operations usage.
- **T5 first-pass fix (081ea5f):** explicit after-sequence cursor for first wait, shared scratch
  lifecycle helper, derived tool count, `--live` fallback documentation/error for repo-only POSIX
  fixture, Windows guard, `logLevel: error`, sample verification flow split for fallow gate.

### L3 — T1 OCR pass 1 (076a1d2, analysis, 12m15s)

9 findings; all verified.
- [low/maintainability] duplicate workspace-root validation/dedupe: verified, fixed in f2a6047
  with shared `collectWorkspaceRoots` and platform-aware dedupe key.
- [low/maintainability] untyped limits record/cast: verified, fixed in f2a6047 with typed explicit
  fields via `limitValue`.
- [low/maintainability] dead `environmentPolicy`: verified, fixed in f2a6047 with runtime
  assertion in `parseConfig`.
- [low/bug] `--config --help` consumed as path (reported twice): verified, fixed in f2a6047 by
  rejecting flag tokens as config values.
- [low/performance] unbounded `readFileSync` of arbitrary path: verified, fixed in f2a6047 with
  size cap and regular-file check (then hardened in 6ca19f4).
- [low/security] raw config path in fs/parse errors: verified, fixed in f2a6047 by rendering the
  path and error message through `describeArgument`.
- [low/maintainability] missing vs mismatched policy fields conflated: verified, fixed in f2a6047
  with separate diagnostic branches.
- [medium/bug] blank `GENTLE_MCP_WORKSPACE_ROOTS` silently dropped file roots: verified, fixed in
  f2a6047 by falling back to file roots; test added.

### L4 — T2 OCR pass 1 (64385f7, analysis, 7m33s)

14 findings; 13 fixed, 1 rejected.
- [low/bug] SemVer prerelease leading-zero acceptance: verified, fixed in f23c60d with strict
  identifier pattern + tests (`1.2.3-01`, `1.2.3-alpha.01`).
- [low/bug] trailing newline accepted by `$`: verified, fixed in f23c60d with explicit end anchor
  + test (`1.2.3\n`).
- [low/maintainability] missing version rendered `undefined`: verified, fixed in f23c60d with
  explicit missing/non-string messages + tests.
- [low/security] mutable `pnpm/action-setup@v4` in write-token job: verified, fixed in f23c60d by
  pinning commit `fc06bc1257f339d1d5d8b3a19a8cae5388b55320` (`v4.4.0`).
- [low/maintainability] no license/LICENSE for public package: **rejected** — repository has no
  chosen license and adding one is an unauthorized legal product decision; metadata remains
  unlicensed rather than inventing terms.
- [low/maintainability] staged file list duplicated `package.json` `files` and script not shipped:
  verified; file list derived from manifest in f23c60d; `release:pack` remains documented as a
  source checkout workflow (not runtime package API).
- [low/bug] release script packs stale/missing `dist`: verified, fixed in f23c60d with missing and
  newer-src guards.
- [medium/bug] `readPackageVersion()` at module load bypassed `main().catch` structured fatal path:
  verified, fixed in f23c60d moving version resolution inside `main()` and passing to CLI/server.
- [medium/maintainability] no workflow concurrency group: verified, added per-ref
  `cancel-in-progress: false` in f23c60d.
- [medium/maintainability] no job timeout: verified, added `timeout-minutes: 30` in f23c60d.
- [medium/bug] non-idempotent release publish/full changelog notes: verified, fixed in f23c60d
  with existing-release upload `--clobber`, release edit/create branch, and version-section notes
  extraction.
- [medium/bug] umask/permission-dependent tarball: verified, fixed in f23c60d by normalizing staged
  directory 0755/files 0644 and bin 0755 before tar.
- [medium/test] tag mismatch guard untested: verified, added spawn test in `test/version.test.ts`
  asserting non-zero and mismatch diagnostic (`GITHUB_REF_NAME=v9.9.9`).
- [high/bug] `pnpm/action-setup` rejects dual `version: 12` + `packageManager`: verified, fixed by
  removing `packageManager` so workflow/CI `version: 12` is the single pnpm setup mechanism
  (no dual declaration).

### L5 — T1 OCR pass 2 (f2a6047, no analysis, 9m35s)

8 findings; 3 medium fixed in 6ca19f4, 5 low accepted per stop rule.
- [low/documentation] `assertEnvironmentPolicy` inserted before `parseConfig` JSDoc: accepted
  (low; documentation placement only).
- [low/bug] padded flag-like `--config ' --help'` accepted: accepted (low; path is trimmed on
  read and startup fails cleanly).
- [low/test] file size/non-regular validation lives in entrypoint: accepted (low; startup behavior
  manually verified, pure parsing already tested).
- [low/maintainability] `process.platform` read in config module: accepted (low; Windows-only
  case-fold branch, POSIX behavior unchanged).
- [low/bug] unknown flag-like value `--config --nope` read as path: accepted (low; startup reports
  could-not-read-config instead of invalid argument).
- [medium/bug] invalid whitespace-padded workspace root reported `workspaceRoots[-1]` due
  `entries.indexOf`: verified, fixed in 6ca19f4 by passing loop index + test.
- [medium/maintainability] duplicated environment-policy literal: verified, fixed in 6ca19f4 with
  shared `EXPECTED_ENVIRONMENT_POLICY`.
- [medium/security] stat-by-path then reopen bypassed 1 MiB cap (growth/procfs): verified, fixed in
  6ca19f4 with single descriptor `openSync`/`fstatSync`/bounded `readSync`.
- Fix commit `6ca19f4` was not sent to a third OCR pass (hard limit 2 passes per slice).

### L6 — T2 OCR pass 2 (f23c60d, no analysis, 5m32s)

6 findings; 1 critical + 1 medium fixed in d7dcd29, 4 low accepted per stop rule.
- [low/maintainability] regex cleanup/readability: accepted (low; behavior covered by tests).
- [low/maintainability] pnpm workflow input floats `12` vs exact version: accepted (low; CI and
  release both use pnpm 12 with frozen lockfile, and packageManager conflict is resolved).
- [low/maintainability] changelog heading marker requires date suffix: accepted (low; repository
  changelog format includes it and extraction is tested by release smoke/format).
- [low/test] stale-dist/files-driven staging guards lack dedicated tests: accepted (low; mismatch
  guard is tested and release pack was run twice for reproducibility).
- [medium/bug] `find | grep -q` under `pipefail` can SIGPIPE and skip stale-dist check: verified,
  fixed in d7dcd29 with `find ... -print -quit` command substitution.
- [critical/bug] staged tarball omitted `package.json` after deriving from `files`: verified,
  fixed in d7dcd29 by copying `package.json` explicitly (and preserving nested `files` paths).
  Re-verified tarball contains `package/package.json`, README, CHANGELOG, examples, dist; two
  consecutive builds produced identical SHA-256 `3607020ce5ea829b64d0d5634a61bb4a61b5d59dcd665b8ae276678ed7c928d0`
  for commit `081ea5f`.
- Fix commit `d7dcd29` was not sent to a third OCR pass (hard limit 2 passes per slice).

### L7 — T5 OCR pass 1 (d8dd4a8, analysis, 15m39s)

6 findings; all verified and fixed in 081ea5f.
- [low/maintainability] hardcoded tool count `30`: fixed to derive from `EXPECTED_TOOL_NAMES.length`.
- [medium/maintainability] duplicated scratch/config/cleanup lifecycle: fixed with shared
  `runWithScratchConfig` helper for deterministic and live modes.
- [medium/maintainability] packaged example lacks `test/fixtures/fake-gentle-shell.mjs`: fixed by
  documenting deterministic mode as repository-checkout/POSIX-only and adding an explicit fixture
  check/message; installed package uses `--live`.
- [medium/bug] `.mjs` fixture rejected on Windows by startup health check: fixed with explicit
  POSIX-only guard/message directing Windows users to `--live`.
- [medium/maintainability] `logLevel: silent` hid startup failure diagnostics while stderr
  captured: fixed to `logLevel: error` (quiet success, preserved errors).
- [high/bug] first wait omitted cursor (defaulted to current last sequence, racing same-turn
  dialog event): fixed by passing explicit `afterSequence: 0` for the initial `dialog_requested`
  wait, then continuing from event `seq`.

### L8 — T5 OCR pass 2 (081ea5f, no analysis, 7m22s)

3 low findings; all accepted per stop rule (no medium/high findings, no further fix/pass).
- [low/maintainability] tool-surface failure message still hardcodes `30` even though the
  assertion uses `EXPECTED_TOOL_NAMES.length`: accepted (low; message-only drift, assertion itself
  uses the derived count).
- [low/maintainability] deterministic fixture pre-flight discards underlying error/cause and does
  not check execute bit: accepted (low; missing fixture message is actionable, successful path
  verified, repo fixture is executable).
- [low/maintainability] literal `afterSequence: 0` cursor lacks explanatory comment: accepted
  (low; behavior covered and finding itself confirms it is load-bearing).

### L9 — Cheap gates and final verification

- `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`,
  `npx fallow audit` all green (exit 0). Test suite: 46 files passed, 1 skipped; 792 tests passed,
  3 skipped. One transient pre-existing `test/subscribers.test.ts` timing failure occurred during
  a full run; isolated rerun and subsequent full run passed (no Issue #13 code touches it).
- `npx fallow audit`: 0 dead code, 0 duplication, complexity/diff-risk findings remain warn only
  (exit 0). The lone file-level unused-file suppression marks the standalone runnable
  `examples/sample-client.mjs` entry point.
- `pnpm release:pack` twice at commit `081ea5f` produced identical SHA-256
  `3607020ce5ea829b64d0d5634a61bb4a61b5d59dcd665b8ae276678ed7c928d0`; tarball includes
  `package.json`, README, CHANGELOG, dist, docs, examples (including sample client/config). Tag
  mismatch test exits non-zero before packing.
- `node examples/sample-client.mjs` deterministic output passed (30 tools; dialog answered; activity
  completed; stopped). `--live` without workspace exits 1 with clear message; no real Gentle Shell
  binary available for live execution.
- CLI smoke: `node dist/index.js --version` -> `0.1.0`; `--help` includes `--config`/config/limits;
  invalid config file exits 1 with structured stderr and zero stdout; missing `--config` value
  exits 2 with clear message.

### L10 — Total OCR time

T1 pass1 12m15s + T2 pass1 7m33s + T1 pass2 9m35s + T2 pass2 5m32s + T5 pass1 15m39s +
T5 pass2 7m22s = **57m56s** total (6 passes; 2 per reviewed slice T1/T2/T5; docs-only slices T3/T4
skipped OCR by rule; no whole-branch pass needed).

### L11 — Follow-up PR verification request (verbatim)

# PR #27 — Final verification and remaining acceptance gaps

Continue working on PR #27 (`issue-13`) in `pedrozadotdev/gentle-mcp`.

The implementation is substantially complete. Do not rewrite working features or expand the scope unnecessarily.

Address the following remaining requirements.

## 1. Verify the GitHub Release workflow

Review `.github/workflows/release.yml` and `scripts/build-release.sh`.

Validate the complete release process, including:

- Tag-to-package-version validation.
- Frozen dependency installation.
- Formatting, lint, typecheck, tests, and build.
- Deterministic release artifact generation.
- SHA-256 checksum generation.
- GitHub Release creation.
- Artifact upload.
- Idempotent handling of an existing release.

Use a safe integration-test approach. Do not publish an unintended production release.

Add automated tests for any uncovered release-script behavior. Document which parts were tested locally and which were verified on GitHub Actions.

## 2. Verify compatibility with real Gentle Shell

The PR currently tests the complete MCP workflow using a fake Gentle Shell executable, but the live smoke test has not been executed.

Run:

`node examples/sample-client.mjs --live`

Use an actual installed Gentle Shell binary and an isolated temporary workspace.

Verify:

- MCP server startup.
- Server version reporting.
- Session creation.
- Session listing.
- Status retrieval.
- Clean session shutdown.

Record the tested Gentle Shell version and actual results.

Do not silently replace a failed real integration test with fake-host verification. Clearly report any environment limitation that prevents the test.

## 3. Verify installation from the actual release artifact

Build the release tarball and test it outside the repository checkout.

Verify:

- Global installation from the tarball.
- `gentle-mcp --version`.
- `gentle-mcp --help`.
- Configuration file loading.
- MCP stdio connection.
- Protocol-clean stdout.
- Diagnostic output on stderr.
- Required documentation and examples are included in the package.

Use a clean temporary environment to avoid relying on files available only in the source checkout.

Add automated coverage where practical.

## 4. Final acceptance review

Compare the resulting implementation against every acceptance criterion in Issue #13.

Check the documentation against the actual implementation, particularly:

- Configuration defaults and precedence.
- Gentle Shell prerequisites and supported-version limitations.
- `GENTLE_SHELL_INTERACTIVE_HOST=1` behavior.
- External-controller responsibilities.
- Autonomous dialog answering and escalation boundaries.
- All 30 MCP tool schemas.
- Troubleshooting instructions.
- Installation and upgrade procedures.

Do not make unsupported capability or compatibility claims.

## 5. Quality requirements

- Preserve the existing architecture and security boundaries.
- Do not introduce a second orchestrator or LLM integration.
- Do not weaken workspace restrictions or child-process environment isolation.
- Do not introduce unnecessary dependencies.
- Keep the release reproducible.
- Add regression tests for any fixes.
- Run formatting, lint, typecheck, tests, build, and packaging verification.

## Deliverable

Update PR #27 with the necessary changes.

Provide a concise final report containing:

1. Findings addressed.
2. Files changed.
3. Commands executed and their results.
4. Real Gentle Shell version tested.
5. Release workflow verification results.
6. Clean-package installation results.
7. Any remaining limitations.

Do not claim Issue #13 is complete until the acceptance criteria are actually verified.

### L12 — PR #27 final verification and acceptance gaps

**Findings/gaps addressed**

1. **Release workflow verification and testability.** Extracted release-notes extraction and
   idempotent publish orchestration into `scripts/extract-release-notes.mjs` and
   `scripts/publish-release.sh`; `.github/workflows/release.yml` now invokes those scripts after
   `pnpm release:pack`. Added `test/release-workflow.test.ts` (9 tests) running isolated temporary
   fixtures:
   - tag-to-package mismatch via `GITHUB_REF_NAME` and `RELEASE_TAG` (no release output);
   - matching pack includes `package.json`, listed docs/examples/dist, nested paths, checksum
     equals actual tarball SHA-256, normalized directory/file/bin permissions;
   - repeated runs and `umask 002` produce byte-identical tarballs;
   - missing/stale `dist` refusal;
   - release-notes version-section extraction and missing/usage errors;
   - publish script with stub `gh`: create path (`release create ... --title ... --notes-file`),
     existing-release path (`release upload ... --clobber` + `release edit --notes-file`), and
     missing asset/notes refusal before calling `gh`;
   - workflow wiring/ordering, tag trigger, permissions/concurrency/timeout, pinned pnpm action,
     frozen install, and shell/Node syntax checks.
   Local-only limitation documented: actual GitHub API publication cannot be exercised on a PR
   without risking an unintended production release; PR CI on GitHub Actions verifies quality
   gates, while `gh` publish branches are integration-tested locally with a stub executable and
   the workflow executes the full path only on an authorized version tag push.
2. **Real Gentle Shell live verification.** Executed `node examples/sample-client.mjs --live` with
   `/root/.local/bin/gentle-shell` (`gentle-shell --version --json` -> schema
   `gentle-shell.version/v1`, **gentleShell 5.4.0**, **pi 1.10.0**, isolated home) against a fresh
   temporary workspace. Result: `sample-client: live ok (server 0.1.0; session
   sess-b6d145b1-0013-47a6-b1e3-414a082020e8; closed stopped)`, verifying MCP server startup,
   server version, session creation, listing, status retrieval, and clean `stopped` shutdown.
   `GENTLE_MCP_LIVE_SMOKE=1 GENTLE_SHELL_BIN=/root/.local/bin/gentle-shell pnpm exec vitest run
   test/live-smoke.test.ts` also passed (1 test, 10.80s). No prompt, Desktop RPC request, provider
   credential, or model call was used; full prompt/dialog coverage remains deterministic fake-host.
3. **Clean-package installation verification.** Built the `0.1.0` tarball and installed it globally
   with npm into a clean temporary prefix/cache/home outside the repository. Verified `gentle-mcp
   --version` -> `0.1.0`, `--help` (config/tool list), config-file loading and invalid-config exit
   1 with protocol-clean empty stdout and structured stderr JSON, MCP stdio connection and server
   version, all 30 tools, real Gentle Shell session create/list/status/close, and package contents
   (`package.json`, README, CHANGELOG, dist, docs/*, examples/gentle-mcp.config.json and
   examples/sample-client.mjs). Added opt-in automated `test/release-install.test.ts` gated by
   `GENTLE_MCP_RELEASE_TARBALL`; passed in 14.07s against the final tarball and gentle-shell 5.4.0.
4. **Documentation acceptance review.** Added `test/docs-consistency.test.ts` pinning all 30 tool
   headings in `docs/mcp-tools.md`, every config environment variable/default in README, supported
   Gentle Shell/Pi floors, `GENTLE_SHELL_INTERACTIVE_HOST=1` wording, controller escalation
   categories, troubleshooting symptoms, `ToolErrorBody`, and upgrade/release section presence.
   Updated README/operations to record live-smoke verification on Gentle Shell 5.4.0 / Pi 1.10.0
   as version/session lifecycle only (not full prompt workflow), and documented the blank
   `GENTLE_MCP_WORKSPACE_ROOTS` config-file fallback precedence nuance. Documented local release
   tests vs GitHub Actions verification in `docs/testing.md`.
5. **Quality stabilization.** Fixed an occasional timing race in the existing
   `test/subscribers.test.ts` handoff test by synchronizing on `setImmediate` (the check phase used
   by the dispatcher) instead of `setTimeout(0)`; test passed 5 consecutive runs. No production
   runtime behavior changed.

**Final commands and evidence**

- `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` — all passed;
  Vitest: 48 files passed, 2 skipped; 804 tests passed, 4 skipped (opt-in suites skipped by
  default).
- `npx fallow audit` — exit 0; zero dead code/duplication; one warn-level complexity estimate for
  `scripts/extract-release-notes.mjs` (exit 0).
- `pnpm exec vitest run test/release-workflow.test.ts` — 9 passed.
- `pnpm exec vitest run test/docs-consistency.test.ts` — 3 passed.
- `GENTLE_MCP_RELEASE_TARBALL=release/gentle-mcp-0.1.0.tgz GENTLE_SHELL_BIN=/root/.local/bin/gentle-shell pnpm exec vitest run test/release-install.test.ts` — 1 passed (14.07s).
- `node examples/sample-client.mjs --live` with isolated temp workspace — passed (`gentleShell 5.4.0`, `pi 1.10.0`).
- `GENTLE_MCP_LIVE_SMOKE=1 GENTLE_SHELL_BIN=/root/.local/bin/gentle-shell pnpm exec vitest run test/live-smoke.test.ts` — 1 passed.
- `pnpm build && pnpm release:pack` twice at final code commit — identical SHA-256
  `3cf55b6444d4fab13e9affc7152aa6642ef6415d74b5af581d7e624c67e577ac`; tarball contains updated
  docs/examples and `package.json`; tag mismatch rejected; clean install test passed.
- No remaining acceptance gap known; actual GitHub Release publication remains intentionally
  untriggered until an authorized tag push, and GitHub Actions CI is re-checked after pushing this
  update.
