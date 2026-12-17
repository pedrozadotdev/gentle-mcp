# gentle-mcp architecture

> **Status: Wave 5 — transport, sessions, Pi RPC, Desktop RPC, dialogs, event stream, MCP tool
> surface (issues #8 and #9), the autonomous dialog contract (#10), and security hardening
> (issue #11) implemented.**
> `src/transport/` owns spawning, JSONL framing, request correlation, event routing, shutdown, and
> platform-safe process-tree termination (`src/transport/process-tree.ts`). `src/sessions/` owns
> session ids, workspace allow-list and race revalidation, the version probe, and per-session
> lifecycle. `src/rpc/` is the Pi RPC command client; `src/desktop/` is the Desktop RPC client with
> inner-`requestId` correlation and bounded pending calls. `src/events/` carries the headless dialog
> plane (#6) and the ordered bounded event stream with waits and Desktop sequence recovery (#7).
> `src/mcp/` registers the bounded tool surface, wraps every call with input/response/rate/
> concurrency limits (`src/mcp/limits.ts`), and maps all failures to typed error envelopes.
> `src/diagnostics.ts` owns structured JSON stderr diagnostics and redaction; `src/config.ts` owns
> environment parsing, all `GENTLE_MCP_*` resource limits, and the child environment allow/deny
> policy. Issue #1 delivered the design, supported Gentle Shell contract, and package skeleton.
>
> Status labels used in this document:
>
> - `shipped (Wave 0)` — present in this repository as part of the issue #1 skeleton (package
>   metadata, tooling, and the three Wave 0 source modules).
> - `shipped (Wave 1, #2)` — present in this repository under `src/transport/`; the binary does
>   not wire that module up yet.
> - `shipped (Wave 1, #3)` — present in this repository under `src/sessions/`; the binary does not
>   wire it up yet, and the MCP surface that drives it is #8.
> - `shipped (Wave 2, #4)` — present in this repository under `src/rpc/` as the Pi RPC command
>   client; the binary does not wire it up yet.
> - `shipped (Wave 2, #5)` — present in this repository under `src/desktop/` as the Desktop RPC
>   client with mandatory capability discovery; the binary does not wire it up yet.
> - `shipped (Wave 3, #6)` — present in this repository under `src/events/` as the headless dialog
>   plane: UI-request parsing, the per-session pending-dialog table, the bounded dialog event queue,
>   and the per-session controller that answers a dialog exactly once; the binary does not wire it up
>   yet, and the MCP surface that drives it is #8.
> - `shipped (Wave 3, #7)` — present in this repository under `src/events/` as the per-session
>   ordered event stream with wait primitives and Desktop RPC sequence recovery; the binary does not
>   wire it up yet, and the MCP tools that read it are #8.
> - `shipped (Wave 4, #8, #9)` — present in this repository under `src/mcp/` as the MCP server,
>   per-session runtime registry, bounded error/result/output helpers, and capability-aware tool
>   modules. The binary wires the registry, server, and stdio transport together.
> - `shipped (Wave 5, #10)` — the autonomous dialog contract in
>   [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md) and the dialog tool
>   descriptions/tests that keep the server a passive transport adapter.
> - `planned (#N)` — not implemented; the named roadmap issue delivers it.
>
> Related documents: [`./protocols.md`](./protocols.md) owns wire-level detail (frames,
> correlation channels, dialog envelopes, transport framing rules). [`./security.md`](./security.md)
> owns trust boundaries, consent, secrets, and resource limits.
> [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md) owns the controller-side
> dialog decision/escalation policy. This document owns components, process ownership, lifecycle,
> event routing, and recovery.

## 1. Role and position

`gentle-mcp` is a **transport and control adapter** between an external autonomous bot (an MCP
client over stdio) and one or more managed Gentle Shell sessions, each backed by one long-lived
`gentle-shell --mode rpc` child process.

It is deliberately narrow:

- It is **not an orchestrator**. It does not decompose goals, order work, or decide what to do
  next.
- It is **not an LLM host**. It contains no model, provider integration, or prompt policy.
- It **owns no task planning** and no scheduling of its own.
- It **contacts no human**. Escalation is the external bot's responsibility.

The external bot is the brain: it chooses prompts, interprets dialogs, decides answers, and
escalates genuinely human decisions through its own channel. Gentle Shell remains the coding
orchestrator and keeps its native agent, subagent, and job behaviour.

```mermaid
flowchart LR
  bot["External autonomous bot<br/>MCP client"]
  server["gentle-mcp<br/>MCP server over stdio"]
  child["gentle-shell --mode rpc<br/>one child per managed session"]
  ws[("Workspace<br/>files and git state")]
  logs["Operator log sink"]

  bot -- "MCP stdio frames" --> server
  server -- "child stdin: protocol frames only" --> child
  child -- "child stdout: protocol frames only" --> server
  child -. "child stderr: diagnostics" .-> server
  server -. "server stderr: logs" .-> logs
  child -- "reads and writes" --> ws
```

The adapter therefore moves three things and invents none of them: commands to the child, frames
from the child, and answers supplied by the client.

## 2. Locked runtime decisions

These decisions were locked in issue #1. They are not open for revision inside an implementation
task; changing one requires a new decision record in the ODD feature document for the wave that
changes it.

| Area             | Decision                                                                                                      | Requirement it satisfies                                                                                                                                        | Status           |
| ---------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Language         | TypeScript in `strict` mode, ESM only, Node.js `>= 22`                                                        | Typed modelling of both RPC layers and of tool schemas; Node 22 is the floor for the modern `child_process`/stream/`AbortSignal` APIs the transport depends on. | shipped (Wave 0) |
| Package manager  | pnpm with a committed lockfile                                                                                | Reproducible installs for CI and release; no floating transitive dependency graph.                                                                              | shipped (Wave 0) |
| MCP SDK          | Official `@modelcontextprotocol/sdk` v1 line: `McpServer` + `StdioServerTransport`, zod for schema validation | A standards-compliant MCP surface without hand-rolled JSON-RPC framing; schema validation at the tool boundary so malformed input never reaches a child.        | shipped (Wave 0) |
| Tests            | vitest, `test/**/*.test.ts`                                                                                   | Deterministic unit tests for pure modules in Wave 0 and fake-host end-to-end tests in #12; ESM-native, no separate transpile step for tests.                    | shipped (Wave 0) |
| Static checks    | ESLint flat config (`eslint.config.js`) + Prettier                                                            | One formatting and lint contract enforced in CI, so review discusses design rather than style.                                                                  | shipped (Wave 0) |
| Build            | `tsc` to `dist/` with declarations; no bundler                                                                | A single-file distribution entry point (`dist/index.js`) with no runtime loader, matching the single-bin packaging requirement.                                 | shipped (Wave 0) |
| Package identity | Package `gentle-mcp`, exactly one bin: `gentle-mcp` → `dist/index.js`                                         | One install entry point; the initial release exposes no library API and no secondary binaries.                                                                  | shipped (Wave 0) |

Dependency budget: the runtime depends only on the MCP SDK and zod. No LLM SDK, provider client,
scheduler, or orchestration library is added (S17). The package is distributable as a versioned
npm-compatible tarball with a checksum and GitHub Release workflow (issue #13).

## 3. Component boundaries

The module layout mirrors the roadmap waves. Wave 0 delivered exactly three source modules —
`src/index.ts`, `src/config.ts`, `src/compat.ts` — plus the package and tooling configuration;
Wave 1 (#2) adds `src/transport/` and (#3) `src/sessions/` as library modules, Wave 2 adds
`src/rpc/` (#4) and `src/desktop/` (#5) as library modules, and Wave 3 adds `src/events/` — the
headless dialog plane (#6) and the per-session event stream (#7) — as library modules. The
remaining directory rows below are **planned and do not exist yet**, and nothing may import them
until the named issue lands.

| Module               | Single responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | MUST NOT                                                                                                                                                                                                                          | Delivered by                                          |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `src/index.ts`       | Bin entry and composition root: answer `--help`/`--version`, read config, run the startup health check, open the session manager and the runtime registry, build the `McpServer`, connect `StdioServerTransport`, report configuration and health failures on stderr, install signal handlers for shutdown.                                                                                                                                                                              | Parse child protocol frames; write anything other than MCP frames to stdout; contain business logic.                                                                                                                              | shipped (Wave 4, #8)                                  |
| `src/config.ts`      | Parse and validate the environment-driven configuration (`GENTLE_SHELL_BIN`, `GENTLE_MCP_LOG_LEVEL`, `GENTLE_MCP_WORKSPACE_ROOTS`, and the bounded `GENTLE_MCP_*` limits) and build the allow/deny-filtered child environment.                                                                                                                                                                                                                                                           | Spawn processes; read protocol or session state; default a security-relevant setting to a permissive value.                                                                                                                       | shipped (Wave 0; limits/env Wave 5, #11)              |
| `src/diagnostics.ts` | Format structured JSON diagnostics for stderr with level gating, session/correlation fields, bounded messages, and redaction of credential patterns and sensitive environment values.                                                                                                                                                                                                                                                                                                    | Write to stdout; log prompt/dialog content or unbounded payloads; bypass level gating.                                                                                                                                            | shipped (Wave 5, #11)                                 |
| `src/compat.ts`      | Parse the `gentle-shell --version --json` probe (`gentle-shell.version/v1`) and produce a compatibility verdict with an actionable diagnostic.                                                                                                                                                                                                                                                                                                                                           | Spawn a session; interpret protocol frames; guess when the probe output is missing or unparseable.                                                                                                                                | shipped (Wave 0)                                      |
| `src/transport/`     | Own exactly one child process: explicit shell-free spawn, JSONL framing on stdin/stdout, redacted stderr capture, write queue, exit and error observation, and POSIX/Windows process-tree termination (`process-tree.ts`).                                                                                                                                                                                                                                                               | Correlate the wire-level `id` ↔ `response` pairing and own the §4.2 process state; it MUST NOT interpret command semantics, derive task state, or answer dialogs.                                                                 | `shipped (Wave 1, #2; hardening Wave 5, #11)`         |
| `src/rpc/`           | Pi RPC command client (outer `id` correlation): validate `prompt`/`steer`/`abort`/`get_state`, build the documented frames, and project each answer into an acceptance result.                                                                                                                                                                                                                                                                                                           | Spawn or kill children; mint session ids; answer dialogs; turn acceptance into completion; assume a Desktop RPC method exists.                                                                                                    | `shipped (Wave 2, #4)`                                |
| `src/desktop/`       | Gentle Shell Desktop RPC client: typed envelope and local refusals, mandatory capability discovery and per-session gating, inner `requestId` correlation of asynchronous `setWidget` replies, bounded pending table with deadlines and cancellation, snapshot model, and the `session_snapshot` sequence with gap reporting and resync.                                                                                                                                                  | Write a `setWidget` record or any `extension_ui_request`; read the outer Pi response as the domain result; assume a method exists; infer support from the schema version.                                                         | `shipped (Wave 2, #5)`                                |
| `src/sessions/`      | Session registry and workspace lifecycle: mint ids, bind workspace root + child + lifecycle token, validate/revalidate workspace roots around the probe, derive per-session state from transport evidence, tear down.                                                                                                                                                                                                                                                                    | Decide dialog answers; infer task completion; share one child between sessions.                                                                                                                                                   | `shipped (Wave 1, #3; race revalidation Wave 5, #11)` |
| `src/mcp/`           | One thin capability-gated MCP tool per operation: zod input schema, session resolution, delegation to sessions/rpc/events/desktop, typed bounded result, explicit capability metadata on errors, and a server-wide limiter for input/response bytes, per-tool rate, and concurrency (`limits.ts`).                                                                                                                                                                                       | Turn `unknown` into success; hide retries; fabricate consent or completion; assume an unadvertised Desktop RPC method.                                                                                                            | `shipped (Wave 4, #8, #9; limits Wave 5, #11)`        |
| `src/events/`        | One composable plane with two halves. Stream (#7): local sequence numbers and timestamps assigned once, bounded ring with explicit loss accounting, protected dialog events, wait primitives (filters, timeout, cancellation), task/run observations derived only from evidence, and Desktop RPC sequence-gap recovery. Dialog plane (#6): UI-request parsing, the per-session pending-dialog table, the bounded dialog event queue, and the once-only controller that answers a dialog. | Block the child stdout reader on a slow MCP client; drop a dialog silently; buffer without a bound; derive a terminal task state from an absent event; invent a completion signal; answer a dialog the controller did not supply. | `shipped (Wave 3, #6, #7)`                            |

Dependency direction (binding, not a suggestion):

- `src/index.ts` may import `config`, `compat`, `tools`, and `sessions`; nothing may import
  `src/index.ts`.
- `src/tools/` may import `sessions`, `events`, and `rpc`; it MUST NOT touch `src/transport/`
  directly.
- `src/sessions/` may import `transport`, `rpc`, `events`, and `config`.
- `src/events/` may import `transport`, the `rpc` type surface, and the `desktop` client's event
  and error contract — including the `DesktopRpcError` value, because `instanceof` needs a runtime
  binding (`desktop-sync.ts`). Those are the three planes whose observations it normalizes. It MUST
  NOT import `sessions`, `tools`, `index`, or `config`, and it writes to a child solely through the
  transport handle it is given. The `sessions` prohibition is load-bearing: `src/sessions/` imports
  `src/events/` (`session.ts` exposes the per-session dialog table), so an `events → sessions` edge
  would close a cycle.
- `src/rpc/` may import `transport`; it MUST NOT import `sessions`.
- `src/transport/` imports neither `rpc`, `sessions`, `tools`, nor `events`; it emits parsed frames,
  raw stderr chunks, and lifecycle signals upward.
- `src/config.ts` and `src/compat.ts` are leaves: they import nothing from the runtime graph and are
  unit-testable without a child process.

```mermaid
flowchart TB
  index["src/index.ts<br/>bin + MCP server"]
  tools["src/tools/<br/>MCP tool handlers"]
  sessions["src/sessions/<br/>session manager"]
  rpc["src/rpc/<br/>Pi RPC + Desktop RPC"]
  transport["src/transport/<br/>child process + JSONL"]
  events["src/events/<br/>stream, waiters, snapshots"]
  config["src/config.ts"]
  compat["src/compat.ts"]
  child["child: gentle-shell --mode rpc"]

  index --> tools
  index --> sessions
  index --> config
  index --> compat
  tools --> sessions
  tools --> events
  sessions --> rpc
  sessions --> events
  sessions --> transport
  events --> transport
  rpc --> transport
  transport --> child
  sessions --> config
```

Only `src/index.ts` writes to the MCP server's stdout. Only `src/transport/` writes to a child's
stdin and reads a child's stdout. These two rules are what keep the two protocol planes separated.

## 4. Process ownership and lifecycle

### 4.1 Ownership rules

- **One long-lived child per managed session** (S5). A session starts its child once, on session
  creation, and reuses that child for every subsequent MCP call that targets the session. A child
  MUST NOT be spawned per tool call, and a tool MUST NOT start a second child for the same
  session.
- The child command line is fixed at `gentle-shell --mode rpc`. Tool input, prompts, and client
  data are never interpolated into the command line or argv.
- The child environment is assembled by `src/config.ts` from an explicit, case-insensitive
  allow-list (no provider-prefix matching; deny wins) applied to host and transport snapshots, and
  includes `GENTLE_SHELL_INTERACTIVE_HOST=1` only for managed RPC sessions (S6); the probe receives
  no flag and no MCP caller can supply an environment value. The flag is a capability flag, not
  authentication; see [`./security.md`](./security.md) §3 and §5.4.
- The child's working directory is the canonical workspace root of its session.
- The session manager is the only component allowed to create or destroy children. Tools request
  session operations; they never call `spawn` or signal a pid themselves.

### 4.2 Lifecycle states

States are per session. Every transition is observable — it is caused by a transport event, a
correlated response, or an explicit server action — and every transition is recorded on the
session event stream and reflected in the status snapshot.

`shipped (Wave 1, #3)` — `src/sessions/` derives this vocabulary from the transport and adds no
state of its own. The pending-dialog table ships in `src/events/` (#6), but deriving
`waiting_for_input` from it is the session-state work of #7, so the state remains deliberately
absent rather than guessed.

| State      | Meaning                                                                                                                                   | Observable transition trigger                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `starting` | Child process spawned; no readiness evidence yet.                                                                                         | `spawn()` returned and a pid exists.                                                          |
| `ready`    | Child alive and its stdin accepted the first write. Pi RPC has no wire-level handshake, so readiness is a transport verdict, not a frame. | Spawn succeeded, the child has not exited, and the transport reports the stdin pipe writable. |
| `busy`     | At least one tracked command is outstanding for this session.                                                                             | A command line was written and its response has not been correlated or aborted.               |
| `idle`     | Child alive, no outstanding command.                                                                                                      | The last outstanding command resolved, timed out, or was aborted.                             |
| `draining` | No new commands accepted; teardown in progress.                                                                                           | Shutdown requested, session termination requested, or the workspace was invalidated.          |
| `stopped`  | Child exited after a normal drain; exit status recorded.                                                                                  | Transport observed child exit and all pending requests were resolved.                         |
| `failed`   | Child could not start or died abnormally; session unusable.                                                                               | Spawn error, readiness timeout, unexpected exit or signal, or protocol desync.                |

```mermaid
stateDiagram-v2
  [*] --> starting: session create
  starting --> ready: stdin writable, child alive
  starting --> failed: spawn error or readiness timeout
  starting --> draining: shutdown requested before readiness
  starting --> stopped: shutdown before spawn
  ready --> busy: command written
  busy --> idle: last outstanding command resolved
  idle --> busy: command written
  ready --> draining: shutdown requested
  idle --> draining: shutdown requested
  busy --> draining: shutdown requested
  draining --> stopped: child exit observed with code 0
  draining --> failed: kill required or abnormal exit
  ready --> failed: child exit or protocol desync
  busy --> failed: child exit or protocol desync
  idle --> failed: child exit or protocol desync
  stopped --> [*]
  failed --> [*]
```

`stopped` and `failed` are terminal for a session record. A later start creates a **new** session
id with a new lifecycle token; an old id is never revived and never rebound to a new child.

### 4.3 Session identity

A session is identified by a server-minted opaque `sessionId`, bound at creation to:

| Attribute       | Meaning                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------- |
| `sessionId`     | Server-assigned, opaque, never supplied by the client, never reused within a server process.  |
| Workspace root  | Canonical absolute path the child runs in (see [`./security.md`](./security.md) §5).          |
| Child pid       | The pid observed at spawn; a liveness hint only.                                              |
| Lifecycle token | Spawn generation plus start timestamp, unique per child incarnation and recorded with the id. |
| Compat verdict  | The `src/compat.ts` result that gated the spawn.                                              |

The child pid alone is **not** session identity:

- Pids are recycled by the operating system; a recycled pid may belong to an unrelated process.
- A restarted child can reuse the same command line and a nearby pid while holding entirely
  different state.
- A pid says nothing about which workspace the child is bound to, nor about which lifecycle
  generation it is.
- After a server restart, a pid observed earlier is stale evidence. The server MUST NOT attach to,
  signal, or adopt a process it did not spawn in the current process lifetime.

Identity is asserted by the server, not discovered from the OS. Pid is used only to detect
liveness of the child handle the server already owns.

## 5. Transport plane

Each managed session has four distinct streams, and each stream has exactly one owner and one
purpose:

| Stream        | Carries                                       | Written by            | Read by                  | On protocol plane? |
| ------------- | --------------------------------------------- | --------------------- | ------------------------ | ------------------ |
| Child stdin   | Pi RPC commands, JSONL, one frame per line    | `src/transport/` only | the child                | yes                |
| Child stdout  | RPC responses, events, dialog requests, JSONL | the child             | `src/transport/` only    | yes                |
| Child stderr  | Diagnostics, banners, stack traces            | the child             | `src/transport/` capture | no                 |
| Server stdout | MCP frames                                    | `src/index.ts` / SDK  | the MCP client           | yes                |
| Server stderr | Logs                                          | any server module     | operator                 | no                 |

Framing, line length limits, and the exact shape of frames are defined in
[`./protocols.md`](./protocols.md). This document fixes only the plane separation:

**Normative invariant.** No diagnostic, banner, progress line, stack trace, or human-readable
notice may ever reach a protocol plane. Child stdin and stdout carry protocol frames only, and the
server's own stdout carries MCP frames only. All server logging goes to the server's stderr; all
child diagnostics are captured from the child's stderr, never merged into stdout.

Consequences that implementation MUST respect:

- The transport MUST NOT inherit stdio: the child is spawned with piped stdin/stdout/stderr, never
  with `stdio: "inherit"`, and its stdout MUST NOT be wired to the server's stdout.
- stderr capture is bounded (see §6 and [`./security.md`](./security.md) §7) and is exposed only as
  diagnostics, never as tool success data.
- A line on a protocol plane that is not valid protocol is a desync, not data (§9).

## 6. Event routing

The transport reader parses each stdout line once and classifies it. Routing is then fan-out over
the parsed frame; the reader never waits for a consumer.

```mermaid
flowchart LR
  out["child stdout<br/>one frame per line"] --> parse["transport: framing + JSON parse"]
  parse --> kind{"frame kind"}
  kind -->|"response"| corr["rpc: correlate by outer id"]
  kind -->|"event"| seq["events: assign per-session sequence"]
  kind -->|"dialog request"| dlg["events: protected ring slot<br/>never evicted for ordinary traffic"]
  kind -->|"unparseable"| desync["failure path: session desync"]
  seq --> buf["bounded ring buffer"]
  buf --> stream["(a) MCP client event stream"]
  dlg --> stream
  buf --> waiters["(b) internal waiters"]
  dlg --> waiters
  buf --> snap["(c) status snapshot"]
  dlg --> snap
  corr --> waiters
```

Three consumers:

- **(a) MCP client event stream.** The client reads session events by cursor; a cursor is the last
  sequence number the client has seen. Events are delivered in sequence order per session.
- **(b) Internal waiters.** Tools that wait for a condition (task state change, dialog pending,
  child exit) subscribe to the routed stream; they do not poll the child directly.
- **(c) Status snapshots.** A derived, latest-known view: session state, last observed task state,
  pending dialog count, capability inventory from Desktop RPC discovery, and buffer loss counters.
  A snapshot is evidence of what was observed, never an inference of what was not.

Routing rules:

- **Order per session is preserved end to end.** A sequence number is assigned once, at parse time,
  and is not reordered, collapsed, or renumbered. Ordering across different sessions is not defined
  and MUST NOT be claimed.
- **A dialog request is observed by two planes** `shipped (Wave 3, #6, #7)`. The dialog plane
  (`src/events/dialogs.ts`) subscribes to the transport directly, admits every tracked UI request
  into its own per-session table, and republishes each settlement (`admitted`, `answered`,
  `cancelled`, `expired`, `closed`, `answer_unknown`, `refused`) on a bounded dialog event queue. A
  dialog frame MUST NOT be discarded to make room for ordinary events. The event stream records the
  same arrival as a protected ring slot (`protectedDialogs`, default 32), so an ordinary overflow
  takes a later event instead; beyond that quota the ring stays bounded by evicting a dialog too,
  and that eviction is reported as critical, so no consumer can mistake a lost dialog for an
  ordinary loss. Retirements outlive their ring event as bounded tombstones while their request is
  retained, so an answered dialog cannot reappear as pending.
- **Unbounded queues are forbidden.** Ordinary events go into a fixed-capacity per-session ring.
  The capacity is configuration (`GENTLE_MCP_EVENT_CAPACITY` in `src/config.ts`, wired in Wave 5,
  #11); it is not part of the Wave 0 contract.
- **Overflow is explicit** `shipped (Wave 3, #7)`. When the ring is full, a contiguous run of the
  oldest events is dropped and a `LossRange` carrying its sequence range and count is recorded, one
  range per contiguous run, so a retained event between two dropped ones is never reported as lost.
  Every read returns `truncated` plus the ranges the caller's cursor skipped, the status carries the
  cumulative ranges and counters, and a waiter that depended on a dropped range resolves
  `cursor_lost`. Loss is never silent, and it is never reported as "no events". Once the bounded
  loss history forgets a range, `lossesComplete`/`lostComplete` report the incompleteness instead of
  offering an apparently complete replay.
- **Dialogs are bounded by table capacity and deadline** `shipped (Wave 3, #6)`. The pending-dialog
  table holds `maxPendingDialogs` entries (16 by default) and every dialog also carries a
  server-side deadline of `min(dialogTimeoutMs, advertised timeout)` (300 000 ms by default). A
  request that arrives while the table is full is refused and reported as `capacity_exceeded` with
  its raw id and counted in the dialog snapshot (`SessionDialogs.snapshot().capacityExceeded`); it
  is neither discarded nor auto-answered, and no pending dialog is evicted to make room. A dialog
  past its deadline is settled `expired` and reported, and no frame is ever written for it. A
  retained record is bounded by the transport's `GENTLE_MCP_MAX_RECORD_BYTES` line cap, by the
  table count/dialog event limits, and by the MCP response cap `GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES`
  `shipped (Wave 5, #11)`; the environment wiring for every dialog bound ships with Wave 5.
- **The stream holds no dialog answer state** `shipped (Wave 3, #7)`. It publishes
  `dialog_requested` for a blocking method only, derives its own pending view from retained requests
  minus their retirements for status and waits, and never answers, defaults, or auto-approves one.
- **The transport hands events over through a bounded queue** `shipped (Wave 1, #2)`. Emitting
  appends to a bounded FIFO and returns; the fan-out runs in a later check phase, **after** the bytes
  already delivered have been parsed and correlated. Ordering is the reader's ordering, handlers are
  never awaited, and a returned promise is watched, so an asynchronous subscriber failure is reported
  instead of becoming an unhandled rejection. The queue is `maxBufferedEvents` long (default 1024);
  on overflow the oldest non-critical event is evicted and every eviction is counted and logged, so a
  loss is never silent. Lifecycle facts, desyncs and `extension_ui_request` are critical and are
  evicted only when nothing else can be, which is logged at `error`.
  This is a handoff buffer, not a store: session event history, sequence numbers, retention, loss
  accounting for a slow MCP client and event retrieval stay with `src/events/` (#7).
- **Per-session fan-out is bounded too** `shipped (Wave 1, #3)`. `src/sessions/` forwards the
  transport events of its child to the session's own subscribers, tagged with the `sessionId`, over
  the same bounded, failure-isolated fan-out. A subscriber that throws or falls behind cannot affect
  the child or another session, and every drop is counted in the session snapshot. The rule that
  forbids unbounded queues applies one level up as well.
- **What a subscriber may do** (`shipped (Wave 1, #2)`). A handler runs on the event loop, so the
  contract is explicit: do lightweight, non-blocking work; no CPU-intensive synchronous work; the
  transport never awaits asynchronous work and only watches the single promise a handler returns for
  rejection; every other promise a handler starts is its own to handle; CPU-bound work belongs in a
  worker or another isolated execution mechanism. Deferral buys ordering and a clean boundary between
  parsing and fan-out — **not** CPU isolation. A handler that blocks the loop still delays later
  turns, and that limitation is stated rather than scheduled away.
- **A critical event that cannot be delivered fails the transport** (`shipped (Wave 1, #2)`). When
  the handoff queue is full of critical events, one must still be evicted to keep memory bounded, so
  the transport reports `event_overflow`, fails the pending requests and transitions to `failed`.
  A dialog nobody can answer would otherwise leave a session waiting indefinitely; the child is not
  killed (its stream is intact) and `shutdown()` still runs the full cascade. Ordinary overflow stays
  bounded and is reported as a warning.
- **The reader keeps draining.** A slow MCP client never applies backpressure to the child's stdout:
  dropping-oldest with an explicit loss range is preferable to stalling the child and losing the
  protocol plane.

### 6.1 The local event stream `shipped (Wave 3, #7)`

`src/events/` turns the observations above into one ordered, bounded, inspectable history per
session. It is a library module: `src/index.ts` does not wire it up yet, so #8 owns the tools that
read it.

One `SessionEventStream` belongs to one managed MCP session (its managed child process and
workspace), not to a single underlying Gentle Shell session. A dispatched child-session switch
records `session_switch_attempt` with `state: "pending"`; it ends either at a terminal
`session_switched` boundary or at `session_switch_attempt` with `state: "closed"` when the attempt
produced no switch boundary. Upstream Gentle Shell explicitly documents that the replacement
session may publish an event before the switch response, so the pending-attempt interval is part of
the contract: observations received inside it cannot be attributed silently to the old session.

A `session_switched` boundary carries `outcome: "confirmed"` only for an explicit `changed: true`,
`outcome: "unknown"` for an ambiguous successful answer or an unknown-outcome failure (timeout,
post-write cancellation, transport failure), and no boundary for an explicit no-op, cancellation,
known pre-execution failure, or pre-execution prompt rejection. Unknown boundaries keep
`currentSessionId: null`; retained pre-switch history therefore remains identifiable instead of
being mistaken for evidence from the replacement underlying session. Known pre-execution switch
refusals (`not_found`, `sessions_unavailable`, `invalid_request`, `session_switching`) are classified
`not-sent` with their original `remoteCode` preserved; ambiguous remote errors stay `unknown`.

The Desktop client observes switch attempts and boundaries synchronously, in widget processing order,
and the bridge publishes them before any later Desktop event in the same dispatch. A Desktop event
in the same widget record therefore receives a later stream sequence than the boundary; an event
that arrives before the response is preceded by the pending attempt marker. With a `confirmed`
boundary, earlier events belong to the previous underlying session and later events belong to the
replacement. With an `unknown` boundary, earlier events are only those observed before the outcome
became uncertain, and later events may belong to either session; the consumer must refresh
status/capabilities rather than attribute them to the previous session. `publish` is the only write
path:
it assigns the next local `seq` and an ISO `at` timestamp exactly once, appends the event to the
ring, records whatever the ring had to drop, and resolves the waits that now match. Sequence
numbers are never reordered, collapsed, or renumbered, and a dropped range never consumes one:
a cursor counts observations only.

| Event kind               | Observation                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_state`          | Transport state transition (`starting`…`failed`), with the previous state.                                                                                                                                     |
| `child_record`           | A parsed child record that is not a response or blocking dialog request; fire-and-forget UI methods remain child records.                                                                                      |
| `dialog_requested`       | Blocking `extension_ui_request` (`select`, `confirm`, `input`, `editor`), with `dialogId`/`method` and the record.                                                                                             |
| `dialog_retired`         | A dialog that is no longer pending (published by the answer path, #6).                                                                                                                                         |
| `command`                | A Pi RPC command outcome: `accepted`, `rejected`, `observed`, or `unknown`.                                                                                                                                    |
| `task`                   | A derived task/run observation (§6.2).                                                                                                                                                                         |
| `process_exit`           | Child exit with code, signal, and timestamp.                                                                                                                                                                   |
| `desync` / `truncated`   | Protocol desync and oversized-line facts from the reader.                                                                                                                                                      |
| `desktop_event`          | An advertised Desktop RPC event, with `known` marking unadvertised names.                                                                                                                                      |
| `desktop_sequence_gap`   | The tracker's verdict that an event `seq` was skipped.                                                                                                                                                         |
| `desktop_resync`         | What the automatic fresh-snapshot request achieved (§6.3).                                                                                                                                                     |
| `session_switch_attempt` | Dispatch (`pending`) or boundary-free closure (`closed`) of a child-session switch attempt, with managed MCP `sessionId` and target.                                                                           |
| `session_switched`       | A child-session switch boundary: `confirmed` or `unknown`, the managed MCP `sessionId`, target, and reported current underlying session id. The boundary precedes later Desktop events from the same dispatch. |

Child stderr is deliberately absent: diagnostics stay on the diagnostics plane (§5).

Bounded memory and explicit loss:

- The ring retains `capacity` events (default 512). Dialog requests are protected while fewer than
  `protectedDialogs` (default 32) dialog events are retained, so an ordinary overflow never
  discards a protected dialog. When every retained event is protected the ring still stays bounded
  and the eviction is reported as critical. A dialog retirement remains effective if its ring event
  is evicted, for as long as the corresponding request is retained.
- Loss is data, not silence: every page, status, and wait result carries the dropped ranges
  (`from`, `to`, `count`, `critical`). A read is marked `truncated` whenever any event after its
  cursor was dropped, including a loss behind a protected older event; a wait that depended on a
  dropped range resolves `cursor_lost` instead of pretending nothing matched. The invariant a
  caller can check without the ring is `dropped + retained = assigned`.
- There is no per-consumer queue, in either direction. Publishing appends and resolves promises;
  it never calls consumer code. A slow MCP client therefore cannot apply backpressure to the
  child's stdout reader, and the answer to a consumer that cannot keep up is drop-oldest with an
  explicit loss range, never a stalled child (§6, S5).
- A cursor read is `read({ after, limit, kinds })` → ordered events, the cursor reached, `firstSeq`,
  `lastSeq`, `truncated`, `lost`, and the status snapshot. Reconnect recovery is exactly that call
  with the last cursor the client saw.
- A wait observes; it never advances a read cursor. `wait({ since, target, timeoutMs, signal })`
  returns the matched events and reports the caller's own `since` as its cursor, so
  `read({ after: result.cursor })` still returns everything the wait did not match. `since`
  defaults to the newest assigned sequence number, except for the state-shaped `dialog_pending`
  target, which defaults to `0` so a dialog the stream already holds answers immediately.

### 6.2 Task and run observations `shipped (Wave 3, #7)`

A task observation is derived from evidence and from nothing else. `src/events/lifecycle.ts`
implements this table:

| Evidence                           | Observation                                              |
| ---------------------------------- | -------------------------------------------------------- |
| Accepted `prompt` command          | A run opens as `accepted`. Acceptance is not completion. |
| Child `busy` state, child record   | `running` (`started` and `progress`).                    |
| Dialog request while a run is open | `waiting_for_input`.                                     |
| Child `idle` state                 | `unknown`, still open. Idle is not proof of completion.  |
| Child exit                         | `process_exited`, terminal.                              |
| Session failure                    | `failed`, terminal.                                      |

`completed` and `aborted` are in the vocabulary for the day a documented child signal exists;
they are never produced by inference. No such signal is part of the supported contract
([`./protocols.md`](./protocols.md) §3.3), so an absent completion signal leaves the observation
`unknown` — never success. The dialog answer path that would retire a `waiting_for_input` run
belongs to #6.

### 6.3 Desktop RPC sequence recovery `shipped (Wave 3, #7)`

The Desktop client already rejects an out-of-range event `seq` and reports `sequence_gap`. The
events plane consumes that verdict: it publishes `desktop_sequence_gap`, then requests exactly one
fresh snapshot through the client's `resync()` (which calls the capability-gated `get_snapshot`),
coalesces gaps observed while a request is in flight, and bounds consecutive failed attempts
(default 3). The outcome is published as `desktop_resync` with `applied` and the snapshot baseline
(`snapshotSeq`), `unsupported` only when the client answered `unsupported_method` — the session
does not advertise `get_snapshot` — or `failed` with the error code. A snapshot that carried no
`seq` proves no baseline and is reported `failed` (`snapshot_without_seq`), as is a local
`capabilities_unavailable` refusal, which says nothing about the session's capabilities.
`unsupported` and `failed` leave the gap open and say so; a gap is never reported as closed
without a snapshot that re-baselined the tracker.

## 7. MCP tool contract philosophy

Tools are thin. A tool validates its input, resolves the target session, performs one operation
through the session/rpc/events layers, and returns a typed result. Everything domain-specific
happens in Gentle Shell; everything consent-related happens outside this server.

Result states are explicit and closed:

| State     | Meaning                                                                                    | Legitimate causes                                                                |
| --------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `ok`      | The server observed the requested effect and can cite the evidence (response or snapshot). | Correlated success response, observed event, observed state transition.          |
| `unknown` | The request was accepted, or its outcome could not be observed within bounds.              | Prompt acceptance, timeout, event loss covering the evidence window, child gone. |
| `error`   | The request was rejected or definitively failed.                                           | Input validation, unknown session, transport failure, explicit error response.   |

Binding rules:

- **Prompt acceptance is not task completion.** A Pi RPC response to a prompt is command
  acceptance. Task state MUST be derived from subsequent events or snapshots, and a tool that
  cannot observe the outcome MUST return `unknown`.
- **No tool invents consent.** Dialog answers are transported exactly as the controller supplied
  them; the server never synthesizes an `extension_ui_response`, never picks a default, and never
  treats a capability flag as approval. The boundary is in [`./security.md`](./security.md) §4
  and the autonomous controller contract is in
  [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md).
- **No hidden retries.** A retry that can change `unknown` into `ok` is forbidden. Retries are
  explicit, reported, and idempotent where the operation allows it.
- **Input is validated strictly.** Every tool has a zod schema and rejects unknown fields; no
  unvalidated string is forwarded to the child.
- **Errors are typed** with stable codes and a human-readable message. Raw child payloads are not
  copied into tool output (see [`./security.md`](./security.md) §6).
- **Every session-scoped tool names its session.** Only session creation and listing are
  session-agnostic.

Tool categories (the catalogue itself belongs to #8 and #9; names and schemas are not fixed here):

| Category                   | Covers                                                           | Delivered by     |
| -------------------------- | ---------------------------------------------------------------- | ---------------- |
| Session management         | create, list, inspect, terminate a managed session               | #3, #8           |
| Task control               | prompt, steer, abort through native Pi RPC                       | #4 (shipped), #8 |
| Status and snapshots       | status reads and Desktop RPC `get_snapshot` where advertised     | #5, #8           |
| Events and waits           | read events by cursor, wait for a condition without busy polling | #7, #8           |
| Dialogs                    | list pending dialog requests, submit a supplied answer           | #6 (shipped), #8 |
| Inspection and supervision | agents, jobs, session/change/diff inspection where advertised    | #9               |

### 7.1 One MCP call end to end

Tool names below are illustrative; only the ordering and the state semantics are normative.

```mermaid
sequenceDiagram
  participant Bot as MCP client
  participant Srv as gentle-mcp tool handler
  participant Sess as session manager
  participant Child as gentle-shell --mode rpc

  Bot->>Srv: tools/call with validated arguments
  Srv->>Sess: resolve session id
  Sess-->>Srv: session state (ready, busy, or failed)
  Srv->>Child: command frame with outer id N
  Child-->>Srv: response frame for id N (acceptance)
  Srv-->>Bot: typed result: accepted or unknown, never completed
  Child-->>Srv: event frames
  Srv->>Sess: append in sequence order, update snapshot
  Bot->>Srv: tools/call to wait for events since cursor C
  Srv-->>Bot: ordered events and current status snapshot
```

The first result deliberately cannot say "done". Completion is only observable through later
events or a snapshot that shows it.

## 8. Timeouts, cancellation, and shutdown

### 8.1 Layered timeouts

Each layer bounds a different wait and fails differently. A timeout at one layer MUST NOT be
reported as success at another.

| Layer            | What is bounded                                                                                                           | On expiry                                                                                                                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport write  | Handing one frame line to the child's stdin (pipe backpressure).                                                          | A stalled write may have been partially applied, so the command resolves with a write-timeout cause and outcome `unknown`, never `not-sent`; the queue keeps accepting later records, so Wave 1 sets no health flag — repeated stalls stay bounded by the write timeout and session limits (§security §7). |
| Command response | Waiting for the Pi RPC response carrying the matching outer id.                                                           | The call resolves as `unknown` with a timeout cause; the child stays alive; a late response is logged and discarded; the id is never re-matched.                                                                                                                                                           |
| Dialog answer    | Holding a pending dialog open for a controller answer: `min(dialogTimeoutMs, advertised timeout)`, 300 000 ms by default. | The dialog is settled `expired` and reported. It MUST NOT be answered, defaulted, or treated as consent, and no frame is written for it; the child is not killed by this alone.                                                                                                                            |
| Task observation | A wait or snapshot call observing task progress.                                                                          | The call returns the current snapshot as `unknown`/`in_progress` with the cursor; completion is not inferred.                                                                                                                                                                                              |

All four are configurable through `src/config.ts` `shipped (Wave 5, #11)`. The transport,
session-manager, dialog-plane, event-stream, and retained-runtime bounds are parsed from the
`GENTLE_MCP_*` variables and wired in `src/index.ts`; the MCP tool surface adds input/response
byte caps, a per-tool rate limit, and a server-wide concurrency cap. Constructor options remain
available to tests and embedders, with the safe defaults in `DEFAULT_LIMITS`.

The shipped transport defaults (paths relative to `src/transport/`):

| Bound                                   | Shipped default         | Option and module                              |
| --------------------------------------- | ----------------------- | ---------------------------------------------- |
| Startup readiness timeout               | 30 000 ms               | `startupTimeoutMs` · `process-transport.ts`    |
| Shutdown drain grace after stdin closes | 5 000 ms                | `shutdownGraceMs` · `process-transport.ts`     |
| Grace per signal escalation             | 5 000 ms                | `killGraceMs` · `process-transport.ts`         |
| Command-response timeout                | 60 000 ms               | `requestTimeoutMs` · `request-correlator.ts`   |
| Stdin write timeout                     | 10 000 ms               | `writeTimeoutMs` · `write-queue.ts`            |
| Outstanding commands per child          | 64                      | `maxPendingRequests` · `request-correlator.ts` |
| Buffered bytes per stdout line          | 1 048 576 bytes (1 MiB) | `maxRecordBytes` · `jsonl.ts`                  |
| Retained child stderr                   | 8 192 bytes (8 KiB)     | `stderrTailBytes` · `stderr-tail.ts`           |
| Retained session events                 | 512 events              | `capacity` · `src/events/stream.ts`            |
| Protected dialog events                 | 32 events               | `protectedDialogs` · `src/events/stream.ts`    |
| Concurrent waits per session            | 256                     | `maxWaiters` · `src/events/stream.ts`          |
| Event wait (task observation)           | 30 000 ms               | `timeoutMs` · `src/events/types.ts`            |
| Page size of one cursor read            | 100 events              | `limit` · `src/events/types.ts`                |

### 8.2 Cancellation

- Cancellation uses native `AbortSignal`, threaded from the MCP request through the tool handler
  into the pending waiter or queued write.
- Aborting a **wait** cancels only the observation. It does not abort the Gentle Shell task, and
  the server MUST NOT report that it did.
- Aborting a **task** requires the native Pi RPC `abort` command (#4). Its effect is also observed
  later; the response to `abort` is acceptance, not proof that work stopped. The command plane that
  issues it ships in `src/rpc/` (#4) and returns `accepted` for exactly that reason.
- When a transport write is aborted or times out and the transport is unhealthy, the server may
  escalate to session termination: close stdin, wait a bounded grace period, send `SIGTERM`, wait a
  second bounded grace period, then `SIGKILL` (POSIX process group, or Windows
  `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` with `shell: false` and direct-child
  fallback) `shipped (Wave 5, #11)`. The child handle is then closed and its exit status recorded. The
  transport durations ship with the transport plane (§8.1).
- Process termination is a lifecycle action owned by the session manager. No tool, and no rpc
  client, may signal a pid.

### 8.3 Orderly shutdown

On `SIGINT`/`SIGTERM` or an explicit server shutdown, the server performs these steps in order,
each bounded by a deadline:

1. Stop accepting new MCP requests: tool handlers reject with a typed `shutting_down` error.
2. Drain in-flight MCP requests that are already executing, up to the drain deadline.
3. Move every live session to `draining`: no new commands are written, in-flight correspondence is
   left to resolve or time out.
4. Close children: close stdin to signal end of input, wait for exit, then `SIGTERM`, then
   `SIGKILL` on expiry. Each child's terminal state and exit status are recorded.
5. Flush and close log and capture buffers; emit a final status summary to the server's stderr.
6. Exit. If the drain or close deadlines expire, the hard-kill fallback runs and the process still
   exits non-zero with the reason logged.

State left behind after shutdown is explicit:

- Sessions are terminal (`stopped` or `failed`) with a recorded cause; ids are not reused.
- No task is resumed, retried, or replayed after a restart.
- Workspace files are exactly as the child left them. The server performs no rollback, no cleanup,
  and claims no transactional property over workspace changes.
- If the process is killed before step 4 completes, children may survive; recovery for that case is
  in §9.

## 9. Failure recovery

**Recovery invariant: unknown stays unknown.** Recovery may restore the ability to serve new
requests; it never converts missing evidence into a completed task, a successful command, or a
consent decision. No history is replayed, re-derived from prompt text, or adopted from a process the
server did not spawn.

| Failure                            | Detection signal                                                                                          | Reported to the client                                                                                                                    | Automatic recovery                                                                                                                                                                                                                                                                | Deliberately refuses to guess                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Child crash                        | stdout EOF plus exit status or signal; pending correlations become unresolvable                           | Session `failed`; every pending request resolves `error`/`unknown` with the exit cause; pending dialogs reported unanswered               | None for that session id. A later start creates a new session with a new id and fresh compat check.                                                                                                                                                                               | Whether any task work completed before the crash; the exit code is not mapped to "done". |
| Whole-server restart               | New process has an empty session registry                                                                 | After restart, every previously known id is unknown; the client must list or create sessions                                              | None. No state is persisted across restarts in the initial release.                                                                                                                                                                                                               | Adopting children or sessions by pid, workspace path, or command line.                   |
| Orphaned child                     | Not detectable by the server after it has exited; observable by the operator as a leftover process        | Not reported — the server is gone                                                                                                         | Shipped (Wave 1, #2): the child sees stdin close when the server dies and exits; a shutdown closes stdin, waits the drain grace, sends `SIGTERM`, waits the kill grace, then `SIGKILL`, targeting the child's process group on POSIX so the launcher's grandchildren die with it. | Sending signals to pids after restart; reattaching to a leftover child.                  |
| Workspace deleted or renamed       | Child reports an error for a path operation, or a snapshot/command fails with a missing working directory | Typed error naming the workspace path and the session; session moves to `failed` or `draining`                                            | None. The workspace is not recreated, not cloned, and not remapped to a new path.                                                                                                                                                                                                 | Whether the old workspace's content still exists elsewhere; where work should continue.  |
| Protocol desync (unparseable line) | A stdout line fails framing or JSON parsing                                                               | `error` with a `protocol_desync` cause; the affected session is quarantined and terminated; the raw line is logged truncated and redacted | None. The line is not skipped and reading is not resumed, because dropping frames risks misaligned ordering.                                                                                                                                                                      | Which frame was intended, or what state the child reached before the bad line.           |
| Dialog pending when the child dies | Pending-dialog table entry outlives the child                                                             | The dialog is reported as unresolved/lost; the session is `failed`                                                                        | None. The entry is retired; it is never auto-answered.                                                                                                                                                                                                                            | The answer the child expected, and whether any human saw the question.                   |

## 10. Non-goals

The scope of this repository is fixed. The following are explicitly out of scope:

- No LLM/provider integration.
- No task planning.
- No independent job scheduler.
- No replacement for Gentle Shell orchestration.
- No desktop UI.

Remote or authenticated deployment is out of the initial release; the stdio-only posture and its
rationale are specified in [`./security.md`](./security.md) §2.

## 11. Supported Gentle Shell contract

### 11.1 Reference version set

| Component            | Supported version         | Evidence                                                          |
| -------------------- | ------------------------- | ----------------------------------------------------------------- |
| `gentle-shell` CLI   | `5.3.0`                   | `gentle-shell --version --json` reports `"gentleShell": "5.3.0"`. |
| `pi-coding-agent`    | `1.10.0`                  | The same probe reports `"pi": "1.10.0"`.                          |
| Version probe schema | `gentle-shell.version/v1` | The same probe reports `"schema": "gentle-shell.version/v1"`.     |

The reference set is the validated baseline, not the gate. `src/compat.ts` enforces inclusive
floors rather than an exact set:

| Component         | Enforced floor | Reference validated version |
| ----------------- | -------------- | --------------------------- |
| `gentle-shell`    | `>= 5.2.1`     | `5.3.0`                     |
| `pi-coding-agent` | `>= 1.2.0`     | `1.10.0`                    |

Floors are compared on the numeric `major.minor.patch` triple; a leading `v` and any `-prerelease`
or `+build` suffix are ignored. There is no upper ceiling: a newer release is accepted, which makes
runtime Desktop RPC capability discovery (#5) mandatory rather than optional. There is no force,
skip, or "assume compatible" flag in the initial release.

### 11.2 Runtime prerequisites

- Node.js `>= 22`, as declared by `engines` in `package.json` `shipped (Wave 0)`.
- pnpm for development and CI `shipped (Wave 0)`.
- A `gentle-shell` binary resolvable on `PATH`, or an explicit path supplied through
  `GENTLE_SHELL_BIN` (parsed by `src/config.ts` `shipped (Wave 0)`).

### 11.3 Version probe

The only supported probe is:

```sh
gentle-shell --version --json
```

It prints one JSON document on one line. A reference output from the reference set:

```json
{
  "schema": "gentle-shell.version/v1",
  "gentleShell": "5.3.0",
  "pi": "1.10.0",
  "home": { "mode": "isolated", "dir": "…" }
}
```

Parsing and gating rules, implemented by `src/compat.ts`:

1. `--version --json` is the only accepted probe. The human-formatted `--version` output MUST NOT
   be scraped.
2. The output MUST be exactly one JSON document, parsed after trimming surrounding whitespace
   (the launcher emits it on one line), with `schema` equal to `gentle-shell.version/v1`. Any other
   schema yields `unknown`, which is never treated as close enough.
3. `gentleShell` MUST be a non-empty version string. `pi` MUST be a version string or `null`;
   `null` is incompatible (`pi-missing`). Unknown extra fields, including the informational `home`
   block, are ignored and MUST NOT influence a security or capability decision.
4. A version pair at or above both floors yields `compatible`, and the verdict is recorded on the
   session.
5. There are exactly three verdicts: `compatible`; `incompatible` (`shell-too-old`, `pi-missing`,
   `pi-too-old`); and `unknown` (`invalid-payload`, `shell-version-unparsable`,
   `pi-version-unparsable`). Both `incompatible` and `unknown` block the spawn with a diagnostic
   that states what was found, what is required, and what the operator should do. `unknown` MUST
   NOT be collapsed into compatible.
6. Every probe failure is one of those verdicts or a typed transport failure: binary missing
   (`ENOENT`), probe timeout, non-zero exit, non-JSON output, empty output, unsupported schema, or
   an unparseable version.
7. A failed probe NEVER degrades into optimistic behaviour: no session is started, no Desktop RPC
   method is assumed, and no capability is guessed.

The parser and verdict ship in `src/compat.ts` (Wave 0) and are unit-tested without a child
process. The probe ships in `src/sessions/version-probe.ts` (`shipped (Wave 1, #3)`): it runs
`gentle-shell --version --json` before every session's child is spawned, bounds the wait and the
payload, and never turns a spawn error, a timeout, or a non-zero exit into a verdict. The manager
exposes the probe as a constructor seam (`probe`), whose only legitimate replacement is a verdict
the caller already holds; there is no flag that skips the gate. The verdict is
recorded on the session and reported in its snapshot. Desktop RPC capability discovery is a
separate, per-session runtime step (#5), shipped in `src/desktop/client.ts`
(`shipped (Wave 2, #5)`): it answers "which optional methods does this child advertise", not "is
this version supported". Until it succeeds the client refuses every method except `capabilities`,
and an unadvertised method is refused locally. Version gating is not replaced by discovery, and
discovery is never assumed to succeed.
