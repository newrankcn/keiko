import { createElement, Fragment } from 'react'
import { Check } from 'lucide-react'
import { toast } from 'sonner'
import {
  compactNotificationText,
  formatNotificationMessage,
  isNotificationEventEnabled,
  type NotificationAttentionItem,
  type NotificationEventKind,
  type NotificationEventPayload,
  type NotificationPreferences,
  type NotificationPreferencesPatch,
} from '@keiko/protocol/gateway'
import { getDesktopBridge } from '../desktop/bridge.js'
import {
  getGatewayInstanceId,
  isNotificationsStreamAvailable,
  subscribeNotifications,
} from '../gateway/api.js'
import { notificationStore } from './notification-store.js'
import {
  loadActiveNotificationPreferences,
  persistNotificationPreferences,
} from './preferences.js'
import { playNotificationSound, type NotificationSoundKind } from './sound.js'
import { NotificationTabCoordinator } from './tab-coordinator.js'

/** 当前运行端原生通知能力状态。 */
export type NotificationCapability =
  | 'desktop-native'
  | 'web-granted'
  | 'web-default'
  | 'web-denied'
  | 'web-insecure-context'
  | 'web-unsupported'

/** 单条通知事件的跨端投递决策。 */
export interface NotificationDeliveryPlan {
  shouldRecordUnread: boolean
  channel: 'desktop' | 'web' | 'toast' | 'none'
  shouldPlayWebSound: boolean
  desktopSilent: boolean
}

const DEFAULT_BASE_TITLE = 'Keiko Agent Studio'
const MAX_SEEN_EVENT_IDS = 256
const BADGE_FAVICON_SVG =
  "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1024 1024'><defs><radialGradient id='s' cx='50%' cy='14%' r='84%'><stop offset='0%' stop-color='%23222C36'/><stop offset='56%' stop-color='%23111A21'/><stop offset='100%' stop-color='%23080B10'/></radialGradient><radialGradient id='w' cx='50%' cy='0%' r='58%'><stop offset='0%' stop-color='%2338BDF8' stop-opacity='.42'/><stop offset='48%' stop-color='%23305366' stop-opacity='.18'/><stop offset='100%' stop-color='%23090C11' stop-opacity='0'/></radialGradient><linearGradient id='r' gradientUnits='userSpaceOnUse' x1='512' y1='772' x2='512' y2='210'><stop offset='0%' stop-color='%238FD8F8' stop-opacity='.46'/><stop offset='48%' stop-color='%23305366' stop-opacity='.2'/><stop offset='100%' stop-color='%23090C11' stop-opacity='0'/></linearGradient><linearGradient id='h' x1='0%' y1='0%' x2='100%' y2='0%'><stop offset='0%' stop-color='%237DD3FC' stop-opacity='0'/><stop offset='18%' stop-color='%23B8D4E3' stop-opacity='.62'/><stop offset='50%' stop-color='%23FFFFFF'/><stop offset='82%' stop-color='%23B8D4E3' stop-opacity='.62'/><stop offset='100%' stop-color='%237DD3FC' stop-opacity='0'/></linearGradient><clipPath id='c'><rect width='1024' height='1024' rx='228'/></clipPath></defs><g clip-path='url(%23c)'><rect width='1024' height='1024' fill='url(%23s)'/><rect y='772' width='1024' height='252' fill='%23070A0F'/><ellipse cx='512' cy='780' rx='380' ry='165' fill='url(%23w)'/><g transform='translate(0 1251) scale(1 -.62)'><path d='M179 772C242 764 273 720 304 650C348 548 398 426 486 322C551 250 621 216 691 217C713 218 719 237 704 262C660 340 632 437 634 522C637 616 668 710 730 751C749 763 769 769 795 772Z' fill='url(%23r)'/></g><path d='M179 772C242 764 273 720 304 650C348 548 398 426 486 322C551 250 621 216 691 217C713 218 719 237 704 262C660 340 632 437 634 522C637 616 668 710 730 751C749 763 769 769 795 772Z' fill='%23FFFFFF'/><rect x='64' y='765' width='896' height='14' rx='7' fill='url(%23h)'/></g><circle cx='854' cy='170' r='154' fill='%23EF4444' stroke='%230B0F14' stroke-width='56'/></svg>"

let cachedOriginalTitle: string | null = null
let cachedOriginalFaviconHref: string | null = null
let activeCoordinator: NotificationTabCoordinator | null = null

/** 探测当前端（桌面端 / 桌面浏览器 / 移动浏览器 / 非安全上下文）的系统通知能力。 */
export function detectNotificationCapability(env?: {
  hasDesktopBridge?: boolean
  hasNotificationApi?: boolean
  permission?: NotificationPermission
  isSecureContext?: boolean
  hostname?: string
}): NotificationCapability {
  const hasDesktopBridge = env?.hasDesktopBridge ?? Boolean(getDesktopBridge())
  if (hasDesktopBridge) return 'desktop-native'

  const hasNotificationApi = env?.hasNotificationApi ?? (typeof globalThis.Notification === 'function')
  const isSecureContext = env?.isSecureContext ?? (typeof window === 'undefined' ? true : window.isSecureContext)
  const hostname = env?.hostname ?? (typeof location === 'undefined' ? 'localhost' : location.hostname)
  const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'

  if (!isSecureContext && !isLocalhost) {
    return 'web-insecure-context'
  }
  if (!hasNotificationApi) {
    return 'web-unsupported'
  }
  const permission = env?.permission ?? globalThis.Notification.permission
  if (permission === 'granted') return 'web-granted'
  if (permission === 'denied') return 'web-denied'
  return 'web-default'
}

/** 主动向浏览器申请系统通知权限；只能由用户显式点击按钮触发。 */
export async function requestWebNotificationPermission(): Promise<NotificationCapability> {
  const current = detectNotificationCapability()
  if (current !== 'web-default') return current
  try {
    await globalThis.Notification.requestPermission()
  } catch {
    return detectNotificationCapability()
  }
  return detectNotificationCapability()
}

/**
 * 纯函数通知投递决策器：综合偏好、触发策略、窗口焦点、同源兄弟标签状态与端能力，
 * 决定未读标记、展示渠道（桌面原生 / 浏览器原生 / 站内 Toast / 静默）与提示音策略。
 */
export function decideNotificationDelivery(params: {
  kind: NotificationEventKind
  sessionId: string
  preferences: NotificationPreferences
  isFocused: boolean
  isVisible: boolean
  activeSessionId: string | null
  siblingSuppressed: boolean
  siblingViewingSameSession: boolean
  capability: NotificationCapability
}): NotificationDeliveryPlan {
  const {
    kind,
    sessionId,
    preferences,
    isFocused,
    isVisible,
    activeSessionId,
    siblingSuppressed,
    siblingViewingSameSession,
    capability,
  } = params

  if (!isNotificationEventEnabled(preferences, kind)) {
    return { shouldRecordUnread: false, channel: 'none', shouldPlayWebSound: false, desktopSilent: true }
  }

  const isViewingSameSession = isFocused && isVisible && activeSessionId === sessionId
  const isTerminal = kind === 'run_completed' || kind === 'run_failed'
  const shouldRecordUnread = isTerminal && !isViewingSameSession && !siblingViewingSameSession

  if (siblingSuppressed) {
    return { shouldRecordUnread, channel: 'none', shouldPlayWebSound: false, desktopSilent: true }
  }

  const isDesktop = capability === 'desktop-native'
  const canUseWebNative = capability === 'web-granted'

  if (preferences.triggerPolicy === 'always') {
    if (isDesktop) {
      return { shouldRecordUnread, channel: 'desktop', shouldPlayWebSound: false, desktopSilent: !preferences.soundEnabled }
    }
    if (canUseWebNative) {
      return { shouldRecordUnread, channel: 'web', shouldPlayWebSound: preferences.soundEnabled, desktopSilent: true }
    }
    return {
      shouldRecordUnread,
      channel: isVisible ? 'toast' : 'none',
      shouldPlayWebSound: preferences.soundEnabled,
      desktopSilent: true,
    }
  }

  if (preferences.triggerPolicy === 'background_only') {
    if (isFocused && isVisible) {
      return {
        shouldRecordUnread,
        channel: isViewingSameSession ? 'none' : 'toast',
        shouldPlayWebSound: false,
        desktopSilent: true,
      }
    }
    if (isDesktop) {
      return { shouldRecordUnread, channel: 'desktop', shouldPlayWebSound: false, desktopSilent: !preferences.soundEnabled }
    }
    if (canUseWebNative) {
      return { shouldRecordUnread, channel: 'web', shouldPlayWebSound: preferences.soundEnabled, desktopSilent: true }
    }
    return {
      shouldRecordUnread,
      channel: 'none',
      shouldPlayWebSound: preferences.soundEnabled,
      desktopSilent: true,
    }
  }

  // 默认策略：background_or_other_session（窗口失焦/后台，或事件属于其他非当前会话）
  if (isViewingSameSession) {
    return { shouldRecordUnread: false, channel: 'none', shouldPlayWebSound: false, desktopSilent: true }
  }
  if (isDesktop) {
    return { shouldRecordUnread, channel: 'desktop', shouldPlayWebSound: false, desktopSilent: !preferences.soundEnabled }
  }
  if (canUseWebNative) {
    return { shouldRecordUnread, channel: 'web', shouldPlayWebSound: preferences.soundEnabled, desktopSilent: true }
  }
  return {
    shouldRecordUnread,
    channel: isVisible ? 'toast' : 'none',
    shouldPlayWebSound: preferences.soundEnabled,
    desktopSilent: true,
  }
}

/** 同步浏览器标签页标题计数、动态红点 Favicon 与 Electron 桌面角标。 */
export function syncClientBadgeIndicators(count: number): void {
  const safe = Number.isFinite(count) ? Math.max(0, Math.min(999, Math.floor(count))) : 0

  if (typeof document !== 'undefined') {
    if (cachedOriginalTitle === null) {
      const stripped = document.title.replace(/^\(\d+\+?\)\s*/, '').trim()
      cachedOriginalTitle = stripped || DEFAULT_BASE_TITLE
    }
    document.title = safe > 0
      ? `(${safe > 99 ? '99+' : safe}) ${cachedOriginalTitle}`
      : cachedOriginalTitle

    const iconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
    if (iconLink) {
      if (cachedOriginalFaviconHref === null) {
        cachedOriginalFaviconHref = iconLink.href
      }
      iconLink.href = safe > 0 ? BADGE_FAVICON_SVG : cachedOriginalFaviconHref
    }
  }

  const desktopBridge = getDesktopBridge()
  if (desktopBridge) {
    void desktopBridge.notifications.setBadgeCount(safe).catch(() => undefined)
  }
}

/** 更新通知偏好，同步写入桌面/浏览器本地存储并广播给同实例其他标签页。 */
export async function updateClientNotificationPreferences(
  patch: NotificationPreferencesPatch,
): Promise<NotificationPreferences> {
  const current = notificationStore.getState().preferences
  const updated = await persistNotificationPreferences(current, patch)
  notificationStore.getState().setPreferences(updated)
  activeCoordinator?.broadcastPreferencesUpdated(updated)
  return updated
}

/** 从设置页发送一条真实测试通知，验证当前端系统通知、权限与提示音效果。 */
export async function sendTestNotification(onOpenWorkbench?: () => void): Promise<string> {
  const prefs = notificationStore.getState().preferences
  const capability = detectNotificationCapability()
  const title = 'Keiko 测试通知'
  const body = prefs.showPreview
    ? '消息通知已就绪，审批、提问与任务结果将按你的偏好及时提醒。'
    : '消息通知已就绪（当前已隐藏正文摘要）。'

  if (capability === 'desktop-native') {
    const bridge = getDesktopBridge()
    await bridge?.notifications.notify({
      title,
      body,
      silent: !prefs.soundEnabled,
      urgency: 'normal',
    })
    return '已发送桌面系统测试通知。若未看到弹窗，请检查操作系统的通知权限设置。'
  }

  if (capability === 'web-granted') {
    const shown = showBrowserNativeNotification({
      title,
      body,
      tag: `keiko-test-${Date.now()}`,
      silent: prefs.soundEnabled,
      onClick: onOpenWorkbench,
    })
    if (prefs.soundEnabled) playNotificationSound('success')
    if (shown) return '已发送浏览器系统测试通知。'
  }

  if (prefs.soundEnabled) playNotificationSound('success')
  toast(title, {
    description: body,
    ...(onOpenWorkbench ? { action: { label: '回到工作台', onClick: onOpenWorkbench } } : {}),
  })
  return capability === 'web-default'
    ? '浏览器尚未授权系统通知，已使用页内提示展示测试消息。'
    : '当前环境不支持浏览器系统通知，已使用页内提示展示测试消息。'
}

function mapSoundKind(kind: NotificationEventKind): NotificationSoundKind {
  if (kind === 'approval_requested' || kind === 'question_requested') return 'attention'
  if (kind === 'run_completed') return 'success'
  return 'error'
}

/**
 * 尝试弹出浏览器原生 Notification；移动端（如 Android Chrome）抛出 Illegal constructor 时
 * 捕获并返回 false，交由上层平滑降级为站内交互式 Toast。
 */
export function showBrowserNativeNotification(options: {
  title: string
  body: string
  tag?: string
  silent?: boolean
  onClick?: () => void
}): boolean {
  if (typeof globalThis.Notification !== 'function' || globalThis.Notification.permission !== 'granted') {
    return false
  }
  try {
    const instance = new globalThis.Notification(options.title, {
      body: options.body,
      ...(options.tag ? { tag: options.tag } : {}),
      ...(options.silent !== undefined ? { silent: options.silent } : {}),
    })
    instance.onclick = () => {
      try { window.focus() } catch { /* 忽略受限窗口焦点异常 */ }
      try { instance.close() } catch { /* 忽略 */ }
      options.onClick?.()
    }
    return true
  } catch {
    return false
  }
}

function showInAppInteractiveToast(
  event: NotificationEventPayload,
  showPreview: boolean,
  onNavigate: () => void,
): void {
  const { kind } = event
  const duration = kind === 'approval_requested' || kind === 'question_requested' ? 8_000 : 5_000
  if (kind === 'run_completed') {
    const sessionLabel = compactNotificationText(event.sessionTitle, 40) || '未命名会话'
    const summary = showPreview ? compactNotificationText(event.summary, 120) : ''
    toast.success('任务已完成', {
      className: 'task-completed-toast',
      icon: createElement(Check, { size: 16, 'aria-hidden': true }),
      description: createElement(Fragment, null,
        createElement('div', null, sessionLabel),
        summary ? createElement('div', null, summary) : null,
      ),
      duration,
      action: { label: '查看结果', onClick: onNavigate },
    })
    return
  }

  const { title, body } = formatNotificationMessage(event, { showPreview })
  const options = {
    description: body,
    duration,
    action: { label: '查看', onClick: onNavigate },
  }
  if (kind === 'run_failed' || kind === 'run_interrupted') {
    toast.error(title, options)
  } else {
    toast(title, options)
  }
}

function attentionItemToEvent(item: NotificationAttentionItem): NotificationEventPayload | null {
  if (item.kind === 'waiting_approval') {
    return {
      id: item.id,
      kind: 'approval_requested',
      sessionId: item.sessionId,
      agentId: item.agentId,
      runId: item.runId,
      sessionTitle: item.sessionTitle,
      timestamp: item.timestamp,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.approvalId ? { approvalId: item.approvalId } : {}),
      ...(item.automationId ? { automationId: item.automationId } : {}),
    }
  }
  if (item.kind === 'waiting_input') {
    return {
      id: item.id,
      kind: 'question_requested',
      sessionId: item.sessionId,
      agentId: item.agentId,
      runId: item.runId,
      sessionTitle: item.sessionTitle,
      timestamp: item.timestamp,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.questionId ? { questionId: item.questionId } : {}),
      ...(item.automationId ? { automationId: item.automationId } : {}),
    }
  }
  return null
}

/** 解析当前路由路径对应的会话 ID；位于设置页或草稿页时返回 null。 */
export function extractSessionIdFromPath(pathname: string): string | null {
  const match = /^\/sessions\/([^/?#]+)$/.exec(pathname)
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

export interface NotificationRuntimeHandle {
  setActiveSessionId: (sessionId: string | null) => void
  dispose: () => void
}

/** 退出登录或认证失效时显式清空通知状态、角标，并通知桌面主进程停用托盘后台监听。 */
export function clearClientNotificationSession(): void {
  notificationStore.getState().reset()
  syncClientBadgeIndicators(0)
  const desktopBridge = getDesktopBridge()
  if (desktopBridge) {
    void desktopBridge.notifications.syncRendererState({
      authenticated: false,
      activeSessionId: null,
    }).catch(() => undefined)
  }
}

/**
 * 在应用根节点挂载全局多端通知运行时：
 * - 复用单条控制面 WebSocket 订阅 `notifications` 频道（工作台与设置页全程在线）；
 * - 协调 Electron 桌面桥接交接（冷启动跳转、托盘未读恢复与登出清理）；
 * - 协调普通浏览器多标签防重、标题/Favicon 角标、提示音与降级 Toast。
 */
export function startNotificationRuntime(options: {
  initialSessionId: string | null
  navigateToSession: (sessionId: string, runId?: string) => void
  onAuthError?: () => void
}): NotificationRuntimeHandle {
  let disposed = false
  let activeSessionId = options.initialSessionId
  let hasInitialSnapshot = false
  let reconnecting = false
  let knownAttentionIds = new Set<string>()
  const seenEventIds = new Set<string>()
  const desktopBridge = getDesktopBridge()
  const instanceId = getGatewayInstanceId()

  const readWindowFocus = () => (typeof document === 'undefined' ? true : document.hasFocus())
  const readWindowVisible = () => (typeof document === 'undefined' ? true : document.visibilityState === 'visible')

  const coordinator = !desktopBridge && instanceId
    ? new NotificationTabCoordinator({
        instanceId,
        onPeerSessionRead: (sessionId) => {
          notificationStore.getState().markSessionRead(sessionId)
        },
        onPeerPreferencesUpdated: (preferences) => {
          notificationStore.getState().setPreferences(preferences)
        },
      })
    : null
  activeCoordinator = coordinator

  const pushPresence = () => {
    const focused = readWindowFocus()
    const visible = readWindowVisible()
    coordinator?.updateLocalPresence({ focused, visible, activeSessionId })
    if (focused && visible && activeSessionId) {
      notificationStore.getState().markSessionRead(activeSessionId)
      coordinator?.broadcastSessionRead(activeSessionId)
    }
    if (desktopBridge) {
      void desktopBridge.notifications.syncRendererState({
        authenticated: true,
        activeSessionId,
      }).catch(() => undefined)
    }
  }

  const rememberSeen = (id: string): boolean => {
    if (seenEventIds.has(id)) return false
    seenEventIds.add(id)
    if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value
      if (oldest !== undefined) seenEventIds.delete(oldest)
    }
    return true
  }

  const handleDiscreteEvent = async (event: NotificationEventPayload): Promise<void> => {
    if (disposed || !rememberSeen(event.id)) return

    const preferences = notificationStore.getState().preferences
    const capability = detectNotificationCapability()
    const isFocused = readWindowFocus()
    const isVisible = readWindowVisible()
    const sibling = coordinator
      ? coordinator.getSiblingSuppression(event.sessionId, preferences.triggerPolicy)
      : { suppressed: false, siblingViewingSameSession: false }

    const plan = decideNotificationDelivery({
      kind: event.kind,
      sessionId: event.sessionId,
      preferences,
      isFocused,
      isVisible,
      activeSessionId,
      siblingSuppressed: sibling.suppressed,
      siblingViewingSameSession: sibling.siblingViewingSameSession,
      capability,
    })

    if (plan.shouldRecordUnread && (event.kind === 'run_completed' || event.kind === 'run_failed')) {
      notificationStore.getState().recordUnread(event.sessionId, event.kind)
    }

    if (plan.channel === 'none' && !plan.shouldPlayWebSound) return

    if (coordinator) {
      const won = await coordinator.claimEventPresentation(event.id)
      if (!won || disposed) return
    }

    const { showPreview } = preferences
    const jumpToSession = () => {
      options.navigateToSession(event.sessionId, event.automationId ? event.runId : undefined)
    }

    if (plan.channel === 'desktop' && desktopBridge) {
      const formatted = formatNotificationMessage(event, { showPreview })
      await desktopBridge.notifications.notify({
        id: event.id,
        title: formatted.title,
        body: formatted.body,
        sessionId: event.sessionId,
        silent: plan.desktopSilent,
        urgency: formatted.urgency,
      }).catch(() => undefined)
      return
    }

    if (plan.shouldPlayWebSound) {
      playNotificationSound(mapSoundKind(event.kind))
    }

    if (plan.channel === 'web') {
      const formatted = formatNotificationMessage(event, { showPreview })
      const shown = showBrowserNativeNotification({
        title: formatted.title,
        body: formatted.body,
        tag: event.id,
        silent: plan.shouldPlayWebSound,
        onClick: jumpToSession,
      })
      if (!shown && readWindowVisible()) {
        showInAppInteractiveToast(event, showPreview, jumpToSession)
      }
      return
    }

    if (plan.channel === 'toast') {
      showInAppInteractiveToast(event, showPreview, jumpToSession)
    }
  }

  // 加载偏好并同步托盘无窗口期间的交接数据。
  void loadActiveNotificationPreferences().then((prefs) => {
    if (!disposed) notificationStore.getState().setPreferences(prefs)
  })

  if (desktopBridge) {
    void desktopBridge.notifications.consumeHandoff().then((handoff) => {
      if (disposed) return
      if (handoff.unreadSessions.length > 0) {
        const filtered = handoff.unreadSessions.filter((item) => item.sessionId !== activeSessionId)
        notificationStore.getState().mergeUnreadSessions(filtered)
      }
      if (handoff.pendingSessionId && handoff.pendingSessionId !== activeSessionId) {
        options.navigateToSession(handoff.pendingSessionId)
      }
    }).catch(() => undefined)
  }

  const unsubscribeBadge = notificationStore.subscribe((state, prev) => {
    if (state.badgeCount !== prev.badgeCount) {
      syncClientBadgeIndicators(state.badgeCount)
    }
  })
  syncClientBadgeIndicators(notificationStore.getState().badgeCount)

  const unsubscribeStream = isNotificationsStreamAvailable()
    ? subscribeNotifications({
        onSnapshot: (snapshot) => {
          if (disposed) return
          const previousIds = knownAttentionIds
          knownAttentionIds = new Set(snapshot.attention.map((item) => item.id))
          notificationStore.getState().applyAttentionSnapshot(snapshot)

          // 断线重连后的快照补偿：为断连期间新出现的关键人工介入项补发提醒（首屏加载不弹窗）。
          if (hasInitialSnapshot && reconnecting) {
            reconnecting = false
            for (const item of snapshot.attention) {
              if (previousIds.has(item.id)) continue
              const synthetic = attentionItemToEvent(item)
              if (synthetic) void handleDiscreteEvent(synthetic)
            }
          }
          hasInitialSnapshot = true
        },
        onAttentionChanged: (snapshot) => {
          if (disposed) return
          knownAttentionIds = new Set(snapshot.attention.map((item) => item.id))
          notificationStore.getState().applyAttentionSnapshot(snapshot)
        },
        onEvent: (event) => {
          void handleDiscreteEvent(event)
        },
        onReconnected: () => {
          reconnecting = true
        },
        onAuthError: () => {
          options.onAuthError?.()
        },
      })
    : () => undefined

  const onFocusOrVisibility = () => {
    if (!disposed) pushPresence()
  }
  const onPageHide = () => {
    coordinator?.dispose()
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onFocusOrVisibility)
    window.addEventListener('blur', onFocusOrVisibility)
    window.addEventListener('pagehide', onPageHide)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onFocusOrVisibility)
  }
  pushPresence()

  return {
    setActiveSessionId: (sessionId) => {
      if (disposed || activeSessionId === sessionId) return
      activeSessionId = sessionId
      pushPresence()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      unsubscribeStream()
      unsubscribeBadge()
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocusOrVisibility)
        window.removeEventListener('blur', onFocusOrVisibility)
        window.removeEventListener('pagehide', onPageHide)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onFocusOrVisibility)
      }
      coordinator?.dispose()
      if (activeCoordinator === coordinator) activeCoordinator = null
      // 仅组件卸载或桌面关闭窗口进托盘时不清空桌面主进程的登录态与角标，以便主进程无缝接管托盘后台监听；
      // 显式登出或鉴权失效由 clearClientNotificationSession 单独负责归零。
      if (!desktopBridge) {
        notificationStore.getState().reset()
        syncClientBadgeIndicators(0)
      }
    },
  }
}
