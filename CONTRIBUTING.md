# Contributing to Keiko

English | [简体中文](./CONTRIBUTING.zh-CN.md)

Thank you for your interest in contributing to **Keiko**! Whether you are reporting a bug, improving documentation, building an extension, or submitting a core pull request, we welcome your help.

Please read our [Code of Conduct](./CODE_OF_CONDUCT.md) before participating, and follow [SECURITY.md](./SECURITY.md) if you discover a security vulnerability.

**Contents**: [1. Ways to Contribute](#1-ways-to-contribute) · [2. Development Setup](#2-development-setup) · [3. Repository Map](#3-repository-map) · [4. Architecture & Standards](#4-architecture-rules--coding-standards) · [5. Workflow & CI](#5-contribution-workflow--ci-checks) · [6. Extensions & Skills](#6-contributing-extensions--skills) · [7. Getting Help](#7-getting-help--license)

---

## 1. Ways to Contribute

You can contribute regardless of how familiar you are with the codebase:

- **Report Bugs & Request Features**: Open a structured [GitHub Issue](https://github.com/newrankcn/keiko/issues) with clear reproduction steps or concrete use cases.
- **Improve Documentation**: Fix typos, clarify setup steps, translate docs, or expand guides under [`docs/`](./docs/README.md).
- **Build Extensions & Skills (Lowest Friction)**: External platform integrations, custom UI panels, and domain workflows belong in standalone extensions built with `@keiko/extension-api` rather than modifying the core runtime. See the [Extension Development Guide](./docs/extension-development.md) and [`examples/extensions/`](./examples/extensions/README.md).
- **Contribute Core Code**: Pick up issues labeled `good first issue` or `help wanted`, improve the Web Console (`apps/web`), or contribute to Gateway and Runtime packages.

---

## 2. Development Setup

### Prerequisites

- **Node.js**: `>= 24.18.0` (exact baseline in [`.nvmrc`](./.nvmrc))
- **pnpm**: `11.10.0` (pinned via `packageManager` in [`package.json`](./package.json); run `corepack enable` if needed, and do **not** use `npm` or `yarn`)
- **Git**

### Fork, Clone & Run Locally

```sh
# 1. Fork the repository on GitHub, then clone your fork
git clone https://github.com/<your-username>/keiko.git
cd keiko

# 2. Install workspace dependencies
pnpm install --frozen-lockfile

# 3. Build Gateway + Web Console and start the development Gateway
pnpm dev
```

Development defaults:

- **Gateway & Web Console (dev)**: `http://127.0.0.1:16370` (override with `PORT`; serves built static assets from `apps/gateway/dist/web` without live reload)
- **Gateway Token**: automatically read or generated in dev mode (default `~/.keiko-dev/config/gateway-token`, override with `KEIKO_GATEWAY_TOKEN` or `KEIKO_GATEWAY_TOKEN_FILE`)
- Press `Ctrl+C` to stop the development server cleanly; re-run `pnpm dev` and refresh the browser to load code changes. Run `pnpm --filter @keiko/web dev` (`http://127.0.0.1:16270`) separately if you need the Vite dev server.

### Common Development Commands

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Build Gateway, Web Console static bundle, and dependencies, then start the development Gateway (`16370`) |
| `pnpm build:source` | Compile all workspace packages in topological order |
| `pnpm --filter <pkg> build` | Rebuild a single package (e.g. `@keiko/protocol`, `@keiko/pi-runtime`, `keiko`, `@keiko/web`) |
| `pnpm run check` | Run the full local acceptance gate (`check:arch` + `build:source` + `lint` + `test`) |
| `pnpm run lint` | Run ESLint v9 across TypeScript and React sources |
| `pnpm run test` | Run the full Vitest unit test suite |
| `pnpm run test -- <path>` | Run a specific test file (e.g. `pnpm run test -- packages/workspace/tests/...`) |
| `pnpm run test:watch` | Run Vitest in interactive watch mode |

> **Important (Cross-Package Imports)**: Workspace packages resolve cross-package imports via `exports` pointing to each package's `dist/` output. After modifying code under `packages/*`, rebuild the modified package (or run `pnpm build:source`) before running downstream apps or tests.

---

## 3. Repository Map

| Path | Responsibility |
| --- | --- |
| `packages/protocol` | Single source of truth for domain models, service ports, and Gateway/Extension contracts |
| `packages/pi-runtime` | Pi `AgentSession` integration, native model/tool assembly, permission policy enforcement, event projection, and crash recovery |
| `packages/mcp-runtime` | MCP server integration (stdio & Streamable HTTP), tool discovery cache, and scoped tool execution |
| `packages/workspace` | Working directory normalization, Git worktrees, and resource authorization snapshot validation |
| `packages/extension-api` | Public TypeScript declarations for Host and Client extensions |
| `packages/extension-runtime` | Trusted extension activation, scoped lifecycle, Cordis context, and IPC bridge |
| `packages/gateway-client` | Typed HTTP/SSE client and credential provider boundary |
| `packages/testkit` | Deterministic test doubles |
| `packages/*-config` | Shared workspace configs (`eslint-config`, `typescript-config`, `vitest-config`) |
| `apps/gateway` | Fastify HTTP/SSE server, CLI, Drizzle/SQLite persistence, settings, logging, and instance locking |
| `apps/web` | React 19 + Vite Web Console (`@keiko/web`, builds into `apps/gateway/dist/web/`) |
| `apps/desktop` | Native desktop launcher & guardian (Swift/AppKit for macOS, WinForms for Windows) |
| `examples/extensions` | Reference standalone Host/Client extension examples |
| `scripts/` | CI architecture checks (`scripts/ci`), installers (`scripts/distribution`), and build/release tooling (`scripts/release`) |
| `docs/` | Architecture specification, HTTP/SSE references, configuration, database schema, and extension guides |

For deeper design details, see [`docs/architecture/agent-service.md`](./docs/architecture/agent-service.md), [`docs/coding-guidelines.md`](./docs/coding-guidelines.md), and [`docs/README.md`](./docs/README.md).

---

## 4. Architecture Rules & Coding Standards

Please keep these invariants intact — violations will fail CI or block PR review:

1. **Unidirectional Dependencies** (enforced by `pnpm run check:arch`):
   `apps/*` → `packages/*` → `packages/protocol`
   No reverse dependencies, no sibling `apps/*` dependencies, and no package-level cycles.
2. **Contract First & Generated Schemas**:
   - Shared domain types, ports, and Gateway/Extension contracts must live in `packages/protocol`.
   - If you modify `packages/protocol/src/extension/business.ts`, run `pnpm --filter @keiko/protocol build` and commit the regenerated `packages/protocol/src/extension/operation-schemas.ts` (verified automatically by CI). If extension reference docs are affected, also run `pnpm --filter @keiko/protocol docs:extension`.
3. **Strict TypeScript ESM**:
   - All packages use `"type": "module"` and strict TypeScript (`NodeNext`).
   - Include `.js` extensions on relative ESM imports in backend and `packages/*` source files.
   - Use `import type` for type-only imports (enforced by ESLint).
   - Add concise, meaningful comments on public APIs, core business functions, interfaces, and invariants (purpose, constraints, and error boundaries).
4. **Execution & Safety Invariants**:
   - Pi's default auto-wired tools and working-directory extensions remain disabled; all side-effecting tools must pass through Keiko's `allow` / `ask` / `deny` policy and persist intent before dispatch.
   - At most one unfinished Run per Session (enforced by SQLite partial unique index, returning `409 WORKSPACE_BUSY`).
   - Tool calls execute only after a complete model response is committed — never from malformed JSON or interrupted streams.
   - Record unavailable model token usage as `null` rather than `0`, and use stable error codes (`MODEL_EMPTY_RESPONSE`, `TOOL_TIMEOUT`, `TOOL_SKIPPED`, etc.).
5. **Configuration & Database Sync**:
   - Changing configuration keys, defaults, validation, or reload behavior requires updating [`docs/configuration.md`](./docs/configuration.md).
   - Changing SQLite tables or indexes requires Drizzle SQL migrations (`pnpm --filter keiko db:generate:global` / `db:generate:agent` / `db:generate:telemetry`) that preserve existing user data along the upgrade chain. Enforce business ownership and state rules in storage-layer transactions rather than SQLite triggers. See [`docs/database-schema.md`](./docs/database-schema.md).
6. **Release, License & Repository Hygiene**:
   - Do **not** bump package versions, edit released changelog entries, or commit release artifacts in feature/bugfix PRs.
   - Keep `Apache-2.0` license metadata consistent across all workspace `package.json` manifests, and never commit private registry URLs or auth tokens in a root `.npmrc` (use your local `~/.npmrc` instead).

---

## 5. Contribution Workflow & CI Checks

### Discuss Large Changes First

- **Small fixes** (typos, docs, localized bug fixes): Feel free to open a PR directly.
- **Non-trivial changes** (new features, `packages/protocol` contract changes, SQLite schema changes, runtime/approval behavior changes): Open a Feature Request Issue or Discussion first to align on design before writing code.

### Branch & Commit Conventions

1. The repository follows a three-branch workflow: **`main`** (stable releases), **`alpha`** (prerelease packages), and **`dev`** (daily integration). Both `alpha` and `main` allow direct merges from other branches when needed. For regular features, refactors, docs, and fixes, branch from `dev`:
   ```sh
   git checkout dev
   git checkout -b feat/my-feature
   # or fix/session-recovery-edge-case, docs/extension-guide
   ```
   Do not bump package versions or create release tags on feature branches; delete feature branches once merged.
2. Follow [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles:
   - Format: `<type>(<optional-scope>): <summary>` (add `!` before `:` for breaking changes)
   - Allowed types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
   - Examples:
     - `feat(gateway): add optimistic concurrency check for projects`
     - `fix(workspace): reject symlink escape under excluded roots`
     - `docs(extensions): clarify client panel disposal lifecycle`
   - GitHub Actions automatically validates PR titles (`PR Title Check`) and applies labels based on the commit prefix (`PR Auto Labeler`, including `breaking-change` for `!`).

### Mandatory Local Acceptance Gate

Before opening or updating a PR, run the unified acceptance gate locally:

```sh
pnpm run check
```

`pnpm run check` executes four stages in sequence:

| Command | Purpose |
| --- | --- |
| `pnpm run check:arch` | Verifies unidirectional dependencies, no cycles, `Apache-2.0` license & release manifest alignment, and clean `.npmrc` hygiene |
| `pnpm run build:source` | Compiles all workspace packages in topological order (`tsc`, protocol schema generation, Web Vite build) |
| `pnpm run lint` | Runs ESLint v9 across TypeScript and React sources |
| `pnpm run test` | Runs Vitest unit tests (`packages/*/tests/**/*.test.ts`, `apps/*/tests/**/*.test.ts`) |

GitHub Actions (`CI`) runs `pnpm run check` and additionally verifies `git diff --exit-code packages/protocol/src/extension/operation-schemas.ts` to ensure generated schemas are committed. Both PR and pre-release checks run the `find` integration test with the same version and verified ripgrep archive used by the full service bundle, not the runner's system version. To run it locally, set `KEIKO_RG_PATH` to the absolute path of the bundled or managed `rg`; otherwise, only this integration test is skipped.

#### Unit Test Placement

Place unit tests in a sibling `tests/` directory (e.g. `packages/<pkg>/tests/*.test.ts` or `apps/<app>/tests/*.test.ts`) rather than inside `src/`, so compiled `dist/` publish artifacts stay clean.

### Submitting a Pull Request

1. Push your branch to your fork and open a PR against `dev` (or directly against `alpha` / `main` when merging into those release branches).
2. Complete the [PR template](./.github/PULL_REQUEST_TEMPLATE.md) (summary, related issue, verification steps, checklist).
3. Keep each PR focused on a single logical change to keep review fast and thorough.
4. Ensure all CI checks (`CI` on `main`/`alpha`/`dev` and `PR Title Check`) pass before requesting review.
5. Regular `feat/*` and `fix/*` PRs are merged into `dev` via **Squash & Merge** and deleted afterward. When merging between the long-lived branches (`dev`, `alpha`, and `main`)—including promoting changes or syncing release commits back—use a **regular merge commit or fast-forward** (never squash) so they retain shared ancestry.

> **Using Coding Agents**: If you use an AI coding assistant on this repository, please follow the repository constraints and execution boundaries documented in [`AGENTS.md`](./AGENTS.md).

---

## 6. Contributing Extensions & Skills

If you want to integrate Keiko with external services, issue trackers, chat platforms, or custom UI panels:

- Start with [`docs/extension-development.md`](./docs/extension-development.md) and [`docs/extensions/README.md`](./docs/extensions/README.md).
- Inspect working references under [`examples/extensions/`](./examples/extensions/README.md).
- Publish your extension as an independent ESM npm package (e.g. `@your-scope/keiko-extension-*`) and share it in GitHub Discussions.

---

## 7. Getting Help & License

- **Questions & Ideas**: [GitHub Discussions](https://github.com/newrankcn/keiko/discussions)
- **Bugs & Feature Requests**: [GitHub Issues](https://github.com/newrankcn/keiko/issues)
- **Security Issues**: Follow [`SECURITY.md`](./SECURITY.md) (do not open a public issue)
- **Code of Conduct**: Follow [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)
- **License**: By contributing to Keiko, you agree that your contributions will be licensed under the [Apache License 2.0](./LICENSE).
