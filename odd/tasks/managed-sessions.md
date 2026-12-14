# gentle-mcp Wave 1 managed sessions

Issue #3 of roadmap #14: build the session manager and workspace lifecycle on top of the Wave 1
transport. Code and tests only for the session registry and workspace policy, plus the
documentation that stops describing `src/sessions/` and the compat gate at session creation as
planned.

## Specs

### Issue scope (verbatim, issue #3)

- **S1** — "Create a session manager that creates, retrieves, lists, and closes managed Gentle Shell sessions."
- **S2** — "Each session owns exactly one process transport, working directory, lifecycle state, timestamps, and event subscriptions."
- **S3** — "Support configurable maximum sessions and safe defaults; reject duplicate/conflicting workspace sessions unless an explicit policy allows them."
- **S4** — "Define session states such as starting, ready, busy, waiting_for_input, stopping, stopped, and failed (derive rather than blindly mutate when possible)."
- **S5** — "Persist no session/process secrets by default. Keep runtime state in memory for the initial release."
- **S6** — "Reconcile process exit and session cleanup; make shutdown idempotent."
- **S7** — "Prevent path traversal and validate workspace paths against configured allowed roots when the server is configured with workspace restrictions."
- **S8** — "Expose stable session IDs to MCP clients; never expose raw OS process IDs as identity."

### Issue tests and acceptance (verbatim, issue #3)

- **S9** — "Create/list/get/close sessions."
- **S10** — "Concurrent session creation for same workspace."
- **S11** — "Process crash reconciliation."
- **S12** — "Server shutdown with multiple sessions."
- **S13** — "Workspace path allowlist and canonicalization."
- **S14** — "Multiple independent workspaces can be controlled without crossing events or responses."
- **S15** — "Session close terminates only that session's child process."
- **S16** — "Process failures update session state and notify waiters."
- **S17** — "Workspace access policy is enforced before process launch."

### Frozen rules from docs/ (verbatim)

- **S18** — "One long-lived child per managed session (S5). A session starts its child once, on session creation, and reuses that child for every subsequent MCP call that targets the session." (`docs/architecture.md:143`)
- **S19** — "The child's working directory is the canonical workspace root of its session." (`docs/architecture.md:152`)
- **S20** — "`stopped` and `failed` are terminal for a session record. A later start creates a **new** session id with a new lifecycle token; an old id is never revived and never rebound to a new child." (`docs/architecture.md:200`)
- **S21** — "The child pid alone is **not** session identity" and "the server MUST NOT attach to, signal, or adopt a process it did not spawn in the current process lifetime." (`docs/architecture.md:210`, `:220`)
- **S22** — "A session is identified by a server-minted opaque `sessionId`, bound at creation to" workspace root, child pid, lifecycle token, and compat verdict (`docs/architecture.md:204`).
- **S23** — "Wiring the probe at startup and again before each session's child is spawned is `planned (#3)`; the verdict then becomes part of the status snapshot." (`docs/architecture.md:566`) and "A failed probe NEVER degrades into optimistic behaviour: no session is started" (`docs/architecture.md:558`).
- **S24** — "The roots are read and validated at startup. Each MUST be an absolute path and MUST resolve via `realpath`. A root that does not resolve is a startup configuration failure, not a warning." (`docs/security.md:167`)
- **S25** — "An empty or unset allow-list means **no** workspace may be opened. The server fails closed and reports a configuration error" (`docs/security.md:168`).
- **S26** — "The requested path MUST resolve via `realpath`, and the resolved path MUST equal an allowed root or be its descendant, compared on path-segment boundaries rather than by string prefix. Symlinks are therefore resolved before the containment check" (`docs/security.md:171`).
- **S27** — "The checks are repeated for every path-bearing parameter and at every session creation. A resolved-path verdict is not cached across filesystem changes." (`docs/security.md:173`)
- **S28** — "In the initial release a workspace directory MUST already exist. The server does not create it, clone it, or repair it." (`docs/security.md:174`)
- **S29** — "A session's failure does not silently promote another session's child into its place." (`docs/security.md:184`)
- **S30** — "The session manager is the only component allowed to create or destroy children. Tools request session operations; they never call `spawn` or signal a pid themselves." (`docs/architecture.md:155`)
- **S31** — "Unbounded queues are forbidden." (`docs/architecture.md:337`)

## Locked decisions (parent-owned, not open)

- **D1 — State vocabulary is the architecture table, not the issue's example list.** S4 offers
  states "such as" a set that mixes session and dialog concerns. `docs/architecture.md` §4.2 is the
  locked lifecycle table, so the session exposes exactly `starting | ready | busy | idle | draining
  | stopped | failed`, derived from the transport (`starting` before spawn evidence, `draining` from
  the transport's shutdown cascade, `stopped`/`failed` from the observed exit). `stopping` is
  `draining`; `waiting_for_input` has no Wave-1 evidence — the pending-dialog table is #6/#7 — and
  emitting it would be an inference, so it is deliberately not emitted and the feature document
  records that instead.
- **D2 — Session state is derived, never assigned by the manager.** `session.state` reads the
  transport's state; the session adds only observed timestamps, the terminal latch, and the waiters
  that the terminal transition resolves. No manager call sets a state to make a test or a tool
  happy.
- **D3 — Default maximum sessions is 8.** S3 asks for a bound and a safe default; each child is a
  full Pi runtime with provider credentials, so the default is small, explicit, and configurable.
  Terminal records do not count against it (S12 must be able to shut down more than the live
  maximum over a process lifetime).
- **D4 — The allow-list fails closed, exactly as S25 requires.** `SessionManager.open()` refuses an
  empty root list with `workspace_root_required` rather than defaulting to the cwd or the home
  directory. Roots are canonicalized once at open (S24) and requested paths are canonicalized on
  every single call (S27), never cached.
- **D5 — Duplicate workspaces are rejected by default, concurrent creation included.** S3 allows an
  explicit policy; `allowSharedWorkspace: true` is that policy and it is opt-in. Without it, a live
  session or an in-flight creation for the same canonical root yields `workspace_in_use`, and the
  second caller never spawns a child (S14, S17). The reservation is released on every path,
  including failure, so one rejected attempt cannot lock a workspace out.
- **D6 — Creation failure leaves no session record.** `create()` throws a typed `SessionError`; a
  failed probe or a failed spawn produces no registry entry, because S16's waiters and S20's
  terminal records describe sessions that existed. A partially started child is shut down through
  the transport cascade before the error is returned (S6, S30).
- **D7 — The manager does not assemble the child environment.** `docs/security.md` §5.4 makes the
  environment allow-list #11's deliverable, so `SessionManagerOptions.transport` cannot carry
  `env`: the caller of `SessionManager.open()` may not smuggle an environment through this layer.
  The transport keeps forcing `GENTLE_SHELL_INTERACTIVE_HOST=1` as #2 shipped it.
- **D8 — The compat gate is injected but on by default.** S23 requires the probe before every
  spawn. The default probe is a real bounded `gentle-shell --version --json` execution
  (`src/sessions/version-probe.ts`); tests inject a probe so they never need a real binary, and
  `requireCompatibleShell: false` exists only for a caller that has already gated the version
  itself. An incompatible or unknown verdict is `shell_incompatible`; a probe that could not run is
  `shell_probe_failed`; neither starts a child.
- **D9 — Per-session event subscriptions reuse the transport's bounded fan-out.** The session
  forwards `TransportEvent`s tagged with `sessionId` through `Subscribers`, so S31 holds per
  session, a throwing subscriber cannot affect the child or another session, and drops are counted
  and visible in the snapshot. Sequence numbers, retention, and cursors stay with `src/events/`
  (#7).
- **D10 — Terminal records are retained for the server process lifetime.** S20 forbids reviving an
  id and S5 forbids persisting state; keeping the record lets a client learn why a session ended.
  Nothing is written to disk, and a restart starts from an empty registry (S21).
- **D11 — The module is a library, not wired into the binary.** Like #2, `src/index.ts` still
  registers zero tools: the MCP surface that creates and lists sessions is #8. `SessionManager.open()`
  is the composition boundary that #8 calls, and it is where S24/S25 are enforced.
- **D12 — No RPC semantics.** The session hands out its transport handle for frame writes (`#4`
  owns correlation and commands) and owns only start, state, timestamps, subscriptions, and the
  shutdown cascade. It never interprets a command, a record, or a task state (S2).

## Tasks

- T1 `odd/tasks/managed-sessions.md` + Engram mirror + todo list — S1–S31 — parent — commit e920a00
- T2 `src/sessions/errors.ts`, `src/sessions/workspace.ts` + `test/workspace.test.ts` — S7, S13, S17, S24–S28 — parent (inline), test-first — commit cf45da5
- T3 `src/sessions/version-probe.ts`, `test/fixtures/fake-version-probe.mjs` + `test/version-probe.test.ts` — S23 — parent (inline), test-first — commit 712e91c
- T4 `src/sessions/session.ts`, `src/sessions/manager.ts`, `src/sessions/index.ts` + `test/managed-sessions.test.ts` — S1–S6, S8–S12, S14–S16, S18–S22, S29–S31 — parent (inline), test-first — commits e55e8ef + 3e6d327
- T5 `README.md`, `docs/architecture.md`, `docs/security.md` status and behaviour rows for the shipped session plane — S1, S7, S23, S24–S26 — parent (delegated writer, context backstop) — commit 2b94ed5
- T6 verification (format, lint, typecheck, test, build) + this record — all — parent — evidence in L12
- T7 Judgment Day adversarial review: 2 blind judges, 2 scoped fix rounds — S6, S15, S16 — parent + `jd-fix-agent` — commit (this slice); ledger and rounds in L16

## Log

- L1 (user, verbatim): "Following the Roadmap(Issue #14), let's implement Issue #3"
- L2 (evidence): branch `issue-3`, no working-tree changes at start; `src/` holds `config.ts`,
  `compat.ts`, `index.ts`, `transport/`, matching roadmap #14's Wave 0 + Wave 1 (#2) state.
- L3 (decision, parent): the session states follow `docs/architecture.md` §4.2 rather than the
  issue's "such as" list — see D1. Recorded because S4 names `waiting_for_input`, which no Wave-1
  transport event can prove.
- L4 (decision, parent): duplicate-workspace rejection covers in-flight creation, not only live
  sessions — see D5. Recorded because S10 (concurrent creation for the same workspace) is only
  satisfied if the reservation is taken before the child is spawned.
- L5 (evidence, explorer): the transport exports `ProcessTransport` (`start`, `request`, `send`,
  `subscribe`, `shutdown`, `state`, `pid`, `exitInfo`, `pendingRequests`, `stderrTail`), the
  `ProcessState` union, and `Subscribers` with bounded, failure-isolated fan-out
  (`src/transport/process-transport.ts:252`, `:75`, `src/transport/subscribers.ts`). Correlation
  lives in `RequestCorrelator`, not in the transport; `src/compat.ts` exposes
  `checkCompatibility(text)` but has no probe runner (`src/compat.ts:292`).
- L6 (decision, parent): the probe runner lives in `src/sessions/version-probe.ts` and reuses the
  transport's `SpawnFunction` seam, so it is unit-testable without a real `gentle-shell` and can
  never use a shell (`docs/security.md` §5.3).
- L7 (decision, parent): D1 is honoured in code and in tests: `session.state` is the transport's
  state, and no test or manager path assigns `waiting_for_input`. Recorded because S4 names it and
  a reader of the issue alone would expect it.
- L8 (decision, parent): D5 is implemented as a counted per-workspace reservation plus a reserved
  slot counter, both claimed in one synchronous turn. A test proves the losing concurrent creation
  spawns nothing (spawn seam counted) and that `allowSharedWorkspace: true` permits two concurrent
  creations on one workspace — recorded because the first implementation refused those, which the
  policy must not do.
- L9 (decision, parent): the compat gate has no bypass. A `requireCompatibleShell: false` escape was
  planned in D8 and dropped: every spawn is gated, and tests inject a probe instead of disabling it.
- L10 (evidence, RED then GREEN): `test/workspace.test.ts` 21/21 (RED: module not found),
  `test/version-probe.test.ts` 9/9 (RED: module not found, then the missing executable bit was the
  only real failure), `test/managed-sessions.test.ts` 17/17 (RED: module not found). The probe
  fixture ships with mode 100755 like `test/fixtures/fake-rpc-child.mjs`.
- L11 (commit slice): T1 e920a00 (134), T2 cf45da5 (503), T3 712e91c (381), T4 e55e8ef (1 106) +
  3e6d327 (34, the shared describer), T5 2b94ed5 (131) — the six delivery commits; the two
  verification-follow-up commits are cd71ddc and aee7241 (L14). Total 2 255 authored lines across six
  commits — past the ~400-line slice. The overrun is concentrated in e55e8ef, where one registry
  module carries every acceptance criterion of the issue and splitting it would have separated one
  module's tests from its behaviour. Delivery shape (a single PR or chained slices) stays the
  human's decision at publish time; nothing was pushed.
- L12 (evidence, verification): `pnpm format:check` clean, `pnpm lint` no issues, `pnpm typecheck`
  clean, `pnpm test` 202 passed / 11 files, `pnpm build` emitted `dist/sessions/`. The suite count
  includes the 21 workspace, 9 probe, and 17 session tests added here.
- L13 (decision, parent): `docs/protocols.md` needed no change and T5 dropped it: it owns wire-level
  detail, and `grep -F 'planned (#3'` over `README.md` and `docs/` is empty after T5.
- L14 (verification, independent): `gentle-ai-verify` on `d3049b7..3361597` passed invariants 2, 3
  and 5 and named three coverage gaps, all fixed in `cd71ddc`: the `..` test used `join()`, which
  normalizes the traversal away, so a literal `${root}/../outside` is now exercised; no manager test
  proved that an *unknown* verdict blocks the spawn, so the real probe fixture now feeds one through
  the manager; and no test raced two concurrent creations for two workspaces against one free slot.
  The same review found the README and §11.3 describing the probe as unconditional, so both now name
  the `probe` seam and the absence of a bypass flag. Suite: 204 passed / 11 files.
- L15 (verification caveat, honest): the verifier reported that its command runs were rooted at the
  primary worktree rather than its scratch copy, so its `format:check`/`lint`/`typecheck`/`test`
  numbers are the same evidence recorded in L12 plus the follow-up re-run in `cd71ddc`, not a second
  independent execution. Nothing contradicts them, and no claim rests on the isolation.
- L16 (Judgment Day, parent + judges + jd-fix-agent): target `d3049b7..c363866` (tree
  `dde6310`). Two blind judges (`jd-judge-a`, `jd-judge-b`) produced 5 rows. Frozen ledger:
  **2 CRITICAL** — `JD-A-001` (create() could register a session after `#closeAll()` had
  snapshotted the registry, so `shutdown()` resolved with `sessions: 0` while that child came up
  `ready` and stayed alive) and `JD-A-002` (`close(id)` returned early for any terminal state, so a
  child left alive by critical-event overflow — `failed` with `exitInfo === null` — was never
  cascaded and kept working in the workspace) — plus **3 WARNING** (informational, no fix by
  protocol): `JD-A-003` the manager's `log` is not forwarded to the transport; `JD-A-004` the
  terminal latch ignores the `exit` event, which reproduces a `waitForTerminal()` hang under
  `transport.maxBufferedEvents: 1`; `JD-B-003` `session.transport` exposes `shutdown()`. Duplicates
  folded: `JD-B-001` = `JD-A-002`, `JD-B-002` = `JD-A-001`.
- L17 (Judgment Day, round 1 of 2): fix batch hash `bc24e99…` (post-probe and post-start closing
  checks; `close()` cascades whenever `exitInfo === null`). All three regressions were shown RED
  against the pre-fix manager before GREEN. Re-judgment: `JD-A-002` **verified** by both judges;
  `JD-A-001` split (`verified` / `corroborated`) and therefore survived, because the child could
  still start before its registration and shutdown never waited for it.
- L18 (Judgment Day, round 2 of 2): fix batch hash `f9dd34a…`. The session now registers in its
  `starting` state before `transport.start()`, `#closeAll()` closes and re-scans until nothing is
  left un-attempted, a creation transfers its reserved slot to the live session so `maxSessions`
  counts it exactly once, a failed start de-registers and shuts down, and a creation that loses the
  race re-checks the latch, closes the child (idempotent, added in controller review) and rejects
  `shutting_down` with no record. The fix agent had deleted the existing concurrent-limit
  regression; it was restored. Re-judgment: `JD-A-001` **verified** by both judges. Final
  verification: format:check, lint, typecheck, `pnpm test` 210/210 over 11 files, build — all green.
  Verdict: `JUDGMENT: APPROVED`. The three WARNING rows are carried forward as ordinary follow-up
  work, not delivery blockers.

