import type { NotificationPreferences, NotificationTriggerPolicy } from '@keiko/protocol/gateway'

const PEER_TTL_MS = 60_000
const CLAIM_WAIT_MS = 60
const MAX_CLAIMED_IDS = 128

/** 单个浏览器标签页的实时在线与聚焦上下文。 */
export interface TabPresenceState {
  focused: boolean
  visible: boolean
  activeSessionId: string | null
}

interface PeerPresenceRecord extends TabPresenceState {
  tabId: string
  updatedAt: number
}

type CoordinatorMessage =
  | { type: 'hello'; tabId: string; state: TabPresenceState }
  | { type: 'state'; tabId: string; state: TabPresenceState }
  | { type: 'bye'; tabId: string }
  | { type: 'claimed'; tabId: string; eventId: string }
  | { type: 'session-read'; tabId: string; sessionId: string }
  | { type: 'preferences-updated'; tabId: string; preferences: NotificationPreferences }

/** 跨标签广播通道最小抽象，便于单测注入内存通道替身。 */
export interface BroadcastChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null
  postMessage(message: unknown): void
  close(): void
}

export interface NotificationTabCoordinatorOptions {
  instanceId: string
  tabId?: string
  claimWaitMs?: number
  now?: () => number
  createChannel?: (name: string) => BroadcastChannelLike | null
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  onPeerSessionRead?: (sessionId: string) => void
  onPeerPreferencesUpdated?: (preferences: NotificationPreferences) => void
}

/**
 * 浏览器多标签页通知协调器（严格按 Gateway instanceId 隔离）：
 * - 实时同步各标签页焦点与当前会话，若其他标签页正聚焦查看目标会话则抑制重复弹窗；
 * - 对同一通知事件 ID 执行确定性 leader 抢占 + localStorage 去重环，确保多标签只弹一次系统通知；
 * - 任一标签页查看会话或修改偏好后同步通知同实例其他标签页清除未读与更新配置。
 */
export class NotificationTabCoordinator {
  readonly tabId: string
  private readonly claimStorageKey: string
  private readonly claimWaitMs: number
  private readonly now: () => number
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null
  private readonly channel: BroadcastChannelLike | null
  private readonly peers = new Map<string, PeerPresenceRecord>()
  private readonly claimedIds = new Set<string>()
  private localState: TabPresenceState = { focused: false, visible: true, activeSessionId: null }
  private disposed = false

  constructor(private readonly options: NotificationTabCoordinatorOptions) {
    this.tabId = options.tabId ?? createTabId()
    this.claimStorageKey = `keiko.notifications.claimed.v1:${options.instanceId}`
    this.claimWaitMs = options.claimWaitMs ?? CLAIM_WAIT_MS
    this.now = options.now ?? (() => Date.now())
    this.storage = options.storage !== undefined ? options.storage : resolveStorage()
    const channelName = `keiko.notifications.v1:${options.instanceId}`
    this.channel = options.createChannel
      ? options.createChannel(channelName)
      : createDefaultChannel(channelName)

    if (this.channel) {
      this.channel.onmessage = (event) => {
        this.handleMessage(event.data)
      }
      this.post({ type: 'hello', tabId: this.tabId, state: this.localState })
    }
  }

  /** 更新本标签页的焦点、可见性与当前查看会话，并广播给同实例其他标签页。 */
  updateLocalPresence(state: TabPresenceState): void {
    this.localState = { ...state }
    this.post({ type: 'state', tabId: this.tabId, state: this.localState })
  }

  /** 判断同实例其他活跃标签页是否正在前台查看同一会话或满足前景抑制条件。 */
  getSiblingSuppression(
    sessionId: string,
    triggerPolicy: NotificationTriggerPolicy,
  ): { suppressed: boolean; siblingViewingSameSession: boolean } {
    this.pruneStalePeers()
    let siblingViewingSameSession = false
    let siblingFocused = false
    for (const peer of this.peers.values()) {
      if (!peer.focused || !peer.visible) continue
      siblingFocused = true
      if (peer.activeSessionId === sessionId) {
        siblingViewingSameSession = true
        break
      }
    }
    if (triggerPolicy === 'always') {
      return { suppressed: false, siblingViewingSameSession }
    }
    if (triggerPolicy === 'background_only') {
      return { suppressed: siblingFocused, siblingViewingSameSession }
    }
    return { suppressed: siblingViewingSameSession, siblingViewingSameSession }
  }

  /**
   * 抢占单个离散事件的系统通知与提示音展示权。
   * 活跃标签页中 tabId 最小者为 leader 立即抢占，其余标签页短暂退让后复查，避免并发双弹。
   */
  async claimEventPresentation(eventId: string): Promise<boolean> {
    if (this.disposed || !eventId) return false
    if (this.isAlreadyClaimed(eventId)) return false

    this.pruneStalePeers()
    const isLeader = this.isPresentationLeader()
    if (!isLeader && this.claimWaitMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, this.claimWaitMs)
      })
    }
    if (this.disposed) return false
    if (this.isAlreadyClaimed(eventId)) return false

    this.rememberClaimed(eventId)
    this.post({ type: 'claimed', tabId: this.tabId, eventId })
    return true
  }

  broadcastSessionRead(sessionId: string): void {
    if (!sessionId) return
    this.post({ type: 'session-read', tabId: this.tabId, sessionId })
  }

  broadcastPreferencesUpdated(preferences: NotificationPreferences): void {
    this.post({ type: 'preferences-updated', tabId: this.tabId, preferences })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.post({ type: 'bye', tabId: this.tabId })
    try {
      this.channel?.close()
    } catch {
      // 忽略关闭异常。
    }
    this.peers.clear()
  }

  private isPresentationLeader(): boolean {
    for (const peerId of this.peers.keys()) {
      if (peerId < this.tabId) return false
    }
    return true
  }

  private handleMessage(raw: unknown): void {
    if (this.disposed || !raw || typeof raw !== 'object') return
    const msg = raw as Partial<CoordinatorMessage>
    if (typeof msg.tabId !== 'string' || msg.tabId === this.tabId) return

    if (msg.type === 'hello' && msg.state) {
      this.peers.set(msg.tabId, { ...msg.state, tabId: msg.tabId, updatedAt: this.now() })
      this.post({ type: 'state', tabId: this.tabId, state: this.localState })
    } else if (msg.type === 'state' && msg.state) {
      this.peers.set(msg.tabId, { ...msg.state, tabId: msg.tabId, updatedAt: this.now() })
    } else if (msg.type === 'bye') {
      this.peers.delete(msg.tabId)
    } else if (msg.type === 'claimed' && typeof msg.eventId === 'string') {
      this.addLocalClaim(msg.eventId)
    } else if (msg.type === 'session-read' && typeof msg.sessionId === 'string') {
      this.options.onPeerSessionRead?.(msg.sessionId)
    } else if (msg.type === 'preferences-updated' && msg.preferences) {
      this.options.onPeerPreferencesUpdated?.(msg.preferences)
    }
  }

  private pruneStalePeers(): void {
    const cutoff = this.now() - PEER_TTL_MS
    for (const [peerId, record] of this.peers) {
      if (record.updatedAt < cutoff) this.peers.delete(peerId)
    }
  }

  private isAlreadyClaimed(eventId: string): boolean {
    if (this.claimedIds.has(eventId)) return true
    const persisted = this.readPersistedClaims()
    if (persisted.includes(eventId)) {
      this.addLocalClaim(eventId)
      return true
    }
    return false
  }

  private rememberClaimed(eventId: string): void {
    this.addLocalClaim(eventId)
    if (!this.storage) return
    try {
      const existing = this.readPersistedClaims().filter((id) => id !== eventId)
      existing.push(eventId)
      const trimmed = existing.slice(-MAX_CLAIMED_IDS)
      this.storage.setItem(this.claimStorageKey, JSON.stringify(trimmed))
    } catch {
      // 存储受限时依赖内存与 BroadcastChannel 防重。
    }
  }

  private addLocalClaim(eventId: string): void {
    if (this.claimedIds.has(eventId)) return
    this.claimedIds.add(eventId)
    if (this.claimedIds.size > MAX_CLAIMED_IDS) {
      const oldest = this.claimedIds.values().next().value
      if (oldest !== undefined) this.claimedIds.delete(oldest)
    }
  }

  private readPersistedClaims(): string[] {
    if (!this.storage) return []
    try {
      const raw = this.storage.getItem(this.claimStorageKey)
      if (!raw) return []
      const parsed = JSON.parse(raw) as unknown
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
    } catch {
      return []
    }
  }

  private post(message: CoordinatorMessage): void {
    try {
      this.channel?.postMessage(message)
    } catch {
      // 忽略关闭期间发送异常。
    }
  }
}

function createTabId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID()
    }
  } catch {
    // 回退时间戳随机 ID。
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function resolveStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof globalThis.localStorage === 'undefined' ? null : globalThis.localStorage
  } catch {
    return null
  }
}

function createDefaultChannel(name: string): BroadcastChannelLike | null {
  try {
    if (typeof globalThis.BroadcastChannel !== 'function') return null
    const native = new globalThis.BroadcastChannel(name)
    let currentHandler: ((event: { data: unknown }) => void) | null = null
    return {
      get onmessage() {
        return currentHandler
      },
      set onmessage(handler) {
        currentHandler = handler
        native.onmessage = handler ? (ev) => { handler({ data: ev.data }) } : null
      },
      postMessage: (message: unknown) => { native.postMessage(message) },
      close: () => { native.close() },
    }
  } catch {
    return null
  }
}
