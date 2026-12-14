# Feature: MCP tool surface (Issue #8, Roadmap Wave 4)

Expose a minimal, stable MCP tool surface that lets an external autonomous agent control
Gentle Shell end-to-end over MCP stdio. The server transports commands and observations; it
never decides, and it never contacts a human.

## Specs

S1. The MCP server registers exactly these tools, with these names and described inputs:

```
gentle_create_session({workspace, ...options})
gentle_list_sessions({})
gentle_get_session({sessionId})
gentle_close_session({sessionId})
gentle_start_task({sessionId, prompt})
gentle_steer_task({sessionId, message})
gentle_abort_task({sessionId})
gentle_get_status({sessionId, sections?})
gentle_wait_for_event({sessionId, afterSequence?, eventTypes?, timeoutMs?})
gentle_get_events({sessionId, afterSequence?, limit?})
gentle_get_pending_dialogs({sessionId})
gentle_get_dialog({sessionId, dialogId})
gentle_answer_dialog({sessionId, dialogId, answer})
gentle_cancel_dialog({sessionId, dialogId})
gentle_list_agents({sessionId})
gentle_get_agent_thread({sessionId, agentId})
gentle_cancel_agent({sessionId, agentId})
gentle_list_jobs({sessionId})
gentle_get_job_output({sessionId, jobId})
gentle_get_changes({sessionId})
gentle_get_diff({sessionId, ...params})
```

S2. "Implement the official MCP server using the chosen SDK and the initial stdio transport."

S3. "Keep MCP tool schemas explicit, typed, bounded, and documented."

S4. "Group tools by capability; avoid exposing methods not actually supported by the current
Gentle Shell capabilities."

S5. "Return structured content with stable field names and explicit errors."

S6. "Return promptly for task start; use wait/event tools for progress/completion."

S7. "Validate all IDs against the session manager and never allow cross-session operations."

S8. "Keep tool descriptions clear that the external AI makes decisions; the MCP server only
transports commands and observations."

S9. "Ensure stdout is exclusively MCP protocol for stdio mode; child protocol stdout must
remain internal to the process manager. Route diagnostics to stderr."

S10. "Add a server startup health check and clear CLI help/version output."

S11. Acceptance: "A standards-compliant MCP client can discover and call the implemented
tools."

S12. Acceptance: "One task can be started, observed, answered through dialogs, steered, and
aborted via MCP."

S13. Acceptance: "Tool errors are actionable and do not leak stack traces or secrets."

S14. Acceptance: "MCP stdio remains protocol-clean."

S15. Acceptance: "Tools are capability-aware when Gentle Shell features differ by version."

## Tasks

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T1 | S3, S5, S7, S13 — MCP foundation: error mapping, result helpers, bounded schemas, per-session runtime registry | inline | `4eb2fdd` |
| T2 | S1, S2, S5, S6, S8 — session, task, and status tools plus server assembly | inline | `72df079` |
| T3 | S1, S5, S7, S12 — event, wait, and dialog tools | inline | `72df079` |
| T4 | S1, S4, S15 — capability-gated subagent, job, change, and diff tools | inline | `72df079` |
| T5 | S9, S10, S14 — startup health check, CLI help/version, stdio purity | inline | `9981796` |
| T6 | S4, S11, S12, S13, S15 — tool-surface tests: discovery, lifecycle, task flow, dialogs, capability gating | inline + worker | `4eb2fdd`, `72df079`, `9981796` |
| T7 | S3, S11 — help text and docs describe the surface | inline | this commit |

## Log

L1 (user): "Following the Roadmap(Issue #14), let's implement Issue #8. When implemented, run the instrunctions of open-code-review skill on the changes. If the reviewer find something, fix the findings and rerun the review process until no remaining findings exist."

L2 (decision, parent): `gentle_answer_dialog` and `gentle_cancel_dialog` take an additional required
`incarnation` input, so their signature is `{sessionId, dialogId, incarnation, answer?}` rather than
the issue's abbreviated `{sessionId, dialogId, answer}`. `DialogAnswerOptions.incarnation` is the
events plane's only stale-answer/reuse guard, and without it the server re-read the current dialog
and could apply an answer formed for a different, reused id. Deviation is additive and documented in
the tool descriptions.

L3 (evidence, review pass 1): 22 findings, all verified against the code and fixed. Two were high:
the Desktop client's observations were never bridged into the session event stream, and answering a
dialog never published its retirement.

L4 (evidence, review pass 2): 12 findings, all verified and fixed. Notable: `gentle_get_status`
failed outright on a closed session; retirement ran only on a successful answer, so an unknown write
outcome left the stream listing a settled dialog; finished runtimes were unbounded, and a runtime
created for an already-ended session never closed, so a wait burned its full timeout.

L5 (evidence, review pass 3): 14 findings, all verified and fixed. Two were high: the dialog answer
path re-read the incarnation itself instead of redeeming the one the caller read, defeating the
stale-answer guard; and a session whose child exited on its own left its runtime open forever and
unevictable. Also fixed: unbounded capability probe on every status read, a registration failure
that leaked an already-spawned child, `dialog_retired` missing for expiry/close settlements (now
reconciled from the table before reporting), drive-qualified and control-character change paths,
`.cmd`/`.bat` health false positives under `shell: false`, `process.once` signal handling, a
shutdown that exited 0 on failure, and an unused `toolFailureResult` helper.

L6 (evidence, tooling): Fallow audited the change set and reported two dead items in the new
modules (`payloadText` exported without a consumer, `SessionRuntime.closed` unused); both removed.

L7 (evidence, checks): `pnpm typecheck`, `pnpm lint`, `prettier --check`, `pnpm test` (565 tests over
32 files), `pnpm build`, and a real stdio smoke test (pure JSON-RPC stdout, 21 tools discovered,
diagnostics only on stderr) all pass.

L8 (evidence, review passes 4-8): passes 4 and 5 reported 8 and 11 findings; pass 6 reported 7; pass
7 reported 2; pass 8 reported 10 (3 medium, 7 low). Every one was verified against the code and
fixed. Notable: the SDK's `connect()` assigns `transport.onclose`, so the transport-close reap hook
never fired (moved to `server.server.onclose`); `resolveCapabilities` called a still-running probe a
failure; session close retired dialogs before the table settled; the status probe was unbounded and
`probeCapabilities({timeoutMs})` replaced rather than capped the session ceiling; `dispose()` hid an
unconfirmed child behind exit 0; health certified `.cmd`/`.bat` and relative paths the `shell: false`
spawn cannot use; `describeArgument` now also replaces Unicode format/separator categories and
counts code points when cutting; the snapshot read is bounded too; the runtime's `waitForTerminal`
and Desktop close rejections are logged instead of escaping.

L9 (decision, parent): the eighth pass completed on its own before the stop landed. The user chose
to commit rather than start a ninth pass; the ten findings of that pass were still fixed and tested,
and no further review pass was run.

L10 (evidence, final): `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` (590 tests
over 34 files), `fallow audit` (0 dead exports, 0 dead files), `pnpm build`, `--help`/`--version`, an
invalid-flag diagnostic, exit 1 on a missing workspace root, and a stdin-close reap (exit 0 in
about 10 ms) all pass.
