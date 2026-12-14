# gentle-mcp Wave 3 headless UI dialogs

Issue #6 of roadmap #14: make Gentle Shell's `ask_user_question` / `ask_user_choice` dialogs answerable by the external bot over Pi RPC, without a terminal or TUI.

## Specs

### Issue scope (verbatim, issue #6)

- **S1** — "Parse incoming UI requests and keep pending dialogs keyed by their opaque UI request `id`."
- **S2** — "Preserve dialog kind, title, message, options, input prompt, default/initial value, multi-select behavior, and any metadata returned by Gentle Shell."
- **S3** — "Associate a dialog with the active tool call/question context when the feed/snapshot exposes it, but do not require that enrichment for basic handling."
- **S4** — "Expose a list of pending dialogs and a detail view for one dialog."
- **S5** — "Implement one-time dialog response through `extension_ui_response`, using the exact shape required by Pi RPC: select/input: `{type:\"extension_ui_response\", id, value}`; confirm: `{type:\"extension_ui_response\", id, confirmed:boolean}`; cancel: `{type:\"extension_ui_response\", id, cancelled:true}`"
- **S6** — "Validate dialog existence, session ownership, expiry, and one-time consumption before sending a response."
- **S7** — "Support select, input, confirm, and cancel where the incoming request advertises them."
- **S8** — "Support multi-select flows where Gentle Shell emits a sequence of select requests; do not assume one UI request represents the whole question batch."
- **S9** — "Maintain a bounded event queue and ensure the external bot can wait for a new dialog without polling aggressively."
- **S10** — "Preserve provider choice labels and metadata without fabricating opaque provider tokens; Gentle Shell performs mapping from the selected label to its internal option value."
- **S11** — "Report expired/consumed dialogs clearly and avoid silently answering a different/new dialog."

### Issue tests (verbatim, issue #6)

- **S12** — "select and input round trips."
- **S13** — "confirm/cancel response shapes."
- **S14** — "multi-question/multi-select sequences."
- **S15** — "duplicate/late response rejection."
- **S16** — "dialog expiry and session isolation."
- **S17** — "dialog arrival while a client is waiting for another event."
- **S18** — "Gentle Shell process exit with dialogs pending."

### Issue acceptance criteria (verbatim, issue #6)

- **S19** — "A headless RPC child can open dialogs and receive answers exclusively through the MCP host."
- **S20** — "Pending dialogs are inspectable and independently addressable."
- **S21** — "Dialog responses are one-time, session-scoped, and validated."
- **S22** — "No terminal or TUI is required."

### Frozen rules from docs/ (verbatim)

- **S23** — "A dialog request is never dropped. Dialog frames bypass the lossy ring and enter a reserved pending-dialog table" (`docs/architecture.md:311`); "Unbounded queues are forbidden" (`:314`); "If the table itself is exhausted ... the session transitions to `failed` and the pending dialog is reported as unanswered. It is not silently discarded or auto-answered" (`:321`).
- **S24** — "The dialog is reported as still pending/expired. It MUST NOT be answered, defaulted, or treated as consent; the child is not killed by this alone" (`docs/architecture.md:437`); "MUST NOT answer an expired dialog / treat silence as consent" (`docs/security.md:119-148`).
- **S25** — "The UI response reuses the request's own `id` and produces **no** ordinary command response" (`docs/protocols.md:221`); stdin carries "Pi commands **and `extension_ui_response`**, never an `extension_ui_request`" (`docs/protocols.md:439-440`), "exactly one response per request id" (`:447`).
- **S26** — Dependency direction: `src/sessions/` may import `events`; `src/transport/` imports neither `rpc`, `sessions`, `tools`, nor `events` (`docs/architecture.md:118-127`). Only `src/transport/` writes child stdin (`:154-155`).

## Locked decisions (parent-owned, not open)

- **D1** — Module home is `src/events/`, not a new `src/dialogs/`. `docs/architecture.md:113,311` already assigns "pending-dialog table" to `src/events/`; #7 extends the same directory with the general stream, retention and task waiters. Creating `src/dialogs/` would contradict the binding table and orphan the doc row.
- **D2** — Dialogs are admitted from a direct transport subscription inside `SessionDialogs`, not from the session's lossy fan-out: the pending table *is* the non-lossy store (`S23`). The session fan-out additionally marks `extension_ui_request` records critical so no higher subscriber loses one either.
- **D3** — The controller is per session and long-lived (`ManagedSession.dialogs`), because a pending table is state; `src/rpc/` is stateless per call. One child therefore has exactly one table, and `snapshot()` can report `pendingDialogs` as `docs/architecture.md:335` requires of consumer (c).
- **D4** — Answer payload is a discriminated union (`select`/`input`/`editor` → `value`; `confirm` → `confirmed`; `cancel` → `cancelled`). The answer kind must match the advertised method; nothing is coerced. Only fields Pi documents are written (`S5`, `S25`).
- **D5** — A dialog is consumed at the moment a write is attempted. A transport failure with outcome `not-sent` (provably unsent: `not_ready`, `shutting_down`, refusal) restores the dialog to pending and is reported as such; any other write failure leaves it consumed with outcome `unknown`, never retried (`docs/architecture.md:445` layered timeouts).
- **D6** — Server-side deadline is `min(configured dialog timeout, request-advertised timeout)` and is configurable per session (`dialogTimeoutMs`, default 300 000 ms). The advertised `timeout` is preserved as `advertisedTimeoutMs`. Expiry is *state*, never an answer: no frame is written for an expired dialog, and the child's own auto-resolution is never inferred (`S24`).
- **D7** — Multi-select is modeled as the issue states it: a sequence of independent `select` requests, each answered once with the protocol's single `value`. No array-valued answer is invented, because the frozen protocol documents no such shape (`docs/protocols.md:199-208`). `multiSelect` is a tri-state normalized from the incoming `multiSelect`/`multiple` flags (`null` absent, `true`, `false`), while `raw` keeps both fields exactly, including a conflict or a non-boolean value.
- **D8** — Enrichment (`S3`) is passive: any extra frame fields remain in `metadata`, and a `context` view is derived only from fields the child actually sent (`toolName`, `toolCallId`, `questionIndex`). No Desktop feed or snapshot is read to invent context; discovery-gated Desktop RPC stays #5's surface.
- **D9** — Admission is bounded by `maxPendingDialogs` (default 16). An unparseable or unsupported request and a full table are reported as `dialog_invalid` / `capacity_exceeded` events with the raw id, and the dialog is left unanswered — never discarded silently, never auto-answered (`S23`). The `failed` session transition for a pathological table overflow needs a transport fail path that #2 did not expose; it is deferred to #7/#11 and documented as such, while #6 keeps the honest refusal.
- **D10** — No MCP tool is registered here. #8 owns `src/tools/`; #6 delivers the typed per-session API plus deterministic fake-host proof.
- **D11** — `waitForChange` is a promise-based long poll over the bounded dialog event queue: no timer polling, one `setTimeout` per wait as the bound only. Dialog events carry a monotonic per-controller `seq`; a cursor is the last seen `seq`; losses are reported with counts, never as "no events".
- **D12** — A child that reuses an id it already settled opens a new *incarnation* of that id. The view exposes a monotonic `incarnation`, and an answer to a reused id must name it; without it the answer is refused as `dialog_superseded` rather than forwarded to the newer question (S11). The first incarnation needs no token, so the ordinary path stays `respond(id, answer)`. Settled ids are remembered in a bounded memory (`DIALOG_ID_MEMORY`, 256) independent of the settled records, so pruning those records cannot make a stale id look fresh; the id is retired when the dialog is consumed, so a reuse that arrives while the answer write is still in flight is already a new incarnation.
- **D13** — `listPending()` is the inspectable surface: only `pending` entries, in admission (incarnation) order, after sweeping overdue deadlines, as fresh frozen views. A caller can read the table but cannot mutate it, and one controller exposes only its own child's dialogs. `metadata` excludes every normalized field and `raw` is the exact record; `context` is passive enrichment from three observed fields and never affects an answer.

## Tasks

- T1 `src/events/{errors,dialog-frame,dialog-registry,dialogs,index}.ts`, `test/fixtures/fake-rpc-child.mjs`, `test/dialog-frame.test.ts`, `test/events-dialogs.test.ts` — S1–S8, S10–S16, S20–S22, S25 — inline — commit 78ac355
- T2 `src/events/dialog-queue.ts`, `src/events/dialogs.ts` wait/capacity path, `src/sessions/session.ts`, `src/sessions/manager.ts`, `test/dialog-queue.test.ts`, `test/managed-sessions.test.ts` — S9, S11, S17–S19, S23, S24 — inline — commit 6044446
- T3 `docs/protocols.md`, `docs/architecture.md`, `docs/security.md`, `README.md` — S1–S26 documentation — inline — commit 3172f46
- T4 verification: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, independent verifier — S12–S22 — verify — verifier found three blockers (fixed in b0f23e7) and one pruning defect (fixed in c6795c3); gates green, and the final tree's independent pass is the Judgment Day ledger in L10
- T5 Judgment Day adversarial review and fix rounds — S12–S22 — review — commit 9e9b124 (round 1) + post-verdict fixes below
- T6 PR #20 review follow-up: frozen listing views, metadata/context contract, resource-boundary docs, race test — S2–S4, S9, S20–S22 — inline — commit _(this branch)_

## Log

- L1 (user, verbatim): "Following the Roadmap(Issue #14), let's implement Issue #6. When implemented run a Judgement Day Adversarial Review."
- L2 (evidence, explorer): `extension_ui_request` reaches subscribers as a generic `record`; the correlator only claims `type: response`, so dialog ids can never settle a command (`src/transport/request-correlator.ts:258-266`). `send(frame)` supports uncorrelated outbound frames (`src/transport/process-transport.ts:507-523`). Session fan-out currently emits without `critical`, although the transport marks dialog records critical (`src/transport/process-transport.ts:208`, `src/sessions/session.ts:126-129`).
- L3 (decision, parent): the protocol has no multi-select frame and no array answer; issue S8 already describes the sequence interpretation, so D7 keeps the wire honest instead of inventing a shape.
- L4 (decision, parent): deadline ownership was contradictory between `docs/protocols.md:225` (client does not track it) and `docs/architecture.md:437` (server-side deadline fixed in #6/#11). D6 implements the server-side observation bound only; it never licenses an answer.
- L5 (evidence, parent): implementation preceded the tests in this feature, unlike the test-first default. The module boundaries were fully frozen in D1–D11 before the first source write, and the three new suites were written against the public API and the fake host, then run: 32 dialog tests plus the 28 managed-session tests pass, and two genuine REDs were observed and fixed during the loop (metadata duplicated the recognized context fields; a fixture could not emit a malformed frame, so a raw `extension_ui_request` on stdin was interpreted as a command).
- L6 (evidence, verifier): independent verification returned `not verified` with three reproducible defects: (1) a stale answer could be written to a *new* dialog after the child reused a settled id, (2) the queue's loss record could omit an evicted sequence because it kept the first eviction's seq rather than the minimum, (3) an accepted `timeout: 0` published `expired` before `admitted`. It also showed the session fan-out test was not discriminating because the UI request arrived last in the burst.
- L7 (evidence, parent): the three defects were reproduced RED before the fix — `expected {count:2,firstSeq:2,lastSeq:2} to equal {count:2,firstSeq:1,lastSeq:2}`, `the call resolved but a rejection was expected` for the stale answer, and `expected ['expired','admitted'] to equal ['admitted','expired']`. The fan-out test was proven discriminating by temporarily removing the critical flag (it failed) and restoring it. D12 closes (1); the queue records `min`/`max` of every lost seq; admission is emitted before the deadline is armed. Full suite after the fix: 364 tests, typecheck, lint and format clean.
- L8 (evidence, verifier): re-verification of the fix showed the reuse guard was tied to the settled record: once `maxSettledDialogs` pruned that record, re-admitting the id set `reused=false` and a stale answer was accepted. Reproduced RED with a probe (`the call resolved but a rejection was expected`) and closed by remembering settled ids in a bounded `DIALOG_ID_MEMORY` set that outlives the record (D12). The docs sentence that implied no extra field was needed was corrected to say the caller passes the `incarnation` it just read.
- L9 (incident, parent): two verifier runs left the live worktree dirty by flipping `src/sessions/session.ts:250` during a mutation probe despite scratch instructions. Both times the parent inspected the diff, restored only that tracked file with `git checkout --`, and re-ran the full gates (clean tree, `63e6d2b` then the fix commit). The remaining verifier run was cancelled because it targeted the superseded tree and retained a mutation risk; the final tree is verified by the full gates plus the two blind Judgment Day judges.
- L10 (evidence, Judgment Day): two blind judges swept tree `cbea1f2` (`c6795c3`, base `46e788d`) independently. Canonical ledger: JD-A-001 CRITICAL (an already-aborted wait never settled and leaked its listener; judge B reported the same claim as a WARNING, merged into the severe row), JD-A-002 WARNING (reuse arriving during an in-flight answer write was admitted as fresh), JD-A-003 WARNING (queued refusals retained the child's raw record up to the transport line cap), JD-A-004 SUGGESTION (capacity decided without sweeping overdue entries), JD-B-002 SUGGESTION (`multiSelect` normalized instead of duplicated in `metadata`). Round 1 fixed only JD-A-001 (frozen ledger SHA-256 `e2c4199…386f65`); scoped re-judgment returned `verified`. JD-B-002 is resolved by documentation: the normalized field plus the verbatim `raw` record is the contract. JD-A-002, JD-A-003 and JD-A-004 are informational under the Judgment Day rules, so they were fixed after the terminal verdict as parent-owned defects, each reproduced RED first: retirement moved to consumption, queued refusal events keep the reason and identifiers only (security §7 row added), and admission sweeps before deciding capacity.
- L11 (evidence, parent): final state of the feature — 380 tests pass, `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm build` clean, working tree clean. Known, documented limits left to their owning issues: the session-level `failed` transition on a pathological dialog-table overflow (#7/#11), the byte caps for tracked dialog records (#11), the environment wiring of every dialog bound (#11), and the MCP tool surface (#8).
- L12 (evidence, parent): PR #20 review follow-up. `listPending()` already existed on both `DialogRegistry` and `SessionDialogs` (shipped in `78ac355`); this round added the frozen-view guarantee and the full requested matrix: empty, multiple/order, answered, cancelled, expired, closed, mixed, sweep-before-listing with an injected clock, session isolation and immutability. The metadata contract is now explicit in code and docs: tri-state `multiSelect` (`null`/`false`/`true`, conflicts and non-booleans exact in `raw`), `metadata` excludes normalized fields, `context` is passive and extensible, and none of it can change the answer frame. Resource limits are documented with their owners: per-record byte caps and env wiring #11, session-level failure escalation #7/#11, constructor bounds in `ManagedSessionDialogsOptions`/`SessionManagerOptions.dialogs`. Added adversarial tests: two answers racing for one dialog (exactly one frame), an injected-clock sweep before listing, and the full settled-state exclusion matrix.
