import type { FastifyInstance, FastifyRequest } from 'fastify'
import { VAULT_WRITE_TOOL_NAMES, parseSecretBindingApprovalSummary, parseVaultWriteApprovalSummary } from '@keiko/protocol'
import type { Approval, ApprovalDecision, SessionStore, TaskRuntime, VaultApprovalInput } from '@keiko/protocol'
import type { VaultService } from '../../../infrastructure/vault-service.js'

/** 注册工具审批决策端点，并在决策持久化后唤醒对应 Run。 */
export function registerApprovalRoutes(
  app: FastifyInstance,
  dependencies: {
    store: SessionStore
    runtime: TaskRuntime
    vault?: VaultService
    onApprovalResolved?: (approvalId: string) => void
    automations?: import('../../../infrastructure/automations/automation-service.js').AutomationService
  },
): void {
  const { store, runtime, vault, onApprovalResolved, automations } = dependencies
  const decisionChains = new Map<string, Promise<unknown>>()

  /** 同一审批的读取、输入暂存与决策串行执行，后到请求不能覆盖已批准请求的输入。 */
  const serializeDecision = async <T>(approvalId: string, operation: () => Promise<T>): Promise<T> => {
    const previous = decisionChains.get(approvalId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    decisionChains.set(approvalId, current)
    try {
      return await current
    } finally {
      if (decisionChains.get(approvalId) === current) decisionChains.delete(approvalId)
    }
  }

  app.post('/v1/approvals/:approvalId/decision', { config: { requiredPermission: 'chat:approve' } }, async (request: FastifyRequest) => {
    const { approvalId } = request.params as { approvalId: string }
    return serializeDecision(approvalId, async () => {
      const body = request.body as { decision: ApprovalDecision; vault?: VaultApprovalInput }
      if (!body || (body.decision !== 'approve' && body.decision !== 'reject')) {
        const err = new Error('decision must be "approve" or "reject"')
        ;(err as Error & { code: string }).code = 'INVALID_ARGUMENTS'
        throw err
      }

      const approval = await store.getApproval(approvalId)
      if (!approval) {
        const err = new Error(`Approval not found: ${approvalId}`)
        ;(err as Error & { code: string }).code = 'APPROVAL_NOT_FOUND'
        throw err
      }
      const securityInput = parseVaultApprovalInput(body.vault)
      const run = await store.getRun(approval.runId)
      if (run) {
        await store.assertSessionUsable(run.sessionId)
        if (body.decision === 'approve' && run.execution.origin.kind === 'automation' && automations) {
          const verdict = await automations.verifyRunResumeEligibility(run)
          if (!verdict.allowResume) {
            throw Object.assign(new Error(verdict.errorDetails ?? '自动化规则当前不允许批准继续执行'), {
              code: verdict.errorReason ?? 'AUTOMATION_STATE_CONFLICT',
            })
          }
        }
      }

      if (
        approval.status === 'expired' ||
        (approval.status === 'pending' && Date.now() >= new Date(approval.expiresAt).getTime())
      ) {
        if (approval.status === 'pending') {
          await store.expireApprovalAtomic(approval.id, new Date().toISOString())
        }
        vault?.discardApprovalInput(approvalId)
        const err = new Error(`Approval ${approvalId} has expired`)
        ;(err as Error & { code: string }).code = 'APPROVAL_EXPIRED'
        throw err
      }

      if (securityInput && !requiresVaultApprovalInput(approval)) throw invalidApprovalInput()
      if (body.decision === 'approve' && approval.status === 'pending' &&
          ((approval.argumentsSummary.startsWith('secretBindings:') &&
            !parseSecretBindingApprovalSummary(approval.argumentsSummary)) ||
           ((VAULT_WRITE_TOOL_NAMES as readonly string[]).includes(approval.toolName) &&
            !parseVaultWriteApprovalSummary(approval.toolName, approval.argumentsSummary)))) {
        throw Object.assign(new Error('Vault approval parameters are incomplete; reject this request and submit a new tool call'), {
          code: 'APPROVAL_CONTEXT_CHANGED',
        })
      }
      let stagedSecurityInput = false
      if (body.decision === 'approve' && approval.status === 'pending' && securityInput && vault) {
        vault.stageApprovalInput(approvalId, approval.runId, securityInput)
        stagedSecurityInput = true
      }

      const now = new Date().toISOString()
      let resolved
      try {
        resolved = await store.resolveApprovalAtomic({
          approvalId,
          decision: body.decision,
          resolvedAt: now,
          event: {
            runId: approval.runId,
            seq: 0,
            type: 'approval.resolved',
            timestamp: now,
            data: { approvalId, decision: body.decision },
          },
        })
      } catch (error) {
        if (stagedSecurityInput) vault?.discardApprovalInput(approvalId)
        throw error
      }
      if (body.decision === 'reject') vault?.discardApprovalInput(approvalId)
      onApprovalResolved?.(approvalId)

      runtime.resume(approval.runId)
        .then(() => runtime.waitForExecution(approval.runId))
        .catch((err) => {
          app.log.warn({ err }, `Failed to resume run ${approval.runId} after approval decision`)
        }).finally(() => {
          if (stagedSecurityInput) vault?.discardApprovalInput(approvalId)
        })

      return { approval: resolved }
    })
  })
}

function requiresVaultApprovalInput(approval: Approval): boolean {
  return (VAULT_WRITE_TOOL_NAMES as readonly string[]).includes(approval.toolName) ||
    approval.argumentsSummary.startsWith('secretBindings:')
}

/** 安全输入仅允许字符串字段，不能随审批事件、问题答案或日志持久化。 */
function parseVaultApprovalInput(value: unknown): VaultApprovalInput | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidApprovalInput()
  const input = value as Record<string, unknown>
  if (Object.keys(input).some((key) => key !== 'password' && key !== 'value') ||
    (input.password !== undefined && (typeof input.password !== 'string' || input.password.length > 1024)) ||
    (input.value !== undefined && (typeof input.value !== 'string' || Buffer.byteLength(input.value) > 65536))) {
    throw invalidApprovalInput()
  }
  return { password: input.password as string | undefined, value: input.value as string | undefined }
}

function invalidApprovalInput(): Error {
  return Object.assign(new Error('Vault approval input is invalid'), { code: 'INVALID_ARGUMENTS' })
}
