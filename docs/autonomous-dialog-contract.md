# Autonomous dialog handling contract

> **Status: shipped (Wave 5, #10).** This document defines the responsibility split for headless
> dialogs and the controller-side policy the external AI follows. The transport and validation it
> relies on shipped in Wave 3 (#6) and the MCP dialog tools in Wave 4 (#8); the server stays a
> passive transport adapter and contains no decision policy, LLM, or human chat integration.

Related documents: [`./architecture.md`](./architecture.md) owns the process/components and the
passive-adapter position; [`./protocols.md`](./protocols.md) §3.4 owns the Pi RPC dialog frames
and server-side validation; [`./security.md`](./security.md) §3–§4 owns trust boundaries, consent,
and forbidden behaviours. The Wave 3 dialog plane and Wave 4 MCP tool surface are recorded in
`odd/tasks/headless-ui-dialogs.md` and `odd/tasks/mcp-tool-surface.md`.

## 1. Responsibility split

`gentle-mcp` is a **passive control/transport adapter**. It exposes pending dialogs, their
provenance, and a one-time response transport. It does not call a human, present a separate user
interface, contain an LLM, or decide whether a dialog may be answered.

The external bot that operates the MCP tools is the **decision owner**:

1. It reads the pending dialog and its provenance.
2. It classifies whether the decision is inside the task scope and is routine or human-only.
3. It auto-answers routine technical choices, or leaves the dialog pending and asks its own human
   through its own chat/bot channel.
4. It delivers the chosen answer — either its own reasoned answer or the human's authorized
   answer — through the MCP dialog tool, using the exact option label and dialog envelope it read.

`gentle-mcp` never answers a dialog on its own behalf, never selects a default, never derives
consent from a prompt/status/prior session, and never fabricates an `extension_ui_response` frame.

| Concern                                                                                 | Owner                                          |
| --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Admit, list, and preserve dialog questions, options, context, metadata                  | `gentle-mcp` (`src/events/`, MCP dialog tools) |
| Validate session ownership, incarnation, expiry, one-time consumption, and answer shape | `gentle-mcp` before any write                  |
| Decide whether a dialog may be answered by the bot                                      | External controller                            |
| Escalate a human-only decision through its own channel                                  | External controller                            |
| Supply the exact answer or authorized human decision                                    | External controller                            |
| Write the response frame and report delivery outcome                                    | `gentle-mcp`                                   |
| Call a human, host a UI, or run a model/provider                                        | Nobody in this repository                      |

`GENTLE_SHELL_INTERACTIVE_HOST=1` is a **host capability marker** that makes RPC dialogs
answerable. It is not authentication, authorization, approval, or proof that a human saw or
authorized anything (`./security.md` §3).

## 2. Controller-side policy

The external controller should classify every pending dialog before answering it.

### Auto-answer within authorized task scope

The controller may answer a dialog itself when all of these hold:

- the decision is a technical, implementation, testing, or low-risk reversible choice;
- the choice is within the task scope the human already authorized;
- the answer follows from requirements already present in the task and observed context;
- the question does not require a preference, secret, consent, authorization, deployment approval,
  or a destructive/irreversible action.

Routine `ask_user_question` and `ask_user_choice` dialogs are therefore not human-only by default.
A select option must be one of the exact labels the dialog advertised; no opaque provider token is
minted or guessed by the controller or the server.

### Escalate to the controller's own human channel

The controller must leave the dialog pending and ask its own human through its own chat/bot channel
when the decision involves:

- a user preference or missing business requirement;
- a secret or credential;
- provider consent or account authorization;
- maintenance authorization;
- production deployment approval;
- a destructive or irreversible action;
- a decision outside the granted task scope.

The controller must not silently choose a closed provider consent/authorization option, fabricate
an exact opaque choice token, or reinterpret a human authorization as an ordinary technical
selection. A human authorization is delivered as the exact answer the human gave, using the
dialog incarnation that was read.

### Generic extension prompts

`select` and `confirm` are generic Pi extension methods. The controller must not automatically
answer one without classifying its provenance and semantics. Before answering, read the dialog's
`method`, `title`, `message`, `options`, `context` (`toolName`, `toolCallId`, `questionIndex`),
`metadata`. The child's verbatim `raw` record is not republished by the MCP payload, but every
observed field not normalized into a named dialog field is preserved in `metadata`. If the origin or
consequence is unclear, treat it as human-only and escalate rather than guessing.

### Never claim server-side consent

The controller must never cite `GENTLE_SHELL_INTERACTIVE_HOST=1`, a pending dialog, an answerable
transport, an accepted prompt, a tool description, or this document as evidence that a human
authorized an action.

## 3. Sample control loop

The loop uses only MCP tools. Wait operations block instead of busy polling.

```text
1. start/observe task
   gentle_start_task({sessionId, prompt})        # acceptance, not completion
   gentle_wait_for_event({sessionId, eventTypes: ["dialog_requested", "task", "process_exit"], ...})
   gentle_get_status({sessionId})                # current session and pending facts

2. inspect pending dialog
   gentle_get_pending_dialogs({sessionId})
   gentle_get_dialog({sessionId, dialogId})      # options, message, context, metadata, incarnation

3. classify within authorized task scope
   if routine technical / implementation / tests / low-risk reversible and in scope:
       choose a reasoned answer using an advertised exact option label or typed input
       -> step 4 with controller answer
   else if preference, missing requirement, secret/credential, provider consent,
           maintenance authorization, production deploy, destructive/irreversible,
           out of scope, or unclear generic confirm/select provenance:
       leave the dialog pending
       ask the human through the controller's own channel with the dialog provenance
       wait for the human's explicit answer
       -> step 4 with the human's exact authorized answer (re-read if it may have changed)
   else:
       cancel only when dismissing the question is the intended decision; cancellation is not
       approval and must not be used to fake a negative consent answer

4. answer or escalate
   gentle_answer_dialog({sessionId, dialogId, incarnation, answer})
       answer = exact value/confirmed shape matching the dialog method
   or leave pending and escalate through the controller's own channel (do not answer yet)
   re-read gentle_get_dialog if a dialog expired, was superseded, or its incarnation changed;
   an `outcome: "unknown"` delivery must not be replayed blindly

5. continue waiting/observing
   gentle_wait_for_event(...)                    # dialog settlement, task activity, or exit
   gentle_get_events(...) / gentle_get_status(...)
   repeat until the task is observed terminal or a human decision is pending
```

Server-side settlement rules the loop can rely on:

- A dialog id belongs only to the session that minted it; answering or reading it from another
  session is refused as not found before any write.
- An unknown, expired, already-consumed, closed-session, or stale-incarnation answer is refused
  before any frame is written (`dialog_not_found`, `dialog_expired`, `dialog_already_answered`,
  `dialog_session_closed`, `dialog_incarnation_mismatch`).
- Expiry is state, not an answer. The server never answers an expired dialog and never treats
  silence as consent; the child's own auto-resolution is never inferred.
- An answer kind must match the advertised method; a `select` value must equal one of the exact
  advertised labels. Nothing is coerced, defaulted, or synthesized.
- A delivery reports `sent`, a not-sent refusal, or `unknown`. `unknown` means the frame may have
  reached the child and must not be replayed blindly.

## 4. Non-goals and boundaries

- No LLM, provider SDK call, prompt policy, or autonomous decision logic is added to this
  repository.
- No human chat, notification, or separate user interface is added. The controller owns escalation
  through its own channel.
- The server does not authenticate the controller or treat the interactive-host flag as consent.
  The stdio boundary remains the operator's local OS-user trust boundary (`./security.md` §1–§2).
- Remote deployment/authentication remains outside the first release; no unauthenticated remote
  control endpoint is exposed.
