/** 按 instanceId 独立保存的登录凭据键前缀；不包含 URL 地址与版本号后缀。 */
export const AUTH_STORAGE_KEY_PREFIX = 'keiko.auth:'

/** Web 客户端持久化的登录凭据类型。 */
export type GatewayCredentialKind = 'user' | 'gateway-token'

/** 按持久 instanceId 保存在浏览器中的当前实例认证凭据。 */
export interface StoredGatewayAuth {
  readonly kind: GatewayCredentialKind
  readonly token: string
  /** ISO 8601 过期时间（仅 user JWT 携带）；仅作客户端前置淘汰，最终以服务端校验为准。 */
  readonly expiresAt?: string
  /** 登录主体用户 ID（仅 user JWT 携带）；用于同实例跨标签页改密续签匹配。 */
  readonly userId?: string
}

/** 可注入的 Web Storage 最小接口，便于无 DOM 环境的单元测试。 */
export interface KeyValueStorage {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 读写持久化凭据时的可选存储与时钟依赖覆写。 */
export interface AuthStorageOptions {
  readonly localStorage?: KeyValueStorage | null
  readonly sessionStorage?: KeyValueStorage | null
  readonly nowMs?: number
}

/** 条件清理持久化凭据时的约束选项。 */
export interface ClearStoredAuthOptions extends AuthStorageOptions {
  /** 仅当存储中的 Token 与该值完全一致时才删除（CAS，防止晚到 401 误删刚续签的新 JWT）。 */
  readonly expectedToken?: string
  /** 仅当存储中的凭据类型匹配时才删除（例如禁用 Web Token 登录时只清 gateway-token）。 */
  readonly expectedKind?: GatewayCredentialKind
}

type ParseResult =
  | { readonly status: 'valid'; readonly value: StoredGatewayAuth }
  | { readonly status: 'expired' }
  | { readonly status: 'invalid' }

/** 生成指定实例 ID 对应的浏览器存储键。 */
export function getAuthStorageKey(instanceId: string): string {
  return `${AUTH_STORAGE_KEY_PREFIX}${instanceId.trim()}`
}

/**
 * 读取指定实例的持久化登录凭据（优先 localStorage，缺失时检查降级 sessionStorage）。
 * 遇到损坏数据或已过期 JWT 时会自动清理并返回 undefined。
 */
export function readStoredAuth(
  instanceId: string | undefined,
  options: AuthStorageOptions = {},
): StoredGatewayAuth | undefined {
  const normalizedId = normalizeNonEmpty(instanceId)
  if (!normalizedId) return undefined
  const key = getAuthStorageKey(normalizedId)
  const nowMs = options.nowMs ?? Date.now()
  const storages = resolveStorageOrder(options)

  for (const storage of storages) {
    const raw = safeGetItem(storage, key)
    if (raw === null) continue
    const parsed = parseStoredAuth(raw, nowMs)
    if (parsed.status === 'valid') return parsed.value
    safeRemoveItem(storage, key)
  }
  return undefined
}

/**
 * 持久化写入指定实例的登录凭据。
 * 优先写入 localStorage 以支持关闭浏览器重开免登录；若 localStorage 不可用则降级写入 sessionStorage。
 */
export function writeStoredAuth(
  instanceId: string | undefined,
  auth: StoredGatewayAuth,
  options: AuthStorageOptions = {},
): boolean {
  const normalizedId = normalizeNonEmpty(instanceId)
  const normalizedToken = normalizeNonEmpty(auth.token)
  if (!normalizedId || !normalizedToken) return false

  const key = getAuthStorageKey(normalizedId)
  const payload: StoredGatewayAuth = {
    kind: auth.kind,
    token: normalizedToken,
    ...(auth.expiresAt && Number.isFinite(Date.parse(auth.expiresAt)) ? { expiresAt: auth.expiresAt } : {}),
    ...(normalizeNonEmpty(auth.userId) ? { userId: auth.userId!.trim() } : {}),
  }
  const serialized = JSON.stringify(payload)
  const local = resolveLocalStorage(options)
  const session = resolveSessionStorage(options)

  if (local && safeSetItem(local, key, serialized)) {
    if (session) safeRemoveItem(session, key)
    return true
  }
  if (session && safeSetItem(session, key, serialized)) {
    return true
  }
  return false
}

/**
 * 清理指定实例的持久化登录凭据。
 * 支持按 expectedToken（CAS）与 expectedKind 条件删除，避免并发改密或策略变更时误删其他有效凭据。
 */
export function clearStoredAuth(
  instanceId: string | undefined,
  options: ClearStoredAuthOptions = {},
): boolean {
  const normalizedId = normalizeNonEmpty(instanceId)
  if (!normalizedId) return false

  const key = getAuthStorageKey(normalizedId)
  const expectedToken = normalizeNonEmpty(options.expectedToken)
  const expectedKind = options.expectedKind
  let removed = false

  for (const storage of resolveStorageOrder(options)) {
    const raw = safeGetItem(storage, key)
    if (raw === null) continue

    if (!expectedToken && !expectedKind) {
      if (safeRemoveItem(storage, key)) removed = true
      continue
    }

    const parsed = parseStoredAuth(raw, Number.NEGATIVE_INFINITY)
    if (parsed.status === 'invalid') {
      if (safeRemoveItem(storage, key)) removed = true
      continue
    }
    if (parsed.status === 'valid') {
      const kindMatches = !expectedKind || parsed.value.kind === expectedKind
      const tokenMatches = !expectedToken || parsed.value.token === expectedToken
      if (kindMatches && tokenMatches && safeRemoveItem(storage, key)) {
        removed = true
      }
    }
  }
  return removed
}

/**
 * 检测当前浏览器源中是否存在至少一条未过期的持久化登录凭据（顺带清理过期或损坏条目）。
 * 用于 Gateway 重启瞬断期间 `/v1/auth/mode` 暂不可达时判断是否应进入自动重连等待页。
 */
export function hasAnyStoredAuth(options: AuthStorageOptions = {}): boolean {
  const nowMs = options.nowMs ?? Date.now()
  for (const storage of resolveStorageOrder(options)) {
    const keys = collectAuthKeys(storage)
    for (const key of keys) {
      const raw = safeGetItem(storage, key)
      if (raw === null) continue
      const parsed = parseStoredAuth(raw, nowMs)
      if (parsed.status === 'valid') return true
      safeRemoveItem(storage, key)
    }
  }
  return false
}

function parseStoredAuth(raw: string, nowMs: number): ParseResult {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { status: 'invalid' }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { status: 'invalid' }
  }
  const record = value as Record<string, unknown>
  if (record.kind !== 'user' && record.kind !== 'gateway-token') {
    return { status: 'invalid' }
  }
  const token = normalizeNonEmpty(record.token)
  if (!token) return { status: 'invalid' }

  let expiresAt: string | undefined
  if (record.expiresAt !== undefined) {
    if (typeof record.expiresAt !== 'string') return { status: 'invalid' }
    const expiresMs = Date.parse(record.expiresAt)
    if (!Number.isFinite(expiresMs)) return { status: 'invalid' }
    if (record.kind === 'user' && expiresMs <= nowMs) {
      return { status: 'expired' }
    }
    expiresAt = record.expiresAt
  }

  let userId: string | undefined
  if (record.userId !== undefined) {
    if (typeof record.userId !== 'string') return { status: 'invalid' }
    userId = normalizeNonEmpty(record.userId)
  }

  return {
    status: 'valid',
    value: {
      kind: record.kind,
      token,
      ...(expiresAt ? { expiresAt } : {}),
      ...(userId ? { userId } : {}),
    },
  }
}

function collectAuthKeys(storage: KeyValueStorage): string[] {
  const matched: string[] = []
  try {
    const count = storage.length
    for (let index = 0; index < count; index += 1) {
      const key = storage.key(index)
      if (key && key.startsWith(AUTH_STORAGE_KEY_PREFIX) && key.length > AUTH_STORAGE_KEY_PREFIX.length) {
        matched.push(key)
      }
    }
  } catch {
    // 浏览器限制枚举存储键时安全退化为空集合。
  }
  return matched
}

function resolveStorageOrder(options: AuthStorageOptions): KeyValueStorage[] {
  const list: KeyValueStorage[] = []
  const local = resolveLocalStorage(options)
  const session = resolveSessionStorage(options)
  if (local) list.push(local)
  if (session && session !== local) list.push(session)
  return list
}

function resolveLocalStorage(options: AuthStorageOptions): KeyValueStorage | undefined {
  if (options.localStorage !== undefined) return options.localStorage ?? undefined
  try {
    return typeof globalThis.localStorage === 'undefined' ? undefined : globalThis.localStorage
  } catch {
    return undefined
  }
}

function resolveSessionStorage(options: AuthStorageOptions): KeyValueStorage | undefined {
  if (options.sessionStorage !== undefined) return options.sessionStorage ?? undefined
  try {
    return typeof globalThis.sessionStorage === 'undefined' ? undefined : globalThis.sessionStorage
  } catch {
    return undefined
  }
}

function safeGetItem(storage: KeyValueStorage, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeSetItem(storage: KeyValueStorage, key: string, value: string): boolean {
  try {
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function safeRemoveItem(storage: KeyValueStorage, key: string): boolean {
  try {
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

function normalizeNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
