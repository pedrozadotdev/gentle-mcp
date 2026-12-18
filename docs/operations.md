# Operating gentle-mcp

This guide covers installation, configuration, MCP client connection, the first task, upgrades,
and troubleshooting. For the controller-side dialog policy and the complete autonomous loop see
[`./controller-guide.md`](./controller-guide.md); for every tool's inputs, results, and error codes
see [`./mcp-tools.md`](./mcp-tools.md).

## 1. Requirements and supported versions

- **Node.js >= 22** (CI and releases use Node 22 and 24).
- **pnpm 12** for source builds; the lockfile is frozen with `pnpm install --frozen-lockfile`.
- A supported **Gentle Shell** executable on `PATH` or an absolute path in `gentleShellBin`:

  | Component    | Supported floor | Verified reference | Notes                                                                                           |
  | ------------ | --------------- | ------------------ | ----------------------------------------------------------------------------------------------- |
  | gentle-shell | `>= 5.2.1`      | `5.3.0` / `5.4.0`  | launcher/report schema checked at spawn; live smoke verified version/session lifecycle on 5.4.0 |
  | pi           | `>= 1.2.0`      | `1.10.0`           | missing/older Pi fails the version gate; live smoke verified pi 1.10.0                          |

The version probe runs `gentle-shell --version --json` and accepts only the
`gentle-shell.version/v1` report. A missing, foreign, or unparseable report is reported as
`unknown` or incompatible and never assumed compatible. Both ranges are floors with no upper
ceiling; re-run the server after upgrading Gentle Shell so the compatibility probe runs again.

Gentle Shell uses Pi RPC (`--mode rpc`) over the long-lived child's stdin/stdout for prompts,
steering, aborts, and UI dialog answers, and the Gentle Shell Desktop RPC widget channel for
structured status and supported supervision methods. For every managed RPC child, gentle-mcp
forces `GENTLE_SHELL_INTERACTIVE_HOST=1` in the filtered child environment so Pi exposes
RPC-host UI dialogs and the Desktop RPC surface. The flag is **a capability flag, not
authentication, authorization, or evidence of human consent**; it is omitted from the non-RPC
version probe and is never inherited from the host. The server never passes arbitrary host
environment variables to a child; see [Security and limits](#9-security-limits-and-limitations).

## 2. Install, build, and run

### From a release tarball (recommended for users)

Each tagged GitHub Release publishes `gentle-mcp-<version>.tgz` and `SHA256SUMS`. Verify and
install it with npm-compatible tooling:

```sh
sha256sum -c SHA256SUMS
npm install --global ./gentle-mcp-0.1.0.tgz
gentle-mcp --version
gentle-mcp --help
```

You can also use `npx --package ./gentle-mcp-0.1.0.tgz gentle-mcp` or point an MCP client at the
installed `gentle-mcp` binary. The package ships `dist/`, `docs/`, `examples/`, `README.md`, and
`CHANGELOG.md`.

### From source

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/index.js --version
pnpm release:pack   # produces release/gentle-mcp-<version>.tgz + release/SHA256SUMS
```

`pnpm build` compiles `src/` into `dist/`; `dist/index.js` is the executable `gentle-mcp` bin.
`pnpm release:pack` builds a deterministic tarball for the current commit (fixed tar ordering,
owner, mtime, and gzip timestamp), verifies the `v<package.json version>` tag when
`GITHUB_REF_NAME` or `RELEASE_TAG` is set, and writes the SHA-256 checksum. Pushing a matching
`v*` tag triggers `.github/workflows/release.yml`, which runs the gates, builds the packaged
artifact, and creates the GitHub Release with the changelog.

### Start the server

```sh
node dist/index.js --config /path/to/gentle-mcp.config.json
# or rely on the environment:
GENTLE_MCP_WORKSPACE_ROOTS=/absolute/path/to/workspace \
GENTLE_SHELL_BIN=/absolute/path/to/gentle-shell \
node dist/index.js
```

Before the stdio transport connects, the server handles `--help`/`-h`, `--version`/`-v`, and
`--config <path>`/`--config=<path>`. An unknown or malformed option exits with code `2`; a
configuration or startup health failure exits non-zero and writes a clear, redacted diagnostic to
stderr. **stdout carries only the MCP protocol** once the server starts; every diagnostic goes to
stderr as JSON lines and is gated by `logLevel` (`silent`, `error`, `warn`, `info`, `debug`).
The stdio server is not an interactive CLI and stays connected until the client closes stdio or
the process receives `SIGINT`/`SIGTERM`, then shuts every child down cleanly.

Startup health checks that every prerequisite is usable before claiming success:

1. Node major is at least 22.
2. The configured Gentle Shell executable resolves to an absolute, spawnable file. A path-like
   value must be absolute (on Windows it must end in a spawnable image suffix such as `.exe` or
   `.com`, not a `.cmd`/`.bat` shim); a bare name is searched only in absolute `PATH` entries.
3. At least one workspace root is configured.
4. Every configured workspace root exists and is a directory.

## 3. Configure a workspace

Configuration comes from an optional **strict JSON config file** plus environment variables.
Select the file with `--config` (wins) or `GENTLE_MCP_CONFIG`; a relative path resolves from the
current working directory. Environment variables override individual file values; file values
override the safe defaults. A blank `GENTLE_MCP_WORKSPACE_ROOTS` falls back to config-file roots
(or an empty list, which startup refuses when neither source sets a root); other present-but-blank
or invalid values stop startup. Unknown fields, wrong types, relative workspace roots, out-of-range
limits, malformed JSON, and any attempt to change the fixed environment policy are startup errors
naming the source and field. There are no silent fallbacks.

Start from [`../examples/gentle-mcp.config.json`](../examples/gentle-mcp.config.json):

```json
{
  "gentleShellBin": "gentle-shell",
  "workspaceRoots": ["/absolute/path/to/workspace"],
  "logLevel": "info",
  "limits": {
    "maxSessions": 8,
    "maxBufferedEvents": 1024,
    "eventCapacity": 512,
    "maxRecordBytes": 1048576,
    "stderrTailBytes": 8192,
    "maxPendingRequests": 64,
    "requestTimeoutMs": 60000,
    "dialogTimeoutMs": 300000,
    "maxPendingDialogs": 16,
    "maxSettledDialogs": 64,
    "maxDialogEvents": 256,
    "maxRetainedRuntimes": 32,
    "maxToolInputBytes": 65536,
    "maxToolResponseBytes": 262144,
    "maxConcurrentRequests": 16,
    "maxRequestsPerSecond": 120
  },
  "environmentPolicy": {
    "mode": "allowlist",
    "providerCredentials": "host-environment",
    "interactiveHost": "forced-rpc"
  }
}
```

Replace `/absolute/path/to/workspace` with a real directory you want sessions to be allowed to
use. The workspace allow-list is canonicalized and revalidated before every spawn; keep it minimal
and never use `/` or a home directory as a workspace root. `gentleShellBin` can be a bare command
name or an **absolute** executable path.

The equivalent environment variables are listed with defaults, ranges, and accepted values in
[README.md](../README.md#configuration). Important defaults are conservative:

- `maxSessions` 8; at most 16 concurrent MCP tool calls; 120 requests/second per tool.
- 60 s command round-trip timeout, 300 s dialog answer timeout, 30 s default event wait cap
  (tool waits are capped at 600 s), and a 600 s max wait argument.
- Bounded 1 MiB JSONL records, 512 retained events/session, 1024-event buffers, 8 KiB stderr
  tails, 16 pending dialogs/session, 64 KiB tool input, and 256 KiB tool response.
- Workspace roots default to none, so startup fails closed until a root is configured.

The optional `environmentPolicy` declaration documents the only supported policy. Managed RPC
children inherit only the allow-listed shell/locale/temp/terminal, GitHub, and explicit
provider-auth variables from the server's own environment; everything else is dropped, deny rules
win, and `GENTLE_SHELL_INTERACTIVE_HOST=1` is forced for RPC children only. The declaration cannot
enable arbitrary environment passthrough. The operator controls which provider credentials a
child sees by deciding which variables exist in the server's own environment.

## 4. Connect an MCP client

MCP is transported over local stdio only. Configure the client to spawn gentle-mcp as the same
local OS user that owns the workspaces; never expose the stdio process through an
unauthenticated remote endpoint. Example generic stdio server configuration using the installed
binary and config file:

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

Using the built entry point instead of a global install:

```json
{
  "mcpServers": {
    "gentle-mcp": {
      "command": "node",
      "args": [
        "/opt/gentle-mcp/dist/index.js",
        "--config",
        "/home/you/.config/gentle-mcp/config.json"
      ]
    }
  }
}
```

If your client passes environment variables explicitly, put provider credentials needed by
Gentle Shell (for example `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) in that environment; do not put
them in the config file. A workspace-only environment configuration looks like:

```json
{
  "mcpServers": {
    "gentle-mcp": {
      "command": "gentle-mcp",
      "env": {
        "GENTLE_SHELL_BIN": "/absolute/path/to/gentle-shell",
        "GENTLE_MCP_WORKSPACE_ROOTS": "/absolute/path/to/workspace",
        "GENTLE_MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

MCP clients that support `npx` can launch the local package tarball or source entry point; set
`BROWSER`/`HOME`/provider credentials in the client's environment only if the child needs them.
[`../examples/sample-client.mjs`](../examples/sample-client.mjs) is a runnable protocol
verification client that uses the MCP SDK over stdio. `node examples/sample-client.mjs` runs the
deterministic default from a repository checkout against `dist/index.js` and the POSIX fake host
fixture in a scratch temp workspace (no credentials or model calls; override the server entry with
`GENTLE_MCP_SERVER_ENTRY`). Deterministic mode is repository-only because the fixture is not in the
release tarball and Windows rejects `.mjs` executables. On an installed package or Windows use
`GENTLE_MCP_SAMPLE_WORKSPACE=/absolute/path/to/workspace node examples/sample-client.mjs --live`,
which uses `GENTLE_SHELL_BIN` (or `gentle-shell`) to verify version and session
create/list/status/close without sending a prompt.

## 5. First task walkthrough

This follows the acceptance path from a fresh install. Use an absolute workspace path that is in
`workspaceRoots` and contains the project you want Gentle Shell to work on.

1. **Start gentle-mcp** through your MCP client, or run
   `node dist/index.js --config /path/to/gentle-mcp.config.json` to verify startup. Confirm
   `--version` prints the version from `package.json` and `--help` lists the tool surface.
2. **Create a session** with `gentle_create_session({workspace: "/absolute/path/to/workspace"})`.
   The result includes the minted `sessionId` and a `SessionSnapshot`; a missing/unallowed root,
   an incompatible Gentle Shell, or a spawn failure returns a typed MCP error.
3. **Start a task** with
   `gentle_start_task({sessionId, prompt: "..."})`. The result is command acceptance (`accepted`
   or `rejected`) **not task completion**. Progress, dialogs, and task observations come from the
   event stream and status tools.
4. **Observe progress** with
   `gentle_wait_for_event({sessionId, eventTypes: ["task", "dialog_requested", "process_exit"], timeoutMs: 30000})`
   and `gentle_get_events({sessionId, afterSequence})`; call `gentle_get_status({sessionId})` for
   session, event-stream, and Desktop capability/status facts.
5. **Answer a routine dialog** (for example a low-risk implementation choice already inside the
   requested task): read `gentle_get_pending_dialogs({sessionId})`, then
   `gentle_get_dialog({sessionId, dialogId})`, and send the exact advertised label or value with
   `gentle_answer_dialog({sessionId, dialogId, incarnation, answer})`. Escalate human-only
   decisions instead; see [`./controller-guide.md`](./controller-guide.md).
6. **Finish cleanly**: `gentle_close_session({sessionId})` closes the child and returns its
   terminal snapshot, then let the MCP client close stdio (or send `SIGTERM`/`SIGINT` to the
   server). The server disposes retained runtimes and reaps its children before exiting.

`gentle_start_task` acceptance is never completion. gentle-mcp does not invent a terminal
`completed`/`aborted` task state because no documented child record marks one; observe the
event stream, child `agent_end`/snapshot facts, and `process_exit`, and keep unknown states
unknown.

## 6. Capabilities, versions, and limitations

- **Runtime capability discovery.** Desktop RPC methods are gated by the session's `capabilities`
  response. A method the current Gentle Shell does not advertise is refused locally as
  `unsupported_method` with `error.capabilities = {state, methods, events}`; optional tools never
  fabricate empty data. `gentle_get_status` reports missing capability inside its `desktop` block
  instead of failing.
- **Version facts.** Compatible/incompatible/unknown version reports are surfaced on sessions and
  at spawn. `unknown` never authorizes assumptions about optional surfaces. Supported floors are
  `gentle-shell >= 5.2.1` and `pi >= 1.2.0` with no upper ceiling.
- **No second orchestrator, LLM, or human chat.** gentle-mcp transports commands, observations,
  dialogs, and answers. It never decides or answers dialogs itself and never contacts a human.
  The external controller owns escalation through its own channel.
- **Passive dialog transport.** The server validates session, dialog incarnation, expiry, exact
  option labels, and one-time consumption before writing; it never defaults, guesses, or
  fabricates consent. `GENTLE_SHELL_INTERACTIVE_HOST=1` is not consent.
- **No MCP-side filesystem/Git primitives.** Workspace writes and git operations are delegated
  Gentle Shell capabilities inside the allow-listed workspace; the server exposes no path,
  command, or environment input from MCP clients.
- **Inspection surface is bounded and mostly read-only.** The only forward actions are
  `gentle_cancel_job` and `gentle_switch_child_session`; configuration/permission/review/profile/
  credential/telemetry/usage mutations are not exposed.
- **Explicit failure and loss.** Malformed records, crashes, timeouts, cancellations, event
  overflow, sequence gaps, and unsupported features return typed errors/outcomes. Events can be
  dropped under bounded capacity; reads report `lost`/`truncated` facts and Desktop sequence gaps
  trigger explicit resync. Prompt dialogs can expire by deadline without writing an answer.
- **Local stdio trust boundary.** There is no authentication or per-client authorization on
  stdio; remote deployment/authentication is outside this release. Only run as the trusted local
  OS user.

## 7. Troubleshooting

| Symptom                                    | What to check and do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server exits before connecting             | Read the stderr diagnostic: `configuration error:` names the config source/field or variable and accepted values; `health check <name>:` names Node, executable resolution, or a missing/non-directory workspace root. Fix the named item and restart. A config file path that is missing/unreadable or empty also stops startup.                                                                                                                                                                                                                           |
| `unknown argument` / exit code `2`         | Only `--help`/`-h`, `--version`/`-v`, and one `--config <path>`/`--config=<path>` are accepted. Remove duplicate/empty `--config` or other arguments.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Gentle Shell not found / spawn fails       | `gentleShellBin` must be a bare name on an absolute `PATH` entry or an **absolute** executable path. Relative paths are rejected; on Windows use a spawnable `.exe`/`.com`, not `.cmd`/`.bat`. Check `GENTLE_SHELL_BIN` and file execute permission. Use `gentle-shell --version --json` locally to verify the binary.                                                                                                                                                                                                                                      |
| RPC protocol mismatch / incompatible shell | Session creation runs the compat gate and returns `shell_incompatible` or `shell_probe_failed` for a missing, foreign, unparseable, or too-old `gentle-shell.version/v1` report (`gentle-shell >= 5.2.1`, `pi >= 1.2.0`). Upgrade Gentle Shell/Pi and retry. During a session, malformed stdout records surface as `invalid_record`/`protocol_desync` and can fail the session; inspect stderr diagnostics and restart the session.                                                                                                                         |
| Desktop feature reports unsupported method | The current Gentle Shell did not advertise that method/event. Read `error.capabilities` or `gentle_get_status` and use only advertised methods. `capabilities_unavailable`/`capability_probe_failed` means discovery itself failed; check child health and retry status. Do not assume a method exists on every version.                                                                                                                                                                                                                                    |
| Dialog stays pending / answer refused      | Read `gentle_get_pending_dialogs` and `gentle_get_dialog` for current state/incarnation/options. `dialog_expired` means the server deadline passed and nothing was written; `dialog_already_answered` means it was consumed; `dialog_incarnation_mismatch` requires re-reading and using the current incarnation; a `select` value must equal an advertised exact label. `dialog_write_unknown` means the frame may have reached the child—do not replay blindly. Escalate human-only consent/secret/preference/destructive decisions instead of answering. |
| Child exited unexpectedly                  | `gentle_get_status`/`gentle_get_session` show `state` `failed`/`stopped` and the `exit` code/signal; `gentle_wait_for_event` delivers `process_exit`. Pending commands become failed or `unknown`, never success. Inspect stderr logs; create a new session for recovery. Prompt acceptance was never a completion guarantee.                                                                                                                                                                                                                               |
| Workspace permission or path error         | Use an existing canonical directory inside a configured root (never `/` or a home directory as the root). Errors name the cause: `workspace_root_required` (none configured), `workspace_not_found`/`workspace_not_a_directory`, `workspace_not_allowed`/`workspace_changed` (outside allow-list or changed before spawn), `invalid_workspace_path`, or `workspace_in_use`. Check OS read/execute permissions and that the directory exists. `session_limit_reached` means `maxSessions` is reached; close a session or raise the limit within range.       |
| Logs needed for diagnosis                  | Diagnostics are JSON lines on stderr, redacted and gated by `logLevel`; raise to `debug` in the config file or `GENTLE_MCP_LOG_LEVEL=debug` temporarily. Keep redirected logs short-lived and permission-restricted; prompt/dialog content is not logged by default.                                                                                                                                                                                                                                                                                        |

## 8. Release, upgrade, and rollback

- **Versioning:** `package.json.version` is the single source; `--version`, MCP server metadata,
  the release tarball name, and the tag (`v<version>`) must agree. The release script fails if
  `GITHUB_REF_NAME`/`RELEASE_TAG` does not match, and the workflow runs format, lint, typecheck,
  test, build, and packaging before publishing.
- **Reproducibility:** `pnpm release:pack` uses `SOURCE_DATE_EPOCH` (defaulting to the current
  commit timestamp) with sorted GNU tar entries, normalized owner/group, and gzip `-n`. Rebuilding
  the same commit produces the same tarball and `SHA256SUMS`. Verify a downloaded artifact with
  `sha256sum -c SHA256SUMS`.
- **Changes and upgrade:** read [`../CHANGELOG.md`](../CHANGELOG.md). Install the new tarball over
  the old one, restart the MCP client/server, and confirm `gentle-mcp --version`. If a release
  changes config fields or limits, update the config file before restarting; invalid values stop
  startup rather than silently falling back. Re-run the version/compat check against your Gentle
  Shell version after upgrading either side.
- **Rollback:** keep the previous verified tarball/checksum and install it the same way. Session
  children are process-local and are not migrated across server restarts; close or recreate
  sessions after switching versions.
- **Verification evidence:** [`./testing.md`](./testing.md) records the local integration tests
  for the release scripts, release-notes extraction, idempotent publish commands with a stub
  `gh`, deterministic packing, and the clean-package install check. PR CI on GitHub Actions
  verifies the frozen install and format/lint/typecheck/test/build gates; the tag-triggered
  release workflow itself is not run on pull requests to avoid publishing an unintended production
  release.

## 9. Security, limits, and non-goals

The full threat model, trust boundaries, consent rules, environment allow/deny policy, secret
handling, and resource limits are in [`./security.md`](./security.md). The dialog responsibility
split and external-controller policy are in [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md)
and [`./controller-guide.md`](./controller-guide.md). Essential operator rules:

- stdio only; never expose an unauthenticated network endpoint;
- run only as the trusted local OS user; MCP callers control every managed session;
- keep workspace roots explicit and minimal, and keep the config file free of credentials;
- treat logs as sensitive and provide only the provider credentials the child should inherit;
- never treat `GENTLE_SHELL_INTERACTIVE_HOST=1`, prompt acceptance, a pending dialog, or an
  answerable transport as human consent or authorization;
- filesystem/Git mutations are delegated Gentle Shell capabilities; no MCP-side rollback exists.
