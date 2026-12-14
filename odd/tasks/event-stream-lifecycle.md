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
  `src/events/wait.ts` — S1, S3, S4, S5, S7, S8, S9, S10 — commit 82ddea0
- T2 `test/event-stream.test.ts`, `test/event-wait.test.ts` (31 tests) — S1, S3, S4, S5, S6, S7,
  S8, S9, S10 — commit 82ddea0
- T3 `src/events/lifecycle.ts`, `src/events/normalize.ts` — S2, S11, S12, S13 — test-first —
  commit _(pending)_
- T4 `src/events/wait.ts` — S8, S9, S10 — commit 82ddea0
- T5 `src/events/desktop-sync.ts` — S14, S15 — test-first — commit _(pending)_
- T6 `src/events/index.ts` — S1, S2 — commit _(pending)_
- T7 `test/event-wait.test.ts`, `test/event-lifecycle.test.ts`, `test/desktop-sync.test.ts` — S8-S15
  — commit _(pending)_
- T8 `docs/architecture.md`, `docs/protocols.md` — S16 — commit _(pending)_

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
- L3 (orchestrator, decision): dialog answer transport stays out of scope (#6, parallel workstream).
  The stream observes dialog arrivals and exposes them as protected events plus a `dialog_pending`
  wait target, so acceptance criterion "wait for dialog arrival" is met without inventing a pending
  answer table that #6 owns.
