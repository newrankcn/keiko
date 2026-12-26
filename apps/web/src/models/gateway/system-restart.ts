import { GatewayConnectionError } from '@keiko/gateway-client'
import type { GatewayRestartIdentity, GatewayRestartInput, GatewayRestartOperation, GatewayRestartStatus } from '@keiko/protocol/gateway'
import { createUuid } from '../../ui/uuid.js'
import { gatewayClient, getGatewayAddress, getGatewayInstanceId, isGatewayAuthenticationError, isGatewayPermissionError } from './api.js'

const CHECK_SERVICE = '请在服务所在设备执行 keiko gateway status 查看状态和地址。'
const NOT_CONFIRMED = '无法确认重启结果。' + CHECK_SERVICE
const WAIT_FOR_ACCEPTANCE_MS = 90_000
const WAIT_FOR_RESTART_MS = 12 * 60_000

interface RestartObservation {
  address: string
  key: string
  source: GatewayRestartIdentity
  id?: string
  submitted?: Promise<{ operation?: GatewayRestartOperation; rejected?: GatewayConnectionError }>
}

type RestartResult = { state: 'succeeded' } | { state: 'failed' | 'unconfirmed' | 'authentication'; message: string; recheck?: boolean }

// 当前文档只保留一次显式提交；切换设置页可接着查，不存凭据，不重放 POST。
let pending: RestartObservation | undefined

/** 只在仍连接原地址和实例时继续观察本页发起的重启。 */
export function getPendingGatewayRestart(): RestartObservation | undefined {
  if (pending?.address === getGatewayAddress() && pending.source.instanceId === getGatewayInstanceId()) return pending
  pending = undefined
}

/** 只有确认按钮调用此入口；网络异常也先按原键查回操作。 */
export function submitGatewayRestart(input: GatewayRestartInput): RestartObservation {
  const current = getPendingGatewayRestart()
  if (current) return current
  const watch: RestartObservation = { address: getGatewayAddress(), key: createUuid(), source: input.source }
  pending = watch
  watch.submitted = gatewayClient.restart(watch.key, input, AbortSignal.timeout(45_000)).then(
    (operation) => ({ operation }),
    // 代理错误、断线和超时均不能证明服务端未受理。
    (cause: unknown) => cause instanceof GatewayConnectionError && (isGatewayAuthenticationError(cause) ||
      isGatewayPermissionError(cause) || ['INVALID_ARGUMENTS', 'GATEWAY_RESTART_BUSY', 'GATEWAY_RESTART_UNAVAILABLE',
        'GATEWAY_RESTART_CHANGED', 'GATEWAY_NOT_READY'].includes(cause.code)) ? { rejected: cause } : {},
  )
  return watch
}

/** 设置页也可观察已受理的操作，例如从别的标签页发起的重启。 */
export function observeGatewayRestart(operation: GatewayRestartOperation): RestartObservation {
  return { address: getGatewayAddress(), key: operation.idempotencyKey, source: operation.source, id: operation.id }
}

/** 不清理其他请求的观察记录。 */
export function forgetGatewayRestart(watch: RestartObservation): void {
  if (pending === watch) pending = undefined
}

function sameProcess(a: GatewayRestartIdentity, b: GatewayRestartIdentity): boolean {
  return a.instanceId === b.instanceId && a.pid === b.pid && a.startedAt === b.startedAt
}

function matches(watch: RestartObservation, operation: GatewayRestartOperation | null | undefined): operation is GatewayRestartOperation {
  return Boolean(operation && operation.idempotencyKey === watch.key && (!watch.id || watch.id === operation.id) &&
    operation.source && sameProcess(watch.source, operation.source))
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

/** 只轮询读接口；业务已就绪且认证返回与执行结果相同的新进程，才确认重启成功。 */
export async function waitForGatewayRestart(watch: RestartObservation, signal: AbortSignal): Promise<RestartResult> {
  const submitted = await watch.submitted
  signal.throwIfAborted()
  if (submitted?.rejected) {
    const cause = submitted.rejected
    return { state: isGatewayAuthenticationError(cause) ? 'authentication' : 'failed', message: cause.message }
  }
  if (matches(watch, submitted?.operation)) watch.id = submitted.operation.id
  let deadline = Date.now() + (watch.id ? WAIT_FOR_RESTART_MS : WAIT_FOR_ACCEPTANCE_MS)
  let interval = 750
  while (!signal.aborted && Date.now() < deadline && getGatewayAddress() === watch.address) {
    try {
      // 这是普通业务路由，新进程恢复业务准入前不会返回结果。
      const operation = await gatewayClient.getRestartOperation(watch.key, AbortSignal.any([signal, AbortSignal.timeout(6_000)]))
      if (matches(watch, operation)) {
        if (!watch.id) { watch.id = operation.id; deadline = Date.now() + WAIT_FOR_RESTART_MS }
        if (operation.state === 'failed') return { state: 'failed', message: operation.message ?? '重启失败。' + CHECK_SERVICE }
        if (operation.state === 'unconfirmed') return { state: 'unconfirmed', message: operation.message ?? NOT_CONFIRMED }
        const replacement = operation.replacement
        if (operation.state === 'succeeded' && replacement && Date.parse(replacement.startedAt) > Date.parse(watch.source.startedAt)) {
          // 先用无绑定副作用的查询核对地址上的实例，再交给页面现有连接逻辑更新身份。
          const gateway = await gatewayClient.status(AbortSignal.any([signal, AbortSignal.timeout(6_000)]))
          if (!signal.aborted && getGatewayAddress() === watch.address && gateway.state === 'ready' && sameProcess(gateway, replacement)) {
            return { state: 'succeeded' }
          }
        }
      }
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) return { state: 'authentication', message: '请重新登录后查看重启结果。', recheck: true }
      if (isGatewayPermissionError(cause)) return { state: 'failed', message: '没有权限查看重启结果。' }
    }
    await delay(Math.min(interval, Math.max(0, deadline - Date.now())), signal)
    interval = Math.min(interval * 2, 5_000)
  }
  signal.throwIfAborted()
  return { state: 'unconfirmed', message: NOT_CONFIRMED, recheck: true }
}

/** 默认只提示断线，有实际额外影响才为确认框增加说明。 */
export function getGatewayRestartWarnings({ activeWork, pendingRestore }: Pick<GatewayRestartStatus, 'activeWork' | 'pendingRestore'>): string[] {
  const warnings: string[] = []
  if (activeWork && (activeWork.resumableRuns || activeWork.sideEffectingTools || activeWork.queuedInputs)) {
    warnings.push('进行中的任务可能中断，部分任务需要手动继续。')
  }
  if (pendingRestore?.full) {
    warnings.push('重启会应用待恢复的备份，覆盖当前数据，连接地址或登录状态可能变化。')
  } else if (pendingRestore) {
    warnings.push('重启会应用待恢复的备份。')
  }
  return warnings
}
