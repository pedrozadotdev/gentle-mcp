# gentle-mcp

gentle-mcp is a local [Model Context Protocol](https://modelcontextprotocol.io) server for
driving [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) sessions from an MCP client.
The intended design: the client speaks MCP over stdio, while one gentle-mcp process owns a
long-lived Gentle Shell runtime per managed session and proxies requests to it. It is a bridge,
not an orchestrator.

## Status: Wave 0 foundations only

This repository currently contains the package skeleton, tooling, CI, and the two pure modules
that later waves build on. There is **no runtime yet**: the binary starts an MCP server over
stdio and registers zero tools. Do not expect a working bridge from this checkout.

Design and policy documents live in [`docs/`](docs/): architecture, protocol, and security. They
describe the target design, not shipped behaviour.

## Prerequisites

- Node.js >= 22 (the CI matrix covers 22 and 24).
- pnpm (CI pins major 12; the lockfile is `lockfileVersion: 9.0`).
- A supported `gentle-shell` on `PATH`, or a path to one in `GENTLE_SHELL_BIN`.

Supported CLI versions are defined in `src/compat.ts` (the gate is pure and not wired into
the binary yet):

| Component    | Supported | Notes                                                         |
| ------------ | --------- | ------------------------------------------------------------- |
| gentle-shell | >= 5.2.1  | verified with 5.2.1-1.10.0 and 5.3.0-1.10.0                   |
| pi           | >= 1.2.0  | matches the launcher's own `MIN_PI_VERSION`; `pi: null` fails |

Both ranges are floors with no upper ceiling. An unrecognized CLI payload is reported as
unknown, never assumed compatible.

## Configuration

The server reads these environment variables at startup. Invalid values stop startup with an
error naming the variable and the accepted values; there are no silent fallbacks.

| Variable                     | Default        | Accepted values                                                   |
| ---------------------------- | -------------- | ----------------------------------------------------------------- |
| `GENTLE_SHELL_BIN`           | `gentle-shell` | a non-empty executable name or path                               |
| `GENTLE_MCP_LOG_LEVEL`       | `info`         | `silent`, `error`, `warn`, `info`, `debug`                        |
| `GENTLE_MCP_WORKSPACE_ROOTS` | none           | absolute directory paths, separated by the OS path list separator |

## Development

Requirements: pnpm and Node.js >= 22. Dependencies are limited to `@modelcontextprotocol/sdk`
and `zod`; everything else is a dev dependency.

| Script              | What it does                                                                        |
| ------------------- | ----------------------------------------------------------------------------------- |
| `pnpm build`        | Compiles `src/` to `dist/` with declarations and sourcemaps.                        |
| `pnpm dev`          | Recompiles on change (`tsc --watch`); run `node dist/index.js` to exercise the bin. |
| `pnpm typecheck`    | `tsc --noEmit` over `src/`, then `tsc -p tsconfig.test.json` over the tests.        |
| `pnpm lint`         | ESLint flat config over TypeScript and JavaScript.                                  |
| `pnpm format`       | Rewrites files with Prettier.                                                       |
| `pnpm format:check` | Fails when files are not Prettier-formatted (CI gate).                              |
| `pnpm test`         | Runs the vitest suite once.                                                         |
| `pnpm test:watch`   | Runs vitest in watch mode.                                                          |
| `pnpm clean`        | Removes `dist/` and `coverage/`.                                                    |

`pnpm build` produces `dist/index.js` with a shebang, which is what the `gentle-mcp` bin entry
points at. The stdio server waits for an MCP client; it is not an interactive CLI.

## Project layout

```text
src/
  config.ts   pure parser for GENTLE_SHELL_BIN, GENTLE_MCP_LOG_LEVEL, GENTLE_MCP_WORKSPACE_ROOTS
  compat.ts   pure parser and gate for the `gentle-shell --version --json` contract
  index.ts    bin entry: McpServer over StdioServerTransport, diagnostics on stderr only
test/         vitest suites for the pure modules
docs/         architecture, protocol, and security documents
.github/      CI workflow (format, lint, typecheck, test, build on Node 22 and 24)
```

Later waves add transport, RPC, session, and tool modules under `src/`, mirroring the roadmap
waves. `src/index.ts` deliberately stays small and prints every diagnostic to stderr, because
stdout carries the MCP protocol (see spec S10).

## Non-goals

gentle-mcp deliberately does not:

- integrate LLM providers or models;
- plan or schedule tasks;
- run an independent job scheduler;
- replace Gentle Shell orchestration;
- ship a desktop UI.

## Security note

`GENTLE_SHELL_INTERACTIVE_HOST=1` is a capability flag. It enables Gentle Shell's RPC UI dialogs
and Desktop RPC surface for the managed host. It is **not authentication, not authorization,
and not human consent**: it cannot prove who asked for an action and it does not grant a
permission. The initial transport is local stdio; treat any process that can speak to this
server as having the same local access as the user who started it.
