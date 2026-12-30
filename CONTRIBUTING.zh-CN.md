# 参与 Keiko 贡献指南

[English](./CONTRIBUTING.md) | 简体中文

感谢你关注并参与 **Keiko** 开源项目！无论是反馈 Bug、完善文档、编写扩展插件，还是贡献核心代码，我们都非常欢迎。

参与社区协作前，请先阅读 [行为准则 (Code of Conduct)](./CODE_OF_CONDUCT.md)；如发现安全漏洞，请按 [安全政策 (SECURITY.md)](./SECURITY.md) 私密上报。

**目录**：[1. 参与方式](#1-参与方式) · [2. 开发环境](#2-本地开发环境搭建) · [3. 目录速览](#3-代码库目录速览) · [4. 架构与规范](#4-架构红线与编码规范) · [5. 流程与 CI](#5-标准贡献流程与-ci-校验) · [6. 扩展与技能](#6-贡献扩展插件与技能) · [7. 帮助与协议](#7-获取帮助与开源协议)

---

## 1. 参与方式

无论你对代码库熟悉程度如何，都有合适的切入点：

- **反馈问题与需求**：通过结构化 [GitHub Issue](https://github.com/newrankcn/keiko/issues) 反馈缺陷（附复现步骤）或提出改进建议。
- **完善文档与翻译**：修正错别字、补充操作说明、完善中英文文档或示例，入口见 [`docs/`](./docs/README.md)。
- **开发扩展插件与技能（推荐，门槛最低）**：对接外部平台、定制控制台面板或业务流程，优先推荐基于 `@keiko/extension-api` 开发独立扩展，而无需修改核心运行时。详见 [插件开发指南](./docs/extension-development.md) 与 [`examples/extensions/`](./examples/extensions/README.md)。
- **贡献核心源码**：认领带 `good first issue` / `help wanted` 标签的 Issue，改进 Web 控制台（`apps/web`）或 Gateway / Runtime 核心模块。

---

## 2. 本地开发环境搭建

### 环境要求

- **Node.js**：`>= 24.18.0`（精确基线见 [`.nvmrc`](./.nvmrc)）
- **pnpm**：`11.10.0`（通过 [`package.json`](./package.json) 的 `packageManager` 固定；需要时可执行 `corepack enable`，请勿使用 `npm` 或 `yarn`）
- **Git**

### Fork、克隆并本地启动

```sh
# 1. 在 GitHub 上 Fork 本仓库，然后克隆你的 Fork
git clone https://github.com/<your-username>/keiko.git
cd keiko

# 2. 安装工作区依赖
pnpm install --frozen-lockfile

# 3. 构建 Gateway 与 Web 静态产物并启动开发模式 Gateway
pnpm dev
```

开发环境默认约定：

- **Gateway 与 Web 控制台开发地址**：`http://127.0.0.1:16370`（可通过 `PORT` 覆盖；直接托管 `apps/gateway/dist/web` 静态产物，运行期间不动态加载源码改动）
- **Gateway Token**：开发模式自动读取或生成（默认路径 `~/.keiko-dev/config/gateway-token`，可通过 `KEIKO_GATEWAY_TOKEN` 或 `KEIKO_GATEWAY_TOKEN_FILE` 覆盖）
- 按 `Ctrl+C` 优雅停止开发服务；修改源码后重新执行 `pnpm dev` 并手动刷新浏览器生效。如需前端 Vite 开发服务（`http://127.0.0.1:16270`），可另行执行 `pnpm --filter @keiko/web dev`。

### 常用研发命令

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 构建 Gateway、Web 静态产物及工作区依赖，并前台启动开发模式 Gateway（`16370`） |
| `pnpm build:source` | 按拓扑顺序全量编译所有工作区包 |
| `pnpm --filter <pkg> build` | 编译单个包（如 `@keiko/protocol`、`@keiko/pi-runtime`、`keiko`、`@keiko/web`） |
| `pnpm run check` | 运行本地全套验收门禁（`check:arch` + `build:source` + `lint` + `test`） |
| `pnpm run lint` | 运行全仓 ESLint v9 静态代码检查 |
| `pnpm run test` | 运行全量 Vitest 单元测试 |
| `pnpm run test -- <path>` | 运行指定测试文件（如 `pnpm run test -- packages/workspace/tests/...`） |
| `pnpm run test:watch` | 以监听模式运行 Vitest 单元测试 |

> **注意（跨包导入产物）**：工作区跨包导入通过 `package.json` 的 `exports` 指向各包 `dist/` 产物。修改 `packages/*` 后，运行下游应用或测试前须先重新编译对应依赖包（或执行 `pnpm build:source`）。

---

## 3. 代码库目录速览

| 路径 | 职责 |
| --- | --- |
| `packages/protocol` | 领域模型、服务端口、Gateway 与 Extension 协议的唯一真相源 |
| `packages/pi-runtime` | Pi `AgentSession` 集成、原生模型/工具装配、工具策略审批、事件投影与崩溃恢复 |
| `packages/mcp-runtime` | MCP Server 集成（stdio / Streamable HTTP）、工具发现缓存与受控执行 |
| `packages/workspace` | 工作目录规范化、Git 工作树与资源授权快照校验 |
| `packages/extension-api` | 面向外部扩展开发者的 Host / Client 公开类型声明包 |
| `packages/extension-runtime` | 受信扩展生命周期、作用域管理、Cordis 上下文与 IPC 桥接 |
| `packages/gateway-client` | 类型化 Gateway HTTP/SSE 客户端与凭据提供器边界 |
| `packages/testkit` | 确定性测试替身 |
| `packages/*-config` | 工作区共享工程配置包（`eslint-config`、`typescript-config`、`vitest-config`） |
| `apps/gateway` | Fastify HTTP/SSE 网关、CLI、Drizzle/SQLite 持久化、配置、日志与实例锁 |
| `apps/web` | React 19 + Vite Web 控制台（`@keiko/web`，构建输出到 `apps/gateway/dist/web/`） |
| `apps/desktop` | 原生桌面启动宿主与 guardian（macOS Swift/AppKit、Windows WinForms） |
| `examples/extensions` | 官方独立 Host / Client 扩展参考源码 |
| `scripts/` | CI 架构校验（`scripts/ci`）、安装脚本（`scripts/distribution`）及构建发布脚本（`scripts/release`） |
| `docs/` | 架构规格、HTTP/SSE 接口参考、配置参考、数据库模式与扩展开发文档 |

更深入的设计与编码细则见 [`docs/architecture/agent-service.md`](./docs/architecture/agent-service.md)、[`docs/coding-guidelines.md`](./docs/coding-guidelines.md) 与 [`docs/README.md`](./docs/README.md)。

---

## 4. 架构红线与编码规范

提交代码前请务必确认遵守以下硬性约束（违反将导致 CI 失败或评审退回）：

1. **严格单向依赖**（由 `pnpm run check:arch` 自动校验）：
   `apps/*` → `packages/*` → `packages/protocol`
   严禁反向依赖、应用层同级互赖或包级循环依赖。
2. **契约优先与派生产物同步**：
   - 共享领域模型、服务端口与网关/扩展契约统一维护在 `packages/protocol`。
   - 若修改了 `packages/protocol/src/extension/business.ts`，须运行 `pnpm --filter @keiko/protocol build` 并一并提交重新生成的 `packages/protocol/src/extension/operation-schemas.ts`（CI 会自动校验其无未提交差异）。若影响扩展参考文档，可同步执行 `pnpm --filter @keiko/protocol docs:extension`。
3. **严格 TypeScript ESM**：
   - 全仓采用 `"type": "module"` 与严格 TypeScript（`NodeNext`）。
   - 服务端及各 `packages/*` 内相对导入必须携带 `.js` 后缀。
   - 纯类型导入必须使用 `import type`（由 ESLint 强制校验）。
   - 公开 API、核心业务函数、接口与关键不变量须补充清晰简洁的语义注释（说明目的、约束与异常边界）。
4. **执行与安全不变量**：
   - Pi 默认工具自动装配与工作目录扩展保持关闭；所有副作用工具在分发前必须经 Keiko 权限策略（`allow` / `ask` / `deny`）判断并持久化意图。
   - 同一 Session 同时最多一个未结束 Run（由 SQLite 条件唯一索引保证，冲突返回 `409 WORKSPACE_BUSY`）。
   - 仅当模型整轮响应完整提交后才可执行工具调用，未闭合 JSON 或流中断不得触发工具。
   - 模型用量不可获得时记录 `null` 而非 `0`，并使用稳定错误码（如 `MODEL_EMPTY_RESPONSE`、`TOOL_TIMEOUT`、`TOOL_SKIPPED`）。
5. **配置与数据库变更同步**：
   - 改动配置字段、默认值、校验或生效方式时，必须同步更新 [`docs/configuration.md`](./docs/configuration.md)。
   - 改动 SQLite 表结构或索引时，必须使用 Drizzle 生成并审查 SQL 迁移（`pnpm --filter keiko db:generate:global` / `db:generate:agent` / `db:generate:telemetry`），确保沿迁移链稳定升级且不破坏存量用户数据；业务归属与状态规则在存储层事务内校验，不使用数据库触发器。详见 [`docs/database-schema.md`](./docs/database-schema.md)。
6. **版本、许可与仓库卫生**：
   - 普通功能或修复 PR 请勿擅自修改包版本号、已发布版本的变更日志或提交发布产物。
   - 保持全部工作区包 `package.json` 的 `Apache-2.0` 许可声明一致；禁止在仓库根 `.npmrc` 中提交私有源地址或认证凭据（请改用本机 `~/.npmrc`）。

---

## 5. 标准贡献流程与 CI 校验

### 改动前先沟通（按规模分级）

- **小改动**（错别字、文档修正、边界清晰的局部 Bug 修复）：可直接发起 PR。
- **中大型改动**（新增特性、修改 `packages/protocol` 契约、变更 SQLite 表结构、调整核心状态机或审批语义）：请先提交 Feature Request Issue 或在 Discussion 中讨论方案，达成一致后再编码，避免返工。

### 分支与提交规范

1. 仓库采用 **`main`（稳定正式版）+ `alpha`（预发布包）+ `dev`（日常集成）** 三分支模型，`alpha` 与 `main` 均支持其他分支直接合并进入。常规功能、重构、文档与非紧急修复通常从 `dev` 切出职责单一的短生命周期分支：
   ```sh
   git checkout dev
   git checkout -b feat/my-feature
   # 或 fix/session-recovery-edge-case、docs/extension-guide
   ```
   请勿在特性分支上修改包版本号或打发布 tag，合并完成后及时清理特性分支。
2. Commit 信息与 PR 标题遵循 [Conventional Commits](https://www.conventionalcommits.org/)：
   - 格式：`<type>(<可选 scope>): <简明描述>`（破坏性变更在 `:` 前加 `!`）
   - 允许的 `type`：`feat`、`fix`、`docs`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`revert`
   - 示例：
     - `feat(gateway): 增加项目资源的乐观锁版本校验`
     - `fix(workspace): 阻止排除根目录下的符号链接逃逸`
     - `docs(extensions): 补充 Client 面板卸载清理说明`
   - GitHub Actions 会自动校验 PR 标题格式（`PR Title Check`），并根据标题前缀自动打标（`PR Auto Labeler`，带 `!` 时自动添加 `breaking-change` 标签）。

### 本地一次性验收门禁（PR 必过）

发起或更新 PR 前，请在根目录执行统一验收命令：

```sh
pnpm run check
```

该命令按顺序执行以下 4 项检查：

| 命令 | 检查内容 |
| --- | --- |
| `pnpm run check:arch` | 校验单向依赖与无循环依赖、`Apache-2.0` 许可与发布包清单一致性、根 `.npmrc` 脱敏规范 |
| `pnpm run build:source` | 按拓扑顺序全量编译所有工作区包（含 `tsc`、协议 Schema 生成与 Web Vite 构建） |
| `pnpm run lint` | 运行全仓 ESLint v9 静态代码与 React Hooks 检查 |
| `pnpm run test` | 运行 Vitest 单元测试（`packages/*/tests/**/*.test.ts`、`apps/*/tests/**/*.test.ts`） |

GitHub Actions（`CI`）在执行 `pnpm run check` 后，还会额外检查 `git diff --exit-code packages/protocol/src/extension/operation-schemas.ts`，确保自动生成的扩展操作 Schema 已提交。PR 检查和发布前检查均使用与完整服务包同版本、同归档校验的 `rg` 运行 `find` 集成用例，不依赖 runner 的系统版本。本地若要运行此用例，请将 `KEIKO_RG_PATH` 指向随包或受管 `rg` 的绝对路径；未设置时仅跳过此集成用例。

#### 单元测试存放约定

单元测试统一放在各子包独立的 `tests/` 目录（如 `packages/<pkg>/tests/*.test.ts` 或 `apps/<app>/tests/*.test.ts`），不要放入 `src/`，以保持编译产物 `dist/` 与 npm 发布包纯净。

### 发起 Pull Request 与评审

1. 将分支推送到你的 Fork，并向主仓 `dev` 分支发起 PR（需直接合入发布分支时，也可面向 `alpha` 或 `main` 发起 PR）。
2. 完整填写 [PR 模板](./.github/PULL_REQUEST_TEMPLATE.md)（变更说明、关联 Issue、验证步骤与自检清单）。
3. 保持每个 PR 聚焦单一逻辑主题，减少无关文件改动，便于快速 Review。
4. 确认 GitHub Actions 的 `CI`（覆盖 `main`、`alpha` 与 `dev`）与 `PR Title Check` 全部通过后再请求评审。
5. 常规 `feat/*` / `fix/*` PR 评审通过后采用 **Squash & Merge** 合入 `dev` 并删除源分支；维护者在 `dev`、`alpha`、`main` 等常驻分支之间互合（包括发版晋级与发布后回合）时须使用 **普通 Merge / Fast-Forward**（禁止 Squash），以保持常驻分支共同祖先不发生历史分叉。

> **使用编码 Agent 协作**：若你使用 AI 编码助手参与开发，请确保遵循仓库根目录 [`AGENTS.md`](./AGENTS.md) 中的架构约束与执行边界。

---

## 6. 贡献扩展插件与技能

如果你想将 Keiko 对接到外部协作平台、消息渠道或新增自定义业务视图：

- 推荐从 [`docs/extension-development.md`](./docs/extension-development.md) 与 [`docs/extensions/README.md`](./docs/extensions/README.md) 入手。
- 可参考 [`examples/extensions/`](./examples/extensions/README.md) 中的完整示例。
- 欢迎将扩展以独立 ESM npm 包（如 `@your-scope/keiko-extension-*`）形式发布，并在 GitHub Discussions 中向社区分享。

---

## 7. 获取帮助与开源协议

- **问题讨论与交流**：[GitHub Discussions](https://github.com/newrankcn/keiko/discussions)
- **缺陷与需求追踪**：[GitHub Issues](https://github.com/newrankcn/keiko/issues)
- **安全漏洞上报**：请遵循 [`SECURITY.md`](./SECURITY.md)（勿在公开 Issue 中披露）
- **社区行为准则**：请遵守 [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)
- **开源协议**：向 Keiko 提交贡献即表示你同意你的贡献按照 [Apache License 2.0](./LICENSE) 授权。
