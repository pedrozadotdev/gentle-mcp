# MCP tool reference

This reference documents every MCP tool `gentle-mcp` registers over stdio: inputs, result
payloads, shared result shapes, the failure envelope, redaction, limits, and tool-specific error
codes. It is grounded in `src/mcp/` and the layers it calls (`src/sessions/`, `src/rpc/`,
`src/desktop/`, `src/events/`). For the controller workflow see
[`./controller-guide.md`](./controller-guide.md); for installation and configuration see
[`./operations.md`](./operations.md); for the consent boundary see
[`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md) and
[`./security.md`](./security.md); for wire protocols see [`./protocols.md`](./protocols.md).

The server registers the 30 tools listed in the tool-reference section below and no others. Its
MCP handshake name is `gentle-mcp` and its version comes from `package.json`.

## 1. Result and error envelope

### 1.1 Successful results

Every successful call returns an MCP `CallToolResult` with:

- `structuredContent`: the JSON-serializable payload object with stable field names;
- `content`: one text item containing the same payload as pretty-printed JSON
  (`JSON.stringify(payload, null, 2)`);
- no `isError` flag.

Some tools use the summary form: the text item starts with a one-line summary followed by a blank
line and the same pretty-printed JSON. Both forms produce `content` and `structuredContent` from
the same payload object, so they cannot disagree. Clients that parse `structuredContent` should use
stable field names; clients that render only text still receive the full payload.

### 1.2 Error results

Every failure is mapped into an MCP `CallToolResult` with `isError: true`; no handler throws out of
the MCP layer:

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "<code>: <message>" }],
  "structuredContent": {
    "error": {
      "code": "<stable-code>",
      "message": "<one actionable sentence>",
      "outcome": "not-sent | unknown",
      "sessionId": "<optional>",
      "dialogId": "<optional>",
      "method": "<optional>",
      "remoteCode": "<optional>",
      "capabilities": { "state": "<state>", "methods": [], "events": [] }
    }
  }
}
```

`ToolErrorBody` fields:

| Field          | Presence and meaning                                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `code`         | Stable machine code taken from whichever layer failed, or `internal_error` for an unrecognized failure.                                                                                                      |
| `message`      | One actionable sentence. It never contains a stack trace, raw child payload, or environment value. Layer errors constructed with a code suffix the message as `<message> [<code>]`.                          |
| `outcome`      | `not-sent` means retrying is safe because the request provably never reached the child; `unknown` means the request may have reached the child and must not be replayed blindly. Present only where tracked. |
| `sessionId`    | The session the failure belongs to, when known.                                                                                                                                                              |
| `dialogId`     | The dialog the failure belongs to, when known.                                                                                                                                                               |
| `method`       | The Desktop RPC method that failed, when one was called.                                                                                                                                                     |
| `remoteCode`   | The child's original error code, preserved when it was not one of the four frozen Desktop protocol codes (`code` is then `remote_error`).                                                                    |
| `capabilities` | The session's Desktop capability snapshot at failure time: `{ state, methods, events }`, where `state` is `unknown`, `discovering`, `ready`, or `failed`. Present when known.                                |

Optional keys are omitted when they have no value rather than serialized as `undefined`.
Outcome semantics:

- `not-sent`: local validation/limit refusal, undiscovered or unadvertised Desktop method, rejected
  command input, pre-write dialog refusal, or an explicit pre-execution remote refusal
  (`invalid_request`, `unsupported_method`, `session_switching`, `not_found`, `sessions_unavailable`).
- `unknown`: timeout, cancellation, malformed/unreadable reply, transport failure, prompt rejection,
  `dialog_write_unknown`, `response_too_large`, `internal_error`, `remote_error`, or any other
  failure where delivery may have happened.

### 1.3 Redaction and bounds

Before an error body reaches MCP content or stderr logs, `toToolErrorBody` passes it through the
server redactor and bounds:

- `message` is redacted and truncated to `2048` Unicode code points
  (`MAX_DIAGNOSTIC_MESSAGE_CHARS`);
- `sessionId`, `dialogId`, `method`, and `remoteCode` are redacted and truncated to `512`
  characters;
- capability `methods` and `events` lists keep at most `32` entries, each redacted and truncated to
  `512` characters;
- credential-shaped text (API keys, tokens, secrets, passwords, bearer headers, URL userinfo,
  authorization/cookie headers, JSON credential members, and exact values of sensitive host
  environment variables of at least four characters) is replaced with `[redacted]`.

No stack trace, internal path, environment value, or raw child payload is copied into the error
envelope. An unrecognized thrown value becomes `internal_error` with the fixed message
`gentle-mcp hit an unexpected failure; see its stderr log for the cause`; the unexpected cause is
reported on stderr, never in the MCP result. Forwarded tool `data` is the child's payload and is
**not** redacted by this error path (for example job output, subagent thread content, and
configuration stores); treat those results as sensitive.

## 2. Input bounds and shared schemas

Zod validates inputs at the MCP boundary before a handler runs. Invalid values are rejected by
schema validation rather than reaching a child handler. Shared schemas used across tools:

| Schema                   | Accepted values and bounds                                                                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`              | String, 1–128 characters. Opaque server-minted id.                                                                                                                     |
| `dialogId`               | String, 1–256 characters. Opaque child-minted dialog id, valid only in its own session.                                                                                |
| `agentId`                | String, 1–256 characters. Opaque child-minted subagent id.                                                                                                             |
| `jobId`                  | String, 1–256 characters. Opaque child-minted background job id.                                                                                                       |
| `workspace`              | String, 1–4096 characters. Absolute workspace directory inside a configured root.                                                                                      |
| `message` / prompt       | String, 1–1,000,000 characters. Submitted text is delivered unchanged; it is never trimmed or rewritten.                                                               |
| `incarnation`            | Integer, minimum 0. Required on every dialog answer; must match the dialog view's `incarnation`.                                                                       |
| `sinceVersion`           | Integer, minimum 0, optional. Pass the previous thread `version` for a cheap follow-up read.                                                                           |
| `afterSequence`          | Integer, minimum 0, optional. Last sequence number already seen; omit to read retained history / wait after everything already seen.                                   |
| `timeoutMs`              | Integer, 1–600,000, optional. One wait bound; default stream wait is 30,000 ms.                                                                                        |
| `limit`                  | Integer, 1–200, optional. Maximum events per read page (`MAX_TOOL_EVENTS = 200`).                                                                                      |
| `eventTypes`             | Non-empty array of event kinds, max 14 entries, optional. Omit to match any event.                                                                                     |
| `sections`               | Non-empty array of snapshot section names, max 16 entries, optional. Omit to skip the snapshot read entirely.                                                          |
| `dialogAnswer`           | Discriminated union on `kind`: `{kind:"value", value: string(≤1,000,000)}`; `{kind:"confirm", confirmed: boolean}`; `{kind:"cancel"}`.                                 |
| `scope` (child sessions) | `project` or `all`, optional. Omit to use the child default.                                                                                                           |
| Child-session `limit`    | Integer, 1–50, optional (`MAX_CHILD_SESSION_LIMIT = 50`).                                                                                                              |
| Child-session `cursor`   | String, 1–512 characters, optional. Opaque `nextCursor` from a previous page.                                                                                          |
| `childSessionId`         | String, 1–256 characters. Saved session id from a child-session listing.                                                                                               |
| `changeRoot`             | String, 1–128 characters, matching `^[A-Za-z0-9][A-Za-z0-9._:-]*$`. An opaque root id, never a path; `.` and `..` are excluded.                                        |
| `changePath`             | String, 1–4096 characters, relative: no leading `/`, no drive letter, no `\`, no control characters, no empty/`.`/`..` segments.                                       |
| `configStore`            | One of: `profiles`, `models`, `profile_fallbacks`, `subagents`, `pins`, `managed_assets`, `persona`, `banner`, `notifications`, `mcp`, `pi_settings`, `claude_bridge`. |
| `usageRange`             | `7d`, `30d`, or `all`, optional.                                                                                                                                       |
| `usageScope`             | `project` or `all`, optional.                                                                                                                                          |
| `provider`               | String, 1–128 characters, optional. Omit to read every provider.                                                                                                       |

Event kinds (`eventTypes`): `session_state`, `child_record`, `dialog_requested`, `dialog_retired`,
`command`, `task`, `process_exit`, `desync`, `truncated`, `desktop_event`,
`desktop_sequence_gap`, `desktop_resync`, `session_switch_attempt`, `session_switched`.

Snapshot sections (`sections`): `project`, `model`, `context`, `cost`, `usage`, `profiles`,
`permission`, `todo`, `changes`, `agents`, `jobs`, `review`, `stats`, `activity`,
`pendingQuestion`, `commands`.

### Operational limits

Every tool call passes through one shared limiter before and after its handler:

| Limit               | Default config field (`GENTLE_MCP_*` equivalent) | Behavior                                                                                      |
| ------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Input bytes         | `maxToolInputBytes` = 65,536                     | Serialized UTF-8 JSON of raw call arguments checked before the handler runs.                  |
| Response bytes      | `maxToolResponseBytes` = 262,144                 | Serialized UTF-8 JSON of `result.structuredContent ?? result` checked after the handler runs. |
| Concurrent requests | `maxConcurrentRequests` = 16                     | Server-wide in-flight tool handlers.                                                          |
| Rate per tool name  | `maxRequestsPerSecond` = 120                     | Token bucket keyed by tool name; live buckets are bounded (default 128, oldest evicted).      |

Size and concurrency checks run before the rate token is consumed, so a refused request does not
spend rate budget or leave an in-flight count behind. Refused requests fail closed with typed
`ToolLimitError` codes (`input_too_large`, `too_many_requests`, `rate_limited`,
`response_too_large`); only `response_too_large` is `unknown` because the handler already ran.

## 3. Common error codes

These codes appear as `structuredContent.error.code`. Tool-specific subsets are stated per tool
below.

### Session plane (`SessionError`)

`invalid_workspace_path`, `workspace_root_required`, `workspace_root_invalid`,
`workspace_not_found`, `workspace_not_a_directory`, `workspace_not_allowed`, `workspace_changed`,
`workspace_in_use`, `session_limit_reached`, `session_not_found`, `shutting_down`,
`shell_incompatible`, `shell_probe_failed`, `spawn_failed`.

### Dialog plane (`DialogError`)

`invalid_dialog_answer`, `dialog_not_found`, `dialog_expired`, `dialog_already_answered`,
`dialog_incarnation_mismatch`, `dialog_session_closed`, `dialog_write_failed` (`not-sent`),
`dialog_write_unknown` (`unknown`). Dialog errors include `sessionId` and `dialogId` when known and
`outcome` on write failures.

### Events plane (`EventsError`)

`invalid_bound`, `invalid_query`, `stream_closed`, `waiter_limit`. These map to `code` and
`message` only; `EventsError.outcome` is a descriptive sentence, not the `not-sent`/`unknown`
transport pair, so it is not emitted as `ToolErrorBody.outcome`.

### Pi RPC command plane (`RpcError`)

`invalid_command_input`, `invalid_command_target`. Local command validation happens before any
write, so these refusals are provably unsent (mapped without an `outcome` field).

### Transport plane (`TransportError`)

| Code                 | Outcome    | Meaning                                                            |
| -------------------- | ---------- | ------------------------------------------------------------------ |
| `invalid_record`     | `not-sent` | Request/record refused locally.                                    |
| `queue_full`         | `not-sent` | Bounded local request queue is full.                               |
| `not_ready`          | `not-sent` | Child is not ready for writes.                                     |
| `shutting_down`      | `not-sent` | Shutdown refusal before anything was written.                      |
| `spawn_failed`       | `not-sent` | Child spawn failed.                                                |
| `startup_timeout`    | `not-sent` | Startup did not reach readiness in time.                           |
| `write_timeout`      | `unknown`  | Write timed out; frame may have been partially written.            |
| `stdin_closed`       | `unknown`  | Child stdin closed.                                                |
| `protocol_desync`    | `unknown`  | Unreadable/malformed stdout broke protocol sync.                   |
| `record_too_large`   | `unknown`  | Child record exceeded the record bound.                            |
| `process_exit`       | `unknown`  | Child exited before the request settled.                           |
| `request_timeout`    | `unknown`  | No correlated response within the bound.                           |
| `cancelled`          | `unknown`  | Cancellation raced an in-flight write.                             |
| `shutdown_abandoned` | `unknown`  | Shutdown settled a command whose frame was already queued/written. |
| `event_overflow`     | `unknown`  | Delivery failed because a critical event was discarded.            |

### Desktop RPC plane (`DesktopRpcError`)

| Code                       | Outcome    | Meaning                                                                                                        |
| -------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------- |
| `invalid_request`          | `not-sent` | Local or remote invalid request; never retry unchanged.                                                        |
| `unsupported_method`       | `not-sent` | Method not advertised by this session's capabilities.                                                          |
| `session_switching`        | `not-sent` | Child refused because a session switch is in progress; wait and re-read.                                       |
| `internal_error`           | `unknown`  | Remote internal failure.                                                                                       |
| `remote_error`             | `unknown`* | Any other remote code; original string in `remoteCode`. `not_found` and `sessions_unavailable` are `not-sent`. |
| `request_too_large`        | `not-sent` | Serialized request exceeds the 64 KiB Desktop RPC cap.                                                         |
| `invalid_section`          | `not-sent` | Unknown snapshot section name.                                                                                 |
| `capabilities_unavailable` | `not-sent` | Capability discovery has not succeeded before another method was called.                                       |
| `queue_full`               | `not-sent` | Too many Desktop RPC calls in flight (64 by default).                                                          |
| `client_closed`            | `not-sent` | Desktop client or session is closed.                                                                           |
| `malformed_payload`        | `unknown`  | Reply or widget payload could not be parsed.                                                                   |
| `request_timeout`          | `unknown`  | No Desktop reply within the bound.                                                                             |
| `cancelled`                | `unknown`  | Cancelled after write; pre-write aborts and close-before-write are overridden to `not-sent`.                   |
| `prompt_rejected`          | `unknown`  | Transport refused the outer Desktop prompt; outcome follows the transport refusal if provable.                 |
| `capability_probe_failed`  | `unknown`  | Capability probe failed (or wrapper around another probe failure).                                             |
| `transport_failure`        | `unknown`  | Transport failure while sending.                                                                               |

`error.capabilities` carries the session's snapshot at failure time when known. The four frozen
protocol codes are preserved verbatim; unknown remote codes become `remote_error` with
`remoteCode`.

### Tool limits and configuration

- `ToolLimitError`: `input_too_large` (`not-sent`), `too_many_requests` (`not-sent`),
  `rate_limited` (`not-sent`), `response_too_large` (`unknown`).
- `ConfigError`: `invalid-gentle-shell-bin`, `invalid-log-level`, `invalid-workspace-roots`,
  `invalid-limit`, `invalid-config-file` (mapped with `code` and `message` if one reaches a tool).
- Unrecognized failures: `internal_error`.

## 4. Shared result shapes

### 4.1 `SessionSnapshot`

Returned under `session` by the session tools:

| Field             | Type / value                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | Server-minted opaque session id.                                                                                                                        |
| `workspaceRoot`   | Canonical absolute workspace path bound to the session.                                                                                                 |
| `pid`             | Observed child pid, or `null` before spawn. Liveness hint, never identity.                                                                              |
| `state`           | Process state: `starting`, `ready`, `busy`, `idle`, `draining`, `stopped`, or `failed`.                                                                 |
| `createdAt`       | ISO timestamp.                                                                                                                                          |
| `readyAt`         | ISO timestamp when spawn readiness was recorded, or `null`.                                                                                             |
| `stoppedAt`       | ISO timestamp when the terminal latch settled, or `null`.                                                                                               |
| `lifecycleToken`  | `{ generation: number, startedAt: string }`, unique per child incarnation.                                                                              |
| `compat`          | Compatibility result: `kind: "compatible"` (`code: "supported"`, `shellVersion`, `piVersion`, `reason`), `kind: "incompatible"` (`code: "shell-too-old" | "pi-missing"         | "pi-too-old"`, nullable versions, `reason`), or `kind: "unknown"` (`code: "invalid-payload" | "shell-version-unparsable" | "pi-version-unparsable"`, nullable versions, `reason`). |
| `exit`            | `{ code: number                                                                                                                                         | null, signal: string | null, at: string }`after exit, otherwise`null`.                                             |
| `pendingRequests` | Count of transport requests awaiting correlated responses.                                                                                              |
| `pendingDialogs`  | Count of answerable pending dialogs.                                                                                                                    |
| `droppedEvents`   | Count of transport events the session could not deliver to a subscriber.                                                                                |

### 4.2 Command payload

The task tools return:

```json
{
  "sessionId": "<session id>",
  "accepted": true,
  "state": "accepted | rejected | observed | unknown",
  "command": {
    "sessionId": "<session id>",
    "requestId": "<uuid minted per command>",
    "command": "prompt | steer | abort",
    "state": "accepted | rejected | observed | unknown",
    "submittedAt": "<iso>",
    "settledAt": "<iso>",
    "disposition": "<optional>",
    "status": "<optional AgentStatus>",
    "error": { "code": "<code>", "message": "<bounded text>" }
  }
}
```

- `accepted` is `true` only when `command.state` is `accepted`; `rejected` and `unknown` are both
  false.
- `disposition` is documented per command: `prompt` accepts `started`, `queued`, or `handled`;
  `steer` accepts `queued` or `handled`; `abort` documents none. Other or missing values are
  omitted.
- `status` exists only in the shared command plane for `get_state` (`isStreaming`, `isCompacting`,
  `messageCount`, `pendingMessageCount`) and is not produced by these tools.
- `command.error` is `{code, message}` with `code: "command_rejected"` (child answered
  `success: false`, bounded rejection text), `code: "invalid_response"` (response malformed or id/
  command mismatched; state `unknown`), or a transport failure code (state `rejected` when
  `not-sent`, otherwise `unknown`). Transport failures are projected into this result rather than
  thrown.
- A successful prompt/steer/abort outcome is command acknowledgement only; the state vocabulary
  never says "done".

### 4.3 Session event status, page, and wait result

`SessionEventStatus` (returned under `events` by status, and as `status` on pages/waits):

| Field             | Meaning                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `sessionId`       | Owning session id.                                                                                  |
| `closed`          | Whether the stream is closed.                                                                       |
| `closeReason`     | Reason sentence, or `null`.                                                                         |
| `capacity`        | Retained ring capacity.                                                                             |
| `retained`        | Events currently retained.                                                                          |
| `firstSeq`        | Oldest retained sequence, or `null`.                                                                |
| `lastSeq`         | Newest assigned sequence.                                                                           |
| `dropped`         | Cumulative count of every dropped event.                                                            |
| `droppedCritical` | Cumulative count of dropped dialog-critical events.                                                 |
| `losses`          | Up to 32 remembered `LossRange` objects, ascending by sequence (`from`, `to`, `count`, `critical`). |
| `lossesComplete`  | True while `losses` holds every range ever recorded; `false` once older loss ranges were forgotten. |
| `lossesFrom`      | Lowest `from` still remembered, or `null`.                                                          |
| `pendingDialogs`  | Derived pending `{ dialogId: string                                                                 | null, method: string, seq: number, at: string }` entries. |
| `waiters`         | Concurrent waits currently registered.                                                              |
| `task`            | Latest `TaskRunObservation`: `{ runId: string                                                       | null, state, evidence, terminal: boolean, at, seq: number | null }`. |

Task states are `none`, `accepted`, `running`, `waiting_for_input`, `completed`, `aborted`,
`failed`, `process_exited`, and `unknown`. `completed` and `aborted` are vocabulary only; the
shipped derivation never produces them. Evidence values are `prompt_accepted`, `child_busy`,
`child_record`, `child_idle`, `dialog_requested`, `child_exit`, `session_failed`, and
`command_rejected`.

`SessionEventPage` (event read result):

```json
{
  "sessionId": "<id>",
  "events": [{ "seq": 1, "at": "<iso>", "kind": "task", "...": "payload fields" }],
  "cursor": 1,
  "firstSeq": 1,
  "lastSeq": 1,
  "truncated": false,
  "lost": [],
  "lostComplete": true,
  "status": { "...SessionEventStatus": true }
}
```

`cursor` is the last sequence delivered on this page, or the requested `afterSequence` when the
page is empty. `truncated` is true when the page cannot be a complete picture after the requested
cursor (a loss range in the window, retained history starting after a gap, or forgotten loss
metadata). `lostComplete: false` means older loss ranges were forgotten and `lost` is only a
suffix. Every event carries `seq` and `at` plus the fields of its kind:

| Event kind               | Payload fields                                                                    |
| ------------------------ | --------------------------------------------------------------------------------- |
| `session_state`          | `state` (process state), `previous` (process state).                              |
| `child_record`           | `record` (child record object; fire-and-forget UI requests and ordinary records). |
| `dialog_requested`       | `dialogId: string                                                                 | null`, `method: string`, `record`.                |
| `dialog_retired`         | `dialogId: string`.                                                               |
| `command`                | `command`, `state` (command state), `requestId`, `disposition: string             | null`, `error: {code,message}                     | null`.                                                |
| `task`                   | `runId: string                                                                    | null`, `state`(task state),`evidence: string      | null`, `terminal: boolean`.                           |
| `process_exit`           | `exit` (`{code,signal,at}`), `state` (process state).                             |
| `desync`                 | `cause: "protocol_desync"                                                         | "record_too_large"`, `detail: string`.            |
| `truncated`              | `bytes: number`.                                                                  |
| `desktop_event`          | `event: string`, `known: boolean`, `data`.                                        |
| `desktop_sequence_gap`   | `expected: number`, `received: number`.                                           |
| `desktop_resync`         | `outcome: "applied"                                                               | "unsupported"                                     | "failed"`, `requested: boolean`, `snapshotSeq: number | null`, `error: {code,message} | null`. |
| `session_switch_attempt` | `state: "pending"                                                                 | "closed"`, `sessionId`, `targetSessionId: string  | null`.                                                |
| `session_switched`       | `outcome: "confirmed"                                                             | "unknown"`, `sessionId`, `targetSessionId: string | null`, `currentSessionId: string                      | null`.                        |

`WaitResult` (wait tool result; the tool also attaches the reconciled current `status`):

```json
{
  "outcome": "matched | timeout | closed | cursor_lost",
  "sessionId": "<id>",
  "events": [],
  "cursor": 0,
  "status": { "...SessionEventStatus": true },
  "lost": [],
  "lostComplete": true,
  "elapsedMs": 12
}
```

`cursor` is the caller's own `since` (or default), never a matched event's sequence; a match keeps
its own `seq` inside `events`. `lost` is non-empty only for `cursor_lost` and lists what could not
be observed in ascending sequence order. The shared wait vocabulary also names `aborted`, but the
MCP wait tool does not pass an abort signal, so its observable outcomes are the four listed above.
`cursor_lost` resolves when the requested window contains a dropped range; `timeout` means no
match within the bound; `closed` means the stream ended.

### 4.4 Dialog view and answer payload

A dialog view (`dialog` field) contains:

| Field                 | Meaning                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | Child-minted dialog request id.                                                                                             |
| `sessionId`           | Owning session id.                                                                                                          |
| `incarnation`         | Monotonic admission number for this exact request; every answer must name it.                                               |
| `method`              | `select`, `input`, `confirm`, or `editor`.                                                                                  |
| `title`               | Dialog title string.                                                                                                        |
| `message`             | Confirm message, or `null` for other methods.                                                                               |
| `options`             | Exact advertised option labels for `select`, or `null`.                                                                     |
| `placeholder`         | Input placeholder string, or `null`.                                                                                        |
| `prefill`             | Editor prefill string, or `null`.                                                                                           |
| `multiSelect`         | Tri-state `true`, `false`, or `null` (absent) derived from `multiSelect`/`multiple`; exact raw values stay in metadata/raw. |
| `advertisedTimeoutMs` | Child-advertised timeout, or `null`.                                                                                        |
| `context`             | `{ toolName: string                                                                                                         | null, toolCallId: string | null, questionIndex: number | null }`. |
| `metadata`            | Observed fields not normalized into a named field, preserved frozen.                                                        |
| `receivedAt`          | ISO timestamp of admission.                                                                                                 |
| `deadlineAt`          | ISO timestamp when this server stops accepting an answer (`min(configured, advertised)`).                                   |
| `state`               | `pending`, `answered`, `cancelled`, `expired`, or `closed`.                                                                 |
| `settledAt`           | ISO timestamp or `null`.                                                                                                    |
| `answer`              | Delivered answer object or `null`.                                                                                          |
| `answerOutcome`       | `sent`, `unknown`, or `null`.                                                                                               |

The child's verbatim `raw` record is deliberately not included in the MCP view.

An answer result (`answer` and `cancel` tools) contains:

```json
{
  "sessionId": "<id>",
  "dialogId": "<id>",
  "state": "answered | cancelled",
  "outcome": "sent",
  "answeredAt": "<iso>",
  "frame": { "type": "extension_ui_response", "id": "<dialog id>", "value": "<value>" },
  "dialog": { "...dialog view": true }
}
```

Top-level `outcome` is the delivery verdict copied from `dialog.answerOutcome` (`sent` on success);
`frame` is the exact record written to the child (`value` for select/input/editor, `confirmed` for
confirm, `cancelled: true` for cancel). A failed answer is an MCP error result with the dialog
error codes below.

### 4.5 Forwarding envelope

Every Desktop-forwarding tool returns the same envelope plus tool-specific extras:

```json
{
  "sessionId": "<id>",
  "method": "<documented Desktop RPC method>",
  "data": {},
  "truncated": false,
  "truncation": {
    "limitBytes": 262144,
    "originalBytes": 0,
    "returnedBytes": 0,
    "continuation": "not supported"
  }
}
```

- `data` is the child's answer preserved when it fits, or method-specific normalized data.
- `truncated` is always a boolean (normalized from the child's `truncated` when present).
- `truncation` is present only when the result is truncated, with `limitBytes`, `originalBytes`,
  `returnedBytes`, and `continuation`.
- Tool-specific extras (such as the child-session `child` block) are merged before the standard
  envelope fields, so the standard fields always win on collisions.

Output bounds (`src/mcp/output.ts`):

- `get_job_output`: `MAX_JOB_OUTPUT_BYTES = 40 * 1024` (40 KiB). If the child's `output` exceeds
  that, the newest UTF-8 tail is kept with a leading `…`; `data` keeps the child fields with
  normalized `output` and boolean `truncated`. `continuation` is
  a continuation note that tells the caller to poll for newer job output only, because already-dropped
  earlier output is gone, when cut; otherwise `not supported`.
- `get_change_diff`: `MAX_DIFF_BYTES = 256 * 1024` (256 KiB). The diff is cut on a valid UTF-8
  character boundary (prefix kept); `data` carries `root`, `path`, `diff`, boolean `truncated`, and
  UTF-8 `bytes`. `continuation` is `not supported`.
- Any other forwarded answer: `MAX_FORWARDED_JSON_BYTES = 256 * 1024` serialized JSON bytes. An
  oversized payload is replaced by `data` = `{ truncated: true, preview, originalBytes,
limitBytes }`, where `preview` is the longest UTF-8 prefix within
  `MAX_FORWARDED_PREVIEW_BYTES = 32 * 1024` (32 KiB). If `data` has `nextCursor`, `continuation`
  says `Use nextCursor "<cursor>" to request the next page.`; otherwise it is `not supported`.
  The server never invents a cursor the child did not return.

### 4.6 Desktop status, capabilities, and snapshot

The status tool's `desktop` block is:

```json
{
  "state": "unknown | discovering | ready | failed | closed",
  "capabilities": {
    "schema": "<string>",
    "command": "<string>",
    "widget": "<string>",
    "methods": ["<advertised method>"],
    "events": ["<advertised event>"]
  },
  "snapshot": { "...DesktopSnapshot": true },
  "snapshotError": { "...ToolErrorBody": true },
  "capabilitiesError": { "...ToolErrorBody": true }
}
```

- `capabilities` is `null` when discovery never succeeded. `parseCapabilities` defaults `methods`
  to `["capabilities", "get_snapshot"]` only when the child supplies no method list; `events`
  defaults to `[]`; missing `schema`/`command`/`widget` fall back to `""` and the Desktop RPC
  constants `gentle:desktop` / `gentle-desktop-rpc`.
- `snapshotError` and `capabilitiesError` appear only when the corresponding optional read failed.
  A missing Desktop surface never fails the status call. Acquisition for a closed session yields
  `state: "closed"`, `capabilities: null`, and a `client_closed` `capabilitiesError`. A failed
  probe yields `state: "failed"` and a `capability_probe_failed` `capabilitiesError`; an in-flight
  probe yields `capabilities: null` with no error.
- `snapshot` appears only when `sections` was requested and the read succeeded. `DesktopSnapshot`
  is `{ requested: string[], sections: object, missing: string[], unparsed: boolean, seq:
number|null }`:
  - `requested` is the normalized deduplicated section selection (`[]` means the default request
    `{}` and reading every documented section present);
  - `sections` holds the child's values for present sections (read from `state.session` when the
    payload wraps them there, otherwise from the payload top level);
  - `missing` lists requested sections absent from the reply;
  - `unparsed` is true when the payload was not an object;
  - `seq` is the first safe-integer `seq` or `sequence`, else `null`. It is the snapshot sequence
    baseline, not a stream sequence number.
- The status tool bounds its capability probe to `min(2000 ms, desktopRequestTimeoutMs)` and a
  requested snapshot read to `min(5000 ms, desktopRequestTimeoutMs)`.

## 5. Tool reference

### gentle_create_session

Starts one long-lived Gentle Shell child in a workspace and returns the session id and snapshot.

- **Inputs:** `workspace` (required absolute path string, 1–4096 chars, inside a configured
  workspace root).
- **Result:** `{ session: SessionSnapshot }`, with a summary naming the session and workspace.
- **Behavior:** Creation validates/canonicalizes the workspace against the allow-list, revalidates
  before spawn, runs the Gentle Shell/Pi compatibility gate, spawns one child, and registers its
  runtime before returning. It does not wait for a task. Creation returns as soon as the child is
  launched and validated.
- **Tool-specific errors (session codes):** `invalid_workspace_path`, `workspace_root_required`,
  `workspace_root_invalid`, `workspace_not_found`, `workspace_not_a_directory`,
  `workspace_not_allowed`, `workspace_changed`, `workspace_in_use`, `session_limit_reached`,
  `shutting_down`, `shell_incompatible`, `shell_probe_failed`, `spawn_failed`. Tool limit errors
  may also apply.

### gentle_list_sessions

Lists every session currently managed by this server.

- **Inputs:** none.
- **Result:** `{ sessions: SessionSnapshot[] }`, with a count summary. Terminal records remain
  listed with their final state until the server shuts down.
- **Tool-specific errors:** tool limit errors only.

### gentle_get_session

Reads one managed session by id.

- **Inputs:** `sessionId`.
- **Result:** `{ session: SessionSnapshot }`.
- **Tool-specific errors:** `session_not_found` for an unknown id; tool limit errors.

### gentle_close_session

Closes one session, releasing its event stream and clients then stopping the child process.

- **Inputs:** `sessionId`.
- **Result:** `{ session: SessionSnapshot }` (the final snapshot).
- **Behavior:** Dialog tables settle pending dialogs as `closed`, waiters resolve via stream close,
  and the child is stopped. Closing an already closed session reports the final snapshot instead of
  failing. If the runtime was evicted from retained history, the final session snapshot is still
  returned.
- **Tool-specific errors:** `session_not_found`; tool limit errors.

### gentle_start_task

Sends one prompt to a session.

- **Inputs:** `sessionId`, `prompt` (required non-empty string, 1–1,000,000 chars).
- **Result:** command payload `{ sessionId, accepted, state, command }` (see §4.2), with a summary
  naming the prompt disposition or state. The command is published to the session event stream and
  its task evidence advances the derived task observation.
- **Behavior:** Returns when the child accepts, rejects, or the outcome is unknown. Acceptance is
  not task completion. A `started`/`handled` (or undisposed) acceptance starts a run as `accepted`;
  a `queued` acceptance is recorded as a command event but belongs to the running turn and does not
  start a second run.
- **Tool-specific errors:** `session_not_found`; local RpcError codes (`invalid_command_input`,
  `invalid_command_target`) if command validation fails; tool limit errors. Child rejection and
  transport failures normally appear inside `command.state`/`command.error` rather than as a
  thrown MCP error.

### gentle_steer_task

Delivers one steering message into an already running session without starting a second task.

- **Inputs:** `sessionId`, `message` (required non-empty string, 1–1,000,000 chars).
- **Result:** command payload `{ sessionId, accepted, state, command }`; documented dispositions
  are `queued` and `handled`.
- **Behavior:** Returns when the child accepts or rejects the steer, not when the session acts on
  it.
- **Tool-specific errors:** `session_not_found`; `invalid_command_input`/`invalid_command_target`;
  tool limit errors. Child rejection/transport failures are projected into `command.state` and
  `command.error`.

### gentle_abort_task

Asks the child to abort whatever it is running.

- **Inputs:** `sessionId`.
- **Result:** command payload `{ sessionId, accepted, state, command }`; abort documents no
  disposition.
- **Behavior:** Returns when the child accepts or rejects the abort; it does not wait for a
  terminal task state. Confirm with the event stream or status.
- **Tool-specific errors:** `session_not_found`; `invalid_command_input`/`invalid_command_target`;
  tool limit errors. Child rejection/transport failures are projected into the command result.

### gentle_get_status

Reads the derived state of one session: lifecycle snapshot, event counters/task observation/pending
dialogs, and capability-gated Desktop facts.

- **Inputs:** `sessionId`, `sections` (optional non-empty array of snapshot section names, 1–16
  entries).
- **Result:** `{ session: SessionSnapshot, events: SessionEventStatus, desktop: DesktopStatus }`
  (see §4.3 and §4.6). Pending dialogs are reconciled with the dialog table before the derived list
  is returned.
- **Behavior:** A missing, unsupported, closed, failed-probe, or timed-out Desktop surface is
  reported inside `desktop` (`capabilitiesError` / `snapshotError`), never by failing the call.
  `sections` triggers a `get_snapshot` read only when the session advertises it.
- **Tool-specific errors:** `session_not_found`; tool limit errors. Desktop failures appear inline
  in `desktop` rather than as top-level error results (with codes such as `client_closed`,
  `capability_probe_failed`, `unsupported_method`, `capabilities_unavailable`, `request_timeout`,
  `invalid_section`).

### gentle_wait_for_event

Waits until a matching session event exists or the bounded timeout ends.

- **Inputs:** `sessionId`, `afterSequence` (optional int ≥0), `eventTypes` (optional non-empty
  array of event kinds, max 14), `timeoutMs` (optional int 1–600,000; stream default 30,000 ms when
  omitted).
- **Result:** `WaitResult` fields (`outcome`, `sessionId`, `events`, `cursor`, `lost`,
  `lostComplete`, `elapsedMs`) plus the reconciled current `status`, with a summary naming outcome
  and elapsed ms. Outcomes are `matched`, `timeout`, `closed`, or `cursor_lost`.
- **Behavior:** A wait only observes; it never aborts work. To keep waiting, pass the `seq` of the
  last returned event as `afterSequence` (the returned `cursor` is the caller's `since`, not the
  match). Pending-dialog reconciliation runs before and after the wait so an expired/settled dialog
  is not left in the derived pending list.
- **Tool-specific errors:** `session_not_found`; events plane `invalid_query` (for a query the
  plane cannot honour) or `waiter_limit` (too many concurrent waits, default 256); tool limit
  errors. A wait ending in `timeout`, `closed`, or `cursor_lost` is a successful result, not an
  error.

### gentle_get_events

Reads this session's retained events in sequence order, optionally after a cursor.

- **Inputs:** `sessionId`, `afterSequence` (optional int ≥0), `limit` (optional int 1–200, default
  stream read limit 100).
- **Result:** `SessionEventPage` (`sessionId`, `events`, `cursor`, `firstSeq`, `lastSeq`,
  `truncated`, `lost`, `lostComplete`, `status`) with a summary naming event count and cursor.
  Reading never changes task state.
- **Behavior:** Pending-dialog reconciliation runs before the page is built. Loss ranges inside the
  requested window and forgotten loss metadata are reported explicitly.
- **Tool-specific errors:** `session_not_found`; events plane errors (`invalid_bound`,
  `invalid_query`, `stream_closed`, `waiter_limit`) map with `code`/`message` if raised; tool limit
  errors.

### gentle_get_pending_dialogs

Lists the dialogs this session is waiting on, in arrival order.

- **Inputs:** `sessionId`.
- **Result:** `{ sessionId, pendingCount, capacityExceeded, dialogs: DialogView[] }`, with a
  summary stating the pending count. Each dialog includes options, context, metadata, incarnation,
  deadline, and lifecycle state (`pending` only in the list).
- **Behavior:** The list is the session's pending table; expired entries are swept and not
  returned. `capacityExceeded` is the cumulative count of requests refused because the pending table
  was full. An empty list is not proof the child is unblocked: a refused question (unsupported
  method or full table) is reported only on the dialog event queue, which no tool exposes. The
  server is a passive transport adapter and never answers, classifies, or auto-approves a dialog.
- **Tool-specific errors:** `session_not_found`; tool limit errors.

### gentle_get_dialog

Reads one dialog by id, whether pending or already settled.

- **Inputs:** `sessionId`, `dialogId`.
- **Result:** `{ dialog: DialogView }` (see §4.4).
- **Behavior:** Options are the exact labels the child advertised. The server preserves
  provenance and never decides the answer. An id not held by this session is refused.
- **Tool-specific errors:** `session_not_found`; `dialog_not_found` (unknown id or an id owned by
  another session); tool limit errors.

### gentle_answer_dialog

Delivers one answer to a pending dialog.

- **Inputs:** `sessionId`, `dialogId`, `incarnation` (required int ≥0), `answer` (required
  `dialogAnswer` discriminated union: `value`, `confirm`, or `cancel`).
- **Result:** answer payload `{ sessionId, dialogId, state, outcome, answeredAt, frame, dialog }`
  (see §4.4), with summary `Dialog <id> answered.`.
- **Behavior:** The external controller decides the answer. Answer kinds must match the dialog
  method: `value` for `select`/`input`/`editor`, `confirm` with boolean `confirmed` for `confirm`,
  `cancel` to dismiss. For `select`, `value` must equal one advertised exact label; no opaque
  provider token is minted or guessed, and kinds/values are never reinterpreted. The `incarnation`
  read with the dialog is redeemed once; a stale/missing incarnation is refused. Exactly one answer
  is accepted per dialog. On success the dialog state is `answered` (or `cancelled`) and top-level
  `outcome` is `sent`. On failure `outcome` is `not-sent` or `unknown` per the error.
- **Tool-specific errors:** `session_not_found`; `dialog_not_found`, `dialog_expired`,
  `dialog_already_answered`, `dialog_incarnation_mismatch`, `dialog_session_closed`,
  `invalid_dialog_answer` (all pre-write, no `outcome`), `dialog_write_failed` (`outcome:
not-sent`, dialog restored to pending or reported `closed`/superseded if the table changed while
  in flight), `dialog_write_unknown` (`outcome: unknown`, dialog stays consumed—never replay
  blindly); tool limit errors.

### gentle_cancel_dialog

Dismisses one pending dialog without choosing an option.

- **Inputs:** `sessionId`, `dialogId`, `incarnation` (required int ≥0).
- **Result:** the same answer payload as a `cancel` answer, with state `cancelled`, outcome
  `sent`, and summary `Dialog <id> cancelled.`.
- **Behavior:** Equivalent to answering with `kind: "cancel"`; reports the same dialog state and
  delivery outcome. Cancellation is not approval and must not be used to fake a negative consent
  answer; leave human-only dialogs pending and escalate through the controller's own channel.
- **Tool-specific errors:** same as the answer tool: `session_not_found`, `dialog_not_found`,
  `dialog_expired`, `dialog_already_answered`, `dialog_incarnation_mismatch`,
  `dialog_session_closed`, `dialog_write_failed` (`not-sent`), `dialog_write_unknown` (`unknown`);
  tool limit errors.

### gentle_list_agents

Lists the subagents this session spawned.

- **Inputs:** `sessionId`.
- **Result:** forwarding envelope with Desktop RPC method `list_subagents`; the child's own `data`
  is returned unchanged under `data`. Subagents belong to the child; only this session's subagents
  are returned.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (`capabilities_unavailable`,
  `unsupported_method`, `capability_probe_failed`, `request_timeout`, `internal_error`,
  `remote_error` with `remoteCode` such as `agents_unavailable`, etc.) with method and capability
  snapshot; tool limit errors.

### gentle_get_agent_thread

Reads the bounded activity thread of one subagent.

- **Inputs:** `sessionId`, `agentId`, `sinceVersion` (optional int ≥0).
- **Result:** forwarding envelope with method `get_subagent_thread` and params `{ id: agentId }`
  plus `sinceVersion` only when supplied; child `data` is unchanged. Passing the previous read's
  `version` as `sinceVersion` yields an empty `items` list when nothing changed.
- **Behavior:** Thread text, notes, and tool calls/arguments/output are the subagent's own data:
  bounded by the shared output envelope but **not redacted**. Treat it as sensitive.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (including `unsupported_method`,
  `not_found` as `remote_error` with `remoteCode: "not_found"` and `outcome: "not-sent"`,
  `agents_unavailable`, etc.); tool limit errors.

### gentle_cancel_agent

Asks the child to cancel one of its subagents.

- **Inputs:** `sessionId`, `agentId`.
- **Result:** forwarding envelope with method `cancel_subagent` and params `{ id: agentId }`;
  child's re-read subagent state under `data`. A queued subagent reports a terminal state at once;
  a running one may keep reporting that it is still running until its own exit settles it.
- **Behavior:** Never reports a cancellation the child did not confirm.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (including `unsupported_method`,
  `agents_unavailable`, `not_found`, timeouts); tool limit errors.

### gentle_list_jobs

Lists the background jobs this session owns.

- **Inputs:** `sessionId`.
- **Result:** forwarding envelope with method `list_jobs`; the child's bounded projection (label,
  status, start/end times, exit code) is returned under `data` unchanged. No empty list is invented
  when the child has no jobs owner.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (including `unsupported_method`;
  an absent jobs owner arrives as `remote_error` with `remoteCode: "jobs_unavailable"`; `not_found`
  and `sessions_unavailable` are `not-sent`); tool limit errors.

### gentle_get_job_output

Reads the bounded output tail of one background job plus its state and truncation facts.

- **Inputs:** `sessionId`, `jobId`.
- **Result:** forwarding envelope with method `get_job_output` and params `{ id: jobId }`. `data`
  preserves the child payload with normalized `output` and boolean `truncated`. If the tail was
  cut, the newest UTF-8 tail is kept within 40 KiB with a leading `…`, and the envelope adds
  `truncation` metadata (`limitBytes: 40960`; when cut, `continuation` says poll for newer output
  only because already-dropped earlier output is gone, otherwise `not supported`).
- **Behavior:** Terminal control sequences are stripped by the child. Output is the job's own
  data, bounded but not redacted; treat it like terminal output and do not forward it as redacted.
  The child's answer controls whether output was already truncated.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (`unsupported_method`,
  `jobs_unavailable`, `not_found`, timeouts, etc.); tool limit errors.

### gentle_cancel_job

Asks the child to cancel one of its background jobs.

- **Inputs:** `sessionId`, `jobId`.
- **Result:** forwarding envelope with method `cancel_job` and params `{ id: jobId }`; the job
  state the child returned after the attempt under `data`.
- **Behavior:** Reports the child's post-action state, never a cancellation this server assumes.
  Read the job again for its settled state.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (`unsupported_method`,
  `jobs_unavailable`, `session_switching`, timeouts, etc.); tool limit errors.

### gentle_list_child_sessions

Lists the saved Gentle Shell sessions inside the managed child (not the managed MCP sessions this
server owns).

- **Inputs:** `sessionId`, `scope` (optional `project`|`all`), `limit` (optional int 1–50),
  `cursor` (optional string 1–512).
- **Result:** forwarding envelope with method `list_sessions`; only supplied `scope`, `limit`, and
  `cursor` are included in `params`. The child's bounded answer is under `data`, forwarding
  `nextCursor` unchanged so it can be passed back as `cursor`. The shared generic output bound
  keeps `nextCursor` and reports a `continuation` hint when present.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (including `unsupported_method`,
  `sessions_unavailable` as `remote_error` with outcome `not-sent`, `not_found`, timeouts); tool
  limit errors.

### gentle_switch_child_session

Switches the underlying Gentle Shell session inside the same managed child and workspace.

- **Inputs:** `sessionId`, `targetSessionId` (required saved child session id), `scope` (optional
  `project`|`all`).
- **Result:** forwarding envelope with method `switch_session` and params `{ id: targetSessionId }`
  plus `scope` only when supplied, plus extra `child`:
  `{ targetSessionId, currentSessionId: string|null, changed: boolean|null, cancelled:
boolean|null }`, extracted from the raw child answer before truncation. Summary varies: switched
  when `changed: true`, cancelled when `cancelled: true`, did not change when `changed: false`,
  otherwise asks the caller to inspect `child.currentSessionId`.
- **Behavior:** The managed MCP `sessionId` is the stable handle and never changes; the session
  manager mapping is not altered. Only which saved Gentle Shell session the child is showing
  changes. A no-op or cancelled answer is reported as such; a missing switch fact is ambiguous and
  not fabricated. Desktop events publish `session_switch_attempt` (`pending` at dispatch, `closed`
  when the attempt ends without a boundary) and `session_switched` (`confirmed` only when the
  child explicitly reported `changed: true`, else `unknown` with `currentSessionId: null`). A
  confirmed switch resets the Desktop event-sequence baseline and capability state (state becomes
  `unknown`, contract null, emitting `capabilities_changed`), so refresh observations with status
  and `sections` because the replacement session may advertise a different contract.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (`unsupported_method`,
  `session_switching`, `not_found`/`sessions_unavailable` as `not-sent`, timeouts as `unknown`,
  etc.); tool limit errors.

### gentle_get_config

Reads one named configuration store from the child.

- **Inputs:** `sessionId`, `store` (required, one of the 12 `configStore` values).
- **Result:** forwarding envelope with method `get_config` and params `{ store }`; child's bounded
  answer under `data`.
- **Behavior:** Read-only stores only. The child projects safe fields (for example `mcp` omits env,
  headers, URLs, and auth values), but configuration text is still the user's own data—treat it as
  sensitive and do not forward it blindly. An unknown store fails schema validation before
  anything is sent. Configuration/permission/review/profile/credential/usage mutations are not
  exposed.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (`unsupported_method`,
  `capability_probe_failed`, timeouts, etc.); tool limit errors.

### gentle_get_permission_mode

Reads the child session's current permission mode without changing it.

- **Inputs:** `sessionId`.
- **Result:** forwarding envelope with method `get_permission_mode` and params `{}`; child answer
  under `data`.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors; tool limit errors.

### gentle_get_review_mode

Reads the child session's current review mode without changing it.

- **Inputs:** `sessionId`.
- **Result:** forwarding envelope with method `get_review_mode` and params `{}`; child answer under
  `data`.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors; tool limit errors.

### gentle_get_usage_stats

Reads usage statistics from the child, optionally narrowed by range and scope.

- **Inputs:** `sessionId`, `range` (optional `7d`|`30d`|`all`), `scope` (optional
  `project`|`all`).
- **Result:** forwarding envelope with method `get_usage_stats`; omitted selectors are left out of
  `params` so the child applies its own defaults; child answer under `data`.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors; tool limit errors.

### gentle_get_subscription_usage

Reads subscription usage from the child, optionally for one provider id.

- **Inputs:** `sessionId`, `provider` (optional string 1–128; omit to read every provider).
- **Result:** forwarding envelope with method `get_subscription_usage` and params `{}` when
  omitted or `{ provider }`; child answer under `data`.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors; tool limit errors.

### gentle_get_profile_binding

Reads the child session's current profile binding without changing or clearing it.

- **Inputs:** `sessionId`.
- **Result:** forwarding envelope with method `get_profile_binding` and params `{}`; child answer
  under `data`.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors; tool limit errors.

### gentle_get_changes

Lists the files changed in this session's Git roots with status and line counts, plus opaque root
ids.

- **Inputs:** `sessionId`.
- **Result:** forwarding envelope with method `get_changes`; the child's bounded projection under
  `data`, including `truncated` when cut and opaque `root` ids for diff lookups. Oversized JSON is
  handled by the generic output bound.
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors; tool limit errors.

### gentle_get_diff

Reads the diff of one changed file.

- **Inputs:** `sessionId`, `root` (required `changeRoot` opaque root id), `path` (required
  `changePath` relative path).
- **Result:** forwarding envelope with method `get_change_diff` and params `{ root, path }`. `data`
  is normalized with `root`, `path`, `diff`, boolean `truncated`, and UTF-8 `bytes`; oversized
  diffs are cut on a valid character boundary to a 256 KiB prefix and the envelope carries
  `truncation` metadata (`continuation: "not supported"`).
- **Behavior:** An absolute or escaping path, a backslash, drive letter, control character, or
  empty/`.`/`..` segment is refused by schema validation before anything is forwarded. A path-shaped
  root is refused by the root schema. An unknown root or a path outside the change set is refused
  by the child with `not_found` (surfaced as `remote_error`, `remoteCode: "not_found"`, outcome
  `not-sent`).
- **Tool-specific errors:** `session_not_found`; Desktop RPC errors (`unsupported_method`,
  `not_found`, timeouts, etc.); tool limit errors.
