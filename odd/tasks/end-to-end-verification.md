# Feature: end-to-end verification with a fake Gentle Shell RPC host (Issue #12, Roadmap Wave 6)

Deterministic end-to-end tests over a single fake `gentle-shell` executable that emulates Pi
RPC, Desktop RPC, dialogs, and failure modes, plus an opt-in live smoke test, sanitized
protocol fixtures, and external-controller policy examples. Requirements are quoted verbatim
from Issue #12 and the roadmap (Issue #14).

## Specs

### S1 — Goal (Issue #12, verbatim)

Validate the full MCP-to-child workflow deterministically and provide an optional integration smoke test against an installed Gentle Shell CLI.

### S2 — Scope (Issue #12, verbatim)

- Build a deterministic fake `gentle-shell` executable that emulates relevant Pi RPC and Desktop RPC behavior.
- Cover start session -> prompt accepted -> progress event -> dialog requested -> dialog answered -> task completion -> status snapshot -> shutdown.
- Cover prompt acceptance not being misreported as completion.
- Cover multiple sessions concurrently without event/dialog cross-talk.
- Cover capability discovery and unsupported feature behavior.
- Cover malformed records, process crash, timeouts, cancellation, event overflow, sequence gaps, and cleanup.
- Add optional live integration test gated by an explicit environment flag and local executable availability; it must not require provider credentials or make external model calls by default.
- Add a protocol fixture suite using sanitized real-world example records where available.
- Add test coverage for external controller policy examples without implementing the policy engine in MCP.

### S3 — Acceptance criteria (Issue #12, verbatim)

- CI runs deterministic tests without Gentle Shell installation or model credentials.
- Optional live smoke test is clearly documented and opt-in.
- End-to-end tests prove dialog response and completion lifecycle.
- Tests prove independent concurrent sessions.
- Flaky timing-based tests are avoided through explicit synchronization in the fake child.

### S4 — Dependencies (Issue #12, verbatim)

Waves 1–5 implementation.

### S5 — Roadmap decisions that bind this work (Issue #14, verbatim)

- Run a long-lived `gentle-shell --mode rpc` child process for each managed session/workspace. Do not launch a new process for each MCP call.
- Set `GENTLE_SHELL_INTERACTIVE_HOST=1` in the managed child environment so Gentle Shell exposes RPC-host UI dialogs and its Desktop RPC surface.
- Use Pi RPC JSONL over child stdin/stdout as the process transport. Keep child stdout isolated from MCP server stdout; route diagnostics to stderr.
- Use Gentle Shell Desktop RPC for structured status and supported supervision methods. Discover capabilities at runtime and never assume a method exists on every Gentle Shell version.
- A Pi RPC response to `prompt` is command acceptance, not task completion. Task state must be inferred from subsequent events/snapshots, and unknown states must remain unknown.
- `GENTLE_SHELL_INTERACTIVE_HOST=1` is a capability flag, not authentication, authorization, or evidence of human consent.
- Do not add human chat integrations or an LLM to this repository. If a question requires a user preference, secret, provider consent, maintenance authorization, production deployment approval, or destructive/irreversible action, the external controller asks the human via its own channel and later supplies the authorized answer.

### S6 — Task completion and the no-invented-vocabulary decision

Issue #7 locked D4: no documented child record marks completion or abort, so the shipped task
derivation never reports `completed`/`aborted`; missing completion evidence stays `unknown`/`running`.
This issue's "task completion" coverage means the fake host emits its scripted completion record
(`agent_end`) and reports the completed activity in a Desktop status snapshot, while the MCP task
observation is proven not to misreport that as a terminal `completed` state. The tests assert both
facts explicitly: the scripted host completion is observable, and prompt acceptance is never
reported as task completion.

## Locked decisions

- **D1 — One executable for every host surface.** `test/fixtures/fake-gentle-shell.mjs` answers
  `gentle-shell --version --json` with a compatible sanitized version report and runs Pi RPC when
  launched with `--mode rpc`. It combines the existing fake RPC and Desktop child capabilities so
  E2E tests exercise the real `SessionManager`, real version probe, real transport, and real MCP
  server with no injected probe or fake transport.
- **D2 — Deterministic synchronization only.** The fake host never uses sleeps or timers to order
  protocol output. It emits progress/events/dialogs in direct response to prompt, steer, or
  `extension_ui_response` receipt, and uses stdout write completion callbacks only where a child
  exit must not truncate the response that authorized the scenario. Tests synchronize through
  `gentle_wait_for_event` and receipt-driven dialog answers, never through fixed sleeps.
- **D3 — Scenario selection is per session through the prompt text.** A prompt of the form
  `e2e:<scenario> [tag]` selects the fake host behavior for that child only; sessions remain
  independent processes. Supported scenarios cover lifecycle, accepted-only, progress, confirm,
  input, overflow, malformed, crash, capability gap, and Desktop hang. Ordinary prompts behave
  like a normal completed turn.
- **D4 — Desktop RPC is real on the wire.** Desktop prompts use `/gentle:desktop {json}` and
  `setWidget` lines with the documented schema. Capabilities advertise a bounded method/event set;
  an unadvertised method is refused locally as `unsupported_method`. Snapshots return all
  documented sections with `seq`, and an injected sequence gap (`1` -> `4`) triggers the bridge's
  certified resync with a snapshot baseline.
- **D5 — Failure matrix is E2E over MCP.** Malformed stdout records, process crash, prompt/Desktop
  timeouts, wait/dialog cancellation and abort acceptance, event overflow, Desktop sequence gaps,
  and cleanup all drive the MCP tool surface, not internal helpers directly.
- **D6 — Protocol fixtures are sanitized contract records.** `test/fixtures/protocol/` stores
  normalized JSONL records derived from the sanitized examples in `docs/protocols.md` and the
  `compat` contract. They contain no real hostnames, tokens, credentials, or private paths.
  `test/protocol-fixtures.test.ts` validates them through the shipped parsers (`compat`,
  `dialog-frame`, `desktop/envelope`, JSONL encoding).
- **D7 — Controller policy tests exercise only the passive server.** Tests cover the documented
  controller policy examples through the MCP dialog tools: routine technical answer with an exact
  advertised label, escalation/hold for human-only consent or secret dialogs with no frame written
  until authorized, exact-label/incarnation validation, cancellation as a dismissal (never
  approval), and foreign-session dialog isolation. No policy engine, LLM, or human channel is added
  to the repository.
- **D8 — Live smoke test is opt-in and default-silent.** `test/live-smoke.test.ts` runs only when
  `GENTLE_MCP_LIVE_SMOKE=1` and a local `gentle-shell` executable is available
  (`GENTLE_SHELL_BIN` or the executable on `PATH`). It never requires provider credentials and
  never sends a model prompt by default: it verifies version/compat, session creation, session
  listing/read, and clean close/shutdown against the installed CLI. CI leaves the flag unset and
  runs the deterministic suite only.
- **D9 — Documentation lives in `docs/testing.md`.** The new testing guide documents the fake host,
  scenario prompts, protocol fixtures, failure matrix, and the opt-in live smoke procedure; the
  README points to it and its project layout/status reflect Wave 6.

## Tasks

| ID | Specs | Route | Commit | Status |
| --- | --- | --- | --- | --- |
| T1 | S1, S2, S3, S5, S6 | inline | 16e8470 | done |
| T2 | S2, S3, S5, S6 | inline | 16e8470, 11e0e3e, b2198b5 | done |
| T3 | S2, S3, S5, S6 | inline | 16e8470 | done |
| T4 | S2, S3, S5, S6 | inline | 786bc14 | done |
| T5 | S2, S3, S5, S6 | inline | 8690fa5 | done |
| T6 | S2, S3, S5, S6 | inline | 8690fa5 | done |
| T7 | S2, S3, S5 | inline | 8690fa5 | done |
| T8 | S2, S3, S5 | inline | 8690fa5 | done |
| T9 | S2, S3, S5 | inline | 8690fa5 | done |
| T10 | S3, S6 | inline | 8690fa5 + ODD log commit | done |

- **T1** — `test/fixtures/fake-gentle-shell.mjs`: one executable supporting `--version --json`,
  Pi RPC, Desktop RPC, dialogs, and all deterministic failure scenarios (D1, D2, D3, D4).
- **T2** — `test/e2e-harness.ts`: real MCP client/server + real SessionManager harness over the
  fake executable, tool helpers, workspace scratch lifecycle, and cleanup.
- **T3** — `test/e2e-lifecycle.test.ts`: full lifecycle, prompt acceptance not completion,
  completion-record + status snapshot, concurrent sessions without cross-talk, capability
  discovery, unsupported methods, and shutdown/cleanup (D1, D4, D5).
- **T4** — `test/e2e-failures.test.ts`: malformed records, crash, prompt and Desktop timeouts,
  cancellation/abort, event overflow, Desktop sequence gaps/resync, and cleanup (D5).
- **T5** — `test/fixtures/protocol/*`: sanitized protocol records (D6).
- **T6** — `test/protocol-fixtures.test.ts`: protocol fixture suite through the shipped parsers.
- **T7** — `test/controller-policy.test.ts`: external controller policy examples over MCP without
  a policy engine (D7).
- **T8** — `test/live-smoke.test.ts`: opt-in, availability-gated live CLI smoke test (D8).
- **T9** — `docs/testing.md`, `README.md`: testing guide and opt-in live smoke documentation (D9).
- **T10** — Cheap gates, per-slice OCR review evidence, and accepted findings recorded in this
  log.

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

### L2 — Scope decision (parent, before first write)

Issue #12 is the only target; Issue #14 is the roadmap reference. Branch `issue-12` is based on
`main` at `c91b4bf` and has no feature commits yet. Issue #7 locked D4 (no invented completion
vocabulary), so Issue #12 completion coverage asserts scripted host completion plus the MCP's
non-terminal task observation (S6).

### L3 — Slice plan (parent)

Slice 1: T1, T2, T3 — fake host, E2E harness, lifecycle/concurrency/capability tests.
Slice 2: T4 — failure matrix E2E tests.
Slice 3: T5, T6, T7, T8, T9 — protocol fixtures, controller policy tests, live smoke, docs.
T10/OCR evidence is appended when each slice is reviewed.

### L4 — Slice 1 commit and OCR evidence

- Slice 1 commit `16e8470` (`test(e2e): add fake Gentle Shell host and lifecycle suite`): fake host
  fixture, E2E harness, and lifecycle/concurrency/capability/shutdown tests; cheap gates
  (`format:check`, `lint`, `typecheck`, `test`, `build`, `fallow audit`) green; focused suite 4/4.
- OCR pass 1 on `16e8470` (`--analysis`, /tmp/ocr-12-16e8470-1.json): 15m00s measured (analysis
  execution status failed: analysis timed out after compression/context limit; review_status
  complete; 11m41s internal review elapsed). Seven findings in `test/e2e-harness.ts`: 1 medium —
  unguarded setup after `mkdtemp` could leak scratch root/transports, verified and fixed with a
  guarded try/catch cleanup path; 6 low — configurable startup/shutdown/kill grace timeouts,
  workspace-name single-segment validation, `payloadOf` structuredContent assertion, manager-level
  log wiring, log field formatting, and cleanup idempotency flag moved after success; all
  verified and fixed in one batch.
- Fix commit `11e0e3e` (`test(e2e): harden harness cleanup and diagnostics`): all seven findings
  fixed; cheap gates green; focused suite 4/4. OCR confirmation pass 2 started on `11e0e3e`
  without `--analysis`.
- OCR pass 2 on `11e0e3e` (no `--analysis`, /tmp/ocr-12-11e0e3e-2.json): 9m08s measured;
  5 findings in `test/e2e-harness.ts`, all low except 1 medium. Medium: moving `cleaned = true`
  to the end lost concurrency safety for overlapping `cleanup()` calls — verified and fixed by
  memoizing the teardown in one in-flight promise cleared only on rejection (retries preserved).
  Low findings recorded as accepted per the slice stop rule (no third OCR pass): unreachable
  post-setup guard branch; repeated best-effort try/catch teardown blocks could use a helper;
  split diagnostics import statement; `realpath` failure before the guarded setup region could
  leak the raw temp directory; these are test-harness style/edge polish, no product behaviour.
- Slice 1 medium fix committed separately as `b2198b5` (`fix(e2e): make harness cleanup
  concurrency-safe`) with cleanup memoized in one in-flight promise cleared only on rejection;
  both E2E suites 13/13 and cheap gates green. No third OCR pass (slice cap reached).

### L5 — Slice 2 commit and OCR evidence

- Slice 2 commit `786bc14` (`test(e2e): add failure-matrix end-to-end suite`): deterministic
  `hang` scenario in `test/fixtures/fake-gentle-shell.mjs` plus 9 E2E failure tests in
  `test/e2e-failures.test.ts`; malformed desync uses actual stream-close semantics (wait resolves
  `closed`, desync/failed/pendingRequests=0/cleanup asserted); full cheap gates green (42 files,
  749 passed, 2 skipped; build; fallow audit green).
- OCR pass 3 on `786bc14` (`--analysis`, /tmp/ocr-12-786bc14-1.json): 10m45s measured; review
  status `skipped` — zero findings because OCR's default path exclusion excludes test-only files
  (`test/e2e-failures.test.ts`, `test/fixtures/fake-gentle-shell.mjs`); analysis completed but
  no review items selected. No rerun per the no-findings stop rule; pass recorded as skipped.

### L6 — Slice 3 commit

- Slice 3 commit `8690fa5` (`test(e2e): add protocol fixtures, policy examples, live smoke, and
  testing docs`): sanitized `test/fixtures/protocol/` records + `test/protocol-fixtures.test.ts`
  (16 tests), `test/controller-policy.test.ts` (6 policy examples, passive server only),
  `test/live-smoke.test.ts` (skipped without flag; verified enabled against the fake executable),
  `docs/testing.md`, and README status/layout/testing updates. Full cheap gates green (44 passed,
  1 skipped file; 771 passed, 3 skipped tests; build; fallow audit green).
- OCR pass 4 on `8690fa5` (`--analysis`, /tmp/ocr-12-8690fa5-1.json): 15m00s measured; review
  status `skipped` with zero findings because OCR's default path exclusions exclude the test and
  documentation files, and analysis reported failed (`analysis timed out`); no review items were
  selected, so no rerun per the no-findings stop rule and no whole-branch pass because no concern
  spans slices. Total OCR passes: 4 (2993s = 49m53s), within the 6-pass cap.

### L7 — Final verification and close

- Full cheap gates after slice 3 on `8690fa5`: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`,
  `pnpm test` (44 passed files + 1 skipped; 771 passed tests + 3 skipped), `pnpm build`, and
  `npx fallow audit` all green. Live smoke verified skipped by default and passing when enabled
  with `GENTLE_MCP_LIVE_SMOKE=1 GENTLE_SHELL_BIN=<fake executable>`.
- All T1–T10 complete; accepted low OCR findings from slice 1 pass 2 remain documented above.

### L8 — Follow-up verification (real CLI, CI, OCR reconciliation)

#### Real Gentle Shell CLI

- A real installed CLI is available at `/root/.local/bin/gentle-shell`. Its
  `--version --json` output is `{"schema":"gentle-shell.version/v1","gentleShell":"5.4.0","pi":"1.10.0","home":{"mode":"isolated","dir":"/root/.gentle-shell/agent"}}`,
  which `gentle-mcp`'s compat gate accepts as supported (`gentle-shell >=5.2.1`, `pi >=1.2.0`).
- Running the live smoke against the real CLI initially exposed an assumption error in the test:
  the real CLI outlived the drain grace and ignored SIGTERM, so the transport escalated to SIGKILL
  and reported the honest terminal state `failed` with `exit.signal = "SIGKILL"` (not `stopped`).
  The test now accepts a terminal `stopped` or forced-termination `failed` snapshot with a non-null
  exit record and no live child, while still failing closed on a live pid. `docs/testing.md`
  documents both terminal outcomes.
- Verified through the real MCP server against the real CLI: version compat gate, session
  creation, listing, reading, closing, and shutdown/cleanup. The test sends no prompt, Desktop
  RPC request, or model call and requires no provider credentials; it passed both with the normal
  shell environment and with `env -i HOME="$HOME" PATH="$PATH"` so no provider credential variables
  existed.
- Environmental scope: this verifies the locally installed Linux CLI version 5.4.0 with Pi 1.10.0
  only. A real CLI is not installed in CI, so CI compatibility with other installed versions or
  Windows remains an environmental limitation; the opt-in smoke is the manual check for those.

#### CI verification

- `.github/workflows/ci.yml` runs the deterministic suite on Ubuntu Node 22 and Node 24
  (`pnpm install --frozen-lockfile`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
  `pnpm build`) and a Windows Node 24 job (`pnpm typecheck` plus the Windows process-tree/probe
  tests). No workflow step installs Gentle Shell or injects provider credentials/secrets.
- `test/live-smoke.test.ts` is skipped when `GENTLE_MCP_LIVE_SMOKE` is unset, so CI runs the
  deterministic suites without Gentle Shell or credentials (44 passed files, 1 skipped file; 771
  passed tests, 3 skipped expected live-smoke/Windows skips).
- CI run `50104249991` on prior PR head `552d3ef` completed with all three jobs successful: Ubuntu
  `node 22`, Ubuntu `node 24`, and `windows node 24`. Follow-up commit CI verification is recorded
  on PR #26 and in the final report.

#### Deterministic overflow synchronization follow-up

- Full-gate verification exposed a flake in the slice 2 event-overflow test: its helper retried
  `gentle_wait_for_event` a fixed 8 times on immediate `cursor_lost` results and could exhaust
  those retries before the child's burst records were processed under parallel suite load. The
  fake host's `overflow` scenario now writes the 21 records and the protected dialog before its
  prompt response; the test awaits `gentle_start_task`, yields two check-phase turns to drain the
  transport and session deferred subscriber handoffs, and reads events once; the retry loop is
  gone. No production source or runtime behavior changed.

#### OCR ledger reconciliation

- **Pass 1 (`16e8470`, with `--analysis`)**: review **completed** with 7 findings (1 medium, 6
  low); analysis **failed/timed out** (`analysis timed out`, stop reason compression, declared
  completion unknown), so behavior analysis is not claimed complete. All 7 findings were fixed in
  `11e0e3e`.
- **Pass 2 (`11e0e3e`, confirmation without `--analysis`)**: review **completed** with 5 findings
  (1 medium, 4 low). The medium concurrent-cleanup finding was fixed in `b2198b5`. The four low
  findings were accepted under the slice stop rule with rationale: (a) unreachable post-setup
  guard branch — defensive dead check in a test harness, maintainability only, no runtime effect;
  (b) repeated best-effort teardown try/catch blocks — readability only, each step already catches
  independently so cleanup attempts are preserved; (c) split diagnostics import statement — style
  consistency only, no behavior change; (d) `realpath` failure before the guarded setup region —
  rare test-harness setup OSError could leave the raw temp directory, no production path affected.
- **Pass 3 (`786bc14`)**: review **skipped** (0 items selected due OCR default path exclusions for
  test-only files), while analysis completed. This is not a completed review and produced no
  findings.
- **Pass 4 (`8690fa5`)**: review **skipped** (0 items selected), and analysis **failed/timed out**.
  Neither a completed review nor a completed analysis is claimed; it produced no findings.
- No whole-branch pass was run. No further review passes were started for the follow-up
  verification commit. No independent OCR confirmation is claimed for `b2198b5` or the follow-up
  commits; they are verified by tests and cheap gates only. Total OCR passes remain 4 (2993s).
