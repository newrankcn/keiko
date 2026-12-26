import { createStore } from 'zustand/vanilla'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  normalizeNotificationPreferences,
  type NotificationAttentionItem,
  type NotificationPreferences,
  type NotificationsSnapshot,
} from '@keiko/protocol/gateway'

export type UnreadTerminalKind = 'run_completed' | 'run_failed'

export interface NotificationStoreState {
  preferences: NotificationPreferences
  /** 服务端权威待处理项（按 sessionId 索引），供侧栏徽标与角标使用。 */
  attentionBySession: Readonly<Record<string, NotificationAttentionItem>>
  /** 本端尚未查看的终态通知会话（完成/失败）。 */
  unreadBySession: Readonly<Record<string, UnreadTerminalKind>>
  /** 按会话去重后的当前未处理与未读总数；通知总开关关闭时归零。 */
  badgeCount: number

  setPreferences: (preferences: NotificationPreferences) => void
  applyAttentionSnapshot: (snapshot: NotificationsSnapshot) => void
  recordUnread: (sessionId: string, kind: UnreadTerminalKind) => void
  mergeUnreadSessions: (items: ReadonlyArray<{ sessionId: string; kind: UnreadTerminalKind }>) => void
  markSessionRead: (sessionId: string) => void
  removeSession: (sessionId: string) => void
  reset: () => void
}

/** 按当前通知偏好与会话维度去重计算角标计数；总开关关闭时统一返回 0。 */
export function computeNotificationBadgeCount(
  preferences: NotificationPreferences,
  attentionBySession: Readonly<Record<string, NotificationAttentionItem>>,
  unreadBySession: Readonly<Record<string, UnreadTerminalKind>>,
): number {
  if (!preferences.enabled) return 0
  const sessions = new Set<string>()
  for (const item of Object.values(attentionBySession)) {
    if (
      (item.kind === 'waiting_approval' && !preferences.events.approvalRequested) ||
      (item.kind === 'waiting_input' && !preferences.events.questionRequested) ||
      (item.kind === 'interrupted' && !preferences.events.runInterrupted)
    ) {
      continue
    }
    sessions.add(item.sessionId)
  }
  for (const [sessionId, kind] of Object.entries(unreadBySession)) {
    if (
      (kind === 'run_completed' && !preferences.events.runCompleted) ||
      (kind === 'run_failed' && !preferences.events.runFailed)
    ) {
      continue
    }
    sessions.add(sessionId)
  }
  return sessions.size
}

const ATTENTION_PRIORITY: Readonly<Record<NotificationAttentionItem['kind'], number>> = {
  waiting_approval: 3,
  waiting_input: 2,
  interrupted: 1,
}

function indexAttentionBySession(
  items: readonly NotificationAttentionItem[],
): Record<string, NotificationAttentionItem> {
  const next: Record<string, NotificationAttentionItem> = {}
  for (const item of items) {
    const existing = next[item.sessionId]
    if (!existing || ATTENTION_PRIORITY[item.kind] >= ATTENTION_PRIORITY[existing.kind]) {
      next[item.sessionId] = item
    }
  }
  return next
}

/** 全局通知状态仓库；在工作台、侧栏与设置页间共享待处理项、未读会话与本地偏好。 */
export const notificationStore = createStore<NotificationStoreState>((set, get) => ({
  preferences: normalizeNotificationPreferences(undefined, DEFAULT_NOTIFICATION_PREFERENCES),
  attentionBySession: {},
  unreadBySession: {},
  badgeCount: 0,

  setPreferences: (preferences) => {
    const normalized = normalizeNotificationPreferences(preferences, DEFAULT_NOTIFICATION_PREFERENCES)
    const { attentionBySession, unreadBySession } = get()
    set({
      preferences: normalized,
      badgeCount: computeNotificationBadgeCount(normalized, attentionBySession, unreadBySession),
    })
  },

  applyAttentionSnapshot: (snapshot) => {
    const attentionBySession = indexAttentionBySession(snapshot.attention)
    const { preferences, unreadBySession } = get()
    set({
      attentionBySession,
      badgeCount: computeNotificationBadgeCount(preferences, attentionBySession, unreadBySession),
    })
  },

  recordUnread: (sessionId, kind) => {
    if (!sessionId) return
    const current = get()
    // 同会话若已有失败未读，不被低优先级完成标记降级覆盖。
    if (current.unreadBySession[sessionId] === 'run_failed' && kind === 'run_completed') return
    if (current.unreadBySession[sessionId] === kind) return
    const unreadBySession = { ...current.unreadBySession, [sessionId]: kind }
    set({
      unreadBySession,
      badgeCount: computeNotificationBadgeCount(current.preferences, current.attentionBySession, unreadBySession),
    })
  },

  mergeUnreadSessions: (items) => {
    if (!items.length) return
    const current = get()
    let changed = false
    const unreadBySession = { ...current.unreadBySession }
    for (const item of items) {
      if (!item.sessionId) continue
      if (unreadBySession[item.sessionId] === 'run_failed' && item.kind === 'run_completed') continue
      if (unreadBySession[item.sessionId] === item.kind) continue
      unreadBySession[item.sessionId] = item.kind
      changed = true
    }
    if (!changed) return
    set({
      unreadBySession,
      badgeCount: computeNotificationBadgeCount(current.preferences, current.attentionBySession, unreadBySession),
    })
  },

  markSessionRead: (sessionId) => {
    if (!sessionId) return
    const current = get()
    if (!Object.hasOwn(current.unreadBySession, sessionId)) return
    const unreadBySession = { ...current.unreadBySession }
    delete unreadBySession[sessionId]
    set({
      unreadBySession,
      badgeCount: computeNotificationBadgeCount(current.preferences, current.attentionBySession, unreadBySession),
    })
  },

  removeSession: (sessionId) => {
    if (!sessionId) return
    const current = get()
    const hasUnread = Object.hasOwn(current.unreadBySession, sessionId)
    const hasAttention = Object.hasOwn(current.attentionBySession, sessionId)
    if (!hasUnread && !hasAttention) return
    const unreadBySession = hasUnread ? { ...current.unreadBySession } : current.unreadBySession
    const attentionBySession = hasAttention ? { ...current.attentionBySession } : current.attentionBySession
    if (hasUnread) delete (unreadBySession as Record<string, UnreadTerminalKind>)[sessionId]
    if (hasAttention) delete (attentionBySession as Record<string, NotificationAttentionItem>)[sessionId]
    set({
      unreadBySession,
      attentionBySession,
      badgeCount: computeNotificationBadgeCount(current.preferences, attentionBySession, unreadBySession),
    })
  },

  reset: () => {
    set({
      attentionBySession: {},
      unreadBySession: {},
      badgeCount: 0,
    })
  },
}))
