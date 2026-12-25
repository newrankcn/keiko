# Keiko

[English](./README.md) | 简体中文

[![CI](https://github.com/newrankcn/keiko/actions/workflows/ci.yml/badge.svg)](https://github.com/newrankcn/keiko/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/newrankcn/keiko?include_prereleases)](https://github.com/newrankcn/keiko/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.18.0-339933.svg)](./.nvmrc)
[![pnpm](https://img.shields.io/badge/pnpm-11.10.0-F69220.svg)](./package.json)

**Keiko** 是一个本地优先的 AI Agent 服务与控制系统，面向本地编码与自动化任务场景。它以 Pi `AgentSession` 为唯一执行内核，结合人在回路的副作用工具审批、SQLite 持久化与断点恢复、可续读 SSE 流式事件、MCP 工具集成以及类型化的 Host/Client 扩展体系，提供可控、可审计的本地 Agent 运行体验。

[核心特性](#核心特性) · [快速开始](#快速开始) · [架构概览](#架构概览) · [扩展与示例](#扩展开发与示例) · [文档导航](#文档导航) · [参与贡献](#参与贡献)

---

## 核心特性

- **确定性本地执行与安全恢复**：围绕 `Agent → Session → Run` 生命周期构建，基于 Fastify 与 SQLite（Drizzle ORM）持久化状态；同一 Session 同时最多一个未结束 Run（冲突返回 `409 WORKSPACE_BUSY`），不同 Session 可并发运行并支持崩溃安全恢复。
- **严格的副作用与路径安全边界**：只读工具（`read`、`grep`、`find`、`ls`）与写入/命令工具（`edit`、`write`、`bash`、`powershell`）统一经过 Keiko 权限策略层（`allow` / `ask` / `deny`），分发前持久化意图并校验工作区授权快照与宿主敏感目录排除。
- **多模型供应商与交互式控制台**：内置 React 19 + Vite Web 控制台，支持配置 OpenAI（Responses / Chat Completions）、Anthropic Messages、Google Gemini 供应商；提供 `/plan` 计划模式、`/compact` 上下文压缩、`@` 文件引用、消息选区引用、Mermaid 图表渲染与明暗主题。
- **多文件夹项目、Git 工作树与内置文件编辑**：按多文件夹项目组织会话，支持 Git Worktree 隔离并行开发，并内置基于 CodeMirror 6 的多根文件管理器与在线编辑器（单文件 `ETag` 乐观锁防静默覆盖）。
- **MCP、Skills 与类型化扩展生态**：原生集成 stdio / Streamable HTTP MCP Server（带工具发现缓存与按需激活），支持可复用 Skill 管理与基于 [`@keiko/extension-api`](./packages/extension-api) 的独立 Host/Client 扩展开发。
- **灵活部署方式**：提供原生桌面启动器（macOS 菜单栏 / Windows 系统托盘）、免 Node.js 完整 CLI / 后台服务一键安装脚本，也支持从源码直接启动开发。

---

## 快速开始

Keiko 支持 **macOS**、**Windows** 与 **Linux (glibc)**（均支持 `x64` 与 `arm64`）。请按使用场景选择对应方式：

### 方式一：桌面应用（macOS & Windows）

按平台下载桌面安装包即可开箱使用（无需预装 Node.js，也无需命令行操作）：

- **国际源（GitHub Releases）**：前往 [GitHub Releases](https://github.com/newrankcn/keiko/releases) 下载对应版本安装包
- **国内镜像源（阿里云 OSS）**：`https://niop-github-obj.newrank.cn/keiko/releases/<target>/<version>/<filename>`（当前最新稳定版本号可查看 `https://niop-github-obj.newrank.cn/keiko/releases/<target>/channels/stable.json`）

| 平台 | 目标目录（`<target>`） | 安装包文件名（`<filename>`） | 安装方式 |
| --- | --- | --- | --- |
| macOS（Apple Silicon） | `darwin-arm64` | `Keiko-<version>-darwin-arm64.dmg` | 打开 `.dmg` 并将 `Keiko.app` 拖入「应用程序」 |
| macOS（Intel） | `darwin-x64` | `Keiko-<version>-darwin-x64.dmg` | 打开 `.dmg` 并将 `Keiko.app` 拖入「应用程序」 |
| Windows（x64） | `win32-x64` | `Keiko-<version>-win32-x64-setup.exe` | 双击运行当前用户安装程序 |
| Windows（ARM64） | `win32-arm64` | `Keiko-<version>-win32-arm64-setup.exe` | 双击运行当前用户安装程序 |

启动 **Keiko** 后将自动拉起本地 Gateway，并可通过菜单栏或系统托盘打开 Web 控制台；后续可在控制台 **设置 → 版本与更新** 中切换更新源（`GitHub` / `Newrank`）并在线更新桌面应用。（Linux 暂无桌面安装包，请使用下方方式二。）

> **说明**：当前预构建桌面安装包为未签名（unsigned）构建。首次启动若被系统拦截：macOS 可在 **系统设置 → 隐私与安全性** 点击「仍要打开」（或执行 `xattr -dr com.apple.quarantine /Applications/Keiko.app`）；Windows 若弹出 SmartScreen 提示，点击「更多信息 → 仍要运行」。更多说明请查阅 [Gateway 安装与桌面指南](./docs/gateway-installation.md)。

### 方式二：CLI 与后台服务一键安装（无需预装 Node.js）

直接从 GitHub Releases 或国内阿里云 OSS 镜像下载并安装包含内置运行时的完整服务包与 `keiko` CLI：

**macOS / Linux (glibc)**（请使用普通服务账号执行，勿整体使用 `sudo`）：

```sh
# 国际源（GitHub Releases）
curl -fsSL https://github.com/newrankcn/keiko/releases/download/channels/install.sh | bash

# 国内镜像源（阿里云 OSS 全链路，全程无需访问 GitHub）
curl -fsSL https://niop-github-obj.newrank.cn/keiko/releases/install.sh | bash
```

**Windows（PowerShell 5.1+）**：

```powershell
# 国际源（GitHub Releases）
irm https://github.com/newrankcn/keiko/releases/download/channels/install.ps1 | iex

# 国内镜像源（阿里云 OSS 全链路，全程无需访问 GitHub）
irm https://niop-github-obj.newrank.cn/keiko/releases/install.ps1 | iex
```

安装完成后常用管理命令：

```sh
keiko gateway start                # 启动后台 Gateway 服务
keiko gateway stop                 # 停止后台 Gateway 服务
keiko gateway restart              # 重启后台 Gateway 服务
keiko gateway status               # 查看服务运行状态与访问地址
keiko update                       # 按当前更新源与通道升级至最新版本
keiko update --source newrankcn    # 切换至国内阿里云 OSS 镜像源并升级
keiko uninstall --json             # 卸载受管程序（默认保留业务数据）
```

如需自定义数据目录、注册 Linux 系统级服务或使用自建 HTTPS 镜像源，请查阅 [Gateway 安装与服务管理](./docs/gateway-installation.md)。

### 方式三：从源码运行（开发者）

#### 环境要求

- **Node.js**：`>= 24.18.0`（精确基线见 [`.nvmrc`](./.nvmrc)）
- **pnpm**：`11.10.0`（请勿使用 `npm` 或 `yarn`）

#### 克隆并启动本地开发环境

```sh
git clone https://github.com/newrankcn/keiko.git
cd keiko

pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 会先编译 Gateway、Web 控制台静态产物及相关工作区依赖，随后前台启动开发模式 Gateway 并直接托管 Web 页面：

- **Gateway 与 Web 控制台开发地址**：`http://127.0.0.1:16370`（生产默认 `16369`，可通过 `PORT` 覆盖）
- **Gateway Token**：开发模式自动读取或生成（默认路径 `~/.keiko-dev/config/gateway-token`，可通过 `KEIKO_GATEWAY_TOKEN` 或 `KEIKO_GATEWAY_TOKEN_FILE` 覆盖）
- 运行期间前后端均不监听源码变化动态生效，修改后停止并重新执行 `pnpm dev`（再手动刷新页面）生效；如需单独使用前端 Vite 开发服务（`http://127.0.0.1:16270`），可在 Gateway 运行时另行执行 `pnpm --filter @keiko/web dev`。

按 `Ctrl+C` 即可优雅停止本地开发服务。

### 首次配置

打开 Web 控制台后：

1. 点击右上角 **设置 → 模型供应商**。
2. 添加模型供应商（OpenAI Responses / Chat Completions、Anthropic Messages 或 Google Gemini），填写 Base URL、API Key 与模型 ID。
3. 创建或选择一个项目文件夹，即可发起你的第一个 Agent 会话。

更多研发命令、单包编译与本地验收门禁（`pnpm run check`）请见 [贡献指南](./CONTRIBUTING.zh-CN.md#2-本地开发环境搭建)。

---

## 架构概览

```text
  Web 控制台 (apps/web) · 桌面宿主 (apps/desktop) · CLI (keiko) · 外部扩展 (Extensions)
                               │  HTTP / 可续读 SSE (@keiko/gateway-client)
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

工作区严格保持单向依赖：`apps/*` → `packages/*` → `packages/protocol`（由 `pnpm run check:arch` 自动校验）。

---

## 扩展开发与示例

无需修改 Keiko 核心源码，即可通过标准 ESM npm 包提供后台 Host 能力或控制台 Client 面板：

- [Keiko 插件开发指南](./docs/extension-development.md)
- [扩展开发参考与 API 文档](./docs/extensions/README.md)
- [官方扩展源码示例](./examples/extensions/README.md)（`project-tree`、`task-board`、`wish-pool`、`framework-adapters`）

---

## 文档导航

完整技术文档位于 [`docs/`](./docs/README.md)：

| 分类 | 文档入口 |
| --- | --- |
| **产品与上手** | [产品功能全景与控制台指南](./docs/product/overview.md) · [Gateway 配置参考](./docs/configuration.md) · [Gateway 安装与服务管理](./docs/gateway-installation.md) |
| **架构与接口** | [架构设计规格书](./docs/architecture/agent-service.md) · [HTTP 接口与 SSE 规范](./docs/reference/http/README.md) · [数据库模式与 DDL 维护](./docs/database-schema.md) |
| **扩展开发** | [Keiko 插件开发指南](./docs/extension-development.md) · [扩展开发参考](./docs/extensions/README.md) · [官方扩展源码示例](./examples/extensions/README.md) |
| **构建与规划** | [构建与发布流程](./docs/build-and-release.md) · [项目规划与路线图](./docs/project/roadmap.md) · [版本发布记录](./docs/release/CHANGELOG.md) |

---

## 参与贡献

欢迎通过 Issue、文档完善、扩展开发或 Pull Request 参与共建：

- 开始前请阅读 **[贡献指南（简体中文）](./CONTRIBUTING.zh-CN.md)**（[English](./CONTRIBUTING.md)）。
- 参与社区互动请遵守 [行为准则 (Code of Conduct)](./CODE_OF_CONDUCT.md)。
- 发现安全漏洞请按 [安全政策 (SECURITY.md)](./SECURITY.md) 私密上报。

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源，归属声明见 [NOTICE](./NOTICE)。
