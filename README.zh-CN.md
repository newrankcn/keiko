# Keiko

[English](./README.md) | 简体中文

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.18.0-339933.svg)](./.nvmrc)
[![pnpm](https://img.shields.io/badge/pnpm-11.10.0-F69220.svg)](./package.json)

**Keiko** 是一个本地优先的 AI Agent 服务与控制系统，面向本地编码与自动化任务场景。它以 Pi `AgentSession` 为唯一执行内核，结合人在回路的副作用工具审批、SQLite 持久化与断点恢复、可续读 SSE 流式事件、MCP 工具集成以及类型化的 Host/Client 扩展体系，提供可控、可审计的本地 Agent 运行体验。

---

## 核心特性

- **确定性本地执行与崩溃恢复**：围绕 `Agent → Session → Run` 模型构建，基于 Fastify 与 SQLite（Drizzle ORM）持久化状态，支持中断安全恢复。
- **严格的副作用与路径安全边界**：只读工具（`read`、`grep`、`find`、`ls`）与写入/命令工具（`edit`、`write`、`bash`、`powershell`）统一经过 Keiko 权限策略层（`allow` / `ask` / `deny`），分发前持久化意图并校验工作区授权快照与宿主敏感目录排除。
- **多 Agent、项目归组与 Git 工作树**：支持多个独立 Agent 路由、项目多文件夹管理与 Git Worktree 隔离；同一 Session 同时最多一个未结束 Run（冲突返回 `409 WORKSPACE_BUSY`），不同 Session 可并发运行。
- **MCP、Skills 与扩展生态**：原生集成 stdio / Streamable HTTP MCP Server（带工具发现缓存与按需激活），支持可复用 Skill 管理与基于 [`@keiko/extension-api`](./packages/extension-api) 的独立 Host/Client 扩展开发。
- **Web 控制台与 CLI 服务管理**：内置 React 19 + Vite 控制台（支持 `/` 斜杠命令、`@` 文件引用、Mermaid 图表渲染、审批交互与明暗主题），提供 `keiko` CLI 服务托管命令及原生桌面启动器源码。

---

## 架构概览

```text
  Web 控制台 (apps/web)   ·   CLI (keiko)   ·   外部扩展 (Extensions)
                              │  HTTP / 可续读 SSE
                              ▼
             Gateway 服务 (apps/gateway · Fastify + SQLite)
        ┌──────────────┬───────────────┬──────────────────┐
        ▼              ▼               ▼                  ▼
   pi-runtime     mcp-runtime     workspace        extension-runtime
        └──────────────┴───────────────┴──────────────────┘
                              │  领域与协议唯一真相源
                              ▼
                     @keiko/protocol
```

工作区严格保持单向依赖：`apps/*` → `packages/*` → `packages/protocol`。

---

## 快速开始（从源码运行）

### 环境要求

- **Node.js**：`>= 24.18.0`（见 [`.nvmrc`](./.nvmrc)）
- **pnpm**：`11.10.0`（请勿使用 `npm` 或 `yarn`）

### 启动本地开发环境

```sh
git clone https://github.com/newrankcn/keiko.git
cd keiko

pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 会先构建 Gateway、Gateway Client 及相关依赖包，然后并行启动 Gateway 与 Web 开发服务：

- **Gateway 开发端口**：`http://127.0.0.1:16370`（生产默认 `16369`，可通过 `PORT` 覆盖）
- **Web 控制台开发端口**：`http://127.0.0.1:16270`
- **Gateway Token**：开发模式自动读取或生成（默认路径 `~/.keiko/config/gateway-token`，可通过 `KEIKO_GATEWAY_TOKEN` 或 `KEIKO_GATEWAY_TOKEN_FILE` 覆盖）

按 `Ctrl+C` 即可优雅停止全部本地开发进程。

### 常用研发命令

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 构建依赖并并行启动 Gateway 与 Web 开发服务 |
| `pnpm build:source` | 按拓扑顺序全量编译所有工作区包源码 |
| `pnpm run check` | 运行全套验收门禁（`check:arch` + `build:source` + `lint` + `test`） |
| `pnpm run lint` | 运行全仓 ESLint 静态检查 |
| `pnpm run test` | 运行 Vitest 单元测试 |
| `pnpm --filter keiko build` | 编译单个包（修改 `packages/*` 后须先重新编译再运行下游包） |

服务安装、完整打包与分发说明请查阅 [Gateway 安装与服务管理](./docs/gateway-installation.md) 与 [构建与发布](./docs/build-and-release.md)。

---

## 扩展开发与示例

无需修改 Keiko 核心源码，即可通过标准 ESM npm 包提供后台 Host 能力或控制台 Client 面板：

- [Keiko 插件开发指南](./docs/extension-development.md)
- [扩展开发参考与 API 文档](./docs/extensions/README.md)
- [官方扩展源码示例](./examples/extensions/README.md)（`project-tree`、`task-board`、`wish-pool`、`framework-adapters`）

---

## 文档导航

完整技术文档位于 [`docs/`](./docs/README.md)：

- [产品功能全景与控制台指南](./docs/product/overview.md)
- [架构设计规格书](./docs/architecture/agent-service.md)
- [Gateway 配置参考](./docs/configuration.md)
- [HTTP 接口与 SSE 规范](./docs/reference/http/README.md)
- [数据库模式与 DDL 维护](./docs/database-schema.md)
- [Gateway 安装与服务管理](./docs/gateway-installation.md)
- [构建与发布流程](./docs/build-and-release.md)
- [项目规划与路线图](./docs/project/roadmap.md)

---

## 参与贡献

欢迎通过 Issue、文档完善、扩展开发或 Pull Request 参与共建：

- 开始前请阅读 **[贡献指南（简体中文）](./CONTRIBUTING.zh-CN.md)**（[English](./CONTRIBUTING.md)）。
- 参与社区互动请遵守 [行为准则 (Code of Conduct)](./CODE_OF_CONDUCT.md)。
- 发现安全漏洞请按 [安全政策 (SECURITY.md)](./SECURITY.md) 私密上报。

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源，归属声明见 [NOTICE](./NOTICE)。
