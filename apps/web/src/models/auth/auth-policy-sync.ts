const AUTH_POLICY_CHANNEL_NAME = 'keiko.auth-policy.v1'
const AUTH_POLICY_STORAGE_KEY = 'keiko.auth-policy.signal.v1'

/** 当前标签页绑定的 Gateway 实例身份，用于严格隔离同源多实例的跨标签页通知。 */
export interface GatewayInstanceTarget {
  readonly gatewayAddress: string
  readonly instanceId?: string
}

/** 仅含非敏感实例身份的跨标签页认证策略广播载荷。 */
export interface GatewayTokenWebLoginDisabledEvent {
  readonly type: 'gateway-token-web-login-disabled'
  readonly gatewayAddress: string
  readonly instanceId: string
}

/** 同实例用户 JWT 续签事件（如本人修改密码）；广播载荷不含明文 Token，由接收方按 instanceId 读取本地最新凭据。 */
export interface AuthUpdatedEvent {
  readonly type: 'auth-updated'
  readonly instanceId: string
  readonly userId: string
}

/** 同实例主动退出登录事件；仅通知同一 instanceId 的其他标签页，不同实例互不影响。 */
export interface AuthClearedEvent {
  readonly type: 'auth-cleared'
  readonly instanceId: string
}

type AuthChannelEvent =
  | GatewayTokenWebLoginDisabledEvent
  | AuthUpdatedEvent
  | AuthClearedEvent

/** 校验策略广播事件是否严格命中当前标签页的同一 Gateway 地址与同一持久实例 ID。 */
export function matchesGatewayInstanceTarget(
  event: unknown,
  localTarget: GatewayInstanceTarget,
): event is GatewayTokenWebLoginDisabledEvent {
  if (!event || typeof event !== 'object') return false
  const candidate = event as Partial<GatewayTokenWebLoginDisabledEvent>
  if (candidate.type !== 'gateway-token-web-login-disabled') return false
  if (
    typeof candidate.gatewayAddress !== 'string' || !candidate.gatewayAddress ||
    typeof candidate.instanceId !== 'string' || !candidate.instanceId ||
    !localTarget.gatewayAddress || !localTarget.instanceId
  ) {
    return false
  }
  return (
    candidate.gatewayAddress === localTarget.gatewayAddress &&
    candidate.instanceId === localTarget.instanceId
  )
}

/** 校验用户认证同步事件是否严格命中当前标签页绑定的持久实例 ID。 */
export function matchesAuthSyncInstance(
  event: unknown,
  localInstanceId: string | undefined,
): event is AuthUpdatedEvent | AuthClearedEvent {
  if (!event || typeof event !== 'object' || !localInstanceId) return false
  const candidate = event as Record<string, unknown>
  if (typeof candidate.instanceId !== 'string' || candidate.instanceId !== localInstanceId) {
    return false
  }
  if (candidate.type === 'auth-cleared') return true
  if (candidate.type === 'auth-updated') {
    return typeof candidate.userId === 'string' && candidate.userId.length > 0
  }
  return false
}

/**
 * 向同源其他标签页广播「指定实例已关闭 Web 端 Token 登录」事件。
 * 严格附带 gatewayAddress 与 instanceId，避免同源不同基础路径或不同实例相互影响。
 */
export function broadcastGatewayTokenWebLoginDisabled(target: GatewayInstanceTarget): void {
  if (!target.gatewayAddress || !target.instanceId) return
  postAuthChannelMessage({
    type: 'gateway-token-web-login-disabled',
    gatewayAddress: target.gatewayAddress,
    instanceId: target.instanceId,
  })
}

/** 向同源其他标签页广播「指定实例用户 JWT 已更新（如改密续签）」事件，不传递明文 Token。 */
export function broadcastAuthUpdated(target: { readonly instanceId: string; readonly userId: string }): void {
  if (!target.instanceId || !target.userId) return
  postAuthChannelMessage({
    type: 'auth-updated',
    instanceId: target.instanceId,
    userId: target.userId,
  })
}

/** 向同源其他标签页广播「指定实例已主动退出登录」事件，仅影响同一 instanceId 的标签页。 */
export function broadcastAuthCleared(target: { readonly instanceId: string }): void {
  if (!target.instanceId) return
  postAuthChannelMessage({
    type: 'auth-cleared',
    instanceId: target.instanceId,
  })
}

/**
 * 订阅同一实例的 Web 端 Token 登录关闭通知；仅当 gatewayAddress 与 instanceId 均匹配时触发回调。
 */
export function subscribeGatewayTokenWebLoginDisabled(
  getLocalTarget: () => GatewayInstanceTarget,
  onMatched: () => void,
): () => void {
  return listenAuthChannel((payload) => {
    if (matchesGatewayInstanceTarget(payload, getLocalTarget())) {
      onMatched()
    }
  })
}

/** 订阅同一 instanceId 的跨标签页登录态续签与退出同步事件；不同实例完全隔离。 */
export function subscribeAuthSync(
  getLocalInstanceId: () => string | undefined,
  handlers: {
    readonly onAuthUpdated?: (event: AuthUpdatedEvent) => void
    readonly onAuthCleared?: (event: AuthClearedEvent) => void
  },
): () => void {
  return listenAuthChannel((payload) => {
    if (!matchesAuthSyncInstance(payload, getLocalInstanceId())) return
    if (payload.type === 'auth-updated') {
      handlers.onAuthUpdated?.(payload)
      return
    }
    handlers.onAuthCleared?.(payload)
  })
}

function postAuthChannelMessage(payload: AuthChannelEvent): void {
  if (typeof globalThis.BroadcastChannel === 'function') {
    try {
      const channel = new globalThis.BroadcastChannel(AUTH_POLICY_CHANNEL_NAME)
      channel.postMessage(payload)
      channel.close()
      return
    } catch {
      // 浏览器受限时降级至 storage 事件通知。
    }
  }
  try {
    globalThis.localStorage?.setItem(
      AUTH_POLICY_STORAGE_KEY,
      JSON.stringify({ ...payload, nonce: `${Date.now()}-${Math.random()}` }),
    )
    globalThis.localStorage?.removeItem(AUTH_POLICY_STORAGE_KEY)
  } catch {
    // 禁用存储时静默降级，其他标签页在下次请求收到 401 时仍会自动清理。
  }
}

function listenAuthChannel(onPayload: (payload: unknown) => void): () => void {
  if (typeof globalThis.BroadcastChannel === 'function') {
    try {
      const channel = new globalThis.BroadcastChannel(AUTH_POLICY_CHANNEL_NAME)
      channel.onmessage = (event: MessageEvent<unknown>) => {
        onPayload(event.data)
      }
      return () => {
        channel.onmessage = null
        channel.close()
      }
    } catch {
      // 降级至 storage 事件监听。
    }
  }

  if (typeof globalThis.addEventListener !== 'function') {
    return () => undefined
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== AUTH_POLICY_STORAGE_KEY || !event.newValue) return
    try {
      onPayload(JSON.parse(event.newValue))
    } catch {
      // 忽略损坏的跨标签页通知载荷。
    }
  }
  globalThis.addEventListener('storage', onStorage)
  return () => {
    globalThis.removeEventListener('storage', onStorage)
  }
}
