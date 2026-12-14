# gentle-mcp Wave 2 Desktop RPC client and capability discovery

Issue #5 of roadmap #14: add the Gentle Shell Desktop RPC client as a separate protocol client on
top of the Wave 1 transport, with mandatory capability discovery, inner-`requestId` correlation,
bounded pending requests, snapshot retrieval, and the `session_snapshot` event stream.

## Specs

### Issue protocol contract and scope (verbatim, issue #5)

- **S1** — "Use Gentle Shell's own Desktop RPC protocol for structured status and supported control operations."
- **S2** — "Desktop RPC is activated by `GENTLE_SHELL_INTERACTIVE_HOST=1` in the environment of the parent RPC process. Send a normal Pi RPC `prompt` containing `/gentle:desktop {JSON}`"
- **S3** — "The outer Pi RPC response is not the domain result. The actual Desktop RPC response is delivered independently in an `extension_ui_request` record with `method: "setWidget"`, `widgetKey: "gentle-desktop-rpc"`, and a `widgetLines` entry containing JSON. Correlate by the inner `requestId`, not the outer Pi RPC ID."
- **S4** — "Implement a typed Desktop RPC envelope parser and request builder."
- **S5** — "Probe capabilities after session startup and cache the supported methods/events for that session."
- **S6** — "Correlate inner request IDs to asynchronous widget responses."
- **S7** — "Parse response and event envelopes, including `ok/data`, `error`, `seq`, and event payloads."
- **S8** — "Add per-request timeout, cancellation, and bounded pending-request tracking."
- **S9** — "Implement snapshot retrieval with caller-selected supported sections, including relevant sections such as project, model, context, cost, usage, profiles, permission, todo, changes, agents, jobs, review, stats, activity, pendingQuestion, and commands."
- **S10** — "Implement the supported `session_snapshot` event stream and sequence tracking."
- **S11** — "Handle missing/unsupported capabilities and version differences without crashing the session."
- **S12** — "Implement only methods confirmed by the advertised capabilities; avoid hardcoding the full surface as universally available."

### Issue tests and acceptance (verbatim, issue #5)

- **S13** — "Out-of-order inner responses."
- **S14** — "Outer RPC response arriving before/after inner Desktop RPC response."
- **S15** — "Widget response parsing and malformed payloads."
- **S16** — "Capability-gated method calls."
- **S17** — "Sequence gaps and snapshot resync."
- **S18** — "Unknown event/method handling."
- **S19** — "Capability discovery is mandatory before method use."
- **S20** — "Desktop RPC domain responses are correctly correlated independently of outer Pi RPC IDs."
- **S21** — "Snapshot and event data are represented as stable internal models."
- **S22** — "Unsupported methods fail with clear typed errors."

### Frozen rules from docs/ (verbatim)

- **S23** — "`requestId` | Required string, 1-128 characters" (`docs/protocols.md:298`)
- **S24** — "`method` | Must match `^[a-z][a-z0-9_]{0,63}$`" (`docs/protocols.md:299`)
- **S25** — "`params` | Object; omitted is treated as `{}`" (`docs/protocols.md:300`)
- **S26** — "total size | ≤ 64 KiB (`64 * 1024` bytes) counted on the JSON request" (`docs/protocols.md:301`)
- **S27** — "Events … carry a monotonic `seq` and never precede the response of the request that caused them" (`docs/protocols.md:336`)
- **S28** — "Clients must never infer support from the spec version string" and "`methods` and `events` are per-session facts" (`docs/protocols.md:364`, `:365`)
- **S29** — "The outer Pi `id` correlates a command with **its own** `response` frame only. The desktop reply never arrives on the outer `id`" (`docs/protocols.md:417`)
- **S30** — "The inner `requestId` correlates the domain reply only. It is not a Pi command id and never produces a `response` frame." (`docs/protocols.md:419`)
- **S31** — "Reply with unknown requestId | `setWidget` payload whose `requestId` has no pending entry | Discard it, log to stderr, and do not satisfy any other request" (`docs/protocols.md:448`)
- **S32** — "Widget replaced or never emitted | No `setWidget` for a requestId before the client deadline, or a newer widget line replaces it | Report that request as unknown; never convert transport silence or replacement into success" (`docs/protocols.md:449`)
- **S33** — "`unsupported_method` | `ok:false` with code:"unsupported_method" | Treat the method as unavailable, re-read capabilities, and fall back to what is advertised or to no operation" (`docs/protocols.md:450`)
- **S34** — "`invalid_request` | `ok:false` with code:"invalid_request" | Treat it as a client bug: fix the payload; never retry it unchanged" (`docs/protocols.md:451`)
- **S35** — "Oversized request (> 64 KiB) | Client-side size check before send; otherwise `invalid_request` with `requestId:null` | Refuse locally and never send." (`docs/protocols.md:452`)
- **S36** — "Duplicate requestId reuse | Same requestId in flight twice | Undefined by the protocol; replies for the two requests are indistinguishable. Enforce unique ids client-side" (`docs/protocols.md:453`)
- **S37** — "Fabricating a `setWidget` domain reply | Never | Replies originate only from the child's publisher; never synthesize one" and "`notify`/`setStatus`/`setWidget` … Fire-and-forget; no answer is expected or accepted" (`docs/protocols.md:438`, `:439`)
- **S38** — "Writing stdin is limited to Pi RPC commands and `extension_ui_response` records. Never write an `extension_ui_request` (including a `setWidget`) to the child's stdin." (`docs/protocols.md:429`)
- **S39** — "`session_switching` | A `switch_session` is in flight; every other request is refused until it answers. Retryable" (`docs/protocols.md:327`)

## Locked decisions (parent-owned, not open)

- **D1 — The client is a second correlation layer, not a second channel.** Every Desktop RPC call
  registers a pending entry keyed by the inner `requestId` *before* the `/gentle:desktop` prompt is
  written (`src/transport/request-correlator.ts` matches only `type:'response'` and can never match
  a `setWidget` record). The outer Pi response is observed only to surface a rejected prompt; the
  domain promise never waits on it (S3, S29, S30, S20).
- **D2 — Capability state is `unknown | discovering | ready | failed`, and `unknown` is not
  permissive.** Every method call except `capabilities` refuses with `capabilities_unavailable`
  until discovery succeeds, and then refuses unadvertised methods locally with
  `unsupported_method` without writing a frame (S12, S16, S19, S22, S28).
- **D3 — `unsupported_method` from the child degrades, it does not crash.** The refused call is
  settled first, then the advertised set is re-read through a fresh `capabilities` probe. The
  refresh is asynchronous, so the caller observes its outcome through `capabilities_changed` and
  `client.capabilities`; the typed error preserves the protocol code and is never delayed by the
  refresh. A probe that fails inside that path restores the previously discovered contract and
  never throws out of the client. A background refresh keeps that contract `ready` so the method
  gate keeps deciding on it; only first discovery, which has no contract, enters `discovering` and
  refuses every other method (S11, S33).
- **D4 — Malformed widget payloads are protocol facts, not exceptions in the event path.** A
  `widgetLines` entry that is not valid JSON, a JSON value that is not an envelope, a wrong
  `schema`, or an envelope with a `kind` other than `response`/`event` is dropped with a
  `malformed_payload` diagnostic delivered to subscribers and logged. It never rejects an unrelated
  pending call and never fails the session (S15, S31, S37).
- **D5 — Unknown `requestId` is discarded and logged, never matched by similarity** (S31). Pending
  entries are removed exactly once, by settle, timeout, cancellation, transport exit, or prompt
  write failure.
- **D6 — Timeouts and cancellation are `unknown`, never success or idle** (S32). The default request
  timeout is 60 s and the default pending bound is 64, mirroring the transport's defaults; both are
  constructor inputs and both are validated as positive integers. A rejected prompt write settles
  its pending entry with `prompt_rejected`, preserving the transport's own outcome: a local refusal
  is `not-sent`, a write that failed after handing bytes to the child is `unknown`. A closed client
  refuses a new call with `client_closed` (`not-sent`). Cancellation follows the same rule as a
  write: a signal already aborted before the frame is written is `not-sent`, while a cancellation
  after the write is `unknown`, because the child may already have executed a mutating method.
- **D7 — Request building refuses locally, before any write** (S35, S34, S24, S26): a method that
  does not match `^[a-z][a-z0-9_]{0,63}$`, a `requestId` outside 1-128 characters, a non-object
  `params`, or a serialized request above 64 KiB is a `DesktopRpcError` and no frame is sent. An
  `invalid_request` reply is surfaced as the same `invalid_request` code with `outcome:'not-sent'`
  guidance, since the documented reaction is "fix the payload", not retry.
- **D8 — Snapshot sections are validated locally and requested only when named.** Unknown section
  names are refused with `invalid_section`; an empty or absent selection sends `params: {}`, which
  the protocol defines as the default. The internal model is a stable wrapper
  (`sections`, `missing`, `unparsed`) rather than a fabricated per-field schema: this repository's
  frozen protocol document specifies the envelope, not `get_snapshot`'s per-section payload, so
  field-level parsing would be an invention. A requested section the child did not return is
  reported in `missing`, never synthesized (S9, S21).
- **D9 — Sequence tracking is pure and observable.** The tracker accepts `seq` strictly greater than
  the last accepted value, records every gap as `sequence_gap` with `expected`/`received`, and
  reports `desynced` until a resync settles it. Resync requests a fresh `get_snapshot`, adopts a
  numeric `seq` from the snapshot payload when the child provides one, and otherwise keeps the
  highest observed value; a failed resync keeps `desynced` true (S10, S17).
- **D10 — Unknown events are delivered, flagged, not dropped.** An event name outside the advertised
  event set is emitted with `known: false`; an advertised event name is `known: true`. Event
  envelopes are never correlated to a request (they carry no `requestId`).
- **D11 — The module is a library, not wired into the binary.** `src/index.ts` still registers zero
  MCP tools (that is #8). The client takes a `DesktopRpcTransport` seam — the two members it needs
  from `ProcessTransport` (`send`, `subscribe`) — so tests drive it with a fake and #8 composes it
  with a real child. The seam is structural, not a narrow interface invented at the call site.
- **D12 — No `setWidget` is ever written and no outer `id` is ever reused.** The client writes only
  Pi `prompt` frames to stdin; both ids are minted by one monotonic counter and the inner
  `requestId` is registered before the write, so reuse is impossible within the client (S36, S37,
  S38). Uniqueness is per client instance, not global: the session plane owns exactly one client
  per managed child (#8), and the outer id is namespaced `pi-desktop-<n>` to stay out of the
  command surface's own id space.

## Tasks

- T1 `odd/tasks/desktop-rpc-client.md` + Engram mirror + todo list — S1–S39 — parent — commit e0f3eab
- T2 `src/desktop/errors.ts`, `src/desktop/envelope.ts` + `test/desktop-envelope.test.ts` — S2, S4, S7, S15, S23–S26, S34–S36 — parent (inline), test-first — commit 0a42c6f
- T3 `src/desktop/capabilities.ts`, `src/desktop/snapshot.ts`, `src/desktop/sequence.ts` + `test/desktop-capabilities.test.ts`, `test/desktop-snapshot.test.ts`, `test/desktop-sequence.test.ts` — S5, S9–S11, S17–S19, S21, S27, S28, S33 — parent (inline), test-first — commit c625cbb
- T4 `src/desktop/client.ts`, `src/desktop/index.ts`, `test/fixtures/fake-desktop-child.mjs` + `test/desktop-client.test.ts` — S1, S3, S6, S8, S12–S14, S16, S20, S22, S29–S32, S37–S39 — parent (inline), test-first — commit c625cbb
- T5 `README.md`, `docs/architecture.md`, `docs/protocols.md` status rows for the shipped Desktop RPC client — S1, S4–S12 — parent (inline) — commit f8ac2bd
- T6 verification (format, lint, typecheck, test, build) — all — parent — evidence in L5
- T8 `src/desktop/client.ts` + `test/desktop-client.test.ts` — JD-B-002 (a cancelled call never writes
  the prompt; the outcome split is preserved) — parent (inline), test-first — commit cd07ce9
- T9 `src/desktop/envelope.ts`, `src/desktop/client.ts` + `test/desktop-envelope.test.ts`,
  `test/desktop-client.test.ts` — JD-B-005 (non-array `widgetLines` is a protocol defect, never
  normalized into a reply) — parent (inline), test-first — commit cd07ce9
- T7 Judgment Day adversarial review: 2 blind judges, at most 2 scoped fix rounds — all — parent + `jd-fix-agent` — frozen tree 4fb158a (`af63761` before the rebase), fix batch 69a794d (`e7aadc2` before the rebase), ledger and rounds in L6-L7

## Log

- L1 (user, verbatim): "Following the Roadmap(Issue #14), let's implement Issue #5. When implemented run a Judgement Day Adversarial Review."
- L2 (evidence): branch `issue-5`, clean tree at start, base `775cc48` (merge of #17 / issue #3).
  `src/` holds `config.ts`, `compat.ts`, `index.ts`, `transport/`, `sessions/`; `docs/protocols.md`
  §5-§8 already freeze the Desktop RPC envelope, the two correlation layers, and the failure
  matrix. `src/index.ts:51` is the only async bootstrap and registers zero tools.
- L3 (evidence, explorer): `ProcessTransport` exposes `request()` (`:410`), `send()` (`:507`),
  `subscribe()` (`:525`), `state` (`:368`); records matched to a pending outer request are not
  broadcast (`:782`, `:797-800`), so `setWidget` records reach `subscribe()` unchanged;
  `RequestCorrelator` matches only `type:'response'` and cannot correlate widgets; `zod` is declared
  in `package.json` but unused in `src/`; the fake child is driven by stdin commands, not env
  (`test/fixtures/fake-rpc-child.mjs:49-155`).
- L4 (decision, parent): snapshot field-level models are out of scope because the frozen protocol
  document does not define `get_snapshot`'s per-section payload — see D8. Recorded because S9 names
  sixteen sections and S21 demands stable internal models: the model is a section map plus
  `missing`/`unparsed`, not invented field names.
- L5 (evidence, parent): every module was written test-first and RED was observed before each
  implementation: the envelope suite failed with the module absent, the model suites failed on a
  missing barrel export (25 failing tests), and the client suite failed on four behaviour gaps
  before each fix. `pnpm test` 277/277 across 16 files, `pnpm typecheck`, `pnpm lint`,
  `pnpm format:check` and `pnpm build` all exit 0 on commit 0f683f5. The client suite runs against a
  real `ProcessTransport` and the fake child, so the widget records it consumes are the ones the
  transport actually forwards.
- L6 (Judgment Day): target is the `src/desktop/` slice with its tests and fixture; base `775cc48`,
  frozen candidate tree `4fb158a` (`af63761` before the rebase; tree `496bd43`). Two blind judges ran one exhaustive read-only
  sweep each; `skill_resolution: none` (no project skill matches this target). The initial ledger
  froze three severe rows after canonicalization (hash `f4422e5e…`): five candidates named three
  distinct defects — `JD-B-001` is `JD-A-001` and `JD-B-004` is `JD-A-002`, and the severity
  disagreement between the judges neither promoted nor demoted a row.
  - `JD-A-001` CRITICAL `src/desktop/client.ts:316` — a failed prompt write was reported as
    `prompt_rejected`/`not-sent` even when the transport said `unknown`.
  - `JD-A-002` CRITICAL `src/desktop/client.ts:391` — a failed probe destroyed a discovered
    contract, and the automatic refresh was issued while the refusing entry still held a slot.
  - `JD-A-004` CRITICAL `src/desktop/client.ts:356` — no sequence reset after `switch_session`, so
    the new session's events were dropped as out-of-order while `desynced` read false.
  - Round 1 (`jd-fix-agent`, `1 of 2`): all three patched with focused tests. Scoped re-judgment:
    `JD-A-001 verified`, `JD-A-004 verified`, `JD-A-002 regression` — the patch had widened the
    method gate to accept `discovering`, admitting calls against a contract being re-read.
  - Round 2 (`jd-fix-agent`, `2 of 2`): a background refresh now keeps the cached contract `ready`
    (only first discovery enters `discovering`), the gate is the strict frozen one again, and the
    refresh provably reaches the child under `maxPendingRequests: 1`. Scoped re-judgment:
    `JD-A-002 verified`.
  - Fix batch commit `69a794d` (three files, +247/−11), all inside the authorized surfaces.
- L7 (Judgment Day close): final verification on the candidate tree — `pnpm test` 281/281 across 16
  files, `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm build` all exit 0. Terminal
  judgment: **`JUDGMENT: APPROVED`**; no severe row survives, two fix rounds used of the two
  allowed.
  - Informational rows (never scheduled as fixes, per the Judgment Day contract): `JD-A-003`
    WARNING — D3 promised a `capabilitiesRefreshed` flag the implementation never carried; the
    decision text now states the contract the code has. `JD-A-005` WARNING — request-id uniqueness
    is per instance, so two clients sharing one transport can collide; D12 now states the
    one-client-per-child ownership instead of claiming global uniqueness. `JD-B-002` WARNING — an
    already-aborted signal still lets the prompt write reach the child. `JD-B-003` WARNING — the
    outer `pi-desktop-<n>` id is namespaced but not coordinated with other writers on the same
    transport. `JD-B-005` WARNING — a scalar `widgetLines` entry is wrapped and parsed instead of
    being reported as malformed.
  - Follow-ups named for the human rather than folded into this slice: `JD-B-002` (a call cancelled
    before its write must not execute a mutating method) and `JD-B-005` (a non-array `widgetLines`
    is a protocol defect). Both are small, testable changes in `src/desktop/client.ts`.
- L8 (evidence, rebase): the branch was rebased onto `91e144a` (main with PR #18 / issue #4) so the
  PR reviews against the current base instead of a stale one. Both PRs touch `README.md`,
  `docs/architecture.md` and `docs/protocols.md`; the conflicts were resolved by combining the two
  status stories, and the follow-up commit `333e844` removed the now-false "Desktop RPC planned"
  claims from the status legend and the component-boundary paragraph. The eight rebased commits are
  `e0f3eab`, `0a42c6f`, `c625cbb`, `f8ac2bd`, `4fb158a`, `69a794d`, `c7f1d22`, `333e844`; the
  pre-rebase hashes quoted above are kept only as history. Full gate re-run after the rebase:
  315/315 across 18 files, typecheck, lint, format and build all exit 0.
- L9 (resolution, JD-B-002 P1): the defect was that `call()` registered the pending entry and
  started the prompt write before consulting the signal, so an already-aborted `AbortSignalLike`
  settled the entry as `cancelled` while the frame still reached the child — a mutating method could
  run after its caller had been told it was cancelled. The fix (`src/desktop/client.ts`) adds a
  pre-write check that refuses with `cancelled`/`not-sent` before registration, a second check
  between registration and the write for the signal that aborts during listener installation, a
  `PendingEntry.writeStarted` latch set synchronously before the frame is handed to the transport,
  and outcome selection from that latch in the abort listener and in `close()`: `not-sent` only
  when the frame provably never left the process, `unknown` once it was written. Timers and
  listeners are still released by the single `#settle` path. Regression tests: an already-aborted
  signal writes nothing (proved by the fake child's prompt counter), the aborted-during-registration
  race writes nothing and leaves no listener, cancellation after the write stays `unknown` and its
  late reply is discarded, listeners and pending entries are released on all three paths, and the
  client keeps serving requests afterwards.
- L10 (resolution, JD-B-005 P2): the defect was that `readWidgetLines` wrapped a non-array
  `widgetLines` into a one-entry list, so a scalar string holding a valid response JSON could settle
  a pending call. The fix makes the reader return a discriminated result
  (`{kind:'lines'}` | `{kind:'malformed'}`), treats a missing field as the documented empty widget,
  and reports every other shape through `malformed_payload` with a stderr log line while dropping
  the record, so no unrelated call is settled. Regression tests: a one-entry array settles, a
  multi-entry array processes every entry (event plus response in one record), a scalar with a valid
  reply does not settle the call and produces the diagnostic and log line, a number and an object
  are reported, a missing `widgetLines` is a valid empty widget with no diagnostic, and a malformed
  record arriving while a call is pending leaves that call to resolve from its own reply.
- L11 (evidence, parent): both fixes were written test-first — the new suites failed before the
  implementation (8 failing tests across the strict-`widgetLines` reader and the cancellation
  ordering) and pass after it. Final gate on this slice: `pnpm test` 326/326 across 18 files,
  `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm build` all exit 0. No Issue #8
  surface was touched: `src/index.ts` still registers zero tools and nothing imports `src/desktop/`.
- L12 (evidence, parent): the resolution record itself is a documentation commit on top of
  `cd07ce9`; after it, `pnpm test` 326/326, `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and
  `pnpm build` were re-run on the final tree and all exit 0.
