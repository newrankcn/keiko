import type {
  AgentProfileDocument, AgentProfileKind, AgentProfileMutationResult, UpdateAgentProfileInput,
} from '../domain/profile.js'

/** 文件队列内复核受信来源、正式用户输入与 Run 生命周期。 */
export interface ProfileOperationGuard {
  validate(): Promise<void>
  signal: AbortSignal
  deadline: string
  maxOutputBytes: number
  /** 当前 Run 固化的工作区规则容量，与 Agent 档案共享总预算。 */
  workspaceInstructionsBytes: number
}

/** 宿主档案服务；所有操作限定当前 Agent，通用文件授权范围保持独立。 */
export interface AgentProfilePort {
  get(agentId: string, kind: AgentProfileKind, guard: ProfileOperationGuard): Promise<AgentProfileDocument>
  /** 完整正文必须基于最新 revision，冲突拒绝覆盖。 */
  update(agentId: string, input: UpdateAgentProfileInput, guard: ProfileOperationGuard): Promise<AgentProfileMutationResult>
}
