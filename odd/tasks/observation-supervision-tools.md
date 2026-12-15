# Feature: Observation and supervision tools (Issue #9, Roadmap Wave 4)

Complete the practical observation and supervision surface for managed Gentle Shell sessions using
only Desktop RPC methods the session actually advertises. Issue #8 already shipped the core MCP
surface, including the first agent, job, change, and diff tools; this feature adds the remaining
safe read-only adapters, job cancellation, bounded output metadata, capability metadata on errors,
snapshot/diff normalization, and safe child-session listing/switching.

## Specs

Verbatim issue #9 requirements:

- S1 — "Complete the practical observation/supervision surface using Gentle Shell Desktop RPC capabilities."
- S2 — "Implement typed adapters for capabilities that are advertised by the current session, such as:"
- S3 — "list subagents, cancel subagent, retrieve subagent/thread details."
- S4 — "list jobs, cancel jobs, retrieve job output."
- S5 — "list/switch sessions where supported by Gentle Shell's own protocol and compatible with the managed process model."
- S6 — "inspect status snapshots, configuration, profiles, permission mode, review mode, usage/cost/stats, todo, and activity where advertised."
- S7 — "inspect changed files and diffs where advertised."
- S8 — "Decide which operations are safe to expose in the first release; do not expose arbitrary configuration mutation by default."
- S9 — "Handle pagination/large results and bound output sizes."
- S10 — "Include capability metadata in errors so an external agent can adapt."
- S11 — "Keep session switching semantics safe: managed MCP session identity must not unexpectedly point to another underlying Gentle Shell session. Explicitly document and test any supported mapping."
- S12 — "Capability present/absent."
- S13 — "Large output truncation with explicit metadata."
- S14 — "Agent/job identity validation."
- S15 — "Session switch isolation."
- S16 — "Snapshot and diff response normalization."
- S17 — "External agent can inspect agents, jobs, status, changes, and supported outputs without shell scraping."
- S18 — "No unsupported RPC methods are assumed."
- S19 — "Large outputs are bounded and include enough information to fetch additional content when supported."
- S20 — "Wave 2 Desktop RPC client and Wave 4 MCP tool registration."

## Locked decisions

- D1 — Issue #8 already ships `gentle_list_agents`, `gentle_get_agent_thread`,
  `gentle_cancel_agent`, `gentle_list_jobs`, `gentle_get_job_output`, `gentle_get_changes`,
  `gentle_get_diff`, and `gentle_get_status` (with `sections` snapshot selection). This feature
  keeps their method forwarding and preserves their tests.
- D2 — First-release surface is read-only inspection plus two explicitly bounded actions:
  `cancel_job` and `switch_session`. No configuration, permission, review, profile, credential,
  telemetry, background-policy, or usage-refresh mutation is exposed by default. `apply_profile`,
  `clear_profile_binding`, `set_*`, `refresh_*`, and `reload_credentials` stay unexposed.
- D3 — New tools, one Desktop RPC method each, gated by advertised capabilities:
  - `gentle_cancel_job({sessionId, jobId})` → `cancel_job {id}`
  - `gentle_list_child_sessions({sessionId, scope?, limit?, cursor?})` → `list_sessions`
  - `gentle_switch_child_session({sessionId, targetSessionId, scope?})` → `switch_session {id, scope?}`
  - `gentle_get_config({sessionId, store})` → `get_config {store}`
  - `gentle_get_permission_mode({sessionId})` → `get_permission_mode {}`
  - `gentle_get_review_mode({sessionId})` → `get_review_mode {}`
  - `gentle_get_usage_stats({sessionId, range?, scope?})` → `get_usage_stats {range?, scope?}`
  - `gentle_get_subscription_usage({sessionId, provider?})` → `get_subscription_usage {provider?}`
  - `gentle_get_profile_binding({sessionId})` → `get_profile_binding {}`
- D4 — Error envelope carries capability metadata. `DesktopRpcError` gains an optional
  `capabilities` snapshot (`state`, `methods`, `events`) captured from the session's cached
  contract when the error is raised; `toToolErrorBody` copies it to `ToolErrorBody.capabilities`.
  A session that does not advertise a method therefore receives `unsupported_method` with the
  advertised method list, and an undiscovered or failed probe reports its capability state.
- D5 — Output is bounded at the MCP boundary as well as by the child. `get_job_output` and
  `get_change_diff` normalize `truncated` and enforce explicit byte/character limits; any other
  forwarded answer whose serialized JSON exceeds 256 KiB is replaced by an explicit truncated
  envelope carrying `originalBytes`, `limitBytes`, `returnedBytes`, a safe preview, and a
  continuation note. `list_child_sessions` forwards `scope`, `limit` (1–50), and `cursor`, and
  returns the child's `nextCursor` unchanged for pagination.
- D6 — Snapshot normalization accepts both the legacy flat section payload used by the existing
  Desktop client tests and the current Gentle Shell payload
  `{sequence, state: {config, session: {<sections>}}}`. The normalized model keeps `requested`,
  `sections`, `missing`, `unparsed`, and `seq` (from `sequence` when `seq` is absent).
- D7 — Diff normalization returns a stable object with `root`, `path`, `diff` (string),
  `truncated` (boolean), and `bytes` (UTF-8 byte length of the returned diff), preserving child
  fields; oversized diffs are cut on a UTF-8 character boundary and marked `truncated: true`.
- D8 — Child-session switching never changes the managed MCP session id or the session manager
  mapping. `gentle_switch_child_session` returns the unchanged MCP `sessionId`, a `child` block
  (`targetSessionId`, `currentSessionId`, `changed`, `cancelled`), and the child's `data`. The
  underlying Gentle Shell session changes; the managed child process, workspace, and MCP handle
  stay the same. A successful switch resets Desktop event sequence tracking and clears cached
  Desktop capabilities so the next call re-probes the replacement session's contract. Event
  history retained before the switch stays under the same managed session id and is documented as
  pre-switch evidence; `gentle_get_status` with snapshot sections is the refresh path.

## Tasks

- T1 — Feature document, Engram mirror, and visible todo — parent — `801640e`
- T2 — Capability metadata on Desktop errors, output bounds, snapshot/diff normalization, and
  focused tests — worker — `b8c50df`, `3a8c4fe`, `2579ea2`
- T3 — Job cancellation and read-only inspection tools (config, permission, review, usage,
  subscription usage, profile binding) with identity/bounds/capability tests — worker —
  `49cc7c1`, `3e499b7`
- T4 — Safe child-session list/switch tools with isolation, pagination, and switch-reset tests —
  worker — `e0a3151`, `515e404`, `9512604`
- T5 — Documentation update (README, protocols/architecture notes, tool surface), final gates,
  OCR review evidence, and feature log — parent — this commit

## Log

- L1 (user, verbatim): "Implement Issue #${1} following the roadmap (Issue #14) in this
  repository.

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

  Do not push or open a pull request unless I ask."
- L2 (evidence, parent): branch `issue-9` at `55e023a` (merge of issue #8), clean tree. Issue #9
  and roadmap #14 read with `gh issue view`. Existing `src/mcp/tools/` already registers 21 tools;
  `src/desktop/client.ts` enforces per-method capability gating and resets sequence on
  `switch_session`; `src/desktop/snapshot.ts` currently reads flat sections and `seq`.
- L3 (evidence, parent): installed Gentle Shell `gentle-pi@5.3.0` Desktop RPC docs
  (`docs/desktop-rpc.md`) document the actual method parameter and response shapes used by the new
  adapters: `list_sessions {scope?, limit?, cursor?}`, `switch_session {id, scope?}`,
  `get_config {store}`, `get_permission_mode {}`, `get_review_mode {}`,
  `get_usage_stats {range?, scope?}`, `get_subscription_usage {provider?}`,
  `get_profile_binding {}`, `cancel_job {id}`, and the current snapshot shape
  `{sequence, state: {session: {...}}}`.
- L4 (T2 shipped, commits `b8c50df`, `3a8c4fe`, `2579ea2`): capability metadata on
  Desktop errors, output bounds/normalization for job output/diff/generic payloads, and
  legacy+nested snapshot normalization. Full suite 617/617 in 35 files; `format:check`,
  `lint`, `typecheck`, `build`, and `fallow audit` (exit 0, no introduced issues) green.
- L5 (OCR pass 1 on `b8c50df`, duration 11m8s): 12 findings (3 medium, 9 low), all verified
  and fixed in `3a8c4fe`. Medium: job output unit mismatch (`limitBytes` vs UTF-16 units),
  magic bound `40_019`, capability snapshot missing on non-gating client errors. Low:
  snapshot JSDoc/`seq:null` fallback, duplicated capability state union, dead `method`
  parameter, stale forward/change docs, inline failed snapshot literal, strict text coercion,
  misleading job continuation wording.
- L6 (OCR pass 2 confirmation on `3a8c4fe`, duration 8m27s): 7 findings (3 medium, 4 low).
  Medium fixed in `2579ea2`: `utf8Tail` full-array allocation replaced with O(tail) scan,
  evolving-any annotations in client, and `baseMessage` preserving cause/stack without code
  suffix surgery. Low accepted per stop rule (no third pass): `changes.ts` comment says
  `get_diff` instead of `get_change_diff`; redundant `Omit` in `#createError`; duplicate
  fallback snapshot expression in `#failAll`; duplicated try/catch wrapper in `call` and
  `getSnapshot`.
- L7 (T3 shipped, commits `49cc7c1`, `3e499b7`): `gentle_cancel_job` plus read-only
  inspection tools (`gentle_get_config`, `gentle_get_permission_mode`,
  `gentle_get_review_mode`, `gentle_get_usage_stats`, `gentle_get_subscription_usage`,
  `gentle_get_profile_binding`) with bounded zod schemas and tests. Focused tests 23/23;
  full suite 626/626 in 36 files; all cheap gates green (fallow exit 0).
- L8 (OCR pass 1 on `49cc7c1`, duration 4m7s): 3 findings (1 medium security, 2 low). All
  fixed in `3e499b7`: `get_config` description now lists exact store tokens and carries a
  secret-handling warning (child projects safe fields, but config text is user data); jobs
  module header updated for `cancel_job`. OCR pass 2 confirmation on `3e499b7` (duration
  20s): 0 findings.
- L9 (T4 shipped, commits `e0a3151`, `515e404`, `9512604`): `gentle_list_child_sessions`
  (bounded scope/limit/cursor pagination) and `gentle_switch_child_session` (stable managed MCP
  session id, honest `child` facts from raw child answer, isolation tests) plus Desktop switch
  sequence/capability reset semantics. Full suite 641/641 in 37 files; all cheap gates green.
- L10 (OCR pass 1 on `e0a3151`, wall 12m47s, OCR elapsed 6m42s): 7 findings (3 medium, 4 low),
  all verified and fixed in `515e404`: nullable `cancelled`, shared `forwardDesktop` extension
  hook, method-neutral scope description, `MAX_CHILD_SESSION_LIMIT` constant, unknown-outcome
  switch reset, no nested ternaries, raw child facts before truncation.
- L11 (OCR pass 2 confirmation on `515e404`, wall 3m0s, OCR elapsed 2m59s): 2 findings
  (1 medium, 1 low). Medium fixed in `9512604`: forwarding extension fields now merge before the
  standard envelope so `sessionId`/`method`/`data`/`truncated`/`truncation` cannot be overwritten.
  Low accepted per stop rule (no third pass): duplicate default summary wording in
  `gentle_switch_child_session`/`forwardDesktop`.
- L12 (T5 verification, parent, all green): `pnpm format:check`, `pnpm lint`,
  `pnpm typecheck`, `pnpm test` (641/641 in 37 files), `pnpm build`, `npx fallow audit` (exit 0,
  no introduced issues). Mechanical dead-export cleanup `6c4d563` removed the unused
  `CONFIG_STORES` export flagged only when the docs joined the audit scope. Docs/ODD commit skipped
  OCR per instructions; `6c4d563` is a one-line export removal with all gates green and OCR pass
  budget already 6/6 used (T2 2, T3 2, T4 2); no whole-branch pass run.
- L13 (delivery shape): the feature branch totals ~3.4k authored lines across four reviewable
  slices: T2 (`b8c50df`→`2579ea2`, bounds/metadata/normalization), T3 (`49cc7c1`→`3e499b7`,
  cancel_job + read-only inspection), T4 (`e0a3151`→`9512604`, child sessions), and T5 docs plus
  mechanical export cleanup (`6c4d563`, `fff0f38`). No push or PR opened; delivery shape remains
  for the user to choose.
- L14 (post-review cleanup `9420f6d`, parent): fixed three accepted low findings that were
  worth a small unreviewed cleanup: `changes.ts` comment now names `get_change_diff`; `#failAll`
  no longer repeats the snapshot fallback already supplied by `#createError`; and the
  `gentle_switch_child_session` default summary no longer duplicates `switchSummary` wording.
  Remaining accepted lows: redundant `Omit` in `#createError` and duplicated try/catch wrapper
  in `call`/`getSnapshot`. Cheap gates green (641/641 tests, fallow exit 0).
- L15 (final verification, PR #23, reviewed HEAD `79930c8`): confirmed the two accepted lows have no
  meaningful correctness impact and no regression risk worth changing; both stay accepted. Verified
  session switching stability/reset behavior, capability gating/metadata, UTF-8 bounds, honest
  truncation continuation, pagination cursor passthrough, and the read-only/mutation security
  boundary. Found one concrete gap: the event stream had no switch boundary, so pre-switch history
  could be read as if it described the replacement underlying session. Fixed in this commit by adding
  the `session_switched` event kind, publishing it on a successful changed switch, documenting it,
  and adding RED/GREEN tests (including no marker for no-op/cancelled answers).
- L16 (ambiguous switch-boundary fix, PR #23 review): extended `session_switched` with `outcome:
  'confirmed' | 'unknown'`, managed `sessionId`, and `currentSessionId: null` for every unknown
  outcome. Added an error observer hook to `forwardDesktop` so unknown-outcome Desktop failures
  (`request_timeout`, post-write `cancelled`, `transport_failure`, etc.) publish an ambiguous boundary
  without masking the original error envelope or capability metadata; `not-sent` failures publish
  none. Successful answers without switch facts publish `unknown`; explicit `changed: false`,
  `cancelled: true`, and pre-write prompt rejection publish no boundary; only `changed: true` confirms.
  Delayed runtime auto-close by one event-loop turn so a terminal transport failure can still publish
  its boundary before the stream closes. Added regression tests for all eight required cases plus
  transport failure and event ordering, and updated types/README/architecture documentation.
  Verification: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (648/648 in 37
  files), `pnpm build`, and `npx fallow audit` (exit 0, no issues in 8 changed files) all green.
- L17 (switch-boundary event ordering fix, PR #23 review): moved switch-boundary publication
  from the awaited MCP tool continuation into `DesktopRpcClient`, which now emits a synchronous
  `switch_boundary` observation before later widget lines are processed; `DesktopSequenceSync`
  publishes it immediately to `session_switched` (with a subscribed-event fallback for sources
  without the synchronous hook). Removed the temporary `forwardDesktop` error-observer path so
  unknown-outcome boundaries cover timeouts, post-write cancellation, and transport failures from
  the client itself while preserving the original error envelope and capability metadata. Added a
  same-widget-record regression test (switch response followed by replacement-session Desktop
  event) and retained all outcome/capability tests. Docs now state the ordering guarantee and how
  to interpret events around confirmed versus unknown boundaries. Verification: `pnpm format:check`,
  `pnpm lint`, `pnpm typecheck`, `pnpm test` (649/649 in 37 files), `pnpm build`, and
  `npx fallow audit` (exit 0, no introduced issues in 9 changed files) all green.
- L18 (final correctness fixes, PR #23 review): inspected upstream Gentle Shell
  `gentle-pi@5.3.0` (`lib/desktop-sessions-service.ts`, `lib/desktop-rpc-sessions.ts`, and
  `docs/desktop-rpc.md`). Findings:
  - `not_found` and `sessions_unavailable` are documented pre-execution switch refusals (`Nothing was
    switched`); `invalid_request` and `session_switching` are already pre-execution protocol refusals.
    `desktopErrorFromRemote` now classifies `not_found` and `sessions_unavailable` as `not-sent`
    while preserving `remote_error` + original `remoteCode` + capabilities; `internal_error` and
    unknown remote codes stay `unknown`, so potentially partial switches are never `not-sent`.
  - Upstream explicitly documents that a replacement-session event may precede the switch response
    (`docs/desktop-rpc.md` switch_session: "an event of the new session may precede it"). The
    assumption that no replacement events can arrive before the response was rejected.
  - Added `session_switch_attempt` (`pending`/`closed`) as the minimal attempt marker and the Desktop
    client now publishes all stream observations synchronously in processing order through
    `subscribeSync` into the desktop bridge. An event before the response follows the pending
    attempt marker; a later event in the same widget record follows the terminal boundary; failed,
    cancelled, no-op, pre-execution, and prompt-rejected attempts close without leaving a pending
    marker. Known refusals produce no `session_switched` boundary or Desktop reset.
  - Added regression tests for pre-response event ordering, same-widget-record ordering, confirmed
    and unknown outcomes, explicit no-op/cancellation, known pre-execution failures (`not_found`,
    `sessions_unavailable`, `invalid_request`, `session_switching`), prompt rejection, timeout, and
    transport failure. Updated README, architecture, and event-type documentation.
  - Verification: `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (651/651 in 37
    files), `pnpm build`, and `npx fallow audit` (exit 0, no introduced issues in 9 changed files)
    all green.
