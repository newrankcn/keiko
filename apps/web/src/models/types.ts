import type {
  Session,
  UpdateSessionInput,
  Run,
  RunStatus,
  RunHandle,
  Message,
  Approval,
  ApprovalDecision,
  ToolPolicyAction,
  RunEvent,
  ToolCall,
  Project,
  CreateProjectInput,
  UpdateProjectInput,
} from '@keiko/protocol/domain'
import type {
  AgentSummary,
  AgentListResponse,
  CreateSessionOptions,
  GatewayCapability,
  GatewayStatusResponse,
  SkillListResponse,
} from '@keiko/protocol/gateway'

export type {
  Session,
  UpdateSessionInput,
  Run,
  RunStatus,
  RunHandle,
  Message,
  Approval,
  ApprovalDecision,
  ToolPolicyAction,
  RunEvent,
  ToolCall,
  Project,
  CreateProjectInput,
  UpdateProjectInput,
  AgentSummary,
  AgentListResponse,
  CreateSessionOptions,
  GatewayCapability,
  GatewayStatusResponse,
  SkillListResponse,
}

/**
 * 前端展示用的工具调用状态
 */
export interface ToolCallViewItem {
  id: string
  /** Code Mode 父步骤；只用于展示可信执行事件的分组。 */
  parentToolCallId?: string
  toolName: string
  arguments: unknown
  argumentsSummary?: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'waiting_approval' | 'waiting_input'
  startedAt: string
  finishedAt?: string
  durationMs?: number
  result?: unknown
  error?: string
}

/**
 * 实时推理输出状态
 */
export interface LiveGenerationState {
  runId: string
  accumulatedText: string
  toolCalls: ToolCallViewItem[]
  pendingApproval?: Approval | null
}
