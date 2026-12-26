import { useEffect, useState } from 'react'
import type { KeikoDesktopBridge, KeikoDesktopUpdateState } from '@keiko/protocol/gateway'

/**
 * 读取 Electron Preload 注入的受控桌面桥接接口；在普通浏览器环境返回 undefined。
 */
export function getDesktopBridge(): KeikoDesktopBridge | undefined {
  if (typeof globalThis === 'undefined') return undefined
  return (globalThis as typeof globalThis & { keikoDesktop?: KeikoDesktopBridge }).keikoDesktop
}

/** 订阅 Electron 原生更新器状态；非桌面环境返回 null。 */
export function useDesktopUpdateState(): KeikoDesktopUpdateState | null {
  const bridge = getDesktopBridge()
  const [state, setState] = useState<KeikoDesktopUpdateState | null>(null)

  useEffect(() => {
    if (!bridge) return
    let active = true
    void bridge.updater.getState().then((initial) => {
      if (active) setState(initial)
    }).catch(() => undefined)
    const unsubscribe = bridge.updater.onStateChange((next) => {
      if (active) setState(next)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge])

  return state
}
