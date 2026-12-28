import type { RunEvent } from '../domain/event.js'
import type { SessionMode } from '../domain/planning.js'
import type { SessionInputSnapshot } from '../domain/session-input.js'
import type { SessionTaskGroup } from '../domain/todo.js'
import type { BrowserStateView } from './browser.js'
import type { AutomationChangeEvent } from './automations.js'
import type { SessionCapabilities, SessionListItem } from './index.js'
import type { NotificationEventPayload, NotificationsSnapshot } from './notifications.js'
import type { GatewayHttpErrorName } from './response.js'

/** 控制面多路复用 WebSocket 子协议；凭据仅经一次性票据子协议传递，不进入 URL。 */
export const EVENT_STREAM_PROTOCOL = 'keiko.events.v1'
export const EVENT_STREAM_TICKET_PREFIX = 'keiko.events.ticket.'
/** 单条客户端订阅控制帧字节上限。 */
export const EVENT_STREAM_MAX_CLIENT_BYTES = 4096
/** 单条控制面连接允许同时持有的最大频道订阅数。 */
export const EVENT_STREAM_MAX_SUBSCRIPTIONS = 16

/** 仅用于一次控制面 WebSocket 握手的一次性票据，不应写入 URL 或持久化。 */
export interface EventStreamTicket {
  ticket: string
}

/** 当前会话订阅的首帧控制快照；历史消息仍由 GET /conversation 分页提供。 */
export interface SessionEventSnapshot {
  sessionId: string
  /** 当前会话最新一条公开 Run 事件的数据库记录 ID（无事件时为 "0"）。 */
  latestRecordId: string
  activeRunId: string | null
  mode: SessionMode
  capabilities: SessionCapabilities
  /** 未装配 session-input-queue 能力时省略。 */
  inputQueue?: SessionInputSnapshot
  currentTaskGroup: SessionTaskGroup | null
}

/** 会话级非 Run 元数据变更帧（不推进持久事件游标）。 */
export interface SessionEventStatePatch {
  sessionId: string
  mode: SessionMode
  capabilities: SessionCapabilities
  currentTaskGroup: SessionTaskGroup | null
}

/** 客户端订阅目标；单条控制面连接可同时订阅概览、会话、托管浏览器与消息通知频道。 */
export type EventStreamSubscribeTarget =
  | { channel: 'sessions.overview' }
  | { channel: 'session'; sessionId: string; afterId?: string }
  | { channel: 'browser.status' }
  | { channel: 'notifications' }
  | { channel: 'automations' }

/** 客户端经由控制面 WebSocket 发送的订阅控制消息。 */
export type EventStreamClientMessage =
  | ({ type: 'subscribe'; subId: string } & EventStreamSubscribeTarget)
  | { type: 'unsubscribe'; subId: string }

/** 服务端经由控制面 WebSocket 下发的多路复用事件帧。 */
export type EventStreamServerMessage =
  | { type: 'ready' }
  | {
      type: 'event'
      subId: string
      event: 'overview.snapshot'
      data: { index: number; done: boolean; sessions: readonly SessionListItem[] }
    }
  | { type: 'event'; subId: string; event: 'overview.changed'; data: { session: SessionListItem } }
  | { type: 'event'; subId: string; event: 'overview.removed'; data: { sessionId: string } }
  | { type: 'event'; subId: string; event: 'session.snapshot'; data: SessionEventSnapshot }
  | { type: 'event'; subId: string; event: 'run.event'; cursor: string; data: RunEvent & { recordId: string } }
  | { type: 'event'; subId: string; event: 'session.inputs'; data: SessionInputSnapshot }
  | { type: 'event'; subId: string; event: 'session.state'; data: SessionEventStatePatch }
  | { type: 'event'; subId: string; event: 'session.deleted'; data: { sessionId: string } }
  | { type: 'event'; subId: string; event: 'browser.state'; data: BrowserStateView }
  | { type: 'event'; subId: string; event: 'notifications.snapshot'; data: NotificationsSnapshot }
  | { type: 'event'; subId: string; event: 'notification.event'; data: NotificationEventPayload }
  | { type: 'event'; subId: string; event: 'notifications.attention_changed'; data: NotificationsSnapshot }
  | { type: 'event'; subId: string; event: 'automations.changed'; data: AutomationChangeEvent }
  /** 单频道鉴权或业务异常（如 SESSION_NOT_FOUND / PERMISSION_DENIED），不中断同连接其他频道。 */
  | { type: 'channel.error'; subId: string; code: GatewayHttpErrorName; message: string }
  | { type: 'unsubscribed'; subId: string }
