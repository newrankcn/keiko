# Keiko Gateway API 接口文档与 SSE 协议

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文档为 Keiko Gateway（`apps/gateway`）对外暴露的 HTTP REST API 与 Server-Sent Events (SSE) 协议总览。具体的各业务模块端点详细定义，请导航至对应的 `{module}.md` 文档。

## 接口文档格式

每个接口独立成节，采用“接口信息表 → 请求字段表 → 响应字段表 → JSON 示例 → 行为与错误说明”。同一路径的不同 HTTP 方法分别说明。

| 表格 | 包含字段 |
| --- | --- |
| 接口信息 | path、method、鉴权、成功 HTTP 状态、request body/params、response body |
| 请求字段 | 位置（path/query/header/body）、字段、类型、必填、默认值及约束 |
| 响应字段 | `code`、`msg`、`data` 与各 `data.*` 字段的类型、必返和含义 |
| 公共对象 | 复杂结构直接链接到[公共对象字段表](./schemas.md)，可在文档内查阅完整字段 |
| 错误 | [数字码、内部标识、HTTP 状态及含义](./errors.md)集中登记，模块补充触发条件 |

除公开端点外，接口使用 Bearer 鉴权；JSON 请求使用 `Content-Type: application/json`，DELETE 若有 body 也适用。路径与查询参数值须 URL 编码。字段可选表示可省略；类型中的 null 表示显式空值，省略和 null 的更新语义以各接口为准。模块中旧业务对象示例与字段描述指向 `data` 内部，标为“完整响应示例”的 JSON 展示整个 HTTP 包络。

项目、会话、Agent、模型供应商、模型、MCP Server、排队输入和扩展设置的更新，以及 Run 输入编辑使用 `POST`，请求字段、状态码、版本校验和幂等约束以各接口为准。省略字段通常保留原值，字段之间的联动及列表替换规则仍按业务契约处理；创建与更新通过集合路径和具体资源路径区分，扩展设置更新使用 `/v1/extensions/:id/settings`。

扩展安装、配置、凭据、客户端目录和命令/RPC 见[扩展 API](./extensions.md)。只有准确匹配的 GET/HEAD 公共客户端资源路由免 Bearer，仍受 Host 与文件清单核验；扩展管理和业务调用继续认证。

---

## 1. 协议基准与通用约定

### 1.1 基础信息
* **协议基准路径**：`http://<HOST>:<PORT>` 加上配置的 `gateway.basePath`（默认 `/`）；本参考中的 `/v1/*`、`/health` 和资源路径均相对于该基准。例如 basePath 为 `/keiko` 时，健康探测为 `/keiko/health`。发布/生产环境默认监听地址为 `http://127.0.0.1:16369`，开发环境为 `http://127.0.0.1:16370`；反向代理须保留前缀，见[配置参考](../../configuration.md#url-基础路径)。
* **版本与前缀**：当前 HTTP 协议版本为 `3`，由 `/v1/gateway/status` 的 `data.protocolVersion` 返回；业务路由仍使用 `/v1` 前缀，存活探针为 `/health`。消息排序及历史游标使用精确记录 ID 字符串，普通 JSON 响应使用统一包络。
* **数据编码**：请求体与常规响应体通常为 UTF-8 编码的 `application/json`；附件上传和读取使用原始字节及对应 MIME，实时事件流为 `text/event-stream`。

### 1.2 安全与鉴权
* **Bearer Token 鉴权**：
  * 除 `/health` 及[认证模式探测、账号登录和仅在未初始化实例上开放的首个管理员建号](./rbac.md#1-认证接口v1auth)外，业务接口默认要求携带 HTTP 请求头：
    ```http
    Authorization: Bearer <用户 JWT 或 Gateway Token>
    ```
  * 底层实例 Token 默认保存在 `<dataRoot>/config/gateway-token`，或通过环境变量 `KEIKO_GATEWAY_TOKEN` 注入，主要用于本机回环 CLI、进程探测与 JWT 密钥派生；默认关闭 Web 端及非回环 `gateway-token` 登录（`gateway.auth.allowGatewayTokenWebLogin: false`）。未提供或校验失败返回 `401 GATEWAY_AUTH_REQUIRED` 或 `401 GATEWAY_AUTH_INVALID`。
  * `GET/HEAD /`、`/index.html` 和 `/assets/*` 公开提供 Web / Desktop 任务台页面及静态资源，仍受 Origin 校验。新实例统一引导至 `/setup` 创建管理员账号（免 Token、不限制访问来源），创建后自动签发持久化用户 JWT；已初始化实例统一使用用户名和密码登录，仅在宿主机 `keiko.json` 显式设为 `true` 并重启后开放折叠应急 Token 入口。
  * Web / Desktop 端登录凭据统一按持久 `instanceId` 保存在本地 `localStorage`（键 `keiko.auth:<instanceId>`，禁用时降级至 `sessionStorage`），HTTP/SSE 请求均通过 Bearer 请求头携带，不进入 URL 或 Cookie。多个 Keiko 实例登录态相互独立；重启 Gateway、关闭桌面窗口到托盘重开或关闭浏览器重开后在有效期内无需重新登录，账号登录页面活跃期间在到期前自动续签并同步同实例其他标签页，鉴权失败先验证最新凭据再决定恢复或登出。未初始化实例或默认关闭 Web 端应急 Token 登录时会自动移除本地残留的 `gateway-token`；点击“退出登录”清除当前实例凭据并同步登出同实例其他标签页，不停止 Gateway 或取消任务；确认凭据失效时返回登录页。
* **安全域与跨域防护**：
  * 常规业务接口不校验请求 Host 白名单。浏览器来源默认允许本地与桌面来源，通过 `gateway.controlUi.allowedOrigins` 追加远程来源，CORS 违规返回 `403 FORBIDDEN_CORS`；首次建号接口不限制 Origin。`gateway.bind` 默认回环，显式 `0.0.0.0` 监听全部 IPv4 网卡；业务接口仍使用 Bearer Token。

### 1.3 统一响应与错误载荷

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功为 0；异常从 50001 开始，每 100 个号码划分一类，见[错误码字典](./errors.md) |
| `data` | object / array / null | 是 | 成功返回业务对象；无数据为 null。普通 JSON 失败包含 requestId，按需附加操作 ID、脱敏诊断或最新配置修订 |
| `msg` | string | 是 | 成功为 success，失败为可读说明；业务判断使用 code |

查询会话列表成功（HTTP 200）：

```json
{
  "code": 0,
  "data": { "sessions": [] },
  "msg": "success"
}
```

会话不存在（HTTP 404）：

```json
{
  "code": 50501,
  "data": { "requestId": "c18d9ce6-f514-4cb8-9233-f19a1c52b7c2" },
  "msg": "会话不存在"
}
```

HTTP 状态继续表示请求结果：创建为 201、异步受理为 202，异常保留相应 4xx/5xx。原 204 空成功统一改为 HTTP 200、`data: null`。SSE、附件内容、HTML 和静态文件仍返回原始内容；HEAD 不返回正文，CORS OPTIONS 无业务包络。传输开始前发生错误时返回统一 JSON；SSE 传输开始后的任务失败由终态事件表达。

`code: 0` 表示本次查询或受理成功，异步任务结果仍须查看 `data.run.status`、任务查询或 SSE。业务对象中的 `errorReason`、`errorCode` 等领域字段继续使用可读字符串，和外层数字错误码分开。

---

## 2. 接口模块导航与端点速查

各业务模块的具体入参、响应字段、状态机跃迁与事件结构维护在以下独立文档中：

| 模块文档 | 覆盖功能领域 | 包含的核心端点 |
| :--- | :--- | :--- |
| [**`gateway.md`**](./gateway.md) | 网关状态与系统能力 | • `GET /health`：存活与就绪探针<br/>• `GET /v1/gateway/status`：运行时元数据与能力<br/>• `GET /v1/system/directories`：浏览 Gateway 主机已有文件夹，支持远程和无桌面部署<br/>• `POST /v1/system/directories`：在已浏览的宿主目录内新建单个文件夹（需写权限）<br/>• `POST /v1/system/pick-directory`：唤起 Gateway 主机原生目录选择器（需要桌面）<br/>• `GET /v1/system/git-status`：查询工作目录 Git 分支<br/>• `GET /v1/system/file-mentions`：列出或搜索文件与目录引用候选<br/>• `GET /v1/system/file-preview`：读取目录内文本预览<br/>• `GET/PUT /v1/system/settings`：读取版本与保存更新通道<br/>• `POST /v1/system/updates/check`：手动检查新版本 |
| [**`agents.md`**](./agents.md) | 智能体发现、选择与配置管理 | • `GET/POST /v1/agents`：查询摘要与默认目标，或在线创建 Agent<br/>• `GET/POST/DELETE /v1/agents/:agentId`：读取配置、原子保存四项配置，或同步永久删除空闲的非默认 Agent（先 GET deletion-preview 确认范围）<br/>• `GET /v1/agents/:agentId/skills`：查询 Skill 摘要<br/>• `PUT /v1/agents/:agentId/model`：分配已配置模型<br/>• `PUT /v1/agents/:agentId/access-mode`：保存 Agent 共享访问模式 |
| [**`event-stream.md`**](./event-stream.md) | 控制面多路复用事件流 (WebSocket) | • `POST /v1/events/tickets`：申请一次性票据<br/>• `WebSocket /v1/streams/events`：单连接复用全局会话概览、当前会话事件/队列与浏览器状态 |
| [**`browser.md`**](./browser.md) | 托管浏览器 | `GET /v1/browser/status`、`POST /v1/browser/{detect,open,stop,takeover,release,tickets}`，`WebSocket /v1/streams/browser/media`（兼容 `/v1/browser/stream` 与 SSE `/v1/browser/events`） |
| [**`terminal.md`**](./terminal.md) | 工作区终端 | `POST /v1/terminal/tickets`、`POST /v1/terminal/close`、`WebSocket /v1/streams/terminal`：管理员交互式 Shell 与断线恢复 |
| [**`jobs.md`**](./jobs.md) | 共享业务操作 | • `GET /v1/jobs`、`GET /v1/jobs/:jobId`：状态与脱敏结果<br/>• `POST /v1/jobs/:jobId/retry`：业务校验后重试<br/>• `POST /v1/jobs/:jobId/cancel`：安全取消 |
| [**`session-inputs.md`**](./session-inputs.md) | 运行中输入、持久队列与引导 | • `GET/POST /v1/sessions/:sessionId/inputs`：快照、更新流与入队<br/>• `POST/DELETE .../inputs/:inputRef`：编辑/取消<br/>• `POST .../inputs/:inputRef/steer`：引导<br/>• `POST .../inputs/resume`：恢复队列 |
| [**`memory.md`**](./memory.md) | Agent 记忆与历史召回 | • 只读能力信息与 Markdown 文件 CRUD<br/>• 记忆/历史搜索、片段读取、来源解释及使用审计<br/>• 整理任务创建、分页、预览、审核与起点重建 |
| [**`skills.md`**](./skills.md) | 技能管理与安装流 | • `GET /v1/skills/global`、`GET /v1/skills/agents/:agentId`：分开查询全局与 Agent 本地技能<br/>• `GET /v1/skills/detail`、`DELETE /v1/skills`：读取正文/文件清单或卸载可写技能<br/>• `POST /v1/skills/install/stage/upload`、`/uploads` 分片会话、`/stage/http`、`/commit`：复刻 `npx skills` 预检与 `--copy` 安装 |
| [**`model-providers.md`**](./model-providers.md) | 模型调用配置 | • `GET/POST /v1/model-providers`：查询或创建提供商<br/>• `POST/DELETE /v1/model-providers/:providerId`：局部更新或删除提供商<br/>• 模型 CRUD 与远端发现 |
| [**`mcp.md`**](./mcp.md) | MCP Server 与 Tool 管理 | • Server CRUD、连接测试、Tool Catalog 发现<br/>• Server 级访问开关与按需 Tool 激活 |
| [**`extensions.md`**](./extensions.md) | 扩展管理与客户端桥 | 安装、分域启停、Host 在线应用、Client 目录和 UI 组合、命令/RPC 与公开静态资源 |
| [**`channels.md`**](./channels.md) | 消息渠道配置与状态 | • `GET/PUT /v1/channels/wecom/config`：企业微信账号、访问策略与路由配置<br/>• `PUT /v1/channels/wecom/accounts/:accountId/credentials`：独立保存 Secret<br/>• `GET /v1/channels`：脱敏账号状态 |
| [**`projects.md`**](./projects.md) | 项目管理与会话归组 | • `GET/POST /v1/projects`：查询或登记项目<br/>• `GET/POST/DELETE /v1/projects/:projectId`：读取、局部编辑或删除 |
| [**`worktrees.md`**](./worktrees.md) | Git 工作树与会话工作位置 | • `GET/POST/DELETE /v1/projects/:projectId/worktrees`：列表、创建与按修订删除<br/>• `POST /v1/projects/:projectId/worktrees/removal-preview`：检查引用与本地文件 |
| [**`git.md`**](./git.md) | Git 提交与推送 | • `GET /v1/system/git-changes`：未提交改动摘要<br/>• `GET /v1/system/git-diff`：单文件差异<br/>• `POST /v1/system/git-commit`：创建本地提交<br/>• `POST /v1/system/git-push`：推送当前分支<br/>• `POST /v1/system/git-commit-message`：用会话模型生成提交信息 |
| [**`sessions.md`**](./sessions.md) | 会话与消息历史 | • `GET/POST /v1/sessions`：查询或创建固定 Agent 与可选 Project 归属的会话<br/>• `POST /v1/agents/:agentId/main-session`：获取或创建主会话<br/>• `POST /v1/agents/:agentId/main-session/reset`：重置主会话<br/>• `POST /v1/sessions/:sessionId`：更新标题、模型、思考等级、目录、权限或模式<br/>• `GET /v1/sessions/summary`：查询摘要<br/>• `GET /v1/sessions/by-key`：按 SessionKey 快速寻址<br/>• `GET /v1/sessions/:sessionId/conversation`：获取对话快照与历史过程<br/>• `GET /v1/sessions/:sessionId/model-statistics`：独立读取会话统计<br/>• `GET /v1/sessions/:sessionId/messages`：获取正式历史消息<br/>• `DELETE /v1/sessions/:sessionId`：删除无活动 Run 的会话及关联历史 |
| [**`plans.md`**](./plans.md) | 会话计划文档 | • `GET /v1/sessions/:sessionId/plans`：列出计划<br/>• `GET /v1/sessions/:sessionId/plans/:planId`：读取完整正文<br/>• `GET /v1/sessions/:sessionId/plans/:planId/download`：下载 Markdown |
| [**`attachments.md`**](./attachments.md) | 对话附件与会话文件 | • `GET /v1/attachments/limits`：单次限制<br/>• `POST /v1/sessions/:sessionId/attachments`：上传对话附件<br/>• `GET /v1/sessions/:sessionId/attachments/:attachmentId/content`：鉴权读取<br/>• `GET / POST /v1/sessions/:sessionId/files`：独立文件分页与上传 |
| [**`runs.md`**](./runs.md) | 运行调度与流式事件 (SSE) | • `POST /v1/sessions/:sessionId/runs`：启动 Run（幂等与并发互斥）<br/>• `POST /v1/runs/:runId/input`：原位编辑并重新生成<br/>• `POST /v1/runs/:runId/continue`：继续最后一个失败或停止的 Run<br/>• `GET /v1/runs/:runId`：查询状态、待审批和待答问题<br/>• `POST /v1/runs/:runId/questions/:questionId/answer`：提交整组答案或跳过<br/>• `POST /v1/runs/:runId/cancel`：取消运行<br/>• `POST /v1/runs/:runId/resume`：恢复未结束的运行<br/>• `GET /v1/runs/:runId/events`：订阅可续读 SSE 事件流 |
| [**`traces.md`**](./traces.md) | 系统链路与性能统计 | • `GET /v1/system/telemetry`：状态<br/>• `GET /v1/system/traces`：系统链路列表<br/>• `GET /v1/runs/:runId/traces`：Run 多链路引用<br/>• `GET /v1/system/traces/:traceId`：Span 页<br/>• `GET /v1/system/traces/:traceId/spans/:spanId/events`：Event 页<br/>• `DELETE /v1/system/traces`：显式清除 |
| [**`approvals.md`**](./approvals.md) | 人工审批介入 (Human-in-the-loop) | • `POST /v1/approvals/:approvalId/decision`：提交批准/拒绝决定、一次性保险库安全输入并异步唤醒驱动 |
| [**`vault.md`**](./vault.md) | 实例级密码保险库 | • `GET /v1/vault`：状态与非敏感记录元数据<br/>• `POST /v1/vault/initialize`：初始化<br/>• `POST /v1/vault/unlock`、`POST /v1/vault/lock`：解锁与锁定<br/>• `POST /v1/vault/password`：修改口令 |
| [**`backups.md`**](./backups.md) | 数据备份与恢复 | • `GET /v1/system/backups/status`：按项范围、待重启状态与恢复结果<br/>• `POST /v1/system/backups/export`：选择范围与口令加密<br/>• `/v1/system/backups/restore/*`：分片上传、口令预检、提交与撤销 |
| [**`automations.md`**](./automations.md) | 自动化规则与定时调度 | • `GET/POST /v1/automations`、`GET/PATCH/DELETE /v1/automations/:automationId`：规则管理<br/>• `POST .../enable` / `pause` / `archive` / `run-now`、`GET .../logs`、`POST .../logs/:logId/stop`<br/>• `POST /v1/automations/preview-schedule`、`POST /v1/automations/optimize-draft` |

---

## 3. 全局错误码字典

完整分类、固定编号与 HTTP 状态见[数字错误码字典](./errors.md)，唯一登记源为 [Protocol response.ts](../../../packages/protocol/src/gateway/response.ts)。新增接口复用已登记语义；新增错误在所属 100 号码区间分配未使用编号，不按数组位置动态生成。

Agent 启动配置的空列表、重复 id、无效默认项和未装配模型引用仍以内部 `SETTINGS_INVALID` 拒绝启动。启动日志及任务领域事实保留字符串，HTTP 失败出口转换为数字。

---

## 4. 客户端 SDK 参考

SDK 在传输层校验包络并自动返回 data，公开方法的业务返回结构保持原样。失败抛出 `GatewayConnectionError`，其 `responseCode` 是服务端数字码，`code` 是 SDK 还原的可读标识，`status` 是 HTTP 状态；本地网络或凭据读取失败没有 responseCode。未知的新数字码保留原值，可读标识为 GATEWAY_HTTP_ERROR。

前端桌面控制台与 Node.js 应用程序使用网关客户端：

```ts
import { KeikoGatewayClient } from '@keiko/gateway-client'

const client = new KeikoGatewayClient({
  baseUrl: 'http://127.0.0.1:16369',
  token: '...',
})

// 1. 获取可用 Agent
const { agents, defaultAgentId } = await client.listAgents()
const agentId = agents.find((agent) => agent.id === 'a2')?.id ?? defaultAgentId

// 2. 创建会话并保存后续任务使用的目录，可传 projectId 固定项目归属
const session = await client.createSession({ agentId,
  workDirectory: '/Users/user/Projects/my-app',
})
const run = await client.startRun(
  session.id,
  '请帮我重构代码',
  crypto.randomUUID(),
)

// 3. 订阅可断点续读事件
await client.consumeRunEvents(run.runId, {
  after: 0,
  onEvent: (event) => console.log(event.type, event.data),
})
```
