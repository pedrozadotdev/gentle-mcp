# gentle-mcp

gentle-mcp is a local [Model Context Protocol](https://modelcontextprotocol.io) server for
driving [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) sessions from an MCP client.
The intended design: the client speaks MCP over stdio, while one gentle-mcp process owns a
long-lived Gentle Shell runtime per managed session and proxies requests to it. It is a bridge,
not an orchestrator.

## Status: Waves 1–6 shipped

Wave 6 (issue #13) adds the distributable release path and operator documentation: strict JSON
configuration files with the example in [`examples/gentle-mcp.config.json`](examples/gentle-mcp.config.json),
runtime version sourced from `package.json`, `CHANGELOG.md`, a reproducible tag-triggered release
workflow, [`docs/operations.md`](docs/operations.md), [`docs/controller-guide.md`](docs/controller-guide.md),
[`docs/mcp-tools.md`](docs/mcp-tools.md), and the runnable
[`examples/sample-client.mjs`](examples/sample-client.mjs). The server installs as an npm-compatible
package tarball and keeps the local stdio contract unchanged.

Wave 6 (issue #12) adds deterministic end-to-end verification in [`docs/testing.md`](docs/testing.md):
one fake `gentle-shell` executable emulating Pi RPC, Desktop RPC, dialogs, and failure scenarios;
real-stack MCP lifecycle and failure-matrix suites; sanitized protocol fixture tests;
external-controller policy examples; and an opt-in live smoke test that requires no provider
credentials and makes no model calls by default. `pnpm test` still runs deterministically without
Gentle Shell or credentials; the live smoke is opt-in with `GENTLE_MCP_LIVE_SMOKE=1`.

Wave 5 (issue #10) adds the autonomous dialog contract in
[`docs/autonomous-dialog-contract.md`](docs/autonomous-dialog-contract.md): the external bot
classifies each pending dialog, auto-answers routine in-scope technical choices, and escalates
human-only consent/authorization through its own channel. The server remains a passive
transport adapter with no LLM, human chat, or separate UI, and its dialog tool descriptions and
security tests keep the consent boundary explicit.

Wave 4 (issues #8 and #9) added `src/mcp/`: the composition layer that binds one event stream,
one Pi RPC command client, and one Desktop RPC client to each live session, and registers
the MCP tool surface over them. Wave 5 (issue #11) added security hardening: threat model and
deployment warnings, the child environment allow/deny policy, structured redacted stderr
diagnostics with session/correlation IDs, configuration-wired resource bounds, workspace
revalidation after the compatibility probe, explicit `shell: false` with platform-safe process
tree termination, and MCP tool input/response/rate/concurrency limits. The binary starts a server
with all 30 tools registered; `--help` and `--version` answer before the transport connects, and
a startup health check refuses to start when the configured Gentle Shell executable is not
resolvable. The tool surface is documented in [MCP tools](#mcp-tools), and the threat model,
consent boundary, secret handling, and limits are in [`docs/security.md`](docs/security.md).

This repository contains the package skeleton, tooling, CI, the two pure modules that later waves
build on (`src/config.ts`, `src/compat.ts`), the Wave 1 managed child-process transport, the Wave 1
session plane, and the Wave 2 Pi RPC command plane. `src/transport/` spawns `gentle-shell --mode
rpc`, frames and reads newline-delimited JSON on the child's stdin and stdout, correlates responses
by outer request id, routes unsolicited records to subscribers, and owns the shutdown cascade.
`src/sessions/` sits on top of it: it mints opaque session ids, canonicalizes and allow-lists
workspace paths, gates every spawn on a compat verdict (the `gentle-shell --version --json` probe is
the default; the `probe` option only replaces it with a verdict the caller already holds), keeps
exactly one child per session, derives the session state from transport evidence, notifies terminal
waiters, and shuts down idempotently. `src/rpc/` turns `prompt`, `steer`, `abort`, and `get_state`
into the documented Pi RPC frames, validates input without rewriting a single byte of the message,
mints one request id per command, and reports `accepted`, `rejected`, `observed`, or `unknown` — an
accepted prompt is acceptance, never completion. `src/desktop/` speaks the Desktop RPC protocol
through that transport: it builds and validates the request envelope (including the 64 KiB cap)
before anything is written, discovers the session's methods and events with `capabilities` and
refuses every other method until discovery succeeds, correlates the domain reply by the inner
`requestId` on `setWidget` records while reading the outer Pi response as command acceptance only,
bounds and times out pending calls, retrieves snapshots with a caller chosen section selection, and
tracks the `session_snapshot` event sequence with explicit gap reporting and snapshot resync.
`src/events/` is the Wave 3 dialog plane (issue #6): it parses the child's `extension_ui_request`
records, keeps one pending-dialog table per session, answers `select`, `input`, `confirm`, and
`editor` exactly once with the documented `extension_ui_response` shape, refuses an unknown,
foreign, expired, already-answered, closed-session or stale-incarnation answer before writing
anything, and
republishes each settlement on a bounded dialog event queue with a promise long poll. Its general
per-session event stream, retention, and task waiters are issue #7.

Operations, policy, protocol, and verification documents live in [`docs/`](docs/):
[operations](docs/operations.md) (install, configure, MCP clients, troubleshooting, release),
[controller guide](docs/controller-guide.md) (autonomous control loop, dialog answering, escalation),
[MCP tools](docs/mcp-tools.md) (every tool input, result, and error schema), [architecture](docs/architecture.md),
[protocols](docs/protocols.md), [security](docs/security.md), the
[autonomous dialog contract](docs/autonomous-dialog-contract.md), and [testing](docs/testing.md).

## MCP tools

The server registers exactly the issue #8 and #9 surface, grouped by capability. Inputs are typed
and bounded: an id is an opaque bounded string, a cursor is a non-negative integer, a page holds
at most 200 events, a child-session page holds at most 50 entries, and one wait is capped at
600 000 ms. Every session id is validated against the session manager before a handler runs, so
a tool call can never act on another session. Every call also passes through configurable input and
response byte caps, a per-tool token-bucket rate, and a server-wide concurrent request cap; a
refused call returns a typed `not-sent` error before reaching a handler or child.

`gentle-mcp` exposes no MCP-side filesystem or Git primitives. Filesystem modifications and Git
workspace operations are delegated Gentle Shell capabilities inside the workspace, subject to
Gentle Shell's own approval policy and the controller's escalation duty. `gentle_get_changes` and
`gentle_get_diff` are bounded read-only observations of what the child reports.

| Capability      | Tools                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------- |
| Session         | `gentle_create_session`, `gentle_list_sessions`, `gentle_get_session`, `gentle_close_session`     |
| Task            | `gentle_start_task`, `gentle_steer_task`, `gentle_abort_task`                                     |
| Status          | `gentle_get_status`                                                                               |
| Events          | `gentle_wait_for_event`, `gentle_get_events`                                                      |
| Dialogs         | `gentle_get_pending_dialogs`, `gentle_get_dialog`, `gentle_answer_dialog`, `gentle_cancel_dialog` |
| Subagents       | `gentle_list_agents`, `gentle_get_agent_thread`, `gentle_cancel_agent`                            |
| Background jobs | `gentle_list_jobs`, `gentle_get_job_output`, `gentle_cancel_job`                                  |
| Changes         | `gentle_get_changes`, `gentle_get_diff`                                                           |
| Child sessions  | `gentle_list_child_sessions`, `gentle_switch_child_session`                                       |
| Inspection      | `gentle_get_config`, `gentle_get_permission_mode`, `gentle_get_review_mode`,                      |
|                 | `gentle_get_usage_stats`, `gentle_get_subscription_usage`, `gentle_get_profile_binding`           |

Every result carries `structuredContent` with stable field names, and `content` repeats the
same payload as JSON text. A failing call returns `isError: true` with
`structuredContent.error = {code, message, ...}`; the mapper copies no stack trace, no child
payload, and no environment value, and an unrecognized failure is reported as `internal_error`
with a fixed sentence. Desktop RPC failures also carry `error.capabilities = {state, methods,
events}` so an external agent can adapt instead of guessing what the current session advertises.

Desktop-backed results are bounded and carry explicit metadata: `truncated` is always a boolean,
and a cut result includes `truncation = {limitBytes, originalBytes, returnedBytes, continuation}`.
Job output keeps the newest bounded tail, diffs are normalized with `root`, `path`, `diff`,
`truncated`, and UTF-8 `bytes`, and any oversized forwarded answer is replaced by a bounded preview
with byte counts. `gentle_list_child_sessions` forwards `scope`, `limit`, and `cursor` and returns
the child's `nextCursor` for pagination.

`gentle_start_task` returns as soon as the child accepts or rejects the prompt. Acceptance is
not completion: progress, dialogs, and task state come from `gentle_wait_for_event`,
`gentle_get_events`, and `gentle_get_status`. The server never decides anything — it
transports commands and observations, and the external agent answers questions.

The subagent, job, change, child-session, and inspection tools are capability-aware: they forward
the documented Desktop RPC method only when the session advertises it, and a session that does not
advertise it gets an explicit `unsupported_method` instead of fabricated empty data.
`gentle_get_status` never fails for that reason: it reports the missing capability inside its
`desktop` block and still returns the session facts.

The first-release surface exposes read-only inspection plus two bounded actions, `cancel_job` and
`switch_session`; no configuration, permission, review, profile, credential, telemetry, or
usage-refresh mutation is exposed. `gentle_list_child_sessions` lists saved Gentle Shell sessions
inside one managed child (not the managed MCP sessions). `gentle_switch_child_session` changes only
the underlying Gentle Shell session: the managed MCP `sessionId`, child process, workspace, and
session-manager mapping stay stable, the result reports the child's `currentSessionId`/`changed`/
`cancelled` facts honestly. The retained event stream belongs to the managed MCP session; a switch
publishes a `session_switched` boundary with `outcome: "confirmed"` only when the child explicitly
reports `changed: true`. An ambiguous successful answer or a switch request with an unknown outcome
(timeout, post-write cancellation, or transport failure) publishes `outcome: "unknown"` with
`currentSessionId: null`; explicit no-op, cancellation, and pre-execution prompt rejection publish no
boundary. The Desktop RPC client emits the boundary observation synchronously when it processes the
switch response or an unknown-outcome failure, and the bridge publishes it to the stream before any
later widget line is processed; a Desktop event carried in the same widget record therefore appears
after the boundary. A switch (including an unknown-outcome failure) resets Desktop sequence tracking
and capability discovery so the next call re-probes the session.

The stream also records the switch interval explicitly. Dispatching a switch writes a
`session_switch_attempt` event with `state: "pending"`; it is closed by either a terminal
`session_switched` event (`confirmed`/`unknown`) or a `session_switch_attempt` event with
`state: "closed"` when the attempt ended without a switch boundary (explicit no-op, cancellation,
known pre-execution failures, or a prompt rejection proven not executed). Upstream Gentle Shell
documents that the replacement session may publish an event before the switch response, so an
observation between `pending` and its close is never assumed to belong to the previous session.
Known pre-execution switch refusals (`not_found`, `sessions_unavailable`, `invalid_request`,
`session_switching`) are reported as `not-sent` with the original `remoteCode` preserved, and
produce no `session_switched` boundary or Desktop reset.

Event ordering contract: events before a `confirmed` boundary belong to the previous underlying
session, and events after it belong to the replacement session. Around an `unknown` boundary or
between `session_switch_attempt` `pending` and its close, do not assume either side: events before
the boundary are observations made before the outcome became uncertain, and events after it may
belong to either underlying session because the switch may or may not have happened. Refresh with
`gentle_get_status` and capability discovery before attributing new-session state.
`gentle_get_config` returns child-owned configuration text: the child projects safe fields, but
treat the answer as sensitive user data rather than forwarding it blindly.

## Installation and quick start

Install the verified release tarball (`npm install --global ./gentle-mcp-0.1.0.tgz`), or build
from source with `pnpm install --frozen-lockfile && pnpm build`. Start from
[`examples/gentle-mcp.config.json`](examples/gentle-mcp.config.json): set an absolute workspace
root (and an absolute `gentleShellBin` path when it is not on `PATH`), then point an MCP client at
the local stdio server:

```json
{
  "mcpServers": {
    "gentle-mcp": {
      "command": "gentle-mcp",
      "args": ["--config", "/home/you/.config/gentle-mcp/config.json"]
    }
  }
}
```

From a checkout use `"command": "node"` and `"args": ["/opt/gentle-mcp/dist/index.js", "--config", "..."]`.
`--version` reports the `package.json` version, `--help` lists tools and configuration variables,
and `gentle-mcp --config <path>` refuses malformed, unknown, or out-of-range settings before the
stdio transport connects. Follow [`docs/operations.md`](docs/operations.md) for the full install,
configuration, first-task walkthrough, capabilities/limitations, and troubleshooting;
[`docs/controller-guide.md`](docs/controller-guide.md) for the external-bot control loop and
escalation boundaries; and [`docs/mcp-tools.md`](docs/mcp-tools.md) for every tool schema. The
runnable protocol check is [`examples/sample-client.mjs`](examples/sample-client.mjs).

## Prerequisites

- Node.js >= 22 (the CI matrix covers 22 and 24).
- pnpm (CI pins major 12; the lockfile is `lockfileVersion: 9.0`).
- A supported `gentle-shell` on `PATH`, or a path to one in `GENTLE_SHELL_BIN`.

Supported CLI versions are defined in `src/compat.ts` (the parser is pure; `src/sessions/` runs it
before every spawn):

| Component    | Supported | Notes                                                         |
| ------------ | --------- | ------------------------------------------------------------- |
| gentle-shell | >= 5.2.1  | verified 5.2.1/5.3.0; live smoke passed on 5.4.0 (pi 1.10.0)  |
| pi           | >= 1.2.0  | matches the launcher's own `MIN_PI_VERSION`; `pi: null` fails |

Both ranges are floors with no upper ceiling. An unrecognized CLI payload is reported as
unknown, never assumed compatible.

## Configuration

Configuration comes from an optional strict JSON config file plus environment variables.
Select the file with `--config <path>` / `--config=<path>` or `GENTLE_MCP_CONFIG`; the CLI option
wins when both are present, and a relative path resolves from the current directory. Environment
variables override individual file values, except that a blank `GENTLE_MCP_WORKSPACE_ROOTS`
falls back to config-file roots (or an empty list, which startup refuses when neither source sets
a root); other present-but-blank or invalid values are errors. Invalid values stop startup with
an error naming the source, field or variable, and accepted values; there are no silent
fallbacks. Unknown fields,
wrong types, relative workspace roots, out-of-range limits, and malformed JSON are rejected.
Start from [`examples/gentle-mcp.config.json`](examples/gentle-mcp.config.json), which includes
the executable path, absolute workspace allowlist, every resource/timeout limit, log level, and
the fixed environment-policy declaration. The policy declaration accepts only the shipped
allow-list values and cannot enable arbitrary host-environment passthrough.

Environment variables:

Managed children receive a filtered environment assembled by `src/config.ts` from an explicit,
case-insensitive allow-list: shell basics (`PATH`, `HOME`, temp directories, standard locale,
terminal and XDG settings, Windows process essentials), the exact provider/auth variables Gentle
Shell actually reads (no broad provider-prefix matching; unexpected siblings sharing a provider
prefix are dropped), and `GENTLE_SHELL_INTERACTIVE_HOST=1` forced onto RPC children (never
inherited from the host, and omitted from the non-RPC version probe). The deny list wins and drops
arbitrary host secrets, `NODE_*`/`LD_*`/`DYLD_*` loader/runtime variables, shell startup hooks, any
`GENTLE_MCP_*`/`GENTLE_SHELL_*` setting, and provider-prefixed unsafe switches such as
`AWS_BEDROCK_SKIP_AUTH`. Environment snapshots passed to the transport or probe are filtered through
the same policy; the legacy arbitrary `TransportOptions.env` override is rejected. The operator
decides which provider credentials the children may use by deciding which variables exist in the
server's own environment.

`src/sessions/` consumes `GENTLE_SHELL_BIN` and `GENTLE_MCP_WORKSPACE_ROOTS` through its
constructor and fails closed: an empty root list opens no workspace at all, and a root that does
not resolve stops the manager from opening. `src/events/` and the transport bounds are wired to
the `GENTLE_MCP_*` limits below; every value is an integer in its documented range, and an invalid
value stops startup with an error naming the variable.

| Variable                             | Default        | Accepted values                                                   |
| ------------------------------------ | -------------- | ----------------------------------------------------------------- |
| `GENTLE_MCP_CONFIG`                  | none           | path to a strict JSON config file (CLI `--config` wins)           |
| `GENTLE_SHELL_BIN`                   | `gentle-shell` | a non-empty executable name or path                               |
| `GENTLE_MCP_LOG_LEVEL`               | `info`         | `silent`, `error`, `warn`, `info`, `debug`                        |
| `GENTLE_MCP_WORKSPACE_ROOTS`         | none           | absolute directory paths, separated by the OS path list separator |
| `GENTLE_MCP_MAX_SESSIONS`            | `8`            | integer 1–64: live managed sessions                               |
| `GENTLE_MCP_MAX_BUFFERED_EVENTS`     | `1024`         | integer 1–16384: transport and session handoff event buffers      |
| `GENTLE_MCP_EVENT_CAPACITY`          | `512`          | integer 4–8192: retained events per session stream                |
| `GENTLE_MCP_MAX_RECORD_BYTES`        | `1048576`      | integer 64–16777216: JSONL child stdout record ceiling            |
| `GENTLE_MCP_STDERR_TAIL_BYTES`       | `8192`         | integer 1–1048576: retained child stderr tail                     |
| `GENTLE_MCP_MAX_PENDING_REQUESTS`    | `64`           | integer 1–1024: outstanding commands per session                  |
| `GENTLE_MCP_REQUEST_TIMEOUT_MS`      | `60000`        | integer 1–3600000: command round-trip deadline                    |
| `GENTLE_MCP_DIALOG_TIMEOUT_MS`       | `300000`       | integer 1–3600000: pending dialog answer deadline                 |
| `GENTLE_MCP_MAX_PENDING_DIALOGS`     | `16`           | integer 1–256: pending dialogs per session                        |
| `GENTLE_MCP_MAX_SETTLED_DIALOGS`     | `64`           | integer 1–1024: settled dialog history per session                |
| `GENTLE_MCP_MAX_DIALOG_EVENTS`       | `256`          | integer 1–4096: dialog event queue per session                    |
| `GENTLE_MCP_MAX_RETAINED_RUNTIMES`   | `32`           | integer 1–256: finished runtimes whose history is retained        |
| `GENTLE_MCP_MAX_TOOL_INPUT_BYTES`    | `65536`        | integer 1024–16777216: JSON tool input byte ceiling               |
| `GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES` | `262144`       | integer 1024–16777216: JSON tool result byte ceiling              |
| `GENTLE_MCP_MAX_CONCURRENT_REQUESTS` | `16`           | integer 1–256: tool handler calls in flight across the server     |
| `GENTLE_MCP_MAX_REQUESTS_PER_SECOND` | `120`          | integer 1–10000: per-tool token-bucket rate                       |

## Development

Requirements: pnpm and Node.js >= 22. Dependencies are limited to `@modelcontextprotocol/sdk`
and `zod`; everything else is a dev dependency.

| Script              | What it does                                                                        |
| ------------------- | ----------------------------------------------------------------------------------- |
| `pnpm build`        | Compiles `src/` to `dist/` with declarations and sourcemaps.                        |
| `pnpm release:pack` | Builds the deterministic versioned release tarball and `release/SHA256SUMS`.        |
| `pnpm dev`          | Recompiles on change (`tsc --watch`); run `node dist/index.js` to exercise the bin. |
| `pnpm typecheck`    | `tsc --noEmit` over `src/`, then `tsc -p tsconfig.test.json` over the tests.        |
| `pnpm lint`         | ESLint flat config over TypeScript and JavaScript.                                  |
| `pnpm format`       | Rewrites files with Prettier.                                                       |
| `pnpm format:check` | Fails when files are not Prettier-formatted (CI gate).                              |
| `pnpm test`         | Runs the vitest suite once.                                                         |
| `pnpm test:watch`   | Runs vitest in watch mode.                                                          |
| `pnpm clean`        | Removes `dist/` and `coverage/`.                                                    |

The deterministic test suite needs neither a Gentle Shell installation nor model credentials.
The live smoke test against an installed CLI is opt-in and documented in
[`docs/testing.md`](docs/testing.md).

`pnpm build` produces `dist/index.js` with a shebang, which is what the `gentle-mcp` bin entry
points at. The stdio server waits for an MCP client; it is not an interactive CLI. Accepted
arguments are `--help`/`-h`, `--version`/`-v`, and one `--config <path>`/`--config=<path>`; help
and version answer on stdout and exit before the transport connects. From then on stdout carries
the MCP protocol and every diagnostic goes to stderr. `package.json` is the single runtime version
source, and tagged `v*` pushes run `.github/workflows/release.yml` to verify, test, pack, checksum,
and publish the release with `CHANGELOG.md`.

## Project layout

```text
src/
  config.ts   environment parser, bounded limits, and child environment allow/deny policy
  diagnostics.ts pure structured diagnostic formatter and secret/env redactor
  compat.ts   pure parser and gate for the `gentle-shell --version --json` contract
  index.ts    bin entry: McpServer over StdioServerTransport, diagnostics on stderr only
  transport/  the child-process plane: owns one child's stdin, stdout, and stderr, nothing else
    errors.ts              typed failures with a stable code and a not-sent/unknown outcome
    jsonl.ts               record encoder and streaming, LF-only stdout reader
    write-queue.ts         serialized, bounded writes to the child's stdin
    request-correlator.ts  outer Pi RPC `id` to `response` correlation, timeout, cancellation
    stderr-tail.ts         bounded stderr ring that counts what it dropped
    subscribers.ts         ordered, failure-isolated fan-out of transport events
    process-transport.ts   one managed child: spawn, readiness, state, shutdown cascade
    process-tree.ts        POSIX group / Windows taskkill tree termination planner
    index.ts               barrel: the single import surface of the transport plane
  sessions/   the session plane: workspace policy, compat gate, registry, per-session state
    errors.ts              typed failures with a stable code
    workspace.ts           allow-list canonicalization and containment
    version-probe.ts       bounded `gentle-shell --version --json` probe
    session.ts             one session: id, workspace, transport, state, waiters
    manager.ts             registry: create, get, list, close, shutdown, workspace race revalidation
    index.ts               barrel: the single import surface of the session plane
  mcp/        the MCP tool surface and per-server tool limits
    limits.ts              input/response/rate/concurrency limiter and ToolLimitError
    server.ts              MCP server assembly wrapping every tool with the limiter
  rpc/        the Pi RPC command plane: prompt, steer, abort, get_state over one session transport
    errors.ts              typed failures for locally refused commands
    commands.ts            documented frame builders, input validation, response projection
    client.ts              one client bound to one session id and one transport
    index.ts               barrel: the single import surface of the command plane
  events/     the headless dialog plane: UI-request parsing, one pending table, one bounded queue
    errors.ts              typed dialog failures with a stable code and a not-sent/unknown outcome
    dialog-frame.ts        UI request parsing and the one documented answer frame per dialog
    dialog-registry.ts     the per-session pending table: admission, one-time answers, deadlines
    dialog-queue.ts        bounded, sequenced dialog event queue with a promise long poll
    dialogs.ts             one session's controller: the table plus the queue, bound to one child
    index.ts               barrel: the single import surface of the dialog plane
test/         vitest suites: pure modules, unit planes, and real-stack end-to-end suites over fakes
  e2e-harness.ts                    real MCP client/server + SessionManager over the fake executable
  e2e-lifecycle.test.ts             lifecycle, acceptance-vs-completion, concurrency, capability tests
  e2e-failures.test.ts              malformed/crash/timeout/cancel/overflow/gap/cleanup matrix
  controller-policy.test.ts         external-controller dialog policy examples
  protocol-fixtures.test.ts         sanitized protocol records through the shipped parsers
  live-smoke.test.ts                opt-in live CLI smoke (`GENTLE_MCP_LIVE_SMOKE=1`)
  fixtures/fake-gentle-shell.mjs    combined Pi RPC + Desktop RPC + dialog fake host
  fixtures/fake-rpc-child.mjs       Pi RPC-focused fixture for unit suites
  fixtures/fake-desktop-child.mjs   Desktop RPC-focused fixture for unit suites
  fixtures/fake-version-probe.mjs   version-probe fixture for unit suites
  fixtures/protocol/                sanitized contract-example JSON/JSONL records
docs/         architecture, protocol, security, autonomous-dialog-contract, and testing documents
.github/      CI workflow (format, lint, typecheck, test, build on Node 22 and 24)
```

`src/index.ts` is the composition root that wires `config`, `diagnostics`, `sessions`, `events`,
`rpc`, `desktop`, `transport`, and `mcp` together. It deliberately stays small and prints every
diagnostic as a structured JSON line to stderr, because stdout carries the MCP protocol.

## Non-goals

gentle-mcp deliberately does not:

- integrate LLM providers or models;
- decide whether a dialog is human-only, answer a dialog on its own, or call a human;
- integrate a human chat channel or present a separate user interface;
- plan or schedule tasks;
- run an independent job scheduler;
- replace Gentle Shell orchestration;
- ship a desktop UI.

The external controller owns dialog classification and escalation. Routine `ask_user_question` /
`ask_user_choice` dialogs may be answered by the controller without involving a human; sensitive
consent/authorization (preferences, missing requirements, secrets, provider consent, maintenance
or deployment approval, destructive/irreversible actions, out-of-scope decisions) must be
escalated through the controller's own channel. See
[`docs/autonomous-dialog-contract.md`](docs/autonomous-dialog-contract.md).

## Security note

Diagnostics are structured JSON lines on stderr with `level`, redacted `message`, and optional
`component`, `sessionId`, and `correlationId` fields. Credential-shaped values and exact values of
sensitive host environment variables are redacted from diagnostics, child stderr exposure (events,
retained tail, exit snapshot), and tool error messages; prompt and dialog content are never logged
by default. `GENTLE_MCP_LOG_LEVEL=silent` suppresses every diagnostic.

Every MCP tool call passes through size, rate, and concurrency bounds
(`GENTLE_MCP_MAX_TOOL_INPUT_BYTES`, `GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES`,
`GENTLE_MCP_MAX_CONCURRENT_REQUESTS`, `GENTLE_MCP_MAX_REQUESTS_PER_SECOND`): oversized inputs or
results and throttled calls return typed errors: oversized inputs and throttled calls are `not-sent`
before a handler touches a child, while an oversized result (`response_too_large`) is `unknown`
because the handler already ran.

Session creation resolves the workspace before the compatibility probe and revalidates it
immediately before spawn; a symlink or path retargeted during the probe fails closed without
spawning. Children are spawned with an argument vector and `shell: false`, and shutdown terminates
the process tree per platform (POSIX process group, Windows `taskkill /T /F`).

**Deployment warning.** Anyone with access to the MCP stdio/transport can operate every managed
session; there is no authentication or per-client authorization on this boundary, so run the
server only as the trusted local OS user. **Remote exposure is unsupported**: the initial release
opens no network listener, and any future remote operation must use an authenticated, authorized
transport/proxy outside this server — never expose an unauthenticated remote control endpoint.

`GENTLE_SHELL_INTERACTIVE_HOST=1` is a capability flag. It enables Gentle Shell's RPC UI dialogs
and Desktop RPC surface for the managed host. It is **not authentication, not authorization,
and not human consent**: it cannot prove who asked for an action and it does not grant a
permission. The initial transport is local stdio; treat any process that can speak to this
server as having the same local access as the user who started it.

Filesystem modifications and Git workspace operations are delegated Gentle Shell capabilities, not
MCP-side filesystem primitives. The server creates no files, clones no repositories, runs no shell
command, performs no rollback, and never auto-approves destructive actions. Its threat model,
assets, consent boundary, secret handling, and resource limits are documented in
[`docs/security.md`](docs/security.md).
