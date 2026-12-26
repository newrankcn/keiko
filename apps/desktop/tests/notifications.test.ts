import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from '@keiko/protocol/gateway'
import { createWindowsBadgePngBuffer } from '../src/main/badge-icon.js'
import {
  DesktopNotificationMonitor,
  type MonitorWebSocketLike,
} from '../src/main/notification-monitor.js'
import {
  DesktopNotificationManager,
  type DesktopNotificationHost,
  type NotificationWindowController,
} from '../src/main/notifications.js'

const VALID_TICKET = 'a'.repeat(43)

class FakeMonitorWebSocket implements MonitorWebSocketLike {
  readyState = 1
  readonly sent: string[] = []
  closed = false
  private readonly listeners = new Map<string, Array<(arg?: unknown) => void>>()

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.readyState = 3
  }

  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: string, listener: ((event: { data: unknown }) => void) | (() => void)): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener as (arg?: unknown) => void)
    this.listeners.set(type, list)
  }

  emitMessage(payload: unknown): void {
    for (const fn of this.listeners.get('message') ?? []) {
      fn({ data: JSON.stringify(payload) })
    }
  }
}

function createFakeHost() {
  const shown: Array<{ title: string; body: string; silent: boolean; click: () => void }> = []
  const host: DesktopNotificationHost & {
    dockBadge: string
    bounces: number
    overlayCounts: number[]
    flashes: boolean[]
  } = {
    dockBadge: '',
    bounces: 0,
    overlayCounts: [],
    flashes: [],
    isSupported: () => true,
    showNotification: (options, onClick) => {
      shown.push({ ...options, click: onClick })
    },
    setDockBadge: (text) => {
      host.dockBadge = text
    },
    bounceDock: () => {
      host.bounces += 1
    },
    setBadgeCountFallback: () => undefined,
    setWindowOverlayBadge: (_win, count) => {
      host.overlayCounts.push(count)
    },
    flashWindowFrame: (_win, flag) => {
      host.flashes.push(flag)
    },
  }
  return { host, shown }
}

function createFakeWindowController(options: { hasWindow?: boolean; focused?: boolean; onGateway?: boolean } = {}) {
  let hasWindow = options.hasWindow ?? true
  let focused = options.focused ?? false
  let onGateway = options.onGateway ?? true
  const showOrCreateCalls: Array<{ initialSessionId?: string } | undefined> = []
  const rendererMessages: Array<{ channel: string; payload: unknown }> = []

  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => focused,
  } as unknown as BrowserWindow

  const controller: NotificationWindowController = {
    getWindow: () => (hasWindow ? fakeWin : null),
    isShowingGatewayConsole: () => hasWindow && onGateway,
    showOrCreate: async (opts) => {
      showOrCreateCalls.push(opts)
      hasWindow = true
      onGateway = true
      return fakeWin
    },
    sendToRenderer: (channel, payload) => {
      rendererMessages.push({ channel, payload })
    },
  }

  return {
    controller,
    fakeWin,
    showOrCreateCalls,
    rendererMessages,
    setState(next: { hasWindow?: boolean; focused?: boolean; onGateway?: boolean }) {
      if (next.hasWindow !== undefined) hasWindow = next.hasWindow
      if (next.focused !== undefined) focused = next.focused
      if (next.onGateway !== undefined) onGateway = next.onGateway
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Desktop Windows badge PNG generator', () => {
  it('returns null for non-positive counts and valid 16x16 PNG buffers for positive counts', () => {
    expect(createWindowsBadgePngBuffer(0)).toBeNull()
    expect(createWindowsBadgePngBuffer(-2)).toBeNull()

    const png = createWindowsBadgePngBuffer(5)
    expect(png).not.toBeNull()
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(png!.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(png!.readUInt32BE(16)).toBe(16)
    expect(png!.readUInt32BE(20)).toBe(16)

    const overflow = createWindowsBadgePngBuffer(120)
    expect(overflow).not.toBeNull()
  })
})

describe('DesktopNotificationManager', () => {
  it('deduplicates notification IDs, triggers critical attention cues when unfocused, and handles cold-start clicks', async () => {
    const { host, shown } = createFakeHost()
    const winCtrl = createFakeWindowController({ hasWindow: true, focused: false, onGateway: true })
    const summarySpy = vi.fn()
    const manager = new DesktopNotificationManager(winCtrl.controller, { host, onSummaryChange: summarySpy })

    expect(manager.notify({
      id: 'approval:a1',
      title: '需要审批 · 演示',
      body: '工具 bash：pnpm test',
      sessionId: 'sess-1',
      urgency: 'critical',
    })).toBe(true)
    // 同一 ID 二次调用应被去重
    expect(manager.notify({
      id: 'approval:a1',
      title: '需要审批 · 演示',
      body: '工具 bash：pnpm test',
      sessionId: 'sess-1',
      urgency: 'critical',
    })).toBe(false)

    expect(shown).toHaveLength(1)
    expect(host.bounces).toBe(1)
    expect(host.flashes).toEqual([true])

    // 窗口已打开并在控制台页时，点击通知直接向渲染页派发会话跳转
    shown[0]!.click()
    await vi.waitFor(() => expect(winCtrl.rendererMessages).toHaveLength(1))
    expect(winCtrl.rendererMessages[0]).toEqual({
      channel: 'keiko:notification-click',
      payload: { sessionId: 'sess-1' },
    })

    // 窗口关闭处于托盘态时，点击通知以 initialSessionId 创建窗口并暂存 handoff 兜底
    winCtrl.setState({ hasWindow: false })
    manager.notify({
      id: 'completed:r2:5',
      title: '任务已完成 · 后台任务',
      body: '点击查看结果',
      sessionId: 'sess-2',
      silent: true,
    })
    shown[1]!.click()
    await vi.waitFor(() => expect(winCtrl.showOrCreateCalls).toContainEqual({ initialSessionId: 'sess-2' }))
    expect(manager.consumeHandoff().pendingSessionId).toBe('sess-2')
    // consumeHandoff 仅消费一次
    expect(manager.consumeHandoff().pendingSessionId).toBeUndefined()
  })

  it('tracks tray unread handoff and resets state on logout', () => {
    const { host } = createFakeHost()
    const winCtrl = createFakeWindowController({ hasWindow: false })
    const manager = new DesktopNotificationManager(winCtrl.controller, { host })

    manager.syncRendererState({ authenticated: true, activeSessionId: null })
    manager.recordTrayUnread('sess-a', 'run_completed')
    manager.recordTrayUnread('sess-a', 'run_failed')
    // 失败标记不被后续完成标记降级
    manager.recordTrayUnread('sess-a', 'run_completed')
    manager.setBadgeCount(2, { attentionCount: 1, firstSessionId: 'sess-a' })
    expect(host.dockBadge).toBe('2')

    const handoff = manager.consumeHandoff()
    expect(handoff.unreadSessions).toEqual([{ sessionId: 'sess-a', kind: 'run_failed' }])

    manager.syncRendererState({ authenticated: false, activeSessionId: null })
    expect(host.dockBadge).toBe('')
    expect(manager.isRendererAuthenticated()).toBe(false)
  })
})

describe('DesktopNotificationMonitor (tray headless mode)', () => {
  it('connects only in tray mode while authenticated, delivers notifications by preferences, and stops on takeover', async () => {
    const { host, shown } = createFakeHost()
    const winCtrl = createFakeWindowController({ hasWindow: false })
    const manager = new DesktopNotificationManager(winCtrl.controller, { host })
    manager.syncRendererState({ authenticated: true, activeSessionId: null })

    let prefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      soundEnabled: false,
      showPreview: false,
      events: { ...DEFAULT_NOTIFICATION_PREFERENCES.events, runCompleted: true },
    }
    let allowMonitor = true
    const sockets: FakeMonitorWebSocket[] = []

    const monitor = new DesktopNotificationMonitor({
      resolveTarget: () => (allowMonitor ? { baseUrl: 'http://127.0.0.1:16369', dataRoot: '/tmp/keiko' } : null),
      getPreferences: () => prefs,
      notifications: manager,
      issueTicket: async () => VALID_TICKET,
      createWebSocket: () => {
        const ws = new FakeMonitorWebSocket()
        sockets.push(ws)
        return ws
      },
      backoffMs: [10],
    })

    monitor.reconcile()
    await vi.waitFor(() => expect(sockets).toHaveLength(1))

    const ws = sockets[0]!
    ws.emitMessage({ type: 'ready' })
    expect(ws.sent).toContain(JSON.stringify({
      type: 'subscribe',
      subId: 'desktop-notifications',
      channel: 'notifications',
    }))

    // 首帧快照仅更新角标，不重复弹出历史系统通知
    ws.emitMessage({
      type: 'event',
      subId: 'desktop-notifications',
      event: 'notifications.snapshot',
      data: {
        attention: [{
          id: 'approval:ap-old',
          kind: 'waiting_approval',
          sessionId: 'sess-old',
          agentId: 'main',
          runId: 'r-old',
          sessionTitle: '旧审批',
          timestamp: '2026-01-01T00:00:00.000Z',
        }],
      },
    })
    expect(shown).toHaveLength(0)
    expect(host.dockBadge).toBe('1')

    // 托盘后台收到新完成事件：按 showPreview=false 与 soundEnabled=false 弹窗并累计角标与交接未读
    ws.emitMessage({
      type: 'event',
      subId: 'desktop-notifications',
      event: 'notification.event',
      data: {
        id: 'completed:r-bg:8',
        kind: 'run_completed',
        sessionId: 'sess-bg',
        agentId: 'main',
        runId: 'r-bg',
        sessionTitle: '后台分析',
        timestamp: '2026-01-01T00:01:00.000Z',
        summary: '不应展示的敏感摘录',
      },
    })
    expect(shown).toHaveLength(1)
    expect(shown[0]!.title).toBe('任务已完成 · 后台分析')
    expect(shown[0]!.body).toBe('点击查看回复结果')
    expect(shown[0]!.silent).toBe(true)
    expect(host.dockBadge).toBe('2')
    expect(manager.consumeHandoff().unreadSessions).toEqual([{ sessionId: 'sess-bg', kind: 'run_completed' }])

    // 窗口重新打开后立即停止后台监听并关闭 WS
    allowMonitor = false
    monitor.reconcile()
    expect(monitor.isRunning()).toBe(false)
    expect(ws.closed).toBe(true)

    // 关闭总开关时同样不允许启动监听
    allowMonitor = true
    prefs = { ...prefs, enabled: false }
    monitor.reconcile()
    expect(monitor.isRunning()).toBe(false)
  })
})
