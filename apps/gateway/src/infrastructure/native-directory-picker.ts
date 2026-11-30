import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'

const execFileAsync = promisify(execFile)

export interface PickDirectoryResult {
  /** 选中的宿主机绝对路径（若用户确认） */
  path?: string
  /** 用户是否主动取消了选择对话框 */
  cancelled?: boolean
}

/**
 * 跨平台调用操作系统原生文件/文件夹选择对话框
 *
 * 覆盖 macOS、Windows 与 Linux 桌面环境。
 * 若处于无 GUI 的纯终端/容器环境，将抛出友好错误码供上层降级。
 *
 * @param prompt 对话框提示文案
 * @returns 包含绝对路径或取消标识的结果对象
 */
export async function pickDirectoryNative(
  prompt = '请选择工作区根目录'
): Promise<PickDirectoryResult> {
  const currentPlatform = process.platform

  switch (currentPlatform) {
    case 'darwin': {
      // macOS: 通过 AppleScript 调起 Cocoa 原生 Finder 文件夹选择器
      const script = `POSIX path of (choose folder with prompt "${prompt.replace(/"/g, '\\"')}")`
      try {
        const { stdout } = await execFileAsync('osascript', ['-e', script], {
          timeout: 120000,
        })
        const selected = stdout.trim().replace(/\/$/, '')
        return selected ? { path: path.normalize(selected) } : { cancelled: true }
      } catch (err: any) {
        // 用户点击取消在 osascript 中退出码为非 0 并包含 "User canceled"
        if (err.message && (err.message.includes('User canceled') || err.message.includes('-128'))) {
          return { cancelled: true }
        }
        throw err
      }
    }

    case 'win32': {
      // Windows: 通过系统内置 PowerShell 唤起 System.Windows.Forms.FolderBrowserDialog
      const psCommand = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
        `$f.Description = '${prompt.replace(/'/g, "''")}'`,
        '$f.ShowNewFolderButton = $true',
        'if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
        '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '  Write-Output $f.SelectedPath',
        '}',
      ].join('; ')

      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', psCommand],
        { timeout: 120000 }
      )
      const selected = stdout.trim()
      return selected ? { path: path.normalize(selected) } : { cancelled: true }
    }

    case 'linux': {
      // Linux: 优先探测 zenity，次选 kdialog
      const isGuiAvailable = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
      if (!isGuiAvailable) {
        const err = new Error('当前 Linux 处于 Headless 无显示服务环境，无法弹出原生对话框')
        ;(err as any).code = 'HEADLESS_ENVIRONMENT'
        throw err
      }

      // 1. 尝试 zenity
      try {
        const { stdout } = await execFileAsync(
          'zenity',
          ['--file-selection', '--directory', `--title=${prompt}`],
          { timeout: 120000 }
        )
        const selected = stdout.trim().replace(/\/$/, '')
        return selected ? { path: path.normalize(selected) } : { cancelled: true }
      } catch (zenityErr: any) {
        if (zenityErr.code === 1) {
          // 用户主动取消
          return { cancelled: true }
        }

        // 2. 尝试 kdialog (KDE 桌面环境)
        try {
          const { stdout } = await execFileAsync(
            'kdialog',
            ['--getexistingdirectory', '.', `--title=${prompt}`],
            { timeout: 120000 }
          )
          const selected = stdout.trim().replace(/\/$/, '')
          return selected ? { path: path.normalize(selected) } : { cancelled: true }
        } catch (kdialogErr: any) {
          if (kdialogErr.code === 1) {
            return { cancelled: true }
          }
          const err = new Error('系统中未检测到 zenity 或 kdialog 原生弹窗工具')
          ;(err as any).code = 'PLATFORM_DIALOG_TOOL_MISSING'
          throw err
        }
      }
    }

    default: {
      const err = new Error(`不支持在当前平台 (${currentPlatform}) 唤起原生目录选择器`)
      ;(err as any).code = 'PLATFORM_NOT_SUPPORTED'
      throw err
    }
  }
}
