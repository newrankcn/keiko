# 浏览器使用指南

从工作台顶栏点击「浏览器」，或在右侧栏的新建标签页中选择「浏览器」。两处入口打开同一个右栏标签，窄屏时通过右侧抽屉显示。

- `browser:view` 可读取状态并观看共享网页，包括已经登录的网站。浏览器已运行时，进入标签就会连接已有画面。
- 同时持有 `browser:view` 与 `browser:operate` 可启停浏览器并申请接管。浏览器尚未运行时可选「启动并接管」。已有用户在操作时，交接须确认。接管后可点击、拖拽滑块、平滑滚动、输入（含 Mac 访问 Linux 容器自动映射 `Cmd+A/X/Z/Y/F` 与 `Cmd+C` 远端复制回本地、远程光标形态同步），在常驻地址栏输入网址（省略协议时自动补全 `https://`，回环地址自动补全 `http://`），使用后退、前进、刷新/停止，新建、切换或关闭网页标签（点击 `target="_blank"` 链接时自动跟随，关闭最后一个标签会自动新建空白页保活），并回复网页对话框。
- 鼠标在网页标签上停留 2 秒后，会看到完整标题和站点。常驻地址栏在观看态与接管态均可查看和复制当前标签的完整网址；浏览器窗口保持固定尺寸（`1280×800`），Keiko 前端默认按面板尺寸等比适应缩放，并可通过缩放按钮（`- / 适应 / +`）调节本地显示倍率，也可点击「展开大视图」在不断连、不释放控制的前提下全屏工作区浏览。
- 面板支持常用外壳快捷键：`Alt+L`（或透传的 `Cmd/Ctrl+L`）聚焦地址栏、`Alt+←`/`Alt+→` 后退/前进、`Alt+R`/`F5` 刷新、`Alt+T` 新建标签、`Alt+W` 关闭当前标签、`Alt+F` 切换展开大视图、`Alt++`/`Alt+-`/`Alt+0` 调节或重置画布缩放。
- 切换右栏标签、收起右栏或关闭浏览器标签会结束本次观看并释放控制。「更多 → 停止共享浏览器」会断开所有观看和控制连接，须有操作权限并确认。

浏览器运行在 **Gateway 所在机器**，从另一台设备访问工作台时仍使用 Gateway 的 Chrome、图形会话和网络。HTTP(S) 地址格式校验只约束手工地址栏，浏览器仍能访问宿主可达的资源。请只向可信用户授予上述权限。

## 默认浏览器、内置免预装与持久 Profile

Keiko 会自动探测 Gateway 宿主机已安装且通过校验的 **Google Chrome**、**Microsoft Edge** 与 **Chromium**（136 及以上版本），并同时支持在工作台或「设置 → 连接与扩展 → 浏览器」中**一键在线安装内置 Chrome（Google Chrome for Testing 稳定版锁定版本）**到 `<dataRoot>/browser/installed/`，无需用户先登录服务器手动下载安装浏览器。

- **国内镜像开关**：在线安装卡片默认开启「使用国内镜像源」（`china`，使用国内镜像加速下载）；关闭后从 Google 官方源（`global`）下载；也可在 `keiko.json` 通过 `browser.downloadBaseUrl` 指定自有内网/OSS 镜像根。安装包经流式 SHA-256 核验与内置安全 ZIP 解压（不依赖宿主机 `unzip` 命令），原子落盘并自动设为默认选中。
- **持久 Profile**：所有平台均由 Gateway 单独以有界面（Headed）方式启动独立托管实例（Linux 无桌面环境自动启用 Gateway 独占的私有 `Xvfb` `1280×800×24` 虚拟显示，绝不退回无头模式；优先保留浏览器沙箱，在 Ubuntu AppArmor `apparmor_restrict_unprivileged_userns=1`、内核禁用非特权 userns 或容器环境下自动回退 `--no-sandbox` 并记录 Gateway 告警日志），默认 Profile 持久化保存在 `<dataRoot>/browser/profile`（Edge 为 `<dataRoot>/browser/profile-edge`），重启或卸载内置浏览器后均保留登录态与 Cookie，与日常浏览器数据互不干扰。选择与下载源偏好保存在 `<dataRoot>/config/browser.json`。

## 设置

在「设置 → 连接与扩展 → 浏览器」可查看运行状态、宿主诊断（含 Linux 缺失共享库与 `Xvfb` 的一次性安装命令提示）、管理内置托管浏览器（安装、取消、卸载及国内镜像开关）、切换默认浏览器，以及查看当前账号权限。安装浏览器或补齐系统依赖后可在此重新检测。在「网页标签」中开启「在标签提示中显示完整网址」，悬停卡就会显示完整网址。该偏好按当前设备和 Gateway 实例保存。

## 宿主与安装

| 首批目标 | 当前状态 | 安装及环境 |
| --- | --- | --- |
| macOS Apple Silicon | macOS 27.2.1、Chrome 158.0.8127.108 已通过宿主探测、进程回收和正式工作台联测 | 在运行 Gateway 的 Mac 上从 [Chrome 官网](https://www.google.com/chrome/)下载 Chrome Stable 并拖入「应用程序」。Gateway 依次查找系统和当前用户的 Applications，验签并检查 Chrome 至少为 136。用当前登录的非特权用户在图形会话中启动 Keiko。 |
| Windows 11 x64 | 待实机验证，当前版本不启动托管 Chrome | 首批目标需要已登录的桌面会话。Chrome Stable 安装程序见 [Chrome 官网](https://www.google.com/chrome/)。缺少实机验收时，安装 Chrome 不会改变宿主诊断。 |
| Ubuntu 24.04 LTS amd64（Linux x64） | 已接入有头托管实现（私有 `Xvfb` + 默认持久 Profile + 可选 H.264 视频加速 + 内置 Chrome 在线安装与 `ldd` 共享库体检），待目标 LXC 实机验证 | 以普通非 root 账号运行 Gateway，可直接通过工作台一键下载内置 Chrome 稳定版，或在宿主安装 [Google 官方 64 位 `.deb`](https://www.google.com/chrome/)。Linux 有头模式必需系统依赖为 `xvfb`、Chromium 运行共享库与中文字体（`fonts-noto-cjk`、`fonts-noto-color-emoji`）；探测到缺失时界面会直接给出精确缺失库名与一次性安装命令。强烈推荐安装 `ffmpeg`（含 `libx264`，Debian/Ubuntu 依赖命令默认附带）：在私有 `Xvfb` 且前端通过 HTTPS 访问时自动启用按需 H.264 + WebCodecs 低延迟视频流（按 CPU 核数自适应 25/30 FPS 与 1/2 编码线程、1.8 Mbps 码率上限、`-flush_packets 1` 即时刷盘与当前 GOP 秒开，无人观看 3 秒后自动停机），并支持原生 `<select>` 下拉弹窗可见；未安装 `ffmpeg` 或前端通过纯 HTTP 访问时自动降级为优化 JPEG 通道，工具栏会标示当前生效通道（`H.264` / `JPEG`）。 |

安装后可用「重新检测」刷新宿主状态。标准安装无需额外配置。显式设置 `browser.executablePath` 后只检查该路径，修改设置须重启 Gateway。详见[配置参考](./configuration.md#托管浏览器)。

Keiko 使用独立的 `<dataRoot>/browser/profile` 保存受管浏览器的登录态。Chrome 保持有界面并优先启用沙箱（Linux 宿主因 AppArmor/内核限制非特权 userns 或容器环境无法启用沙箱时自动回退 `--no-sandbox` 并在 `<dataRoot>/logs/keiko.log` 记录告警），调试管道由 Gateway 独占。同一操作系统用户仍可直接触碰本机的受管 Chrome 窗口。

## HTTPS 反向代理

画面 WebSocket、状态 SSE 和管理 HTTP 使用同一 Gateway 端口与 `gateway.basePath`。用精确的公开页面 Origin（如 `https://keiko.example.com`）配置 `gateway.controlUi.allowedOrigins`，省略 `basePath` 部分。直接访问时，浏览器票据和升级默认信任 Gateway 自身监听端口的 HTTP 回环来源。开发模式下，回环监听的 Gateway 也信任 Vite 默认端口 `16270` 上的 `localhost`、`127.0.0.1` 和 `[::1]` HTTP 来源。自定义开发端口或反向代理需配置实际来源。

若 `basePath` 为 `/tools/keiko`，在 Nginx 的 `http` 块使用 `map`，在相应 HTTPS 虚拟主机配置该前缀。保持原请求路径和 Origin，转发升级头与 `Sec-WebSocket-Protocol`，关闭响应缓冲。空闲超时应长于 Gateway 的 20 秒心跳间隔。

```nginx
map $http_upgrade $keiko_connection_upgrade {
    default upgrade;
    '' close;
}

# 在 HTTPS server 块中使用。
location /tools/keiko/ {
    proxy_pass http://127.0.0.1:16369;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $keiko_connection_upgrade;
    proxy_set_header Origin $http_origin;
    proxy_set_header Sec-WebSocket-Protocol $http_sec_websocket_protocol;
    proxy_buffering off;
    proxy_read_timeout 90s;
}
```

访问日志应排除认证、票据和正文。帧和页面元数据只经授权连接传给控制台。接口细节见[托管浏览器协议](./reference/http/browser.md)。

### Spring Cloud Gateway 转发配置

若通过 Spring Cloud Gateway 转发 HTTP 与 WebSocket，请将 WebSocket 单帧载荷上限调大（默认 64 KiB 会截断 JPEG 帧或 H.264 关键帧并导致断连），同时保持 `Origin` 与 `Sec-WebSocket-Protocol` 透传、WebSocket 空闲超时大于 60 秒、`/v1/browser/events`（SSE）不启用响应缓冲：

```yaml
spring:
  cloud:
    gateway:
      httpclient:
        websocket:
          max-frame-payload-length: 2097152 # 2 MiB
```

注意：浏览器 `WebCodecs`（`VideoDecoder`）仅在安全上下文（`https://` 或 `localhost`）可用。测试环境经纯 `http://` 访问时会自动降级为优化后的 JPEG 通道；正式环境启用 `https://`（`wss://`）且容器装有 `ffmpeg` 时会自动协商 H.264 硬件解码通道。

## 排查

- 「Gateway 主机上未找到 Chrome」时，可直接在工作台或设置页点击「安装内置 Chrome」（默认开启国内镜像源），或在宿主手动安装 Chrome 后点击「重新检测」。
- Linux 提示缺少 `Xvfb` 或共享库（`missing-shared-libraries`）时，按面板给出的一次性安装命令在宿主机安装必需系统依赖后点击「重新检测」。
- 「请从当前登录用户的图形会话启动 Keiko」时，核对 Gateway 的启动账号及其活动桌面会话。
- 探测通过但画面无法连接时，检查 HTTPS、完整路径、精确 Origin 和代理的 WebSocket 转发。状态 SSE 与画面连接分别建立。
- Chrome 异常退出时，Keiko 会断开画面并检查受管进程组。未能确认退出时可尝试「重试回收」。遇到残留的进程占用记录，由 Gateway 主机管理员确认旧实例及其受管进程已经退出后再处理。

各平台的实测范围和未验收项见[平台验证记录](./specs/managed-browser-platform-validation.md)。
