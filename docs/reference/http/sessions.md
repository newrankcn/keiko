# Session 接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

Session 是持续对话和 Run 并发互斥单元，固定绑定 `agentId`、不可变的 `executionMode`（`"host"` 或 `"sandbox"`，由 Gateway 从目标 Agent 自动继承，拒绝客户端通过请求体覆盖）和可空 `projectId`。模型、思考等级和目录选择由 Session 保存；沙盒会话禁止绑定 `projectId`、`workDirectory`、自定义路由键或 `mode: "plan"`，每次新建或恢复 Run 重新核验会话 `executionMode` 与 Agent 当前模式及沙盒能力一致，不一致或平台不支持时禁止发起/编辑/继续/恢复执行（`capabilities.canStartRun = false`），但仍允许只读查看历史与下载已提交文件。

所有接口需要 Bearer Token；JSON 请求使用 `Content-Type: application/json`。`Session`、`Message` 与摘要的完整字段见 [Session 协议](../../../packages/protocol/src/domain/session.ts)，对话投影见 [Conversation 协议](../../../packages/protocol/src/gateway/conversation.ts)。

运行中的本地输入、持久队列、引导与实时快照见[会话输入队列 API](./session-inputs.md)。普通输入不会代替审批或问题答案，队列在旧执行器退出后分别创建新 Run。

## 创建 Session

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 201 新建 / 200 复用 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 否 | 提供 JSON body 时设为 application/json；请求体可省略 |
| body | `agentId` | `string` | 否 | 所属或目标 Agent ID，规范小写 |
| body | `sessionKey` | `string` | 否 | 稳定路由键；HTTP 创建仅接受本地 canonical key |
| body | `projectId` | `string \| null` | 否 | 仅普通本地会话可关联项目，创建后不可改绑；省略时新建未归组会话。 |
| body | `workDirectory` | `string \| null` | 否 | 会话目录绝对路径；普通本地及当前主会话支持，省略保留，null 依次继承所属项目、Agent 默认目录。 |
| body | `modelId` | `string \| null` | 否 | 会话模型覆盖；新建时 null 或省略均继承当前 Agent 默认模型 |
| body | `thinkingLevel` | `ThinkingLevel \| null` | 否 | 会话思考等级；新建时 null 或省略均继承当前模型默认值 |
| body | `permissionMode` | `"auto" \| "full" \| null` | 否 | 新建时省略或 null 继承 Agent；显式 `full` 需要 `chat:full_access`。复用身份不改变已有值。 |
| body | `mode` | `"normal" \| "plan"` | 否 | 初始工作模式；省略为 normal，复用身份不覆盖当前模式。 |
| body | `title` | `string \| null` | 否 | 可选初始会话标题；省略时为未命名会话，在首次发起任务时自动从输入生成。 |

可选请求头 `Idempotency-Key` 为 1–256 字符、无首尾空白和控制字符的稳定标识。新会话实体 ID 统一由 Pi `uuidv7()` 生成，与 Pi 会话 ID 相同，旧 ID 保留。提供该键时，宿主保留原有 hash 派生的默认本地路由，并将 `SHA-256('session.create:' + key)` 持久绑定到实际创建或复用的 Session；响应丢失或重启后同键重试复用原会话。已存在绑定沿用原 Agent/SessionKey，显式项目、Agent、路由或执行偏好冲突仍拒绝，键不能用于修改会话。实体删除后绑定保留到文件清理任务完成；清理完成释放绑定，同键随后创建使用新的 UUIDv7，不恢复旧历史。

完整请求结构：[CreateSessionOptions](./schemas.md#createsessionoptions)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.session` | `Session` | 是 | 新建或复用的会话 [Session](./schemas.md#session) |
| `data.capabilities` | `SessionCapabilities` | 是 | 当前入口能力 [SessionCapabilities](./schemas.md#sessioncapabilities) |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "session": {
      "id": "sess_123",
      "sessionKey": "agent:main:keiko:desktop:local:local_123",
      "agentId": "main",
      "projectId": null,
      "title": null,
      "createdAt": "2026-10-21T02:00:00.000Z",
      "status": "active",
      "permissionMode": null
    },
    "capabilities": {
      "canStartRun": true
    }
  },
  "msg": "success"
}
```

data / 行为说明：新建返回 `201 Created`，复用返回 `200 OK`，均返回 `{ session: Session, capabilities: { canStartRun } }`；能力字段为 boolean。

```json
{
  "agentId": "a2",
  "projectId": "project_123",
  "sessionKey": "agent:a2:keiko:desktop:local:route_client_1"
}
```

- 省略 Agent 和 SessionKey 时使用默认 Agent，不从项目推断 Agent，独立生成实体 ID 与本地路由 ID；Key 为固定 6 段 `agent:<agentId>:keiko:desktop:local:<routeId>`。
- HTTP 创建入口只接受 `keiko` Desktop canonical SessionKey。外部渠道 Session 只能由对应渠道的原子接收事务创建；伪造外部渠道键返回 `400 SESSION_CHANNEL_MISMATCH`。
- `sessionKey` 已存在时原子复用原 Session，返回 `200`；新建返回 `201`。
- `projectId` 省略或为 null 时新建未归组会话；提供 ID 时检查项目存在且 Agent 适用，否则返回 `404 PROJECT_NOT_FOUND`。未指定路径时创建空会话不读取项目目录，实际使用时再校验；显式指定 workDirectory 时解析真实路径并核对目录存在，不要求属于 Git 仓库。
- 复用 SessionKey 时，省略 `projectId` 沿用原归属；显式归属不同返回 `409 SESSION_PROJECT_CONFLICT`。创建后不能改绑项目，已有会话不按历史目录自动归组。
- ID 正在文件清理中，或已被另一创建身份／Agent 占用时，返回 `409 STORAGE_ID_CONFLICT`。清理完成后同键创建的实体没有旧历史。
- `agentId` 与 SessionKey 的 Agent 前缀不一致返回 `400 INVALID_ARGUMENTS`。
- Agent ID 大小写不敏感；输入和 SessionKey 中只有 Agent 段会规范化为小写，账号、Peer、Session 等其他段保持原大小写语义。响应和新持久化记录始终返回规范形式。
- 显式 `agentId` 与 canonical SessionKey 中的 Agent 不一致时返回 `400 INVALID_ARGUMENTS`；Session 创建后仍不可改绑 Agent。
- 未知 Agent 返回 `404 AGENT_NOT_FOUND`。

响应中的 Session 字段为 `id`、`sessionKey`、`agentId`、必返可空 `projectId`、`createdAt`、生命周期 `status`、可空 `permissionMode`，查询还投影可空的 `expiresAt`。生命周期字段由服务端管理，不接受客户端写入。

`POST /v1/sessions/:sessionId/runs` 直接启动普通本地任务。保留期内的外部渠道会话支持通过控制台查看、审批、恢复、取消和[排队续聊](./session-inputs.md)。已到保留期的历史会话返回 `409 SESSION_EXPIRED`。

## 会话标题

Session 查询与列表返回可空 `title`。创建时可传可空 `title`；非 null 标题按手动命名保留。未命名会话（含普通本地会话与外部渠道会话）在首个实际输入 Run 提交后以输入前 40 个 Unicode 码点兜底，并登记内存候选，后台仅用该次用户文本生成不超过 40 个字符的标题，不等待或包含第一次回答。无文字和引用时，纯图片保留“图片消息”，文件或混排使用“附件消息”，不从附件内容生成标题；失败保留兜底，失败或停机后不补做，已有对话及旧待办不重新生成。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| body | `title` | `string \| null` | 否 | 最多120个Unicode码点；null或空白字符串清空标题 |
| body | `workDirectory` | `string \| null` | 否 | 会话目录绝对路径；普通本地及当前主会话支持，省略保留，null 依次继承所属项目、Agent 默认目录。 |
| body | `modelId` | `string \| null` | 否 | 会话模型覆盖；null 继承当前 Agent，省略保留；模型变化且未提交等级时清除旧等级 |
| body | `thinkingLevel` | `ThinkingLevel \| null` | 否 | 会话思考等级；null 继承当前模型默认值，省略保留 |
| body | `permissionMode` | `"auto" \| "full" \| null` | 否 | 会话权限偏好，支持运行中切换；null 应用当前 Agent 默认权限，省略保留当前值。 |
| body | `mode` | `"normal" \| "plan"` | 否 | 空闲会话的工作模式；至少提交一个可变字段。 |

完整请求结构：[UpdateSessionInput](./schemas.md#updatesessioninput)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.session` | `Session` | 是 | 更新后的会话 [Session](./schemas.md#session) |

data / 行为说明：`200 OK`，返回 `{ session: Session }`；不存在返回 `404 SESSION_NOT_FOUND`。

手动标题规范化连续空白后最多 120 个 Unicode 码点；传 null 或空白字符串清空标题。手动更新会取消已排队或正在生成的内存候选，迟到结果不能覆盖。已有实际输入的会话清空标题后不再触发命名；首个实际输入前标题为空则按未命名处理。

标题更新独立于 Run 事件流；Desktop 在首次提交、任务事件触发的快照校准、任务结束、回到页面及主动刷新时同步标题，终态 Run 不追加标题事件。

## 会话执行偏好

创建 Session 可传 `modelId`、`thinkingLevel` 和 `workDirectory`，空闲时通过 POST 更新。省略保留原值，null 清除覆盖：模型继承当前 Agent，等级继承当前模型默认值，本地目录依次继承所属项目、Agent 默认目录。修改模型且未提交等级时清除旧等级。模型 ID 和等级格式在写入时校验，模型可用性及支持等级在执行装配时校验。显式不同的创建偏好返回 IDEMPOTENCY_CONFLICT，不能用创建重试更新会话。

目录只保存具体路径或 null，只允许普通本地及当前主会话修改；渠道执行始终使用 Agent 默认目录。模型与等级也可用于渠道会话。模型、等级、目录和工作模式更新存在未结束 Run、准备中请求、未退出执行器或待处理渠道输入时返回 SESSION_BUSY；纯权限更新允许运行中提交。过期或非当前主会话沿用生命周期错误。

已有会话以服务端保存值为准，Web 本地仅记住新会话草稿的最近模型与等级。编辑重发、接续和恢复读取当前偏好，文件预览读取会话当前目录，工具差异使用已保存的工具路径与补丁；不还原旧 Run 的目录。

## 会话工作目录

Session 返回可空 `workDirectory`，为唯一目录配置。创建时可传，空闲时可 POST；省略保留，null 恢复继承所属项目或 Agent 默认目录。路径须为已存在的绝对目录，保留声明路径，写入和执行时校验真实目标；普通文件夹和 Git 工作树使用相同字段；Git 分支、提交、状态及登记通过命令实时查询。普通本地和当前主会话可修改，渠道会话不可修改。运行中、准备中、执行器尚未退出或有待处理输入时返回 SESSION_BUSY。选择仅影响后续新建和恢复执行，Run 不保存目录。项目会话的附加目录仍参与资源配置。列表、创建及安全删除工作树见[工作树 API](./worktrees.md)。

## 会话权限偏好

普通会话创建需要 `chat:write`，省略 `permissionMode` 或传 null 时继承智能体默认值，不额外检查 `chat:full_access`。显式设置为 `full`（创建或更新），或在更新时用 null 应用 Full 默认值，仍需要 `chat:full_access`，否则返回 `403 PERMISSION_DENIED`。

通过 `POST /v1/sessions/:sessionId` 可在空闲、运行、等待审批、等待回答、准备或存在排队输入时更新权限，null 清除覆盖并应用当前 Agent 默认权限，省略保持原值。复用创建身份不覆盖偏好，显式不同返回 IDEMPOTENCY_CONFLICT。主会话和渠道会话也可保存偏好。与模型、等级、目录或工作模式混合提交时，整次请求仍遵守这些字段的 SESSION_BUSY 限制。过期会话和非当前主会话仍拒绝更新；status 由宿主管理。

保存成功后，当前 Run 尚未准入的工具立即采用新权限。执行准入以 `running` 意图落库为界，已准入的工具继续使用原快照，不中止 Shell 或 MCP 请求；模型生成继续，Code Mode 子调用逐次判断。Auto → Full 取代仍有效的未决审批并重新校验后接续，Full → Auto 重新走 allow / ask / deny；拒绝、取消、过期和未知副作用不能绕过。降级 Auto 与当前实际目录或附加目录的敏感目录约束冲突时返回 PATH_ESCAPE，整次更新保持原值。偏好、当前执行权限事件和审批取代同事务保存，前端通过 SSE 同步实际权限；执行器退出后释放内存状态，下次执行或重启重新加载。文件引用、Git 状态、技能和文件预览按会话解析后，还要遵守各入口的账号权限及路径约束。

## 会话工作模式

Session、列表及对话快照返回 `mode: "normal" | "plan"`，默认 normal。创建支持初始 mode，复用已有 SessionKey 时沿用当前值。上述 POST 可切换模式，成功返回更新后的 Session，不请求模型或自动实施；未知模式返回 INVALID_ARGUMENTS。会话过期、非当前主会话、执行中/准备中/执行器未退出或有待处理渠道输入时按现有 SESSION_EXPIRED、SESSION_ROUTE_CHANGED、SESSION_BUSY 拒绝。普通本地、当前主会话和渠道会话支持切换。

Web 无任务且无附件的 `/plan` 使用该 POST，空白草稿仅保存本页选择；`/plan <需求>` 或本地 `/plan` 加[对话附件](./attachments.md)交给 Run 或队列入口，在创建事务中将模式与任务一起保存。计划模式持续至显式退出；有具体需求后，模型使用 `plan_write` 保存并持续更新会话专属 Markdown 文档，聊天返回摘要和链接。文档位于 Keiko 的会话目录，与项目及工作目录无关，退出模式保留，删除会话时清理；列表、读取和下载见[会话计划文档 API](./plans.md)。模式与工具权限独立，完整指令与恢复行为见[Run 计划指令](./runs.md#计划指令)和[配置参考](../../configuration.md#计划模式)。

## 外部渠道与自动化会话约束

外部渠道及扩展任务会话的 `projectId` 始终为 null；自动化专属会话（固定 6 段 Key `agent:<agentId>:keiko:automation:automation:<routeId>`）可携带 `projectId`，在列表与摘要中投影 `channel = "automation"`，并返回 `canStartRun: false`、`isAutomation: true` 和可用的 `automationId`。

独立输出的 `capabilities.automationFollowup` 按当前操作者投影：`ready` 表示可信原执行已安全收口，不代表没有活跃的后续 Run；`not_ready` 表示暂未开放；`needs_review` 表示原执行或绑定需核对。合并输出、无资格账号和未绑定的历史会话不返回该能力。REST 与 WebSocket 会话、概览使用同一判断；客户端须结合活跃状态控制发送，最终以[直发准入](./runs.md#独立自动化输出续聊)为准。

自动化会话不开放队列、引导、实施、重命名或模型、目录、权限等会话设置。原规则 Run 可查看、停止和按权限恢复，但不等待审批或答复；独立输出的人工追问可以使用普通审批与提问，不允许编辑或重开终态 Run。

## 查询

### 查询会话列表

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `projectId` | `string` | 否 | 按固定项目归属过滤 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.sessions` | `SessionListItem[]` | 是 | 按创建时间倒序的会话列表 [SessionListItem](./schemas.md#sessionlistitem) |

data / 行为说明：`200 OK`，返回 `{ sessions: SessionListItem[] }`，按创建时间倒序。每项在 Session 字段外附带只读 `capabilities` 和可空 `activeRunStatus`。

### 查询会话摘要

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/summary` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `scope` | `"current" \| "all"` | 否 | 默认current |
| query | `limit` | `integer` | 否 | 默认100，1～1000 |
| query | `projectId` | `string` | 否 | 按固定项目归属过滤 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.sessions` | `SessionSummary[]` | 是 | 按最近活动倒序的会话摘要 [SessionSummary](./schemas.md#sessionsummary) |

data / 行为说明：`200 OK`，返回 `{ sessions: SessionSummary[] }`，按最近活动倒序；`all` 包含历史实体，摘要字段见下方说明。

### 按 SessionKey 查询

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/by-key` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| query | `sessionKey` | `string` | 是 | 稳定路由键；HTTP 创建仅接受本地 canonical key |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `SessionRouteResponse` | 是 | [SessionRouteResponse](./schemas.md#sessionrouteresponse) |
| `data.session` | `Session` | 是 | 业务字段 [Session](./schemas.md#session) |
| `data.activeRunId` | `string \| null` | 是 | 业务字段  |
| `data.latestRecordId` | `string` | 新源码返回 | 同一读事务内最新一条公开 Run 事件的记录 ID（无事件时为 `"0"`），供控制面 WebSocket `session` 频道作为 `afterId` 续读 |
| `data.inputQueue` | `SessionInputSnapshot` | 是 | 同一读事务捕获的当前输入队列 |
| `data.capabilities` | `SessionCapabilities` | 是 | 能力或入口权限，具体值见类型列 [SessionCapabilities](./schemas.md#sessioncapabilities) |

data / 行为说明：`200 OK`，返回 `{ session: Session, activeRunId: string | null, capabilities: { canStartRun } }`，当前指针为空时不回退历史。

### 查询会话详情

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `SessionRouteResponse` | 是 | [SessionRouteResponse](./schemas.md#sessionrouteresponse) |
| `data.session` | `Session` | 是 | 业务字段 [Session](./schemas.md#session) |
| `data.activeRunId` | `string \| null` | 是 | 业务字段  |
| `data.latestRecordId` | `string` | 新源码返回 | 同一读事务内最新一条公开 Run 事件的记录 ID（无事件时为 `"0"`），供控制面 WebSocket `session` 频道作为 `afterId` 续读 |
| `data.inputQueue` | `SessionInputSnapshot` | 是 | 同一读事务捕获的当前输入队列 |
| `data.capabilities` | `SessionCapabilities` | 是 | 能力或入口权限，具体值见类型列 [SessionCapabilities](./schemas.md#sessioncapabilities) |

data / 行为说明：`200 OK`，返回 `{ session: Session, activeRunId: string | null, capabilities: { canStartRun } }`。

### 查询正式消息

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/messages` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| query | `after` | `string` | 否 | 默认 `"0"`，正式消息提交记录 ID 的精确十进制字符串，只取其后记录 |
| query | `limit` | `integer` | 否 | 默认100，范围1–1000 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.messages` | `SessionMessageView[]` | 是 | 正式消息，含可空origin [SessionMessageView](./schemas.md#sessionmessageview) |

data / 行为说明：`200 OK`，返回 `{ messages: SessionMessageView[] }`；每条消息的 `origin` 从所属 Run 的派生 `execution` 投影，来源依据 Session 与原入站关联，无法验证时为 `null`。消息 ID、角色和正文引用由统一 `message.committed` 中的 `messageCommit` 捕获，`recordId` 为提交记录 ID，不再返回消息 seq，用户原始输入、助手正文及工具结果均按引用读取同库 `run_events` 的 Pi Entry。未提交的 Pi Entry 不会出现在此接口中。

对话快照接口见[对话快照与历史分页](#对话快照与历史分页)。

不存在返回 `404 SESSION_NOT_FOUND`。

列表和摘要均支持可选查询参数 `projectId`，仅按持久化归属精确筛选，聚合全部已发现的 Agent 库；摘要在 limit 之前过滤。项目不存在返回 `404 PROJECT_NOT_FOUND`，存在但无会话返回空列表。省略参数保持原查询范围，不按历史 Run 路径推导归属。

列表的 `activeRunStatus` 为当前未结束 Run 的真实状态，无活跃 Run 时为 null，不写入 Session 实体。Desktop 在会话标题旁为 `pending`、`running` 显示旋转 loading 图标；待审批、等待回答、停止中、已中断和终态不旋转。当前会话优先使用对话快照与 SSE 状态；会话列表在进入页面、相关操作完成、回到页面或主动刷新时同步，不定时轮询。宽屏侧栏与窄屏抽屉保持一致。

`canStartRun` 表示普通本地直发入口，`canQueueWebInput` 表示可向外部渠道会话提交 Web 文本，`automationFollowup` 单独表示独立输出直发追问。同步到渠道另需 `channel:reply` 和可用目标。最终并发在 Run 创建事务内校验。

摘要包含 `id`、`sessionKey`、`projectId`、`channel`、`dmScope`、`modelId`、`thinkingLevel`、`workDirectory`、`messageCount`、`updatedAt`、`status`、`activeRunStatus`、`permissionMode`、`isCurrent` 和 `expiresAt`。消息数包含正式 user、assistant、tool 消息；`status` 为 active / archived；`activeRunStatus` 有未结束 Run 时为其状态，否则为 null。`channel` 从来源事实推导，多个来源显示 `mixed`；无可信来源时为 `null`。历史实体按 ID 查询和删除，不用 Key 猜测目标。

## 对话快照与历史分页

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/conversation` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| query | `limit` | `integer` | 否 | 按Run计数，默认20，1～100 |
| query | `before` | `string` | 否 | 上页 `nextCursor`，向更早方向翻页；省略且未传 `after`/`anchorRunId` 时取最新页（与 `after`、`anchorRunId` 互斥） |
| query | `after` | `string` | 否 | 历史定位窗口返回的 `prevCursor`，向更新方向翻页（与 `before`、`anchorRunId` 互斥） |
| query | `anchorRunId` | `string` | 否 | 按指定 `runId` 定位其所在分页窗口（供自动化执行日志与通知直达历史轮次；与 `before`、`after` 互斥） |
| query | `includeStatistics` | `true` \| `false` | 否 | 默认 `true`；传 `false` 跳过观测聚合，仍返回配置窗口 |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `ConversationSnapshotResponse` | 是 | HTTP 对话快照；基础字段见 [ConversationSnapshot](./schemas.md#conversationsnapshot) |
| `data.sessionId` | `string` | 是 | 所属会话 ID  |
| `data.mode` | `"normal" \| "plan"` | 是 | 当前会话模式，用于校准输入区 |
| `data.runs` | `readonly ConversationRunView[]` | 是 | 业务字段 [ConversationRunView](./schemas.md#conversationrunview) |
| `data.activeRunId` | `string \| null` | 是 | 业务字段  |
| `data.latestRecordId` | `string` | 新源码返回 | 同一读事务内最新一条公开 Run 事件的记录 ID（无事件时为 `"0"`），供控制面 WebSocket `session` 频道作为 `afterId` 续读 |
| `data.inputQueue` | `SessionInputSnapshot` | 是 | 同一读事务捕获的当前输入队列 |
| `data.nextCursor` | `string \| null` | 是 | 向更早方向翻页游标；null 表示已到最早页  |
| `data.prevCursor` | `string \| null` | 否 | 向更新方向翻页游标；仅历史定位窗口且尚未到达最新页时非空 |
| `data.isLatestPage` | `boolean` | 否 | 当前窗口是否包含最新页；历史定位未触顶时为 `false` |
| `data.capabilities` | `SessionCapabilities` | 是 | 能力或入口权限，具体值见类型列 [SessionCapabilities](./schemas.md#sessioncapabilities) |
| `data.statisticsIncluded` | `false` | 否 | 仅跳过统计聚合时返回；此时空值不代表真实无样本，不能覆盖客户端已有统计 |
| `data.contextUsage` | `ConversationContextUsage` | 是 | 业务字段 [ConversationContextUsage](./schemas.md#conversationcontextusage) |
| `data.performance` | `SessionPerformance` | 是 | 业务字段 [SessionPerformance](./schemas.md#sessionperformance) |

data / 行为说明：`200 OK`，返回 `{ sessionId, mode, runs, activeRunId, nextCursor, capabilities, contextUsage, performance }`；响应字段和一致性语义见下方。

Gateway 能力标识为 `conversation-history`。

- `limit` 按 Run 计数，默认 20，允许 1～100。省略 `before` 读取最新一页；使用响应中的不透明 `nextCursor` 读取更早一页。游标绑定 Session，不可跨会话使用；非法参数返回 `400 INVALID_ARGUMENTS`，不存在的会话返回 `404 SESSION_NOT_FOUND`。
- 响应为 `{ sessionId, mode, runs, activeRunId, latestRecordId, inputQueue, nextCursor, capabilities, contextUsage, performance }`。`runs` 按创建时间、ID 升序，`nextCursor: null` 表示没有更早历史；`capabilities` 沿用 Session 入口能力。编辑和继续均复用原 Run，分页数量不增加；编辑覆盖旧内容，继续追加同 Run 的内容。
- 每个 Run 视图包含 `run`、`messages`、`origin`、`blocks`、`tools`、`questions`、`pendingQuestion`、`pendingApproval`、`compactionAttemptId` 和 `lastEventSeq`。同一页的提交引用、事件、工具结果、审批与状态在所属 Agent 库同一只读事务中捕获；正文按引用从同一 SQLite 读事务读取，不暴露未提交内容。编辑只覆盖最后一轮的原文与输出，刷新取得当前内容。
- `blocks` 是按事件顺序组织的 `text`、`reasoning`、`tool`、`skill`、`user` 展示单元。正文以正式消息为准；只有模型实际返回的可见推理内容进入思考展示。未提交片段标记 `provisional`，失败或取消后丢弃；缺失的信息不补造，也不能据此重新执行工具。
- `tools` 只投影展示所需的调用 ID、父调用 ID、名称、参数、真实状态、文本结果和时间，不附带凭据、MCP 运行身份或扩展依赖。已有真实子调用且结果为成功的 Code Mode 父脚本不返回，子调用提升为独立展示项（`parentToolCallId: null`），并在原脚本展示块的位置展开。活跃或异常的父脚本仍保留身份及已记录状态，等待后续 SSE 或供展开查看；没有子调用的脚本仍返回自身输出和状态。响应中的 `messages` 同时移除这些父脚本的工具调用参数及工具结果消息，避免重复传输脚本源码和聚合输出。这里只裁剪对话响应，持久化消息、执行记录、审批和原始 SSE 不变，工具返回不作为独立助手正文。
- 客户端应用快照后，从活跃 Run 的 `lastEventSeq` 之后订阅 SSE。刷新期间缓存新事件，应用快照后只重放水位之后的事件；`message.committed` 携带已提交助手 Message、`tool.finished` 携带白名单 ToolResult，直接更新正式内容。快照已省略父脚本时，后续 SSE 子调用接续为独立展示项；原始 SSE 仍可能携带父脚本事件，客户端继续按子调用优先的规则展示。终态只作展示，查看历史不会恢复执行。

`contextUsage` 与 `performance` 由 Telemetry Worker 从当前 Session 保留期内的模型 Span 聚合，不受 `limit` 或 `before` 影响。统计在业务快照事务之外读取，允许观察缺失、延迟及清理，不保证与消息提交同一时点；观察故障不阻断历史读取。指定 `includeStatistics=false` 后不调用 Worker，保留响应结构及 `contextUsage.contextWindow`，其余统计按空值返回。需要单独更新数字时，使用[会话模型统计接口](#会话模型统计)。

| 字段 | 含义 |
| --- | --- |
| `contextTokens` | 按结束时间取本会话最近一次成功操作的有效上下文用量：普通请求取总 Token（含缓存和输出），压缩取压缩后估算。切换模型或后续操作缺少用量时沿用最近有效值，无可用样本时为 null |
| `contextWindow` | 最新 Run 正在执行时使用本次内存配置的模型窗口；无执行器时按当前 Session 模型覆盖或 Agent 默认模型解析，未设置上限或模型不可用时为 null，不填默认值 |
| `measurement` | `usage`（模型计量）、`estimate`（压缩估算）或 null |
| `inputTokens` | 最近一次输入与缓存计量完整的成功普通请求的全部输入（已含缓存），无可用样本时为 null |
| `cacheReadTokens` / `cacheWriteTokens` | 与 `inputTokens` 来自同一次成功普通请求，实际的 0 保留，无可用样本时为 null |
| `totalInputTokens` | 保留期内已结束且输入、缓存计量完整的请求输入总和，含失败、重试和压缩；没有有效样本时为 null |
| `totalCacheReadTokens` | 与 `totalInputTokens` 使用同一批请求累计缓存读取，确保缓存率分子分母一致；没有有效样本时为 null |
| `modelCalls` | 实际采集且仍可读取的已结束普通请求与压缩数，含重试；无需压缩的操作不计，不代表执行轮数 |

`performance` 仅取保留期内**最近 20 次**有效成功普通请求（`keiko.model.request`，按开始时间倒序）：`averageFirstTokenMs` 为该窗口内有效首段延迟均值，从实际模型流调用开始计时，不要求提供 Token 用量；`tokensPerSecond` 为该窗口内同一批有效样本的累计输出 Token / 同一批调用的累计请求秒数（端到端请求耗时）。两项在该窗口内分别筛选，失败、中止、未结束、压缩和后台标题请求不计，无有效样本时为 null。统计跨 Run、跨模型，但仅覆盖仍保留的观察；关闭采集后不再增加新样本，清除、到期或丢失观察会减少统计，不回填历史调用表。`contextUsage` 仍保持保留期内累计语义。见 [Trace API](./traces.md)。

Desktop 右上角以圆环和百分比展示上下文使用率，悬停、聚焦或点击可查看统计浮层。使用率为最近有效 `contextTokens / contextWindow`；切换模型后按当前配置窗口计算，仅供参考。未设置窗口时显示“不限制”，不计算百分比、不启用自动压缩。有上限时可显示超过 100% 的比例，圆环最多填满一圈。近期缓存率为 `totalCacheReadTokens / totalInputTokens`，按同一批有效样本的 Token 总量计算，不平均各次调用的百分比；没有有效计量或累计输入为 0 时显示未知。输入框右下角的首 token 平均与平均速度仍为会话级统计，不因切换模型清空。切换会话清空旧统计，加载历史不覆盖当前统计或窗口。更新频率见[会话模型统计](#会话模型统计)。

Desktop 默认折叠思考和工具过程，正文支持安全 Markdown、表格与代码块及回复复制。任务执行期间仍禁用输入；发送失败保留原输入，相同提交重试沿用幂等键。上滚停止输出跟随，加载更早历史保持当前阅读位置。空闲会话不定时轮询；进入或切换会话、相关操作、窗口重新聚焦、页面恢复可见及主动刷新时同步快照，以发现其他客户端和渠道产生的新任务。活动 Run 通过 SSE 接收增量和已提交正文，终态及重连以快照校准。

Web 按一个 Run 展示一轮用户输入与助手回复。显式继续保留原 `runId`，正文、部分回复和工具过程原位追加；编辑覆盖该轮原文并删除旧输出。状态和回复操作取当前 Run，不需要跨 Run 归组或额外补页。运行中的 Run 在尾部每秒更新「已运行」时长，回复正文出现后仍显示。有 `executionStartedAt` 时从本次启动事件计时，否则从 `run.createdAt` 计时；等待执行、停止和用户交互不显示计时。

连续工具、技能和思考摘要按原顺序收进默认折叠的过程组。正文和用户交互保持原位置。已关联 `toolCallId` 的技能在对应 `read` 行标注技能名，保留原调用详情；显式加载及旧的无关联事件留在组内原位置，不记为一次调用。工具过程组收起时优先显示等待审批、等待回答或当前执行的动作及目标，例如“搜索代码 · fallback”“执行命令 · git status --short”；并发执行时不抢占仍在运行的代表调用，普通切换按约 250 ms 固定窗口合并，审批、提问、风险提示与任务结束立即更新。Bash 与 PowerShell 命令单行展示并以 CSS 省略，悬停提示浮层展示保留原始换行的完整命令。无活跃步骤后按成功调用简短汇总，例如“编辑文件 ×3，执行命令 ×2”，无成功记录时显示“工具记录”。调用次数按实际展示记录去重，仅在展开后显示；单次调用直接展示工具记录。脚本已有真实子调用时以子调用展示，不重复计入纯包装；父脚本自身有异常时保留对应行及状态，不解析脚本推测操作。调用行展示目标摘要与已记录的执行耗时，参数放在二级展开中；运行期间显示本次页面观察后的近似等待时间，不把缺失耗时补为零。参数生成过程不展示、不统计字符数，不计入调用次数；完整 assistant 响应提交后才展示工具步骤。审批、失败及结果未知保持独立文案，子调用的审批或异常也会提示在折叠入口。展示不触发工具执行或重放。

## 会话模型统计

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/model-statistics` |
| method | `GET` |
| 鉴权 | Bearer Token，沿用对话快照的会话读取规则 |
| 成功 HTTP 状态 | 200 |
| request body/params | path：`sessionId`（必填，URL 编码）；无查询参数或请求体 |
| response body | `{ code: 0, data, msg: "success" }`；响应设置 `Cache-Control: no-store` |

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | `number` | 是 | 成功为 0，失败为[数字业务码](./errors.md) |
| `msg` | `string` | 是 | 成功为 success，失败为可读说明 |
| `data` | [`SessionModelStatisticsResponse`](./schemas.md#sessionmodelstatisticsresponse) | 是 | 会话归属与观测聚合结果 |
| `data.sessionId` | `string` | 是 | 所属会话 ID；Agent 由服务端根据会话判定 |
| `data.contextUsage` | `Omit<ConversationContextUsage, 'contextWindow'>` | 是 | 和对话快照采用同一统计口径，不含配置窗口 |
| `data.performance` | [`SessionPerformance`](./schemas.md#sessionperformance) | 是 | 会话首段耗时与平均速度 |

- 不读取消息、工具或 Run 历史。合并待写与已落盘的已结束模型 Span，不等待导出周期。真实无有效样本返回 `200`，用量与性能保持未知，请求数为已取得的样本数（无样本为 `0`）。会话不存在返回 `404 SESSION_NOT_FOUND`；观测繁忙或不可用分别返回 `503 TELEMETRY_BUSY` 或 `503 TELEMETRY_UNAVAILABLE`。关闭采集不影响读取仍保留的样本。
- Web 首屏先用对话快照的统计。没有有效用量或性能数值时，第一次成功模型请求结束或成功压缩触发一次快读；即使返回空结果也不逐个事件快读。普通模型请求结束（含失败）和成功压缩仅标记统计待更新，运行中常规查询的启动间隔至少 30 秒。没有变化不轮询，模型开始、流式增量与普通工具完成不触发查询。
- Run 终态、手动刷新和重连时校准最新统计，不等满 30 秒。在途只允许一次查询，期间的新结束事件合并补读，重连重放不重复查询。暂态失败保留上次成功值并有限重试；常规重试同样受 30 秒约束。首次快照之后，支持该接口的客户端用 `includeStatistics=false` 跳过快照聚合，模型配置窗口仍从最新快照读取；旧 Gateway 回退到原快照策略。

## 会话诊断导出

Web 会话顶栏右侧的「更多会话操作」提供「导出会话 JSON」。浏览器分页读取当前会话，并按 Run 创建顺序下载 `keiko-session-<sessionId>.json`。文件包含会话消息、已提交的可见推理、工具参数和输出、各工具记录的授权及 Run 状态。工具记录保留 Code Mode 父子关系，以及记录中可用的 MCP Server 或扩展标识。

`GET /v1/sessions/:sessionId/diagnostics` 使用与对话历史相同的认证、`before` 和 `limit` 参数，按页返回统一 JSON 包络，响应设置 `Cache-Control: no-store`。下载文件采用 [SessionDiagnosticExport](../../../packages/protocol/src/gateway/conversation.ts) 的版本化结构，`exportedAt` 与会话设置取自首个导出页。各页独立捕获其已保存记录。会话的 `configuredWorkingDirectory` 表示导出时按当前设置继承的目录，Run 的 `effectiveAccessPolicy` 和工具的 `authorization` 反映该次执行已记录的权限。导出范围限于该会话的诊断字段和文本，可能包含项目路径和用户输入的敏感内容。

## 本轮文件修改展示

Web 在 Run 完成、失败或取消后，在回复末尾展示“本次修改”卡片；显式继续复用原 Run，重新结束后汇总该 Run 保留的全部工具修改；编辑重新生成时只展示新执行的修改。按文件去重，展示新增/修改状态，点击文件条目或右侧箭头，在右侧边栏查看每次操作的历史统一差异；窄屏使用右侧抽屉。同一文件多次操作的增删行数按操作累计，不表示相对 Git 的净变化。侧栏保留每次操作、缺失差异与截断提示，切换文件更新侧栏内容，关闭或切换会话时清理展示。没有文件记录时不显示卡片；编辑删除旧工具记录不撤销已发生的磁盘修改。

原生 `edit` / `write` 在 Pi 文件串行队列内捕获实际写入前后的内容，通过现有 `tools[].result.fileChange` 返回并持久化；包含绝对 `path`、`kind`、可空 `additions` / `deletions`、可空 `patch` 与 `patchTruncated`。`fileChange: null` 表示确认内容未变化；未采集差异的操作不推算行数或补丁。失败操作若已捕获成功写入，也保留该差异；超时、取消、部分写入等未能保存差异的操作不推断其实际文件结果。Code Mode 子调用按真实记录计入；Shell、MCP 和扩展操作不解析源码、不扫描工作区来猜测修改。

仅对前后内容均不超过 1 MiB 的文本生成差异；二进制、过大或旧内容不可读取时保留文件记录，行数和补丁为 null。完整差异统计后将每次补丁限制为 64 KiB，截断时明确提示。查看历史只读取已持久化结果，不重新读取磁盘、不执行工具。新记录无需依赖 Git，也不会混入工作区已有的其他修改。

## 会话任务组只读查询

- `GET /v1/sessions/:sessionId/task-groups`：可选查询参数 `cursor`，按 `updatedAt DESC, groupId DESC` 每页最多返回 20 条 `SessionTaskGroupSummary`（不含 `todos` 正文）与 `nextCursor`；游标绑定的会话或任务状态水位变化时返回 `409 TASK_GROUP_CURSOR_INVALID`，客户端须重新读取第一页。
- `GET /v1/sessions/:sessionId/task-groups/:groupId`：返回 `{ taskGroup: SessionTaskGroup }`（含完整 `todos`）；会话或任务组不存在分别返回 `404 SESSION_NOT_FOUND`、`404 TASK_GROUP_NOT_FOUND`。
- `GET /v1/sessions/:sessionId/conversation` 同步返回同一读事务捕获的 `currentTaskGroup`（优先 `active`，否则最近 `paused`，否则 `null`）。

## 删除 Session

仅 archived 历史会话参与自动清理，expiresAt 由 createdAt + retentionDays（默认 30 天）动态计算，保留期不随业务活动更新。active 当前会话和普通独立本地会话不因创建时间较早而被清理。到期后先持久化全局 `session.delete` Job，再以本地事务写取消意图并关闭队列和投递，Session 保持 archived，禁止创建、认领、恢复、审批和工具分发，随后取消未结束 Run 及待决审批，以 SESSION_EXPIRED 关闭旧队列并放弃未完成投递。创建任务、恢复或审批返回 `409 SESSION_EXPIRED`；实际删除后沿用相应实体的 `404`。关闭自动清理不会撤销已登记的删除任务；延长保留期也不重新启用会话，expiresAt 投影不晚于删除请求时间。任务取消及执行器退出后，以本地事务删除实体及创建键绑定，随后由同一 Job 清理文件并登记消息清理任务。

自动清退在物理执行及发送退出后复用以下删除流程；普通手动删除仍保持占用检查，不会隐式取消任务。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId` |
| method | `DELETE` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `null` | 是 | 无返回数据 |

**完整响应示例**

```json
{
  "code": 0,
  "data": null,
  "msg": "success"
}
```

data / 行为说明：`200 OK`，data 为 null；再次删除返回 `404 SESSION_NOT_FOUND`。

首次成功返回 HTTP `200 OK` 和 `{ "code": 0, "data": null, "msg": "success" }`。通过占用检查后先持久化全局 `session.delete` Job，再在所属 Agent 库事务中关闭队列/投递、清除创建键绑定并级联删除业务记录；本地事务提交即删除生效，响应仍不等待文件清理，不保留永久墓碑。渠道来源及排重记录通过 `channel.messages_cleanup` 按删除时间保留 30 天。历史 JSONL 备份、附件和计划文档所在的完整会话目录由同一 session.delete Job 异步删除；Job 成功前必须确认消息清理任务已持久登记。暂时占用或权限错误按分钟重试，身份冲突为 blocked，其他失败可显式重试；计划接口自逻辑删除后立即返回不存在。再次删除返回 `404 SESSION_NOT_FOUND`。未解决 Job 保护 Session ID 与创建键；消息关联及未解决消息清理 Job 继续保护 Session ID。公开实体 ID 由服务生成。

存在 `pending`、`running`、`waiting_approval`、`waiting_input`、`interrupted` 或 `cancelling` Run、尚未退出的执行器、在途计划文档读写/下载、排队/认领中的渠道消息，或仍待投递的渠道结果时拒绝删除并返回 `409 SESSION_BUSY`。应先等待任务及投递收口，或显式执行相应控制操作。Session 不存在时返回 `404 SESSION_NOT_FOUND`。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50301 | 404 | `AGENT_NOT_FOUND` | Agent 不存在 |
| 50403 | 404 | `PROJECT_NOT_FOUND` | 项目不存在或不适用于当前 Agent |
| 50501 | 404 | `SESSION_NOT_FOUND` | 会话不存在 |
| 50502 | 409 | `SESSION_BUSY` | 会话正在使用，不能删除 |
| 50504 | 409 | `SESSION_EXPIRED` | 会话已过期 |
| 50505 | 409 | `SESSION_ROUTE_CHANGED` | 会话路由已变化 |
| 50507 | 400 | `SESSION_CHANNEL_MISMATCH` | 请求与会话来源不匹配 |
| 50508 | 409 | `SESSION_PROJECT_CONFLICT` | 会话项目归属冲突 |
| 51406 | 409 | `STORAGE_ID_CONFLICT` | 存储实体 ID 冲突 |
