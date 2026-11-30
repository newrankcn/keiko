import type {
  SessionModelStatistics, TelemetryAttributes, TelemetryContext, TelemetryEventPage, TelemetryQuery,
  TelemetrySpanKind, TelemetrySpanPage, TelemetrySpanStatus, TelemetryStatus, TelemetryTracePage,
} from '../domain/trace.js'

/** 单次观察区间；实现必须吞掉观察内部异常，结束幂等，不能影响调用方的业务结果。 */
export interface TelemetrySpanHandle {
  context(): TelemetryContext | undefined
  /** 在该 Span 的异步上下文中调用操作；保留操作自身的返回值和异常。 */
  run<T>(operation: () => T): T
  setAttributes(attributes: TelemetryAttributes): void
  addEvent(name: string, attributes?: TelemetryAttributes): void
  end(status?: TelemetrySpanStatus, errorCode?: string): void
}

/** 观察创建参数仅接受宿主核验的数据，parent=null 明确创建新 Trace。 */
export interface TelemetrySpanOptions {
  kind?: TelemetrySpanKind
  scope?: string
  attributes?: TelemetryAttributes
  parent?: TelemetryContext | null
  links?: readonly TelemetryContext[]
}

/** 注入 Runtime 的最小观察边界，不依赖 SDK，也不授予资源访问或执行权限。 */
export interface TelemetryPort {
  startSpan(name: string, options?: TelemetrySpanOptions): TelemetrySpanHandle
  currentContext(): TelemetryContext | undefined
  withContext<T>(context: TelemetryContext | undefined, operation: () => T): T
}

/** 查询独立于 SessionStore；Run 范围与系统管理鉴权由 Gateway 接入层执行。 */
export interface TraceQueryPort {
  status(): TelemetryStatus
  list(query?: TelemetryQuery): Promise<TelemetryTracePage>
  getTrace(traceId: string, cursor?: string, limit?: number, runId?: string): Promise<TelemetrySpanPage | null>
  getEvents(traceId: string, spanId: string, after?: number, limit?: number): Promise<TelemetryEventPage | null>
  /** 按 Agent 与 Session 聚合保留期内模型观察；不可用时返回空统计，不阻断业务读取。 */
  sessionStatistics(agentId: string, sessionId: string, modelId: string | null): Promise<SessionModelStatistics>
  /** 清理已接纳的观察，不取消任务；之后产生的新观察仍可保存。 */
  clear(): Promise<void>
}

/** 未装配或观察降级时的无操作实现，run/withContext 保留业务异常语义。 */
export const NOOP_TELEMETRY_SPAN: TelemetrySpanHandle = {
  context: () => undefined,
  run: (operation) => operation(),
  setAttributes: () => {},
  addEvent: () => {},
  end: () => {},
}
export const NOOP_TELEMETRY: TelemetryPort = {
  startSpan: () => NOOP_TELEMETRY_SPAN,
  currentContext: () => undefined,
  withContext: (_context, operation) => operation(),
}
