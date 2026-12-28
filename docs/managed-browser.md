# 浏览器使用指南

托管浏览器在 **Linux x64** 上使用 **Selkies 2.3.0 原生 Wayland 合成器 + WebSocket（H.264 / WebCodecs）**，无需 `Xvfb`、`FFmpeg` 或公网 UDP 转发。请通过 HTTPS 或 localhost 打开工作台。

**当前可用性**：安装、检测和选择浏览器仍可用。默认 Gateway 仅为内置 Chrome `159.0.8154.58` 提供启动核验。需要 Linux x64、非 root 运行账号、宿主已有的非特权 bubblewrap 和可用的用户及挂载命名空间。启动时先检查隔离条件，再核对 Chrome 中实际生效的限制。缺少隔离能力、已有 Chrome 管理配置冲突或核验失败时无法接管，重装浏览器不能修复宿主条件。原生菜单入口可能仍然可见，实际行为待 Linux 实测。下列浏览操作仅适用于通过验证的受管环境。详见[验证表](specs/managed-browser-platform-validation.md)。

从会话右上角「更多会话操作」菜单点击「浏览器」，或在右侧栏的新建标签页中选择「浏览器」。两处入口打开同一个右栏标签，窄屏时通过右侧抽屉显示。

- `browser:view` 可读取状态并观看共享网页，包括已经登录的网站、二维码和人工验证页面。控制权只决定谁能输入，不划分个人浏览空间。浏览器已运行时，进入标签就会连接已有画面。
- 同时持有 `browser:view` 与 `browser:operate` 可启停浏览器并申请接管。浏览器尚未运行时可选「启动并接管」，会按发起者当前面板尺寸初始化远端视口。已有用户在操作时，交接须确认。接管后直接操作远端原生 Chrome 界面（包含原生标签栏、地址栏、后退/前进/刷新、右键菜单、翻译气泡与网页对话框），所有键鼠、触控板平滑滚动、中文输入法（IME）、原生光标位图与纯文本剪贴板均经 Gateway 租约校验后通过 Selkies 原生 Wayland 注入；Mac 访问 Linux 容器时自动将 `Cmd+A/X/Z/Y/F/L/R` 映射为 `Ctrl`，并支持 `Cmd+C` / `Ctrl+C` 复制纯文本回本地、`Cmd+V` / `Ctrl+V` 纯文本粘贴。剪贴板内容仅同步给当前活跃控制者，绝不下发给只读观众，且禁用图片/二进制剪贴板。
- **中文输入**。输入法向工作台提供组字内容时，远端输入框会随打字更新，选词后只替换变化的部分。搜狗输入法的部分悬浮模式只在确认后提供文字，此时拼音留在本地候选窗，选中的汉字和中文标点直接写入远端。连接旧版 Gateway 时也只发送确认后的文字。
- **组字预览会写入网页**，其他观看者可以看到中间内容，网页可能提前触发搜索联想或表单校验。失焦或断线时，工作台会停止回删，已显示的预览可能保留在原处。对于自动跳到下一格、限制字数或会改写内容的输入框，建议用「更多 → 发送纯文本」一次发送完整文字。
- **连续拖绘**：在画面内按住鼠标左键移动，松开时结束。工作台优先采集原始移动点，浏览器不支持时使用普通移动事件。捕获失败或中途丢失时，仍在当前窗口跟踪同一指针。按住时首个移动点立即发送，随后约每 4 ms 刷出一批，松开时立即刷出末点再松键。同批内的短直线可省略中间点。短时拥塞时重试未发送的移动和松键。失焦、指针取消或在未捕获时离开窗口，会尝试在最后一个有效位置松键。失去接管、断线或视口变化后，Gateway 会自动复位远端残留按键与鼠标状态，旧轨迹不会在新视口续画。
- **浏览器大小自适应**适用于已接管且处于「适应」缩放模式的操作者。按住鼠标或使用输入法组字期间，工作台会暂停发起新的远端尺寸同步，避免中途改变坐标系或打断选词。调整侧栏宽度或切换「展开大视图」时，Web 会防抖将舞台尺寸同步至 Selkies 原生 Wayland 合成器，范围为 `320×240`～`1920×1200`，超上限时等比缩小并对齐偶数像素。正常调整时画面流和控制状态保持连接，只读观看者或使用固定倍率（如 `100%`、`125%`）时仅调整本地显示。启动和调整视口均等待合成器回报目标尺寸，确认失败时启动会失败，或在调整过程中显示错误并保留页面状态中上次确认的尺寸。
- 面板顶部仅保留单行精简控制栏（视频流诊断、当前操作者、接管/释放、画布缩放、展开/收起大视图、「更多」菜单中的发送纯文本与停止浏览器）。面板外壳仅拦截视图快捷键：`Alt+F` 切换展开大视图、`Alt++`/`Alt+-`/`Alt+0` 调节或重置画布缩放，其余快捷键直接透传给远端原生 Chrome。
- 切换右栏标签、收起右栏或关闭浏览器标签会结束本次观看并释放控制。共享浏览器默认在连续 **10 分钟未进行有效操作**（点击/拖动、滚轮、键盘、文本/剪贴板、实际变更尺寸的视口调整或新接管控制；纯鼠标悬停、只读观看与连接保活不计入）后静默自动关闭并保留持久 Profile，不弹出提醒，暂不提供配置项。「更多 → 停止共享浏览器」会断开所有观看和控制连接，须有操作权限并确认。

浏览器运行在 **Gateway 所在机器**，从另一台设备访问工作台时仍使用 Gateway 的 Chrome、图形会话和网络。请只向可信的 `browser:operate` 用户授予操作权限。

## 默认浏览器、内置免预装与持久 Profile

Keiko 会自动探测 Gateway 宿主机已安装且通过校验的 **Google Chrome**、**Microsoft Edge** 与 **Chromium**（136 及以上版本），并支持在工作台或「设置 → 连接与扩展 → 浏览器」中**一键在线标准安装 Google Chrome 正式版（`/opt/google/chrome/chrome`）与 Selkies 2.3.0（`/usr/local/bin/selkies`）**，无需用户登录服务器进入终端。

- **下载源**：Linux x64 默认从 [Keiko 国内镜像](https://niop-github-obj.newrank.cn/keiko/mirror/chrome/google-chrome-stable_159.0.8154.58-1_amd64.deb) 下载固定版本；开关同时控制 Chrome 与 Selkies。关闭后分别从 Google 软件仓库和 GitHub 官方发布页下载。自定义 `browser.downloadBaseUrl` 优先，Linux 镜像根下直接存放 `google-chrome-stable_159.0.8154.58-1_amd64.deb` 和 `selkies-2.3.0-x86_64`。仅具备非交互免密 `sudo -n` 的 Linux x64 APT 宿主支持在线标准安装。
- **标准安装与切换**：Gateway 校验 Chrome DEB 的精确字节大小与 SHA-256 后，预置 `/etc/default/google-chrome`（若不存在，关闭自动添加 `dl.google.com` 仓库源），再通过 `sudo -n apt-get update` 与非交互 `apt-get install --no-install-recommends --allow-downgrades` 标准安装到 `/opt/google/chrome` 与 `/usr/bin/google-chrome-stable`，由 APT 自动解决全部共享库依赖并一并补齐 `bubblewrap`、`fontconfig`、`fonts-noto-cjk`、`ca-certificates`、`libwayland-client0`；Selkies 校验大小、SHA-256 与版本后原子安装到 `/usr/local/bin/selkies`（运行解包缓存保存在 `<dataRoot>/cache/selkies`）。完成标准安装后自动清理历史私有目录残留并选中标准安装的 Google Chrome。卸载仅移除 Keiko 登记标准安装的 `google-chrome-stable`、`/usr/local/bin/selkies` 及历史私有目录残留，保留共享 Profile、公共系统库/字体与宿主机原有预装程序。
- Gateway 先拉起 Selkies 原生 Wayland 合成器及内置单应用锁定窗口管理器（`--wm=true --desktop=false|locked --wm-maximize=true|locked --wm-decorations=false --wm-menus=false --wm-keybinds=false`，独占私有 `0700` 目录下的 `wayland-0`），再以 `--ozone-platform=wayland --start-maximized` 启动原生有界面浏览器；停止时先关闭浏览器落盘 Profile，再停止合成器。即使宿主已有桌面，也不会复用现有的 `DISPLAY` 或 `WAYLAND_DISPLAY`。默认 Profile 位于 `<dataRoot>/browser/profile`，Edge 使用 `<dataRoot>/browser/profile-edge`。正常重启或卸载内置浏览器不会主动删除 Profile。重建容器须复用原数据卷、运行身份和浏览器候选；站点仍可能要求重新登录。选择与下载源偏好保存在 `<dataRoot>/config/browser.json`。

## 设置

在「设置 → 连接与扩展 → 浏览器」可查看运行状态、宿主诊断（含 Linux 缺失共享库及 Selkies 2.3.0 诊断）、管理内置托管浏览器（安装、取消、卸载及国内镜像开关）、切换默认浏览器，以及查看当前账号权限。安装浏览器或补齐系统依赖后可在此重新检测。

- 先看「内置 Chrome 安装记录」和「下次启动目标」。运行后比较「启动候选」与「当前运行」；实际版本来自启动握手。原先指定的浏览器不可用时，请修复它或明确选择另一个候选。
- 「未知」不代表正常。版本命令失败、ldd 无法检查包装脚本、没有字体工具都会限制判断。主机采样时间需与可信时钟比对；系统 CA 包可读不保证具体站点证书有效。启动语言环境不等同网页语言。沙箱未确认时不能推断已启用。
- 浏览器页面合成、Wayland 初始化、Selkies 首帧和本机解码分别诊断。没有观看者时等待首帧是正常的；持续无画面先重新连接，再检查「视频流」与显示组件。
- 若浏览器或显示服务意外中断，先确认回收完成，再重新检测并手动重启。浏览器若提供原生恢复提示，由当前控制者决定是否恢复标签。不会自动重放输入、表单或任务。回收失败可点「重试回收」；占用不明须请管理员核实旧进程和目录权限，不要强删占用记录。
- 扩展和管理页限制适用于每一位控制者。原生菜单可能仍显示「扩展程序」「设置」；验收依据是操作被浏览器阻止。未验证的实例不能用于普通浏览或恢复。

## 宿主与安装

| Gateway 平台 | 当前支持情况 |
| --- | --- |
| Linux x64（如 Ubuntu 24.04 LTS amd64） | 使用普通非 root 账号。点击「安装浏览器」即可通过自有镜像与非交互 `sudo -n` 标准安装锁定版 Google Chrome（`/opt/google/chrome/chrome`）、Selkies 2.3.0（`/usr/local/bin/selkies`）以及全部共享库、中文字体与 `bubblewrap`；主机需支持非特权用户与挂载命名空间及可信 `/etc/opt`。目标 LXC 环境下的原生 Wayland 与动态 resize 仍待实机验收。 |
| macOS、Windows、Linux 非 x64 | Gateway 不支持安装或启动托管浏览器，设置页仍可卸载旧版内置浏览器。可作为客户端连接 Linux x64 Gateway。 |

安装后可用「重新检测」刷新宿主状态。升级时请同步更新 Gateway 和工作台。显式设置 `browser.executablePath` 后只检查该路径，修改设置须重启 Gateway。详见[配置参考](./configuration.md#托管浏览器)。

调试管道由 Gateway 独占。Chrome 优先启用沙箱。Linux 宿主因 AppArmor、内核限制非特权 userns 或容器环境无法启用沙箱时，Gateway 会回退到 `--no-sandbox` 并在 `<dataRoot>/logs/keiko.log` 记录告警。

## Selkies 与带宽控制

1. 在 Linux x64（glibc）宿主上，Keiko 先检查 `/usr/local/bin/selkies`、`/usr/bin/selkies`、`/opt/selkies/bin/selkies`，再检查内置组件。缺少兼容版本时通过统一的「安装浏览器」或「补齐浏览器组件」入口安装，也可自行预装 [Selkies 2.3.0](https://github.com/selkies-project/selkies/releases/tag/2.3.0)。显式指定 `browser.selkies.executablePath` 时只使用该路径。Keiko 使用 Selkies 自带的 Wayland 合成器，无需另装桌面或启动常驻服务。

   [官方单文件版](https://github.com/selkies-project/selkies/releases/download/2.3.0/selkies-2.3.0-x86_64) 下载约 89.2 MiB，校验大小、SHA-256 和版本后原子安装到 `/usr/local/bin/selkies`（`root:root 0755`），解包缓存（约 120 MB）保存在 `<dataRoot>/cache/selkies`。显示组件默认从 [Keiko 国内镜像](https://niop-github-obj.newrank.cn/keiko/mirror/selkies/selkies-2.3.0-x86_64) 获取，校验与官方源一致。安装按总字节数展示进度。取消或失败后保留已安装的部分，重试仅补缺失项。卸载时移除由 Keiko 登记标准安装的 Chrome、`/usr/local/bin/selkies` 与历史私有残留，保留公共系统库、宿主机原有预装程序和登录数据。
2. 画面流与控制输入统一复用 Gateway 现有 HTTPS/WSS 端口。在设置中点击「重新检测」并启动浏览器后，工具栏展开「视频流」可查看解码帧率、画布绘制帧率、接收至绘制耗时、接收码率、当前单路码率上限、总出口预算、每帧解码耗时与丢帧数。前台可见时，正常解码帧优先在解码后直接绘制并立即尝试回传确认，短时间突发帧与后台标签仍合并到刷新周期。「接收至绘制」是客户端从收到视频帧到提交画布的平均耗时，不含网络传输、服务端处理和屏幕显示时间。静止时帧率可降至 0。
3. Gateway 在私有 Unix socket 上代理 Selkies 的 WebSocket 流与原生 Wayland 输入：客户端永不直连 Selkies；仅 Gateway 的内部单一 `controller` 连接持有 `mk_control`，经 Gateway 校验当前活跃接管租约后，将协议白名单内的键鼠、滚轮、中文 IME 与纯文本剪贴板翻译为 Selkies 指令，并仅向当前控制者下发原生 PNG 光标位图与纯文本剪贴板。Selkies 的桌面外壳、WM 边框/菜单/快捷键、二进制剪贴板、文件传输、命令、音频、麦克风、摄像头和手柄均关闭。
4. 画面支持动态视口（默认 `1280×800`，范围 `320×240`～`1920×1200`）、H.264（按硬件能力选择 NVENC、VA-API 或软件编码）、CBR 码率控制与静止精修 CRF 18。动态采集目标为 30 FPS，在新版 Gateway 启动托管浏览器时生效，无需改动 `keiko.json`。实际帧率取决于页面变化、编码性能、网络和客户端解码能力。码率由应用管理，不提供用户设置。总出口预算为 5 Mbps，预留约 12% 给协议与控制消息。1～2 人观看时每路编码上限为 2 Mbps，3 人时每路为 1466 kbps，更多观看者继续均分视频预算。Selkies 拥塞控制可进一步降速。接收码率包含测速填充，关键帧等也可能造成短时峰值，不能把编码上限当作瞬时网络限速。

Gateway 的输入队列和视频转发使用同一个 Node.js 事件循环。控制动作按租约队列串行翻译并通过本机私有 Unix socket 投递给 Selkies。Chrome 渲染和 Selkies 采集编码在独立进程中进行，可以与 Gateway 并行；实际可用核数、编码器和负载取决于部署环境。

### 用「视频流」排查操作延迟

- **输入迟缓**：接管时看「输入排队峰值」，它从 Gateway 入队算到出队复核通过，也计入尚未出队的等待，不含本次输入的执行、远端渲染或网络时间。只读观看或没有排队样本时显示空值。「输入失败」在本次面板生命周期累计，包含本地发送队列失败和服务端返回的非页面代际错误，自动重连后保留。
- **观看流畅、接管卡顿**：对照「写权限检查峰值」和「网关事件循环延迟」。前者是单次复核凭据、权限和更新维护状态的最长时间，出队复核已计入排队时间；后者是 Gateway 事件循环采样比预定周期晚到的最长时间，也会受其他任务影响。两项只在接管时显示，不能与排队时间相加。若事件循环延迟和帧确认往返同时升高，先排查网关阻塞，不要直接当作网络延迟。
- **画面拖尾**：对照「帧确认往返」「估算传输往返」「待确认帧」和「发送缓冲峰值」。估算传输往返扣除了客户端接收至绘制的时间，仍包括代理和排队开销。积压时统计可能延后，恢复后显示期间的缓冲峰值。以上数值均不代表操作到屏幕显示的耗时。
- **画面停顿**：分别看网关累计丢帧、网关等关键帧、解码排队、解码等关键帧与本次采样丢帧。Gateway 先抑制测速填充；持续积压或超过字节保护阈值时，丢失参考帧的条带等到下一个关键帧再传输。客户端在独立关键帧到达时清理该条带的过期解码任务，恢复速度取决于实际出帧。
- **输入拥塞**：工作台先为输入预留上行空间，仅短暂重试还未写入 WebSocket 的操作。超过 160 ms 或队列溢出时中止并重连以释放远端按键；换人接管、改变视口代际或断线后不会补发旧操作。重连后先核对页面结果再决定是否重新操作。

## HTTPS 反向代理

画面及控制 WebSocket、状态 SSE 和管理 HTTP 使用同一 Gateway 端口与 `gateway.basePath`。用精确的公开页面 Origin（如 `https://keiko.example.com`）配置 `gateway.controlUi.allowedOrigins`，省略 `basePath` 部分。直接访问时，浏览器票据和升级默认信任 Gateway 自身监听端口的 HTTP 回环来源。开发模式下，回环监听的 Gateway 也信任 Vite 默认端口 `16270` 上的 `localhost`、`127.0.0.1` 和 `[::1]` HTTP 来源。自定义开发端口或反向代理需配置实际来源。

若 `basePath` 为 `/tools/keiko`，在 Nginx 的 `http` 块使用 `map`，在相应 HTTPS 虚拟主机为统一流式前缀 `/tools/keiko/v1/streams/`（涵盖控制面事件流 `/v1/streams/events`、托管浏览器画面 `/v1/streams/browser/media` 与工作区终端 `/v1/streams/terminal`）转发 WebSocket 升级头与 `Sec-WebSocket-Protocol`，并关闭响应缓冲；空闲超时应长于 Gateway 心跳间隔：

```nginx
map $http_upgrade $keiko_connection_upgrade {
    default upgrade;
    ''      close;
}

# 在 HTTPS server 块中使用。
location ^~ /tools/keiko/v1/streams/ {
    proxy_pass http://192.168.1.100:16369;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $keiko_connection_upgrade;
    proxy_set_header Origin $http_origin;
    proxy_set_header Sec-WebSocket-Protocol $http_sec_websocket_protocol;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
location /tools/keiko/ {
    proxy_pass http://192.168.1.100:16369;
    proxy_http_version 1.1;
    proxy_set_header Origin $http_origin;
    proxy_buffering off;
    proxy_read_timeout 90s;
}
```

访问日志应排除认证、票据和正文。页面元数据与控制事件只经授权连接传给控制台。接口细节见[托管浏览器协议](./reference/http/browser.md)。

## 排查

- 在 Linux x64 上未找到浏览器时，可在工作台安装内置 Chrome，或在宿主手动安装兼容浏览器后点击「重新检测」。
- 未找到 Selkies 2.3.0 时，确认已安装 `selkies` 2.3.0 或通过 `browser.selkies.executablePath` 指定绝对路径并重启 Gateway。
- 缺少浏览器动态共享库时，按面板提示补齐依赖后点击「重新检测」。
- 远端普通 HTTP 页面或不支持 WebCodecs H.264 解码的客户端无法播放画面。请用支持 WebCodecs 的现代浏览器通过 HTTPS 或 localhost 打开工作台。
- Selkies 意外退出会回收整代托管浏览器，排查 `<dataRoot>/logs/keiko.log` 中的 Selkies 诊断日志后重新检测并启动。
- 探测通过但画面无法连接时，检查 HTTPS、完整路径、精确 Origin 和反代的 WebSocket 升级转发。状态 SSE 与画面连接分别建立。
- Chrome 异常退出时，Keiko 会断开画面并检查受管进程组。未能确认退出时可尝试「重试回收」。遇到残留的进程占用记录，由 Gateway 主机管理员确认旧实例及其受管进程已经退出后再处理。

各平台的实测范围和未验收项见[平台验证记录](./specs/managed-browser-platform-validation.md)。
