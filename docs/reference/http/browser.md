# 托管浏览器 HTTP、SSE 与 WebSocket

`GET /v1/gateway/status` 中的 `managed-browser` 表示实例提供本接口。Chrome 能否启动由环境探测报告。以下路径均相对于 `gateway.basePath`。

| 端点 | 权限 | 请求与结果 |
| --- | --- | --- |
| `GET /v1/browser/status` | `browser:view` | 读取当前快照（含默认浏览器选择）。 |
| `POST /v1/browser/detect` | `browser:view` | 重新检测 Gateway 宿主浏览器可用性，返回当前快照。 |
| `PUT /v1/browser/selection` | 观看 + 操作 | 提交 `{ browserId }`，在未运行态在线切换并持久化默认浏览器，返回当前快照。 |
| `POST /v1/browser/install` | 观看 + 操作 | 可选提交 `{ source?: "china" \| "global" }`，在具备非交互 `sudo -n` 的 Linux APT 宿主上一次探测并标准安装 Chrome（`/opt/google/chrome` 及全部依赖）、Selkies（`/usr/local/bin/selkies`）或缺失系统包。无缺失时直接返回空闲快照，否则进入 `installing` 或 `downloading`，总进度通过 `/v1/browser/events` 推送。 |
| `POST /v1/browser/install/cancel` | 观看 + 操作 | 无请求体。取消进行中的内置浏览器安装并清理暂存目录，返回当前快照。 |
| `DELETE /v1/browser/install` | 观看 + 操作 | 无请求体。在未运行态卸载内置托管浏览器（保留持久 Profile）并重新探测，返回当前快照。 |
| `POST /v1/browser/open` | 观看 + 操作 | 可选提交 `{ viewport?: { width, height } }`（省略时默认 `1280×800`，服务端按 `320×240`～`1920×1200` 等比缩放并对齐偶数像素；非正数或多余字段返回 400）。按当前选择检查隔离能力，再启动 Selkies 原生 Wayland 合成器与共享浏览器并核实本次限制，并发请求复用同一次启动，返回当前快照。 |
| `POST /v1/browser/stop` | 观看 + 操作 | 无请求体。按“先浏览器、后合成器”顺序停止当前托管浏览器代际，返回当前快照。 |
| `GET /v1/browser/events` | `browser:view` | 兼容保留的状态 SSE；新客户端推荐通过控制面 WebSocket（`/v1/streams/events` 的 `browser.status` 频道）订阅。 |
| `POST /v1/browser/takeover` | 观看 + 操作 | 提交 `{ clientId, force? }`，返回 `{ leaseEpoch }`。仅显式的 `force: true` 可抢占。 |
| `POST /v1/browser/release` | 观看 + 操作 | 提交 `{ clientId, leaseEpoch }`，返回当前快照。 |
| `POST /v1/browser/tickets` | 按模式 | 观看提交 `{ purpose: "stream", clientId, mode: "view", codec? }`，接管提交 `{ purpose: "stream", clientId, mode: "control", leaseEpoch, codec? }`，并要求两项权限及当前租约。`codec` 可以省略或填写 `"h264"`，其他值返回 HTTP 400。成功时返回 `{ ticket, purpose: "stream", mode, codec: "h264", expiresAt }`。 |
| `GET /v1/streams/browser/media` | 一次性票据 | 单路画面与控制 WebSocket（下行二进制 H.264 帧 + JSON 事件，上行帧确认与控制输入）；保留旧路径 `/v1/browser/stream` 向后兼容。 |

管理请求成功时返回 HTTP 200 和 Gateway 统一 JSON 包络。HTTP 和 SSE 使用 Bearer 认证。表中的观看和操作分别对应 `browser:view` 和 `browser:operate`。`clientId` 是单个 Web 页面的随机标识，允许 8–128 个 ASCII 字母、数字、下划线或短横线。

## 状态与连接

快照包含 `status`、`videoBackend`（固定为 `selkies`）、`environment`、`selection`、`owner`、`page`、`viewerCount` 和 `install`。HTTP 与 SSE 均须明确后端。缺失或未知后端的快照会被工作台拒绝。状态为 `unavailable`、`stopped`、`starting`、`running`、`stopping` 或 `error`。`environment.browsers` 列出宿主机已探测到的兼容浏览器候选（含 `managed: true` 标记的内置托管 Chrome，均不含路径）；`environment.selkies` 返回 `{ version, maxBitrateKbps }`（只读的版本与总出口预算）；Linux 探测到缺失共享库时会在 `environment.missingLibraries` 中返回脱敏后的 `.so` 库名并在 `issues` 加入 `missing-shared-libraries`；`selection` 返回当前生效的 `{ browserId }`；`install` 报告内置托管浏览器的安装状态（`idle` / `downloading` / `verifying` / `extracting` / `installing` / `failed`）、当前下载源、锁定版本与实时进度。页面视图 `page` 提供 `{ epoch, viewport }`（原生浏览器模式下标签栏、地址栏与对话框全部在远端 Chrome 画面内直接呈现）。首次探测前 `environment` 为 `null`。环境诊断不含宿主文件路径。

HTTP 与 SSE 快照中的可选字段 `supportsTextReplacement` 表示是否支持在一条 `text` 动作中先退格再写入。仅当该字段为 `true` 时，工作台才发送组字预览和 `deleteBefore`。旧 Gateway 省略此字段时，工作台只发送确认后的文本。

以下字段为增量诊断，HTTP 与 SSE 共用同一快照，旧服务可以省略。缺失字段绝不作为限制已生效或依赖完整的依据。

| 字段 | 证据与边界 |
| --- | --- |
| `environment.host` | Linux 探测时的 `sampledAt`（主机 UTC 读数）、`language`、`timeZone`、`chineseFonts`、`trustStore`；不查询网络。`rejected` 仅含未入选候选的固定 ID、原因和可选缺库名。未取得版本时，`environment.host.rejected[]` 与 `environment.selkies` 可用 `versionFailure` 区分 `timeout`（超时）、`empty`（无输出）和 `failed`（命令执行或版本识别失败）。 |
| `environment.browsers[].libraries` | `checked` 仅代表本次 ldd 未见缺失；`missing` 为明确缺失；`unknown` 表示无法检查。`browser-probe-failed` / `selkies-probe-failed` 区分未获版本和未安装；`browser-selection-unavailable` 表示未自动改选。 |
| `runtime` | 仅在 `running` 且完成验证时有值。`source`（system/managed/custom）和 `product` 取启动候选，`version` 取进程握手。`language` 是启动环境；`profile` 是 created/reused；`sandbox` 是 disabled/unconfirmed。`compositing` 是 hardware/software/unknown。`wayland: ready` 代表合成器就绪；`video` 为 waiting/first-frame/failed，首次订阅后 10 秒未收到视频包或流提前中断为失败；迟到的首帧可以修正。它不代表客户端已解码。 |
| `restrictions` | `unconfirmed` 未确认、`unsupported` 不支持、`verified` 本代已确认。离线检测不产生 verified；已有验证能力时允许尝试启动，验证失败则回收。策略失效立即撤销流、票据和租约。 |
| `lifecycle` | 本次 Gateway 的停止摘要。`reason` 区分 manual、idle、gateway、browser-interrupted、selkies-interrupted、startup-failed、profile-blocked、policy-lost。`cleanup` 为 pending/complete/failed/unconfirmed，`profile` 为 retained/unknown。`canRestart` 只说明回收条件，不代替环境、权限和本次策略检查。新实例就绪后清空。 |

Linux x64 宿主未接入实例级原生限制验证器时，`environment.issues` 在安装前后都报告 `browser-restriction-verifier-unavailable`。这只说明 Gateway 没有验证能力，不能据此判断主机是否存在策略文件。默认 Gateway 仅验证锁定版内置 Chrome。`browser-policy-isolation-unavailable` 表示无法提供进程级隔离；`browser-policy-conflict` 表示存在冲突的机器配置；`browser-policy-verification-failed` 表示本次启动未通过限制核验。这些情况下 `POST /v1/browser/open` 返回 `BROWSER_NOT_AVAILABLE`。未释放的资源会阻止新实例；`POST /v1/browser/stop` 可重试回收。恢复使用相同的打开和接管接口，重新签发租约，无恢复网址或原始调试命令参数。Gateway 退出时只向尚未断开的订阅发送停止状态，不持久化事件历史。

`install.pending` 表示待安装的步骤，`install.component` 标识当前或失败的步骤（`dependencies` / `chrome` / `selkies`）。`install.targetBytes` 为所需下载总量（仅补齐系统依赖时为 `null`）；`install.managed` 表示存在由 Keiko 登记的标准安装或历史私有残留。取消或失败后保留已完成的步骤，重试时重新探测。卸载移除 Keiko 登记标准安装的 `google-chrome-stable`、`/usr/local/bin/selkies` 与历史私有残留，保留宿主机原有预装程序、公共系统包与 Profile。

当 `environment.videoCodecs` 包含 `"h264"` 时可以尝试连接画面。宿主平台缺少采集实现时，`issues` 包含 `video-capture-unavailable`；Selkies 探测错误包括 `selkies-not-found`、`selkies-version-unsupported` 和 `selkies-start-failed`。运行中媒体进程失败时报告 `video-capture-failed`，回收该代托管浏览器。

SSE 在连接后发出 `event: state`，`data` 为当前全量快照，空闲时发心跳注释。重连读取新的快照。状态订阅、只读观看连接、视频帧确认、纯鼠标悬停移动、幂等重复接管、释放控制与未使用票据均不计入浏览器有效操作；托管浏览器固定在连续 10 分钟未进行有效操作（新授予控制租约、点击/拖动、滚轮、键盘、文本/剪贴板或实际变更尺寸的视口调整）后静默自动关闭并保留持久 Profile（`lifecycle.reason` 为 `idle`）。

签发和升级均要求精确的 HTTP(S) Origin。默认允许 Gateway 监听端口的 HTTP 回环来源。开发模式且 Gateway 仅监听回环时，也允许 Vite 默认端口 `16270` 的 HTTP 回环来源（`localhost`、`127.0.0.1`、`[::1]`）。其他跨端口或反向代理来源需显式配置。票据有效期 30 秒，绑定当前实例、浏览器代际、来源、模式、签发者凭据及客户端 ID。控制票据还绑定当前租约代际。升级请求的 `Sec-WebSocket-Protocol` 依次包含 `keiko-browser.v1` 与 `ticket.<ticket>`，服务端只协商前者。

## 二进制画面帧与带宽控制

- 服务端经由 `/v1/browser/stream` 下发二进制帧：
  - 首字节 `0x04` 为 H.264 视频帧，带 16 字节大端头（`type(1) + flags(1) + frameId(2) + pageEpoch(4) + width(2) + height(2) + stripeY(2) + reserved(2)`）+ 原始 H.264 Annex-B 载荷（单帧上限 2 MiB）。`flags` 高 4 位为编码 ID（`1` = H.264），低 4 位为关键帧标记（`1` = Keyframe，`0` = Delta）。
  - 首字节 `0x07` 为 Selkies 原生拥塞控制的链路测速填充包，客户端无需解码。
- 观看与控制连接均可发送 UTF-8 JSON `{ type: "ack", frameId, heldMs? }` 上报渲染帧确认，由 Gateway 转为 `CLIENT_FRAME_ACK` 交给 Selkies 原生拥塞控制。工作台仅在提交画布后确认，`heldMs` 从客户端接收计至提交画布，提交后立即尝试回传；上行积压时跳过本次确认，不在恢复后补发。控制连接发送缓冲达 16 KiB 时优先为输入保留空间，只读连接在 32 KiB 时暂停确认。
- Gateway 下发只读的 `{ type: "stats", targetBitrateKbps, maxBitrateKbps, viewerCount, diagnostics? }` 文本事件。`maxBitrateKbps` 是含协议预留的总出口预算（5000 kbps），`targetBitrateKbps` 是按当前观看数分配的单路编码上限（`min(2000, floor(4400 / viewerCount))`，1～8 人），不是瞬时接收码率。
- `diagnostics` 只属于当前连接，约每秒一次；初始带宽通知、人数变化或旧版本可能不带该字段。Gateway 发送缓冲高于 32 KiB 时延后采样下发，保留期间的缓冲峰值。所有计数均为非负整数，耗时以毫秒计，无样本时为 `null`。

| 诊断字段 | 含义 |
| --- | --- |
| `frameAckMs` | 采样区间内最后一个匹配确认的往返时间，从 Gateway 投递到收到画布提交确认。 |
| `transportMs` | 上述时间减去客户端 `heldMs`，最低为 0；未提供持帧时间时为空，包含代理和排队时间。 |
| `pendingFrames` | 尚在跟踪的帧号数，最多 128 个；按发送顺序处理合并绘制以及 16 位帧号回绕。 |
| `bufferedBytes` | 本区间观察到的 Gateway 发送缓冲峰值，单位字节。 |
| `inputQueueMs` | 当前控制连接从入队到出队复核通过的最大等待与仍排队最老输入的等待取大值；合并从首项计时，只读连接始终为空。 |
| `writerCheckMs` | 可选，仅当前控制连接。单次写权限复核耗时峰值，含凭据、权限和维护状态检查；出队复核与排队时间重叠。 |
| `eventLoopLagMs` | 可选，仅当前控制连接。Gateway 事件循环采样的最大间隔扣除 20 ms 采样周期，最低为 0，反映整个进程的调度延迟。 |
| `droppedFrames`、`keyframeWaits` | Gateway 对该连接累计的丢帧数与进入等待关键帧的次数，按画面条带独立恢复。 |

## 控制通道与人工输入

- 接管连接可发送 UTF-8 JSON `{ pageEpoch, action }`，单条消息限 32 KiB。输入为枚举化的原生 Wayland 交互动作：`pointer`、`wheel`、`key`、`text`（中文 IME 提交与纯文本输入）、`clipboard-write`（写入远端纯文本剪贴板）、`copy`（触发远端复制并回读剪贴板）和 `resize`（`{ kind: "resize", width, height }`，范围 `320×240`～`1920×1200`），定义见 [Protocol](../../../packages/protocol/src/gateway/browser.ts)。
- `text` 动作格式为 `{ kind: "text", text: string, deleteBefore?: number }`。`text` 必填，UTF-8 上限为 8 KiB，可含换行和制表符。`deleteBefore` 为 1～64 的整数，表示在当前插入点按退格键的次数，省略时直接写入。仅带 `deleteBefore` 时可用空串取消预览。`clipboard-write` 不接受此字段。
- 例如，将 `wo` 替换成 `我` 时发送 `{ "kind": "text", "deleteBefore": 2, "text": "我" }`。Gateway 将整条动作作为一个队列项复核租约和 `pageEpoch`，再按顺序发送退格和文本指令。网页会收到普通编辑事件。若中途断线，已发出的指令无法回滚，Gateway 不会重放已部分投递的批次。
- 工作台仅在控制连接本地发送缓冲达到 32 KiB 时暂存尚未发送的输入，最多 16 项，每 8 ms 检查，最长从首项起算 160 ms。队列保持顺序，允许合并相邻的同类滚轮或移动。过期或溢出时清空并关闭本连接；已发送、服务端拒绝和旧连接的输入都不会自动重放。
- `pointer` 仍按单点发送。Gateway 只合并同一控制连接、视口代际、按键掩码与修饰键下相邻的待处理 `move`。悬停只留末点；拖动按序保留每批最多 16 个点，超限时优先精简直线中间点，再按序翻译为 Selkies `m` 指令。常规输入队列上限为 24 项（含执行中），满载时优先淘汰悬停，`up` 可额外使用一个队尾位置，不插队。
- 连续 `wheel` 在队尾累加位移并经 Selkies `sf`/`sfe` 投递；按住的键盘按键由 Gateway 每 100 ms 维持 `kh` 心跳，失去租约或断线时自动下发 `kr` 与松键复位。`resize` 在队尾保留最新尺寸，由 Gateway 通过私有 Unix socket 向 Selkies 原生 Wayland 合成器下发 `r,<W>x<H>`，成功后更新 `page.viewport` 并推进 `page.epoch`（同时通过 SSE 广播），使旧坐标输入自然失效。
- 观看连接发送非 `ack` 业务消息、提交二进制或超限畸形输入时，服务端关闭连接。客户端可收到服务端下发的文本 JSON 事件：`{ type: "error", code }`、`{ type: "cursor", cursor }`（仅控制连接可接收的 Selkies 原生 PNG 光标位图 `{ pngBase64, width, height, hotX, hotY, handle }`，尺寸上限 128 px）、`{ type: "clipboard", text }`（仅控制连接可接收的纯文本剪贴板，限 8 KiB，自动过滤图片与敏感标记）与 `{ type: "stats", ... }`。
- 同一租约只允许一个写连接。控制连接断开后有 10 秒重连宽限，重连须重新取票据。抢占时收回旧连接并等待已分发的输入收口。权限变更后实时校验控制动作，连接也会定期复核；主动退出会清理该凭据的租约、流和未使用票据。

错误见[数字错误码字典](./errors.md)。
