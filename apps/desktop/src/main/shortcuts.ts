import { globalShortcut } from 'electron'

/**
 * 全局快捷键管理器：按用户偏好动态注册/注销主窗口唤起快捷键，退出时统一清理。
 */
export class GlobalShortcutManager {
  private currentAccelerator = ''

  constructor(private readonly onTrigger: () => void) {}

  apply(accelerator: string): boolean {
    const trimmed = accelerator.trim()
    if (trimmed === this.currentAccelerator) return true
    this.unregister()
    if (!trimmed) return true
    try {
      const registered = globalShortcut.register(trimmed, () => {
        this.onTrigger()
      })
      if (registered) {
        this.currentAccelerator = trimmed
      }
      return registered
    } catch {
      return false
    }
  }

  unregister(): void {
    if (!this.currentAccelerator) return
    try {
      globalShortcut.unregister(this.currentAccelerator)
    } catch {
      // 忽略已失效快捷键。
    }
    this.currentAccelerator = ''
  }

  dispose(): void {
    this.unregister()
  }
}
