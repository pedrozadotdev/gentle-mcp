# gentle-mcp security

> **Status: Wave 5 — autonomous dialog contract (#10) and security hardening (issue #11)
> shipped.** Every enforcement control in this document is implemented and wired into the stdio
> binary: the managed child-process transport and its bounds (issue #2), workspace allow-list and
> race revalidation plus session limits (issue #3), dialog table and event stream bounds (issues #6
> and #7), MCP tool validation and size/rate/concurrency caps (issues #8 and #11), structured JSON
> redacted diagnostics (`src/diagnostics.ts`), child environment allow/deny policy and configuration
> limits (`src/config.ts`), explicit `shell: false`, platform-safe process-tree termination
> (`src/transport/process-tree.ts`), the autonomous controller contract
> ([`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md)), and the documented threat
> model and deployment warnings below.
>
> Status labels used in this document:
>
> - `shipped (Wave 0)` — present in this repository since the issue #1 skeleton.
> - `shipped (Wave 1, #2)` — enforced inside `src/transport/`.
> - `shipped (Wave 3, #6)` — enforced inside `src/events/`: pending-dialog table, one-time answer
>   validation, and dialog bounds.
> - `shipped (Wave 5, #10)` — the passive-adapter responsibility split, autonomous controller
>   policy, and consent boundaries in [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md)
>   and the MCP dialog tool descriptions/tests.
> - `shipped (Wave 5, #11)` — security hardening shipped with issue #11 (limits wiring, environment
>   allow/deny, redaction, process-tree safety, MCP throttling, and race revalidation).
> - `shipped (Wave 6, #13)` — package distribution, strict config-file support, operator docs, and release workflow.
> - `planned (#N)` — not implemented; the named roadmap issue delivers it.
>
> Related documents: [`./architecture.md`](./architecture.md) owns components, process ownership,
> and lifecycle. [`./protocols.md`](./protocols.md) owns frames and correlation channels.
> [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md) owns the controller-side
> decision/escalation contract. This document owns assets, trust boundaries, consent, secrets, and
> resource limits.

## 1. Assets and trust boundaries

```mermaid
flowchart LR
  subgraph ext["External, untrusted by default"]
    bot["MCP client<br/>autonomous bot"]
  end
  subgraph host["Local machine, same OS user"]
    srv["gentle-mcp process"]
    child["gentle-shell --mode rpc child"]
    ws[("Workspace files<br/>and git state")]
    creds["Human credentials<br/>provider accounts<br/>agent home"]
  end
  logs["Log sink<br/>server stderr / captured child stderr"]

  bot -- "B1: MCP stdio" --> srv
  srv -- "B2: child stdin/stdout JSONL" --> child
  child -- "B3: read/write" --> ws
  child -. "B4: provider auth by inheritance" .-> creds
  srv -. "B5: diagnostics" .-> logs
```

| Asset                                                 | Where it lives                                    | Primary owner / consumer          |
| ----------------------------------------------------- | ------------------------------------------------- | --------------------------------- |
| Workspace code, git history, uncommitted changes      | Workspace filesystem                              | The human and Gentle Shell        |
| Human credentials, provider accounts, agent home      | OS user home and Gentle Shell's own configuration | The human; inherited by the child |
| Human decisions and consent (approvals, preferences)  | The human, reached through the bot's own channel  | The human                         |
| Session integrity (event order, dialog request state) | `gentle-mcp` memory                               | `gentle-mcp`                      |
| Process integrity (child lifecycle, no orphans)       | OS process table                                  | `gentle-mcp` and the operator     |
| Diagnostics containing prompt/workspace content       | Server stderr, captured child stderr buffers      | The operator                      |

Trust boundaries and the decisions that cross them:

| Boundary | Crossing between                    | What crosses                                                                    | Trust decision it carries                                                                                   |
| -------- | ----------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| B1       | MCP client ↔ `gentle-mcp`           | Tool calls, prompts, dialog answers, event reads                                | The operator trusts the connected client as the controller. There is no authentication on this boundary.    |
| B2       | `gentle-mcp` ↔ child `gentle-shell` | Commands in, frames out, diagnostics on stderr                                  | The child is operator-chosen code at a pinned version. Its frames are authoritative for state, not consent. |
| B3       | Child ↔ workspace filesystem        | Reads and writes, command execution in the workspace                            | Workspace content is untrusted input to the agent; the workspace is allowed by explicit configuration.      |
| B4       | Child ↔ human credentials           | Provider auth and agent configuration inherited from the operator's environment | The operator decides which credentials the child may use by deciding what the server environment contains.  |
| B5       | Server/child → logs                 | Lifecycle, errors, truncated diagnostics                                        | The operator trusts the log sink and treats logs as potentially sensitive.                                  |

### 1.1 Threat model actors and untrusted inputs

The threat model treats these actors and inputs explicitly; none of them is trusted beyond the
boundary below:

- **MCP caller and external controller.** The connected autonomous bot is the controller by design
  and is trusted to choose actions, but there is no authentication on the stdio boundary. Anyone
  who can speak to the MCP stdio/transport has the same local access as the OS user running the
  server and can operate every managed session. Remote exposure is unsupported; it requires an
  authenticated, authorized transport/proxy outside this server. The controller's prompts,
  steering text, and dialog answers are operation requests, not authorization evidence.
- **Gentle Shell child.** The child is operator-chosen code at a supported version gated by the
  compat probe. Its frames are authoritative observations for state, never consent or
  authorization; it runs as the same OS user with no sandbox claim, and a compromised child or
  workspace-loaded extension is contained only by session isolation, bounded outputs, and
  operator-level OS facilities.
- **Workspace files.** Repository content, git state, configuration files, and child-generated
  files are untrusted input to the agent. They are reachable only inside the configured canonical
  workspace roots, revalidated after the async probe before spawn; the server never auto-approves
  dialogs or destructive actions based on workspace content.
- **Environment variables.** The server's host environment is operator-controlled, not
  client-controlled. A managed child receives only the allow-listed shell/locale/temp/provider-auth
  variables from `src/config.ts`; arbitrary host secrets, `NODE_OPTIONS`, loader/shell-injection
  variables, and `GENTLE_MCP_*` settings are dropped, and `GENTLE_SHELL_INTERACTIVE_HOST` is forced
  only for managed RPC children. Sensitive host environment values are masked in diagnostics and
  errors.
- **Arbitrary task content and arbitrary child records.** Prompts, dialog questions and answers,
  event payloads, and malformed stdout/stderr lines are data. They are bounded by record, buffer,
  input, response, rate, concurrency, and wait limits, redacted before logs/errors, and never
  interpreted as shell syntax or consent. Prompt and dialog content is never logged by default.

Deployment warnings follow from that model: run the server only as the trusted local OS user; give
it a minimal workspace allow-list; decide explicitly which provider credentials exist in its
environment; keep stderr logs short-lived and restricted; and never expose the stdio transport
over a network without an external authenticated, authorized proxy. The interactive-host flag is a
capability flag, never authentication or authorization (§3). Filesystem and Git mutations are
specified as delegated Gentle Shell capabilities in §5.6.

## 2. Initial transport is local stdio only

The initial release speaks MCP over stdio only. The server connects the SDK's
`StdioServerTransport` and registers the issue #8 tool surface `shipped (Wave 4, #8)`; every
tool call is bound to one already-validated session id, and no tool accepts a path, a command,
or an environment value from the client. The wider inspection tools `shipped (Wave 4, #9)`,
the autonomous dialog contract `shipped (Wave 5, #10)`, and the operational limits and hardening
`shipped (Wave 5, #11)` are wired in.

Binding rules:

- The server MUST NOT open a network listener, Unix socket, named pipe, or any other remotely
  reachable endpoint.
- The server MUST NOT add a remote or HTTP transport in the initial release, and MUST NOT expose a
  flag that turns a remote endpoint on.
- Exposing this control surface over a network without authentication and authorization is unsafe
  by design and is out of scope. **No unauthenticated remote control endpoint, ever.**
- The security boundary of the initial release is the operating system user boundary: the server is
  launched by, and runs as, the user who owns the workspaces. Multi-tenant use is not supported.
- A future remote transport is a separate design with authentication, authorization, and per-client
  identity. It is not a configuration toggle on this server and MUST NOT reuse the stdio entry
  point as an unauthenticated passthrough.

## 3. `GENTLE_SHELL_INTERACTIVE_HOST=1` is a capability flag, not authentication

Gentle Shell honours the variable only for an RPC process, and only when its value is exactly
`"1"`. Evidence in `gentle-pi` 5.3.0:

- `lib/rpc-host.ts:8` defines `INTERACTIVE_HOST_ENV = "GENTLE_SHELL_INTERACTIVE_HOST"`.
- `lib/rpc-host.ts:15-17` implements `isInteractiveRpcHost(mode, env)`, which returns true only for
  `mode === "rpc"` with `env.GENTLE_SHELL_INTERACTIVE_HOST === "1"`.
- `lib/rpc-host.ts:32-35` implements `withoutInteractiveHost`, which removes the variable when a
  subagent child environment is assembled.

What the flag does: it makes Gentle Shell's RPC UI dialogs answerable and causes live subagent
state to be published. That is all.

What the flag is **not**, and MUST NOT be treated as:

- Not identity. It does not say who is connected or on whose behalf.
- Not authorization. It grants no permission to any workspace, file, or provider account.
- Not consent. It is not evidence that a human saw a question, approved an action, or authorized
  anything.
- Not approval. It does not make a destructive action safe to perform.

Rules for `gentle-mcp`:

1. It sets the variable to exactly `"1"` for the managed RPC children it spawns, because answerable
   dialogs are the purpose of a managed session (S6). It never sets any other value.
2. It MUST NOT re-inject the variable into nested children, notably subagent or helper processes
   spawned by Gentle Shell, because Gentle Shell deliberately strips it there.
3. It MUST NOT accept a client-supplied value for this variable. The child environment is assembled
   by `src/config.ts` from an allow-list `shipped (Wave 5, #11)`.
4. It MUST NOT use the presence of the variable in any child as evidence of trust, identity, or
   human involvement.

## 4. Consent and the human-decision boundary

The server transports pending questions and the answers it is given. It never decides.

- Pending questions arrive through the RPC dialog channel and are exposed to the MCP tool layer
  as pending requests `shipped (Wave 3, #6)`, and `gentle_get_pending_dialogs`,
  `gentle_get_dialog`, `gentle_answer_dialog`, and `gentle_cancel_dialog` transport them
  `shipped (Wave 4, #8)`. `src/events/` keeps
  one pending-dialog table per session, so a dialog id minted by one child is never found by
  another session's table, and an answer is refused **before any write** when the dialog is
  unknown, owned by another session, expired, already consumed, whose `incarnation` does not match
  the current dialog (including an id the child reused), or belongs to a closed session. A frame
  already written when the child reuses an id cannot be recalled by the server; that wire-level
  race is a child protocol violation (see `./protocols.md` §3.4).
- Expiry is state, not an answer `shipped (Wave 3, #6)`. A dialog past its deadline is settled
  `expired` and reported; no frame is written for it, no default is chosen, and the child's own
  auto-resolution is never inferred. A late answer is refused with `dialog_expired` instead of
  being forwarded to whatever dialog is current, so silence is never converted into consent.
- A closed session's pending dialogs are settled `closed` and reported, and answering one fails
  with `dialog_session_closed` `shipped (Wave 3, #6)`. A full pending table refuses the incoming
  request, counts the refusal, and reports it as `capacity_exceeded`; it never discards a pending
  dialog to make room and never answers the refused one.
- An answer supplied by the controller is forwarded as the corresponding response frame. The server
  does not alter, select, default, or synthesize it.
- The full autonomous dialog contract — which questions a bot may answer on its own, how it records
  and escalates them — is [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md)
  `shipped (Wave 5, #10)`. This document fixes the boundary.

The external bot MUST escalate to its human channel when a question requires:

- a user preference or an opinion about intent,
- a secret or credential,
- provider consent or account authorization,
- maintenance authorization,
- production deployment approval,
- a destructive or irreversible action.

Forbidden behaviours, without exception:

- **MUST NOT fabricate an `extension_ui_response` frame the controller did not supply.** This
  includes fabricated success, fabricated refusal, and "equivalent" answers derived from context.
- **MUST NOT auto-approve a destructive or irreversible action**, no matter how routine it looks or
  how many similar actions were approved earlier.
- **MUST NOT present the capability flag as approval**, or cite dialog answerability as evidence
  that anything was authorized.
- **MUST NOT answer an expired dialog**, treat silence as consent, or retry a dialog with a guessed
  choice.
- **MUST NOT let a tool synthesize consent from a prompt**, a status snapshot, or a prior session's
  history.

When in doubt the server reports the dialog as pending or unknown and stops. It never makes a
decision on the human's behalf.

## 5. Workspace and process boundaries

### 5.1 Workspace allow-list and canonicalization

`GENTLE_MCP_WORKSPACE_ROOTS` is a platform-path-delimiter-separated list of absolute paths.
Parsing, trimming, duplicate removal, and rejection of relative entries ship in `src/config.ts`
`shipped (Wave 0)`; canonicalization and enforcement at session creation ship in
`src/sessions/workspace.ts` `shipped (Wave 1, #3)`.
Validation rules:

1. The roots are read and validated at startup. Each MUST be an absolute path and MUST resolve via
   `realpath`. A root that does not resolve is a startup configuration failure, not a warning.
2. An empty or unset allow-list means **no** workspace may be opened. The server fails closed and
   reports a configuration error; it does not default to the current directory, the home directory,
   or "any path".
3. A requested workspace MUST be absolute. Relative paths, empty strings, and paths containing NUL
   bytes are rejected before resolution.
4. The requested path MUST resolve via `realpath`, and the resolved path MUST equal an allowed root
   or be its descendant, compared on path-segment boundaries rather than by string prefix.
   Symlinks are therefore resolved before the containment check, which prevents a symlink escape.
5. The checks are repeated for every path-bearing parameter and at every session creation. A
   resolved-path verdict is not cached across filesystem changes.
6. In the initial release a workspace directory MUST already exist. The server does not create it,
   clone it, or repair it.

Session creation resolves the workspace once before the asynchronous compatibility probe and again
immediately before spawn `shipped (Wave 5, #11)`. If the requested path now resolves to a different
canonical directory, creation fails closed with `workspace_changed`; if the symlink or path now
escapes the allow-list, it fails with `workspace_not_allowed`, and nothing is spawned. Shutdown is
rechecked after the final revalidation await, so a manager shutdown that wins during the probe
never spawns a late child.

**Residual TOCTOU limitation.** Validation uses `realpath`/`stat` and `spawn` is a separate
filesystem/process operation. Node's cross-platform `child_process.spawn` accepts a path string for
`cwd` and exposes no portable directory-descriptor (`openat`/`fchdir`) spawning API, so a concurrent
filesystem actor that replaces a path after the final check and before `spawn` can still redirect
the child's working directory. Revalidation immediately before the synchronous spawn call narrows
the window; it does not make validation and spawning atomic, and this server makes no such claim.
Stronger isolation requires OS-level facilities outside this code: run the child under a dedicated
low-privilege OS user or AppContainer/Job object; keep workspace roots and their ancestors owned by a
trusted operator and not writable by untrusted actors; or place each workspace in a sandbox with a
fixed filesystem view/cwd (Linux Landlock, `openat2`, mount namespace/bubblewrap/container; macOS
Seatbelt-style sandbox; Windows AppContainer/job object). Such a platform-specific helper would
have to resolve/open the directory with descriptor-relative APIs and bind the opened inode to the
child; this portable Node server deliberately does not pretend path checks provide that guarantee.

### 5.2 Per-session process isolation

- One child per managed session: the child process and its transport ship in `src/transport/`
  `shipped (Wave 1, #2)`, and the per-session registry that binds a child to a workspace ships in
  `src/sessions/` `shipped (Wave 1, #3)`. A child is never shared between sessions — the default
  policy refuses a second session on one workspace, and sharing is an explicit opt-in — and events,
  dialogs, and responses are routed only to the session that owns the child.
- Each session has its own id, workspace binding, and lifecycle token; see
  [`./architecture.md`](./architecture.md) §4.3.
- A session's failure does not silently promote another session's child into its place.
- Termination targets the whole tree safely per platform `shipped (Wave 5, #11)`: on POSIX a
  detached child is signalled by process group (`-pid`) with a direct-handle fallback, and on Windows
  the tree is ended with an absolute `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F`
  (`shell: false`, argument vector), falling back to the direct child on a spawn/non-zero-exit failure;
  an injected spawn seam is never allowed to target a process tree. The version probe spawns in its
  own POSIX group or is tree-killed on Windows, so a timed-out or oversized probe cannot leave
  descendants behind.

### 5.3 No shell interpolation

- Children are spawned with an argument vector and explicit `shell: false`, through the handle
  owned by `src/transport/` `shipped (Wave 1, #2; explicit flag Wave 5, #11)`. The server MUST NOT use `exec`, `execSync`, `spawn` with `shell: true`, or any
  command string assembled from MCP input, prompts, workspace paths, or dialog text.
- Prompts, steering text, and dialog answers travel as JSON frames on the child's stdin, where they
  are data, not syntax.
- The child's argv is fixed by the server: a `--mode rpc` invocation and the resolved binary path.
  Client input never contributes an argument.

### 5.4 Environment allow-list

The child environment is assembled from an **explicit variable allow-list** `shipped (Wave 5, #11)` in `src/config.ts`; the version probe receives the same sanitized environment without the capability flag. There is no broad provider-prefix matching:

| Included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Why                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Shell and platform basics: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`/`TMP`/`TEMP`, `TZ`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, standard `LC_*`/`LANG`/`LANGUAGE`, `XDG_*`, and Windows essentials (`SYSTEMROOT`, `SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `PROGRAMDATA`, `PROGRAMFILES`, `PROGRAMFILES(X86)`)                                                                                                                                                                                                                                                                                                                                                                                                       | The child needs a working shell and platform environment to do its job.                                         |
| GitHub/Copilot credentials: `GITHUB_TOKEN`, `GH_TOKEN`, `COPILOT_GITHUB_TOKEN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Delegated git work and GitHub Copilot authentication.                                                           |
| Anthropic: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_WORKSPACE_ID`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | API key, bearer, OAuth, and workload identity federation.                                                       |
| OpenAI / Azure OpenAI: `OPENAI_API_KEY`; `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_BASE_URL`, `AZURE_OPENAI_RESOURCE_NAME`, `AZURE_OPENAI_API_VERSION`, `AZURE_OPENAI_DEPLOYMENT_NAME_MAP`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Provider authentication and required endpoint/deployment configuration.                                         |
| Google Gemini / Vertex AI: `GEMINI_API_KEY`, `GOOGLE_CLOUD_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Gemini API key and Vertex API-key/ADC configuration.                                                            |
| Amazon Bedrock / AWS credential chain: `AWS_PROFILE`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ROLE_ARN`, `AWS_ROLE_SESSION_NAME`, `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`                                                                                                                                                                                                                                                                                                                                                                                                                 | Named profile, IAM keys, bearer token, ECS/IRSA credentials, and region/config file selection.                  |
| Cloudflare Workers AI / AI Gateway: `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Cloudflare authentication and gateway routing.                                                                  |
| Other Pi/Gentle Shell providers: `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `CEREBRAS_API_KEY`, `TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `HF_TOKEN`, `ANT_LING_API_KEY`, `NVIDIA_API_KEY`, `AI_GATEWAY_API_KEY`, `ZAI_API_KEY`, `ZAI_CODING_CN_API_KEY`, `OPENCODE_API_KEY`, `RADIUS_API_KEY`, `TYPESAFE_API_KEY`, `BASETEN_API_KEY`, `KIMI_API_KEY`, `META_API_KEY`, `MINIMAX_API_KEY`, `MINIMAX_CN_API_KEY`, `MOONSHOT_API_KEY`, `QWEN_TOKEN_PLAN_API_KEY`, `QWEN_TOKEN_PLAN_CN_API_KEY`, `QWEN_TOKEN_PLAN_TEAM_API_KEY`, `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY`, `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY`, `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY`, `XIAOMI_API_KEY`, `XIAOMI_TOKEN_PLAN_CN_API_KEY`, `XIAOMI_TOKEN_PLAN_AMS_API_KEY`, `XIAOMI_TOKEN_PLAN_SGP_API_KEY` | One explicit credential variable per supported provider; no provider prefix grants arbitrary sibling variables. |
| `GENTLE_SHELL_INTERACTIVE_HOST=1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Managed RPC-session dialog capability, forced to exactly `"1"` only by the RPC transport (§3); never inherited. |

Excluded: anything supplied by the MCP client, and anything not on the explicit allow-list. Unexpected variables that merely share a provider prefix
(`OPENAI_UNEXPECTED_SECRET`, `ANTHROPIC_EXTRA_TOKEN`, `GOOGLE_UNEXPECTED_SECRET`, `AWS_UNEXPECTED_SECRET`,
`AZURE_OPENAI_EXTRA`, `CLAUDE_AGENT_SDK`, `COHERE_API_KEY`, `HUGGINGFACE_API_KEY`, `VERTEX_*`) are dropped,
as are legacy broad-prefix provider families that Gentle Shell does not read. The server MUST NOT
forward a client-provided environment, MUST NOT set `NODE_OPTIONS` from client input, and MUST NOT add
shell flags. `GENTLE_SHELL_INTERACTIVE_HOST` is never propagated to nested children.

The deny list always wins over the allow list and removes runtime/shell injection vectors
(`NODE_*` including `NODE_OPTIONS`/`NODE_PATH`, `LD_*` including `LD_PRELOAD`/`LD_LIBRARY_PATH`/`LD_AUDIT`,
`DYLD_*` including `DYLD_INSERT_LIBRARIES`/`DYLD_LIBRARY_PATH`/fallback paths, `BASH_ENV`, `ENV`,
`BASH_FUNC_*`, `SHELLOPTS`, `BASHOPTS`, `IFS`, `CDPATH`, `GLOBIGNORE`, `PS4`, `PROMPT_COMMAND`), server
settings (`GENTLE_MCP_*`, `GENTLE_SHELL_*`, `npm_config_*`), provider-prefixed unsafe switches
(`AWS_BEDROCK_SKIP_AUTH`), and the capability flag from host inheritance. Matching is
case-insensitive for both allow and deny checks. Environment snapshots (`ProcessTransport.environment`,
probe env overrides) are filtered through the same policy rather than trusted verbatim; the legacy
arbitrary `TransportOptions.env` override is explicitly rejected, and no MCP caller can supply an
environment value. Arbitrary host variables such as database URLs, unrelated API keys, or SSH agent
sockets are dropped by default because they are not on the allow-list.

### 5.5 Least privilege, honestly scoped

The child runs as the same OS user as the server, with no elevation, no listener, a fixed working
directory, and a minimal environment. That is least privilege relative to the server's own
capabilities, not sandboxing:

- The child can read and write its workspace by design, and Gentle Shell may run commands and use
  provider credentials there.
- `gentle-mcp` does not add OS-level isolation between the child and the rest of the user's
  account. Session isolation is logical, not a security sandbox.
- Operators who need OS-level confinement must apply OS facilities outside this project. Claims of
  sandboxing in this document would be false and are explicitly not made.

### 5.6 Delegated filesystem and Git capabilities

`gentle-mcp` exposes **no MCP-side filesystem or Git primitives**: no read/write/edit/delete file
tool, no directory creation or repair, no shell/exec tool, no clone/init/checkout/commit/push tool.
These capabilities are delegated to Gentle Shell inside the managed child and its workspace, under
Gentle Shell's own policy, permission engine, and confirmation dialogs.

- `gentle_create_session` binds an existing canonical workspace inside the configured roots; the
  server never creates, clones, or repairs it.
- Filesystem modifications and Git workspace operations happen only as Gentle Shell capabilities
  triggered by a prompt/steer or an approved dialog inside the child. The server transports those
  requests and answers; it does not synthesize, execute, or bypass them.
- `gentle_get_changes` and `gentle_get_diff` are read-only observations of what the child reports,
  not MCP-side filesystem reads, and their results are bounded and truncated with explicit
  metadata.
- Any destructive or irreversible filesystem/Git action remains subject to Gentle Shell's own
  approval and the controller's escalation duty (§4); the server never auto-approves it and never
  presents the capability flag as authorization.
- Workspace files are left exactly as the child left them on shutdown: the server performs no
  rollback, cleanup, or transactional guarantee (§8.3).

## 6. Secrets and data exposure

Rules:

- The server MUST NOT copy child stdout or stderr verbatim into MCP-visible tool output. Child
  diagnostics are for the operator, not for the client.
- Tools MUST NOT surface credentials, tokens, API keys, provider auth state, or environment dumps.
  "Auth is configured" is not a tool result; the server does not inspect it.
- Prompt and dialog payloads are transported because that is the product's function. They may
  contain sensitive content, and the server does not persist them beyond the pending-dialog table.
  Handling and retention on the client side are the controller's responsibility.
- A protocol desync logs the offending stdout line truncated and redacted through the shared
  redactor (`src/diagnostics.ts`), which strips credential-shaped JSON members, authorization and
  cookie headers, bearer tokens, URL userinfo, credential `key=value`/`key: value` forms, known
  provider token shapes, and exact values of sensitive host environment variables.
- Raw payload logging is prohibited at `info` and above. Diagnostics are structured JSON lines on
  stderr carrying level, timestamp, redacted message, and optional `component`, `sessionId`, and
  `correlationId` fields; no prompt, dialog answer, or raw environment dump is logged by default.
  Child stderr is redacted before it enters the stderr event, retained tail, or exit snapshot,
  while still bounded and counted. Tool error messages and structured error bodies pass through
  the same redactor before reaching MCP content.

What may appear in logs, by level: the transport's own `debug`/`info`/`warn`/`error` calls ship in
`src/transport/` `shipped (Wave 1, #2)`; structured logging and redaction policy ship in
`src/diagnostics.ts` `shipped (Wave 5, #11)`:

| Level   | Allowed content                                                                                 | Prohibited content                                         |
| ------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `error` | Lifecycle failures, exit codes and signals, command correlation failures, configuration errors. | Prompt text, dialog text, environment values, tokens.      |
| `warn`  | Timeouts, protocol desync, event loss ranges, capability discovery gaps.                        | Frame payloads, workspace file content.                    |
| `info`  | Session state transitions, session ids, capability names, probe verdicts.                       | Prompts, answers, credentials, full paths where avoidable. |
| `debug` | Truncated, redacted frame previews and stderr excerpts, explicitly enabled by the operator.     | Unredacted secrets or full transcript dumps.               |

Retention guidance:

- Captured child stderr is redacted and held in a bounded in-memory ring per session; oldest data
  is dropped and truncation is counted, never silently ignored.
- The server writes no log files by default. If the operator redirects stderr to a file, that file
  is potentially sensitive: keep it short-lived, restrict permissions, rotate it, and never commit
  it.
- Tool output carries typed fields and summaries, not transcripts.

## 7. Resource limits

Every limit fails closed: hitting it either refuses the operation with a typed error or terminates
the affected session with a reported cause. No limit degrades silently.

| Limit                            | Bound                                                                                                                                                                                                                                                                                                                                                                                                           | On breach                                                                                                                                                                                          |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Concurrent sessions              | 8 live sessions by default, configurable via `GENTLE_MCP_MAX_SESSIONS` (1–64) `shipped (Wave 1, #3; wired Wave 5, #11)`                                                                                                                                                                                                                                                                                         | New session creation is refused with a typed error; existing sessions are unaffected.                                                                                                              |
| Per-session event buffer         | 512 retained events via `GENTLE_MCP_EVENT_CAPACITY` (4–8192) `shipped (Wave 5, #11)`; the transport/session handoff queue is 1 024 events via `GENTLE_MCP_MAX_BUFFERED_EVENTS` `shipped (Wave 1, #2; wired Wave 5, #11)`                                                                                                                                                                                        | Drop-oldest with an explicit loss record carrying the dropped sequence range and count; the transport evicts non-critical events first and logs every eviction.                                    |
| Per-session captured stderr      | 8 KiB (8 192 bytes) default via `GENTLE_MCP_STDERR_TAIL_BYTES` (1–1048576) `shipped (Wave 1, #2; wired Wave 5, #11)`                                                                                                                                                                                                                                                                                            | Drop-oldest and increment a truncation counter; truncation is visible in diagnostics.                                                                                                              |
| Desktop RPC request size         | 64 KiB, the documented protocol bound (`lib/desktop-rpc.ts:5`)                                                                                                                                                                                                                                                                                                                                                  | The server refuses to send an oversized request and rejects an oversized inbound reply.                                                                                                            |
| Child stdout line length         | 1 MiB (1 048 576 bytes) default via `GENTLE_MCP_MAX_RECORD_BYTES` (64–16777216) `shipped (Wave 1, #2; wired Wave 5, #11)`                                                                                                                                                                                                                                                                                       | Oversized line is a protocol desync: the session fails closed rather than buffering unbounded.                                                                                                     |
| Dialog answer deadline           | 300 000 ms per session by default via `GENTLE_MCP_DIALOG_TIMEOUT_MS` (1–3600000), shortened by any `timeout` the request advertises `shipped (Wave 3, #6; wired Wave 5, #11)`                                                                                                                                                                                                                                   | The dialog is settled `expired` and reported; no frame is written, and it is never auto-answered or defaulted.                                                                                     |
| Pending dialogs per session      | 16 pending dialogs via `GENTLE_MCP_MAX_PENDING_DIALOGS` (1–256) plus 64 settled via `GENTLE_MCP_MAX_SETTLED_DIALOGS` (1–1024) `shipped (Wave 3, #6; wired Wave 5, #11)`                                                                                                                                                                                                                                         | The incoming request is refused and reported as `capacity_exceeded` with its raw id; no pending dialog is discarded to make room and the refused one is never answered.                            |
| Dialog event queue               | 256 events via `GENTLE_MCP_MAX_DIALOG_EVENTS` (1–4096) per session `shipped (Wave 3, #6; wired Wave 5, #11)`; a refused event keeps its reason and identifiers but not the child's raw record, so a malformed frame cannot pin protocol-sized bytes in the queue; tracked records are bounded by `GENTLE_MCP_MAX_RECORD_BYTES` and tool results by `GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES` `shipped (Wave 5, #11)` | Settled events are evicted first and every eviction is counted and reported with the lost sequence range; the pending table is never reduced to make room.                                         |
| Outstanding commands per session | 64 outstanding commands default via `GENTLE_MCP_MAX_PENDING_REQUESTS` (1–1024) and `GENTLE_MCP_REQUEST_TIMEOUT_MS` (1–3600000) `shipped (Wave 1, #2; wired Wave 5, #11)`                                                                                                                                                                                                                                        | Further commands are refused with a typed error; the queue never grows without bound.                                                                                                              |
| Tool input size                  | `GENTLE_MCP_MAX_TOOL_INPUT_BYTES` default 64 KiB (1024–16777216), measured on raw request arguments before zod schema parsing can strip unknown keys `shipped (Wave 5, #11)`                                                                                                                                                                                                                                    | Oversized input is rejected with `input_too_large` before the handler reaches the child.                                                                                                           |
| Tool response size               | `GENTLE_MCP_MAX_TOOL_RESPONSE_BYTES` default 256 KiB (1024–16777216), measured on the tool payload (`structuredContent`) rather than the duplicated MCP envelope, plus per-result output truncation metadata `shipped (Wave 5, #11)`                                                                                                                                                                            | A result above the cap is replaced with a typed `response_too_large` error with `outcome: "unknown"` because the handler ran; forwarded/job/diff payloads carry `truncated`/`truncation` metadata. |
| Concurrent tool requests         | `GENTLE_MCP_MAX_CONCURRENT_REQUESTS` default 16 (1–256) `shipped (Wave 5, #11)`                                                                                                                                                                                                                                                                                                                                 | Additional calls are refused with `too_many_requests` and `outcome: "not-sent"`.                                                                                                                   |
| Per-tool request rate            | `GENTLE_MCP_MAX_REQUESTS_PER_SECOND` default 120 (1–10000) token bucket per tool `shipped (Wave 5, #11)`; live buckets are bounded to 128 by LRU eviction and never grow with arbitrary request names                                                                                                                                                                                                           | Calls are refused with `rate_limited` and `outcome: "not-sent"`; rejected inputs do not consume a token.                                                                                           |
| Tool wait duration               | 600 000 ms per event wait (`MAX_TOOL_WAIT_MS`) `shipped (Wave 4, #8)`                                                                                                                                                                                                                                                                                                                                           | A larger `timeoutMs` is rejected by schema validation before the handler runs.                                                                                                                     |

The 64 KiB bound is the reference: the server must never rely on the child's validation alone to
protect its own memory, and must never let an oversized reply be parsed as if it were valid.

## 8. Threat table

| Threat                                               | Boundary | Impact                                                                              | Mitigation                                                                                                                                                                                                                                                                                                                                                           | Enforced by                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------- | -------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unauthenticated local attacker reaches the server    | B1       | Control of sessions, workspace writes, dialog spoofing                              | Stdio only, no listener; OS user boundary is the authentication boundary; workspace allow-list and race revalidation; child environment allow/deny; MCP input/response/rate/concurrency limits; no privilege elevation; the operator must not hand the client to untrusted users; remote unauthenticated exposure is unsupported. Multi-user hosts are out of scope. | `shipped (Wave 1, #2)` stdio-only, no elevation; `shipped (Wave 1, #3)` workspace allow-list; `shipped (Wave 5, #11)` env/limits/race hardening and deployment warnings                                                                                                                                                                                            |
| MCP client injects instructions into child prompts   | B1, B2   | Workspace disclosure or destruction through the agent                               | The connected client is trusted as the controller by design; prompts travel as data, never as argv or shell syntax; workspace allow-list bounds reachable roots; the server adds no privileges; filesystem/Git operations stay delegated to Gentle Shell; there is no sandbox claim.                                                                                 | `shipped (Wave 1, #2)` prompts travel as data, never argv; `shipped (Wave 1, #3)` workspace allow-list; `shipped (Wave 4, #8)` bounded tool surface; `shipped (Wave 5, #11)` explicit shell:false and delegated-capability boundary                                                                                                                                |
| Malicious workspace content manipulates the agent    | B3       | Agent performs harmful actions or leaks data while working in the repository        | Workspace must be inside an allowed root; the server never auto-approves dialogs or destructive actions; approval stays with Gentle Shell's own policy and the controller's escalation duty; workspace content is treated as untrusted input and never logged raw.                                                                                                   | `shipped (Wave 1, #3)` workspace allow-list; `shipped (Wave 3, #6)` a dialog is only ever answered with an answer the controller supplied, never defaulted or auto-approved; `shipped (Wave 5, #10)` controller decision/escalation contract in [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md); `shipped (Wave 5, #11)` redaction and limits |
| Child process escape or orphan                       | B2       | Uncontrolled process keeps working or holds workspace state after the server dies   | Shutdown cascade with `SIGTERM`/`SIGKILL`; stdin EOF on parent death; POSIX process-group and Windows absolute-system `taskkill /T /F` tree termination with direct-child fallback and no injected-spawn tree targeting; no pid adoption after restart; ids never reused; operator cleanup documented.                                                               | `shipped (Wave 1, #2)` shutdown cascade; `shipped (Wave 1, #3)` ids never reused, no pid adoption; `shipped (Wave 5, #11)` platform process-tree termination and probe cleanup                                                                                                                                                                                     |
| Log-based secret leakage                             | B5       | Credentials or private code exposed through diagnostics or retained logs            | Bounded capture buffers; structured JSON diagnostics on stderr with session/correlation IDs; redaction of credential patterns and sensitive environment values; no raw payloads at `info` or above; no log files by default; retention guidance.                                                                                                                     | `shipped (Wave 1, #2)` bounded child stderr; `shipped (Wave 5, #11)` structured logging, redaction, and error-body sanitization                                                                                                                                                                                                                                    |
| Dialog spoofing (fabricated `setWidget` reply)       | B2       | Forged domain response changes status/control decisions, or is mistaken for consent | Correlate Desktop RPC replies only on the server-minted inner `requestId`; ignore unknown, duplicate, or expired ids; accept replies only from the owning child's stdout; Desktop RPC replies are never consent, and dialog answers use the Pi RPC response channel only.                                                                                            | `shipped (Wave 2, #5)` inner-id correlation; `shipped (Wave 5, #11)` bounded validation, redaction, and deployment warnings                                                                                                                                                                                                                                        |
| Denial of service via unbounded output               | B2       | Memory exhaustion, lost events, dropped dialogs                                     | Continuous drain; bounded event and stderr rings with explicit loss records; configurable line/buffer/dialog/input/response bounds; per-tool rate and concurrency limits; desync fails the session closed; maximum session count.                                                                                                                                    | `shipped (Wave 1, #2)` per-line cap and stderr ring; `shipped (Wave 3, #7)` bounded event stream; `shipped (Wave 5, #11)` config wiring, response/rate/concurrency caps                                                                                                                                                                                            |
| Path traversal or symlink escape via workspace input | B1, B3   | Access to files outside the intended workspace                                      | Absolute-path requirement, `realpath` canonicalization, segment-boundary containment check, re-validation per use and again after the probe immediately before spawn, fail-closed empty allow-list; non-atomic check/spawn window documented.                                                                                                                        | `shipped (Wave 1, #3)`; `shipped (Wave 5, #11)` race revalidation                                                                                                                                                                                                                                                                                                  |
| Compromised child or workspace-loaded extension      | B2       | Forged frames, false status, wasted work                                            | The child is operator-chosen, version-gated code; replies are correlated by id; no frame grants extra authority or consent; the server does not treat frame content as authorization; bounded records and sanitized errors limit disclosure.                                                                                                                         | `shipped (Wave 1, #2)` outer id correlation; `shipped (Wave 2, #5)` Desktop inner-id correlation; `shipped (Wave 5, #11)` redaction and limits; no sandbox claim                                                                                                                                                                                                   |

The last row is a scope statement, not a solved problem: anything executing inside the child runs
with the child's authority, and this project does not sandbox it.

## 9. Operational guidance

Deployment warnings:

- **Anyone with access to the MCP stdio/transport can operate every managed session.** There is
  no authentication or per-client authorization on this boundary; run the server only as the
  trusted local OS user and never hand the client to untrusted users.
- **Remote exposure is unsupported.** The initial release is stdio only and opens no listener. If
  remote operation is ever required it MUST use an authenticated, authorized transport/proxy
  outside this server; never expose an unauthenticated remote control endpoint or reuse stdio as
  a passthrough.
- **The interactive-host flag is not authentication, authorization, or consent** (§3). It only
  enables Gentle Shell's RPC-host dialog/Desktop surface for managed children.
- **Filesystem modifications and Git operations are delegated Gentle Shell capabilities**, not
  MCP-side filesystem primitives (§5.6). The server never auto-approves destructive actions and
  performs no rollback.
- **Treat logs as sensitive.** Diagnostics are structured stderr JSON; there are no log files by
  default, and any redirected stderr should be short-lived, permission-restricted, and rotated.

Safe default posture:

- stdio only, with no network endpoint;
- a filtered child environment allow-list and forced capability flag for RPC children only;
- bounded MCP input/response sizes, per-tool rate, concurrent requests, sessions, dialogs, events,
  JSONL records, stderr tails, and wait durations;
- an explicit, minimal `GENTLE_MCP_WORKSPACE_ROOTS` allow-list, never the home directory and never
  `/`;
- the interactive-host flag set to exactly `"1"` only on managed RPC children and never propagated
  to nested children;
- headless everywhere else: subagent and helper children run without the flag, and the server
  exposes no client-controlled switch that turns dialog answering on for an arbitrary child;
- no automatic log files, no debug-level payload logging, and short retention for anything the
  operator redirects to disk;
- limits set below the machine's capacity so a pathological child cannot exhaust it.

Before enabling interactive RPC, an operator MUST review:

1. **Who can run the server or the client.** Anyone who can launch a client on this account can
   drive sessions. Keep the client inside the trusted account.
2. **Which workspaces are reachable.** The allow-list should contain only roots the bot is meant to
   modify.
3. **Which credentials the child inherits.** Provider auth present in the server environment is
   usable by every managed child.
4. **Who answers dialogs.** Confirm the controller escalates user preferences, secrets, provider
   consent, maintenance authorization, production deployment approval, and destructive actions to a
   human.
5. **How logs are handled.** Treat stderr captures as sensitive; rotate and restrict them.
6. **Which Gentle Shell version is installed.** Supported versions are gated by
   [`./architecture.md`](./architecture.md) §11; an unsupported version is refused, not guessed at.

Decision rule: **if in doubt, report unknown and stop.** The server reports `unknown` rather than
fabricating a state; the controller escalates rather than guessing; the operator investigates rather
than widening a limit or an allow-list to make a symptom disappear.

Out of scope for this document and this release: remote transport, authentication and per-client
authorization, OS-level sandboxing, credential management, and human chat integration. None of them
is claimed, and none is replaced by the interactive-host flag. **Remote unauthenticated exposure is
explicitly unsupported**: no network listener, HTTP transport, or remote passthrough is part of
this release.
