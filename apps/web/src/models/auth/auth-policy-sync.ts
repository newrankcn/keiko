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

/** 校验广播事件是否严格命中当前标签页的同一 Gateway 地址与同一持久实例 ID。 */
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

/**
 * 向同源其他标签页广播「指定实例已关闭 Web 端 Token 登录」事件。
 * 严格附带 gatewayAddress 与 instanceId，避免同源不同基础路径或不同实例相互影响。
 */
export function broadcastGatewayTokenWebLoginDisabled(target: GatewayInstanceTarget): void {
  if (!target.gatewayAddress || !target.instanceId) return
  const payload: GatewayTokenWebLoginDisabledEvent = {
    type: 'gateway-token-web-login-disabled',
    gatewayAddress: target.gatewayAddress,
    instanceId: target.instanceId,
  }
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

/**
 * 订阅同一实例的 Web 端 Token 登录关闭通知；仅当 gatewayAddress 与 instanceId 均匹配时触发回调。
 */
export function subscribeGatewayTokenWebLoginDisabled(
  getLocalTarget: () => GatewayInstanceTarget,
  onMatched: () => void,
): () => void {
  const handlePayload = (payload: unknown) => {
    if (matchesGatewayInstanceTarget(payload, getLocalTarget())) {
      onMatched()
    }
  }

  if (typeof globalThis.BroadcastChannel === 'function') {
    try {
      const channel = new globalThis.BroadcastChannel(AUTH_POLICY_CHANNEL_NAME)
      channel.onmessage = (event: MessageEvent<unknown>) => {
        handlePayload(event.data)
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
      handlePayload(JSON.parse(event.newValue))
    } catch {
      // 忽略损坏的跨标签页通知载荷。
    }
  }
  globalThis.addEventListener('storage', onStorage)
  return () => {
    globalThis.removeEventListener('storage', onStorage)
  }
}
