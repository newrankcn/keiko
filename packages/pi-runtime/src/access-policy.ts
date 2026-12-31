import { resolveSessionPermissionMode, type AgentConfig, type RunAccessPolicy, type Session, type RunAccessControl, type RunAccessPolicySnapshot } from '@keiko/protocol'

/** 每次接管按当前会话偏好与 Agent 默认模式计算权限，不依赖旧 Run 配置。 */
export function resolveRunAccessPolicy(agent: AgentConfig, session: Session): RunAccessPolicy {
  return { version: 1, mode: resolveSessionPermissionMode(session, agent), rulesVersion: 'agent-access-modes-v1' }
}

/** 显式覆盖准入拒绝不终结待恢复的 Run。 */
export class ExplicitFullAccessDenied extends Error {
  readonly code = 'PERMISSION_DENIED'

  constructor() { super('当前会话显式设置为完全访问，账号缺少 chat:full_access 权限') }
}

/** 单会话执行期权限；所有发布和工具准入串行，异步准备不持有门禁。 */
export class SessionAccessState implements RunAccessControl {
  private current?: RunAccessPolicySnapshot
  private explicitFullOverride = false
  private tail: Promise<void> = Promise.resolve()

  /** 仅首次装配初始化；已发布的运行期切换不能被旧准备配置覆盖。 */
  initialize(policy: RunAccessPolicy, permissionMode?: Session['permissionMode']): RunAccessPolicySnapshot {
    if (!this.current) this.publish(policy, permissionMode)
    return this.snapshot()
  }

  /** 保存成功后发布；同为 Full 时也更新覆盖来源，但不增加工具策略修订号。 */
  publish(policy: RunAccessPolicy, permissionMode?: Session['permissionMode']): void {
    this.explicitFullOverride = permissionMode === 'full'
    if (this.current && JSON.stringify(this.current.policy) === JSON.stringify(policy)) return
    this.current = Object.freeze({ revision: (this.current?.revision ?? -1) + 1, policy: Object.freeze({ ...policy }) })
  }

  /** 正式接管前在会话门禁内复核显式覆盖，不把授权来源写入持久快照。 */
  assertExplicitFullAccessAllowed(allowed: boolean | undefined): void {
    if (allowed === false && this.explicitFullOverride) throw new ExplicitFullAccessDenied()
  }

  /** 返回稳定快照，已经开始的调用可继续持有旧快照直到退出。 */
  snapshot(): RunAccessPolicySnapshot {
    if (!this.current) throw new Error('Session access policy is not initialized')
    return this.current
  }

  /** 锁顺序固定为会话权限门禁 → 存储准入 → SQLite 事务。 */
  async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const preceding = this.tail
    let release!: () => void
    this.tail = new Promise<void>((resolve) => { release = resolve })
    await preceding
    try { return await operation() } finally { release() }
  }

  /** 只允许当前修订进入持久化执行边界，过时调用重新解析权限。 */
  admit<T>(revision: number, operation: () => Promise<T>): Promise<{ accepted: true; value: T } | { accepted: false }> {
    return this.exclusive<{ accepted: true; value: T } | { accepted: false }>(async () => this.snapshot().revision === revision
      ? { accepted: true, value: await operation() } : { accepted: false })
  }
}

/** 只为准备、执行器及权限更新保留状态；最后一个持有者退出即移除，不设置常驻会话缓存。 */
export class SessionAccessPolicies {
  private readonly entries = new Map<string, { state: SessionAccessState; references: number }>()

  /** 每个持有者必须在 finally 释放；执行器须等全部在途调用退出后才释放。 */
  retain(sessionId: string): { state: SessionAccessState; release: () => void } {
    let entry = this.entries.get(sessionId)
    if (!entry) {
      entry = { state: new SessionAccessState(), references: 0 }
      this.entries.set(sessionId, entry)
    }
    entry.references++
    const retained = entry
    let released = false
    return { state: retained.state, release: () => {
      if (released) return
      released = true
      if (--retained.references === 0) this.entries.delete(sessionId)
    } }
  }
}
