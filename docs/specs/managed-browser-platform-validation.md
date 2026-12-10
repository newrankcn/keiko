# 托管浏览器一期平台验证

macOS Apple Silicon 的 Gateway 托管浏览器已通过本机工作台联测；Linux x64（Ubuntu 24.04 LTS amd64 等）已接入有头托管（私有 `Xvfb` + 默认持久 Profile）与单测验证，尚待目标 Linux/LXC 实机验收；Windows 启动入口当前返回 `platform-unverified`。配置与反代说明见[托管浏览器使用指南](../managed-browser.md)。

## 运行单机探针

在已安装 Chrome 的目标机器、仓库根目录，用运行 Keiko 的同一非特权账号执行：

```sh
node apps/gateway/scripts/probe-browser-cdp.mjs
```

需要 Node.js 24.18.0 或以上。探针可接收一个 Chrome 可执行文件绝对路径；只验证该程序，不替代产品的安装发现逻辑。它使用本机回环上的固定测试页面和新建临时 Profile，启动 Headed Chrome，通过私有管道验证画面及输入，不连接现有 Chrome、不访问真实业务站点、不禁用浏览器沙箱。完成后等待受管 Chrome 退出，关闭回环测试服务并清理临时目录；退出未经确认时保留该目录供诊断。不要将探针跟踪的进程组与日常浏览器混用。

探针覆盖首次 JPEG 帧、按钮点击后画面更新、CDP 键盘、滚轮、中文与纯文本写入、网页脚本对话框、第二标签出帧、Profile 重启保留 `localStorage`、优雅退出，以及 Unix 的进程组退出检查。它**不覆盖**真实系统输入法编排、不测 Gateway/反代/Web 端到端延迟，不把 Chromium 启动成功等同于沙箱或完整进程树验收。

如已构建当前工作树的 Protocol 和 Gateway，可增加 `--gateway-session` 验证实际共享页面服务，不会启动 Gateway：

```sh
node apps/gateway/scripts/probe-browser-cdp.mjs --gateway-session
```

此模式额外验证授权观看、只读限制、页面代际、手动导航、抢占清理以及新开和切回标签后的画面。macOS 上触发 `prompt` 的点击会等待对话框关闭。当前接管者可以通过独立的回复位置提交结果。抢占时，Gateway 先取消阻塞旧输入的对话框，再等待已派发命令结束。

## Gateway 与工作台联测

- 回环集成测试在根路径和 `/tools/keiko` 建立真实 HTTP、SSE 和 WebSocket 连接，以模拟 CDP 验证同一 JPEG 的分发、Origin 校验、票据重放与跨实例拒绝、只读限制、旧页面输入拒绝、撤权和退出断开。慢连接的积压与隔离由画面分发单测验证。
- macOS 联测使用临时数据根、编译后的 Gateway 和工作台、两个独立账号及本机固定测试页。两端从工作台登录并显示相同网页，操作员从面板申请接管。浮窗、右侧栏、放大视图及切换 Keiko 会话时保留同一个 Canvas 和画面连接。三种布局及工作台 CSS 缩放下的点击都到达原网页按钮。
- 普通按键、Chromium 组合输入、纯文本粘贴、滚轮、网页 `prompt`、静态画面恢复和标签切换均经工作台验证。客户端的组合输入和粘贴事件由 Chromium 测试驱动触发。
- 通过正式入口关闭并重开 Chrome 后，独立 Profile 仍保留测试站点的持久 Cookie。手动停止和 Gateway drain 后，受管进程组均已退出，Profile 占用记录已清除。

## 首批组合和当前结果

| 平台与运行方式 | 当前结果 | 尚需验证 |
| --- | --- | --- |
| macOS Apple Silicon，登录用户的 Aqua 会话 | macOS 27.2.1、Chrome 158.0.8127.108。标准安装发现、无效覆盖拒绝、生产启动与回收、单机探针和工作台联测已通过。单机探针的本地点击到新帧样本为 10–29 ms。 | 原生桌面启动宿主、系统中文输入法候选与剪贴板、宿主异常退出、代理和弱网下的端到端延迟、带宽与可读性。 |
| Windows 11 x64，登录用户桌面 | 待实机。探针尝试通过标准 I/O 槽位 3、4 建立 CDP 管道，并检查根进程退出。 | 验证安装发现、私有管道句柄继承、Profile ACL 和进程树回收（含桌面宿主 Job 环境），并核对非交互会话的拒绝诊断。 |
| Ubuntu 24.04 LTS amd64，普通账号 | 已接入宿主发现、私有 `Xvfb`（`-displayfd` + `0600` Xauthority）、有头启动、默认持久 Profile 及双进程组回收，单测已通过；待目标 LXC 实机验证。 | 在目标 LXC 中用运行 Keiko 的普通账号执行 `xvfb-run -a node apps/gateway/scripts/probe-browser-cdp.mjs --gateway-session` 及正式 Gateway 联测，验证 Chrome 沙箱、私有 `Xvfb`、持久 Cookie/登录态保留和 Nginx 反向代理隔离。 |

在 Windows 和 Ubuntu 上记录系统版本、CPU 架构、Chrome 版本、启动方式和图形会话。平台探针通过后，继续对应的 Gateway 启动监管与工作台联测。
