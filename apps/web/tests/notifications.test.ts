import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { toast, type Action } from 'sonner'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  normalizeNotificationPreferences,
  type NotificationEventPayload,
} from '@keiko/protocol/gateway'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  isNotificationsStreamAvailable: () => true,
  subscribeNotifications: vi.fn(() => () => undefined),
}))

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}))

import { subscribeNotifications } from '../src/models/gateway/api.js'
import {
  decideNotificationDelivery,
  detectNotificationCapability,
  extractSessionIdFromPath,
  showBrowserNativeNotification,
  startNotificationRuntime,
} from '../src/models/notifications/notification-service.js'
import {
  computeNotificationBadgeCount,
  notificationStore,
} from '../src/models/notifications/notification-store.js'
import {
  NotificationTabCoordinator,
  type BroadcastChannelLike,
} from '../src/models/notifications/tab-coordinator.js'

/** 内存多标签 BroadcastChannel 模拟总线。 */
function createFakeChannelBus() {
  const peers = new Set<{ channel: BroadcastChannelLike; name: string }>()
  return (name: string): BroadcastChannelLike => {
    const channel: BroadcastChannelLike = {
      onmessage: null,
      postMessage(message: unknown) {
        for (const peer of peers) {
          if (peer.name === name && peer.channel !== channel) {
            peer.channel.onmessage?.({ data: message })
          }
        }
      },
      close() {
        for (const peer of peers) {
          if (peer.channel === channel) peers.delete(peer)
        }
      },
    }
    peers.add({ channel, name })
    return channel
  }
}

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map<string, string>()
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) },
  }
}

afterEach(() => {
  notificationStore.getState().reset()
  notificationStore.getState().setPreferences(DEFAULT_NOTIFICATION_PREFERENCES)
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('notification capability detection & delivery policy', () => {
  it('classifies desktop, granted/default/denied web, insecure context, and unsupported mobile browsers', () => {
    expect(detectNotificationCapability({ hasDesktopBridge: true })).toBe('desktop-native')
    expect(detectNotificationCapability({
      hasDesktopBridge: false,
      hasNotificationApi: true,
      permission: 'granted',
      isSecureContext: true,
      hostname: 'keiko.example.com',
    })).toBe('web-granted')
    expect(detectNotificationCapability({
      hasDesktopBridge: false,
      hasNotificationApi: true,
      permission: 'default',
      isSecureContext: false,
      hostname: '192.168.1.20',
    })).toBe('web-insecure-context')
    expect(detectNotificationCapability({
      hasDesktopBridge: false,
      hasNotificationApi: true,
      permission: 'denied',
      isSecureContext: false,
      hostname: '127.0.0.1',
    })).toBe('web-denied')
    expect(detectNotificationCapability({
      hasDesktopBridge: false,
      hasNotificationApi: false,
      isSecureContext: true,
      hostname: 'keiko.example.com',
    })).toBe('web-unsupported')
  })

  it('decides delivery channel accurately across trigger policies and focus states', () => {
    const basePrefs = normalizeNotificationPreferences(undefined, DEFAULT_NOTIFICATION_PREFERENCES)

    // 同一会话前台聚焦：默认策略抑制弹窗与未读
    expect(decideNotificationDelivery({
      kind: 'run_completed',
      sessionId: 's1',
      preferences: basePrefs,
      isFocused: true,
      isVisible: true,
      activeSessionId: 's1',
      siblingSuppressed: false,
      siblingViewingSameSession: false,
      capability: 'web-granted',
    })).toEqual({
      shouldRecordUnread: false,
      channel: 'none',
      shouldPlayWebSound: false,
      desktopSilent: true,
    })

    // 前台查看其他会话：默认策略走桌面/浏览器原生通知并标记未读
    expect(decideNotificationDelivery({
      kind: 'run_completed',
      sessionId: 's2',
      preferences: basePrefs,
      isFocused: true,
      isVisible: true,
      activeSessionId: 's1',
      siblingSuppressed: false,
      siblingViewingSameSession: false,
      capability: 'desktop-native',
    })).toEqual({
      shouldRecordUnread: true,
      channel: 'desktop',
      shouldPlayWebSound: false,
      desktopSilent: false,
    })

    // 移动端 / 非 HTTPS 降级：前台其他会话降级为交互式 Toast
    expect(decideNotificationDelivery({
      kind: 'approval_requested',
      sessionId: 's2',
      preferences: basePrefs,
      isFocused: true,
      isVisible: true,
      activeSessionId: 's1',
      siblingSuppressed: false,
      siblingViewingSameSession: false,
      capability: 'web-unsupported',
    })).toEqual({
      shouldRecordUnread: false,
      channel: 'toast',
      shouldPlayWebSound: true,
      desktopSilent: true,
    })

    // background_only 策略在前台其他会话只弹轻量 Toast 不弹系统通知
    const bgOnly = normalizeNotificationPreferences({ triggerPolicy: 'background_only' })
    expect(decideNotificationDelivery({
      kind: 'run_failed',
      sessionId: 's2',
      preferences: bgOnly,
      isFocused: true,
      isVisible: true,
      activeSessionId: 's1',
      siblingSuppressed: false,
      siblingViewingSameSession: false,
      capability: 'web-granted',
    })).toEqual({
      shouldRecordUnread: true,
      channel: 'toast',
      shouldPlayWebSound: false,
      desktopSilent: true,
    })

    // always 策略即便正查看同一会话也触发原生通知
    const alwaysPrefs = normalizeNotificationPreferences({ triggerPolicy: 'always', soundEnabled: false })
    expect(decideNotificationDelivery({
      kind: 'approval_requested',
      sessionId: 's1',
      preferences: alwaysPrefs,
      isFocused: true,
      isVisible: true,
      activeSessionId: 's1',
      siblingSuppressed: false,
      siblingViewingSameSession: false,
      capability: 'desktop-native',
    })).toEqual({
      shouldRecordUnread: false,
      channel: 'desktop',
      shouldPlayWebSound: false,
      desktopSilent: true,
    })
  })

  it('gracefully returns false when mobile browser throws Illegal constructor on Notification', () => {
    class ThrowingNotification {
      static permission: NotificationPermission = 'granted'
      constructor() {
        throw new TypeError('Illegal constructor')
      }
    }
    vi.stubGlobal('Notification', ThrowingNotification)
    expect(showBrowserNativeNotification({ title: '测试', body: '正文' })).toBe(false)
  })

  it('extracts decoded sessionId only from session routes', () => {
    expect(extractSessionIdFromPath('/sessions/sess%201')).toBe('sess 1')
    expect(extractSessionIdFromPath('/settings/notifications')).toBeNull()
    expect(extractSessionIdFromPath('/')).toBeNull()
  })
})

describe('in-app task notifications', () => {
  const sessionTitle = '项目 · 查询当前 Git 身份配置'
  const navigateToSession = vi.fn()

  beforeEach(async () => {
    vi.stubGlobal('Notification', undefined)
    const runtime = startNotificationRuntime({ initialSessionId: 's1', navigateToSession })
    onTestFinished(runtime.dispose)
    // 等待运行时加载初始偏好，再关闭测试中的提示音。
    await Promise.resolve()
    notificationStore.getState().setPreferences(normalizeNotificationPreferences({ soundEnabled: false }))
  })

  function emitEvent(overrides: Partial<NotificationEventPayload> = {}) {
    vi.mocked(subscribeNotifications).mock.lastCall![0].onEvent({
      id: 'completed:r2:5',
      kind: 'run_completed',
      sessionId: 's2',
      agentId: 'main',
      runId: 'r2',
      sessionTitle,
      timestamp: '2026-01-01T00:00:00.000Z',
      summary: '已配置全局 SSH 身份\n  写入 ~/.ssh/config',
      ...overrides,
    })
  }

  function getCompletedToast() {
    expect(toast.success).toHaveBeenCalledTimes(1)
    const [title, options] = vi.mocked(toast.success).mock.calls[0]!
    expect(title).toBe('任务已完成')
    expect(options).toMatchObject({ duration: 5_000, action: { label: '查看结果' } })
    const { action, description } = options!
    return {
      description: renderToStaticMarkup(typeof description === 'function' ? description() : description),
      viewResult: () => (action as Action).onClick({} as Parameters<Action['onClick']>[0]),
    }
  }

  it('shows the completed status, session name and compact preview with an action to open the session', () => {
    emitEvent()

    const { description, viewResult } = getCompletedToast()
    expect(description).toContain(sessionTitle)
    expect(description).toContain('已配置全局 SSH 身份 写入 ~/.ssh/config')
    expect(notificationStore.getState().unreadBySession.s2).toBe('run_completed')
    viewResult()
    expect(navigateToSession).toHaveBeenCalledExactlyOnceWith('s2', undefined)
  })

  it('keeps preview hidden on native fallback and opens the specific automation run', () => {
    const attemptedNative = vi.fn()
    class ThrowingNotification {
      static permission: NotificationPermission = 'granted'
      constructor() {
        attemptedNative()
        throw new TypeError('Illegal constructor')
      }
    }
    vi.stubGlobal('Notification', ThrowingNotification)
    notificationStore.getState().setPreferences(normalizeNotificationPreferences({
      soundEnabled: false,
      showPreview: false,
    }))

    emitEvent({ automationId: 'auto-1' })

    expect(attemptedNative).toHaveBeenCalledTimes(1)
    const { description, viewResult } = getCompletedToast()
    expect(description).toContain(sessionTitle)
    expect(description).not.toContain('已配置全局 SSH 身份')
    expect(description).not.toContain('点击查看回复结果')
    viewResult()
    expect(navigateToSession).toHaveBeenCalledExactlyOnceWith('s2', 'r2')
  })

  it('shows only the session name below the status when the preview is empty', () => {
    emitEvent({ sessionTitle: null, summary: ' \n ' })

    const { description } = getCompletedToast()
    expect(description).toContain('未命名会话')
    expect(description).not.toContain('点击查看回复结果')
  })

  it('leaves browser-native completion text unchanged when delivery succeeds', () => {
    const nativeNotify = vi.fn()
    class BrowserNotification {
      static permission: NotificationPermission = 'granted'
      constructor(title: string, options: NotificationOptions) {
        nativeNotify(title, options)
      }
    }
    vi.stubGlobal('Notification', BrowserNotification)

    emitEvent()

    expect(nativeNotify).toHaveBeenCalledExactlyOnceWith(`任务已完成 · ${sessionTitle}`, {
      body: '已配置全局 SSH 身份 写入 ~/.ssh/config',
      tag: 'completed:r2:5',
      silent: false,
    })
    expect(toast.success).not.toHaveBeenCalled()
  })

  it.each([
    ['run_failed', '任务执行失败', 5_000],
    ['run_interrupted', '任务已中断', 5_000],
    ['approval_requested', '需要审批', 8_000],
    ['question_requested', '等待回答', 8_000],
  ] as const)('preserves the existing toast for %s', (kind, title, duration) => {
    emitEvent({ kind, summary: '详情' })

    const notify = kind === 'run_failed' || kind === 'run_interrupted' ? toast.error : toast
    expect(notify).toHaveBeenCalledExactlyOnceWith(`${title} · ${sessionTitle}`, {
      description: '详情',
      duration,
      action: { label: '查看', onClick: expect.any(Function) },
    })
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('NotificationTabCoordinator', () => {
  it('suppresses background tabs when a sibling tab is focused on the same session and deduplicates popups', async () => {
    const createChannel = createFakeChannelBus()
    const storage = createMemoryStorage()
    const peerReadSpy = vi.fn()

    const tabA = new NotificationTabCoordinator({
      instanceId: 'inst-1',
      tabId: 'tab-a',
      claimWaitMs: 15,
      createChannel,
      storage,
      onPeerSessionRead: peerReadSpy,
    })
    const tabB = new NotificationTabCoordinator({
      instanceId: 'inst-1',
      tabId: 'tab-b',
      claimWaitMs: 15,
      createChannel,
      storage,
    })

    tabA.updateLocalPresence({ focused: true, visible: true, activeSessionId: 'sess-1' })
    tabB.updateLocalPresence({ focused: false, visible: false, activeSessionId: 'sess-2' })

    expect(tabB.getSiblingSuppression('sess-1', 'background_or_other_session')).toEqual({
      suppressed: true,
      siblingViewingSameSession: true,
    })
    expect(tabB.getSiblingSuppression('sess-3', 'background_or_other_session')).toEqual({
      suppressed: false,
      siblingViewingSameSession: false,
    })
    expect(tabB.getSiblingSuppression('sess-3', 'background_only')).toEqual({
      suppressed: true,
      siblingViewingSameSession: false,
    })

    // 并发抢占同一通知事件，仅 leader（tab-a）胜出
    const [wonA, wonB] = await Promise.all([
      tabA.claimEventPresentation('completed:run-9:100'),
      tabB.claimEventPresentation('completed:run-9:100'),
    ])
    expect([wonA, wonB]).toEqual([true, false])

    // 跨标签已读同步
    tabB.broadcastSessionRead('sess-2')
    expect(peerReadSpy).toHaveBeenCalledWith('sess-2')

    tabA.dispose()
    tabB.dispose()
  })
})

describe('notificationStore badge computation', () => {
  it('deduplicates attention and unread by sessionId and zeroes badge when disabled', () => {
    notificationStore.getState().applyAttentionSnapshot({
      attention: [
        {
          id: 'approval:a1',
          kind: 'waiting_approval',
          sessionId: 's1',
          agentId: 'main',
          runId: 'r1',
          sessionTitle: '会话一',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'question:q1',
          kind: 'waiting_input',
          sessionId: 's2',
          agentId: 'main',
          runId: 'r2',
          sessionTitle: '会话二',
          timestamp: '2026-01-01T00:00:01.000Z',
        },
      ],
    })
    // s1 同时存在待处理与未读时只计一次，s3 单独计一次 -> 共 3
    notificationStore.getState().recordUnread('s1', 'run_completed')
    notificationStore.getState().recordUnread('s3', 'run_failed')
    expect(notificationStore.getState().badgeCount).toBe(3)

    notificationStore.getState().markSessionRead('s3')
    expect(notificationStore.getState().badgeCount).toBe(2)

    const disabledPrefs = normalizeNotificationPreferences({ enabled: false })
    expect(computeNotificationBadgeCount(
      disabledPrefs,
      notificationStore.getState().attentionBySession,
      notificationStore.getState().unreadBySession,
    )).toBe(0)
  })
})
