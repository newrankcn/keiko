# Keiko Desktop（Electron 跨平台桌面客户端）

`@keiko/desktop` 是基于 **Electron + TypeScript + electron-vite + electron-builder + electron-updater** 构建的独立桌面应用，覆盖 macOS（`arm64`）与 Windows（`x64` / `arm64`）。

## 架构要点

- **极简 2 进程模型**：Electron Main 直接担任单实例管理、窗口/托盘、原生系统能力与本地 Gateway 监督者；通过私有 `stdin`/`stdout` JSON 行管道与 `cli.js __desktop-gateway` 通信，业务日志统一输出至 `stderr`。Electron 主进程异常退出时，Gateway 收到 `stdin` EOF 后自动通过 `GatewayLifecycle.stop()` 优雅收口。
- **随附固定服务包**：正式安装包通过 `extraResources/service/` 随附与 CLI/服务模式同源的锁定版 Node 24、`rg`、`better-sqlite3`、`apps/gateway` 与 `apps/web` 静态资源；主窗口直接沙箱加载本机回环 Gateway 控制台（`http://127.0.0.1:<port>/`），与 Web 一致通过首次管理员初始化（`/setup`）与持久化用户 JWT 认证。
- **安全加固**：所有 `BrowserWindow` 启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`；构建期经 `@electron/fuses` 禁用 `RunAsNode`、`NODE_OPTIONS` 与远程调试参数并开启 ASAR 完整性校验；外链严格校验协议并转交系统默认浏览器。
- **低内存托盘保活**：默认点击窗口关闭按钮销毁 `BrowserWindow` 释放渲染进程内存，保留托盘/菜单栏与后台 Gateway；再次点击托盘/Dock/全局快捷键时重建窗口并自动重连。显式点击“退出 Keiko”才执行优雅停机。
- **标准目录与环境隔离**：
  - 正式版（`production`）：业务数据位于标准 `~/.keiko`（端口 `16369`），Electron 界面配置位于 `Keiko` `userData`。
  - 本地开发（`pnpm dev:desktop`）：业务数据位于标准 `~/.keiko-dev`（端口 `16370`，与 `pnpm dev` 一致），Electron 界面配置位于 `Keiko-Dev` `userData`，并采用琥珀橙 `DEV` 专属应用与托盘图标，与正式版并行运行时可一眼区分。两者使用独立单实例锁，可同时运行。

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
pnpm release:desktop --target win32-x64
```

产物位于 `release/desktop/<version>/<target>/`。macOS 使用 DMG 首装，Windows 使用 NSIS 安装器；签名方式与对应更新产物见[构建与发布](../../docs/build-and-release.md#独立桌面打包)。

## 应用内更新

- **无正式系统证书也可更新**：发版配置独立更新密钥后，macOS Apple Silicon 和 Windows x64 的安装包内置更新公钥。在设置或托盘依次选择「检查更新 → 下载更新 → 重启安装」。下载时可继续使用；确认重启后，等待受管 Gateway 正常退出才交接安装。只更新 App 和随附服务，不停止外部 Gateway，不搬迁业务数据或桌面偏好。
- **旧版需手动覆盖一次**：已经安装的无证书旧版不包含新更新器。先从官方发布源下载并覆盖首个带公钥的版本；下一正常版本可用时，可以用现有发布源在手边的平台逐步人工验证。配套平台实际升级尚未验收。
- **不满足条件时手动安装**：例如未配置更新公钥、安装目录不可写、从 DMG 直接运行或 Windows 非当前用户安装。验签失败不会执行安装；如安装失败，可重试或用发布页的同版安装包修复。更新签名不替代 macOS 公证或 Windows Authenticode，不改变 Gatekeeper／SmartScreen 的系统限制。
- **正式签名版**：继续走 `electron-updater` 和平台代码签名验证，不回退到无证书安装路径。
