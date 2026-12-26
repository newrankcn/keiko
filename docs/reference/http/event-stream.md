# 控制面多路复用事件流（WebSocket）

`GET /v1/gateway/status` 声明 `event-stream-ws` 能力后，Web 及通用客户端可通过单条控制面 WebSocket 订阅跨会话概览、当前会话事件（含待发送输入队列与会话状态）以及托管浏览器状态；切换会话时无需重建连接，直接发送 `unsubscribe` + `subscribe`。

普通 HTTP 票据申请端点（`POST /v1/events/tickets`）与 WebSocket 升级端点（`GET /v1/streams/events`）分开路径，确保 `/v1/streams/` 前缀下仅包含纯 WebSocket 长连接端点（`/v1/streams/events`、`/v1/streams/browser/media`、`/v1/streams/terminal`），便于反向代理使用单条规则统一转发。

## 1. 申请一次性连接票据

| 项目 | 内容 |
| --- | --- |
| path | `/v1/events/tickets` |
| method | `POST` |
| 鉴权 | Bearer Token（`authenticatedOnly`） |
| 成功 HTTP 状态 | 200 |
| 请求体 | 无或空对象 `{}` |
| 响应 | `{ code: 0, data: { ticket }, msg: "success" }`（`Cache-Control: no-store`） |

- `ticket` 为 43 字符 base64url 随机字符串，有效期 20 秒、单次消费，并绑定申请时的 `Origin` 与当前认证主体。
- 每个 Gateway 最多同时保留 128 张待用票据与 64 条活跃控制面连接；超限返回 `429 STREAM_LIMIT`（`52602`）。

## 2. 建立多路复用连接

| 项目 | 内容 |
| --- | --- |
| path | `/v1/streams/events` |
| protocol | WebSocket（`Sec-WebSocket-Protocol: keiko.events.v1, keiko.events.ticket.<ticket>`） |
| 响应子协议 | `keiko.events.v1` |

- 票据只能通过子协议传递，禁止放入 URL。
- 升级时核对申请来源一致、票据未过期且主体有效，并原子消费票据；无效或重放返回 `401 STREAM_TICKET_INVALID`（`52601`）。
- 建连后服务端先发送 `{"type":"ready"}`，每 15 秒发送原生 WebSocket `ping` 并复核认证状态；登出（`POST /v1/auth/logout`）或凭据失效时服务端以关闭码 `4001` 断开连接。前端收到 `4001` 会触发认证恢复：先同步本地最新凭据并验证，确认失效才清理并回到登录页；活跃账号会话在到期前自动续签并重连事件流。
- 单条客户端文本控制帧上限 `4096` 字节，单连接最多同时订阅 `16` 个频道；服务端发送缓冲超过 `4 MiB` 时主动关闭慢连接（`1008`），客户端重连后凭游标补齐。

## 3. 频道与帧协议

### 客户端控制帧（Client → Server）

- 订阅全局会话概览：`{"type":"subscribe","subId":"s1","channel":"sessions.overview"}`
- 订阅单个会话：`{"type":"subscribe","subId":"s2","channel":"session","sessionId":"<id>","afterId":"<recordId>"}`（`afterId` 可选，为非负 64 位整数字符串；省略时从首帧快照水位追尾）
- 订阅托管浏览器状态：`{"type":"subscribe","subId":"s3","channel":"browser.status"}`（需要 `browser:view` 权限）
- 订阅实时消息通知：`{"type":"subscribe","subId":"s4","channel":"notifications"}`（需 `GET /v1/gateway/status` 声明 `notifications-stream` 能力）
- 取消订阅：`{"type":"unsubscribe","subId":"s2"}`

### 服务端推送帧（Server → Client）

| `type` / `event` | 说明 |
| --- | --- |
| `ready` | 握手与鉴权完成，客户端可发送订阅指令。 |
| `event` / `overview.snapshot` | `{ index, done, sessions }`：分批全量会话概览（每批最多 100 条 / 64 KiB），`done: true` 时整体应用。 |
| `event` / `overview.changed` | `{ session }`：单条会话新增或元数据/忙闲态变化（高频 `model.text_delta` 不触发此频道）。 |
| `event` / `overview.removed` | `{ sessionId }`：会话删除或所属 Agent 永久删除。 |
| `event` / `session.snapshot` | 首帧控制快照：`{ sessionId, latestRecordId, activeRunId, mode, capabilities, inputQueue?, currentTaskGroup }`。 |
| `event` / `run.event` | 携带 `cursor`（`recordId`）与完整公开 `RunEvent`；Run 进入终态不关闭频道，后续新 Run 续推。 |
| `event` / `session.inputs` | 当前会话待发送输入队列与外部渠道回执快照（`SessionInputSnapshot`）。 |
| `event` / `session.state` | 会话级非 Run 状态变化（`mode`、`capabilities`、`currentTaskGroup`）。 |
| `event` / `session.deleted` | 订阅目标会话已删除，服务端自动释放该频道。 |
| `event` / `browser.state` | 托管浏览器状态快照（`BrowserStateView`）。 |
| `event` / `notifications.snapshot` | `{ attention }`：首帧权威待处理提醒快照（当前处于 `waiting_approval`、`waiting_input`、`interrupted` 的会话投影，用于初始化角标与侧栏标识，不触发历史弹窗）。 |
| `event` / `notification.event` | 事务提交后推送的实时离散通知事件（`approval_requested`、`question_requested`、`run_completed`、`run_failed`、`run_interrupted`，仅携带脱敏短摘要与稳定去重 `id`；静默停机中断不推送）。 |
| `event` / `notifications.attention_changed` | `{ attention }`：待审批、待回答或中断状态变化/消解后推送的最新待处理快照，用于跨端实时对齐角标与侧栏状态。 |
| `channel.error` | `{ subId, code, message }`：单频道业务或权限异常（如 `SESSION_NOT_FOUND`、`PERMISSION_DENIED`），不影响同连接其他健康频道。 |
| `unsubscribed` | `{ subId }`：确认已取消指定频道订阅。 |

> 历史 SSE 端点（`GET /v1/runs/:runId/events`、`GET /v1/sessions/:sessionId/inputs`、`GET /v1/browser/events`）继续保留向后兼容；新客户端优先使用本控制面 WebSocket。
