import {
  assertRunExecutionSessionBinding,
  matchesChannelExecutionSnapshot,
  isRunTerminalStatus,
  isRunCancelPending,
  requiresVaultApproval,
  type ChannelApprovalRequest,
  type ChannelApprovalResult,
  type Approval,
  type ChannelMessageStore,
  type SessionStore,
  type TaskRuntime,
} from '@keiko/protocol'
import type { ChannelManager } from './channel-manager.js'

/** 将渠道卡片决策接入既有审批事务；仅同账号、同 Peer 的原始任务发起人可操作。 */
export class ChannelApprovalService {
  constructor(
    private readonly sessions: SessionStore,
    private readonly messages: ChannelMessageStore,
    private readonly runtime: TaskRuntime,
    private readonly manager: Pick<ChannelManager, 'executeDeliveryTask' | 'resolveDeliveryAdapter' | 'isAccountAdmissionOpen'>,
    private readonly options: {
      now?: () => Date
      onDiagnostic?: (code: string) => void
    } = {},
  ) {}

  /** 复核归属及当前门禁后原子决策；秘密调用只能在控制台批准，渠道仍可拒绝。 */
  async decide(
    request: ChannelApprovalRequest,
    isCurrent: () => boolean,
  ): Promise<ChannelApprovalResult> {
    let result: ChannelApprovalResult = { status: 'unavailable' }
    await this.manager.executeDeliveryTask(request.channelType, request.accountId, async () => {
      const approval = await this.sessions.getApproval(request.approvalId)
      const record = approval ? await this.messages.getInboundByRunId(approval.runId) : null
      if (
        !approval || !record ||
        record.channelType !== request.channelType || record.accountId !== request.accountId ||
        record.peer.kind !== request.peer.kind || record.peer.id !== request.peer.id ||
        record.senderId !== request.senderId ||
        (request.decision !== 'approve' && request.decision !== 'reject')
      ) {
        result = { status: 'forbidden' }
        return
      }
      if (!(await this.manager.resolveDeliveryAdapter(record))) return
      if (!isCurrent()) return
      if (approval.status !== 'pending') {
        result = projectApprovalResult(approval)
        return
      }
      const run = await this.sessions.getRun(approval.runId)
      const session = run ? await this.sessions.getSession(run.sessionId) : null
      if (session) {
        try {
          await this.sessions.assertSessionUsable(session.id)
        } catch (error) {
          if ((error as { code?: string }).code === 'SESSION_EXPIRED') return
          throw error
        }
      }
      let sessionBindingMatches = false
      if (run && session) {
        try {
          assertRunExecutionSessionBinding(run.execution, session)
          sessionBindingMatches = true
        } catch {
          // 来源绑定损坏时不能批准，但不改变原审批记录。
        }
      }
      if (
        !run || !session || !sessionBindingMatches ||
        run.sessionId !== record.sessionId ||
        record.sessionKey !== session.sessionKey ||
        record.agentId !== session.agentId ||
        record.status !== 'processed' ||
        !matchesChannelExecutionSnapshot(run.execution, record) ||
        isRunTerminalStatus(run.status) ||
        isRunCancelPending(run)
      ) return
      const now = (this.options.now?.() ?? new Date()).toISOString()
      if (!isCurrent()) return
      if (Date.parse(approval.expiresAt) <= Date.parse(now)) {
        const expired = await this.sessions.expireApprovalAtomic(approval.id, now)
        result = expired && expired.status !== 'pending'
          ? projectApprovalResult(expired)
          : { status: 'unavailable' }
        return
      }
      // 卡片无法完整呈现秘密绑定上下文；旧卡片回调也不得绕过控制台审批。
      if (request.decision === 'approve' && requiresVaultApproval(approval.toolName, approval.argumentsSummary)) {
        result = {
          status: 'unavailable',
          approval: {
            id: approval.id,
            toolName: approval.toolName,
            argumentsSummary: approval.argumentsSummary,
            expiresAt: approval.expiresAt,
          },
        }
        return
      }
      try {
        const resolved = await this.sessions.resolveApprovalAtomic({
          approvalId: approval.id,
          decision: request.decision,
          resolvedAt: now,
          isCurrent: () => isCurrent() && this.manager.isAccountAdmissionOpen(request.channelType, request.accountId),
          event: {
            runId: approval.runId,
            seq: 0,
            type: 'approval.resolved',
            timestamp: now,
            data: { approvalId: approval.id, decision: request.decision },
          },
        })
        result = resolved && resolved.status !== 'pending'
          ? projectApprovalResult(resolved)
          : { status: 'unavailable' }
        if (resolved?.status === 'approved' || resolved?.status === 'rejected') {
          // 决策已落库即可回复卡片，避免等待恢复占用供应商的五秒回调窗口。
          void this.runtime.resume(approval.runId).catch(() => {
            this.options.onDiagnostic?.('CHANNEL_APPROVAL_RESUME_FAILED')
          })
        }
      } catch (error) {
        const code = (error as { code?: string } | null)?.code
        if (code !== 'APPROVAL_CONFLICT' && code !== 'APPROVAL_EXPIRED' && code !== 'SESSION_EXPIRED') throw error
        const current = await this.sessions.getApproval(approval.id)
        result = current && current.status !== 'pending'
          ? projectApprovalResult(current)
          : { status: 'unavailable' }
      }
    })
    return result
  }
}

/** 只向渠道投影卡片回溯所需的审批字段，不暴露 Run 或工具调用内部标识。 */
function projectApprovalResult(approval: Approval): ChannelApprovalResult {
  if (approval.status === 'pending') return { status: 'unavailable' }
  return {
    status: approval.status,
    approval: {
      id: approval.id,
      toolName: approval.toolName,
      argumentsSummary: approval.argumentsSummary,
      expiresAt: approval.expiresAt,
    },
    resolvedAt: approval.resolvedAt,
  }
}
