# 托管浏览器 HTTP、SSE 与 WebSocket

`GET /v1/gateway/status` 中的 `managed-browser` 表示实例提供本接口。Chrome 能否启动由环境探测报告。以下路径均相对于 `gateway.basePath`。

| 端点 | 权限 | 请求与结果 |
| --- | --- | --- |
| `GET /v1/browser/status` | `browser:view` | 读取当前快照（含默认浏览器选择与当前激活模式）。 |
| `POST /v1/browser/detect` | `browser:view` | 重新检测 Gateway 宿主浏览器与远程调试可用性，返回当前快照。 |
| `PUT /v1/browser/selection` | 观看 + 操作 | 提交 `{ browserId?, mode? }`，在未运行态在线切换并持久化默认浏览器与接入模式（`attach` / `managed`），返回当前快照。 |
| `POST /v1/browser/open` | 观看 + 操作 | 无请求体。按当前选择直连或启动共享浏览器，并发请求复用同一次初始化，返回当前快照。 |
| `POST /v1/browser/stop` | 观看 + 操作 | 无请求体。托管模式停止浏览器进程，直连模式仅断开调试连接（不关闭宿主浏览器），返回当前快照。 |
| `GET /v1/browser/events` | `browser:view` | SSE 订阅状态。 |
| `POST /v1/browser/takeover` | 观看 + 操作 | 提交 `{ clientId, force? }`，返回 `{ leaseEpoch }`。仅显式的 `force: true` 可抢占。 |
| `POST /v1/browser/release` | 观看 + 操作 | 提交 `{ clientId, leaseEpoch }`，返回当前快照。 |
| `POST /v1/browser/tickets` | 按模式 | 观看提交 `{ clientId, mode: "view" }`；接管提交 `{ clientId, mode: "control", leaseEpoch }`，并要求两项权限及当前租约。返回 `{ ticket, mode, expiresAt }`。 |
| `GET /v1/browser/stream` | 一次性票据 | WebSocket 升级。 |

管理请求成功时返回 HTTP 200 和 Gateway 统一 JSON 包络。HTTP 和 SSE 使用 Bearer 认证。表中的观看和操作分别对应 `browser:view` 和 `browser:operate`。`clientId` 是单个 Web 页面的随机标识，允许 8–128 个 ASCII 字母、数字、下划线或短横线。

## 状态与连接

快照包含 `status`、`environment`、`selection`、`activeMode`、`owner`、`page` 和 `viewerCount`。状态为 `unavailable`、`stopped`、`starting`、`running`、`stopping` 或 `error`。`environment.browsers` 列出宿主机已探测到的兼容浏览器候选（不含路径或调试端口）；`selection` 返回当前生效的 `{ browserId, mode }`，`activeMode` 返回运行中实例的实际模式（`attach` / `managed` / `null`）。页面视图提供 `epoch`、活跃标签 ID、标签及网址、CSS viewport、网页对话框，以及活跃页的 `loading`、`canGoBack` 和 `canGoForward` 状态。首次探测前 `environment` 为 `null`。环境诊断不含宿主文件路径。

SSE 在连接后发出 `event: state`，`data` 为当前全量快照，空闲时发心跳注释。重连读取新的快照。状态订阅不计入浏览器活跃时间。

签发和升级均要求精确的 HTTP(S) Origin。默认允许 Gateway 监听端口的 HTTP 回环来源。开发模式且 Gateway 仅监听回环时，也允许 Vite 默认端口 `16270` 的 HTTP 回环来源（`localhost`、`127.0.0.1`、`[::1]`）。其他跨端口或反向代理来源需显式配置。票据有效期 30 秒，绑定当前实例、浏览器代际、来源、模式、签发者凭据及客户端 ID。控制票据还绑定当前租约代际。升级请求的 `Sec-WebSocket-Protocol` 依次包含 `keiko-browser.v1` 与 `ticket.<ticket>`，服务端只协商前者。

## 画面与人工输入

- 服务端以二进制消息广播同一页的 JPEG。包头由 1 字节版本号（1）、4 字节页面代际、4 字节帧序号和各 2 字节的视口宽高组成，整数为大端，后接 JPEG。
- 接管连接可发送 UTF-8 JSON `{ pageEpoch, action }`，单条消息限 32 KiB。输入为枚举化的键鼠、滚轮、纯文本、手动 HTTP(S) 导航、历史后退/前进、刷新/停止加载、标签新建/切换/关闭和网页对话框动作，定义见 [Protocol](../../../packages/protocol/src/gateway/browser.ts)。
- 观看连接发业务消息、提交畸形或超限输入时，服务端关闭连接。合法格式的输入若被页面代际或租约拒绝，连接可收到 `{ type: "error", code }`。
- 同一租约只允许一个写连接。控制连接断开后有 10 秒重连宽限，重连须重新取票据。抢占时收回旧连接并等待已分发的输入收口。权限变更后实时校验控制动作，连接也会定期复核；主动退出会清理该凭据的租约、流和未使用票据。

错误见[数字错误码字典](./errors.md)。
