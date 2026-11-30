import type { AccessMode } from '../domain/agent.js'
import type { RunAccessPolicy, Session } from '../domain/session.js'

/** 一次授权使用的不可变权限快照；修订号只在当前进程内用于发现异步准备期间的切换。 */
export interface RunAccessPolicySnapshot {
  readonly revision: number
  readonly policy: RunAccessPolicy
}

/** 同一会话的内存权限与短时准入；operation 只能执行本地校验及持久化，不能等待工具或网络。 */
export interface RunAccessControl {
  snapshot(): RunAccessPolicySnapshot
  /** 修订号已变化时不执行 operation，由调用方重新授权。 */
  admit<T>(revision: number, operation: () => Promise<T>): Promise<{ accepted: true; value: T } | { accepted: false }>
}

/** 会话偏好更新时，与偏好在同一事务保存的当前 Run 权限；不能由 HTTP 或模型指定。 */
export interface SessionRunAccessPolicyUpdate {
  runId: string
  policy: RunAccessPolicy
}

/** 宿主保存偏好前取得执行期门禁；persist 成功后才发布内存权限，失败保留原策略。 */
export interface SessionPermissionRuntimePort {
  updateSessionPermission(
    sessionId: string,
    permissionMode: AccessMode | null,
    persist: (execution?: SessionRunAccessPolicyUpdate) => Promise<Session | null>,
  ): Promise<Session | null>
}
