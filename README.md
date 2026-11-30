# Keiko

English | [简体中文](./README.zh-CN.md)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.18.0-339933.svg)](./.nvmrc)
[![pnpm](https://img.shields.io/badge/pnpm-11.10.0-F69220.svg)](./package.json)

**Keiko** is a local-first AI Agent service and control plane for coding and automation workflows. It pairs a deterministic execution runtime (`Pi AgentSession`) with strict human-in-the-loop side-effect approvals, SQLite persistence, resumable SSE streaming, MCP tool integration, and a typed Host/Client extension architecture.

---

## Highlights

- **Deterministic Local Execution**: Built around Pi `AgentSession` with explicit `Agent → Session → Run` lifecycle management, SQLite-backed persistence, and safe crash recovery.
- **Strict Side-Effect & Path Safety**: Read-only tools (`read`, `grep`, `find`, `ls`) and mutating/shell tools (`edit`, `write`, `bash`, `powershell`) pass through Keiko's `allow` / `ask` / `deny` policy layer with pre-dispatch intent persistence, approval snapshots, and excluded-root protection.
- **Projects, Multi-Agent Routing & Git Worktrees**: Organize sessions under projects with primary and additional folders, route independent agents, and isolate concurrent work using Git worktrees — with at most one active Run per Session (`409 WORKSPACE_BUSY`).
- **MCP, Skills & Extension Ecosystem**: Connect stdio or Streamable HTTP MCP servers with tool discovery caching, manage reusable Skills, and build standalone Host/Client plugins via [`@keiko/extension-api`](./packages/extension-api).
- **Web Console & CLI**: Includes a React 19 + Vite Web Console (supporting slash commands, `@` file references, inline Mermaid rendering, approval cards, and dark/light themes), a `keiko` CLI / service manager, and native desktop launcher scaffolding.

---

## Architecture Overview

```text
  Web Console (apps/web)   ·   CLI (keiko)   ·   External Extensions
                              │  HTTP / Resumable SSE
                              ▼
             Gateway Service (apps/gateway · Fastify + SQLite)
        ┌──────────────┬───────────────┬──────────────────┐
        ▼              ▼               ▼                  ▼
   pi-runtime     mcp-runtime     workspace        extension-runtime
        └──────────────┴───────────────┴──────────────────┘
                              │  Single source of truth
                              ▼
                     @keiko/protocol
```

Workspace dependencies strictly flow one way: `apps/*` → `packages/*` → `packages/protocol`.

---

## Quick Start (From Source)

### Prerequisites

- **Node.js**: `>= 24.18.0` (see [`.nvmrc`](./.nvmrc))
- **pnpm**: `11.10.0` (do not use `npm` or `yarn`)

### Run Locally in Development Mode

```sh
git clone https://github.com/newrankcn/keiko.git
cd keiko

pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` builds the Gateway, Gateway Client, and workspace dependencies, then launches both the Gateway and Web Console:

- **Gateway (dev)**: `http://127.0.0.1:16370` (production default: `16369`, override via `PORT`)
- **Web Console (dev)**: `http://127.0.0.1:16270`
- **Gateway Token**: automatically loaded or generated in dev mode (default file `~/.keiko/config/gateway-token`, override via `KEIKO_GATEWAY_TOKEN` or `KEIKO_GATEWAY_TOKEN_FILE`)

Press `Ctrl+C` to stop all development processes.

### Common Workspace Commands

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Build required packages and start Gateway + Web dev servers |
| `pnpm build:source` | Compile all workspace packages in topological order |
| `pnpm run check` | Run full acceptance gate (`check:arch` + `build:source` + `lint` + `test`) |
| `pnpm run lint` | Run ESLint across all workspace TypeScript / React sources |
| `pnpm run test` | Run Vitest unit test suite |
| `pnpm --filter keiko build` | Build a single workspace package (rebuild `packages/*` before running dependents) |

For service installation, packaging, and release workflows, see [Gateway Installation](./docs/gateway-installation.md) and [Build & Release](./docs/build-and-release.md).

---

## Extensions & Examples

Extend Keiko without modifying core runtime internals by publishing standard ESM npm packages with Host and/or Client entries:

- [Extension Development Guide](./docs/extension-development.md)
- [Extension Reference & APIs](./docs/extensions/README.md)
- [Reference Extension Examples](./examples/extensions/README.md) (`project-tree`, `task-board`, `wish-pool`, `framework-adapters`)

---

## Documentation

Full documentation lives under [`docs/`](./docs/README.md) (currently primarily in Chinese):

- [Product Overview & Console Guide](./docs/product/overview.md)
- [Architecture Specification](./docs/architecture/agent-service.md)
- [Configuration Reference](./docs/configuration.md)
- [HTTP & SSE API Reference](./docs/reference/http/README.md)
- [Database Schema & Migrations](./docs/database-schema.md)
- [Gateway Installation & Service Management](./docs/gateway-installation.md)
- [Build & Release Guide](./docs/build-and-release.md)
- [Project Roadmap](./docs/project/roadmap.md)

---

## Contributing

Contributions of all kinds — bug reports, documentation, extensions, and core pull requests — are warmly welcome!

- Read the **[Contributing Guide](./CONTRIBUTING.md)** ([简体中文](./CONTRIBUTING.zh-CN.md)) to get started.
- Review our [Code of Conduct](./CODE_OF_CONDUCT.md).
- Report security issues privately following [SECURITY.md](./SECURITY.md).

---

## License

Keiko is licensed under the [Apache License 2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution details.
