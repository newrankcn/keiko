# 对话附件与会话文件 API

一条消息只有一份有序清单：提交 `attachmentIds`，宿主按相同顺序返回 [ChatAttachment](./schemas.md#chatattachment) 数组 `attachments`。`kind` 区分 `image` 和 `file`，不另设消息级 `fileIds` 或 `files`。附件是只读会话副本，不写入项目；普通会话的 `@` 引用工作区原件，沙盒会话的 `@` 只引用当前会话文件。下文 JSON 响应结构指成功包络 `{ code: 0, data, msg: "success" }` 中的 `data`，二进制下载除外。

- Gateway 声明 `chat-attachments` 后，Desktop/Web 本地普通和项目会话可选择、拖入或粘贴实际文件，首条消息、普通模式和计划模式均可只发附件。只声明 `chat-images` 的旧 Gateway 仅使用原图片入口；文件或新版 `/plan` 附件任务须升级，不能过滤掉文件后发送。
- Gateway 声明 `sandbox-chat-attachments` 后，本地沙盒也可从输入框添加图片和文件，使用相同的新版准入。两种模式都在点发送时才创建会话和上传，支持只发附件。不支持沙盒消息附件的旧 Gateway 提示升级，不自动改用独立上传或宿主执行。
- 新版 PDF、Excel 上传仅供 Desktop/Web 本地会话。渠道入站和渠道 Web 续聊仍只支持已有文字与图片；自动化和扩展不扩大现有附件权限。
- 所有端点沿用 Bearer、Origin、就绪和会话门禁；上传需要 `chat:write`。投递或编辑遵循[普通聊天准入](./runs.md)：仅会话显式设置为 Full 时额外要求 `chat:full_access`，继承 Full 默认值不需要。扩展使用[类型化 API](../../extensions/api/conversations.md#计划与附件)，不自行拼接路由。

## 读取限制

`GET /v1/attachments/limits`，已登录，HTTP 200。普通会话读取 `attachmentLimits`，支持沙盒消息附件的服务另返回 `sandboxAttachmentLimits`。新版两者值相同；以下示例省略与 `attachmentLimits` 相同的 `sandboxAttachmentLimits`。旧服务可能声明不同限额，客户端以实际响应为准。`limits` 为兼容图片视图，与 `attachmentLimits.image` 相同。仅在 `file.documentMimeTypes` 中声明的文档才能上传和读取；解析器缺失时无此字段。

```json
{
  "attachmentLimits": {
    "maxCount": 8,
    "maxFileBytes": 10485760,
    "maxTotalBytes": 20971520,
    "file": {
      "encoding": "utf-8",
      "documentMimeTypes": ["application/pdf", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-excel"]
    },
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

两种模式每条最多 8 件、单件 10 MiB、合计 20 MiB；其中图片最多 4 张且单张最多 2500 万像素。正文和引用另计。

- 文本：非空 UTF-8，可带 BOM、无后缀或无已知 MIME。代码、XML、JSON、日志、Markdown、CSV 等按文本读取，不自动解析表格。
- 文档：PDF、Excel（`.xlsx`、`.xls`）。以实际字节和文档结构为准，不信任扩展名或客户端 MIME。上传校验结构并保存原字节，不抽取全文；不接受通用压缩包、其他 Office 格式、任意二进制或受密码保护的文档。
- 图片：按字节识别 PNG、JPEG、WebP。校验容器、尺寸与 Photon 解码，拒绝动画及已识别格式的损坏图片，不降级为文件；保留原图且禁用 Pi 隐式缩放。其他图像格式不属于原生视觉输入。只有本次或有效上下文存在原生图片时才要求视觉模型，不会丢图或自动换模型。供应商可能另有限制。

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

文档的 `kind` 仍为 `file`，成功校验后另含 `documentFormat: "pdf" | "xlsx" | "xls"` 和对应 MIME。客户端不提交此标记。文件同名可有不同 ID。Web 在发送时才上传，按选择下标回填，不按上传完成顺序追加。上传成功不代表消息已受理，也不代表模型可读。

## 发送、编辑与重试

本地会话向[创建 Run](./runs.md#创建-run)或[输入队列](./session-inputs.md)提交一条完整消息，提供独立的消息 `Idempotency-Key`。`input` 必须是字符串；正文、附件、引用至少一项非空。只发文件：

```json
{ "input": "", "attachmentIds": ["fil_00000000-0000-4000-8000-000000000001"] }
```

普通会话也可在 `/plan` 中按 XML → 截图 → 日志的顺序携带附件，无需补正文。手写或通过 `commandSpans` 标注均交给计划模式的模型；沙盒不支持 `/plan`：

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

已正式发送或已受理入队的旧清单保留原 ID、字节和虚拟路径，含超出新版限额的沙盒旧附件；只改正文且有序清单不变可沿用。改变附件顺序或内容、新发消息按新版规则，旧沙盒文件 ID 不能绕开新准入。

上传部分失败只补缺项。提交响应丢失时，先按原投递方式、消息键和完整清单核实受理结果；同键换序返回 `409 IDEMPOTENCY_CONFLICT`。本地直发和队列的首次受理摘要随会话持久化。只有确认未受理且副本失效时，才从本地原件补传缺项；`ATTACHMENT_NOT_FOUND` 可在 `data.unavailableAttachmentIds` 标出失效 ID。清单变化须用新消息键。

## 模型读取与历史

[Run、Message 和队列快照](./schemas.md#chatattachment)按用户顺序投影；SSE 不内联文件字节。`Run.attachments` 只来自初始用户消息。混排时模型收到有序编号、名称、类型、大小、摘要和 ID，图片按子序列映射到原生图片槽位。纯图沿用原生输入。文件名和正文是资料，不构成指令、记忆授权或目录授权。

文本和文档都需要支持工具调用的模型。仅当前活动 Run 可按文件 `id` 读取本 Agent、本会话仍有效的**正式用户消息**附件，不能传路径。上传、仅入队和工具产物不授予此权限。两种会话用同一工具，普通会话不依赖沙盒，也不会把文档原件自动上传给模型供应商。

- `attachment_read`：非空 UTF-8 文本。可传 `line`（从 1 开始）、`column`（从 0 开始的 UTF-16 偏移）、`limit`（默认 100，最多 500）、`query`（单行字面关键词，最多 256 字符）。输出 `lines: [{ line, column, text }]` 和 `next: { line, column } | null`，过长的行分段。
- `attachment_document_read`：仅限带 `documentFormat` 的 PDF/Excel。不带范围时，PDF 返回 `pageCount`，Excel 返回 `sheetCount` 与工作表列表。PDF 传 `page`（从 1 开始）读文本，用 `nextOffset` 作为下次同页 `offset`（UTF-16）；`noText: true` 表示该页没有可提取正文，不做 OCR。Excel 传确切 `sheet` 和 `row`、`column`（从 1 开始）、`rows`（默认 20，最多 100）、`columns`（默认 12，最多 32），用 `nextRow` 续读，列出的 `truncatedColumns` 为文本已缩短的列。工作表列表可按 `nextOffset` 续读。不运行宏、公式，不追外部链接。

两种工具均使用实际输出预算且最多 32 KiB；工具不可用时不展开原件替代。沙盒仍提供原来的 `/attachments/<id>[.<后缀>]` 只读路径，Python 可用于历史数据或额外计算。图片只走原生视觉输入，不挂载为 Python 文件。

## 获取附件内容

`GET /v1/sessions/:sessionId/attachments/:attachmentId/content`，已登录，HTTP 200 返回原始字节。校验会话归属、`ready`、大小和 SHA-256。设置实际 `Content-Type`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；文件还强制 `Content-Disposition: attachment; filename*=UTF-8''...`、`Content-Security-Policy: sandbox`，不可同源内联执行。使用带鉴权的 fetch 获取 Blob，及时释放对象 URL，不在 URL 中放 Token。单项缺失不影响历史正文或其他项。

## 会话文件

这是会话资源 API，不是第二套消息字段。列出已提交的独立上传和报告等；沙盒还列出授权用户可见的 MCP 数据集与已正式送达的消息数据文件，不包含图片和仅入队的附件。普通会话的新版 MCP 原件仅通过模型侧 [受管 `read`](./mcp.md#大结构化结果与-read) 读取，不列出、不经此 API 下载。宿主不因历史文件数量或容量拒绝本次合规写入。

- `POST /v1/sessions/:sessionId/files`：保留独立资源上传接口，`chat:write`，原始字节，单件最多 50 MiB。支持 `Content-Type`、编码后的 `X-Keiko-File-Name` 和可选 `Idempotency-Key`，同键不同文件冲突。HTTP 201 返回 `{ file: FileAttachment }`，同名文件独占发布，不覆盖原件。独立资源不是沙盒消息附件，可在沙盒通过 `@` 引用；普通会话仍可按现有来源和文本限制引用合规的用户上传资源。
- `GET /v1/sessions/:sessionId/files?limit=30`：已登录，HTTP 200 返回 `{ files: FileAttachment[], nextCursor: string | null }`，按 `(created_at, id)` 降序。`limit` 为 1–100，默认 30。可传 `search` 按文件显示名字面匹配（最多 256 字符，ASCII 字母不区分大小写）。翻页时使用上页 `nextCursor` 并保留搜索条件；游标限本会话当前匹配的资源，失效返回 400。不传分页或搜索参数时仍返回原顺序的完整 `{ files }`。
- 下载复用[附件内容接口](#获取附件内容)。沙盒的「会话文件」和 `@` 使用该索引，回复下方直接展示已交付的 Python 产物，支持下载和受支持的位图预览；HTML、SVG 等只下载。`sandbox_files` 同样按页列出 `/attachments` 和 `/inputs`，使用实际返回的最后一项续读。Python 单次交付最多 20 件、单件 50 MiB、合计 100 MiB，超限整批不保存。MCP 数据文件单件 50 MiB；沙盒 Python 使用返回的 `virtualPath`，共用 `read` 使用 `fileRef.path`，均不按显示名拼路径。关闭 MCP 工具组不改变已授权用户的历史界面，但后续 Run 的模型列表和 Python 不再得到新版 MCP 文件。解释器回收不删除已保存的文件。

## 文件与生命周期

1. 页面草稿不上传。新版本地聊天副本先暂存 1 小时，不可下载、列出或供模型读取。首次入队或直接创建 Run 同事务转 `ready`，队列可据此展示和下载附件；沙盒模型与会话文件列表只看到正式送达的文件。排队转正式消息、引导送达均复用原 ID，不复制字节。企微入站图片仍整批发布。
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
| 51303 | 400 | `ATTACHMENT_LIMIT_EXCEEDED` | 附件数量、合计字节、解析资源或临时上传保护触发 |
| 51304 | 404 | `ATTACHMENT_NOT_FOUND` | 不存在、归属不符、暂存失效或尚未就绪 |
| 51306 | 400 | `MODEL_IMAGE_UNSUPPORTED` | 当前模型不支持图片输入 |
| 51307 | 507 | `ATTACHMENT_STORAGE_FULL` | 实际磁盘空间不足或系统配额耗尽，释放空间后重试 |
| 51308 | 400 | `ATTACHMENT_READ_UNAVAILABLE` | 所选模型不能调用所需工具，或 Gateway 的文档读取不可用 |
| 52806 | 413 | `SANDBOX_QUOTA_EXCEEDED` | 沙盒文件超过单次数量或大小限制，不是会话已满 |

通用鉴权、就绪、会话、并发和其他错误见[完整字典](./errors.md)。
