/**
 * 审批决定动作
 */
export type ApprovalDecision = 'approve' | 'reject'

/**
 * 审批记录状态；superseded 表示 Full 取代未决 Auto 审批，不代表人工批准。
 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled' | 'superseded'

/** 单次审批请求的访问模式、操作与目标；调用身份由关联的工具调用保证。 */
export interface AuthorizationRequest {
  /** 申请时的访问模式，不随当前配置变化。 */
  mode: 'auto' | 'full'
  action?: 'read' | 'write' | 'list' | 'search' | 'traverse' | 'execute'
  targets?: readonly string[]
}

/** 工具调用最终授权事实；用于恢复和审计，不替代真实工具结果。 */
export interface AuthorizationDecision {
  requestHash: string
  mode: 'auto' | 'full'
  action: 'allow' | 'deny' | 'ask'
  source: 'auto_mode' | 'full_mode' | 'tool_policy' | 'human_approval' | 'hard_constraint'
  reasons: readonly string[]
  rulesVersion?: string
  approvalId?: string
}

/**
 * 审批对外投影契约；Run 与工具身份来自关联调用，审批持久化只保存调用关联和决定事实。
 */
export interface Approval {
  /** 审批唯一标识 */
  id: string
  /** 所属 Run 标识 */
  runId: string
  /** 关联的具体工具调用标识 */
  toolCallId: string
  /** 工具名称 */
  toolName: string
  /** 工具版本 */
  toolVersion: string
  /** 规范化参数展示；Vault 写调用保留完整业务参数，秘密绑定保留完整脱敏参数与引用，其余调用使用限长摘要。 */
  argumentsSummary: string
  /** 当前审批状态 */
  status: ApprovalStatus
  /** 申请时间（ISO 8601） */
  createdAt: string
  /** 过期时间（ISO 8601） */
  expiresAt: string
  /** 处理完成时间（若已决） */
  resolvedAt?: string | null
  /** 决断结果（approve / reject） */
  decision?: ApprovalDecision | null
  /** 审批申请时的访问模式，以及适用的操作与目标。 */
  authorizationRequest: AuthorizationRequest
}
