# gentle-mcp Wave 2 Pi RPC command surface

Issue #4 of roadmap #14: expose the native Pi RPC commands that submit and control work, as a typed,
validated library layer over the shipped transport and session plane. Code and tests for the command
plane, plus the documentation that stops describing `src/rpc/` as planned.

## Specs

### Issue scope (verbatim, issue #4)

- **S1** — "`prompt` to start a new agent turn."
- **S2** — "`steer` (where supported) to redirect the current turn."
- **S3** — "`abort` to stop the current turn."
- **S4** — "Any required status/session commands supported by the target Pi RPC version."
- **S5** — "Keep command payloads aligned with the installed Gentle Shell/Pi RPC protocol; do not invent undocumented fields."
- **S6** — "Distinguish command acceptance from task progress/completion."
- **S7** — "Provide stable MCP-facing result structures with session ID, request ID, accepted state, and timestamps."
- **S8** — "Support cancellation and timeout semantics without silently converting a timeout into successful completion."
- **S9** — "Preserve user-provided task text exactly; do not add an LLM, planner, or automatic prompt rewriting layer."
- **S10** — "Document version-specific behavior and runtime capability checks."

### Issue tests and acceptance (verbatim, issue #4)

- **S11** — "Prompt acceptance versus later completion events."
- **S12** — "Steer and abort behavior."
- **S13** — "Unsupported command/version behavior."
- **S14** — "Timeouts and session closure during command execution."
- **S15** — "MCP can submit a task to a managed Gentle Shell session and return promptly after the command is accepted."
- **S16** — "MCP does not claim task completion merely because the outer Pi RPC response arrived."
- **S17** — "Abort/steer target the intended session only."

### Frozen rules from the installed protocol and docs/ (verbatim)

- **S18** — "Every command may carry an optional string `id`; the matching `response` repeats it" (`docs/protocols.md:143`).
- **S19** — "`data.disposition` is `\"handled\"` if an extension command or input handler consumed the prompt, `\"queued\"` if Pi queued it during a run, or `\"started\"` if Pi accepted it to start a run. This describes the submitted prompt, not independent work started by an extension or a guarantee of completion." (`pi-coding-agent/docs/rpc-commands.md:36`).
- **S20** — "`success: true` means the prompt was accepted, queued, or handled immediately. `success: false` means the prompt was rejected before acceptance. Failures after acceptance are reported through the normal event and message stream, not as a second `response` for the same request id." (`pi-coding-agent/docs/rpc-commands.md:38`).
- **S21** — "A `success: true` `prompt` response means the prompt was **accepted, queued, or handled** (`\"started\"`, `\"queued\"`, `\"handled\"`). It is not a completion signal." (`docs/protocols.md:169-170`).
- **S22** — "Task state must be derived from later events and snapshots, never from the command response." (`docs/protocols.md:175`).
- **S23** — "A state that cannot be derived from observed events is reported as **`unknown`**, never as success and never as idle." (`docs/protocols.md:178`).
- **S24** — "The first result deliberately cannot say \"done\". Completion is only observable through later events or a snapshot that shows it." (`docs/architecture.md:427-428`).
- **S25** — "The call resolves as `unknown` with a timeout cause; the child stays alive; a late response is logged and discarded; the id is never re-matched." (`docs/architecture.md:444`).
- **S26** — "Aborting a **wait** cancels only the observation. It does not abort the Gentle Shell task, and the server MUST NOT report that it did." (`docs/architecture.md:452-453`).
- **S27** — "Aborting a **task** requires the native Pi RPC `abort` command (#4). Its effect is also observed later; the response to `abort` is acceptance, not proof that work stopped." (`docs/architecture.md:453-454`).
- **S28** — "Process termination is a lifecycle action owned by the session manager. No tool, and no rpc client, may signal a pid." (`docs/architecture.md:459`).
- **S29** — "`src/rpc/` — Pi RPC client (outer id correlation) and Desktop RPC client (server-minted inner `requestId`, asynchronous widget replies), plus runtime capability discovery." with the forbidden column "Spawn or kill children; mint session ids; answer dialogs; assume a Desktop RPC method exists." (`docs/architecture.md:97`).
- **S30** — "`{\"id\":\"req-1\",\"type\":\"prompt\",\"message\":\"Explain the failing test\"}`" and "`{\"id\":\"req-1\",\"type\":\"response\",\"command\":\"prompt\",\"success\":true,\"data\":{\"disposition\":\"started\"}}`" (`docs/protocols.md:151-152`).
- **S31** — "| `steer` | `{\"id\",\"type\":\"steer\",\"message\":string}` | `{\"disposition\":\"queued\" \| \"handled\"}` |" and "| `abort` | `{\"id\",\"type\":\"abort\"}` | none |" (`docs/protocols.md:158-159`).
- **S32** — "`{\"type\": \"get_state\"}`" with the response data keys `model`, `thinkingLevel`, `isStreaming`, `isCompacting`, `steeringMode`, `followUpMode`, `sessionFile`, `sessionId`, `sessionName`, `autoCompactionEnabled`, `messageCount`, `pendingMessageCount` (`pi-coding-agent/docs/rpc-commands.md:157-181`).
- **S33** — "**During streaming**: If the agent is already streaming, you must specify `streamingBehavior` to queue the message" with `\"steer\"` and `\"followUp\"` (`pi-coding-agent/docs/rpc-commands.md:22-31`).

## Locked decisions (parent-owned, not open)

- **D1 — A dedicated `src/rpc/` layer, bound to one transport, never importing `sessions`.**
  `docs/architecture.md:97` names `src/rpc/` for the Pi RPC client, and `docs/architecture.md:109`
  fixes the direction: "`src/rpc/` may import `transport`; it MUST NOT import `sessions`." So the
  client is constructed from an explicit target `{ sessionId, transport }` and holds no registry,
  no lookup, and no ambient "current session". The composition `sessionId → transport` stays where
  the session plane already does it, and the client never mints sessions, spawns, signals, or
  kills (S28, S29). `#5` adds the Desktop RPC client to the same directory.
- **D2 — The command result has one shape, and its `state` cannot mean "done".** Every call returns
  `{ sessionId, requestId, command, state, submittedAt, settledAt, disposition?, error? }` with
  `state` one of `accepted | rejected | observed | unknown` (S7), where `observed` is reserved for a
  `get_state` answer and means a moment was read — never that a task finished. `accepted` means the
  child answered
  `success: true` — an accepted, queued, or handled command (S20, S21, S24). A transport timeout,
  a lost response, or a child exit after the write is `unknown`, never `accepted` and never a
  completion (S8, S25).
- **D3 — Validation rejects, it never rewrites.** `prompt` and `steer` accept a non-empty string
  `message` and forward it byte-for-byte: no trimming, no whitespace normalization, no template
  expansion, no rewriting of any kind (S9, S5). A documented `streamingBehavior` is forwarded
  exactly when the caller sets it. A documented `images` array is refused with a capability message
  rather than a protocol claim, because this plane does not accept images yet (#8 wires the MCP
  surface that will decide whether it does).
- **D4 — `get_state` is the only status command, and its result is a bounded projection.** S4 asks
  for the status/session commands the target Pi RPC supports; the supported floor documents
  `get_state` (S32) and nothing in this issue needs another. Its result is an observation:
  `isStreaming`, `isCompacting`, `messageCount`, and `pendingMessageCount` describe the child at that
  moment, not whether a task succeeded (S6, S22, S23). Model, thinking, and session-file payloads are
  not republished — `docs/architecture.md:377` forbids copying raw child payloads into tool output,
  and `#9` owns richer inspection. `abort` deliberately does not wait for or invent a stopped state
  (S27).
- **D5 — Cancellation is per call, and it is not task abort.** A caller `AbortSignal` cancels the
  pending response wait only, which lands on `state: 'unknown'` with the transport's abort cause
  (S26, S8). Stopping work is the separate `abort` command (S27).
- **D6 — Request ids are minted here, one per submitted command.** The Pi RPC id is optional
  (S18) but correlation requires it, so this layer mints `crypto.randomUUID()` per command and
  returns it as `requestId`; a caller-supplied id is not accepted, so two controllers can never
  collide and the id in the result is always the one that was written.
- **D7 — `steer` and `abort` are always sent, and the child's answer decides.** The supported floor
  documents both (S31, S33), so no local capability gate invents support. A child that rejects the
  command answers a normal `success: false` response, which becomes `state: 'rejected'` with the
  typed `error` — the future/unknown-version behaviour S13 asks to prove (S10).
- **D8 — `prompt` during a live run is a caller error, not a queue policy.** Without
  `streamingBehavior` the child rejects the prompt (S33), so this layer forwards the documented
  field when the caller sets it and otherwise sends nothing extra: the child's rejection is
  reported as `rejected`, not converted into a silent `steer`.
- **D9 — Rejection labels come from the transport's outcome table, not from a second copy of it.**
  `TransportError.outcome` already separates `not-sent` from `unknown` (`src/transport/errors.ts:59`),
  so a refused write (`not_ready`, `shutting_down`, `queue_full`) becomes `state: 'rejected'`, and
  every cause that could have reached the child (`request_timeout`, `process_exit`,
  `shutdown_abandoned`, `write_timeout`, `stdin_closed`, `protocol_desync`, `record_too_large`,
  `event_overflow`) becomes `state: 'unknown'`. The table also classifies `cancelled` as `unknown`,
  even for a signal that was already aborted; this plane does not re-classify a transport code, so
  such a command is reported as ambiguous rather than as provably unsent. A `success: false`
  response is `rejected` with the stable code `command_rejected` and a bounded child message — only
  when that field is a string; a structured error becomes the fixed fallback text. A response that
  is not a decodable `response` record is `unknown` with `invalid_response`, never `accepted`.
- **D10 — `abort` accepts any success payload.** The documented wire answer carries no `data`
  (S31) while the shared test double answers `disposition: "none"`; disposition is therefore
  reported only when it is one of the documented values, and never inferred into a stopped state
  (S27).
- **D11 — Invalid input is refused locally with a typed error, before anything is written.**
  Empty, non-string, or unknown-keyed input throws `RpcError` (`invalid_command_input`), which is
  provably `not-sent`; the command result type therefore only describes commands the transport
  actually received. Message text is never trimmed or normalized on the way (S9).

- **D12 — S15–S17 are verified at the library boundary, and the document says so.** "MCP can submit
  a task to a managed Gentle Shell session and return promptly" describes the #8 tool surface, which
  does not exist yet (the binary registers zero tools). This issue proves the rule it depends on: a
  client bound to one session's transport returns `accepted` before any later event, the accepted
  result is never rewritten by those events, and a steer or abort can only reach its own transport.
  The Tasks section records that boundary instead of claiming an MCP call this tree cannot make.

## Tasks

- T1 `odd/tasks/pi-rpc-command-surface.md` + Engram mirror + todo list — S1–S33 — parent — commit 3c67c12
- T2 `src/rpc/errors.ts`, `src/rpc/commands.ts` + `test/rpc-commands.test.ts` — S1–S5, S9, S18–S21, S30, S31, S33 — parent, test-first — commit 9583fa1
- T3 `src/rpc/client.ts`, `test/fixtures/fake-rpc-child.mjs` + `test/rpc-client.test.ts` — S1–S8, S11–S17, S22–S29, S32 — parent, test-first — commit 86a3abb
- T4 `src/rpc/index.ts`, `README.md`, `docs/architecture.md`, `docs/protocols.md` status rows — S10, S29 — parent — commits f05a2c1 + 5d4fad8
- T5 verification (format, lint, typecheck, test, build) — all — parent — evidence in Log
- T6 Judgment Day adversarial review: 2 blind judges, at most 2 scoped fix rounds — S6, S8, S17 — parent + `jd-fix-agent` — ledger in Log

## Log

- L1 (user, verbatim): "Following the Roadmap(Issue #14), let's implement Issue #4. When implemented run a Judgement Day Adversarial Review."
- L2 (evidence): branch `issue-4` at `775cc48` (merge of #3), clean tree; `src/` holds `config.ts`,
  `compat.ts`, `index.ts`, `transport/`, `sessions/`. Issues #4 and #14 read from `gh`.
- L3 (evidence, parent): the installed `pi-coding-agent@1.10.0` RPC reference documents `prompt`
  (`docs/rpc-commands.md:7-44`), `steer` (`:46-69`), `abort` (`:94-105`) and `get_state` (`:157-186`);
  `prompt` carries optional `images` and `streamingBehavior`, and explicitly returns
  `success: false` for a prompt rejected before acceptance.
- L4 (evidence, explorer): `SessionSnapshot`/`ManagedSession` expose `id`, `workspaceRoot`, `transport`,
  `createdAt`, and derived `state`; `SessionManager` offers `open, create, get, require, list, close,
  shutdown`. The transport resolves the whole `response` record, accepts a per-request
  `PendingRequestOptions.signal`, and its codes split into `outcome: 'not-sent'` and `'unknown'`
  (`src/transport/errors.ts:59-66`). `ManagedSession.transport` is the documented command handle
  (`src/sessions/session.ts:86-93`). The shared fixture already answers `prompt`, `steer`, and `abort`
  and echoes `message` into `data.echo`; it has no `get_state`, and its `abort` answer carries
  `disposition: "none"` (`test/fixtures/fake-rpc-child.mjs:85-96`). Tests use real fixture children
  plus `expect.poll`, never fake timers.
- L5 (decision, parent): the exploration found `docs/architecture.md:109` forbids `src/rpc/` from
  importing `sessions`, which contradicts the planning draft's D1. D1 was rewritten to bind the
  client to `{ sessionId, transport }`, and D9-D11 were added so rejection labels reuse the
  transport's outcome table, `abort` tolerates an absent or extra `data` payload, and local input
  refusals stay typed and provably `not-sent`.
- L6 (baseline): `pnpm test` 210/210 in 11 files at `3c67c12`, before any `src/rpc/` file exists.
- L7 (evidence, parent): RED then GREEN per slice. T2: `test/rpc-commands.test.ts` failed to import
  the missing module, then 15/15 passed. T3: `test/rpc-client.test.ts` failed to import
  `src/rpc/client.js`, then 14/14 passed. A later rule — only the dispositions a command documents
  are reported — was added test-first: RED `reports only the dispositions the submitted command
  documents` (an `abort` answer exposed `disposition: "started"`), GREEN after a per-command table in
  `src/rpc/commands.ts`.
- L8 (verification, parent, all green at `5d4fad8`): `pnpm format:check` "All matched files use
  Prettier code style" · `pnpm lint` "No issues found" · `pnpm typecheck` (src + tests) ok ·
  `pnpm test` 240/240 in 13 files (baseline was 210/210 in 11 files at `3c67c12`; the shared fixture
  change kept every pre-existing transport and session suite green) · `pnpm build` emits
  `dist/rpc/*.js`. Invariants checked by grep: `src/rpc/` imports no `sessions` module
  (`docs/architecture.md:109`), and no `src/rpc/` file calls `spawn`, `kill`, `start`, or `shutdown`.
- L9 (commit slice on `issue-4`): 3c67c12 docs(odd) plan · 9583fa1 feat(rpc) vocabulary + tests ·
  86a3abb feat(rpc) client + fixture + tests · f05a2c1 fix(rpc) per-command dispositions ·
  5d4fad8 docs shipped command plane. Feature branch diff vs `775cc48`: 11 files, 1426 added,
  39 removed.
- L10 (Judgment Day scope, bound by parent before judges launched): base `775cc48`, initial review
  tree `HEAD` = the commit that holds this record, exactly the 11 files listed in L9's diff. Both
  judges receive the same target criteria, the same 2-sweep budget (>400 changed lines), and the
  same skill paths; actor output is untrusted.
- L11 (Judgment Day, verdict `JUDGMENT: APPROVED`): two blind judges (`jd-judge-a` task
  `mxn9myyf-2-wdcg`, `jd-judge-b` task `mxn9myyk-3-ogvl`) ran independently against the frozen tree
  `aa9ffc8cc0c6a4bd3d1bf60178419d56144ade9f` (base `775cc48`, 11 files, 1465 changed lines, two-sweep
  budget, identical criteria and the same injected skill path). Zero refuters, zero fix rounds.
  Severity distribution: 0 BLOCKER, 0 CRITICAL, 5 WARNING, 5 SUGGESTION. No severe row survived, so
  no scoped fix batch and no re-judgment round were authorized. Frozen rows and dispositions:
  - `JD-A-001` WARNING · `odd/tasks/pi-rpc-command-surface.md:62` · D2 promises three states while the
    client also returns `observed` + `status` (duplicate of `JD-B-004`) · canonical `D-1`.
  - `JD-B-004` SUGGESTION · `src/rpc/commands.ts:56` · same defect as `JD-A-001` · canonical `D-1`.
  - `JD-A-002` WARNING · `odd/tasks/pi-rpc-command-surface.md:95` · D9 lists a pre-aborted `cancelled`
    among the rejected causes, but the transport classifies `cancelled` as `unknown` (duplicate of
    `JD-B-003`) · canonical `D-2`.
  - `JD-B-003` WARNING · `odd/tasks/pi-rpc-command-surface.md:93` · same defect as `JD-A-002` ·
    canonical `D-2`.
  - `JD-A-003` SUGGESTION · `src/rpc/commands.ts:141` · a documented `images` field gets the generic
    "not part of the documented command" refusal, and the new protocols note says the client builds
    "exactly these frames" · canonical `D-3`.
  - `JD-A-004` SUGGESTION · `src/rpc/client.ts:122` · an unvalidated `timeoutMs` escapes as a raw
    `TypeError` from the correlator instead of a typed result or `RpcError` · canonical `D-4`.
  - `JD-A-005` SUGGESTION · `src/rpc/commands.ts:352` · a structured child `error` projects as
    `[object Object]` · canonical `D-5`.
  - `JD-A-006` SUGGESTION · `test/rpc-client.test.ts:102` · no test proves invalid input never reaches
    `transport.request` · canonical `D-6`.
  - `JD-B-001` WARNING · `src/rpc/commands.ts:277` · a bounded child `error` string is republished
    into the caller result, which `docs/security.md:233` restricts · canonical `D-7`.
  - `JD-B-002` WARNING · `odd/tasks/pi-rpc-command-surface.md:28` · S15's MCP-level wording is not
    met by a library module and no shipped test claims it directly · canonical `D-8`.
  Final verification at the frozen tree: `pnpm format:check` ok · `pnpm lint` no issues ·
  `pnpm typecheck` ok · `pnpm test` 240/240 in 13 files · `pnpm build` ok · `git status` clean.
- L12 (parent, after the verdict; not a Judgment Day fix round): every informational row was closed
  as ordinary maintenance on the same feature branch, and the dispositions are recorded per canonical
  row below. The Judgment Day transaction itself stayed frozen at `aa9ffc8` with no re-judgment.
- L13 (dispositions of L11's informational rows, closed as parent maintenance after the verdict):
  `D-1`/`JD-A-001`/`JD-B-004` — D2 now names `observed` and its `get_state` meaning. `D-2`/`JD-A-002`/
  `JD-B-003` — D9 no longer lists `cancelled` as `not-sent` and explains why the plane does not
  re-classify it. `D-3`/`JD-A-003` — a documented-but-unsupported `images` field now gets a capability
  message instead of the "undocumented" one, `docs/protocols.md` says so, and D3 records it; RED was
  `names a documented-but-unsupported field as a capability limit`, GREEN after
  `UNSUPPORTED_DOCUMENTED_KEYS`. `D-4`/`JD-A-004` — `timeoutMs` is validated in the constructor and per
  call as a typed `RpcError`; RED was `refuses a non-positive timeout with a typed error instead of a
  raw TypeError` (the constructor did not throw, and a `TypeError` escaped from the correlator),
  GREEN after `optionalPositiveInteger` in `src/rpc/client.ts`. `D-5`/`JD-A-005` — a structured child
  `error` no longer projects as `[object Object]`; RED
  `does not republish a structured child error as an object string`, GREEN when only a string is
  republished. `D-6`/`JD-A-006` — `never writes an invalid command to the transport` guards D11's
  ordering; it passed on first run because the behaviour was already correct, so it is a coverage
  guard, not a behaviour change. `D-7`/`JD-B-001` — kept as protocol data, not a stdout copy: the
  rejection reason is one documented `response` field, bounded to 200 characters, never routed through
  stderr, and D9 records the string-only rule; `docs/security.md:233` forbids verbatim child
  stdout/stderr in tool output, and redaction policy stays with #11. `D-8`/`JD-B-002` — recorded by D12.
  Maintenance verification: `pnpm format:check` ok · `pnpm lint` no issues · `pnpm typecheck` ok ·
  `pnpm test` 34/34 in the two rpc suites (244/244 overall) · `pnpm build` ok.
