import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  resolveMacDockIconPath,
  resolveTrayIconSpec,
  resolveWindowsAppIconPath,
} from '../src/main/desktop-icons.js'

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const assetsDirectory = path.resolve(currentDir, '../assets')

describe('Desktop production vs development icon resolution', () => {
  it('resolves distinct macOS Dock and Windows app icons for development and verifies assets exist', () => {
    const devEnv = { environment: 'development' as const, assetsDirectory }
    const prodEnv = { environment: 'production' as const, assetsDirectory }

    const devMacDock = resolveMacDockIconPath(devEnv)
    const prodMacDock = resolveMacDockIconPath(prodEnv)
    expect(devMacDock).toBe(path.join(assetsDirectory, 'dev', 'macos', 'DockIconDev.png'))
    expect(prodMacDock).toBe(path.join(assetsDirectory, 'macos', 'Keiko.iconset', 'icon_512x512.png'))
    expect(devMacDock).not.toBe(prodMacDock)
    expect(fs.existsSync(devMacDock)).toBe(true)
    expect(fs.existsSync(prodMacDock)).toBe(true)

    const devWinApp = resolveWindowsAppIconPath(devEnv)
    const prodWinApp = resolveWindowsAppIconPath(prodEnv)
    expect(devWinApp).toBe(path.join(assetsDirectory, 'dev', 'windows', 'KeikoDev.ico'))
    expect(prodWinApp).toBe(path.join(assetsDirectory, 'windows', 'Keiko.ico'))
    expect(devWinApp).not.toBe(prodWinApp)
    expect(fs.existsSync(devWinApp)).toBe(true)
    expect(fs.existsSync(prodWinApp)).toBe(true)
  })

  it('resolves non-template colored macOS tray icons for development and template icons for production', () => {
    const devMacTray = resolveTrayIconSpec(
      { environment: 'development', assetsDirectory },
      { platform: 'darwin', shouldUseDarkColors: false },
    )
    const prodMacTray = resolveTrayIconSpec(
      { environment: 'production', assetsDirectory },
      { platform: 'darwin', shouldUseDarkColors: false },
    )

    expect(devMacTray).toEqual({
      path: path.join(assetsDirectory, 'dev', 'macos', 'TrayIconDev.png'),
      templateImage: false,
      fallbackPath: path.join(assetsDirectory, 'macos', 'TrayIcon.png'),
      fallbackTemplateImage: true,
    })
    expect(prodMacTray).toEqual({
      path: path.join(assetsDirectory, 'macos', 'TrayIcon.png'),
      templateImage: true,
    })

    expect(fs.existsSync(devMacTray.path)).toBe(true)
    expect(fs.existsSync(path.join(assetsDirectory, 'dev', 'macos', 'TrayIconDev@2x.png'))).toBe(true)
    expect(fs.existsSync(prodMacTray.path)).toBe(true)
  })

  it('resolves light/dark Windows tray icons separately for development and production', () => {
    const devLight = resolveTrayIconSpec(
      { environment: 'development', assetsDirectory },
      { platform: 'win32', shouldUseDarkColors: false },
    )
    const devDark = resolveTrayIconSpec(
      { environment: 'development', assetsDirectory },
      { platform: 'win32', shouldUseDarkColors: true },
    )
    const prodLight = resolveTrayIconSpec(
      { environment: 'production', assetsDirectory },
      { platform: 'win32', shouldUseDarkColors: false },
    )
    const prodDark = resolveTrayIconSpec(
      { environment: 'production', assetsDirectory },
      { platform: 'win32', shouldUseDarkColors: true },
    )

    expect(devLight).toEqual({
      path: path.join(assetsDirectory, 'dev', 'windows', 'TrayIconDev.ico'),
      templateImage: false,
      fallbackPath: path.join(assetsDirectory, 'windows', 'TrayIcon.ico'),
      fallbackTemplateImage: false,
    })
    expect(devDark).toEqual({
      path: path.join(assetsDirectory, 'dev', 'windows', 'TrayIconDevLight.ico'),
      templateImage: false,
      fallbackPath: path.join(assetsDirectory, 'windows', 'TrayIconLight.ico'),
      fallbackTemplateImage: false,
    })
    expect(prodLight).toEqual({
      path: path.join(assetsDirectory, 'windows', 'TrayIcon.ico'),
      templateImage: false,
    })
    expect(prodDark).toEqual({
      path: path.join(assetsDirectory, 'windows', 'TrayIconLight.ico'),
      templateImage: false,
    })

    for (const spec of [devLight, devDark, prodLight, prodDark]) {
      expect(fs.existsSync(spec.path)).toBe(true)
    }
  })
})
