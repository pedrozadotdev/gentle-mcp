# Sanitized protocol fixtures

These files are sanitized contract examples derived from `docs/protocols.md` and
the `compat` parser contract. They are not captured private data and contain no
real hostnames, credentials, API keys, tokens, or real home paths.

- `version.json` — a compatible `gentle-shell --version --json` report.
- `pi-rpc.jsonl` — Pi RPC command/response records, extension UI dialog
  requests and responses, and a Desktop outer prompt request/response.
- `desktop-rpc.jsonl` — Desktop RPC `setWidget` records carrying success,
  failure, and `session_snapshot` event envelopes.
- `refusals.jsonl` — JSON-valid records that exercise typed dialog parser
  refusals and are never valid tracked dialogs.
