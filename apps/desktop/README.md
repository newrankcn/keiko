# Keiko Desktop（Electron 跨平台桌面客户端）

`@keiko/desktop` 是基于 **Electron + TypeScript + electron-vite + electron-builder + electron-updater** 构建的独立桌面应用，覆盖 macOS（`arm64` / `x64`）与 Windows（`x64` / `arm64`）。

## 架构要点

- **极简 2 进程模型**：Electron Main 直接担任单实例管理、窗口/托盘、原生系统能力与本地 Gateway 监督者；通过私有 `stdin`/`stdout` JSON 行管道与 `cli.js __desktop-gateway` 通信，业务日志统一输出至 `stderr`。Electron 主进程异常退出时，Gateway 收到 `stdin` EOF 后自动通过 `GatewayLifecycle.stop()` 优雅收口。
- **随附固定服务包**：正式安装包通过 `extraResources/service/` 随附与 CLI/服务模式同源的锁定版 Node 24、`rg`、`better-sqlite3`、`apps/gateway` 与 `apps/web` 静态资源；主窗口直接沙箱加载本机回环 Gateway 控制台（`http://127.0.0.1:<port>/`），与 Web 一致通过首次管理员初始化（`/setup`）与持久化用户 JWT 认证。
- **安全加固**：所有 `BrowserWindow` 启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`；构建期经 `@electron/fuses` 禁用 `RunAsNode`、`NODE_OPTIONS` 与远程调试参数并开启 ASAR 完整性校验；外链严格校验协议并转交系统默认浏览器。
- **低内存托盘保活**：默认点击窗口关闭按钮销毁 `BrowserWindow` 释放渲染进程内存，保留托盘/菜单栏与后台 Gateway；再次点击托盘/Dock/全局快捷键时重建窗口并自动重连。显式点击“退出 Keiko”才执行优雅停机。
- **标准目录与环境隔离**：
  - 正式版（`production`）：业务数据位于标准 `~/.keiko`（端口 `16369`），Electron 界面配置位于 `Keiko` `userData`。
  - 本地开发（`pnpm dev:desktop`）：业务数据位于标准 `~/.keiko-dev`（端口 `16370`，与 `pnpm dev` 一致），Electron 界面配置位于 `Keiko-Dev` `userData`。两者使用独立单实例锁，可同时运行。

## 本地开发（无热重载打扰）

```bash
pnpm dev:desktop
```

命令先静态构建 `@keiko/protocol`、`keiko`、`@keiko/web` 与 `@keiko/desktop`，再拉起开发态 Electron。**不开启文件监听与热重载**，确保日常边用 dev 版边写代码时不会被自动刷新或意外重启打断。

## 本地打包与 GitHub Actions 发版

```bash
# 1. 先准备固定业务构建（或复用 CI 产出的 .keiko-release/）
pnpm build

# 2. 在对应平台构建桌面安装包（自动按需补齐目标服务包）
pnpm release:desktop --target darwin-arm64
pnpm release:desktop --target darwin-x64
pnpm release:desktop --target win32-x64
```

输出位于 `release/desktop/<version>/<target>/`（含 `.dmg`、`.zip`、`-setup.exe`、`.blockmap`、`latest-mac.yml` / `latest.yml` 与 `SHA256SUMS`）。

### 无证书发布与后续接入正式证书

1. **当前阶段（无证书，零配置）**：
   - 无需配置任何证书 Secret，GitHub Actions（`.github/workflows/release.yml`）会自动构建 macOS ad-hoc 签名 DMG/ZIP 与 Windows 未签名 NSIS 安装器并上传到 GitHub Releases。
   - 首次打开如遇系统拦截：
     - **macOS**：拖入“应用程序”后执行一次 `xattr -cr /Applications/Keiko.app`（或在“系统设置 → 隐私与安全性”点“仍要打开”）。
     - **Windows**：SmartScreen 提示点击“更多信息 → 仍要运行”。
   - 应用内更新器识别 `signingMode = 'unsigned'`，仍会自动检测新版本与展示发布说明，点击更新引导打开新版下载页供用户覆盖安装（业务数据 `~/.keiko` 自动保留）。
2. **后续接入正式证书（零代码改动、无需自建服务）**：
   - 将证书文件（`.p12` / `.pfx`）转为 Base64 纯文本，填入 GitHub 仓库的 **Settings → Secrets and variables → Actions**：
     - macOS：`MAC_CSC_LINK`、`MAC_CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`
     - Windows：`WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD`
   - 填入后下一次发版自动切换为 `signingMode = 'signed'`，启用正式签名、Apple 公证以及 `electron-updater` 后台差分下载与一键重启安装。
