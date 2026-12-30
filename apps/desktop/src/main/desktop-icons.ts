import path from 'node:path'
import type { DesktopRuntimeEnvironment } from './env.js'

/** 桌面图标解析所需的最小环境切片。 */
export type DesktopIconEnvironment = Pick<DesktopRuntimeEnvironment, 'environment' | 'assetsDirectory'>

/** 系统托盘 / macOS 菜单栏图标解析结果。 */
export interface DesktopTrayIconSpec {
  /** 首选图标文件路径。 */
  readonly path: string
  /** macOS 菜单栏是否启用模板图模式；开发态为 false 以保留醒目的琥珀橙区分色。 */
  readonly templateImage: boolean
  /** 首选开发态图标缺失时的回退正式版图标路径。 */
  readonly fallbackPath?: string
  /** 回退图标是否启用 macOS 模板图模式。 */
  readonly fallbackTemplateImage?: boolean
}

/**
 * 解析 macOS Dock 图标路径：
 * - 开发态（`pnpm dev:desktop`）使用琥珀橙底板带 `DEV` 标识的专属图标，便于与正式版并行运行时一眼区分；
 * - 正式态返回标准深海曜石黑破冰一鳍图标。
 */
export function resolveMacDockIconPath(runtimeEnv: DesktopIconEnvironment): string {
  if (runtimeEnv.environment === 'development') {
    return path.join(runtimeEnv.assetsDirectory, 'dev', 'macos', 'DockIconDev.png')
  }
  return path.join(runtimeEnv.assetsDirectory, 'macos', 'Keiko.iconset', 'icon_512x512.png')
}

/**
 * 解析 Windows 窗口与任务栏图标路径：
 * - 开发态使用 `KeikoDev.ico`（琥珀橙底板，40 px 及以上带 `DEV` 标识）；
 * - 正式态使用标准 `Keiko.ico`。
 */
export function resolveWindowsAppIconPath(runtimeEnv: DesktopIconEnvironment): string {
  if (runtimeEnv.environment === 'development') {
    return path.join(runtimeEnv.assetsDirectory, 'dev', 'windows', 'KeikoDev.ico')
  }
  return path.join(runtimeEnv.assetsDirectory, 'windows', 'Keiko.ico')
}

/**
 * 解析跨平台托盘 / macOS 菜单栏图标配置：
 * - 正式态：macOS 使用单色模板图自动适配深浅菜单栏，Windows 按系统深浅色切换黑白 `.ico`；
 * - 开发态：macOS 使用高对比琥珀橙图标（关闭模板模式以保留颜色），Windows 按深浅任务栏切换深浅橙色 `.ico`，避免与正式版托盘图标混淆。
 */
export function resolveTrayIconSpec(
  runtimeEnv: DesktopIconEnvironment,
  options: {
    platform?: NodeJS.Platform
    shouldUseDarkColors: boolean
  },
): DesktopTrayIconSpec {
  const platform = options.platform ?? process.platform
  const isDev = runtimeEnv.environment === 'development'

  if (platform === 'darwin') {
    const prodPath = path.join(runtimeEnv.assetsDirectory, 'macos', 'TrayIcon.png')
    if (isDev) {
      return {
        path: path.join(runtimeEnv.assetsDirectory, 'dev', 'macos', 'TrayIconDev.png'),
        templateImage: false,
        fallbackPath: prodPath,
        fallbackTemplateImage: true,
      }
    }
    return {
      path: prodPath,
      templateImage: true,
    }
  }

  const prodFilename = options.shouldUseDarkColors ? 'TrayIconLight.ico' : 'TrayIcon.ico'
  const prodPath = path.join(runtimeEnv.assetsDirectory, 'windows', prodFilename)
  if (isDev) {
    const devFilename = options.shouldUseDarkColors ? 'TrayIconDevLight.ico' : 'TrayIconDev.ico'
    return {
      path: path.join(runtimeEnv.assetsDirectory, 'dev', 'windows', devFilename),
      templateImage: false,
      fallbackPath: prodPath,
      fallbackTemplateImage: false,
    }
  }

  return {
    path: prodPath,
    templateImage: false,
  }
}
