import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { WebSocket } from '@fastify/websocket'
import { parseSessionKey, type SessionStore } from '@keiko/protocol'
import {
  EVENT_STREAM_MAX_CLIENT_BYTES,
  EVENT_STREAM_MAX_SUBSCRIPTIONS,
  EVENT_STREAM_PROTOCOL,
  EVENT_STREAM_TICKET_PREFIX,
  GATEWAY_ERROR_CODES,
  type EventStreamClientMessage,
  type EventStreamServerMessage,
  type EventStreamTicket,
  type GatewayHttpErrorName,
  type NotificationEventPayload,
  type NotificationsSnapshot,
  type SessionListItem,
} from '@keiko/protocol/gateway'
import { browserAuthenticationId } from '../../../infrastructure/browser/access.js'
import type { ManagedBrowser } from '../../../infrastructure/browser/managed-browser.js'
import { principalHasPermission, type AuthPrincipal, type AuthService } from '../../../infrastructure/rbac/auth-service.js'
import type { AutomationService } from '../../../infrastructure/automations/automation-service.js'
import type { SessionInputService } from '../../../infrastructure/session-input-service.js'
import { isAllowedOrigin } from '../security.js'
import { computeSessionCapabilities } from './sessions.js'

const TICKET_TTL_MS = 20_000
const MAX_TICKETS = 128
const MAX_CONNECTIONS = 64
const HEARTBEAT_MS = 15_000
const BACKPRESSURE_LIMIT_BYTES = 4 * 1024 * 1024
const OVERVIEW_BATCH_SIZE = 100
const OVERVIEW_BATCH_BYTES = 64 * 1024
const OVERVIEW_DEBOUNCE_MS = 30
const SUB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/
const AFTER_ID_PATTERN = /^(0|[1-9][0-9]*)$/
const MAX_SQLITE_INT64 = 9223372036854775807n

/** 控制面多路复用事件流路由依赖。 */
export interface EventStreamRouteDependencies {
  store: SessionStore
  agentConfig?: import('@keiko/protocol').AgentConfig
  agents?: import('@keiko/protocol').AgentCatalog
  sandboxCapabilities?: import('@keiko/protocol').SandboxCapabilityPort
  inputs?: SessionInputService
  managedBrowser?: ManagedBrowser
  automations?: AutomationService
  authService?: AuthService
  requireAuth: boolean
  allowedOrigins: readonly string[]
}

/** 仅在内存中保存的控制面 WS 票据授权，不落盘、不回传明文凭据。 */
interface EventStreamGrant {
  origin: string
  token: string
  expires: number
  authorize: () => AuthPrincipal | null
}

interface MountedSubscription {
  dispose: () => void
  checkAuth?: (principal: AuthPrincipal) => void
}

function refuse(code: GatewayHttpErrorName, message: string = code): never {
  throw Object.assign(new Error(message), { code })
}

function isValidAfterId(value: unknown): value is string {
  if (typeof value !== 'string' || !AFTER_ID_PATTERN.test(value)) return false
  try {
    return BigInt(value) <= MAX_SQLITE_INT64
  } catch {
    return false
  }
}

function parseClientMessage(raw: string): EventStreamClientMessage | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (typeof record.subId !== 'string' || !SUB_ID_PATTERN.test(record.subId)) return null
  if (record.type === 'unsubscribe') {
    if (Object.keys(record).some((key) => key !== 'type' && key !== 'subId')) return null
    return { type: 'unsubscribe', subId: record.subId }
  }
  if (record.type !== 'subscribe') return null
  if (record.channel === 'sessions.overview') {
    if (Object.keys(record).some((key) => key !== 'type' && key !== 'subId' && key !== 'channel')) return null
    return { type: 'subscribe', subId: record.subId, channel: 'sessions.overview' }
  }
  if (record.channel === 'browser.status') {
    if (Object.keys(record).some((key) => key !== 'type' && key !== 'subId' && key !== 'channel')) return null
    return { type: 'subscribe', subId: record.subId, channel: 'browser.status' }
  }
  if (record.channel === 'notifications') {
    if (Object.keys(record).some((key) => key !== 'type' && key !== 'subId' && key !== 'channel')) return null
    return { type: 'subscribe', subId: record.subId, channel: 'notifications' }
  }
  if (record.channel === 'automations') {
    if (Object.keys(record).some((key) => key !== 'type' && key !== 'subId' && key !== 'channel')) return null
    return { type: 'subscribe', subId: record.subId, channel: 'automations' }
  }
  if (record.channel === 'session') {
    if (Object.keys(record).some((key) => !['type', 'subId', 'channel', 'sessionId', 'afterId'].includes(key))) return null
    if (typeof record.sessionId !== 'string' || !record.sessionId.trim()) return null
    if (record.afterId !== undefined && typeof record.afterId !== 'string') return null
    return {
      type: 'subscribe',
      subId: record.subId,
      channel: 'session',
      sessionId: record.sessionId,
      ...(record.afterId !== undefined ? { afterId: record.afterId } : {}),
    }
  }
  return null
}

/** 读取聚合后的会话列表条目；测试局部替身未实现聚合方法时回退到基础接口。 */
async function readOverviewItems(
  store: SessionStore,
  automations?: AutomationService,
  principal?: AuthPrincipal | null,
  executionContext?: {
    resolveAgent?: (agentId: string) => import('@keiko/protocol').AgentConfig | undefined
    sandboxCapabilities?: import('@keiko/protocol').SandboxCapabilityPort
  },
): Promise<readonly SessionListItem[]> {
  if (typeof store.listSessionsWithActiveStatus === 'function') {
    const items = await store.listSessionsWithActiveStatus()
    return items.map((session) => ({
      ...session,
      capabilities: computeSessionCapabilities(session, automations, principal, executionContext),
    }))
  }
  const items = await store.listSessions()
  return Promise.all(items.map(async (session) => ({
    ...session,
    activeRunStatus: (await store.getActiveRunBySession(session.id))?.status ?? null,
    capabilities: computeSessionCapabilities(session, automations, principal, executionContext),
  })))
}

/** 将控制面多路复用频道挂载到已鉴权的 WebSocket 连接上。 */
function attachEventStream(socket: WebSocket, grant: EventStreamGrant, deps: EventStreamRouteDependencies): void {
  const subscriptions = new Map<string, MountedSubscription>()
  let closed = false
  let alive = true
  const executionContext = (deps.agents || deps.agentConfig || deps.sandboxCapabilities)
    ? {
        resolveAgent: (agentId: string) =>
          deps.agents?.get(agentId) ?? (deps.agentConfig?.id === agentId ? deps.agentConfig : undefined),
        sandboxCapabilities: deps.sandboxCapabilities,
      }
    : undefined

  const send = (message: EventStreamServerMessage): boolean => {
    if (closed || socket.readyState !== socket.OPEN) return false
    if (socket.bufferedAmount > BACKPRESSURE_LIMIT_BYTES) {
      socket.close(1008, 'slow consumer')
      return false
    }
    try {
      socket.send(JSON.stringify(message))
      return true
    } catch {
      socket.terminate()
      return false
    }
  }

  const removeSubscription = (subId: string): void => {
    const existing = subscriptions.get(subId)
    if (!existing) return
    subscriptions.delete(subId)
    existing.dispose()
  }

  const sendChannelError = (subId: string, code: GatewayHttpErrorName, message: string): void => {
    removeSubscription(subId)
    send({ type: 'channel.error', subId, code, message })
  }

  const mountOverviewChannel = (subId: string): void => {
    let disposed = false
    let dirty = false
    let flushing = false
    let initialized = false
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    const known = new Map<string, string>()

    const wake = () => {
      if (disposed || closed) return
      dirty = true
      if (!initialized || flushing || debounceTimer) return
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined
        void flushDiff()
      }, OVERVIEW_DEBOUNCE_MS)
      debounceTimer.unref()
    }
    const unsubscribe = deps.store.subscribeOverviewChanges?.(wake)
    // 日志在全局库对账，可能晚于原 Run 终态，不能只依赖 Agent 库事件。
    const unsubscribeAutomation = deps.automations?.subscribe((event) => { if (event.logId) wake() })

    const dispose = () => {
      if (disposed) return
      disposed = true
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = undefined
      unsubscribe?.()
      unsubscribeAutomation?.()
    }

    const emitSnapshotBatches = (items: readonly SessionListItem[]): void => {
      if (items.length === 0) {
        send({ type: 'event', subId, event: 'overview.snapshot', data: { index: 0, done: true, sessions: [] } })
        return
      }
      let offset = 0
      let index = 0
      while (offset < items.length) {
        if (disposed || closed) return
        const batch: SessionListItem[] = []
        let bytes = 256
        while (offset < items.length && batch.length < OVERVIEW_BATCH_SIZE) {
          const item = items[offset]!
          const serialized = JSON.stringify(item)
          const size = Buffer.byteLength(serialized) + 1
          if (batch.length > 0 && bytes + size > OVERVIEW_BATCH_BYTES) break
          bytes += size
          batch.push(item)
          known.set(item.id, serialized)
          offset++
        }
        const done = offset === items.length
        if (!send({ type: 'event', subId, event: 'overview.snapshot', data: { index: index++, done, sessions: batch } })) return
      }
    }

    const flushDiff = async (): Promise<void> => {
      if (disposed || closed || flushing) return
      flushing = true
      try {
        while (dirty && !disposed && !closed) {
          dirty = false
          const items = await readOverviewItems(deps.store, deps.automations, grant.authorize(), executionContext)
          if (disposed || closed) return
          const seen = new Set<string>()
          for (const item of items) {
            seen.add(item.id)
            const fingerprint = JSON.stringify(item)
            if (known.get(item.id) !== fingerprint) {
              known.set(item.id, fingerprint)
              if (!send({ type: 'event', subId, event: 'overview.changed', data: { session: item } })) return
            }
          }
          for (const id of [...known.keys()]) {
            if (!seen.has(id)) {
              known.delete(id)
              if (!send({ type: 'event', subId, event: 'overview.removed', data: { sessionId: id } })) return
            }
          }
        }
      } catch {
        if (!disposed && !closed) sendChannelError(subId, 'INTERNAL_ERROR', '读取会话概览失败')
      } finally {
        flushing = false
      }
    }

    subscriptions.set(subId, { dispose })

    void (async () => {
      try {
        const items = await readOverviewItems(deps.store, deps.automations, grant.authorize(), executionContext)
        if (disposed || closed) return
        emitSnapshotBatches(items)
        initialized = true
        if (dirty) void flushDiff()
      } catch {
        if (!disposed && !closed) sendChannelError(subId, 'INTERNAL_ERROR', '初始化会话概览失败')
      }
    })()
  }

  const mountSessionChannel = (subId: string, sessionId: string, afterId?: string): void => {
    if (afterId !== undefined && !isValidAfterId(afterId)) {
      sendChannelError(subId, 'INVALID_ARGUMENTS', '事件续读游标无效')
      return
    }
    let disposed = false
    let dirtyEvents = false
    let dirtyControl = false
    let draining = false
    let initialized = false
    let unsubscribe: (() => void) | undefined
    let unsubscribeAutomation: (() => void) | undefined
    let cursor = afterId ?? '0'
    let inputFingerprint = ''
    let stateFingerprint = ''

    const dispose = () => {
      if (disposed) return
      disposed = true
      unsubscribe?.()
      unsubscribeAutomation?.()
    }

    subscriptions.set(subId, { dispose })

    void (async () => {
      try {
        const session = await deps.store.getSession(sessionId)
        if (disposed || closed) return
        if (!session) {
          sendChannelError(subId, 'SESSION_NOT_FOUND', `Session not found: ${sessionId}`)
          return
        }

        const drain = async (): Promise<void> => {
          if (disposed || closed || draining) return
          draining = true
          try {
            while ((dirtyEvents || dirtyControl) && !disposed && !closed) {
              const syncControl = dirtyControl
              dirtyEvents = false
              dirtyControl = false

              let currentSession: Awaited<ReturnType<typeof deps.store.getSession>> = null
              if (syncControl) {
                currentSession = await deps.store.getSession(sessionId, session.agentId)
                if (disposed || closed) return
                if (!currentSession) {
                  send({ type: 'event', subId, event: 'session.deleted', data: { sessionId } })
                  removeSubscription(subId)
                  return
                }
              }

              // 1. 分批推进持久化 Run 事件游标（Run 终态不断流）；纯流式 delta 唤醒只走此快速路径。
              while (!disposed && !closed) {
                const events = await deps.store.getSessionEvents(sessionId, cursor, 100, session.agentId)
                if (disposed || closed) return
                for (const event of events) {
                  cursor = event.recordId
                  if (!send({ type: 'event', subId, event: 'run.event', cursor: event.recordId, data: event })) return
                }
                if (events.length < 100) break
              }

              if (!syncControl || !currentSession) continue

              // 2. 差量同步待发送输入队列与渠道回执
              if (deps.inputs) {
                const queue = await deps.inputs.snapshot(sessionId, true)
                if (disposed || closed) return
                const nextInputFp = JSON.stringify([queue.revision, queue.activeRunId, queue.latestRunId, queue.replies])
                if (nextInputFp !== inputFingerprint) {
                  inputFingerprint = nextInputFp
                  if (!send({ type: 'event', subId, event: 'session.inputs', data: queue })) return
                }
              }

              // 3. 差量同步会话级非 Run 状态（模式、能力、当前任务组）
              const currentTaskGroup = typeof deps.store.getCurrentTaskGroup === 'function'
                ? await deps.store.getCurrentTaskGroup(sessionId)
                : null
              if (disposed || closed) return
              const capabilities = computeSessionCapabilities(currentSession, deps.automations, grant.authorize(), executionContext)
              const statePayload = {
                sessionId,
                mode: currentSession.mode,
                capabilities,
                currentTaskGroup,
              }
              const nextStateFp = JSON.stringify(statePayload)
              if (nextStateFp !== stateFingerprint) {
                stateFingerprint = nextStateFp
                if (!send({ type: 'event', subId, event: 'session.state', data: statePayload })) return
              }
            }
          } catch {
            if (!disposed && !closed) sendChannelError(subId, 'INTERNAL_ERROR', '会话事件流同步异常')
          } finally {
            draining = false
          }
        }

        // 先注册监听，再捕获首帧快照与游标基线，避免建连窗口丢失已提交事件。
        const wake = (notice?: { deltasOnly?: boolean }) => {
          if (disposed || closed) return
          dirtyEvents = true
          if (!notice?.deltasOnly) dirtyControl = true
          if (initialized) void drain()
        }
        unsubscribe = typeof deps.store.subscribeSessionEvents === 'function'
          ? deps.store.subscribeSessionEvents(session.agentId, sessionId, wake)
          : deps.store.subscribeEvents(session.agentId, wake)
        const sessionKey = parseSessionKey(session.sessionKey)
        if (sessionKey.kind === 'automation') {
          unsubscribeAutomation = deps.automations?.subscribe((event) => {
            if (event.logId === sessionKey.routeId) wake()
          })
        }

        const [latestRecordId, activeRun, inputQueue, currentTaskGroup] = await Promise.all([
          deps.store.getLatestSessionRecordId(sessionId, session.agentId),
          deps.store.getActiveRunBySession(sessionId, session.agentId),
          deps.inputs ? deps.inputs.snapshot(sessionId, true) : Promise.resolve(undefined),
          typeof deps.store.getCurrentTaskGroup === 'function'
            ? deps.store.getCurrentTaskGroup(sessionId)
            : Promise.resolve(null),
        ])
        if (disposed || closed) return

        const capabilities = computeSessionCapabilities(session, deps.automations, grant.authorize(), executionContext)
        cursor = afterId ?? latestRecordId
        if (inputQueue) {
          inputFingerprint = JSON.stringify([inputQueue.revision, inputQueue.activeRunId, inputQueue.latestRunId, inputQueue.replies])
        }
        stateFingerprint = JSON.stringify({ sessionId, mode: session.mode, capabilities, currentTaskGroup })

        const snapshotSent = send({
          type: 'event',
          subId,
          event: 'session.snapshot',
          data: {
            sessionId,
            latestRecordId,
            activeRunId: activeRun?.id ?? null,
            mode: session.mode,
            capabilities,
            ...(inputQueue ? { inputQueue } : {}),
            currentTaskGroup,
          },
        })
        if (!snapshotSent) return
        initialized = true

        // 若显式传入早于当前水位的 afterId，或快照捕获期间已有新提交，立即追平。
        if (dirtyEvents || dirtyControl || (afterId !== undefined && BigInt(afterId) < BigInt(latestRecordId))) {
          dirtyEvents = true
          void drain()
        }
      } catch {
        if (!disposed && !closed) sendChannelError(subId, 'INTERNAL_ERROR', '初始化会话事件流失败')
      }
    })()
  }

  const mountBrowserStatusChannel = (subId: string): void => {
    const browser = deps.managedBrowser
    if (!browser) {
      sendChannelError(subId, 'BROWSER_NOT_AVAILABLE', '托管浏览器环境不可用')
      return
    }
    const initialPrincipal = grant.authorize()
    if (!initialPrincipal || !principalHasPermission(initialPrincipal, 'browser:view')) {
      sendChannelError(subId, 'PERMISSION_DENIED', '当前账号缺少查看托管浏览器的权限')
      return
    }
    let disposed = false
    const authId = browserAuthenticationId(grant.token || 'local-test')
    const failPermission = () => {
      if (disposed || closed) return
      sendChannelError(subId, 'PERMISSION_DENIED', '当前账号的托管浏览器访问权限已失效')
    }
    const remove = browser.subscribe(
      (state) => {
        if (disposed || closed) return
        const current = grant.authorize()
        if (!current || !principalHasPermission(current, 'browser:view')) {
          failPermission()
          return
        }
        send({ type: 'event', subId, event: 'browser.state', data: state })
      },
      failPermission,
      authId,
    )
    const dispose = () => {
      if (disposed) return
      disposed = true
      remove()
    }
    subscriptions.set(subId, {
      dispose,
      checkAuth: (principal) => {
        if (!principalHasPermission(principal, 'browser:view')) failPermission()
      },
    })
    send({ type: 'event', subId, event: 'browser.state', data: browser.state })
  }

  const mountNotificationsChannel = (subId: string): void => {
    let disposed = false
    let initialized = false
    let dirtyAttention = false
    let flushingAttention = false
    let attentionTimer: ReturnType<typeof setTimeout> | undefined
    let lastAttentionFp = ''
    const bufferedEvents: NotificationEventPayload[] = []
    const deliveredDuringInit = new Set<string>()

    const readAttention = async (): Promise<NotificationsSnapshot> => {
      if (typeof deps.store.listNotificationAttentionItems !== 'function') {
        return { attention: [] }
      }
      const attention = await deps.store.listNotificationAttentionItems()
      return { attention }
    }

    const flushAttention = async (): Promise<void> => {
      if (disposed || closed || flushingAttention) return
      flushingAttention = true
      try {
        while (dirtyAttention && !disposed && !closed) {
          dirtyAttention = false
          const snapshot = await readAttention()
          if (disposed || closed) return
          const nextFp = JSON.stringify(snapshot.attention)
          if (nextFp !== lastAttentionFp) {
            lastAttentionFp = nextFp
            if (!send({ type: 'event', subId, event: 'notifications.attention_changed', data: snapshot })) return
          }
        }
      } catch {
        if (!disposed && !closed) sendChannelError(subId, 'INTERNAL_ERROR', '同步通知待处理状态失败')
      } finally {
        flushingAttention = false
      }
    }

    const scheduleAttentionFlush = () => {
      if (disposed || closed) return
      dirtyAttention = true
      if (!initialized || flushingAttention || attentionTimer) return
      attentionTimer = setTimeout(() => {
        attentionTimer = undefined
        void flushAttention()
      }, OVERVIEW_DEBOUNCE_MS)
      attentionTimer.unref()
    }

    const unsubscribeEvents = typeof deps.store.subscribeNotificationEvents === 'function'
      ? deps.store.subscribeNotificationEvents((event) => {
          if (disposed || closed) return
          if (!initialized) {
            if (bufferedEvents.length < 100) bufferedEvents.push(event)
            return
          }
          send({ type: 'event', subId, event: 'notification.event', data: event })
        })
      : () => undefined

    const unsubscribeOverview = typeof deps.store.subscribeOverviewChanges === 'function'
      ? deps.store.subscribeOverviewChanges(() => { scheduleAttentionFlush() })
      : () => undefined

    const dispose = () => {
      if (disposed) return
      disposed = true
      if (attentionTimer) clearTimeout(attentionTimer)
      attentionTimer = undefined
      unsubscribeEvents()
      unsubscribeOverview()
    }

    subscriptions.set(subId, { dispose })

    void (async () => {
      try {
        const snapshot = await readAttention()
        if (disposed || closed) return
        lastAttentionFp = JSON.stringify(snapshot.attention)
        if (!send({ type: 'event', subId, event: 'notifications.snapshot', data: snapshot })) return
        initialized = true
        // 补发首帧读取期间新提交的离散通知，按事件 ID 去重。
        for (const pendingEvent of bufferedEvents.splice(0)) {
          if (disposed || closed) return
          if (deliveredDuringInit.has(pendingEvent.id)) continue
          deliveredDuringInit.add(pendingEvent.id)
          if (!send({ type: 'event', subId, event: 'notification.event', data: pendingEvent })) return
        }
        if (dirtyAttention) void flushAttention()
      } catch {
        if (!disposed && !closed) sendChannelError(subId, 'INTERNAL_ERROR', '初始化消息通知流失败')
      }
    })()
  }

  const mountAutomationsChannel = (subId: string, principal: AuthPrincipal): void => {
    const automations = deps.automations
    if (!automations) {
      sendChannelError(subId, 'ROUTE_NOT_FOUND', '当前服务未启用自动化功能')
      return
    }
    if (principal.kind !== 'user') {
      sendChannelError(subId, 'AUTOMATION_REAL_USER_REQUIRED', '自动化仅支持真实登录账号订阅')
      return
    }
    if (!principalHasPermission(principal, 'automation:manage')) {
      sendChannelError(subId, 'PERMISSION_DENIED', '当前账号缺少自动化管理权限（automation:manage）')
      return
    }
    let disposed = false
    const unsubscribe = automations.subscribe((event) => {
      if (disposed || closed) return
      send({ type: 'event', subId, event: 'automations.changed', data: event })
    })
    const dispose = () => {
      if (disposed) return
      disposed = true
      unsubscribe()
    }
    subscriptions.set(subId, {
      dispose,
      checkAuth: (current) => {
        if (current.kind !== 'user' || !principalHasPermission(current, 'automation:manage')) {
          removeSubscription(subId)
          sendChannelError(subId, 'PERMISSION_DENIED', '当前账号已失去自动化管理权限')
        }
      },
    })
  }

  const cleanup = () => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    for (const sub of subscriptions.values()) sub.dispose()
    subscriptions.clear()
  }

  const heartbeat = setInterval(() => {
    try {
      if (!alive) return socket.terminate()
      const principal = grant.authorize()
      if (!principal) {
        socket.close(4001, 'unauthorized')
        return
      }
      for (const sub of [...subscriptions.values()]) sub.checkAuth?.(principal)
      alive = false
      socket.ping()
    } catch {
      socket.terminate()
    }
  }, HEARTBEAT_MS)
  heartbeat.unref()

  socket.on('pong', () => { alive = true })
  socket.once('close', cleanup)
  socket.once('error', () => socket.terminate())

  socket.on('message', (data, binary) => {
    if (closed || socket.readyState !== socket.OPEN) return
    if (binary || !Buffer.isBuffer(data) || data.length > EVENT_STREAM_MAX_CLIENT_BYTES) {
      socket.close(1009, 'message too large or binary unsupported')
      return
    }
    const principal = grant.authorize()
    if (!principal) {
      socket.close(4001, 'unauthorized')
      return
    }
    const message = parseClientMessage(data.toString('utf8'))
    if (!message) {
      socket.close(1003, 'invalid control message')
      return
    }
    if (message.type === 'unsubscribe') {
      removeSubscription(message.subId)
      send({ type: 'unsubscribed', subId: message.subId })
      return
    }
    removeSubscription(message.subId)
    if (subscriptions.size >= EVENT_STREAM_MAX_SUBSCRIPTIONS) {
      send({
        type: 'channel.error',
        subId: message.subId,
        code: 'STREAM_LIMIT',
        message: '单连接订阅频道数量已达上限',
      })
      return
    }
    if (message.channel === 'sessions.overview') {
      mountOverviewChannel(message.subId)
    } else if (message.channel === 'session') {
      mountSessionChannel(message.subId, message.sessionId, message.afterId)
    } else if (message.channel === 'browser.status') {
      mountBrowserStatusChannel(message.subId)
    } else if (message.channel === 'notifications') {
      mountNotificationsChannel(message.subId)
    } else if (message.channel === 'automations') {
      mountAutomationsChannel(message.subId, principal)
    }
  })

  send({ type: 'ready' })
}

/** 注册控制面事件流票据端点（普通 HTTP）与多路复用 WebSocket 端点（/v1/streams/events）。 */
export function registerEventStreamRoutes(
  app: FastifyInstance,
  deps: EventStreamRouteDependencies,
): (token: string) => void {
  const pending = new Map<string, EventStreamGrant>()
  const upgrades = new WeakMap<FastifyRequest, EventStreamGrant>()
  const active = new Map<WebSocket, EventStreamGrant>()

  app.addHook('onClose', async () => { pending.clear() })

  app.post('/v1/events/tickets', {
    config: { authenticatedOnly: true },
    bodyLimit: 4 * 1024,
  }, async (request, reply): Promise<EventStreamTicket> => {
    if (request.body !== undefined && request.body !== null && request.body !== '') {
      if (typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length > 0) {
        refuse('INVALID_ARGUMENTS', '事件流票据请求不接受额外参数')
      }
    }
    const origin = request.headers.origin
    if (origin !== undefined && !isAllowedOrigin(origin, deps.allowedOrigins)) {
      refuse('FORBIDDEN_CORS')
    }
    const principal = request.authPrincipal
    if (!principal) refuse(GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED)
    const header = request.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token && deps.requireAuth) refuse(GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED)

    const context = {
      remoteAddress: request.raw.socket.remoteAddress,
      clientId: typeof request.headers['x-keiko-client'] === 'string' ? request.headers['x-keiko-client'] : 'web',
    }
    const authorize = (): AuthPrincipal | null => {
      if (!deps.authService || !token) return principal
      const current = deps.authService.authenticateBearerToken(token, context)
      return current?.userId === principal.userId ? current : null
    }
    if (!authorize()) refuse(GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID)
    if (pending.size >= MAX_TICKETS || active.size >= MAX_CONNECTIONS) {
      refuse(GATEWAY_ERROR_CODES.STREAM_LIMIT)
    }

    const ticket = randomBytes(32).toString('base64url')
    pending.set(ticket, {
      origin: origin ?? '',
      token,
      expires: Date.now() + TICKET_TTL_MS,
      authorize,
    })
    setTimeout(() => pending.delete(ticket), TICKET_TTL_MS).unref()
    reply.header('Cache-Control', 'no-store')
    return { ticket }
  })

  app.get('/v1/streams/events', {
    websocket: true,
    config: { ticketUpgrade: true, authenticatedOnly: true },
    preHandler: async (request) => {
      if (!request.ws) return
      const origin = request.headers.origin
      if (origin !== undefined && !isAllowedOrigin(origin, deps.allowedOrigins)) {
        refuse('FORBIDDEN_CORS')
      }
      const offered = request.headers['sec-websocket-protocol']?.split(',').map((item) => item.trim())
      if (offered?.length !== 2 || offered[0] !== EVENT_STREAM_PROTOCOL || !offered[1]?.startsWith(EVENT_STREAM_TICKET_PREFIX)) {
        refuse(GATEWAY_ERROR_CODES.STREAM_TICKET_INVALID)
      }
      const key = offered[1].slice(EVENT_STREAM_TICKET_PREFIX.length)
      if (!TICKET_PATTERN.test(key)) refuse(GATEWAY_ERROR_CODES.STREAM_TICKET_INVALID)
      const grant = pending.get(key)
      if (!grant || grant.expires <= Date.now() || grant.origin !== (origin ?? '')) {
        refuse(GATEWAY_ERROR_CODES.STREAM_TICKET_INVALID)
      }
      if (!pending.delete(key) || grant.expires <= Date.now()) {
        refuse(GATEWAY_ERROR_CODES.STREAM_TICKET_INVALID)
      }
      if (!grant.authorize()) refuse(GATEWAY_ERROR_CODES.STREAM_TICKET_INVALID)
      if (active.size >= MAX_CONNECTIONS) refuse(GATEWAY_ERROR_CODES.STREAM_LIMIT)
      upgrades.set(request, grant)
    },
  }, (socket, request) => {
    const grant = upgrades.get(request)
    upgrades.delete(request)
    if (!grant || active.size >= MAX_CONNECTIONS || !grant.authorize()) {
      socket.close(4001, 'unauthorized')
      return
    }
    active.set(socket, grant)
    socket.once('close', () => active.delete(socket))
    attachEventStream(socket, grant, deps)
  })

  return (token: string) => {
    for (const [key, grant] of pending) if (grant.token === token) pending.delete(key)
    for (const [socket, grant] of active) if (grant.token === token) socket.close(4001, 'unauthorized')
  }
}
