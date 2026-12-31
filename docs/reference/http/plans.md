# 会话计划文档

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

计划由 Keiko 按 Session 保存为 UTF-8 Markdown，与项目、工作目录和工作树无关。Gateway 声明 `session-plans` 能力；列表、读取及下载均使用 Bearer 鉴权，不在链接中传递 Token。普通 JSON 沿用 `code / data / msg` 包络，下载返回原始 Markdown。

## 保存与生命周期

文件位置固定为：

```text
<dataRoot>/agents/<agentId>/sessions/<sessionId>/plans/<主题>-<6位随机字符>.md
```

首次保存才创建 `plans/`。主题来自初始标题，执行 NFKC 规范化、保留 Unicode 字母和数字，其余连续字符替换为 `-`；截取前 32 个 Unicode 码点后移除首尾 `-`，为空使用 `untitled`。6 位随机后缀由宿主从 `a-z0-9` 均匀生成；同一会话按大小写不敏感检查文件名冲突并重新生成。示例：`会话计划管理-k7m2x9.md`。文件名创建后固定，后续更新标题、切换项目执行目录或工作树均不改名。

一会话可有多份计划，同一需求更新同一份文档，新独立需求才创建新文档。退出计划模式保留文件；`/new` 和重置后仍归属原 Session 实体。逻辑删除会话后所有计划接口立即返回 `SESSION_NOT_FOUND`；本地删除事务提交后，现有 SessionCleanupWorker 异步删除包含计划、Pi JSONL 和附件的整个会话目录，失败后台重试。历史到期清退复用同一流程，保留期内文档可以只读访问。

文件使用 JSON 形式 YAML frontmatter 保存 `version: 1`、`id`、`title`、`createdAt`、`updatedAt`、`createdByOperationId` 和 `lastOperationId`，之后是完整 Markdown 正文。宿主操作身份以 Run/工具调用组合的 SHA-256 摘要保存，不由模型提供，HTTP 正文预览不暴露该字段；下载保留原文件元数据。`revision` 是包含 frontmatter 的完整原始文件字节的 SHA-256。正文和元数据不建独立数据库表，工具意图、参数、结果及事件沿用现有执行审计。文件与执行数据库不承诺跨介质事务，提交后结果未知不得自动重放。

## 对象字段

`SessionPlanSummary`：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 宿主生成的 `plan_<UUID>`，更新和读取使用该稳定 ID |
| `title` | string | 完整标题，最多 120 个 Unicode 码点；空白和控制字符合并为空格 |
| `fileName` | string | 固定 Markdown 文件名，不包含宿主绝对路径 |
| `revision` | string | 完整文件的 64 位小写十六进制 SHA-256 |
| `createdAt` | string | 创建时固定的 ISO 8601 UTC 时间 |
| `updatedAt` | string | 最后一次实际内容或标题变更时间；无变化保存不刷新 |
| `href` | string | `/v1/sessions/<sessionId>/plans/<planId>`，相对 Gateway 的只读入口 |

`SessionPlanDocument` 在摘要字段之外包含 `content: string`，仅返回完整 Markdown 正文，不含宿主 frontmatter。文件损坏、符号链接、非 UTF-8、元数据不合法或重复 ID 会明确失败，不把损坏文件当作缺失后覆盖。

## 列出计划

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/plans` |
| method | GET |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| 请求 | path `sessionId: string`，必填，所属会话实体 ID |
| 响应 | `{ code: 0, data: { plans: SessionPlanSummary[] }, msg: "success" }` |

按更新时间倒序、ID 升序排列。没有计划返回空数组，不创建目录；会话不存在或已删除返回 `404 SESSION_NOT_FOUND`。

```json
{
  "code": 0,
  "data": {
    "plans": [{
      "id": "plan_a1b2c3d4-1234-4567-8abc-0123456789ab",
      "title": "会话计划管理",
      "fileName": "会话计划管理-k7m2x9.md",
      "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "createdAt": "2026-10-26T05:40:20.000Z",
      "updatedAt": "2026-10-26T05:40:20.000Z",
      "href": "/v1/sessions/sess_123/plans/plan_a1b2c3d4-1234-4567-8abc-0123456789ab"
    }]
  },
  "msg": "success"
}
```

## 读取计划

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/plans/:planId` |
| method | GET |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| 请求 | path `sessionId: string`、`planId: string`，均必填 |
| 响应 | `{ code: 0, data: { plan: SessionPlanDocument }, msg: "success" }` |

只在指定会话的 `plans/` 内按稳定 ID 解析，模型和客户端都不能提供任意宿主路径。会话存在但文档不存在或 ID 属于其他会话时返回 `404 PLAN_NOT_FOUND`；ID 格式错误返回 `400 INVALID_ARGUMENTS`。响应为当前版本，使用 `Cache-Control: no-store`。

## 下载计划

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/plans/:planId/download` |
| method | GET |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| 请求 | path `sessionId: string`、`planId: string`，均必填 |
| 响应 | `text/markdown; charset=utf-8` 原始文件，含 frontmatter |

`Content-Disposition: attachment` 使用 UTF-8 `filename*` 提供真实固定文件名，ASCII 回退名为 `plan.md`；响应不缓存并设置 `nosniff`。下载与读取使用相同归属和文件完整性校验。失败在传输开始前返回标准 JSON 错误。SDK 用带鉴权请求获取 Blob，Web 通过对象 URL 下载，不把 Token 拼到链接中。

## 模型工具

普通本地和渠道新 Run 默认装配以下工具，版本为 `session-plan-v1`；普通模式也可读取和维护计划，计划模式只允许通过 `plan_write` 进行计划文件写入。独立 `/compact`、旧扩展专属任务和无工具后台 Session 不追加；每次恢复按当前来源与配置重新装配工具及提示词。三个工具默认 allow，显式策略与 Auto/Full 沿用既有规则，写入仍先持久化工具意图。

| 工具 | 参数 | 成功结果 |
| --- | --- | --- |
| `plan_list` | `{}` | 当前会话的 `SessionPlanSummary[]` |
| `plan_get` | `{ planId }` | 完整 `SessionPlanDocument` |
| `plan_write` | `{ planId, title, content, expectedRevision }` | `{ plan: SessionPlanSummary, result: "created" \| "updated" \| "unchanged" }` |

新建时 `planId` 和 `expectedRevision` 均为 null；更新时先完整读取，再提交该 ID 和最新 revision。服务端每会话串行提交，在队列内核对 Run/Agent/Session 绑定、工具快照版本、正式渠道来源、生命周期、取消和单次工具截止时间；不允许模型指定其他会话、路径或文件名。更新 revision 不匹配返回 `PLAN_VERSION_CONFLICT`；同一创建调用用正式 Run/工具调用身份识别已提交文档，不生成第二份文件。单文件原子替换后无法确认持久化时使用既有 `TOOL_OUTCOME_UNKNOWN`，不自动重放。

每会话最多 50 份文档，单份正文最多 64 KiB，标题最多 120 个 Unicode 码点。`plan_get` 和 `plan_list` 超过该 Run 的工具输出上限时返回 `PLAN_OUTPUT_LIMIT`，不返回可能被误用为完整内容的截断版本。模型应控制计划详略；必要时调整既有工具输出上限后新建 Run 重新读取。

所有排队、读取、保存、下载计入会话操作占用；手动删除仍按既有 `SESSION_BUSY` 拒绝，自动清退等待物理执行退出。服务关闭时等待已接收操作收口，再关闭数据库。

## 实施指定修订

| 项目 | 内容 |
| --- | --- |
| 路径 | `POST /v1/sessions/:sessionId/plans/:planId/implement` |
| 权限 | `chat:write`；会话显式设置 `permissionMode: "full"` 时另需 `chat:full_access`，继承智能体 Full 默认值时不需要 |
| 请求头 | Bearer 鉴权、非空 `Idempotency-Key`、`Content-Type: application/json` |
| 请求体 | 仅 `{ "expectedRevision": "<当前文档的 64 位小写十六进制 revision>" }`；不接收聊天正文、附件、命令、引用、来源或路径 |
| 成功 | HTTP 202，标准包络的 `data` 为 `{ run: RunHandle, session: Session }`；受理不代表实施完成 |

仅支持声明 `plan-implementation` 的 Gateway。新请求必须属于当前活动本地会话；宿主读取完整计划并核对修订。会话忙碌或有待发送输入时拒绝，不入队。创建 Run 与必要的 `plan → normal` 切换在同一个数据库事务内完成，切换时递增会话修订；准入失败不改变模式，受理后的执行失败不回滚模式，也不改变工具权限。计划文件不参与数据库事务。执行指令要求先用 `plan_get` 读取完整正文并核对固定修订，不可读、输出超限或不匹配时停止说明；工具读取不会把已变化的目标正文当作受理版本返回。

实施与普通创建共享 [Run 幂等边界](./runs.md#创建-run)。同键同目标（计划 ID、修订）在有效期内返回原 Run 和当前 Session，不重新读取或执行新修订；同键更换修订、方案或改为聊天请求返回 `409 IDEMPOTENCY_CONFLICT`。未知结果先刷新核对，不自动重发；当前页面显式重试沿用原键和修订。Gateway 重启、幂等记录过期或缓存淘汰后不能依赖该键去重。

## Web 计划预览与计划模式

回复末尾的方案卡片和聊天中的 `href` 链接可在既有侧栏打开计划文档，以文档排版预览 Markdown（支持 GitHub 风格告警块、Mermaid 图表与项目文件链接标签）、查看源码并下载；标签页与工具栏展示可读计划标题。切换会话、目标或关闭面板时取消旧请求。文档链接仅能打开当前对话所属会话的计划；在计划预览中点击普通项目文件链接会新开或聚焦独立文件标签并保留计划标签，文件访问仍沿用原授权目录。

在可发送消息的本地会话中，划选「阅读」预览中的文字，可点「引用」加入草稿，或点「批注」将摘录和批注一起加入草稿。使用既有 [ContentReference](./schemas.md#contentreference) 结构，不修改计划原文、修订或下载内容。源码视图不提供此入口。

每轮回复结束后，Web 根据该轮已提交的 `plan_write` 结果展示实际新建或更新的方案卡片；同轮同一方案只显示最后一次变更，跨轮各自保留，读操作、无变化或未确认成功的保存不产生卡片。回复失败或停止不隐藏之前已确认的保存。刷新与加载历史仍使用原轮记录。点击卡片主体复用同一预览标签并重新读取当前版本；卡片本身保留当轮的标题和文件名，不存档旧正文。

在可直接发起任务的空闲本地会话，点击「实施」会读取当前修订并调用[专用实施接口](#实施指定修订)，不二次确认。卡片只显示发起状态；受理后直接展示助手进度、工具调用和回复，不清空输入区草稿，也不生成本地或正式用户气泡。失败就地提示，不向发送队列投递。只读、忙碌、排队及旧 Gateway 仍允许预览，不降级发送聊天文案。

无任务且无附件的 `/plan` 只切换模式，不生成空计划。本地普通及项目会话可直接发送 `/plan` 加[文件、图片或混排附件](./attachments.md#发送编辑与重试)，不需要补正文；由计划模式下的模型判断如何回应或追问，不能用固定切换回执代替。模型先只读核查现状，区分事实和假设；会改变方案的关键决策未定时，优先用当前可用的 [Web 提问工具](./runs.md#web-对话提问) 或在聊天中澄清，不替用户选择，也不安排依赖答案的步骤。局部改动只说明改哪里、为什么和怎么验收；复杂方案说明范围、现状依据和实质取舍，按依赖关系列出步骤、检查方法和预期结果，正文按二级标题与短子条目组织、避免重复一级标题，用告警块前置高风险取舍并优先以相对路径链接引用项目文件。

纯讨论或关键决策未定时不保存文档。形成可实施方案后，模型使用 `plan_write` 保存并在聊天返回摘要和链接；同一需求的方案发生实质变化时更新原文档，不另建。工具不可用或保存失败须明确说明。宿主不从最终回复提取内容自动写文件。保存、预览或单独退出计划模式都不会自动启动实施。

## 错误

| 内部标识 | 数字码 | HTTP | 含义 |
| --- | --- | --- | --- |
| `SESSION_NOT_FOUND` | 50501 | 404 | 会话不存在或已逻辑删除 |
| `WORKSPACE_BUSY` | 50503 | 409 | 当前会话有未结束的任务、待发送输入或仍在退出的执行器，拒绝实施 |
| `PLAN_NOT_FOUND` | 51601 | 404 | 文档缺失或不属于当前会话 |
| `PLAN_VERSION_CONFLICT` | 51602 | 409 | revision 已变化，拒绝保存或实施 |
| `PLAN_INVALID` | 51603 | 400 | 文件、目录或元数据无效 |
| `PLAN_LIMIT_EXCEEDED` | 51604 | 400 | 文档数量或正文大小超过上限 |
| `PLAN_UNAVAILABLE` | 51605 | 503 | 文件存取不可用 |
| `PLAN_OUTPUT_LIMIT` | 51606 | 400 | 工具全文输出超过当前预算 |
| `PLAN_FORBIDDEN` | 51607 | 403 | 工具未装配或受信来源不符 |

工具调用中的失败仍以 `ToolResult.errorCode` 保存领域标识；通用参数、取消、超时、未知副作用使用既有错误，不把领域失败混同为 HTTP 查询失败。命名、生效和配置边界见[配置参考](../../configuration.md#计划模式)。
