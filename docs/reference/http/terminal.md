# 工作区终端

管理员在会话右上角「更多会话操作」菜单点击「工作区终端」，或按 **Ctrl + 反引号** 展开和收起底部面板。**Ctrl + Shift + 反引号** 新建标签。拖动上沿调整高度，双击上沿恢复默认高度。面板支持复制选区、粘贴、清屏和最大化。

终端在 **Gateway 所在主机** 上以服务账号运行。起始目录按会话工作目录（含工作树）、项目主目录、智能体默认目录的顺序选择。目录校验只决定起点，**不限制 Shell 后续能访问的路径**。命令由管理员直接输入，不经过模型或工具审批。仅向可信管理员开放该账号。

同一页面按智能体和起始目录保存标签。收起、切换标签或切换工作目录不会关闭 Shell。短时断线后，Gateway 保留原终端 **5 分钟**，原标签会自动尝试重新连接，也可手动点击「重新连接」。恢复时继续使用原 Shell，仅补发有限的输出；断线期间禁用输入，不缓存或重放按键。若原 Shell 已退出或不能再恢复，标签保留现有输出并提示原因，只有手动点击「重新连接」才会在当前标签打开新会话。

关闭标签、离开工作台会主动结束终端；请求因离线未送达时由保留窗口兜底回收。注销、授权失效及 Gateway 停机也会回收对应终端。恢复凭据只保存在页面内存中，**不支持跨页面刷新或 Gateway 重启恢复**。

## POST /v1/terminal/tickets

仅在 Gateway 开启认证并提供 `workspace-terminal` 能力时可用。申请与关闭接口要求有效管理员 Bearer 和受信 `Origin`。直连使用当前端口的 HTTP 回环来源，开发模式支持默认 Vite 来源；反向代理的页面来源需在 `gateway.controlUi.allowedOrigins` 中明确列出。远程部署使用 HTTPS/WSS，代理保留基础路径、Origin、WebSocket 升级头和子协议头。

首次申请：

```json
{"agentId":"main","sessionId":"session-id","path":"/work/project","cols":100,"rows":28}
```

`path` 为宿主上的绝对目录。已有会话使用服务端保存的目录和权限偏好；草稿省略 `sessionId`，可提供 `permissionMode`。网格范围为 2–500 列、1–250 行。不接受启动命令、Shell 路径或环境变量。

恢复申请使用 `{ terminalId, resumeToken, afterSeq, cols, rows }`。`afterSeq` 是此页面最后完成渲染的输出序号，尚无输出时为 0。恢复须属于同一次登录（普通 JWT 续期保留归属）及同一页面来源，并重新校验原工作区上下文。会话已回收时返回 `410 TERMINAL_SESSION_ENDED`，不能在恢复请求中隐式创建新 Shell。

成功响应的 `data` 为 `{ terminalId, resumeToken, ticket }`。`ticket` 有效期为 20 秒且只能消费一次，每个终端只持有一张待用票据。首次申请只预留记录，**首次成功连接才创建 PTY**；始终未连接的记录 60 秒后过期。Gateway 最多同时保留 12 个待连接、在线或脱连的终端；新建超过上限返回 `429 TERMINAL_LIMIT`，接回原终端不另占名额。已退出的记录不占活跃名额，只短时保留，最多 12 条，用于返回尾部输出和退出状态。

## POST /v1/terminal/close

使用 `{ terminalId, resumeToken }` 显式结束终端。管理员凭据、来源和登录归属须匹配；成功时 `data` 为 `null`，已不存在的记录也按成功处理。连接主动关闭 WebSocket 本身不等于关闭终端。

## WebSocket /v1/streams/terminal

唯一流式入口为 `/v1/streams/terminal`。子协议按顺序提交 `keiko.terminal.v1`、`keiko.terminal.ticket.<ticket>`，服务端选择前者；票据和恢复凭据不得写入 URL、日志或浏览器持久存储。升级时重新核对管理员身份、工作目录与访问模式；无效、已用或过期票据返回 `401 TERMINAL_TICKET_INVALID`。同一终端同一时刻只有一条有效连接；新连接接入后旧连接不能继续输入或确认输出。Gateway 与 Web 资源须同步更新，不兼容旧终端消息格式。

- `output` 携带递增的 `seq` 和 `data`。在 `ready` 前也可能发送历史输出；客户端完成渲染后用 `{"type":"ack","seq":32}` 确认到该序号，确认既用于续传也用于流控。未确认输出到达上限时 Gateway 会暂停读取，异常脱连后恢复读取。
- Gateway 在内存中保留最近 256 KiB（UTF-8 长度、最多 1024 块）输出。恢复位置早于缓冲时先发送 `gap`，其中 `afterSeq` 为随后第一条保留输出的前一序号。客户端显示输出缺口；全屏程序可能需要重绘。
- `ready` 表示历史输出已发出且连接可接受输入。客户端收到后以 `{"type":"attached"}` 确认接入，结束本轮保留窗口。客户端输入为二进制帧，每帧最多 16 KiB；`{"type":"resize","cols":100,"rows":28}` 同步网格，`{"type":"probe","id":1}` 请求对应 `pong` 以探测页面恢复后的旧连接。
- `exit` 携带退出 `code` 和可选的 `signal`；`error` 携带可分类的 `code` 与提示 `message`。两者都结束当前连接，接收退出状态不会启动新 Shell。
- Gateway 每 10 秒发送 WebSocket Ping，连续 3 次未应答判定断线；授权和维护状态独立复核。`terminal.lifecycle` 日志记录会话与连接标识、时长和原因，不记录票据、输入或输出。
