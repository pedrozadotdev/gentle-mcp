# gentle-mcp Wave 1 transport

Issue #2 of roadmap #14: implement the managed Gentle Shell RPC process and the JSONL transport that
owns it. Code and tests only for the transport plane, plus the documentation that stops describing
`src/transport/` as planned.

## Specs

### Issue scope (verbatim, issue #2)

- **S1** — "Spawn the configured Gentle Shell executable with `--mode rpc`, configured working directory, and `GENTLE_SHELL_INTERACTIVE_HOST=1`."
- **S2** — "Support configurable executable path, arguments, environment overrides, startup timeout, graceful shutdown timeout, and stderr logging."
- **S3** — "Pipe stdin/stdout/stderr; reserve stdout exclusively for newline-delimited JSON protocol records."
- **S4** — "Implement a streaming JSONL reader that handles partial chunks, multiple records per chunk, CRLF, EOF, malformed records, and maximum record size."
- **S5** — "Serialize writes to stdin so concurrent MCP calls cannot interleave JSONL records."
- **S6** — "Correlate ordinary Pi RPC responses by outer request `id`; support request timeout and cancellation."
- **S7** — "Route unsolicited `event`, `extension_ui_request`, and other protocol records to internal subscribers without blocking the stdout reader."
- **S8** — "Support fire-and-forget/relay-style writes for commands whose meaningful result arrives later through an event/widget."
- **S9** — "Detect process exit, retain exit code/signal and bounded stderr tail, fail pending requests, notify subscribers, and transition session state."
- **S10** — "Implement graceful shutdown followed by forced termination; avoid orphaned child processes. Handle process groups on supported platforms where appropriate."

### Issue protocol behaviour and acceptance (verbatim, issue #2)

- **S11** — "Do not assume every stdout record is a response."
- **S12** — "Do not treat a Pi RPC `prompt` response as task completion; it only indicates command acceptance/handling."
- **S13** — "Ensure stdout never receives application logs or debug output."
- **S14** — "Do not run multiple readers against the same stdout stream."
- **S15** — "Pending calls always resolve, reject, or time out; none remain indefinitely after process exit."
- **S16** — "Subscriber backpressure cannot stall stdout parsing."
- **S17** — "No protocol data is written to stderr and no logs are written to stdout."
- **S18** — "Tests exercise lifecycle and concurrency edge cases."

### Frozen rules from docs/ (verbatim)

- **S19** — `docs/protocols.md:130`: "Exactly one JSON object per record, LF (`\n`) terminated, UTF-8 … An optional preceding CR may be stripped to accept CRLF input."
- **S20** — `docs/protocols.md:133`: "**Do not implement the reader with Node `readline`.**" — it also splits on `U+2028`/`U+2029`, "which are valid inside JSON strings, and corrupts records. Split on LF only."
- **S21** — `docs/protocols.md:136`: "Read stdout continuously and honor stdin backpressure when writing."
- **S22** — `docs/architecture.md:240`: "The transport MUST NOT inherit stdio: the child is spawned with piped stdin/stdout/stderr, never with `stdio: \"inherit\"`, and its stdout MUST NOT be wired to the server's stdout."
- **S23** — `docs/protocols.md:451`: "Treat it as a protocol desync: report a `protocol_desync` cause, quarantine and terminate the session, log the raw line truncated and redacted, and mark every in-flight request on that session `unknown`. Never skip the line and resume reading: a corrupt frame means the intended frame count and ordering can no longer be proven".
- **S24** — `docs/protocols.md:452`: "Trailing bytes after the last LF when the stream ends … Discard the fragment; mark the request it belonged to as `unknown`; never parse it as a frame."
- **S25** — `docs/security.md:262`: "Child stdout line length | Fixed cap on buffered bytes per line, fixed in #2" — "Oversized line is a protocol desync: the session fails closed rather than buffering unbounded."
- **S26** — `docs/security.md:264`: "Outstanding commands per session | Bounded queue, fixed in #2/#11" — "Further commands are refused with a typed error; the queue never grows without bound."
- **S27** — `docs/architecture.md:396`: "close stdin, wait a bounded grace period, send `SIGTERM`, wait a second bounded grace period, then `SIGKILL`".
- **S28** — `docs/architecture.md:298`: "**The reader keeps draining.** A slow MCP client never applies backpressure to the child's stdout".

## Locked decisions (parent-owned, not open)

- **Transport scope vs. `docs/architecture.md:88`.** That row forbids `src/transport/` from
  "correlate requests; decide session state"; issue #2 requires exactly that. Resolution: the
  transport correlates the wire-level `id` ↔ `response` pairing generically, without knowing any
  command name or its meaning (**no RPC semantics**: it never reads `type: "prompt"` and never
  derives task state), and it owns the §4.2 vocabulary as a **process/transport** state
  (`ProcessState`) whose triggers are transport-observable facts. The session record — ids, workspace
  binding, task state — stays in `src/sessions/` (#3). The word "session" in the §4.2 table is read
  as "managed session process", which is the only reading consistent with both documents.
- **Record size cap: 1 MiB (1048576 bytes) of record bytes per line**, where the record is the
  bytes between LF terminators: the terminator is framing and not counted, a trailing CR is, and a
  record exactly at the cap is accepted while one byte more is not. Pi RPC frames carry
  messages and widget line arrays; the largest bound fixed elsewhere in the docs is the 64 KiB Desktop
  RPC request, so 1 MiB leaves an order of magnitude of headroom while bounding memory to one record.
  A record at or above the cap is `record_too_large` and follows S23's desync path.
- **Blank lines are not frames.** A line that is empty or whitespace-only after CR stripping carries
  no object, so discarding it cannot make frame count or ordering unprovable (the S23 rationale). It
  is ignored without a desync; every non-blank unparseable line is a `protocol_desync`.
- **Transport defaults**, all overridable through `TransportOptions` (S2):
  `startupTimeoutMs: 30000`, `writeTimeoutMs: 10000`, `requestTimeoutMs: 60000`,
  `shutdownGraceMs: 5000`, `killGraceMs: 5000`, `maxPendingRequests: 64`,
  `maxRecordBytes: 1048576`, `stderrTailBytes: 8192`.
- **Process groups on POSIX only.** The child is spawned `detached` on non-Windows platforms so it
  leads its own group; shutdown signals target the group (`process.kill(-pid, …)`) so a launcher's
  grandchildren (Pi) are not orphaned, with a fallback to the direct child handle when the group is
  already gone. Windows keeps the direct-child path (`detached: false`), because there is no negative
  pid there.
- **Subscribers are dispatched, never called inline (S16).** `emit` appends to a bounded FIFO and
  returns; the fan-out runs in a later check phase, so every record already delivered by the child is
  parsed and correlated first and a response sharing a chunk with an event still correlates. Handlers
  are invoked in reader order, never awaited, and a returned promise is watched so an asynchronous
  failure is reported instead of becoming an unhandled rejection. The queue is `maxBufferedEvents`
  (default 1024, constructor option); on overflow the oldest non-critical entry is evicted and every
  eviction is counted and logged, so a loss is never silent. **Enqueueing never calls back**: `emit`
  pushes and trims with no user code in between, and losses are reported once per dispatch turn after
  the queue drains, so a reporting callback that emits again (the transport failing the session emits
  a state fact) can neither see nor produce a queue past the bound and cannot recurse into itself. Lifecycle facts, desyncs and
  `extension_ui_request` are critical: they are evicted only when every buffered entry is critical,
  and that is logged at `error`. This isolates subscriber *work*, not CPU: a handler that blocks the
  event loop still delays later turns. Session history, sequence numbers, retention and retrieval stay
  with `src/events/` (#7); the transport buffer is a handoff, not a store.
- **Subscriber contract, stated rather than assumed.** Handlers must be lightweight and
  non-blocking, must not run CPU-intensive synchronous work, are never awaited, must handle every
  promise they start, and must delegate CPU-bound work to a worker. Deferral buys ordering and a
  boundary, **not** CPU isolation: one thread, so a blocking handler still delays later turns.
- **A critical event that cannot be delivered fails the transport.** When the handoff queue is full
  of critical events, one must still be evicted to keep memory bounded, so the transport reports
  `event_overflow`, fails the pending requests, and transitions to `failed`. Otherwise a session
  could wait indefinitely for a dialog nobody can see. The child is left alive — its stream is
  intact — and `shutdown()` still runs the full cascade, so nothing is orphaned. Ordinary overflow
  stays bounded and warns.
- **A late response is discarded, never re-matched** (`docs/architecture.md:386`): timed-out,
  cancelled, or unknown `id`s are logged at `debug` and dropped, not treated as desync.
- **A refused registration must be known synchronously.** `RequestCorrelator.register` returns a
  handle and throws its refusal, so `ProcessTransport.request` can decide in the same tick not to
  write the frame. A rejection would race the write and could still deliver a command that
  `queue_full` (S26) says must never reach the child.
- **Child environment.** The transport takes the assembled environment from its caller and forces
  `GENTLE_SHELL_INTERACTIVE_HOST=1` after merging, because `docs/security.md:106` forbids accepting a
  caller-supplied value for that variable. The hardened allow-list is `planned (#11)` per
  `docs/security.md:194`, so Wave 1 inherits the server environment plus the caller's overrides and
  leaves the allow-list to the issue that owns it.
- **Child stderr reaches logs truncated and redacted** through `describeRawRecord`, never as a raw
  blob, and stays bounded in the tail; `docs/security.md:239` keeps prompt and dialog text out of
  log fields.
- **A shutdown that needs a signal is a failure.** `docs/architecture.md` §4.2 maps
  `draining → failed` to "kill required", so any SIGTERM/SIGKILL escalation during shutdown ends in
  `failed`; a child that exits on stdin-close ends in `stopped`. A shutdown that cannot confirm an
  exit ends `failed` too, and a terminal state does not skip the cascade while `#exitInfo === null`:
  a desync whose SIGKILL never landed leaves a live child, and that is the remaining orphan path.
- **A settled request id is refused, not reused.** A response is matched by id alone, so reusing the
  id of a command that already timed out would let its late answer resolve an unrelated command. The
  correlator keeps the last 1024 settled ids and refuses a repeat with `invalid_record`; callers mint
  a fresh id per command, which is the contract either way.
- **Child stderr content never reaches a log field.** `docs/security.md:239` prohibits prompt, dialog
  and environment content there, and no redactor reliably recognises free text, so the `debug` line
  carries only the byte count. The text stays on the `stderr` event and in the bounded tail, which
  #11 must keep away from MCP tool results.
- **An exit is an observation, never an inference.** A post-readiness `error` on the child handle is
  usually a signal that could not be delivered, which means the process is still running. Only a
  status the handle reports (`exitCode`/`signalCode`) counts as an exit; anything else fails the
  transport with `exitInfo` still `null` so the shutdown cascade runs and nothing claims a dead child.
- **`busy` means a command line was written** (§4.2). A frame that cannot be encoded or that the
  queue refuses never claims it.
- **`shutting_down` and `shutdown_abandoned` are different facts.** The first is a refusal raised
  before anything is written (`not-sent`); the second settles a command whose frame was already
  queued or written, so a session layer must never retry it (`unknown`).
- **The frame stream ends with the stream, not the process.** `flush()` runs on stdout `end`/`close`,
  so a record the pipe delivers after `exit` is still parsed and dispatched; a chunk after the stream
  ended is logged instead of vanishing.
- **Frames are decoded as strict UTF-8.** A lossy decode would turn invalid bytes into U+FFFD and hand
  the correlator a frame the child never wrote, so a non-UTF-8 line is a desync.
- **A timeout does not cancel the write.** The deadline starts at registration, while the frame may
  still be behind backpressure, so a timed-out command is `unknown` and never `not-sent`.
- **A drain is only `stopped` when it ended normally**: during draining, a nonzero code or a signal we
  did not send is `failed`. `starting → draining` and `starting → stopped` are shipped edges that
  `docs/architecture.md` §4.2 now records.
- **Known limit (deferred to #11):** on POSIX the escalation targets the child's process group while
  the leader is alive. If the leader exits on its own during the drain and leaves a grandchild, that
  grandchild cannot be identified safely — signaling `-pid` after the leader is reaped risks pid
  reuse — so it is documented rather than guessed at.
- **A custom `spawn` cannot be combined with process-group signaling.** Such a handle is
  unattributable, so `process.kill(-pid, …)` could reach an unrelated group, including the server's
  own. The combination is a `TypeError`, and a seam defaults to the direct-child path. A spawned
  handle without all three pipes is `spawn_failed` instead of a silently inert session.

## Tasks

- T1 `odd/tasks/gentle-shell-rpc-transport.md` + Engram mirror + todo list — S1–S28 — parent — commit d1acb95 (folded into the JSONL slice)
- T2 `src/transport/jsonl.ts` (encoder + streaming reader) + `test/jsonl.test.ts` — S4, S19, S20, S23, S24, S25 — parent (inline), test-first — commit d1acb95
- T3 `src/transport/write-queue.ts`, `src/transport/stderr-tail.ts` + tests — S2, S5, S9, S21, S26 — parent (inline), test-first — commit 7a4f161
- T4 `src/transport/errors.ts`, `src/transport/request-correlator.ts` + tests — S6, S11, S12, S15, S16, S26 — parent (inline), test-first — commit 05e67da + 469b9ce
- T5 `src/transport/process-transport.ts`, `src/transport/index.ts`, `test/fixtures/fake-rpc-child.mjs` + `test/process-transport.test.ts` — S1, S2, S3, S7, S8, S9, S10, S13, S14, S17, S18, S22, S27, S28 — parent (inline), test-first — commit 6e968e6
- T6 `README.md`, `docs/architecture.md`, `docs/security.md`, `docs/protocols.md` status rows for the shipped transport — S3, S6, S22, S25, S26, S27 — parent — commit e19304f
- T7 verification (format, lint, typecheck, test, build) — all — parent — evidence in Log

## Log

- L1 (user, verbatim): "Following the Roadmap(Issue #14), let's implement Issue #2"
- L2 (evidence): branch `issue-2` from `main` at `ff5d0fd` (merge of #15, Wave 0). Tree holds
  `src/config.ts`, `src/compat.ts`, `src/index.ts`, `docs/{architecture,protocols,security}.md`,
  `test/{config,compat}.test.ts`; no `poc/` and no runtime module, matching roadmap #14's Wave 0.
  Environment: Node 24.21.0, pnpm 12.8.1, `gentle-shell` 5.3.0 / pi 1.10.0 on `PATH`.
- L3 (decision, parent): transport owns `ProcessState` and generic `id` correlation, not RPC
  semantics or task state — see "Locked decisions" above; recorded because
  `docs/architecture.md:88` and issue #2's scope read against each other.
- L4 (evidence, explorer): the docs fix no record-size cap, no blank-line rule, no chunk-boundary
  rule, no write-serialization rule, no process-group rule and no transport timeout defaults; they
  defer each to #2/#7/#11 (`docs/architecture.md:386`, `docs/security.md:258-264`). Those are the
  Wave-1 decisions in this document.
- L5 (evidence): the feature-document and test conventions mirror
  `odd/tasks/gentle-mcp-foundations.md` (S# bullets, `## Tasks`, `## Log`, `- L<n> (<type>, <actor>)`)
  and `test/config.test.ts` (Node builtins, then vitest, then `../src/<mod>.js`; declarative `it`
  wording).
- L6 (commit slice): `d1acb95` is T1+T2 (the plan document folded into the JSONL slice), `7a4f161`
  is T3, and `05e67da` is T4's correlator. The subscriber fan-out and the handle-based
  `register` refusal land in the next slice: a synchronous refusal is what lets `request` avoid
  writing a frame it already refused.
- L7 (decision, parent): the child environment allow-list is `planned (#11)`
  (`docs/security.md:194`), so the transport accepts the assembled environment and only forces
  `GENTLE_SHELL_INTERACTIVE_HOST=1`, as `docs/security.md:106` requires. Recorded because S1, S2 and
  `docs/architecture.md:144` name an allow-list that does not exist yet.

- L8 (commit slice): `d1acb95` is T1+T2 (the plan document folded into the JSONL slice), `7a4f161` is
  T3, `05e67da` is T4's correlator, `469b9ce` adds the subscriber fan-out and the handle-based
  refusal, `6e968e6` is T5 (process transport, fake child, 25 tests), and `e19304f` is T6. Branch
  total since `ff5d0fd`: 21 files, ~4k inserted lines, 6 slices of reviewable size. Delivery shape:
  one pull request for issue #2 — the roadmap makes the issue the reviewable unit — opened by the
  user, never by this session.
- L9 (verification, parent): `pnpm test` 128/128 across 8 suites, `pnpm typecheck` exit 0,
  `pnpm lint` exit 0, `pnpm exec prettier --check .` exit 0, `pnpm build` exit 0 with
  `dist/transport/*.{js,d.ts}` emitted. No fixture child survives a run.
- L10 (decision, parent): T5's allowed surfaces were widened by exactly
  `test/fixtures/fake-rpc-child.mjs`, to add a keep-alive in `--ignore-signals`. The writer proved
  that mode exited on stdin EOF about 7 ms after the drain, so `shutdown()` legitimately observed a
  drained child and never reached the signal branch; without the fix, real signal delivery and POSIX
  group targeting stay unproven and only the seam test would cover the escalation state machine.
  Both tests are kept: the fixture end-to-end case and the seam case.
- L11 (evidence, worker deviations, reviewed and accepted): (a) `shutdown()` on a transport that
  never spawned stops immediately instead of burning three grace periods waiting for an exit that
  cannot arrive; (b) `start()` on a terminal transport rejects `not_ready` — the transport is
  single-use, per `docs/architecture.md:189`; (c) `request()` validates the frame id before the
  state, so a refused frame without an id reports `invalid_record`; (d) the `exit` event snapshots
  stderr at `exit`, and later bytes still reach `stderrTail()`; (e) SIGKILL is recorded before
  delivery and popped when delivery fails, so an exit observed in the same tick classifies as an
  escalated shutdown rather than a drain.
- L12 (decision, parent): the group-signal failure is now logged at `debug`. A bare `catch` made a
  group-level `EPERM` invisible whenever the direct-handle fallback succeeded, which would hide the
  exact condition that makes process-group targeting ineffective.
- L13 (gap, open): a complete stdout record that arrives after the child's `exit` event is dropped,
  because the reader is flushed at `exit`. Nothing it could answer is still pending — those requests
  are already failed as `unknown` — but if #7 needs post-exit frames, the flush must move to the
  stdout `end` event.

- L14 (verification, independent): the risk-item verifier cleared the default spawn path (fixed
  `--mode rpc` prefix, argv-only, capability flag forced after merge, one stdout reader, no `stdio`
  inheritance) and found four high defects plus one doc/code contradiction, all accepted and fixed.
  (1) the exported `spawn` seam could be combined with `processGroup: true` and signal an arbitrary
  group; (2) child stderr text reached a log field, where free text defeats the redactor; (3)
  `shutdown()` could resolve with a live child and state `draining` when neither signal landed, and a
  terminal state skipped the cascade even when the exit was never observed; (4) a settled id could be
  registered again, letting a late response resolve a new command; (5) the cap decision said "including
  the terminating LF" while the reader measures record bytes only.
- L15 (fix round, parent): the correlator remembers 1024 settled ids and refuses reuse; the transport
  refuses `spawn` + `processGroup: true`, requires all three pipes, logs only stderr byte counts,
  ends a failed escalation in `failed`, and re-runs the cascade when a terminal child never reported
  exit; the reader rejects an impossible record before concatenating a huge write; the cap decision
  now states the shipped rule (record bytes, LF excluded, trailing CR counted, exactly-at-cap
  accepted). Five regressions added — reuse refusal, prompt text absent from logs, seam/group
  refusal, undelivered-signal shutdown, and a registered frame that never reaches the child — plus
  two framing tests for the cap boundary.
- L16 (verification, parent, after the fix round): `pnpm test` 135/135 across 8 suites,
  `pnpm typecheck`, `pnpm lint`, `pnpm exec prettier --check .` and `pnpm build` all exit 0. The
  verifier's `prettier --check` failure on `docs/architecture.md` did not reproduce here; it ran in a
  scratch copy it also contaminated with a package install, so that report is discarded rather than
  acted on.
- L17 (RDD, native review): the whole Wave 1 candidate (`ff5d0fd..7ddd407`, 21 paths, 4351 authored
  lines) was refused at preflight with `lens_context_budget_exceeded` — the complete reviewer
  evidence does not fit the native budget, and no authority was created. Per the offered
  continuation the candidate was reduced to the correction commit
  (`6e968e64..7ddd407`, 11 paths, 496 changed lines), reviewed on lineage
  `review-37b8ae766366ef18` with the risk, resilience and reliability lenses: three reviewer runs,
  verdict `approved`, authority burned by the exact acknowledgement
  (`gentle-ai.review-acknowledged/v1`). Delivery stays ordinary repository policy: nothing is
  pushed, no pull request is opened and the issue is not closed from this session.
- L18 (gap, open): the six implementation slices before the correction commit are covered by the
  independent verifier, 135 tests, typecheck, lint and build, but not by a native review
  transaction: a single transaction cannot hold the whole wave. Splitting them into their own
  chained candidates (`d1acb95`, `7a4f161`, `05e67da`+`469b9ce`, `6e968e6`) is the follow-up, and
  each needs its own review budget.
- L19 (delivery, user-authorized): the user authorized publishing, so L17's "nothing is pushed, no
  pull request is opened" no longer holds. Branch `issue-2` was pushed and
  [#16](https://github.com/pedrozadotdev/gentle-mcp/pull/16) opened against `main` (21 files,
  +4293/−72, `Closes #2`, `Refs #14`). CI passed on Node 22 (28 s) and Node 24 (36 s). The pull
  request body states the review limitation openly instead of implying full native coverage: the
  approved transaction is `6e968e64..7ddd407`. Merge, and therefore the automatic close of #2, stay
  the user's decision.

- L20 (adversarial review, round 1): two blind independent reviewers (`jd-judge-a`, `jd-judge-b`)
  produced 18 findings across the five implementation slices. Four were duplicate reports and two
  were judged not defects: a timed-out frame may still be written (the outcome is `unknown`, so the
  contract already forbids the retry that would misuse it) and escalation cannot reach a grandchild
  whose group leader was already reaped (recorded as the #11 limit above). The rest were fixed.
- L21 (fix round, parent): the confirmed defects were (1) a post-ready handle `error` recorded a
  fabricated exit, so a refused SIGKILL looked like a dead child — reported by both reviewers as
  critical; (2) `shutdown()` settled already-written commands as `shutting_down`/`not-sent`, which
  authorises a retry of a command the child may have run — both reviewers, critical/warning; (3) a
  non-UTF-8 line could decode lossily into a valid-looking frame; (4) `busy` was claimed before
  anything was written; (5) an abnormal exit during a drain was reported `stopped`; (6) records
  delivered after `exit` were dropped silently; (7) a re-entrant `shutdown()` launched a second
  cascade and doubled the signals; (8) the §8.1 write-timeout row, §4.2 edges, §6 fan-out wording and
  the desync-log exception contradicted the code. Seven regression tests were added: strict UTF-8,
  no-busy-without-write, abnormal drain exit, re-entrant shutdown, post-exit record, fabricated-exit
  guard, and the rewritten `shutdown_abandoned` expectation.
- L22 (verification, parent): `pnpm test` 141/141, `pnpm typecheck`, `pnpm lint`,
  `pnpm exec prettier --check .` and `pnpm build` all exit 0 after the round.

- L23 (subscriber isolation, user-requested correction): the transport used to invoke subscribers
  inline from the stdout data handler, which contradicted S16: a blocking handler delayed parsing of
  the bytes already in hand, and a rejected promise from an asynchronous handler escaped as an
  unhandled rejection. `Subscribers` is now a bounded FIFO dispatched in a later check phase:
  `emit` returns immediately, ordering is preserved, handlers are never awaited, and returned
  promises are watched. `maxBufferedEvents` (default 1024) bounds the handoff; overflow evicts the
  oldest non-critical entry first and reports every eviction (`warn`, or `error` for a critical one),
  so a dropped dialog is possible only when the buffer is entirely critical and is never silent.
- L24 (tests, parent): three transport-level proofs were added — a response coalesced with an event
  is correlated while a subscriber busy-waits 40 ms; a response arriving after an unsolicited event
  still correlates; and a burst of four events plus a dialog in one write, with a handoff buffer of
  one, delivers the dialog, discards the ordinary records and logs the overflow. The fan-out suite
  went from 5 to 13 tests: deferred delivery, ordering, synchronous failure isolation, asynchronous
  handler that never resolves, rejected promise with no unhandled rejection, unsubscribe during a
  drain, eviction order, dialog priority over a buffered ordinary record, critical-only overflow
  reported as critical, and the bound validation. Five pre-existing assertions had to be put on the
  dispatch turn (state, exit and desync events now arrive a macrotask later); the event log itself is
  unchanged.
- L25 (verification, parent): `pnpm test` 152/152, `pnpm typecheck`, `pnpm lint`,
  `pnpm exec prettier --check .` and `pnpm build` all exit 0.

- L26 (final isolation round): the contract is now explicit in `subscribers.ts` and in
  `docs/architecture.md` §6 — lightweight non-blocking handlers, no CPU-intensive synchronous work,
  asynchronous work never awaited, every promise a handler starts is its own to handle, CPU-bound
  work in a worker. Both documents say plainly that `setImmediate` gives ordering and a boundary, not
  CPU isolation, so a blocking handler still delays later turns.
- L27 (decision, parent): a critical event that cannot be delivered now fails the transport instead of
  being evicted quietly. Bounded memory still wins — one critical event must go when the queue holds
  only critical ones — but the loss becomes `event_overflow`: pending requests fail, the state goes
  `failed`, and the log says a dialog may never arrive. Without that, a session could wait forever for
  a question it cannot see. The child is not killed (the stream is intact) and `shutdown()` still runs
  the cascade, so this adds no orphan path.
- L28 (tests, parent): a cross-chunk integration test writes an unsolicited event and then the
  correlated response in two separate stdout writes, with an async subscriber whose promise never
  resolves; the response still correlates and the subscriber never resumes. A second test proves the
  critical-overflow path: two dialogs in one write with a buffer of one fail the transport with
  `event_overflow`, reject the in-flight request and log the loss. The fixture's temporary
  `dialogCount` knob was removed again once the seam-driven test replaced it.
- L29 (verification, parent): `pnpm test` 154/154, `pnpm typecheck`, `pnpm lint`,
  `pnpm exec prettier --check .` and `pnpm build` all exit 0.

- L30 (defect, found in final verification): `emit` evicted and synchronously called `onDropped`
  *before* pushing the incoming event. For a critical eviction the transport's callback transitions to
  `failed`, which emits another critical state event through the same instance — so the nested `emit`
  saw a queue one slot under the bound, filled it, and the outer `emit` then pushed a second entry
  without re-checking capacity. With `maxBufferedEvents: 1` the queue reached 2. Bounded memory was
  claimed, not enforced, during exactly the critical-overflow path.
- L31 (fix round, parent): `emit` now pushes first and trims afterwards, and the trim is
  callback-free; every eviction accumulates into an unreported counter and `onDropped` is called
  **once per dispatch turn, after the queue drained**. A callback that emits during reporting only
  appends to an empty queue, so the bound holds at every observable point and overflow reporting
  cannot recurse. Counters still account for every discarded event, and the batch report carries the
  exact count. A `return` in `#drain`'s empty-queue branch also had to become `break`: it skipped the
  reporting step entirely, which the transport-level test caught as a timeout.
- L32 (regression test, parent): `never exceeds the bound when a drop callback emits a critical
  event` uses `maxBufferedEvents: 1` and an `onDropped` that emits another critical event, then
  asserts the bound **synchronously after `emit` returns and from inside the callback** — the two
  points where the old code violated it — plus that every reported drop was critical, that
  `droppedCritical >= 1`, and that the queue is still within bounds after `flush()`. Three existing
  drop assertions moved after `flush()`, because losses are now reported on the dispatch turn.
- L33 (verification, parent): `pnpm test` 155/155, `pnpm typecheck`, `pnpm lint`,
  `pnpm exec prettier --check .` and `pnpm build` all exit 0.
