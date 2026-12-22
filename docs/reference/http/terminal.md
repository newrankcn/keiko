# 工作区终端

管理员在会话顶栏点击「工作区终端」，或按 **Ctrl + 反引号** 展开和收起底部面板。**Ctrl + Shift + 反引号** 新建标签。拖动上沿调整高度，双击上沿恢复默认高度。面板支持复制选区、粘贴、清屏和最大化。

终端在 **Gateway 所在主机** 上以服务账号运行。起始目录按会话工作目录（含工作树）、项目主目录、智能体默认目录的顺序选择。目录校验只决定起点，**不限制 Shell 后续能访问的路径**。命令由管理员直接输入，不经过模型或工具审批。仅向可信管理员开放该账号。

同一页面按智能体和起始目录保存标签。收起、切换标签或切换工作目录不会关闭 Shell；关闭标签、离开工作台、退出登录或 WebSocket 断开会释放对应终端。Shell 自行退出时标签保留输出和退出码。断线后按需新建终端，不自动重连或重放输入。

## POST /v1/terminal/tickets

仅在 Gateway 开启认证并提供 `workspace-terminal` 能力时可用。要求有效管理员 Bearer 和受信 `Origin`。与托管浏览器共用来源规则：直连使用当前端口的 HTTP 回环来源，开发模式支持默认 Vite 来源；反向代理的页面来源需在 `gateway.controlUi.allowedOrigins` 中明确列出。远程部署使用 HTTPS/WSS，代理保留基础路径、Origin、WebSocket 升级头和子协议头。

```json
{"agentId":"main","sessionId":"session-id","path":"/work/project","cols":100,"rows":28}
```

`path` 为宿主上的绝对目录。已有会话使用服务端保存的目录和权限偏好；草稿省略 `sessionId`，可提供 `permissionMode`。网格范围为 2–500 列、1–250 行。不接受启动命令、Shell 路径或环境变量。

成功时响应的 `data.ticket` 为 20 秒内有效的一次性票据。申请票据不会创建进程。每个 Gateway 最多同时保留 32 张待用票据和 12 个终端连接；超限返回 `429 TERMINAL_LIMIT`。

## WebSocket /v1/streams/terminal

统一流式前缀主路径为 `/v1/streams/terminal`（同时保留旧路径 `/v1/terminal/stream` 向后兼容）。子协议按顺序提交 `keiko.terminal.v1`、`keiko.terminal.ticket.<ticket>`，服务端选择前者。票据绑定申请来源，禁止放入 URL。升级时重新核对管理员身份、工作目录与访问模式；无效、已用或过期票据返回 `401 TERMINAL_TICKET_INVALID`。每个成功连接独占一个 PTY。

- 客户端输入为二进制帧，每帧最多 16 KiB；文本控制帧为 `{"type":"resize","cols":100,"rows":28}` 或 `{"type":"ack","length":32}`。
- 服务端发送 JSON 文本事件：`ready` 表示可以输入，`output` 携带 `data`，`exit` 携带 `code` 和可选的 `signal`，`error` 携带 `message`。
- 渲染完成后按 `data.length`（UTF-16 代码单元）确认输出；未确认输出过多时 Gateway 暂停读取，确认后恢复。
