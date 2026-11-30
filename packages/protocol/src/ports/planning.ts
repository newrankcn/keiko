import type {
  SessionPlanDocument, SessionPlanMutationResult, SessionPlanSummary, WriteSessionPlanInput,
} from '../domain/planning.js'

/** 文件队列内复核当前 Run、取消和截止时间；写入身份仅由运行时提供。 */
export interface PlanOperationGuard {
  validate(): Promise<void>
  signal: AbortSignal
  deadline: string
  maxOutputBytes: number
}

/** 计划归属宿主 Session；参数只接受稳定 ID，绝不接受模型提供的路径或文件名。 */
export interface SessionPlanPort {
  list(sessionId: string, guard?: PlanOperationGuard): Promise<SessionPlanSummary[]>
  get(sessionId: string, planId: string, guard?: PlanOperationGuard): Promise<SessionPlanDocument>
  /** operationId 从正式 Run 和工具调用导出；同一创建调用重入不得产生第二份文件。 */
  write(sessionId: string, input: WriteSessionPlanInput, operationId: string, guard: PlanOperationGuard): Promise<SessionPlanMutationResult>
}
