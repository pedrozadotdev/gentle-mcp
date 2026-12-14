# Event stream, wait operations, and task lifecycle

Issue #7 (Wave 3) of the Gentle MCP roadmap (#14). Delivers `src/events/`: a per-session ordered
event stream with local sequence numbers, a bounded non-lossy-silent ring, wait primitives, a
task/run lifecycle model that never invents a terminal state, and Desktop RPC sequence-gap recovery.

## Specs

### Event stream and ordering

- **S1** — "Provide a per-session ordered event stream with monotonically increasing local sequence
  numbers and event timestamps."
- **S2** — "Normalize transport events, Gentle Shell events, Desktop RPC events, dialog arrivals,
  process lifecycle changes, and task-control command outcomes."
- **S3** — "Order per session is preserved end to end. A sequence number is assigned once, at parse
  time, and is not reordered, collapsed, or renumbered." (architecture.md §6)
- **S4** — "Support bounded replay from a recent in-memory event buffer, with an explicit indication
  when a requested cursor is too old."

### Overflow, dialogs, and slow consumers

- **S5** — "Ensure slow consumers cannot block the child stdout reader; define overflow behavior and
  emit a gap/resync indication."
- **S6** — "A dialog request is never dropped. Dialog frames bypass the lossy ring and enter a
  reserved pending-dialog table" (architecture.md §6).
- **S7** — "Unbounded queues are forbidden." and "Overflow is explicit. When the ring is full, the
  oldest events are dropped and a loss record carrying the dropped sequence range and count is
  emitted on the same stream, counted in the snapshot, and surfaced to any waiter that depended on
  the lost range." (architecture.md §6)

### Wait operations

- **S8** — "Implement wait-for-event with timeout and optional event filters; return immediately for
  already-pending matching conditions."
- **S9** — "External controller can wait for completion, progress, dialog arrival, or process
  failure without busy polling."
- **S10** — "Timeout and cancellation." Aborting a wait cancels only the observation; it "does not
  abort the Gentle Shell task, and the server MUST NOT report that it did" (architecture.md §8.2).

### Task and run lifecycle

- **S11** — "Define task/run lifecycle observations such as accepted, started, progress,
  waiting_for_input, completed, aborted, failed, and process_exited only where evidence supports the
  state."
- **S12** — "Do not invent a terminal state from an absent event. Preserve unknown/indeterminate
  states." and "A missing completion signal is reported as unknown rather than success."
- **S13** — "Prompt acceptance is never misrepresented as task completion." (roadmap #14) A
  child-reported `idle` state is not proof that a task completed.

### Desktop RPC sequence recovery

- **S14** — "Integrate Desktop RPC sequence tracking and request a fresh snapshot when event
  sequence gaps are detected."
- **S15** — "Capability discovery gates optional Desktop RPC features." (roadmap #14) A session whose
  capabilities do not advertise `get_snapshot` reports the gap and no resync was possible; it never
  pretends the gap was closed.

### Documentation

- **S16** — "Event stream behavior under overflow/reconnect is documented." (issue #7 acceptance
  criteria) `docs/architecture.md` §6 and `docs/protocols.md` own that description after this change.

## Locked decisions (parent-owned, not open)

- **D1 — Pull-based consumers, no per-consumer queue.** Publishing appends to one bounded ring and
  resolves waiter promises; it never calls consumer code. A slow consumer therefore cannot exert
  backpressure on the child reader (S5) because it owns no queue in this process. This is why the
  module has no `subscribe()` push surface: reading by cursor plus `wait()` covers S8/S9.
- **D2 — Sequence numbers are assigned by this module, once, at publish time.** The transport keeps
  no sequence; the transport event has no local ordering field (`transport/process-transport.ts`
  `TransportEvent`). One stream instance represents one session incarnation, so a new session id
  always starts at 1.
- **D3 — Dialog events are protected from ring eviction, not stored in a second structure.** The
  stream keeps ordering intact for dialogs (S3) and never discards a dialog request to make room for
  ordinary events (S6). Protection covers the oldest `maxProtectedDialogs` dialog events; beyond that
  the ring stays bounded by evicting the oldest event and reporting critical loss explicitly.
- **D4 — No invented Gentle Shell event vocabulary.** Completion and abort are recorded only from a
  child record type that the protocol documentation defines. No documented completion record type
  exists in this repository's supported contract, so the shipped derivation never reports
  `completed` or `aborted`; it reports `unknown` and the acceptance test asserts exactly that
  (S12/S13). The dialog answer/retirement transport belongs to issue #6.
- **D5 — `stderr` is not a stream event kind.** Child diagnostics stay on the diagnostics plane
  (architecture.md §5); the stream carries protocol-plane observations only.
- **D6 — Bounds live in the stream's options with shipped defaults; configuration wiring is #11.**
  This mirrors how `src/transport/` takes every bound as a constructor option.

## Tasks

- T1 `src/events/types.ts`, `src/events/errors.ts`, `src/events/ring.ts`, `src/events/stream.ts`,
  `src/events/wait.ts` — S1, S3, S4, S5, S7, S8, S9, S10 — commit cf9174e
- T2 `test/event-stream.test.ts`, `test/event-wait.test.ts` (31 tests) — S1, S3, S4, S5, S6, S7,
  S8, S9, S10 — commit cf9174e
- T3 `src/events/lifecycle.ts`, `src/events/normalize.ts`, `src/events/attach.ts` — S2, S11, S12,
  S13 — commit 764c1be
- T4 `src/events/wait.ts` — S8, S9, S10 — commit cf9174e
- T5 `src/events/desktop-sync.ts` — S14, S15 — commit 8735711
- T6 `src/events/index.ts` — S1, S2 — commit 39f232e
- T7 `test/event-lifecycle.test.ts` (18 tests), `test/desktop-sync.test.ts` (8 tests) — S8-S15 —
  commits 764c1be, 8735711
- T8 `docs/architecture.md`, `docs/protocols.md` — S16 — commit 472a936
- T9 `test/event-stream.test.ts`, `test/event-wait.test.ts` — S1, S3-S10 — commit cf9174e
- T10 Judgment Day round 1 — `src/events/*`, four test files, docs — S4, S6, S7, S8, S11-S15 —
  commits 79be8bd (severe batch), 12ecec2 (hardening), 83eaa01 (docs alignment)

## Judgment Day ledger

Target frozen at `472a936` (branch `issue-7`), baseline `main` `46e788d`. Two blind judges
(`jd-judge-a`, `jd-judge-b`) swept the same tree with the same criteria and produced 22 candidate
rows. Severity is theirs; nothing was renamed to obtain fix admission.

### Severe rows (fix batch authorized)

| ID         | Severity | Location                | Claim                                                                                                                              |
| ---------- | -------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `JD-A-001` | BLOCKER  | `src/events/wait.ts:49` | A protected dialog at the ring head hid every loss behind it: `read` reported `truncated: false` and `lost: []` for 64 dropped events. |
| `JD-A-002` | CRITICAL | `src/events/normalize.ts:88` | Every `extension_ui_request` became a blocking dialog, so `setWidget`/`notify` published `dialog_requested` and `waiting_for_input`. |
| `JD-A-003` | CRITICAL | `src/events/stream.ts:394` | An evicted `dialog_retired` resurrected its still-retained request in the pending set, so a controller could re-ask an answered dialog. |

Frozen ledger SHA-256 (round 1): `6d124b8aa7ccc70efa123b568e4a7128886af27c422c5a54025b023d62213a1a`.
Fix batch: commit 79be8bd, nine authorized files, plus regression tests for all three.

### Informational rows (never schedule fixes)

One-time rows, kept for the record. The corroborated ones were later addressed as ordinary
in-scope hardening, not as a Judgment Day fix batch:

- `JD-A-004`/`JD-B-006` — a dialog evicted beyond the protection quota was counted as non-critical.
- `JD-A-005` — a matched wait reported the match's sequence as its cursor, so resuming from it
  skipped the events the wait did not match.
- `JD-A-006` — `wait` defaulted `since` to `lastSeq`, so `dialog_pending` could not see a dialog
  that was already held.
- `JD-A-007` — `applied` was published for a snapshot carrying no `seq`.
- `JD-A-008`/`JD-B-007` — `capabilities_unavailable` was reported as `unsupported`.
- `JD-A-009` — `attachSessionEvents` owned a private tracker while `publishCommandResult` took an
  optional one, so an accepted prompt could produce no task observation at all.
- `JD-A-010`/`JD-A-011` — `docs/architecture.md` §6 still described the pre-implementation design.
- `JD-B-001` — the stream accepts any task payload; the evidence-safe path is `trackTask`.
- `JD-B-005` — a batched eviction collapsed to one min–max range across retained events.
- `JD-B-008` — a timeout above `2_147_483_647` ms is clamped by Node to 1 ms.
- `JD-A-012` — `#stamp` overwrites a payload field named `seq`/`at`; the payload union has none.
- `JD-A-013` — `src/events/` imports the `DesktopRpcError` value; the documented dependency rule
  says "desktop types".
- `JD-A-014` — two runtime assertions only re-state that `tsc` accepted a type.

## Adversarial hardening pass (PR #21)

A second adversarial pass ran on `19e1a34` across six areas: loss-history expiration, task
lifecycle and process exit, run identity and isolation, Desktop RPC recovery, dialog/overflow
semantics, and final verification. Four defects were confirmed with failing tests before their fix;
the rest of the areas were verified and pinned by new regression tests.

| ID    | Severity | Finding                                                                                                                                                                             | Resolution                                                                                                                                                                                                 |
| ----- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H-1   | CRITICAL | The loss history keeps 32 ranges; a 33rd distinct range shifted the oldest out, so a caller whose cursor predated it received a `lost` list with no signal that it was incomplete — an apparently complete replay after real loss. | `#forgottenThrough` latches the highest forgotten sequence; `status().lossesComplete`/`lossesFrom`, `page.lostComplete`, `wait().lostComplete` and a third `truncated` disjunct report it. `dropped` stays exact. |
| H-2   | CRITICAL | `DesktopRpcClient.resync()` emits `desync_settled` before its promise settles, and the bridge reset the attempt budget on every settle — so a session answering `{seq:null}` received a fresh budget each time and the "bounded" recovery was unbounded. | The settle resets the budget only when it answers no attempt of this bridge (`#running` is false); the attempt's own outcome decides otherwise. Bounds and capability mapping unchanged.                      |
| H-3   | CRITICAL | A `queued` prompt acceptance minted a new run id and reset a `running` observation back to `accepted`, splitting one turn across two identities and losing the run that was working. | `taskEvidenceForCommand` projects `{ kind: 'prompt', startsRun: disposition !== 'queued' }`; `publishCommandResult` still publishes the `command` event and only moves the task model for a run-starting acceptance. |
| H-4   | WARNING  | `fallbackRuns` was a module-scoped counter used when evidence carried no sequence, so two streams shared mutable task identity and a "pure" reducer was not pure.                     | The counter is gone: `applyTaskEvidence` requires `seq: number` and names runs `run-<seq>`; `trackTask` supplies the stream's newest assigned sequence when its caller has none.                             |

Verified without a defect, and now pinned by tests: exit code 0, a non-zero exit, and a signalled
exit all stay `process_exited` and never `completed`; `failed`/`desync` stay `failed`; exit after
an accepted prompt keeps the prompt's run id; late or repeated evidence publishes nothing and never
reopens a terminal run; Desktop recovery is single-flight, coalesces one follow-up, re-uses
recovered state, leaves a gap unresolved when the request fails, and publishes nothing after detach
or stream closure; protected dialogs survive ordinary overflow; a dialog lost beyond the quota is
a critical loss that leaves the pending set and matches no dialog wait; retired dialogs do not
reappear; `lost` never spans a retained event.

Regression tests added: loss history (`test/event-stream.test.ts` 5, `test/event-wait.test.ts` 3),
lifecycle and identity (`test/event-lifecycle.test.ts` 8), dialog-loss recognition (1), Desktop
recovery properties (`test/desktop-sync.test.ts` 8). `pnpm vitest run` at the tip: 22 files,
422 tests.

Remaining limitations, deliberate and documented: `status().losses` keeps 32 ranges, so once
`lossesComplete` is false the size of a forgotten gap is unknowable while `dropped` stays exact; a
`queued` acceptance whose run is not open in this tracker (a bridge attached mid-turn) records its
`command` event but does not move the task model, because the disposition proves an append, not a
start; run identity is `run-<seq>`, so a caller that supplies a synthetic sequence gets a synthetic
id, which is the caller's contract to keep honest.

## Second adversarial review (PR #21)

Two remaining P1 defects were confirmed by failing tests and fixed without changing the
architecture.

| ID   | Severity | Root cause                                                                                                                                                                                                                                             | Resolution                                                                                                                                                                                                                                       |
| ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1-1 | P1       | `#recordLoss` assumed loss ranges arrive in sequence order. Protected dialogs can be evicted *after* newer records (the ring skips them, then must take one when nothing else is left), so a lower-sequence range arrived last: merging only looked at the last entry, `shift()` dropped the earliest *inserted* range rather than the lowest sequence, `#forgottenThrough` was assigned that range's `to` and could move backwards, `lossesFrom` named the wrong range, and `lostWithin` preserved storage order. | `#losses` is inserted at its sequence position and merged only with immediate neighbours that are contiguous and of equal critical weight; expiration removes the range with the lowest `from` and latches `#forgottenThrough = max(previous, removed.to)`; `lossesFrom` is the earliest remembered sequence range; `lostWithin` sorts defensively. Counters, bounds and public behaviour otherwise unchanged. |
| P1-2 | P1       | `applyTaskEvidence` mapped every `prompt_accepted` to a fresh non-terminal run. A command result that settles after the child exited or after the session failed therefore replaced a terminal observation with a run that appears to be working, and there was no session-terminal predicate at all. | Added `isSessionTerminalState` (`process_exited`, `failed`) and a guard in `prompt_accepted` that returns `null`, preserving the run id, the state and `terminal`. `completed`/`aborted` stay task-terminal only, so a live session still starts a new run. The bridge still publishes the late `command` event; no `task` transition is published. |

Regression tests added: `test/event-stream.test.ts` 28 (+5: ordering and `lossesFrom`, monotone
forgotten boundary, inside/outside the forgotten region, out-of-order eviction with a protected
dialog taken last, the extended overrun that makes cursor 40 itself incomplete, and a merge with
both neighbours when the middle protected dialog is evicted after the ranges around it),
`test/event-wait.test.ts` 27 (+2: ordered `lost` across the boundary, cursor 40 incomplete once
the region passes it), `test/event-lifecycle.test.ts` 35 (+6: late acceptance after exit and after
failure, `handled`/`queued` variants, task-terminal states still opening a run, the predicate
vocabulary, and the reducer-level decline). Events-plane total: 109 tests; repository total: 435.

A range recorded inside a region the history already declared forgotten is absorbed into the
boundary instead of being retained, so `lossesFrom` can never report a sequence the flags call
unknowable; its events stay counted in `dropped`/`droppedCritical`. An independent verifier
confirmed the ordering, merge, bound, monotonicity, completeness and lifecycle fixes and could not
reproduce that edge with a seeded search.

## Third adversarial review (PR #21)

| ID   | Severity | Root cause                                                                                                                                                                                                                                                                                | Resolution                                                                                                                                                                                                                                                                                                    |
| ---- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2-1 | P2       | Every `LossRange` produced by one eviction wave inherited the wave's `critical` flag, so a protected dialog taken together with unrelated ordinary records classified those records as dialog losses; `droppedCritical` over-counted and no consumer could tell which range held the dialog. | `RingEviction` no longer carries a criticality flag at all. Each contiguous run is classified from its own members (`isDialogEvent`), so a dialog is critical and a record is not. Every protected-slot loss is a dialog by construction, so no critical loss can be missed. |
| P2-2 | P2       | The same leak happened one level down: `lossRanges` merged contiguous events and ORed their classification, and `#mergeNeighbours` merged contiguous ranges without comparing classification. A record touching a dialog range became critical.                                                                                        | A run and a merge require the same classification as well as contiguity, so dialog runs and ordinary runs never join. `droppedCritical` now counts exactly the dialog events dropped. |
| P3   | P3       | `docs/architecture.md` §3 carried two contradictory `src/events/` rules: an older one allowing `transport` only and forbidding `rpc`, and the one this feature added allowing `rpc` types and the `desktop` error value.                                                                   | One authoritative bullet states the actual imports (`transport`, `rpc` types, `desktop` event and error contract with the `DesktopRpcError` value for `instanceof`), the prohibitions (`sessions`, `tools`, `index`, `config`), and why the `sessions` prohibition is load-bearing: `src/sessions/` imports `src/events/`, so the reverse edge would close a cycle. |

Regression tests added (`test/event-stream.test.ts` 32, +4): a mixed eviction wave that takes an
ordinary record and a protected dialog reports one critical range and one ordinary range with
`dropped: 2`, `droppedCritical: 1`; a retirement sharing a wave with an ordinary record keeps its
critical classification while the record stays ordinary; two dialog runs separated by a dropped
record never merge across it; a request, its retirement and a record in one wave become one
critical range and one ordinary range. The out-of-order dialog test now asserts that the dialog
range stays separate from the record ranges it would otherwise have absorbed.

An independent read-only verifier confirmed the classification, the counters, the monotone forgotten
boundary, the consolidated dependency rule and the `sessions → events` acyclicity with its own
probes. It also found one narrow pre-existing edge: `EventRing.push` into a full ring evicted the
oldest slot defensively, so a caller that skipped `reserve` could drop a protected dialog without
that loss reaching the history. The ring now refuses an unreserved push with a typed error instead
of evicting silently; the stream always reserves, so the guard is a boundary, not a behaviour
change. Events-plane total: 113 tests; repository total: 500.

## Log

- L1 (user, request): "Following the Roadmap(Issue #14), let's implement Issue #7. When
  implemented run a Judgement Day Adversarial Review."
- L2 (orchestrator, evidence): issue #7 is Wave 3 and depends on Waves 1-2. `src/transport/`,
  `src/sessions/`, `src/rpc/`, and `src/desktop/` are shipped; `src/events/` does not exist. The
  transport already has a bounded, failure-isolated fan-out (`src/transport/subscribers.ts`), the
  session preserves per-session order (`SessionEvent`), the Desktop client tracks `session_snapshot`
  sequence with `sequence_gap` verdicts and a public `resync()`, and `src/rpc/` reports acceptance
  (`CommandState`), never completion.
- L3 (orchestrator, evidence): no documented child record marks prompt/turn completion or abort.
  `docs/protocols.md` §3.3 says only that task state "must be derived from later events and
  snapshots", and no `agent_end`/`turn_end`/`done` type is recognized anywhere in `src/`; the
  Desktop event list is `config_changed`, `session_snapshot`, `telemetry_changed`. D4 therefore
  stands as written: the shipped derivation cannot produce `completed` or `aborted`.
- L4 (orchestrator, decision): a dropped range is not stored as its own event. Storing loss
  markers consumed ring capacity, halved the effective history, and made a cursor skip sequence
  numbers that carried no observation. Loss is instead carried as structured `LossRange` data on
  every page, status, and wait result (`truncated`, `lost`, `status.losses`, `cursor_lost`), which
  keeps `dropped + retained = assigned` checkable and keeps cursors observation-only. S7's "loss
  record" requirement is satisfied by that data; this supersedes the earlier marker design.
- L5 (orchestrator, decision): `dialog_overflow` was dropped from the event vocabulary. Dialog
  protection makes it unreachable — a dialog that cannot be protected is evicted as a critical
  loss range, which is already reported. Keeping an unreachable kind would document a state the
  code cannot produce.
- L6 (evidence): the slices are cf9174e (stream + waits, 31 tests), 764c1be (lifecycle,
  normalization, attach, 18 tests), 8735711 (Desktop gap recovery, 8 tests), 39f232e (barrel),
  472a936 (docs, this document). `pnpm typecheck`, `pnpm lint`, and `pnpm vitest run` are green at
  the tip: 22 test files, 383 tests. The whole feature is 3861 authored changed lines across six
  commits, so the review slice boundary is the commit boundary above; publishing shape is the
  user's decision.
- L7 (orchestrator, defect found and fixed): the `desktop_resync` payload first carried its
  snapshot baseline in a field named `seq`, which the stream overwrote with its own local sequence
  stamp. The field is now `snapshotSeq`, so an event carries both numbers without ambiguity, and
  `test/desktop-sync.test.ts` asserts them side by side.
- L8 (Judgment Day, round 1): two blind judges swept `472a936`; 22 candidate rows, 3 severe
  (`JD-A-001` BLOCKER, `JD-A-002` CRITICAL, `JD-A-003` CRITICAL). Fix batch dispatched as
  `jd-fix-agent` round 1 of 2 against the frozen digest above, applied in commit 79be8bd, and
  verified locally (`typecheck`, `lint`, `prettier --check`, 389 tests). Judge B independently
  corroborated all three mechanisms.
- L9 (orchestrator, decision): the 19 non-severe rows are informational under the Judgment Day
  contract and never schedule a fix batch. The corroborated defects among them are fixed as
  ordinary in-scope hardening of a module this feature owns, with their own tests, and are listed
  in the ledger above so the record separates the two batches.
- L10 (evidence, hardening): commit 12ecec2 fixes the corroborated non-severe rows — one
  `LossRange` per contiguous drop, critical loss for a dialog evicted beyond the quota, a wait that
  reports the caller's cursor, `dialog_pending` defaulting to the start of retained history, a
  timeout bound, a stream-owned task observation (`trackTask`), and resync outcomes that separate
  `applied`, `unsupported_method`, a snapshot without a `seq`, and a local
  `capabilities_unavailable` refusal. Commit 83eaa01 aligns `docs/architecture.md` §3/§6 and
  `docs/protocols.md` §5.4 with the shipped behaviour. Checks at the tip: `pnpm typecheck`,
  `pnpm lint`, `prettier --check .` clean; `pnpm vitest run` → 22 files, 399 tests.
- L11 (Judgment Day, round 1 re-judgment): scoped re-judgment dispatched against HEAD 83eaa01 for
  the three frozen severe IDs only, with the fix diff `git diff 472a936..HEAD`; both judges resolve
  each ID as verified, corroborated, or regression. Round two exists if any ID survives.
- L12 (Judgment Day, terminal): both judges independently resolved every frozen severe ID
  `verified` (`JD-A-001`, `JD-A-002`, `JD-A-003`), so no severe row survived round one and no
  second round exists. Final verification at `83eaa01`: `pnpm typecheck`, `pnpm lint`,
  `prettier --check .` clean, `pnpm vitest run` → 22 files, 399 tests passed. Terminal judgment:
  `JUDGMENT: APPROVED`. The judgment creates no delivery authority: push, pull request, and merge
  remain the user's decisions.
- L13 (user, delivery): PR #21 opened from `issue-7` against `main` with `Closes #7. Refs #14`. CI
  (`node 22`, `node 24`: format, lint, typecheck, test, build) passed on run 49331419670.
- L14 (adversarial pass, PR #21): four defects confirmed and fixed (H-1 loss-metadata
  completeness, H-2 defeatable recovery bound, H-3 queued prompt replacing the open run, H-4 shared
  run-identity counter), each with a failing test first; five areas verified and pinned. Findings,
  resolutions, and limitations are in the "Adversarial hardening pass" section above.
- L15 (evidence): `pnpm format:check` clean, `pnpm lint` clean, `pnpm typecheck` clean,
  `pnpm build` clean, `pnpm test` → 22 files, 422 tests passed.
- L16 (second adversarial review, PR #21): two P1 defects confirmed and fixed — loss ranges
  assumed sequence-ordered arrival (P1-1) and a late accepted prompt reopening a session that had
  exited or failed (P1-2). Both reproduced RED first. See "Second adversarial review" above.
- L17 (evidence): `pnpm format:check` clean, `pnpm lint` clean, `pnpm typecheck` clean,
  `pnpm build` clean, `pnpm test` → 22 files, 435 tests passed (events plane 109).
- L18 (verification): an independent read-only verifier re-reviewed both P1 fixes. It returned
  `verified` on ordering, both-neighbour merging, bounds, monotone boundary, `lostWithin` order,
  conservative completeness flags, exact counters, the session-terminal vocabulary, the late
  acceptance after exit and after failure, preserved terminal identity, the retained `command`
  event, and task-terminal states still opening a run; the single `uncertain` item was the
  documented `lossesFrom` dip, which is now absorbed into the boundary and pinned by the merge
  test it proposed. No blocker was found.
- L19 (integration): `main` advanced with #6's headless dialog plane, which added its own files
  under `src/events/`, so this branch was merged with `main` (83a165c) instead of rebased. Three
  conflicts were resolved by composition, not by picking a side: `errors.ts` keeps `DialogError` and
  `EventsError` side by side, `index.ts` exports both halves of the plane, and
  `docs/architecture.md` states the dialog table/deadline rules and the stream ring/loss rules
  together. The duplicated fire-and-forget method list was deleted: `normalize.ts` imports
  `FIRE_AND_FORGET_METHODS` and `isUiRequestRecord` from `dialog-frame.ts`, so the two planes share
  one vocabulary. Presence of dialogs as a first-class plane does not change D4: the stream still
  derives no completion or abort signal.
- L20 (evidence): after the merge, `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and
  `pnpm build` are clean, and `pnpm test` → 25 files, 496 tests (109 events-plane tests from this
  feature, 61 dialog-plane tests from #6, the rest pre-existing).
- L21 (third adversarial review, PR #21): loss criticality was applied per eviction wave instead of
  per lost event, both in `#recordEviction` and in the run/merge helpers, so ordinary records could
  be reported as dialog losses. Classification is now per run from the event kind, the ring carries
  no criticality flag, and a merge requires equal classification. The dependency rules in
  `docs/architecture.md` §3 were consolidated into one authoritative statement after an older bullet
  still claimed `src/events/` may import `transport` only.
- L22 (evidence): `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build` clean;
  `pnpm test` → 25 files, 498 tests.
- L23 (third review, verification): the independent verifier returned `verified` on per-run
  classification, absence of a batch flag, weight-aware merging, exact counters, protected-slot
  criticality through the stream path, the forgotten boundary, the single dependency rule and the
  acyclic `sessions → events` edge. It flagged the one unreserved-push path, now closed by a typed
  refusal, and could not run Vitest in its isolated scratch tree (it checks it is not writing into
  shared dependencies); the suite was run by the parent instead.
- L24 (evidence): `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build` clean;
  `pnpm test` → 25 files, 500 tests.
- L3 (orchestrator, decision): dialog answer transport stays out of scope (#6, parallel workstream).
  The stream observes dialog arrivals and exposes them as protected events plus a `dialog_pending`
  wait target, so acceptance criterion "wait for dialog arrival" is met without inventing a pending
  answer table that #6 owns.
