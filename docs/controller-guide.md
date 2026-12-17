# External controller guide

This guide defines the control loop an external bot or autonomous controller runs against
`gentle-mcp` over MCP stdio: start a session and task, observe progress, answer routine dialogs
autonomously, escalate human-only decisions through the controller's own channel, and finish
cleanly.

Related documents:

- [`./operations.md`](./operations.md) — installation, configuration, MCP client setup, first task,
  troubleshooting, and release/upgrade.
- [`./mcp-tools.md`](./mcp-tools.md) — every tool's inputs, result shapes, and error codes.
- [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md) — the responsibility split
  and controller-side dialog policy this guide operationalizes.
- [`./security.md`](./security.md) — threat model, trust boundaries, consent, secrets, environment
  policy, and resource limits.
- [`./protocols.md`](./protocols.md) — wire-level Pi RPC and Gentle Shell Desktop RPC contracts,
  correlation layers, and failure rules.

## 1. Responsibility split

`gentle-mcp` is a **passive control and transport adapter**. It exposes pending dialogs, their
provenance, and a one-time response transport. It does not call a human, present a UI, contain an
LLM, or decide whether a dialog may be answered.

| Concern                                                                                        | Owner                         |
| ---------------------------------------------------------------------------------------------- | ----------------------------- |
| Admit, list, and preserve dialog questions, options, context, and metadata                     | `gentle-mcp`                  |
| Validate session ownership, dialog incarnation, expiry, one-time consumption, and answer shape | `gentle-mcp` before any write |
| Decide whether a dialog is routine or human-only, and whether it is inside task scope          | External controller           |
| Answer routine in-scope technical choices autonomously                                         | External controller           |
| Escalate human-only decisions through its own human channel                                    | External controller           |
| Supply the exact answer or authorized human decision                                           | External controller           |
| Write the `extension_ui_response` frame and report the delivery outcome                        | `gentle-mcp`                  |
| Call a human, host a UI, or run a model/provider                                               | Nobody in this repository     |

The controller is the **decision owner**. `gentle-mcp` never answers a dialog on its own behalf,
never selects a default, never derives consent from a prompt, status, prior session, or capability
flag, and never fabricates an `extension_ui_response` frame the controller did not supply.

`GENTLE_SHELL_INTERACTIVE_HOST=1` is a **capability flag**, not authentication, authorization, or
evidence of human consent. `gentle-mcp` forces it to `"1"` for managed RPC children so Gentle Shell
exposes answerable RPC-host UI dialogs and its Desktop RPC surface; it is omitted from the non-RPC
version probe and is never inherited from the host or client. The controller must never cite that
flag, a pending dialog, an answerable transport, an accepted prompt, a tool description, or this
guide as evidence that a human authorized an action.

## 2. The complete control loop

The loop uses only MCP tools and blocks with wait calls instead of busy polling.

```text
1. start
   gentle_create_session({workspace})              -> sessionId + SessionSnapshot
   gentle_start_task({sessionId, prompt})          -> command acceptance, not completion

2. observe
   gentle_wait_for_event({sessionId, eventTypes, afterSequence, timeoutMs})
   gentle_get_events({sessionId, afterSequence, limit})
   gentle_get_status({sessionId, sections?})

3. inspect pending dialog
   gentle_get_pending_dialogs({sessionId})
   gentle_get_dialog({sessionId, dialogId})

4. classify
   routine in-scope technical choice -> answer autonomously with an advertised option/value
   human-only / out-of-scope / unclear  -> leave pending and escalate via the controller channel

5. answer or escalate
   gentle_answer_dialog({sessionId, dialogId, incarnation, answer})
   gentle_cancel_dialog({sessionId, dialogId, incarnation})   # dismissal only, never consent
   or: ask the human, wait for their explicit answer, re-read the dialog, then answer

6. continue or finish
   repeat observe/wait until the task has observed evidence or a human decision is pending
   gentle_close_session({sessionId})               -> terminal snapshot and clean release
   let the MCP client close stdio, or send SIGTERM/SIGINT to the server
```

### 2.1 Start

1. Call `gentle_create_session` with an **absolute** workspace directory inside a configured
   `workspaceRoots` entry. Creation validates and canonicalizes the workspace, runs the Gentle Shell
   compatibility gate, spawns one long-lived `gentle-shell --mode rpc` child, and returns only
   after the child is launched and validated. It does not wait for a task. The result carries the
   server-minted `sessionId` and the session's `SessionSnapshot`. Every other tool addresses that
   `sessionId`.
2. Call `gentle_start_task` with a non-empty prompt. The call resolves when the child responds to
   the Pi RPC `prompt` command. Its `state` is `accepted`, `rejected`, or `unknown` (plus
   `observed` in the shared command vocabulary, which `prompt` does not produce). `accepted: true`
   means **only** that the child acknowledged the command; it is never task completion. A
   `started` or `handled` disposition may begin a new run; `queued` means the prompt was appended
   to the turn already running.
3. `gentle_steer_task` delivers one message to an already running session; the call returns when
   the child acknowledges or refuses the steer, not when the session acts on it. `gentle_abort_task`
   asks the child to abort; acceptance is not proof that work stopped—confirm through the event
   stream or status. Neither command is a completion signal.

### 2.2 Observe

- `gentle_wait_for_event` blocks until a matching event exists or the bounded wait ends. Its
  `outcome` is `matched`, `timeout`, `closed`, or `cursor_lost`. A `timeout` is only the end of one
  bounded wait; call again to keep observing. Pass `eventTypes` to filter, and pass the `seq` of the
  last observed event as `afterSequence` for the next wait. The returned `cursor` is your own
  `since` (or default), not the matched event's sequence; reusing that cursor re-observes the same
  match.
- `gentle_get_events` reads retained events in sequence order. Pass the returned `cursor` as the next
  `afterSequence`. The page reports `truncated`, `lost`, `lostComplete`, and the derived stream
  `status`.
- `gentle_get_status` returns the session snapshot, the event-stream status (including the latest
  task observation and pending dialogs), and a `desktop` block with capability state and advertised
  contract. Passing `sections` also reads a Desktop `get_snapshot` selection when the session
  advertises it. A missing, closing, or unsupported Desktop RPC surface is reported inside `desktop`
  (`capabilitiesError` / `snapshotError`) and never fails the whole status call.
- Event kinds include `session_state`, `child_record`, `dialog_requested`, `dialog_retired`,
  `command`, `task`, `process_exit`, `desync`, `truncated`, `desktop_event`,
  `desktop_sequence_gap`, `desktop_resync`, `session_switch_attempt`, and `session_switched`.
  Sequence numbers are assigned once at publish time and are never reordered or reused; dropped
  events do not consume a sequence number and are reported as loss ranges and counters instead.

### 2.3 Prompt acceptance versus completion and unknown task states

The task observation in `gentle_get_status` (and `events.task`) is derived only from observed
evidence:

| State               | Evidence that produces it                                                            |
| ------------------- | ------------------------------------------------------------------------------------ |
| `none`              | No task evidence has been observed for this session.                                 |
| `accepted`          | The child accepted a prompt (`started` or `handled` disposition, or no disposition). |
| `running`           | Child busy state or a child record arrived as progress evidence.                     |
| `waiting_for_input` | A blocking dialog request was observed.                                              |
| `failed`            | The session reported failure or a protocol desync.                                   |
| `process_exited`    | The child process exited.                                                            |
| `unknown`           | The child became idle without a completion signal, or an open run lost its evidence. |

The vocabulary also names `completed` and `aborted`, but the shipped derivation **never produces
either**: the supported Gentle Shell contract has no child record that reports completion or abort.
A child that reports `idle` maps to `unknown`, not to success. Never turn `accepted`, `idle`,
silence, an accepted `abort`, or a closed stream into a claim that the task completed. Treat an
`unknown` state as unknown and report what was actually observed (child records, events,
`process_exit`, snapshot facts). A late accepted prompt after `process_exited`/`failed` is recorded
as a command observation but does not reopen a run; only `completed`/`aborted` would end one task
while leaving the session able to start another.

### 2.4 Inspect and classify dialogs

1. `gentle_get_pending_dialogs` lists this session's answerable dialogs in arrival order, with
   `pendingCount`, `capacityExceeded`, and each dialog's options, context, metadata, incarnation,
   deadline, and lifecycle state. An empty list means no question reached the pending table; a
   question refused for an unsupported method or a full table is reported only on the dialog event
   queue, which no tool exposes, so an empty list is not proof that the child is running freely.
2. `gentle_get_dialog` reads one dialog by id whether it is pending or already settled, including
   its `method`, `title`, `message`, `options`, `placeholder`, `prefill`, `multiSelect`, `context`
   (`toolName`, `toolCallId`, `questionIndex`), `metadata`, `incarnation`, `deadlineAt`, `state`,
   `settledAt`, `answer`, and `answerOutcome`. The child's raw record is not republished; every
   observed field that was not normalized into a named field is preserved in `metadata`. Options
   are the exact labels the child advertised.
3. Classify the question using the dialog's method, title, message, options, context, metadata, and
   the authorized task scope before answering.

### 2.5 Autonomous answering policy

The controller **may answer a dialog itself without involving a human** when all of these hold:

- the decision is a technical, implementation, testing, or low-risk reversible choice;
- the choice is within the task scope the human already authorized;
- the answer follows from requirements already present in the task and observed context;
- the question does not require a preference, secret, consent, authorization, deployment approval,
  or a destructive/irreversible action.

Routine `ask_user_question` / `ask_user_choice` dialogs are therefore not human-only by default.
Answer with a reasoned choice that uses an advertised exact option label (for `select`) or a valid
typed answer for the dialog's method.

`select` and `confirm` are generic Pi extension methods. The controller must classify their
provenance and semantics from `method`, `title`, `message`, `options`, `context`, and `metadata`
before answering; if their origin or consequence is unclear, treat them as human-only and escalate
rather than guessing.

### 2.6 Escalation to the controller's human channel

The controller must **leave the dialog pending** and ask its own human through its own chat/bot
channel when the decision involves any of these categories:

- a user preference or a missing business requirement;
- a secret or credential;
- provider consent or account authorization;
- maintenance authorization;
- production deployment approval;
- a destructive or irreversible action;
- a decision outside the granted task scope;
- an unclear generic `select`/`confirm` prompt whose origin or consequence cannot be classified.

Escalate with the dialog provenance (session, dialog id, incarnation, method, title, message, exact
options, context, metadata, deadline). Wait for the human's explicit answer, re-read the dialog if
it may have changed or expired, and then deliver the human's exact authorized answer using the
current incarnation. Do not silently choose a closed provider consent/authorization option, invent
an opaque option token, or reinterpret a human authorization as an ordinary technical selection.
`gentle_cancel_dialog` (or a `cancel` answer) dismisses a question; cancellation is not approval
and must not be used to fake a negative consent answer.

### 2.7 Option, incarnation, settlement, and delivery rules

The server enforces these rules before writing any frame:

- **Session ownership.** A dialog id belongs only to the session that minted it. Reading or
  answering it from another session is refused as `dialog_not_found`.
- **Exact answer shape.** `kind: "value"` is for `select`, `input`, and `editor`; `kind: "confirm"`
  is for `confirm` with a boolean `confirmed`; `kind: "cancel"` dismisses any tracked dialog. A
  kind that does not match the advertised method is refused with `invalid_dialog_answer`. Nothing
  is coerced, defaulted, or synthesized.
- **Exact select labels.** For `select`, the `value` must equal one of the exact labels the child
  advertised. No provider token is minted or guessed by the controller or the server.
- **Incarnation.** Every answer must carry the `incarnation` read from the dialog view. The
  incarnation is a monotonic admission number for that exact request; a missing or stale number is
  refused with `dialog_incarnation_mismatch` before any write, even when the dialog id was never
  reused. An id the child reused opens a new incarnation, so an answer formed for the old question
  cannot address the new one.
- **One-time consumption.** Exactly one answer is accepted per dialog. A second answer is refused
  with `dialog_already_answered`. Expired dialogs are settled `expired`; a late answer is refused
  with `dialog_expired`. A closed session's dialogs settle `closed`; answering one fails with
  `dialog_session_closed`. An id the session never tracked is `dialog_not_found`.
- **Expiry is state, not an answer.** The server deadline is `min(configured dialogTimeoutMs,
advertised timeout)`. Expiry writes no frame, chooses no default, and never infers the child's own
  auto-resolution; silence is never consent.
- **Delivery outcome.** A successful answer reports top-level `outcome: "sent"` (the frame was
  written), `state: "answered"` or `"cancelled"`, the exact written `frame`, and the settled dialog.
  A provably unsent write (`not-sent`) fails with `dialog_write_failed` (`outcome: "not-sent"`)
  and returns the dialog to `pending` (or reports `closed`/superseded if the table changed while the
  write was in flight). Any other write failure may have reached the child:
  the dialog stays consumed and fails with `dialog_write_unknown` (`outcome: "unknown"`). Never
  replay an `unknown` answer blindly.

## 3. Failure and unknown-outcome handling

Every tool failure is an MCP error result (`isError: true`) with
`structuredContent.error = { code, message, outcome?, sessionId?, dialogId?, method?, remoteCode?,
capabilities? }`. The free-text `content` repeats `${code}: ${message}`. Read the machine `code`
instead of matching message text.

- **`outcome: "not-sent"`** means the request provably never reached the child (local validation,
  unadvertised method, input/rate/concurrency refusal, pre-write dialog refusal). Retrying after
  correcting the cause is safe.
- **`outcome: "unknown"`** means the request may or may not have reached the child (timeouts,
  cancellations, malformed replies, transport failures, `dialog_write_unknown`,
  `response_too_large`). Do not replay it blindly; re-read status, events, dialogs, or Desktop state
  to establish what happened, and surface still-unknown outcomes honestly.
- **Tool limits.** Refusals are typed `input_too_large`, `too_many_requests`, `rate_limited` (all
  `not-sent`), and `response_too_large` (`unknown`, because the handler already ran and side effects
  may exist).
- **Dialog failures.** `dialog_not_found`, `dialog_expired`, `dialog_already_answered`,
  `dialog_incarnation_mismatch`, `dialog_session_closed`, and `invalid_dialog_answer` are refused
  before any write. `dialog_write_failed` is `not-sent`; `dialog_write_unknown` is `unknown`.
- **Session and transport failures.** Session errors (`session_not_found`, workspace and compat
  errors, `session_limit_reached`, `shutting_down`, `spawn_failed`) are explicit. Transport errors
  carry `not-sent` or `unknown` according to their outcome table. A child exit turns pending
  commands into `rejected` or `unknown`, never success.
- **Desktop failures.** A call to an undiscovered surface fails with `capabilities_unavailable`; a
  method the session does not advertise fails locally with `unsupported_method` (`not-sent`) and
  `capabilities` describing the advertised contract. `capability_probe_failed` means discovery
  itself failed. `session_switching` (`not-sent`) means wait/re-read before retrying.
  `request_timeout`, `cancelled`, `prompt_rejected`, `malformed_payload`, `remote_error`,
  `internal_error`, and `transport_failure` are `unknown`. `invalid_request` and locally detected
  `request_too_large`, `invalid_section`, `queue_full`, `client_closed` are `not-sent`. For a
  non-protocol remote code, `code` is `remote_error` and `remoteCode` preserves the child's string;
  `not_found` and `sessions_unavailable` are treated as pre-execution `not-sent`, while unknown
  vendor codes stay `unknown`. Use `error.capabilities` (`{state, methods, events}`) to adapt the
  next call instead of assuming a Gentle Shell version supports a method.
- **Event loss and gaps.** Bounded retention can drop events; pages and waits report `truncated`,
  `lost`, `lostComplete`, cumulative `dropped`/`droppedCritical`, and status `lossesComplete` /
  `lossesFrom`. `lostComplete: false` or `lossesComplete: false` means older loss metadata was
  forgotten and the listed ranges are only a suffix—do not infer the gap size from them. A wait
  returns `cursor_lost` when the requested history was already dropped. Stream closure resolves
  waits with `closed` and keeps retained events readable. Desktop sequence gaps publish
  `desktop_sequence_gap` and `desktop_resync` (`applied`, `unsupported`, or `failed`); a failed or
  unsupported resync leaves the gap open.
- **Truncated tool output.** Forwarded Desktop results set `truncated` to a boolean and, when cut,
  add `truncation = { limitBytes, originalBytes, returnedBytes, continuation }`. Job output keeps
  the newest bounded tail; diffs are cut on a UTF-8 character boundary; an oversized generic answer
  is replaced by a bounded preview with explicit byte counts. `continuation` is `"not supported"`
  unless a pagination `nextCursor` is present; never invent a continuation cursor.
- **Unknown task state stays unknown.** An `unknown` task outcome is not a bug to paper over. Report
  the evidence you have—events, `process_exit`, child records, snapshots—and do not fabricate
  `completed` or `aborted`.

## 4. Safety boundaries and non-goals

- **No server-side consent or approval.** The server never answers, classifies, defaults, or
  auto-approves a dialog. `GENTLE_SHELL_INTERACTIVE_HOST=1` is a capability marker only. An
  accepted prompt, pending dialog, answerable transport, or successful tool call is not human
  authorization.
- **No second orchestrator, LLM, or human chat.** This repository contains no model, provider SDK
  call, prompt policy, autonomous decision logic, human chat integration, notification channel, or
  separate UI. The controller owns escalation through its own channel; Gentle Shell remains the
  coding orchestrator and keeps its native agent, subagent, and job behavior.
- **Local stdio trust boundary.** MCP transport is stdio only, with no authentication or per-client
  authorization. Run the server only as the trusted local OS user that owns the workspaces. Remote
  deployment/authentication is outside this release; never expose an unauthenticated remote control
  endpoint.
- **Workspace and capability boundaries.** Workspace roots are explicit, canonicalized, and
  revalidated before every spawn; no tool accepts a client-supplied path, command, or environment
  value. Filesystem and Git mutations are delegated Gentle Shell capabilities inside the
  allow-listed workspace—no MCP-side filesystem/Git primitive and no server-side rollback exists.
- **Read-only inspection, limited forwarding actions.** Configuration, permission, review, profile,
  credential, and usage-refresh mutations are not exposed. Forwarded Desktop actions are limited to
  the read-only inspection surface plus explicit cancellation/switch calls (`cancel_agent`,
  `cancel_job`, `switch_child_session`); cancellation reports only the state the child returned.
- **Data sensitivity.** Diagnostic logs are structured JSON on stderr, redacted and bounded; prompt
  and dialog content is not logged by default. Forwarded data is not uniformly redacted: job output,
  subagent thread text/tool output, and configuration stores are the user's/child's own data and may
  contain sensitive content. Treat tool results and logs as sensitive, and never put credentials in
  the config file.
- **No fabricated state.** The server reports unknown states, refusals, expiries, losses, and
  unsupported capabilities as such. The controller must do the same and must not present silence,
  cancellation, or binding acceptance as consent or completion.

## 5. Closing a session cleanly

When the work is finished, when the child has exited, or when the controller decides to release a
session, call `gentle_close_session`. It closes the dialog table (settling any pending dialog as
`closed`), stops the child, closes the session runtime and stream (resolving any waiters with
`closed`), and returns the final `SessionSnapshot`. Closing an already closed session reports the
final snapshot instead of failing. Retained session history stays readable until the server shuts
down or the bounded retained-runtime history evicts the oldest finished runtime.

Let the MCP client close stdio, or send `SIGINT`/`SIGTERM` to the server. The shutdown controller runs
the release exactly once even when multiple close triggers arrive together, disposes retained
runtimes, and reaps children; an incomplete shutdown is reported on stderr and exits non-zero.
Session children are process-local and are not migrated across server restarts.
