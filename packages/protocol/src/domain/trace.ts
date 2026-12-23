import type { ConversationContextUsage } from './session.js'

/** 观察属性只接受白名单有限标量及同类型数组，未知计量省略。 */
export type TelemetryAttributeValue = string | number | boolean | readonly string[] | readonly number[] | readonly boolean[]
export type TelemetryAttributes = Record<string, TelemetryAttributeValue>
/** SDK 原始时间/持续时间二元组，避免 Unix 纳秒经过浮点数丢失精度。 */
export type TelemetryTime = readonly [seconds: number, nanoseconds: number]
export type TelemetrySpanKind = 'INTERNAL' | 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER'
export type TelemetrySpanStatus = 'UNSET' | 'OK' | 'ERROR'

/** IPC 观察传播只允许 W3C Trace Context，不接纳 Baggage 或任意头。 */
export interface TelemetryCarrier { traceparent: string; tracestate?: string }

/** 可跨进程保存的观察关联提示，不作为执行身份或授权凭据。 */
export interface TelemetryContext {
  traceId: string
  spanId: string
  traceFlags: number
  traceState?: string
  isRemote?: boolean
}

/** 服务/进程 Resource 与代码 scope 分别建模，元数据同样经过白名单。 */
export interface TelemetryResource {
  attributes: TelemetryAttributes
  schemaUrl?: string
  droppedAttributesCount?: number
  localDroppedAttributesCount?: number
}
export interface TelemetryScope extends TelemetryResource {
  name: string
  version?: string
}

/** Span 内有界事件，eventIndex 仅表示原数组位置，不复用业务 SSE 序号。 */
export interface TelemetryEvent {
  eventIndex: number
  name: string
  time: TelemetryTime
  attributes: TelemetryAttributes
  droppedAttributesCount: number
  localDroppedAttributesCount?: number
}
export interface TelemetryLink {
  context: TelemetryContext
  attributes: TelemetryAttributes
  droppedAttributesCount: number
  localDroppedAttributesCount?: number
}
export interface TelemetryDroppedCounts {
  attributes: number
  events: number
  links: number
}

/** 版本化只读观察；活动记录 endTime 为 null，只有已结束记录可以落盘。 */
export interface TelemetrySpan {
  version: 1
  context: TelemetryContext
  parentContext: TelemetryContext | null
  name: string
  kind: TelemetrySpanKind
  statusCode: TelemetrySpanStatus
  statusDescription?: string
  startTime: TelemetryTime
  endTime: TelemetryTime | null
  duration: TelemetryTime
  resource: TelemetryResource
  scope: TelemetryScope
  attributes: TelemetryAttributes
  events: readonly TelemetryEvent[]
  links: readonly TelemetryLink[]
  dropped: TelemetryDroppedCounts
  localDropped: TelemetryDroppedCounts
}

/** Trace 为可重建摘要，完整性始终未知，不代表关联 Run 的业务状态。 */
export interface TelemetryTrace {
  traceId: string
  rootSpanId: string | null
  startTime: number
  endTime: number | null
  spanCount: number
  errorCount: number
  active: boolean
  integrity: 'unknown'
}

/** 受限查询；时间为 Unix 毫秒，游标绑定筛选和排序，多个条件由同一 Span 匹配。 */
export interface TelemetryQuery {
  from?: number
  to?: number
  agentId?: string
  sessionId?: string
  runId?: string
  /** 同传 runId 时精确匹配调用作用域；省略 runId 时跨 Run 搜索同名调用。 */
  modelAttemptId?: string
  /** 同传 runId 时精确匹配调用作用域；归属不明的观察只参与跨 Run 搜索。 */
  toolCallId?: string
  extensionId?: string
  extensionRequestId?: string
  spanName?: string
  errorsOnly?: boolean
  cursor?: string
  limit?: number
}
export interface TelemetryTracePage {
  traces: readonly TelemetryTrace[]
  nextCursor: string | null
}
export interface TelemetrySpanPage {
  trace: TelemetryTrace
  spans: readonly TelemetrySpan[]
  nextCursor: string | null
}
export interface TelemetryEventPage {
  events: readonly TelemetryEvent[]
  nextCursor: number | null
}

/** 可观察的降级与资源预算状态；不暴露文件路径、原始异常或凭据。 */
export interface TelemetryStatus {
  enabled: boolean
  storage: 'starting' | 'available' | 'unavailable' | 'absent'
  queueSpans: number
  queueBytes: number
  droppedSpans: number
  droppedActiveSpans: number
  reasonCode: string | null
}

/** 默认 7 天按 Span 首次落盘时间保留；不设置存储容量策略。 */
export interface TelemetrySettings {
  traces?: { enabled?: boolean; maxHistoryDays?: number }
}

/** 基于最近 20 次有效成功普通模型请求窗口的性能统计；观察缺失时不补造样本。 */
export interface SessionPerformance {
  /** 窗口内从实际模型流调用到首段有效输出的平均毫秒数，不要求具有 token 用量。 */
  averageFirstTokenMs: number | null
  /** 窗口内有效调用的累计输出 token / 同一批调用的累计请求秒数（端到端请求耗时）；缺少用量或有效请求耗时的调用跳过。 */
  tokensPerSecond: number | null
}

/** 会话统计仅来自当前可读取的模型 Span；独立于业务历史，不保证完整或永久保留。 */
export interface SessionModelStatistics {
  contextUsage: Omit<ConversationContextUsage, 'contextWindow'>
  performance: SessionPerformance
}
