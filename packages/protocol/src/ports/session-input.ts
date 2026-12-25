import type { SessionInputRecord } from '../domain/session-input.js'

/** 同一时间窗自动合并后的已认领输入；ref 指向承载最终 Run/引导来源的消息。 */
export interface ClaimedSessionInput {
  inputRef: string
  record: SessionInputRecord
}

/** Pi 与宿主持久输入协调器之间的控制端口；正式提交仍走 SessionStore 的原子消息事务。 */
export interface SessionInputRuntimePort {
  claimSteer(runId: string, inputRef: string, revision: number): Promise<ClaimedSessionInput>
  get(runId: string, inputRef: string): Promise<SessionInputRecord>
  /** 释放未交付的引导；图片准备失败可保留稳定原因供渠道回复。 */
  release(runId: string, inputRef: string, errorCode?: string): Promise<void>
  /** 准备阶段退出也可能解除占用；只唤醒，不在回调中访问存储。 */
  available(sessionId: string): void
  /** 执行器和全部投影退出后唤醒；优雅停机期间可释放未交付项而不暂停队列，不新建 Run。 */
  settled(sessionId: string, runId: string, options?: { readonly shutdown?: boolean }): Promise<void>
}
