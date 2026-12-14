# 浏览器使用指南

托管浏览器在 **Linux x64** 上使用私有 Xvfb 和 H.264。默认使用 Selkies 2.3.0 与原生 WebRTC。只有手动回滚时才使用 FFmpeg 与 WebCodecs。请通过 HTTPS 或 localhost 打开工作台。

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
- Gateway 在独占的 `1280×800×24` 私有 Xvfb 虚拟显示中启动有界面浏览器。即使宿主已有桌面，也不会复用现有的 `DISPLAY`。默认 Profile 位于 `<dataRoot>/browser/profile`，Edge 使用 `<dataRoot>/browser/profile-edge`。重启或卸载内置浏览器后仍会保留登录态和 Cookie。选择与下载源偏好保存在 `<dataRoot>/config/browser.json`。

## 设置

在「设置 → 连接与扩展 → 浏览器」可查看运行状态、宿主诊断（含 Linux 缺失共享库、`Xvfb` 及所选媒体后端的诊断）、管理内置托管浏览器（安装、取消、卸载及国内镜像开关）、切换默认浏览器，以及查看当前账号权限。安装浏览器或补齐系统依赖后可在此重新检测。在「网页标签」中开启「在标签提示中显示完整网址」，悬停卡就会显示完整网址。该偏好按当前设备和 Gateway 实例保存。

## 宿主与安装

| Gateway 平台 | 当前支持情况 |
| --- | --- |
| Linux x64（如 Ubuntu 24.04 LTS amd64） | 使用普通非 root 账号。可在线安装内置 Chrome，也可安装受支持的系统浏览器。除 Xvfb 和所选媒体后端外，还需补齐浏览器共享库，建议安装中文字体 `fonts-noto-cjk`。目标 LXC 环境仍待实机验收。 |
| macOS Apple Silicon | 可以探测浏览器，尚无 H.264 采集实现，无法启动共享浏览器。Mac 可作为客户端访问 Linux Gateway。 |
| Windows 11 x64 | 尚未开放托管启动。 |

FFmpeg 需要支持 `x11grab` 和 `libx264`。此后端按可用 CPU 核数选择 25 或 30 FPS 及 1 或 2 个编码线程，限码率参数为 1.8 Mbps。编码器约每秒生成一个关键帧，用于新连接和拥塞恢复。最后一名观看者离开 3 秒后停止编码。

安装后可用「重新检测」刷新宿主状态。升级时请同步更新 Gateway 和工作台，配置公网入口并检查 UDP 转发。显式设置 `browser.executablePath` 后只检查该路径，修改设置须重启 Gateway。详见[配置参考](./configuration.md#托管浏览器)。

调试管道由 Gateway 独占。Chrome 优先启用沙箱。Linux 宿主因 AppArmor、内核限制非特权 userns 或容器环境无法启用沙箱时，Gateway 会回退到 `--no-sandbox` 并在 `<dataRoot>/logs/keiko.log` 记录告警。

## Selkies 与 Nginx UDP 转发

1. 在 Gateway 所在的 Linux x64 容器或内网主机预装 [Selkies 2.3.0](https://github.com/selkies-project/selkies/releases/tag/2.3.0)。确认运行 Gateway 的账号可执行 `selkies --version`。Keiko 依次检查 `/usr/local/bin/selkies`、`/usr/bin/selkies`、`/opt/selkies/bin/selkies`，其他位置请指定 `browser.selkies.executablePath`。无需另启常驻服务。
2. 按[浏览器配置](./configuration.md#托管浏览器)填写 Nginx 公网 IP 到 `browser.selkies.publicIp`。`browser.videoBackend` 可省略，默认为 `"selkies"`。公网入口默认 UDP 443，修改时同步修改 Nginx、`publicPort` 和防火墙。改完重启 Gateway。
3. 保留 HTTPS/WSS 的 TCP 443 代理。Nginx 需启用 stream 模块，在与 `http {}` 同级的 `stream {}` 中增加下列转发。若已有 stream 块，只合并其中的 server 块。示例中内网主机为 `192.168.1.100`，Gateway 实际监听 TCP 16369，媒体监听 UDP 17369。

```nginx
stream {
    server {
        listen 443 udp reuseport;
        proxy_pass 192.168.1.100:17369;
        proxy_timeout 120s;
    }
}
```

4. 放通公网 UDP 443，确保该 IP 的 UDP 443 没有被 HTTP/3 或其他服务占用。内网须允许 Nginx 到容器的 UDP 转发和回程。建议只对 Nginx 放行内网媒体端口。内网 UDP 端口始终为实际 Gateway TCP 端口加 1000，如开发环境 16370 → 17370。更改 Gateway 端口后同步调整 `proxy_pass`。
5. 在设置中重新检测并启动浏览器。工具栏展开「WebRTC」可查看选中路径的 UDP 端口、帧率、接收码率、网络往返、每帧解码耗时、丢包率和丢帧。静止时帧率可降至 0。网络往返只反映网络路径，端到端操作延迟需另测。

Gateway 在私有 Unix socket 上管理 Selkies 的只读观看授权和信令，重写 SDP 与增量 ICE 候选为公网入口。无需对外开放 Selkies 管理端口。按键、滚轮、粘贴与主动复制继续通过 Keiko 的控制连接和 CDP 处理。Selkies 的桌面控制、剪贴板、文件传输、命令、音频、麦克风、摄像头和手柄均关闭。

画面使用 1280 × 800、30 FPS、H.264，按硬件能力选择 NVENC、VA-API 或软件编码。启用 ICE-lite、UDP 单端口复用、拥塞控制和发送节奏控制，目标码率范围为 0.5～6 Mbps，静止精修 CRF 为 18。多人共用编码器，较慢观看者可能影响其他人的清晰度。实际流量还包含协议开销和探测包。

**手动回滚**需要在 Gateway 主机备好 FFmpeg，将 `browser.videoBackend` 改为 `"ffmpeg"` 并重启 Gateway。已有 Profile 和浏览器选择保留。WebRTC 不使用 TURN，网络完全封锁 UDP 时无法建立画面，不会自动切换通道。

## HTTPS 反向代理

信令及控制 WebSocket、状态 SSE 和管理 HTTP 使用同一 Gateway 端口与 `gateway.basePath`。用精确的公开页面 Origin（如 `https://keiko.example.com`）配置 `gateway.controlUi.allowedOrigins`，省略 `basePath` 部分。直接访问时，浏览器票据和升级默认信任 Gateway 自身监听端口的 HTTP 回环来源。开发模式下，回环监听的 Gateway 也信任 Vite 默认端口 `16270` 上的 `localhost`、`127.0.0.1` 和 `[::1]` HTTP 来源。自定义开发端口或反向代理需配置实际来源。

若 `basePath` 为 `/tools/keiko`，在 Nginx 的 `http` 块使用 `map`，在相应 HTTPS 虚拟主机配置该前缀。保持原请求路径和 Origin，转发升级头与 `Sec-WebSocket-Protocol`，关闭响应缓冲。空闲超时应长于 Gateway 的 20 秒心跳间隔。

```nginx
map $http_upgrade $keiko_connection_upgrade {
    default upgrade;
    '' close;
}

# 在 HTTPS server 块中使用。
location /tools/keiko/ {
    proxy_pass http://192.168.1.100:16369;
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

FFmpeg 模式若通过 Spring Cloud Gateway 转发 HTTP 与 WebSocket，请将 WebSocket 单帧载荷上限调大（较大的 H.264 关键帧可能超过 64 KiB 并导致断连），同时保持 `Origin` 与 `Sec-WebSocket-Protocol` 透传、WebSocket 空闲超时大于 60 秒、`/v1/browser/events`（SSE）不启用响应缓冲：

```yaml
spring:
  cloud:
    gateway:
      httpclient:
        websocket:
          max-frame-payload-length: 2097166 # 2 MiB 视频载荷和 14 字节画面头
```

## 排查

- 在 Linux x64 上未找到浏览器时，可在工作台安装内置 Chrome，或在宿主手动安装兼容浏览器后点击「重新检测」。
- 未配置 `browser.selkies` 时会提示缺少公网 IP。配置后重启 Gateway，浏览器不会因配置缺失或服务异常改用 FFmpeg。
- Selkies 端口越界时需将 Gateway 端口调至 64535 以内。若端口被占用，请释放诊断中的 UDP 端口并重新检测。若只有信令连通，检查公网 IP、UDP 放行、HTTP/3 冲突及内网转发目标。
- 缺少 `Xvfb`、FFmpeg 后端所需的 `ffmpeg` 或共享库时，按面板提示补齐依赖后点击「重新检测」。如果已经安装 FFmpeg 仍提示缺失，请核对该版本是否同时提供 `x11grab` 与 `libx264`。
- 远端普通 HTTP 页面、缺少对应播放能力或无法解码 H.264 的客户端无法播放画面。请用支持 H.264 的浏览器通过 HTTPS 打开工作台。
- Selkies 意外退出会回收整代托管浏览器，修复后重新检测并启动。FFmpeg 采集中断时保留浏览器进程。检查 Gateway 的 FFmpeg 日志，修复后从「更多」中停止共享浏览器并重新启动。
- 探测通过但画面无法连接时，检查 HTTPS、完整路径、精确 Origin 和代理的 WebSocket 转发。状态 SSE 与画面连接分别建立。
- Chrome 异常退出时，Keiko 会断开画面并检查受管进程组。未能确认退出时可尝试「重试回收」。遇到残留的进程占用记录，由 Gateway 主机管理员确认旧实例及其受管进程已经退出后再处理。

各平台的实测范围和未验收项见[平台验证记录](./specs/managed-browser-platform-validation.md)。
