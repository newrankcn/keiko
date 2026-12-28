# Keiko 版本发布记录 (Changelog)

本文档记录 Keiko 系统在演进过程中的重要版本迭代、新特性、架构升级与重大变更（Breaking Changes）。

新发布由维护者在 Git 附注标签中填写说明，操作见[标签发布说明](./README.md)。以下仅保留旧记录，不作为新构建输入；`Unreleased` 不代表当前安装包的交付内容。

---

## [Unreleased]

- 目录选择器支持新建文件夹：选择项目文件夹或会话工作目录时，可在当前已浏览的宿主目录内新建单个文件夹（`POST /v1/system/directories`，需 `chat:write`、`project:write` 或 `agent:manage`，只读账号仅可浏览），成功后直接进入新文件夹再确认选择。只创建一层、不递归、不覆盖已有条目，名称最长 255 个字符且不含路径分隔符与控制字符，敏感目录内拒绝创建；无配置字段或数据库变更。仅完成源码静态核对，尚未构建或运行验收。

- 工具参数统一使用 Pi 的预处理顺序与 `pi-schema` 转换、校验，内置工具、MCP、Code Mode、消息投影及恢复共享本次参数声明，修复数字字符串等转换造成的恢复身份冲突。新调用在登记和授权前确定执行值，已有调用保持原参数并严格检查；无效参数返回有界字段路径与规则原因，恢复不执行解析失败或截断响应中的工具调用。无数据库结构或存量记录迁移；仅完成源码静态核对，尚未安装、构建或运行验收。

- Pi SDK 与 MCP 底层从 `1.2.0` 同步升级到 `1.5.2`，新增同版 `pi-schema` 并将宿主工具参数校验切到上游 JSON Schema 校验器及标准格式集；Pi 负责调用前的参数转换，宿主对已登记参数保持严格检查。普通会话沿用上游新的 `cacheWarming: idle` 默认值，无工具后台会话继续关闭预热；仅完成接口、依赖和调用链的静态核对，尚未构建或运行验收。

- 模型完整响应既无非空正文也无工具调用（含仅思考或空白输出）时，统一按可重试的 `MODEL_EMPTY_RESPONSE` 失败进入 Pi 自动重试，复用现有 `retry` 次数上限与指数退避；空响应不再提交为空助手消息，关闭重试或耗尽次数后 Run 仍以该错误码失败，重试计入 `modelTurns` 并继续受取消、轮数与独立超时约束。

- `question-v1` 工具描述要求仅合并相互独立的问题；存在依赖时一次只问一题，并根据上一题回答决定下一题。

- Web 问答面板支持收起与展开：收起时保留当前题号、选项与答案草稿，标题压缩为单行，展开后按原进度继续；收起状态下不响应答题快捷键。

- 同一浏览器多标签页分别连接不同 Keiko 实例（含同源不同基础路径）已完成验收：Token 与退出状态按完整 Gateway 地址隔离，本地 UI 偏好和更新缓存按持久实例 ID 区分。

- global v12 删除 mcp_servers、mcp_tools，MCP 配置与凭据仅保存到 mcp.json，Catalog 改为进程内存并在启动时重新发现；移除文件/数据库同步、凭据三阶段收口和删除中间态，保留 Run 准入、活动引用保护、调用事实与禁止重复执行边界。执行摘要改从实际配置与凭据计算，旧版未结束 MCP Run 按依赖变化收口。

- 移除 MCP Server 的 `toolListChangedSupported`、`lastDiscoveredAt` 及其 API/发现结果传递；global v11 删除对应数据库列，当前连接的变更通知能力判断和 Tool 发现时间继续保留。

- 移除 `projects.version`、旧书签更新的 `expectedVersion` 和 Run 项目目录版本校验，所有项目入口统一按提交字段局部更新；global v10 删除版本列，agent v17 清理历史 Run 项目目录选择中的版本，其余执行快照保留。

- 移除独立 Workspace 表、注册与查询 API、SDK 和页面选择逻辑；项目、普通文件夹及 Agent 默认目录继续提供工作目录。global v9 删除旧表，agent v16 将旧 Run 的 Workspace 选择转换为实际目录选择并保留原资源与工具策略快照。

- HTTP 协议升级为 2：普通 JSON 统一为 `{ code, data, msg }`，成功 code 为 0，异常按每 100 个号码区间集中登记；原 204 空成功改为 200 / data null。SDK、CLI、服务就绪探测与 Web 同步解包，SSE/图片/静态资源内容保持原格式。此变更不兼容旧裸对象响应，包版本未调整；API 按接口信息、请求字段、响应字段表整理，并补充数字码和共享对象字段字典。仅完成源码静态核对，未构建或运行验证。

- Pi SDK 依赖与锁文件从 `1.1.0` 升级到 `1.2.0`，移除上游不再依赖的 `@earendil-works/chord`；本次仅完成 SDK 接口与依赖的静态核对，未执行安装、构建或运行验证。
- MCP 底层统一为 `@earendil-works/pi-mcp@1.2.0`，移除官方 MCP SDK 别名与私有 stdio 拦截；保留审批、Run 快照、调用落库、连接代际、环境白名单和超时/大小限制，并完整投影任意 JSON `structuredContent`。
- 企业微信渠道支持独立 `/stop` 指令：取消当前 Session 的活动 Run，无活动任务时返回固定提示，指令不进入模型上下文。
- Desktop、HTTP 与消息渠道支持独立 `/compact` 指令，复用 Pi 手动压缩并显示统一压缩状态；指令不进入模型上下文。
- 企业微信配置改用 `dmPolicy/allowFrom/groupPolicy/groupAllowFrom/groups`，Binding 使用 `userIds/groupIds`，加载时自动迁移已发布的 `accessRules/match.peer` 配置；运行时 Peer 与历史路由保持不变。
- 企业微信渠道默认展示模型供应商返回的可见思考摘要，支持账号级和群级 `reasoningDisplay: "off"` 关闭；摘要与正文共用投递字节预算并优先保留正文。
- 企业微信渠道支持独立 `/new` 与 `/clear` 指令：保留旧历史、原子切换到新 Session，指令不进入模型。
- SQLite 基线升级为 V6，持久化渠道基础路由的当前 Session 指针，并从 V5 入站事实回填。

## [0.1.8] - 2026-09-20

### 消息渠道接入

- 新增供应商无关的渠道消息、适配器、路由和持久化端口，以及企业微信长连接适配器与消息映射。
- SessionKey 升级为完整 canonical 结构；HTTP/Desktop 只能驱动本地 `keiko` Session。
- SQLite 基线升级为 V4，增加不可变账号身份、入站 FIFO、排重、Run 绑定和投递控制表；V3 Session 在事务内迁移为 Desktop canonical 键。
- SQLite 基线升级为 V5，既有 V4 本地 Desktop SessionKey 在事务内统一迁移为 Keiko canonical 键。
- 增加账号默认 Agent、精确 Peer 覆盖、默认拒绝访问控制、独立渠道凭据文件和 Session FIFO 编排骨架。
- 增加渠道投递恢复与失败预算、回调 ACK 隔离、状态/收口 API、Gateway Client 支持及无 Run 终态记录定期清理。

## [0.1.7] - 2026-09-17

### npm 发布命名

- workspace 包统一使用 `@keiko/*` 作用域。
- `keiko` 与四个 `@keiko/*` 运行时包统一使用同一版本，主包依赖版本保持严格对齐。
- 默认存储迁移到 `~/.keiko`，首次安装会创建目录树与 `keiko.json`。
- 最低运行环境调整为 Node.js 24.18.0，并通过 `.nvmrc` 固定本地版本。
- 升级 `better-sqlite3`，直接随包分发 Linux、macOS 和 Windows 原生二进制，不再要求用户安装 C++ 编译工具。
- Linux root 安装使用系统级 systemd，默认继承 `SUDO_USER` 或要求 `--run-as-user`，Gateway 不再隐式以 root 运行。
- `keiko`、`@keiko/protocol`、`@keiko/workspace`、`@keiko/mcp-runtime`、`@keiko/pi-runtime` 同步提升到 `0.1.7`。

### 多 Agent 配置与路由

- 支持启动时声明 `main`、`a2` 等独立 Agent，各自配置模型引用、提示词和运行限额。
- 新增 `GET /v1/agents`，Session 创建支持显式 `agentId` 或 `agent:<id>:...` 前缀选路，Gateway capability 增加 `agents`。
- Desktop 新建会话可选择智能体，会话列表与工具栏显示绑定；切换会话后忽略其他会话的消息响应。
- Run 快照固化 `agentId`、工作目录与资源访问策略，执行与恢复保持原 Agent。原 Agent 移除或模型引用变化时明确失败，不回退默认目标。
- Session 只绑定 Agent；Workspace 和项目仅作为 Run 目录来源。数据库采用无历史升级路径的 V1 新基线。

新增会话的未知 Agent 返回 `AGENT_NOT_FOUND`，显式 Agent 与键前缀不一致返回 `INVALID_ARGUMENTS`。已有键继续使用原绑定。配置与接口说明已归入 [安装指南](../gateway-installation.md)、[架构规格](../architecture/agent-service.md) 和 [API 文档](../reference/http/README.md)。

验证状态：已通过完整构建、全量测试和五个发布包的 `pack --dry-run` 检查。

---

## [0.1.0-alpha.4] - 2026-09-13

### 💥 重大架构调整 (Architecture Migration)
* **独立 Gateway 架构演进**：
  * 将原本的单体 `apps/backend` 彻底重构并迁移为独立的宿主网关服务 [`apps/gateway`](../../apps/gateway)。
  * 引入单一 CLI 命令入口（`apps/gateway/src/cli.ts`，支持 `pnpm keiko gateway install/start/stop/restart/status/run`）。
  * 跨平台用户级系统服务守护集成：支持 macOS `LaunchAgent`、Linux `systemd` 用户服务、Windows `Task Scheduler` 开机自启。
* **协议与客户端重构**：
  * 核心契约分层：[`packages/protocol`](../../packages/protocol) 严格划分为 `domain`、`ports` 与 `gateway` 三大子模块。
  * 提取独立的官方网关客户端包 [`packages/gateway-client`](../../packages/gateway-client)，提供统一的类型化 HTTP API 与断点可续读 SSE 封装。
  * 移除过时的实验性包与遗留草稿模块。

### 🗄️ 数据库升级 (Schema V4)
* **会话级并发隔离**：将活跃 Run 的唯一互斥范围由工作区级（Workspace）收窄为会话级（Session），支持同一 Workspace 下不同 Session 协同并行执行。
* **路由键支持**：新增稳定 `session_key` 字段与唯一索引，便于多渠道（如 CLI、Desktop、Webhook）按业务键安全寻址会话。

### 🖥️ 桌面控制台改进
* 桌面端无缝适配独立 Gateway，支持自动探活与配置动态同步。
* 集成系统原生目录选择器能力（`POST /v1/system/pick-directory`），跨平台优雅调用本地文件夹弹窗。

---

## [0.1.0-alpha.3] - 2026-09-12

### ✨ 新特性与工程完善
* **网关规格与规范化**：输出 Gateway 运行时体系与系统管理规格，明确单操作者本地服务的安全基线。
* **本地联合调试工作流**：引入根目录并行启动脚本 `scripts/dev.mjs`，一键拉起 Gateway 与 Desktop。

---

## [0.1.0-alpha.2] - 2026-09-11

### 🗄️ 数据库升级 (Schema V2 & V3)
* **逐次模型调用审计**：新增 `model_invocations` 表，用于精确记录每一轮模型调用的耗时、结束原因及 Token 用量。
* **会话关联约束**：增加 SQLite 触发器，硬约束 Message 与 Run 的 Session 一致，防止跨会话写入。
* **Drizzle ORM 接入**：在保留原生 SQL 迁移兼容层的前提下引入 Drizzle ORM，提升类型安全性。

### 🛡️ 基础设施稳固
* 引入文件系统实例锁（`InstanceLock`），杜绝单数据目录被多进程并发读写导致 SQLite 损坏。
* 增加滚动文件日志记录器（`FileLogger`）与结构化设置管理器（`SettingsManager`）。

---

## [0.1.0-alpha.1] - 2026-09-10

### 🚀 初始版本发布 (Initial Release)
* **系统基线建立**：建立 pnpm workspace monorepo、严格 TypeScript ESM 配置、Vitest 测试套件。
* **核心执行循环闭环**：
  * 实现基于状态机的执行引擎 `Harness`。
  * 实现工具网关 `ToolGateway`，支持 `allow / ask / deny` 策略拦截。
  * 内置安全工具：`filesystem.read_file`、带哈希防冲突的 `filesystem.write_file`、带孤儿进程树清理的 `shell.exec`。
* **确定性故障恢复**：实现 `RecoveryScanner`，支持服务意外重启时对未决任务的确定性认领与中断恢复。
* **桌面控制台初版**：基于 React 19 + Tailwind CSS + Radix UI 构建的三栏控制台，打通 SSE 实时文本流与人工审批界面。
