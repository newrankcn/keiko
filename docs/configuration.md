# Keiko 配置参考

本文说明 Gateway 的宿主配置文件 `keiko.json`，按当前源码中的配置类型、校验与装配逻辑维护。配置字段、默认值、校验或生效方式变更时，应同步更新本页。

发布版本统一维护在根 `package.json` 的 `version` 字段，由维护者通过 `pnpm version:set <完整版本>` 同步写入根清单与六个业务包（或修改根 `package.json` 后执行 `pnpm version:sync` 同步六个业务包）。`pnpm build` 默认读取根 `package.json` 版本生成业务归档；`release:desktop` 的应用版本和 `release:notes` 的标签版本读取同一来源，均校验六包一致，不再传版本参数或回写清单。`pnpm run deploy` 要求代码版本与冻结构建记录一致；服务装配及 OSS 导出继续使用固定记录版本。只编译工作区源码改用 `pnpm build:source`。该规则下次执行命令时生效，不新增 `keiko.json` 字段，无需重启 Gateway。

桌面打包默认自动补齐所选目标的完整服务包：先完成通用业务构建或转交 `.keiko-release/` 固定输入，再执行 `release:desktop`。当前应用版本必须与固定业务记录版本一致，版本不符时须先执行 `pnpm build`，不能只改包版本后复用旧业务归档。目标记录或必要文件缺失时自动装配，已有完整目标校验后复用；嵌入前核对固定服务归档、依赖快照和包内文件清单。`pnpm build:source` 不刷新固定发行归档。该行为无需新增配置字段，在下次桌面打包时生效，不影响 Gateway 重启边界。

Windows 服务启动器按所选架构预检工具链，优先复用既有 VS 环境或通过 `vswhere` 定位已装的 MSVC C++ 工具和标准头文件；仅在子进程调用 `vcvarsall.bat`，不修改系统 PATH。MSVC 显式启用 UTF-8，避免中文注释在系统代码页 936 下报错。缺少完整 MSVC 时回退 PATH 中的 LLVM，Linux/macOS 交叉装配仍使用 LLVM。此规则适用于 `release:service`、桌面自动补齐服务目标及旧原生手工入口，下次打包生效，无需修改 `keiko.json`、重做业务构建或重启 Gateway；尚未实际打包验收。

当前桌面使用 Electron 打包，不再读取 Windows `.NET` SDK 配置；Windows 安装包使用 NSIS。桌面可以重新打包同版本本地产物，但公开发行后，任何内容变动的同版本桌面更新包都不得覆盖。未选择的本地目标保留；不读写 `.keiko-release/desktop-identities/<应用版本>.json`。

构建与 npm 发布的依赖源由 `pnpm config get registry` 解析当前目录的有效配置，沿用 pnpm 对环境变量、项目/用户/全局配置及默认源的处理；项目根 `.npmrc` 可缺省。认证由 pnpm 使用，构建记录和冻结生产输入仅保存不含凭据的 registry 地址，发布时要求有效源与构建记录一致。配置在每次构建或发布时读取，不新增 `keiko.json` 字段，也无需重启 Gateway。

本地服务构建允许同版本重新生成和替换所选目标，不再读写 `.keiko-release/identities/<版本>.json`；摘要仍用于当前构建输入和产物完整性核对。业务构建输入变化后不沿用旧服务目标记录，未选择的本地产物目录保留。装配脚本或 Node/rg 定义变化不要求重做业务构建，`release:service` 使用当前定义，历史运行环境与装配器摘要仅供溯源。此规则无需配置开关，下一次构建、装配或导出生效，不影响 Gateway 重启边界；npm 发布仍拒绝同版本不同内容。

安装分发与运行归属调整见[统一 npm 分发与桌面启动应用规格](./specs/npm-distribution-and-desktop-launcher.md)。服务入口生命周期、通用 npm 六包构建、完整服务包装配、安装/更新及桌面私有子进程入口已接入源码，尚未完成运行验收；npm 归档与格式 5 构建记录保存在 `.keiko-release/`，完整服务包和渠道清单输出到 `release/`。新版通用安装器和服务事务更新已接源码；桌面运行环境与偏好以本文的 Electron 桌面说明为准。

完整服务包不增加 `keiko.json` 字段。运行时从固定相对位置读取程序目录中的 `keiko-service.json`，校验目标平台、随附 Node 版本/路径、业务版本、文件内容/大小/权限与依赖快照；校验发生在业务数据库打开前。随附 `rg` 的绝对路径固定为 `KEIKO_RG_PATH`，忽略外部同名覆盖；缺失或损坏时要求修复完整安装，不回退 PATH 或在线补装。子进程 PATH 依次使用随附 Node 目录、包内 bin 和原环境中的绝对目录，保序去重；npm/npx 包内入口也调用随附 Node。

普通 npm/源码使用用户提供的 Node >= 24.18.0。`keiko gateway prepare [--json]` 校验 Node、目标 SQLite 预编译模块与 rg，不创建业务库或注册服务；`gateway install` 也复用资源准备，`gateway run` 只检查，缺失时提示显式准备，不联网下载。rg 优先级为显式 `--rg-path` / `KEIKO_RG_PATH`、已核验的受管 rg、兼容的 PATH rg（>= 14）。显式路径无效必须报错，不回退其他来源；无兼容资源时仅显式准备/安装命令按固定官方来源和 SHA-256 下载 rg 15.1.0，保留许可。SQLite 预检只加载随生产依赖安装的 N-API 文件，不打开数据库；模块缺失时要求重新安装生产依赖，不在准备期间解析或升级依赖。

受管工具与业务数据根无关：Linux 为 `~/.cache/keiko/tools/`，macOS 为 `~/Library/Caches/keiko/tools/`，Windows 为 `%LOCALAPPDATA%/Keiko/tools/`（变量缺失时使用用户目录的 `AppData/Local`）。各目标位于 `ripgrep-15.1.0-<目标>/`，描述保存文件大小/权限/摘要；准备使用同根 `.prepare.lock/` 串行化，在私有暂存目录完成校验后原子发布。失败保留已有完整目录，不覆盖损坏资源；残留锁须确认原准备进程退出后再处理。工具目录须归当前账号所有且不可由其他账号写入。新服务定义固化 rg 绝对路径，systemd/launchd/Windows launcher 均恢复它；子进程 PATH 包含当前 Node 和工具所在目录，剔除空项及相对目录。重新准备、修改工具路径后需显式重新安装服务定义再重启；普通启动不会偷偷修改服务配置。以上已接入源码，尚未运行验收。

上述环境在下一次启动时确定；数据根仍按 `--data-root`、`KEIKO_HOME` 和现有默认值解析，程序目录与数据目录分别管理。新服务包的资源描述不代表安装归属记录；CLI 与受管服务页面更新共用新安装事务，尚未运行验收。

启动顺序调整为先初始化基础资源、启动 HTTP 健康检查并发布运行版本，供安装协调器核验后提交安装/更新；事务及更新执行器收口后才自动恢复历史 Run、输入队列、渠道和后台 Worker。恢复完成前，除 `/health`、`/v1/gateway/status` 与 Web 静态资源外，普通业务接口返回 `GATEWAY_NOT_READY`；更新门禁仍独立保护任务执行。无需二次重启，不增加配置字段或变更数据位置。该行为随包含修改的新完整包在下次启动生效，尚未运行验收；安装终端显示切换、启动和提交阶段，本次启动明确报错时 Linux/macOS/Windows 均及时返回业务日志中的错误码与原因。

未完成服务事务默认恢复原固定候选。安装脚本选择新候选，或 `keiko update --target-version <新版本>` 显式改选时，只有旧协调器及登记子进程已退出、阶段为 `preparing` / `prepared` / `failed`、`candidateMayHaveOpenedData` 明确为 false，且安装记录、稳定入口及服务定义、运行和自启状态均与原状态一致，才允许以新事务替换旧事务；旧版本目录和业务数据不删除。进入切换、可能开库或原状态不完整时仍须恢复原候选。该校验随包含修复的新 CLI 在下一次安装/更新时生效，不增加配置字段、不改变数据位置，无需重启现有 Gateway；尚未运行验收。

新 OSS 安装脚本与安装/更新事务已接入源码，尚未运行验收。独立程序根默认 Linux `~/.local/share/keiko-service`、macOS `~/Library/Application Support/KeikoService`、Windows `%LOCALAPPDATA%/KeikoService`，与旧 SEA 目录分离；可显式指定。新记录为 `service-installation.json`（`managedBy: keiko-service-install-v1`、`sourceType: oss-distribution`），保存固定候选、稳定命令目录、可选数据根与运行核验结果。`service-operation.json` 记录准备、停机、切换、启动及提交意图，`.service-operation.lock/` 以实际进程指纹排他，并以 children/ 保存子命令启动意图；未知启动或存活子命令阻止锁接管；不可变程序位于 `releases/<版本>-<完整包摘要>-<目标>/`。新记录不接受旧 SEA/npm 安装归属，不在程序根内存业务数据。候选启动到事务提交保持写入维护门禁；协调器失联时服务启动阻塞，须恢复原固定候选，不能删记录绕过。普通 npm 不使用该事务，自行停机后通过 npm 更新。页面独立任务已接入新服务候选；Linux 系统级服务在原账号和已有非交互 sudo 授权下也复用此事务，权限不足时使用终端。安装、更新及恢复尚待平台运行验证。

完整卸载使用 `keiko uninstall`，与只注销服务的 `keiko gateway uninstall` 分开；不增加 `keiko.json` 字段或数据库变更。程序根 `service-uninstall.json` 引用外部私有恢复记录，受理后阻止新的安装、更新、启动及业务写入。卸载协调目录位于 Linux `~/.cache/keiko`、macOS `~/Library/Caches/Keiko`、Windows `%LOCALAPPDATA%/Keiko/Cache` 下的 `service-uninstall/runtime/update-runner/<operationId>/`，必须与程序根和业务数据根分离。`operation.json` 保存原安装、调用方和协调器指纹、注销与清理阶段，以及固定程序文件清单。新操作保存受管版本文件的路径和大小，控制文件与历史卸载记录使用摘要。部分清理后仍按原清单恢复。原终端完成服务注销和必要提权，独立系统任务等原 CLI 退出并核对引用后清理；无用户 bus 的 Linux 可提权创建一次性系统任务，以原账号执行。返回受理不表示删除完成，最终读取外部结果；失败按返回的包装器命令恢复。成功清理协调器副本，保留日志、记录及包装器；用户数据、外部目录和外部工具不在删除范围。该卸载链仅接入源码，尚未运行验收。

安装锁的 `owner.json` 以进程指纹及每次持有的 UUID `claimId` 绑定归属，子命令记录须匹配同一次持有。旧记录允许缺省 `claimId`，但无效标识、未知指纹版本及损坏记录不能自动回收。接管死协调器的锁时，先创建同根 `.service-operation-reclaim.lock/`，再重读旧归属并确认子命令退出，避免两个恢复器误删彼此的新锁。恢复保护本身异常残留时停止自动接管；须核对两份 owner、原事务、系统任务与所有登记进程后人工处理，不能仅因某个 PID 消失就删除保护。Electron 桌面更新不使用本段的服务事务锁或恢复脚本，也不新增业务配置字段。

Unix 资源预检/解压的子命令额外保存 `processGroupId`。根进程退出不能替代进程组退出；组仍存在或查询权限未知时，保留登记、候选/证书/工具暂存目录及安装锁。超时且根已退出时不再向可能复用的组号发信号，只停止等待其输出并报告未收口；只有确认组为空后才允许清理或接管。普通 npm 资源准备失败同样保留 `.prepare.lock` 与暂存文件，不能直接删锁重试。

新 Unix 进程归属记录增加 `fingerprintVersion: 2`：Linux 绑定 boot_id 与内核 starttime，不依赖 sudo 后通常不可读的 exe 链接；macOS 的瞬时 R/S 状态只用于识别僵尸，不进入指纹。实际可执行文件归属另行核对。旧无版本指纹遇到仍存活的 PID 时保持未知并阻塞接管，不能因算法差异判定原协调器已退出；PID 明确不存在后才允许既有恢复流程继续。

桌面私有 Gateway 入口 `__desktop-gateway` 供 Electron 桌面端（`@keiko/desktop`）通过私有 `stdin`/`stdout` JSON 行管道托管本地服务，业务日志统一输出至 `stderr`。桌面端严格沿用标准数据目录约定：正式安装包默认 `~/.keiko`（`production`，端口 `16369`），本地开发 `pnpm dev:desktop` 默认 `~/.keiko-dev`（`development`，端口 `16370`），两者通过独立 `userData`（`Keiko` / `Keiko-Dev`）与单实例锁完全隔离，可并行运行；均支持环境变量 `KEIKO_HOME` 覆盖。

桌面模式强制本机回环监听（拒绝 `gateway.bind = 0.0.0.0`），移除 `HOST`/`PORT`/`DB_PATH`/`NODE_OPTIONS`/`ELECTRON_RUN_AS_NODE` 等外部覆盖项；启动、取消、优雅停机重试与主进程异常退出（`stdin` EOF）共用 `GatewayLifecycle`。主窗口直接沙箱加载本机回环 Gateway 控制台，沿用账号初始化（`/setup`）与持久化用户 JWT 认证，不再签发 `#keiko_pair` 或向产品界面暴露长期 Token。同数据目录已有运行中的外部本机 Gateway 时，桌面端提示连接外部服务且退出桌面不停止外部进程。

桌面客户端自身的界面偏好（关闭窗口默认销毁渲染页并托盘保活或直接退出、开机自启、全局唤起快捷键、更新源/通道、窗口位置、网络代理与消息通知偏好 `notifications`）保存在 Electron `userData` 下的 `desktop-settings.json`（不修改 `keiko.json`）；包含用户名密码的代理地址通过 Electron `safeStorage`（macOS Keychain / Windows DPAPI）加密落盘。`notifications` 包含总开关 `enabled`（默认 `true`）、前台触发策略 `triggerPolicy`（`background_or_other_session` / `background_only` / `always`，默认 `background_or_other_session`）、提示音 `soundEnabled`（默认 `true`）、内容预览 `showPreview`（默认 `true`）及 5 类事件子开关（`approvalRequested`、`questionRequested`、`runCompleted`、`runFailed`、`runInterrupted`，默认全开），修改后立即生效并在桌面关闭主窗口进托盘保活后由主进程直接读取用于后台原生通知。Web 浏览器端的同类通知偏好按 Gateway `instanceId` 独立保存在本机 `localStorage`（`keiko.notifications.preferences.v1`），均不随账号跨设备同步。桌面应用打包与系统签名配置见 [独立桌面打包](./build-and-release.md#独立桌面打包) 与 [apps/desktop/README.md](../apps/desktop/README.md)。

桌面独立更新信任的公钥来自构建时的 `KEIKO_DESKTOP_UPDATE_PUBLIC_KEY`（Ed25519 SPKI PEM）；已安装客户端不从环境、偏好或更新源加载新公钥。`KEIKO_DESKTOP_UPDATE_PRIVATE_KEY` 仅供流水线签名，不能放进任何客户端配置。公钥变更只在重新打包并安装后生效。用户侧沿用「更新源／通道」设置（常规构建默认 GitHub Releases／稳定版，预发布包默认其自身通道），变更不需重启，但会丢弃未交接的候选。暂存更新包位于 Electron `userData/desktop-updates/`，macOS 另在安装位置所在卷暂存应用副本；不写业务数据根。未配置独立密钥且没有正式签名时，只提示手动安装。

如果当前文件只有下面内容：

```json
{
  "version": 1
}
```

这表示使用全部默认值，尚未在配置文件中声明模型、Agent 或消息渠道。

宿主 JSON 配置文件统一以 `version: 1` 作为首版格式号，包括 `keiko.json`、`mcp.json`、`config/model-credentials.json`、`config/channel-credentials.json`、`config/update.json` 和自动维护的 `config/gateway-identity.json`。MCP 使用当前扁平结构，不接受 `version: 2`，也不自动转换旧文件。扩展自行声明的 `configVersion` 由对应扩展的 Schema 决定。

仅有 `version` 时，Gateway 会创建 ID 为 `main` 的默认 Agent，不自动绑定外部模型。可通过 `modelProviders` 配置普通提供商和独立凭据、在交互会话中选择已授权的 Orca 套餐模型，或由嵌入式宿主注入模型目录。

Run 不再持久化整份配置快照。每次新建或恢复执行时，从当前 Session、Agent、模型、项目、MCP、Skill 及源文档装配内存配置；同一次执行期间保持模型、目录、资源与工具集合不变，会话权限可在运行中显式切换。Session 保存模型、思考等级和可空工作目录路径，Run 保存状态和预算进度，编辑与继续复用同一 Run，原始输入保存在所属 Agent SQLite 的 Pi Entry、由创建事件引用，执行来源从 Session 与渠道入站关联派生；不设置 Run 总时限，未知副作用不自动重放。

数据库维护遵循保留用户数据的稳定升级：全局库、Agent 库和观测库分别维护结构版本与 SQL 迁移，保留已发布升级链；已接入 Drizzle Kit 生成流程和事务迁移入口，首次启用仅支持全新安装，基线之后沿迁移链保留数据升级，具体边界见[数据库 DDL 维护](./database-schema.md)。配置格式转换与数据库迁移分别管理；加载 `keiko.json` 时只使用服务识别的字段，读取已有文件不做清理或回写。

## Extension API 与清单

Extension API 已接入源码，构建、运行验证与 API 包发布待完成。管理命令随主 CLI 交付，HTTP 客户端供宿主内部使用。create 脚手架、专用 dev/check 和监听重载属于后续规划。扩展清单位于包内，宿主目标保存在 `keiko.json.extensions`。两者分别管理软件能力与期望配置。[插件开发指南](./extension-development.md) · [类型化 API](./extensions/api/README.md)

| 位置 | 字段 | 默认值及校验 | 生效边界 |
| --- | --- | --- | --- |
| package.json | name、version | 必填；标准 npm 包名、SemVer | 安装时确定软件身份，激活绑定本次实例 |
| package.json | engines.keiko | 必填；宿主 SemVer 范围，允许预发布版本参与比较 | 安装和激活均校验 |
| package.json | type | 必填，值为 `module` | 安装预检 |
| package.json | keiko.manifestVersion | 必填，固定 `1` | 安装预检 |
| package.json | keiko.api | 必填；需要的公共 API SemVer 范围，允许预发布版本参与比较 | 安装和激活均校验，不随类型依赖自动扩大 |
| package.json | keiko.permissions | 省略按空列表；只接受已登记权限 | 安装审阅，父进程逐次核验；新增权限重新确认 |
| package.json | keiko.activationEvents | 可选。按 `host`、`client` 列出触发事件。省略某域时使用 `onStartupFinished` | 随已核验的包清单保存，在目标配置应用后匹配事件 |
| package.json | exports | 至少提供 `.` 或 `./client`。按声明顺序匹配各域的导出条件 | 安装和激活时核验 |
| package.json | keiko.services | 可选。按 `host` 与 `client` 分域定义 `requires` 和 `provides` | Cordis 装配时核验版本及依赖 |
| package.json | keiko.contributes | 可选配置 Schema 和静态贡献。命令可声明局部 ID 和展示标题 | 与 Host 注册核对。Client 在激活时注册视图与动作 |
| package.json | keiko.contributes.tools | 可选，缺省为空。每项包含 `id`、`description`、`effect` 和对象根 `parameters` | 仅 Host；应用后全局自动发现，见[工具与启动](#agent-工具与启动) |
| package.json | keiko.contributes.configuration | 可选；schemaVersion、普通 schema、只写 inputSchema | 普通值按 Schema 校验，密钥不进入 configuration |
| ExtensionContext | configuration、signal、subscriptions | 本次固定配置、实例取消、逆序资源清理 | 配置变更后由新实例读取新快照 |
| ExtensionContext | runtime | 宿主绑定 `host` 或 `client` | 两端从 `@keiko/extension-api` 取得各域的上下文类型 |

宿主对 `engines.keiko` 和 `keiko.api` 的范围校验统一开启 `includePrerelease`。例如 `>=0.1.24-alpha.5` 接受 `0.2.3-alpha`，也支持严格大于的 `>0.1.24-alpha.5`；`>=0.2.3` 仍拒绝低于该正式版下限的 `0.2.3-alpha`。同一规则用于 Host 激活和 Client 目录兼容校验。

标准包发布由 files、exports 和 npm packlist 规则决定；安装读取标准归档及 dependencies，默认禁用生产安装脚本。作者构建及 prepack 在作者机器执行，宿主不代跑。本期不新增开发数据根默认值；作者可显式选择独立 Gateway 数据根隔离调试。源码目录由作者选择，运行时 dataDirectory 仍由宿主管理，两者不绑定。

类型化业务 API 由 Host 的 `activate(ctx)` 注入，并由私有 IPC 承载。Gateway 对固定操作、Schema 和批准权限逐次核验。Client 通过同包 Host 的命令和 RPC 使用业务能力。

## Run 创建幂等

Run 创建继续要求 `Idempotency-Key`，由当前 Gateway Runtime 内存按 Session 与键合并请求。相同正文、附件顺序和来源共享创建结果；同键不同载荷返回 `IDEMPOTENCY_CONFLICT`。失败的创建不保留缓存，成功提交从受理成功起保留 1 小时，全 Runtime 最多保留 1000 条，超过容量按成功受理顺序淘汰；在途请求不淘汰。缓存不随访问延长保留期限，Gateway 停止时清空。

此行为无需配置项或环境变量。本地直发消息还在创建事务中保存 `session.run_submission`（键摘要、首次请求摘要），重启、过期或淘汰后仍可按原会话、原键和原清单核实。编辑不改变首次摘要。排队输入使用自身持久化摘要。方案实施和升级前未登记回执的旧请求不适用，结果未知先核对会话事实。渠道消息继续以持久化入站身份排重，Run 与原输入的送达状态同事务提交；恢复按原输入引用定位 Run，不依赖进程内缓存。同 Session 单活跃仍由 SQLite 保证；编辑、继续的操作幂等键仍保存在 `run.reopened` 事件。

## 默认 User-Agent

Keiko 的 Node 宿主对外请求默认携带 `User-Agent: Keiko/<应用版本>`，覆盖模型推理（含后台命名与记忆整理）、模型发现、MCP Streamable HTTP、registry 元数据与安装包下载、CLI／服务健康探测，以及企业微信 WebSocket 握手。版本取自随应用统一发布的 `@keiko/protocol/package.json`，元数据不可读时使用 `Keiko/unknown`。MCP 显式配置的 `User-Agent` 按大小写不敏感规则保留。

该默认值无需新增 `keiko.json` 字段或数据库迁移，更新相关包产物并重启 Gateway 后生效；CLI 在下次执行时生效。Web 浏览器发出的请求沿用浏览器自身的 User-Agent。工具启动的子进程、MCP stdio 服务和扩展自行发起的网络请求由各自客户端管理。

## 配置文件位置与生效方式

生产环境默认使用：

```text
~/.keiko/keiko.json
```

配置文件必须使用严格 JSON，不支持注释或尾逗号。JSON 语法错误返回 `SETTINGS_INVALID`，提示文件路径，并在解析器提供定位信息时显示 `路径:行:列`（从 1 开始）；意外结束时定位到文件末尾，不回显配置片段。字段校验错误保留原错误码与具体原因，并为存储层配置错误补充文件路径。

**文件读取与管理写入不同。** CLI、桌面预检、Gateway 启动和重读都静默忽略 `keiko.json` 顶层和 `agents[]` 对象的非服务字段。嵌入式 `AppConfig.agents[]` 和 `agentConfig` 在合并默认值前也只取有效字段，不修改调用方对象。此规则不递归放宽 `gateway.auth`、`limits`、`extensions` 等受管配置，也不豁免文件凭据检查。例如下列文件可直接读取，`otherApp` 和 `extensionTools` 不参与运行：

```json
{
  "version": 1,
  "otherApp": { "layout": "compact" },
  "agents": [{ "id": "main", "accessMode": "auto", "extensionTools": {} }]
}
```

保存其他服务设置或按项恢复时，从最新目标文件保留附加字段及原值。Agent 按规范化 ID 对应，不按数组位置继承，不恢复已删除项。附加项参与整份配置的修订冲突检测，不参与 Agent 有效修订或管理响应。专门废弃的 `uiComposition`、合法旧码率仍按原有规则在保存时省略。主动创建和更新 Agent 仍使用封闭契约，HTTP 和 `ctx.api` 提交 `extensionTools` 均返回 `INVALID_ARGUMENTS`。

Gateway 安装、启动和重启会在变更服务或切换原生版本前校验配置，发现错误立即返回，不进入就绪等待；重启预检失败时保留原进程。`gateway status` 在服务停止或健康探测失败时只读校验当前磁盘配置，将配置错误显示在 `detail` 中；该诊断不代表对历史启动原因的追溯。只读校验不创建缺失的配置文件，健康服务仍按已加载的配置报告状态。此行为更新 CLI 后生效，不新增配置字段。

数据根目录由 `--data-root`、`KEIKO_HOME` 或默认目录决定；`KEIKO_ENV=development` 时默认目录为 `~/.keiko-dev`。完整目录布局和服务命令见[Gateway 安装与服务管理](./gateway-installation.md)。

全局 SQLite 位于 `<dataRoot>/data/keiko.sqlite`，`DB_PATH` 仅覆盖这个文件；系统观察写入独立的 `<dataRoot>/data/telemetry.sqlite`；Agent 的运行事实固定写入 `<dataRoot>/agents/<agentId>/agent.sqlite`，完整 Pi Entry 与正文同库存储于 `run_events`；同目录的 `sessions/<sessionId>/` 保存附件和计划。开发、生产均使用磁盘库。

会话存储统一为 SQLite，不新增 `keiko.json` 配置字段。新库和已有业务库共用已发布 SQL 迁移链，校验完整迁移前缀及源结构后，在事务内执行待应用迁移并校验目标结构、完整性与外键；运行时不读取旧 JSONL。稳定升级要求、当前 DDL 及维护入口见[数据库 DDL 维护](./database-schema.md)。

流式缓冲为内部固定值：50 ms / 32 KiB 触发，单 Run 256 KiB、实例 8 MiB，待写/在途及合并副本均占预算。超限或写入失败停止当前分发，不丢字继续；SQLite 故障还封闭同 Agent 新执行。业务连接 `busy_timeout = 50`，流式 BUSY/LOCKED 最多重试两次（25/50 ms，250 ms 总预算）；正常关闭等待已受理写入，缓冲收口截止为 1 秒，宿主关闭仍受既有总截止约束。SSE 提交唤醒、2 秒兜底；诊断只保留数字和错误码。上述数值不支持配置热更新，变更需更新产物并重启。

新 Session 使用 Pi UUIDv7，应用与 Pi 同 ID；旧 ID 保留。HTTP 创建幂等 hash 绑定最终实体，文件清理结束才释放，同键随后新建使用新的 UUIDv7。本地直发 Run 的首次受理摘要与此独立，随会话保存。

数据库角色与 Agent 归属由打开入口、配置和规范数据目录确定，不持久化数据库文件身份，也不把全局库绑定到数据根的绝对路径。Agent 名单和业务配置由 `keiko.json` 管理；启动先恢复未解决 Agent 删除 Job 的隔离，再扫描规范目录发现现存数据库，为配置内缺少数据库的 Agent 初始化。Session、Run、Approval 按公开 ID 遍历已发现库定位并拒绝跨库重复 ID。同一路由最多一个 active 会话，同一 Session 最多一个未结束 Run；Pi Runtime 以 Session 物理所有权门禁防止旧执行器退出前重入，进程内 Run 槽默认全局最多 8、单 Agent 最多 4。审批及本地 Web question 持久进入等待状态后释放 Run 槽，恢复时重新排队取槽；SQLite 活跃 Run 条件唯一索引仍是最终互斥保证。上述限额不表示供应商速率或 Token 限速。

独立观测库使用专属 SQL 迁移链，基线应用后结构版本为 1，正文 `format_version` 仍为 0，两者独立演进。迁移失败或格式不匹配时回滚并保留原文件，降级观测能力，不影响业务库就绪。采集开关、路径和保留期见下文系统观察配置。

扩展安装版本保存在 `extensions.version`，每次成功安装或降级时更新，不随期望配置或内存运行实例变化；安装新产物仍需保存目标并 apply 才会切换运行。渠道接收、排重和运行绑定均保存在所属 Agent 库，账号配置和访问规则从当前配置读取。

不提供独立 Workspace 资源、`/v1/workspaces` 或 `workingDirectory.kind = "workspace"`。项目和 Agent 的 `workspace` 默认目录继续作为执行目录配置，不需要独立资源表。

对话结束后的文件修改汇总无需配置。原生 `edit` / `write` 在同库 `run_events` 的 `keiko.tool-result.v1` Entry 中以 `ToolResult.fileChange` 保存实际差异；正文及 `tool.finished` 通过内部调用外键关联，随 Session 删除。仅为前后内容均不超过 1 MiB 的文本生成补丁，每次最多保存 64 KiB，行数在截断前统计；此上限独立于 `maxToolOutputBytes`，不支持配置。大文件、二进制或原内容不可读时只保留文件记录。Shell、MCP 和扩展引起的文件修改不在采集范围。详见 [Session API](./reference/http/sessions.md#本轮文件修改展示)。

渠道收发使用 `channel_inbox_messages` 和 `channel_outbox_messages`。收件保存平台键、原来源和事件引用，`SessionInput` 统一保存队列状态。正式回复在业务事务中登记，流式预览只在内存中节流。发送结果不明记 `unknown`，重启不自动重发。出站默认全局最多 8、单账号最多 4 个在途发送，同账号同 Peer 串行；这些值为内部常量。版本化迁移和字段定义见[数据库 DDL](./database-schema.md#渠道收件发件与序号)。

会话删除统一登记共享 `session.delete` Job，先持久化意图再修改 Agent 库，不新增配置项或阶段列。创建幂等键摘要由未完成 Job 保留，本地绑定随实体删除；原 Session 或目录身份冲突时阻断清理。

异常重试与继续对话无需新增配置。Web 仅对最后一轮失败或停止的普通本地任务调用 `POST /v1/runs/:runId/continue`，将同一 Run 重开为 pending，保留上下文、正文、工具结果与执行历史；不新增 Run 或用户消息。当前 Session 提供模型、思考等级、目录和权限，Agent 提供当前工具与限额；`modelTurns` 累计，不因继续清零。新内容原位追加，复制、文件修改和 Todo 规划都使用同一 Run。隐藏的 Pi 接续提示将未知副作用作为历史数据核对，宿主不重放旧段工具。Pi 自动重试仍由 SDK 管理。更新 Gateway 与 Web 后生效。详见 [Run API](./reference/http/runs.md#异常重试与继续对话)。

模型完整响应没有非空正文且没有工具调用（含仅思考或空白输出）时，以 `MODEL_EMPTY_RESPONSE` 进入 Pi 自动重试，沿用现有 `retry` 设置的次数上限与指数退避；SDK 默认最多重试 3 次，初始等待 2 秒。关闭重试或耗尽次数后仍以 `MODEL_EMPTY_RESPONSE` 失败，重试计入累计模型轮数，并继续受独立超时和取消约束。该行为无需新增配置，更新产物并重启 Gateway 后对后续新建或恢复的执行生效。

项目、会话、智能体、模型供应商、模型、MCP Server、排队输入和扩展设置的更新，以及 Run 输入编辑使用 `POST`；扩展设置保存路径为 `/v1/extensions/:id/settings`，其余更新路径沿用原值。请求字段、局部合并、版本校验与幂等约束保持原有契约，不新增配置字段或数据库迁移。更新 Gateway 和客户端产物并重启 Gateway、重新加载 Web 后生效，外部调用方须同步调整请求方法及扩展设置路径。

配置分为启动时装配和运行时读取两类，生效方式如下：

| 配置或修改入口 | 是否需要重启 | 生效边界 |
| --- | --- | --- |
| Agent 目录 `USER.md`、`IDENTITY.md`、`SOUL.md`、`AGENTS.md` 和记忆 Markdown | 否 | 每次新建和恢复执行读取；幂等重试只返回原 Run。 |
| Skill 源文件（含内置指南正文） | 否 | 每次新建和恢复执行重新发现并在内存中引用当前 Bundle。 |
| `modelProviders` 和模型凭据 | 否 | 后续新建或恢复执行读取当前配置；已开始的请求和 Pi 会话不原地替换。 |
| Orca Token Plan 授权、换号或解除授权 | 否 | 按实例生效；后续执行从当前授权的本地目录选路，正在执行的请求不切换账号。 |
| 通过 `POST /v1/agents/:agentId` 保存名称、模型、默认目录和访问模式 | 否 | 全部校验通过后原子保存对应 agents[] 并同步运行时；名称随查询可见，其余供后续新 Run 使用，访问模式也供后续恢复接管使用。 |
| 通过 `POST /v1/agents` 或 `DELETE /v1/agents/:agentId` 增删智能体 | 否 | 创建先准备目录、档案和数据库，保存后立即可选；删除需预览确认，同步清理专属数据，忙碌目标拒绝，受影响账号停用。 |
| 通过 `PUT /v1/agents/:agentId/model` 分配模型 | 否 | 同时保存配置和更新运行时默认绑定，后续未指定模型的新 Run 生效。 |
| Web 输入区选择模型与思考等级 | 否 | 通过 Session 创建或更新接口保存模型和思考等级，同时将最近模型和按模型保存的思考等级写入当前设备 localStorage 的 `keiko.preferences`（按持久实例 ID 分组，`{ "<instanceId>": { "version": 1, ... } }`）；认证后按持久实例 ID 恢复，新会话继承最近可用选择，不修改 Agent 默认绑定。 |
| 手工修改 Agent 名单、默认 Agent、模型绑定、工作目录、访问模式、限额 | 是 | 启动重新装配；未结束 Run 恢复时读取重新装配后的当前配置。 |
| 手工修改 `gateway`、`browser`、`session`、`channels`、`bindings`、`logging`、`telemetry`、`mcpCatalogLimits` | 是 | 启动读取；运行期间不自动监视文件变更。 |
| 通过系统设置的「网络访问」或 `PUT /v1/system/gateway-access` 修改 Gateway 对外访问地址 | 是 | 只保存 `keiko.json` 的 `gateway.publicUrl`；当前挂载路径、来源及 MCP 回调保持不变，直至重启。 |
| 通过渠道配置页或 API 保存企业微信设置、路由和 Secret | 否 | 在线替换访问策略与路由，重建受影响账号连接；已有 Run 和已接收消息保留原路由，实际认证结果另读账号状态。 |
| 扩展启停、配置保存、重启与卸载 | 否，显式操作 | 安装登记产物。Client 保存后同步，Host 变更在重启扩展后生效。重启扩展核对进程归属和 Run 工具引用，排空在途调用后重建共享宿主。 |
| 手工修改企业微信凭据 | 是，或通过管理 API 应用 | 不自动重建现有连接；修复缺失或不可读凭据后可重新保存渠道配置，替换已连接账号的 Secret 应通过凭据 API 保存或重启。 |
| 通过系统设置页或 API 修改更新通道或更新源 | 否 | 即时保存到独立的 `config/update.json`（桌面为 `config/desktop-update.json`）；后续版本检查和同数据根的 CLI 更新读取最新值。 |
| 通过系统设置页或 `POST /v1/auth/gateway-token-web-login/disable` 关闭 Web 端应急 Token 登录 | 否 | 单向关闭：先原子写入 `keiko.json` 的 `gateway.auth.allowGatewayTokenWebLogin: false`，随后立即生效（Web 登录页隐藏应急 Token 入口，服务端拒绝 Web 与非回环 `gateway-token`）。应急开启需在宿主机手工修改 `keiko.json` 为 `true` 并重启 Gateway。 |
| 顶层 `timeZone` | 是，统一生效 | Agent 时间上下文和渠道时间展示启动读取；新整理任务的日记时区读取当前配置。 |
| 操作系统或服务启动环境变量 | 是 | 先刷新启动源环境，再重启 Gateway；命令工具继承 Gateway 已获得的环境。 |

需要重启的配置保存后，受支持的后台服务可用「系统设置 → 服务 → 重启」，也可在服务所在设备执行：

```bash
keiko gateway restart
keiko gateway status --json
```

前台运行时停止进程，再重新执行 `keiko gateway run`。配置的 `version` 必须为 `1`，无效服务字段、重复 ID 或违规凭据仍会使配置读取失败。文件由 Gateway 原子写入，POSIX 系统上的权限应保持为文件 `0600`、目录 `0700`。

新版 CLI 会从已安装服务定义发现实际数据根、运行账号和用户级／系统级作用域。Linux 的 `keiko gateway restart` / `start` / `stop` 管理系统服务时自动调用 sudo，`status` 直接读取状态，无需用户调用 systemctl。两个作用域并存时使用 `--scope user|system` 区分；这属于 CLI 参数，不增加 keiko.json 字段。端口和来源配置仍需显式重启，不自动监视文件变化。

系统级 unit 只保存非敏感参数与 Token 文件路径，使用 root 所有的 `0644`。发现旧版 `0600` unit 不可读时，新版 CLI 会先请求 sudo，验证托管定义与原运行账号，只修正此 unit 的读取权限后继续发现；此首次迁移也可能发生在 `status` 中。Token 文件和 keiko.json 仍保持 `0600`。通过 sudo 启动新版安装脚本时会回到原账号，避免改变 CLI 默认目录与文件归属；这些行为不新增配置字段，也不修改数据库结构。

原生服务的版本指针保存在 `<dataRoot>/runtime/native[-profile]/installations.json` 的 `current`。仅该指针缺失时，新版 CLI 可在完整校验固定副本及其已登记版本副本后继续发现服务；`start/restart` 确认就绪与运行版本一致后才补回指针。已有指针保留 `--no-start` 的待激活语义；缺失索引、未知归属或文件校验失败仍拒绝恢复，不自动选择其他版本。这是 CLI 恢复行为，不增加 keiko.json 字段，也不操作数据库。

安装脚本默认准备命令入口并自动安装、启动 Gateway；`--cli-only` / `-CliOnly` 跳过服务变更，`--data-root` / `-DataRoot` 可直接指定业务数据根。Linux 缺少当前 PATH 入口时可请求 sudo 创建 `/usr/local/bin/keiko` 链接，程序与业务数据仍由原账号持有；`--no-modify-path` / `-NoModifyPath` 禁用此链接和 PATH 修改。安装、重新安装和升级的行为随新版产物生效，不修改已保存的模型和 Token，不引入新配置格式或数据库结构。

模型和 MCP 管理接口保存配置时会合并已有内容；手工修改也应保留其他字段。端口和监听地址可由 `gateway.port` / `gateway.bind` 配置；数据根和 Gateway Token 仍通过 CLI、环境变量或独立凭据文件配置。

完整服务包自带 ripgrep 15.1.0，`grep` 和 `find` 不需要用户安装 rg 或访问 GitHub。二进制与许可统一位于 `app/native-tools/ripgrep/`，不存入数据根；旧 macOS SEA 的位置仍为 `keiko.app/Contents/Resources/app/native-tools/ripgrep/`。新服务入口在打开业务库前检查文件与执行权限，并将 `KEIKO_RG_PATH` 固定为内置 rg 的绝对路径，覆盖继承值；这是宿主工具路径，不是 `keiko.json` 配置字段。Keiko 自行执行内容搜索，并通过 Pi 公开的 `operations` 接口将 `find` 接到同一内置 rg；不依赖 Pi 的 rg/fd 查找或下载逻辑。文件缺失或权限异常会阻止启动，不会在线下载替代。更新 rg 须重新装配完整包并重启。普通 npm/源码按显式 `KEIKO_RG_PATH`、已核验的受管 rg、兼容 PATH 工具依次选择；缺少时显式执行 `keiko gateway prepare`，`gateway install` 复用准备，`gateway run` 只预检。显式路径必须为绝对路径，空值、相对路径或启动失败均不自动回退。环境变量修改需重启 Gateway。构建侧版本、缓存和下载限时见[按目标装配完整服务包](./build-and-release.md#按目标装配完整服务包)。

`grep` 默认使用 rg 正则与智能大小写（`literal` 默认为 `false`；省略 `ignoreCase` 时按 `--smart-case`，显式传 `true`/`false` 强制覆盖），并支持可选参数 `patterns`（多词 OR 搜索，建议与 `literal=true` 组合）、`outputMode`（`content` / `files_with_matches` / `count`，默认 `content`）、`maxPerFile`（目录 `content` 模式默认每文件 15 条，`0` 不限）、`type`、`includeIgnored`（默认 `false`，为 `true` 时放开 `.gitignore` 但仍排除 `.git/**` 且受宿主路径边界约束）与分页 `offset`；`find` 同步支持智能大小写、可选 `includeIgnored` 与有界修改时间倒序排列。正则模式下遇到字符类外非量词的裸 `{`/`}` 报错时会自动转义并重试一次，其余正则、glob 或 file type 错误返回 `TOOL_ARGUMENT_INVALID`；命中超过 1 MiB 的单行记录时跳过该行并提示而不中断整次搜索。以上均为工具参数与执行语义，不新增 `keiko.json` 字段，也不涉及数据库迁移；所有新增字段均保持可选，兼容历史 Run 恢复与既有审批校验，重新构建并重启 Gateway 后生效。

服务装配下载 Node / ripgrep 归档时，默认使用终端的 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（兼容小写变量）；`NODE_USE_ENV_PROXY=0` 可关闭脚本自动启用代理。它不读取系统代理或单独的 `ALL_PROXY`，也不改变 Gateway 运行时代理；修改后在下一次装配时生效，无需修改 `keiko.json` 或重启 Gateway。`KEIKO_NODE_DOWNLOAD_TIMEOUT_MS` 默认 `120000`，只接受 1 至 4294967295 的整数，控制完整归档下载总限时，Node 底层连接可能提前超时；详见[下载超时与缓存](./build-and-release.md#下载超时与缓存)。

| 文件 | 内容 |
| --- | --- |
| `<dataRoot>/keiko.json` | 非敏感应用设置。 |
| `<dataRoot>/config/model-credentials.json` | 按 Provider ID 保存模型 API Key。 |
| `<dataRoot>/config/channel-credentials.json` | 按渠道类型和账号 ID 保存 Secret。 |
| `<dataRoot>/config/update.json` | 系统更新通道和无凭据更新源，与 CLI 共用。 |
| `<dataRoot>/config/gateway-identity.json` | 自动生成的持久实例身份；只在正式启动且文件缺失时创建。 |
| `<dataRoot>/config/vault.json` | 实例级保险库的 Argon2id 盐与包装 UVK；初始化时创建。 |
| `<dataRoot>/mcp.json` | 独立的 MCP Server 静态配置及静态凭据（含可选 `oauth` 与预注册 `clientSecret`），严格 v1 格式。 |
| `<dataRoot>/config/mcp-oauth.json` | MCP Streamable HTTP Server 的 OAuth 2.1 动态运行态（Token、DCR 客户端与发现缓存），POSIX `0600` 权限，与静态 `mcp.json` 物理分离。 |

### 实例级密码保险库

`config/vault.json` 只包含以下两个 Base64 字段，不包含 `version` 或可调 `kdfParams`；当前格式无独立版本迁移或 KDF 参数协商能力，修改固定算法参数需要另行设计兼容升级。

| 字段 | 内容 |
| --- | --- |
| `kdfSalt` | 16 字节随机盐。与保险库口令经 Argon2id 派生 32 字节 KEK。 |
| `wrappedUvk` | 使用 KEK 和 AES-256-GCM 包装的 32 字节随机 UVK。 |

Argon2id 固定使用 v1.3、内存 65536 KiB、3 次迭代、并行度 4、16 字节盐和 32 字节输出，依赖 Node.js 原生 `crypto.argon2`。每条 `vault_items` 记录使用随机 DEK 加密秘密，UVK 包装 DEK；AES-256-GCM 使用 12 字节随机 Nonce、16 字节认证标签，并以固定上下文及不可变 `item_id` 作为 AAD。修改口令只更换盐、KEK 与包装 UVK，不改写记录 DEK；轮换秘密复用 DEK 但生成新 Nonce。

`vault_items.item_id` 与 `vault_items.name` 在实例内分别唯一。名称仍在写入前去除首尾空白，并按 SQLite 默认规则区分大小写；重名创建或重命名返回 `VAULT_NAME_CONFLICT`。名称唯一索引由增量迁移 `0002_short_mercury.sql` 建立，全局库当前版本为 3，数据库兼容边界见[数据库模式](./database-schema.md#vault_items)。此约束不新增配置项，源码修改后需重新构建受影响包并重启 Gateway 才会生效；本次未执行构建或实际数据库操作。

配置文件通过同目录临时文件和原子重命名写入，POSIX 权限为文件 `0600`、目录 `0700`。UVK、KEK、DEK、审批口令和秘密值只在执行内存短暂保存，锁定、拒绝或停机时清理；Node.js 对 Buffer 的覆写只是尽力清理，不能保证所有字符串副本立即归零。忘记保险库口令无法恢复已有秘密，删除或损坏 `vault.json` 也不能通过数据库密文重建口令。

设置页只展示元数据并提供初始化、解锁、锁定和修改口令。五个模型工具负责记录 CRUD；写操作及携带 `secretBindings` 的工具调用即使 Full access 也逐次审批。秘密值由审批请求的只写安全输入提交，批准后按 JSON Pointer 注入目标工具参数，不进入模型上下文、审批记录、问题答案或运行事件。渠道执行不开放保险库工具。

`secretBindings` 仅支持 MCP 工具；`grep`、计划、记忆、档案、文件写入、Shell 等原生及宿主工具不接收秘密绑定，执行入口在解密前拒绝，包括此前尚未执行的 `grep` 绑定调用，避免明文进入子进程命令行参数或普通文件。MCP 文本、结构化结果和异常在首次限制输出大小前按完整秘密、各个非空行及其 JSON 转义形式脱敏。MCP Runtime 和 Tool Runtime 共用 Protocol 的脱敏实现，同时检查原文和单层 JSON 字符转义的解码视图，覆盖 `\/`、`\uXXXX`（十六进制大小写均可）、代理对及原文与转义混用；文本整体无需是合法 JSON，无效转义保留原文。解码视图中的命中映射回完整原文区间，与原文命中合并交叉重叠、自重叠和相邻区间后一次替换，避免转义片段或顺序替换导致秘密残留。未命中的内容保持原样。

当前 stdio 依赖只提供逐块解码后的 stderr，无法可靠还原跨块 UTF-8 字符，因此涉及秘密时采用持续屏蔽，也避免重叠秘密的片段泄露。有连接凭据的连接从建立时就屏蔽 stderr 诊断；携带秘密绑定的调用在分发前永久屏蔽该连接的 stderr。屏蔽状态不会随调用结束、逻辑关闭或关闭失败而解除，迟到输出同样丢弃；无凭据且从未注入秘密的连接仍提供单连接最多 8 KiB 的 stderr 诊断。

携带秘密绑定的调用在分发前将当前连接标记为退役，stdio 和 Streamable HTTP 均在调用结束时关闭；成功、工具报错和取消都经过同一清理路径。HTTP 关闭会丢弃本地远端会话身份，并由 Transport 尽力发送 DELETE 终止远端会话，后续调用建立新连接和新 MCP 会话，不继承此前注入秘密的会话状态。若本地关闭失败，旧连接仍保持退役且不可复用，后续调用先重试关闭，关闭成功前不放行。普通无秘密绑定的调用继续沿用既有连接缓存。

保险库写工具审批的 `argumentsSummary` 保存完整业务参数 JSON，包括更新/删除的 `itemId`、轮换标志以及拟修改的名称和说明；秘密绑定审批保留完整业务参数（绑定目标替换为 `[SECRET_BINDING]`）和秘密引用，两者均不采用普通审批的 500 字符摘要上限。Web 审批卡片完整展示写操作参数，并将秘密绑定的参数与引用分开展示；旧的已截断、损坏或缺少目标的保险库审批不能继续批准或执行，须拒绝后重新发起调用。渠道来源的 MCP 秘密绑定调用必须转到 Keiko Web 控制台批准；企业微信卡片只保留拒绝按钮和控制台引导，旧卡片的批准回调也被拒绝，审批保持 pending 以便在控制台处理。此行为不增加配置字段，不改变表结构或迁移链，更新产物并重启 Gateway、刷新 Web 后生效。

项目和会话等资源经管理 API 持久化，不作为 keiko.json 的额外字段。

常用启动参数与环境变量：

| 参数／环境变量 | 默认值或优先级 |
| --- | --- |
| `--data-root` / `KEIKO_HOME` | CLI 优先于环境变量；省略时生产为 ~/.keiko，开发为 ~/.keiko-dev。 |
| `--env` / `KEIKO_ENV` | production/development；省略时 production。 |
| `--host` / `HOST` | 默认 127.0.0.1；未设置 gateway.bind 时 CLI 优先于环境变量。 |
| `--port` / `PORT` | 默认生产 16369、开发 16370；未设置 gateway.port 时 CLI 优先于环境变量。 |
| `DB_PATH` | 仅覆盖全局库，默认 <dataRoot>/data/keiko.sqlite，不改变 Agent 库路径。 |
| `KEIKO_RG_PATH` | 源码运行可指定 rg 的绝对路径，未设置时使用 PATH 中的 `rg`；原生入口固定为随包二进制，不回退或在线下载。 |
| `--token-file` / `KEIKO_GATEWAY_TOKEN_FILE` | CLI 优先，默认 <dataRoot>/config/gateway-token；Token 不写入 keiko.json。 |

服务安装会固化启动参数；`gateway.port` / `gateway.bind` 显式配置优先于已固化的参数，因此修改后重启即可，无需重装服务。变更数据根仍应按[服务管理文档](./gateway-installation.md)更新服务定义。

Linux 系统级 Gateway 的工作目录由 unit 的 `WorkingDirectory=~` 按 `User=` 解析，与运行账号的主目录一致；不使用命令参数的引号写法，不新增宿主配置字段。修复前的版本若生成带引号的绝对目录，systemd 可能拒绝加载；升级并重新生成服务定义后生效，现有版本的修复步骤见 [Linux root 安装](./gateway-installation.md#linux-root-安装)。

Gateway 在监听前完成配置加载、全局库及全部已发现 Agent 库的 SQL 迁移、结构校验和必要恢复。每库的 SQL、迁移记录、`user_version` 及结果校验在同一事务内提交，失败回滚并保留原数据。首次启用 Kit 基线支持全新安装。v5 使用已建立基线的现有数据目录，常规升级保留用户数据。迁移入口按安装包中的 `drizzle/` 解析资源，不新增配置字段；源码已接入，尚未运行验证。

仓库根目录的 `pnpm dev` 在启动前按拓扑顺序编译 Gateway、Web 及相关工作区依赖（将 Web 静态产物输出到 `apps/gateway/dist/web`），随后仅前台运行 `development` 环境的 Gateway（默认监听 `http://127.0.0.1:16370`，数据目录默认 `~/.keiko-dev`，可通过 `PORT` 或透传 CLI 参数覆盖）并由 Gateway 直接托管静态页面。运行期间前后端均不监听源码变化自动生效，便于 Keiko 在任务中修改自身源码；前后端源码修改需在任务完成后停止并重新执行 `pnpm dev` 重新编译后生效（重启后手动刷新浏览器加载新前端；仅改前端时也可单独执行 `pnpm --filter @keiko/web build` 后手动刷新页面）。如需单独启动前端 Vite 开发服务器（`pnpm --filter @keiko/web dev`），默认端口为 `16270`（在 `apps/web/vite.config.ts` 的 `server.port` 中设置，修改后需重启 Vite 进程；`PORT` 仅覆盖代理目标端口，不改变 Web 监听端口）；Vite 启动前仍会等待代理目标的 `/health` 返回 `service: "keiko-gateway"` 且 `ready: true`（最多 60 秒，超时终止并提示 Gateway 地址），且固定设置 `server.hmr: false` 关闭热更新与源码变化触发的自动页面刷新，后续前端源码修改需手动刷新页面加载。

### Gateway 持久实例身份

Gateway 的 `instanceId` 固定到数据根目录，保存在 `<dataRoot>/config/gateway-identity.json`；生产默认位于 `~/.keiko/config/gateway-identity.json`，开发默认位于 `~/.keiko-dev/config/gateway-identity.json`，自定义数据根沿用该目录布局：

```json
{
  "version": 1,
  "instanceId": "K7m2x9_Qp4t8Vn6R"
}
```

正式启动取得数据目录实例锁、校验应用配置后，文件缺失时使用 `crypto.randomBytes(12).toString('base64url')` 生成恰好 16 个字符，不加前缀；字符范围为大小写 ASCII 字母、数字、`_` 和 `-`。文件通过临时文件、刷盘和原子重命名保存，POSIX 新文件权限为 `0600`。已有文件只读取和校验；格式、版本、ID 无效、符号链接或不可访问均报错，不覆盖原文件。只读状态查询和桌面启动预检不生成身份文件。

重启、升级、修改端口和基础路径、搬迁或备份恢复整个数据目录均保留此 ID。复制整个数据目录作为独立实例时也会复制身份；须在副本停止期间移除副本的身份文件，下次正式启动才生成新 ID。ID 不绑定机器、安装位置或数据库文件，也不替代 Bearer Token。`runtime/gateway.json` 仍是退出时清理的运行记录；进程归属须同时核对 PID、启动时间或进程指纹，不能仅凭持久 `instanceId` 判定同一次启动。

新实例默认进入 `/setup` 创建首个管理员，无论本机、远程或反向代理访问均不要求 Gateway Token 或来源校验，创建后自动使用用户 JWT 登录。任何能访问未初始化实例的客户端都可以尝试注册首个管理员；此入口不实施抢注防护。`gateway.auth.allowGatewayTokenWebLogin` 默认关闭，只控制建号后的 Web 应急 Token 登录入口，`gateway.controlUi.allowedOrigins` 不限制首次建号。详见[首个管理员初始化](./reference/http/rbac.md#首个管理员初始化)。

Web 支持在同一浏览器的多个标签页分别连接不同 Keiko 实例；每个文档先通过免鉴权 `/v1/auth/mode` 识别持久 `instanceId`，再通过认证后的 `/v1/gateway/status` 响应固定实例身份；状态核对发现同地址更换实例时，清除当前文档凭据并重建文档。扩展同步前同样核对身份。同源不同基础路径的实例可以并存；本地 UI 偏好、更新缓存与登录凭据均按持久 `instanceId` 分开（登录凭据以 `keiko.auth:<instanceId>` 持久化保存在 `localStorage`，涵盖有效期内用户 JWT 与 `gateway-token`，禁用 Web 端 Token 登录时自动移除本地 `gateway-token`；若浏览器禁用 `localStorage` 则降级写入 `sessionStorage`）。同源页面仍共享浏览器权限，不构成扩展安全沙箱。

更新 Gateway、Web 及桌面宿主产物并重启、重新加载页面后生效。已有数据目录缺少身份文件时首次生成，不要求重新初始化业务数据，也不回写 `keiko.json` 或修改数据库结构。旧的 origin 独占标记及未按实例划分的浏览器偏好、更新缓存不再读取，不自动迁移其归属；旧版 Token 会话需重新输入。浏览器多实例访问已完成验收。

### Gateway 监听与远程访问

Gateway 默认监听回环地址，仅信任本地浏览器和桌面客户端来源。`<dataRoot>/keiko.json` 的 `gateway` 支持下面的配置项；合并到已有配置，保留模型等其他字段：

```json
{
  "version": 1,
  "gateway": {
    "port": 16369,
    "bind": "loopback",
    "publicUrl": "https://tools.example.com/keiko"
  }
}
```

| 字段 | 类型与默认值 | 匹配规则 |
| --- | --- | --- |
| `gateway.port` | 整数；未配置时沿用 CLI / PORT，最终默认生产 `16369`、开发 `16370` | Gateway 实际监听端口，范围 1–65535；与公网映射端口可以不同。 |
| `gateway.bind` | `"loopback"` 或 `"0.0.0.0"`；未配置时沿用 CLI / HOST，最终默认回环 | `loopback` 绑定 `127.0.0.1`；`0.0.0.0` 监听全部 IPv4 网卡。 |
| `gateway.publicUrl` | 可选 HTTP(S) 绝对 URL，默认不设置 | 浏览器使用的对外基址，如 `https://tools.example.com/keiko`，不改变实际监听。允许指定端口和部署路径；规范化默认端口与末尾 `/`，拒绝凭据、查询、片段、通配主机或监听通配地址。路径须通过 `basePath` 规则，`https://` 才启用 MCP 自动回跳。 |
| `gateway.basePath` | 字符串；省略时取 `publicUrl` 的路径，两者都省略时为 `/` | 整套 HTTP 服务的挂载路径，如 `/keiko`、`/tools/keiko`；若两项均写则规范化后的路径必须一致，显式 `/` 同样参与校验。非根路径末尾 `/` 自动移除。每段仅允许 ASCII 字母、数字及 `._~-`，不得有空段、`.` / `..` 段、百分号编码、反斜杠、空白、协议、查询或片段。 |
| `gateway.controlUi.allowedOrigins` | 字符串数组，默认 `[]` | 额外信任的 HTTP(S) 浏览器来源，精确匹配协议、主机与端口，例如 `https://keiko.example.com`；允许末尾 `/`，默认端口归一化。不得带凭据、非根路径、查询参数或片段。 |
| `gateway.auth.allowGatewayTokenWebLogin` | 布尔值，默认 `false` | 开启内置用户认证与权限管理后，是否允许 Web 端折叠切换使用 `gateway-token` 应急登录。默认 `false` 时，Web 隐藏该入口且服务端拒绝 Web 或非回环地址使用 `gateway-token`，本机回环 CLI 与内部探测不受影响。应急开启须在宿主机手工修改 `keiko.json` 为 `true` 并重启 Gateway；恢复后可在系统设置页或通过 `POST /v1/auth/gateway-token-web-login/disable` 单向在线关闭（立即生效并写入 `keiko.json`），或删除该字段并重启以恢复默认关闭。 |
| `gateway.auth.sessionTtlHours` | 整数，范围 1–720，默认 `168`（7 天） | 账号密码登录后签发的标准 HS256 JWT 单次有效期（小时），也是活跃页面自动续期的排程依据。修改后重启生效，对后续登录、改密与续签签发的新 JWT 生效。账号登录的 Web 页面在到期前自动续签，持续活跃时不因固定有效期强制重登；关闭页面或休眠超过有效期后需重新登录。 |

显式配置的 `gateway.port` / `gateway.bind` 优先于旧服务定义中的 `--port` / `--host`、`PORT` / `HOST`；未配置的项继续沿用旧参数。`AppConfig.gateway` 可由嵌入式宿主显式覆盖文件中的整个 gateway 配置。配置按严格 JSON 读取，不支持注释、无引号字段或尾逗号。

显式配置 `publicUrl` 后，其精确 Origin（协议、主机、端口，不含路径）成为可信 Web 来源，HTTP、预检、SSE 和 WebSocket 票据／升级共用启动时的来源配置。`controlUi.allowedOrigins` 继续追加其他精确来源，原本允许的本机与桌面入口不变。业务接口仍要求 Bearer Token，非回环监听始终开启认证。常规业务接口不校验请求 Host 白名单。Gateway 不根据 `Host` 或转发头推断规范地址，也不会把本机入口重定向到该域名。共享域名的不同路径不提供浏览器 Origin 隔离，不互信的应用应使用不同域名。

在「设置 → 系统运维 → 系统设置 → 网络访问」可查看已保存值、实际监听地址与生效路径；管理员可修改对外地址，保存只会更新 `gateway.publicUrl`，重启后才生效。清空后使用显式 `basePath` 或 `/`，派生路径不会写回文件。若清空地址但想保留原子路径，先在文件中显式固定等价的 `basePath`。由 `AppConfig.gateway` 托管时该卡片只读，保存不验证 DNS、证书或代理。降级到不识别 `publicUrl` 的版本前须删除字段，必要时保留等价的 `basePath`，并将外部 Web Origin 另列到 `controlUi.allowedOrigins`。详见[网络访问接口](./reference/http/gateway.md#网络访问设置)和 [Nginx 示例](./gateway-installation.md#nginx-反向代理)。

同机代理可将 `https://tools.example.com/keiko/` 转发到实际监听的 `127.0.0.1:16369`；也可按部署需要通过容器或端口映射对外提供服务。`0.0.0.0` 是监听地址，不是用户访问地址。CLI、原生 Desktop、安装及更新探测均按运行记录本机直连，不依赖外部 DNS、TLS 或反代。公网 Web 建议使用 HTTPS。Web 内部 UUID 统一通过 `crypto.getRandomValues()` 生成，支持普通 HTTP 页面。

### URL 基础路径

`gateway.basePath: "/keiko"` 或带同一路径的 `gateway.publicUrl` 使页面入口在重启后成为 `/keiko/`，API、SSE、WebSocket、图片和下载、Web 与 Extension 静态资源、健康探测均位于该前缀下，例如 `/keiko/v1/agents`、`/keiko/assets/*` 和 `/keiko/health`。生效路径为 `/` 时沿用根访问路径。若为子路径，旧根路径不再提供同一套接口；`GET/HEAD /keiko` 以 308 跳转到 `/keiko/`，保留查询参数。未知 API 与资源不会回退为 HTML。

此前缀在启动时确定，不支持热更新。同一份新版 Web 产物可用于不同前缀，修改配置无需重新构建；首次使用须包含本次服务端与 Web 源码改动的新产物。服务端返回页面时注入公开路径并装配入口资源地址，BrowserRouter 与同源 Gateway 请求使用同一前缀；外部模型供应商的 baseUrl 不受影响。

反向代理须保留前缀转发，不支持代理剥离前缀或通过 `X-Forwarded-Prefix` 改写路径。控制面、托管浏览器画面与工作区终端的 WebSocket 都在 `/v1/streams/` 下，HTTP 票据申请端点留在各自业务路径。部署示例见 [Nginx 反向代理](./gateway-installation.md#nginx-反向代理)。

`runtime/gateway.json` 与状态响应中的非敏感 `basePath` 为生效挂载路径（含从 `publicUrl` 派生的路径）；缺字段的历史记录按 `/` 处理。只设置 `basePath` 不会生成对外 URL 或信任新的来源，需继续通过 `gateway.controlUi.allowedOrigins` 配置外部页面来源。此设置不涉及数据库或迁移。

Vite 开发页面仍挂载根路径。连接带前缀的 Gateway 时，显式设置 `VITE_KEIKO_GATEWAY_URL=http://127.0.0.1:16370/keiko`；它同时用于启动前的健康等待和开发代理目标。独立 Web 部署若设置此变量或宿主注入 `__KEIKO_GATEWAY__.baseUrl`，地址须包含完整 Gateway 前缀；Web 自身部署到子路径时，静态托管方还须注入 `<meta name="keiko-base-path" content="/页面前缀" />` 并调整 HTML 入口资源路径及页面回退。

开发模式下，回环监听的 Gateway 为浏览器画面、工作区终端的票据申请与 WebSocket 升级接受 Vite 默认端口 `16270` 的 HTTP 回环来源（`localhost`、`127.0.0.1`、`[::1]`）。使用其他端口或外部代理时，将页面的实际来源加入 `gateway.controlUi.allowedOrigins`，重启 Gateway 后生效。

[工作区终端](./reference/http/terminal.md) 仅向已认证的管理员开放。终端以 Gateway 服务账号运行，工作目录只决定启动位置。使用反向代理时，请为同一基础路径下的 `/v1/streams/`（含终端唯一入口 `/v1/streams/terminal`）转发 WebSocket 升级请求，保留页面来源和子协议头。代理的空闲超时应长于 Gateway 10 秒心跳间隔，并留出延迟余量；代理固定断流时由终端自动重连。异常断开后 Gateway 最长保留原 Shell 5 分钟，参数为内置值，无需修改配置；随 Gateway 与 Web 资源一起更新生效，升级前的终端不保留。

同一 Origin 下可通过不同基础路径访问多个 Gateway，页面按认证后的持久 `instanceId` 固定归属，不再使用 origin 独占绑定。调整基础路径后须在新地址重新输入 Token；同源内可继续读取该实例的本地偏好，跨 Origin 的浏览器存储不会自动迁移。详见 [Gateway 持久实例身份](#gateway-持久实例身份)。

### 托管浏览器

顶层 `browser` 为可选对象。省略或设为 `{}` 时默认使用 Selkies 原生 Wayland + WebSocket 推流（单路编码上限 2 Mbps，由应用管理），工作台按需探测 Gateway 主机环境，无需额外配置公网 IP 或 UDP 端口。配置在 Gateway 启动时读取，修改后需重启。浏览器不可用时，Gateway 的其他功能照常运行。

| 字段 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `browser.enabled` | `true` | 布尔值。设为 `false` 时跳过浏览器探测和启动。 |
| `browser.videoBackend` | `"selkies"` | 固定使用 Selkies 2.3.0 原生 Wayland + WebSocket（仅允许省略或 `"selkies"`）。 |
| `browser.selkies` | 省略 | 可选对象，省略时按默认路径探测 Selkies 2.3.0。仅允许 `executablePath`。 |
| `browser.selkies.executablePath` | 自动探测 | Selkies 2.3.0 的 Linux 绝对路径，不含控制字符。显式指定时仅检查该文件并禁用显示组件安装。 |
| `browser.product` | 省略 | 可选 `'chrome'`、`'edge'` 或 `'chromium'`。指定静态默认浏览器产品；省略时优先匹配系统默认 Chromium 浏览器，并可由界面选择覆盖。 |
| `browser.executablePath` | 省略 | 高级覆盖。填写 Gateway 主机上的绝对文件路径，路径须无控制字符。指定文件未通过探测时，修正配置并重启后再试；显式设置后禁用内置 Chrome 的在线安装入口。 |
| `browser.downloadSource` | `'china'` | 可选 `'china'`（Linux x64 默认使用 Keiko 国内镜像，Chrome 和 Selkies 分别使用 `/keiko/mirror/chrome/` 与 `/keiko/mirror/selkies/`）或 `'global'`（Chrome 使用 Google 官方源，Selkies 使用 GitHub 官方源）。作为浏览器一体安装及补齐缺失组件时的默认源；界面「使用国内镜像源」开关在线切换后持久化覆盖。 |
| `browser.downloadBaseUrl` | 省略 | 高级覆盖。自定义内置托管浏览器下载镜像根，仅允许 `https://`，禁止包含凭据、空白、查询参数、片段或路径穿越段；设置后优先覆盖预设源，修改后重启生效。仅 Linux x64 Gateway 支持安装，地址直接拼接 `/<组件文件名>`。 |

Linux x64 一键安装使用 Google Chrome 正式版，在具备非交互免密 `sudo -n` 的 APT 宿主上校验大小与 SHA-256 后直接通过 `apt-get install` 标准安装到 `/opt/google/chrome` 并自动补齐全部共享库、`bubblewrap` 与中文字体；自定义镜像应将 `google-chrome-stable_159.0.8154.58-1_amd64.deb` 放在镜像根。

浏览器安装会一并检测并补齐 Selkies 2.3.0（Linux x64）。优先复用 `/usr/local/bin/selkies`、`/usr/bin/selkies`、`/opt/selkies/bin/selkies` 下已有的兼容版本，缺失时校验后原子安装到 `/usr/local/bin/selkies`（解包缓存保存在 `<dataRoot>/cache/selkies`）。显式指定 `browser.selkies.executablePath` 或 `browser.executablePath` 时，相应程序仅使用配置路径。Selkies 与 Chrome 共用下载源选择，默认地址为 `https://niop-github-obj.newrank.cn/keiko/mirror/selkies/selkies-2.3.0-x86_64`；自定义 `browser.downloadBaseUrl` 直接拼接 `/selkies-2.3.0-x86_64`，不会访问预设源。

在线界面中切换的默认浏览器与下载源偏好持久化保存在 `<dataRoot>/config/browser.json`，修改后即时生效且无需重启 Gateway。由 Keiko 执行的标准安装登记保存在 `<dataRoot>/browser/installed/standard.json`（不纳入业务备份）。运行要求 Linux x64、标准路径 `/opt/google/chrome/chrome` 的锁定版 Chrome 与 Selkies 2.3.0；Selkies 通过内置原生 Wayland 合成器提供隔离显示，无需 `Xvfb` 或 `FFmpeg`，也不复用已有桌面。客户端通过 HTTPS 或 localhost 访问并支持浏览器原生 WebCodecs H.264 解码。

原先明确选择的浏览器不可用时，请修复该候选或重新选择。共享浏览器还须验证当前实例的隔离、扩展及内部管理页限制。默认 Gateway 仅核验标准安装路径 `/opt/google/chrome/chrome` 的锁定版 Chrome，Edge、Chromium 与自定义路径不可接管。已设置 `browser.executablePath` 时，须移除该覆盖并重启 Gateway 后再选择标准版 Chrome。非 root 运行账号需要宿主已有的非特权 `/usr/bin/bwrap`、可信 `/etc/opt` 及可用的用户和挂载命名空间；机器配置冲突时拒绝启动。独立 Profile 和 Wayland 显示不构成策略隔离，配置中没有跳过验证的选项。详见[共享实例验证记录](./specs/managed-browser-platform-validation.md)。

码率与空闲回收均不提供配置项。更新并重启 Gateway 后，应用在启动媒体进程、重连和观看人数变化时统一控制单路编码上限。总出口预算固定为 5 Mbps，扣除约 12% 的协议预留后按观看人数均分 4400 kbps，每路最多 2000 kbps。实际接收流量含测速填充等开销，可能短时超过编码上限。托管浏览器默认且固定在连续 10 分钟未进行有效操作（新授予控制租约、点击/拖动、滚轮、键盘、文本/剪贴板或实际变更尺寸的视口调整；纯鼠标悬停、只读观看、连接心跳与释放控制均不计入）后静默自动关闭并保留持久 Profile，不再接受 `browser.idleShutdownMinutes` 配置字段。

加载 `keiko.json` 时忽略旧版合法的 `browser.selkies.maxBitrateKbps`（500～20000 的整数），不自动改写文件；其他非法值仍报错。通过设置接口新写入该字段会被拒绝。一般无需填写 `browser.selkies`；仅需指定 Selkies 可执行文件时，可按以下示例配置后重启 Gateway：

```json
{
  "browser": {
    "selkies": { "executablePath": "/opt/selkies/bin/selkies" }
  }
}
```

托管浏览器画面、控制与状态全部复用 Gateway 现有 HTTP/HTTPS/WSS 端口，不再使用 UDP 端口或 Nginx `stream {}` 转发。反向代理配置见[部署指南](./managed-browser.md#https-反向代理)。

Gateway 与 Chrome 的 CDP 使用本机私有管道。内部固定上限为单条发送 JSON 正文 256 KiB、单条接收 JSON 正文（响应或事件）32 MiB，均按 UTF-8 字节计量且不含 NUL 分隔符。待写缓冲区独立限制为 1 MiB，包含 NUL 分隔符。发送正文或待写缓冲区超限时仅拒绝本次命令，不新增等待队列。超大响应仅拒绝对应命令，超大事件丢弃，继续处理后续消息。上述限额不提供配置项，更新产物并重启 Gateway 后生效。前端单条控制消息 32 KiB、粘贴文本 8 KiB 的独立限制保持不变。

默认持久 Profile 分别保存在 `<dataRoot>/browser/profile`（Chrome/Chromium 与内置 Chrome）与 `<dataRoot>/browser/profile-edge`（Edge），进程占用记录位于 `<dataRoot>/runtime/browser`。安装、反向代理和排障步骤见[浏览器使用指南](./managed-browser.md)。

「设置 → 连接与扩展 → 浏览器」中的「在标签提示中显示完整网址」默认为关闭。关闭时，悬停卡展示网页站点和非默认端口。常驻地址栏始终显示当前标签的完整网址。此偏好保存在当前设备同源 Web 存储的 `keiko.preferences` 中，按已认证的 Gateway 实例 ID 隔离，保存后即时生效。

### Web 页面与路由

Web 客户端使用 React Router，连接页、会话任务台和设置中心分别位于 `apps/web/src/pages/`。浏览器使用 BrowserRouter；通过 file 协议加载时保留 HashRouter 选择。当前原生桌面宿主只打开本机 Gateway 的 HTTP 控制台，不内嵌页面或引入 Electron。

Web 客户端显式使用 `clientId: 'web'`，HTTP/SSE 请求携带 `X-Keiko-Client: web`，对话中的本地来源显示为 `Web`。SDK 的 `GatewayEndpoint.clientId` 接受 `web`、`adapter`、`test`，省略时为 `web`。来源显示和请求标识随 Web 资源加载生效。

| 路径 | 页面与行为 |
| --- | --- |
| `/connect` | 验证 Gateway Token；成功后返回此前请求的业务页面。 |
| `/` | 新会话草稿；不自动恢复本地记住的会话。 |
| `/sessions/:sessionId` | 打开指定会话；刷新和前进后退保持 URL 对应的会话。不存在或已删除的会话不允许提交任务，可从侧栏重新选择或新建。 |
| `/settings/providers` | 模型供应商设置。 |
| `/settings/mcp` | MCP 设置。 |
| `/settings/memory` | Agent 记忆。 |
| `/settings/extensions` | 扩展中心。 |
| `/settings/browser` | 浏览器状态、宿主诊断、网页标签显示偏好和当前账号的浏览器权限。需要 Gateway 提供浏览器能力且账号拥有 `browser:view`。 |
| `/settings/system` | 系统设置：Gateway 版本、更新通道、检查、跳过和立即更新。 |

`/settings` 和未知设置分类重定向到提供商设置；其他未知前端路径在客户端返回任务台。Gateway 仅为 `/`、`/index.html`、`/connect`、`/sessions/:sessionId`、`/settings`、`/settings/:tab` 的 GET/HEAD 返回页面入口，不对未知 API 或资源提供 HTML 回退。独立 Web 部署也需为这些页面路径配置入口回退。页面 HTML 公开加载，业务请求继续使用 Bearer Token；鉴权失效后卸载业务页面并返回连接页。扩展资源始终从固定 Gateway 根地址解析，不随当前页面路径变化。

表中路径均相对于 `gateway.basePath`。更新客户端依赖与页面资源、构建并重启 Gateway 后，页面路径回退生效；本地 Vite 配置的 HMR 行为保持不变。

### 系统更新设置

设置中心 `/settings/system` 按当前安装归属检查更新，不因运行的是 Node 就将其判为普通 npm。以下服务和桌面完整更新链均已接入源码，尚未运行验收。

| 安装来源 | 检查与执行 |
| --- | --- |
| 新 OSS 完整服务包 | `sourceType: oss-distribution`、`product: service`、明确 `target`；读取 `<target>/channels/<channel>.json` 的 service 节点及其固定摘要的 `<target>/<serviceVersion>/manifest.json`，从统一清单选择 service 条目 |
| 普通 npm / 源码 | `sourceType: npm`，返回 `manual_update` 与显式停机、手动升级说明；不查询 OSS、不执行 npm、不转换安装来源；registry 展示 npm 环境指定地址或公开默认地址，不追溯历史安装仓库 |
| 桌面应用 | 由 `@keiko/desktop`（Electron）原生 `electron-updater` 管理，支持 GitHub Releases 与 Newrank 阿里云 OSS 镜像及 `stable`/`beta`/`alpha` 通道；`signed` 构建支持后台下载并先停机再重启安装，`unsigned` 构建自动检测版本并引导打开新版下载页覆盖安装（保留 `~/.keiko` 数据） |
| 历史 SEA | `sourceType: legacy-oss`，按当前平台/架构读取新版服务渠道和清单，返回 `manual_update`、真实通道版本及手动换装说明；不返回可执行候选，页面不自动转换安装格式 |

新服务源采用 `KEIKO_REGISTRY` → `KEIKO_SOURCE` → `config/update.json` 显式保存的官方预置源 `source` → 可确认安装记录的实际来源 → 默认 `github`（`https://github.com/newrankcn/keiko/releases/`）；CLI 额外以显式 `--source` 或 `--registry` 优先（两者互斥）。官方内置两个预置发行源：`github`（`https://github.com/newrankcn/keiko/releases/`，自动将逻辑对象路径映射至 `download/channels/channel-<target>-<channel>.json`、`download/v<version>/manifest-<target>.json` 与 `download/v<version>/<filename>`）和 `newrankcn`（`https://niop-github-obj.newrank.cn/keiko/releases/`，标准 OSS 嵌套目录布局，国内网络环境推荐）；`--registry` / `KEIKO_REGISTRY` 同时接受上述预设名与任意无凭据静态 HTTPS 目录镜像，不读取旧 `/registry/` 记录来转换来源。历史 SEA 的页面检查采用 `KEIKO_REGISTRY` → `KEIKO_SOURCE` → `config/update.json` 的 `source` → 默认 `github`，只继承原通道，不请求旧 `registry/keiko`；历史 SEA CLI 更新不再内置默认旧源，需显式传入 `--registry` 或设置 `KEIKO_REGISTRY`。新版安装器、完整服务/桌面包更新及历史 SEA 的页面检查默认匿名下载，不读取用户 `.npmrc`、`NPM_CONFIG_USERCONFIG`（含小写变量）、`NPM_TOKEN` 或 `NODE_AUTH_TOKEN`；受限源仅支持显式 `KEIKO_REGISTRY_AUTH`，值为完整的 `Bearer <token>` 或 `Basic <base64>`，仅在实际请求仍位于所选下载根内时发送（重定向至外域 CDN 时不转发）。独立更新上下文只转交该凭据及代理/CA 配置，不转交 npm 配置或 Gateway Token，执行器读取后删除。脚本修改随重新导出的入口生效，页面检查修正须运行包含修改的 Gateway 并刷新 Web，已安装的旧二进制不会随源码修改生效；凭据不写入安装记录。历史 SEA CLI 的旧归档认证兼容行为和构建/npm 发布配置保持原规则。

服务和桌面共用 `<下载根>/<target>/<版本>/`，本地对应 `release/<target>/<版本>/`；统一清单与渠道为 `schemaVersion: 2`。同一平台只读取 `<target>/channels/<channel>.json`，其中 service / desktop 节点分别指向对应版本的 manifest.json 及整个文件摘要，允许指向不同版本。版本清单按 service / desktop 分别保存原格式 1 的产品条目，客户端只执行对应条目的完整包。导出会保留另一产品及其他平台；同版本合并使统一清单摘要变化时，同步刷新本平台所有相关本地渠道节点，已固定候选会拒绝变化并要求重新检查。

默认下载根为 `github`（`https://github.com/newrankcn/keiko/releases/`），另内置国内镜像 `newrankcn`（`https://niop-github-obj.newrank.cn/keiko/releases/`），不新增 `keiko.json` 字段。此规则随重新构建并安装的业务客户端、完整包及重新导出的安装器生效；运行中的 Gateway 需更新程序并重启、Web 需刷新，旧客户端和现有生成产物不会因源码修改而自动迁移。旧入口应在仍有旧客户端使用时保留；不能只移动完整包目录来适配新格式。

服务独立偏好位于 `<dataRoot>/config/update.json`，桌面则使用 `<dataRoot>/config/desktop-update.json`，不混用服务渠道。桌面源优先使用 `config/desktop-update.json` 中显式保存的官方预置 `source`（`github` 或 `newrankcn`），省略时回退至发行声明的默认源；服务环境变量 `KEIKO_REGISTRY` / `KEIKO_SOURCE` 仍不覆盖桌面。服务偏好示例：

```json
{
  "version": 1,
  "channel": "beta",
  "source": "newrankcn",
  "registry": "https://niop-github-obj.newrank.cn/keiko/releases/",
  "sourceType": "oss-distribution"
}
```

通道为保存偏好 → 安装记录 → stable；CLI 显式 `--channel` 优先。页面只新选 `stable`、`beta`、`alpha` 通道，以及 `github` / `newrankcn` 两个受控官方更新源（普通 npm / 源码模式禁止切换 OSS 更新源），可显示已有其他自定义通道或自定义镜像地址。`source` 与 `sourceType` 均为可选字段：旧版无 `source` 字段的偏好文件继续可读且不会以旧 `registry` 快照覆盖当前源。读取不创建文件；损坏或权限错误明确失败，保存使用真实路径、`0600` 临时文件与 `update.json.lock/` 排他原子替换。通过页面保存的通道与预置源即时生效，环境变量源变化须重启。不新增 `keiko.json` 字段或数据库迁移。

只读检查整体限时 15 秒，不下载完整包、不打开业务库。新服务成功结果包含 `candidate`：来源、通道、清单路径与 SHA-256、完整版本清单、目标包大小/摘要以及运行环境和依赖身份。版本比较只表示该目标的可安装服务版本；不以构建时间代替实际发布时间。普通 npm 返回 `manual_update`，不把本地版本冒充已查询到的最新 npm 版本。

页面提交 `targetVersion/channel/registry/candidate`；服务端使用当前可信源重新检查，完整候选不一致或不是升级时返回 `51719`。接受后把服务端候选保存在 `<dataRoot>/runtime/update.json`，执行和恢复不重新解析渠道。幂等重试复用原键及候选，页面不能指定可执行文件或任意下载 URL。

新完整包的页面执行要求可确认归属、相同数据根、原账号管理的运行服务及可用的独立任务设施。Linux 按真实 unit 保留 user/system 作用域；系统服务的 User 必须与安装账号一致，root Gateway 不开放页面更新。系统服务先核对当前命令的 sudo 策略，候选准备后、停机前再核对切换与恢复命令的策略；实际执行强制 sudo -n，不收集口令或等待输入，权限不足转为终端更新。授权可能在预检后失效，此时保留原事务和诊断，不宣称已恢复。接受前关闭业务准入并要求 Gateway 空闲；新服务启动至安装提交及执行器退出期间保持维护门禁。macOS 使用临时 LaunchAgent，Linux 优先使用 systemd 用户任务，无用户 bus 时使用以原 UID/GID 执行的一次性系统任务，Windows 使用独立一次性计划任务及其自身 Job；不随待停服务的进程组或 Job 退出。

执行器保存在 `runtime/update-runner/<operationId>/artifact/`。副本包括随附 Node、单文件 `update-worker.mjs`、`worker-manifest.json` 及 Windows 启动器。已有操作沿用原完整副本。安装位置由服务端私有 `installation.json` 快照固定。`task-context.json` 保存格式 1 的实际任务 scope（user/system），Linux 系统任务同时绑定原 UID；Gateway 重启后按该作用域查询原任务，损坏或账号不符时保持阻塞，不回退另一管理器。旧无记录任务沿用用户级查询；下载、程序写入及协调器仍由原账号执行，仅创建系统任务和管理系统服务使用既有提权授权。原程序、自启及注册状态由程序根的 `service-operation.json` 事务保存；候选完整核验后才停旧服务，候选未运行时可恢复原定义，可能开过业务库后不自动启动旧版本。协调器失联保留候选、进程指纹及恢复记录；由原安装账号运行 `keiko update` 恢复同候选，不能删除锁绕过未知执行。

只有具备 `system:manage` 权限的用户能使用更新入口。齿轮旁的圆环按执行器实际记录的阶段显示进度，断线保留最后已知阶段；详情页显示阶段和时间，不推算下载百分比。桌面确认、重启阶段及完成结果统一按完整应用表述，结果只显示应用版本，不另列 CLI/Gateway 版本。该展示调整随更新 Web 资源并重新加载页面生效，不新增配置字段，不改变服务与桌面的检查源、偏好或执行事务。更新期间两秒查询，断线五秒重连，核对最终结果和实际版本后刷新。浏览器在 localStorage 的 `keiko.updates` 中按持久 `instanceId`（`{ "<instanceId>": { "version": 1, "sourceType": ..., "product": ..., "target": ..., "registry": ..., "channel": ..., "attemptedAt": ..., "result": ..., "skippedVersion": ... } }`）缓存当前来源与通道的检查结果和跳过水位，切换来源或通道时自动失效重写；可见时每三小时检查，失败也节流，手动检查不受节流限制。缓存不含凭据，不跨设备或浏览器 Origin 同步。关闭页面不会取消已接受更新。

独立任务整体有 60 分钟协作截止时间，系统设施支持时另设 66 分钟上限；未知子进程和未登记的 spawn 保持阻塞。全部已确认退出后才清理复制的执行环境，日志与最近结果保留。源码修改须重新构建相应 Protocol、Gateway、Gateway Client 和 Web 并重启、刷新后生效。接口见[系统设置 API](./reference/http/gateway.md#7-读取系统设置)。

会话任务台按需读取数据：进入页面时加载 Gateway 状态、工作区、Agent、项目、模型及会话列表；基础配置只在重新进入页面或重试连接时重新加载。切换会话读取对应对话，活动任务继续通过 Run SSE 接收增量，结构事件和断线恢复按需校准快照；发送、审批、中止、恢复、任务结束及回到页面时同步相关会话数据。会话空闲、标题待生成和执行链路展开均不触发定时轮询；执行链路在展开、状态变化、分页或主动刷新时读取。Git 分支信息仍由目录、Agent、任务状态变化或回到页面触发读取。其他客户端或消息渠道创建的新会话在回到页面、重试连接或同步会话数据时发现；已打开会话的新任务通过会话输入快照流及时发现并切换 Run 订阅。此刷新策略无需配置，更新 Web 资源并重新加载页面后生效。

侧栏项目与会话支持置顶和手动排序，宽屏侧栏与窄屏抽屉共用当前设备偏好。浏览器在 localStorage 的 `keiko.preferences` 中按持久实例 ID（`{ "<instanceId>": { "version": 1, ... } }`）保存当前设备的 UI 偏好：其中 `rail` 下分别保存 `projects` / `sessions` 的 `pinnedIds` 和 `orderedIds`（未设置排序偏好时使用空列表，未手动排序时沿用服务端顺序）；`leftSidebarWidth` 保存宽屏常驻模式下的左侧边栏宽度（默认 `260px`，允许范围 `200px–480px`，实际渲染同时受视口宽度 `40%` 及主对话区最小宽度 `360px` 约束，仅在拖拽结束或键盘调整后写入，窄屏抽屉不支持缩放）。置顶项目优先显示在“项目”列表顶部；置顶会话从原项目或智能体列表中移出，集中显示在侧栏顶部独立的“置顶会话”区域并标注所属项目或智能体（无匹配置顶会话时自动隐藏，全部直接展示不折叠，取消置顶后回到原列表）。新置顶项进入所属置顶区首位；未记录的新增条目排在同区已有条目前。拖动或方向键在置顶会话区内支持跨项目/智能体调整顺序，未置顶会话与项目仍只调整同分组、同置顶状态内的顺序，不改变会话项目归属；搜索期间禁用排序。项目收起时仍沿用前 5 条未置顶会话展示规则。偏好刷新后保留，不跨设备同步，存储不可用时仅在本页内存生效；无需新增 Gateway 配置或迁移数据库，更新 Web 资源并重新加载页面后生效。

侧栏项目行提供“编辑项目”铅笔按钮，直接打开已填充的项目表单，可修改名称、简介、文件夹及适用智能体。宽屏侧栏与窄屏抽屉共用入口；编辑只提交改变的字段，列表刷新不重置正在编辑的输入，保存成功后立即更新项目展示。此入口复用既有 Project 局部更新接口和持久化位置，不新增配置字段或数据库迁移；更新 Web 产物并重新加载页面后生效。

输入区的未发送文字、附件和内容引用草稿仅保存在当前页面内存中。已有会话按 sessionId 各保存一份；准备新建的会话按项目各保存一份，未归组入口独立保存，同一项目切换智能体沿用该项目草稿。切换会话、进入新建页面或重新进入对应项目时恢复各自草稿，互不覆盖；创建真实会话后，草稿转入该会话。发送失败保留输入，服务端确认接收后只消费本次提交的内容，保留后来编辑的文字、附件和引用。删除会话、删除项目或退出连接时清理相应草稿；刷新页面或关闭客户端会丢失草稿，不写入 localStorage、Gateway 配置或数据库。该行为随更新后的 Web 资源加载生效。

### 运行中输入、排队与引导

空闲本地会话发送消息时直接创建任务；模型未配置、目录不可用等任务创建前的异常直接提示，已提交的原文、附件和引用保留在本页的失败消息中，可重试，不生成失败队列项。Gateway 提供 `session-input-queue` 能力后，模型回复、工具执行、等待审批或回答问题时，普通输入框继续可编辑并可添加附件、引用、技能或 MCP 提示；已有活动任务或待处理输入时，Enter 将消息排队。Shift+Enter 换行，输入法组合期间不发送；运行中发送按钮和停止按钮同时保留。同一次提交的重试固定原投递方式和幂等键，避免响应丢失后切换入口导致重复发送。

权限可在活动任务或待发送队列存在时切换，尚未准入的工具立即按新权限处理；模型、目录、工作树及工作模式仍保持锁定。队列暂停且没有活动任务时，允许手动选择模型与思考等级，保存期间禁用“继续发送”。已受理队列项后续发送失败时展示具体原因；模型不存在或未启用时提示用户选择可用模型，或前往“设置 → 模型供应商”添加并启用模型，处理后再点击“继续发送”。

待发送项位于输入框上方，支持删除及“更多 → 编辑消息”。每个会话最多 20 项。Web 手动引导限本地会话，等待审批或回答问题时暂停引导。渠道由宿主核验来源后自动引导。Web 在可续聊的外部会话中只支持原有文字和图片，与渠道消息按提交顺序排队，逐条创建独立 Run。操作者可以管理本人提交的 Web 消息。共享私聊和群聊中，一轮失败或取消后继续处理其他输入。

停止或失败默认暂停队列，须点击“继续发送”恢复；关闭网页不停止已受理队列。服务端持久记录位于 `<dataRoot>/agents/<agentId>/agent.sqlite` 的 `run_events`，输入内部类型为 `session.input.queued/dispatching/delivered/cancelled/failed`，队列控制为 `session.input_queue`，状态和分类同事务更新，不进入正式历史或模型上下文。送达后原文、有序附件及引用通过统一 `message.committed` 记录正式提交，消息位置和历史游标使用记录 ID 字符串，内部 payload 清空；未受理草稿仍只在网页内存。正式用户消息和排队中的有效输入共享附件 ID；编辑或取消后仅回收没有剩余依赖的聊天副本。

更新相关包及 Web 产物、重启 Gateway 并重新加载页面后生效。重启时本地未知认领暂停，外部会话未创建 Run 的普通输入返回原位，已正式送达的输入沿原任务恢复。接口见[会话输入 API](./reference/http/session-inputs.md)。

Extension 的输入队列使用 `keiko.sessions.inputs` 类型化方法；父进程复用同一队列服务和持久化事实，watch 监听最新完整快照，绑定取消，不承载任意 SSE 路由。详见 [会话 API](./extensions/api/conversations.md)。

### 会话内容引用

在可发送消息的本地会话中，选中同一条用户消息、助手回复或当前方案「阅读」预览的正文，松开鼠标或结束键盘选择后，可点击「引用」加入草稿，或点击「批注」就地写反馈并把原文和批注一起加入草稿。原文和批注都相同时去重；引用跳过工具步骤、思考和控件，普通文件预览、方案源码及跨多条消息的选区不提供入口。任务运行、答题或审批期间可追加，正在提交输入时暂不追加。正文、附件、引用至少一项非空；独立 `/new`、`/compact` 和无任务且无附件的 `/plan` 不能携带引用，引用或批注内的命令文字不触发控制指令。

每条消息最多 10 段，原文和批注共用单段 32 KiB、合计 64 KiB 的 UTF-8 限额，超限明确拒绝，不截断。引用插在正文光标处，位置 `offset` 随引用写入队列及正式消息的 `references`，排队、送达、刷新和编辑均按原顺序显示。继续原 Run 沿用原引用。模型接收独立的引用资料与用户批注，不接收展示位置或方案标题；两者均不能代替正式用户授权，也不改写方案文档。

先升级并重启声明 `inline-references` 能力的 Gateway，再刷新 Web。未确认支持时，Web 提示升级并保留当前草稿，不去掉位置信息重发。无需修改 `keiko.json` 或迁移数据库。旧消息没有位置时，引用仍在正文之前；写入带位置的消息或队列项后，不应直接回退到不识别 `offset` 的运行时。扩展的 Run 与队列操作使用同一 [ContentReference](./reference/http/schemas.md#contentreference)，见 [会话 API](./extensions/api/conversations.md)。

任务输入区在开头或空白后通过 `/` 打开内部指令、技能与 MCP 菜单，`/skill:`、`/mcp:` 限定类别。确认候选只在当前位置插入标签；发送后用原文与 `commandSpans` 原位回显，Gateway 在装配执行时才解析并去重。`/new`、`/compact` 仅独立使用；本地 `/plan` 携附件即为模型任务，不要求补正文。技能目录仍按当前 Agent 和实际工作目录加载；MCP 只生成使用提示，不增加自动连接或权限。功能需要支持 `inline-commands` 的 Gateway 和对应 Web 资源：先升级 Gateway，再刷新 Web；旧 Gateway 上不降级发送标签。无需修改 `keiko.json` 或迁移数据库；已有标签记录的实例不应直接回退旧运行时。见[控制台指南](./product/overview.md#31-创建与切换会话)。

会话正文及 Markdown 文件阅读模式支持将标记为 `mermaid` 的围栏代码块渲染为图表，首次使用时按需加载渲染器。图表提供“查看源码／查看图表”和“复制”，复制代码块内的 Mermaid 源码；整条回复的复制仍保留完整 Markdown 原文与围栏标记。流式生成阶段先显示源码，当前模型消息提交后显示图表，无需等待整个 Run 结束；语法错误或渲染加载失败时保留源码和复制入口。同页多图使用独立 SVG ID 与临时渲染容器，容器在成功或失败后清理，切换内容或离开页面时忽略旧渲染结果。渲染器采用严格安全模式、纯 SVG 标签，不绑定图表中的交互回调。此功能无需配置字段或数据库迁移；更新 Web 依赖和构建产物并重新加载页面后生效。

Web 构建在 `apps/web/vite.config.ts` 中使用 Vite 8（Rolldown + Oxc）默认浏览器目标基线（`baseline-widely-available`）及 `resolve.tsconfigPaths`，并通过 `build.rolldownOptions.output.codeSplitting.groups` 将基础框架依赖（`react-vendor`）、Markdown／KaTeX／HTML 解析依赖（`markdown-engine`、`markdown-katex`、`markdown-html`）以及 Mermaid 核心、D3 绘图依赖与图表辅助依赖（`diagram-mermaid`、`diagram-d3`、`diagram-utils`）拆为独立分块，保留 Mermaid 的图表按需加载及 Vite 默认 `500` kB 告警阈值。构建扩展通过 Rolldown `onLog` 核对超限分块的实际模块来源：仅当全部超限分块都由 `mermaid`、`elkjs`、`@mermaid-js/parser` 组成（不计无输出模块）时，忽略 `builtin:vite-reporter` 的体积汇总告警；任一超限分块含业务代码、其他包或未知来源时，保留原告警；其他类型的告警始终保留，产物体积清单仍正常输出。该规则仅控制已知大依赖的体积提示，不减少实际产物体积，在下一次 Web 构建生效，无需修改 `keiko.json`。

会话正文中的本地文件链接使用右侧文件预览，窄屏改为右侧抽屉。预览按当前 Session 的 Agent 与目录配置请求 Gateway，在当前授权和该目录范围内读取文件的当前正文；Markdown 支持阅读与源码切换，行号链接定位到源码。仅支持不超过 512 KiB 的 UTF-8 普通文本；该固定限制不新增配置字段或数据库存储。更新 Protocol、Gateway Client、Gateway 与 Web 产物并重启 Gateway、重新加载页面后生效，接口与边界见[文件预览 API](./reference/http/gateway.md#6-读取本地文件预览)。

“本次修改”卡片中的文件条目与右侧箭头也使用同一侧栏位置，展示对应任务已保存的各次操作差异与增删统计；窄屏使用右侧抽屉。查看差异仅使用会话快照，工作目录外或已移动、删除的文件仍可查看已保存的记录，缺失或截断的补丁按原记录提示。该交互仅需更新 Web 产物并重新加载页面，无需配置字段、存储迁移或新的文件读取授权。

### Bash 与 PowerShell 环境变量

`bash` 和 `powershell` 默认继承 Gateway 进程已获得的系统、用户环境变量，包括自定义变量和代理变量，不再使用变量白名单或固定 Unix PATH。每次命令执行由 Pi 复制当前进程环境，保留原有 PATH 条目并加入 Pi 工具目录；Windows 沿用实际的 `Path`／`PATH` 名称，由实际使用的 Bash 运行环境处理必要的路径转换。这项默认行为不需要 `keiko.json` 配置。

Pi 会话元数据注入保持关闭；Pi 保留的 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL` 不传给命令工具。普通执行与恢复执行使用相同的环境组装。

| 启动场景 | 环境来源与边界 |
| --- | --- |
| Windows | 继承启动 Gateway 的进程已获得的系统、用户环境。PowerShell 不依赖 Git；Bash 需要可找到的 Git Bash 或 PATH 中的 `bash.exe`，缺少 Bash 时不会自动回退到 PowerShell。 |
| Linux／macOS 前台运行 | 继承启动终端已导出的变量；仅定义但未导出的 Shell 变量不会传入 Gateway。 |
| Linux systemd 服务 | 使用服务管理器和服务配置提供的环境；终端变量与 `/etc/environment` 不保证自动进入服务。额外变量的配置见[服务环境说明](./gateway-installation.md#命令工具与服务环境)。 |
| macOS LaunchAgent | 使用 launchd 提供的环境；终端中新增的变量不会自动进入后台服务。 |

Keiko 不主动读取 Windows 注册表、`/etc/environment`，也不主动执行 `.bashrc`、`.bash_profile`、`.zshrc`；显式设置的 `BASH_ENV` 等变量仍按 Bash 原生规则生效。Windows 使用 WSL Bash 时，跨 Windows／Linux 的自定义变量遵循 `WSLENV` 等 WSL 环境传递规则，仅安装 WSL 而没有可找到的 `bash.exe` 不保证能够启动此工具。

修改操作系统或服务环境不会自动更新已运行 Gateway 的环境；先让启动终端或服务管理器获得新环境，再重启 Gateway。命令工具每次创建子进程，在一次命令里执行 `export` 不会修改 Gateway 环境或后续调用。

## 模型与 Agent 配置示例

下面示例声明一个 Responses API Provider、一个模型和一个默认 Agent。`model-a` 是占位模型 ID，须替换为供应商实际支持的 ID；能力声明也应与该模型一致。记忆为内置常开能力，不需要添加 memory 配置。

```json
{
  "version": 1,
  "timeZone": "system",
  "defaultAgentId": "main",
  "defaultModelId": "openai-main/model-a",
  "agents": [
    {
      "id": "main",
      "name": "主智能体",
      "modelId": "openai-main/model-a",
      "accessMode": "auto"
    }
  ],
  "modelProviders": [
    {
      "id": "openai-main",
      "name": "OpenAI",
      "api": "openai-responses",
      "baseUrl": "https://api.openai.com/v1",
      "enabled": true,
      "models": [
        {
          "id": "model-a",
          "name": "示例模型",
          "enabled": true,
          "capabilities": ["reasoning", "tools"],
          "maxOutputTokens": 128000
        }
      ]
    }
  ]
}
```

`modelId` 使用 `providerId/modelId`，其中后半段必须是供应商实际接收的模型 ID。`api` 支持 `openai-responses`、`openai-chat-completions`、`anthropic-messages`（Claude）或 `google-generative-ai`（Gemini）。Provider 和模型都必须启用，Agent 才能使用它们。

Web 已有会话的模型、思考等级和目录选择以服务端 Session 为准；没有模型覆盖时继承当前 Agent，没有等级覆盖时继承当前模型默认值。空白草稿使用本设备最近可用模型和该模型最近等级，首次创建 Session 时保存；“新建会话”弹窗未指定执行偏好时继承 Agent／模型默认值。切换已有会话模型会清除旧等级覆盖。

本设备 localStorage 的 `keiko.preferences`（按持久实例 ID 分组，每项含 `version: 1`）仅保留新会话草稿使用的 `lastModelId`、按模型记录的 `thinkingSelections`，以及侧栏显示偏好（`rail` 置顶排序与 `leftSidebarWidth` 宽度）；不再读取或写入按 sessionId 保存的模型、目录覆盖。已有会话偏好存放在 Agent SQLite 的 `sessions`，通过 Gateway 在客户端之间共享。

创建 Run 的请求只提交输入与附件；编辑和继续使用原 Run 的独立接口，执行偏好通过 Session 创建或 POST 保存；编辑重发、接续及恢复均读取当前会话配置。当前执行的内存配置保持不变。更新产物并重启 Gateway、刷新 Web 后生效；不新增 `keiko.json` 字段。

API Key 不得写入 `keiko.json`。推荐通过 Desktop 的“模型调用配置”页面或模型供应商 API 设置凭据；凭据文件格式如下，文件位置为 `<dataRoot>/config/model-credentials.json`：

```json
{
  "version": 1,
  "apiKeys": {
    "openai-main": "替换为真实 API Key"
  }
}
```

不要把上面的占位文字当作真实凭据。手工创建或修改后，在 POSIX 系统上执行：

```bash
chmod 700 ~/.keiko/config
chmod 600 ~/.keiko/config/model-credentials.json
```

模型由用户显式选择：在输入框的模型菜单设置当前会话模型，或在“设置 → 模型供应商”将模型分配给 Agent 作为默认值；也可手工配置 `defaultModelId` 或 `agents[].modelId`（重启生效）。即使只有一个已启用模型，启动或新增模型也不会自动绑定。模型缺失时直接提示用户配置或选择可用模型，保留本次输入；已受理队列项后续失败时，处理后点击“继续发送”。

未配置 Agent 模型且没有可继承的默认模型时，Gateway 仍可启动，包括已声明 `agents` 的情况；运行时和 Agent 查询响应以 `modelId: ""` 表示尚未绑定，不生成 `default-model` 占位 ID，也不回写该空值。显式配置的非空模型 ID 仍须存在且已启用，否则启动返回 `SETTINGS_INVALID`。发起任务时，若会话与 Agent 均未选择可用模型，返回 `MODEL_NOT_FOUND`；可先启动服务，再通过页面或管理 API 完成模型绑定。源码修复需更新产物并重启 Gateway 后生效。

### Orca Token Plan

在「设置 → 提供商管理 → Orca Token Plan」授权后，本实例有对话权限的成员可在消息框按套餐选模，调用扣除授权人的个人积分。套餐目录不写入 `modelProviders`，不能用作 Agent 默认模型。

- **模型 ID**：每个套餐对应一个虚拟提供商 `orca-<packageId>`。会话和设备偏好沿用 `providerId/modelId`，如 `orca-pkg00001/vendor/model-x`。只拆第一个 `/`，上游模型名仍为 `vendor/model-x`。管理接口禁止新建 ID 匹配 `^orca-[0-9a-z]{8}$` 的自定义提供商，其他 `orca-` 前缀的 ID 仍可用。启动时已有的同名自定义提供商优先，即使停用也不改用套餐计费。
- **换号**：模型 ID 不含授权代次。重新授权或切换账号后，已有会话和排队消息在新账号仍拥有同一套餐和模型时沿用原选择，后续调用扣新授权人的积分。权益缺失时提示重选，不自动切换套餐。新凭据有效并保存后才停用旧授权、异步重试撤销；旧执行器不能借用新授权发起后续请求。
- **查看额度**：授权或换号成功后同步一次；之后仅在进入 Orca 详情查看额度或点击「刷新」时向 Orca 查询积分、套餐和模型。所有套餐共用同一份余额，显示上次同步时间。刷新失败时保留同一授权下的已有目录；成功返回空列表或明确停用的项目会移除。
- **对话**：进入工作台和打开选模菜单只读取 Gateway 本地目录。发送消息、工具续轮、压缩、窗口获焦和重启都不主动查询额度；余额和套餐到期时间仅供参考，实际可用性由 Orca 在模型请求时判断。积分不足或模型不可用不会触发后台刷新、重试或自动换模。
- **凭据**：每个实例只使用 `<dataRoot>/data/orca-token-plan/authorization.json`，由 Gateway 私有管理，不写入 `keiko.json`、普通 API Key 文件、SQLite 或业务备份。正式和开发环境默认分别使用 `~/.keiko` 和 `~/.keiko-dev`；指定相同数据根即沿用同一实例的授权，不另建环境子目录或保存 `environment` 字段。Token 临近过期时随实际请求按需续期，不刷新额度。
- **推理强度**：消息框只显示 Orca 套餐目录声明的已知档位。优先默认选「中」，否则选最低的可用档位；没有声明时不启用推理控制。旧目录没有档位时可到 Orca 详情刷新；如果已保存的档位不再支持，请重新选择。
- **本地目录**：同目录的 `catalog.json` 只缓存脱敏的套餐、模型路由和推理档位声明、同步时间及授权绑定信息，不保存积分、Token 或完整上游响应，不随业务备份导出。重启后校验绑定再使用；换号和解除授权时清除并隔离旧目录。没有可用目录时请进入 Orca 详情刷新，不能凭模型名猜测协议。

正式版、开发版和测试版共用 Gateway 内置的 Orca 公开 `client_id`（`7q07JfCEp2QGp74hsZa55HLVmPeJY3be`），不支持通过构建参数、环境变量或 `keiko.json` 覆盖。Keiko 使用设备授权：打开 Orca 验证页，核对或输入 Keiko 显示的用户码，登录并确认；确认后 Gateway 后台完成授权。不用登记回调地址、修改 `gateway.publicUrl`、统一实例挂载路径或暴露公网回调。升级不会清除本地的旧授权记录。旧授权绑定不同 `client_id` 时，Keiko 会提示重新授权，不用新客户端续期旧 Token。

### Claude 配置与使用

在“设置 → 模型供应商”新增提供商，调用协议选择 `Anthropic Messages (Claude)`，官方 Base URL 为 `https://api.anthropic.com`，填写 Anthropic API Key。切换协议时，界面会替换官方默认地址，已填写的自定义代理地址保留。

可以发现远端模型，也可以手工添加实际模型 ID，再将模型分配给 Agent。下面是可放入 `modelProviders` 的完整 Provider 示例；模型 ID 和能力应以账号实际支持的模型为准：

```json
{
  "id": "anthropic-main",
  "name": "Anthropic Claude",
  "api": "anthropic-messages",
  "baseUrl": "https://api.anthropic.com",
  "enabled": true,
  "models": [
    {
      "id": "claude-sonnet-4-5",
      "name": "Claude Sonnet 4.5",
      "enabled": true,
      "capabilities": ["vision", "reasoning", "tools"],
      "contextWindow": 200000,
      "maxOutputTokens": 64000
    }
  ]
}
```

Agent 的 `modelId` 对应 `anthropic-main/claude-sonnet-4-5`；API Key 按 `anthropic-main` 保存到独立凭据文件，不能放进以上配置。模型调用由 Pi 原生 Anthropic 适配器处理流式输出、推理、图片和工具调用，并沿用 Keiko 的工具权限与审批。

Claude 模型发现发送 `x-api-key` 和 `anthropic-version: 2023-06-01`，读取首批最多 1000 个模型并使用 `display_name` 显示名称；发现失败时仍可手工添加模型。这里支持 API Key 配置，不提供 Claude 订阅账号登录流程。更新代码并构建、重启 Gateway 和更新客户端后可选择新协议；之后 Provider、凭据和在线模型分配的修改对后续新 Run 生效，无需再次重启。

### Gemini 配置与使用

在“设置 → 模型供应商”新增提供商，调用协议选择 `Google Generative AI (Gemini)`，官方 Base URL 填写 `https://generativelanguage.googleapis.com/v1beta`，并填写 Google AI Studio 的 Gemini API Key。切换协议时会自动替换官方默认地址，自定义代理地址保留。此协议使用 Gemini Developer API 的 API Key，不包含 Vertex AI 服务账号认证。

可以发现远端模型，也可以手工添加模型，再将已启用模型分配给 Agent。以下 Provider 示例放入 `modelProviders`；实际模型 ID、能力和上下文窗口以账号可用模型为准：

```json
{
  "id": "gemini-main",
  "name": "Google Gemini",
  "api": "google-generative-ai",
  "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
  "enabled": true,
  "models": [
    {
      "id": "gemini-2.5-flash",
      "name": "Gemini 2.5 Flash",
      "enabled": true,
      "capabilities": ["vision", "reasoning", "tools"],
      "contextWindow": 1048576,
      "maxOutputTokens": 65536
    }
  ]
}
```

Agent 的 `modelId` 为 `gemini-main/gemini-2.5-flash`。模型 ID 不带 `models/` 前缀；API Key 通过界面或供应商 API 按 `gemini-main` 保存到独立凭据存储，不能写入上述配置。Pi 原生 Gemini 适配器负责流式输出、推理、图片和工具调用，工具执行沿用 Keiko 权限与审批链路。

模型发现调用 `<baseUrl>/models?pageSize=1000`，使用 `x-goog-api-key`，只保留声明支持 `generateContent` 的模型，移除名称中的 `models/` 前缀，并使用 `displayName` 作为显示名称。只读取首批最多 1000 项，不自动翻页；发现失败或未返回时可以手工添加。Base URL 必须包含版本路径（官方为 `/v1beta`），Pi SDK 不再追加版本。

更新代码并构建、重启 Gateway 和更新客户端后可选择新协议。之后通过界面或 API 修改 Provider、凭据和在线模型分配，对后续新 Run 生效，无需再次重启；手工修改配置文件仍遵循下文的重启边界。

## 顶层字段

| 字段 | 类型 | 作用与约束 |
| --- | --- | --- |
| `version` | `1` | 必填，当前唯一支持的版本。 |
| `timeZone` | `"system"` 或 `"UTC"` | Agent 时间上下文、Gateway 可见时间和日记归档时区。默认 `system`；不接受 `Asia/Shanghai` 等 IANA 名称。 |
| `defaultAgentId` | 字符串 | 声明 agents 时必须属于该数组；缺省优先 main，否则第一个 Agent。未声明 agents 时可指定唯一 Agent 的 ID，缺省 main。 |
| `agents` | Agent 数组 | 配置后必须为非空数组；具体字段见下表。手工修改名单需重启；管理 API 可在线增删及更新。 |
| `defaultModelId` | 字符串 | 默认模型的复合 ID，如 `openai-main/model-a`；可省略，没有内置模型 ID 兜底。 |
| `limits` | 对象 | 所有 Agent 的默认运行限额；Agent 自身的 `limits` 优先。见下表。 |
| `modelProviders` | Provider 数组 | 非敏感的供应商、模型和调用协议配置；API Key 独立保存。 |
| `mcpCatalogLimits` | 对象 | MCP 发现和运行期 Catalog 的宿主硬上限；Agent 或远端 Server 不能提高。 |
| `logging` | 对象 | 日志最低级别与保留策略；级别默认为 `info`。日志写入 `<dataRoot>/logs/keiko.log`，时间戳使用系统本地时区并包含时区偏移。 |
| `browser` | 对象 | Gateway 主机的浏览器探测、启动和空闲回收设置。见[托管浏览器](#托管浏览器)。 |
| `sandbox` | 对象 | 本地 Linux 沙盒可选覆写与显式关闭；Linux `x86_64` 默认自动探测启用（无需配置），非 Linux 始终拒绝启用，手工修改需重启 Gateway。见[本地沙盒](#本地沙盒)。 |
| `session` | 对象 | 私信归并范围和历史自动清理；省略时 dmScope 为 main（不隔离），清理默认开启、保留 30 天。 |
| `channels` | 对象 | 当前支持的消息渠道配置，目前只有 `wecom`。 |
| `extensions` | 对象 | 完整 npm 包名到扩展目标配置，默认空；详见 Extension 配置。 |
| `bindings` | 数组 | 将消息渠道账号或精确 Peer 路由到 Agent，并可覆盖私信归并范围。 |

### Agent

```json
{
  "id": "code-helper",
  "name": "代码助手",
  "modelId": "openai-main/model-a",
  "accessMode": "auto",
  "limits": {
    "maxModelTurns": 30,
    "modelTimeoutMs": 900000,
    "modelIdleTimeoutMs": 300000,
    "toolTimeoutMs": 1800000
  }
}
```

`agents` 中的每一项只读取 `id`、`name`、`modelId`、`workspace`、`accessMode`、`executionMode`、`toolCapabilities`、`limits`。模型和限额的省略项继承顶层默认值；访问模式默认是 auto，执行模式默认是 host（仅通过隔离自检的 Linux Gateway 可启用 `sandbox`），不存在顶层 accessMode 或 executionMode。记忆内置常开，但可通过 `toolCapabilities` 细粒度控制是否装配记忆读写、MCP、任务清单或交互式提问工具。

智能体职责和工作规则由 `IDENTITY.md`、`SOUL.md`、`USER.md`、`AGENTS.md` 维护。源码更新需构建并重启 Gateway、更新 Web 资源，已接管执行保留本轮上下文，后续新建或恢复执行读取当前档案。

Agent 名单在启动时装配，直接修改 `keiko.json` 后须重启 Gateway；也可通过 `POST /v1/agents` 和 `DELETE /v1/agents/:agentId` 在线增删。新增 ID 会初始化或复用对应数据库；手工移除 ID 保留现存数据库，管理 API 的永久删除会清理专属库与数据；修改 ID 不自动搬迁历史数据。历史库通过固定目录发现，不在全局 SQLite 中维护第二份名单。未解决的 agent.delete Job 在发现和校验 Agent 库前恢复隔离，相关 ID 不能重新创建。

Desktop / Web 的“设置 → 智能体管理”（`/settings/agents`）可搜索智能体、查看默认目标和工作目录，支持在线新增、编辑资料和删除，并分别保存默认模型与访问模式。列表顶部“+”打开新增表单，填写稳定 ID 后可选名称、模型、目录及访问模式；默认模型可先留空（未分配模型），其余省略的配置沿用应用默认值。详情顶部“编辑资料”读取当前有效配置，可修改名称和默认目录，仅提交实际改变的字段；默认工作约定通过独立的 AGENTS.md 编辑入口维护。删除先展示清理及保留目录、受影响账号和忙碌原因，再永久清理专属数据；默认智能体禁用删除，任务忙碌或宿主管理冲突由页面展示原因。新增或修改后立即同步共享列表并选中保存的智能体，删除后移出可选列表；失败保留表单或确认框，刷新不重置正在编辑的内容。

页面复用管理接口和持久化位置，不新增可配置字段；共享业务 Job 使用全局 jobs 表。更新 Web 资源并重新加载页面后提供入口，每次保存无需重启 Gateway。后续新 Run 采用新配置，访问模式作为默认值参与中断任务恢复时的权限判定，会话 permissionMode 优先。模型只可选用已启用提供商下已启用的配置，会话中单独选择的模型继续优先。宿主显式托管的配置或名单不能通过页面覆盖。

HTTP 的 `GET /v1/agents/:agentId` 返回与 Agent 摘要相同的有效结构化配置，`POST /v1/agents/:agentId` 可一次保存 `name`、`modelId`、`workspace`、`accessMode`，Gateway 声明 `agent-management` 能力。省略字段保持不变，至少提交一项，不接受 null 或未知字段；name 去除首尾空白且不能为空，modelId 必须已启用，workspace 沿用绝对路径或 `~/` 格式及新 Run 存在性校验。更新一次原子写入 `keiko.json` 的对应 `agents[]`，未声明 agents 的单 Agent 部署补充 id 和提交字段，其余继续继承默认值。保存成功后同步运行时，无需重启；不替换准备中或已接管执行的内存配置，模型与目录的显式选择继续优先，访问模式沿用恢复接管规则。AppConfig.agents 托管全部字段，AppConfig.agentConfig 显式字段和 modelResolver 托管的模型拒绝覆盖，任一项失败拒绝整次更新。显示名称不编辑 IDENTITY.md。Web 页面和扩展的 `keiko.agents` 类型化方法均复用同一应用服务编辑资料；详见 [Agent 配置接口](./reference/http/agents.md#7-部分更新智能体配置)。

在线新增只接受 `id` 及上述四项配置，省略模型时默认未分配（若已有 `agents[]` 且手工保留顶层 `defaultModelId`，则继承该顶层默认值），显式指定模型时必须已启用，访问模式默认 auto、限额继承全局值；省略目录时创建或复用 `<dataRoot>/workspace/<id>`，并补齐 `<dataRoot>/agents/<id>/` 的档案与数据库。准备成功后原子写入 `keiko.json` 的 `agents[]` 并登记运行时，当前默认目标固化为 `defaultAgentId`；原单 Agent 部署会补成数组，并将原有顶层 `defaultModelId` 下沉到默认 Agent 同时清理顶层字段，不复制其他 Agent 的专属设置。单 Agent 尚未绑定模型时不阻止新增智能体；单 Agent 在线绑定模型或更新资料时同样落盘至 `agents[]` 并清理顶层 `defaultModelId`。失败不发布运行时，保留已经准备的磁盘资源。删除需 agent-permanent-deletion 能力及影响预览修订和幂等键，完整清理后才返回 200。默认 Agent 返回 `AGENT_IS_DEFAULT`；未结束 Run、准备/执行器及文件操作仍占用时返回 `AGENT_IN_USE`，终态/归档历史不单独阻止删除。一次保存移除名单与所有渠道绑定并停用受影响账号，保留 Secret；停用账号可缺默认路由，重新启用前必须补齐有效路由。Agent 专属目录随单库关闭后删除；固定系统默认目录 `<dataRoot>/workspace/<id>/` 及其全部内容也随 Agent 清理，显式指向该路径时同样清理。预览与执行核验目录 dev/ino，拒绝符号链接和身份替换；存在其他智能体、项目、会话或执行资源引用时阻止删除。固定系统默认目录之外的显式目录、项目文件夹及工作树保留。失败继续隔离目标，通过共享 Job 查询和同步重试，完成前不能复用 ID。AppConfig 显式提供 agents、agentConfig、modelResolver 或 defaultAgentId 时，增删返回 `AGENT_CONFIGURATION_MANAGED_EXTERNALLY`。全局 jobs 固定为 id/type/status/args/result/execute_at/created_at/updated_at 八列，args 不改写，result 由业务自定义；源码更新后需重新构建并重启 Gateway，随后每次管理操作无需重启。完整请求及错误见 [Agent 新增和删除接口](./reference/http/agents.md#8-新增智能体)及 [Job API](./reference/http/jobs.md)。

提示词采用 Pi 原生基础提示词与当前已启用工具的 `promptGuidelines`，再通过 `appendSystemPrompt` 追加 Keiko 的固定身份、宿主执行规则、时间、档案和记忆正文。文件工具保留原生参数预处理与精确编辑规则；读取指引要求覆盖相关逻辑、复用有效内容，并在内容变化、区段缺失、截断、上下文压缩或证据矛盾时补读。Keiko 显式关闭 Pi 本地 `SYSTEM.md` 发现，工作区规则仍由宿主按既有策略装配。此调整不新增配置字段；源码更新需构建并重启 Gateway，随后创建或恢复的 Pi 运行时使用这套装配方式，已在执行的运行时不热替换。Keiko 正文只在本次执行内存中保留；恢复重新读取当前源文件，幂等重试只返回原 Run。

宿主文件 `read` 的 `offset` 和 `limit` 均为可选参数：省略 `offset` 时从第 1 行读取，省略 `limit` 时按内置输出上限截断。目标行范围未知时省略 `offset` 或使用 `1`；续读依据当前文件的提示、搜索结果或明确行号。普通文件与 Run 固化的 Skill 文件均沿用 Pi 原生返回和错误语义；失败的 Skill 入口读取不记录为已加载。

读回 MCP 大结果时，同一个 `read` 接受 `fileRef.path`，不要求设置工作目录；这类 [受管文件](./reference/http/mcp.md#大结构化结果与-read)有单独的分页和授权，不应用宿主路径规则。

| Agent 字段 | 默认值／约束 | 作用 |
| --- | --- | --- |
| `id` | 必填；ASCII 字母或数字开头，后续可含字母、数字、`_`、`-`；大小写不敏感且不能重复。 | Agent 目录与会话归属，规范值为小写，不带 agent: 前缀。 |
| `name` | 可省略；声明时须为非空字符串。 | 界面显示名称，缺省显示 id。 |
| `modelId` | 继承顶层 defaultModelId；均未配置时允许启动，任务执行前须选择可用模型。 | 显式配置须为已启用的 providerId/modelId；未绑定时运行时与查询响应返回空字符串。 |
| `workspace` | 可省略；显式值须为绝对路径或以 ~ 展开后为绝对路径。 | 无项目归属或显式选择 agent 时的默认工作目录，缺省由 Gateway 创建专属目录。 |
| `accessMode` | auto；仅接受 auto/full。 | Agent 默认工具访问模式；会话 permissionMode 非空时优先，沙盒模式下 `full` 仅影响 MCP 审批、绝不解锁宿主工具。 |
| `executionMode` | `host`；仅接受 `host` / `sandbox`。 | 决定新会话运行在宿主机还是独立断网 Linux 沙盒。新建或从 `host` 切至 `sandbox` 时服务端强制校验沙盒能力；迁移至不支持平台后保留原值并标记不可用，不会静默降级为 `host`。 |
| `toolCapabilities` | 可选对象（`mcp`、`memoryRead`、`memoryWrite`、`todo`、`question` 布尔值）。 | 按智能体细粒度开关可配置工具组；缺省时 `host` 五项全开，`sandbox` 默认 `{ mcp: true, memoryRead: true, memoryWrite: false, todo: true, question: false }`。沙盒脚本工具不受该配置开关影响，但要求模型支持工具调用；宿主文件/Shell/网络/Vault/Plan/扩展工具由隔离边界硬禁。 |
| `limits` | 内置默认值 → 顶层 limits → 当前 Agent limits。 | 逐字段覆盖，每次新建和恢复执行时装配到内存。 |

### 本地沙盒

顶层 `sandbox` 配置仅在 Gateway 运行于 Linux `x86_64` 时生效（无 cgroup v2 委派要求），采用 `bwrap`（`--unshare-all --die-with-parent --new-session --clearenv --info-fd --seccomp --size`）+ 纯 TypeScript Linux `x86_64` cBPF seccomp + `rlimit` + 进程组空闲 `SIGSTOP/SIGCONT` 冻结 + PID 命名空间 `SIGKILL` 回收。非 Linux 平台直接报告平台不支持（`SANDBOX_PLATFORM_UNSUPPORTED`），绝不执行 Linux 探测或降级运行宿主脚本。

在 Linux `x86_64` 上无需预先修改 `keiko.json`：默认自动查找 `bwrap` 与 `python3`，执行受限隔离自检并校验实际工作目录和 Worker 脚本，通过后立即可用。`runtime/sandbox` 为服务账号私有 `0700`，空 Pi 工作目录 `empty-cwd` 为 `0500`；只修复属于当前服务账号的旧版 `0500` 父目录，不追随符号链接。若启动时缺少依赖或权限受限，在宿主机修复后可通过系统设置页「本地沙盒 → 重新自检」（或 `POST /v1/system/sandbox/probe`）热刷新状态，无需重启服务。系统设置页以只读方式展示当前平台、自检状态、Python 版本与预装分析库，以及自动推导的默认/生效限额（暂不支持在页面直接覆盖数值）。

| 字段 | 默认值 / 校验 | 说明与生效边界 |
| --- | --- | --- |
| `sandbox.enabled` | `true`（布尔，Linux `x86_64` 默认自动探测启用） | 缺省时自动在 Linux `x86_64` 启动隔离自检；仅当显式设为 `false` 时跳过探针并禁用本地沙盒；修改需重启 Gateway。 |
| `sandbox.bwrapPath` | 自动按 `PATH` 及 `/usr/bin`、`/usr/local/bin` 发现（显式值须为绝对路径） | 显式指定 Bubblewrap 可执行路径（配置后严格按指定路径检查，不回退 `PATH`）；不暴露于 `/v1/gateway/status`。 |
| `sandbox.pythonPath` | 自动按 `PATH` 及 `/usr/bin`、`/usr/local/bin` 发现（显式值须为绝对路径） | 显式指定预装只读 Python 解释器路径（配置后严格按指定路径检查，不回退 `PATH`）；不开放模型覆盖或运行时装包。 |
| `sandbox.maxConcurrentExecutions` | 自动推导（1–8） | 同时运行 Python 脚本的并发上限；缺省按有效 CPU 与容器只读内存配额自动计算。 |
| `sandbox.maxResidentInterpreters` | 自动推导（2–16，且 ≥ 并发上限） | 解释器池最大常驻保活数（含 `SIGSTOP` 冻结的空闲会话进程），超额按 LRU 淘汰空闲项。 |
| `sandbox.scriptTimeoutMs` | `120000`（5s–600s） | 单次 Python 脚本墙钟超时上限，执行时取与 Agent `toolTimeoutMs` 的较小值。 |
| `sandbox.idleTtlMs` | `1200000`（20 分钟） | 解释器空闲回收时限；回收后下次执行提示「计算环境已重置，文件仍在」。 |
| `sandbox.maxLifetimeMs` | `7200000`（2 小时） | 单个解释器最长驻留时长。 |
| `sandbox.addressSpaceBytes` | `4 GiB`（256 MiB–32 GiB） | 单进程 `RLIMIT_AS` 虚拟地址空间上限（同时固定 BLAS/NumExpr 单线程环境变量）。 |
| `sandbox.workTmpfsBytes` / `outputsTmpfsBytes` / `tmpTmpfsBytes` | 自动按有效内存分档 | 容器内 `/work`、`/outputs`、`/tmp` 的 `bwrap --size` tmpfs 容量上限。 |
| `sandbox.mcpFileDeliveryThresholdBytes`（已停用） | 仍接受原有的正安全整数 | 只为旧配置及旧状态字段保留；显式配置时启动记录停用提示，新设置页不展示为生效阈值。 |

普通和沙盒本地会话只有脱敏后紧凑 JSON **严格超过**本次 `limits.maxToolOutputBytes`（默认 64 KiB）才转存可读的 MCP 成功结果。默认预算下，此前自动落盘的 16–64 KiB 新结果改为直返，不再自动获得 Python 路径；历史文件不变。升级后重启 Gateway 并刷新客户端，无新增配置键。见 [MCP 大结构化结果与 read](./reference/http/mcp.md#大结构化结果与-read)。

同一沙盒智能体下的不同会话隔离 Python 解释器、内存变量、文件与历史对话召回（`memory_search(sources: ['history'])` 仅限本会话）。已送达消息中的数据文件只读挂载到 `/attachments/`；旧独立上传、MCP 数据集和已保存产物仍在 `/inputs/`。执行过的脚本源码保留在工具记录中。沙盒会话不支持项目绑定、宿主目录选择、计划模式、Skill、渠道绑定与自动化规则。更改智能体执行模式不迁移既有会话；历史及文件仍可查看，不同模式下的后续任务请新建会话。全量备份包含附件原件、`sandbox/files/` 和与数据库快照匹配的新版 MCP 原件 `session-files/`，不归档 `sandbox/.staging/` 或沙盒只读投影。

标题栏「会话文件」与 `sandbox_files` 可分页读取（默认 30 件，最多 100 件）；`@` 支持按显示名查找当前会话文件，助手已交付的图表和报告可直接在回复下打开或下载。模型输出仍受单次工具预算约束。独立资源上传及 MCP 数据单件最多 50 MiB；Python 单次交付最多 20 件、单件 50 MiB、合计 100 MiB。任一限制超出时不保存该批产物。没有会话累计数量或容量上限。解释器回收释放进程、内存及临时区，不删除已保存的数据、报告或图表；下次分析可以重新加载。整轮编辑清理被撤销调用的新版 MCP 原件，删除会话清理所属持久化文件。

每个 Agent 有独立档案目录 `<dataRoot>/agents/<agentId>/`。Gateway 补齐空的 `USER.md`（用户背景）、`IDENTITY.md`（Agent 名称和职责）、`SOUL.md`（性格语气）和 `AGENTS.md`（默认工作约定）。既有小写文件按大小写不敏感规则复用，不覆盖或重命名；多个匹配项、符号链接、非 UTF-8 或单文件超过 64 KiB 均拒绝加载。目录和宿主管理文件的 POSIX 权限为 `0700` / `0600`，当前工作区规则不会被修改权限。

Desktop / Web 的“设置 → 智能体管理 → 默认工作约定 → 编辑 AGENTS.md”可查看和编辑所选 Agent 专属目录中的 `AGENTS.md`。读取返回完整正文与 SHA-256 revision，保存必须携带该版本，空正文表示清空；版本冲突或保存结果未知时保留草稿，不自动重试，重新加载需显式放弃草稿。接口为 `GET/PUT /v1/agents/:agentId/instructions`，使用现有 Gateway 鉴权及 Agent 删除占用门禁，未知或正在删除的 Agent 拒绝访问。单文件最多 64 KiB，保存时按最新四份 Agent 档案校验合计不超过 128 KiB；执行装配时另合并实际工作区规则校验同一总预算。沿用既有大小写名称、符号链接和 UTF-8 校验，原子替换文件，不修改 `keiko.json` 或工作区 `AGENTS.md`，不扩大聊天档案工具的职责。更新代码和 Web 资源后需重启 Gateway 并重新加载页面；随后每次保存无需重启，后续新建或恢复执行读取新正文。详见 [默认工作约定接口](./reference/http/agents.md#10-读取和编辑默认工作约定)。

每次新建和恢复执行读取最新档案及当前实际工作目录的 `AGENTS.md`（须满足读取策略，不扫描祖先）；配置和工作区规则正文合计不超过 128 KiB。修改从后续新建或恢复执行生效，无需重启；执行期间保持本轮正文，幂等重试只返回原 Run。IDENTITY 定义身份，SOUL 定义语气。这些文件不扩大工具授权，模型、凭据和目录策略仍由结构化配置控制。

用户可在聊天中说“设置一下助手”，或直接提出“叫我阿杰，你叫小葵，平时回答简短直接”。设置流程由按需读取的内置 `keiko-guide` 提供：每次只问一个缺失问题，允许跳过或一次提供多项；明确设置要求和引导回答可直接保存，不要求额外说“保存”。临时任务要求、引用内容和推测不自动固化。称呼、背景及长期偏好保存到 `USER.md`，助手名称和职责保存到 `IDENTITY.md`，语气与互动风格保存到 `SOUL.md`；`AGENTS.md` 独立维护。

普通聊天新 Run 提供专用 `profile_get` / `profile_update`，仅操作当前 Agent 的三类固定档案。先读完整正文，再保留无关内容并按 SHA-256 `expectedRevision` 更新；冲突须重读并合并，多份文件逐项报告实际结果。UTF-8、文件名、符号链接和容量限制沿用档案加载规则，超出工具输出预算拒绝截断编辑。工具声明默认 allow，显式策略及 Auto/Full 模式沿用统一规则：Auto 下 ask 发起审批，Full 下 ask 随统一规则放宽，deny 始终拒绝；无档案专用审批特例。宿主仍核验 Run 来源、生命周期及当前正式用户原文，不因加载指南扩大权限。

所有通过现有访问控制的本地和渠道聊天用户均可修改当前 Agent 的档案，包括群聊中的明确要求；不新增主人绑定。扩展通过普通 API 提交的 Run 沿用普通规则。档案能力在每次执行的内存配置中装配，恢复使用当前配置。同一 Agent 的所有会话共享档案，保存后下一次新建或恢复执行生效，无需重启；`/new`、`/clear` 不清除档案。

不在普通回答后追加首次邀请，不维护邀请状态或向 Pi 注入邀请上下文；旧 `.onboarding.json` 不再读取或写入。企业微信的进入聊天事件使用账号欢迎语提供入口，保留自定义文案；没有欢迎事件时用户仍可主动设置。

文件记忆、可信范围内的历史召回和每小时整理草稿作为内置能力始终启用，不提供配置开关。每个普通新 Run 完整加载同目录 `MEMORY.md`（最多 8 KiB）、`memory/people/INDEX.md` 和 `memory/groups/INDEX.md`（各最多 4 KiB）；日记、人物和群组详情（单文件最多 64 KiB）及原始历史通过 `memory_search` / `memory_get` 按需读取，不全量注入。日记时区跟随应用顶层 `timeZone`（UTC/system），不另设记忆时区。

Desktop“设置 → Agent 记忆”用于查看、编辑、删除记忆文件、召回历史和审核整理草稿；只读 `/v1/agents/:agentId/memory/info` 返回有效时区及容量限制。没有修改记忆设置的 API，也不再将记忆配置写入 keiko.json。非服务附加字段不影响记忆能力。

模型的每个新任务会收到实际装配、策略允许工具和常驻文件说明。MEMORY 或索引未创建只代表没有已保存内容，不代表缺少记忆能力。常驻记忆自动加载，无需用户下次手动恢复；历史仍按可信来源和生命周期校验，不能宣称能查询全部旧聊天。每次恢复重新装配当前记忆能力和工具权限，也不能用通用文件或 Shell 工具绕过本轮工具权限。

Markdown 是记忆的唯一可编辑事实源，支持直接编辑，无需数据库导入或视图同步；管理保存用实际字节的 SHA-256 revision 防止并发覆盖。可直接修改或删除记忆，删除不撤回旧会话、压缩摘要、已发送给模型的正文或其他副本。USER、IDENTITY、SOUL、AGENTS 仍按职责独立维护；完整边界见[记忆管理 API](./reference/http/memory.md)。

后台在首次初始化时建立现在的来源起点，只处理此后新增的本地正式用户输入；每 Agent 每日最多生成 3 次草稿，逐文件审核后才写入记忆。外部编辑或控制状态损坏暂停整理，管理页可从现在继续；不回扫旧历史、日记或归档。暂停是来源核对和故障处理状态，文件记忆和有权历史召回继续提供。显式遗忘会废止旧草稿并重建来源起点，以阻断旧输入再生。

未配置 `workspace` 且嵌入式宿主未提供默认值时，Gateway 在启动时自动创建 `<dataRoot>/workspace/<规范小写 agentId>`。上述 Agent 在开发环境默认使用 `~/.keiko-dev/workspace/code-helper`；`main` 在生产环境默认使用 `~/.keiko/workspace/main`。自定义 `KEIKO_HOME` 时跟随实际数据根。已有目录保留内容，POSIX 权限为 `0700`；符号链接、文件占位、大小写冲突或目录初始化失败会拒绝启动。自动路径只进入运行时配置，不回写 `keiko.json`。

显式设置 `workspace` 可覆盖自动目录，支持绝对路径、`~` 和 `~/...`。`~` 按运行 Gateway 的用户主目录展开；普通相对路径和 `~other/...` 不支持。显式目录必须提前存在，Gateway 不代为创建；所有目录在创建 Run 时执行真实路径和目录有效性校验，Auto access 仍排除宿主敏感目录。运行期间删除的自动目录不会在创建 Run 或工具调用时重建。

项目、文件夹和 Agent 默认目录均可使用任意磁盘上的已有目录，无需配置目录白名单。Auto access 选择当前数据根目录的真实 `workspace` 或 `worktrees` 子树时，只有所选目录获得宿主数据排除例外，不能通过相对路径、绝对路径或符号链接访问 `config`、`data` 等兄弟目录。其他 Run 仍排除整个数据目录；Full access 沿用独立权限语义。

Web 项目与会话的文件夹选择通过 `GET /v1/system/directories` 浏览 Gateway 所在机器，无图形桌面的服务器也可使用；输入路径须为服务器上已存在的绝对路径。省略起始路径时使用服务账号主目录，项目固定按 Auto access 校验，会话沿用其 Agent 和权限偏好。每次只读取直属文件夹，最多扫描 2000 个条目、返回 200 个目录，不跟随子项符号链接，达到上限可输入完整路径继续浏览。选择器内可通过 `POST /v1/system/directories` 在当前目录新建单个文件夹（需 `chat:write`、`project:write` 或 `agent:manage`，只读账号仅可浏览）：只创建一层、不递归、不覆盖已有条目，名称最长 255 个字符且不含路径分隔符与控制字符，敏感目录内拒绝创建，成功后直接进入新文件夹再确认选择。此能力不新增配置字段或持久化位置；更新 Gateway 与 Web 产物、重启服务并刷新页面后生效，之后浏览和选择无需重启。原生目录弹窗接口保留给有交互式桌面的本机连接；本次网页选择器尚未运行验收。

本地会话只保存可空路径 `workDirectory`（Agent SQLite 的 `sessions.work_directory`）：非空时使用该路径，null 时有项目归属则继承当前 Project.directory，否则继承 Agent 默认目录。普通文件夹和 Git 工作树统一保存路径；分支、commit、状态及工作树登记按需通过 Git 命令查询，不保存副本。创建或空闲时 POST 可修改目录，本地及当前主会话支持，渠道执行固定使用 Agent 默认目录。每次新建或恢复执行重新解析真实目录，当前执行保持本轮内存配置；Run 不保存目录，幂等重试只返回原 Run。旧 `workingDirectory` 请求字段已移除，不再提供 agent/none/folder/project 来源选项；Web 的其他项目快捷项仅选取当前路径，不建立动态目录来源引用。

Project 与项目会话已接入源码，管理入口及会话归属规则见[Project API](./reference/http/projects.md)和[Session API](./reference/http/sessions.md)。项目资料保存在全局 SQLite 的 projects 表，固定会话关联保存在各 Agent SQLite 的 sessions.project_id，不新增 keiko.json 字段或环境变量。项目目录无效时执行失败，不回退；显式覆盖不校验未使用的默认目录。项目更新无需重启，影响后续新建和恢复执行；名称和简介变化不阻止执行，实际选中的主要目录或附加文件夹集合在准备至准入间变化返回 WORKING_DIRECTORY_CHANGED。目录选择保存在 Session，实际目录、提示词和资源策略仅在本次执行内存中装配，恢复读取当前项目，幂等重试只返回原 Run。项目接口不保存、返回或校验项目版本；更新仅合并明确提交的字段。通过 Agent 管理 API 保存默认目录后，无需重启，后续新建和恢复执行采用新值；手工修改配置文件仍需重启。

项目支持多个文件夹：`directory` 为唯一主要文件夹，`additionalDirectories` 为附加文件夹数组，省略为 []。管理项目界面可添加文件夹、设为主要和移除附加目录，保存后续任务生效；移除不删除本地文件。全部路径须为已存在并通过敏感目录校验的真实目录，服务端统一去重。项目任务默认在主要目录执行，并将附加目录固化至既有 `resourceAccess.allowedRoots` / `autoAllowedRoots`；选择 Git 工作树时以工作树替代主要目录，附加目录继续可用。项目会话显式选择其他目录时，所属项目附加目录仍进入资源配置；未归组会话只有所选目录。此功能不新增配置开关或环境变量，项目编辑无需重启。

项目工作树无需新增配置开关或环境变量。Web 项目输入区和新建会话弹窗可列出、创建、选择工作树，并预览后删除无引用的干净工作树。默认物理目录为 `<dataRoot>/worktrees/<项目名-8位ID>/<分支名-8位随机ID>`，与 Meerkat 保持独立存储根布局，仅显式创建时建立；当前 Auto access 对所选工作树目录单独生成资源例外，Full access 沿用自身权限语义。默认位置调整不自动搬移已有工作树或改写已保存路径。自定义目标可使用其他磁盘上的新目录或空目录，沿用宿主敏感目录排除。选择保存在 Agent SQLite 的 `sessions.work_directory`，null 表示继承所属项目或 Agent 默认目录；已接管执行保持本轮目录，后续新建和恢复执行读取当前选择。会话创建、更新及响应统一使用 `workDirectory`。之后的创建、选择及删除无需重启，运行中不能切换工作位置，删除 Session 不自动删除工作树。删除前核对跨 Agent 会话、任务和执行器、未提交及忽略文件，不强制删除、不删除分支；详细字段与失败边界见[工作树 API](./reference/http/worktrees.md)。

会话模型、思考等级和目录选择通过创建 Session 或 `POST /v1/sessions/:sessionId` 保存到 Agent SQLite 的 `sessions` 表，无需重启；只允许空闲且无准备中任务、在途执行器或待处理渠道输入的会话修改。新建、编辑重发、接续和恢复都读取当前会话偏好；幂等重试返回原 Run，不重新执行。运行中的内存配置保持不变，手工修改 `keiko.json` 的 Agent 默认目录仍需重启。

输入区支持 `@` 引用文件或目录，候选以当前选择的工作目录为起点，按当前会话权限偏好或 Agent 默认的 Auto / Full 模式校验目录资源边界。空搜索列出直属条目，输入名称后在当前浏览目录下有界搜索，可进入子目录缩小范围；不使用工作目录时需先选择目录。候选接口不读取正文，不跟随符号链接，默认跳过 `.git`、`node_modules`、`dist`、`build`、`coverage`、`.next`、`.nuxt`、`.cache`、`.turbo`；单次最多返回 80 项、扫描 5000 条目和 200 个目录，耗时预算 1500ms。以上为宿主固定限制，无新增配置字段或持久化位置。选择后将带引号的绝对路径作为普通文本随本次消息发送，目录保留末尾分隔符；不自动上传或读取内容，不改变 Run 的工具授权。切换会话、Agent、工作目录或访问模式后关闭旧候选，过期请求不回填。

Desktop/Web 输入区只选择智能体，不提供会话权限切换。新建普通对话不写 `permissionMode` 覆盖，直接继承所选智能体的 `accessMode`，不会因聊天账号没有 `chat:full_access` 而降级或拒绝。智能体按钮用中性灰和红色分别表示自动访问和完全访问，运行中优先显示实际权限；沙盒只提示可用 MCP 的审批状态。智能体默认值在「设置 → 智能体管理 → 访问模式」修改，影响继承此配置的后续新任务和恢复接管，不改变已接管任务的权限。颜色仅用于显示；文件引用、Git、技能和文件预览等直接操作仍受各入口的账号权限及路径约束。

旧会话已保存的权限覆盖不迁移。`POST /v1/sessions/:sessionId` 仍支持更新 `permissionMode`，null 应用当前智能体默认值；主动指定 Full、通过更新恢复到 Full，以及普通聊天操作显式 Full 会话的授权规则见 [RBAC](./reference/http/rbac.md#3-原子权限点目录21-项)。偏好保存在现有的 Agent SQLite `sessions.permission_mode`，不改写 `keiko.json`。纯权限更新允许在任务运行、等待审批、等待回答、准备执行或存在待处理输入时提交，只作用于当前会话；与模型、目录或工作模式混合提交时，整次请求仍遵守这些字段的空闲限制。过期会话和非当前主会话仍拒绝修改。

保存成功后，当前 Run 尚未进入执行边界的工具立即按新权限处理，不重启 Run 或打断模型生成。执行边界是 `running` 工具意图成功落库；已经准入的文件操作、Shell 或 MCP 调用持有原授权快照直到退出，切换不能撤销已发生的操作或收回已启动进程的权限。模型、目录、资源集合和已加载上下文保持本次装配结果。降级 Auto 前核对当前执行目录和附加目录，进入宿主敏感目录时拒绝整次切换，不静默保留 Full。权限状态与修订号驻留内存，工具准入读取内存而非逐次查询数据库；会话偏好、权限变更及审批取代同事务保存，提交后在同一会话门禁内发布内存状态。准备入口和执行器共享该状态，准备期间变更在最终准入重判，必要时重新装配。空闲会话不常驻缓存；最后一个权限更新、准备请求和执行器释放引用后移除状态，执行器须等待全部在途物理调用退出，实际内存回收由 JavaScript GC 完成。

Auto → Full 后，仍有效的未决 Auto 审批变为 `superseded`，等待调用重新校验后自动接续，不表示人工批准；Full → Auto 后，尚未准入的操作重新走 allow / ask / deny，需要授权时进入审批。快速切回 Auto 时可恢复原身份、原参数与原有效期内的审批；已有且仍适用的人工批准继续有效。每次接管与运行期切换均记录实际策略，`effectiveAccessPolicy` 投影最近权限事件。明确拒绝、取消、已过期审批及未知副作用不能通过切换绕过，已完成结果不重放，Auto 的宿主敏感目录排除不可通过审批覆盖，显式 deny 和 Skill Bundle 写保护持续有效。手工编辑 `keiko.json` 仍需重启；后续恢复接管（含重启恢复）重新按当前会话偏好优先、Agent 默认值兜底解析。

每次新建和恢复执行时，Gateway 把当时的日期、时间和时区附加到内存系统提示词。`timeZone: "system"` 会让 Agent 时间上下文及企业微信审批卡片等 Gateway 生成内容跟随宿主时区，但不改变 SQLite、HTTP 或 SSE 中统一使用的 ISO 8601 UTC 时间戳；恢复使用本次接管时的当前时间上下文。

### 自动化规则（Automations）

自动化规则通过 HTTP 管理接口与 Web 页面在线创建、编辑、启停、归档和删除，**即时生效且不新增 `keiko.json` 开关或环境变量**。规则配置与独立执行日志保存在全局业务库的 `automations` 与 `automation_logs` 表，实际会话与 Run 复用目标 Agent 事实库。每条规则保存具体 IANA 时区（如 `Asia/Shanghai`、`UTC`），新建表单默认从顶层 `timeZone`（`UTC` 直接取 `UTC`，`system` 解析宿主当前 IANA 时区）推导，不扩大该配置的取值范围。

定时与「立即运行」都是无人值守的真实执行，跟随目标智能体当前 `accessMode` 并实时复核规则创建者资格。需要逐次审批的调用不会执行或等待，模型可继续尝试已授权的办法；不把任务描述当作授权。每轮从首次真正运行起有固定 30 分钟墙钟时限，不计首次排队，停机和恢复计入原预算。达到时限会停止发起新步骤，不表示外部操作已取消或回滚。独立输出安全收口后可在原会话发送纯文字追问，采用普通聊天的权限和独立超时，不带入下一次规则执行。更新 Gateway 与 Web 后生效；接口及恢复边界见[自动化 API](./reference/http/automations.md)。

### 内置使用指南与 Skill

`keiko-guide` 随 Gateway 安装包的 `skills/keiko-guide/` 分发，不复制到用户或 Agent 目录，不新增配置开关。按名称和描述发现，先读 `SKILL.md` 索引，再只读取当前问题所需的档案设置、记忆或配置专题；常规 Run 不注入完整指南，也不注入档案设置流程。可以发送 `/skill:keiko-guide 设置一下助手` 显式使用；自动发现需要本轮可用的 read 或带工作目录的 bash 工具。

固定来源优先级为 Agent `<dataRoot>/agents/<agentId>/skills` → 当前工作目录 `.agents/skills` → Gateway 运行用户 `~/.agents/skills` → 安装包 `skills`（builtin）。同名 Skill 按此顺序选择，高优先级无效条目也会遮蔽低优先级条目，并返回诊断；可用同名自定义指南覆盖内置版本。

每次执行把所选 Skill 的入口和参考资源发布为 `<dataRoot>/data/skill-bundles/<bundleId>/` 下的不可变 Bundle，并在内存中引用摘要和版本。更新指南后，后续新建和恢复执行选择当前 Bundle；已接管的执行保持本轮 Bundle。指南正文更新本身无需重启；首次接入此内置来源或升级 Gateway 代码仍需构建并重启后生效。加载 Skill 不改变目录授权或工具审批。

技能仍按需读取，不新增预载开关。运行时指引要求在首批工具步骤优先读取明显匹配的技能，依赖它的操作等待完整入口；调查中才匹配的技能在后续首次依赖前读取。多步骤任务用可见正文简短交代第一步，只有重要发现、方向变化或需要用户介入才更新；简单任务可直接回答。这是模型指引，不是硬性调度。

Web 设置页「技能管理」（位于「Agent 记忆」后、路由 `/settings/skills`）将**全局技能**与**本地技能（Agent 专属）**分开展示，并内置遵循 `npx skills` 流程的 4 步安装向导（获取与暂存预检 → 勾选合规技能 → 选择全局或 1..N 个目标 Agent → 实体复制 `--copy` 原子落盘）：

- **落盘位置与锁文件**：全局安装落盘至 `~/.agents/skills/<name>/`（锁文件 `~/.agents/.skill-lock.json`，与外部 `npx skills -g` 互通）；Agent 安装落盘至 `<dataRoot>/agents/<agentId>/skills/<name>/`（锁文件 `<dataRoot>/agents/<agentId>/skills-lock.json`）。安装始终采用实体复制而非符号链接，严格遵守 `AgentSkillStore` 无符号链接约束；内置 `builtin` 技能在全局视图中标记为只读且不可卸载。
- **上传与服务器反代适配**：支持上传 `.zip`、`.tar.gz`、`.tgz`（单/多技能包）与单文件 `SKILL.md`（单包上限 32 MiB、解压总量上限 64 MiB、单文件上限 8 MiB、暂存上限 4096 文件）。文件 ≤ 512 KiB 单次直传；超过 512 KiB 由客户端自动切分为 512 KiB 分片上传（单分片请求体上限 768 KiB），无需调大 Nginx 默认 1 MiB `client_max_body_size` 即可稳定上传。暂存目录位于 `<dataRoot>/cache/skills/`，TTL 为 15 分钟且启动时自动清理。
- **公网 HTTP(S) 来源**：支持 GitHub / GitLab 仓库与子目录 URL（直接拉取官方 tarball，不依赖宿主机 `git`）、归档或 `SKILL.md` 直链及 Agent Skills Discovery（`/.well-known/agent-skills/index.json` 与 `/.well-known/skills/index.json`）。仅允许公网 `http://` 与 `https://` 地址，禁止 URL 内嵌凭据，DNS 解析及每次重定向（最多 5 次）均拦截回环、私有与链路本地 IP 以防 SSRF。
- **生效边界**：不新增 `keiko.json` 配置字段、环境变量或数据库表；安装、覆盖或卸载后无需重启 Gateway，对后续新建与恢复的 Run 立即生效，详细接口见 [Skill 管理 API](./reference/http/skills.md)。

### 计划模式

无任务且无附件的 `/plan` 将当前会话或空白草稿切换到计划模式，不请求模型。`/plan <需求>` 进入该模式并调查需求。本地 `/plan` 携带文件、图片或混排附件也会交给模型，可正常回应或追问。输入区显示“计划模式”和“退出计划模式”，退出只切换后续任务的工作模式，不自动开始实施。新会话默认 `normal`，空白草稿可以先选 `plan`，创建时通过 `mode` 保存。`/planner` 和正文中未经标注的非前缀 `/plan` 不识别为指令。

模式与 `accessMode`、工具审批独立：模式切换不改变工具集合及授权策略。计划模式要求先调查和讨论，形成初版后使用 `plan_write` 保存 Markdown 计划，后续方案变更更新同一文档；仅提供需求后才创建，独立 `/plan` 不创建空文件。唯一允许的文件写入是保存当前会话计划，其他项目代码、文档以及安装、构建、部署等实施行为仍禁止。这属于模型工作流程约束，不提供工具副作用隔离保证。可手动退出计划模式后发送实施要求；可直接发起任务的空闲本地会话也可点击回复末尾方案卡片的“实施”，由服务端在创建任务的同一事务中切回普通模式，无需二次确认，也不新增正式用户消息。普通模式需要继续已有计划时先通过 `plan_list`、`plan_get` 读取最新正文。

计划文档由 Keiko 按会话统一保存在 `<dataRoot>/agents/<agentId>/sessions/<sessionId>/plans/`，与项目、工作目录和工作树无关；首次保存惰性创建目录，选择 `none` 也可使用。文件名固定为 `<主题>-<6位随机字符>.md`，例如 `会话计划管理-k7m2x9.md`。主题取初次标题，NFKC 规范化后保留 Unicode 字母、数字，其余连续字符替换为 `-`，最多 32 个 Unicode 码点，移除首尾 `-`，为空使用 `untitled`；随机部分由宿主均匀生成，使用 `a-z0-9`，同会话内按大小写不敏感检查冲突并重新生成。文件名创建后固定，后续修改标题或切换执行目录不会改名。同一需求维护一份文档，新独立需求可创建另一份。

普通本地及渠道新 Run 默认装配 `plan_list`、`plan_get`、`plan_write`，默认 allow；显式 `toolPolicy`、Auto/Full 和既有审批仍有效，不扩大通用文件工具对 Keiko 数据目录的访问。工具身份及版本 `session-plan-v1` 通过现有 `enabledTools/toolVersions` 固化，独立 `/compact` 和无工具后台 Session 不追加，恢复时按当前来源重新装配。工具只操作受信当前会话，写入前在文件队列内复核 Run 生命周期及来源；新建两个 ID/revision 参数均为 null，更新需完整读取最新正文并提供 ID 与 SHA-256 revision，冲突拒绝覆盖。保存使用原子替换，重复创建调用复用原文件，结果未知不自动重放。每会话最多 50 份，单份正文最多 64 KiB，标题最多 120 个 Unicode 码点；全文超过本轮工具输出预算时明确失败，不返回截断内容供覆盖。

文档以 UTF-8 Markdown 保存，开头的 JSON 形式 YAML frontmatter 记录版本、计划 ID、标题、创建/更新时间及宿主操作身份；revision 从包含元数据的完整文件字节计算。模型保存成功后返回文档链接，聊天显示摘要；失败必须说明，不能声称已生成。Web 在实际新建或更新方案的回复末尾显示卡片；点击卡片或聊天链接，可在侧栏查看当前 Markdown、源码并下载。请求通过 Bearer 鉴权，链接不含凭据。计划原文不复制到 Session 字段或独立数据库表，工具记录继续沿用现有执行审计。

退出计划模式保留文档；`/new` 或重置后旧文档仍归属旧实体。删除会话后接口立即返回不存在，文档与附件随整个会话目录异步清理，失败由既有删除 Worker 重试。排队、读取、保存、下载均计入会话占用，删除须等待在途操作；历史到期清退复用同一流程。更新产物并重启 Gateway、重新加载 Web 后，对后续新 Run 生效，不新增 `keiko.json` 字段、数据库表或角色迁移；接口与文件规则见[会话计划文档 API](./reference/http/plans.md)。

会话模式保存在所属 Agent SQLite 的 `sessions.mode`，默认 `normal`。`POST /v1/sessions` 可指定初始 `mode`，`POST /v1/sessions/:sessionId` 接受 `mode: "normal" | "plan"`；切换须会话空闲、没有准备中的任务、尚未退出的执行器或待处理渠道输入。更新 Protocol、Gateway 与 Web 产物并重启 Gateway、重新加载页面后生效，不新增 `keiko.json` 配置字段。Session 及对话快照必返模式，缺失时不会补造默认值。每次新建和恢复执行读取当前模式并在内存中装配指引，内部轮次保持本轮配置，`/compact` 不改变会话模式。会话列表与对话快照返回当前 `mode`，刷新、重连或切换会话后据此恢复显示。

HTTP 和渠道直接提交无任务、无附件的独立 `/plan` 时，复用正常 Run 的幂等与互斥，模式与 Run 原子保存，原始输入、固定确认、状态和引用在同一 SQLite 事务保存，不启动 Pi AgentSession 或调用模型；`/plan <需求>` 的前缀由运行时移除，需求才进入 Pi。渠道仍沿用访问策略与接收队列，不隔离共享私聊会话的模式由各私聊入口共享；可在控制台或通过上述 POST 退出。

### Web 对话提问

普通本地新 Run 默认提供 `question`（`question-v1`），只在答案影响下一步且无法合理推断时调用。仅将相互独立的问题合并提问；有依赖时一次只问一题，根据回答决定下一题。底部现有输入区切换为答题模式，候选项下方始终保留文字输入框；支持单选、多选、纯文本及候选加补充，最多 4 题，每题最多 8 项，多题前后切换后统一提交。文字每题最多 4000 个 UTF-16 代码单元，整组规范化 JSON 最多 24 KiB，最终结果还须满足原 `maxToolOutputBytes`，超限拒绝而不截断。普通消息草稿与答案分开，已提交问题和答案留在时间线。

采用同步等待，Run 与工具进入 `waiting_input`。等待不消耗 `toolTimeoutMs`，不设置人工答复期限；允许跳过整组或停止任务，会话清退和任务终态仍收口等待。答案、问题状态和 SSE 在 Agent 库保存，Gateway 重启继续原问题，恢复时按当前来源装配工具。工具仍经统一 allow/ask/deny 与 Auto/Full，但 Full 不会代答；Code Mode 内部调用明确拒绝。无新增配置项，升级产物并重启 Gateway、重新加载 Web 后供后续新建或恢复的执行使用。

企微等渠道来源不装配 question，继续普通文字追问。Web 与企微若共用同一 Session，Web 等待期间企微消息按现有互斥规则排队，不能当作 Web 问题答案；独立 Session 不受影响。接口见 [Run API](./reference/http/runs.md#web-对话提问)。

### 任务 Todo 规划

普通新 Run 默认装配内置会话任务组工具 `todowrite` 与 `todoread`（契约版本 `task-group-v1`），适用于需要分阶段实施的复杂任务或用户明确要求规划的场景；简单问答和小改动无需调用。规划与文件工作目录无关，选择 `none` 或普通工作目录也可使用。两工具默认 allow，显式 `toolPolicy.todowrite` / `toolPolicy.todoread` 及 Auto/Full 仍沿用统一策略；不新增配置字段或专用审批分支。独立 `/compact` 不追加此工具，无工具后台 Session 不装配。

任务组以会话级 `session_task_groups` 表持久化，支持跨消息、跨 Run 追踪同一目标；单会话至多一个 `active` 任务组，新建或激活另一组时自动暂停原 `active` 组。新建任务组传 `{ groupId: null, title, status, todos }`，`title` 最多 150 个 Unicode 码点且创建后固定不变；更新或继续已有组传 `{ groupId, title: null, status, todos }`，后端内部递增 `revision`，不要求模型传递 `expectedRevision`。步骤条目保留 `{ content, status }`，数组顺序即实施顺序，描述去除首尾空白后最多保留 150 个 Unicode 码点、不可重复、至多一步 `in_progress`；`todos` 至少包含 1 项，存在未完成项时不能将组状态设为 `completed`；已进入 `completed`/`cancelled` 的终态组不可继续修改。非法参数返回 `TOOL_ARGUMENT_INVALID`，不存在或终态冲突分别返回 `TASK_GROUP_NOT_FOUND`、`TASK_GROUP_CONFLICT`。

每次普通执行在工具可用时，除了将规划同步规则写入系统提示词与工具 `<tools>`/`<rules>` 指引外，还会通过隐藏 Pi 扩展在每次模型请求的 `context_with_system` 末尾动态注入当前 `currentTaskGroup`（保留 Prompt Cache 前缀且独立于上下文压缩摘要），提醒模型在阶段切换、里程碑暂告段落或最终汇报前先调用 `todowrite` 同步状态；Markdown 清单与正文汇报不替代工具更新，无关讨论不因存在暂停任务而自动续跑。

`todowrite` 写入在 `saveToolResultAtomic` 同一 SQLite 写事务内提交 `session_task_groups`、内部 `session.task_group.state` 历史记录与公开 SSE 事件 `task_group.updated`（直调与 Code Mode 子调用共用同一边界）。Run 正常结束、失败、停止或启动恢复时同事务将仍绑定该 Run 的未完成 `active` 组收敛为 `paused`（保留步骤中断点）；`edit` 重开按历史记录精准回滚本轮变更，`continue` 保留暂停现场。Web 输入区上方仅在当前活跃 Run 接管 `active` 组时显示进度条，停止或结束后自动收起；Web 不提供浏览会话全部任务组与完整步骤的入口，也不提供“继续此任务”草稿填入，服务端任务组记录与接口保持不变。升级后不回填历史匿名 `todowrite` 记录，更新产物并重启 Gateway、重新加载 Web 后生效。

### Code Mode

普通本地与渠道新 Run 默认提供 Pi Code Mode，采用 `on` 模式，由模型按需调用，普通工具保留。沙箱首次调用懒加载，不提供 keiko.json 字段、Desktop 开关或任务参数。恢复按当前实现重新装配，独立 `/compact` 与无工具记忆整理 Session 不启用。

Code Mode 仅做工具编排，`models.*` 关闭，子工具仍串行调度。脚本宿主预算取 `limits.toolTimeoutMs` 与 30 分钟的较小值，默认 30 分钟；从子调用进入串行队列到结果投影完成期间暂停，包含执行和审批等待，全部子调用结束后恢复剩余预算。每个子工具继续受独立超时约束，审批独立使用 `approvalTimeoutMs`。脚本显式 `timeout_ms` 保留 Pi 墙钟语义，等待工具或审批时也可能到期，不能延长宿主预算。普通 Run 的整个脚本可因等待子工具或审批超过 30 分钟，单次工具调用仍不能超过 30 分钟。无人值守自动化不能等待审批，脚本和子调用还受该 Run 的绝对截止时间约束。输出文本受 `maxToolOutputBytes` 限制。

脚本生成指引随新 Run 的系统提示词固化，并补充到活动 Code Mode 工具指引：多行命令或文件正文优先直接调用对应工具；嵌入 JavaScript 普通字符串时必须将换行编码为 `\n` 并转义引号、反斜杠，Shell heredoc 不改变外层 JavaScript 语法要求；模板字符串中的反引号和字面 `${...}` 也须转义。原生结果明确报告单帧语法错误、调用列表为空，且宿主持久化记录无子调用时，工具以 `CODEMODE_SYNTAX_ERROR` 失败。结果开头先列出沙箱位置与原生错误信息，再建议模型优先直接调用所需工具，只补做失败步骤；确需编排或目标工具仅支持 Code Mode 时才修正脚本后重新调用。沙箱报告的首行列号可能包含包装代码。原始输出保留在提示之后，整体受 `maxToolOutputBytes` 限制。Web 在折叠行标明本次未调用子工具，展开后先展示恢复提示，再展示可复制的输出。其他执行错误和未知副作用保留原语义。宿主不改写、重试或重放源码。该调整不增加配置字段或数据库迁移；更新产物、重启 Gateway 并重新加载 Web 后生效，已接管的执行不替换内存提示词。

简单的固定文本搜索优先直接调用 `grep`，使用 `literal=true`。Code Mode 中仅在需要正则时使用 `literal=false`；优先用 `[(]` 匹配字面左括号，确需反斜杠时用带 `String.raw` 标签的模板字符串保留它。复杂正则先在单个文件上验证；语法错误仍由 `grep` 报告，不自动改写表达式或回退到字面搜索。

`store(key, value)` / `load(key)` 的容量与清理约束同时写入新 Run 系统提示词、`codemode` 工具指引及静态工具描述的原地内联说明（单值上限 262,144 个 JSON 字符、会话总量上限 1,048,576 字符，仅保存 ID／游标／摘要等小状态，大体积数据保留在局部变量或通过工具写文件，临时键及时以 `store(key, undefined)` 删除）；同时沿用 Pi 1.10.0 默认 `inlineBudget: 0`，由模型在脚本内按需调用 `api()` 查签名并配合 `codemode` 系统提示词段落列出可编排工具。脚本触发原生 `store is full` 或单值超限失败时仍归类为 `CODEMODE_EXECUTION_FAILED`，但宿主会在受输出限额约束的结果开头补充当前分支已持久化存活的 key 清单与占用字符数（不含值正文），便于模型直接清理历史残留键。自动压缩与手动 `/compact` 完成后，独立注册的 `session_compact` 扩展会找出仅在 `firstKeptEntryId` 之前写入、且未在保留区间内重新写入或删除的旧键，并追加 `codemode-store` 删除记录回收配额（不修改或裁剪保留区间内的活跃键）。该调整不新增配置项或数据库迁移，更新 `@keiko/pi-runtime` 产物并重启 Gateway 后对后续新建或恢复执行生效，已接管的执行不替换内存提示词。

更新并重启 Gateway 后对后续新建或恢复普通执行生效；按本次执行的工具目录和当前权限逐项授权。重启时未完成脚本以 `CODEMODE_INTERRUPTED` 失败，不自动重放，已完成操作不回滚；未知副作用仍使用 `TOOL_OUTCOME_UNKNOWN`。事件与恢复规则见 [Run API](./reference/http/runs.md#code-mode)。

### 内置网络工具（`websearch` / `webfetch`）

Keiko 默认装配内置只读网络工具 `websearch`（实时公开网页搜索）与 `webfetch`（HTTP(S) 网页正文与图片读取），不新增 `keiko.json` 配置字段或数据库迁移，也不要求会话选择工作目录。

- **权限策略**：二者副作用类型均为 `read`，但默认策略为 `ask`：`auto` 模式下每次调用需人工审批（审批摘要直接展示 `query` 或 `url`），`full` 模式下自动放行；显式策略覆写（`allow` / `ask` / `deny`）优先生效。
- **`websearch` 搜索源与环境变量**：直连托管远程 MCP 搜索端点（Exa `https://mcp.exa.ai/mcp` 与 Parallel `https://search.parallel.ai/mcp`），默认按 `sessionId` 做 FNV-1a 稳定路由；可选环境变量：
  - `KEIKO_WEBSEARCH_PROVIDER`：显式指定 `exa` 或 `parallel`；其他值忽略并回退按会话稳定路由。
  - `EXA_API_KEY`：访问 Exa 端点时以查询参数附加。
  - `PARALLEL_API_KEY`：访问 Parallel 端点时以 `Authorization: Bearer` 请求头附加。
- **`webfetch` 读取与限制**：仅支持无内嵌账号密码的 HTTP(S) URL，不附带凭据、不保留 Cookie、不执行页面 JavaScript，最多跟踪 20 次重定向，不做内网/私网地址拦截；单次响应体（含流式读取）上限为 5 MiB，支持 `markdown`（默认）、`text`、`html` 输出；若响应为非 SVG 图片，则通过既有 Session 外置附件机制归档并向模型返回原生图片内容，正文不内联 Base64。
- **生效方式**：上述工具及环境变量在 Gateway 运行时生效，修改环境变量或升级代码产物后需重启 Gateway（前端图标与文案刷新页面生效）。

### 运行限额

所有时间单位均为毫秒，大小单位为字节。以下是默认值：

| 字段 | 默认值 | 含义 |
| --- | ---: | --- |
| `maxModelTurns` | `0` | 单次 Run 的模型轮次上限；`0` 表示不限轮数，正整数表示上限。 |
| `modelTimeoutMs` | `900000` | 单次模型请求整轮上限，默认 15 分钟；从实际调用模型流开始计时，输出增量不延长上限。 |
| `modelIdleTimeoutMs` | `300000` | 普通模型请求连续无有效输出的上限，默认 5 分钟；非空正文、可见推理和工具参数增量均重置空闲计时。 |
| `toolTimeoutMs` | `1800000` | 单次工具执行超时，默认及硬上限为 30 分钟；显式配置可缩短，超出硬上限按 30 分钟执行。不含审批和 question 人工答复等待，Shell 与网络工具可进一步缩短。 |
| `approvalTimeoutMs` | `600000` | 单次工具审批的独立等待上限，默认 10 分钟。 |
| `maxToolOutputBytes` | `65536` | 单次工具输出字节预算；符合本地受管交付条件的 MCP 结构化结果超过这一预算时保存文件并返回引用。 |
| `maxTotalTokens` | 未设置 | 当前仅接受并保留该字段，当前运行时不据此限制用量。 |
| `maxToolExecutions` | 未设置 | 当前仅接受并保留该字段，当前运行时不据此限制执行次数。 |

`maxModelTurns` 必须是非负安全整数，`0` 只关闭轮数限制，轮数统计以及模型、工具和审批的独立超时仍生效。普通 Run（含独立自动化结果的人工追问）不设置总时限，`runTimeoutMs` 已移除；规则触发的自动化固定为 30 分钟，不是 Agent 限额配置项。`modelIdleTimeoutMs` 必须是 `0` 至 `2147483647` 的整数；`toolTimeoutMs` 必须是有限非负数，运行时不超过 `1800000`；其他限额必须是非负数，时间和大小建议使用整数。

只有 maxModelTurns 明确定义 0 为不限；其他超时和输出大小设置为 0 不表示统一关闭限制。maxTotalTokens/maxToolExecutions 虽被配置校验接受，当前不参与运行时限制。

限额省略时继承默认值，Agent 自身的 `limits` 优先于顶层 `limits`；可在 Agent 上显式设置 `maxModelTurns: 0` 覆盖全局的正数上限。已有配置中显式声明的正数上限继续生效，不会自动改为不限轮数。

`bash` 与 `powershell` 复用可选的 `timeout` 参数，单位为秒，必须是有限正数；省略时使用宿主限额。实际超时为 `min(timeout × 1000, limits.toolTimeoutMs, 1800000)`，未指定 `timeout` 的项不参与取最小值。该参数只解释内置命令工具，不将 MCP 的同名字段作为宿主时限。Keiko 统一计算截止时间和取消信号，审批结束重新分发时重新计时，不启用 Pi 独立的 Shell 超时计时器；超时发出终止信号后，在短暂宽限期（5 秒）内确认本地进程退出时，保留已捕获的尾部 stdout/stderr 并以 `TOOL_TIMEOUT` 返回模型继续处理（附带核对局部副作用提示），不再直接强停整轮 Run；超过宽限期仍未确认退出或发生崩溃重启恢复时，仍按 `TOOL_OUTCOME_UNKNOWN` 收口并继续跟踪物理调用直至退出。

内置网络工具同样受 `limits.toolTimeoutMs` 与 `limits.maxToolOutputBytes` 约束：`websearch` 单次默认超时 25 秒，实际超时为 `min(25000, limits.toolTimeoutMs, 1800000)`；`webfetch` 可选 `timeout` 参数默认 30 秒、最大 120 秒，实际超时为 `min(min(timeout, 120) × 1000, limits.toolTimeoutMs, 1800000)`。文本结果超出 `maxToolOutputBytes` 时沿完整 Unicode 码点边界截断并保留截断提示与来源地址。

模型整轮上限与空闲上限独立生效，先到期者中止请求，分别返回 `MODEL_TIMEOUT` 与 `MODEL_IDLE_TIMEOUT`。`modelIdleTimeoutMs: 0` 表示立即到期，不表示禁用。首段输出前也受空闲上限保护；工具执行和审批等待不计入模型请求时间。Pi 压缩不暴露可观察的正文、推理或工具参数流，因此压缩仅沿用整轮上限，避免将不可观察的输出误判为空闲。未完成的工具参数只产生进度观察，整轮响应完整提交后才允许执行工具。

运行限额修改后按原配置加载边界生效，后续新建和恢复执行使用当前限额。同一执行期间保持内存配置，不中途热替换；恢复和显式继续都不清零 `modelTurns`，编辑重新生成则归零。`modelTurns` 从本 Run 的 `model.request_started` 事件最大 `turn` 派生，已登记请求包含运行中、失败和中断，压缩及登记前失败不计；`runs` 不保存轮数副本，编辑清除请求事件后自然归零。达到当前轮数上限时以 `MAX_TURNS_EXCEEDED` 失败，可在同一 Session 创建新 Run 继续。

编辑最后一条已结束的本地用户消息通过 `POST /v1/runs/:runId/input` 原位修改：覆盖同库原文、删除该轮旧输出和执行记录，保留 `runId`，不保留编辑版本，`modelTurns` 归零后按当前 Session 和 Agent 配置重新生成。会话必须空闲且旧执行器已退出；已经发生的文件修改和外部操作不会撤销。此功能不新增配置项。

新默认值不回写 `keiko.json`，更新受影响的 Protocol、Pi Runtime 与 Gateway 产物并重启 Gateway 后供后续新建和恢复执行读取；显式配置的 `modelTimeoutMs: 60000` 仍保持 60 秒，`toolTimeoutMs: 30000` 仍保持 30 秒。Shell 超时与 Code Mode 预算调整已接入源码，尚未构建或运行验收，不新增配置字段、不改变数据位置或数据库结构。恢复读取当前 `modelIdleTimeoutMs` 与整轮时限，已有审批保留原有效期。

### 模型供应商与模型

Provider 字段：

- `id`：大小写敏感的唯一标识，以 ASCII 字母或数字开头，后续只含字母、数字、`_`、`-`，用于组成 `providerId/modelId`。
- `name`：显示名称，不能为空。
- `api`：`openai-responses`、`openai-chat-completions`、`anthropic-messages`（Claude）或 `google-generative-ai`（Gemini）。
- `baseUrl`：HTTP 或 HTTPS URL；不能包含用户名、密码、query 或 fragment。Anthropic 官方地址为 `https://api.anthropic.com`（不带 `/v1` 或 `/messages`）；Messages 调用由 Pi SDK 追加 `/v1/messages`，模型发现追加 `/v1/models`。Gemini 官方地址为 `https://generativelanguage.googleapis.com/v1beta`，必须包含版本路径；调用追加 `/models/<模型 ID>:streamGenerateContent`，模型发现追加 `/models`。兼容服务应填写对应的 API 根地址。
- `enabled`：是否允许调用。
- `models`：该 Provider 的模型数组，允许为空；数组字段本身必填。

模型字段：

- `id`：Provider 内唯一、1 到 200 个非空白字符；也是发送给供应商的实际模型 ID。
- `name`：显示名称。
- `enabled`：是否允许 Agent 使用。
- `capabilities`：不重复的能力列表，可设置 `vision`、`tools`；`vision` 声明原生图片输入，`tools` 声明工具调用能力。聊天文本附件需要 `attachment_read`，PDF/Excel 需要 `attachment_document_read`。不接受无实际作用的 `custom` 标签；`reasoning` 不再提供独立勾选，而是从有效思考等级派生的展示标签。
- `contextWindow`：可选正整数，表示本地上下文上限；缺省或在模型编辑框留空时不限制，不自动填入窗口值，也不启用自动压缩。填写后用该值计算上下文使用率，并在超过窗口的 90% 时交由 Pi 自动压缩；应按供应商实际窗口设置，不根据模型显示名称猜测。未设置时顶栏和浮层显示“不限制”，仍展示可取得的 Token 用量和缓存统计，不计算百分比。Windows、macOS 和 Linux 使用相同规则；远端模型的实际容量仍由供应商约束。
- `maxOutputTokens`：正整数，表示单次模型响应的最大输出 Token 上限（传给 Pi 运行时的 `maxTokens`）。通过管理 API 创建模型以及在 Web 模型表单保存时必填，且不支持通过更新接口传 `null` 清空。模型编辑表单输入可识别的模型 ID 时会从 Pi 内置目录自动预填建议值，未知模型须手工填写；远端模型发现优先提取供应商返回的输出上限（如 Gemini `outputTokenLimit`）或 Pi 内置目录值，批量导入缺失该信息时默认填入 `128000`。为兼容已部署的存量 `keiko.json`，加载配置文件时允许旧模型省略该字段，并在内存中自动补齐为 `128000`（只读加载不回写文件）；若文件中显式声明，则必须为正整数。修改后无需重启，对后续新建与恢复执行生效，已开始的 Pi 会话保持本轮内存配置。
- `thinkingLevels`：可选、不重复的思考等级数组，最多七项，可选值为 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。空数组表示关闭思考；省略时按相同调用协议与模型 ID 从 Pi 内置目录自动填充，优先匹配相同 Base URL。未知模型不猜测等级，可手工选择。等级选择不依赖手动启用推理能力。
- `defaultThinkingLevel`：可选默认等级，必须属于该模型有效可选等级；空数组时只能为 `off`。省略时优先使用 `medium`，没有 `medium` 时使用列表首项，关闭思考时为 `off`。
- `thinkingMode`：仅 `anthropic-messages` 支持，可选 `adaptive`（自适应，由 Claude 按等级分配思考）或 `budget`（预算，由 Pi 把等级换算为 token 预算）。可识别 Claude 模型从 Pi 目录自动填充模式，未知模型启用思考时须在表单选择。Pi 内置目录仅用于自动填充默认等级，不限制手工勾选 `xhigh/max`；预算模式与 Gemini 预算模型在运行时按 Pi 规则折算为高档预算，Gemini 离散思考等级模型使用 Pi 原生的 `xhigh`，Keiko 继续透传 `max`。模式仅用于原生 Anthropic 协议，通过 OpenAI 兼容协议调用的 Claude 不展示此选项。
- `reasoningSummary`：仅 `openai-responses` 支持，可选 `off`（关闭）或 `auto`（自动）。`off` 表示请求体省略 `reasoning.summary`，供应商不返回推理摘要，可减少 Token 与延迟；`auto` 沿用 Pi 现有行为请求摘要。省略时按 `off` 处理，存量配置无需迁移；其他协议声明该字段会以 `SETTINGS_INVALID` 拒绝。显式声明时参与模型配置指纹。修改后无需重启，对后续新建与恢复执行生效，已开始的 Pi 会话保持本轮内存配置。
- `strictTools`：可选布尔值，仅 `google-generative-ai`、`openai-responses` 与 `openai-chat-completions` 支持，映射到 Pi `compat.supportsStrictMode`。用于覆盖 Pi 默认的严格工具 Schema 校验判断（例如为无版本号别名的 Gemini 3+ 代理强制开启，或为不支持 `strict` 字段的兼容网关强制关闭）。对协议、完整模型 ID 和 Base URL 均匹配 Pi 官方 Gemini Developer API 目录的模型，Keiko 继承目录中的 Strict Schema、思考请求格式和工具调用 ID 默认值。`strictTools` 的显式值优先。自定义代理或未匹配的模型继续使用 Pi 的默认推断。目录中的 `gemini-flash-latest` 默认允许 `low`、`medium`、`high`，用户保存的思考等级配置仍优先。目录默认值在本次运行装配时生效，模型配置指纹仍按配置值计算。其他协议声明或传入非布尔值将以 `SETTINGS_INVALID` 拒绝。修改后无需重启，对后续新建与恢复执行生效。
- `promptCacheKeyMode`：可选字符串，仅 `openai-responses` 与 `openai-chat-completions` 支持，取值 `auto`、`enabled`、`disabled`，映射到 Pi `compat.promptCacheKeyMode`。控制是否发送 `prompt_cache_key`（`auto` 仅官方域名发送、`enabled` 强制对兼容中转网关发送、`disabled` 强制省略）；省略时沿用 Pi 默认判断，不改变存量配置指纹。其他协议声明或传入非法值将以 `SETTINGS_INVALID` 拒绝；修改后无需重启，对后续新建与恢复执行生效。
- 注：`openai-chat-completions` 协议在运行时默认同时启用 `compat.supportsDeveloperRole: false` 与 `compat.requiresNonNullAssistantContent: true`（纯工具调用助手消息发送 `content: ""` 而非 `null`，无需在配置中单独开关）。

例如模型可增加 `"thinkingLevels": ["off", "low", "medium", "high"], "defaultThinkingLevel": "medium"`，Claude 可同时增加 `"thinkingMode": "adaptive"`。模型编辑表单在输入模型 ID 后自动读取内置默认值，不访问供应商或凭据；已保存配置与请求期间的手工编辑优先保留。无法识别时可手动配置，全部取消表示关闭思考。输入框旁按当前模型提供思考等级选择；已有会话使用服务端保存的等级，未设置时使用当前模型默认值；本设备仅为新会话草稿记住最近模型与等级。等级名称统一展示为关闭、最低、低、中、高、极高、最高。配置声明须与远端实际能力一致，远端不支持的参数仍可能被供应商拒绝。

思考配置与其他模型配置一起保存到 `keiko.json` 的 `modelProviders[].models[]`，修改无需重启，影响后续新建与恢复执行。会话等级保存为 `Session.thinkingLevel`，null 或缺失时使用当前模型默认值，显式等级必须受当前模型支持。修改会话模型但未提交等级时清除旧等级。当前执行保持本轮内存配置，恢复不再比较旧模型指纹。

模型管理界面新增模型时，显示名称默认从模型 ID 自动生成：将 `-` 分隔的各段用空格连接，各段首字母大写，保留小数点。例如 `claude-opus-5-5` → `Claude Opus 5 5`，`deepseek-v4.1-flash` → `Deepseek V4.1 Flash`。远端模型发现和批量导入使用同一命名规则。名称仍可手动修改，已有模型的名称保持原值；保存后的名称存储于 `modelProviders[].models[].name`，无需重启。

Provider 的六个字段，以及模型的 id/name/enabled/capabilities 必填；管理 API 创建模型还要求必填 `maxOutputTokens`（手工编辑的存量 `keiko.json` 缺失时在内存中兼容补齐为 `128000`），手工 JSON 不继承管理 API 创建请求的缺省值。思考等级、vision 和 `maxOutputTokens` 会影响 Pi 的推理、输入能力与输出上限声明，tools 不直接授予 Keiko 工具权限。当前不接受 temperature 或其他未列出的调用参数。源码更新后须构建受影响的 Protocol、Pi Runtime、Gateway 与 Web 产物并重启 Gateway、刷新页面生效。

修改 Provider 和凭据无需重启；手工修改 agents[].modelId/defaultModelId 则须重启重新装配绑定。在线切换可通过 Desktop 或 `PUT /v1/agents/:agentId/model`，后续新 Run 生效；由嵌入式宿主 AppConfig 托管的绑定不能在线覆盖。管理 API 会拒绝删除或禁用仍被 Agent 引用的模型／Provider。接口详见[模型供应商 API](./reference/http/model-providers.md)。

已在执行的 Pi 会话保持本次内存配置；恢复重新解析当前模型和调用配置。`Session.modelId` 优先，null 或缺失时使用当前 Agent 默认模型；配置变化不再因旧指纹不同而拒绝恢复。模型或资源当前不可用时仍按实际错误失败，不静默切换模型。

普通 Agent 会话仅在显式设置 `contextWindow` 时启用上下文自动压缩，阈值为该窗口的 **90%**；留空时不施加本地上下文预算，不自动压缩，也不因默认窗口裁减模型输出预算。Keiko 在每次创建或恢复 Pi 会话时，根据当前模型窗口在内存中设置 `compaction.enabled`；有上限时将该模型的 `reserveTokens` 覆盖为 `contextWindow - floor(contextWindow × 0.9)`，未设置上限时保留手动压缩所需的 Pi 预算参数。不写入 `keiko.json` 或 Pi 设置文件，其他压缩参数沿用 Pi 设置。手动 `/compact` 始终保留。标题生成与记忆整理只对显式窗口执行模型容量预检，自身的输入和输出大小限制保持有效。

普通 Agent 会话的缓存预热从 `<dataRoot>/data/pi/settings.json` 的全局 Pi 设置读取 `cacheWarming`，未声明时沿用 Pi 1.10.0 的 `idle` 默认值；可设为 `streaming` 仅在执行期间预热，或 `off` 关闭。预热会按上游成本判断发起额外模型请求并可能产生费用，工作目录的 Pi 设置不能覆盖该项。Keiko 每轮执行结束即释放 Pi 会话并取消预热，不在 Run 之间保留空闲实例；标题生成、提交信息生成和记忆整理的无工具会话继续显式关闭预热。此项不写入 `keiko.json`，修改全局 Pi 设置后供后续新建和恢复执行读取；升级相关产物并重启 Gateway 后使用新默认值。

上下文装载不新增配置开关：每次创建执行器时，有完整系统检查点且保留边界有效的已压缩会话，只把有效区间及当前 Run 恢复所需的旧正文装入 Pi；更早的已摘要正文留在数据库，内存只保留其原生身份/父链占位及必要状态。无安全检查点时保持完整读取，历史展示、正文引用、手动/自动压缩规则和数据库数据不变。轻量元数据仍随历史条数增长，本版不对正在执行的 Pi 实例热裁剪；源码更新需按既有流程构建并重启 Gateway，随后创建的执行器生效，不需要数据库迁移或修改配置文件。

未填写窗口时不施加本地窗口限制；显式填写的窗口值用于本地限制，清空后解除。在线修改模型窗口无需重启，后续新建和恢复执行读取新配置；源码更新需构建 Pi Runtime、Protocol、Gateway 和 Web 并重启 Gateway、重新加载页面后生效，已经执行中的 Pi 会话保持本轮配置。

### 工作目录与访问策略

项目通过持久化乐观锁修订令牌 `revision` 与 HTTP `If-Match` 头防止并发覆盖（冲突返回 `409 RESOURCE_VERSION_CONFLICT`，缺失返回 `428 PRECONDITION_REQUIRED`）；更新仍仅合并提交的字段。

项目、文件夹和 Agent 默认目录不再受用户主目录、Gateway 启动目录或磁盘范围限制。目录仍须为已存在的真实绝对目录；Auto access 继续保护宿主数据目录，并保留所选内置工作区子树例外。文件工具在所选工作目录及项目附加文件夹内按现有策略自动访问，其他目录的目标仍走一次性审批；Full access 沿用现有工具权限语义。审批记录与事件必含申请时的 `authorizationRequest.mode`；缺失或无效的持久化记录会被拒绝，不按当前配置补造。

已移除 `allowedWorkspaceRoots`、`allowedResourceRoots`、嵌入式宿主 `allowedRoots` / `resourceAccessRoots` 以及 `KEIKO_ALLOWED_ROOTS` / `KEIKO_RESOURCE_ROOTS` 环境变量。配置只接受当前字段，不自动清理或回写旧白名单。新 Run 不再保存宿主允许根，历史快照遗留的 `hardAllowedRoots` 不再参与判断；恢复按当前 Session 选择重新解析真实目录，校验目录有效性、当前授权及宿主敏感目录排除范围，不比较旧 Run 的目录快照。更新 Gateway 代码并重启后生效，无需数据库迁移。

### Git 提交与推送

无需新增 `keiko.json` 字段、环境变量或模型选择开关，也不写入数据库。Web 会话页右上角“更多会话操作”菜单中的“Git”打开右侧栏（窄屏为右侧抽屉），与执行链路、文件预览和上下文审查互斥：列出当前工作目录的未提交文件及行数，点击文件在侧栏内查看相对 HEAD 的差异（含已暂存与未暂存部分），顶部“Git”按钮打开提交与推送弹窗。侧栏在打开、手动刷新及当前会话任务开始或结束时读取改动和已打开的差异，不在后台轮询；切换会话、Agent、目录或草稿权限后按新上下文重建。Auto access 下位于宿主敏感目录的文件只列路径，不显示差异；差异超过 512 KiB 时只显示开头部分。输入区底栏分支仍为只读，提交或推送后刷新。查看差异、提交和推送只支持仓库根目录。当前会话有任务在执行或输入在排队时，单仓和批量弹窗仅提醒文件可能继续变化，仍可生成提交信息、提交或推送。“包含未暂存的修改”默认勾选，会同时提交未跟踪文件，弹窗会列出其中的未跟踪文件数，提交前请在侧栏核对文件列表。提交或推送进行中弹窗不能关闭；单独生成提交信息时关闭弹窗会取消生成。成功后弹窗关闭并刷新侧栏，提交成功但推送失败时保留弹窗并说明已创建的提交。

提交信息留空或点击生成按钮时，使用当前会话的模型（未设置则继承 Agent；草稿使用输入区所选模型）生成 Conventional Commit，标题概括默认使用简体中文。生成使用独立无工具 Pi Session、模型最低可用思考档位，输出上限 8192 tokens，限时 60 秒；只发送有界的文件列表、Stat 和抽样补丁，Auto access 下宿主敏感目录内的文件只列路径。显式设置 `contextWindow` 时先做容量预检。生成失败只显示原因，保留已输入内容。

推送禁止终端与凭据管理器交互，并移除 Gateway 继承的 `GIT_*` 环境变量（包括 `GIT_SSH_COMMAND`、`GIT_ASKPASS`）；认证只能使用 Git 配置中的凭据助手、`core.sshCommand` 或进程可访问的 SSH Agent。以系统服务运行时，这些凭据及提交钩子所需的 PATH 可能与终端不同。接口、限时与失败边界见 [Git 提交与推送接口](./reference/http/git.md)。更新 Gateway 代码与 Web 资源并重启后生效。

### MCP Server 运行状态

mcp.json v1 是配置与凭据的唯一权威，Tool Catalog、连接及发现时间只在内存中保存。每次启动先重新发现已启用 Server，再恢复旧任务；发现失败时对应工具暂不可用。手工编辑文件后需调用 `POST /v1/mcp/reload` 显式重载（运行中不监视文件；格式或 POSIX 权限校验失败及移除项仍被活跃执行引用时保留原配置），管理 API 原子替换文件后立即更新已加载配置；凭据更新不再使用三阶段恢复。

配置和凭据执行摘要由实际内容计算，相同配置在重启后保持稳定；管理 version/credentialVersion 是摘要数值编码，仅比较相等性，不再保证递增。createdAt/updatedAt 表示当前进程装配与状态变化时间。无新增配置字段。

### MCP Catalog 限额

可按需设置以下正整数；省略时使用默认值：

| 字段 | 默认值 |
| --- | ---: |
| `maxMessageBytes` | `4194304` |
| `maxPages` | `100` |
| `maxTools` | `512` |
| `maxCatalogBytes` | `4194304` |
| `maxToolSchemaBytes` | `262144` |
| `maxToolDescriptionBytes` | `16384` |
| `maxSchemaDepth` | `64` |

OAuth 元数据发现、注册、换码和刷新请求的响应头与响应体各自受 `min(maxMessageBytes, 1 MiB)` 限制。MCP 授权优先沿用显式 `oauth.callbackUrl` 或 `oauth.callbackPort` 的本机回环；未配置时，有生效的 HTTPS `gateway.publicUrl` 则由 Gateway 生成自动回调，否则使用临时回环。所有模式均能手动提交本次回调 URL；第三方预注册使用 MCP 服务页展示的完整 URI。见 [MCP 管理接口](./reference/http/mcp.md#gateway-https-自动回调)。

MCP Server 本身不写入 `keiko.json`，静态配置与静态凭据统一保存在 `<dataRoot>/mcp.json`，OAuth 2.1 动态令牌、DCR 客户端与发现缓存保存在 `<dataRoot>/config/mcp-oauth.json`（后台刷新轮换 Token 不改变 `mcp.json`、管理 `version` 或 Run 配置指纹；整机加密备份随 `config/` 一并纳入，Scoped 便携导出会自动剥离 `oauth.clientSecret` 且不包含 `mcp-oauth.json`）。`mcp.json` 只接受严格 v1 扁平格式，支持可选字段 `protocol`（`"auto"` 或 `"2026-07-28"`，省略或 `"auto"` 时先执行 `initialize` 并在被拒时自动降级到无状态 MCP `2026-07-28`，设为 `"2026-07-28"` 时直接使用无状态协议并参与配置指纹；序列化时省略默认 `"auto"`），以及仅适用于 Streamable HTTP Server 的可选 `oauth` 对象（可为 `{}` 开启零配置自动发现 + DCR；支持 `clientId`、`clientSecret`、`callbackPort`、`callbackUrl`、`scope`、`clientName`、`authServerMetadataUrl` 及成对手动端点 `authorizationEndpoint`/`tokenEndpoint` 与可选 `issuer`；不可与静态 `Authorization` Header 同时配置；未显式配置 `oauth` 且无静态 `Authorization` Header 的 HTTP Server 也可手动发起或在收到 401 质询后完成 OAuth 授权）。Windows 下 stdio 的 `command` 仅填写可执行文件名或路径，参数须拆到 `args` 中填写（因 `cross-spawn@7.1.2` 安全修复，不再隐式拆分内嵌参数）。Server 的 `enabled` 是唯一访问开关，不配置 Agent 或逐 Tool 访问策略。可通过 `/v1/mcp/*` API 或 Web 控制台的 MCP 管理页面修改。详见 [MCP 管理接口](./reference/http/mcp.md)。

MCP 工具 Schema 在目录发现和宿主执行校验时统一使用同版 `@earendil-works/pi-schema` 与标准格式集；未知类型、损坏声明或无法解析的引用会阻止该 Schema 被缓存。对于通过 JSON Schema 编译、但参数属性名不被直调 LLM 工具 API 接受的工具（如 `$vectorSearch`、`StartTime<`，由 `@earendil-works/pi-mcp` 的 `isMcpInputSchemaDeclarable` 检测），发现阶段保留目录并产出告警，运行时以 `exposure: 'codemode'` 装配、不注入直调工具声明（含 `mcp_search` 激活与 Run 恢复路径），模型须在 Code Mode 中通过 `api()` 查看签名并调用，仍完整经过策略、审批、秘密绑定与落库边界。内置、宿主和 MCP 工具在每次执行准备时装配本次参数声明；新调用先复用 Pi 的工具预处理，再通过 `pi-schema` 转换并校验参数（如数字字符串转为数值、单值转为数组、可选 null 处理），在登记及授权前确定执行值。Code Mode 子调用、正式消息投影及恢复核对使用同一准备路径；原始 Pi Entry 保留模型输入，宿主执行与审批只严格检查已登记值，不再转换授权身份。历史来源能由原始值或当前有效值确认时，仍沿用原登记参数；已登记参数不符合当前 Schema 时返回失败，不回写参数或沿用转换后的值执行旧审批。TypeBox 只用于构造参数声明，非 JSON Schema 的细化、编解码器及自定义 `Format.Set()` 格式不适用于工具参数。

无效参数沿用 `TOOL_ARGUMENT_INVALID`，工具结果补充 JSON Pointer 字段路径、失败规则及有界原因：最多 8 条，路径最多 160 个字符，单条原因最多 240 个字符，不向额外诊断或日志复制完整入参。消息投影准备失败时保留原始 JSON，实际执行仍拒绝；恢复遇到参数解析失败标记、截断响应或未完整结束的模型响应时只补失败结果，已有结果不重复执行，未知副作用继续禁止重放。此调整不新增配置字段或数据库迁移，升级 Pi Runtime、MCP Runtime 与 Gateway 产物并重启后生效；源码已接入，尚未构建或运行验收。

### 日志

```json
{
  "logging": {
    "level": "info",
    "maxHistoryDays": 7,
    "maxTotalSizeMb": 50
  }
}
```

`level` 接受 `debug`、`info`、`warn`、`error`，省略时默认为 `info`；仅记录该级别及以上的日志。例如 `info` 记录 `info/warn/error`，`warn` 只记录 `warn/error`，排查详细过程时可设为 `debug`。开发与打包版本使用相同默认值，修改后重启 Gateway 生效。

`maxHistoryDays` 和 `maxTotalSizeMb` 必须为正数。日志单文件默认上限为 10 MiB；总容量默认 50 MiB，历史默认保留 7 天。渠道凭据启动告警的终端输出也遵循 `level`；设为 `error` 时不会输出该项 `WARN`。

HTTP 接入与应用生命周期共用 `<dataRoot>/logs/keiko.log`，不依赖 Fastify 的独立日志开关。每个请求由 Gateway 生成 UUID，响应头 `X-Keiko-Request-Id` 和普通 JSON 失败的 `data.requestId` 返回同一标识，SDK 错误保留 `requestId`；扩展页面直接展示请求 ID 和可取得的操作 ID。失败请求统一记录 `HTTP / http.request.failed`：4xx 为 `WARN`，5xx 或非零业务码的 2xx 为 `ERROR`。日志包含方法、路由模板、状态、业务码、来源、资源定位标识、耗时和可取得的脱敏异常链，不记录请求体、完整 URL、查询参数或认证头；成功轮询不写该日志。可用页面上的请求 ID 或操作 ID 搜索活动文件和 `keiko.*.log` 历史文件。

异常对象显式保留错误名称、原始错误码、消息、栈和有界 cause／AggregateError，不再因直接 JSON 序列化丢失关键内容。日志目录创建或文件追加失败时，将脱敏原日志回退到 stderr，并记录 `FileLogger / log.file.write_failed` 及目标路径和原因；故障说明每 30 秒最多一次，原日志逐条保留。stderr 也不可用时不改变业务结果。

渠道规范化消息的入站决策写入 `MessageChannel` 日志：接收与忽略以 `INFO` 记录，拦截与失败以 `WARN` 记录。日志包含渠道、账号、发送者 ID（企业微信为 `userid`）、会话类型及 `outcome` / `reason`，默认日志级别即可排查发送者和访问策略；不包含消息正文或原始帧。

任务执行及启动恢复产生的失败在终态提交后，以 `ERROR` 级别写入 `TaskRuntime` 的 `run.failed` 日志，包含 `runId`、`sessionId`、`agentId`、`modelId`、模型轮数、稳定错误码及可取得的脱敏详情。可用 Desktop 显示的任务 ID 查找对应日志，无需开启 `debug`。失败收口本身异常且无法完成持久化时，记录独立的 `run.error` 诊断，不表示失败终态已提交；不记录任务正文、模型请求上下文或 API Key。

扩展宿主统一操作记录 `Extension` 日志：受理时为 `INFO extension.host.operation.accepted`，结果收口为 `extension.host.operation.finished`，成功 `INFO`、阻塞 `WARN`、失败 `ERROR`。操作在静态预检前建立，预检失败也保留操作 ID、`failedPhase`、具体阻塞插件和脱敏异常。日志包含来源（页面／命令行／管理接口／自动恢复／卸载）、受理与结束时间、耗时和可取得的 Run／调用定位信息；在途工作按 Run 工具引用与未退出扩展调用记录阻塞详情；普通 Run 不持有扩展引用。阻塞详情最多记录前 16 项并保留总数。宿主故障记录 `ERROR extension.host.fault`，卸载另记录 `extension.remove.started/finished/failed`，覆盖预检前及文件清理阶段的错误。全部启用目标参与统一预检，其他插件不兼容也可能阻塞当前卸载；版本诊断显示具体插件及当前／要求的 Keiko 或 Extension API 版本，HTTP 统一映射 `51032 EXTENSION_API_INCOMPATIBLE`（400）。

扩展静态预检、激活和超时使用 `extension.preflight.failed`、`extension.activation.failed` 记录具体实例与原因；共享子进程在归一化激活错误前通过有界 IPC 保存脱敏原始异常摘要。子进程创建和启动失败记录 `extension.host.process.failed`、`extension.host.start.failed`，握手前最多保留 16 KiB stderr 启动诊断；握手后的扩展日志继续走 IPC，作者消息以脱敏、去控制字符、最多 512 字符的 `logMessage` 保留，其他字段继续采用白名单。状态轮询不重复写操作日志，不采集配置、工具参数、业务正文或凭据，扩展作者须遵守相同诊断约束。上述日志遵循现有 `logging.level`，默认 `info` 即可排查；源码已接入、尚未运行验收，重新构建受影响的 Protocol、Gateway、Gateway Client、Web 并重启 Gateway、刷新页面后生效，不新增配置字段。接口及历史记录语义见[扩展管理](./reference/http/extensions.md#宿主状态和统一操作)。

启动 stderr 在子进程 stdio 全部关闭后以 `extension.host.start.stderr` 记录，避免进程 exit 早于最后一段输出导致遗漏。宿主故障恢复自身失败使用 `extension.host.recovery.failed`。作者日志字段在发送前限制为 8 KiB，超限字段被省略，不将超大日志交给业务 IPC 协议处理。

普通模型请求结束后，以 `INFO` 记录 `TaskRuntime` 的 `model.request_finished`，包含关联标识、整次请求耗时 `requestDurationMs`、首段有效输出耗时 `firstTokenMs`、首段输出后的耗时 `generationDurationMs`、可取得的 `outputTokens` 和结束原因。首段有效输出包括正文、可见推理或工具参数；尚未收到时后两项耗时为 `null`，用量不可得时为 `null`。计时采用单调时钟，在请求结束时冻结，不含结束后的事件落库与工具执行；超时或中止也保留已有观察。取消终态已提交时，迟到的请求统计只记日志，不追加事件。日志不包含正文或工具参数，无法据此补造精确 token 吞吐率。

#### 系统 Trace

内置 OTel SDK 将观察写入 `<dataRoot>/data/telemetry.sqlite`，与 global/Agent 业务库隔离，路径不受 `DB_PATH` 影响。以下可选字段由配置解析器校验，省略时使用默认值，修改后重启 Gateway 生效：

```json
{
  "telemetry": {
    "traces": { "enabled": true, "maxHistoryDays": 7 }
  }
}
```

| 字段 | 默认值 | 校验与生效方式 |
| --- | --- | --- |
| `telemetry.traces.enabled` | `true` | 布尔值；关闭后不产生新观察，仍可查询已有观察与统计，并继续到期清理；统计随样本到期而减少 |
| `telemetry.traces.maxHistoryDays` | `7` | 正安全整数；按每个 Span 首次成功落盘时间保留，不设置数据库大小策略 |

关闭且尚无观测库时，不为查询创建库。现存观测库只校验当前版本 0 的格式，不自动重建旧库。业务实体删除后观察仍按独立时间策略保留，另可通过 `DELETE /v1/system/traces` 清除；格式或存储故障只使观察降级，不阻止业务启动，不删除原文件。

待落盘队列与唯一在途批次共用最多 2048 Span / 8 MiB；每批最多 256，满批或最早待写项等待 1 秒后提交。失败批次丢弃，不自动重试。这些是内部内存常量，不是容量保留策略，也不提供对应配置。OTLP 后续再实现；当前不提供远程配置，不因 `OTEL_EXPORTER_*` 环境变量自动外发。详见 [Trace API](./reference/http/traces.md)。

会话统计统一从独立观测库及待写 Span 读取，`maxHistoryDays` 决定可统计样本的保留范围。清除 Trace 也清除这些统计依据，无有效样本时为 null。

企业微信入站决策日志记录经校验的发送者 `userid`、Peer 类型、处理结果和固定原因，不记录消息正文、群聊 ID、Secret 或原始回调帧；Trace 使用独立的元数据白名单。

## 会话路由

### 会话标题自动生成

新建普通本地会话未指定标题时默认启用自动命名，不新增 `keiko.json` 字段、环境变量或模型选择开关。首个实际输入 Run 提交时保存输入前 40 个 Unicode 码点作为临时标题，提交成功后登记当前进程的内存候选；后台每秒读取候选，串行调用触发 Run 的模型生成一次标题，仅传入首条用户文本（最多 4000 个 Unicode 码点），不包含第一次回答、附件内容、工具内容、档案或记忆。使用 Pi 声明的最低可用思考档位，支持关闭时关闭，不修改正文会话或模型的持久化设置。

自动标题最多 40 个 Unicode 码点，包含空格与标点；独立模型调用超时为 15 秒，输出预算最多 2048 tokens。生成失败或无效输出保留临时标题，不自动重试，也不影响正文 Run；仅发图片保留“图片消息”，只发文件或混排附件用“附件消息”，不读取附件内容命名。手动改名或清空标题会取消已排队或正在生成的候选，迟到结果不覆盖用户操作；已有实际输入的会话清空标题后不再触发命名，首个实际输入前标题为空则按未命名处理。主会话和渠道会话不参与模型命名。只有标题保存在对应 Agent SQLite 的 `sessions` 表；生成状态不持久化，失败、停机后不补做，旧待办也不恢复。代码更新需构建并重启 Gateway 后生效。

Web 对待生成标题不再定时刷新会话列表；首次提交、任务事件触发的快照校准、任务结束、回到页面及主动刷新时按需同步。若标题在最后一次同步后才生成，保留临时标题，直到下次按需刷新；不向已结束 Run 的 SSE 追加事件。

### 历史会话自动清理

session 对象接受以下字段（读取磁盘存量配置时兼容忽略旧版 `mainKey`）；dmScope 的归并规则见下一节：

| 字段 | 默认值 | 约束 |
| --- | --- | --- |
| `dmScope` | main | main / per-channel-peer / per-account-channel-peer。 |
| `historyCleanup.enabled` | true | 布尔值，控制尚未登记删除任务的历史到期发现。 |
| `historyCleanup.retentionDays` | 30 | 正安全整数，仅归档历史按实体 createdAt 起算，expiresAt 动态计算。 |

```json
{
  "session": {
    "historyCleanup": { "enabled": true, "retentionDays": 30 }
  }
}
```

自动清理默认开启，`retentionDays` 必须为正安全整数，缺省为 30。外部渠道会话（包括 `main` 共享私聊会话）被重置后，旧实体转为 archived，按自身 createdAt + retentionDays 动态计算 expiresAt；任务、投递更新和查看历史不延期。active 的当前会话和普通独立本地会话不纳入自动清理，expiresAt 为 null。配置重启 Gateway 后生效，archived 按新保留期计算；关闭后仍继续推进已登记的删除任务。

到期后先持久化全局 session.delete Job，再以本地事务写取消意图并关闭旧队列和结果投递，Session 始终保持 archived，再取消全部未结束任务及待决审批，最后由同一 Job 删除实体、登记消息清理并移除会话目录。等待审批、中断、排队和待投递不会阻止清退。物理执行或发送仍在途时，保持冻结并延后物理删除；不删除工作目录或用户文件。清退按原始 createdAt 计算，已有删除任务的 expiresAt 投影不晚于请求时间，延长保留期不撤销清退。删除由全局 jobs 统一管理；未解决 Job（含 failed/blocked）持续保持冻结，运行中断后按原 Job 显式重试。

后台每小时发现新到期历史，每分钟续做冻结记录，每轮最多推进 50 个候选；启动恢复前先冻结到期历史。生命周期和查询错误见[会话接口](./reference/http/sessions.md)。

### 路由与归并范围

所有会话路由键统一采用固定 6 段格式 `agent:<agentId>:<channel>:<account>:<kind>:<targetId>`。普通“新建会话”创建独立本地会话（`agent:<agentId>:keiko:desktop:local:<routeId>`）。未配置 `session` 时，归入同一 Agent 的外部私信默认不隔离（`dmScope = "main"`），汇入同一共享私聊会话 `agent:<agentId>:shared:shared:direct:shared`。群组和频道按渠道、Peer 与 Agent 独立归并（`agent:<agentId>:<channel>:shared:group:<groupId>`），不受 `dmScope` 影响，也不按账号拆分历史。

根配置可声明 `session.dmScope`。`dmScope` 仅决定外部私聊如何共用历史，不限制授权用户执行会话控制指令。下表比较三种私聊策略：

| 配置值 | 中文名称 | 固定 6 段 SessionKey | 共享边界 |
| --- | --- | --- | --- |
| `main` | 不隔离（默认） | `agent:<id>:shared:shared:direct:shared` | 路由至同一 Agent 的所有外部渠道、机器人账号和用户私信共用同一会话历史。 |
| `per-channel-peer` | 按渠道和用户隔离 | `agent:<id>:<channel>:shared:direct:<peerId>` | 同渠道内相同用户 ID 跨机器人账号延续历史，不同用户隔离。 |
| `per-account-channel-peer` | 按机器人和用户隔离 | `agent:<id>:<channel>:<accountId>:direct:<peerId>` | 不同机器人账号与不同用户的私聊历史均严格独立。 |

这里的“渠道”是 `wecom` 等渠道类型，“机器人账号”是 `channels` 中配置的一份接入实例（账号 ID 保留词 `shared` 不可使用），“用户 ID”是渠道提供的 Peer ID。不同 Agent 始终隔离，群组和频道不受 `dmScope` 影响（跨会话长期知识通过内置 Agent 级文件记忆共享）。

例如企微机器人 A、B 都路由到同一 Agent，且采用相同的 `dmScope`：小王私聊 A、B，小李私聊 A。`main` 下三段私聊共用一份历史；`per-channel-peer` 下小王共用一份、小李独立一份；`per-account-channel-peer` 下三段私聊各自独立。

在已存在的外部会话续聊时，Web 始终展示回答。具备 `chat:write` 和 `channel:reply` 的用户可以额外同步本轮最终回答。隔离私聊或群只有一个有效目标时默认勾选，可取消。`main` 即使只有一位用户也需要手动选择，多个机器人或对端同样每轮单选。点击渠道原消息的“回复”可预选。手动选择或取消同步随草稿保存在当前页面内存中，切回会话时重新校验目标，目标失效时取消同步，提交成功后恢复默认。上例选择“机器人 A · 小王”时，只有小王在 A 的私聊中收到回答。选择群时，群成员可见。目标来自实际收件和现行访问策略，无需新增配置。

账号默认 binding 或精确用户 binding 的 `session.dmScope` 可以覆盖根配置；精确 binding 未声明时直接使用根配置，不继承账号默认 binding。显式的 `main` 也会覆盖根配置。通过渠道配置页或 API 保存的企业微信 binding 在线生效，已接收消息与已有 Run 保留原路由；根 `session` 设置和手工文件修改仍需重启。

三种模式均允许通过现有渠道访问策略授权的用户发送独立 `/clear`、`/new` 或 `/compact`，无需额外开关或二次确认。`/clear` 和 `/new` 开启同一路由的新一代会话、保留旧历史；`main` 下所有共享私聊入口的后续新消息均进入新的共享私聊会话，旧任务与已接收的队列继续绑定旧会话。`/compact` 压缩当前会话上下文，复用队列与单 Session 并发控制。指令带附加内容或引用时按普通输入处理，`/stop` 仍只允许停止来源匹配的任务。

```json
{
  "session": { "dmScope": "per-channel-peer" },
  "bindings": [
    {
      "agentId": "main",
      "match": { "channel": "wecom", "accountId": "corp-bot-1" },
      "session": { "dmScope": "per-account-channel-peer" }
    },
    {
      "agentId": "main",
      "match": { "channel": "wecom", "accountId": "corp-bot-1", "userIds": ["alice"] },
      "session": { "dmScope": "main" }
    }
  ]
}
```

该片段仅展示路由增量，实际使用仍需配置 Agent、渠道账号、访问控制及凭据。`channels` 或账号内不能声明 `session`，纯群组 binding 也不能声明 `session.dmScope`；未知字段、`null` 和无效枚举以 `CHANNEL_CONFIG_INVALID` 拒绝。不同来源共享历史时会相互进入模型上下文；`runtimeKey` 只区分本次执行身份，不隔离已共享的内容。

## 企业微信渠道

全局库登记 `(channel_type, account_id)` 及账号生命周期。移除账号后原 ID 退役，重新接入须用新 ID。企微 `botId` 由配置和凭据管理，`endpoint` 只用于连接。更换 Bot ID 时，Gateway 在候选认证前和提交配置前均检查新旧账号准入。认证并保存成功后绑定迁至新账号 ID。只换 Secret 保留原账号和队列。

Agent 删除任务占用已停用账号时，仍可保存其他账号。渠道配置页会原样保留未编辑的停用账号及其路由。清理完成前，修改、移除或启用占用账号，调整其路由、更换 Bot 或写入及清除 Secret 都会返回 `CHANNEL_ACCOUNT_BUSY`。

Web／Desktop 设置中心的“渠道配置”（`/settings/channels`）当前只提供企业微信，可新增、编辑或移除多个机器人账号，配置 Bot ID、欢迎语、思考摘要、私聊和群聊访问策略、群单独设置、默认及精确智能体路由、私聊会话范围。账号 ID 创建后不可原地修改。页面中私聊访问仅提供“允许所有用户”（新建账号默认）和“仅允许名单中的用户”，群聊访问默认关闭；渠道根和账号开关也需同时启用。

页面允许一次填写账号、路由和 Secret。普通创建或编辑先提交非敏感配置，再独立写入 Secret。更换 Bot 时，新 Secret 随 `replacement` 提交供候选认证。配置保存在 `keiko.json`，凭据保存在 `config/channel-credentials.json`，Secret 只写不读。删除 Secret 后保留账号绑定的 Bot ID。已有收件的账号在启动和更新凭据时都要核对该绑定。绑定缺失或与配置冲突时，Gateway 隔离该账号并拒绝补写或清除 Secret。请恢复原绑定和匹配的配置，或使用新账号 ID 接入机器人。

在线应用只处理受影响账号。换 Bot 的探测或配置保存失败时，旧连接照常工作；提交成功后，先关闭旧账号的新受理、认领和发送，停旧连接并收口待办，再开放新账号。旧连接未退出时新账号保持待生效；提交后候选掉线则按新配置重连。已有 Run 和历史保留。只换 Secret 时先停再连，不触发退役；移除 Secret 后关闭该连接，已接收的输入仍按账号和访问策略处理。

页面每 10 秒刷新当前实例的运行状态，保存后立即刷新一次，状态刷新不会覆盖配置草稿。在线应用表示新设置已装配并按门禁尝试连接，认证结果仍以账号状态为准。文件已保存但在线应用失败时单独提示，允许再次保存配置重试，无需重新输入已保存的 Secret；旧连接未成功释放时不启动同账号新连接。保存按整份 `keiko.json` 修订核验，若其他页面或外部编辑已修改配置，会拒绝覆盖并要求重新加载、合并；Secret 正文单独保存，不参与非敏感配置修订。宿主显式注入 `AppConfig.channels`、`AppConfig.bindings` 或 `AppConfig.channelAdapters` 时仅供查看。手工修改渠道文件以及根 `session`、时区等启动配置仍需重启；渠道在线保存不会热更新这些根设置。不新增 `keiko.json` 字段或环境变量。换 Bot 的请求格式见[渠道 API](./reference/http/channels.md)。

渠道根和账号都设为 `enabled: true` 时才会尝试连接，还须有 botId 和有效凭据。以下为渠道与路由增量，应合入已有模型配置，保留 modelProviders、模型绑定和其他字段：

```json
{
  "version": 1,
  "agents": [
    { "id": "main", "modelId": "openai-main/model-a" },
    { "id": "software-engineer", "modelId": "openai-main/model-a" }
  ],
  "channels": {
    "wecom": {
      "enabled": true,
      "accounts": {
        "corp-bot-1": {
          "enabled": true,
          "botId": "bot_xxx",
          "reasoningDisplay": "summary",
          "dmPolicy": "allowlist",
          "allowFrom": ["zhangsan", "lisi"],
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
    },
    {
      "agentId": "software-engineer",
      "match": {
        "channel": "wecom",
        "accountId": "corp-bot-1",
        "groupIds": ["wr_engineering"]
      }
    }
  ]
}
```

channels.wecom 根只接受 enabled 和必填的 accounts 对象，enabled 缺省为 false。账号 ID 为 1–64 个小写字母、数字、`_`、`-`，首字符须为字母或数字；同一份当前配置中的不同账号不能声明相同的 Bot ID；从配置移除旧账号后，可用另一个账号 ID 接入同一机器人。

账号字段：

| 字段 | 默认值／约束 |
| --- | --- |
| `enabled` | false；根开关和账号开关必须同时为 true。 |
| `botId` | 可省略以保存未完成配置，连接时必填。设置后须为非空字符串，最多 512 个 UTF-8 字节，禁止首尾空白、ASCII 控制字符及占位值 `*`、`...`。停用账号和凭据文件使用相同规则。 |
| `endpoint` | 默认 `wss://openws.work.weixin.qq.com/`；兼容原有传输地址覆盖，仅接受不含凭据、query 或 fragment 的 wss URL。 |
| `welcomeMessage` | 可选欢迎语；非空、无首尾空白，最多 1000 个 UTF-8 字节。省略时使用“我是 Keiko。想了解功能或设置助手，可以发送‘设置一下助手’，也可以直接交代任务。”，只在路由与访问控制通过的进入聊天事件发送。 |
| `reasoningDisplay` | summary；只接受 off/summary。 |
| `dmPolicy` | disabled；只接受 open/allowlist/disabled。 |
| `allowFrom` | 仅在 dmPolicy=allowlist 时可声明，且必须为非空、无重复的用户 ID 数组。 |
| `groupPolicy` | disabled；只接受 open/allowlist/disabled。 |
| `groupAllowFrom` | 仅在 groupPolicy=allowlist 时可声明，且必须为非空、无重复的群 ID 数组。 |
| `groups` | 按群 ID 保存覆盖项，每项只接受 allowFrom/reasoningDisplay；groupPolicy=disabled 时不能配置非空 groups。 |

`groups.<groupId>.allowFrom` 可进一步限制群内发送者，声明时必须为非空、无重复的用户 ID 数组；群策略为 allowlist 时，groups 中的群也必须出现在 groupAllowFrom 中。所有 ID 精确匹配，Keiko 暂不支持 pairing。

`bindings` 中不带 `userIds/groupIds` 的规则是账号默认 Agent；精确用户或群路由分别使用非空、无重复的 `userIds` 或 `groupIds`，二者不能同时出现。绑定选择 Agent，并可覆盖私信 `dmScope`；它不会自动授予访问权限。已启用账号必须具有有效默认路由；停用账号可暂缺默认路由。永久删除智能体会移除其所有默认/精确绑定，并停用这些绑定及其历史收件涉及的已配置账号。Secret 保留，须用户确认路由后显式启用。

match 必须包含 channel=wecom 和已声明的 accountId，同一账号默认规则或同一用户／群的精确规则不能重复。精确规则优先于账号默认规则。当前账号还必须有一条账号默认 binding，且该账号全部 binding 的目标 Agent 都已装配；否则连接即使建立，入站仍按 CHANNEL_ROUTE_INVALID 隔离，不会自动回退 defaultAgentId。

`reasoningDisplay` 控制企业微信回复中的思考摘要，缺省为 `summary`，私聊和群聊均展示模型供应商实际返回的可见思考内容。正式投递时，连接就绪后补读至终态事件，只展示已提交的摘要。补读异常时记录诊断并发送正文。`off` 仅发送正文，跳过正式投递的摘要补读。账号级设置可被 `groups.<groupId>.reasoningDisplay` 覆盖。思考摘要会与正文一起遵守企业微信的字节上限，超限时优先保留正文。

企业微信 Secret 不得写入 `keiko.json`，放在 `<dataRoot>/config/channel-credentials.json`：

```json
{
  "version": 1,
  "channels": {
    "wecom": {
      "corp-bot-1": { "secret": "替换为真实 Secret" }
    }
  }
}
```

完整的账号身份、停用和历史队列行为见[渠道 API](./reference/http/channels.md)。

手工创建渠道凭据时，POSIX 文件权限建议设为 `0600`，父目录设为 `0700`；读取校验要求组用户和其他用户没有任何权限。凭据文件权限、格式或读取异常时，Gateway 启动会向终端和 `<dataRoot>/logs/keiko.log` 输出 `WARN`，包含文件路径；权限异常还会包含当前权限和 `chmod` 修复命令。告警不包含 Secret，也不阻止 Gateway 的其他功能启动，但渠道仍按原有凭据校验规则隔离。修复后可通过渠道配置 API 重新保存配置触发连接重建，或重启 Gateway 后重试连接。

## 凭据与常见错误

以下内容都不能出现在 `keiko.json` 中：`apiKey`、`token`、`secret`、`password`、`credential`、`auth` 等凭据字段。Gateway 会递归检查键名，即使字段位于嵌套对象中也会拒绝加载。

扩展通过后台 `context.secrets` 管理自身凭据；宿主按完整包名限定存储，不提供跨扩展枚举或 Gateway 管理密钥。配置只写输入经 `configure(input, context)` 保存，不进入普通配置或响应；保存后显式 apply 生效，详见下文扩展数据与密钥。

| 文件 | 内容 |
| --- | --- |
| `<dataRoot>/config/gateway-token` | Gateway Bearer Token，由安装命令自动生成。 |
| `<dataRoot>/config/model-credentials.json` | Provider API Key。 |
| `<dataRoot>/mcp.json` | MCP Server 静态配置与凭据（含可选 `oauth.clientSecret`）。 |
| `<dataRoot>/config/mcp-oauth.json` | MCP OAuth 2.1 运行态令牌、DCR 客户端与发现缓存。 |
| `<dataRoot>/config/channel-credentials.json` | 企业微信等消息渠道 Secret。 |

排错时先确认 JSON 合法、字段拼写正确、ID 引用已声明对象，再查看：

```bash
keiko gateway status --json
tail -f ~/.keiko/logs/keiko.log
```

典型问题包括：

- `SETTINGS_INVALID`：JSON 或根结构错误、版本不是 `1`、已知字段类型或取值错误、受管域拒绝的字段、重复 ID 或违规凭据。非服务附加字段本身不触发此错误。
- Agent 引用未配置模型：补充 `modelProviders`、模型凭据和 `providerId/modelId`，或使用 Desktop 模型配置页面完成绑定。
- 渠道无法连接：确认渠道根/账号均已启用、`bindings` 指向已声明 Agent，并且独立凭据文件存在且权限正确。

## Extension 配置

在 `/settings/extensions` 管理安装和分域启停。扩展的安装产物、私有数据和密钥由宿主数据目录管理。[安装流程](./extension-development.md#打包和安装)

```json
{
  "version": 1,
  "extensions": {
    "@keiko-example/keiko-extension-project-tree": {
      "version": "1.0.0",
      "host": { "enabled": true },
      "client": { "enabled": true }
    }
  },
  "agents": [{ "id": "main" }]
}
```

| 字段或位置 | 默认值与校验 | 生效边界 |
| --- | --- | --- |
| `extensions` | 完整 npm 包名对应一个设置对象，缺省空对象 | 安装后显式选择版本并启用 |
| `extensions.<包名>.version` | 必填，已安装的精确 SemVer | Host 重启扩展后生效，Client 目录在保存后同步 |
| `extensions.<包名>.enabled` | `false` 强制关闭两域，`true` 为两域提供启用默认值，缺省默认关闭 | 各域可通过自身开关覆盖启用默认值 |
| `extensions.<包名>.host.enabled` / `client.enabled` | 可选布尔值，缺省跟随整包启用默认值 | 分域生效，纯 Client 包独立运行 |
| `extensions.<包名>.client.artifactDigest` | 可选 SHA-256，由保存启用设置时固定产物 | 同版本安装新摘要后重新保存以更新 Client |
| `extensions.<包名>.configVersion` / `config` | 普通值匹配目标 Schema，按 Schema 填显式默认值。config 缺省空对象 | 新实例读取固定快照 |
| `extensions.<包名>.configurationRevision` | 宿主保存只写输入时生成的不透明 UUID | 用于判断是否需重启扩展 |
| `extensions/<编码包名>/packages/<版本>/<摘要>/` | 已核验的不可变安装树 | 安装、激活及读取公开资源时核验相应摘要 |
| `extensions/<编码包名>/data/` | 首次 Host 使用时建立私有目录 | 跨版本、激活、卸载和同名重装保留 |
| `runtime/extension-host.json` | 进程所有权记录 | 确认子进程退出后清除 |

编码包名使用 `encodeURIComponent(完整包名)`。Client 在管理操作后及文档可见时同步目录，文件手工编辑仍按 Gateway 的配置读取边界生效。历史配置文件中残留的已废弃 `uiComposition` 字段在读取时兼容忽略，不自动回写磁盘，并在下次保存配置时省略。公开 Client 资源仅包含入口可达的安装白名单，目录管理接口要求认证。

配置不兼容仍使用 `EXTENSION_CONFIG_INCOMPATIBLE`（HTTP 数字码 `51031`）。保存或应用失败时，扩展中心显示扩展 ID、目标版本及具体原因：`configVersion` 的当前值与目标 Schema 版本、目标未声明配置，或首个不符合 Schema 的字段路径和规则，例如 `$.endpoint：缺少必填字段（required）`。已记录的配置诊断同时显示在对应扩展条目中；诊断不回显配置值、枚举或常量正文。校验与默认值规则保持不变。

### 扩展数据与密钥

后台 `context` 提供 extensionDirectory、dataDirectory 和 secrets；Web 不取得目录和密钥。普通配置为 `context.configuration` 的固定快照。密钥通过 `context.secrets.get/store/delete` 访问本扩展自己的 `.keiko-secrets.json`，总量 256 KiB；文件 0600、目录 0700，原子替换并同步落盘，拒绝链接。该文件为本地账户权限保护的存储，不承诺系统钥匙串加密。

密钥不得进入 keiko.json、日志、Run、事件或 Web 目录。配置 Schema 的 inputSchema 是封闭的只写字符串输入；保存时独立提交 inputs，由 configure 幂等保存，不执行 activate、不开放业务 API，也不在配置阶段联网。留空省略输入、保留原值。保存先写普通目标与非敏感 configurationRevision；密钥保存失败不回滚普通目标，不自动重试，管理引用保持到实际退出。重启扩展后由新实例读取新值。

宿主不为扩展创建业务表、KV 或事务；业务数据格式、兼容和迁移由作者负责。重建宿主只初始化资源和注册处理器，不自动重放业务。subscriptions 接受 Disposable，按逆序清理；context.signal 和 call.signal 分别绑定实例与单次调用。

### 共享扩展宿主与在线应用

每个 Gateway 按需创建一个后台 Extension Host，多扩展共用进程，受信代码不构成安全沙箱。启动环境只继承系统基础变量，不继承 NODE_OPTIONS 或 Gateway 认证变量。

Host 通过 `restart`（界面「重启扩展」）应用配置。操作先关闭新引用，核对 Run 工具占用，再等待在途调用排空，最多 5 秒。卸载同样检查在途调用和工具引用。已记录的未知结果用于核对原调用。前置检查受阻时保留旧实例。旧宿主使门面失效并在 5 秒内清理，由监督器确认进程退出。随后应用候选配置并激活启动项，按需候选显示为「待触发」。首次静态贡献请求或必需服务依赖可以启动共享进程。[事件和触发规则](./extensions/lifecycle.md#激活事件)

Host 按必需服务顺序激活，最多并发 4 项。同代并发请求共享激活。单项入口预算 2 秒，含依赖与等待的总预算 10 秒，握手预算 5 秒。命令和 RPC 的调用预算为 30 秒，含激活等待。Agent 永久删除及对应 Job 重试预算 15 分钟。执行引用保留至物理退出。类型化 JSON 请求 256 KiB、结果 32 MiB、深度 128。二进制附件单独计量并以私有分片传输。watch 从持久事件或队列快照读取，绑定取消并释放订阅。

进程每秒检查健康，连续 5 秒未响应判故障；5 分钟内前两次故障各等待 1 秒恢复，第三次停止恢复。版本不匹配、所有权不明或必要存储收口失败直接阻塞。自动恢复使用最后接受的配置快照重建宿主，存在在途引用或初始化失败的扩展保持隔离。普通 Run 可继续，已记录的未知结果留在原调用记录中。Gateway 停机禁止恢复，Runtime 与宿主回收并行。Node 使用 fork，SEA 使用同一可执行文件内部入口；POSIX 受管终止，Windows Job guardian 管理进程树。

### 本地扩展手动更新

```sh
keiko extension install ./extension.tgz
keiko extension install 'https://example.com/extension.tgz'
keiko extension list
keiko extension enable @publisher/keiko-extension-name --version 1.0.0
keiko extension restart
keiko extension update @publisher/keiko-extension-name
keiko extension disable @publisher/keiko-extension-name
keiko extension restart
```

来源支持 registry 包名及版本、Gateway 主机上的已构建目录、标准本地 `.tgz` 和 HTTP(S) npm 归档直链。宿主按标准 npm 文件清单归档目录并跳过作者脚本。扩展中心输入框自动识别下载 URL，由 Gateway 主机下载；允许查询参数及 HTTP(S) 重定向，地址无须以 .tgz 结尾，但响应必须是标准 npm tarball，不能是网页或 ZIP。URL 不得内嵌账号密码，直链请求超时为 120 秒，根包沿用 64 MiB 上限。URL 来源随安装记录保存，不新增 keiko.json 配置或改变存储目录；安装后保存目标，Host 通过重启扩展生效。

作者使用普通 pnpm build/pack/publish，用户无需另装 pnpm 或 TypeScript。宿主随包分发标准 npm 解析库，读取 npmrc 的 registry/认证，固定生产依赖并禁用安装脚本、bin links。预检展示兼容性、权限、依赖和摘要；提交使用相同来源及 expectedRevision/expectedDigest，变化后重新审阅；URL 与本地包同版本内容变更也必须重新预检。

CLI 的 list、install、update、enable、disable、uninstall 负责管理，restart 与 host status 负责共享宿主。离线安装、保存和卸载取得同一实例锁，不激活扩展；离线不支持 restart。在线操作退出码 0 成功、1 失败、2 阻塞、3 等待超时。安装/更新不会自动选择新版本或恢复业务。

### 数据格式与存储边界

v5 沿用既有 SQLite 表、列和迁移链。可选 `activationEvents` 随 `extensions.record` 中的包清单保存。旧记录省略事件时使用启动激活。卸载移除当前启用设置和安装树，保留 `data/` 与密钥归属。历史安装中的旧清单可读取，运行需要适配当前契约。会话、项目、Agent、Run 审计、Vault 和浏览器 `keiko.preferences` 中的实例偏好保留。

扩展安装树与私有数据目录统一位于 `<dataRoot>/extensions/`。旧版 `<dataRoot>/data/extensions/` 兼容迁移逻辑已移除，不再读取旧目录或写入迁移标记；Gateway 启动或执行离线 `keiko extension` 管理命令时，在取得实例锁并确认遗留扩展宿主退出后，若 `<dataRoot>/extensions/` 下仍存在遗留的 `.legacy-migrated-v1.json` 标记文件会自动清理。

### Agent 工具与启动

安装只登记包。启用 Host 并「重启扩展」后，所有 Agent 的下一次普通 Run 自动发现已应用的工具，不需要逐个授权。待触发、激活中和已激活的候选提供静态目录；仅启用 Client、失败、被阻塞或停用已生效的 Host 不提供工具。已有 Run 不热切换。查看目录不会激活按需扩展或阻止重启；首次合法调用在审批前占用目标实例，获准后才等待激活，执行器实际退出后释放。

**旧 `agents[].extensionTools` 和 `agentConfig.extensionTools` 无论格式均不执行。** 原 `allow` 不能跳过 Auto，原 `deny` 也不会隐藏工具。以会话当前有效模式为准，未指定时继承 Agent：Auto 逐次审批（包括 `read`），Full 免工具审批，仍检查参数、实例和执行意图。需要全局停用时关闭 Host 并重启扩展。

工具声明只在扩展包中，目录和处理器只在运行时。仅安装或更新包、单独重启、注册、注销、发现、审批和调用工具都不写 `keiko.json`。启停、选版、普通设置保存和卸载仍更新 `extensions.<包名>`。不新增工具配置文件或数据库表。更新源码后需重新构建、重启 Gateway 并刷新 Web；旧宿主可能无法读取含工具声明的安装记录，降级前须核对，不能只停用扩展。

模型侧名称按内置、MCP 与扩展来源映射，最长 64 字符。稳定内部名用于策略、审批及审计。旧 `extension/` 和当前 `ext/` 的未完成扩展调用遵守未知副作用与代际校验，历史已确认事实继续可读。Vault 写入保持逐次审批，`secretBindings` 仅用于受管 MCP。

Client 开放 `sidebar.left.project`、`sidebar.left.project.action`、`sidebar.right.tab` 与 `settings.section`。`sidebar.left.project` 为单值插槽，按 Client 依赖规划加载顺序由后者覆盖前者，无扩展贡献或渲染失败时回退内置项目树。视图和动作绑定当前文档和激活身份。可在 `keiko.activationEvents.client` 中声明首次展开右侧栏或首次进入扩展中心时激活。目录使用 `extension-client/3`，模块使用 `/v1/extension-assets/<编码包名>/<摘要>/<激活键>/*`，客户端为每次加载附上独立的文档激活后缀。每文档最多加载 64 个入口。清理超时或模块预算用尽时刷新文档。更换连接凭据或发现持久实例变化时重建已加载扩展的文档。

## 对话附件

Gateway 用 `chat-attachments`、`sandbox-chat-attachments` 分别声明 Desktop/Web 的普通（含项目）和沙盒消息附件能力。新版共用非空 UTF-8 文本（含 BOM）、静态 PNG/JPEG/WebP、PDF 和 Excel（`.xlsx`、`.xls`）准入。可以不选工作目录或只发附件，普通及项目会话的计划模式也可用。客户端读取 `GET /v1/attachments/limits` 中对应模式的限额；仅在 `file.documentMimeTypes` 声明时提示支持文档。旧服务仍沿用各自限制，只声明 `chat-images` 时仅走旧图片视图 `limits`。

- 限制由 Gateway 固定声明，不新增 `keiko.json` 字段：每条最多 8 件、单件 10 MiB、合计 20 MiB，其中图片最多 4 张、单张 2500 万像素。正文和引用不占附件预算。按实际字节验证类型；文件需要支持工具调用的模型，只有图片需要视觉。
- PDF/Excel 由随 Gateway 交付的受限解析器按页或行列读取。普通会话不依赖 Python 或沙盒；文档原件不会自动转交模型供应商，只返回工具请求的片段。不做 OCR、不执行宏或公式、不追外部链接；解析器缺失时不声明或接收文档。
- 草稿仅在当前页面，发送时才上传。副本写入 `<dataRoot>/agents/<agentId>/sessions/<sessionId>/attachments/`，不写入项目；沙盒数据文件只在正式送达后提供给本会话的 Python。暂存 1 小时，未受理不能下载或给模型读取；服务同时处理最多 8 件上传，每个会话最多保留 64 件有效待受理暂存项，不计入历史。入队或直发受理同事务转为 `ready`。回执未知按原方式和键核实；失败重试复用同会话有效 ID。
- 只有本会话有效正式用户消息可以授权模型按 ID 读取文件。取消排队或编辑移除后，仅当没有正式历史、可重试或在途输入及其他依赖时才转 `deleting`。每分钟有界维护，过期暂存和删除失败项重启后继续清理。不按年龄删除已受理历史，停止或回答失败不删除附件。旧记录、独立资源和工具产物不受聊天回收影响；会话删除沿用整目录清理。
- 普通、项目和沙盒均不限制会话历史文件数或合计容量。宿主检查写入目标卷的实际可用空间，写入或提交期间磁盘耗尽、触及系统配额时返回 `ATTACHMENT_STORAGE_FULL`。未完成批次撤销，不覆盖已有文件，不自行删除历史；释放空间后重试。
- Pi 原生图片使用 `keikoAttachments` v1 恢复清单，继续禁用隐式缩放。只有实际图片需要原生图片槽位；文件和图片在消息中共用有序 `attachments`。文件名及内容不授予目录访问、指令执行或记忆写入权限。

普通对话、项目对话、沙盒和允许 Web 续聊的渠道会话共用图片输入。按会话指定模型或 Agent 默认模型判定，配置中的 `vision` 标签映射到 Pi 的 `image` 输入能力。不支持时 Web 在加图时提示并保留草稿，企微直接向原单聊或群聊提示而不下载；服务端使用 `MODEL_IMAGE_UNSUPPORTED`，模型不可用则使用 `MODEL_NOT_FOUND`。不自动换模型或忽略图片；切换模型后，若有效 Pi 上下文仍有图片，推理前仍会检查能力。

企微单聊和群聊支持纯图片和图文，使用相同的文件限制；不读取引用图片或正文 URL，不新增机器人回图。默认 `dmScope: main` 下，同一 Agent 的不同私聊来源共享图文上下文，需隔离时使用既有 `per-channel-peer` 或 `per-account-channel-peer`。扩展上传仍限本地会话，GIF、SVG、HEIC 及用户提交的远程 URL 仍不支持。

附件按 Session 登记，Run 与初始用户消息统一读取原始输入正文中的附件清单，`runs` 不保存附件副本。升级不迁移或回填历史：已送达、已受理入队的旧清单保留；只改正文可沿用，换序、增减附件或新消息按新规则。需更新 Gateway 并重启服务，刷新 Web 或重开 Desktop；模型绑定对新 Run 生效，恢复按既有规则校验。接收新版文档后不要直接回退到不支持该附件契约的旧运行时。见[对话附件 API](./reference/http/attachments.md)。

## 数据备份与恢复

在「设置 → 数据备份」选择导出范围，默认选中「全部数据」。初始化新实例时，可以勾选提供商、插件、全局 Skill 和 MCP 服务中的任意组合。

- **全部数据**包含 `keiko.json`、`mcp.json`、`config/`（含模型/渠道凭据、Vault 根配置与 `gateway-token`）、全局库（兼容 `DB_PATH`）、全部 Agent 库及档案/记忆/附件/计划/专属 Skill、观测库、`data/pi/`、`extensions/`（包产物与扩展私有数据）、`workspace/` 及外部 `~/.agents/skills/`（含 `.skill-lock.json`）；排除 `runtime/`、`logs/`、`cache/`、`data/skill-bundles/`、`worktrees/` 与旧 `service*/`。
- **按项导出**包含所选配置和资源。提供商包括模型及参数，默认模型在目标缺省且可解析时迁移。插件包括可核验的已安装包与普通配置。全局 Skill 来自 `~/.agents/skills/`，附带相应锁记录。MCP 服务保留连接定义和凭据字段名。目标实例的 API Key、插件密钥与 MCP 凭据在对应设置页补填，新导入的插件与 MCP 服务可按需启用。
- **格式与加密**。全量归档使用 v1，按项归档使用 v2，需使用支持按项恢复的 Gateway。两种归档均可设置 8–1024 字符的口令，启用 Argon2id 派生密钥与 AES-256-GCM 分块加密。未加密归档封装 `tar.gz`。全量导出通过 SQLite 在线 `.backup()` 获取快照。导出跳过的文件或资产见 `manifest.json.warnings`。
- **上传与预检**。上传分片暂存于 `<dataRoot>/cache/backups/`（15 分钟 TTL），预检内容存于 `<dataRoot>/runtime/backup-restore/<restoreId>/staged/`。确认后写入 `<dataRoot>/runtime/pending-restore.json`，可在重启前撤销。重启后的结果存于 `<dataRoot>/runtime/last-restore-result.json`。
- **全量恢复**在获取实例锁后切换数据库和目录。默认保留目标的 `config/gateway-token`。原数据保留在 `<dataRoot>/runtime/restore-rollback/<restoreId>/`，原全局 Skill 保留在 `~/.agents/.keiko-restore-rollback-<restoreId>/`。
- **按项恢复**在预检显示导出范围、预计新增和同名冲突。重启获取实例锁后再次核对，同名项以目标为准。插件安装记录写入目标全局库的 `extensions` 表，Skill 文件按名称加入全局目录，更换前的配置保存在该次恢复的回滚目录中。

[数据备份 API](./reference/http/backups.md)
