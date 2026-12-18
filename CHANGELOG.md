# Changelog

All notable changes to `gentle-mcp` are recorded here. Releases follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html), and the
`package.json` version is the single runtime version source.

## [0.1.0] - 2026-12-17

### Added

- Managed Gentle Shell RPC sessions over Pi JSONL and Gentle Shell Desktop RPC, with capability
  discovery, event streams, task controls, dialog answer transport, and supervision tools.
- Strict JSON configuration files selected by `--config` or `GENTLE_MCP_CONFIG`, with environment
  overrides, safe defaults, startup validation, and the example configuration in
  `examples/gentle-mcp.config.json`.
- Operator documentation for installation, MCP client snippets, configuration, troubleshooting,
  the external-controller loop, and every MCP tool input/result/error schema.
- Deterministic end-to-end tests, sanitized protocol fixtures, opt-in live smoke test, and a
  runnable sample MCP client for protocol verification.
- Versioned npm-compatible release packaging with a deterministic tarball, SHA-256 checksum, and
  tag-triggered GitHub Release workflow.

### Security

- Workspace allow-listing, child-environment allow/deny policy, redacted diagnostics, and
  configurable resource/rate/concurrency limits with `GENTLE_SHELL_INTERACTIVE_HOST=1` treated as
  a capability flag rather than consent.
