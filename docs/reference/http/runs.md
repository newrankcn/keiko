# Run 接口

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

所有接口需要 Bearer Token；JSON 请求使用 `Content-Type: application/json`。`Run`、`RunHandle` 见[公共对象字段](./schemas.md#run)，事件类型与各事件 data 载荷见 [Event 协议](../../../packages/protocol/src/domain/event.ts)。

本地会话空闲且没有待处理输入时，Web 通过以下接口直接创建 Run。模型、目录等准备阶段异常直接返回，客户端提示并保留输入草稿。已有活动 Run、待处理输入或会话来自外部渠道时，Web 使用[会话输入队列 API](./session-inputs.md)持久受理后续消息。本地会话可将待发送项转为当前 Run 的引导。同一次提交的重试固定原接口与幂等键。

普通聊天直发、编辑重发、继续及手动恢复要求 `chat:write`，仅当会话显式设置 `permissionMode: "full"` 时才另需 `chat:full_access`。从智能体默认值继承 Full 不需要该权限。普通聊天请求在最终准入复核显式覆盖；授权拒绝返回 `403 PERMISSION_DENIED`，不创建、重开或终结该 Run。自动化执行及独立输出续聊沿用各自的授权规则。

## 创建 Run

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/runs` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 202 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| header | `Content-Type` | `string` | 是 | application/json |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| header | `Idempotency-Key` | `string` | 是 | 同一提交重试沿用原键；本地直发在所属会话持久化受理摘要 |
| body | `input` | `string` | 是 | 用户原始文字；正文、附件、引用至少一项非空 |
| body | `attachmentIds` | `string[]` | 否 | 同会话有序附件 ID，最多 8 件，其中图片最多 4 张，不重复 |
| body | `references` | `ContentReference[]` | 否 | 有序纯文本引用快照，最多 10 段；缺省为空 |

完整请求结构：[StartRunRequest](./schemas.md#startrunrequest)。

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.run` | `RunHandle` | 是 | 受理时的任务句柄，不等待执行结束 [RunHandle](./schemas.md#runhandle) |

**完整响应示例**

```json
{
  "code": 0,
  "data": {
    "run": {
      "runId": "run_123",
      "sessionId": "sess_123",
      "status": "pending"
    }
  },
  "msg": "success"
}
```

data / 行为说明：`202 Accepted`，返回 `{ run: { runId, sessionId, status } }`；当前进程缓存命中的同一幂等提交返回原 Run 的句柄。

| body 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `input` | string | 是 | 正文、附件、引用至少一项非空 |
| `attachmentIds` | string[] | 否 | 同会话有序附件 ID，最多 8 件、4 张图片，不重复 |
| `references` | ContentReference[] | 否 | 按数组顺序发送完整引用，独立于正文 |
| `commandSpans` | [CommandSpan](./schemas.md#commandspan)[] | 否 | 原文中用户确认的行内命令位置，最多 128 枚 |

请求示例：

```json
{
  "input": "检查这个项目"
}
```

`attachmentIds` 是唯一有序清单，`input` 在只有附件或引用时传空字符串。Run 和初始用户 Message 投影同序 `attachments`，引导使用各自消息清单。上传、纯文件及混排示例、按需读取和回收见[对话附件 API](./attachments.md)。

`references` 为有序 [ContentReference](./schemas.md#contentreference) 列表，每段包含 `id`、`content`，可选非空白 `comment`。Gateway 声明 `inline-references` 时，可为每段提供 `offset`，相对于未经裁剪的 `input` 按 UTF-16 计数。位置与正文一起回显，不送入模型。每条消息最多 10 段，原文和批注共用单段 32 KiB、合计 64 KiB 的 UTF-8 字节限额。原始 `input` 与引用分开保存；模型在指令与技能展开后收到引用资料和用户批注，不扩大操作授权。独立 `/new`、`/compact` 以及无任务且无附件的 `/plan` 不能附引用；本地 `/plan` 携带任务或附件、显式技能任务都可以附引用；引用和批注内部的命令文字不触发控制行为。

```json
{
  "input": "改成每天一次。再补一句。",
  "references": [
    { "id": "ref_1", "content": "执行频率", "offset": 0 },
    { "id": "ref_2", "content": "失败重试", "comment": "最多三次。", "offset": 7 }
  ]
}
```

Run 查询返回 `run.references`，消息和 `/conversation` 返回 `Message.references`；缺失字段按空列表处理。引用快照与原始正文存入同一 `keiko.host-message` JSON，沿原 `inputSourceRef` 投影，继续原 Run 不重复附加引用。

`commandSpans` 仅标注 `input` 中已有的命令文字。例如 `{"input":"排查 /plan登录","commandSpans":[{"start":3,"end":8}]}`。Gateway 校验顺序、范围和词元；不扩大区间、不自动扫描普通正文。Run、正式用户消息和 SSE 回显同一原文与位置。带标签请求需要 Gateway 的 `inline-commands` 能力；没有标签仍支持既有首部语法。

模型、思考等级和目录路径由当前 Session 提供，通过[Session 创建和更新接口](./sessions.md)设置。每次新建或恢复执行重新解析会话偏好：模型未指定时继承当前 Agent，等级未指定时继承当前模型默认值，本地目录未指定时跟随项目或 Agent 默认目录；渠道固定使用 Agent 目录。实际目录必须存在且通过资源校验，否则失败，不静默回退。

Agent 配置的 `workspace` 支持 `~/...` 并由 Gateway 展开；显式目录不代为创建，运行期间删除的自动目录也不在请求处理中重建。项目、文件夹和默认目录可位于任意磁盘，不设置宿主目录白名单。Auto access 选择当前 `<dataRoot>/workspace` 真实子树内的目录时，只有所选目录获得宿主数据排除例外，其他宿主数据仍不可访问。`folder.path` 仍须传入绝对路径，Full access 保持原有权限语义。

Run 创建按 `(sessionId, Idempotency-Key)` 在当前 Gateway Runtime 内存中合并请求：原文、命令位置、附件顺序、引用 ID/原文/批注/位置/顺序和来源相同则返回原 Run 的当前句柄，不重新执行；同键不同载荷返回 `409 IDEMPOTENCY_CONFLICT`。并发相同提交共享创建结果，失败的创建不保留缓存；成功提交从受理成功起保留 1 小时，全 Runtime 最多保留 1000 条，超过容量按成功受理顺序淘汰，在途请求不淘汰。会话偏好变化不改变已有幂等提交；恢复则读取当前 Session 偏好和依赖配置。

本地直发在创建事务内写入内部 `session.run_submission`，只保存键与首次请求的摘要。重启或缓存淘汰后，先按原键和原清单核实受理结果，再决定是否准备新任务；原消息被编辑或附件被移除不改变首次摘要。此回执不追溯升级前的提交，也不适用于方案实施。同 Session 单活跃约束继续由数据库保证。渠道消息另以持久入站身份排重，Run 与入站绑定同事务提交，重启后通过入站记录的 `run_id` 恢复，不依赖创建请求缓存。编辑和继续的操作键仍保存在 `run.reopened` 事件中。

编辑和继续直接复用原 Run，不保存跨 Run 关联。普通聊天的原始提交保存在所属 Agent SQLite 的 Pi Entry，由 `run.created.data.inputSourceRef` 引用，API 的 `Run.input` 从原文投影，不对应 runs 表字段；普通用户消息复用该引用，继续不创建新的用户输入。必返 `execution` 是只读来源投影，包含 `baseSessionKey` 和 `runtimeKey`。`local` 从 Session 派生，`channel` 沿 `run.created.data.inputRef` 关联原收件，`web` 从该引用的已送达输入读取操作者及可选同步目标。HTTP 请求体不得指定来源或身份。模型、提示词、资源授权、工具版本、MCP、Skill 和扩展依赖只在新建或恢复执行时从当前配置装配到内存；执行期间不热替换。准备至准入期间 MCP 配置变化仍返回 `409 MCP_VERSION_CONFLICT`；恢复不再与旧配置指纹比较，来源不一致仍以 `RUN_DEPENDENCY_CHANGED` 收口。 [方案实施](./plans.md#实施指定修订)例外：`run.created.data.planImplementation` 记录 `{ planId, revision }`，`Run.input` 为空串且无原始用户消息引用；拒绝整轮编辑，最后一轮失败或取消后可在普通模式继续。引导消息按实际提交位置显示，包括第一条引导。

普通本地执行（手动 `/compact` 除外）将当前所属项目 ID/名称和实际目录作为数据写入本次内存 systemPrompt；未归组或无目录明确为 null。恢复重新读取项目。实际选中目录在准备至最终准入间变化时返回 `409 WORKING_DIRECTORY_CHANGED`；新建时不写入 Run、消息或事件，项目名称或简介变化不触发该错误。

错误包括 `400 TOOL_NAME_INVALID`、`400 TOOL_NAME_COLLISION`、`404 SESSION_NOT_FOUND`、`404 AGENT_NOT_FOUND`、`404 PROJECT_NOT_FOUND`、`409 WORKING_DIRECTORY_CHANGED`、`409 MCP_VERSION_CONFLICT`、`409 IDEMPOTENCY_CONFLICT`、`409 WORKSPACE_BUSY` 和恢复时的 `RUN_DEPENDENCY_CHANGED`。

### 独立自动化输出续聊

同一 `POST /v1/sessions/:sessionId/runs` 仅对已安全收口的独立输出接受 `{ "input": "请解释本轮结果" }`。须真实登录，为规则创建者或管理员并有 `chat:write`，有效权限为 Full 时另需 `chat:full_access`。不能指定附件、引用、命令标签、斜杠控制指令或渠道同步。合并输出、未绑定会话不开放；原执行仍在运行或退出中、已有活跃或准备中的追问时返回 `409 WORKSPACE_BUSY`，未安全收口或需核对时返回 `409 AUTOMATION_SESSION_UNAVAILABLE`。不会排队或抢占。已获授权的同键重试可在忙碌时返回原回执；键按会话、操作者和此入口隔离，重启后仍去重。

追问使用原 Session 和 SessionKey 的上下文，创建新 `runId`，来源为 `local`；原轮仍为 `automation`。同一事务写入 Run、`run.created`、正式文字与 `session.run_submission`。只有证据一致才将自动化会话中的新直发投影为 `local`；缺失或冲突为 `STORAGE_CONSISTENCY_ERROR`。追问可正常审批、提问、停止或恢复，不支持编辑、继续或实施；不继承原自动化的 30 分钟时限，也不改规则日志或排期。

### 编辑最后一条用户消息并重新生成

| 项目 | 内容 |
| --- | --- |
| path | `/v1/runs/:runId/input` |
| method | `POST` |
| header | `Idempotency-Key` 必填；一次编辑的不确定重试复用原值 |
| request body | `{ input: string, attachmentIds?: string[], references?: ContentReference[], commandSpans?: CommandSpan[] }` |
| response | `202`，`{ code: 0, data: { run: RunHandle }, msg: "success" }` |

Extension 编辑与继续分别调用 `keiko.runs.edit`、`keiko.runs.continue`，通过 IdempotentOptions 传入稳定键并复用本页生命周期；见 [会话 API](../../extensions/api/conversations.md)。

只允许编辑本 Session 最新创建且已结束、没有已送达引导的 local Run；复用原 `runId` 和用户消息 ID，在同一事务覆盖 SQLite 中的原始正文、清除旧业务引用并逆序修剪该轮 Entry；保留此前祖先及其他 Run 的宿主记录。旧回答、工具调用、审批、问题和旧执行事件删除，不保留编辑版本；`run.created` 及其正文引用保留，`modelTurns` 重置为 0，状态重新进入 `pending`。已发生的文件修改和外部操作不会回滚。

目标不是最后一轮、未结束或来源不符时返回 `409 MESSAGE_EDIT_CONFLICT`；旧执行器尚未退出、已有活动任务或待处理渠道输入时返回 `409 WORKSPACE_BUSY`，主会话路由已切换时返回 `409 SESSION_ROUTE_CHANGED`。参数错误返回 `400 INVALID_ARGUMENTS`，最近一次同操作键对应不同正文、命令位置、附件或引用时返回 `409 IDEMPOTENCY_CONFLICT`。本次重新生成读取当前 Session 的模型、思考等级、目录、权限和模式，以及当前 Agent 配置。原文引用或文件不可用时拒绝编辑，不猜测上下文。

Web 在可发送本地会话的最后一轮结束后提供“编辑消息”，支持取消、保存并重新发送、Escape 取消及 Ctrl/Cmd+Enter 提交；请求失败保留草稿，提交期间阻止重复操作。省略 `attachmentIds` 保留原清单，显式数组按新顺序替换，`[]` 清空。只有编辑成功才回收无其他依赖的聊天副本；队列编辑省略清单则清空。正文、附件、引用至少一项非空。`references` 显式数组替换，空数组清除；省略时只可沿用无位置的旧引用，或在正文不变时沿用已有位置。改写带行内引用的正文必须同时提交更新后的完整位置或 `[]`，不能降级为无位置的非空列表。即使正文不变也要与新的命令范围一起校验。Web 编辑区可查看原文、修改批注和移除引用，取消编辑不修改正式消息。引用、正文和标签位置在同一编辑事务中更新；`commandSpans` 显式数组替换，空数组清除。省略时仅在正文未改变的情况下保留原位置；旧客户端改写带标签的正文而不提交位置时返回 `400 INVALID_ARGUMENTS`。对话与历史接口只返回修改后的内容，不提供旧版本或已替换 Run 列表。

### 异常重试与继续对话

| 项目 | 内容 |
| --- | --- |
| path | `/v1/runs/:runId/continue` |
| method | `POST` |
| header | `Idempotency-Key` 必填；每次主动继续使用新值，不确定重试复用原值 |
| request body | 无；也允许空对象 `{}` |
| response | `202`，`{ code: 0, data: { run: RunHandle }, msg: "success" }` |

Extension 编辑与继续分别调用 `keiko.runs.edit`、`keiko.runs.continue`，通过 IdempotentOptions 传入稳定键并复用本页生命周期；见 [会话 API](../../extensions/api/conversations.md)。

只允许继续本 Session 最新创建、状态为 `failed/cancelled` 的普通 local Run；`completed`、独立 `/compact` 和独立 `/plan` 拒绝继续，返回 `409 RUN_CONTINUATION_CONFLICT`。旧执行器、活动任务和排队渠道输入仍占用 Session，返回 `409 WORKSPACE_BUSY`；主会话路由已切换返回 `409 SESSION_ROUTE_CHANGED`。本接口不接收正文、附件或引用，不创建新 Run 或正式用户消息，也不更新会话标题。

继续将同一 Run 重开为 `pending`，清除当前取消和失败状态，保留原始输入、已提交正文、部分回复、工具结果、审批、问题和模型请求登记事件。Pi 建立本次执行段标记，以隐藏的 custom message 继续原上下文。配置从当前 Session、Agent 及依赖重新装配；`modelTurns` 累计，不因继续清零，达到当前轮数上限仍受限，可调整限额或发新消息。模型、工具和审批各自计时，不设置 Run 总超时。

宿主不重放已结束执行段的工具调用；未确认副作用与失败部分正文只作为历史数据交给模型核对，不恢复旧思考或执行残缺参数。原任务在 Pi 输入写入前失败时补齐原文字、有序附件和引用；已有执行但原上下文缺失时以 `RUN_DEPENDENCY_CHANGED` 失败。重启恢复只处理最新重开边界之后的工具与审批，不把旧记录当成本次待执行调用。

Web 对最后一轮失败或停止任务提供“重试”或“继续对话”，新正文和工具过程追加到原助手回复，状态、复制与文件修改汇总均取同一 Run 的当前内容；不新增“继续”用户气泡。再次中断后仍可继续同一 Run。Pi 自动重试仍由 SDK 管理，通过 `model.retry` 展示次数与等待时间；`model.output_discarded.partialText` 只保存可见正文，失败或取消后可展示与复制，显式继续时保留为历史正文。思考和未完成工具参数不作为部分回复展示。

### 手动压缩指令

输入精确、独立的 `/compact`（允许首尾空白）时，TaskRuntime 创建正常 Run，但不把指令交给模型生成回答，而是调用 Pi `AgentSession.compact()` 压缩当前 Session 上下文。原用户指令沿用 Run 输入，固定确认以非模型 custom Entry 保存于同库 Pi Entry，提交身份保存在事件；Pi 的有效模型上下文不注入 `/compact` 对话消息。

- 压缩成功：Run 以“上下文压缩完成。”完成。
- 当前历史过短或刚完成过压缩：不请求模型，Run 以“当前上下文无需压缩。”完成。
- 压缩异常：Run 以 `CONTEXT_COMPACTION_FAILED` 失败；超时和取消仍沿用对应稳定错误码。
- `/compact now`、引用消息中出现 `/compact` 等非独立形式仍作为普通模型输入。

该入口适用于 Desktop/HTTP 和所有外部渠道会话（包括 `main` 共享私聊会话）。渠道用户须通过现有访问策略授权，`/compact` 在所有私聊归并模式下均复用普通输入的队列容量控制，并继续遵守同一 Session 最多一个未结束 Run 的约束。

### 计划指令

本地和渠道输入以完整 `/plan` 词元开头时进入计划模式；用户也可通过 `commandSpans` 标注正文任意位置的 `/plan`。无任务且无附件的独立 `/plan` 创建正常幂等 Run，将模式与 Run、用户消息及事件原子保存，以“已进入计划模式。请描述需求；需要实施时，请先在输入区退出计划模式。”固定确认完成，不启动 Pi AgentSession、不请求模型或自动生成标题。控制任务由原始输入和 local/channel/web 来源推导，不保存独立标记，也不提供失败后的接续入口。Web 输入区空闲时独立指令直接切换会话或草稿模式。

本地 `/plan` 带文件、图片或混排附件时即为模型任务，无需补正文，手写与标签形式一致，由模型判断如何回应或追问。与 `/plan <需求>` 一样，在同一事务内切换模式并创建模型 Run。后端仅在执行副本中提取计划和技能命令，按原文顺序加载不同技能，各加载一次；任一技能缺失、无效或显式入口正文合计超出 64 KiB 时整体失败。模型收到任务、引用及对应的附件清单和原生图片各一次，历史仍保留完整原文和标签。未标注的正文 `/plan`、`/skill:名称` 仍是普通文字，旧的单技能前缀保持兼容。扩展的本地会话输入沿用同一命令范围校验。

每次新建或恢复普通 Run 都读取当前 Session 模式并装配对应提示词，同一次执行的内部轮次保持一致。后续消息继承模式，`/compact` 不改变模式；退出通过 Session POST，仅空闲且无待处理渠道输入时允许；单独切换模式不触发实施。Web 方案卡片的“实施”由用户主动点击，必要时先调用 Session POST 退出计划模式，再提交新 Run。模式不改变工具集合、审批和 Auto/Full。计划模式先核查、澄清，仅在形成可实施方案后通过 `plan_write` 保存，后续方案变化时更新原文档；独立 `/plan` 不创建空文档。见[计划模式成稿规则](./plans.md#web-入口与计划模式)。

### Web 对话提问

本地普通新 Run 可调用 `question` 在 Web 底部输入区提问，单选、多选和纯文本均支持自填或补充，提交后继续原 Run。等待状态为 `waiting_input`，不消耗普通工具超时，不设置人工答复期限；跳过返回明确 skipped 结果，取消、终态和会话清退会结束等待。企微等 channel 来源不装配该工具，保持文字追问流程；共享 Session 中的新渠道消息仍按活动 Run 排队。

| 项目 | 内容 |
| --- | --- |
| path | `/v1/runs/:runId/questions/:questionId/answer` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body | `ResolveQuestionInput`，见下表 |
| response body | `{ code: 0, data: { question: RunQuestion }, msg: "success" }` |

| 位置 | 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- | --- |
| path | `runId` / `questionId` | string | 是 | 原任务及问题组 ID，须 URL 编码 |
| body | `action` | `"answer" \| "skip"` | 是 | skip 不能携带 answers |
| body | `answers` | `QuestionAnswer[]` | answer 必填 | 整组按题提交，含 questionId、selectedOptionIds、text |

| 响应字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功为 0，失败见数字错误表 |
| `msg` | string | 是 | 成功为 success，失败为可读说明 |
| `data.question` | [RunQuestion](./schemas.md#runquestion) | 是 | 已持久化的最终问题状态及答案 |

```json
{
  "action": "answer",
  "answers": [{ "questionId": "scope", "selectedOptionIds": ["web"], "text": "先完成基础版" }]
}
```

跳过传 `{ "action": "skip" }`。每题至少一个有效选择或非空文字，不能重复题目/选项、未知选项或多选单选题；文字每题最多 4000 个 UTF-16 代码单元，整组 JSON 最多 24 KiB，工具结果超出原 maxToolOutputBytes 也拒绝。同答案/同跳过重试幂等，不同答案、取消或过期冲突；错误为 `INVALID_ARGUMENTS`、`QUESTION_NOT_FOUND`、`QUESTION_CONFLICT`、`QUESTION_FORBIDDEN`，数字码见[错误表](./errors.md#50600)。

`question.requested` / `question.resolved` 均携带 `{ question: RunQuestion }`，resolved 区分 answered/skipped/cancelled/expired。`run.status_changed` 可附 questionId。对话视图增加 `questions` 和 `pendingQuestion`；刷新从已持久事件恢复，SSE 使用相同投影。重启复用原问题及答案，已完成工具结果只补齐 Pi 缺失上下文；终态不会被迟到回答推进。首版只允许顶层直接调用，Code Mode 内返回 QUESTION_FORBIDDEN。

### 任务 Todo 规划（会话任务组）

普通新 Run 通过内置 `todowrite` / `todoread`（契约版本 `task-group-v1`）管理会话级持久化任务组。新建传 `{ groupId: null, title, status, todos }`（`title` 创建后固定），更新传 `{ groupId, title: null, status, todos }`；`todos` 至少一条，按实施流程排列，状态为 `pending/in_progress/completed/cancelled`，描述按 150 个 Unicode 码点规范化且去重，至多一条 `in_progress`。`todowrite` 写入与工具结果在 `saveToolResultAtomic` 同事务落库到 `session_task_groups`，并同步发出公开 SSE 事件 `task_group.updated`（携带 `{ reason, group, currentTaskGroup }`）。

`GET /v1/sessions/:sessionId/conversation` 返回 `currentTaskGroup`（优先 `active`，否则最近 `paused`，否则 `null`）。只读查询端点 `GET /v1/sessions/:sessionId/task-groups?cursor=...`（每页最多 20 条摘要，游标水位失效返回 `409 TASK_GROUP_CURSOR_INVALID`）与 `GET /v1/sessions/:sessionId/task-groups/:groupId` 供客户端按需浏览历史与暂停任务组。Run 结束、停止、失败或启动恢复时同事务将所接管的未完成 `active` 组收敛为 `paused`；`edit` 重开精准回滚本轮变更，`continue` 保留暂停现场。错误码 `52201–52203` 见[错误表](./errors.md#52200)，默认策略与上下文尾注见[配置参考](../../configuration.md#任务-todo-规划)。

### Code Mode

每次新建或恢复普通执行默认装配当前 Code Mode 实现，客户端不能通过请求体指定启用或扩权。模型可用原生 `codemode` 编排工具，普通工具仍可直接调用；重启中断的未完成脚本不重放。

`tool.started`、`tool.authorization`、`tool.finished` 增加可选 `parentToolCallId`，表示同 Run 的父脚本；顶层调用省略。子调用保留完整调用审计，只向主对话提交父脚本输出，SSE 仍沿用原序号和断线续读机制。参数、完整结果及文件差异保存于同库 `run_events` 的 Pi Entry，工具表只保存通用调用身份、原始声明事件、父内部身份、状态及时间；实际输入和结果由调用关联事件定位，执行安全上下文保存在不公开的内部记录。`parentToolCallId` 仍由父关系投影，`tool.started` 对外仍携带参数，但 SQLite 事件只存引用。根调用的 `finished_at` 表示自身结果与全部直接子调用都已提交，子调用的完成时间保持各自执行结果的提交边界。

Gateway 重启不自动接续未完成脚本，Run 以 `CODEMODE_INTERRUPTED` 失败并取消待决审批；已完成操作不回滚。已分发副作用结果未知时优先使用 `TOOL_OUTCOME_UNKNOWN`。普通工具恢复沿用原规则。原生结果明确报告单帧 `SyntaxError`、调用列表为空且宿主持久化记录无子调用时，返回 `CODEMODE_SYNTAX_ERROR`。工具输出在原始日志前列出沙箱位置与错误信息，提示优先直接调用所需工具，只补做失败的步骤；确需编排或工具仅支持 Code Mode 时才修正脚本后重新调用。Web 在输出前明确展示本次未调用子工具。其余脚本错误为 `CODEMODE_EXECUTION_FAILED`，沙箱资源加载失败为 `CODEMODE_UNAVAILABLE`，其余超时、参数及取消沿用现有错误码；宿主不自动改写或重试脚本。预算与生效边界见[配置参考](../../configuration.md#code-mode)。

## 对话展示与续读水位

Desktop 的实时与历史对话统一通过 [Session 对话快照](./sessions.md#对话快照与历史分页) 读取正式内容与工具结果，并从对应 Run 的 `lastEventSeq` 之后续读本页 SSE。正文与可见推理增量按动画帧批处理，工具执行、审批、提交和终态事件立即按序处理；终态后服务端排空已持久化事件再关闭流。`message.committed.data.message` 提供已提交助手 Message，`tool.finished.data.result` 提供白名单 ToolResult（输出、状态、耗时与可选文件差异），客户端直接应用，避免每次工具完成重新加载快照；公开投影不包含完整 Pi 载荷或幂等 hash。

工具参数生成过程不展示、不累计字符数，也不持久化或推送进度事件；参数增量仅刷新模型空闲预算，不进入事件投影队列。工具步骤在完整 assistant 响应提交后出现，执行仍遵循现有审批和分发边界。

`model.request_finished` 携带 `{ modelAttemptId, turn, requestDurationMs, firstTokenMs, generationDurationMs, finishReason, errorCode, outputTokens }`，记录普通模型流实际调用到结束的单调时钟耗时。首段输出包括正文、可见推理和工具参数；没有有效增量时 `firstTokenMs`、`generationDurationMs` 为 `null`，未知用量为 `null`。这是请求观察事件，不表示 Run 已结束，不改变模型提交和工具分发边界；同样写入 `INFO` 诊断日志。取消终态先于请求结束时，后续统计只记日志，不追加终态之后的事件。

普通模型请求同时受整轮上限 `modelTimeoutMs`（默认 15 分钟）和连续无有效输出上限 `modelIdleTimeoutMs`（默认 5 分钟）约束，分别以 `MODEL_TIMEOUT`、`MODEL_IDLE_TIMEOUT` 失败。输出增量只刷新空闲预算；每次接管按当前限额装配计时。配置和压缩边界见[运行限额](../../configuration.md#运行限额)。

## 查询与控制

### 查询 Run

| 项目 | 内容 |
| --- | --- |
| path | `/v1/runs/:runId` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `runId` | `string` | 是 | 关联 Run ID |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.run` | `Run` | 是 | 任务完整状态 [Run](./schemas.md#run) |
| `data.pendingApproval` | `Approval \| null` | 是 | 待决审批，仅waiting_approval可能有值 [Approval](./schemas.md#approval) |
| `data.pendingQuestion` | `RunQuestion \| null` | 是 | 待回答问题，仅 waiting_input 可能有值 |

data / 行为说明：`200 OK`，返回 `{ run, pendingApproval, pendingQuestion }`；两种等待事实分别按状态投影，不存在返回 `404 RUN_NOT_FOUND`。

### 取消 Run

| 项目 | 内容 |
| --- | --- |
| path | `/v1/runs/:runId/cancel` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `runId` | `string` | 是 | 关联 Run ID |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.run` | `RunHandle` | 是 | 操作受理时的状态 [RunHandle](./schemas.md#runhandle) |

data / 行为说明：`200 OK`，返回 `{ run: { runId, sessionId, status } }`，实际状态后续通过查询或 SSE 获取。

取消分两步：先登记意图，把 Run 置为 `cancelling` 并追加 `run.cancel_requested`（`{ reason: "USER_CANCELLED" | "SESSION_EXPIRED" }`），此时拒绝新的消息提交、工具意图、审批决定和回答，且该 Run 继续占用会话活跃位；随后中断执行、收口悬空工具结果并作废待决审批，最后提交 `run.cancelled` 终态。`run.cancelled` 的时间戳取首次 `run.cancel_requested` 的时间，重复取消不刷新。终态前进程退出时，重启恢复看到 `cancelling` 只完成收口，不重新驱动执行。

### 恢复 Run

| 项目 | 内容 |
| --- | --- |
| path | `/v1/runs/:runId/resume` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `runId` | `string` | 是 | 关联 Run ID |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.run` | `RunHandle` | 是 | 操作受理时的状态 [RunHandle](./schemas.md#runhandle) |

data / 行为说明：`200 OK`，返回 `{ run: { runId, sessionId, status } }`；恢复重新装配当前配置并保留原输入、来源关联、已用轮数、检查点和审批有效期；`resume` 仅处理未结束任务，终态返回 `RUN_TERMINAL`，用户主动继续须使用上述 `continue` 接口。

### 订阅 Run 事件

| 项目 | 内容 |
| --- | --- |
| path | `/v1/runs/:runId/events` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | SSE text/event-stream，id=seq、event=type、data=RunEvent；传输开始前的错误使用统一JSON包络。 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `runId` | `string` | 是 | 关联 Run ID |
| query | `after` | `integer` | 否 | 默认0，非负安全整数 |
| header | `Last-Event-ID` | `integer` | 否 | 非空时优先于after |
| body | `—` | `—` | 否 | 无请求体 |

传输说明：默认 `200 OK`，`Content-Type: text/event-stream`；每条 SSE 的 `id` 为 `seq`，`event` 为事件类型，`data` 为完整 JSON 事件包络。非法游标或超过最新水位返回 `400 INVALID_ARGUMENTS`。

仅返回公开 RunEvent，查询按公开类型白名单及非空 seq 过滤；内部 Pi Entry、`session.idempotency` 和 `session.run_submission` 不占序号。文本与思考按模型调用/内容块/类型合并，50 ms 或 32 KiB 触发提交；边界等待末段提交，不保证模型 chunk 与事件一一对应。只有已提交事件可以发送。提交后唤醒并按游标补读，2 秒低频兜底；满页立即补读，慢连接等待发送缓冲可写，断开即释放订阅。

请求头为 `Accept: application/json` 时，同一端点返回短请求分页的普通成功包络，data 为 `{ events, tools, nextCursor, done }`。events 与 SSE 使用同一份 RunEvent，tools 补充持久工具结果；nextCursor 是最后返回的原始事件序号，无事件时沿用 after。额外 query 参数 limit 缺省 50、范围 1–100，done 仅在终态并排空事件后为 true。JSON 响应使用 Cache-Control: no-store；未显式请求 JSON 时原 SSE 行为不变。

```text
id: 1
event: run.created
data: {"runId":"run_123","seq":1,"type":"run.created","timestamp":"2026-10-21T02:00:00.000Z","data":{"runId":"run_123","sessionId":"sess_123"}}

```

`data` 内层载荷随事件类型变化，以协议中的事件定义为准。终态事件为 `run.completed`、`run.failed`、`run.cancelled`；`run.cancel_requested` 不是终态，表示取消意图已登记，收口结果仍由 `run.cancelled` 表达。`run.reopened` 携带 `{ kind: "edit" | "continue", idempotencyKey: string }`，标记用户显式重开；编辑删除旧事件后序号仍从原最大值递增，水位不回退。继续保留的历史终态事件不代表当前状态；服务端按当前 Run 终态且已排空最新事件关闭流。浏览器应使用可附带 Bearer 请求头的 fetch/SSE 客户端连接。

同一 Session 最多一个未结束 Run；不同 Session 可选择同一目录并行运行。

Run 失败时，`errorReason` 保留稳定错误码；取得模型或运行时的错误详情时，`run.failed` 事件额外携带可选 `errorDetails`，查询 Run 时也返回 `run.errorDetails`。新错误详情在持久化及 SSE 投递前脱敏，保留换行和可取得的异常原因链。Desktop 在错误码下方展示任务 ID 和可复制详情，活跃 Run 刷新为空时仍保留错误关联的任务 ID。详情不可取得时省略。

Gateway 更新或重启后，普通未结束 Run 在会话生命周期、来源、依赖和副作用检查通过时自动恢复，不要求调用 `/resume`。恢复沿用原 Run，按当前 Session 偏好与依赖配置重新装配，不重复提交用户输入；尚未执行的操作按当前会话 permissionMode 优先、Agent accessMode 兜底判断。Auto 下的待决审批继续等待；切换到 Full 后，原未决 Auto 审批变为 `superseded` 并自动接续。处于 `cancelling` 的 Run 只完成取消收口（作废待决审批与问题、补齐悬空工具结果）并进入 `cancelled`，不重新驱动执行；副作用结果未知或依赖失效的任务分别以 `TOOL_OUTCOME_UNKNOWN` 或 `RUN_DEPENDENCY_CHANGED` 失败，过期审批沿用 `APPROVAL_TIMEOUT`。渠道队列在旧 Run 进入终态后继续调度。

每次接管按当前 Session.permissionMode 优先、Agent.accessMode 兜底计算访问模式；执行期间支持通过 Session.permissionMode 显式切换，尚未准入工具立即按新策略处理；已进入 running 执行边界的调用保留原快照。首次执行和后续变化通过 `run.access_policy_changed` 记录，首次 `from` 为 null，查询将最近策略投影为 `effectiveAccessPolicy`。尚未接管时该字段可缺失，不从历史配置补造授权。审批决定、工具参数和未知副作用事实继续保留。 当前工具版本、副作用范围或目标与原审批不一致时，该调用返回 `APPROVAL_CONTEXT_CHANGED`，由模型按当前配置发起新调用；不因此拒绝恢复整个 Run。

`limits.maxModelTurns` 默认 `0`，表示不限轮数，正整数表示上限；`modelTurns` 在执行、恢复和继续时累计，编辑重新生成时归零。普通 Run（含独立输出的人工追问）不设置总时限，只保留模型、工具及审批的独立超时。恢复读取当前限额，不清零已用轮数，已有审批不重置有效期。达到当前上限以 `MAX_TURNS_EXCEEDED` 失败；终态不可 `/resume`；显式继续使用 `/continue` 并保留原 Run 和已用轮数，若仍达上限须调整限额或发送新消息。

自动化从首次实际进入 `running` 起最多工作 30 分钟；首次 `run.status_changed` 的 `data.automationDeadlineAt` 保存绝对截止时间，恢复仍沿用。到期停发请求、处理在途调用，超时或受阻的 `run.failed.errorReason` 分别为 `AUTOMATION_RUN_TIMEOUT` 或 `AUTOMATION_RUN_BLOCKED`；未知副作用优先按 `TOOL_OUTCOME_UNKNOWN` 处理。升级时原 `waiting_approval`、`waiting_input` 自动化撤销未决项并收口，不复用普通会话的等待逻辑，详见[自动化接口](./automations.md#无人值守执行)。

SSE `run.access_policy_changed` 携带 `{ from, to }` 两份策略，记录接管及运行期的权限切换；`approval.superseded` 携带 `{ approvalId, reason: "access_mode_full" }`，清除旧待审批提示，不表示用户批准。Full → Auto 时未执行操作重新按 allow / ask / deny 处理；显式拒绝、取消、过期和副作用结果未知均不能通过权限切换绕过。

工具授权判定会投影为 `tool.authorization` SSE 事件，载荷包含 `mode`、`action`、`source`、`reasons` 和可选 `approvalId`；事件只描述授权事实，不代表工具副作用已经完成。

Host 模型工具沿用同一 Run SSE 事件与续读协议。工具调用以稳定内部名 `ext/<编码包名>/<工具 ID>` 标识，审批与执行事件可按调用 ID 关联。激活代际和分发归属由宿主内部快照及审计记录管理。运行中的工具引用保留到执行器退出，失去已分发写入的结果时投影 `TOOL_OUTCOME_UNKNOWN`。Client 目录和插槽更新使用独立的 [扩展管理接口](./extensions.md#client-目录与资源)。

## 上下文压缩事件

Pi 在模型输入接近窗口时自动压缩 Pi 上下文。SSE 增加以下观察事件，仍使用 Run 内递增序号进行续读：

- `context.compacting`：`{ modelAttemptId }`，表示 Pi 开始压缩。
- `context.compacted`：`{ throughRecordId, summary, modelAttemptId, estimatedTokensBefore, estimatedTokensAfter }`，表示 Pi 压缩完成，throughRecordId 为压缩时最后正式消息的记录 ID 字符串。SQLite 事件只用于观察，恢复使用 同库完整 Pi 压缩 Entry。
- `context.compaction_failed`：`{ modelAttemptId, errorCode, aborted }`，表示本次压缩未完成或无需执行，用于可靠关闭客户端临时状态；Run 是否失败仍以 Run 终态事件为准。手动压缩无需执行时 `errorCode` 为 `CONTEXT_COMPACTION_NOT_NEEDED`。

压缩期间 Desktop 和消息渠道显示“上下文压缩中”。该提示及摘要不产生 Keiko 聊天消息或 `model.text_delta`；模型上下文继续以同库完整 Pi Entry 为权威来源。

每次压缩可形成独立的 `keiko.model.compaction` Span，统计允许缺失；不再保存逐次模型调用业务表。执行期间，模型完整结束但既无非空正文也无工具调用（含仅思考或空白输出）时，以 `MODEL_EMPTY_RESPONSE` 进入 Pi 自动重试，复用现有重试预算、指数退避与 `model.retry` 事件；关闭重试或耗尽预算后，Run 仍以 `MODEL_EMPTY_RESPONSE` 失败。空响应按失败输出丢弃，不提交为空的正式助手消息；有工具调用的响应照常执行，重试继续计入 `modelTurns` 并遵守取消、轮数和独立超时限制。

## 执行链路

`GET /v1/runs/:runId/traces` 返回多个链路引用，`GET /v1/system/traces/:traceId?runId=...` 分页读取对应 Span，`GET /v1/system/traces/:traceId/spans/:spanId/events` 读取有界观察事件。能力为 `system-traces`，完整契约见 [Trace API](./traces.md)。`model.request_started` 携带 `{ modelAttemptId, turn }`，在普通模型流分发前持久化；`Run.modelTurns` 从其最大 `turn` 派生，含登记后失败和中断，不含压缩或登记前失败，独立于 Trace；`model.retry` 记录 Pi 重试 phase 及可取得的 attempt/maxAttempts/delayMs/success，不携带供应商错误原文。观察不触发模型提交、工具执行或终态驱动。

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
| 50406 | 409 | `WORKING_DIRECTORY_CHANGED` | 所选工作目录在创建期间变化 |
| 50501 | 404 | `SESSION_NOT_FOUND` | 会话不存在 |
| 50503 | 409 | `WORKSPACE_BUSY` | 同一会话已有未结束任务 |
| 50601 | 404 | `RUN_NOT_FOUND` | 任务不存在 |
| 50602 | 409 | `IDEMPOTENCY_CONFLICT` | 幂等键对应不同请求 |
| 50604 | 409 | `MESSAGE_EDIT_CONFLICT` | 待编辑消息已变化或不允许编辑 |
| 50605 | 409 | `RUN_CONTINUATION_CONFLICT` | 任务不符合接续条件 |
| 50606 | 409 | `RUN_DEPENDENCY_CHANGED` | 任务执行依赖已变化 |
| 50611 | 400 | `TOOL_NAME_INVALID` | 工具名称不合法 |
| 50612 | 400 | `TOOL_NAME_COLLISION` | 工具名称冲突 |
| 50618 | 409 | `TOOL_OUTCOME_UNKNOWN` | 工具副作用结果无法确认 |
| 50625 | 500 | `CODEMODE_EXECUTION_FAILED` | Code Mode 执行失败 |
| 50626 | 409 | `CODEMODE_INTERRUPTED` | Code Mode 执行中断 |
| 50627 | 503 | `CODEMODE_UNAVAILABLE` | Code Mode 不可用 |
| 50631 | 400 | `CODEMODE_SYNTAX_ERROR` | Code Mode 脚本语法错误，未调用工具 |
| 50802 | 404 | `MODEL_NOT_FOUND` | 模型不存在或未启用 |
| 50809 | 504 | `MODEL_TIMEOUT` | 模型请求超时 |
| 50810 | 504 | `MODEL_IDLE_TIMEOUT` | 模型连续无有效输出超时 |
| 50811 | 502 | `MODEL_ERROR` | 模型请求失败 |
| 50812 | 502 | `MODEL_EMPTY_RESPONSE` | 模型未返回可用正文 |
| 50907 | 409 | `MCP_VERSION_CONFLICT` | MCP 配置或目录版本冲突 |
