import type { RunEvent, SessionInputSnapshot } from '@keiko/protocol/domain'
import {
  EVENT_STREAM_PROTOCOL,
  EVENT_STREAM_TICKET_PREFIX,
  GATEWAY_ERROR_CODES,
  type AutomationChangeEvent,
  type BrowserStateView,
  type EventStreamClientMessage,
  type EventStreamServerMessage,
  type EventStreamSubscribeTarget,
  type EventStreamTicket,
  type GatewayHttpErrorName,
  type NotificationEventPayload,
  type NotificationsSnapshot,
  type SessionEventSnapshot,
  type SessionEventStatePatch,
  type SessionListItem,
} from '@keiko/protocol/gateway'

const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/
const OPEN_TIMEOUT_MS = 20_000
const STABLE_CONNECTION_MS = 15_000
const DEFAULT_IDLE_CLOSE_MS = 500
const NON_RETRYABLE_ERROR_CODES = new Set<string>([
  GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED,
  GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID,
  'FORBIDDEN_CORS',
  GATEWAY_ERROR_CODES.GATEWAY_PROTOCOL_MISMATCH,
  GATEWAY_ERROR_CODES.PERMISSION_DENIED,
])

/** 频道级业务或权限异常（单频道终止，不影响同连接其他频道）。 */
export class EventStreamChannelError extends Error {
  readonly code: GatewayHttpErrorName

  constructor(code: GatewayHttpErrorName, message: string) {
    super(message)
    this.name = 'EventStreamChannelError'
    this.code = code
  }
}

/** 全局会话概览频道回调。 */
export interface SessionOverviewSubscriptionHandlers {
  onSnapshot: (sessions: readonly SessionListItem[]) => void
  onChanged: (session: SessionListItem) => void
  onRemoved: (sessionId: string) => void
  onError?: (error: Error) => void
  onAuthError?: (error: Error) => void
  onDisconnected?: (error?: Error) => void
  onReconnected?: () => void
}

/** 单会话统一事件频道选项与回调；断线重连自动携带最新已交付游标续读。 */
export interface SessionEventsSubscriptionOptions {
  afterId?: string
  onSnapshot?: (snapshot: SessionEventSnapshot) => void
  onEvent: (event: RunEvent & { recordId: string }) => void
  onInputs?: (snapshot: SessionInputSnapshot) => void
  onState?: (state: SessionEventStatePatch) => void
  onDeleted?: (sessionId: string) => void
  onError?: (error: Error) => void
  onAuthError?: (error: Error) => void
  onDisconnected?: (error?: Error) => void
  onReconnected?: () => void
}

/** 托管浏览器状态频道回调；断连时立即通知上层取消未决输入。 */
export interface BrowserStatusSubscriptionHandlers {
  onState: (state: BrowserStateView) => void
  onError?: (error: Error) => void
  onAuthError?: (error: Error) => void
  onDisconnected?: (error?: Error) => void
  onReconnected?: () => void
}

/** 实时消息通知频道回调；复用控制面单条 WebSocket 接收待处理快照与离散通知事件。 */
export interface NotificationsSubscriptionHandlers {
  onSnapshot: (snapshot: NotificationsSnapshot) => void
  onEvent: (event: NotificationEventPayload) => void
  onAttentionChanged: (snapshot: NotificationsSnapshot) => void
  onError?: (error: Error) => void
  onAuthError?: (error: Error) => void
  onDisconnected?: (error?: Error) => void
  onReconnected?: () => void
}

/** 自动化规则与执行日志轻量变更唤醒频道回调。 */
export interface AutomationsSubscriptionHandlers {
  onChanged: (event: AutomationChangeEvent) => void
  onError?: (error: Error) => void
  onAuthError?: (error: Error) => void
  onDisconnected?: (error?: Error) => void
  onReconnected?: () => void
}

export interface EventStreamClientOptions {
  getEndpoint: () => URL
  issueTicket: (signal: AbortSignal) => Promise<EventStreamTicket>
  /** 可选自定义重连退避时间计算函数，便于测试注入短延迟。 */
  backoffMs?: (attempt: number) => number
  /** 所有订阅归零后延迟关闭底层 WS 的时间，避免切换会话瞬断重连。 */
  idleCloseMs?: number
  /** 可选托管浏览器快照校验函数；由上层客户端注入协议版本守卫。 */
  validateBrowserState?: (state: BrowserStateView) => BrowserStateView
}

interface InternalSubscription {
  readonly subId: string
  readonly buildTarget: () => EventStreamSubscribeTarget
  readonly onMessage: (message: Extract<EventStreamServerMessage, { type: 'event' }>) => void
  readonly onChannelError: (error: EventStreamChannelError) => void
  readonly onDisconnected?: (error?: Error) => void
  readonly onReconnected?: () => void
  readonly onAuthError?: (error: Error) => void
  readonly onResetTransient?: () => void
}

/** 计算带轻微抖动的指数退避延迟（250ms 起步，上限 5s）。 */
export function defaultEventStreamBackoffMs(attempt: number): number {
  const base = Math.min(250 * 2 ** Math.max(0, attempt - 1), 5_000)
  const jitter = 0.85 + Math.random() * 0.3
  return Math.round(base * jitter)
}

function isNonRetryableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && NON_RETRYABLE_ERROR_CODES.has(code)
}

function isAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return code === GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED || code === GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID
}

/**
 * 控制面多路复用 WebSocket 客户端。
 * 多个频道共享单条 WS 连接，断线后按指数退避自动重连并恢复全部活跃订阅。
 */
export class EventStreamClient {
  private readonly subscriptions = new Map<string, InternalSubscription>()
  private readonly backoffMs: (attempt: number) => number
  private readonly idleCloseMs: number
  private nextSubSeq = 0
  private socket: WebSocket | null = null
  private ready = false
  private hasConnectedOnce = false
  private readyAt = 0
  private attempts = 0
  private connectAbort: AbortController | null = null
  private openTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private idleCloseTimer: ReturnType<typeof setTimeout> | undefined
  private generation = 0

  constructor(private readonly options: EventStreamClientOptions) {
    this.backoffMs = options.backoffMs ?? defaultEventStreamBackoffMs
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS
  }

  /** 订阅全局会话概览；自动组装分批快照并在完成时原子交付。 */
  subscribeOverview(handlers: SessionOverviewSubscriptionHandlers): () => void {
    let snapshotIndex = 0
    let snapshotBuffer: SessionListItem[] = []
    let snapshotDone = false

    const resetTransient = () => {
      snapshotIndex = 0
      snapshotBuffer = []
      snapshotDone = false
    }

    return this.mount({
      buildTarget: () => ({ channel: 'sessions.overview' }),
      onResetTransient: resetTransient,
      onMessage: (message) => {
        if (message.event === 'overview.snapshot') {
          if (snapshotDone || message.data.index !== snapshotIndex) {
            resetTransient()
            if (message.data.index !== 0) return
          }
          snapshotIndex++
          snapshotBuffer.push(...message.data.sessions)
          if (message.data.done) {
            snapshotDone = true
            const items = snapshotBuffer
            snapshotBuffer = []
            handlers.onSnapshot(items)
          }
          return
        }
        if (!snapshotDone) return
        if (message.event === 'overview.changed') {
          handlers.onChanged(message.data.session)
        } else if (message.event === 'overview.removed') {
          handlers.onRemoved(message.data.sessionId)
        }
      },
      onChannelError: (error) => handlers.onError?.(error),
      onDisconnected: handlers.onDisconnected,
      onReconnected: handlers.onReconnected,
      onAuthError: (error) => {
        handlers.onAuthError?.(error)
        handlers.onError?.(error)
      },
    })
  }

  /** 订阅单个会话的统一事件流（Run 事件、输入队列与会话状态）；重连自动从最新游标续读。 */
  subscribeSession(sessionId: string, options: SessionEventsSubscriptionOptions): () => void {
    let cursor = options.afterId

    const unsubscribe = this.mount({
      buildTarget: () => ({
        channel: 'session',
        sessionId,
        ...(cursor !== undefined ? { afterId: cursor } : {}),
      }),
      onMessage: (message) => {
        if (message.event === 'session.snapshot') {
          if (message.data.sessionId !== sessionId) return
          if (cursor === undefined) cursor = message.data.latestRecordId
          options.onSnapshot?.(message.data)
        } else if (message.event === 'run.event') {
          if (cursor !== undefined) {
            try {
              if (BigInt(message.cursor) <= BigInt(cursor)) return
            } catch {
              return
            }
          }
          cursor = message.cursor
          options.onEvent(message.data)
        } else if (message.event === 'session.inputs') {
          if (message.data.sessionId !== sessionId) return
          options.onInputs?.(message.data)
        } else if (message.event === 'session.state') {
          if (message.data.sessionId !== sessionId) return
          options.onState?.(message.data)
        } else if (message.event === 'session.deleted') {
          if (message.data.sessionId !== sessionId) return
          unsubscribe()
          options.onDeleted?.(message.data.sessionId)
        }
      },
      onChannelError: (error) => {
        unsubscribe()
        options.onError?.(error)
      },
      onDisconnected: options.onDisconnected,
      onReconnected: options.onReconnected,
      onAuthError: (error) => {
        options.onAuthError?.(error)
        options.onError?.(error)
      },
    })
    return unsubscribe
  }

  /** 订阅托管浏览器运行状态，复用控制面单条 WebSocket。 */
  subscribeBrowserStatus(handlers: BrowserStatusSubscriptionHandlers): () => void {
    const unsubscribe = this.mount({
      buildTarget: () => ({ channel: 'browser.status' }),
      onMessage: (message) => {
        if (message.event !== 'browser.state') return
        try {
          const state = this.options.validateBrowserState
            ? this.options.validateBrowserState(message.data)
            : message.data
          handlers.onState(state)
        } catch (cause) {
          handlers.onError?.(cause instanceof Error ? cause : new Error(String(cause)))
        }
      },
      onChannelError: (error) => {
        unsubscribe()
        handlers.onError?.(error)
      },
      onDisconnected: handlers.onDisconnected,
      onReconnected: handlers.onReconnected,
      onAuthError: (error) => {
        handlers.onAuthError?.(error)
        handlers.onError?.(error)
      },
    })
    return unsubscribe
  }

  /** 订阅全局消息通知与待处理提醒频道，复用控制面单条 WebSocket。 */
  subscribeNotifications(handlers: NotificationsSubscriptionHandlers): () => void {
    const unsubscribe = this.mount({
      buildTarget: () => ({ channel: 'notifications' }),
      onMessage: (message) => {
        if (message.event === 'notifications.snapshot') {
          handlers.onSnapshot(message.data)
        } else if (message.event === 'notification.event') {
          handlers.onEvent(message.data)
        } else if (message.event === 'notifications.attention_changed') {
          handlers.onAttentionChanged(message.data)
        }
      },
      onChannelError: (error) => {
        unsubscribe()
        handlers.onError?.(error)
      },
      onDisconnected: handlers.onDisconnected,
      onReconnected: handlers.onReconnected,
      onAuthError: (error) => {
        handlers.onAuthError?.(error)
        handlers.onError?.(error)
      },
    })
    return unsubscribe
  }

  /** 订阅自动化规则与执行日志变更唤醒频道，复用控制面单条 WebSocket。 */
  subscribeAutomations(handlers: AutomationsSubscriptionHandlers): () => void {
    const unsubscribe = this.mount({
      buildTarget: () => ({ channel: 'automations' }),
      onMessage: (message) => {
        if (message.event === 'automations.changed') {
          handlers.onChanged(message.data)
        }
      },
      onChannelError: (error) => {
        unsubscribe()
        handlers.onError?.(error)
      },
      onDisconnected: handlers.onDisconnected,
      onReconnected: handlers.onReconnected,
      onAuthError: (error) => {
        handlers.onAuthError?.(error)
        handlers.onError?.(error)
      },
    })
    return unsubscribe
  }

  /** 显式断开当前底层连接并取消重连（用于登出、切换 Token 或切换 Gateway 实例）。 */
  disconnect(): void {
    this.generation++
    this.clearTimers()
    this.connectAbort?.abort()
    this.connectAbort = null
    this.attempts = 0
    this.hasConnectedOnce = false
    this.closeSocket()
    for (const sub of this.subscriptions.values()) sub.onResetTransient?.()
  }

  /** 凭据轮换后主动重建控制面连接；若当前仍有活跃订阅则立即以新凭据重连。 */
  reconnect(): void {
    this.disconnect()
    if (this.subscriptions.size > 0) void this.connect()
  }

  private mount(config: Omit<InternalSubscription, 'subId'>): () => void {
    const subId = `s${++this.nextSubSeq}`
    const entry: InternalSubscription = { subId, ...config }
    this.subscriptions.set(subId, entry)
    if (this.idleCloseTimer !== undefined) {
      clearTimeout(this.idleCloseTimer)
      this.idleCloseTimer = undefined
    }
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
      this.sendControl({ type: 'subscribe', subId, ...entry.buildTarget() })
    } else if (!this.socket && !this.connectAbort && this.reconnectTimer === undefined) {
      void this.connect()
    }
    return () => {
      if (!this.subscriptions.delete(subId)) return
      if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
        this.sendControl({ type: 'unsubscribe', subId })
      }
      if (this.subscriptions.size === 0) {
        this.scheduleIdleClose()
      }
    }
  }

  private sendControl(message: EventStreamClientMessage): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return
    try {
      this.socket.send(JSON.stringify(message))
    } catch {
      /* 发送失败交由 close 事件统一走重连恢复。 */
    }
  }

  private scheduleIdleClose(): void {
    if (this.idleCloseTimer !== undefined) clearTimeout(this.idleCloseTimer)
    this.idleCloseTimer = setTimeout(() => {
      this.idleCloseTimer = undefined
      if (this.subscriptions.size > 0) return
      this.generation++
      this.clearTimers()
      this.connectAbort?.abort()
      this.connectAbort = null
      this.attempts = 0
      this.hasConnectedOnce = false
      this.closeSocket()
    }, this.idleCloseMs)
  }

  private clearTimers(): void {
    if (this.openTimer !== undefined) { clearTimeout(this.openTimer); this.openTimer = undefined }
    if (this.reconnectTimer !== undefined) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    if (this.idleCloseTimer !== undefined) { clearTimeout(this.idleCloseTimer); this.idleCloseTimer = undefined }
  }

  private closeSocket(): void {
    const current = this.socket
    this.socket = null
    this.ready = false
    this.readyAt = 0
    if (current && current.readyState < WebSocket.CLOSING) {
      try { current.close(1000) } catch { /* 忽略已关闭连接。 */ }
    }
  }

  private async connect(): Promise<void> {
    if (this.subscriptions.size === 0) return
    const gen = ++this.generation
    this.clearTimers()
    this.connectAbort?.abort()
    const abort = new AbortController()
    this.connectAbort = abort

    let ticket: EventStreamTicket
    try {
      ticket = await this.options.issueTicket(abort.signal)
    } catch (cause) {
      if (gen !== this.generation || abort.signal.aborted) return
      this.connectAbort = null
      const error = cause instanceof Error ? cause : new Error(String(cause))
      this.handleFailure(error)
      return
    }

    if (gen !== this.generation || abort.signal.aborted || this.subscriptions.size === 0) {
      if (this.connectAbort === abort) this.connectAbort = null
      return
    }
    this.connectAbort = null

    if (!TICKET_PATTERN.test(ticket.ticket)) {
      this.handleFailure(Object.assign(new Error('事件流连接票据格式无效'), { code: GATEWAY_ERROR_CODES.GATEWAY_PROTOCOL_MISMATCH }))
      return
    }

    const endpoint = this.options.getEndpoint()
    const wsUrl = new URL(endpoint)
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'

    const socket = new WebSocket(wsUrl, [EVENT_STREAM_PROTOCOL, EVENT_STREAM_TICKET_PREFIX + ticket.ticket])
    this.socket = socket
    this.ready = false

    const finishWithError = (error: Error, authRejected = false) => {
      if (gen !== this.generation) return
      if (this.openTimer !== undefined) { clearTimeout(this.openTimer); this.openTimer = undefined }
      const wasReady = this.ready
      const stableDuration = wasReady ? Date.now() - this.readyAt : 0
      this.closeSocket()
      if (stableDuration >= STABLE_CONNECTION_MS) this.attempts = 0
      this.handleFailure(error, authRejected)
    }

    this.openTimer = setTimeout(() => {
      finishWithError(new Error('事件流连接超时'))
    }, OPEN_TIMEOUT_MS)

    socket.addEventListener('open', () => {
      if (gen !== this.generation) return
      if (socket.protocol !== EVENT_STREAM_PROTOCOL) {
        finishWithError(
          Object.assign(new Error('事件流协议不匹配'), { code: GATEWAY_ERROR_CODES.GATEWAY_PROTOCOL_MISMATCH }),
        )
      }
    })

    socket.addEventListener('message', ({ data }) => {
      if (gen !== this.generation || this.socket !== socket) return
      let message: EventStreamServerMessage
      try {
        message = JSON.parse(String(data)) as EventStreamServerMessage
      } catch {
        finishWithError(new Error('事件流收到无效 JSON 帧'))
        return
      }
      if (message.type === 'ready') {
        if (this.ready) return
        if (this.openTimer !== undefined) { clearTimeout(this.openTimer); this.openTimer = undefined }
        this.ready = true
        this.readyAt = Date.now()
        const reconnected = this.hasConnectedOnce
        this.hasConnectedOnce = true
        for (const sub of this.subscriptions.values()) {
          sub.onResetTransient?.()
          if (reconnected) sub.onReconnected?.()
          this.sendControl({ type: 'subscribe', subId: sub.subId, ...sub.buildTarget() })
        }
        return
      }
      if (!this.ready) return
      if (message.type === 'unsubscribed') return
      const sub = this.subscriptions.get(message.subId)
      if (!sub) return
      if (message.type === 'channel.error') {
        sub.onChannelError(new EventStreamChannelError(message.code, message.message))
        return
      }
      if (message.type === 'event') {
        sub.onMessage(message)
      }
    })

    socket.addEventListener('close', (event) => {
      if (gen !== this.generation) return
      if (event.code === 4001) {
        finishWithError(
          Object.assign(new Error('认证已失效，请重新登录'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID }),
          true,
        )
        return
      }
      finishWithError(new Error(this.ready ? '事件流连接已断开' : '无法建立事件流连接，请检查网络与 WebSocket 代理'))
    })
  }

  private handleFailure(error: Error, authRejected = false): void {
    const subs = [...this.subscriptions.values()]
    for (const sub of subs) {
      sub.onResetTransient?.()
      sub.onDisconnected?.(error)
    }
    if (authRejected || isAuthError(error)) {
      for (const sub of subs) sub.onAuthError?.(error)
      return
    }
    if (isNonRetryableError(error)) {
      for (const sub of subs) sub.onChannelError(new EventStreamChannelError(
        ((error as { code?: GatewayHttpErrorName }).code ?? 'INTERNAL_ERROR'),
        error.message,
      ))
      return
    }
    if (this.subscriptions.size === 0) return
    this.attempts = Math.min(this.attempts + 1, 8)
    const delay = this.backoffMs(this.attempts)
    const gen = this.generation
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (gen !== this.generation || this.subscriptions.size === 0) return
      void this.connect()
    }, delay)
  }
}
