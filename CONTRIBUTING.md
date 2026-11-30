# Contributing to Keiko

English | [简体中文](./CONTRIBUTING.zh-CN.md)

Thank you for your interest in contributing to **Keiko**! Whether you are fixing a bug, improving documentation, building an extension, or proposing a new feature, we welcome your participation.

Please read our [Code of Conduct](./CODE_OF_CONDUCT.md) before participating, and see [SECURITY.md](./SECURITY.md) if you are reporting a security issue.

---

## 1. Ways to Contribute

You can contribute at any level of familiarity with the codebase:

- **Report Bugs & Request Features**: Open a structured [Issue](https://github.com/newrankcn/keiko/issues) with clear reproduction steps or use cases.
- **Improve Documentation**: Fix typos, clarify setup steps, translate docs, or add examples under [`docs/`](./docs/README.md).
- **Build Extensions & Skills (Lowest Friction)**: Many integrations (external platforms, custom UI views, domain workflows) work best as standalone extensions using `@keiko/extension-api` instead of modifying the core runtime. See the [Extension Development Guide](./docs/extension-development.md) and [`examples/extensions/`](./examples/extensions/README.md).
- **Contribute Code**: Fix issues labeled `good first issue` or `help wanted`, improve the Web Console (`apps/web`), or contribute to Gateway / Runtime packages.

---

## 2. Development Setup

### Prerequisites

- **Node.js**: `>= 24.18.0` (exact baseline in [`.nvmrc`](./.nvmrc))
- **pnpm**: `11.10.0` (managed via `packageManager` in [`package.json`](./package.json); do **not** use `npm` or `yarn`)
- **Git**

### Clone, Install & Run

```sh
# 1. Fork the repository on GitHub, then clone your fork
git clone https://github.com/<your-username>/keiko.git
cd keiko

# 2. Install workspace dependencies
pnpm install --frozen-lockfile

# 3. Start Gateway + Web Console in development mode
pnpm dev
```

Development defaults:

- **Gateway (dev)**: `http://127.0.0.1:16370` (override with `PORT`)
- **Web Console (dev)**: `http://127.0.0.1:16270`
- **Gateway Token**: automatically read or generated in dev mode (override with `KEIKO_GATEWAY_TOKEN` or `KEIKO_GATEWAY_TOKEN_FILE`)
- Press `Ctrl+C` to stop all development processes cleanly.

### Building Individual Packages

Workspace packages resolve cross-package imports through `exports` pointing to each package's `dist/` output. After editing code under `packages/*`, rebuild the modified package (or run `pnpm build:source`) before running downstream apps:

```sh
pnpm build:source
# Or build a single package:
pnpm --filter @keiko/protocol build
pnpm --filter @keiko/pi-runtime build
pnpm --filter keiko build
pnpm --filter @keiko/web build
```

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
| `apps/gateway` | Fastify HTTP/SSE server, CLI, Drizzle/SQLite persistence, settings, logging, and instance locking |
| `apps/web` | React 19 + Vite Web Console (`@keiko/web`, builds into `apps/gateway/dist/web/`) |
| `apps/desktop` | Native desktop launcher & guardian (Swift/AppKit for macOS, WinForms for Windows) |
| `examples/extensions` | Reference standalone Host/Client extension examples |
| `docs/` | Architecture specification, HTTP/SSE references, configuration, and extension guides |

For deeper design details, see [`docs/architecture/agent-service.md`](./docs/architecture/agent-service.md) and [`docs/README.md`](./docs/README.md).

---

## 4. Architecture Rules & Coding Standards

Please keep the following invariants intact — violations will fail CI or block PR review:

1. **Unidirectional Dependencies** (enforced by `pnpm run check:arch`):
   `apps/*` → `packages/*` → `packages/protocol`
   No reverse dependencies, no sibling `apps/*` dependencies, and no cycles.
2. **Contract First**: Shared domain types, ports, and Gateway/Extension contracts must live in `packages/protocol`. If you modify `packages/protocol/src/extension/business.ts`, run `pnpm --filter @keiko/protocol build` and commit the updated `packages/protocol/src/extension/operation-schemas.ts`.
3. **Strict TypeScript ESM**:
   - All packages use `"type": "module"` and strict TypeScript (`NodeNext`).
   - Use `.js` extensions on relative ESM imports in backend/package code.
   - Use `import type` for type-only imports (enforced by ESLint).
   - Add concise, meaningful JSDoc/semantic comments on public APIs, core business functions, interfaces, and invariants (purpose, constraints, and error boundaries).
4. **Execution & Safety Invariants**:
   - Pi's default auto-wired tools and working-directory extensions remain disabled; all side-effecting tools must pass through Keiko's `allow` / `ask` / `deny` policy and persist intent before dispatch.
   - At most one unfinished Run per Session (enforced by SQLite partial unique index, returning `409 WORKSPACE_BUSY`).
   - Tool calls execute only after a complete model response is committed — never from malformed or interrupted streams.
5. **Configuration & Database Sync**:
   - Changing configuration keys, defaults, validation, or reload behavior requires updating [`docs/configuration.md`](./docs/configuration.md).
   - Changing SQLite tables or indexes requires Drizzle SQL migrations (`pnpm --filter keiko db:generate:global` / `db:generate:agent` / `db:generate:telemetry`) that preserve existing user data along the upgrade chain. See [`docs/database-schema.md`](./docs/database-schema.md).
6. **Release & Version Boundaries**:
   - Do **not** bump package versions, edit release changelog entries under released tags, or touch release artifacts in feature/bugfix PRs.

---

## 5. Contribution Workflow

### Discuss Large Changes First

- **Small fixes** (typos, docs, clear localized bug fixes): Feel free to open a PR directly.
- **Non-trivial changes** (new features, `packages/protocol` contract changes, SQLite schema changes, runtime/approval behavior changes): Open a Feature Request Issue or Discussion first to align on design before writing code.

### Branch & Commit Conventions

1. Create a focused branch from `main`:
   ```sh
   git checkout -b feat/my-feature
   # or fix/session-recovery-edge-case, docs/extension-guide
   ```
2. Follow [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles (validated automatically in CI):
   - Format: `<type>(<optional-scope>): <summary>`
   - Allowed types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
   - Examples:
     - `feat(gateway): add optimistic concurrency check for projects`
     - `fix(workspace): reject symlink escape under excluded roots`
     - `docs(extensions): clarify client panel disposal lifecycle`

### Mandatory Local Acceptance Gate

Before opening or updating a PR, run the unified acceptance check locally (this runs the exact same pipeline as GitHub Actions CI):

```sh
pnpm run check
```

`pnpm run check` executes four stages in sequence:

| Command | Purpose |
| --- | --- |
| `pnpm run check:arch` | Verifies unidirectional dependencies, license/release manifest consistency, and repository hygiene |
| `pnpm run build:source` | Compiles all workspace packages in topological order (`tsc`, protocol schema generation, Web Vite build) |
| `pnpm run lint` | Runs ESLint v9 across TypeScript and React sources |
| `pnpm run test` | Runs Vitest unit tests (`packages/*/tests/**/*.test.ts`, `apps/*/tests/**/*.test.ts`) |

#### Adding Unit Tests

Place unit tests in a sibling `tests/` directory (e.g., `packages/<pkg>/tests/*.test.ts` or `apps/<app>/tests/*.test.ts`) rather than inside `src/`, so compiled `dist/` publish artifacts remain clean. Use `pnpm run test:watch` for interactive local development.

### Submitting a Pull Request

1. Push your branch to your fork and open a PR against `main`.
2. Fill out the PR template completely (summary, linked issue, verification steps, checklist).
3. Keep each PR focused on a single logical change to make review fast and reliable.
4. Ensure all CI checks (`CI` and `PR Title Check`) pass before requesting review.
5. Maintainers review PRs for correctness, architecture alignment, and test coverage, and merge using **Squash & Merge**.

---

## 6. Contributing Extensions & Skills

If you want to integrate Keiko with external services, issue trackers, chat platforms, or custom UI panels:

- Start with [`docs/extension-development.md`](./docs/extension-development.md) and [`docs/extensions/README.md`](./docs/extensions/README.md).
- Inspect working references under [`examples/extensions/`](./examples/extensions/README.md).
- Publish your extension as an independent ESM npm package (`@your-scope/keiko-extension-*`) or share it in GitHub Discussions.

---

## 7. Getting Help

- **Questions & Ideas**: [GitHub Discussions](https://github.com/newrankcn/keiko/discussions)
- **Bugs & Proposals**: [GitHub Issues](https://github.com/newrankcn/keiko/issues)
- **Security Issues**: Follow [`SECURITY.md`](./SECURITY.md) (do not open a public issue)
- **License**: By contributing to Keiko, you agree that your contributions will be licensed under the [Apache License 2.0](./LICENSE).
