# Feature: security, process isolation, and operational limits (Issue #11, Roadmap Wave 5)

Security hardening for the local MCP stdio server: explicit trust boundaries, child environment allow/deny, redaction and structured diagnostics, bounded resources, per-tool validation, and platform-safe process termination. Requirements are quoted verbatim from Issue #11 and the roadmap (Issue #14).

## Specs

### S1 — Goal (Issue #11, verbatim)

Make the server safe to run as a bot-controlled local process, with explicit trust boundaries and bounded resource usage.

### S2 — Scope (Issue #11, verbatim)

- Define the threat model: MCP caller, external controller, Gentle Shell child, workspace files, environment variables, and arbitrary task content.
- Restrict workspace roots through configuration; canonicalize paths and reject symlink/path traversal escapes where feasible.
- Define environment variable allow/deny behavior; avoid leaking host secrets into child environments or tool output.
- Redact secrets and sensitive environment values from logs/errors.
- Bound sessions, concurrent requests, pending dialogs, event buffers, stderr buffers, JSONL record sizes, MCP response sizes, and wait durations.
- Add per-tool validation, rate/size limits, and safe defaults.
- Ensure child process execution does not interpolate user input into a shell command; spawn executable and args directly.
- Handle platform-specific process group termination safely.
- Document that anyone with access to MCP stdio/transport can operate the sessions; remote exposure requires an authenticated, authorized transport/proxy outside the initial stdio server.
- Ensure the interactive host environment flag is not treated as authentication/authorization.
- Define behavior for filesystem modifications and Git workspace operations as delegated Gentle Shell capabilities, not MCP-side filesystem primitives.
- Add structured logging to stderr with session IDs and correlation IDs; never log prompt contents or secrets by default.

### S3 — Tests (Issue #11, verbatim)

- Workspace traversal and symlink escape cases.
- Environment allow/deny and redaction.
- Oversized payloads/buffers and request throttling.
- Cross-session ID attacks.
- Process termination and cleanup.
- No shell interpolation/injection path.

### S4 — Acceptance criteria (Issue #11, verbatim)

- Threat model and deployment warnings are documented.
- Untrusted inputs are validated and resource consumption is bounded.
- Secrets do not appear in routine logs or errors.
- Remote unauthenticated exposure is explicitly unsupported.

### S5 — Dependencies (Issue #11, verbatim)

Wave 1 session/process manager; Wave 4 MCP server.

### S6 — Roadmap decisions that bind this work (Issue #14, verbatim)

- Use Pi RPC JSONL over child stdin/stdout as the process transport. Keep child stdout isolated from MCP server stdout; route diagnostics to stderr.
- Set `GENTLE_SHELL_INTERACTIVE_HOST=1` in the managed child environment so Gentle Shell exposes RPC-host UI dialogs and its Desktop RPC surface.
- `GENTLE_SHELL_INTERACTIVE_HOST=1` is a capability flag, not authentication, authorization, or evidence of human consent.
- Initial server transport is MCP stdio. Remote deployment/authentication is outside the initial release; never expose an unauthenticated remote control endpoint.
- The external AI should answer routine engineering and low-risk reversible questions autonomously.
- If a question requires a user preference, secret, provider consent, maintenance authorization, production deployment approval, or destructive/irreversible action, the external controller asks the human via its own channel and later supplies the authorized answer.

## Tasks

| ID | Specs | Route | Commit | Status |
| --- | --- | --- | --- | --- |
| T1 | S2, S3, S4, S6 | inline | 02ad3f8, aea6077 | done |
| T2 | S2, S3, S4 | inline | af3752c, 5f585d3, 52adb0f | done |
| T3 | S2, S3, S4 | inline | a9e8e4f, 351b356 | done |
| T4 | S2, S3, S4 | inline | 0781eeb, e1e0cc4 | done |
| T5 | S1, S2, S3, S4 | inline | 6a791c9 | done |
| T6 | S2, S3, S4 | inline | b25044d | done |
| T7 | S2, S3, S4 | delegated worker | 90516cc | done |
| T8 | S2, S3, S4 | delegated worker | 72ec897 | done |
| T9 | S2, S3, S4 | inline | ac8eb8a | done |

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

### L2 — Baseline evidence

Branch `issue-11` at `6fc13f4` (merge of issue #9). Baseline gates green: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (37 files, 651 tests), `pnpm build`, `npx fallow audit`.

### L3 — T1 shipped (02ad3f8)

`02ad3f8 feat(security): bound resources via config and sanitize child env`

- `src/config.ts`: `CONFIG_VARIABLES` gains 12 bounded `GENTLE_MCP_*` limits (sessions, handoff buffers, event capacity, JSONL record bytes, stderr tail bytes, pending requests, request timeout, dialog timeout/pending/settled/events, retained runtimes) with `DEFAULT_LIMITS` and `invalid-limit` ConfigError; child environment allow/deny policy (`buildChildEnvironment`) with provider/auth allow list, shell/locale/temp/Windows basics, deny list that wins, forced `GENTLE_SHELL_INTERACTIVE_HOST=1`, omitted for probes.
- `src/transport/process-transport.ts`: takes a sanitized host environment snapshot; no arbitrary env overrides; child env built via config policy. `src/sessions/version-probe.ts` uses sanitized env without interactive flag. `src/sessions/manager.ts` excludes `environment` from transport overrides. `src/index.ts` wires every parsed limit into `SessionManager`, transport bounds, dialog bounds, runtime bounds. `src/cli.ts` help lists limits; README/security config and limits updated.
- Tests: config limit defaults/bounds/errors; env allow/deny incl. secrets, NODE_OPTIONS, LD_PRELOAD, GENTLE_MCP_*, flag forcing/probe omission/case-insensitive Windows; transport spawn harness proves host secret/locale/interactive; version-probe sanitization. `pnpm test` 37 files / 659 tests pass; format:check, lint, typecheck, build, fallow audit exit 0.
- OCR T1 pass 1 (02ad3f8, analysis, 990s): 2 findings. MEDIUM security: `buildChildEnvironment` defaulted `interactiveHost` to true, so a future non-RPC caller could receive the capability flag accidentally. Verified and fixed by defaulting to false and having only `ProcessTransport` opt in with `{ interactiveHost: true }`; tests now pin the default omission and RPC opt-in. LOW maintainability: `src/cli.ts` manually enumerated the limit variables; verified and fixed by deriving the help list from `CONFIG_VARIABLES` minus the three non-limit keys, with a test that every limit variable appears. Fix commit `aea6077`.
- OCR T1 pass 2 (aea6077, no analysis, 173s): 1 LOW maintainability accepted, not fixed per the stop rule: the knowledge of which `CONFIG_VARIABLES` keys are non-limits still lives in `src/cli.ts`; a dedicated exported limit list would move it to `src/config.ts`. No medium/high findings. OCR total for T1: 2 passes, 1163s.

### L4 — T2 shipped (af3752c)

`af3752c feat(security): add structured diagnostics and redaction policy`

- The delegated T2 worker failed with a provider error before writing any file; the parent implemented the slice inline with the same spec.
- `src/diagnostics.ts`: pure `createRedactor` (credential JSON members including prompt/answer keys, Authorization/Cookie headers, Bearer tokens, URL userinfo, credential key=value and key:value forms, known provider token shapes, exact values of sensitive host env vars, bounded scalar fields), `formatDiagnostic` one-JSON-object-per-line formatter with timestamp/level/message/component/sessionId/correlationId and bounded redacted message, `createStructuredLogger` with per-call level gating (`configuredLevel: () => LogLevel | null` so pre-config errors still emit), and `withLogFields`.
- Wiring: `src/index.ts` emits structured JSON lines to stderr with a server component and env-aware redactor; `src/sessions/manager.ts` mints the session id before constructing the transport and injects `sessionId` into transport/session log sinks; transport logs carry `sessionId` and request correlationId on unmatched-response diagnostics; Desktop client logs carry requestId correlationId where available and its default fallback uses the structured formatter; MCP context/server pass an env-aware redactor into `toToolErrorBody`/`toolErrorResult`.
- Exposure redaction: `ProcessTransport` redacts child stderr before the stderr event, retained tail, and exit snapshot; `jsonl.ts` reuses the shared `redactRawRecord`/`truncateText`; `src/mcp/errors.ts` redacts/truncates tool error messages and structured bodies while preserving codes/outcomes.
- Tests: new `test/diagnostics.test.ts` (redaction patterns/env values/fields/record truncation, structured formatter correlation and bounds, level gating including silent/pre-config, withLogFields, tool error redaction); transport stderr tests now prove credential/prompt and exact host env secret redaction in events/tail with size accounting. `pnpm test` 38 files / 674 tests; format:check, lint, typecheck, build, fallow audit exit 0.
- OCR T2 pass 1 (af3752c, analysis, 708s): 13 findings, all verified and fixed in `5f585d3` (all except one low were real; no rejected findings): HIGH diagnostics: credential key/value regex missed env-style names after `_` (changed boundary to `(?<![A-Za-z0-9])`); `redactRawRecord` only stripped JSON members (now runs all textual patterns, and `Redactor.describeRecord` also masks exact env secrets; transport desync preview uses the redactor). MEDIUM: stderr redaction/decoding per chunk could leak split secrets and corrupt split UTF-8 (now incremental StringDecoder + line/carry buffering with bounded pending); desktop default constants were made private, breaking barrel surface (restored export + public-defaults test); MCP error bodies only redacted `message` (now also truncate/redact sessionId/dialogId/method/remoteCode/capabilities methods/events); `maxFieldChars` did not control extra fields (threaded through `Redactor.redactFields`); child-supplied correlationIds could bypass redaction (sessionId/correlationId now redacted); optional context/server redactor could weaken error redaction (now required, all 5 server tests updated). LOW: correlation.id typeof dead branch removed; `sessionId`/`correlationId` now redacted; sensitive env-name regex refined to underscore segments and excludes SSH_AUTH_SOCK/XAUTHORITY/DBUS_SESSION_BUS_ADDRESS; index shares one redactor between logger and server; RESERVED_KEYS includes correlationId and loop is one membership check. Tests 38 files / 679 tests pass; format:check, lint, typecheck, build, fallow audit exit 0.
- OCR T2 pass 2 (5f585d3, no analysis, 583s): 7 findings. MEDIUM/HIGH fixed in `52adb0f`: stderr exit now flushes buffered text without ending the codec (decoder end only on pipe end/close); buffered stderr is redacted in one batch before any bound cut so a token straddling the cut is matched and redaction cost is per flush not per line; cross-line patterns preserve whitespace/newlines so `password:\nvalue`, `Bearer\nvalue`, multiline JSON are redacted; sensitive env name regex restored letter-prefixed/plural secrets (`PGPASSWORD`, `AWS_SECRETS`) while keeping non-secret exclusions. 2 LOW accepted per stop rule: CR-only lines wait for `\n`/buffer bound/exit, and the `512` field bound is repeated in `redactBody`. Tests 38 files / 680 tests; gates green; no third OCR pass started. OCR total for T2: 2 passes, 1291s.

### L5 — T3 shipped (a9e8e4f)

`a9e8e4f feat(security): revalidate workspace before spawn and harden process tree termination`

- Workspace race: `src/sessions/manager.ts` revalidates the requested workspace via `resolveAllowedWorkspace` after the async compat probe and immediately before spawn; a changed canonical directory fails closed with new `workspace_changed` SessionError, an escape fails `workspace_not_allowed`, reservation released, no session/spawn. Added managed-session tests swapping a symlink outside the root and to another directory inside the root during the probe.
- Spawn safety: `src/transport/process-transport.ts` and `src/sessions/version-probe.ts` use explicit `shell: false`; `SpawnOptionsShape` carries `shell: false`; test proves hostile prompt text stays off argv (fixed `--mode rpc`) and arrives as JSON stdin.
- Process tree termination: new `src/transport/process-tree.ts` plans POSIX detached group (`-pid`) vs Windows `taskkill /PID <pid> /T /F` spawned with `shell:false, stdio:'ignore', windowsHide:true`, plus direct fallback on failure; managed transport and version probe both use it, probe detaches on POSIX for group cleanup. New `test/process-tree.test.ts` covers plans, Windows taskkill argument vector/no shell, POSIX group, fallbacks; version-probe test asserts `shell:false` and probe detachment; docs §5.1-§5.3/§8 and README updated.
- Verification: `pnpm test` 39 files / 689 tests; format:check, lint, typecheck, build, fallow audit exit 0 (SESSION_ERROR_CODES existing public export noted inherited only).
- OCR T3 pass 1 (a9e8e4f, analysis, 365s): 8 findings (2 HIGH, 4 MEDIUM, 2 LOW), all verified and fixed in `351b356`; no confirmation pass because the 6-pass issue cap was reached (recorded as unconfirmed in final report). HIGH: Windows taskkill path now resolved from `%SystemRoot%\System32\taskkill.exe` with fallback, and taskkill non-zero `close`/spawn `error` triggers direct-child fallback with diagnostics; custom spawn seams are never granted tree targeting (ProcessTransport `treeAttributable`, version-probe `treeAllowed`, `planTermination` treeAllowed option) so fake handles cannot kill unrelated Windows groups. MEDIUM: process-tree fallback unified (`fallbackToChild` checks boolean/throws); version-probe uses one `useProcessGroup = options.spawn === undefined && platform !== win32` for both spawn detached and kill plan; process-tree re-exported from transport barrel and version-probe imports through barrel; manager re-checks `#assertOpen()` after the revalidation await (closes shutdown race). LOW: import order fixed; taskkill PATH-independent via SystemRoot. Tests: process-tree plan/fallback/close/Windows SystemRoot/treeAllowed cases, version-probe custom seam detached false and shell false; `pnpm test` 40 files / 700 tests pass; format:check, lint, typecheck, build, fallow audit exit 0.

### L6 — T4 shipped (0781eeb)

`0781eeb feat(security): bound MCP tool input, response, rate, and concurrency`

- Added `GENTLE_MCP_MAX_TOOL_INPUT_BYTES` (default 65 536; 1024–16777216), `GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES` (262 144; 1024–16777216), `GENTLE_MCP_MAX_CONCURRENT_REQUESTS` (16; 1–256), `GENTLE_MCP_MAX_REQUESTS_PER_SECOND` (120; 1–10000) to `OperationalLimits`/config parser/CLI help/README/security §7.
- New `src/mcp/limits.ts`: `createToolLimiter` measures UTF-8 JSON input before handler, caps in-flight handlers with idempotent release, consumes per-tool refilling token buckets, and checks serialized response size; `ToolLimitError` codes `input_too_large`, `rate_limited`, `too_many_requests` map to `not-sent` tool errors and `response_too_large` maps to `unknown` (handler already ran) in `src/mcp/errors.ts`. Rejected input does not consume token/concurrency. `src/mcp/server.ts` wraps every `registerTool` callback with begin/checkResponse/finally release; `src/index.ts` wires parsed config limits; existing zod schemas, output truncation, 600 000 ms wait cap, and cross-session session-id validation remain (existing cross-session dialog/session tests).
- New `test/mcp-limits.test.ts`: limiter oversize/response/concurrency/idempotent release/per-tool token bucket/refill/option validation, error mapping, and in-memory MCP server integration proving oversized input never reaches sessions, second call rate-limited, oversized result refused; config tests updated; 40 files / 700 tests pass; format:check, lint, typecheck, build, fallow audit exit 0 (inherited unused public `SESSION_ERROR_CODES` only).
- OCR T4 pass 1 (0781eeb, analysis, 735s, sixth/final issue pass): 3 findings, all verified and fixed in `e1e0cc4`; no confirmation pass because the 6-pass issue cap was reached (recorded as unconfirmed in final report). MEDIUM `src/mcp/errors.ts:158`: `response_too_large` was reported as `not-sent` even though the handler already ran; outcome now derives from the code (`response_too_large` -> `unknown`, pre-handler codes -> `not-sent`), with unit and integration assertions and security docs updated. MEDIUM `src/mcp/server.ts:63`: the input cap measured schema-parsed arguments, so zod stripped unknown keys or accepted arbitrary args on empty schemas could bypass it; the server now wraps the SDK `CallToolRequestSchema` handler before tool registration and measures raw JSON arguments before parsing (test proves oversized padding on `gentle_list_sessions` is refused with `input_too_large` and the session list is untouched). HIGH `src/mcp/server.ts:65`: response size measured the duplicated `content` + `structuredContent` envelope (about 2x-2.3x payload), refusing truncated diffs/forwarded payloads below the documented 256 KiB contract; it now measures the payload `result.structuredContent ?? result`, and the integration cap test uses an 8-byte ceiling to prove payload semantics. Fix also extracted fixture helpers to keep introduced complexity out of the fallow gate and added a public `SESSION_ERROR_CODES` contract test so the changed public export is exercised. `pnpm test` 40 files / 702 tests pass; format:check, lint, typecheck, build, fallow audit exit 0.

### L7 — T5 documentation shipped (6a791c9)

`6a791c9 docs(security): document threat model, deployment warnings, and wave 5 status`

- `docs/security.md`: status Wave 5; explicit threat model actors/untrusted inputs for MCP caller/external controller, Gentle Shell child, workspace files, environment variables, arbitrary task content/records; deployment warnings covering open stdio access, remote unauthenticated exposure unsupported, capability flag not auth, delegated filesystem/Git capabilities, sensitive logs; new §5.6 explicitly defines filesystem modifications and Git workspace operations as delegated Gentle Shell capabilities (no MCP-side filesystem/Git primitives, read-only change/diff observations only, no auto-approval/rollback); remaining threat-table/limits statuses updated to shipped Wave 5 #11; §9 safe defaults and out-of-scope remote warning.
- `README.md`: Waves 1–5 status + Wave 5 summary, MCP input/response/rate/concurrency limits and no MCP-side FS/Git primitives, config table complete, updated project layout, deployment warning and security note.
- `docs/architecture.md`: Wave 5 status, config/diagnostics/transport/sessions/mcp module responsibilities and limits wiring, process-tree and race revalidation reflected.
- `docs/protocols.md`: dialog bound wiring and per-record/response caps status updated. Docs-only commit; OCR skipped per workflow.

### L8 — Follow-up accepted low findings fixed (b25044d)

User request (verbatim):

    Fix the remaining problems

`b25044d fix(security): close accepted low findings in limits and stderr`

- T1 accepted low: moved the limit-variable source of truth into `LIMIT_VARIABLES` exported from `src/config.ts`, derived from `DEFAULT_LIMITS` keys so `src/cli.ts` no longer keeps a non-limit key set; CLI tests assert the exported list matches the defaults and every limit appears in help.
- T2 accepted low (CR-only stderr): `ProcessTransport.#flushStderrAvailable` now treats both `\r` and `\n` as line endings when deciding whether to hold or emit complete stderr lines, while retaining the credential-suffix holdback and batch redaction; new transport test proves CR-only progress lines emit before a newline and a split CR-terminated `password:\rhunter2\r` is redacted (not exposed in events/tail).
- T2 accepted low (repeated 512): `src/mcp/errors.ts` now has one `MAX_ERROR_FIELD_CHARS` constant and shared `field` truncation helper for identifier and capability fields.
- Verification: `pnpm test` 40 files / 703 tests pass; `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `npx fallow audit --base main` exit 0 (1 inherited complexity warning plus 5 inherited duplication clone groups remain excluded/non-blocking). OCR pass cap remains exhausted at 6 total passes; no new OCR pass run. Whole-branch OCR and Windows-host checks remain unavailable.

### L9 — Whole-branch OCR rerun and fixes (90516cc, 72ec897, ac8eb8a)

User request (verbatim):

    Run OCR again

Whole-branch OCR pass on `main..HEAD` (authorized by the user's explicit request after the 6-pass cap): 19 source files reviewed, **28m 36s**, **18 findings** (3 HIGH, 10 MEDIUM, 5 LOW), 12,070,035 tokens total. All 18 findings were verified against the code and fixed; none rejected. Fix commits:

- `90516cc fix(security): harden redaction and stderr boundary handling` (T7): misdescribed env redaction comments; `HEADER_VALUE` now redacts to EOL so multi-pair `Cookie` headers cannot leak tails; `BEARER_TOKEN` runs before headers so `Authorization: Bearer` + newline + secret redacts; open-ended JSON/quoted/URL credential patterns handle unterminated values; `describeRecord` bounds redaction window and masks partial env-secret suffixes; `truncateText` adds fast path and allocation-free code-point scan; legacy `TransportOptions.env` is explicitly rejected instead of silently ignored; stderr redaction cut avoids splitting surrogate pairs, holds back at least `maxSecretLength` (partial secret holdback), uses CRLF-aware terminator length for credential-tail detection, and removes dead quote-colon alternative; error capability arrays capped at 32 entries per list with fixed `MAX_ERROR_CAPABILITY_ENTRIES` (also covers the errors.ts finding). Tests: diagnostics/process-transport focused suite (72 tests) plus full suite.
- `72ec897 fix(security): harden Windows termination and restore probe exports` (T8): restored public `PROBE_ARGS`, `DEFAULT_PROBE_TIMEOUT_MS`, `DEFAULT_PROBE_MAX_OUTPUT_BYTES` exports with sessions-barrel contract test; `windowsTaskkill` resolves only absolute `SystemRoot` paths and returns null/direct fallback when missing; version-probe `treeAllowed = options.spawn === undefined` so injected spawn seams receive direct-child signalling on Windows (no real taskkill with fake pid). Tests: process-tree/version-probe 21 tests.
- `ac8eb8a fix(security): restore public exports and close limit accounting gaps` (T9): restored `LOG_LEVEL_RANK` and accepted-value description exports; restored transport-barrel `redactRawRecord`; `byteLength` treats `JSON.stringify` `undefined` as unserializable refusal; limiter messages sanitize/bound untrusted tool names via `describeArgument`; raw-handler unexpected failures now log through the `onUnexpected` sink; cap test covers 100-entry capability snapshots. Tests: config/jsonl/mcp-limits/servers full suite.
- Verification after all fixes: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (**40 files / 720 tests**), `pnpm build`, `npx fallow audit --base main` exit 0 (warnings only: inherited complexity/duplication plus process-transport constructor and index main worsened line/complexity notes). No OCR confirmation pass run after the whole-branch pass; Windows-host run remains unavailable.
