/** 实例级保险库向模型开放的五个工具；写操作即使 Full access 也必须逐次审批。 */
export const VAULT_TOOL_NAMES = [
  'vault_search',
  'vault_get',
  'vault_create',
  'vault_update',
  'vault_delete',
] as const

export const VAULT_WRITE_TOOL_NAMES = ['vault_create', 'vault_update', 'vault_delete'] as const

/** 写保险库或绑定秘密的调用即使切换 Full access 也只能由明确批准接续。 */
export function requiresVaultApproval(toolName: string, argumentsSummary: string): boolean {
  return (VAULT_WRITE_TOOL_NAMES as readonly string[]).includes(toolName) ||
    argumentsSummary.startsWith('secretBindings:')
}

/** 解析 Vault 写审批的完整业务参数；截断 JSON、缺少目标或旧的轮换简写均不能授权执行。 */
export function parseVaultWriteApprovalSummary(toolName: string, summary: string): Record<string, unknown> | null {
  if (!(VAULT_WRITE_TOOL_NAMES as readonly string[]).includes(toolName)) return null
  try {
    const value: unknown = JSON.parse(summary)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const parameters = value as Record<string, unknown>
    const allowed = toolName === 'vault_create' ? ['name', 'description']
      : toolName === 'vault_update' ? ['itemId', 'name', 'description', 'rotateSecret'] : ['itemId']
    if (Object.keys(parameters).some((key) => !allowed.includes(key))) return null
    if (toolName !== 'vault_create' &&
        (typeof parameters.itemId !== 'string' || parameters.itemId.length === 0 || parameters.itemId.length > 128)) return null
    if ((toolName === 'vault_create' || parameters.name !== undefined) &&
        (typeof parameters.name !== 'string' || parameters.name.trim().length === 0 || parameters.name.length > 128)) return null
    if (parameters.description !== undefined &&
        (typeof parameters.description !== 'string' || parameters.description.length > 1000)) return null
    if (parameters.rotateSecret !== undefined && typeof parameters.rotateSecret !== 'boolean') return null
    return parameters
  } catch {
    return null
  }
}

/** 保险库记录元数据；记录 ID 与名称在实例内各自唯一，任何对外投影都不得附带密文、包装密钥或秘密值。 */
export interface VaultItemMetadata {
  itemId: string
  name: string
  description?: string
  createdAt: string
  updatedAt: string
}

/** 设置页保险库状态；锁定只清除内存 UVK，不隐藏非敏感元数据。 */
export interface VaultView {
  initialized: boolean
  unlocked: boolean
  items: readonly VaultItemMetadata[]
}

export interface VaultPasswordInput {
  password: string
}

export interface VaultPasswordChangeInput {
  currentPassword: string
  newPassword: string
}

/** 模型声明的秘密注入位置；前后缀必须非敏感，argumentPath 使用 JSON Pointer。 */
export interface SecretBinding {
  itemId: string
  argumentPath: string
  prefix?: string
  suffix?: string
}

/** 秘密审批的完整展示快照；参数中的绑定目标只含占位标记，不包含秘密值。 */
export interface SecretBindingApprovalDetails {
  bindings: readonly SecretBinding[]
  arguments: Record<string, unknown>
}

/** 解析完整秘密审批快照；旧的截断摘要或损坏内容返回 null，不能据此授权执行。 */
export function parseSecretBindingApprovalSummary(summary: string): SecretBindingApprovalDetails | null {
  if (!summary.startsWith('secretBindings:')) return null
  const separator = summary.indexOf('\n')
  if (separator < 0) return null
  try {
    const bindings: unknown = JSON.parse(summary.slice('secretBindings:'.length, separator))
    const parameters: unknown = JSON.parse(summary.slice(separator + 1))
    if (!Array.isArray(bindings) || bindings.length === 0 || bindings.length > 16 ||
        !parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return null
    const parsed: SecretBinding[] = []
    for (const value of bindings) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const binding = value as Record<string, unknown>
      if (typeof binding.itemId !== 'string' || !binding.itemId || binding.itemId.length > 128 ||
          typeof binding.argumentPath !== 'string' || !binding.argumentPath.startsWith('/') || binding.argumentPath.length > 1024 ||
          (binding.prefix !== undefined && (typeof binding.prefix !== 'string' || binding.prefix.length > 256)) ||
          (binding.suffix !== undefined && (typeof binding.suffix !== 'string' || binding.suffix.length > 256))) return null
      parsed.push({
        itemId: binding.itemId, argumentPath: binding.argumentPath,
        ...(binding.prefix === undefined ? {} : { prefix: binding.prefix }),
        ...(binding.suffix === undefined ? {} : { suffix: binding.suffix }),
      })
    }
    return { bindings: parsed, arguments: parameters as Record<string, unknown> }
  } catch {
    return null
  }
}

/** 审批 HTTP 请求的一次性安全输入；只进入 Gateway 内存，不写入审批、事件或问题答案。 */
export interface VaultApprovalInput {
  password?: string
  value?: string
}
