# 浏览器使用指南

从工作台顶栏点击「浏览器」，或在右侧栏的新建标签页中选择「浏览器」。两处入口打开同一个右栏标签，窄屏时通过右侧抽屉显示。

- `browser:view` 可读取状态并观看共享网页，包括已经登录的网站。浏览器已运行时，进入标签就会连接已有画面。
- 同时持有 `browser:view` 与 `browser:operate` 可启停浏览器并申请接管。浏览器尚未运行时可选「启动并接管」。已有用户在操作时，交接须确认。接管后可点击、滚动、输入，打开或切换网页标签，并回复网页对话框。
- 鼠标在网页标签上停留 2 秒后，会看到完整标题和站点。通过「更多 → 网页地址…」可查看或复制当前网页的完整网址，接管后可输入 HTTP(S) 网址并按回车导航。
- 切换右栏标签、收起右栏或关闭浏览器标签会结束本次观看并释放控制。「更多 → 停止共享浏览器」会断开所有观看和控制连接，须有操作权限并确认。

浏览器运行在 **Gateway 所在机器**，从另一台设备访问工作台时仍使用 Gateway 的 Chrome、图形会话和网络。HTTP(S) 地址格式校验只约束手工地址栏，浏览器仍能访问宿主可达的资源。请只向可信用户授予上述权限。

## 设置

在「设置 → 连接与扩展 → 浏览器」可查看运行状态、宿主诊断和当前账号权限。Chrome 安装后可在此重新检测。在「网页标签」中开启「在标签提示中显示完整网址」，悬停卡就会显示完整网址。该偏好按当前设备和 Gateway 实例保存。

## 宿主与安装

| 首批目标 | 当前状态 | 安装及环境 |
| --- | --- | --- |
| macOS Apple Silicon | macOS 27.2.1、Chrome 158.0.8127.108 已通过宿主探测、进程回收和正式工作台联测 | 在运行 Gateway 的 Mac 上从 [Chrome 官网](https://www.google.com/chrome/)下载 Chrome Stable 并拖入「应用程序」。Gateway 依次查找系统和当前用户的 Applications，验签并检查 Chrome 至少为 136。用当前登录的非特权用户在图形会话中启动 Keiko。 |
| Windows 11 x64 | 待实机验证，当前版本不启动托管 Chrome | 首批目标需要已登录的桌面会话。Chrome Stable 安装程序见 [Chrome 官网](https://www.google.com/chrome/)。缺少实机验收时，安装 Chrome 不会改变宿主诊断。 |
| Ubuntu 24.04 LTS amd64 | 待实机验证，当前版本不启动托管 Chrome | 首批验证使用 [Google 官方 64 位 .deb](https://www.google.com/chrome/) 和普通用户。无图形会话的组合还需验证 Ubuntu 24.04 上的 Xvfb 与 Chrome 沙箱。其他发行版与 CPU 架构以各自适用的官方安装资料为准。 |

安装后可用「重新检测」刷新宿主状态。标准安装无需额外配置。显式设置 `browser.executablePath` 后只检查该路径，修改设置须重启 Gateway。详见[配置参考](./configuration.md#托管浏览器)。

Keiko 使用独立的 `<dataRoot>/browser/profile` 保存受管浏览器的登录态。Chrome 保持有界面、启用沙箱，调试管道由 Gateway 独占。同一操作系统用户仍可直接触碰本机的受管 Chrome 窗口。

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

## 排查

- 「Gateway 主机上未找到 Chrome」时，在宿主安装 Chrome，再重新检测。
- 「请从当前登录用户的图形会话启动 Keiko」时，核对 Gateway 的启动账号及其活动桌面会话。
- 探测通过但画面无法连接时，检查 HTTPS、完整路径、精确 Origin 和代理的 WebSocket 转发。状态 SSE 与画面连接分别建立。
- Chrome 异常退出时，Keiko 会断开画面并检查受管进程组。未能确认退出时可尝试「重试回收」。遇到残留的进程占用记录，由 Gateway 主机管理员确认旧实例及其受管进程已经退出后再处理。

各平台的实测范围和未验收项见[平台验证记录](./specs/managed-browser-platform-validation.md)。
