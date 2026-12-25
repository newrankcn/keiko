# Keiko

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/newrankcn/keiko/actions/workflows/ci.yml/badge.svg)](https://github.com/newrankcn/keiko/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/newrankcn/keiko?include_prereleases)](https://github.com/newrankcn/keiko/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.18.0-339933.svg)](./.nvmrc)
[![pnpm](https://img.shields.io/badge/pnpm-11.10.0-F69220.svg)](./package.json)

**Keiko** is a local-first AI Agent service and control plane for coding and automation workflows. Built on the Pi `AgentSession` runtime, it combines strict human-in-the-loop side-effect approvals, SQLite persistence with crash recovery, resumable SSE streaming, MCP tool integration, and a typed Host/Client extension architecture.

[Highlights](#highlights) · [Getting Started](#getting-started) · [Architecture](#architecture-overview) · [Extensions](#extensions--examples) · [Documentation](#documentation) · [Contributing](#contributing)

---

## Highlights

- **Deterministic Local Execution & Safe Recovery**: Manages explicit `Agent → Session → Run` lifecycles over Fastify + SQLite (Drizzle ORM), enforcing at most one active Run per Session (`409 WORKSPACE_BUSY`) while allowing concurrent runs across sessions and safe restart recovery.
- **Strict Side-Effect & Path Safety**: Read-only tools (`read`, `grep`, `find`, `ls`) and mutating/shell tools (`edit`, `write`, `bash`, `powershell`) pass through Keiko's `allow` / `ask` / `deny` policy layer with pre-dispatch intent persistence, approval snapshots, and excluded-root protection.
- **Multi-Provider Models & Interactive Console**: Configure OpenAI (Responses / Chat Completions), Anthropic Messages, or Google Gemini providers in the React 19 + Vite Web Console. Includes `/plan` planning mode, `/compact` context compaction, `@` file references, inline selection quoting, Mermaid rendering, and dark/light themes.
- **Projects, Git Worktrees & Built-in File Editor**: Organize sessions under multi-folder projects, isolate concurrent tasks with Git worktrees, and browse or edit files across workspace roots using the built-in CodeMirror 6 editor with per-file `ETag` optimistic locking.
- **MCP, Skills & Typed Extension Ecosystem**: Connect stdio or Streamable HTTP MCP servers with tool discovery caching, manage reusable Skills, and build standalone Host/Client plugins via [`@keiko/extension-api`](./packages/extension-api) without touching core internals.
- **Flexible Deployment**: Run via the native desktop launcher (macOS menu bar / Windows system tray), install as a self-contained CLI and background service (no local Node.js required), or develop directly from source.

---

## Getting Started

Keiko supports **macOS**, **Windows**, and **Linux (glibc)** on both `x64` and `arm64`. Choose the setup that best fits your workflow:

### Option 1: Desktop App (macOS & Windows)

Download the desktop installer for your platform (no local Node.js or terminal setup required):

- **Global (GitHub Releases)**: download from the [GitHub Releases](https://github.com/newrankcn/keiko/releases) page
- **China mirror (Aliyun OSS)**: `https://niop-github-obj.newrank.cn/keiko/releases/<target>/<version>/<filename>` (check the latest stable `<version>` in `https://niop-github-obj.newrank.cn/keiko/releases/<target>/channels/stable.json`)

| Platform | Target (`<target>`) | Installer (`<filename>`) | How to Install |
| --- | --- | --- | --- |
| macOS (Apple Silicon) | `darwin-arm64` | `Keiko-<version>-darwin-arm64.dmg` | Open the `.dmg` and drag `Keiko.app` into **Applications** |
| macOS (Intel) | `darwin-x64` | `Keiko-<version>-darwin-x64.dmg` | Open the `.dmg` and drag `Keiko.app` into **Applications** |
| Windows (x64) | `win32-x64` | `Keiko-<version>-win32-x64-setup.exe` | Run the per-user installer |
| Windows (ARM64) | `win32-arm64` | `Keiko-<version>-win32-arm64-setup.exe` | Run the per-user installer |

Launch **Keiko** to start the local Gateway automatically and open the Web Console from the menu bar or system tray. You can switch update sources (`GitHub` / `Newrank`) and update the desktop app directly in **Settings → Version & Updates**. (Linux has no desktop installer; use Option 2 below.)

> **Note**: Pre-built desktop installers are currently unsigned. On macOS, if blocked on first launch, allow it via **System Settings → Privacy & Security → Open Anyway** (or run `xattr -dr com.apple.quarantine /Applications/Keiko.app`); on Windows SmartScreen, choose **More info → Run anyway**. See [Gateway Installation & Desktop Guide](./docs/gateway-installation.md) for details.

### Option 2: CLI & Service Installer (No Node.js Required)

Install the self-contained service bundle and `keiko` CLI directly from GitHub Releases or the Aliyun OSS mirror:

**macOS / Linux (glibc)** — run as your normal user (do not wrap the installer with `sudo`):

```sh
# Global (GitHub Releases)
curl -fsSL https://github.com/newrankcn/keiko/releases/download/channels/install.sh | bash

# China mirror (Aliyun OSS end-to-end, no GitHub access required)
curl -fsSL https://niop-github-obj.newrank.cn/keiko/releases/install.sh | bash
```

**Windows (PowerShell 5.1+)**:

```powershell
# Global (GitHub Releases)
irm https://github.com/newrankcn/keiko/releases/download/channels/install.ps1 | iex

# China mirror (Aliyun OSS end-to-end, no GitHub access required)
irm https://niop-github-obj.newrank.cn/keiko/releases/install.ps1 | iex
```

Common service management commands after installation:

```sh
keiko gateway start                # Start the background Gateway service
keiko gateway stop                 # Stop the background Gateway service
keiko gateway restart              # Restart the background Gateway service
keiko gateway status               # Check running status and endpoint
keiko update                       # Update from your configured source and channel
keiko update --source newrankcn    # Switch to the China Aliyun OSS mirror and update
keiko uninstall --json             # Uninstall managed program (keeps user data)
```

For custom data directories, Linux system-scope services, or self-hosted HTTPS mirrors, see [Gateway Installation & Service Management](./docs/gateway-installation.md).

### Option 3: Run From Source (Developers)

#### Prerequisites

- **Node.js**: `>= 24.18.0` (exact baseline in [`.nvmrc`](./.nvmrc))
- **pnpm**: `11.10.0` (do **not** use `npm` or `yarn`)

#### Clone & Start Development Servers

```sh
git clone https://github.com/newrankcn/keiko.git
cd keiko

pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` builds the Gateway, Web Console static bundle, and required workspace dependencies, then launches the development Gateway hosting the Web Console on a single origin:

- **Gateway & Web Console (dev)**: `http://127.0.0.1:16370` (production default: `16369`, override via `PORT`)
- **Gateway Token**: automatically read or generated in dev mode (default `~/.keiko-dev/config/gateway-token`, override via `KEIKO_GATEWAY_TOKEN` or `KEIKO_GATEWAY_TOKEN_FILE`)
- Source edits do not hot-reload while running; stop and re-run `pnpm dev` (then refresh the browser) to apply changes. For standalone Vite frontend dev (`http://127.0.0.1:16270`), run `pnpm --filter @keiko/web dev` separately while Gateway is running.

Press `Ctrl+C` to stop the local development server cleanly.

### First-Run Configuration

Once the Web Console opens:

1. Open **Settings → Model Providers** from the top-right corner.
2. Add a provider (OpenAI Responses / Chat Completions, Anthropic Messages, or Google Gemini) with your Base URL, API Key, and model IDs.
3. Create or select a project folder and start your first Agent session.

For local verification and workspace commands (`pnpm run check`, single-package builds, testing), see the [Contributing Guide](./CONTRIBUTING.md#2-development-setup).

---

## Architecture Overview

```text
  Web Console (apps/web) · Desktop Launcher (apps/desktop) · CLI (keiko) · Extensions
                               │  HTTP / Resumable SSE (@keiko/gateway-client)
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

Workspace dependencies strictly flow one way: `apps/*` → `packages/*` → `packages/protocol` (enforced by `pnpm run check:arch`).

---

## Extensions & Examples

Extend Keiko without modifying core runtime internals by publishing standard ESM npm packages with Host and/or Client entries:

- [Extension Development Guide](./docs/extension-development.md)
- [Extension Reference & APIs](./docs/extensions/README.md)
- [Reference Extension Examples](./examples/extensions/README.md) (`project-tree`, `task-board`, `wish-pool`, `framework-adapters`)

---

## Documentation

Full documentation lives under [`docs/`](./docs/README.md) (currently primarily in Chinese):

| Category | Documents |
| --- | --- |
| **Product & Setup** | [Product Overview & Console Guide](./docs/product/overview.md) · [Configuration Reference](./docs/configuration.md) · [Gateway Installation & Service Management](./docs/gateway-installation.md) |
| **Architecture & APIs** | [Architecture Specification](./docs/architecture/agent-service.md) · [HTTP & SSE API Reference](./docs/reference/http/README.md) · [Database Schema & Migrations](./docs/database-schema.md) |
| **Extensions** | [Extension Development Guide](./docs/extension-development.md) · [Extension Reference](./docs/extensions/README.md) · [Extension Examples](./examples/extensions/README.md) |
| **Build & Project** | [Build & Release Guide](./docs/build-and-release.md) · [Project Roadmap](./docs/project/roadmap.md) · [Changelog](./docs/release/CHANGELOG.md) |

---

## Contributing

Contributions of all kinds — bug reports, documentation, extensions, and core pull requests — are warmly welcome!

- Read the **[Contributing Guide](./CONTRIBUTING.md)** ([简体中文](./CONTRIBUTING.zh-CN.md)) before opening a PR.
- Follow our [Code of Conduct](./CODE_OF_CONDUCT.md) in all community spaces.
- Report security vulnerabilities privately per [SECURITY.md](./SECURITY.md).

---

## License

Keiko is licensed under the [Apache License 2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution details.
