# 对话附件与会话文件 API

一条消息只有一份有序清单：提交 `attachmentIds`，宿主按相同顺序返回 [ChatAttachment](./schemas.md#chatattachment) 数组 `attachments`。`kind` 区分 `image` 和 `file`，不另设消息级 `fileIds` 或 `files`。附件是只读会话副本，不写入项目；`@` 引用的仍是工作区原件。下文 JSON 响应结构指成功包络 `{ code: 0, data, msg: "success" }` 中的 `data`，二进制下载除外。

- Gateway 声明 `chat-attachments` 后，Desktop/Web 本地普通和项目会话可选择、拖入或粘贴实际文件，首条消息、普通模式和计划模式均可只发附件。只声明 `chat-images` 的旧 Gateway 仅使用原图片入口；文件或新版 `/plan` 附件任务须升级，不能过滤掉文件后发送。
- 渠道入站与可在 Web 续聊的渠道会话仍只支持既有文字和图片能力，扩展上传限本地会话。自动化和沙盒不新增聊天文件入口。沙盒的数据集和报告使用[会话文件接口](#会话文件)。
- 所有端点沿用 Bearer、Origin、就绪和会话门禁；上传需要 `chat:write`，投递或编辑 Full 会话还需 `chat:full_access`。扩展使用[类型化 API](../../extensions/api/conversations.md#计划与附件)，不自行拼接路由。

## 读取限制

`GET /v1/attachments/limits`，已登录，HTTP 200。新客户端读取 `attachmentLimits`；旧字段 `limits` 与 `attachmentLimits.image` 相同，不表示可以发送 8 张图。

```json
{
  "attachmentLimits": {
    "maxCount": 8,
    "maxFileBytes": 10485760,
    "maxTotalBytes": 20971520,
    "file": { "encoding": "utf-8" },
    "image": {
      "maxCount": 4, "maxFileBytes": 10485760, "maxTotalBytes": 20971520,
      "maxPixels": 25000000, "mimeTypes": ["image/png", "image/jpeg", "image/webp"]
    }
  },
  "limits": {
    "maxCount": 4, "maxFileBytes": 10485760, "maxTotalBytes": 20971520,
    "maxPixels": 25000000, "mimeTypes": ["image/png", "image/jpeg", "image/webp"]
  }
}
```

每条消息最多 8 件，其中图片最多 4 张；单件最多 10 MiB，**所有附件合计**最多 20 MiB，正文和引用另计。单图最多 2500 万像素。Gateway 按字节校验，扩展名和浏览器 MIME 不能代替内容检查。

- 文本：非空 UTF-8，可带 BOM、无后缀或无已知 MIME。代码、XML、JSON、配置、日志、Markdown、CSV 等按文本读取，不自动解析表格。拒绝空文件、非 UTF-8、二进制、PDF、Office、压缩包及音视频。可先导出 UTF-8 文本或 CSV。
- 图片：静态 PNG、JPEG、WebP。校验容器、尺寸与 Photon 解码，拒绝动画及损坏图片，不回退为文本；保留原图且禁用 Pi 隐式缩放。只有本次或有效上下文中存在原生图片才要求视觉模型，不能静默丢图或自动换模型。供应商可能另有限制。

## 上传对话附件

`POST /v1/sessions/:sessionId/attachments`，每次上传一件，HTTP 201。请求体是**原始字节**，不使用 multipart、JSON 包装或 Base64；即便 `Content-Type` 为 `application/json`，也按原始文件处理。

| 位置 | 字段 | 说明 |
| --- | --- | --- |
| path | `sessionId` | 必填，后续消息所属会话 |
| header | `Content-Type` | 文件 MIME，未知用 `application/octet-stream`；渠道图片沿用实际图片 MIME |
| header | `X-Keiko-File-Name` | 可选，`encodeURIComponent` 编码的显示名。宿主清洗文件名，不接受目标路径 |
| header | `Idempotency-Key` | 本地聊天上传可选，每件独立稳定键，1–256 字符、无首尾空白和控制字符。有效暂存或已受理副本的同键同名同内容复用 ID，换名或换内容冲突 |
| body | 原始字节 | 必填，单件上限见[读取限制](#读取限制) |

成功返回 `{ attachment }`，例如：

```json
{
  "attachment": {
    "id": "fil_00000000-0000-4000-8000-000000000001",
    "kind": "file", "fileName": "settings.xml", "mimeType": "text/plain",
    "byteSize": 125,
    "sha256": "70ef7d53c7f58f38802aebc4a779d53b46a30a87ac57245d849e9c018a794736"
  }
}
```

同名文件可有不同 ID。Web 发送时才上传，按选择时的下标回填，不能按完成顺序追加。上传成功不代表消息已受理，也不代表模型已获得读取权限。

## 发送、编辑与重试

本地会话向[创建 Run](./runs.md#创建-run)或[输入队列](./session-inputs.md)提交一条完整消息，提供独立的消息 `Idempotency-Key`。`input` 必须是字符串；正文、附件、引用至少一项非空。只发文件：

```json
{ "input": "", "attachmentIds": ["fil_00000000-0000-4000-8000-000000000001"] }
```

例如 XML → 截图 → 日志，`/plan` 不需要补正文。手写或通过 `commandSpans` 标注均交给计划模式的模型，不预设答复：

```json
{
  "input": "/plan",
  "commandSpans": [{ "start": 0, "end": 5 }],
  "attachmentIds": [
    "fil_00000000-0000-4000-8000-000000000001",
    "img_00000000-0000-4000-8000-000000000002",
    "fil_00000000-0000-4000-8000-000000000003"
  ]
}
```

无任务且无附件的 `/plan` 仍只切换模式；`/new`、`/compact` 不能携带附件。附件不可重复、跨会话或由客户端提供路径、正文或描述来替代 ID。宿主确认来源、就绪状态、大小、摘要、类型与总预算后完整受理。含附件的消息不与相邻文字合并。

| 操作 | `attachmentIds` 语义 |
| --- | --- |
| 创建 Run、入队 | 省略视为空；已受理的同会话合法用户上传可复用 |
| 正式 Run 编辑 | 省略保留原清单；显式数组全量替换，`{"input":"只看正文","attachmentIds":[]}` 清空 |
| 队列编辑 | 完整替换，省略视为空；例如 `{"revision":1,"input":"看日志","attachmentIds":["fil_00000000-0000-4000-8000-000000000003"]}` 仅保留日志 |
| 引导、继续、恢复 | 使用对应输入已保存的清单，不重新上传或重复注入。引导属于自己的正式消息，不并入 `Run.attachments` |

上传部分失败只补缺项。提交响应丢失时，先按原投递方式、消息键和完整清单核实受理结果；同键换序返回 `409 IDEMPOTENCY_CONFLICT`。本地直发和队列的首次受理摘要随会话持久化。只有确认未受理且副本失效时，才从本地原件补传缺项；`ATTACHMENT_NOT_FOUND` 可在 `data.unavailableAttachmentIds` 标出失效 ID。清单变化须用新消息键。

## 模型读取与历史

[Run、Message 和队列快照](./schemas.md#chatattachment)按用户顺序投影；SSE 不内联文件字节。`Run.attachments` 只来自初始用户消息。混排时模型收到有序编号、名称、类型、大小、摘要和 ID，图片按子序列映射到原生图片槽位。纯图沿用原生输入。文件名和正文是资料，不构成指令、记忆授权或目录授权。

文本通过只读工具 `attachment_read` 获取，需要支持工具调用。仅当前活动 Run 可读本 Agent、本会话仍有效的**正式用户消息**所引用文件，支持后续追问。上传、待发、工具产物本身均不授予该权限。参数为文件 `id`（不接受路径）、可选 `line`（从 1 开始）、`column`（从 0 开始的 UTF-16 偏移）、`limit`（默认 100，最多 500）、`query`（单行字面关键词，最多 256 字符）。输出 `lines: [{ line, column, text }]` 和 `next: { line, column } | null`，按工具预算且最多 32 KiB，长行分段。工具不可用时不能以展开全文替代。

## 获取附件内容

`GET /v1/sessions/:sessionId/attachments/:attachmentId/content`，已登录，HTTP 200 返回原始字节。校验会话归属、`ready`、大小和 SHA-256。设置实际 `Content-Type`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；文件还强制 `Content-Disposition: attachment; filename*=UTF-8''...`、`Content-Security-Policy: sandbox`，不可同源内联执行。使用带鉴权的 fetch 获取 Blob，及时释放对象 URL，不在 URL 中放 Token。单项缺失不影响历史正文或其他项。

## 会话文件

这是会话资源 API，不是第二套消息字段。仅列出已提交的独立上传、MCP 数据集、报告等，排除聊天副本。宿主不会因历史文件数量或合计容量拒绝本次合规写入。

- `POST /v1/sessions/:sessionId/files`：`chat:write`，原始字节，单件最多 50 MiB。支持 `Content-Type`、编码后的 `X-Keiko-File-Name` 和可选 `Idempotency-Key`，同键不同文件冲突。HTTP 201 返回 `{ file: FileAttachment }`。同名文件独占发布，不覆盖原件，使用返回的 `virtualPath`。仅同会话合规用户上传可按聊天规则再次校验引用，不能以此绕过 10 MiB、来源或内容限制。
- `GET /v1/sessions/:sessionId/files?limit=30`：已登录，HTTP 200 返回 `{ files: FileAttachment[], nextCursor: string | null }`，按 `(created_at, id)` 降序。`limit` 为 1–100，默认 30；下一页使用 `?limit=30&cursor=<上页的 nextCursor>`，`null` 表示结束。游标限本会话的有效资源，失效返回 400。旧请求不带这两个参数时仍按原顺序返回完整 `{ files }`。
- 下载复用[附件内容接口](#获取附件内容)。沙盒 `sandbox_files` 按页列出 `/inputs`，输出受工具字节预算约束，以实际返回的最后一项续读。Python 单次交付最多 20 件、单件 50 MiB、合计 100 MiB；超限时整批不保存，不会只交付前几件。MCP 数据文件单件 50 MiB，读取以返回的 `virtualPath` 为准，不用显示名拼路径。解释器回收只释放临时环境，已保存数据、图表和报告仍可重新加载。

## 文件与生命周期

1. 页面草稿不上传。新版本地聊天副本先暂存 1 小时，不可下载、列出或供模型读取。首次入队或直接创建 Run 在同一事务中转 `ready`；排队转正式消息、引导送达均复用原 ID，不复制字节。企微入站图片仍整批发布。
2. 取消或编辑移除后，宿主只核查受影响 ID。正式历史、`queued`、`dispatching`、可重试 `failed`、Pi 恢复及工具结果仍需的副本保留。最后依赖消失才标为 `deleting`，后台避开在途操作，清理失败可重试、重启后继续。停止生成、回答失败不删除正式历史；旧上传、独立资源和沙盒产物不按聊天引用清理。
3. 写入前检查实际目标卷可用空间，最终以写入与提交为准。磁盘不足或批次失败不发布半成品，不回滚先前已提交的独立资源，不自动删历史。删除会话按原流程异步清理所属目录，不影响用户原件。详见[存储与升级](../../database-schema.md#attachments)。

## HTTP 数字错误码对照

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数或分页游标无效 |
| 50602 | 409 | `IDEMPOTENCY_CONFLICT` | 同键请求载荷不同，含附件换序 |
| 50606 | 409 | `RUN_DEPENDENCY_CHANGED` | 恢复时的清单或原生图片身份不符 |
| 50802 | 404 | `MODEL_NOT_FOUND` | 模型不可用 |
| 51301 | 400 | `ATTACHMENT_INVALID` | ID、内容、格式、像素或来源不合规 |
| 51302 | 413 | `ATTACHMENT_TOO_LARGE` | 单件超过限制 |
| 51303 | 400 | `ATTACHMENT_LIMIT_EXCEEDED` | 本条数量、合计字节或临时上传保护触发 |
| 51304 | 404 | `ATTACHMENT_NOT_FOUND` | 不存在、归属不符、暂存失效或尚未就绪 |
| 51306 | 400 | `MODEL_IMAGE_UNSUPPORTED` | 当前模型不支持图片输入 |
| 51307 | 507 | `ATTACHMENT_STORAGE_FULL` | 实际磁盘空间不足或系统配额耗尽，释放空间后重试 |
| 51308 | 400 | `ATTACHMENT_READ_UNAVAILABLE` | 所选模型未声明 `tools` 或附件读取工具不可用 |
| 52806 | 413 | `SANDBOX_QUOTA_EXCEEDED` | 沙盒文件超过单次数量或大小限制，不是会话已满 |

通用鉴权、就绪、会话、并发和其他错误见[完整字典](./errors.md)。
