import crypto from 'node:crypto'

/** Provider 工具名与 Keiko 内部稳定工具名之间的双向映射。 */
export interface ToolNameMap {
  /** 返回已登记内部身份的模型名；未登记时抛出 TOOL_NOT_FOUND。 */
  toProvider(name: string): string
  /** 只反查精确公布的模型名；未知名称返回 undefined，不猜测别名。 */
  toInternal(name: string): string | undefined
}

/**
 * 所有模型入口共用下划线命名，MCP／扩展使用双下划线分隔来源、提供方与工具。
 * 名称最多 64 字符，超长或片段没有 ASCII 标识时附加内部名摘要；重名抛出 TOOL_NAME_COLLISION。
 */
export function createToolNameMap(toolNames: readonly string[]): ToolNameMap {
  const internalToProvider = new Map<string, string>()
  const providerToInternal = new Map<string, string>()

  for (const name of toolNames) {
    if (internalToProvider.has(name)) continue
    const providerName = toModelToolName(name)
    const existing = providerToInternal.get(providerName)
    if (existing !== undefined && existing !== name) {
      throw Object.assign(new Error(`Provider tool name collision: ${existing} and ${name}`), { code: 'TOOL_NAME_COLLISION' })
    }
    internalToProvider.set(name, providerName)
    providerToInternal.set(providerName, name)
  }

  return {
    toProvider: (name) => {
      const providerName = internalToProvider.get(name)
      if (providerName === undefined) {
        throw Object.assign(new Error(`Tool is not registered: ${name}`), { code: 'TOOL_NOT_FOUND' })
      }
      return providerName
    },
    toInternal: (name) => providerToInternal.get(name),
  }
}

/** 从内部身份确定性派生最多 64 字符的模型名；空名拒绝，调用方须检查目录内重名。 */
export function toModelToolName(name: string): string {
  if (!name) {
    throw Object.assign(new Error('Tool name must not be empty'), { code: 'TOOL_NAME_INVALID' })
  }
  const namespaced = /^(mcp|extension|ext)\/([^/]+)\/(.+)$/.exec(name)
  const parts = namespaced ? namespaced.slice(1) : [name]
  if (namespaced?.[1] === 'extension' || namespaced?.[1] === 'ext') {
    try { parts[1] = decodeURIComponent(parts[1]!) }
    catch { throw Object.assign(new Error('Extension tool identity is invalid'), { code: 'TOOL_NAME_INVALID' }) }
  }
  const normalized = parts.map((part) => part.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, ''))
  const readable = normalized.map((part) => part || 'tool').join('__')
  if (readable.length <= 64 && normalized.every(Boolean)) return readable
  const digest = crypto.createHash('sha256').update(name).digest('hex').slice(0, 16)
  return `${readable.slice(0, 47)}_${digest}`
}
