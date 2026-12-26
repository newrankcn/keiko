# Keiko Gateway 安装与服务管理

统一分发已接入 npm CLI、通用业务构建、目标完整服务包、新 OSS 安装脚本与 CLI/受管服务页面事务更新源码，尚未完成运行验收。当前 0.2.0-alpha.13 六包及固定生产输入已通过只读核验，尚未完成 Linux 安装和运行验收。桌面宿主后续修改仍须独立构建。完整包使用随附 Node + JS 入口，macOS/Windows 原生桌面应用及独立打包已接源码，尚未运行验收。当前构建命令见[构建与发布](./build-and-release.md)。

## 新分发的本地验证入口

普通 npm 服务在对应六包实际发布后，可在仓库之外通过 `npm install -g keiko@<完整版本>` 安装命令，再显式执行 `keiko gateway run` 或 `keiko gateway install`。安装 npm 包本身不注册服务、不初始化业务库或启动浏览器；第三方依赖按 npm 声明独立解析，不声称与官方完整包快照一致。

Linux npm 路线先准备兼容 Node >= 24.18.0，使用有读权限的真正 npm registry 安装；不执行平台服务包装配或旧 OSS 安装脚本：

```sh
npm install -g keiko@<完整版本> --registry <npm仓库地址> --include=optional --ignore-scripts --no-fund
keiko gateway prepare --json
keiko gateway run --data-root "$HOME/.keiko-npm" --port 16371
```

`prepare` 只检查 Node/SQLite/rg，缺少兼容 rg 时自动从固定官方来源下载并校验，不需要手工使用系统包管理器安装 rg；不创建业务数据。显式 `KEIKO_RG_PATH` 或 `--rg-path` 错误不会被自动替换。`run` 只预检，不联网安装；上例启动后才初始化独立数据目录。前台验证后按 Ctrl+C 并等待退出，再执行 `keiko gateway install --data-root "$HOME/.keiko-npm" --port 16371` 注册后台服务，安装命令也会准备资源并固化工具路径。Linux 普通账号优先用户级 systemd；无用户 bus 时请求 sudo 注册以原账号运行的系统服务，也可显式 `--scope system`。直接 root 安装到其他账号时，应先由目标账号执行 prepare，再用 `--rg-path` 传入已准备的绝对路径，避免工具归 root。服务名固定，测试目录不能隔离已有服务注册；切换旧安装前须先解除原注册，保留业务数据。

以上资源准备入口已接入源码，仍须使用包含该改动的新业务归档实际验证。既有归档不会随源码修改自动变化；普通 npm 升级由用户显式停机、npm 更新、重新登记服务处理，不使用旧 `keiko update`。

本地完整服务包由 `pnpm release:service --target <平台-架构>` 生成，位于 `release/<目标>/<版本>/`，对应下载源 `<下载根>/<目标>/<版本>/`。同平台同版本的桌面与服务产品共用 manifest.json 和 SHA256SUMS；服务安装读取统一清单的 service 条目。校验包与清单/摘要后解压到独立固定程序目录，Unix 使用 `bin/keiko`，Windows 使用 `bin\keiko.cmd`：

```sh
/绝对路径/程序目录/bin/keiko --version
/绝对路径/程序目录/bin/keiko gateway run --data-root /绝对路径/独立验收数据 --port 16371
```

前台验证会在打开业务库前核对随附资源和快照，固定 Node/rg 与子进程命令目录。确认程序目录长期保留后，可使用同一 CLI 的 `gateway install` 显式注册服务；Windows 使用包内托管器隐藏控制台，macOS 服务包不注册桌面 APP。服务名仍为固定名称，仅换数据根不足以隔离已有服务，安装验证应在独立账号或虚拟机中进行。

旧安装切换为新分发时，由用户先按原方式停止并解除旧服务注册、卸载旧程序入口，再安装新版；默认保留配置、凭据和业务数据，复用数据目录仍须通过现有兼容性检查。不能把新包覆盖到旧 SEA 安装树，不能用下文旧安装脚本下载新格式产物；新安装与更新使用下节的独立脚本和事务；桌面产物由独立 release:desktop 源码生成，尚未实际打包/安装验收；不通过服务脚本安装桌面应用。

## 新 OSS 完整服务安装与更新

以下命令对应已接入源码的新链，须先生成并上传同版本完整包、清单及渠道；目前没有这些命令已在目标系统通过验收的结论。安装器不要求外部 Node/npm，下载一个本机完整包并校验后显式注册服务。

Unix 在原服务账号下执行（不要整体 sudo）：

```sh
bash scripts/distribution/install.sh --version <完整服务版本> --data-root /绝对路径/业务数据
# Linux 可显式选择 --scope user 或 --scope system；后者由 CLI 按需请求 sudo。
```

Windows 使用新脚本：

```powershell
powershell.exe -NoProfile -File scripts/distribution/install.ps1 -Version <完整服务版本> -DataRoot C:\KeikoData
```

脚本支持渠道、预置源及显式下载源，Unix 为 `--channel` / `--source` / `--registry`，Windows 为 `-Channel` / `-Source` / `-Registry`（`--source` 与 `--registry` 互斥）。通道默认 `stable`，官方内置两个预置发行源：`github`（`https://github.com/newrankcn/keiko/releases/`）与 `newrankcn`（国内阿里云 OSS 镜像，`https://niop-github-obj.newrank.cn/keiko/releases/`）。通用安装脚本统一由 GitHub 分发（默认源为 `github`），需要从国内阿里云 OSS 镜像下载安装包时，只需在执行脚本时传入 `--source newrankcn` / `-Source newrankcn`（或环境变量 `KEIKO_SOURCE=newrankcn`），也兼容通过 `--registry` / `KEIKO_REGISTRY` 传入预设名或任意同构静态 HTTPS 镜像根。`--cli-only` / `-CliOnly` 只登记程序和命令，不注册或启动服务。安装目录默认 Linux `~/.local/share/keiko-service`、macOS `~/Library/Application Support/KeikoService`、Windows `%LOCALAPPDATA%/KeikoService`；业务数据独立保留。

安装器核对原始归档的大小和 SHA-256，检查归档路径及类型，并解压到私有目录。安装时核对落盘文件清单及元数据，启动时核对版本和核心入口。完整包的资源预检实际执行随包 `rg --version`。安装锁、进程身份和进程组协调失败保留原错误码；工具检查失败显示具体路径及脱敏原因。若随包 rg 或独立资源预检成功、安装时失败，应检查安装事务中的子进程调用，不能仅凭旧版“rg 路径不可执行或版本不兼容”提示认定工具损坏或清空业务数据。短命子进程登记与退出清理已在源码分开，尚未运行验收；既有完整包须重新构建分发后才包含修复。

这里的 registry 指 OSS/HTTPS 静态下载根。新版安装器及完整服务包、桌面应用的更新只下载清单和完整包，不执行 npm/pnpm，也不读取用户 `.npmrc`、`NPM_CONFIG_USERCONFIG`、`NPM_TOKEN` 或 `NODE_AUTH_TOKEN`。公开源默认匿名访问；受限自定义源仅使用显式 `KEIKO_REGISTRY_AUTH`（完整的 `Bearer <token>` 或 `Basic <base64>`），且只向所选下载根内的地址发送，不随重定向转发到其他范围。遇到 HTTP 401/403，应检查对象访问权限和下载源访问规则。

### 从系统设置重启

在 Web 控制台打开「系统设置 → 服务」，点击「重启」。操作等同于对当前受管服务执行 `keiko gateway restart`，不检查或安装更新。连接会暂时中断，页面确认新进程就绪后自动重连；在途会话按原有规则恢复，部分任务可能需要手动继续。若有待恢复的备份，确认后会在启动时生效。

页面只支持能够核实进程归属、账号和数据根的 Keiko 后台服务（包括符合条件的 npm 注册服务），且需有可用的一次性系统任务设施。Linux 系统服务只用现有非交互授权，不收集口令；不具备条件时在服务所在设备使用 CLI。前台或容器按原启动方式重启，桌面应用退出后重新打开。如果地址或登录凭据在重启后变化，请使用 `keiko gateway status` 查看实际监听地址，并按需重新连接或登录。

以下是后续受管更新命令：

```sh
keiko update --channel alpha
# 切换至国内阿里云 OSS 镜像源更新：
keiko update --source newrankcn
# 也可固定完整版本：
keiko update --target-version <完整服务版本>
```

Web 控制台「系统设置 → 版本与更新」也支持在 `GitHub（官方源）` 与 `Newrank（国内镜像）` 之间即时切换（同时适用于受管服务包与桌面应用），保存后立即作用于后续检查更新、页面一键更新与同数据根下的 `keiko update`。

固定完整候选后，CLI 在下载时校验归档 SHA-256，并在启动新版本前完成解包和提交。Unix 服务更新只解压一次。同盘候选目录通过原子重命名提交，跨卷交接先复制到同盘暂存目录。更新日志报告下载进度，连接等待和正文无进展均有超时。原本运行才启动新版本，原本停止保持停止，未注册保持未注册，自启状态保留。可能运行过新版本后不自动回退旧数据库；中断后原账号重跑 keiko update 恢复原候选，不删除事务锁。

准备或资源预检失败后，可通过安装脚本选择新版本，或使用 `keiko update --target-version <新版本>` 重试。只有旧协调器及登记子进程均已退出、事务位于 `preparing` / `prepared` / `failed`、确认候选尚未打开业务数据，且安装记录、命令入口和服务状态与原状态一致时，才会以新事务替换旧候选。旧版本目录和业务数据保留；普通 `keiko update` 仍恢复原候选，不随渠道推进换包。已经进入切换、可能开库或原状态未恢复时继续要求恢复原事务。该行为已接源码，须使用包含修复的完整包，尚未运行验收。

用户级受管服务及由原安装账号运行的 Linux 系统服务可在页面更新，要求安装归属、运行账号、数据根和独立任务环境可核验；系统服务另需已有的非交互 sudo 授权，权限不足时使用终端更新。页面执行器在独立系统任务中使用随附 Node 和单文件协调器副本。Windows 同时暂存任务启动器。普通 npm 安装仍显式停机后由 npm 管理，不使用此更新事务。

Gateway 先启动基础 HTTP 并发布运行版本，安装器核验健康后提交安装；历史任务、输入及渠道队列、后台 Worker 在更新门禁解除后自动恢复。恢复期间 `/health` 和 `/v1/gateway/status` 可供安装器核验，普通业务接口返回 `GATEWAY_NOT_READY`，不提前接受新任务。安装成功不等于历史任务已全部执行完成，无需二次重启；日志依次记录 `HTTP listen`、可能出现的 `waiting for installation commit`、`run recovery` 及业务准入开放。安装终端会显示核验、切换、启动和提交阶段；各平台本次启动业务日志已有明确失败时及时返回错误码和原因，不再仅等待就绪超时。以上已接源码，尚未运行验收，需使用包含修改的新完整包。

仅注销服务使用 `keiko gateway uninstall`，成功后清除该安装的数据根登记，保留程序和业务数据。

新格式官方受管完整包增加独立程序卸载入口（源码已接入，尚未运行验收）：

```bash
keiko uninstall --json
# Linux 同时存在用户/系统服务时显式选择
keiko uninstall --scope system --json
```

命令先核对安装归属并停机、注销所属服务；Linux 系统服务在原终端请求必要的 sudo。随后由系统一次性任务等待原 CLI 退出，复查程序引用、固定的程序路径与文件大小，并校验控制文件摘要，再删除该安装的稳定命令及程序目录。无用户 bus 的 Linux 使用一次性系统任务，以原安装账号运行，创建任务需要管理员权限。`accepted: true` 只表示受理，最终以返回的 `resultFile` 中 `stage: succeeded` 为准。

卸载结果、日志及恢复包装器位于原账号缓存目录的 `service-uninstall/runtime/update-runner/<operationId>/`。失败保留独立运行环境，按返回的 `resume` 命令恢复；部分清理后的恢复仍使用原固定文件清单，不扩大删除范围。成功后包装器清理临时运行环境，保留诊断记录。用户数据、配置、Token、外部工作目录、系统 Node 及外部工具均不删除；未知文件、被修改的命令和仍被进程引用的程序会阻止清理。普通 npm 仍需先注销服务，再用 npm 移除包；旧安装不由该命令接管。

## 桌面应用（源码已接，尚未运行验收）

### 桌面安装包下载与首次启动

桌面应用提供 macOS 与 Windows 原生安装包（内含随附服务与运行时，无需预装 Node.js 或 .NET；Linux 请使用上方 CLI/服务安装方式）：

- **国际源（GitHub Releases）**：在 [GitHub Releases](https://github.com/newrankcn/keiko/releases) 选择目标版本并下载对应安装包。
- **国内镜像源（阿里云 OSS）**：按 `https://niop-github-obj.newrank.cn/keiko/releases/<target>/<version>/<filename>` 下载；对应平台当前最新稳定版本号可从 `https://niop-github-obj.newrank.cn/keiko/releases/<target>/channels/stable.json` 的 `desktop.appVersion` 字段读取。

| 平台 | `<target>` | 安装包文件名（`<filename>`） |
| --- | --- | --- |
| macOS（Apple Silicon） | `darwin-arm64` | `Keiko-<version>-darwin-arm64.dmg` |
| macOS（Intel） | `darwin-x64` | `Keiko-<version>-darwin-x64.dmg` |
| Windows（x64） | `win32-x64` | `Keiko-<version>-win32-x64-setup.exe` |
| Windows（ARM64） | `win32-arm64` | `Keiko-<version>-win32-arm64-setup.exe` |

安装与未签名首次启动放行说明：

- **macOS**：双击 `.dmg` 并将 `Keiko.app` 拖入「应用程序（Applications）」后启动。当前预构建包为未签名（unsigned）构建，如首次启动被系统 Gatekeeper 拦截，可前往 **系统设置 → 隐私与安全性** 点击「仍要打开」，或在终端执行 `xattr -dr com.apple.quarantine /Applications/Keiko.app` 后重新打开。
- **Windows**：双击运行 `-setup.exe` 完成当前用户安装。如触发 Windows SmartScreen 提示，点击「更多信息 → 仍要运行」继续安装。

### 运行机制与更新事务

桌面由独立 `pnpm release:desktop --target <目标>` 消费已完成的固定服务包构建，应用版本读取代码清单，见[独立桌面打包](./build-and-release.md#独立桌面打包)。macOS 载体为 DMG 内的 Keiko.app，复制到 Applications 后打开；Windows 为当前用户 EXE 安装器，程序和快捷方式不要求终端、外部 Node 或 .NET。缺少正式签名身份的产物明确为 unsigned，不能据此宣称已具备正式分发体验。

打开应用只在本次 Gateway 就绪后打开默认浏览器，关闭浏览器不停止服务；菜单栏/托盘可再次打开控制台或复制 Token。Token 只进入显式剪贴板操作，不在 URL 中传递。选择退出会等待所属服务与进程树退出，停机失败可重试；不以隐藏图标表示退出完成。已有同目录服务时先核验归属，用户可选择连接，退出此时只关闭启动应用。

私有启动配置为 macOS `~/Library/Application Support/Keiko/desktop.json`、Windows `%APPDATA%/Keiko/desktop.json`；字段、私有权限和生效边界见[配置参考](./configuration.md)。桌面不用终端 profile，默认数据仍为 ~/.keiko，不另建数据根绕过实例锁。

桌面页面使用独立应用渠道，应用版本与随附服务版本分别展示；“立即更新”已接独立完整应用事务源码。原应用运行时准备完整候选，准备失败不退出原应用；完成校验后正常停止宿主/guardian 与所属服务，再替换并重开。macOS 在同一父目录保留原 APP；Windows 只升级注册表确认的原账号、原安装根，使用完整 EXE，不单独替换随附服务。已正式签名安装不降为 unsigned，签名团队/发布者必须连续。目录不可写、来源不明或独立任务设施不可用时，页面报告不支持，不隐式提权。

中断后在操作目录 `runtime/update-runner/<operationId>/` 保留日志、独立协调器副本与固定候选。由原账号执行 `resume.sh`（macOS）或 `resume.ps1`（Windows）恢复同一操作；需先确认原任务/子进程已退出，未知启动事实阻塞恢复。应用重开时先检查未完成事务，避免绕过维护门禁；候选可能开库后不自动启动旧程序或降级数据库。源码尚未实际打包、安装或运行验收。

Windows 卸载器要求先退出宿主与 guardian，保留业务数据及私有启动配置；macOS 删除应用前也须先退出。

## 旧版 SEA/OSS 安装参考

下文保留旧发行格式的安装、服务发现和故障处理说明，仅供已有安装管理使用。旧脚本读取 `registry/` 与 `@keiko/native-*` 平台归档，不读取新的完整服务版本清单；新的构建与导出不会生成这些旧对象。

## 安装 CLI

### 直接安装（无需 Node/npm）

获取本仓库的 [install.sh](../scripts/install.sh) 或 [install.ps1](../scripts/install.ps1)，保存后执行。在仓库根目录的示例：

```bash
# macOS / Linux glibc
bash scripts/install.sh
# stable 尚未发布时，明确选择已经发布的 beta 通道
bash scripts/install.sh --channel beta
```

```powershell
# Windows PowerShell 5.1 或以上；执行策略只作用于本次进程
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Channel beta
```

维护者完成 [GitHub Releases 发布](./build-and-release.md#oss-本地导出) 或自建静态镜像部署后，可通过以下通用安装脚本（统一从 GitHub 获取）下载并安装新版完整服务包；国内环境建议附加 `--source newrankcn` / `-Source newrankcn` 从阿里云 OSS 镜像加速下载产物：

```bash
curl -fL https://github.com/newrankcn/keiko/releases/download/channels/install.sh -o install-keiko.sh
bash install-keiko.sh --channel stable
# 使用国内阿里云 OSS 镜像安装预发布通道（如 alpha）：
bash install-keiko.sh --source newrankcn --channel alpha
```

```powershell
Invoke-WebRequest -Uri https://github.com/newrankcn/keiko/releases/download/channels/install.ps1 -OutFile install-keiko.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install-keiko.ps1 -Channel stable
# 使用国内阿里云 OSS 镜像：
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install-keiko.ps1 -Source newrankcn -Channel stable
```

如使用历史 SEA 脚本（根 `scripts/install.sh` / `scripts/install.ps1`），因不再内置私有默认源，需显式传入 `--registry <https-registry-url>` 或设置 `KEIKO_REGISTRY`。两份新版脚本默认指向 GitHub Releases（`https://github.com/newrankcn/keiko/releases/`），也可通过 `--registry` / `-Registry` 切换到任意兼容静态镜像根；后续 `keiko update` 沿用安装记录中的来源。

安装脚本与主程序使用同版本完整产物，通过 `__install-cli` 完成安装交接。

首次默认安装 CLI、准备命令入口、初始化配置和 Token、注册并启动 Gateway，检查服务就绪和实际版本后显示本机访问地址。无需手动执行 `gateway install` 或 systemctl。需要提前准备配置或仅使用 CLI 时，使用 `--cli-only` / `-CliOnly`；该选项也跳过已有服务更新。默认安装会启动应用并按既有迁移链初始化或升级数据，已有数据目录与凭据保留。

Linux 首次安装探测用户级 systemd bus；可用时注册用户服务，无用户 bus 的服务器和 LXC 自动选择系统服务，并请求 sudo，以当前普通账号运行 Gateway。CLI 生命周期命令支持 `--scope user|system` 显式选择；已有服务以实际定义中的运行用户、数据根、环境、端口和 Token 文件为准。两种作用域同时存在且无法通过数据根区分时，必须指定 scope。

Linux 安装脚本通过 sudo 启动时，会先回到 `SUDO_USER` 对应的原账号执行，避免把 CLI 安装到 `/root`；传入的安装参数保留。建议直接使用原账号运行脚本，让 Keiko 在需要时请求权限。通过标准输入运行且无法重新读取脚本时，整体 sudo 安装会在下载和写入前拒绝，并提示改用原账号。

系统级 systemd unit 以 root 所有、`0644` 保存，其中只有非敏感启动参数与 Token 文件路径。旧版 `0600` unit 无法由运行账号读取时，新版 CLI 在服务发现前请求一次 sudo，核对 Keiko 托管标记、定义格式和原运行账号后，仅将该 unit 修正为 `0644`；不修改 Token、配置或数据目录权限，也不因此重启服务。用户级定义与凭据仍按原有私有权限保存。

| 平台 | 默认程序目录 | 默认命令入口 |
| --- | --- | --- |
| macOS | `~/Library/Application Support/keiko` | `~/.local/bin/keiko` |
| Linux glibc | `~/.local/share/keiko` | `~/.local/bin/keiko` |
| Windows | `%LOCALAPPDATA%\Keiko` | `%LOCALAPPDATA%\Keiko\bin\keiko.cmd` |

支持六个平台目标（macOS、Linux glibc、Windows 的 x64 / arm64）。macOS 的 Rosetta 终端选择本机 ARM64 产物，Windows 按操作系统架构选择。Linux musl 不支持；最低系统要求遵循内置 Node 24.21.0 的官方支持范围。Shell 依赖系统 Bash、curl、tar、awk、OpenSSL 等常用工具，Windows 依赖系统 `tar.exe`；不会安装额外工具或在用户机器编译。

| 选择 | Shell 参数 | PowerShell 参数 |
| --- | --- | --- |
| 固定完整版本 | `--version <version>` | `-Version <version>` |
| 通道，默认 stable | `--channel <tag>` | `-Channel <tag>` |
| HTTPS registry | `--registry <url>` | `-Registry <url>` |
| 程序目录 | `--install-dir <path>` | `-InstallDir <path>` |
| 命令目录 | `--bin-dir <path>` | `-BinDir <path>` |
| 不修改用户 PATH | `--no-modify-path` | `-NoModifyPath` |
| 仅安装 CLI，不更新或启动服务 | `--cli-only` | `-CliOnly` |
| Gateway 数据根 | `--data-root <path>` | `-DataRoot <path>` |
| root 安装的 Linux 运行账号 | `--run-as-user <user>` | 不适用 |

路径可包含空格、中文；Shell 下请用引号包围。现有安装的命令目录不能更换，命令目录不能位于内部版本或锁目录。Unix 安装目录和命令目录不接受符号链接或含 `:` 的路径；Windows 不接受符号链接及包含 `"`、`;` 或控制字符的路径。

历史 SEA 直接安装不再内置私有默认源，须通过 `--registry` / `KEIKO_REGISTRY` 显式指定静态 registry（例如 `https://mirror.example.com/keiko/release/registry/`），从中读取主包完整元数据、从 `dist-tags` 查询通道版本，再从平台包完整元数据的 `versions[版本]` 读取同版本归档地址和摘要；直接更新使用相同查询方式，不依赖 registry 提供包名下的通道或版本子路径。`stable` 对应 `latest`，不存在时明确失败，不自动转向 beta。指定预发布版本而未指定通道时，沿用构建的 tag 规则（例如 `0.1.22-beta.2` 记为 beta，数字首段记为 next）；不接受版本范围、`v` 前缀或 `+metadata`。

公开 OSS 下载不需要认证；自定义受限源的认证读取 `NPM_CONFIG_USERCONFIG` 指定文件（兼容小写变量），否则读取用户 `~/.npmrc`。支持按主机和路径限定的 `_authToken`、`_auth`、`username` + Base64 `_password` 及 `${ENV}` 替换；不读取当前项目或 npm 全局配置。示例中的环境变量须提前设置：

```ini
//registry.example.com/npm/private/:_authToken=${KEIKO_NPM_TOKEN}
```

`KEIKO_REGISTRY` 可选择直接安装/更新仓库；`KEIKO_REGISTRY_AUTH` 可临时提供完整的 `Bearer <token>` 或 `Basic <base64>` Authorization，范围仅限所选 registry。每次重定向重新匹配认证，凭据不转发给不匹配的地址，也不保存到安装记录。只设置 `.npmrc` 的 `registry=` 不改变直接安装仓库，需使用上述参数或环境变量。

安装前检查命令冲突，其他来源的 `keiko` 入口存在时停止，由用户解决冲突后重跑。下载依次校验 npm 归档摘要、内层归档 SHA-256、平台/版本及完整文件清单，解包前拒绝越界路径、链接和特殊文件。

完整产物保存在 `<程序目录>/releases/<version>-<digest>/`，`installation.json` 保存当前版本及无凭据的仓库/通道，固定命令入口引用该版本。`.keiko-direct-install-v1/` 标记首次安装归属，`installation-pending.json` 用于恢复记录和入口切换中断；重跑时先恢复，不接管非托管目录。旧版本保留，不自动删除仍可能被进程使用的文件。Windows 仍包含 `keiko.exe` 和后台启动器 `keiko-service.exe`，`keiko.cmd` 是终端命令入口。

命令目录已在 PATH 时不修改 Shell 配置。Linux 命令目录不在当前 PATH 时，由 Keiko 请求 sudo 创建 `/usr/local/bin/keiko` 链接，指向本安装的固定命令入口；不覆盖其他安装的命令，升级不需要重建链接。常规 Linux PATH 包含 `/usr/local/bin`，同一终端即可执行 `keiko`。用户安装目录和 CLI 文件仍由原用户持有，管理员仅创建链接和管理系统服务。

需要补充用户 PATH 时，bash 修改 `.bashrc` 和实际登录配置文件，zsh 修改 `.zshrc`（支持 `ZDOTDIR`），Windows 更新用户 PATH；带 Keiko 标记的块可重复应用。PowerShell 脚本同步刷新自身 PATH，通过独立 `powershell.exe` 执行时父终端仍需重新打开。安装后的服务操作始终使用绝对路径，不依赖父终端立即刷新。其他 Shell 且没有可用的全局入口时提示手工设置；`--no-modify-path` / `-NoModifyPath` 同时禁用自动 PATH 修改和 Linux 全局链接。

重跑安装脚本可以安装指定版本，并同步已安装 Gateway；拒绝降级。后续常规升级使用 `keiko update`，无需下载脚本或外部 Node/npm，具体行为见下文。

### 旧版 npm 开发库

旧版 npm 仓库的 `@keiko/protocol`、`@keiko/workspace`、`@keiko/mcp-runtime`、`@keiko/extension-runtime`、`@keiko/pi-runtime` 和 `keiko` 用于程序依赖和二次开发，该格式没有 CLI bin。当前源码已恢复统一主包的 CLI，具体行为以前面的新分发说明为准；旧版本不会因本次源码修改自动获得命令入口。

开发包由维护者执行 `pnpm run deploy` 发布，六个平台安装包只分发到 OSS。独立版本的 `@keiko/extension-api` 仍遵循 [Extension API 发布流程](./build-and-release.md#extension-api-包)。

Gateway 数据保存在运行用户的 `~/.keiko`，可由 `KEIKO_HOME` 或 `--data-root` 覆盖，与 npm 开发依赖及 CLI 程序目录独立。历史 npm CLI 安装请按下文 [迁移步骤](#从旧-npm-安装迁移) 改为 OSS 脚本安装，不删除已有数据目录。

## 开发环境

在仓库根目录执行：

```bash
pnpm install --frozen-lockfile
pnpm build:source
pnpm keiko gateway status --json
```

Gateway CLI 位于 `apps/gateway/dist/cli.js`。开发环境也可以直接前台运行：

```bash
pnpm keiko gateway run --env development
```

Gateway 开发环境默认端口为 `16370`，发布/生产环境默认端口为 `16369`；可用 `--port` 或 `PORT` 覆盖，`--port` 优先。根目录 `pnpm dev` 构建 Gateway 与 Web 静态产物后直接前台运行开发模式 Gateway（`http://127.0.0.1:16370`）；若单独运行 `@keiko/web` 的 Vite 开发服务器，其代理目标默认连接 `16370`，也会跟随 `PORT` 覆盖。

前台 `gateway run` 与直接执行 `dist/index.js` 使用同一退出协调：启动中收到 `SIGINT` / `SIGTERM` 时停止后续启动和就绪公布，等待已进入的阶段收口后关闭资源；正常退出只在关闭成功后返回。停机失败会报告原因并保留进程、未释放的保护资源和信号处理器，可再次发送上述信号重试。不会在停机 `finally` 中强制退出。此行为已接入源码，尚未构建或运行验收，不新增配置项。

开发默认数据根为 `~/.keiko-dev`。数据库维护要求已转为保留用户数据的稳定升级，结构变化须提供版本化 SQL 迁移并保留已发布升级链；配置、模型凭据和会话数据应在正常升级中保留。

本次按全新安装启用 Drizzle Kit 基线，不兼容旧的无迁移记录数据库或旧单库；重装时须显式选择新数据目录，重装 CLI 或 Gateway 服务不会自动清空原数据。基线之后的升级由 Gateway 在实例锁保护下执行各角色的版本化 SQL 迁移，不要求重新配置模型、凭据或丢弃会话。首个基线应用后的 `user_version` 为 1，后续等于该库已应用迁移的数量；宿主配置格式号仍为 1。缺失或被修改的迁移记录、未知源结构及超出当前程序的版本会被拒绝，原文件保留，不得手工修改 `user_version` 伪装迁移。源码已接入，尚未构建或运行验收，完整边界见[数据库 DDL 维护](./database-schema.md)。

## 安装 Gateway

安装命令会：

1. 解析 `KEIKO_HOME` 或默认数据目录 `~/.keiko`；root 安装时 `~` 指向 Gateway 运行用户的主目录。
2. 在 `<dataRoot>/config/gateway-token` 生成或复用 Gateway Token。
3. 以用户私有权限写入 Token 文件，不把 Token 写入服务定义或 `<dataRoot>/keiko.json`。
4. 注册平台服务、配置开机或登录自启并默认启动；系统级服务显式写入 `User=`，不继承安装进程的 root 权限。
5. 通过 `/health` 和 `/v1/gateway/status` 检查应用层状态。

非敏感运行配置默认保存在 `<dataRoot>/keiko.json`，即生产环境的 `~/.keiko/keiko.json`。当前实现只读取当前格式，不自动转换旧设置文件；后续格式变化须明确兼容或转换路径，保留原配置，不以重新安装作为常规升级方式。
该文件仅由 Gateway 读写，不保存 Desktop 的主题、布局、最近选择等设备偏好。

`keiko.json` 的完整字段、模型配置、凭据隔离和企业微信示例见[Gateway 配置参考](./configuration.md)。

```bash
keiko gateway install
```

服务定义使用 `KEIKO_GATEWAY_TOKEN_FILE` 指向 Token 文件：

- macOS：LaunchAgent，直接运行固定目录 `service[-profile]/keiko.app` 内的专用程序，并通过应用元数据关联名称
- Linux：优先使用可用的 systemd user service；无用户 bus 时自动请求 sudo 注册 `/etc/systemd/system` 下的系统服务，以当前普通账号运行
- Windows：Task Scheduler 运行 GUI 子系统的 `keiko-service.exe`，通过 `CREATE_NO_WINDOW` 隐藏启动 `keiko.exe`；源码开发使用当前安装入口生成的 `.cmd` launcher

macOS 后台项目和活动监视器名称为 `keiko`，Linux 进程标题为 `keiko`，Windows 任务管理器“详细信息”为 `keiko.exe`，文件描述可能继续显示 Node 运行时信息。macOS 默认采用无需开发者证书的 ad hoc 签名，Developer ID 和公证不是名称显示的前提。

Windows 原生启动器等待 Gateway 退出并透传退出码，通过 Job Object 在计划任务结束时清理 Gateway 及其子进程。登录自启和 `gateway start/restart` 均不弹出控制台；手动执行 `gateway run` 仍在当前终端前台运行。最近一次服务启动的标准输出和错误输出保存至 `<dataRoot>/logs/gateway-console.log`，每次启动覆盖；业务诊断日志仍为 `logs/keiko.log`。旧安装须在更新 CLI 后执行 `keiko gateway install --force` 切换任务定义，单独重启不会修改旧任务。

Windows 服务状态查询使用 `powershell.exe -NoProfile -NonInteractive -Command` 执行可读的只读脚本，不使用 `-EncodedCommand`。启动轮询每轮复用一次查询的运行状态、最近运行时间与退出结果；Windows 启动和停止轮询间隔为 1 秒，减少反复创建 PowerShell 进程及编码脚本引发的杀毒软件告警。

安装或启动失败且回滚也失败时，CLI 会分别显示 `Installation error` / `Startup error` 和 `Rollback error`，包括失败的平台命令与退出码；`--json` 的 `error.message` 也保留这些原因。Windows 排查时可执行只读命令 `schtasks /Query /TN "Keiko Gateway" /V /FO LIST`，并查看上述控制台日志。尚未进入启动阶段时，控制台日志可能不存在或仍是上一次启动的内容。

三平台服务都从 `<dataRoot>/service[-profile]/` 下的完整固定副本运行，升级不会改变实际可执行文件路径。默认生产数据目录下的授权路径为：

| 平台 | 服务运行文件 |
| --- | --- |
| Windows | `%USERPROFILE%\.keiko\service\keiko.exe`，后台启动器为同目录的 `keiko-service.exe` |
| macOS | `~/.keiko/service/keiko.app/Contents/MacOS/keiko` |
| Linux | `~/.keiko/service/keiko` |

Windows 可按上述两个固定文件路径配置安全软件授权。自定义 `--data-root` / `KEIKO_HOME` 时使用对应数据根目录；profile 的固定目录为 `service-<profile>/`。

服务安装仍会校验并复制完整产物到 `<dataRoot>/runtime/native[-profile]/<version>-<digest>`，版本目录只用于暂存、回滚及保护仍被使用的资源。服务不引用 npm 或缓存目录，npm 升级不会替换正在运行的资源。更新已有服务执行：

```bash
keiko gateway install --force
```

直接安装可通过 `keiko update` 完成 CLI 升级与已有服务切换；旧 npm 安装须先迁移，详见下文“更新 CLI 与 Gateway”。

新程序准备完成后才更新服务定义，立即启动失败时恢复旧服务。三平台替换固定副本前都会停止旧服务；macOS 会等待旧注册与进程退出，Windows 会等待计划任务与 Gateway 退出，Linux 由 systemd 完成停止。固定入口与配置不变时不重写 plist，同摘要重装和重启不重复登记 macOS 应用。`--no-start` 保留旧进程与旧资源；已有固定副本且服务运行时，新版本在下一次 `keiko gateway start/restart` 才激活，在此之前系统自启仍使用旧固定副本。首次安装、切换安装方式或服务已停止时可先准备固定副本，保持原运行状态。

固定服务存在，但 `runtime/native[-profile]/installations.json` 缺少 `current` 时，新版 CLI 会完整校验固定副本与其对应的已登记版本副本，并以该固定副本的版本继续发现和启动；启动就绪且运行版本核对成功后才补回指针。只读发现不写索引，不从其他暂存版本中选择目标；索引缺失、归属不匹配或任一副本不完整时仍拒绝恢复。此恢复需升级到包含修复的 CLI；旧版报 `Fixed native service has no configured native installation` 时，Linux 可先通过 `sudo systemctl start keiko-gateway.service` 启动原定义，再核对安装索引，不手工猜测或填写版本。

固定路径消除每次更新改变可执行文件路径的因素，首次迁移可能再出现一次“App 后台活动”提示。ad hoc 签名缺少 Team ID，macOS 会忽略 LaunchAgent 的 Bundle ID 归属关联，因此是否完全消除后续通知仍须连续升级验证。旧 `node` 后台记录可能由系统缓存暂时保留，不自动重置全局后台项目数据库。

常用选项：

```bash
keiko gateway install --no-start
keiko gateway install --force
keiko gateway install --port 8123 --data-root ~/.keiko-work
keiko gateway install --token-file ~/.config/keiko/gateway-token
sudo keiko gateway install --run-as-user keiko
keiko gateway status --json
```

已有 Token 需要替换时必须使用 `--force`。不建议通过命令行参数传递长期 Token；`--token` 仅用于首次安装或明确的强制替换，安装后凭据从私有文件读取。

### 命令工具与服务环境

Bash、PowerShell 继承 Gateway 已获得的环境，保留原有 PATH 条目，并由 Pi 加入工具目录。后台服务的环境可能与终端不同；安装命令不会将安装终端的全部变量保存到服务定义。变量来源、Pi 保留变量和 Shell 启动文件边界见[配置参考](./configuration.md#bash-与-powershell-环境变量)。

Windows 可在系统设置中配置系统／用户环境变量，再确保启动 Gateway 的进程已取得新环境并重启服务。已运行进程不会自动重新读取系统设置；如果启动源仍持有旧环境，需要先刷新该启动源。PowerShell 可使用 Windows 自带的版本，无需安装 Git；Bash 需要可找到的 Git Bash 或 PATH 中的 `bash.exe`（例如 MSYS2／Cygwin）。没有 Bash 时应使用 PowerShell，Bash 工具不会自动回退。使用 WSL Bash 的跨系统变量传递遵循 `WSLENV` 等 WSL 原生规则。

Linux 的 systemd 服务不保证读取终端变量或 `/etc/environment`。额外变量通过独立 drop-in 配置，避免直接修改 Keiko 生成的主 unit。下面以默认用户级服务为例：

```bash
systemctl --user edit keiko-gateway.service
```

在编辑器中写入所需变量；路径替换为实际安装位置，PATH 应包含需要保留的系统命令目录：

```ini
[Service]
Environment="JAVA_HOME=/opt/jdk"
Environment="PATH=/opt/jdk/bin:/usr/local/bin:/usr/bin:/bin"
```

变量较多时可改用 `EnvironmentFile=/绝对路径/keiko.env`，文件每行写一个 `NAME=value`，不写 `export` 或 Shell 初始化命令。systemd 不进行 `$HOME`、`$PATH` 等 Shell 变量展开，应写实际值；配置文件缺失时服务会启动失败。

修改 drop-in 后重新加载服务定义并重启：

```bash
systemctl --user daemon-reload
systemctl --user restart keiko-gateway.service
```

仅修改环境文件内容时重启服务即可。系统级服务把上述 `systemctl --user` 替换为 `sudo systemctl`；使用 profile 时服务名改为 `keiko-gateway-<profile>.service`。当前 `keiko update` 会拒绝自动更新带 drop-in 的 Gateway，需自行维护自定义配置与升级流程，详见[Gateway 交接与失败恢复](#gateway-交接与失败恢复)。

macOS LaunchAgent 继承 launchd 提供的环境，当前终端的 `export` 不会自动传给它。先让 launchd 启动源获得所需变量，再重启 Gateway；Keiko 不主动加载用户 Shell 配置来补齐后台环境。

### Linux root 安装

通过普通用户执行 `sudo keiko gateway install` 时，Keiko 默认使用 `SUDO_USER` 作为 Gateway 运行用户。直接登录 root 时没有可靠的原始用户信息，必须显式指定已存在且拥有主目录的普通用户：

```bash
keiko gateway install --run-as-user keiko
```

纯 root 服务器尚无合适账号时，可先创建专用账号；Gateway 需要操作的项目目录也应单独授予该账号，而不是开放 `/root`：

```bash
useradd --create-home --shell /usr/sbin/nologin keiko
keiko gateway install --run-as-user keiko
```

安装阶段会临时切换到目标 UID/GID 初始化其 `~/.keiko`、配置和 Token，然后恢复 root 身份写入 systemd unit。这样不需要递归修改已有目录的所有权，也不会生成目标用户无法访问的 root 文件。

系统级 unit 使用 `WorkingDirectory=~`，由 systemd 按 `User=` 解析运行账号的主目录。该字段不使用 `ExecStart=` 的引号规则；旧版写入 `WorkingDirectory="/home/keiko"` 时，引号会被视为路径内容，导致 `bad unit file setting`。首次安装启动失败后会回滚并删除新 unit，因此随后 `systemctl status` 可能显示找不到服务，不代表最初未写入定义。

`0.2.0-alpha.8` 的系统 unit 权限及整体 sudo 安装归属问题会导致普通用户安装时报读取 `/etc/systemd/system/keiko-gateway.service` 的 `EACCES`，而整体 sudo 安装可能先更新了 root 的 CLI，再因入口归属不符停止。无需卸载正在运行的 Gateway。未发布修复版本时，可以先由原账号执行 `bash install.sh --channel alpha --cli-only --no-modify-path`，仅升级其 CLI；再用该 CLI 的绝对路径执行 `sudo ... gateway install --force --scope system --run-as-user keiko --data-root /home/keiko/.keiko` 更新系统服务，最后执行 `sudo chmod 0644 /etc/systemd/system/keiko-gateway.service` 修正 unit 权限。账号、路径以实际值为准，不修改 Token 文件权限，不需要删除 root 的旧程序目录。

旧版遇到此问题时，可先用 `sudo /home/keiko/.local/bin/keiko gateway install --run-as-user keiko --no-start` 保留已安装定义，再将 `/etc/systemd/system/keiko-gateway.service` 中的 `WorkingDirectory=` 改为 `WorkingDirectory=~`。执行 `sudo systemd-analyze verify /etc/systemd/system/keiko-gateway.service` 检查后，通过 `sudo systemctl daemon-reload` 和 `sudo systemctl start keiko-gateway.service` 启动。账号、安装目录或 profile 不同须使用实际值；源码修复需重新构建并升级后生效，旧版本再次生成 unit 仍会恢复旧写法。

`--run-as-user root` 仅作为隔离容器的显式兼容选项，裸机和普通 VPS 不推荐使用。系统级服务必须显式指定运行账号；`--force` 会重启已有服务，使新的运行身份立即生效：

```bash
keiko gateway install --force --run-as-user keiko
```

Keiko 不自动移动数据目录或递归更改所有权。服务数据根由当前配置与指定运行账号决定。

## 远程访问 Gateway

Gateway 内置 Web 页面，远程访问使用同一 HTTP 端口，不需要单独安装 Web 服务。默认监听回环地址，`gateway.bind: "0.0.0.0"` 可监听全部 IPv4 网卡；LXC 端口转发或反向代理须指向 Gateway 实际监听的地址和端口。云安全组和防火墙也须允许公网入口端口。

新版移除请求 Host 白名单校验。升级后，在服务运行账号的 `<dataRoot>/keiko.json` 中合并以下配置，保留其他现有字段。以公网 `26100` 转发到容器 `16369`、访问地址为 `http://47.99.176.156:26100` 为例：

```json
{
  "version": 1,
  "gateway": {
    "port": 16369,
    "bind": "0.0.0.0",
    "controlUi": {
      "allowedOrigins": ["http://47.99.176.156:26100"]
    }
  }
}
```

运行用户为 `keiko` 且数据根未覆盖时，文件是 `/home/keiko/.keiko/keiko.json`。修改后重启系统级服务：

```bash
keiko gateway restart
```

新版 CLI 自动识别用户级／系统级服务，系统级重启需要时由 CLI 调用 sudo。文件中显式配置的端口和绑定地址优先于服务定义中的旧参数，无需重装服务；已有 LXC 代理指向容器 `127.0.0.1` 时，`bind` 可保持 `loopback`。使用下文的 `publicUrl` 时，其 Origin 自动生效，无需在白名单中重复填写；仅使用旧式端口映射与 `allowedOrigins` 时，域名、端口或协议变化须同步调整白名单。公网 Web 建议使用 HTTPS。完整规则见 [Gateway 监听与远程访问](./configuration.md#gateway-监听与远程访问)。

### Nginx 反向代理

先在受信网络初始化 Keiko 管理员，再将站点对外开放。将下面的 `gateway` 字段合并到 `<dataRoot>/keiko.json`（或在「系统设置 → 网络访问」保存 `publicUrl`），并重启 Gateway：

```json
{
  "version": 1,
  "gateway": {
    "bind": "loopback",
    "port": 16369,
    "publicUrl": "https://tools.example.com/keiko"
  }
}
```

Nginx 在同机时可连 `http://127.0.0.1:16369`，跨容器时改为代理可达的实际地址和端口。`publicUrl` 描述浏览器看到的协议、端口和路径，而非上游监听；DNS、证书、安全组和 Nginx 均由部署方管理。若现有 `basePath` 已显式配置，必须与 URL 路径一致。若前置负载均衡终止 TLS 或映射端口，`publicUrl` 仍填用户实际访问的地址。

以下为直接由 Nginx 终止 HTTPS 的子路径示例。替换证书文件与域名，将 `map`、`limit_req_zone`、`log_format` 和 `server` 放在 `http {}` 内：

```nginx
map $http_upgrade $keiko_connection_upgrade {
    default upgrade;
    ''      close;
}
limit_req_zone $binary_remote_addr zone=keiko_login:10m rate=5r/s;
limit_req_zone $binary_remote_addr zone=keiko_oauth:10m rate=5r/s;
log_format keiko_no_query '$remote_addr [$time_local] "$request_method $uri $server_protocol" $status $body_bytes_sent';

server {
    listen 443 ssl;
    server_name tools.example.com;
    ssl_certificate     /etc/nginx/tls/tools.example.com.fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/tools.example.com.key;

    access_log /var/log/nginx/keiko-access.log keiko_no_query;
    limit_req_status 429;
    proxy_http_version 1.1;
    proxy_set_header Host tools.example.com;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;

    # 桌面一次性连接授权只走本机直连。
    location = /keiko/v1/gateway/browser-authorizations { return 404; }
    location = /keiko/v1/gateway/browser-authorizations/redeem { return 404; }

    location = /keiko/v1/auth/login {
        limit_req zone=keiko_login burst=10 nodelay;
        proxy_pass http://127.0.0.1:16369;
    }
    location ^~ /keiko/v1/mcp/oauth/callback/ {
        limit_req zone=keiko_oauth burst=10 nodelay;
        access_log off;
        # OSS Nginx 错误日志可能包含原始请求行；此敏感入口关闭该输出。
        error_log /dev/null crit;
        proxy_pass http://127.0.0.1:16369;
    }
    location ^~ /keiko/v1/streams/ {
        proxy_set_header Host tools.example.com;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $keiko_connection_upgrade;
        proxy_set_header Origin $http_origin;
        proxy_set_header Sec-WebSocket-Protocol $http_sec_websocket_protocol;
        proxy_pass http://127.0.0.1:16369;
    }
    location = /keiko {
        proxy_pass http://127.0.0.1:16369;
    }
    location ^~ /keiko/ {
        proxy_pass http://127.0.0.1:16369;
    }
}
```

- **根路径部署**：设 `publicUrl` 为 `https://tools.example.com`，删除 `location = /keiko`，把 `location ^~ /keiko/` 改成 `location /`，其余各 `location` 从 `/keiko/v1/...` 改成 `/v1/...`。子路径部署保留 `/keiko` 规则，让 Gateway 将该入口 308 到 `/keiko/`。
- **不剥前缀**：`proxy_pass` 的端口后不要加 `/` 或 URI，不用 rewrite 或 `X-Forwarded-Prefix`。查询参数须原样送到回调，不能写入 Nginx、负载均衡、WAF 或采集平台日志；上例访问日志只用 `$uri`，不使用 `$request_uri` 或 `$request`。若有额外反代，按其能力遮蔽同样的敏感路径和查询参数。限流示例按代理看到的客户端 IP；在负载均衡后由部署方在可信入口做真正的客户端限流，不改变 Gateway 的代理信任策略。
- **切换和验证**：变更前缀时同步修改 Gateway、Nginx `location` 与预注册 OAuth 客户端的回调 URI；域名或端口变化也须更新第三方登记。由部署方执行 `nginx -t`、重载代理后，核对 `/keiko/health`（根部署为 `/health`）、页面及深链接、SSE 和 `/v1/streams/` 下的 WebSocket，最后为测试 MCP Server 跑一次 HTTPS 回跳。Keiko 不修改或重载 Nginx。

## 更新 CLI 与 Gateway

本节以下命令记录历史 SEA 的旧归档更新方式，仅适用于仍提供旧格式元数据与原生产物的来源。当前页面检查已统一读取新版 OSS 服务渠道及清单；旧 SEA 返回真实通道版本和手动换装说明，不再提交页面自动更新。切换到当前完整服务包时，按本文开头的旧安装换装步骤处理；不能把新下载根或完整包交给以下旧更新器。新完整包的常规页面更新继续使用独立系统任务，关闭浏览器不取消更新。

```bash
keiko update
keiko update --channel stable
keiko update --channel beta
keiko update --channel rc --json
keiko update --data-root ~/.keiko-work
keiko update --registry https://github.com/newrankcn/keiko/releases/
```

CLI 只更新归属明确的直接安装，不再执行 npm 查询或安装；旧 npm 安装提示迁移。通道 `stable` 对应 OSS 元数据的 `latest`；`alpha`、`beta`、`rc`、`next` 和其他已发布元数据 tag 使用同名通道。`latest` 是 `stable` 的别名。通道优先级为显式 `--channel` → 实际 Gateway 数据根的 `config/update.json.channel` → 直接安装 `installation.json.channel` → stable。Web“系统设置”可即时保存稳定版、Beta、Alpha，CLI 仍支持其他 tag。CLI 完整成功后记忆本次选择，失败不保存命令行新选择；没有显式 `--channel` 时，结束保存会保留更新期间页面后来选择的通道。

命令先查询通道的具体版本，再按 SemVer 与当前 CLI、Gateway 服务定义及运行版本比较。始终拒绝降级，即使显式指定通道也一样；例如 `0.1.14-beta.1` 不能切回 `0.1.13`，可以升级到 `0.1.14`。CLI 版本相同则复用已校验产物，但仍同步使用旧版本的 Gateway。

新版 CLI 支持 `--target-version <完整版本>` 固定已确认目标，省略时仍按通道解析；显式目标不再跟随执行期间的 tag 变化，始终保留禁止降级、归属及产物摘要检查。页面在检查快照仍有效时由服务端固定版本并传入此参数，不允许任意更换检查源。CLI、Gateway 与 Web 使用当前契约。

### 直接安装更新

直接更新使用内置 Node 下载同版本平台包，认证和摘要检查与安装脚本一致。源优先级为 `--registry` → `KEIKO_REGISTRY` → 默认 OSS，只接受 HTTPS；旧偏好和安装记录中的地址不参与选择，成功后改存本次实际源。常规 `keiko update` 成功后同时维护程序目录安装记录和业务数据目录的 `config/update.json`，与页面共用偏好；脚本首次安装仍只保存安装记录。共享偏好在 Linux 系统服务场景以原服务账号读取和保存。默认命令入口与归属记录同步切换，新版本保存在独立目录，避免覆盖正在运行的 CLI。

以安装目录的所有者执行 `keiko update`。CLI 自动识别该账号的 Linux 用户级／系统级 Gateway，保留实际运行用户和数据目录，完成 CLI 更新后同步服务；系统服务切换时自动调用 sudo，随后检查健康状态和实际运行版本。无需手动再执行 `gateway install --force`；结果分别显示 CLI 版本、服务配置版本和运行版本。Unix 仍拒绝用 sudo 改写普通用户的安装目录，避免新文件变成 root 所有。

旧版 CLI 尚无自动发现能力时，首次使用包含此能力的新版安装脚本完成一次升级，之后即可直接使用 `keiko update`。两个服务作用域并存时，可用 `keiko update --scope system` 或 `--scope user` 指定。sudo 不可用或授权被拒绝时返回失败并保留已知的 CLI／Gateway 状态，可能出现 CLI 已升级而服务尚未切换；获得权限后重跑同一命令可继续，不报告完整成功。网页更新仍仅支持用户级服务，不在浏览器中请求 sudo。

### 从旧 npm 安装迁移

新版应用仍可检查 OSS 通道，但 CLI 和页面不会继续更新 npm 全局包。先确认目标平台及不低于当前版本的 OSS 安装包已经上传，再通过脚本改为直接安装。

先使用原安装账号及其 Node/npm 环境移除旧命令入口，避免脚本遇到 PATH 冲突：

```bash
npm uninstall -g keiko --ignore-scripts
```

该操作只针对 npm 包，保留原 Gateway 数据目录和已有服务副本，不执行 `keiko gateway uninstall`，不删除 `~/.keiko` 或自定义数据目录。随后按本文 OSS 安装步骤运行 Shell / PowerShell 脚本，选择不低于当前版本的通道或完整版本。脚本沿用已有服务的地址、凭据、运行账号及运行状态完成资源交接；自定义数据根通过原有 `KEIKO_HOME` 或后续 CLI 的 `--data-root` 指定。

迁移后以 `keiko --version` 和 `keiko gateway status` 核对实际版本及服务状态，后续使用 `keiko update`。用户级服务会登记直接安装的页面更新入口。Linux 系统服务继续遵循原运行账号和权限边界，详见上文“直接安装更新”。

### Gateway 交接与失败恢复

已安装 Gateway 会保留原数据目录、环境、地址、端口、Token 文件和 Linux 运行账号。原本运行的服务切换后重启并检查健康状态；原本停止的服务只更新下次启动定义，保持停止，Linux 的自启启用状态也保持。未安装服务时只升级 CLI，不注册 Gateway。macOS、Linux 从服务定义定位实际数据目录；Windows 使用该数据目录下的 sidecar，自定义目录必须通过 `--data-root` 或 `KEIKO_HOME` 指定。显式 `--data-root` 与现有服务不符时拒绝更新。

仅支持 Keiko 生成的服务配置；无法确认版本、额外运行参数、环境变量或 systemd drop-in 会拒绝自动更新，避免丢失自定义配置。Linux 系统服务的资源切换需由有权管理 unit 的身份执行，运行账号从已有 unit 读取。

同一直接安装目录通过 `.keiko-update.lock/` 排他更新。正常退出会清理锁；进程被强制终止后若残留，应确认更新及其子进程均已退出，再手动删除该目录。直接安装的恢复日志和归属标记应保留，由下次安装恢复。

`--json` 将最终成功或失败结果写入 stdout，下载及服务交接进度写入 stderr。结果包含本次选定的 `registry`，并区分 CLI 当前版本、Gateway 下次启动版本、运行版本及服务状态。CLI 与服务不是跨组件事务：产物准备失败不切换服务；服务切换失败复用现有定义和运行状态恢复逻辑，但 CLI 可能已经升级。命令不提供 CLI 或数据库回滚，失败后可修复原因并再次运行。

Windows 强制结束 Gateway 后可能残留 `runtime/gateway.json`。更新和停止等待会核对记录 PID 对应进程的启动时间及原生程序路径，避免 PID 被复用后误判固定服务仍被占用；身份查询失败时拒绝替换。若真实 Gateway 仍在运行，更新错误会显示 PID 与程序路径，确认并停止该实例后再执行更新。无需为过期 PID 手动删除元数据。

Windows 计划任务报告已停止，但同一服务目录的 `keiko-service.exe` 及其 Gateway 子进程仍存活时，状态查询仍将其视为运行中。停止、重启和更新会核对已安装命令、进程路径、启动时间及父子关系，结束匹配的原生启动器并等待 Job 子进程退出，再替换固定服务文件；同目录下通过终端直接运行的 Gateway 不会被自动结束。

原生 Windows 升级按 Task Scheduler 的属性默认值和账号 SID 比较任务，命令、运行身份、触发器与设置等效时复用原任务，不重新注册、不修改 ACL。必须修改任务时，先注册成功再停止旧服务或替换固定目录；注册被拒绝时，使用原安装账号的管理员终端重试，Keiko 不会自动提升权限。原本已停止的 Gateway 在升级后仍保持停止，可执行 `keiko gateway start` 启动。

## 多智能体配置

在 `<dataRoot>/keiko.json` 中配置独立 Agent，`id` 使用 `main`、`a2` 等名称，不带 `agent:` 前缀：

```json
{
  "version": 1,
  "defaultAgentId": "main",
  "agents": [
    {
      "id": "main",
      "name": "主智能体"
    },
    {
      "id": "a2",
      "name": "代码助手",
      "limits": { "maxModelTurns": 30 }
    }
  ]
}
```

修改后重启 Gateway 生效。Desktop 会通过 [Agent 查询接口](./reference/http/agents.md) 加载列表，新建会话时可选择智能体。选择仅作用于新会话，不修改现有绑定。

`agents` 必须非空，且 id 按大小写不敏感规则保持唯一；未指定默认目标时优先使用 `main`，没有 `main` 则使用第一项。未提供列表时创建 `main`。

Gateway 会为每个 Agent 补齐 `<dataRoot>/agents/<规范小写 id>/` 下的 USER.md、IDENTITY.md、SOUL.md 和 AGENTS.md，分别维护用户背景、Agent 身份、性格语气与默认工作约定。既有小写文件保留原名并复用；大小写冲突、符号链接、非 UTF-8 或单文件超过 64 KiB 拒绝加载。档案从后续新 Run 生效，无需重启；旧 Run 沿用原正文快照。生产与开发的默认档案根分别为 `~/.keiko/agents` 和 `~/.keiko-dev/agents`。

在 Desktop“设置 → Agent 记忆”开启文件记忆后，MEMORY.md 和人物／群组 INDEX.md 完整注入新 Run，日记和详情通过记忆工具按需读取。Markdown 可直接编辑，记忆不写入条目数据库。各 Agent 隔离，同一 Agent 的全部会话和已授权渠道共享；详见 [配置说明](./configuration.md) 与 [记忆管理 API](./reference/http/memory.md)。

每个 Agent 的 `modelId` 和限额可独立指定，Provider 模型 ID 使用 `providerId/modelId` 格式，省略项继承宿主默认值。智能体职责及工作规则通过专属档案维护，默认 AGENTS.md 可在智能体管理页编辑。模型可由 Desktop“模型调用配置”页管理和分配，嵌入式宿主可通过 `KeikoApp.modelResolver` 注入 Pi 模型目录。即使只有一个已启用模型，也须由用户在会话中选择或显式分配给 Agent；显式配置未装配的模型 ID 时以 `SETTINGS_INVALID` 拒绝启动。模型密钥不能写入此文件，由 Gateway 单独保存到 `<dataRoot>/config/model-credentials.json`。

不同 Agent 可以创建独立会话并选择相同目录并行运行。Agent 提示词目录不是工作目录，也不会自动加入文件工具授权范围。配置优先级、id 约束和恢复规则见 [架构规格](./architecture/agent-service.md#4-agent-与模型)。

未配置 `workspace` 且嵌入式宿主未提供默认值时，Gateway 在启动时自动创建 `<dataRoot>/workspace/<规范小写 agentId>`；上述配置分别得到 `workspace/main` 和 `workspace/a2`，跟随实际数据根。已有内容保留，POSIX 目录权限为 `0700`；符号链接、文件占位、大小写冲突或初始化失败拒绝启动，自动路径不回写配置文件。

`workspace` 可显式覆盖 Agent 默认目录，支持绝对路径和 `~/...`（按 Gateway 运行用户的主目录展开）；显式目录须提前存在，不代为创建。Session 只保存可空 `workDirectory` 路径，每次新建或恢复执行按显式路径、所属项目、Agent 默认目录依次解析，不再提供 none 目录来源。目录仍按 Auto / Full 校验；当前执行沿用本轮内存配置，幂等重试只返回原 Run。运行期间删除的自动目录不在创建 Run 或工具调用时重建。

## 企业微信消息渠道

通过设置中心或渠道管理 API 保存的企业微信配置和 Secret 可在线应用，无需重启 Gateway；手工编辑文件的生效边界见[配置参考](./configuration.md#企业微信渠道)。账号 ID 是 Keiko 本地稳定标识；Bot ID、访问规则和 Agent Binding 放在 `<dataRoot>/keiko.json`，Secret 不得写入该文件：

```json
{
  "version": 1,
  "agents": [{ "id": "main" }],
  "channels": {
    "wecom": {
      "enabled": true,
      "accounts": {
        "corp-bot-1": {
          "enabled": true,
          "botId": "bot_xxx",
          "reasoningDisplay": "summary",
          "dmPolicy": "allowlist",
          "allowFrom": ["zhangsan"],
          "groupPolicy": "allowlist",
          "groupAllowFrom": ["wr_engineering"],
          "groups": {
            "wr_engineering": {
              "allowFrom": ["zhangsan"],
              "reasoningDisplay": "off"
            }
          }
        }
      }
    }
  },
  "bindings": [
    {
      "agentId": "main",
      "match": { "channel": "wecom", "accountId": "corp-bot-1" }
    }
  ]
}
```

Secret 由受信任的本地配置流程写入 `<dataRoot>/config/channel-credentials.json`：

```json
{
  "version": 1,
  "channels": {
    "wecom": {
      "corp-bot-1": { "secret": "..." }
    }
  }
}
```

示例中的 `"..."` 必须替换为真实 Secret，凭据加载器会明确拒绝该占位符。在 POSIX 平台上，`config` 目录和凭据文件必须分别仅允许当前用户访问（`0700` / `0600`）；权限过宽、格式损坏或 Secret 缺失时，该账号保持 `misconfigured`，本地 HTTP/Desktop 服务仍可启动。每个账号必须有一条默认 Agent Binding。`dmPolicy` 和 `groupPolicy` 缺省均为 `disabled`，仅显式设为 `open` 或配置对应 allowlist 才接收入站；Keiko 暂不支持 `pairing`。`reasoningDisplay` 缺省为 `summary`，群配置可覆盖。状态可通过 `GET /v1/channels` 查询，接口不会返回 Bot ID、Secret、Peer 或消息正文。

渠道 Run 使用 `agent` 工作目录选择，继承路由 Agent 的 `workspace`，包括未配置时自动创建的 Agent 专属目录；仍按访问模式、资源授权和工具策略校验，不从消息文本推断目录。启用账号和授权 Peer 即表示允许对方触发这些能力并接收模型可见输出。详细路由、身份绑定、停用后果和收口接口见[渠道 API](./reference/http/channels.md)。

## 工作目录与访问策略

项目、文件夹和 Agent 默认目录可使用任意磁盘上的已有真实绝对目录，无需配置目录白名单。Gateway 校验目录有效性；Auto access 仍保护宿主数据目录，并允许选择真实的 `<dataRoot>/workspace` 子树，仅豁免所选目录及其子目录。

Auto access 在所选工作目录外访问文件时沿用一次性审批，Full access 沿用现有工具权限语义。配置只接受当前字段，未知字段会被拒绝；自动访问范围由当前工作目录和项目文件夹决定。

## 生命周期

```bash
keiko gateway start
keiko gateway stop
keiko gateway restart
keiko gateway status
keiko gateway uninstall
```

`start` 和 `restart` 在系统接受启动请求后轮询 Gateway 健康状态，就绪与原生版本核对共用 10 分钟等待期限，就绪后输出 `state: running` 并以退出码 0 结束。Windows 本次启动日志已有明确失败时立即返回原始错误；例如 Agent 引用未配置模型时直接报告该模型 ID，不再等待就绪超时。业务日志中的稳定错误码会保留到 `--json` 的 `error.code`；业务日志初始化前的 CLI 或启动器错误使用 `GATEWAY_NOT_READY`。本次计划任务已退出而没有可用错误日志时，提前报告 `LastTaskResult` 与日志路径；旧日志和旧任务结果不会作为此次启动失败的依据。单次 PowerShell 任务查询超时为 15 秒。只有仍未明确失败的初始化继续等待；超时输出当前实际状态（如 `running_not_ready` 或 `installed_stopped`）及 `detail` 原因，以退出码 1 结束；`--json` 同时返回 `ok: false`。`status` 仍立即查询，不等待就绪。

安装、启动和重启会在变更服务或切换原生版本前只读校验当前 `keiko.json`。JSON 语法或宿主字段校验失败时立即以退出码 1 返回，`--json` 保留 `error.code`（如 `SETTINGS_INVALID`），不等待 10 分钟；重启预检失败不会停止原进程。语法错误提示文件路径及可取得的行列，不回显配置片段。`status` 在服务停止或健康探测失败时也会在 `detail` 显示当前配置错误，避免只有 `Gateway health probe failed`；该检查不改写配置，健康服务的状态仍按已加载配置判断。更新 CLI 后生效。

已有固定副本与配置版本一致时，普通 `start` 不进入升级回滚事务；Windows 直接请求运行已有任务，`restart` 仍先停止再启动。仅有待应用版本时才切换副本并在失败后恢复旧版本。

`logs/keiko.log` 会记录存储初始化、Agent 装配、MCP Catalog、Run 恢复、渠道连接及 HTTP 监听等启动阶段，初始化异常在资源清理前记录阶段、错误码与原因。仅看到 `Acquired instance lock` 不能认定 Gateway 已就绪，需以 HTTP 健康状态或 `listening` 日志为准。

`stop` 在服务不存在时是成功的幂等操作；`install --no-start` 仍保留登录自启，只跳过本次立即启动。`uninstall` 只移除系统服务定义、启动器和可确认归属的原生产物，不删除数据库、配置、日志、工作目录或 Token 文件。被使用、锁定或修改的资源保留。重新安装时会复用现有 Token。

系统级服务的变更需要管理员权限，新版 CLI 会自动调用 sudo，日常直接执行 `keiko gateway restart` 等命令。`status` 通常不需要提权；首次遇到旧版不可读 unit 时会请求一次权限修复。用户级服务不需要 sudo。

所有命令都支持 `--json`，适合 Desktop、安装器和自动化脚本消费稳定输出。

CLI 的 `service:` 和 JSON 的 `serviceName` 三平台统一显示 `keiko-gateway`；配置 profile 时追加 `-<profile>`。这是 Keiko 的逻辑服务名，实际 LaunchAgent label、systemd unit 和 Windows 任务名称继续使用原有平台标识，`definitionPath` 仍返回实际定义路径。名称统一不要求迁移或重新安装已有服务。

`keiko sessions` 通过当前数据目录的 Gateway 读取会话摘要，默认按最近活动列出最多 100 个当前实体；`--all` 包含历史会话并显示 Session ID，`--limit <1..1000>` 调整数量，`--json` 输出含 ID 的结构化记录。可用 `--env`、`--data-root` 和 `--token-file` 指向对应 Gateway；Gateway 未运行时命令报错，不直接读取数据库。

Linux 容器若未以 systemd 作为 init 进程，无法注册 systemd 服务，可改用 `keiko gateway run` 交由容器进程管理器托管。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `KEIKO_HOME` | 数据根目录；默认 `~/.keiko` |
| `KEIKO_ENV` | `production` 或 `development` |
| `KEIKO_GATEWAY_TOKEN` | 前台运行或安装时提供 Token；安装会将其写入私有 Token 文件 |
| `KEIKO_GATEWAY_TOKEN_FILE` | Gateway 进程读取 Token 的文件路径 |
| `HOST` | 监听地址，默认 `127.0.0.1` |
| `PORT` | 监听端口，默认开发 `16370` / 生产 `16369`；CLI 的 `--port` 优先 |

CLI、环境变量、数据目录和系统服务标识均统一使用 `keiko` 命名。

Gateway 在服务端保留实例 Token。服务安装命令会自动创建并保存 Token；直接运行 `gateway run` 时，如果未设置 `KEIKO_GATEWAY_TOKEN` 或 `KEIKO_GATEWAY_TOKEN_FILE`，会在默认数据根目录的 `config/gateway-token` 中自动生成并复用 Token。根目录 `pnpm dev` 直接通过 Gateway CLI 前台运行 `development` 环境实例，沿用上述 Token 读取与自动生成逻辑。

安装后的浏览器入口为 `http://127.0.0.1:16369/`。首次打开时填写管理员用户名、昵称和密码即可创建账号并自动登录，不论从本机还是远程访问都无需填写 Token。之后默认使用用户名和密码登录。未初始化实例可由任何能访问它的客户端尝试创建首个管理员，不设抢注防护。

选择“以单机模式继续”仍需 Gateway Token。默认文件是 `~/.keiko/config/gateway-token`，自定义数据目录或 Token 文件时使用对应位置。开发环境使用 `16370`，默认 Token 文件为 `~/.keiko-dev/config/gateway-token`。

## 发布 npm 包

构建、版本同步、打包检查、npm 发布以及 Git 标签/推送命令统一见[构建与发布](./build-and-release.md)。发布和推送必须由人工明确触发，安装或构建流程不会自动执行这些操作。
