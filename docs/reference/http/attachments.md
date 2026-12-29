# 聊天图片 API

> HTTP/SSE 与私有宿主管理传输参考。Extension 作者使用 [类型化 API](../../extensions/README.md)；本文不作为模块导入或路由拼接教程。

本文普通 JSON 响应统一为 `code / data / msg`，成功 `code = 0`。下方响应对象与历史字段说明均指 `data` 内部；[公共对象字段](./schemas.md)与[数字错误码](./errors.md)可直接跳转查阅。

Gateway 声明 `chat-images` 能力后，Desktop/Web 的普通对话、项目对话和可在 Web 续聊的渠道会话均支持选择、粘贴与拖拽图片。纯图可用空正文，图文按整条消息交给模型；模型能力不可用时不自动换模型或丢图。企微单聊、群聊的图片入站复用同一附件存储，扩展上传仍限本地会话。

所有端点沿用 Bearer、Origin 和 Gateway 就绪门禁。图片 URL 不包含 Token；浏览器必须使用带鉴权 fetch 获取 Blob，并在结束使用后释放 object URL。

## 读取限制

| 项目 | 内容 |
| --- | --- |
| path | `/v1/attachments/limits` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| body | `—` | `—` | 否 | 无请求体 |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.limits` | `object` | 是 | 每次输入的图片张数、字节、像素和 MIME 限制；不包含文件保留期限 |

data / 行为说明：`200 OK`，返回 `{ limits }`，`limits` 字段如下：

| 字段 | 当前值 |
| --- | --- |
| maxCount | 4 |
| maxFileBytes | 10485760（10 MiB） |
| maxTotalBytes | 20971520（20 MiB） |
| maxPixels | 25000000 |
| mimeTypes | image/png、image/jpeg、image/webp |

仅支持静态图片，拒绝 APNG、动画 WebP、GIF、SVG、HEIC 以及格式或尺寸校验失败的文件。类型、大小和像素由宿主校验，不能只信任客户端 MIME。图片经过 Pi 现有 Photon 解码器验证，保留原始字节，不自动缩放；供应商自身可能有更小的图片限制，远端拒绝按现有模型错误展示。

## 上传会话图片

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/attachments` |
| method | `POST` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 201 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | `{ code: 0, data, msg: "success" }`；data 字段见下表 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| header | `Content-Type` | `string` | 是 | image/png、image/jpeg或image/webp |
| header | `X-Keiko-File-Name` | `string` | 否 | encodeURIComponent编码的显示文件名 |
| body | `图片原始字节` | `binary` | 是 | 单张静态图片，最多10MiB |

**响应字段**

| 字段 | 类型 | 必返 | 说明 |
| --- | --- | --- | --- |
| `code` | number | 是 | 成功固定为 0；失败为[数字业务码](./errors.md) |
| `msg` | string | 是 | 成功为 success；错误时为可读说明 |
| `data` | `object` | 是 | 业务对象，字段如下 |
| `data.attachment` | `ImageAttachment` | 是 | 上传后图片元数据 [ImageAttachment](./schemas.md#imageattachment) |

data / 行为说明：`201 Created`，返回 `{ attachment }`：

```json
{
  "code": 0,
  "data": {
    "attachment": {
      "id": "img_00000000-0000-0000-0000-000000000000",
      "kind": "image",
      "fileName": "截图.png",
      "mimeType": "image/png",
      "byteSize": 12345,
      "width": 1280,
      "height": 720,
      "sha256": "图片字节的 SHA-256"
    }
  },
  "msg": "success"
}
```

Web 上传要求 `chat:write`。服务端在落盘前检查目标会话可用性及其当前模型（会话模型优先，再取 Agent 默认模型）；模型未启用或未找到返回 `MODEL_NOT_FOUND`，明确不支持图片返回 `MODEL_IMAGE_UNSUPPORTED`。客户端已知模型不支持时在选图、粘贴或拖入时提示，不添加或上传，也不清空草稿。

Web 移除草稿只释放选择与预览。队列编辑、取消及消息编辑只更新各自附件清单，不删除文件。取消 Run 同样不删除文件。ready 文件不再适用 24 小时 TTL 和原 40 MiB 草稿配额，当前不新增会话总量上限；每次上传、每条输入及队列载荷仍独立限额。全服务最多同时解码 4 张上传。

## 创建含图 Run

只有符合原有直发条件的本地会话使用 [创建 Run](./runs.md#创建-run)；Web 在渠道会话中续聊时，上传后把 ID 发给[会话输入队列](./session-inputs.md#1-受理待发送输入)，不开放渠道会话直接创建 Run。下表说明本地直发，完整字段以 Run API 为准：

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
| header | `Idempotency-Key` | `string` | 是 | 相同提交的短时重试沿用原值；仅当前 Gateway 进程缓存有效期内保证创建幂等，详见 [Run API](./runs.md#创建-run) |
| body | `input` | `string` | 是 | 本次任务输入或按声明 Schema 校验的 JSON 值 |
| body | `attachmentIds` | `string[]` | 否 | 同会话已上传图片 ID，最多 4 项且不重复 |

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

data / 行为说明：`202 Accepted`，返回 `{ run: { runId, sessionId, status } }`。

```json
{
  "input": "请解释这张截图",
  "attachmentIds": ["img_00000000-0000-0000-0000-000000000000"]
}
```

input 必须是字符串，允许纯图片消息使用空字符串；文字与图片至少有一项非空。attachmentIds 可省略或为空，不允许重复或超过 4 张。选择顺序即输入顺序。

Run 与正式用户 Message 在同一 Agent 事务内提交，事务核对附件属于同一 Session、ready 且元数据一致，不写入附件表的业务绑定。同一附件可用于本会话多条输入，跨 Session 拒绝。正文与图片顺序参与幂等校验，同 key 改变清单返回 `IDEMPOTENCY_CONFLICT`。编辑最后一轮复用原 Run；省略 attachmentIds 保留原清单，显式数组替换，原文件仍保留。继续沿用当前清单，不复制文件。模型读取核对实际输入清单及文件摘要。

实际模型声明不支持 image 时，拒绝新图片输入；不会自动切换模型或丢弃图片。恢复/续聊如果有效 Pi 上下文仍有图片，也会拒绝不支持图片的模型。`/compact` 不允许附带图片。

Run 和正式用户 Message 返回可选 `attachments` 元数据数组；Run.attachments 与初始用户消息均从 run.created 引用的原始输入正文读取，runs 表不另存附件列。无图片的 Run 可省略该字段。图片二进制不进入正式文本正文或 SSE。取消 Run 不删除已提交的图片消息。

## 获取图片

| 项目 | 内容 |
| --- | --- |
| path | `/v1/sessions/:sessionId/attachments/:attachmentId/content` |
| method | `GET` |
| 鉴权 | Bearer Token |
| 成功 HTTP 状态 | 200 |
| request body/params | 见下表；路径和查询值须 URL 编码 |
| response body | 图片原始二进制，Content-Type为实际图片MIME；传输开始前的错误使用统一JSON包络。 |

**请求字段**

| 位置 | 字段 | 类型 | 必填 | 默认值 / 说明 |
| --- | --- | --- | --- | --- |
| path | `sessionId` | `string` | 是 | 所属会话 ID |
| path | `attachmentId` | `string` | 是 | 路由目标标识 |
| body | `—` | `—` | 否 | 无请求体 |

传输说明：`200 OK`，返回原始二进制，设置对应的 `Content-Type`、`Cache-Control: no-store` 和 `X-Content-Type-Options: nosniff`。当 `attachmentId` 为通用/沙盒文件（`fil_` 前缀）时，额外强制返回 `Content-Disposition: attachment; filename*=UTF-8''...` 与 `Content-Security-Policy: sandbox`，阻止浏览器在业务页同源内联执行 HTML/SVG 脚本。

查找校验会话归属，读取核对文件大小与 SHA-256。上传成功后即可读取，Session 存在期间不因未发送而到期。单图缺失不影响历史消息正文，客户端显示“图片不可用”。

## 会话通用与沙盒文件（`/v1/sessions/:sessionId/files`）

通用/沙盒文件复用 Agent 库 `attachments` 表（`id` 前缀 `fil_`，`metadata.kind = "file"`），单文件上限 `50 MiB`，单会话上限 `100` 个文件、总计 `200 MiB`。

- `GET /v1/sessions/:sessionId/files`（需已登录认证）：返回 `{ files: FileAttachment[] }`，列出本会话所有已提交（`ready`）的上传数据文件、MCP 交付数据集、Python 脚本与生成报告。
- `POST /v1/sessions/:sessionId/files`（需 `chat:write` 权限）：以原始二进制请求体上传数据文件至本会话 `/inputs/` 只读区，支持请求头 `X-Keiko-File-Name`（URL 编码文件名）、`Content-Type` 与可选 `Idempotency-Key`（同键同内容幂等返回原记录，同键异内容返回 `409 IDEMPOTENCY_CONFLICT`），成功返回 `201 { file: FileAttachment }`。
- 下载直接复用 `GET /v1/sessions/:sessionId/attachments/:attachmentId/content`（携带 `fil_` ID）。

## 错误

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| ATTACHMENT_INVALID | 400 | ID、格式、图片内容、像素或输入清单无效 |
| ATTACHMENT_TOO_LARGE | 413 | 上传字节超限 |
| ATTACHMENT_LIMIT_EXCEEDED | 400 | 张数、合计大小或上传配额超限 |
| ATTACHMENT_NOT_FOUND | 404 | 图片缺失、归属不符或尚未就绪 |
| ATTACHMENT_DELETE_UNSUPPORTED | 405 | 附件随会话保存，不支持单独删除 |
| MODEL_NOT_FOUND | 404 | 模型不存在或未启用 |
| MODEL_IMAGE_UNSUPPORTED | 400 | 选定模型不支持图片输入 |

恢复时的图片身份差异使用 `RUN_DEPENDENCY_CHANGED`。现有会话过期、删除、来源、并发和幂等错误沿用原码。

## 文件与生命周期

文件直接位于 `<dataRoot>/agents/<agentId>/sessions/<sessionId>/attachments/<attachmentId>.<实际后缀>`；没有日期目录或共享 Blob 层。旧无后缀文件按登记继续读取。用户文件名只用于显示；写入中使用同目录 `.<attachmentId>.tmp`，独占发布完整文件后改 ready。

`attachments` 表字段为 id、session_id、metadata、storage_key、state、created_at，没有 run_id、input_ref、retained_at 或引用计数。状态仅描述文件：先登记 staging，成功为 ready，失败为 deleting。企微批次仅在原队列输入同时解锁的事务中整批转为 ready；启动后维护不会单独发布其半成品。每分钟有界维护只恢复或清理未完成写入，不清理 ready 文件。所有 I/O 纳入 Session 删除门禁，最终由会话目录异步清理覆盖。

`runs` 表不保存附件清单副本。队列载荷和正式 Message 正文保存各自的有序附件清单；Run.attachments 从原始输入正文投影。入队、送达、编辑或取消不改变附件所有权。引导图片由具体正式 Message 表达，不并入初始 Run.attachments。见[会话输入 API](./session-inputs.md)。

新增 Pi Entry 的明确图片结构改存空字节占位和 `keikoAttachments` v1 清单。文件准备先于同步业务事务；清单与正文同记录提交，保留原生 ID 与父链。恢复只解释合法结构位置并校验文件，进入 Pi 前恢复原生 ImageContent；普通文本标记不会触发加载。内置工具、MCP 和 Code Mode 图片使用相同归档边界，子工具结果可带 `attachments` 描述。旧内联 Base64 继续读取，本次升级不自动重写历史正文或执行数据库压缩。

## HTTP 数字错误码对照

文中的大写标识用于描述内部语义，HTTP 外层 `code` 返回下列数字。通用请求错误、未知异常及全部固定编号见[完整字典](./errors.md)。查询到的任务、工具或扩展对象自身的失败原因仍保留字符串。

| code | HTTP | 内部标识 | 含义 |
| --- | --- | --- | --- |
| 50002 | 400 | `INVALID_ARGUMENTS` | 请求参数不合法 |
| 50101 | 401 | `GATEWAY_AUTH_REQUIRED` | 缺少 Gateway Token |
| 50102 | 401 | `GATEWAY_AUTH_INVALID` | Gateway Token 无效 |
| 50201 | 503 | `GATEWAY_NOT_READY` | Gateway 尚未就绪或正在排空 |
| 50602 | 409 | `IDEMPOTENCY_CONFLICT` | 幂等键对应不同请求 |
| 50606 | 409 | `RUN_DEPENDENCY_CHANGED` | 任务执行依赖已变化 |
| 50802 | 404 | `MODEL_NOT_FOUND` | 模型不存在或未启用 |
| 51301 | 400 | `ATTACHMENT_INVALID` | 附件 ID、格式或内容不合法 |
| 51302 | 413 | `ATTACHMENT_TOO_LARGE` | 附件超过字节限制 |
| 51303 | 400 | `ATTACHMENT_LIMIT_EXCEEDED` | 附件数量或配额超限 |
| 51304 | 404 | `ATTACHMENT_NOT_FOUND` | 附件不存在、尚未就绪或归属不符 |
| 51305 | 409 | `ATTACHMENT_ALREADY_BOUND` | 历史编号保留，当前不再返回 |
| 51306 | 400 | `MODEL_IMAGE_UNSUPPORTED` | 当前模型不支持图片输入 |
