# Keiko Agent 服务架构

Extension v5 在独立 Host 子进程和 Web Client 中各运行一个 Cordis Context，Gateway 继续显式装配核心服务并管理两域配置。源码已接入，运行验收待完成。

状态：V1 实现规格
运行时基线为 Node.js >= 24.18.0、TypeScript ESM、Pi SDK 1.5.2。Extension 宿主使用 Cordis 4.0.0-rc.13。

扩展作者使用独立版本的公开类型化 API，宿主与自有客户端使用 HTTP/SSE 传输契约。[插件开发指南](../extension-development.md) · [传输参考](../reference/http/README.md)

## 1. 目标

Keiko 是本地 Agent 服务。它接收任务，通过 Pi 调用模型和工具，并以 HTTP、SSE 和 Desktop 提供可观察、可审批、可取消、可恢复的执行体验。

Pi SDK 是唯一 Agent 执行内核：

- `AgentSession` 驱动模型与工具的多轮循环。
- `ModelRuntime` 负责 Provider 协议和流式模型输出。
- `SessionManager` 维护活动上下文和压缩；Keiko 适配器将完整 Entry 持久化至 Agent SQLite。
- Keiko 不维护自研模型接口、Agent 循环或上下文压缩算法。

Keiko 保留控制面职责：

- Agent、Project、Session 和 Run 的产品语义。
- 文件与 Shell 工具的授权、审批、超时和调用事实。
- SQLite 状态机、幂等、并发互斥和恢复判断。
- Pi 事件向稳定 SSE 协议的投影。

V1 是新项目基线，不读取或迁移旧执行内核的会话格式。

## 2. 核心模型

```text
Agent -> Session -> Run

Agent   = modelId + USER/IDENTITY/SOUL/AGENTS + 文件记忆 + limits + 可选 workspace
Session = Agent 绑定 + 可选项目归属 + SQLite Pi Entry 对话
Run     = 一次任务 + 执行来源事实 + SQLite 状态；每次执行按当前配置装配
```

- Agent 是配置，不保存会话可变状态。
- Session 永久绑定一个 Agent 和可空 projectId，是对话和并发互斥单元；仅普通本地会话可关联项目。
- SessionKey 是同一逻辑路由的稳定地址；reset 在事务内校验预期 Session ID 后切换 session_routes 的当前指针，历史实体仍由各自 ID 定位，不保存代际计数。
- Session 保存模型、思考等级和可空工作目录路径；每次 Run 按当前选择解析，实际目录仅保留于本次执行内存。
- 普通本地新会话首次提交后独立生成一次标题：只使用首条用户文本，沿用触发 Run 的模型并选择最低可用思考强度，最多 40 个 Unicode 码点；后台失败保留输入兜底，手动改名（含清空）始终优先。候选状态持久化于 Session，Pi 使用无工具内存会话，不等待正文回答、不追加终态 Run 事件；历史、主会话和渠道会话不参与模型命名。
- Project 保存项目资料、主要文件夹和附加文件夹，组织多个 Session；项目任务的资源快照包含全部项目文件夹，仍遵守工具策略与宿主敏感目录排除。

同一 Session 最多一个未结束 Run。不同 Session 即使使用同一目录也可并行。Pi Runtime 另以进程内 FIFO `SessionExecutionGate` 保证终态提交后仍要等旧执行器、工具、事件投影退出，再移交同 Session；跨 Session 同时占用 Run 槽上限为全局 8、单 Agent 4。审批和本地 Web question 在持久化等待状态后让出槽位，恢复或回答时重新取槽；容量仅是运行时内部默认值，不新增用户配置，SQLite 的 `idx_runs_active_session` 仍为跨重启的最终互斥边界。

## 3. 组件与依赖

```mermaid
flowchart LR
  Desktop --> Client[Gateway Client]
  Client --> HTTP[Fastify HTTP/SSE]
  HTTP --> Runtime[PiTaskRuntime]
  HTTP --> Store[(全局 SQLite + Agent SQLite)]
  HTTP --> Workspace[WorkspaceService]
  Runtime --> Pi[Pi AgentSession]
  Runtime --> Tools[PiToolRuntime]
  Tools --> MCP[McpRuntime]
  Runtime --> Store
  Runtime --> WorkspacePort[WorkspaceResolver]
  Pi --> Models[Pi ModelRuntime]
  Pi --> EntryStore[Pi Entry 存储适配]
  EntryStore --> Store
  Tools --> Builtins[Pi Native Tools]
  Tools --> Store
  MCP --> McpServers[MCP Servers]
```

| 组件 | 职责 |
| --- | --- |
| `packages/protocol` | 领域实体、Gateway 协议和宿主端口的唯一真相源 |
| `packages/pi-runtime` | Pi 会话、原生模型与工具装配、工具权限执行、事件投影和恢复 |
| `packages/mcp-runtime` | Pi MCP Client/Transport 的业务适配、Catalog 校验、连接代际与两阶段 Tool 调用 |
| `packages/workspace` | 目录规范化、Git 工作树和资源授权校验 |
| `packages/gateway-client` | HTTP/SSE 客户端与凭据边界 |
| `apps/gateway` | Fastify、SQLite、配置、凭据、日志、实例锁与生命周期装配 |
| `apps/web` | React + Vite Web 交互客户端 |

依赖保持单向：`apps/* -> packages/* -> packages/protocol`。包之间通过 `protocol` 端口协作；`KeikoApp` 显式注入具体实现。

Gateway 管理安装、信任与配置修订，持有 SQLite、Pi AgentSession、审批、Vault 和恢复逻辑。每个 Gateway 按需启动共享 Extension Host 子进程加载 `exports["."]`。每个已认证 Web 文档按启动或视图事件加载 `exports["./client"]`，由 Client Cordis 装配内置界面与第三方贡献。两域通过 `activate(ctx)` 交付运行能力。`@keiko/extension-api` 从 `packages/protocol` 生成供作者使用的类型声明。安装按标准 npm 规则解析 registry、已构建目录、本地 `.tgz` 或归档直链，校验内容摘要与生产依赖完整性，跳过作者脚本。[扩展 API](../reference/http/extensions.md)

Host 和 Client 分域预检 `requires` 与 `provides`，按必需依赖顺序装配。作者使用绑定激活身份的类型化服务门面。同一代际的并发请求共用一次激活。退场时关闭新调用准入，取消实例信号并等待在途工作退出，再调用可选的 `deactivate()`，逆序释放 `ctx.subscriptions`，最后释放 Cordis 作用域。Host 的只写输入由独立 `configure` 交付并保存到扩展自己的私有存储，普通配置另存于 `keiko.json`。

Host 变更通过「重启扩展」统一生效：先核对 Run 持有的工具引用和实际在途调用，再按最新已保存配置受管重建共享子进程。卸载使用相同的在途检查。旧进程故障时按最后接受快照有限自动恢复。普通 Run 和 SSE 可继续，未知业务结果由审计保留。Node 使用 fork，SEA 使用同一可执行文件内部分流。Windows 由 Job guardian 回收进程树，POSIX 核对创建身份及随机启动参数。进程所有权存放于 `runtime/extension-host.json`，仅在确认退出后清除。[宿主配置](../configuration.md#共享扩展宿主与在线应用)

Client 的 `ui / runtime / models / features / app` 五层单向依赖。`models` 持有 React-free 会话状态、SSE、消息队列和草稿。`app` 装配内置插件到 Client Cordis。`AppFrame` 渲染 `sidebar.left`、`main`、`sidebar.right` 和 `overlay`。宽屏与抽屉共用项目及对话状态。项目树为单值插槽，按 Client 依赖规划加载顺序后者覆盖前者，项目菜单动作、右侧标签和设置区为列表。认证、审批、待答、Vault 与恢复入口由宿主持有。[Client 插槽](../extensions/api/contributions.md#client-视图与动作)

普通 Run 自动发现已应用且可用的 Host 工具，不需要逐 Agent 配置。静态目录来自 `keiko.contributes.tools`，发现不激活也不占用实例。快照固定版本、摘要、激活 ID 和代际。完整模型调用校验参数后取得目标扩展引用，Auto 每次审批（含读取），Full 免工具审批。获准后才等待同代按需激活，核对 `ctx.tools.register` 绑定的完整目录。复核权限并确认执行意图持久化后，由私有 IPC 回调原实例。工具的 `ctx.api` 反向请求只允许免权限点的基础只读操作。已分发的写入或执行结果不明时以 `TOOL_OUTCOME_UNKNOWN` 收口。历史或跨代际的未完成调用禁止重新分发。Vault 写入逐次审批，`secretBindings` 只交付宿主受管 MCP 执行器。类型化 Host 业务调用也走私有 IPC，并复用 Gateway 业务校验与持久化规则。

管理员信任授权覆盖 Host 的系统账户权限及 Client 的同源页面权限。子进程退出隔离故障并回收其 ESM。客户端按独立目录同步激活，旧门面失效后停止处理。扩展卸载保留私有数据与密钥。v5 继续读取原安装记录、会话和工具审计。[安装及数据记录](../database-schema.md#extensions)

Gateway 根路径承载 Web 客户端的构建产物，页面与 `/assets/*` 仅在 GET/HEAD 请求中公开加载，并保留 Origin 校验，不校验请求 Host 白名单。无有效凭据时，Web 通过 `/v1/auth/mode` 区分首次建号与账号登录。尚未初始化时，可从任意来源创建首个管理员并取得用户 JWT，不要求 Gateway Token，详见[认证接口](../reference/http/rbac.md)。跳过建号进入单机模式仍使用 Gateway Token。Web 通过受保护的 `/v1/gateway/status` 确认实例身份，按实例保存登录凭据；业务 HTTP/SSE 继续使用 Bearer 鉴权。退出登录清除凭据但不取消服务端任务。Web 资源输出到 Gateway 的 `dist/web/`，随源码包与原生产物共同分发，不形成应用之间的运行时依赖。

[工作区终端](../reference/http/terminal.md) 是已认证管理员直接操作 Gateway 主机的入口。Gateway 进程内的终端会话持有以服务账号运行的 PTY，工作区校验决定初始目录，不构成 Shell 沙箱。同一时刻只有一条 WebSocket 可操作该终端；连接通过绑定来源的一次性票据附着。异常断线时保留原 PTY 5 分钟，同一页面可按已渲染序号续传有限输出，不重放输入；显式关闭、注销、授权失效和停机时回收。终端不写入会话历史或向模型注册工具，不跨页面刷新或 Gateway 重启恢复。

当前页面工程为 `apps/web`（`@keiko/web`）。React Router 在 `App.tsx` 装配连接、会话及设置页面，具体实现位于 `src/pages/`。URL 决定会话选择与设置分类；根路径为新会话草稿，数据刷新不恢复本地会话偏好。任务台基础配置进入页面时加载，之后按操作、页面激活及任务事件同步相关数据，空闲会话、待生成标题和展开的执行链路不再定时轮询。未连接时保留目标页面并转到 `/connect`，鉴权失效时卸载业务页面；业务页面离开时释放请求与订阅。Gateway 按明确的页面路由模板提供 GET/HEAD HTML 回退，不放宽 API 和静态资源的访问边界。路径和生效方式见[Web 页面与路由](../configuration.md#web-页面与路由)。`apps/desktop` 使用 Swift/AppKit 与 Windows WinForms 提供菜单栏/托盘及独立 guardian，通过私有管道启动随附 Gateway，复用系统浏览器中的同一 Web；不内嵌 Chromium，不直接跨应用导入源码。共享契约位于 Protocol。当前宿主与打包已接源码，尚未构建或运行验收，桌面更新执行器仍待实现。Web 请求显式使用 `web` 客户端标识，本地对话来源显示为 `Web`；SDK 默认使用 `web` 标识。

Gateway 的 `instanceId` 为数据目录级持久身份，正式启动在实例锁内从 `config/gateway-identity.json` 读取，仅文件缺失时生成 16 个 URL 安全随机字符；不回写应用配置，不绑定数据库或机器路径。进程归属须另核对 PID、启动时间或指纹。Web 支持同一浏览器的多个标签页分别连接不同实例，按认证状态响应固定每个文档的实例归属，实例相关本地偏好和更新缓存按 ID 区分，同源不同基础路径可以并存；发现实例变化或在加载扩展后切换认证时重建文档。生成、迁移与克隆规则见[持久实例身份](../configuration.md#gateway-持久实例身份)。

外部渠道在 Gateway 侧适配协议，无独立 Agent 内核。连接认证后在统一准入内先跨 Agent 库排重，未命中再由绑定、Peer 和 `dmScope` 选择实体 Session。渠道与 Web 复用 `SessionInputService` 唤醒和调度；数据库保证同一 Session 最多一个未结束 Run，执行器物理退出后再调度下一条。共享私聊或群聊只在来源完全相同的情况下引导当前 Run；不同 Session 使用全局和 Agent 容量槽并行。`ChannelManager` 管理账号准入、认证与换 Bot，`ChannelMessageDelivery` 负责正式发件和内存预览。见[渠道架构方案](../specs/channel-architecture-redesign.md)及[渠道 API](../reference/http/channels.md)。

Web 在外部会话中使用 `web` 来源，每条文本输入固定认证操作者和可选的单个目标收件引用，独立排队，沿用会话历史和渠道工具边界。Web 始终显示完整对话并处理审批。选定目标时，成功完成事件与主动发送待办同事务落库，发送前复核操作者、当前路由、账号和 Peer，只有本轮最终回答进入该渠道。详见[会话输入 API](../reference/http/session-inputs.md)。

## 4. Agent 与模型

`AgentConfig` 包含稳定 `id`、`modelId`、系统提示、运行限额和可选 `workspace`。启动声明支持绝对路径或 `~/...`；Gateway 将 `~` 展开为运行用户的主目录后装配，创建 Run 时校验存在性和资源授权。Session 创建后不可改绑 Agent。未配置模型时允许启动，运行时和 Agent 摘要以空字符串表示未绑定，不补造模型 ID；任务执行前须由会话或 Agent 选择可用模型。未知 Agent 或显式指定的未知模型必须明确失败，不回退到默认配置。

既有 Agent 通过 `GET/POST /v1/agents/:agentId` 查询有效配置和更新名称、模型、默认目录及访问模式；详情与写响应使用与列表摘要相同的结构化字段。更新先完整校验及核验宿主托管边界，再一次原子保存对应 agents[]，成功后同步共享运行时，供后续新建与恢复执行使用。准备中和已接管任务保持本次内存配置；恢复时重新解析当前提示词、模型、目录及依赖，会话显式偏好继续优先。宿主托管字段不能覆盖，模型必须已启用，目录保存时校验格式、创建 Run 时校验存在性和授权；Agent 名单另可通过 `POST /v1/agents` 和 `DELETE /v1/agents/:agentId` 在线增删，默认路由保持不变。创建先准备目录、档案和数据库，再保存并发布运行时；省略字段继承应用默认值。删除前须预览确认；默认 Agent、未结束任务、准备/执行器及管理文件操作占用时拒绝，历史会话本身不阻止删除。删除同步清理专属数据及固定 `<dataRoot>/workspace/<id>/` 目录和全部内容（含显式指向该路径的配置，存在共享引用时拒绝），移除全部目标渠道绑定并停用受影响账号，保留项目/工作树及外部目录；失败保持门禁。通过八列共享 jobs 记录 agent.delete、session.delete 与 channel.messages_cleanup，args 固定、result 由业务定义，不保存通用步骤检查点；启动先恢复隔离再发现并打开 Agent 库，停机等待同步及后台 Job 退出。宿主显式装配 Agent 时拒绝在线增删。详见 [Agent 配置管理](../reference/http/agents.md#7-部分更新智能体配置)和[新增与删除](../reference/http/agents.md#8-新增智能体)。

目录配置按 Agent 自身声明、嵌入式宿主默认值、自动目录的顺序解析。未配置 `workspace` 的 Agent（包括 `main`）由 Gateway 在启动或在线创建时、实例锁保护下创建 `<dataRoot>/workspace/<规范小写 agentId>`，并将真实绝对路径写入运行时配置，不回写 `keiko.json`。已有目录在初始化时保留内容，POSIX 权限收紧为 `0700`；永久删除时统一按固定路径和预览确认的目录 dev/ino 清理，不要求额外归属记录。符号链接、文件占位、大小写冲突或初始化失败拒绝启动。显式配置的目录不代为创建，运行期间删除的自动目录也不在创建 Run 或工具调用时重建。

Agent ID 按 ASCII 大小写不敏感规则解析并统一为小写，默认 ID 为 `main`。Gateway 从 `<dataRoot>/agents/<agentId>/` 显式管理 USER、IDENTITY、SOUL、AGENTS，每次新建与恢复执行读取最新文件并在内存中保留正文与 SHA-256。按“Pi 基础提示词和工具指引、宿主固定身份与执行规则、IDENTITY、SOUL、USER、默认 AGENTS、工作区 AGENTS、MEMORY、人物 INDEX、群组 INDEX、系统时间”装配；当前目录 AGENTS 须满足文件读取策略，不扫描祖先或子目录。Pi 保持 `noContextFiles: true`，Agent 档案目录不成为通用工具授权根。源正文不写入 runs，恢复重新读取当前文件。

管理端通过 `GET/PUT /v1/agents/:agentId/instructions` 独立编辑 Agent 专属 `AGENTS.md`，Web 在智能体详情的“默认工作约定”中提供入口。只允许既有且未删除的 Agent，复用 HTTP 鉴权和删除占用门禁；同步读写按最新四份档案校验单文件及总量预算，使用原始字节 revision 和单文件原子替换，不写入结构化配置，不扩展聊天档案工具职责。冲突或结果未知不自动重放，页面保留草稿；保存对后续新建和恢复执行生效，工作区规则仍由实际目录独立提供。接口与错误边界见 [默认工作约定管理](../reference/http/agents.md#10-读取和编辑默认工作约定)。

普通聊天通过 `AgentProfilePort` 提供 `profile_get` / `profile_update`，仅操作当前 Agent 的 IDENTITY、SOUL、USER，不操作 AGENTS 或工作区规则。获准聊天的用户共用修改权限，扩展通过普通 API 提交的新 Run 沿用普通规则；宿主核验持久化 Run 来源、正式用户输入、生命周期及 revision，工具意图先持久化。工具声明默认 allow，显式策略与 Auto/Full 沿用统一语义，无档案专用审批分支。能力在每次执行的内存配置中装配；保存对后续新建与恢复执行生效。

使用说明和设置流程由安装包内置 Skill `keiko-guide` 承载，以摘要发现 → 入口索引 → 相关专题渐进加载，不向全局系统提示词注入设置流程。固定来源优先级为 Agent → 工作目录 → 用户 → builtin；内置资源与其他 Skill 统一发布不可变 Bundle，每次新建和恢复执行都选择当前 Bundle。用户明确设置或回答设置问题后由模型按指南调用工具，语义意图由指南约束，宿主不使用关键词解析器或设置状态机。不向正式回答追加自动邀请，不维护邀请状态或同步邀请上下文；企业微信进入聊天欢迎语可提示设置入口，自定义欢迎语优先。

长期记忆直接保存为 Agent 专属 Markdown，作为内置能力始终启用，不提供配置开关；日记时区跟随应用 timeZone，不新增记忆表或 SQLite FTS。每个普通新 Run 完整注入 MEMORY.md 与两个固定索引，日记和人物／群组详情通过五个受控 `memory_*` 工具按需检索、读取、写入或删除。写入在意图持久化后核对正式用户来源，以 revision 校验和单文件原子替换提交；不承诺与执行数据库之间的跨存储事务，结果未知不自动重放。删除不撤回已产生的历史正文与压缩摘要。容量、并发和遗忘边界以 [记忆管理 API](../reference/http/memory.md) 为准。历史召回通过原 Agent Store 有界读取终态 Run 的正式历史，渠道查询受可信 runtimeKey 限制；记忆文件仍按 Agent 共享。历史推导由无工具 Pi Session 生成独立维护草稿，管理者审核后逐文件保存，不创建业务 Run 或追加其终态事件。来源起点、维护 Worker 和停止收口见同一 API 文档。

`PiModelCatalog` 从 Gateway 的模型配置和独立凭据存储生成 Pi Provider 定义：

- `openai-chat-completions` 映射为 Pi `openai-completions`。
- `openai-responses` 映射为 Pi `openai-responses`。
- `anthropic-messages` 映射为 Pi 原生 `anthropic-messages`，用于 Claude；API Key 由 Anthropic SDK 使用原生鉴权发送，不额外注入 Bearer 头。
- `google-generative-ai` 映射为 Pi 原生 `google-generative-ai`，用于 Gemini Developer API；Base URL 包含版本路径，API Key 由 Google SDK 使用原生鉴权发送，不额外注入 Bearer 头。
- Base URL、API Key、供应商模型名、上下文窗口、视觉和推理能力直接注册到 `ModelRuntime`。`contextWindow` 留空时不施加本地上限、不计算使用率且不自动压缩；适配到 Pi 内存模型时以 `0` 表示不按窗口裁减请求预算。显式设置窗口后按其 90% 触发 Pi 自动压缩，手动 `/compact` 始终保留。
- 模型思考等级从 Pi 内置目录默认填充，`reasoning` 由有效等级派生，不提供独立开关；允许覆盖 `thinkingLevels` 和 `defaultThinkingLevel`，不以目录枚举限制可选档位。Claude 原生协议另支持 `thinkingMode: adaptive | budget`，投影到 Pi `compat.forceAdaptiveThinking`。会话可选择 `thinkingLevel`，保存到 `Session.thinkingLevel`，通过 Pi 原生 `AgentSession` 参数执行。显式等级恢复时继续校验当前模型是否支持，省略时使用当前模型默认值。
- API Key 不进入 Agent、Run 快照、对话记录或日志。
- 确定性测试使用 `CustomPiModelCatalog` 注入遵守 Pi 流协议的模型。

[Orca Token Plan](../reference/http/model-providers.md#orca-token-plan) 是交互会话的独立模型来源，不写入普通供应商配置，也不作为 Agent 默认模型。Gateway 以公开客户端使用 RFC 8628 设备授权，无回调；用户在 Orca 确认后，Gateway 在有效期内后台轮询并提交凭据。每个实例共用一份凭据，消耗授权人的个人积分。`Session.modelId` 沿用 `orca-<packageId>/<modelId>`，已存在的同名自定义提供商优先。授权代次只进入私有状态和运行配置指纹；换号或解除授权后，旧执行器不能借用新凭据，后续执行按当前账号的同一套餐和模型解析，不跨套餐回退。

- **查询与调用分离**：授权成功、查看额度和手动刷新才查询套餐、余额及模型。Gateway 将脱敏目录绑定到实例、issuer、客户端和授权代次；重启可恢复目录和 Orca 声明的推理档位，不保存余额；缺省档位不从内置模型目录推断。查询失败保留同一授权下上次成功的目录，成功返回的空列表或明确停用则移除。选模、提交、恢复、工具续轮与压缩只读本地路由，不等待在途查询，也不用缓存余额或套餐日期判断能否调用。实际权益由 Orca 在调用时检查。
- **出站与重试**：沿用 Pi 原生序列化和 SSE 解码，按已声明的端点依次优先选用 Responses、Chat Completions、Messages 或 Gemini。Gateway 只向固定地址发送，注入 Bearer、套餐头和每次逻辑请求独立的幂等键。凭据临近过期时按需串行续期；只有明确的流前 401 可沿用原键重发一次。积分不足、权限不足、模型不存在、限流、超时、断流及空响应均不自动重试、不刷新目录。关闭套餐路径的缓存预热和额外标题生成；恢复时不自动重放可能已计费的未完成请求。

模型配置修改对后续新建和恢复执行生效，已接管的执行保留本轮内存配置。Web 通过 Session 创建与 POST 保存 `modelId`、`thinkingLevel`、`workDirectory`，已有会话以服务端值为准，本地只记住新会话草稿默认模型和等级。会话未指定模型时继承当前 Agent，未指定等级时继承当前模型默认值；切换模型未提交等级时清除旧等级。Run 不保存这些偏好，恢复使用当前 Session 和 Provider 配置，不比较旧模型指纹。

Gateway 创建 Run 时把当前日期、时间和时区附加到系统提示词，并随提示词一起固化。宿主时区默认跟随 Gateway 所在操作系统，可显式配置为 UTC；同一设置也用于企业微信审批卡片等 Gateway 生成的可见时间。持久化和传输时间戳始终保持 ISO 8601 UTC，恢复不会刷新旧 Run 的时间上下文。

## 5. Run 执行

`PiTaskRuntime.start` 的执行顺序：

1. 校验 Session 生命周期与可信执行来源，在当前 Runtime 内存中按 Session 和幂等键合并提交；匹配时共享创建结果或返回原 Run 的当前句柄，不重新执行，不重新读取 Project 或 Agent 默认目录。内存最多缓存 1 小时和 1000 条成功记录；本地直发另在准备附件、模型和工作区之前查询首次受理摘要，重启、缓存过期或淘汰不影响同会话重试。新建再校验 Agent、模型和工作目录选择；渠道 Run 必须匹配持久化入站来源，已绑定时直接读取原 Run，待创建时必须为 `starting`；扩展通过普通 API 创建本地 Run，不再新增扩展来源。
2. 解析实际目录、资源授权、工具策略和工具版本。
3. 在存储准入门禁内复核实际选中的项目目录未变化（名称/简介不参与），于所属 Agent 库事务中创建 Run 和 `run.created` 事件；新输入的消息 ID、顺序与角色作为事件提交索引保存；显式编辑和继续走原 Run 重开入口。
4. 唯一 Runtime 在启动异步驱动前同步登记 `active` Map 和 Session 执行所有权，同一 Run 的并发入口共用执行器；旧 Run 即使已写终态，也须等工具、嵌套调用、输入提交与事件投影全部退出后才释放 Session 门禁。Pi Runtime 的 RunConcurrencyGate 按全局 8、单 Agent 4 限制占用；渠道/本地持久队列在创建 Run 前同步预约，满载时原队列回退，不留空悬 Run。实例锁保证同一数据集合只有一个 Gateway 驱动。
5. 从 Agent SQLite 按追加顺序恢复内存 SessionManager，并捕获后续完整 Entry。
6. Keiko 显式装配本次执行的资源、已应用的可用 Host 工具和受控 Code Mode，按内存配置注入指定 Skill 目录。Pi 默认工具、扩展、技能发现、模板和工作目录上下文发现关闭。
7. 仅把 Keiko 当前策略允许的 Pi 原生工具定义注入 `createAgentSession`。
8. 调用 `session.prompt`，后续模型与工具轮次由 Pi 驱动。
9. 把 Pi 文本增量、消息、模型用量和压缩事件投影到 SQLite。
10. Pi 空闲且没有错误时提交最终结果并把 Run 转为 `completed`。

执行失败保留稳定错误码，并将可取得的底层错误详情在凭据脱敏后与 `run.failed` 同事务持久化，供 SSE 和 Run 查询使用。执行器与启动恢复在失败终态提交后向宿主报告任务、Session、Agent 和模型标识；宿主默认记录 ERROR 日志，诊断回调异常不得改变任务状态。失败收口本身异常时另记诊断，不补造已提交的终态；错误详情不序列化完整模型请求或凭据对象。

宿主诊断统一由 FileLogger 写入有界文件：HTTP 失败边界与异步宿主操作分别记录请求 ID、操作 ID、失败阶段和脱敏异常链，普通 JSON 错误及页面提示提供相同定位标识。扩展操作在静态预检前建立，版本不兼容显示实际插件和当前／要求版本，并在所有管理入口映射为固定 400；共享宿主仍校验全部启用目标。子进程启动诊断有界保留，激活错误在公开归一化前通过 IPC 记录；日志文件不可写时回退 stderr。诊断不采集请求体、配置、工具参数或业务正文，不作为调度事实或重试依据。实现及默认过滤、生效方式见[日志配置](../configuration.md#日志)，源码尚未运行验收。

无任务且无附件的 `/plan` 只进入会话计划模式；本地 `/plan` 携文件、图片或混排附件与 `/plan <需求>` 一样交由模型，标签形式同理，不要求额外正文。Web 独立指令复用 Session POST，不创建 Run 或调用模型，空白草稿在首次创建会话时保存选择。HTTP/渠道发送独立控制指令时复用 Run 并以固定确认完成，不启动 Pi AgentSession 或请求模型；带需求时在执行视图去除命令，保留任务、引用及附件，原始指令仍保留在 SQLite 正式历史。每次新建或恢复执行从当前 Session.mode 装配调查及计划保存指引，普通模式显式覆盖历史计划指引；同一次执行的压缩沿用本轮内存配置，恢复重新装配。Session `mode` 是控制事实，切换在统一存储准入与空闲检查后保存；模式切换不改变工具集合、Auto/Full 或审批规则，不提供强制副作用隔离。

普通本地及渠道新 Run 默认追加 `plan_list/get/write` 受控工具，由 Gateway 的 `SessionPlanService` 通过 Protocol 端口管理当前会话计划，不扩大通用文件访问。计划模式先核查现状、澄清影响方案的决策，不安排依赖未决答案的步骤；形成可实施方案后保存 Markdown 文档，同一需求的方案变更更新原计划。唯一允许的文件写入是 `plan_write`，其他实施须退出模式。文档保存在 `<dataRoot>/agents/<agentId>/sessions/<sessionId>/plans/<主题>-<6位随机字符>.md`，主题和随机后缀由宿主规范化、生成，文件名固定，随机字符使用 `a-z0-9`；与项目及工作树无关。工具意图先持久化，文件队列内复核 Run/Session 生命周期及来源，更新使用 revision 与原子替换；同一创建调用不重复落盘，结果未知不重放。列表、预览和下载按会话鉴权读取，Web 复用 Markdown 侧栏，不提供任意宿主路径。读写计入删除占用，逻辑删除后不可访问，现有清理 Worker 在本地删除事务提交后删除整个会话目录并重试失败清理。退出模式保留，重置后仍归属旧实体。不新增数据库表或迁移，恢复按当前配置重新装配工具。字段、命名、限额及生效边界见[计划模式](../configuration.md#计划模式)和[会话计划文档 API](../reference/http/plans.md)。

Web 从本轮正式 `plan_write` 成功结果生成回复末尾卡片，按计划 ID 保留该轮最后一次实际变更；不从正文猜测写入，不新增持久化状态。新旧卡片均按稳定 ID 打开同一文档的当前版本。空闲且允许直接发送的本地会话点击“实施”后，Web 读取当前修订并调用专用入口；创建 Run 和必要的普通模式切换同事务提交。实施目标由 `run.created` 保存，Pi 原生 `prompt()` 只驱动模型上下文，不提交正式用户消息。不入队、不修改草稿及权限，结果未知先核实，不自动重发。见[方案卡片与实施入口](../reference/http/plans.md#实施指定修订)。

精确、独立的 `/compact` 仍创建 Run 并遵守 Session 并发互斥，但跳过普通 `session.prompt`，直接调用 Pi `AgentSession.compact()`。指令沿用 Run 原始输入，固定确认保存于同库非模型 custom Entry，提交索引保存在事件中，不注入 Pi 模型上下文；所有渠道会话（包括 `main` 不隔离共享私聊会话）均复用同一 TaskRuntime 行为，已授权用户的指令沿用普通输入的队列容量控制。

`dmScope` 仅决定外部私聊历史的归并范围，不限制授权用户执行会话控制指令。外部渠道收到精确、独立的 `/new` 或 `/clear` 时，直接通过原子接收事务创建新 Session 并切换同一路由的当前指针、保留旧历史，无需额外开关或二次确认。共享私聊会话的所有私聊入口随后接收的新消息使用新 Session，旧 Run 和已接收队列在历史保留期内仍绑定旧 Session。历史自动清理默认开启，仅对 archived 历史按创建时间加 30 天动态计算到期；到期先持久化全局 session.delete Job，再以本地事务写取消意图，Session 保持 archived，关闭队列及投递，再取消未结束 Run 和审批。所有执行入口从未解决 Job 恢复删除门禁，实际执行与发送退出后由同一 Job 删除实体并清理原目录；创建键绑定随实体删除，摘要保留于未完成 Job；关闭策略不撤销已冻结状态。启动自动恢复前先冻结到期历史，具体策略见 [配置参考](../configuration.md#历史会话自动清理) 与 [会话接口](../reference/http/sessions.md)。重复回调沿用原接收结果；升级前已拒绝的共享会话指令保持原结果，不重新执行。

外部消息渠道收到精确、独立的 `/stop` 时，宿主只在活动 Run 的原渠道账号、Peer 和发送者与指令一致时，才在接收事务中锁定该 Run 并持久化取消意图，再调用 `TaskRuntime.cancel`。该指令不创建 Session 或 Run、不进入模型上下文；没有可控制的活动 Run 时返回固定提示，重复消息不得影响后续 Run。

普通 Run 不设置总时限；规则触发的自动化另有 30 分钟绝对截止时间。普通模型请求从实际调用流开始，独立执行整轮上限（默认 15 分钟）与连续无有效输出上限（默认 5 分钟）；正文、可见推理和工具参数增量只刷新空闲预算，分别以 `MODEL_TIMEOUT`、`MODEL_IDLE_TIMEOUT` 收口。Pi 压缩不暴露这些增量，只使用整轮上限。单次工具和审批另有独立超时，question 人工答复不设置期限。模型轮数默认不限，`maxModelTurns` 为非负安全整数，`0` 表示不限轮数，正整数启用上限；无论是否限额，轮数仍在每个 Pi `turn_start` 上递增并检查上限，真正发起普通模型流前持久化 `model.request_started`；`Run.modelTurns` 从这些业务事件的最大 `turn` 派生，包含已登记后运行中、失败和中断的轮次，压缩及登记前失败不计，`runs` 不保存轮数副本，Trace 丢失不影响限额。

工具参数生成期间不展示、不统计字符数，不投影或发布进度事件；参数增量仅刷新模型空闲预算。响应完整提交前不创建工具执行意图，不执行工具。请求结束的 `model.request_finished` 记录首段有效输出、生成阶段和整次请求的耗时，缺失用量保持 `null`；观察事件与诊断均不改变 Pi 作为执行内核的边界。

系统观察使用 OTel SDK → 本地 SpanProcessor → SpanExporter → 存储 Worker，写入独立 `<dataRoot>/data/telemetry.sqlite`。由 `KeikoApp` 显式启动，在执行器、扩展和后台工作退出后限时 flush 并关闭 Worker，不依赖全局运行时容器或全局 TracerProvider。连续执行段新建 Trace，提交、人工等待后的接续及恢复通过 Span Link 关联，不重开旧 Span。模型、工具、HTTP、渠道、扩展及后台工作使用白名单属性；观察不调度、不重放工具、不参与业务事务或覆盖业务终态。扩展内部 IPC v5 的追踪字段为 W3C Trace Context，结束观察以低优先级有界帧回传，Gateway 核验激活身份后单点落库。默认保留 7 天，无数据库大小策略，允许队列满或崩溃导致观察缺口；OTLP 后续再实现。会话 Token、缓存和性能统一由 Telemetry Worker 从保留期内模型 Span 聚合，合并并去重尚未落盘的已结束观察；首段延迟取有效均值，速度为同一批成功普通请求的累计输出 Token / 累计请求秒数（端到端请求耗时）。统计允许缺失、延迟以及随清理减少，无有效样本为 null；观察不可用不阻断业务读取。业务库不保存模型调用统计表。接口见 [Trace API](../reference/http/traces.md)。


新 Run 继承默认限额，Agent 自身配置优先于全局配置。每次恢复使用当前限额，不清零已消耗轮数，已有审批保留原有效期；幂等重试只返回原 Run。启用轮数上限时，尝试进入超过上限的下一轮会以 `MAX_TURNS_EXCEEDED` 失败；Desktop 和共享渠道投递 Worker 显示达到轮数上限的提示，用户可在当前会话发送新消息创建新 Run，复用历史继续任务。

自动驱动和迟到回调不能改写终态 `completed`、`failed`、`cancelled`。用户显式编辑或继续可重开最后一个已结束的本地 Run，必须等待旧执行器、工具与事件投影全部退出，再在事务中检查 Session 单活跃和渠道队列。取消传播 `AbortSignal` 并中止 Pi Session，但不回滚已经发生的物理副作用。

用户仅可对最后一轮失败或停止的普通 local Run 发起继续，正常完成、独立 `/compact` 和独立 `/plan` 拒绝继续。`POST /v1/runs/:runId/continue` 将原 Run 重新置为 pending，保留原文、正文、工具结果与执行历史，不创建新 Run 或正式用户消息；Pi 写入新的执行段标记，通过隐藏 custom message 继续原上下文。配置从当前 Session 与 Agent 读取，轮数继续累计。`run.reopened` 和其操作幂等键确定恢复边界，自动恢复仅处理本段工具与审批；历史未知副作用只提示模型核对，不重放旧调用。Pi 输入写入前失败可补齐原文字、附件和引用，已执行但原上下文缺失时拒绝猜测。Web 原位追加正文和工具过程，复制、文件修改和 Todo 均取同一 Run。详见 [Run API](../reference/http/runs.md#异常重试与继续对话)。

## 6. 工具与审批

Pi 保留内置模型工具名。MCP 与 Host 扩展工具按来源、提供方和工具 ID 生成双下划线分隔的模型名，内部使用 `mcp/` 和 `ext/` 稳定身份。名称长度上限为 64，超长或缺少 ASCII 标识的片段使用确定性摘要，规范化重名在创建 Run 前拒绝；具体规则见[配置参考](../configuration.md#agent-工具与启动)。内部身份继续用于策略、审批和持久化，模型名只精确反查当前目录；不按模型 API 分支或实现开发期旧名称迁移。

普通新 Run 默认提供原生 Code Mode，模型按需使用 `codemode`，沙箱首次调用加载；保持 `on` 模式、普通工具和现有串行调度，关闭 `models.*`。父脚本只做编排与审计，每个子调用继续经过 Keiko 原有授权和审批。子调用完整保存在调用记录中，主对话只保存父输出；SSE 携带可选 `parentToolCallId`。恢复重新装配当前能力，Gateway 重启后未完成脚本保守失败，未知副作用禁止重放。预算见[配置参考](../configuration.md#code-mode)，事件与恢复规则见 [Run API](../reference/http/runs.md#code-mode)。

Pi 默认工具不通过自动装配通道启用，避免绕过 Keiko 策略层。提示词保留 Pi 原生基础提示词及当前活动工具的 `promptGuidelines`，Keiko 将本次内存执行配置中的固定身份、宿主规则与档案上下文通过 `appendSystemPrompt` 追加；显式关闭 Pi 本地 `SYSTEM.md` 发现，保持宿主对正文来源的控制。工具适配保留原生参数预处理、约束采样和提示元数据，读取指引补充内容有效性及必要补读规则；`read` 的 `offset` / `limit` 保持可选，目标行范围未知时省略 `offset`（默认 `1`），定位特定区段时依据当前文件的搜索结果或明确行号；分页只使用同一文件的结果明确给出的续读偏移，不按页大小推算。普通文件和 Skill 文件的有效读取结果沿用 Pi 原生实现；偏移超过文件末尾时保留请求行号和总行数，以 `TOOL_ARGUMENT_INVALID` 提示核对路径、行号或从首行重读，不自动改写偏移；编辑参数与预处理沿用 Pi，唯一、不重叠匹配及增强错误由 Keiko 本地实现，并复用 Pi 公开的同文件修改队列与 diff 接口，不修改第三方依赖。候选计数与匹配空间对齐：精确命中时只统计精确候选，无精确候选才进行容错归一化；重叠候选也计为多处匹配。全部原文均精确命中的批量编辑不再因其他区段归一化后相同而误拒绝；同次调用只要有一项需要容错，仍沿用 Pi 的整批归一化空间，无法区分的候选继续拒绝。多处匹配、原文缺失及编辑重叠使用专用错误码，全部预检完成前不写入；重复匹配输出前八个候选起始行号，并引导模型补读、补充区分上下文后重新调用。编辑与搜索工具使用独立版本标记，同次执行内固定实现和匹配规则；恢复重新装配当前版本，原审批仍须匹配对应调用。Keiko 按 Pi 工具契约注册以下工具定义：

- `read`
- `bash`
- `powershell`
- `edit`
- `write`
- `grep`
- `find`
- `ls`

宿主文件工具按原始路径拼写做授权与 I/O，前导 `@` 和 Unicode 空格保留为文件名的一部分。Pi 的拼写回退在宿主文件调用中关闭。相对路径按本次工作目录解析，审批与恢复沿用已登记的参数。

普通与沙盒本地会话共用 `read` 的受管目标 `session-file:/<fileId>`。工具运行时先分流再做物理路径检查；沙盒非受管目标硬拒绝。Gateway 根据活动 Run 和同会话已提交的 MCP 来源、`fileRef` 和原件完整性授权。新版 MCP 的转存预算由当次 Run 决定，暂存文件与工具结果同事务发布；恢复沿用已提交引用，不重放调用。沙盒 `/inputs` 从对当前 Run 可见的结果重建，不授予宿主文件访问。见 [MCP 大结构化结果](../reference/http/mcp.md#大结构化结果与-read)。

`grep` 在兼容 Pi 参数结构与结果元数据的基础上扩展可选检索参数，执行由 Keiko 使用 `KEIKO_RG_PATH` 指向的 rg（源码运行未设置时使用 PATH）完成；`find` 通过公开的 `operations` 接口调用同一 rg 的文件枚举，不调用 Pi 的 rg/fd 下载逻辑。`grep` 默认使用 rg 正则与智能大小写（`literal` 默认为 `false`；省略 `ignoreCase` 时按 `--smart-case`，显式传 `true`/`false` 强制覆盖），并支持多模式 `patterns`（透传多个 `-e`，建议与 `literal=true` 配合做多词字面量检索）、`outputMode`（`content` / `files_with_matches` / `count`，默认 `content`）、`maxPerFile`（目录 `content` 搜索默认每文件 15 条，`0` 或单文件目标不限）、`type`、`includeIgnored` 与分页 `offset`。目录搜索以解析后的目标目录为 rg 工作目录并搜索 `.`，`glob` 规范化分隔符与前导 `./`（保留 `!` 取反），确保 `path + glob` 相对目标目录一致生效；模式含物理换行或正则 `\n` 时自动启用 `--multiline`。正则模式下仅当 rg 报告 `regex parse error` 时，对字符类 `[...]` 之外且非合法量词或 `\p{}`/`\u{}` 等转义序列的裸 `{`/`}` 执行一次保守转义重试并附透明说明；其余正则、glob 或 file type 语法错误返回 `TOOL_ARGUMENT_INVALID`，不自动降级为整串字面量。搜索显式关闭 rg 用户配置，默认遵守 `.gitignore` 且排除 `.git/**`（非 Git 目录额外排除 `node_modules/**`）；显式传 `includeIgnored=true` 仅放开 `.gitignore`（不突破 `excludedRoots` 与路径授权边界）。`find` 按全小写模式启用 `--iglob` 恢复 smart-case（Skill 清单匹配保持一致），支持可选 `includeIgnored`，并在有界候选窗口（默认 2000 项）内按修改时间倒序排列。`grep` 默认返回 100 项、每行最多 500 字符，`find` 默认 1000 项，两者输出最多 50 KiB。无匹配与搜索目标不存在均作为正常工具结果，分别保留无匹配（非秘密调用下附带过滤或模式提示）、路径缺失的文本提示，不标记为工具失败；`grep` 对路径缺失仅归一化目标授权检查的 `FILE_NOT_FOUND` 和目标 `stat` 的 `ENOENT`，权限拒绝、路径类型错误、rg 无法启动等仍按失败处理。进程读取单条记录上限为 1 MiB：`find` 超限时明确失败，`grep` 以 O(1) 内存跳过超长单行并在结果中汇报受影响文件与条数，避免压缩文件中断整次搜索；取消或达到输出上限时终止并等待子进程退出。Skill 的 `read` / `ls` / `find` 仍按 Run 固化的清单与摘要执行，不借助磁盘搜索或 `includeIgnored` 扩大资源范围。路径配置与分发见[配置参考](../configuration.md)。

普通新 Run 另装配 Keiko 内置会话任务组工具 `todowrite` 与 `todoread`（契约版本 `task-group-v1`）。任务组以会话级 `session_task_groups` 表持久化，每个会话至多一个 `active` 任务组，新建时由模型指定简短 `title` 并创建后固定，后续更新传 `groupId` 与 `title: null`；不向模型暴露 `expectedRevision`，后端内部维护递增 `revision`。工具可用时，除了在系统提示词、`<tools>`/`<rules>` 与工具描述写入同步规则外，隐藏 Pi 扩展还在每次模型请求的 `context_with_system` 末尾动态注入当前 `currentTaskGroup`（保留 Prompt Cache 前缀且免疫上下文压缩），提醒模型在阶段切换、里程碑暂告段落或最终汇报前先提交 `todowrite`。任务组写入在 `saveToolResultAtomic` 同事务内原子落库并同步写入内部 `session.task_group.state` 历史记录与公开 SSE 事件 `task_group.updated`；Run 结束、停止、失败或启动恢复时同事务将所接管的未完成 `active` 组收敛为 `paused`（保留步骤中断点）；`edit` 重开按历史记录重建回滚，`continue` 保留暂停现场。默认 allow，沿用统一策略，独立 `/compact` 不追加。详情见[任务 Todo 规划](../configuration.md#任务-todo-规划)。

普通本地新 Run 另装配受控 `question-v1`：在 Web 底部原输入区显示单选、多选或文字问题，每题始终可自填；工具描述要求仅合并相互独立的问题，有依赖时一次只问一题，根据回答决定下一题；同步等待将 Run/工具置为 `waiting_input`，回答或跳过后继续同一个 Pi Session。问题、答案、状态及事件在 `run_questions` 中保存，等待不计入工具超时且不设置答复期限，取消、终态或会话清退收口 pending 问题。重启复用原 ID 与答案，SQLite 已确认的完整工具结果只补入缺失的 Pi 上下文，关闭时的临时错误结果不能替代真实答复。Full 仍需用户回答，显式策略有效；Code Mode 子调用在创建前拒绝。企微等 channel 来源不装配，继续文字追问；Web 共用同 Session 时仍服从单活动 Run 与渠道 FIFO。恢复按当前配置重新装配。

`PiToolRuntime` 是工具调用的执行边界，负责：

- 内置工具从共享注册表解析，MCP Tool 按本次内存依赖从 `ToolCatalogPort` 解析，不写入共享注册表。
- 每次新建或恢复执行时，在内存中固定已启用且目录就绪的 MCP Server 完整 Catalog；初始只向模型暴露 `mcp_search`，搜索后最多按需激活 8 个匹配 Tool。
- MCP Server 的 `enabled` 是唯一访问边界，不存在 Agent 绑定、Tool 白名单或逐 Tool MCP 策略。
- Gateway 启动时尽力刷新已启用且缺失或过期的 Catalog；单个 Server 失败不阻塞其他任务，禁用 Server 不建立连接。
- MCP Tool 在审批后执行 `prepare`，将 `running` 状态与 Server 执行身份原子落库，再执行 `dispatch`；任何已进入 `running` 但未确认结果的调用都禁止重放。

MCP 连接、协议协商与物理调用统一使用 `@earendil-works/pi-mcp`，不再依赖独立的官方 MCP SDK。Keiko 通过 Pi 的公开接口施加连接总时限、环境白名单、同源请求与消息大小限制；目录逐页读取以保留宿主上限，Catalog 变更通知立即使当前连接的目录校验失效。Pi 内置 MCP Extension 仍不自动加载，远端 Tool 必须经过 `PiToolRuntime`，配置与凭据仅由 Gateway 的 `mcp.json` 保存，数据库不保存 MCP 配置镜像与目录表；Catalog 放在内存，每次启动重新发现后再恢复 Run，本次执行内配置与 Schema 不匹配时拒绝分发。管理 API 原子替换文件后发布内存配置，手工编辑通过显式重载接口重新校验后原子发布（不监视文件）；Run 创建、删除占用检查、目录替换与显式重载共享存储准入。执行摘要由实际配置与凭据计算；恢复按当前 MCP 配置和目录重新装配，不比较旧 Run 指纹，执行事实与禁止重放边界不变。OAuth 登录仍需另行接入。

1. 检查内置工具是否注册并出现在 Run 的 `enabledTools` 中；MCP Tool 检查其是否属于本次配置并已按需激活。
2. 对内置工具校验策略值只能是 `allow`、`ask` 或 `deny`；MCP Tool 在 Auto access 下固定进入审批，Full access 自动放行但仍校验 Server、快照和 Schema。
3. 使用同版 `@earendil-works/pi-schema` 和标准格式集校验工具 JSON Schema；本次受控目录包含内置、宿主、MCP 及 Code Mode 参数声明，新调用先执行原生预处理和 Schema 转换，再登记和授权，宿主对已登记参数只做严格检查。MCP 发现时也编译 Schema，未知类型、损坏声明或无法解析的引用拒绝缓存。
4. 确认工具版本与本次内存装配配置一致，防止准备期间注册目录发生变化。
5. 按当前执行期权限快照统一判定 Auto/Full、工具策略、资源边界和按次审批；接管及运行期切换均记录当前 `accessPolicy`，对 `ask` 创建或复用持久化审批。
6. 注入工作目录、授权根、排除根、环境引用、单次工具截止时间和取消信号。
7. 归一化异常并按 UTF-8 字节限制保存文本投影；Pi 会话保留图片和流式更新等原生结果。

工具意图必须在物理执行前写入 SQLite。Pi 只有在模型完整提交合法工具调用后才调用自定义工具，因此残缺流或未闭合 JSON 不产生副作用。

参数准备与执行检查共享编译结果：新调用使用 `parse`，已登记调用使用不转换的 `validate`；数字字符串、单值数组及可选 null 等语义直接交给 Pi 的 Schema 引擎。Pi Entry 保留原始输入，正常执行、Code Mode 子调用、正式消息投影和恢复使用同一次装配的参数声明。恢复可以用原始输入或当前准备值核对历史来源，但只沿用原登记参数，不修改已有审批身份；当前 Schema 不接受旧参数时提交工具失败。参数无效时沿用 `TOOL_ARGUMENT_INVALID`，给出有界字段路径和规则原因，不把完整入参复制到额外日志。投影失败保留原始 JSON，Pi 执行前拒绝的普通工具和 Code Mode 调用也保留失败事实；恢复对解析错误标记、截断或未完整结束的响应只补失败结果，仍禁止重放结果未知的副作用。持久化形态与结构版本不变。

Keiko 在每次执行的内存系统提示词中装配文件搜索指引，并作为 Pi 原生指引的补充：优先使用可用的 `grep`、`find`、`ls` 与 `read`，先限定相关目录和文件类型；Shell 搜索优先使用 `rg`，不可用时使用带 `--exclude-dir` 的递归 `grep`。依赖、版本控制和生成目录应在遍历前排除，任务明确需要检查时再纳入；`grep -v` 只过滤结果，不能减少扫描范围。工具宿主时限取配置的 `toolTimeoutMs` 与 30 分钟的较小值，默认 30 分钟；Shell 工具描述展示本次实际宿主上限。模型可用秒级 `timeout` 进一步缩短单次命令时限，省略时使用宿主限额，由 Keiko 统一计时与取消；本地 Shell 超时触发进程树终止后，宽限期内确认退出则保留已捕获的部分输出并以 `TOOL_TIMEOUT` 返回模型继续处理（同时提示核对局部副作用），宽限期内未能确认退出或崩溃恢复时仍按 `TOOL_OUTCOME_UNKNOWN` 终止并禁止自动重放。Code Mode 等待子调用排队、执行及审批时暂停父预算，每个子工具继续独立计时；显式脚本 `timeout_ms` 仍为整段墙钟截止时间。此指引不改写命令或扩大权限。

访问模式只有 `auto` 和 `full`。Auto access 在工作目录内自动处理原生读写和可保守识别的安全 Bash；普通目录外访问、未分类命令和 MCP 请求一次性审批，宿主敏感目录排除不可覆盖。Full access 对已启用且未显式 `deny` 的工具自动授权，不应用 Keiko 本地排除目录。`deny` 工具不暴露给模型，运行期仍重新校验以防快照或调用被篡改。

Desktop/Web 输入区只选择智能体，胶囊颜色标记当前访问模式。普通新会话不写权限覆盖，直接继承所选智能体的默认值；旧会话的显式覆盖仍优先。普通聊天 HTTP 入口保留 `chat:write`，仅显式 Full 会话的发起、编辑、继续、手动恢复、方案实施与执行相关的队列操作另外检查 `chat:full_access`，不拦截继承 Full 的普通会话。账号直接访问宿主资源、自动化及扩展准入沿用原边界。

Session API 仍支持保存 `permissionMode: auto | full | null`，null 应用当前 Agent 默认值；Agent 管理接口继续修改默认模式。会话权限允许在运行、等待审批、等待回答、准备执行和存在排队输入时更新，模型、目录和工作模式的混合修改仍要求空闲。`TaskRuntime` 持有会话级内存权限快照与进程内修订号，切换与工具准入共用短时串行门禁，锁顺序为会话权限门禁 → 存储准入 → Agent SQLite 事务。偏好、实际策略事件和审批取代同事务保存后发布内存；工具授权读取内存，不逐次查询会话权限。每次调用捕获固定快照，异步准备后复核修订，过时则重新授权。`running` 工具意图落库为执行边界，已准入调用继续持有原权限，尚未准入调用按新权限处理；MCP 网络准备和物理执行均不持门禁，Code Mode 子调用逐次复核。降级 Auto 前检查本次实际目录与附加目录，敏感目录不兼容则整次失败。准备期间的策略变更在最终准入重新装配；即使策略仍为 Full，普通直发、方案实施、编辑、继续和手动恢复也在同一门禁下复核是否变为显式覆盖。权限状态由准备入口、更新及执行器引用计数管理；最后一个持有者退出后移除，执行器等全部在途调用退出后才释放。其他执行配置及已加载正文保持本次结果。

审批只授权一个 `runId + toolCallId`，存储通过工具调用内部 ID 建立唯一关联。创建审批前先持久化调用及固定工具版本；调用名称和完整参数由登记边界核对，变化返回 `TOOL_CALL_CONFLICT`，审批不再重复保存请求哈希。恢复重新装配当前工具，版本、副作用范围或目标与原审批不一致时，该调用返回 `APPROVAL_CONTEXT_CHANGED`，由模型按当前配置发起新调用，不因此拒绝恢复整个 Run。批准后继续同一个 Pi Session；拒绝或过期形成失败的工具结果，模型可以继续解释结果。取消 Run 时，所有 pending 审批原子收口为 `cancelled`，迟到决策返回冲突。

企业微信可通过交互卡片提交同一审批：仅允许原账号、原 Peer 中的任务发起人操作，回调复核 Run 的来源快照、持久化入站事实和当前访问权限，复用既有原子审批事务。群内其他成员不能代批，卡片不携带工具参数。

## 7. 工作目录与资源

不提供独立 Workspace 实体、注册接口和目录选择；项目与 Agent 的 workspace 字段只表示默认执行目录，不依赖独立资源表。

Session 只保存可空的 `workDirectory` 路径，每次执行重新解析：显式路径优先，其次所属项目的 `directory`，无项目归属时使用 Agent 默认目录。普通文件夹与 Git 工作树共用一个字段，不保存目录来源 JSON 或 Git 元数据。项目会话将所选目录及所属项目附加文件夹纳入资源配置，未归组会话只有所选目录。

所有路径必须经过真实路径解析。项目、文件夹和 Agent 默认目录可位于任意磁盘，不设置宿主目录白名单。Auto access 的 V2 快照保留所选工作目录及项目附加文件夹的自动访问范围、排除根和仅覆盖所选内置工作区或工作树子树的例外；普通目录外访问可以申请一次性审批，宿主敏感目录仍拒绝。Full access 仍解析实际目标并受操作系统权限约束，但不应用 Keiko 本地路径边界。相对路径要求 Run 有实际工作目录；工作区根符号链接不得将敏感目录变成例外，批准后的目标变化必须重新申请。

Auto access 允许选择真实的 `<dataRoot>/workspace` 或 `<dataRoot>/worktrees` 子树；只有所选目录获得宿主数据排除例外，配置、凭据和数据库仍受保护。目录注册和选择只校验目录有效性及对应敏感目录排除，不依赖用户主目录或 Gateway 启动位置。没有实际工作目录时，绝对路径仍按权限校验，Shell 和相对路径返回 `WORKING_DIRECTORY_REQUIRED`。

目录选择保存在 Session，Run 不保存目录；实际路径、模型、资源根、排除根、工具集合、策略和版本均在每次执行时重新装配到内存。文件预览和历史召回目录筛选读取当前 Session 配置，已保存的工具差异按工具绝对路径展示。恢复读取当前 Project 和 Agent 配置并重新解析真实目录，继续校验敏感目录排除和当前授权，不比较旧配置。

本地执行采用 Session.workDirectory，null 时有项目归属则继承项目目录，否则继承 Agent 默认目录。实际目录失效时失败，不回退，也不校验未使用的项目默认路径。普通本地 Run（手动 `/compact` 除外）将所属项目 ID/名称、实际工作目录和本次项目文件夹编码为数据，进入本次内存 systemPrompt，不新增持久化副本。默认值变化影响后续新建和恢复执行，具体路径不会动态跟随其他项目。渠道 Run 始终使用 Agent 默认目录，不使用本地入口保存的路径覆盖。

Project 契约无 version，局部更新在存储准入内仅合并提交字段。项目更新、删除、Session 创建与 Run 最终提交复用 StorageCoordinator.withAdmission；选中项目的主要目录或附加文件夹集合在准备至准入期间变化返回 `WORKING_DIRECTORY_CHANGED`，不留下新 Run、消息或事件。改变 Agent 范围前须检查全部已发现的 Agent 库的 Session 引用（含历史/冻结），有引用返回 `PROJECT_IN_USE`。删除项目会删除归属会话；其他会话保存的独立目录路径不受影响。归属会话仍在执行时返回 `SESSION_BUSY`，且不修改项目或会话。不删除物理目录。SessionKey 复用省略 projectId 时保留归属，显式不同返回 `SESSION_PROJECT_CONFLICT`。项目不隔离原有 Agent 共享记忆；详细契约见[Project API](../reference/http/projects.md)。

项目以 `directory` 保存唯一主要文件夹，`additionalDirectories` 保存附加目录，缺省为空；所有路径先规范化为真实目录并去重。默认执行目录为主要文件夹，会话选择工作树时替换该主要目录，附加目录继续进入本次执行的内存资源配置。项目会话显式选择其他目录时继续携带所属项目附加目录。移除文件夹只修改资料，不删除磁盘内容。

项目支持通过 Git 管理工作树：列表、创建新分支、会话选择与删除预览复用现有项目和 Run 目录边界，不新增执行内核或工作树数据库表。普通本地及当前主会话在空闲时可更新 `workDirectory`，新 Run 按真实目录和资源权限重新解析，并在最终准入核对会话位置未变；已接管执行保持本轮内存目录，恢复重新读取当前选择，历史工具差异保留原绝对路径与补丁。默认目录与 Meerkat 一致，位于独立的 `<dataRoot>/worktrees/`，与 workspace 目录并列；当前 Auto access 只为所选工作树目录生成资源排除例外，Full access 沿用自身权限语义。相同仓库的创建与删除串行；删除先关闭新目录引用，再检查全部 Agent 会话、活动任务和仍在退出的执行器、已登记目录及本地状态，并按预览修订调用无 force 的 Git remove。外部写入不受应用内锁保护，不宣称与 Git／SQLite 原子化；详细契约见[工作树 API](../reference/http/worktrees.md)。

Web 可查看当前工作目录的未提交文件及单文件差异，并执行用户显式发起的 Git 提交与推送：只支持仓库根目录，差异只读取 status 列出的文件并沿用宿主敏感目录排除；写操作与同仓库工作树管理串行，不因任务占用目录而拒绝。当前会话有任务或排队输入时，Web 仅提醒用户核对改动。用户发起的 Git 操作不属于模型工具调用，不经过工具审批，也不新增持久化表。提交信息生成使用当前会话模型的独立无工具 Pi Session，生成器接口位于 `packages/protocol` 的 ports；详细契约见[Git 提交与推送 API](../reference/http/git.md)。

输入区支持在消息光标处输入 `@` 选择当前工作目录下的文件或目录，通过 `GET /v1/system/file-mentions` 有界列举和搜索路径元数据，支持子目录浏览和键盘选择。Web 草稿不传权限覆盖，已有会话提供会话 ID；宿主按会话权限偏好优先、Agent 默认模式兜底解析，并按账号权限和路径约束校验目录。搜索不读取正文或跟随符号链接；选中路径以带引号的绝对路径进入既有用户消息，不新增附件、Run 字段或模型上下文通道。Agent 后续读取内容继续通过原工具策略与审批链路；切换会话、Agent、目录或用于预览的访问模式后旧候选失效。接口边界见 [Gateway API](../reference/http/gateway.md#5-查询文件与目录引用候选)。

Web 本地会话正文与方案阅读预览支持选中文字后直接引用、或与内联批注一起加入消息草稿。引用是有序纯文本快照，以 Protocol 的 `ContentReference` 独立于 `input/content` 传递，可选 `comment` 与原文共用最多 10 段、单段 32 KiB、合计 64 KiB 的 UTF-8 预算。草稿沿用当前页面内存生命周期，引用与批注不写回来源；正文、附件、引用至少一项非空，独立控制指令不能附引用。原始正文与引用同事务保存于现有 `keiko.host-message` JSON，Run 和 Message 从同一引用投影。支持 `inline-references` 的 Gateway 在队列和正式消息中保留各引用相对原始正文的 UTF-16 插入点 `offset`，同位置按数组顺序显示。旧列表不补位置，按原顺序前置。展示位置和草稿方案标题不送入模型。资料与批注在技能展开后随原 Pi prompt 提交，保持正式用户授权来源为原始正文，恢复与继续不重复注入。扩展通过 `runs.start/edit` 及会话类型化查询复用同一规则。字段及预算见 [Run API](../reference/http/runs.md#创建-run) 和[Extension 会话 API](../extensions/api/conversations.md)。

## 8. 会话 SQLite 持久化

全局 `<dataRoot>/data/keiko.sqlite` 保存 Project、扩展控制事实与共享 Job；`<dataRoot>/agents/<agentId>/agent.sqlite` 保存 Session、Run、完整 Pi Entry、工具、审批、问题、SSE 和渠道事实；模型调用统计仅保存在独立观测库，不参与业务恢复。数据库按保留用户数据的稳定升级方式维护：结构版本随变更演进，全局库、Agent 库及观测库分别维护版本化 SQL 迁移与已发布升级链，新安装和已有数据升级须收敛到相同目标结构。优先使用 Drizzle Schema 配合 Drizzle Kit 生成并审查 SQL，特殊约束补充自定义 SQL。首次启用 Kit 基线仅支持全新安装，之后的版本通过追加迁移稳定升级。完整 DDL、维护入口及实现状态见[数据库 DDL 维护](../database-schema.md)。

复用 `run_events`，不新增消息表、队列表、检查点表或 Session 字段。表为 11 列、8 个显式索引；新增 entry_id、parent_entry_id、data_id，从同一已校验正文生成。Pi 原生类别及内置 Custom 分别使用固定 pi.* / custom.* 分类。公开事件使用 `(session_id, run_id, seq)`；正式消息统一由 message.committed 确认，消息历史、召回及压缩水位使用提交记录 id 的十进制字符串，取消独立消息 seq。工具事件通过 tool_invocation_id 关联内部调用，正文仍按精确记录引用读取；共享多调用的 Assistant 不绑定单一调用。内部记录不公开。

所有 Run 查询先取得 Session 归属。Entry、工具固定事实、队列及创建幂等查重收口到最外层 BEGIN IMMEDIATE 事务：相同内容复用原 ID、序号及时间，冲突或现存重复报一致性错误。数据库继续保证公开事件 seq、活动 Run 唯一性和外键，不以 JSON 表达式唯一索引代替业务校验。Session 创建幂等使用 NULL Session 范围、固定类型和 data_id；删除目标反查只扫描该类别。编辑批量检查保留记录的引用后删除正文，保留原用户提交行和输入消费引用；整 Session 在一个事务内清除同会话事实及对应创建幂等绑定。

新 Session 使用 Pi 的公开 `uuidv7()`，应用和 Pi ID 一致。创建幂等键的 hash 在内部行绑定最终实体，跨库准入拒绝冲突；实体删除后保留绑定至文件清理完成，同键随后创建使用新 ID。Session、Run 和 Approval 仍按公开 ID 遍历已发现库定位，跨库重复拒绝访问；配置内 Agent 和已发现历史库沿用现有管理边界。

Pi 通过 `@keiko/pi-runtime` 的有界窗口适配器 `WindowedSessionManager` 接入，启动执行器时按当前活跃分支叶子沿 `parent_entry_id` 反向早停定位最新安全压缩检查点（具备完整 `systemMessage`、有效 `firstKeptEntryId` 且不晚于当前 Run 恢复边界）。压缩检查点落库同事务会在 `run_events` 中写入绑定 `data_id = compactionEntryId` 的不可变内部锚点 `conversation.context_anchor`，记录边界前折叠后的最小只读状态前缀（最新模型/思考状态、必要的最后助手与物理模型元信息、虚拟模型状态、存活 `codemode-store` 快照、`session_info` 与前序 `keiko.run` 标记），天然支持多分支独立截断；升级前缺失锚点的存量检查点自动走只读骨架折叠兼容。装载与运行期内存仅持有常数级折叠前缀与 `O(K)` 保留窗口，不再为旧条目构造 `keiko.context-ancestor` 全历史占位；新追加 Entry 使用 `uuidv7()` 消除短 ID 碰撞，前缀禁止进入真实 `byId` 或持久化落库，完整物理 Entry 与正式历史不变。`PiConversationStore` 同时维护有界 LRU 热窗口缓存，启动时通过 `O(1)` 水位校验实现完全命中或 `O(Δ)` 增量追平，并在 Run 正常退出且包含新安全压缩时直接在内存滑窗裁剪；编辑、删除、回滚及 Agent 关闭均立即失效对应缓存。

header 临时构造，最后一条 Entry 仍为恢复叶子；所有公开 append API 的完整变更由适配器捕获，不允许独立切换叶子。新运行时不创建、读取或追加会话 JSONL，活动模型上下文继续由 Pi 维护。执行准备的历史工具名和压缩水位从正式提交元数据读取；消息提交统一记录工具名；恢复和结果核对按 Run 读取正式正文，不再为这些用途装载整会话正文。记录分类、索引及消息游标以本节当前共表契约为准。

宿主输入/确认使用 `keiko.host-message`，实际参数可复用原生 assistant Entry，预处理参数和子调用用 `keiko.tool-call.v1`，完整结果及差异用 `keiko.tool-result.v1`。正文、正式消息提交、工具控制和公开事件共用同一连接与事务；失败回滚，不再跨文件补交。完整模型响应提交后才允许登记工具，工具持久意图仍先于物理分发；未知副作用不能自动重放。根调用的完成时间覆盖自身和全部子结果收口。

仅文本/思考 delta 短暂缓冲：50 ms 或 32 KiB 触发；单 Run 256 KiB、实例 8 MiB，待写和在途均计量，并预留合并副本。控制事件、模型/工具分发、消息和终态等待此前增量提交；容量或写入失败停止分发，数据库故障封闭同 Agent 准入。业务连接锁等待为 50 ms，流式 busy/locked 最多两次短暂重试。SSE 提交后唤醒、按游标补读，2 秒兜底，只有已提交公开事件可见；消息/工具完成投影正式正文，客户端无需逐次拉取全历史。

编辑最后一个已结束的本地 Run 前等待旧执行器和写入退出。一个事务内清除旧工具/公开引用，覆盖原输入、逆序修剪本轮 Entry，保留祖先及其他 Run 的宿主记录；公开 seq 沿编辑前高水位递增。继续保留历史，二者复用 Run，使用新的内存执行 token；外部副作用不撤销。Session 删除先停止写入并等待退出，再按引用依赖顺序删除；目录清理负责附件、计划及历史 JSONL 备份。Gateway 停机等待 flush 和执行器收口，超时报告失败并保留数据库和实例锁。

初始化、版本迁移与结构校验由统一存储入口协调，连接及迁移受实例锁保护；按角色核对完整迁移记录及 SQL 摘要，SQL、迁移记录、结构版本和目标结构校验在同一事务提交，成功后才开放对应存储。迁移失败须保留原数据并明确报告，不得以清空数据库或要求全新安装代替升级。支持的起始版本、备份与失败恢复边界须随迁移明确记录；旧执行内核的 JSONL 导入及扩展自有数据转换另按明确需求处理。正常任务恢复仍按当前库中的状态、检查点和工具副作用事实执行。

数据库不使用触发器。Protocol 校验记录结构，Agent 存储边界在同一同步事务内核验归属、父链、正文引用和工具关联；身份字段只在插入时固定，专用更新入口仅允许声明的可变字段。用户消息编辑允许正文、alias 和 `data.references` 修改；引用新增、保留和移除共用原编辑事务及消息身份，删除前检查反向引用。结构变更须通过版本化 SQL 迁移保留这些业务约束与既有引用。

工具通过事件侧外键和立即写事务内的身份、归属及完成校验建立关联。首次工具意图同事务提交唯一 started，结果正文、finished、正式消息和状态同事务提交；结果幂等、恢复和父子调用收口通过关联事件判断。专属正文只允许首次绑定调用，根调用完成时间须等待自身结果和全部子调用完成。外键为 deferred NO ACTION，编辑/删除事务须在提交前清除该轮专属事件与正文，并按原生父链逆序修剪。

工具主表保存通用控制字段，`event_id` 关联原始 Assistant 声明，`parent_invocation_id` 关联父调用内部 ID，只允许 Code Mode 直接子调用，并保证 `UNIQUE(run_id, tool_call_id)`。版本、固定副作用、扩展身份、MCP 分发身份和完整授权保存在 `run_events` 的 `tool.execution_context.<phase>` 内部记录：definition/dispatch 每调用唯一，已知定义不可覆盖，分发身份不可改写，authorization 随真实变化追加；seq 为空，不进入 SSE、正式历史或 Pi 上下文。审批和恢复从关联记录投影，保留有效期、Full superseded 与未知副作用禁止重放边界。新根调用必须有完整原生 Assistant，编辑/删除先清内部上下文。

审批表通过独立的 `action`、`mode`、`targets` 保存授权请求，公开投影由三列组装，不保存请求哈希、原因或 recursive。名称和参数校验沿用工具调用登记，底层授权决定保留哈希和策略原因。

文件顶层和 Agent 的非服务字段在读取时静默忽略，保存时按规范化 ID 保留附加数据；旧 `extensionTools` 不参与装配、审批或有效配置修订，管理写入不接受该字段。Agent 配置继续以 `keiko.json` 为准，数据库发现和打开遵守现有删除门禁与角色校验；共享 Pi 设置仍在 `data/pi/`，不增加存储配置字段。

## 9. 恢复

Gateway 先预检和升级全部已发现库，完成会话 SQLite 导入及渠道接收导入，再按当前渠道配置处理待处理消息并扫描未结束 Run；入站接收和回收都在本地事务完成；账号停用、移除、更换机器人及撤权逐库更新消息状态，中断后根据当前配置重新筛选，已有 Run 保留，文件清理由原 Worker 继续：

渠道 Run 创建与入站绑定在同一事务提交，恢复从已绑定的原入站记录派生来源并核对完整身份。Session 或入站来源关联缺失、非法时不能推断为本地执行；可定位的未结束 Run 以 `RUN_DEPENDENCY_CHANGED` 收口，单条来源错误不阻断其他 Session。已绑定消息保留原 Run 关联，来源不可验证时只收口尚未完成的渠道投递。

| 检查点 | 行为 |
| --- | --- |
| Session/Agent 归属或可信来源失效 | `RUN_DEPENDENCY_CHANGED`；模型、目录或工具当前不可用则按实际错误收口 |
| Agent 或依赖配置变化 | 按当前配置重新装配内存目录与依赖；仅持久化生效访问策略的审计事件 |
| Web 提问尚未回答 | 校验会话生命周期与依赖后零损耗保留 `waiting_input`（不拉起空 Pi Session），复用问题 ID；回答接口落库后主动唤醒继续；重启前已回答则补齐原工具结果继续 |
| 审批仍待决且未过期，当前模式为 Auto | 零损耗保持 `waiting_approval` 并保留原 `expiresAt`，挂接轻量到期调度器（到期自动收口为 `APPROVAL_TIMEOUT`，审批决策后即时取消定时器） |
| 未决 Auto 审批且当前模式为 Full | 原子标记审批为 `superseded` 后自动接续，仍遵守显式 deny 和不可重放约束 |
| 审批已批准或已拒绝但尚未继续 | 重新接管并继续同库 Pi 上下文，决策分别形成工具成功执行或 `TOOL_DENIED` 结果 |
| 审批已过期 | `APPROVAL_TIMEOUT` |
| 普通未结束 Run 通过会话生命周期、来源与依赖校验，且无副作用结果未知 | 启动时按优先级（`running > waiting > interrupted > pending`）归一化为 `pending` 并自动接续同库 Pi 上下文，无需用户重新发送消息或在控制台恢复 |
| 只读工具可确认尚未完成 | 停机时不落库 `TOOL_CANCELLED`，重启自动清理临时 Pi 占位并由 Keiko 工具适配层按本次装配策略重新执行 |
| 写入或 Shell 已开始但结果未知 | `TOOL_OUTCOME_UNKNOWN`，禁止重放；优雅停机软排空窗口内已提交结果的短耗时工具可从结果处无缝续跑 |

自动恢复保留原 Run、Session、来源关联、审批范围与审批有效期，不创建第二个 Run，不重新写入用户输入。启动恢复分为两阶段：业务就绪前先执行轻量同步对账（`prepareStartupRecovery`），逐条隔离异常避免单条坏记录阻断全局，完成终态收口、过期审批处理、等待态零损耗保留及可接续 Run 状态归一化为 `pending`（避免并发槽满载排队期间展示误导性的“已中断”）；业务就绪后由 `dispatchStartupResumes` 按优先级受控异步派发接续，不阻塞首屏 HTTP/WebSocket 就绪。真正开始执行时仍投影 `run.status_changed`。旧 Run 完成或以取消、独立调用超时、依赖失效等终态收口后，同 Session 的渠道与本地队列按接收顺序继续调度。

Auto → Full 后，尚未执行的工具使用 Full；Full → Auto 后，尚未执行的工具重新走 allow / ask / deny，需要授权时自动进入审批。每次接管及运行期切换记录当前策略，首次事件的 from 为 null；`effectiveAccessPolicy` 从最近的 `run.access_policy_changed` 事件投影。已完成结果不重放，人工拒绝、取消和过期不会被模式放宽覆盖；反复切换回 Auto 时，仅可恢复原身份、原参数及原有效期内的 `superseded` 审批。

恢复前先以 SQLite 正式工具/提问结果为真相源，通过 Pi 原生 `context_edit` 排除 SQLite 尚无正式结果的临时工具占位、停机挂起哨兵占位以及失败/中止助手消息与重复、孤立工具结果，保留完整原生 Entry 与失败事实；重复恢复不追加相同排除记录。失败助手消息须在 Pi 自动补缺失工具结果前排除，避免同一工具调用同时产生占位结果与恢复结果。

对有效上下文末尾尚未闭合的旧 Run 工具调用，复用 SQLite 已确认引用指向的同库完整结果或补入 `TOOL_OUTCOME_UNKNOWN` 失败结果，不重放历史工具；已跨过用户或完整助手消息边界的缺失结果由 Pi 补失败占位，不能再追加到上下文末尾。当前 Run 仅接续有效上下文中的完整工具调用与已持久化意图，继续遵守原审批和副作用恢复规则。

若同库已提交完整最终回答而 Run 尚未收口，恢复复用已确认的正文与调用事实，不再复制正文或请求模型续写；空最终回答以 `MODEL_EMPTY_RESPONSE` 失败。

## 10. HTTP 与 SSE

当前 HTTP 协议版本为 3，路由前缀继续使用 `/v1`。普通 JSON 统一返回 `{ code, data, msg }`：成功 code 为数字 0，原业务对象放入 data，无数据成功为 HTTP 200 / data null；失败保留 HTTP 4xx/5xx，并映射为 Protocol 集中登记的数字业务码，从 50001 起按每 100 个号码划分模块。错误 data 默认为 null，只有必要的脱敏 diagnostics 或最新 settingsRevision。未登记异常使用 50001，不把底层异常栈交给调用方。

SDK 校验包络后解包 data，异常保留数字 responseCode、可读内部 code 和 HTTP status。服务端、SDK、CLI、服务探测与 Web 同步切换。SSE、附件内容、HTML、静态资源和 HEAD 保持各自内容语义，传输开始前的失败统一 JSON，SSE 开始后的任务失败通过终态事件表达。Run.errorReason、工具结果、扩展诊断和事件 data 内的领域原因仍使用字符串，不重写历史事实。字段与编号见 [API 文档](../reference/http/README.md)、[错误码字典](../reference/http/errors.md)。

Gateway 提供：

- Project、Agent 和 Session 查询与管理。
- Run 创建、查询、取消和恢复。
- 审批决策。
- 模型 Provider、模型和 Agent 绑定管理。
- 企业微信多账号配置、独立 Secret 管理与脱敏运行状态；设置中心保存后在线应用并按需重建连接。
- 按 Run 顺序号续读的 SSE 事件。

Run 创建要求 `Idempotency-Key`。同一 Session 相同键和相同输入、附件顺序及来源返回原 Run；相同键但载荷不同返回 `IDEMPOTENCY_CONFLICT`。并发相同提交共享创建结果，失败创建不保留缓存；成功记录保留 1 小时、最多 1000 条，按成功受理顺序淘汰。本地直发另将键和首次请求的摘要作为内部 `session.run_submission` 与 Run 同事务保存，不保存原始创建键，不占 SSE 序号；排队输入使用自身持久化摘要，编辑和取消不改变原始幂等身份。方案实施不使用直发回执。渠道跨重启排重依赖入站消息身份和同事务提交的 `run_id`；编辑、继续的操作键仍保存在 `run.reopened` 事件。

SSE 从 SQLite 读取，不直接订阅 Pi 内存事件。客户端可用 `after` 序号断线续读，事件顺序由持久化层保证。

Desktop 通过只读 `GET /v1/sessions/:sessionId/conversation` 按 Run 分页读取对话；默认最新 20 个 Run，可用绑定 Session 的游标加载更早历史。消息提交引用、事件、工具结果、审批、状态和事件水位在同一 Agent 库读事务中捕获，助手正文按提交引用从同库 Pi Entry 读取；不暴露尚未提交的原生 Entry。Protocol 提供实时与历史共用的纯展示投影，正文以正式消息为准，可见思考按实际事件恢复，失败轮次未提交输出丢弃。正文与用户交互分隔折叠过程组。工具过程组收起时优先显示当前调用的动作与目标（并发调用不抢占仍在运行的代表项，普通切换按约 250 ms 固定窗口合并，命令单行省略且悬停显示完整原文）；无活跃步骤后按实际成功的调用简短汇总（如「编辑文件 ×2，执行命令 ×2」），无成功记录时保留「工具记录」入口；按实际展示调用去重的次数仅在展开后显示。单次调用直接展示紧凑记录行。技能按宿主记录的调用 ID 标注原读取行，显式或未关联的技能按事件顺序收在组内。Code Mode 以真实子调用替代纯脚本包装，父脚本自身的异常仍可查看。参数二级展开，已确认执行耗时与近似等待时间分开显示；审批、失败和结果未知在折叠入口保持可见，不改变执行边界。

客户端先应用快照，再从活跃 Run 水位之后续读 SSE；刷新期间缓存事件并在快照生效后重放水位之后的部分，会话切换取消旧请求、连接和批处理。正文与思考增量按动画帧合并，结构事件立即处理；Web 流式 Markdown 渲染让位于输入和滚动，正式正文立即校准展示。发送、新建会话、加载历史和事件连接由专用 Hook 管理。普通发送立即清空已提交草稿并显示本地气泡，只有首次插入主动滚到底部；收到 Run ID 后由正式快照原位接管，提交失败在气泡上保留正文、附件和重试入口，不写入正式历史。空闲且没有待处理输入时直接创建 Run，不创建队列项；同一次提交在结果未确认时复用原幂等键和投递方式，不自动重发。声明 `session-input-queue` 后，执行期间或已有待处理输入时，Enter 受理到服务端队列，受理后由现有队列和正式对话展示；问题答复与审批仍使用原入口。

Web 通过 `ConversationSnapshot.currentTaskGroup` 与实时 `task_group.updated` SSE 同步会话任务组状态。输入区上方的可折叠进度面板仅在当前活跃 Run 接管 `active` 任务组且存在未结束步骤时展示，停止或结束后自动收起；Web 不提供浏览会话历史与暂停任务组的入口，也不提供“继续此任务”草稿填入，服务端任务组记录与接口保持不变。升级后不回填历史匿名 `todowrite` 记录。

## 10.1 持久输入队列与引导

`KeikoApp` 显式装配 `SessionInputService`，通过统一存储准入和同一 Agent 连接维护队列；不创建新的 Agent 内核。每个会话最多 20 条未完成输入，复用 `run_events` 的 `session.input.<state>` / `session.input_queue` 内部记录，run_id/seq 为 NULL。稳定 inputRef 为记录整数 ID 的精确十进制字符串，状态通过固定类型投影，FIFO 按整数顺序；首次幂等摘要在编辑、送达和取消后保留。

普通队列逐项调用 TaskRuntime.start 创建独立 Run，不采用 Pi followUp；旧执行器、投影和工具退出后才唤醒。停止/失败持久化暂停，明确恢复后再发送。计划内优雅停机释放未送达的本地队列与本地引导项回到 `queued` 且不置 `INPUT_FAILED` 暂停，重启后随恢复自动续跑；启动恢复时未开始分发的队列项同样直接回队续跑，而异常崩溃遗留、投递结果不明的本地引导项仍保守暂停队列，已送达项不重发。不接受外部渠道会话的本地追加；Web 手动引导仅限当前本地 running 执行器，渠道宿主可将同账号、Peer 和发送者的队首普通文本自动引导当前渠道 running 执行器，二者不交叉注入。

引导采用公开 Pi sendCustomMessage 的 steer 方式，宿主专属 customType=`keiko.user-input`、details.inputRef 及 runId 标识来源，认领绑定最新 run.created/run.reopened。当前模型和工具自然完成，每个安全边界消费一条。原生 Entry、正式 user 原文/有序附件/引用、提交事件与 delivered 状态同事务落库；普通 Entry 刷新不能抢先提交引导，下一次模型分发等待投影屏障并再次核对 Run 状态。待发送项不构成当前用户授权，记忆与档案只核对本 Run 正式用户原文或正式问答。

对话投影增加 user 块，保证助手正文/工具、引导和后续回复按真实顺序排列。run.input 始终为初始原文；含引导的 Run 不支持旧整轮编辑，继续保留原历史。独立会话 SSE 发送完整队列快照及 activeRunId，重连重新读取，不占 Run SSE seq。关闭页面后调度继续，宿主关闭先停止认领，再等待执行器与协调器退出。

Protocol 与存储读写边界校验记录结构及状态机，SQLite 保留基础完整性与唯一索引，不增加队列专属业务表或数据库触发器。附件按 Session 登记，队列只保存自己的有序 ID，送达时与正式消息同事务交接。正式编辑省略清单时保留，队列编辑省略视为空；两者显式数组均为全量替换。完整字段与接口见[会话输入 API](../reference/http/session-inputs.md)、[数据库 DDL 维护](../database-schema.md)及[配置参考](../configuration.md#运行中输入排队与引导)。

## 11. 生命周期与安全

设置页重启只针对可核验的当前受管服务。受理与页面更新互斥，关闭新执行准入并按现有安全检查点排空；完整服务安装另与安装、更新及卸载共用程序目录排他锁。一次性系统任务在旧进程之外复用服务管理器的停启和就绪检查，Windows 先由旧进程正常退出，未确认退出时不强制终止。新进程先提供健康及鉴权状态核验，待重启任务收尾后才开放业务准入。不新增数据库表、配置项或常驻进程。

页面更新复用 CLI 的安装和服务交接，由独立一次性系统任务运行；更新准入仅阻断破坏性删除任务（`agent.delete` / `session.delete`）及在途渠道入站操作，允许存在活跃会话，并通过 `activeWork` 向前端确认框暴露进行中摘要。受理更新并关闭写入准入后，利用独立更新器下载与校验窗口同步进入安全检查点软排空，最大化在途短副作用工具安全落库率；若更新未触发停机即失败退出，自动回退软排空并原地恢复被挂起会话。健康 ready 与更新门禁分离，重启后仍等待更新进程退出，不新增数据库表或常驻更新服务。

默认版本构建复制当前工作区到临时副本，编译通用业务/Web 并归档六个业务包，固定生产依赖闭包、运行环境及装配器身份；格式 5 构建记录保存在 `.keiko-release/`。只有显式 `--from-tag` 要求干净工作区、HEAD 与 `v<完整版本>` 附注标签一致，说明只注入临时主包，不回写源码或锁文件。目标服务包从固定输入冻结装配 Node/rg/生产依赖，按平台生成 `.tar.gz`/`.zip` 并整理 `release/`，不调用 SEA/Mac 桌面链；桌面应用独立构建。npm 发布仍独立核对六包归档、来源、摘要及可选说明；旧十二包记录不能用于新流程。新完整服务包安装器、CLI/用户级页面事务更新已接源码，旧 SEA 页面只读新版 OSS 渠道并提示手动换装、历史 CLI 保留旧归档链，普通 npm 显式手动管理；不能将新完整服务包交给旧安装脚本。Electron 桌面独立构建及更新，与服务页面更新分离；正式签名版走 `electron-updater`，无正式证书版可使用内置公钥验证桌面清单和完整包。边界见[构建与发布](../build-and-release.md)、[分发规格](../specs/npm-distribution-and-desktop-launcher.md)与[系统更新 API](../reference/http/gateway.md#9-手动检查更新)；本轮仅完成源码静态核对，未构建、启动或发布验证。

`KeikoApp` 的启动顺序：获取覆盖存储集合与外置全局库的锁、只读校验已发现库的当前结构、打开全局及 Agent 库、补齐跨库操作并准备 MCP/扩展静态状态，随后启动 Fastify 健康检查并发布本次运行版本。安装/更新中的候选先供协调器核验健康与版本、提交事务；普通业务接口继续关闭，未完成事务不得自动接续 Run、认领渠道队列或启动后台 Worker。更新门禁解除后先恢复输入队列并执行同步启动恢复对账（`prepareStartupRecovery`），再启动渠道连接、队列和后台 Worker 并立即开放普通业务接口，随后异步受控派发待恢复 Run（`dispatchStartupResumes`），无需二次重启。等待提交和恢复均受启动取消信号约束，协调器失联不绕过事务门禁。无安装事务时直接进入恢复阶段。关闭采用两阶段停机：阶段一先暂停新输入认领并进入 `TaskRuntime` 安全检查点软排空（在默认 12s 宽限期内阻止新模型轮次与新工具分发，立即释放等待人工的轮询器与只读工具，同时允许在途短耗时副作用工具自然完成落库），并同步排空渠道与关闭 HTTP；阶段二关闭扩展宿主、对超时仍未收敛的执行器执行硬中止（默认 5s 宽限）并等待维护任务退出，依次关闭 Agent 与全局库、释放锁（服务管理器停止等待宽限同步为 25s，Linux/macOS 服务定义沿用系统默认停机宽限以保持跨版本升级兼容）。普通到期渠道记录在 ready 一小时后才开始定时清理。

若 `TaskRuntime.stop` 失败，不关闭数据库或释放实例锁，避免第二实例与未退出执行重叠。

CLI 前台和直接服务入口在首次异步启动前登记持续有效的退出信号处理，并持有进程保护句柄。启动中退出先关闭执行、渠道及后台认领准入，取消后续阶段，等待已进入的启动工作后再关闭资源，不再公布就绪。部分构造或 HTTP 装配失败也须保留清理所有权；停机失败保留进程与重试入口，只有清理成功才释放进程保护并返回退出码，不在 `finally` 中强制退出。嵌入式 `runGateway` 不接管宿主进程，清理失败时通过 `GatewayInitializationError.cleanup()` 交回可重试所有权。Electron 桌面私有控制入口复用该生命周期；主进程须收到本次正常回执并确认受管 Gateway 子进程实际退出，才可交给 macOS 一次性助手或 Windows NSIS 安装。不停止外部 Gateway，不自动降级，平台升级尚待人工验证。

工具超时或取消后，本地调用未退出时继续持有 Session 执行所有权，阻止新 Run 与删除；远端副作用无法确认时仍按 `TOOL_OUTCOME_UNKNOWN` 处理。关闭前排空渠道入站与取消调用、结束当前 SSE 响应，逐个关闭数据库；关闭失败保留相应资源并允许重试。

Gateway 默认监听回环地址，`keiko.json` 的 `gateway.port` 指定监听端口，`gateway.bind` 支持 `loopback` / `0.0.0.0`，显式值优先于旧服务参数，修改后重启生效。默认信任本地与桌面 Origin；远程 Web 来源通过 `gateway.controlUi.allowedOrigins` 精确追加，HTTP 与 SSE 共用来源白名单，不校验请求 Host 白名单。业务接口使用 Bearer Token；生产环境或非回环监听缺少 Token 时拒绝启动，非回环监听不能关闭认证。

`gateway.basePath` 指定整套 HTTP 服务的挂载路径，默认 `/`，修改后重启生效。页面、API、SSE、健康检查及 Web/Extension 资源使用同一前缀；反向代理保留该前缀。内部路由模板与部署前缀分别处理，既有认证、就绪、更新和删除门禁按业务路由判断；未知 API 不回退为页面。实际前缀写入运行时元数据并由 CLI、服务安装/更新和桌面入口使用，历史缺字段按根路径处理。不改变数据库结构、任务执行与资源授权规则。同一 Origin 下的不同基础路径可连接不同 Gateway，同源页面仍共享浏览器权限，不构成扩展安全沙箱。浏览器多实例访问已完成验收；配置与部署示例见[配置参考](../configuration.md#url-基础路径)。

## 12. 行为验收

同一浏览器多标签页访问多个 Keiko 实例（含同源不同基础路径）已完成验收。

| 场景 | 预期 |
| --- | --- |
| 浏览器多实例访问 | 多个标签页分别连接不同实例；Token 与退出状态按完整 Gateway 地址隔离，本地 UI 偏好和更新缓存按持久实例 ID 隔离 |
| 纯文本任务 | Pi 流式输出并完成，SQLite 保存消息、调用事实和事件 |
| 单工具与多工具 | Pi 串行执行，消息上下文合法 |
| 任务 Todo 规划 | 成功提交完整列表后实时展示；失败更新保留旧列表，刷新与会话切换遵循正式记录和任务边界 |
| Code Mode | 默认可用、子工具逐次审批与审计、仅父输出进入主对话；重启后不重放未完成脚本 |
| 参数不符合 Schema | 工具不执行，返回 `TOOL_ARGUMENT_INVALID` |
| 写入或 Shell 命中 `ask` | 意图先落库，Run 进入 `waiting_approval`，决策后继续 |
| 模型流中断或工具 JSON 残缺 | 不执行工具，Run 失败 |
| 模型、工具或 Run 超时 | 分别返回稳定错误码并中止对应 Pi Session/工具；本地 Shell 超时在宽限期内确认进程退出时返回 `TOOL_TIMEOUT` 及部分输出交由模型继续，未确认退出或其他写入超时结果无法确认时失败为 `TOOL_OUTCOME_UNKNOWN` |
| 用户取消 | Run 进入 `cancelled`，迟到结果不能覆盖终态 |
| 渠道独立 `/stop` | 取消接收时锁定的当前 Session 活动 Run；无活动 Run 时固定提示，不创建 Run |
| 同一 Session 并发 Run | 第二个创建请求返回 `409 WORKSPACE_BUSY` |
| 不同 Session 共用目录 | 可并行执行且上下文隔离 |
| SSE 断线续读 | 按序号返回未消费事件，不重复物理执行 |
| 上下文接近窗口 | Pi 压缩内存上下文并提交完整 Entry并继续，Keiko 投影压缩事件；Desktop 与消息渠道在压缩期间显示“上下文压缩中” |
| 计划模式 | 无任务且无附件的 `/plan` 不请求模型；本地携附件时由模型处理；带需求调查并保存会话计划文档，修订冲突拒绝覆盖；计划与项目无关、退出后保留并随会话清理 |
| Web 方案卡片 | 创建与后续修订各显示在对应轮尾，同轮同方案去重，刷新恢复；查看打开当前版本，点击实施在同一事务切回普通模式并创建 Run，不入队、不新增用户消息 |
| 独立 `/compact` | 跳过普通模型回答并手动压缩当前 Session；无可压缩历史时固定提示且不请求模型 |
| 崩溃恢复 | 只恢复可确认安全的检查点，未知副作用不重放 |

默认测试使用 Pi 原生流协议的确定性模型和逐例独立的临时磁盘数据根目录。真实 Provider 只用于显式联调。


## 对话附件与会话文件

本地普通、项目和沙盒会话共用一份有序清单，支持首轮及只发附件（计划模式仅在普通、项目会话）。先在草稿占位，发送时才建会话或上传，不把文件展开到正文。按原位置回填 ID；结果未知时用原投递方式、原键和原序核实，只补传确认未受理的失效项。`chat-attachments` 与 `sandbox-chat-attachments` 分别声明模式是否支持消息附件，两种模式的新版准入和限额相同；`chat-images` 保留给旧端。渠道、扩展和自动化不扩权。

Protocol 的 `ChatAttachmentPort` 解析 `attachmentIds`，受理事务核对同会话、类型、来源、状态及预算。新消息限非空 UTF-8 文本、静态 PNG/JPEG/WebP、PDF、XLSX/XLS，最多 8 件、单件 10 MiB、合计 20 MiB，图片最多 4 张且单张最多 2500 万像素。正式用户消息、历史和事件按原序投影 `attachments: ChatAttachment[]`；该描述不含虚拟路径或存储来源。格式标记由 Gateway 验证内容后写入；`Run.attachments` 只投影原始首条输入，`runs` 不复制清单，队列不合并含附件的输入。已受理旧清单按原 ID、原字节和原路径保留。恢复、引导和只改正文时，宿主须证实为原有序清单；新消息和改清单执行新准入。

两种模式中，`attachment_read` 按 ID、行列和字面关键词读取文本；`attachment_document_read` 按 PDF 页或 Excel 的工作表、行列范围读取，受工具输出预算约束。Gateway 读取前后检查活动 Run、Agent、Session 和仍有效的正式用户消息引用；先校验本地副本大小和摘要，再把字节传给随包交付的独立解析进程。解析进程使用空环境、Node 文件与子进程权限限制及收窄的 WASM 导入，不接受路径、命令或外部链接；有解包、内存、时长、并发和输出限制。它不是通用执行器，不执行宏、公式或 OCR；不上传原件到模型供应商。沙盒的 `/attachments/<id>[.<后缀>]` 仍供 Python 做隔离计算，普通会话不依赖它。

PiTaskRuntime 仅在含文件时追加编号清单。图片按相对顺序传入原生 `images` 槽位，纯图沿用原输入；只有实际图片及有效上下文中的图片需要视觉。排队、暂存或工具结果不能单独授权模型读文件，附件名称和内容不扩大目录、指令或记忆授权。恢复核对有序清单和原生图片子序列；`keikoAttachments` v1 只外置图片，保留原图、禁用隐式缩放。首条输入与引导按各自清单绑定图片槽位，字节相同也不合并用户选择的不同 ID。内置工具、MCP 与 Code Mode 的混合结果只恢复图片槽位，文件保留描述，不重新执行工具。

聊天副本在 Session 的 `attachments/` 独占发布，异步 I/O 先于同步受理事务。新上传暂存 1 小时，不可下载或读取；初次受理同事务转 ready。同会话复用 ID。沙盒只有正式用户消息提交才在同一事务中标记数据文件可见，解释器启动或恢复前同步本会话只读投影；仅入队不会挂载。编辑或取消只核查移除项；正式历史、未送达有效输入、可重试失败、工具结果和 Pi 恢复仍依赖的副本不能删除。最后依赖消失才标为 deleting，后台避开在途操作、重试删除并在重启后继续。停止生成或失败不影响正式附件。旧记录、独立资源和工具产物不按聊天引用清理。

普通、项目及沙盒会话均不限制累计文件数和容量。独立文件与 MCP 数据单件 50 MiB；Python 单次交付最多 20 件、单件 50 MiB、合计 100 MiB，超限整批拒绝。写入检查目标卷，处理磁盘与系统配额错误；批次失败撤销未提交链接。按会话和键摘要查重，独占创建有界重名候选，不枚举历史。新文件列表按 `(created_at, id)` 降序分页，标题栏「会话文件」及 `sandbox_files` 均可续读，旧列表仍完整返回。沙盒的 `@` 搜索当前会话的文件名并插入服务端返回的虚拟路径；Python 已交付的报告在对应回复下展示，预览限受支持的位图，不从模型文本解析宿主路径。沙盒回收仅释放临时环境，文件仍可在会话中使用。见[对话附件与会话文件 API](../reference/http/attachments.md)和[数据库说明](../database-schema.md#attachments)。

企微图片先授权、去重、核对模型能力并占原队列位置，在存储准入锁和执行槽外取已授权回调媒体；附件整批变为 ready 与原输入解锁在同一 Agent 事务完成。中断只关闭未完成批次，不重新下载已就绪项。Web 渠道续聊走上传与输入队列，不开放直接创建 Run 或扩展渠道上传。同步到企微的仍只是成功完成后的最终文字回答。

### 渠道收发消息

收件以 `(channel_type, account_id, message_id)` 排重，记录首次 Session 和统一输入／控制事件。`/new` 和 `/clear` 只切换后续路由；`/stop` 的首次取消事件固定目标 Run。Run 创建与正式用户输入、队列送达同事务提交。终态、审批、中断或入站结果与正式发件同事务登记，由 `delivery_key` 防重，`inbox_id` 解析原账号与 Peer。

流式预览按已提交事件增量在内存生成，不更新发件版本。发送前校验当前权限、原来源、内容引用及网络状态，为 `pending` 待办记录 `sending` 和尝试 ID，回执按版本与尝试匹配。平台明确成功或拒绝分别记 `sent` 或 `failed`；收不到明确结果记 `unknown`，重启不会主动重发。

Agent 0004 将旧 `channel_messages` 事务迁移到收件和发件表，保留用户数据和可追溯引用。清理复用 `channel.messages_cleanup`，先删符合保留期的已收口发件，再清理无引用收件。`session.delete` 在清理 Job 登记前保持未收口。运行语义见[渠道消息规格](../specs/channel-messages.md)。

## 自动化（Automations）

自动化由在线 Gateway 内置的有限批次后台调度器驱动，不引入独立调度智能体，也不复用会话输入队列或通用 `jobs` 表承担 Agent 执行：

- **专属会话与来源**：固定 6 段 SessionKey `agent:<agentId>:keiko:automation:automation:<routeId>`。`reuse` 的 `routeId = automationId`，复用会话；`isolated` 的 `routeId = logId`，每次触发另开会话。列表投影 `channel = 'automation'`。规则 Run 以 `run.created.automation` 固定来源 `automation`（含规则 ID、触发 ID、定时或立即运行）；不会因为会话内后续加入普通消息而改变来源。
- **无人值守与权限**：定时和立即运行共用策略。规则创建、触发要求真实用户、`automation:manage` 和 `chat:write`；Dispatch 和恢复按当前 Agent `accessMode` 复核创建者，Full 另需 `chat:full_access`。不暴露 `question`，所有必须交互审批的调用在审批与分发前拒绝（包括扩展、MCP、Code Mode 子调用及 Full 下的强制审批）。模型可继续尝试已授权路径；必要步骤无法安全完成时可独立调用 `automation_report_blocked`，日志收口为 `blocked`，不暂停周期规则。
- **截止时间与恢复**：首次实际进入 `running` 的事务记录 `automationDeadlineAt`，首次排队不计，停机与恢复仍使用原时限。到达 30 分钟停止新分发、请求取消在途调用，并优先对账已确认提交与未知副作用。普通超时用 `AUTOMATION_RUN_TIMEOUT`，不改排期；未知副作用用 `TOOL_OUTCOME_UNKNOWN` 暂停规则、标记 `needs_review`，禁止重放。升级后原待批、待答自动化作废未决项并受阻结束；旧在途执行只用可验证的原开始时间，不发新预算。全量备份恢复仍将启用规则置为 `BACKUP_RESTORED` 暂停，并把未收口日志标为 `needs_review`。
- **跨库防重与单执行位**：全局 `automations`、`automation_logs` 保存计划游标、执行位和台账；在全局日志预分配 `session_id` 与 `run_id` 后创建 Agent 库实体，崩溃后以同一身份对账，不重新创建执行。释放规则执行位前核对原 Run 已终态且执行器已退出。两类 Run 共享全局和智能体的并发上限。
- **独立输出续聊**：原 Run 与日志绑定可信且安全收口后，规则创建者或管理员（真实登录，有 `chat:write`；Full 另需 `chat:full_access`）可经 `/v1/sessions/:sessionId/runs` 直发纯文字。本轮为同一 Session 中的新 `local` Run；靠同事务直发回执、创建和正式原文验证来源，不占规则执行位，不继承时间限制，可正常审批、提问及恢复。合并输出不开放。自动化会话不开放输入队列、引导、附件、引用、斜杠指令、编辑或重开以及会话设置。日志安全收口通过现有 WebSocket 同步续聊能力。
- **删除联防**：有关联规则时项目或智能体不可删除。永久删除规则一并删除关联会话和追问；先禁止新提交并预检全部关联会话，任何在途、准备中或尚未退出的执行都会阻止整次删除。单独删除空闲独立会话不修改规则或其他会话。不新增表、列或迁移；旧 Gateway 不能读取含新续聊的混合历史。
