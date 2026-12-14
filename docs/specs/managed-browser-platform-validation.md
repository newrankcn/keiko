# 托管浏览器一期平台验证

当前画面仅使用 **Selkies 2.3.0 原生 Wayland + WebSockets（H.264 / WebCodecs）**（已移除 `Xvfb`、`FFmpeg` 与 WebRTC/UDP 路径）。Linux x64 原生 Wayland 合成器、WebSocket 视频推流、5 Mbps 总出口封顶自适应、动态视口缩放与提示条隐藏仍待目标 Linux/LXC 实机验收。macOS 暂无对应采集实现，Windows 启动入口当前返回 `platform-unverified`。配置与反代说明见[托管浏览器使用指南](../managed-browser.md)。

## Selkies 2.3.0 原生 Wayland WebSockets 验收清单

本地测试通过 Unix socket 上的模拟 Selkies（含 `wayland-0` 套接字就绪、`/api/health`、`/api/websockets` `0x04` 视频帧、`CLIENT_FRAME_ACK`、多人均分 5 Mbps 上限 `vb,<kbps>` 与动态 `r,<W>x<H>`）覆盖鉴权、帧打包与资源回收。下列实机结果尚待填写。

1. 在目标 Linux x64 / LXC 上以普通用户启动 Gateway。确认无需配置 `publicIp`、无需开放 UDP 端口、无需 `Xvfb` 或 `FFmpeg` 即可通过环境探测。确认启动时先创建 Selkies 原生 Wayland 合成器（`wayland-0`）再拉起 Chrome（`--ozone-platform=wayland --kiosk --disable-infobars --test-type=gpu`），停止、空闲回收和 Gateway 退出后按“先 Chrome 后 Selkies”顺序释放资源及进程。
2. 在外网通过纯 HTTPS/WSS 打开工作台。检查初始启动按面板尺寸初始化视口、顶部无 Chrome for Testing / `--no-sandbox` 提示条、WebCodecs H.264 画面及本地光标；展开「视频流」核对帧率、接收码率、单路上限与总硬顶（默认 5 Mbps）。拖动右侧栏宽度或切换「展开大视图」时确认远端分辨率平滑自适应且不中断连接、不闪黑，点击坐标在各种尺寸下均准确命中目标；切换为固定缩放倍率（如 100%）时确认不再改动远端分辨率。
3. 核对单人连续滚动时接收码率不超过 5 Mbps，两人同时观看时单路码率上限自动降半（合计仍不超过 5 Mbps），退出一人后自动恢复。切换网页、回复对话框及重新接管后确认输入落在正确页面。
4. 用两个账号同时观看并交接，确认只读者不能输入且调整自己侧栏宽度不会改动远端分辨率。移除一人的观看权限或退出登录，确认该客户端收不到新画面，另一客户端仍能观看。复测慢连接加入时的清晰度与操作体验。
5. 使用有明显刻度和细小文字的长页，录制同一客户端上滚轮事件标记与实际显示的首个对应画面。记录网络、机器和编码器信息，以逐帧时间差统计 P50、P95，辅以面板帧率和丢帧数。持续滚动 30 秒后停止，观察位置稳定与文字恢复清晰时间。网络 RTT 不能替代操作到画面显示的测量。

| 正常网络验收项 | 目标 |
| --- | --- |
| 端到端操作延迟 P50 / P95 | ≤ 120 ms / ≤ 200 ms |
| 滚动帧率 | 25～30 FPS |
| 停止滚动后位置稳定 | ≤ 300 ms |
| 静态画面恢复清晰 | ≤ 1 秒 |
| 连续滚动 30 秒 | 无持续积压或历史画面重放 |

## 运行单机探针

在已安装 Chrome 的目标机器、仓库根目录，用运行 Keiko 的同一非特权账号执行：

```sh
node apps/gateway/scripts/probe-browser-cdp.mjs
```

需要 Node.js 24.18.0 或以上。探针可接收一个 Chrome 可执行文件绝对路径；只验证该程序，不替代产品的安装发现逻辑。它使用本机回环上的固定测试页面和新建临时 Profile，启动 Headed Chrome，通过私有管道验证页面和输入，不连接现有 Chrome、不访问真实业务站点、不禁用浏览器沙箱。完成后等待受管 Chrome 退出，关闭回环测试服务并清理临时目录；退出未经确认时保留该目录供诊断。不要将探针跟踪的进程组与日常浏览器混用。

探针验证按钮点击后的页面状态、CDP 键盘、滚轮、中文与纯文本写入、网页脚本对话框、打开第二标签、Profile 重启保留 `localStorage`、优雅退出，以及 Unix 进程组退出。此模式需要可用的桌面环境，不采集画面，也不测工作台端到端延迟或真实系统输入法。

## Gateway 与工作台联测

- 回环集成测试在根路径和 `/tools/keiko` 建立真实 HTTP、SSE 和 WebSocket 连接，以模拟 CDP 和 Selkies 媒体验证初始视口、`resize` 控制动作、Origin 校验、票据重放与跨实例拒绝、只读限制、旧页面输入拒绝、撤权和退出断开。

### 历史 macOS 验证记录

以下结果来自早期版本，不能用于当前 Selkies 原生 Wayland 版本的画面验收。

- macOS 联测使用临时数据根、编译后的 Gateway 和工作台、两个独立账号及本机固定测试页。两端从工作台登录并显示相同网页，操作员从面板申请接管。浮窗、右侧栏、放大视图及切换 Keiko 会话时保留同一个视图和连接。三种布局及工作台 CSS 缩放下的点击都到达原网页按钮。
- 普通按键、Chromium 组合输入、纯文本粘贴、滚轮、网页 `prompt`、静态画面恢复和标签切换均经工作台验证。客户端的组合输入和粘贴事件由 Chromium 测试驱动触发。
- 通过正式入口关闭并重开 Chrome 后，独立 Profile 仍保留测试站点的持久 Cookie。手动停止和 Gateway drain 后，受管进程组均已退出，Profile 占用记录已清除。

## 首批组合和当前结果

| 平台与运行方式 | 当前结果 | 尚需验证 |
| --- | --- | --- |
| macOS Apple Silicon | 当前可探测浏览器，托管启动返回环境不可用。 | 如新增独立采集实现，需重新验证画面与输入。 |
| Windows 11 x64，登录用户桌面 | 待实机。探针尝试通过标准 I/O 槽位 3、4 建立 CDP 管道，并检查根进程退出。 | 验证安装发现、私有管道句柄继承、Profile ACL 和进程树回收（含桌面宿主 Job 环境），并核对非交互会话的拒绝诊断。 |
| Ubuntu 24.04 LTS amd64，普通账号 | 已接入宿主发现、Selkies 2.3.0 原生 Wayland（`--wayland=true --enable-resize=true`）、Chrome 原生 Wayland kiosk + 隐藏提示条、自适应视口、默认持久 Profile 及先浏览器后合成器回收；待目标 LXC 实机验证。 | 在目标 LXC 中用运行 Keiko 的普通账号实测 Selkies 原生 Wayland + Chrome `--ozone-platform=wayland --kiosk` 启动、动态 resize、无提示条渲染、持久 Cookie/登录态保留及 Nginx 反向代理隔离。 |

实机验收时记录系统版本、CPU 架构、Chrome 和 Selkies 版本、启动方式及图形会话。在 Linux Gateway 上分别验证直连和 HTTPS 反代的实际操作延迟。
