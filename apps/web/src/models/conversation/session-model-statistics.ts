import { getSessionModelStatistics, isGatewayAuthenticationError } from '../gateway/api.js'
import { appStore } from '../workspace/app-store.js'

const REFRESH_INTERVAL_MS = 30_000
const CALIBRATION_DELAY_MS = 80
const FIRST_READ_RETRY_MS = [1000, 2000, 4000] as const
const PRIORITY = { regular: 0, first: 1, calibration: 2 } as const

type ReadKind = keyof typeof PRIORITY
interface PendingRead { kind: ReadKind; attempt: number; earliest: number }

/** 请求次数与配置上限不是有效计量，不能抢占首次快速查询。 */
function hasMeasurements(): boolean {
  const { contextUsage, performance } = appStore.getState()
  return contextUsage?.contextTokens != null || contextUsage?.totalInputTokens != null ||
    performance?.averageFirstTokenMs != null || performance?.tokensPerSecond != null
}

/** 当前会话的统计只读调度：单在途、按事件合并，并与消息快照的刷新独立。 */
export function createSessionModelStatisticsRefresh(
  sessionId: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  onAuthError?: () => void | Promise<unknown>,
) {
  let legacy = false
  let inFlight = false
  let firstReadUsed = false
  let lastStarted = Number.NEGATIVE_INFINITY
  let pending: PendingRead | undefined
  let wake: { id: ReturnType<typeof setTimeout>; at: number } | undefined

  const canRead = () => !legacy && !signal.aborted && isCurrent()
  const clearWake = () => {
    if (wake) clearTimeout(wake.id)
    wake = undefined
  }
  const cancelPending = () => { pending = undefined; clearWake() }

  /** 新的边界校准优先；常规事件并入当前失败读取的有限重试，不重置预算。 */
  const scheduleRetry = (failed: PendingRead) => {
    if (pending?.kind === 'calibration' || pending?.kind === 'first') return
    const fast = failed.kind === 'first'
    const delay = fast ? FIRST_READ_RETRY_MS[failed.attempt] : failed.attempt === 0 ? REFRESH_INTERVAL_MS : undefined
    pending = delay === undefined ? undefined : {
      kind: fast ? 'first' : 'regular', attempt: failed.attempt + 1,
      earliest: (fast ? performance.now() : lastStarted) + delay,
    }
  }

  const read = async (next: PendingRead) => {
    pending = undefined
    inFlight = true
    lastStarted = performance.now()
    try {
      const statistics = await getSessionModelStatistics(sessionId, signal)
      if (canRead() && statistics?.sessionId === sessionId) appStore.getState().applySessionModelStatistics(statistics)
    } catch (cause) {
      if (!canRead()) return
      const error = cause as { code?: string; status?: number; name?: string } | undefined
      if (error?.code === 'ROUTE_NOT_FOUND' && error.status === 404) {
        legacy = true
        cancelPending()
      } else if (isGatewayAuthenticationError(cause)) {
        cancelPending()
        void Promise.resolve().then(() => { if (canRead()) return onAuthError?.() }).catch(() => undefined)
      } else if (cause && error?.name !== 'AbortError' &&
          (error?.status === undefined || [502, 503, 504].includes(error.status))) {
        scheduleRetry(next)
      }
    } finally {
      inFlight = false
      drain()
    }
  }

  function drain() {
    if (!pending || inFlight || !canRead()) return
    if (pending.kind === 'first' && pending.attempt === 0 && hasMeasurements()) pending.kind = 'regular'
    const due = Math.max(pending.earliest, pending.kind === 'regular' ? lastStarted + REFRESH_INTERVAL_MS : 0)
    if (wake?.at === due) return
    clearWake()
    const remaining = due - performance.now()
    if (remaining <= 0) void read(pending)
    else wake = { at: due, id: setTimeout(() => { wake = undefined; drain() }, Math.ceil(remaining)) }
  }

  const enqueue = (kind: ReadKind) => {
    if (!canRead()) return
    if (!pending || PRIORITY[kind] > PRIORITY[pending.kind]) {
      pending = { kind, attempt: 0, earliest: kind === 'calibration' ? performance.now() + CALIBRATION_DELAY_MS : 0 }
    }
    drain()
  }

  return {
    /** 首屏快照已有一次聚合，计入常规间隔，但不占用首次快读。 */
    seed(startedAt: number) { lastStarted = startedAt },
    usesSnapshotFallback: () => legacy,
    markChanged(success: boolean) {
      const first = success && !firstReadUsed && !hasMeasurements()
      if (first) firstReadUsed = true
      enqueue(first ? 'first' : 'regular')
    },
    /** 已在途且没有更新时复用当前结果；重连可能漏过事件，需读一次新水位。 */
    calibrate(afterReconnect = false) {
      if (!inFlight || pending || afterReconnect) enqueue('calibration')
    },
    close: cancelPending,
  }
}
