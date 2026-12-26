import type { GatewayRuntimeMetadata } from './index.js'
import type { KeikoUpdateActiveWorkSummary } from './update.js'

/** 重启前后的进程标识；同一数据目录的实例 ID 在普通重启后保持不变。 */
export type GatewayRestartIdentity = Pick<GatewayRuntimeMetadata, 'instanceId' | 'pid' | 'startedAt'>

/** 只确认当前服务与已经看到的恢复事务，不指定要操作的服务、命令或路径。 */
export interface GatewayRestartInput {
  source: GatewayRestartIdentity
  restoreRevision: string | null
  /** 防止较早的请求在同一进程的新操作之后被重放。 */
  previousOperationId: string | null
}

/** 最近一次受理记录；只有核对系统服务与新进程通过后才返回 replacement。 */
export interface GatewayRestartOperation {
  id: string
  idempotencyKey: string
  source: GatewayRestartIdentity
  state: 'running' | 'succeeded' | 'failed' | 'unconfirmed'
  startedAt: string
  replacement?: GatewayRestartIdentity
  message?: string
}

/** 系统设置中的重启预检；不支持或存在阻断时不给出可提交的确认快照。 */
export interface GatewayRestartStatus {
  supported: boolean
  reason?: string
  blockedReason?: string
  confirmation?: GatewayRestartInput
  pendingRestore?: { full: boolean; preserveGatewayToken: boolean }
  activeWork?: KeikoUpdateActiveWorkSummary
  operation: GatewayRestartOperation | null
}
