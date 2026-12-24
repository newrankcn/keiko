# 构建与发布

状态：通用业务构建、完整服务包装配、新安装脚本及 CLI/受管服务页面事务更新已接入源码。用户已生成 0.2.0-alpha.13 六包及格式 5 记录；六包、固定生产输入及运行时/装配器身份已只读核验，尚无本地服务或桌面完整包。Linux 装配失败后的资源筛选修复尚未实跑验收。Swift/AppKit、Windows WinForms 宿主、独立桌面打包和完整应用更新事务已接源码，静态检查不代表安装或运行验收通过。

## 构建边界

| 环节 | 命令与输出 | 宿主和目标 |
| --- | --- | --- |
| 工作区源码编译 | `pnpm build:source`，更新工作区 dist | 不安装依赖、不生成发行记录 |
| 通用业务构建 | `pnpm build`，读取代码版本，生成六个 npm 归档、依赖快照和冻结生产输入 | Linux glibc、macOS 或 Windows，均支持 x64 / arm64 宿主；不生成任何平台运行包，不调用 Mac/Windows 工具链 |
| 目标服务包装配 | `pnpm release:service --target linux-x64`，从固定输入生成完整服务包并整理 OSS 目录 | 按需选择目标；不重新编译业务代码，不执行异平台程序 |
| 业务构建加目标装配 | `pnpm build --target linux-x64` | 等价于依次完成上述两个阶段 |
| 桌面构建 | `pnpm release:desktop --target <目标>`，读取代码中的应用版本，生成 APP/DMG/更新 ZIP 或 Windows EXE | 在对应操作系统自动补齐所选服务包；已有完整服务目标校验后复用，桌面成品每次重新打包，不重新编译业务代码、不上传；尚未打包验收 |
| 可选 npm 发布 | `pnpm run deploy`，读取六包固定归档 | 不属于 Tag 触发的 GitHub/OSS Release；仅在单独明确要求发布 npm 包时执行 |
| 独立通用安装脚本导出 | `pnpm release:installers` | 只复制新版脚本到 `release/`，不要求服务构建记录、不联网、不上传 |
| 本地 OSS 重新导出 | `pnpm release:export:oss` | 只整理记录中的已完成服务包，不构建、不联网、不上传 |

“通用”指业务 JS/Web 与 npm 归档。Node、SQLite、esbuild、rg 仍按目标平台与 CPU 组合，不存在通用跨平台二进制。本地脚本的完整服务包支持 darwin/linux/win32 的 x64、arm64；Linux 运行范围仍为 glibc，桌面发行消费固定业务产物及快照，与服务发版独立。当前 GitHub Actions 自动发布工作流（`.github/workflows/release.yml`）已收口为仅构建并发布 Linux 完整服务包（`linux-x64`、`linux-arm64`），不再触发 macOS / Windows 服务包或桌面安装包构建；本地发布脚本与 `apps/desktop` 源码仍保留多平台能力。发布时以附注标签正文作为 GitHub Release 说明（GitHub 自动生成说明不含标签正文；标签缺失或为轻量标签时回退到自动生成），并在末尾追加目标提交历史内的比较链接：稳定版对比上一个稳定版，预发布对比版本序前一个标签。

## 分支与发布节奏

仓库采用精简双分支模型（`main` 稳定主干 + `dev` 唯一集成分支），不再维护独立的 `alpha` 常驻分支：

| 分支 | 定位 | 合入方式 | 发版与 Tag 边界 |
| --- | --- | --- | --- |
| `main` | 稳定主干，对应最新正式版 | 仅接受 `dev` 合入或 `hotfix/*` | 仅发布正式版（`vX.Y.Z` → `stable` 通道） |
| `dev` | 唯一日常集成与预发布主干 | 接受 `feat/*` / `fix/*` 及 `main` 回合 | 仅发布预发布版（`vX.Y.Z-alpha.N` 等 → 对应预发布通道） |
| `feat/*`、`fix/*` | 从 `dev` 切出的短生命周期分支 | **Squash & Merge** 回 `dev`，合完即删 | 严禁修改包版本号或打发布 tag |
| `hotfix/*` / `release/0.x` | 线上稳定版紧急修复（常规从 `main` 切出；若 `main` 暂含未发版改动可从稳定 tag 切 `release/0.x`） | 稳定发布后立即普通 Merge 回 `dev` | 仅发布稳定补丁版（`vX.Y.(Z+1)`） |

关键约束：

1. **禁止对 `dev` → `main` 使用 Squash & Merge 或 Rebase**：发布正式版时须采用普通 Merge（Create a merge commit）或 Fast-Forward，并在正式版打 tag 后将 `main`（含正式版本号提交）普通 Merge 回 `dev`，避免两条常驻分支历史双向分叉。
2. **先推分支、再推 Tag**：`.github/workflows/release.yml` 在触发正式发布（推送 `v*` tag 或手动勾选 `publish=true`）时会校验提交归属——`stable` 须可达自 `origin/main`（或 `origin/release/*`），预发布通道须可达自 `origin/dev`；`workflow_dispatch` 且 `publish=false` 的干跑不受此限制，可在任意分支试跑构建。
3. **CI 门禁覆盖双主干**：`.github/workflows/ci.yml` 同时校验 `main` 与 `dev` 的 `push` 和 `pull_request`。

## 准备版本和依赖

仓库固定 Node.js >= 24.18.0、pnpm 11.10.0，只维护 pnpm-lock.yaml。本次新增构建脚本依赖 yaml@2.9.0，已同步根清单和锁文件，实际依赖安装须明确执行。

项目根 `.npmrc` 可缺省。构建和 npm 发布通过 `pnpm config get registry` 读取当前目录的有效依赖源，配置合并与认证均遵循 pnpm；流水线可沿用已注入的环境或用户级配置，无需为构建单独恢复项目 `.npmrc`。源码快照的有效源须与本次构建一致；构建记录和冻结生产输入只保存不含凭据的 registry 地址，不复制流水线认证配置。

以下以项目版本 0.2.0-alpha.12 为例，维护者只在 `version:set` 时指定完整版本，后续命令直接读取代码：

```sh
pnpm version:set 0.2.0-alpha.12
pnpm install --lockfile-only --ignore-scripts
pnpm install --frozen-lockfile --optimistic-repeat-install=false
pnpm build
```

`version:set` 同步根 `package.json` 与 `@keiko/protocol`、`@keiko/workspace`、`@keiko/mcp-runtime`、`@keiko/extension-runtime`、`@keiko/pi-runtime`、`keiko` 六个业务包，不再修改旧 native 包；也可直接修改根 `package.json` 的 `version` 后执行 `pnpm version:sync` 同步六个业务包。`@keiko/extension-api` 独立版本，gateway-client/Web 为内部构建依赖。业务构建、桌面打包和发布说明预览统一读取根 `package.json` 的版本，并校验六包名称、版本及公开属性；不再接受位置版本参数。npm 发布要求代码版本与固定构建记录一致，不一致时先重新构建。服务装配和 OSS 导出继续消费冻结记录中的版本，避免混入当前源码。构建和发布均不回写版本、锁文件、Changelog 或 Git 标签；只编译源码使用 `pnpm build:source`。

版本必须是完整 SemVer，拒绝 patch 等增量、v 前缀、前导零和 +metadata。稳定 npm tag 为 latest，OSS 渠道为 stable；预发布使用 alpha、beta、rc 等首段，纯数字首段使用 next。

默认从当前工作区复制源码（包括未提交修改和未忽略新文件），不要求创建提交或标签。严格标签构建保留如下入口，要求干净工作区、HEAD 与有效附注标签一致：

```sh
pnpm release:notes
pnpm build --from-tag
```

附注标签的发布说明只注入临时主包，工作区构建移除旧说明。构建记录同时保存参考 commit、实际源码树 SHA-256、业务归档集合摘要、依赖快照与装配器身份；复制期间应避免继续修改源码。

允许使用相同完整版本重新构建，不再读写 `.keiko-release/identities/<版本>.json`，已有身份文件无需清理。输入未变时保留已完成服务目标记录；源码、业务归档、快照、运行环境或装配器身份变化时，以新构建替换六包和冻结输入，并清空构建记录中的旧服务目标，后续按需重新装配。未选择的本地目标目录保留，各目标以自身清单记录实际来源和摘要。

## 通用业务构建与依赖快照

业务构建在临时源码副本中按原锁文件冻结安装依赖，再拓扑编译 Gateway/Web 及其依赖，只归档六个业务包。通用阶段仅需 Git、tar、Node/pnpm 及依赖源访问权限，不检查 swiftc、codesign、LLVM，也不调用 SEA 打包。`keiko` 归档包括 `bin.keiko = ./dist/cli.js`、库入口、Web、技能与迁移资源。Gateway 构建还使用锁定的 esbuild 生成仅依赖 Node 内置模块的 `dist/update-worker.mjs`，供完整包的独立更新和卸载任务使用。

Windows 可直接在 PowerShell 中执行 `pnpm build`；归档使用系统自带的 `tar.exe`（bsdtar），macOS 同样使用系统 bsdtar，Linux 使用 GNU tar。Windows 通用业务构建与 tar 参数适配已接入源码，尚未在 Windows 实跑验收；附带 `--target` 时仍只允许 Windows 服务目标，启动器优先复用已装 MSVC C++ 工具，缺少时回退 LLVM。

从同一锁定图导出 Gateway 生产闭包，保留精确版本、来源/SRI、依赖边、peer 解析身份、optional 与 os/cpu/libc 条件。npm 自带的 bundledDependencies 由父归档摘要固定。生产输入从本地六包归档恢复，去掉开发依赖与生命周期脚本，派生生产锁文件不作为第二份源码锁文件维护，也不进入 OSS。

完整服务包装配在构建端执行标准 pnpm 的 `--prod --frozen-lockfile --ignore-scripts`，安装全部支持目标的已锁定 optional 资源，再按目标条件选择。实际依赖身份与边必须符合快照，缺包拒绝；SQLite/esbuild 和 Pi TUI 助手只保留目标平台与架构的原生文件，检查 ELF/Mach-O/PE 头以拒绝宿主二进制混入另一目标。Pi TUI 在同一个 npm 包中携带多平台文件，不能仅依据包级 os/cpu 声明筛选。普通 npm 安装使用发布声明独立解析。装配完整包时仅对已审计版本裁剪开发资源，保留扩展模块解析所需的 TypeScript API 和随包 npm 的帮助资源。

完整服务包的客户端只需下载、校验与解压最终包；不在客户端执行冻结安装，不单独交付 Node、rg、快照或第三方依赖散包。

## 按目标装配完整服务包

完成通用业务构建后：

```sh
pnpm release:service --target linux-x64
pnpm release:service --target linux-arm64
```

也可一次选择若干目标，或明确选择全部服务目标：

```sh
pnpm release:service --target linux-x64 --target linux-arm64
pnpm release:service --all
```

首次构建时直接附带目标：

```sh
pnpm build --target linux-x64
```

没有隐式本机目标，也不会默认打包六个平台。Linux AMD64 可以准备 Linux/macOS/Windows 服务资源；macOS 服务包不含 APP 或应用注册助手。Windows 宿主优先从既有 VS 环境或 VS 安装器自带的 `vswhere` 发现所选目标架构的 MSVC C++ 工具及标准头文件；仅在子进程调用 `vcvarsall.bat`，不要求修改系统 PATH，MSVC 显式以 UTF-8 读取 C 源码。缺少完整 MSVC 时回退 PATH 中的 clang、llvm-dlltool、lld-link；Linux/macOS 交叉装配 Windows 目标仍使用这些 LLVM 工具，Linux 提取 Windows 官方 ZIP 另需 unzip。所选目标逐架构预检，完整 ZIP 由构建脚本写入，不依赖 Windows 桌面安装器。Windows 宿主只装配 Windows 服务目标，Unix 包由 Unix 宿主保留执行权限。上述均为源码边界，实际平台支持仍待核验。

固定运行时为 Node 24.21.0、rg 15.1.0，官方归档及 SHA-256 随源码固定。只按所选目标下载和校验，不执行目标程序，不注入 SEA，不自动签名或公证；服务清单明确标记未签名。Windows 服务包携带隐藏控制台和 Job Object 托管组件，组件源码来自固定业务归档，不读取另一版本的工作区源码。

补充目标使用当前构建记录中的业务归档和依赖快照，由当前脚本及 Node/rg 定义装配，不重新解析 latest。允许替换相同版本的本地服务目标；选中目标全部完成后一起提交完整包与构建记录，再自动整理对应 OSS 子树和渠道文件。替换失败时恢复本批旧内容，其他版本和目标保留。

修改装配脚本或 Node/rg 定义后，含 `dist/update-worker.mjs` 的固定业务归档可继续用于 `pnpm release:service --target <平台-架构>`。首次纳入该文件时先重新生成通用业务归档。构建记录中的运行环境与装配器摘要仅保留业务构建时的溯源信息；装配不比较这些历史摘要，仍核验业务归档、冻结输入、依赖快照和目标二进制，实际随附的 Node/rg 身份写入对应目标清单。

## 产物目录

```text
.keiko-release/
  release.json                       # 格式 5：六包、来源、快照、运行环境/装配器身份及已完成服务目标
  packages/                          # 六个 npm .tgz，deploy 的固定输入
  production/
    dependency-snapshot.json
    input.tar.gz                     # 构建端冻结装配输入，不分发到 OSS
  bundles/<版本>/<目标>/             # 内部保留完整包、manifest.json、SHA256SUMS
  deployments.jsonl                  # npm 发布与续发记录
release/
  install.sh                       # 独立新格式安装器
  install.ps1
  <目标>/                          # darwin-arm64 / win32-x64 / linux-x64 等
    channels/
      <渠道>.json                  # service / desktop 分别指向推荐版本
    <版本>/
      keiko-<版本>-<目标>.tar.gz    # 完整服务包，Windows 为 .zip
      Keiko-<版本>-<目标>.dmg      # macOS 首次安装
      Keiko-<版本>-<目标>.zip      # macOS 完整应用更新
      Keiko-<版本>-<目标>-setup.exe # Windows 安装与更新
      manifest.json               # 同平台、同版本的 service / desktop 条目
      SHA256SUMS                  # 本目录全部发行包及 manifest 的摘要
```

上表列出不同平台的产物类型，实际只输出该平台已完成的包；Linux 仅有服务包。`release/` 内的相对路径可直接镜像到兼容静态 HTTPS 根，例如 `linux-x64/<版本>/<文件>` 对应 `<静态根>/linux-x64/<版本>/<文件>`。官方提供两个预置发行源：默认源为 GitHub Releases（`https://github.com/newrankcn/keiko/releases/`），通过 `pnpm run release:export:github` 可将本地已构建平台的版本清单与产物按扁平命名整理到 `v<版本>` Release（`manifest-<目标>.json`、`SHA256SUMS-<目标>`、完整归档），并将渠道指针（`channel-<目标>-<渠道>.json`）与通用安装脚本（`install.sh` / `install.ps1`）整理至滚动维护的 `channels` Release；国内镜像源 `newrankcn` 位于阿里云 OSS（`https://niop-github-obj.newrank.cn/keiko/releases/`），通过 `pnpm run release:stage:oss` 校验并整理为 `immutable/`（不可变版本产物、`manifest.json`、`SHA256SUMS`）与 `channels/`（与远端合并后的渠道指针）两阶段目录，安装脚本统一由 GitHub Releases 分发（通过 `--source newrankcn` / `-Source newrankcn` 切换至国内 OSS 镜像下载安装包）。在自动发布流水线 `.github/workflows/release.yml` 中，当前仅构建并发布 Linux 目标（`linux-x64`、`linux-arm64`）：仅拉取和更新本通道的 Linux 渠道指针，稳定版在 GitHub Releases 同步 `install.sh`（不向 OSS 同步安装脚本），不触碰远端已有的其他平台渠道文件。在 GitHub 仓库配置 `ALIYUN_OSS_ACCESS_KEY_ID`、`ALIYUN_OSS_ACCESS_KEY_SECRET`、`ALIYUN_OSS_BUCKET`、`ALIYUN_OSS_REGION`（及可选 `ALIYUN_OSS_ENDPOINT`；若为 Bucket 开启了阿里云 OSS 传输加速，推荐将 `ALIYUN_OSS_ENDPOINT` 设为 `oss-accelerate.aliyuncs.com` 或 `oss-accelerate-overseas.aliyuncs.com` 以提升海外 Runner 上传速度）Secrets 后，`.github/workflows/release.yml` 会使用阿里云官方 `ossutil` v2 自动按“先 `immutable`（`--acl public-read`，`Cache-Control: public, max-age=31536000, immutable`）、后 `channels`（`--acl public-read`，`Cache-Control: no-cache`）”顺序将上述 Linux 资产同步至 `oss://<bucket>/keiko/releases/`（启用分片并发、长超时与 checkpoint 断点续传重试）；未配置 Secrets 时自动跳过同步。新版脚本由 `scripts/distribution/` 独立导出到根下 `install.sh` / `install.ps1`，不在版本目录复制；不导出旧 registry 格式脚本。

平台渠道统一为 `<目标>/channels/<渠道>.json`，`schemaVersion: 2`，包含 target、channel 及可选 service / desktop 节点；两者分别保存 serviceVersion、可选 appVersion 及 manifest 的 path / sha256，可指向不同版本。同平台同版本使用一个 `<目标>/<版本>/manifest.json`，格式 2，包含 target、version 及可选 service / desktop 产品条目；条目沿用格式 1 的完整身份、产物、签名与许可字段，只有实际生成的产品才写入。

例如 `darwin-arm64/channels/alpha.json`（摘要为占位说明）：

```json
{
  "schemaVersion": 2,
  "target": "darwin-arm64",
  "channel": "alpha",
  "service": {
    "serviceVersion": "0.2.0-alpha.20",
    "manifest": {
      "path": "darwin-arm64/0.2.0-alpha.20/manifest.json",
      "sha256": "<统一清单文件的 SHA-256>"
    }
  },
  "desktop": {
    "appVersion": "0.2.0-alpha.20",
    "serviceVersion": "0.2.0-alpha.20",
    "manifest": {
      "path": "darwin-arm64/0.2.0-alpha.20/manifest.json",
      "sha256": "<同一份统一清单文件的 SHA-256>"
    }
  }
}
```

目录规则变更同时影响清单、渠道指针、安装脚本及包内更新客户端。旧格式完整包不能只搬移目录或通过重新导出来转换，须重新业务构建、装配及桌面打包，并重新导出安装脚本。已有生成目录和远端旧入口不自动迁移或删除；仍需服务旧客户端时保留其原格式入口。内部 `.keiko-release/bundles/<版本>/<目标>/` 仍保存单服务产品清单，构建记录中的 manifestSha256 是该内部清单摘要，不等于导出后统一清单的摘要。

完整包内容为 `runtime/`（Node 与许可）、`app/`（Gateway、Web、生产依赖、内置技能、迁移资源、rg）、`bin/`（CLI/npm/npx 及 Windows 托管器）、`dependency-snapshot.json`、`production-closure.json`、`keiko-service.json`。包内文件描述覆盖内容、大小、权限与摘要，不列入自身以避免循环摘要。

外部 manifest 的产品条目分别绑定来源、业务集合、依赖快照、目标、Node/rg、控制协议及完整包身份；SHA256SUMS 汇总同目录全部发行包和统一 manifest，不包含自身。渠道节点固定整个 manifest 文件的路径与 SHA-256，不代替版本清单。所有路径不含本机绝对路径或凭据。

服务导出与桌面打包只替换当前产品，校验并保留同平台同版本的另一产品，重新汇总清单和 SHA256SUMS；版本目录与受影响渠道一起提交，失败恢复旧内容。统一清单摘要变化时，刷新本平台所有引用该清单的本地渠道节点，不推进另一产品的版本；其他平台独立，不需要跨机器汇总。

## 本地验证入口

完整包解压到独立、固定程序目录后，通过随附入口验证；不要把程序目录放进业务数据根：

```sh
/绝对路径/程序目录/bin/keiko --version
/绝对路径/程序目录/bin/keiko gateway run --data-root /绝对路径/独立验收数据 --port 16371
```

Windows 对应 `bin\keiko.cmd`。运行前校验随附 Node、包内文件与快照，再固定 rg 绝对路径；损坏时明确要求修复完整包，不回退 PATH 或在线补装。子进程 PATH 顺序为随附 Node 目录、包内 bin、现有绝对 PATH 项，npm/npx 命令也使用随附 Node。

服务注册使用现有 `gateway install`，固化 Node/JS 入口、数据根和凭据文件的绝对路径；macOS 不再登记服务包为桌面 APP，Windows 使用包内托管器。旧安装应先按原方式停止并解除服务注册后手动重装，默认保留业务数据，禁止把新服务包原地覆盖到旧安装。

新版 OSS `keiko update`、`scripts/distribution/install.sh` / `install.ps1` 与受管版本目录事务已接入源码，尚未实际安装验收；新包不能通过旧 `scripts/install.sh` / `install.ps1` 安装。普通 npm/源码可显式执行 `keiko gateway prepare` 检查 Node/SQLite/rg，并在必要时准备固定上游 rg；`gateway install` 复用该步骤，`gateway run` 只预检不下载。完整包只校验随附资源。Node 或生产依赖不完整时要求重新准备环境，不通过工具准备命令升级 Node 或重新解析依赖。该资源流程已接入源码，尚未运行验收。

## OSS 本地导出

新版独立安装脚本只使用 OSS/HTTPS 下载源，默认匿名访问；受限源仅接受显式 `KEIKO_REGISTRY_AUTH`，不读取 `.npmrc` 或 npm 认证环境变量。修改脚本后重新执行 `pnpm release:installers` 即可更新本地两个安装入口，无需重打完整服务包；实际上传仍须单独授权。

目标装配成功已自动整理 `release/`。需要从完成记录重新整理时：

```sh
pnpm release:export:oss
```

仅有业务六包而无已完成服务目标时会明确报错；不因此自动构建或发布。旧十二包格式 3/4 记录不能按格式 5 导出或续发，请重新构建。导出会替换当前记录对应的本地目标目录及渠道文件，保留其他版本和目标；目录、归档和渠道先本地核验，再由外部系统负责实际上传。本仓库不编排流水线、汇总跨平台任务或实现上传续发。

### 上传与下载配置

上传需要单独授权。每台构建机只上传自己负责的 `<目标>/` 子树；同平台的服务和桌面打包共用本地交付目录。先完成该版本的产品汇总，再上传全部包、统一清单及摘要，确认可取得后最后上传受影响的平台渠道文件；服务与桌面通过文件内独立节点推进版本。发布后的版本对象使用 immutable 缓存，渠道指针使用 no-cache。同版本补充另一产品或重新打包会改变整份清单摘要，须更新所有引用它的渠道、处理旧缓存；已查看候选需重新检查更新。新格式链尚未运行验收，生成文件不表示已上线或可通过旧客户端更新。

## 独立桌面打包

源码工程位于 `apps/desktop/`：macOS 使用 Swift/AppKit 菜单栏，Windows 使用 WinForms 托盘、自包含 .NET 应用；不携带 Chromium。原生宿主通过随附 CLI 的私有入口取得启动上下文并启动独立 guardian，不导入 Gateway 源码。当前 macOS Swift 静态类型检查通过；尚未生成或运行 APP/DMG，当前机器无 .NET SDK，Windows 代码及 Inno Setup 脚本尚未编译验收。

应用与托盘图标保存在 `apps/desktop/assets/`，`source/` 保留原始 PNG，macOS 标准 `Keiko.iconset/` 和 Windows `png/` 保留各尺寸 PNG，派生 ICNS/ICO 用于实际打包；打包不额外安装图片处理工具。macOS 将 ICNS 与普通/Retina 菜单栏 PNG 从私有源码快照复制到 APP Resources，以 `CFBundleIconFile` 声明应用图标，菜单栏按模板图适配主题；Windows 将彩色 ICO 编入 EXE 并用于安装器，黑白托盘 ICO 内嵌到宿主程序集并随任务栏主题切换。图标受桌面源码摘要及最终签名/文件清单覆盖；本次图标接入尚未构建或运行验收。

桌面构建须先完成 `pnpm build`，准备 `.keiko-release/release.json`、六包及固定生产快照/输入；可将 `.keiko-release/` 转交对应原生构建机，记录中已有的服务目标及其 `bundles/` 一并保留。随后直接执行 `pnpm release:desktop --target <目标>`，应用版本读取当前代码清单，随附服务版本来自固定构建记录，二者必须一致；不一致时在装配和打包前报错，须先重新执行 `pnpm build`。无需单独执行 `release:service`：所选服务目标尚无记录或清单/归档/摘要文件缺失时，在同一发行锁内自动装配该目标并整理本地服务交付目录；已有完整服务目标核验后复用，内容损坏或身份不符时明确报错。桌面目标每次重新打包，允许替换同版本本地成品。自动装配仍从固定生产输入冻结安装依赖，不重新编译业务代码或解析新的依赖版本。嵌入的服务包必须包含桌面上下文、`__desktop-console`、浏览器授权路由及其服务端注册入口；缺少时拒绝打包，不能用新宿主搭配没有自动连接能力的旧业务归档。`pnpm build:source` 只编译源码，不更新 `.keiko-release/` 固定输入。

macOS 例子（应用版本只读代码，不修改业务版本）：

```sh
pnpm release:desktop --target darwin-arm64
pnpm release:desktop --target darwin-x64
```

需要 Xcode Command Line Tools 的 swiftc、codesign、hdiutil、xcrun。最低 macOS 版本按随附 Node 的 Mach-O 声明与宿主要求取较高值。默认只有 ad-hoc 签名，清单明确为 unsigned；正式分发同时提供：

```sh
pnpm release:desktop --target darwin-arm64 \
  --sign-identity 'Developer ID Application: <真实身份>' \
  --notary-profile '<已配置的 Keychain profile>'
```

先签 Node/原生模块并重建包内文件摘要，再签 APP、提交公证及装订，最后生成完整 ZIP 和 DMG 并公证 DMG。脚本对最终 ZIP 实际解压往返，比较文件内容/执行位，并重新核验解出 APP 和 DMG 输入副本的签名；正式签名产物额外核验 APP/DMG 公证票据，最终 DMG 检查映像完整性，失败不提交发行目录。身份与凭据须事先准备，命令不会创建证书或保存密码。DMG 内含 Keiko.app 与 Applications 链接；ZIP 用于独立协调器的完整应用更新，尚未实际运行验收。

Windows 例子：

```powershell
pnpm release:desktop --target win32-x64
pnpm release:desktop --target win32-arm64
```

自动补齐 Windows 服务包时，优先自动发现已装的 MSVC C++ 工具及标准头文件，缺少时回退 PATH 中的 `clang`、`llvm-dlltool`、`lld-link`；已有完整服务目标可直接复用。macOS 同样自动补齐 `darwin-*` 服务包。Linux 当前只提供 `release:service` 的 `.tar.gz` 完整服务包与 Shell 安装器，未提供 Linux 桌面包、DEB 或 RPM。

构建机需要 .NET 10.0 或更高版本的正式版 SDK，以及 Inno Setup 6 的 ISCC.exe；可用 `--iscc <绝对路径>` 选择安装器编译器。`apps/desktop/windows/global.json` 以首个 10.0 正式版 SDK `10.0.100` 为最低基线，通过 `latestMajor` 选择已安装且不低于该基线的最高正式版 SDK，允许跨主/次版本（例如 11.x），不接受预览版；规则见[微软 SDK 版本选择文档](https://learn.microsoft.com/en-us/dotnet/core/tools/global-json#rollforward)。补齐服务包前先在工程目录执行 `dotnet --version` 预检，实际发布继续使用源码快照内的同一版本配置；不修改系统环境或临时生成另一份 SDK 版本策略。

SDK 是编译工具，自包含运行时仍独立固定为 10.0.0。此链会在构建端准备固定 .NET 运行时包，并显式保留其许可和第三方声明；用户不需要预装 .NET 或 Node。不同兼容 SDK 可能生成不同产物；运行时升级通过修改固定声明、重新打包并验证完整应用完成，本地打包不强制提高应用版本。输出 EXE 为当前用户安装，版本程序位于 `%LOCALAPPDATA%/Programs/Keiko/releases/<应用版本>/`；快捷方式指向该版本。安装/卸载遇到仍运行的宿主或 guardian 会要求先正常退出，不按进程名强杀，业务数据默认保留。SDK 选择已做只读预检，实际桌面打包仍待验收。

正式 Windows 签名可加 `--windows-certificate <当前证书存储中的40位SHA-1指纹>`，需 signtool.exe。应用 EXE、安装器及卸载器使用 SHA-256 与时间戳签名；不接受私钥文件或口令。省略时清单为 unsigned。

Windows 在签宿主后生成 `resources/keiko-desktop-files.json`，覆盖宿主、自包含 .NET、许可及桌面声明，服务目录另用自己的文件清单核验。其摘要 `hostFilesSha256` 进入不可变桌面发行清单，防止仅核验签名 EXE 而漏掉 DLL/运行环境。更新器安装后、首次启动前核对该完整文件树和宿主架构；旧桌面产物缺少该身份时拒绝冒充新格式。

输出位于 `release/<目标>/<应用版本>/`，macOS 为 DMG/ZIP，Windows 为 setup.exe；manifest.json 与 SHA256SUMS 合并该目录已有的服务产品。桌面渠道写入 `<目标>/channels/<渠道>.json` 的 desktop 节点，保留 service 节点。`--source` 指定嵌入应用的无凭据 HTTPS 静态根（包含所有平台目录），`--channel` 指定桌面默认渠道，服务 KEIKO_REGISTRY 不覆盖它。

桌面先复制并核验私有源码快照，编译和安装器只读取该快照，拒绝复制中发生的变化；不携带本机调试符号。源码摘要与快照复制统一排除 `node_modules`、`bin`、`obj`、`.vs`，依赖目录中的 pnpm 链接不参与校验，其余源码仍拒绝链接或特殊文件。桌面源码摘要覆盖两平台宿主、构建声明及打包脚本，写入本次产物用于溯源；不再读写 `.keiko-release/desktop-identities/<应用版本>.json`，已有身份文件无需清理。允许来源、随附服务、宿主或签名身份/状态变化后以相同应用版本重新打包；完整产物、清单和对应渠道一起替换，提交失败时恢复本批旧内容，保留其他版本和未选择目标。签名身份参数摘要为 `signing.identitySha256`，正式桌面发行另记录实际叶证书 DER 的 `signing.certificateSha256`。Windows 应用与安装器须为同一受信证书；unsigned 不得携带证书字段。客户端准备器据此核验实际 APP/EXE，身份参数摘要不能代替证书验证。本命令不实现流水线、跨平台汇总、上传或发布续发。

## npm 发布与续发

npm 包发布与 Git 标签触发的 GitHub/OSS 服务发行是两条独立流程。推送 alpha 或稳定版标签不会运行 `pnpm run deploy`，也不表示应自动发布 npm 包；只有单独明确要求发布 npm 六包时，才执行以下命令。

```sh
pnpm run deploy
```

读取当前代码中的版本（根 `package.json`），并核对 `.keiko-release/release.json` 的格式 5 六包记录与 `.keiko-release/packages/` 固定归档，核验来源、摘要、版本、可选发布说明及当前有效 registry；六个业务包须与根 `package.json` 同版，记录版本及发布源也须一致，否则中止并要求先重新构建，再按依赖顺序发布五个运行时库，最后发布 keiko。不回写源码版本，不读取或生成 release/npm，不查询或上传旧 native 包，也不要求 OSS 已发布。

同版本同摘要可续发跳过，渠道不匹配时补齐 npm tag；同版本不同内容、认证失败或摘要不可核对则中止。deployments.jsonl 继续追加尝试、各阶段和终态。`pnpm run deploy` 是仓库发布脚本，不要用 pnpm 内置 deploy 代替；服务装配也不使用 legacy deploy 重新解析依赖。

## 下载超时与缓存

Node/rg 默认下载总限时 120 秒，分别访问 nodejs.org 和 GitHub。`KEIKO_NODE_DOWNLOAD_TIMEOUT_MS` 接受 1 至 4294967295 的整数毫秒，例如：

```sh
KEIKO_NODE_DOWNLOAD_TIMEOUT_MS=600000 pnpm release:service --target linux-x64
```

准备目标资源时默认启用 Node 原生 HTTP_PROXY/HTTPS_PROXY/NO_PROXY（含小写），`NODE_USE_ENV_PROXY=0` 可禁用脚本自动启用代理。不读取系统代理或把 npm registry 当成代理。下载缓存与旧原生流程同级，每次复用核对摘要；半份缓存不会被发布，故障日志保留底层网络原因。

构建、装配、导出与 npm 发布共用排他锁。正常失败/中断等待所属子进程退出后清理临时目录和锁；强杀后的残留必须确认无进程使用再人工处理。旧六包与生产输入在新业务构建成功前保留；已完成版本目标与 npm 发布台账不会被缓存清理删除。

## Git 与发布记录边界

所有构建、装配、导出均不上传 OSS、不发布 npm、不创建提交或 Git 标签、不推送分支或标签。此批只做源码及静态语法核对，未安装依赖、构建、生成真实发行产物、启动应用或运行平台验收。

## 第三方 Extension 分发

作者使用普通 package.json.keiko 与命名 activate(context)，按标准工具构建和分发：

```sh
pnpm build
pnpm pack
pnpm publish
```

作者的 prepack 可执行构建，files 和 .npmignore 遵循 npm 文件清单。宿主接受 registry 包、已构建目录、本地 `.tgz` 和归档直链，固定产物与生产依赖完整性。宿主归档目录时跳过作者脚本。

```sh
keiko extension install @publisher/keiko-extension-name
keiko extension enable @publisher/keiko-extension-name --version 1.0.0
keiko extension restart
keiko extension host status
```

安装只登记内容，enable/disable 保存目标，restart 统一重启宿主并生效；本地同版本新内容仍须重新审阅，registry 版本遵循不可覆盖语义。重启按最新配置重建共享宿主，切换前检查在途调用、Run 工具引用及旧进程退出状态。配置和数据边界见 [配置参考](./configuration.md#extension-配置)。

API 包独立定版，仅作为声明开发依赖。Host 生产依赖由标准 npm 库解析。Client 使用宿主共享 React，其他前端依赖构建为相对 ESM。浏览器契约见 [公开生命周期类型](../packages/protocol/src/extension/lifecycle.ts)，示例位于 examples/extensions；本轮未打包或运行。

后台 Node 使用独立入口，SEA 使用同一可执行文件内部模式；Windows Job guardian 沿用共享宿主所有权管理。内部 `@keiko/extension-runtime` 已替换原运行时包并随主程序分发，公开 @keiko/extension-api 按文末独立流程发布。


## Extension API 包

`@keiko/extension-api` 使用独立 API 版本，不加入要求与 Keiko 主程序同版本的六包业务构建清单。源码位于 `packages/extension-api`；其构建读取已编译的 Protocol 声明，只组装公开入口可达的类型文件，发布产物不依赖内部 workspace 包。初始源码版本为 `1.0.0-alpha.1`，尚未发布。

获构建授权后，先构建 Protocol，再构建及标准归档 API 包：

```sh
pnpm --filter @keiko/protocol build
pnpm --filter @keiko/extension-api build
pnpm --filter @keiko/extension-api pack
```

API 归档检查覆盖 Host 与 Client 共用根入口及自包含的 `.d.ts`，根入口只声明 `types` 导出。发布定版时需区分顶层运行时 API 与 `activate(ctx)` 契约，核对 `keiko.api` 对预发布版本的匹配。取得上传授权后，可用 `pnpm --filter @keiko/extension-api publish --tag alpha` 发布预发布版本。

Extension 业务参数和结果的 Schema 源码由 `packages/protocol/scripts/extension-schemas.mjs` 从 Protocol 类型生成，Protocol 的 build 脚本在 tsc 前更新它。生产树同时保留 npm 包内固定捆绑的 pacote/Arborist 等标准安装库，最终用户无需额外安装 npm/pnpm。依赖变更须在单独授权安装后更新实际 node_modules，再进行源码构建及目标服务包装配；本轮未执行这些操作。

公开方法签名与类型字段参考使用 `pnpm --filter @keiko/protocol docs:extension` 从相同公开源码生成，输出到 `docs/extensions/api/declarations.md`；不编译应用或运行扩展。
