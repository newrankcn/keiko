# 托管浏览器使用指南

在 Keiko 工作台顶栏点击「托管浏览器」，再选择「打开托管浏览器」。当前 Gateway 实例的授权用户共享网页画面和标签。可将面板移到右侧栏、缩成浮窗或放大，关闭面板会结束当前观看或接管。只有拥有操作权限的用户可以关闭共享浏览器实例。

- `browser:view` 可读取状态并观看共享网页，包括已经登录的网站。
- 同时持有 `browser:view` 与 `browser:operate` 可启停浏览器并申请接管。每次只授权一个控制连接，可显式释放或抢占。
- 接管后可点击画面、滚动、输入文本和粘贴，也可从面板打开和切换网页标签、访问 HTTP(S) 地址、回复网页脚本对话框。画面及输入范围限于 Chrome 的网页内容。

浏览器运行在 **Gateway 所在机器**，从另一台设备访问工作台时仍使用 Gateway 的 Chrome、图形会话和网络。HTTP(S) 地址格式校验只约束手工地址栏，浏览器仍能访问宿主可达的资源。请只向可信用户授予上述权限。

## 宿主与安装

| 首批目标 | 当前状态 | 安装及环境 |
| --- | --- | --- |
| macOS Apple Silicon | macOS 27.2.1、Chrome 158.0.8127.108 已通过宿主探测、进程回收和正式工作台联测 | 在运行 Gateway 的 Mac 上从 [Chrome 官网](https://www.google.com/chrome/)下载 Chrome Stable 并拖入「应用程序」。Gateway 依次查找系统和当前用户的 Applications，验签并检查 Chrome 至少为 136。用当前登录的非特权用户在图形会话中启动 Keiko。 |
| Windows 11 x64 | 待实机验证，当前版本不启动托管 Chrome | 首批目标需要已登录的桌面会话。Chrome Stable 安装程序见 [Chrome 官网](https://www.google.com/chrome/)。缺少实机验收时，安装 Chrome 不会改变宿主诊断。 |
| Ubuntu 24.04 LTS amd64 | 待实机验证，当前版本不启动托管 Chrome | 首批验证使用 [Google 官方 64 位 .deb](https://www.google.com/chrome/) 和普通用户。无图形会话的组合还需验证 Ubuntu 24.04 上的 Xvfb 与 Chrome 沙箱。其他发行版与 CPU 架构以各自适用的官方安装资料为准。 |

安装后可用「重新检测」刷新宿主状态。标准安装无需额外配置。显式设置 `browser.executablePath` 后只检查该路径，修改设置须重启 Gateway。详见[配置参考](./configuration.md#托管浏览器)。

Keiko 使用独立的 `<dataRoot>/browser/profile` 保存受管浏览器的登录态。Chrome 保持有界面、启用沙箱，调试管道由 Gateway 独占。同一操作系统用户仍可直接触碰本机的受管 Chrome 窗口。

## HTTPS 反向代理

画面 WebSocket、状态 SSE 和管理 HTTP 使用同一 Gateway 端口与 `gateway.basePath`。用精确的公开页面 Origin（如 `https://keiko.example.com`）配置 `gateway.controlUi.allowedOrigins`，省略 `basePath` 部分。直接用回环地址访问时，浏览器票据和升级默认仅信任 Gateway 自身监听端口。跨端口的 Vite 开发页也需列出实际来源，例如 `http://localhost:16270`。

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
