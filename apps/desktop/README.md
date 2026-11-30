# Keiko 桌面启动宿主

状态：原生宿主、guardian、打包与独立更新事务已接入源码，尚未构建/运行验收。macOS Swift 已做静态类型核对，当前环境无 .NET SDK，Windows 尚未静态编译。

- `macos/Keiko.swift`：AppKit 菜单栏与独立 guardian。执行 Node 前建立进程组，guardian 持有按规范化数据根确定的私有 lease。
- `windows/`：WinForms 托盘与同一 EXE 的 guardian 模式。Job 句柄只由 guardian 持有，Node 先挂入 Job 再恢复，后代不能 breakaway；仅显式标准管道句柄可继承。
- `assets/`：`source/` 保留应用与托盘原图，macOS 标准 iconset 和 Windows 带尺寸文件名的 PNG 保留各分辨率，ICNS / ICO 用于实际打包。macOS 菜单栏使用模板图自动适配背景；Windows 根据任务栏主题切换黑白托盘图，应用 EXE、快捷方式与安装器使用彩色图标。资源及尺寸见 [图标说明](assets/README.md)，尚未在实际桌面运行验收。
- 原生宿主通过随附 CLI 的 `__desktop-context`、`__desktop-process`、`__desktop-console` 与 `__desktop-gateway` 私有入口交互，不导入 Gateway 源码。契约唯一声明在 Protocol `gateway/desktop.ts`。
- `scripts/release/desktop.mjs` 消费固定业务记录，要求当前应用版本与记录中的业务版本一致，缺少所选服务目标或其文件时自动装配，已有完整目标校验后复用；嵌入前核对 `__desktop-console` 与浏览器授权路由及其注册入口，旧业务构建缺少自动连接能力时拒绝打包。随后将 DMG/ZIP 或 Inno EXE 输出到 `release/<目标>/<应用版本>/`，与该目录服务产物合并 manifest.json 和 SHA256SUMS，更新 `<目标>/channels/<渠道>.json` 的 desktop 节点并保留 service 节点，不重新编译业务代码或发布。版本变化或业务能力更新后先执行 `pnpm build`，只重打桌面包或执行 `build:source` 不会刷新固定业务归档。

启动上下文只走继承管道；它可能包含代理认证，不能写入日志或状态文件。宿主与 guardian 交接时核对有效配置/环境摘要；重试发现变化须退出并重新打开应用。Token 只响应显式复制请求，不在浏览器 URL 或普通日志中传递。

首次就绪及菜单“打开控制台”使用 `__desktop-console` helper 重新核验原实例，并取得 60 秒、单次兑换的浏览器授权码。宿主比对原实例 ID、PID、启动时间、进程指纹与地址后，打开带 `#keiko_pair=<code>` 的控制台；网页立即移除 fragment，同源兑换并验证状态后自动进入任务台。授权码只保存在 Gateway 的有界内存中，创建和兑换限定直连本机，兑换须精确匹配本机 Origin。退出请求等待 helper 结束并丢弃迟到结果；自动授权失败可复制凭据手动连接。此链路尚未构建或运行验收。

正常退出请求 Gateway 共用生命周期并等待整个受管执行退出；只有失联或异常退出的兜底才允许强制回收。停机失败保留 lease 和控制入口。连接已鉴权的外部服务时不取得所有权，退出宿主不停止它。根进程退出与进程树退出分别处理，读取完停机帧后才判断是否正常退出。

启动预检及外部身份/凭据 helper 也由宿主持有：退出请求先等待 helper 结束，丢弃迟到结果，不在退出期间继续拉起 guardian 或复制 Token。macOS helper 启动失败关闭本端管道，超时终止有最后回收期限；退出交接写入失败时 guardian 返回失败。Windows 部分创建的 Job/管道/属性列表须清理，等待 API 异常不冒充退出结果。上述仍需分别在两平台执行启动即退出和启动失败场景核验。

guardian 确认进程组/Job 为空后，通过自己的私有 helper 写入 `<dataRoot>/runtime/desktop-exit.json`，记录完整 owner、graceful、退出码与完成时间；写入前再核对 guardian/native 入口和原 Gateway 状态，失败不冒充正常交接。后续独立更新协调器仍须核对宿主与 guardian 都退出，不能把该记录单独当作替换许可。

`desktop-distribution.ts` 在旧应用保持运行时准备固定完整候选：macOS 检查 ZIP 文件头/目录、路径、类型、总量及解压资源，核验 APP 封印、签名证书、系统信任和随附服务快照；Windows 核验完整安装 EXE 摘要及 Authenticode，并在安装后以发行清单绑定的 hostFilesSha256 复核宿主/.NET 完整树。已正式签名的应用禁止降为 unsigned，升级须保持同一签名团队/发布者。

页面只提交已查看候选；独立系统任务从 `desktop-installation.json` 核验真实安装归属，准备完成后通过私有运行记录与 Gateway→guardian→host 管道通知宿主正常退出。协调器同时核对退出交接、宿主/guardian/Gateway 指纹及安装目录引用，再替换完整应用。macOS 在同卷保留旧 APP，以原位置替换并通过 LaunchServices 重开；Windows 核对原账号 Inno 安装根，静默运行完整 EXE，另用一次性任务启动新宿主，避开更新器 Job。启动任务无触发器和自动重试，正常应用无运行时长限制，健康核验后只注销任务定义。

系统设置始终展示当前运行版本，最近更新记录另列开始时间与目标版本。桌面准备阶段区分“下载并校验更新包”“准备应用文件”和“等待原应用退出”，实际替换只发生在后续阶段。操作已结束且当前应用版本等于失败记录的目标版本时，页面说明这是历史失败记录，不再提示执行该旧操作的恢复脚本，也不把旧失败改写为成功。独立更新任务的 `update.log` 记录操作开始、退出等待进程的变化及脱敏后的失败原因；退出超时消息列出仍存活的宿主、guardian 或 Gateway 及 PID，不以延长等待或强制结束进程代替正常退出核验。以上显示及诊断调整尚未构建或运行验收。

应用级事务位于私有状态根 `desktop-installations/<安装根摘要>/operation.json`，数据根的 `runtime/desktop-update.json` 只保存固定索引。协调器失联或恢复未提交时，新启动在开库前阻塞；候选已就绪但未提交时继续关闭业务写入。失败保留原程序、完整候选及操作目录的 `resume.sh` / `resume.ps1`，由原账号执行恢复同一操作；候选可能开过数据后不自动降级。恢复先确认旧任务和子进程均退出，未知 spawn 继续阻塞；不会重新解析渠道。以上均为源码边界，尚未完成平台运行验收。

完整命令、签名/公证及固定运行环境见 [构建与发布](../../docs/build-and-release.md#独立桌面打包)，私有配置、目录和环境优先级见 [配置参考](../../docs/configuration.md)，范围及剩余工作见 [实施规格](../../docs/specs/npm-distribution-and-desktop-launcher.md#11-实施拆分与待定事项)。
