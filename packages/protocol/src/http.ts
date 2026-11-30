import fs from 'node:fs'

/** 读取随发行版统一更新的 Protocol 包版本；缺失元数据时仍保留应用标识。 */
function readVersion(): string {
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : 'unknown'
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
