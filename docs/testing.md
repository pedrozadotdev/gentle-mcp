# Testing and verification

`gentle-mcp` ships a deterministic end-to-end test suite that runs without a Gentle Shell
installation, provider credentials, or external model calls. One opt-in live smoke test can
additionally check a locally installed Gentle Shell CLI when explicitly requested. This document
describes both, plus the fake host, the protocol fixtures, and the external-controller policy
examples.

## Deterministic suite

`pnpm test` runs every Vitest suite, including the complete MCP-to-child workflow against the
repository's fake host. CI runs the same command on Node 22 and 24 with no Gentle Shell binary and
no model credentials. The deterministic tests never make a network request or call an LLM.

### Fake Gentle Shell host

`test/fixtures/fake-gentle-shell.mjs` is one executable that stands in for the real
`gentle-shell` binary on both surfaces the server uses:

- `gentle-shell --version --json` returns a sanitized compatible `gentle-shell.version/v1`
  report, so session creation exercises the real compatibility probe in `src/sessions/`.
- `gentle-shell --mode rpc` speaks JSONL on stdin/stdout: Pi RPC (`prompt`, `steer`, `abort`,
  `get_state`, `extension_ui_request` / `extension_ui_response`) and Gentle Shell Desktop RPC
  (`/gentle:desktop {json}` prompts answered asynchronously through `setWidget` widget lines,
  including `capabilities`, `get_snapshot`, `list_jobs`, and `session_snapshot` events).

The host is deterministic: it uses no sleeps or timers to order output. Protocol records are
emitted in direct response to a prompt, steer, or dialog answer receipt. Tests synchronize with
`gentle_wait_for_event`, receipt-driven dialog answers, and bounded timeout cases; they do not use
fixed sleeps or timing-based ordering.

A prompt of the form `e2e:<scenario> [tag]` selects that child's scripted behavior. Each managed
session is its own child process, so scenarios and state never leak across sessions.

| Scenario       | Behavior                                                                                                                                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lifecycle`    | Accepts the prompt, emits `agent_start`, asks a `select` dialog (`Continue` / `Stop`), then emits `agent_end` on answer.                                                                                                                                 |
| `accepted`     | Accepts the prompt and emits nothing else; proves prompt acceptance is not completion.                                                                                                                                                                   |
| `progress`     | Accepts the prompt, emits `agent_start` then `agent_end`, and reports completed activity in snapshots. Ordinary prompts use it.                                                                                                                          |
| `confirm`      | Asks a `confirm` dialog describing a human-only approval decision; completes after the answer.                                                                                                                                                           |
| `input`        | Asks an `input` dialog for a missing credential/secret; completes after the answer.                                                                                                                                                                      |
| `overflow`     | Bursts more `message_update` records than the configured event capacity, followed by a dialog that must remain answerable; the prompt response is written after the burst and dialog, and the test drains both deferred subscriber turns before reading. |
| `malformed`    | Accepts the prompt, then writes a malformed stdout line to trigger protocol desync and session failure.                                                                                                                                                  |
| `crash`        | Accepts the prompt, then exits with code 7 without truncating the response that was already written.                                                                                                                                                     |
| `gap`          | Enables Desktop events `seq 1` then `seq 4` on the next `list_jobs`, with a snapshot baseline proving resync.                                                                                                                                            |
| `desktop-hang` | Ignores Desktop `get_snapshot` prompts so the bounded Desktop request timeout is observed, while `capabilities` still answers.                                                                                                                           |
| `hang`         | Ignores the prompt entirely so the bounded Pi RPC command timeout yields an honest `unknown` result.                                                                                                                                                     |

The fake host advertises a bounded Desktop capability set deliberately missing `get_changes`,
`get_change_diff`, and `switch_session`, so unsupported-feature refusals are exercised over the
real MCP surface. It never answers a dialog by itself.

Task-completion semantics follow the repository contract: no documented Pi RPC record marks task
completion, so the server reports the derived MCP task observation as non-terminal/`unknown`
even when the fake child emits its own `agent_end` record and reports completed activity in a
Desktop snapshot. Tests assert both facts explicitly.

### Harness and end-to-end suites

`test/e2e-harness.ts` wires the real MCP SDK client and server, the real `SessionRuntimeRegistry`,
and the real `SessionManager` against the fake executable with no injected compatibility verdict.
Every test uses a scratch workspace under the OS temp directory and disposes clients, sessions,
and directories through `cleanup()`.

- `test/e2e-lifecycle.test.ts` covers the full lifecycle (session start, prompt acceptance,
  progress, pending dialog, exact answer, host completion record, status snapshot, shutdown), the
  proof that prompt acceptance is not completion, concurrent session isolation without event or
  dialog cross-talk, capability discovery, and unsupported Desktop method refusal.
- `test/e2e-failures.test.ts` covers malformed records, process crash, Pi/Desktop/wait timeouts,
  abort and dialog-cancel cancellation, a wait closed by session shutdown, event overflow with a
  protected pending dialog, Desktop sequence gap/resync, and process/directory cleanup.
- `test/controller-policy.test.ts` covers the external-controller policy examples from
  [`./autonomous-dialog-contract.md`](./autonomous-dialog-contract.md) using only the passive MCP
  dialog tools: routine technical answers with exact advertised labels, human-only consent and
  secret dialogs left pending until authorized, label/incarnation validation, cancellation as
  dismissal rather than approval, and cross-session dialog isolation. No policy engine, LLM, or
  human-chat integration exists in `gentle-mcp`.

### Protocol fixture suite

`test/fixtures/protocol/` contains sanitized contract-example records derived from the supported
protocol documentation: compatible version reports, Pi RPC request/response/UI records, Desktop
RPC widget responses/events, and malformed/unsupported dialog refusals. The fixtures use
placeholder ids and sanitized home paths only; they contain no credentials, tokens, private paths,
or real captured user data.

`test/protocol-fixtures.test.ts` reads those files through the shipped parsers:
`parseVersionPayload`/`checkCompatibility`, `JsonlReader`/`encodeRecord`,
`parseDialogRecord`/`buildDialogResponseFrame`, and
`readWidgetLines`/`parseDesktopEnvelope`/`isDesktopWidgetRecord`.

### Opt-in live smoke test

`test/live-smoke.test.ts` checks a locally installed Gentle Shell CLI without making external
model calls by default. It runs only when both conditions hold:

1. `GENTLE_MCP_LIVE_SMOKE=1` is set explicitly;
2. the configured executable is available locally: `GENTLE_SHELL_BIN` when set, otherwise
   `gentle-shell` resolved on `PATH` as a spawnable file.

Run it manually:

```sh
GENTLE_MCP_LIVE_SMOKE=1 pnpm exec vitest run test/live-smoke.test.ts
# or point at a specific binary:
GENTLE_MCP_LIVE_SMOKE=1 GENTLE_SHELL_BIN=/path/to/gentle-shell pnpm exec vitest run test/live-smoke.test.ts
```

When the flag is unset (normal CI and `pnpm test`) the suite is skipped and spawns nothing. When
the flag is set but the executable is unavailable it also skips cleanly. The smoke requires no
provider credentials and sends no prompt, Desktop RPC request, or model call: it verifies the real
`--version --json` compatibility gate, creates a session in a temporary workspace through the MCP
tool surface, lists and reads it, closes it, asserts a terminal session snapshot with an exit
record and no live child, and shuts down cleanly. A real CLI may exit on stdin EOF (`stopped`), or
ignore EOF/SIGTERM and reach forced termination (`failed` with a SIGKILL exit record); both are
accepted as honest terminal shutdown evidence.

## Live Gentle Shell verification

The deterministic suite stays fake-host only by default. Two opt-in paths exercise a real local
`gentle-shell` binary without making external model calls:

- `test/live-smoke.test.ts` (shown above) checks the compatibility probe and MCP
  session create/list/read/close lifecycle.
- `node examples/sample-client.mjs --live` verifies MCP stdio startup, server version reporting,
  session create/list/status/close, and clean shutdown against `GENTLE_SHELL_BIN` (or
  `gentle-shell`) and `GENTLE_MCP_SAMPLE_WORKSPACE`:

```sh
tmp_workspace="$(mktemp -d)"
GENTLE_SHELL_BIN=/absolute/path/to/gentle-shell GENTLE_MCP_SAMPLE_WORKSPACE="$tmp_workspace" node examples/sample-client.mjs --live
```

Verified on 2026-12-17 against `gentle-shell` 5.4.0 with Pi 1.10.0 (`gentle-shell --version
--json` reported `gentle-shell.version/v1`): `sample-client --live` passed with server version
`0.1.0`, session creation, listing, status retrieval, and clean close to `stopped`;
`test/live-smoke.test.ts` also passed with `GENTLE_MCP_LIVE_SMOKE=1`. Neither check sends a prompt,
Desktop RPC request, provider credential, or model call; full prompt/dialog behavior remains
covered by the deterministic fake-host suites.

## Release and installation verification

### Local release workflow integration tests

`test/release-workflow.test.ts` exercises the release scripts in isolated temporary fixtures with
a stub `gh` executable (no network or GitHub writes):

- `scripts/build-release.sh`: `GITHUB_REF_NAME`/`RELEASE_TAG` mismatch rejection before creating
  output, manifest + listed-file staging (including nested paths and `package.json`),
  directory/file/bin permissions, SHA-256 checksum value, repeated-build and `umask 002`
  byte-identical output, missing-`dist` refusal, and stale-`dist` refusal.
- `scripts/extract-release-notes.mjs`: extracts only the requested `## [version]` changelog
  section and rejects a missing version or bad usage.
- `scripts/publish-release.sh`: records the exact `gh release create ... --title ... --notes-file`
  command when no release exists; uses `gh release upload ... --clobber` plus `gh release edit
--notes-file` when the release already exists; refuses missing assets/notes before calling `gh`.
- `.github/workflows/release.yml`: verifies tag trigger, `contents: write`, concurrency and
  timeout, pinned pnpm action, `pnpm install --frozen-lockfile`, ordered format/lint/typecheck/
  test/build/pack/notes/publish steps, and shell/Node syntax checks.

Run them with the deterministic suite (`pnpm test`) or directly as
`pnpm exec vitest run test/release-workflow.test.ts`. `pnpm release:pack` was also run twice
against the repository build to confirm identical tarball SHA-256 and package manifest/files
contents.

### GitHub Actions verification

Pull-request CI (`.github/workflows/ci.yml`) runs on GitHub Actions and verifies the frozen pnpm
install and the quality gates (format check, lint, typecheck, tests, build) on Node 22 and 24,
plus the Windows typecheck/process tests. The tag-triggered `release.yml` publish path is not
executed on pull requests because it creates a production GitHub Release; its actual
`gh release view/upload/edit/create` integration is verified locally with the stub `gh` above.
An authorized tag push matches `v<package.json version>` and executes the full publish workflow.

### Clean-package installation (opt-in)

`test/release-install.test.ts` is skipped unless `GENTLE_MCP_RELEASE_TARBALL` is set. It installs
the built tarball globally with `npm install --global --prefix <temp> --cache <temp>` outside the
checkout, then checks `--version`, `--help`, included docs/examples, invalid-config stderr with
protocol-clean empty stdout, MCP stdio connection with server version and all 30 tools, real
`gentle-shell` session create/list/status/close, and JSON diagnostics on stderr:

```sh
pnpm build && pnpm release:pack
GENTLE_MCP_RELEASE_TARBALL=release/gentle-mcp-0.1.0.tgz GENTLE_SHELL_BIN=/absolute/path/to/gentle-shell pnpm exec vitest run test/release-install.test.ts
```

The opt-in test passed against the `0.1.0` tarball and `gentle-shell` 5.4.0 in a clean temporary
prefix and workspace.
