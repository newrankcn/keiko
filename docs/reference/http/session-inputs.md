# 会话输入队列与引导

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

Gateway 声明 `session-input-queue` 能力后，本地会话可在任务运行时提交下一条输入。返回 `canQueueWebInput: true` 的外部会话始终通过此队列追加 Web 文字或图片，不直接创建 Run。HTTP 协议为 v2，普通 JSON 沿用 `{ code, data, msg }`，所有端点要求 Bearer、Origin 和既有就绪门禁。写入需要 `chat:write`。投递、编辑、引导和恢复派发只有在会话显式设置 `permissionMode: "full"` 时才另需 `chat:full_access`；继承智能体的 Full 默认值不需要该权限。

自动化专属会话不开放入队、编辑/取消待发项、引导、恢复派发或渠道同步。升级前误入队项保留原状，不补发、不阻塞人工续聊。独立输出在原轮安全结束后只允许[纯文字直发](./runs.md#独立自动化输出续聊)，忙时不转投本队列。

## 选择渠道同步目标

`GET /v1/sessions/:sessionId/reply-targets` 需要 `chat:write` 和 `channel:reply`，返回 `data.targets` 数组。每项包含 `inboxId`、`channelType`、`accountId` 和 `peer: { kind, id }`。Gateway 从当前会话真实创建过 Run 的渠道收件中筛选，按现行路由与访问策略过滤，再按渠道、账号和对端去重。归档会话返回空数组。

Web 始终回显回答。同步时提交一个 `targetInboxId`，可取候选项的 `inboxId` 或原渠道消息的 `origin.inboundMessageId`。提交时目标失效会拒绝请求并保留 Web 草稿，提交后目标失效则取消同步。群目标对应原群。共享历史内的其他私聊用户各有独立地址。只同步成功完成后的模型文字回答，不发送用户原文或图片。

## 1. 受理待发送输入

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/inputs` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 202 |
| 请求体 | `SubmitWebSessionInput`，见下表 |
| 响应 | `{ code: 0, data: { inputRef, queue: SessionInputSnapshot }, msg: "success" }` |

| 位置 | 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| path | `sessionId` | string | 是 | 本地会话或支持 `canQueueWebInput` 的外部会话 |
| header | `Idempotency-Key` | string | 是 | 同一次提交的不确定重试复用原值 |
| body | `input` | string | 是 | 原始正文，可为空；正文、附件、引用至少一项非空 |
| body | `attachmentIds` | string[] | 否 | 同会话有序附件 ID；最多 8 件、其中图片最多 4 张，不重复，可跨输入复用 |
| body | `references` | [ContentReference](./schemas.md#contentreference)[] | 否 | 本地会话有序引用；省略为空，带 `offset` 须支持 `inline-references` |
| body | `commandSpans` | CommandSpan[] | 否 | 原文中用户确认的命令范围，规则同 [Run API](./runs.md#创建-run) |
| body | `targetInboxId` | string | 否 | 当前渠道会话的目标收件引用，需 `channel:reply`。省略时回答在 Web 展示。 |

本地普通及项目会话使用[统一上传入口](./attachments.md#上传对话附件)，可只发文件或图片，也可混排；`/plan` 带附件按模型任务排队，无需补正文。同键换序冲突；确认响应丢失时用原键、完整清单和队列入口核实，不改为直发。

渠道会话可提交纯文字、纯图片（`input: ""`）或图文，`references` 须为空；独立控制指令不能附图。图片先上传到同一会话，再按原顺序提交 `attachmentIds`。Web 操作者取自认证主体，幂等键按操作者隔离，首次请求摘要包含目标。每条 Web 输入独立创建一轮，和渠道消息按 FIFO 执行。Web 只能编辑、取消本人在该会话提交的待发送项，目标随首次提交固定。手动引导限本地会话，渠道自动引导要求账号、Peer 与发起人均匹配。

```json
{
  "input": "继续核对错误处理",
  "attachmentIds": [],
  "references": []
}
```

```json
{
  "code": 0,
  "data": {
    "inputRef": "1201",
    "queue": {
      "sessionId": "sess_123",
      "revision": 2,
      "pausedReason": null,
      "activeRunId": "run_123",
      "inputs": [{ "id": "1201", "revision": 1, "state": "queued", "delivery": "queue", "input": "继续核对错误处理", "references": [], "attachments": [], "errorCode": null }]
    }
  },
  "msg": "success"
}
```

服务端在同一 Agent 事务中核对有序清单，将合规暂存副本转为 `ready`，含附件的输入不合并；空闲时立即尝试创建 Run，已有任务时等待旧执行器、投影、工具和扩展引用全部退出。Web 默认每个会话最多 20 条 queued/dispatching/failed 输入；按数据库整数 ID 的数值顺序逐项创建独立 Run 执行。排队期间若模型变为不支持图片，失败项保留原内容和 `MODEL_IMAGE_UNSUPPORTED`；可检查模型后恢复，不会静默丢图。

幂等键和首次载荷摘要持久保存于内部记录。同键同原始载荷返回原 inputRef 的现状；同键不同原始载荷返回冲突；不同键相同文字允许独立发送。队列编辑和送达清理不改变首次摘要，延迟重试不会撤销编辑。`inputRef` 是 SQLite INTEGER 的规范十进制字符串，不能经 JavaScript Number 中转。原文、命令范围及完整引用（含批注、顺序和 `offset`）一起参与幂等和送达核对，队列快照和引导送达的正式消息回显原位置；取消或送达后清理队列副本。带引用、标签或显式技能前缀的输入不与相邻文本合并。正文和引用的既有命令校验仍适用。

## 2. 读取快照

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/inputs` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| 请求体 | 无；path 的 sessionId 必填 |
| 响应 | `{ code: 0, data: { queue: SessionInputSnapshot }, msg: "success" }` |

`SessionInputSnapshot` 包含 sessionId、独立单调 revision、pausedReason、activeRunId 和至多 20 项 inputs。pausedReason 为 null、USER_CANCELLED、RUN_FAILED 或 INPUT_FAILED。每项返回 id、revision、state、delivery、input、references、attachments、errorCode，不公开幂等摘要。已送达/取消项不出现在列表。对话 `/conversation` 的 `inputQueue` 也在同一读事务捕获。

外部会话的 `inputs` 只列出 Web 队列项，附 `webOrigin` 和可选 `replyTarget`。`GET /inputs` 及其 SSE 另返回 `latestRunId` 和最近 20 个完成任务中的同步回执 `replies`。回执含目标、`runId` 和 `status`（pending、sending、sent、failed、unknown、cancelled）。历史分页在相应的 `ConversationRunView.reply` 返回当时的投递状态。

## 3. 订阅快照更新

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/inputs` |
| method | `GET` |
| header | `Accept: text/event-stream`；Bearer Token 必填 |
| 成功 HTTP 状态 | 200 |
| 请求体 | 无；path 的 sessionId 必填 |
| 响应 | `session.inputs` SSE，每条 data 为完整 SessionInputSnapshot |

```text
event: session.inputs
data: {"sessionId":"sess_123","revision":2,"pausedReason":null,"activeRunId":"run_123","inputs":[]}

```

订阅后读取完整快照，提交唤醒时比较 revision、activeRunId、latestRunId 和同步回执。空闲时每 15 秒发送注释保活。重连读取当前状态，内部输入独立于 Run SSE 序号。Web 在活动或最新任务变化时刷新对话并切换 Run 订阅，关闭页面后服务端继续执行已受理的队列。

## 4. 编辑待发送项

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/inputs/:inputRef` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| 请求体 | `{ revision: number, input: string, attachmentIds?: string[], references?: ContentReference[], commandSpans?: CommandSpan[] }` |
| 响应 | `{ code: 0, data: { queue: SessionInputSnapshot }, msg: "success" }` |

sessionId/inputRef 为必填路径参数，revision 为读取到的正整数版本。仅 queued 可编辑，保留队列顺序；正文、引用、附件为完整替换清单，省略引用或附件列表表示空列表。保留行内引用时，必须以替换后的正文提供全部 `offset`，拒绝降级为无位置的非空列表。`commandSpans` 显式数组替换、空数组清除；未提供新范围不能改写带标签的正文。事务内 CAS 核对当前状态和版本，不能覆盖已被认领的正文。例如仅改正文也要提交所有保留项的 `attachmentIds`，顺序与 `attachments.map(a => a.id)` 一致。成功移除最后引用后自动回收无其他依赖的聊天副本。Web 使用独立编辑区，可修改文字、移除附件及引用，不覆盖主输入框草稿。

## 5. 删除待发送项

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/inputs/:inputRef` |
| method | `DELETE` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| 请求体 | `{ revision: number }`；Content-Type: application/json |
| 响应 | `{ code: 0, data: { queue: SessionInputSnapshot }, msg: "success" }` |

sessionId/inputRef 为必填路径参数。仅 queued/failed 可以取消。重复取消同一个已成功的 revision 操作返回当前快照；其他版本或已认领项返回冲突。取消清空 payload 及本项附件清单，保留首次请求摘要；仅回收最后引用消失且无其他依赖的聊天副本，不删除正式历史或独立资源。

## 6. 将待发送项转为引导

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/inputs/:inputRef/steer` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 202 |
| 请求体 | `{ revision: number, runId: string }` |
| 响应 | `{ code: 0, data: { queue: SessionInputSnapshot }, msg: "success" }` |

sessionId/inputRef 为必填路径参数。仅当前 running 的本地 Run 和 queued 项可被认领；目标同时绑定最近一次 run.created/run.reopened 执行段。waiting_approval、waiting_input、cancelling、interrupted、已终态、手动压缩及其他来源不接受引导。`/new`、`/compact`、`/plan`（包括行内计划标签）只能走原有入口或普通队列。引导里的技能与 MCP 标签按该条原文和当前执行快照解析；技能缺失时不部分投递。

宿主使用公开 Pi `sendCustomMessage(..., { deliverAs: 'steer' })`，不打断当前模型/工具，每个安全边界消费一条。被 Pi 接收后显示 dispatching+steer，不再允许编辑或撤回。正式用户原文与标签位置、本条有序附件和引用、原生上下文 Entry、提交事件及 delivered 状态在同一事务提交，下一次模型请求等待该屏障。认领后目标结束或投递准备失败，输入回到 queued，队列暂停为 INPUT_FAILED；不会转投下一个 Run。

已送达项从卡片移除，在助手内容之间按真实提交顺序显示。Run.input 保留初始原文。只有本 Run 已正式提交的用户原文或原有正式问答可以作为记忆/档案来源；队列、引用及原生 custom 内容不能授权。含引导的 Run 首版不支持旧的整轮编辑，仍可按既有规则继续。

## 7. 恢复自动发送

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/inputs/resume` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| 请求体 | 无或空对象；path 的 sessionId 必填 |
| 响应 | `{ code: 0, data: { queue: SessionInputSnapshot }, msg: "success" }` |

本地和隔离私聊停止或失败时暂停队列，共享私聊及群聊继续调度其他输入。恢复清空暂停原因并将 failed 项按原位置变回 queued，渠道会话只重排当前操作者的 Web 失败项。未结束 Run 仍占用会话。重启时回收未创建 Run 的普通认领，本地队列遇到未知认领暂停为 INPUT_FAILED，外部会话恢复原队列顺序。已送达项不会重发。

## 8. 扩展 IPC

Extension 通过 [类型化 API](../../extensions/api/conversations.md) 访问相应业务；权限由 package.json.keiko.permissions 声明并逐次核验，沿用本页的业务修订、生命周期及脱敏规则。

IPC 固定返回 JSON，不提供此页的 SSE 订阅；可按需读取队列快照，实时客户端继续使用普通 HTTP SSE。调用预算、select、取消和未知结果规则见[扩展会话端口](./extensions.md#输入队列与引导的-ipc-字段)。

## 9. 错误与生效边界

| 数字码 | HTTP | 内部标识 | 触发条件 |
| --- | --- | --- | --- |
| 50002 | 400 | INVALID_ARGUMENTS | 参数、正文、附件/引用列表或 revision 无效 |
| 50501 | 404 | SESSION_NOT_FOUND | 会话不存在 |
| 50602 | 409 | IDEMPOTENCY_CONFLICT | 同键异载荷、版本/状态冲突、输入不存在或队列容量超限 |
| 50603 | 400 | MISSING_IDEMPOTENCY_KEY | 受理时缺少提交键 |
| 51204 | 400 | CHANNEL_ROUTE_INVALID | 同步目标已失效、跨会话或来源未核验 |
| 52301 | 403 | PERMISSION_DENIED | 缺少写入或同步权限、试图修改他人的 Web 队列项 |
| 51410 | 500 | STORAGE_CONSISTENCY_ERROR | 持久记录结构、版本或引用事实损坏 |

来源不符、主会话路由切换、历史过期、执行占用、附件与模型能力等错误继续使用[现有错误字典](./errors.md)。更新 Protocol、Pi Runtime、Gateway Client、Gateway 和 Web 后，重启 Gateway 并重新加载 Web 生效；无新增配置开关。队列与附件的当前存储结构见[数据库 DDL 维护](../../database-schema.md)。
