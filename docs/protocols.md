# Protocol contract

> **Status: Wave 2 — JSONL transport, Pi RPC command plane, and Desktop RPC client shipped; Wave 3
> headless UI dialogs shipped.** The transport plane in
> `src/transport/` (issue #2) implements the framing rules of §3.1, the generic outer `id` →
> `response` pairing of §6 without interpreting any command, and the desync and partial-line rows
> of the failure matrix. The Pi RPC command plane in `src/rpc/` (issue #4) implements §2-§4 on top of
> it, reporting command acceptance instead of completion. The Desktop RPC client in `src/desktop/`
> (issue #5) implements §5-§8: the
> typed envelope and its local refusals, mandatory per-session capability discovery and gating,
> inner `requestId` correlation of asynchronous `setWidget` replies, a bounded pending table with
> deadlines and cancellation, the snapshot model, and the `session_snapshot` sequence and gap
> reporting. The dialog plane in `src/events/` (issue #6) implements the dialog half of §3.4: it
> tracks `select`, `input`, `confirm`, and `editor` requests in one pending table per session,
> answers each exactly once with the documented `extension_ui_response` shape, and republishes the
> outcome on a bounded, sequenced dialog event queue with a promise long poll. The general event
> router (#7) shipped with the event plane. The tool surface of issue #8 is implemented in
> `src/mcp/`; the broader inspection tools of #9 are not. Read `./architecture.md` for
> process ownership and event routing, and `./security.md` for trust boundaries and the stdio
> transport model.

This document is the contract a `gentle-mcp` implementer codes against. It defines two
protocols that are **not** interchangeable, and two correlation layers that must never be
conflated.

| Protocol                 | Where it runs                                                       | Purpose                                                        | Spec |
| ------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------- | ---- |
| Pi RPC                   | `gentle-mcp` → child stdin; child stdout → `gentle-mcp`, JSONL      | Primary transport: `prompt`, `steer`, `abort`, every UI answer | S7   |
| Gentle Shell Desktop RPC | Carried **inside** a Pi RPC `prompt`; answers return as `setWidget` | Structured status/control discovery and supported supervision  | S8   |

Runtime capability discovery (S9) and the `capabilities` method are covered in
[§5](#5-gentle-shell-desktop-rpc--structured-statuscontrol); the separation of the two
correlation layers (S11, S15) is [§6](#6-two-correlation-layers--never-mix-them-s11-s15); the
stderr/stdout split (S10) is [§3.1](#31-framing).

## 1. Sources and reference set

Every factual claim below was verified against the installed sources of this reference set:

| Component                              | Version  | Root (relative to the Gentle Shell home) |
| -------------------------------------- | -------- | ---------------------------------------- |
| `gentle-pi` (launcher + extensions)    | `5.3.0`  | `gentle-pi/`                             |
| `@earendil-works/pi-coding-agent` (Pi) | `1.10.0` | `pi-coding-agent/`                       |

Citations are written as `<root>/<path>:<lines>`. The concrete prefix is
`<gentle-shell home>/node_modules/`, e.g.
`<gentle-shell home>/node_modules/gentle-pi/lib/rpc-host.ts:15-17`.

## 2. Launch contract

### 2.1 Launcher-owned argv

The `gentle-shell` launcher owns exactly the tokens below and nothing else
(`gentle-pi/lib/gentle-shell-launcher.ts:48-188`):

| Token                                                             | Form(s)                                        | Meaning                                                      |
| ----------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------ |
| `--link`                                                          | flag                                           | Link home mode; conflicts with `--isolated` and `--home`     |
| `--isolated`                                                      | flag                                           | Isolated home mode; conflicts with `--home`                  |
| `--home`                                                          | `--home <dir>`, `--home=<dir>`                 | Home directory; empty value is a launcher error              |
| `--package-root`                                                  | `--package-root <dir>`, `--package-root=<dir>` | Package root; empty value is a launcher error                |
| `--help`, `-h`                                                    | flag                                           | Launcher help                                                |
| `--version`                                                       | flag                                           | Version report                                               |
| `home`, `upgrade`, `self-uninstall`, `memory`, `desktop`, `tower` | subcommand                                     | Launcher subcommand                                          |
| `setup`, `home import-pi`                                         | subcommand, **first non-flag token only**      | Launcher subcommand; a later `setup` is ordinary passthrough |
| `--`                                                              | separator                                      | Ends launcher parsing; the remainder is Pi argv              |

`LauncherCommand` is exactly `"home" | "setup" | "upgrade" | "self-uninstall" | "memory" | "desktop" | "tower"`
(`gentle-pi/lib/gentle-shell-launcher.ts:9`).

### 2.2 Passthrough rule

**Every other token is passthrough**, collected in first-occurrence order and appended
verbatim to the child argv at `args.push(...input.passthrough)`
(`gentle-pi/lib/gentle-shell-launcher.ts:1243`).

Therefore:

- `--mode rpc` is **not** a launcher flag. It reaches Pi as passthrough whether or not the
  separator is used: `gentle-shell --mode rpc` and `gentle-shell -- --mode rpc` are both
  valid launch forms (S5).
- `gentle-mcp` starts **one long-lived child per managed session/workspace** and reuses it
  for every MCP call. A child is never spawned per MCP call. Process lifetime, restarts,
  and shutdown are owned by `./architecture.md`.

### 2.3 Version report

`gentle-shell --version --json` prints exactly one line of JSON
(`gentle-pi/lib/gentle-shell-launcher.ts:1460-1467`, emitted at
`gentle-pi/bin/gentle-shell.mjs:2327-2330`):

```json
{
  "schema": "gentle-shell.version/v1",
  "gentleShell": "<version>",
  "pi": "<version>",
  "home": { "mode": "link", "dir": "<path>" }
}
```

| Field         | Type                                 | Notes                                                     |
| ------------- | ------------------------------------ | --------------------------------------------------------- |
| `schema`      | `"gentle-shell.version/v1"`          | Literal; any other value is not this report               |
| `gentleShell` | string                               | Launcher package version                                  |
| `pi`          | string or `null`                     | `null` when no Pi version was found                       |
| `home.mode`   | `"link"` \| `"isolated"` \| `"path"` | `HomeMode` (`gentle-pi/lib/gentle-shell-launcher.ts:234`) |
| `home.dir`    | string                               | Resolved home directory                                   |

Rules:

- `--json` belongs to the launcher only when it is the **sole** passthrough token and no
  `--` separator was used (`gentle-pi/lib/gentle-shell-launcher.ts:184-187`). Otherwise
  `--json` is forwarded to Pi and the output is not this report.
- The report is asserted as a single line with no newline inside
  (`gentle-pi/tests/gentle-shell-launcher-machine-output.test.ts:95-98`).
- `--version` with no resolvable Pi fails with the missing-Pi message and exit code `1`
  before any report is printed (`gentle-pi/bin/gentle-shell.mjs:2313,2327-2330`). A Pi
  below the minimum fails the version check and exits `1` (`gentle-pi/bin/gentle-shell.mjs:2323-2325`).

### 2.4 Supported versions

| Item                                | Value                                        | Source                                                          |
| ----------------------------------- | -------------------------------------------- | --------------------------------------------------------------- |
| Reference set                       | gentle-pi `5.3.0` + pi-coding-agent `1.10.0` | installed tree                                                  |
| Minimum Pi enforced by the launcher | `1.2.0` (`MIN_PI_VERSION`)                   | `gentle-pi/lib/gentle-shell-launcher.ts:647`, checked at `:660` |
| Declared peer dependency            | `@earendil-works/pi-coding-agent: ">=1.2.0"` | `gentle-pi/package.json:86-88`                                  |

Rule for `gentle-mcp`: read `--version --json` at startup, parse it, and treat an absent,
unparseable, or foreign-`schema` payload as **`unknown`**. `unknown` never authorizes an
assumption about optional surfaces; it only means the version facts are unavailable.

**Unverified gap.** Which released gentle-pi version first introduced the interactive-host
environment variable and Desktop RPC is not recorded anywhere in the installed tree.
Consequently, capability discovery — the `capabilities` method, [§5.5](#55-capability-discovery)
— gates those features, not a version comparison.

## 3. Pi RPC — primary transport (S7)

`gentle-shell --mode rpc` puts Pi in RPC mode: JSONL commands on stdin, JSONL responses and
session events on stdout (`pi-coding-agent/docs/rpc.md:1-12,20-33`).

### 3.1 Framing

- Exactly one JSON object per record, LF (`\n`) terminated, UTF-8
  (`pi-coding-agent/docs/rpc.md:50-52`). An optional preceding CR may be stripped to accept
  CRLF input.
- **Do not implement the reader with Node `readline`.** It also splits on `U+2028` and
  `U+2029`, which are valid inside JSON strings, and corrupts records
  (`pi-coding-agent/docs/rpc.md:54`). Split on LF only.
- Read stdout continuously and honor stdin backpressure when writing
  (`pi-coding-agent/docs/rpc.md:56`).
- Stdout is reserved for protocol records. **Every diagnostic `gentle-mcp` produces goes to
  the MCP server's own stderr, never its stdout, because stdout carries MCP stdio** (S10).
  Pi's own diagnostics already go to stderr (`pi-coding-agent/docs/rpc.md:56`).

### 3.2 Commands and their responses

Every command may carry an optional string `id`; the matching `response` repeats it
(`pi-coding-agent/docs/rpc.md:35-46`).

```jsonl
{"id":"req-1","type":"prompt","message":"Explain the failing test"}
{"id":"req-1","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}
```

| Command  | Request record                                                                                                         | Success `data`                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `prompt` | `{"id","type":"prompt","message":string}` + optional `images`, optional `streamingBehavior`: `"steer"` \| `"followUp"` | `{"disposition":"started" \| "queued" \| "handled"}` |
| `steer`  | `{"id","type":"steer","message":string}`                                                                               | `{"disposition":"queued" \| "handled"}`              |
| `abort`  | `{"id","type":"abort"}`                                                                                                | none                                                 |

Sources: prompt `pi-coding-agent/docs/rpc-commands.md:7-44`; steer `:46-65`; abort
`:94-100`.

Shipped by #4 in `src/rpc/`: the client builds exactly these frames with a server-minted
outer `id`, refuses undocumented fields instead of forwarding them, and projects the answer
into an acceptance result. Only the dispositions listed for the submitted command are
reported, and an `abort` answer is never read as proof that work stopped (§3.3). The optional
`images` array is documented here but not accepted by this layer yet: it is refused with a
capability error, never forwarded or dropped silently.

Failure uses the same `response` family with `success: false` and an `error` string
(`pi-coding-agent/dist/modes/rpc/rpc-types.d.ts:398-403`).

### 3.3 Prompt acceptance is not task completion

A `success: true` `prompt` response means the prompt was **accepted, queued, or handled**
(`"started"`, `"queued"`, `"handled"`). It is not a completion signal. Failures that occur
after acceptance arrive on the event stream, not as a second `response` for the same `id`
(`pi-coding-agent/docs/rpc-commands.md:40,42`).

Consequences for `gentle-mcp`:

- Task state must be derived from later events and snapshots, never from the command
  response.
- A state that cannot be derived from observed events is reported as **`unknown`**, never
  as success and never as idle.
- The local event stream (`docs/architecture.md` §6.1) records acceptance as a `command`
  event with state `accepted`. No documented child record marks completion or abort, so the
  stream never derives `completed`/`aborted`; a missing completion signal stays `unknown`.

### 3.4 UI dialogs

The child emits `extension_ui_request` records; every variant carries
`type: "extension_ui_request"` and a required `id`
(`pi-coding-agent/dist/modes/rpc/rpc-types.d.ts:406-461`):

| `method`          | Request fields                                                                                            | Kind            | Client answer |
| ----------------- | --------------------------------------------------------------------------------------------------------- | --------------- | ------------- |
| `select`          | `title`, `options: string[]`, `timeout?`                                                                  | dialog (blocks) | `value`       |
| `confirm`         | `title`, `message`, `timeout?`                                                                            | dialog (blocks) | `confirmed`   |
| `input`           | `title`, `placeholder?`, `timeout?`                                                                       | dialog (blocks) | `value`       |
| `editor`          | `title`, `prefill?`                                                                                       | dialog (blocks) | `value`       |
| `notify`          | `message`, `notifyType?`: `"info"` \| `"warning"` \| `"error"`                                            | fire-and-forget | none          |
| `setStatus`       | `statusKey`, `statusText: string \| undefined`                                                            | fire-and-forget | none          |
| `setWidget`       | `widgetKey`, `widgetLines: string[] \| undefined`, `widgetPlacement?`: `"aboveEditor"` \| `"belowEditor"` | fire-and-forget | none          |
| `setTitle`        | `title`                                                                                                   | fire-and-forget | none          |
| `set_editor_text` | `text`                                                                                                    | fire-and-forget | none          |

Answer a dialog method with **exactly one** `extension_ui_response` from this union —
`value` for `select`/`input`/`editor`, `confirmed` for `confirm`, `cancelled` to dismiss —
(`pi-coding-agent/dist/modes/rpc/rpc-types.d.ts:463-476`):

```jsonl
{"type":"extension_ui_response","id":"<request id>","value":"Allow"}
{"type":"extension_ui_response","id":"<request id>","confirmed":true}
{"type":"extension_ui_response","id":"<request id>","cancelled":true}
```

Correlation rules:

- The UI response reuses the request's own `id` and produces **no** ordinary command
  response (`pi-coding-agent/docs/rpc.md:48`).
- A dialog blocks the child until answered. When the request carries `timeout`, the
  agent-side auto-resolves it (`pi-coding-agent/docs/rpc-extension-ui.md:6-9`); the client does
  not rely on that resolution and applies its own observation deadline, which never answers the
  dialog (see the server-side dialog plane below).
- In RPC mode with the interactive host enabled, `ctx.mode === "rpc"` and
  `ctx.hasUI === true` (`pi-coding-agent/docs/rpc-extension-ui.md:31`).

#### Server-side dialog plane `shipped (Wave 3, #6)`

`src/events/` implements the client half of this section. Every `extension_ui_request` the
transport parses is classified once (`dialog-frame.ts`), answerable requests enter one pending
table per session (`dialog-registry.ts`), and one controller per session binds that table and its
event queue to exactly one child (`dialogs.ts`).

| `method`                                                                       | Treatment                                                                                       |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `select`, `input`, `confirm`, `editor`                                         | Tracked dialog: waits for exactly one answer and holds a server-side deadline.                  |
| `notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`              | Ignored: fire-and-forget, never entered in the pending table, never answered.                   |
| Any other method string                                                        | Reported as an unsupported request with its raw id; never entered, never answered.              |
| Missing or empty `id`, or a malformed required field (`options`, `message`, …) | Reported as an invalid request, with its raw id when it has one; never entered, never answered. |

A request the plane did not understand is reported, never answered: a question it cannot answer must
not look like one that was never asked, and the child is still blocked on it.

| Dialog method      | Accepted answer | Frame written                                                     |
| ------------------ | --------------- | ----------------------------------------------------------------- |
| `select`           | `value`         | `{"type":"extension_ui_response","id":…,"value":…}`               |
| `input`, `editor`  | `value`         | the same `value` frame                                            |
| `confirm`          | `confirmed`     | `{"type":"extension_ui_response","id":…,"confirmed":true\|false}` |
| any tracked dialog | `cancelled`     | `{"type":"extension_ui_response","id":…,"cancelled":true}`        |

Rules:

- **The answer kind must match the advertised method.** A `confirm` dialog accepts only
  `confirmed`; a `select`/`input`/`editor` dialog accepts only `value`. Nothing is coerced: a
  mismatch is refused with `invalid_dialog_answer` before any byte is written, so it can neither
  consume the dialog nor reach the child. A `select` value must also be one of the labels the
  request advertised; the label→provider-value mapping stays with Gentle Shell, so no opaque token
  is minted on this side.
- **Exactly one answer, and the write decides the outcome.** A dialog is consumed when the write is
  attempted, and the id counts as settled from that moment: a child that reuses it while the write
  is still in flight opens a new incarnation, so the in-flight answer cannot be followed by a stale
  one. A refusal returned by the transport with outcome `not-sent` (not ready, shutting
  down, local refusal) provably never left, so the dialog returns to `pending` and the attempt is
  reported as `dialog_write_failed`. Any other write failure may have been applied: the dialog
  stays consumed with outcome `unknown`, is reported as `dialog_write_unknown`, and is never
  retried. A second answer for the same dialog is refused with `dialog_already_answered`.
- **The table is per session.** A dialog id is only meaningful to the child that minted it, so an
  id another session holds is not found here. Unknown, foreign, expired, already-consumed, and
  closed-session answers are all refused before any write (`dialog_not_found`, `dialog_expired`,
  `dialog_already_answered`, `dialog_session_closed`).
- **Every answer names the incarnation it read.** `DialogView.incarnation` is the monotonic
  admission number of exactly that request, and `respond` requires it for every answer, not only a
  reused id: a missing or different number is refused with `dialog_incarnation_mismatch` and
  nothing is written. That comparison is the whole reuse guard, so no bounded history of settled
  ids is needed and an id reused after any number of settlements cannot receive an answer formed
  for an earlier request.
- **An answer frame carries no incarnation.** `extension_ui_response` names only the request id, so a
  child that reuses an id while a previously written answer for that id is still in flight may apply
  the old frame to the new request, and no client can recall a written frame. This server validates
  every answer it writes and refuses every stale caller answer, but that residual window is a child
  protocol violation: a child MUST NOT reuse a request id, and a controller that observes two
  admissions under one id should treat the earlier settlement as untrusted.
- **Capacity is bounded and refusal is reported.** The table holds `maxPendingDialogs` pending
  dialogs (16 by default) plus a bounded history of settled ones from which a late answer is
  reported as `dialog_already_answered` rather than `dialog_not_found`. A request that arrives
  while the table is full is refused and reported as `capacity_exceeded` with its raw id; it is
  not tracked, never discarded silently, and never auto-answered.
- **The server-side deadline is `min(configured, advertised)`.** The configured bound is
  `dialogTimeoutMs`, 300 000 ms by default; a request that advertises a shorter `timeout` wins and
  the advertised value is preserved as `advertisedTimeoutMs`. The deadline bounds observation only.
- **Expiry is state, never an answer.** A dialog past its deadline is settled `expired` and
  reported; no frame is written for it, no default is chosen, and the child's own auto-resolution
  is never inferred. A late answer is refused with `dialog_expired` instead of being forwarded to
  whatever dialog is current.
- **Multi-select is a sequence, not one frame.** A multi-select question arrives as a sequence of
  independent `select` requests, each answered once with the protocol's single `value`. This
  contract defines no array-valued answer, so none is invented. A `multiSelect`/`multiple` flag on
  the incoming frame is exposed as the normalized `multiSelect` field, and `raw` keeps the exact
  original values.
- **Nothing the child said is dropped.** `id`, `title`, `options`, `placeholder`, `prefill`,
  `message`, the advertised `timeout`, and any unrecognized field are kept on the dialog; the
  verbatim record is retained as `raw`.
- **Metadata and context are explicit, passive views.** `metadata` holds only the fields this layer
  does not read: the normalized fields (`type`, `id`, `method`, `title`, `timeout`, `multiSelect`,
  `multiple`, `toolName`, `toolCallId`, `questionIndex`, and the method's own `options`,
  `message`, `placeholder` or `prefill`) are excluded, and `raw` holds the exact original record.
  `multiSelect` is a tri-state — `null` when neither flag was sent, `true` when one of them is
  literally `true`, `false` otherwise — and a conflicting or non-boolean raw value stays exact in
  `raw`. `context` is passive enrichment copied from `toolName`, `toolCallId` and `questionIndex`
  only, `null` when absent; this plane reads no Desktop RPC snapshot (#5), so it never invents an
  association. A future caller can expose more observed fields without changing the answer
  protocol, because the protocol never reads `context`.

**Dialog events `shipped (Wave 3, #6)`.** Each settlement is published on a bounded dialog event
queue (`dialog-queue.ts`):

| Property          | Contract                                                                                                                                                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retained events   | 256 by default (`maxDialogEvents`).                                                                                                                                                                                                                 |
| Event kinds       | `admitted`, `answered`, `cancelled`, `expired`, `closed`, `answer_unknown`, `refused`; each carries the dialog view or the refusal.                                                                                                                 |
| Ordering          | One monotonic `seq` per session dialog queue, assigned once in arrival order; a cursor is the last `seq` a reader has seen.                                                                                                                         |
| Loss              | Settled events are evicted first; every eviction is counted and reported as `{count, firstSeq, lastSeq}`, so a gap is never reported as "no events".                                                                                                |
| Non-blocking read | Events retained after a cursor, plus the next cursor and the loss record.                                                                                                                                                                           |
| Wait              | A promise that resolves the moment an event after the cursor is pushed — no timer polling. Default bound 30 000 ms per wait, abortable, and it never answers a dialog. A closed queue settles the wait as `closed` once nothing is left to deliver. |

Every dialog bound is a per-controller constructor option (`dialogTimeoutMs`, `maxPendingDialogs`,
`maxSettledDialogs`, `maxDialogEvents`) wired to `GENTLE_MCP_*` configuration in Wave 5 (#11).
Retained records are bounded by `GENTLE_MCP_MAX_RECORD_BYTES`, tool results by
`GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES`, and waits by the 600 000 ms schema cap; session-level failure
escalation on a pathological pending table remains a future transport fail path (not claimed).

### 3.5 Gentle-pi tool names are not UI methods

`ask_user_question` and `ask_user_choice` are gentle-pi tool names. They surface to an RPC
client only as `extension_ui_request` `select` / `input` records — never as methods of
their own (`gentle-pi/extensions/ask-user-question.ts:91,146,168`;
`gentle-pi/extensions/ask-user-choice.ts:217,220`).

## 4. Interactive host capability

`GENTLE_SHELL_INTERACTIVE_HOST` is read through the constant `INTERACTIVE_HOST_ENV`
(`gentle-pi/lib/rpc-host.ts:8`) and is honored only when its value is exactly `"1"` **and**
the mode is exactly `"rpc"` (`gentle-pi/lib/rpc-host.ts:15-17`):

| Mode                   | Env value                                    | Interactive?  |
| ---------------------- | -------------------------------------------- | ------------- |
| `rpc`                  | `"1"`                                        | yes           |
| `rpc`                  | absent, `"true"`, `"0"`, `""`, anything else | no (headless) |
| `tui`, `print`, `json` | `"1"`                                        | no            |

Test matrix: `gentle-pi/tests/rpc-host.test.ts:15-26`. The variable is stripped from
subagent children so nested agents stay headless
(`gentle-pi/lib/rpc-host.ts:32-35`; `gentle-pi/lib/agents-runner.ts:12,899`).

This flag is what enables **both** the RPC UI dialogs of [§3.4](#34-ui-dialogs) and the
Desktop RPC surface of [§5](#5-gentle-shell-desktop-rpc--structured-statuscontrol)
(`gentle-pi/extensions/gentle-desktop-rpc.ts:236`; `gentle-pi/docs/desktop-rpc.md:5-15`).

> It is a **capability flag only**. It is not authentication, not authorization, and not
> evidence of human consent. See `./security.md`.

## 5. Gentle Shell Desktop RPC — structured status/control

Distinct protocol (S8), delivered over Pi RPC (S7). It is **not** a second channel.

### 5.1 Transport

The client sends a normal Pi `prompt` whose `message` is the literal prefix
`/gentle:desktop ` followed by exactly one JSON request
(`gentle-pi/docs/desktop-rpc.md:17-43`):

```jsonl
{"id":"pi-42","type":"prompt","message":"/gentle:desktop {\"schema\":\"gentle-shell.desktop-rpc/v1\",\"requestId\":\"desktop-42\",\"method\":\"capabilities\",\"params\":{}}"}
{"id":"pi-42","type":"response","command":"prompt","success":true,"data":{"disposition":"handled"}}
```

The domain answer arrives **asynchronously and independently** as an
`extension_ui_request` with `method: "setWidget"`, `widgetKey: "gentle-desktop-rpc"`, and
one JSON string in `widgetLines` (`gentle-pi/docs/desktop-rpc.md:41`; publisher at
`gentle-pi/extensions/gentle-desktop-rpc.ts:72-82`):

```jsonl
{"type":"extension_ui_request","id":"ui-7","method":"setWidget","widgetKey":"gentle-desktop-rpc","widgetLines":["{\"schema\":\"gentle-shell.desktop-rpc/v1\",\"kind\":\"response\",\"requestId\":\"desktop-42\",\"ok\":true,\"data\":{\"schema\":\"gentle-shell.desktop-rpc/v1\",\"command\":\"gentle:desktop\",\"widget\":\"gentle-desktop-rpc\",\"methods\":[\"capabilities\"],\"events\":[]}}"]}
{"type":"extension_ui_request","id":"ui-8","method":"setWidget","widgetKey":"gentle-desktop-rpc","widgetLines":["{\"schema\":\"gentle-shell.desktop-rpc/v1\",\"kind\":\"event\",\"seq\":12,\"event\":\"config_changed\",\"data\":{}}"]}
```

The outer prompt response reports disposition only; it carries no domain data.

### 5.2 Constants

| Constant | Value                         | Source                           |
| -------- | ----------------------------- | -------------------------------- |
| Schema   | `gentle-shell.desktop-rpc/v1` | `gentle-pi/lib/desktop-rpc.ts:1` |
| Command  | `gentle:desktop`              | `gentle-pi/lib/desktop-rpc.ts:2` |
| Widget   | `gentle-desktop-rpc`          | `gentle-pi/lib/desktop-rpc.ts:3` |

### 5.3 Request envelope

```json
{
  "schema": "gentle-shell.desktop-rpc/v1",
  "requestId": "desktop-42",
  "method": "get_snapshot",
  "params": {}
}
```

| Field       | Rule                                                     | Source                               |
| ----------- | -------------------------------------------------------- | ------------------------------------ |
| `schema`    | Must equal `gentle-shell.desktop-rpc/v1`                 | `gentle-pi/lib/desktop-rpc.ts:78`    |
| `requestId` | Required string, 1-128 characters                        | `gentle-pi/lib/desktop-rpc.ts:63-65` |
| `method`    | Must match `^[a-z][a-z0-9_]{0,63}$`                      | `gentle-pi/lib/desktop-rpc.ts:79`    |
| `params`    | Object; omitted is treated as `{}`                       | `gentle-pi/lib/desktop-rpc.ts:82-91` |
| total size  | ≤ 64 KiB (`64 * 1024` bytes) counted on the JSON request | `gentle-pi/lib/desktop-rpc.ts:5,68`  |

### 5.4 Responses and events

Success (`gentle-pi/lib/desktop-rpc.ts:318-334`):

```json
{
  "schema": "gentle-shell.desktop-rpc/v1",
  "kind": "response",
  "requestId": "desktop-42",
  "ok": true,
  "data": {}
}
```

Error (`gentle-pi/lib/desktop-rpc.ts:53-61`):

```json
{
  "schema": "gentle-shell.desktop-rpc/v1",
  "kind": "response",
  "requestId": "desktop-42",
  "ok": false,
  "error": { "code": "unsupported_method", "message": "Unsupported Desktop RPC method" }
}
```

| `error.code`         | Meaning                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_request`    | Request was not a decodable, schema-valid JSON object; `requestId` may be `null`                                                         |
| `unsupported_method` | Method is not advertised, or no domain outcome was produced for it                                                                       |
| `internal_error`     | The operation failed; `message` is the fixed `Desktop RPC operation failed`                                                              |
| `session_switching`  | A `switch_session` is in flight; every other request is refused until it answers. Retryable (`gentle-pi/lib/desktop-rpc-sessions.ts:77`) |

Events (`gentle-pi/lib/desktop-rpc.ts:169-179`) carry a monotonic `seq` and never precede
the response of the request that caused them (`:332-334`):

```json
{
  "schema": "gentle-shell.desktop-rpc/v1",
  "kind": "event",
  "seq": 12,
  "event": "config_changed",
  "data": {}
}
```

A gap in that `seq` is not silence. `src/events/` publishes `desktop_sequence_gap` and requests
exactly one fresh snapshot through `get_snapshot` (the client's `resync()`), coalescing gaps that
arrive while the request is in flight and bounding consecutive failed attempts. The outcome is
published as `desktop_resync` with `applied` and its `snapshotSeq` baseline (a snapshot carrying
no `seq` proves no baseline and is reported `failed` with `snapshot_without_seq`), `unsupported`
only for an `unsupported_method` answer (the session does not advertise the method, so the gap
stays open), or `failed` with the code the client reported — including a local
`capabilities_unavailable` refusal, which says nothing about the session's capabilities. A gap is
never reported as closed without a snapshot.

### 5.5 Capability discovery

Discovery is mandatory (S9). Send `capabilities` and read the advertised contract
(`gentle-pi/lib/desktop-rpc.ts:241-249`):

```json
{
  "schema": "gentle-shell.desktop-rpc/v1",
  "command": "gentle:desktop",
  "widget": "gentle-desktop-rpc",
  "methods": ["capabilities", "get_snapshot"],
  "events": ["config_changed"]
}
```

Clients must never infer support from the spec version string
(`gentle-pi/docs/desktop-rpc.md:60`). `methods` and `events` are per-session facts: some
events are advertised only while their source is wired (`session_snapshot`,
`telemetry_changed`) (`gentle-pi/extensions/gentle-desktop-rpc.ts:199-201`).

### 5.6 Methods

Advertised by the reference version — **discover, never hardcode**
(`gentle-pi/docs/desktop-rpc.md:64-67`):

```text
capabilities                get_snapshot              get_config
set_config                  get_permission_mode       set_permission_mode
get_subscription_usage      refresh_subscription_usage get_design_canvas
list_jobs                   cancel_job                get_job_output
apply_profile               list_subagents            cancel_subagent
get_subagent_thread         list_sessions             switch_session
get_changes                 get_change_diff           get_review_mode
set_review_mode             get_usage_stats           get_update_status
list_agent_definitions      get_status                get_background_subagents
set_background_subagents    get_profile_binding       clear_profile_binding
get_auth_status             reload_credentials        get_telemetry
set_telemetry
```

The router's built-in defaults, used only when no method list is supplied, are exactly
`capabilities` and `get_snapshot` (`gentle-pi/lib/desktop-rpc.ts:6`). Read the live list from
`capabilities.methods`.

## 6. Two correlation layers — never mix them (S11, S15)

```mermaid
sequenceDiagram
    participant M as gentle-mcp
    participant P as child (gentle-shell --mode rpc)
    M->>P: prompt id=pi-42, message=/gentle:desktop {requestId: desktop-42, method: get_snapshot}
    P-->>M: response id=pi-42, command=prompt, data.disposition=handled
    Note over M: outer layer settled: command accepted
    P-->>M: extension_ui_request id=ui-7, method=setWidget, widgetKey=gentle-desktop-rpc
    Note over M: inner layer: widgetLines[0] has requestId=desktop-42
```

| Question you are asking                   | Correlating id                                                                                          | Answer arrives as                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Was my `prompt`/`steer`/`abort` accepted? | Outer Pi request `id`                                                                                   | `response` frame with the same `id` and `command`                |
| Did my Desktop RPC method succeed?        | Inner Desktop RPC `requestId`                                                                           | `setWidget` record; `widgetLines[0]` JSON with `kind:"response"` |
| Was this dialog answered?                 | The `extension_ui_request.id`                                                                           | Exactly one `extension_ui_response` with that same `id`          |
| What happened in the session?             | None — session events carry no command id (except `bash_execution_update`, which repeats its `bash` id) | Session event records                                            |

Sources: `pi-coding-agent/docs/rpc.md:35-48`; `gentle-pi/docs/desktop-rpc.md:41`.

Rules:

- The outer Pi `id` correlates a command with **its own** `response` frame only. The desktop
  reply never arrives on the outer `id` (`gentle-pi/docs/desktop-rpc.md:41`; S11).
- The inner `requestId` correlates the domain reply only. It is not a Pi command id and
  never produces a `response` frame.
- One `prompt` id corresponds to exactly one `requestId`. The two maps are independent; a
  single outer id is never reused to match a domain reply.
- The `extension_ui_request.id` on a `setWidget` record identifies that UI record alone
  (required by the request union at
  `pi-coding-agent/dist/modes/rpc/rpc-types.d.ts:445-451`). It is **not** the domain
  correlation id — the payload's `requestId` is.
- Writing stdin is limited to Pi RPC commands and `extension_ui_response` records. Never
  write an `extension_ui_request` (including a `setWidget`) to the child's stdin.

## 7. Division of responsibility (S8)

| Concern                                                                                      | Protocol                       | Rule                                                                    |
| -------------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------- |
| `prompt`, `steer`, `abort`                                                                   | Pi RPC                         | Native commands only                                                    |
| Dialog answers (`select`, `confirm`, `input`, `editor`)                                      | Pi RPC `extension_ui_response` | Exactly one per request id                                              |
| Structured status and supervision (`list_jobs`, `cancel_subagent`, `set_permission_mode`, …) | Desktop RPC                    | Discover via `capabilities`, then call                                  |
| Sending `prompt`/`steer`/`abort` through Desktop RPC                                         | Never                          | Desktop RPC defines no such method; do not invent one                   |
| Fabricating a `setWidget` domain reply                                                       | Never                          | Replies originate only from the child's publisher; never synthesize one |
| Treating `notify`/`setStatus`/`setWidget` as requests                                        | Never                          | Fire-and-forget; no answer is expected or accepted                      |

## 8. Failure matrix

| Failure mode                     | Detection                                                                                       | Required `gentle-mcp` behavior                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Child exits unexpectedly         | stdout EOF / process exit event, no `response` for a pending `id`                               | Report the session as failed with exit code/signal; resolve every pending outer request as failed or `unknown`, never success; drop the child (recovery is `./architecture.md`'s decision)                                                                                                                                                                                                  |
| `success: false` response        | `response` frame with `success:false` and `error`                                               | Surface the command failure with the `error` string; do not retry the same `id`; do not read it as task failure of an accepted prompt                                                                                                                                                                                                                                                       |
| Dialog with no answer            | Pending `extension_ui_request` dialog method, child blocked                                     | Surface the pending dialog to the MCP client. If a `timeout` is present, let the agent auto-resolve it; if not, the child blocks until answered — this must be visible, never silent. The server-side deadline of [§3.4](#34-ui-dialogs) settles the dialog `expired` and writes no frame: an expired dialog is never answered, defaulted, or treated as consent                            |
| Reply with unknown `requestId`   | `setWidget` payload whose `requestId` has no pending entry                                      | Discard it, log to stderr, and do not satisfy any other request                                                                                                                                                                                                                                                                                                                             |
| Widget replaced or never emitted | No `setWidget` for a `requestId` before the client deadline, or a newer widget line replaces it | Report that request as `unknown`; never convert transport silence or replacement into success                                                                                                                                                                                                                                                                                               |
| `unsupported_method`             | `ok:false` with `code:"unsupported_method"`                                                     | Treat the method as unavailable, re-read `capabilities`, and fall back to what is advertised or to no operation                                                                                                                                                                                                                                                                             |
| `invalid_request`                | `ok:false` with `code:"invalid_request"`                                                        | Treat it as a client bug: fix the payload; never retry it unchanged                                                                                                                                                                                                                                                                                                                         |
| Oversized request (> 64 KiB)     | Client-side size check before send; otherwise `invalid_request` with `requestId:null`           | Refuse locally and never send. Once the child rejects it, no correlation is possible because `requestId` is `null`                                                                                                                                                                                                                                                                          |
| Duplicate `requestId` reuse      | Same `requestId` in flight twice                                                                | Undefined by the protocol; replies for the two requests are indistinguishable. Enforce unique ids client-side                                                                                                                                                                                                                                                                               |
| Stdout line that is not JSON     | `JSON.parse` throws on a complete LF-terminated line                                            | Treat it as a protocol desync: report a `protocol_desync` cause, quarantine and terminate the session, log the raw line truncated and redacted, and mark every in-flight request on that session `unknown`. Never skip the line and resume reading: a corrupt frame means the intended frame count and ordering can no longer be proven, and `./architecture.md` §9 owns that recovery path |
| Partial line at EOF              | Trailing bytes after the last LF when the stream ends                                           | Discard the fragment; mark the request it belonged to as `unknown`; never parse it as a frame                                                                                                                                                                                                                                                                                               |

Unknown states are reported as `unknown`. No row above may be resolved as success.

## 9. What we must not assume

1. That `--mode rpc` is a launcher flag. It is passthrough, with or without `--`.
2. That a printable version implies the interactive host or Desktop RPC. Capability
   discovery gates those features; the version history is not recorded in the tree.
3. That every method in [§5.6](#56-methods) exists in the running child. Read
   `capabilities.methods`.
4. That the event list is constant. Some events are advertised only while their source is
   wired.
5. That a spec version string implies support for a method.
6. That the outer Pi `id` correlates a Desktop RPC reply.
7. That `success: true` on `prompt` means the task completed.
8. That `GENTLE_SHELL_INTERACTIVE_HOST=1` authenticates anything or records consent. It is
   a capability flag (see `./security.md`).
9. That Desktop RPC has a transport of its own. There is no socket, channel, or second
   subprocess; it rides a `prompt` string and a `setWidget` line.
10. That a `setWidget` domain reply can be requested, fabricated, or answered. It is
    published by the child and observed by us.
11. That a malformed, partial, or non-JSON stdout line is recoverable content. A non-JSON
    line is a protocol desync that ends the session (see the failure matrix above and
    `./architecture.md` §9); a partial line at EOF is discarded and its request is `unknown`.
    Neither is ever parsed as a frame or reported as success.
