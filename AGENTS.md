# AGENTS.md

面向编码 Agent 的仓库工作指南。项目背景、范围与验收标准以规格 `docs/architecture/agent-service.md` 为准，本文件只提炼执行任务所需的关键信息。

## 1. 项目概述

Keiko 是一个本地 Agent 服务：接收任务 → 调用模型 → 执行工具 → 继续推理 → 返回结果，支持 SSE 流式事件、工具审批、SQLite 持久化与中断恢复。

- 技术栈：TypeScript（严格模式、纯 ESM、NodeNext）+ Node.js >= 24.18.0、Fastify、Drizzle ORM、better-sqlite3、Vitest；应用生命周期由 `KeikoApp` 显式装配，不使用通用运行时容器。
- 仓库：pnpm workspace monorepo，包管理器固定 `pnpm@11.10.0`，只保留 `pnpm-lock.yaml`，不要用 npm/yarn 安装。
- 核心模型：Pi `AgentSession` 是唯一 Agent 执行内核；`TaskRuntime` 管理任务生命周期，每次执行装配的当前配置与 Agent 访问模式确定执行策略，所有副作用工具仍须经过 Keiko 策略与审批。
- Host 子进程和 Client 文档各由 `@keiko/extension-runtime` 装配一个 Cordis Context。核心服务由 KeikoApp 显式装配，范围见 `docs/architecture/agent-service.md`。

## 2. 常用命令

| 目的 | 命令 |
| --- | --- |
| 安装依赖 | `pnpm install` |
| 手动同步根清单与六个业务包版本 | `pnpm version:set <完整版本>`，或修改根 `package.json` 的 `version` 后执行 `pnpm version:sync`；随后准备锁文件，后续构建与发布直接读取代码版本 |
| 构建全部源码（tsc 项目引用，拓扑排序） | `pnpm build:source` |
| 统一验收门禁（架构校验 + 全量编译 + ESLint + Vitest） | `pnpm run check`（子命令：`pnpm run check:arch` / `pnpm run lint` / `pnpm run test` / `pnpm run test:watch`） |
| 通用业务构建（Linux glibc/macOS/Windows x64、arm64，默认复制当前工作区，生成六包与依赖快照） | `pnpm build`；读取根 `package.json` 版本并校验六包一致；严格标签构建加 `--from-tag`；附带目标用 `--target linux-x64`（Windows 宿主仅允许 win32 目标） |
| 从固定业务输入装配完整服务包并整理本地 OSS 目录 | `pnpm release:service --target linux-x64`；可重复 `--target`，全部服务目标须显式 `--all` |
| 从已完成服务包记录重新导出本地 OSS 目录（不构建、不上传） | `pnpm release:export:oss` |
| Electron 桌面打包（自动补齐所选服务包，不上传） | `pnpm release:desktop --target darwin-arm64`；应用版本读取根 `package.json` 并校验六包一致；先完成 `pnpm build`，Windows 目标须在 Windows 执行；本地开发运行 `pnpm dev:desktop`（无热重载） |
| 独立导出新版通用安装脚本（不构建、不联网、不上传） | `pnpm release:installers` |
| 发布六个 npm 业务包（跳过 Git 检查） | `pnpm run deploy`，不要使用 pnpm 内置的 `pnpm deploy` |
| 单包构建 | `pnpm --filter @keiko/pi-runtime build` |
| 本地启动 Gateway | `pnpm --filter keiko build && pnpm --filter keiko dev`（开发默认 `127.0.0.1:16370`，发布/生产默认 `127.0.0.1:16369`，`PORT` / `DB_PATH` 可覆盖） |
| 生成数据库迁移源码 | `pnpm --filter keiko db:generate:global` / `db:generate:agent` / `db:generate:telemetry`；只生成 SQL 与快照，不连接数据库 |
| Gateway 服务安装 | `pnpm build:source && pnpm keiko gateway install`；支持 `start` / `stop` / `restart` / `status` / `uninstall` |
| 官方完整服务包程序卸载（默认保留业务数据） | `keiko uninstall --json`；`gateway uninstall` 只停机和注销服务；受理后以外部操作记录为最终结果 |

注意：

- 跨包导入（如 `@keiko/protocol`）通过 exports 解析到各包 `dist/` 产物。改动 `packages/` 后，依赖方运行前需先完成构建，否则读到旧产物；构建和运行须遵守用户授权范围。
- Extension v5 沿用现有 SQLite 结构和数据目录。数据库按保留用户数据的稳定升级方式维护，结构版本随变更演进，保留已发布版本的 SQL 迁移与升级链；优先使用 Drizzle Schema 配合 Drizzle Kit 生成并审查 SQL，特殊约束使用自定义 SQL。迁移须受实例锁保护，失败时保留原数据，不得以清空数据库或要求全新安装代替升级。首次启用 Drizzle Kit 基线按全新安装处理，不兼容旧的无迁移记录数据库；此后的版本沿迁移链稳定升级。生成与执行边界见 `docs/database-schema.md`。业务归属、引用和状态规则仍由存储层在同一事务内校验，不使用数据库触发器。
- 仓库已启用统一验收门禁 `pnpm run check`（`check:arch` + `build:source` + `lint` + `test`），由 `@keiko/eslint-config` 与 `@keiko/vitest-config` 提供配置；单元测试存放在各子包独立的 `tests/` 目录，不混入 `src/`。
- 开发过程中如启动了服务、监听端口的开发服务器或其他常驻进程，必须在结束对话前主动停止，并确认进程已退出。

### 版本与发布边界

- 完成开发、构建或测试不代表获得发布授权。除非用户明确要求对应操作，不得修改包版本号、将 Changelog 的 `Unreleased` 固化为正式版本、创建发布提交或 Git 标签、执行 `pnpm publish`，也不得执行任何 `git push`。
- 用户只要求构建、打包检查或准备发布时，到本地验证完成即停止；不得据此继续发布 npm 包或推送提交、分支和标签。
- 构建与发布命令统一记录在 `docs/build-and-release.md`。业务版本维护在根 `package.json`，由用户手动通过 `version:set`（或修改根 `package.json` 后执行 `version:sync`）准备；业务构建、桌面打包和发布说明预览只读取根 `package.json` 版本并校验六包一致，npm 发布还须与冻结构建记录同版，不回写版本。默认业务构建不装配平台包；完整服务包按目标生成到 `release/`，npm 六包、依赖快照及格式 5 构建记录保存在 `.keiko-release/`。`release:export:oss` 只整理已完成的完整包，OSS 上传须单独明确要求；新版通用安装器与 CLI/受管服务页面更新已接入源码、尚未运行验收，不能将旧 registry 安装脚本用于新包。`deploy` 只发布五个运行时库及 `keiko` 业务包，不查询或上传旧原生包，只有用户明确要求 npm 发布时才能执行。Git 标签和推送仍须单独授权，并以当次指定的分支和远程仓库为准。

## 3. 仓库结构

| 路径 | 职责 |
| --- | --- |
| `packages/protocol` | 领域模型、服务端口与 Gateway 协议的唯一真相源，通过子路径区分边界 |
| `packages/pi-runtime` | Pi AgentSession、原生模型与工具装配、工具权限执行、事件投影与安全恢复 |
| `packages/workspace` | 工作目录规范化、Git 工作树与资源授权快照校验 |
| `packages/extension-api` | 单独版本的公开 Extension 开发声明；后台与 Web 共用根入口 |
| `packages/extension-runtime` | 受信扩展的激活、注册归属、作用域、调用引用及就绪端口 |
| `packages/testkit` | 确定性测试替身 |
| `apps/gateway` | Fastify HTTP / SSE 装配入口，以及 Drizzle/SQLite、路径、设置、日志、实例锁等宿主基础设施 |
| `apps/web` | React + Vite Web 交互客户端，通过 `@keiko/gateway-client` 访问服务；`apps/desktop` 为 Electron + TypeScript 跨平台独立桌面客户端（`electron-vite` + `electron-builder` + `electron-updater`），沙箱加载本机 Gateway 托管页面 |
| `packages/gateway-client` | Gateway HTTP/SSE 客户端与凭据提供器边界 |

## 4. 必须遵守的架构约束

- 依赖单向：`apps/* → packages/* → packages/protocol`；禁止同层、反向或循环依赖。
- 契约优先：领域类型与接口只能新增或修改于 `packages/protocol`，其他包不得私自定义重复契约。
- Pi 默认工具自动装配和工作目录 Extension 必须关闭；Pi 原生工具定义由 Keiko 注入，一切副作用操作必须经 Keiko 适配层完成策略判断（allow / ask / deny），并在分发前持久化意图。
- 不变量：同一 Session 最多一个未结束 Run（pending / running / waiting_approval / waiting_input / interrupted / cancelling），由 SQLite 条件唯一索引硬保证，冲突返回 `409 WORKSPACE_BUSY`；同一目录下不同 Session 可并行；自动驱动和迟到回调不得覆盖终态（completed / failed / cancelled）；用户显式编辑／继续可重开最后一个本地 Run，必须等待旧执行器退出，继续保留历史、编辑覆盖该轮内容。
- 模型工具调用参数只有在整轮响应完整提交后才可执行；未闭合 JSON、流中断不得触发工具。
- 模型用量不可获得时记录 `null` 而非 0；错误使用稳定错误码（如 `MODEL_EMPTY_RESPONSE`、`TOOL_TIMEOUT`、`TOOL_SKIPPED`）。
- 首版范围之外的能力（多 Agent 协作、子 Agent、长期记忆等）不提前实现空模块；MCP 管理与工具接入遵循现有 Protocol、MCP Runtime 和 Pi Runtime 边界，接口与持久化分别以 `docs/reference/http/mcp.md`、`docs/database-schema.md` 为准；独立 Agent 的配置、路由与恢复以 `docs/architecture/agent-service.md` 第 4、8 节为准。

## 5. 编码与注释规范

- 严格 TypeScript ESM（`"type": "module"`、NodeNext）；相对导入带 `.js` 后缀，类型导入用 `import type`。
- 公开 API、核心业务函数、接口与关键契约必须有中文语义注释，说明目的、约束与异常边界；不注释显而易见的数据字段。
- 新增文件的风格与所在目录现有代码保持一致。
- 功能命名、操作流程和文案采用用户熟悉的方式，优先沿用现有产品惯例。对象明确时用常见短词，不重复对象或内部术语；不增加多余步骤，只说明会影响用户判断的后果或需要采取的下一步。
- 包内组织沿用现状：`src/` 放实现；每个包 `tsconfig.json` 继承 `@keiko/typescript-config/base.json`。
- 设计或实现涉及配置字段、默认值、校验、存储位置或生效方式变更时，必须同步更新 `docs/configuration.md`；依据当前类型、校验与装配逻辑核对字段表、示例和重启边界。

## 6. 质量门禁与执行边界

- 仓库已启用自动化验收门禁 `pnpm run check`（架构单向依赖校验、全量 TypeScript 编译、ESLint 检查、Vitest 单元测试），对应 GitHub Actions 工作流见 `.github/workflows/ci.yml`；贡献规范见 `CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md`。
- 单元测试统一放置在 `packages/*/tests/**/*.test.ts` 或 `apps/*/tests/**/*.test.ts`，与 `src/` 隔离以避免污染 `dist/` 发布包。
- 功能实现仍须遵守规格与架构不变量；静态与单元测试通过不代表跨平台打包、真实外部渠道或端到端联调已通过验证。
- 涉及数据库相关变更（包括表结构、索引、约束、迁移、持久化读写逻辑及存量数据处理）时，必须在修改前向用户显式说明拟变更内容与影响，无需等待用户确认即可继续授权范围内的代码修改；实际数据库操作仍须由用户明确要求。
- 未经用户明确要求，不执行构建、应用启动、依赖安装、数据库操作或发布。

## 7. 文档索引

- Keiko 插件开发指南 `docs/extension-development.md`，类型化 API 参考 `docs/extensions/api/README.md`
- 规格（唯一真相源，含里程碑与验收标准）：`docs/architecture/agent-service.md`
- 编码规范：`docs/coding-guidelines.md`
- 配置参考：`docs/configuration.md`
- 构建与发布：`docs/build-and-release.md`
- 数据库模式：`docs/database-schema.md`
- 文档导航：`docs/README.md`
