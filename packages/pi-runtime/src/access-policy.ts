import { resolveSessionPermissionMode, type AgentConfig, type RunAccessPolicy, type Session, type RunAccessControl, type RunAccessPolicySnapshot } from '@keiko/protocol'

/** 每次接管按当前会话偏好与 Agent 默认模式计算权限，不依赖旧 Run 配置。 */
export function resolveRunAccessPolicy(agent: AgentConfig, session: Session): RunAccessPolicy {
  return { version: 1, mode: resolveSessionPermissionMode(session, agent), rulesVersion: 'agent-access-modes-v1' }
}

/** 单会话执行期权限；所有发布和工具准入串行，异步准备不持有门禁。 */
export class SessionAccessState implements RunAccessControl {
  private current?: RunAccessPolicySnapshot
  private tail: Promise<void> = Promise.resolve()

  /** 仅首次装配初始化；已发布的运行期切换不能被旧准备配置覆盖。 */
  initialize(policy: RunAccessPolicy): RunAccessPolicySnapshot {
    if (!this.current) this.publish(policy)
    return this.snapshot()
  }

  /** 首次初始化以外，仅在门禁内且持久化成功后发布；相同有效策略不增加修订号。 */
  publish(policy: RunAccessPolicy): void {
    if (this.current && JSON.stringify(this.current.policy) === JSON.stringify(policy)) return
    this.current = Object.freeze({ revision: (this.current?.revision ?? -1) + 1, policy: Object.freeze({ ...policy }) })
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
