/** 服务端推送的实时通知事件类型。 */
export type NotificationEventKind =
  | 'approval_requested'
  | 'question_requested'
  | 'run_completed'
  | 'run_failed'
  | 'run_interrupted'

/** 当前仍需人工介入的待处理提醒分类。 */
export type NotificationAttentionKind = 'waiting_approval' | 'waiting_input' | 'interrupted'

/** 当前仍需人工介入的会话待处理项；由 SQLite 活跃状态实时投影，不单独建通知表。 */
export interface NotificationAttentionItem {
  /** 稳定标识（如 approval:<id> / question:<id> / interrupted:<runId>）。 */
  id: string
  kind: NotificationAttentionKind
  sessionId: string
  agentId: string
  runId: string
  /** 若属于自动化专属会话，提供所属规则 ID 以聚合侧栏角标。 */
  automationId?: string
  /** 会话显示标题；未命名会话为 null。 */
  sessionTitle: string | null
  /** 事件或状态更新时间（ISO 8601）。 */
  timestamp: string
  /** 脱敏后的短摘要（如工具名、首个问题标题或中断原因）。 */
  summary?: string
  approvalId?: string
  questionId?: string
}

/** 服务端在 SQLite 事务提交后推送的实时离散通知事件（仅携带脱敏短摘要，不含密钥或完整正文）。 */
export interface NotificationEventPayload {
  /** 全局稳定去重 ID，用于跨端、多标签与桌面窗口切换边界幂等防重。 */
  id: string
  kind: NotificationEventKind
  sessionId: string
  agentId: string
  runId: string
  /** 若属于自动化专属会话，提供所属规则 ID。 */
  automationId?: string
  sessionTitle: string | null
  timestamp: string
  /** 脱敏裁剪后的短摘要。 */
  summary?: string
  toolName?: string
  approvalId?: string
  questionId?: string
  questionCount?: number
  errorReason?: string
}

/** 通知频道的待处理快照；用于首次建连、重连与状态消解后精确对齐角标和侧栏标识。 */
export interface NotificationsSnapshot {
  attention: readonly NotificationAttentionItem[]
}

/** 原生通知在应用前台使用时的触发策略。 */
export type NotificationTriggerPolicy =
  | 'background_or_other_session'
  | 'background_only'
  | 'always'

/** 按事件类别细粒度控制的通知开关。 */
export interface NotificationEventPreferences {
  approvalRequested: boolean
  questionRequested: boolean
  runCompleted: boolean
  runFailed: boolean
  runInterrupted: boolean
}

/** 客户端本地消息通知偏好；桌面端同时持久化至 Electron userData 供托盘后台复用。 */
export interface NotificationPreferences {
  enabled: boolean
  triggerPolicy: NotificationTriggerPolicy
  soundEnabled: boolean
  showPreview: boolean
  events: NotificationEventPreferences
}

/** 更新通知偏好时允许提交的局部补丁结构。 */
export interface NotificationPreferencesPatch {
  enabled?: boolean
  triggerPolicy?: NotificationTriggerPolicy
  soundEnabled?: boolean
  showPreview?: boolean
  events?: Partial<NotificationEventPreferences>
}

/** 跨端统一展示的通知文案与优先级。 */
export interface FormattedNotificationMessage {
  title: string
  body: string
  urgency: 'normal' | 'critical'
}

/** 客户端默认通知偏好：开启全部核心事件、默认在后台或其他会话有动态时提醒。 */
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  triggerPolicy: 'background_or_other_session',
  soundEnabled: true,
  showPreview: true,
  events: {
    approvalRequested: true,
    questionRequested: true,
    runCompleted: true,
    runFailed: true,
    runInterrupted: true,
  },
}

const VALID_TRIGGER_POLICIES: ReadonlySet<string> = new Set<NotificationTriggerPolicy>([
  'background_or_other_session',
  'background_only',
  'always',
])

const ERROR_REASON_LABELS: Readonly<Record<string, string>> = {
  MODEL_EMPTY_RESPONSE: '模型未返回有效内容',
  MODEL_TIMEOUT: '模型请求超时',
  MODEL_REQUEST_FAILED: '模型调用失败',
  TOOL_TIMEOUT: '工具执行超时',
  TOOL_OUTCOME_UNKNOWN: '工具执行结果未知，请确认后决定是否恢复',
  RUN_INTERRUPTED: '任务因异常中断，等待手动恢复',
  RUN_DEPENDENCY_CHANGED: '任务运行依赖已变更',
  WORKING_DIRECTORY_REQUIRED: '需要选择工作目录',
}

/** 校验并规范化通知偏好；非法字段自动回退到基线值，保证新旧配置兼容。 */
export function normalizeNotificationPreferences(
  input: NotificationPreferencesPatch | undefined | null,
  fallback: NotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES,
): NotificationPreferences {
  const baseEvents = fallback.events ?? DEFAULT_NOTIFICATION_PREFERENCES.events
  if (!input || typeof input !== 'object') {
    return {
      enabled: fallback.enabled,
      triggerPolicy: fallback.triggerPolicy,
      soundEnabled: fallback.soundEnabled,
      showPreview: fallback.showPreview,
      events: { ...baseEvents },
    }
  }
  const rawEvents = input.events && typeof input.events === 'object' ? input.events : undefined
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : fallback.enabled,
    triggerPolicy: typeof input.triggerPolicy === 'string' && VALID_TRIGGER_POLICIES.has(input.triggerPolicy)
      ? input.triggerPolicy as NotificationTriggerPolicy
      : fallback.triggerPolicy,
    soundEnabled: typeof input.soundEnabled === 'boolean' ? input.soundEnabled : fallback.soundEnabled,
    showPreview: typeof input.showPreview === 'boolean' ? input.showPreview : fallback.showPreview,
    events: {
      approvalRequested: typeof rawEvents?.approvalRequested === 'boolean'
        ? rawEvents.approvalRequested
        : baseEvents.approvalRequested,
      questionRequested: typeof rawEvents?.questionRequested === 'boolean'
        ? rawEvents.questionRequested
        : baseEvents.questionRequested,
      runCompleted: typeof rawEvents?.runCompleted === 'boolean'
        ? rawEvents.runCompleted
        : baseEvents.runCompleted,
      runFailed: typeof rawEvents?.runFailed === 'boolean'
        ? rawEvents.runFailed
        : baseEvents.runFailed,
      runInterrupted: typeof rawEvents?.runInterrupted === 'boolean'
        ? rawEvents.runInterrupted
        : baseEvents.runInterrupted,
    },
  }
}

/** 判断指定事件类型在当前通知偏好下是否允许提醒（不判断前后台焦点策略）。 */
export function isNotificationEventEnabled(
  preferences: NotificationPreferences,
  kind: NotificationEventKind,
): boolean {
  if (!preferences.enabled) return false
  switch (kind) {
    case 'approval_requested':
      return preferences.events.approvalRequested
    case 'question_requested':
      return preferences.events.questionRequested
    case 'run_completed':
      return preferences.events.runCompleted
    case 'run_failed':
      return preferences.events.runFailed
    case 'run_interrupted':
      return preferences.events.runInterrupted
  }
}

/** 折叠空白并按 Unicode 码点安全裁剪通知短文本，防止截断代理对或注入控制字符。 */
export function compactNotificationText(raw: string | null | undefined, maxLength: number): string {
  if (typeof raw !== 'string') return ''
  const compact = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!compact) return ''
  const chars = Array.from(compact)
  if (chars.length <= maxLength) return compact
  return `${chars.slice(0, Math.max(1, maxLength - 1)).join('').trimEnd()}…`
}

/**
 * 将服务端通知事件格式化为桌面端与 Web 端一致的短文案与优先级。
 * 关闭 showPreview 时隐藏具体工具参数、提问正文与回复摘录，保护共享屏幕或公共场合隐私。
 */
export function formatNotificationMessage(
  event: NotificationEventPayload,
  options: { readonly showPreview?: boolean } = {},
): FormattedNotificationMessage {
  const showPreview = options.showPreview !== false
  const sessionLabel = compactNotificationText(event.sessionTitle, 40) || '未命名会话'
  const summary = showPreview ? compactNotificationText(event.summary, 120) : ''

  switch (event.kind) {
    case 'approval_requested': {
      const tool = showPreview ? compactNotificationText(event.toolName, 40) : ''
      const body = tool
        ? (summary ? `工具 ${tool}：${summary}` : `工具 ${tool} 等待你的确认`)
        : (summary || '有工具调用等待你的确认')
      return {
        title: `需要审批 · ${sessionLabel}`,
        body,
        urgency: 'critical',
      }
    }
    case 'question_requested': {
      const count = typeof event.questionCount === 'number' && event.questionCount > 1 ? event.questionCount : 1
      const body = summary
        ? (count > 1 ? `${summary}（共 ${count} 题）` : summary)
        : (count > 1 ? `智能体提出了 ${count} 个问题，等待你回答` : '智能体正在等待你的回答')
      return {
        title: `等待回答 · ${sessionLabel}`,
        body,
        urgency: 'critical',
      }
    }
    case 'run_completed':
      return {
        title: `任务已完成 · ${sessionLabel}`,
        body: summary || '点击查看回复结果',
        urgency: 'normal',
      }
    case 'run_failed': {
      const friendlyReason = showPreview && event.errorReason ? ERROR_REASON_LABELS[event.errorReason] : undefined
      return {
        title: `任务执行失败 · ${sessionLabel}`,
        body: summary || friendlyReason || '点击查看失败详情',
        urgency: 'normal',
      }
    }
    case 'run_interrupted': {
      const friendlyReason = showPreview && event.errorReason ? ERROR_REASON_LABELS[event.errorReason] : undefined
      return {
        title: `任务已中断 · ${sessionLabel}`,
        body: summary || friendlyReason || '任务执行已中断，点击确认是否恢复',
        urgency: 'critical',
      }
    }
  }
}
