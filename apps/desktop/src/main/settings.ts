import fs from 'node:fs'
import path from 'node:path'
import type {
  KeikoDesktopPreferences,
  KeikoDesktopPreferencesPatch,
  KeikoDistributionSourceId,
  KeikoUpdateChannel,
} from '@keiko/protocol/gateway'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  isKeikoDistributionSourceId,
  normalizeNotificationPreferences,
} from '@keiko/protocol/gateway'
import type { WindowBounds } from './window-bounds.js'

/** 桌面应用持久化配置文件结构（存于 Electron userData，与 ~/.keiko 业务数据隔离）。 */
export interface StoredDesktopSettings {
  version: 1
  preferences: Omit<KeikoDesktopPreferences, 'proxyUrl'>
  /** 明文无认证代理或经 Electron safeStorage 加密后的 Base64 密文。 */
  proxyUrl?: string
  proxyUrlEncrypted?: string
  windowBounds?: WindowBounds
}

/** 可注入的系统加密接口，运行时绑定 Electron safeStorage，单测使用内存替身。 */
export interface SecretCipher {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

const DEFAULT_PREFERENCES: KeikoDesktopPreferences = {
  closeBehavior: 'tray',
  launchAtLogin: false,
  globalShortcut: '',
  updateChannel: 'stable',
  updateSource: 'github',
  proxyUrl: '',
  notifications: DEFAULT_NOTIFICATION_PREFERENCES,
}

/** 校验并规范化桌面偏好补丁，丢弃非法字段或包含控制字符的代理配置。 */
export function normalizeDesktopPreferences(
  input: KeikoDesktopPreferencesPatch | undefined,
  defaults: KeikoDesktopPreferencesPatch = {},
): KeikoDesktopPreferences {
  const baseNotifications = normalizeNotificationPreferences(defaults.notifications, DEFAULT_NOTIFICATION_PREFERENCES)
  const base: KeikoDesktopPreferences = {
    ...DEFAULT_PREFERENCES,
    ...defaults,
    notifications: baseNotifications,
  }
  if (!input || typeof input !== 'object') return base

  const closeBehavior = input.closeBehavior === 'tray' || input.closeBehavior === 'quit'
    ? input.closeBehavior
    : base.closeBehavior
  const launchAtLogin = typeof input.launchAtLogin === 'boolean' ? input.launchAtLogin : base.launchAtLogin
  const globalShortcut = typeof input.globalShortcut === 'string' && input.globalShortcut.length <= 64 && !/[\u0000-\u001f\u007f]/.test(input.globalShortcut)
    ? input.globalShortcut.trim()
    : base.globalShortcut
  const updateChannel: KeikoUpdateChannel = input.updateChannel === 'stable' || input.updateChannel === 'beta' || input.updateChannel === 'alpha'
    ? input.updateChannel
    : base.updateChannel
  const updateSource: KeikoDistributionSourceId = isKeikoDistributionSourceId(input.updateSource)
    ? input.updateSource
    : base.updateSource
  const proxyUrl = normalizeProxyUrl(input.proxyUrl, base.proxyUrl)
  const notifications = normalizeNotificationPreferences(input.notifications, base.notifications)

  return { closeBehavior, launchAtLogin, globalShortcut, updateChannel, updateSource, proxyUrl, notifications }
}

/** 仅允许空字符串或合法 http/https/socks 代理 URL，禁止控制字符。 */
export function normalizeProxyUrl(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return fallback
  try {
    const parsed = new URL(trimmed)
    if (!['http:', 'https:', 'socks:', 'socks4:', 'socks5:'].includes(parsed.protocol)) return fallback
    return trimmed
  } catch {
    return fallback
  }
}

/** 根据桌面偏好构造透传给受管 Gateway 子进程的安全环境变量，移除 NODE_OPTIONS 与危险覆盖项。 */
export function buildGatewayChildEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  options: {
    environment: 'production' | 'development'
    dataRoot: string
    ripgrepPath?: string
    proxyUrl?: string
    nodeBinDir?: string
  },
): NodeJS.ProcessEnv {
  const omit = /^(?:NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|ELECTRON_RUN_AS_NODE|DYLD_.*|LD_.*|KEIKO_.*|DB_PATH|HOST|PORT)$/i
  const next: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || omit.test(key)) continue
    next[key] = value
  }

  const isWin = process.platform === 'win32'
  const pathKey = isWin ? (Object.keys(next).find((k) => k.toUpperCase() === 'PATH') ?? 'Path') : 'PATH'
  const existingPath = next[pathKey] ?? ''
  const systemBase = isWin
    ? [path.join(baseEnv.SystemRoot ?? 'C:\\Windows', 'System32'), baseEnv.SystemRoot ?? 'C:\\Windows']
    : ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const segments = [
    ...(options.nodeBinDir ? [options.nodeBinDir] : []),
    ...existingPath.split(path.delimiter),
    ...systemBase,
  ]
  const seen = new Set<string>()
  next[pathKey] = segments
    .filter((segment) => {
      if (!segment || !path.isAbsolute(segment)) return false
      const normalized = isWin ? path.normalize(segment).toLowerCase() : path.normalize(segment)
      if (seen.has(normalized)) return false
      seen.add(normalized)
      return true
    })
    .join(path.delimiter)

  next.KEIKO_ENV = options.environment
  next.KEIKO_HOME = options.dataRoot
  if (options.ripgrepPath) next.KEIKO_RG_PATH = options.ripgrepPath

  if (options.proxyUrl) {
    next.HTTP_PROXY = options.proxyUrl
    next.HTTPS_PROXY = options.proxyUrl
    if (!isWin) {
      next.http_proxy = options.proxyUrl
      next.https_proxy = options.proxyUrl
    }
  }
  return next
}

/**
 * 桌面设置持久化管理器：保存在 userData/desktop-settings.json，
 * 包含凭据的代理地址优先用 Electron safeStorage 加密保存，不落盘明文口令。
 */
export class DesktopSettingsStore {
  private readonly filePath: string
  private preferences: KeikoDesktopPreferences
  private windowBounds?: WindowBounds

  constructor(
    userDataDir: string,
    private readonly defaults: KeikoDesktopPreferencesPatch = {},
    private readonly cipher?: SecretCipher,
  ) {
    this.filePath = path.join(userDataDir, 'desktop-settings.json')
    this.preferences = normalizeDesktopPreferences(undefined, defaults)
    this.load()
  }

  getPreferences(): KeikoDesktopPreferences {
    return {
      ...this.preferences,
      notifications: {
        ...this.preferences.notifications,
        events: { ...this.preferences.notifications.events },
      },
    }
  }

  getWindowBounds(): WindowBounds | undefined {
    return this.windowBounds ? { ...this.windowBounds } : undefined
  }

  updatePreferences(patch: KeikoDesktopPreferencesPatch): KeikoDesktopPreferences {
    const mergedNotifications = patch.notifications
      ? normalizeNotificationPreferences(patch.notifications, this.preferences.notifications)
      : this.preferences.notifications
    this.preferences = normalizeDesktopPreferences(
      { ...this.preferences, ...patch, notifications: mergedNotifications },
      this.defaults,
    )
    this.save()
    return this.getPreferences()
  }

  saveWindowBounds(bounds: WindowBounds): void {
    this.windowBounds = { ...bounds }
    this.save()
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredDesktopSettings>
      if (!raw || raw.version !== 1) return
      let proxyUrl = typeof raw.proxyUrl === 'string' ? raw.proxyUrl : ''
      if (!proxyUrl && typeof raw.proxyUrlEncrypted === 'string' && this.cipher?.isEncryptionAvailable()) {
        try {
          proxyUrl = this.cipher.decryptString(Buffer.from(raw.proxyUrlEncrypted, 'base64'))
        } catch {
          proxyUrl = ''
        }
      }
      this.preferences = normalizeDesktopPreferences({ ...raw.preferences, proxyUrl }, this.defaults)
      if (raw.windowBounds && typeof raw.windowBounds === 'object') {
        this.windowBounds = raw.windowBounds
      }
    } catch {
      // 配置文件损坏时保持安全默认值，不阻断桌面启动。
    }
  }

  private save(): void {
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const { proxyUrl, ...plainPreferences } = this.preferences
    const payload: StoredDesktopSettings = {
      version: 1,
      preferences: plainPreferences,
      ...(this.windowBounds ? { windowBounds: this.windowBounds } : {}),
    }
    if (proxyUrl) {
      const hasCredentials = hasUrlCredentials(proxyUrl)
      if (hasCredentials && this.cipher?.isEncryptionAvailable()) {
        payload.proxyUrlEncrypted = this.cipher.encryptString(proxyUrl).toString('base64')
      } else if (!hasCredentials) {
        payload.proxyUrl = proxyUrl
      }
    }
    const tmp = `${this.filePath}.tmp.${process.pid}`
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, this.filePath)
  }
}

function hasUrlCredentials(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return Boolean(parsed.username || parsed.password)
  } catch {
    return false
  }
}
