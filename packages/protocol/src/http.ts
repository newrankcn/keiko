import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 读取随发行版统一更新的 Protocol/Keiko 包版本；兼容未打包与单文件打包布局，缺失元数据时仍保留应用标识。 */
function readVersion(): string {
  try {
    let current = path.dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 6; depth++) {
      const candidate = path.join(current, 'package.json')
      if (fs.existsSync(candidate)) {
        const manifest = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown }
        if ((manifest.name === '@keiko/protocol' || manifest.name === 'keiko') &&
          typeof manifest.version === 'string' && manifest.version.trim()) {
          return manifest.version.trim()
        }
      }
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Node 宿主与原生 SDK 共用的默认 HTTP 标识，不从浏览器契约入口导出。 */
export const DEFAULT_USER_AGENT = `Keiko/${readVersion()}`

/** 为宿主 HTTP 请求补齐默认标识；保留显式请求头、Request 语义和原有取消策略。 */
export function keikoFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  if (!headers.has('User-Agent')) headers.set('User-Agent', DEFAULT_USER_AGENT)
  return globalThis.fetch(input, { ...init, headers })
}
