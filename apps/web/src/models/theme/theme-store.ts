import { useSyncExternalStore } from 'react'

/** 用户可选的外观主题偏好。 */
export type ThemeMode = 'system' | 'light' | 'dark'

/** 实际渲染生效的明暗主题。 */
export type ResolvedTheme = 'light' | 'dark'

/** 设备级外观偏好存储键；独立于 Gateway 实例 ID，确保连接页与首屏即时生效。 */
export const THEME_STORAGE_KEY = 'keiko.theme'

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)'

interface ThemeSnapshot {
  mode: ThemeMode
  resolvedTheme: ResolvedTheme
}

const listeners = new Set<() => void>()
let initialized = false
let snapshot: ThemeSnapshot = {
  mode: 'system',
  resolvedTheme: 'light',
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark'
}

function readStoredMode(): ThemeMode {
  try {
    if (typeof globalThis.localStorage === 'undefined') return 'system'
    const raw = globalThis.localStorage.getItem(THEME_STORAGE_KEY)
    return isThemeMode(raw) ? raw : 'system'
  } catch {
    return 'system'
  }
}

function writeStoredMode(mode: ThemeMode): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    globalThis.localStorage.setItem(THEME_STORAGE_KEY, mode)
  } catch {
    // 隐私模式或存储受限时静默回退到内存态，不阻断页面交互。
  }
}

function readSystemTheme(): ResolvedTheme {
  try {
    if (typeof globalThis.matchMedia !== 'function') return 'light'
    return globalThis.matchMedia(DARK_MEDIA_QUERY).matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? readSystemTheme() : mode
}

/** 将生效主题同步到根元素 class 与原生 color-scheme，确保滚动条与原生下拉框同步适配。 */
function applyThemeToDocument(resolvedTheme: ResolvedTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.toggle('dark', resolvedTheme === 'dark')
  root.style.colorScheme = resolvedTheme
}

function commitSnapshot(mode: ThemeMode, resolvedTheme: ResolvedTheme): void {
  const unchanged = snapshot.mode === mode && snapshot.resolvedTheme === resolvedTheme
  applyThemeToDocument(resolvedTheme)
  if (unchanged) return
  snapshot = { mode, resolvedTheme }
  for (const listener of listeners) listener()
}

/** 初始化主题状态并挂载系统配色与跨标签页监听，支持幂等调用。 */
export function initTheme(): void {
  if (initialized) return
  initialized = true

  const mode = readStoredMode()
  const resolvedTheme = resolveTheme(mode)
  snapshot = { mode, resolvedTheme }
  applyThemeToDocument(resolvedTheme)

  if (typeof globalThis.matchMedia === 'function') {
    const media = globalThis.matchMedia(DARK_MEDIA_QUERY)
    const handleMediaChange = () => {
      if (snapshot.mode === 'system') {
        commitSnapshot('system', media.matches ? 'dark' : 'light')
      }
    }
    media.addEventListener('change', handleMediaChange)
  }

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('storage', (event) => {
      if (event.key !== THEME_STORAGE_KEY) return
      const nextMode = isThemeMode(event.newValue) ? event.newValue : 'system'
      commitSnapshot(nextMode, resolveTheme(nextMode))
    })
  }
}

/** 获取当前主题快照；首次调用时自动完成初始化。 */
export function getThemeSnapshot(): ThemeSnapshot {
  if (!initialized) initTheme()
  return snapshot
}

/** 切换并持久化当前设备的外观主题偏好。 */
export function setThemeMode(mode: ThemeMode): void {
  if (!initialized) initTheme()
  writeStoredMode(mode)
  commitSnapshot(mode, resolveTheme(mode))
}

/** 按「浅色 → 深色 → 跟随系统」顺序循环切换主题，用于紧凑图标按钮。 */
export function cycleThemeMode(): ThemeMode {
  const current = getThemeSnapshot().mode
  const next: ThemeMode = current === 'light' ? 'dark' : current === 'dark' ? 'system' : 'light'
  setThemeMode(next)
  return next
}

function subscribeTheme(listener: () => void): () => void {
  if (!initialized) initTheme()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 订阅 Keiko 全局双主题状态，供主题开关、代码高亮、Mermaid 与 Toast 联动使用。 */
export function useTheme(): ThemeSnapshot & {
  setMode: (mode: ThemeMode) => void
  cycleMode: () => ThemeMode
} {
  const current = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot)
  return {
    mode: current.mode,
    resolvedTheme: current.resolvedTheme,
    setMode: setThemeMode,
    cycleMode: cycleThemeMode,
  }
}
