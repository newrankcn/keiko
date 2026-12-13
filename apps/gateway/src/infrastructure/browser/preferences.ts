import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { BrowserDownloadSource } from '@keiko/protocol/gateway'

/** 持久化在 <dataRoot>/config/browser.json 的用户浏览器偏好，不存放宿主机路径。 */
export interface BrowserPreferences {
  readonly version: 1
  readonly browserId?: string
  readonly downloadSource?: BrowserDownloadSource
}

const BROWSER_ID = /^[a-z0-9_-]{1,64}$/

export function resolveBrowserPreferencesFile(configPath: string): string {
  return path.join(configPath, 'browser.json')
}

/** 读取已保存的浏览器选择与下载源偏好；文件缺失或格式无效时静默回退为空，不阻塞 Gateway 启动。 */
export function readBrowserPreferences(filePath: string): BrowserPreferences | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (record.version !== 1) return null
    const browserId = typeof record.browserId === 'string' && BROWSER_ID.test(record.browserId)
      ? record.browserId : undefined
    const downloadSource = record.downloadSource === 'china' || record.downloadSource === 'global'
      ? record.downloadSource : undefined
    return {
      version: 1,
      ...(browserId ? { browserId } : {}),
      ...(downloadSource ? { downloadSource } : {}),
    }
  } catch {
    return null
  }
}

/** 原子写入浏览器选择偏好，使用 0600 权限并避免半写入损坏配置。 */
export function writeBrowserPreferences(filePath: string, preferences: BrowserPreferences): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `.browser-${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, JSON.stringify(preferences, null, 2) + '\n', { mode: 0o600, flush: true })
    renameSync(temp, filePath)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* 清理临时文件失败不影响原异常。 */ }
    throw error
  }
}
