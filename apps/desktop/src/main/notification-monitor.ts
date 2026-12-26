import fs from 'node:fs'
import { Agent, request } from 'node:http'
import path from 'node:path'
import {
  EVENT_STREAM_PROTOCOL,
  EVENT_STREAM_TICKET_PREFIX,
  formatNotificationMessage,
  isGatewayResponse,
  isNotificationEventEnabled,
  type EventStreamServerMessage,
  type NotificationAttentionItem,
  type NotificationEventPayload,
  type NotificationPreferences,
} from '@keiko/protocol/gateway'
import { DEFAULT_USER_AGENT } from '@keiko/protocol/http'
import type { DesktopNotificationManager } from './notifications.js'

const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000] as const
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/

/** 最小化 WebSocket 接口，便于默认绑定全局 WebSocket 且单测可注入内存替身。 */
export interface MonitorWebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export interface DesktopNotificationMonitorOptions {
  /** 返回当前允许后台监听的本机回环 Gateway 地址；不可用或不应监听时返回 null。 */
  resolveTarget: () => { baseUrl: string; dataRoot: string } | null
  getPreferences: () => NotificationPreferences
  notifications: DesktopNotificationManager
  /** 可选自定义票据签发函数（默认读取本机 gateway-token 走回环 HTTP 绕过代理申请）。 */
  issueTicket?: (baseUrl: string, dataRoot: string) => Promise<string>
  /** 可选 WebSocket 构造函数，默认使用 Node/Electron 全局 WebSocket。 */
  createWebSocket?: (url: string, protocols: string[]) => MonitorWebSocketLike
  /** 可选退避数组，供单测缩短重试延迟。 */
  backoffMs?: readonly number[]
}

/**
 * 桌面端托盘无窗口态后台通知监听器：
 * - 仅在主窗口关闭销毁（tray 保活）、Gateway 就绪、用户保持登录态且开启通知时运行；
 * - 复用控制面 `/v1/streams/events` 的 `notifications` 频道，兼容受管与外部本地 Gateway；
 * - 窗口重开且渲染页接管后立即停止，避免双连接与重复提醒。
 */
export class DesktopNotificationMonitor {
  private active = false
  private generation = 0
  private socket: MonitorWebSocketLike | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private attempt = 0
  private attention: readonly NotificationAttentionItem[] = []
  private readonly backoffMs: readonly number[]

  constructor(private readonly options: DesktopNotificationMonitorOptions) {
    this.backoffMs = options.backoffMs ?? RECONNECT_BACKOFF_MS
  }

  isRunning(): boolean {
    return this.active
  }

  /** 根据最新窗口、认证、Gateway 与通知偏好状态自动启停后台监听。 */
  reconcile(): void {
    const prefs = this.options.getPreferences()
    const target = this.options.resolveTarget()
    const shouldRun = Boolean(target && prefs.enabled)
    if (!shouldRun) {
      this.stop()
      if (!prefs.enabled && this.options.notifications.isRendererAuthenticated()) {
        // 用户关闭总开关时保持静默并清除托盘角标。
        this.attention = []
        this.options.notifications.setBadgeCount(0, { attentionCount: 0, firstSessionId: undefined })
      }
      return
    }
    if (this.active) return
    this.active = true
    this.attempt = 0
    void this.connect()
  }

  /** 立即停止后台监听、取消重连并关闭底层 WebSocket。 */
  stop(): void {
    if (!this.active && !this.socket && !this.reconnectTimer) return
    this.active = false
    this.generation += 1
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    const current = this.socket
    this.socket = null
    if (current) {
      try { current.close(1000, 'renderer-takeover') } catch { /* 忽略已关闭连接。 */ }
    }
  }

  private async connect(): Promise<void> {
    if (!this.active) return
    const gen = ++this.generation
    const target = this.options.resolveTarget()
    const prefs = this.options.getPreferences()
    if (!target || !prefs.enabled) {
      this.stop()
      return
    }

    let ticket: string
    try {
      ticket = this.options.issueTicket
        ? await this.options.issueTicket(target.baseUrl, target.dataRoot)
        : await requestLoopbackEventTicket(target.baseUrl, target.dataRoot)
    } catch {
      if (gen === this.generation && this.active) this.scheduleReconnect(gen)
      return
    }

    if (gen !== this.generation || !this.active) return
    if (!TICKET_PATTERN.test(ticket)) {
      this.scheduleReconnect(gen)
      return
    }

    const wsUrl = new URL('./v1/streams/events', target.baseUrl.endsWith('/') ? target.baseUrl : `${target.baseUrl}/`)
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'

    const createWs = this.options.createWebSocket ?? ((url, protocols) => {
      const WsCtor = globalThis.WebSocket as unknown as new (u: string, p: string[]) => MonitorWebSocketLike
      return new WsCtor(url, protocols)
    })

    let socket: MonitorWebSocketLike
    try {
      socket = createWs(wsUrl.toString(), [EVENT_STREAM_PROTOCOL, `${EVENT_STREAM_TICKET_PREFIX}${ticket}`])
    } catch {
      if (gen === this.generation && this.active) this.scheduleReconnect(gen)
      return
    }
    this.socket = socket

    socket.addEventListener('message', ({ data }) => {
      if (gen !== this.generation || !this.active || this.socket !== socket) return
      let message: EventStreamServerMessage
      try {
        message = JSON.parse(String(data)) as EventStreamServerMessage
      } catch {
        return
      }
      if (message.type === 'ready') {
        this.attempt = 0
        try {
          socket.send(JSON.stringify({ type: 'subscribe', subId: 'desktop-notifications', channel: 'notifications' }))
        } catch {
          // 发送失败交由 close 重连。
        }
        return
      }
      if (message.type !== 'event') return
      if (message.event === 'notifications.snapshot' || message.event === 'notifications.attention_changed') {
        this.attention = message.data.attention
        this.syncBadge()
      } else if (message.event === 'notification.event') {
        this.handleIncomingEvent(message.data)
      }
    })

    const onDisconnect = () => {
      if (gen !== this.generation || this.socket !== socket) return
      this.socket = null
      if (this.active) this.scheduleReconnect(gen)
    }
    socket.addEventListener('close', onDisconnect)
    socket.addEventListener('error', onDisconnect)
  }

  private handleIncomingEvent(event: NotificationEventPayload): void {
    const prefs = this.options.getPreferences()
    if (!isNotificationEventEnabled(prefs, event.kind)) return

    if (event.kind === 'run_completed' || event.kind === 'run_failed') {
      this.options.notifications.recordTrayUnread(event.sessionId, event.kind)
      this.syncBadge()
    }

    const formatted = formatNotificationMessage(event, { showPreview: prefs.showPreview })
    this.options.notifications.notify({
      id: event.id,
      title: formatted.title,
      body: formatted.body,
      sessionId: event.sessionId,
      silent: !prefs.soundEnabled,
      urgency: formatted.urgency,
    })
  }

  private syncBadge(): void {
    const prefs = this.options.getPreferences()
    if (!prefs.enabled) {
      this.options.notifications.setBadgeCount(0, { attentionCount: 0, firstSessionId: undefined })
      return
    }
    const attentionSessions = new Set<string>()
    for (const item of this.attention) {
      if (
        (item.kind === 'waiting_approval' && !prefs.events.approvalRequested) ||
        (item.kind === 'waiting_input' && !prefs.events.questionRequested) ||
        (item.kind === 'interrupted' && !prefs.events.runInterrupted)
      ) {
        continue
      }
      attentionSessions.add(item.sessionId)
    }
    const unreadSessions = this.options.notifications.getTrayUnreadSessionIds()
    const totalSessions = new Set<string>([...attentionSessions, ...unreadSessions])
    const firstSessionId = this.attention.find((item) => attentionSessions.has(item.sessionId))?.sessionId
      ?? unreadSessions.values().next().value
    this.options.notifications.setBadgeCount(totalSessions.size, {
      attentionCount: attentionSessions.size,
      firstSessionId,
    })
  }

  private scheduleReconnect(gen: number): void {
    if (this.reconnectTimer) return
    const delay = this.backoffMs[Math.min(this.attempt, this.backoffMs.length - 1)] ?? 10_000
    this.attempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (gen !== this.generation || !this.active) return
      void this.connect()
    }, delay)
    this.reconnectTimer.unref()
  }
}

/** 经本机回环 HTTP（显式绕过代理）读取本地 gateway-token 并换取一次性事件流票据。 */
async function requestLoopbackEventTicket(baseUrl: string, dataRoot: string): Promise<string> {
  const tokenPath = path.join(dataRoot, 'config', 'gateway-token')
  const token = fs.readFileSync(tokenPath, 'utf8').trim()
  if (!token) throw new Error('本地 gateway-token 不可用')

  const ticketUrl = new URL('./v1/events/tickets', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  const agent = new Agent({ proxyEnv: {}, keepAlive: false })
  try {
    const body = await new Promise<unknown>((resolve, reject) => {
      const req = request(ticketUrl, {
        agent,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Keiko-Client': 'desktop',
          'User-Agent': DEFAULT_USER_AGENT,
        },
      })
      const timer = setTimeout(() => req.destroy(new Error('事件流票据请求超时')), 4_000)
      req.once('close', () => clearTimeout(timer))
      req.once('error', reject)
      req.once('response', (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error(`事件流票据请求返回 HTTP ${res.statusCode ?? 0}`))
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 64 * 1024) req.destroy(new Error('票据响应过大'))
          else chunks.push(chunk)
        })
        res.once('error', reject)
        res.once('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) }
          catch (cause) { reject(cause) }
        })
      })
      req.end()
    })
    if (!isGatewayResponse(body) || body.code !== 0) {
      throw new Error('事件流票据响应无效')
    }
    const ticket = (body.data as { ticket?: unknown })?.ticket
    if (typeof ticket !== 'string' || !TICKET_PATTERN.test(ticket)) {
      throw new Error('事件流票据格式无效')
    }
    return ticket
  } finally {
    agent.destroy()
  }
}
