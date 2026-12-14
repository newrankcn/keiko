# 托管浏览器 HTTP、SSE、WebSocket 与 WebRTC

`GET /v1/gateway/status` 中的 `managed-browser` 表示实例提供本接口。Chrome 能否启动由环境探测报告。以下路径均相对于 `gateway.basePath`。

| 端点 | 权限 | 请求与结果 |
| --- | --- | --- |
| `GET /v1/browser/status` | `browser:view` | 读取当前快照（含默认浏览器选择）。 |
| `POST /v1/browser/detect` | `browser:view` | 重新检测 Gateway 宿主浏览器可用性，返回当前快照。 |
| `PUT /v1/browser/selection` | 观看 + 操作 | 提交 `{ browserId }`，在未运行态在线切换并持久化默认浏览器，返回当前快照。 |
| `POST /v1/browser/install` | 观看 + 操作 | 可选提交 `{ source?: "china" \| "global" }`，异步下载、SHA-256 校验并解压锁定版本的内置托管 Chrome；立即返回进入 `downloading` 的当前快照，后续进度通过 `/v1/browser/events` 推送。 |
| `POST /v1/browser/install/cancel` | 观看 + 操作 | 无请求体。取消进行中的内置浏览器安装并清理暂存目录，返回当前快照。 |
| `DELETE /v1/browser/install` | 观看 + 操作 | 无请求体。在未运行态卸载内置托管浏览器（保留持久 Profile）并重新探测，返回当前快照。 |
| `POST /v1/browser/open` | 观看 + 操作 | 无请求体。按当前选择启动独立托管浏览器，并发请求复用同一次启动，返回当前快照。 |
| `POST /v1/browser/stop` | 观看 + 操作 | 无请求体。停止当前托管浏览器进程，返回当前快照。 |
| `GET /v1/browser/events` | `browser:view` | SSE 订阅状态。 |
| `POST /v1/browser/takeover` | 观看 + 操作 | 提交 `{ clientId, force? }`，返回 `{ leaseEpoch }`。仅显式的 `force: true` 可抢占。 |
| `POST /v1/browser/release` | 观看 + 操作 | 提交 `{ clientId, leaseEpoch }`，返回当前快照。 |
| `POST /v1/browser/tickets` | 按模式 | 观看提交 `{ purpose: "stream", clientId, mode: "view", codec? }`，接管提交 `{ purpose: "stream", clientId, mode: "control", leaseEpoch, codec? }`，并要求两项权限及当前租约。`codec` 可以省略或填写 `"h264"`，其他值返回 HTTP 400。成功时返回 `{ ticket, purpose, mode, codec: "h264", expiresAt }`。信令取票见下文。 |
| `GET /v1/browser/stream` | 一次性票据 | 观看或控制 WebSocket。FFmpeg 后端同时发送 H.264 二进制画面。 |
| `GET /v1/browser/webrtc/signaling` | 专用一次性票据 | Selkies 只读媒体信令 WebSocket。依赖已建立的同页面观看或控制连接。 |

管理请求成功时返回 HTTP 200 和 Gateway 统一 JSON 包络。HTTP 和 SSE 使用 Bearer 认证。表中的观看和操作分别对应 `browser:view` 和 `browser:operate`。`clientId` 是单个 Web 页面的随机标识，允许 8–128 个 ASCII 字母、数字、下划线或短横线。

## 状态与连接

快照包含 `status`、`videoBackend`（默认 `selkies`，手动回滚为 `ffmpeg`）、`environment`、`selection`、`owner`、`page`、`viewerCount` 和 `install`。HTTP 与 SSE 均须明确后端。缺失或未知后端的快照会被工作台拒绝。状态为 `unavailable`、`stopped`、`starting`、`running`、`stopping` 或 `error`。`environment.browsers` 列出宿主机已探测到的兼容浏览器候选（含 `managed: true` 标记的内置托管 Chrome，均不含路径）；Linux 探测到缺失共享库时会在 `environment.missingLibraries` 中返回脱敏后的 `.so` 库名并在 `issues` 加入 `missing-shared-libraries`；`selection` 返回当前生效的 `{ browserId }`；`install` 报告内置托管浏览器的安装状态（`idle` / `downloading` / `verifying` / `extracting` / `failed`）、当前下载源、锁定版本与实时进度。页面视图提供 `epoch`、活跃标签 ID、标签及网址、CSS viewport、网页对话框，以及活跃页的 `loading`、`canGoBack` 和 `canGoForward` 状态。首次探测前 `environment` 为 `null`。环境诊断不含宿主文件路径。

当 `environment.videoCodecs` 包含 `"h264"` 时可以尝试采集。缺少私有 Xvfb、缺少支持 x11grab 和 libx264 的 FFmpeg、宿主平台缺少采集实现时，`issues` 分别包含 `virtual-display-missing`、`video-encoder-missing`、`video-capture-unavailable`。FFmpeg 运行中采集失败会关闭画面连接，保留浏览器进程，快照中 `videoCodecs` 变为空数组并报告 `video-capture-failed`。此时接管和申请票据返回 `BROWSER_NOT_AVAILABLE`，仍可释放租约和停止浏览器。

SSE 在连接后发出 `event: state`，`data` 为当前全量快照，空闲时发心跳注释。重连读取新的快照。状态订阅不计入浏览器活跃时间。

签发和升级均要求精确的 HTTP(S) Origin。默认允许 Gateway 监听端口的 HTTP 回环来源。开发模式且 Gateway 仅监听回环时，也允许 Vite 默认端口 `16270` 的 HTTP 回环来源（`localhost`、`127.0.0.1`、`[::1]`）。其他跨端口或反向代理来源需显式配置。票据有效期 30 秒，绑定当前实例、浏览器代际、来源、模式、签发者凭据及客户端 ID。控制票据还绑定当前租约代际。升级请求的 `Sec-WebSocket-Protocol` 依次包含 `keiko-browser.v1` 与 `ticket.<ticket>`，服务端只协商前者。

## WebRTC 信令

- Selkies 探测在 `environment.selkies` 返回 `{ version, udpPort, publicPort }`。未识别版本或无法计算内网端口时相应字段为 `null`。错误包括 `selkies-public-ip-missing`、`selkies-not-found`、`selkies-version-unsupported`、`selkies-udp-port-invalid`、`selkies-udp-port-in-use`、`selkies-udp-bind-failed` 和 `selkies-start-failed`。运行中媒体进程失败时报告 `video-capture-failed`，回收该代托管浏览器。
- 先建立 `/v1/browser/stream`，再向 `/v1/browser/tickets` 提交 `{ clientId, mode: "view", purpose: "signaling" }`。响应的 `purpose` 必须为 `"signaling"`。用新票据升级 `/v1/browser/webrtc/signaling`，两种用途的票据不可互换。每个原连接最多绑定一个媒体连接，不额外计入 `viewerCount`。
- 服务端发送 `{ type: "offer", sdp }`，客户端回复 `{ type: "answer", sdp }`。增量候选使用 `{ type: "ice", ice: { candidate, sdpMid?, sdpMLineIndex?, usernameFragment? } }`。SDP 内的服务端候选和增量候选均映射到公开的 UDP 入口。客户端消息仅允许文本，最大 32 KiB。禁止发送 Selkies 原生握手、管理命令或桌面输入。
- 媒体角色始终为严格只读 viewer。原连接断开、抢占、注销、权限失效或无可展示页时撤销相应连接的媒体令牌。撤权更新失败会终止媒体进程。重新连接需再次申请信令票据。浏览器播放通过 WebRTC 传输，`/stream` 继续处理光标、控制输入与主动复制。

## 画面与人工输入

- 仅 FFmpeg 后端在 `/stream` 发送 H.264 二进制消息。画面包络版本为 v2，WebSocket 握手子协议仍为 `keiko-browser.v1`。
- 每条消息的 14 字节头按大端序依次写入版本号（1 字节，固定为 2）、标志（1 字节，最低位标识关键帧，其余位为 0）、页面代际和帧序号（各 4 字节）、CSS 视口宽高（各 2 字节）。随后是单个 Annex-B 访问单元，最大 2 MiB。关键帧前置 SPS 和 PPS。客户端遇到未知版本或非法帧头会关闭画面连接。
- 接管连接可发送 UTF-8 JSON `{ pageEpoch, action }`，单条消息限 32 KiB。输入为枚举化的键鼠、滚轮、纯文本、主动复制（`copy`）、手动 HTTP(S) 导航、历史后退/前进、刷新/停止加载、标签新建/切换/关闭和网页对话框动作，定义见 [Protocol](../../../packages/protocol/src/gateway/browser.ts)。高频 `wheel` 与 `pointer(move)` 在前后端均执行队尾合并，防止阻塞离散点击、按键或松手事件。
- 观看连接发业务消息、提交畸形或超限输入时，服务端关闭连接。控制连接可收到服务端下发的文本 JSON 事件：`{ type: "error", code }`、`{ type: "cursor", cursor }`（白名单 CSS 光标样式）与 `{ type: "clipboard", text }`（仅响应主动 `copy` 动作，限 8 KiB）。
- 同一租约只允许一个写连接。控制连接断开后有 10 秒重连宽限，重连须重新取票据。抢占时收回旧连接并等待已分发的输入收口。权限变更后实时校验控制动作，连接也会定期复核；主动退出会清理该凭据的租约、流和未使用票据。

错误见[数字错误码字典](./errors.md)。
