import crypto from 'node:crypto'
import {
  assertRunExecutionSessionBinding,
  matchesChannelExecutionSnapshot,
  isRunCancelPending,
  getRunCancelReason,
  requiresVaultApproval,
} from '@keiko/protocol'
import type {
  AgentCatalog,
  ChannelMessageStore,
  Message,
  Run,
  RunFailureDiagnostic,
  Session,
  SessionStore,
  TaskRuntime,
  ToolResult,
} from '@keiko/protocol'
import type { PiToolRuntime } from './tool-runtime.js'
import { resolveRunAccessPolicy } from './access-policy.js'
import { reportRunFailure } from './diagnostics.js'
import { CODEMODE_TOOL_NAME } from './codemode.js'

/** 启动扫描结果；各数组记录本次实际执行的恢复决策。 */
export interface PiRecoveryReport {
  recoveredCount: number
  /** 已发起自动接续的普通 Run；后台执行结果仍以 Run 终态为准。 */
  resumedRuns: string[]
  failedUnknownRuns: string[]
  expiredApprovals: string[]
  resumedApprovalRuns: string[]
  /** 保守中止的未完成脚本；已完成子调用仍保留审计，不重放代码。 */
  interruptedCodemodeRuns: string[]
}

/** 启动时按当前访问模式接续安全检查点；仍需审批时继续等待，未知副作用禁止重放。 */
export class PiRecoveryService {
  private stopped = false
  private startupSignal?: AbortSignal
  constructor(
    private readonly store: SessionStore,
    private readonly runtime: TaskRuntime,
    private readonly agents: AgentCatalog,
    private readonly tools: PiToolRuntime,
    private readonly channelMessages?: ChannelMessageStore,
    /** 启动恢复也报告已提交的失败事实；回调只用于宿主诊断，不参与状态决策。 */
    private readonly onDiagnostic?: (diagnostic: RunFailureDiagnostic) => void,
  ) {}

  /** 保留原工具事实与审批截止时间；启动取消后停止新接续，已进入的事实收口仍须等待完成。 */
  async performStartupRecovery(signal?: AbortSignal): Promise<PiRecoveryReport> {
    this.startupSignal = signal
    const report: PiRecoveryReport = { recoveredCount: 0, resumedRuns: [], failedUnknownRuns: [], expiredApprovals: [], resumedApprovalRuns: [], interruptedCodemodeRuns: [] }
    await this.recover(await this.store.listActiveRuns(), report)
    return report
  }

  /** 关闭后不再发起新的启动恢复；正在执行的扫描由应用所有者等待。 */
  beginDrain(): void { this.stopped = true }

  /** 仅关闭恢复准入，已接管的 Run 由 TaskRuntime 负责退出。 */
  async stop(): Promise<void> { this.beginDrain() }

  private async recover(runs: readonly Run[], report: PiRecoveryReport): Promise<void> {
    for (const run of runs) {
      if (this.stopped || this.startupSignal?.aborted) return
      report.recoveredCount++
      try {
        await this.store.assertSessionUsable(run.sessionId)
      } catch (error) {
        if ((error as { code?: string }).code !== 'SESSION_EXPIRED') throw error
        const latest = await this.store.getRun(run.id)
        if (latest) await this.cancel(latest)
        continue
      }
      if (isRunCancelPending(run)) {
        await this.cancel(run)
        continue
      }
      const reopened = await this.store.getRunReopen(run.id)
      const toolInvocations = await this.store.listToolInvocationsByRun(run.id, reopened?.seq)
      const currentCallIds = new Set(toolInvocations.map((tool) => tool.toolCallId))
      const currentApprovals = (await this.store.listApprovalsByRun(run.id))
        .filter((approval) => currentCallIds.has(approval.toolCallId))
      const dangerous = toolInvocations.find((tool) =>
        tool.result?.errorCode === 'TOOL_OUTCOME_UNKNOWN' || (tool.name !== CODEMODE_TOOL_NAME && (
          tool.status === 'running' ||
          tool.status === 'unknown'
        ) && (
          tool.mcpServerId !== null && tool.mcpServerId !== undefined ||
          (tool.effect ?? tool.extensionProvider?.effect ?? (tool.name.startsWith('extension/') ? undefined : this.tools.get(tool.name)?.definition.effect)) !== 'read'
        )),
      )
      if (dangerous) {
        await this.fail(
          run,
          'TOOL_OUTCOME_UNKNOWN',
          `重启恢复时检测到工具 ${dangerous.name} 处于未确认完成状态，已中止自动接续。`,
        )
        report.failedUnknownRuns.push(run.id)
        continue
      }
      // 先确认 同库已知结果；父调用未完成整树收口时仍不能重跑脚本。
      if (toolInvocations.some((tool) => tool.name === CODEMODE_TOOL_NAME &&
          (!tool.result || tool.finishedAt === null || tool.result.errorCode === 'CODEMODE_INTERRUPTED'))) {
        await this.fail(run, 'CODEMODE_INTERRUPTED')
        report.interruptedCodemodeRuns.push(run.id)
        continue
      }
      const pendingApproval = currentApprovals.find((approval) => approval.status === 'pending')
      if (pendingApproval && Date.now() >= Date.parse(pendingApproval.expiresAt)) {
        const code = 'APPROVAL_TIMEOUT'
        if (pendingApproval) await this.store.expireApprovalAtomic(pendingApproval.id, new Date().toISOString())
        await this.fail(run, code); continue
      }
      const session = await this.store.getSession(run.sessionId)
      const agent = session ? this.agents.get(session.agentId) : undefined
      const accessPolicy = agent && session ? resolveRunAccessPolicy(agent, session) : undefined
      let executionMatches = false
      if (session) {
        try {
          assertRunExecutionSessionBinding(run.execution, session)
          await this.assertExecutionSource(run.execution, run, session)
          executionMatches = true
        } catch (error: unknown) {
          const code = (error as { code?: unknown } | null)?.code
          if (code !== 'INVALID_ARGUMENTS' && code !== 'CHANNEL_ROUTE_INVALID') throw error
        }
      }
      // 恢复只使用已完成结果，未完成的扩展调用保留原代际归属。
      const retiredToolPending = toolInvocations.some((tool) => (tool.name.startsWith('extension/') || tool.name.startsWith('ext/')) && !tool.result)
      if (!session || !agent || !executionMatches || retiredToolPending) {
        await this.fail(run, 'RUN_DEPENDENCY_CHANGED')
        report.failedUnknownRuns.push(run.id)
        continue
      }

      const messages = await this.loadRunMessages(run.id)
      const lastMessage = messages.at(-1)
      if (
        lastMessage?.runId === run.id &&
        (!reopened || lastMessage.createdAt >= reopened.timestamp) &&
        lastMessage.role === 'assistant' &&
        (!lastMessage.toolCalls || lastMessage.toolCalls.length === 0)
      ) {
        const result = lastMessage.content.trim()
        if (!result) {
          await this.fail(run, 'MODEL_EMPTY_RESPONSE')
        } else {
          await this.store.transitionRunStatus({
            runId: run.id,
            fromStatuses: [run.status],
            toStatus: 'completed',
            event: {
              runId: run.id,
              seq: 0,
              type: 'run.completed',
              timestamp: new Date().toISOString(),
              data: { result },
            },
          })
        }
        continue
      }
      if (run.status === 'waiting_approval') {
        const approvals = currentApprovals
        const pending = approvals.find((approval) => approval.status === 'pending')
        const approved = approvals.find((approval) => approval.status === 'approved')
        const rejected = approvals.find((approval) => approval.status === 'rejected')
        const cancelled = approvals.find((approval) => approval.status === 'cancelled')
        const superseded = approvals.find((approval) => approval.status === 'superseded' &&
          !requiresVaultApproval(approval.toolName, approval.argumentsSummary))
        const invalidVaultApproval = approvals.find((approval) => approval.status === 'superseded' &&
          requiresVaultApproval(approval.toolName, approval.argumentsSummary))
        if (pending && Date.now() >= Date.parse(pending.expiresAt)) {
          const errorCode = 'APPROVAL_TIMEOUT'
          if (pending) await this.store.expireApprovalAtomic(pending.id, new Date().toISOString())
          await this.fail(run, errorCode)
          report.expiredApprovals.push(run.id)
        } else if (((approved || rejected || superseded) && !pending) ||
            (pending && accessPolicy?.mode === 'full' &&
              !requiresVaultApproval(pending.toolName, pending.argumentsSummary))) {
          if (this.stopped || this.startupSignal?.aborted) return
          await this.runtime.resume(run.id)
          report.resumedApprovalRuns.push(run.id)
        } else if (invalidVaultApproval && !pending) {
          await this.fail(run, 'APPROVAL_CONTEXT_CHANGED')
        } else if (cancelled && !pending) {
          const resolvedAt = cancelled.resolvedAt ?? new Date().toISOString()
          await this.store.transitionRunStatus({
            runId: run.id,
            fromStatuses: ['waiting_approval'],
            toStatus: 'cancelled',
            patch: { errorReason: getRunCancelReason(run) },
            event: {
              runId: run.id,
              seq: 0,
              type: 'run.cancelled',
              timestamp: resolvedAt,
              data: { reason: getRunCancelReason(run) },
            },
          })
        }
        continue
      }
      // 归一化旧进程状态后立即接续；不发布要求人工恢复的临时中断事件。
      const interrupted = await this.store.transitionRunStatus({
        runId: run.id,
        fromStatuses: [run.status],
        toStatus: 'interrupted',
      })
      if (!interrupted) continue
      if (this.stopped || this.startupSignal?.aborted) return
      await this.runtime.resume(run.id)
      report.resumedRuns.push(run.id)
    }
  }

  /** 恢复渠道 Run 前核对其持久接收事实；未安装来源端口时拒绝。 */
  private async assertExecutionSource(
    execution: Run['execution'],
    run: Run,
    session: Session,
  ): Promise<void> {
    // Web 续聊的身份由已送达输入恢复，外发目标失效不影响 Web 任务接续。
    if (execution.origin.kind !== 'channel') return
    if (!this.channelMessages) throw channelRouteError('Channel message store is unavailable')
    const inbound = await this.channelMessages.getInboundByRunId(run.id)
    if (
      !inbound ||
      !matchesChannelExecutionSnapshot(execution, inbound) ||
      inbound.runId !== run.id ||
      inbound.status !== 'processed' ||
      inbound.sessionId !== session.id ||
      inbound.sessionKey !== session.sessionKey ||
      inbound.agentId !== session.agentId
    ) {
      throw channelRouteError('Persisted channel source does not match Run and Session')
    }
  }

  /** 恢复失败只在原子终态提交成功后报告，避免竞争或迟到处理产生重复错误日志。 */
  private async fail(run: Run, errorReason: string, errorDetails?: string): Promise<void> {
    await this.store.cancelPendingApprovalsAtomic(run.id, new Date().toISOString())
    await this.reconcileDanglingToolInvocations(run, false, errorReason)
    const transitioned = await this.store.transitionRunStatus({
      runId: run.id,
      fromStatuses: [run.status],
      toStatus: 'failed',
      patch: { errorReason },
      taskGroupPauseReason: 'restarted',
      event: {
        runId: run.id,
        seq: 0,
        type: 'run.failed',
        timestamp: new Date().toISOString(),
        data: { errorReason, ...(errorDetails ? { errorDetails } : {}) },
      },
    })
    if (transitioned) {
      reportRunFailure(this.onDiagnostic, {
        type: 'run.failed',
        runId: run.id,
        sessionId: run.sessionId,
        agentId: run.agentId,
        modelTurns: run.modelTurns,
        errorReason,
        ...(errorDetails ? { errorDetails } : {}),
      })
    }
  }

  /** 进程在取消意图落库后退出时，恢复阶段只完成取消收口，不重新驱动 Pi。 */
  private async cancel(run: Run): Promise<void> {
    const cancelledAt = (await this.store.getRunCancelRequest(run.id))?.timestamp ?? new Date().toISOString()
    await this.store.cancelPendingApprovalsAtomic(run.id, cancelledAt)
    await this.reconcileDanglingToolInvocations(run, true)
    await this.store.transitionRunStatus({
      runId: run.id,
      fromStatuses: [run.status],
      toStatus: 'cancelled',
      patch: { errorReason: getRunCancelReason(run) },
      taskGroupPauseReason: 'restarted',
      event: {
        runId: run.id,
        seq: 0,
        type: 'run.cancelled',
        timestamp: cancelledAt,
        data: { reason: getRunCancelReason(run) },
      },
    })
  }

  /**
   * 失败恢复前为所有未收口工具补齐明确结果，避免 SQLite 与 Pi 上下文留下孤立调用。
   * 已进入物理执行阶段的非只读工具只能标记为 OUTCOME_UNKNOWN，禁止后续自动重放。
   */
  private async reconcileDanglingToolInvocations(run: Run, cancelled = false, errorReason = 'TOOL_SKIPPED'): Promise<void> {
    const now = new Date().toISOString()
    const reopened = await this.store.getRunReopen(run.id)
    for (const invocation of await this.store.listToolInvocationsByRun(run.id, reopened?.seq)) {
      if (invocation.result) continue
      const unknown =
        invocation.name !== CODEMODE_TOOL_NAME &&
        (invocation.status === 'running' || invocation.status === 'unknown') &&
        (
          invocation.mcpServerId !== null && invocation.mcpServerId !== undefined ||
          (invocation.effect ?? invocation.extensionProvider?.effect ?? (invocation.name.startsWith('extension/') ? undefined : this.tools.get(invocation.name)?.definition.effect)) !== 'read'
        )
      const errorCode = unknown ? 'TOOL_OUTCOME_UNKNOWN' : cancelled ? 'TOOL_CANCELLED'
        : invocation.name === CODEMODE_TOOL_NAME ? errorReason : 'TOOL_SKIPPED'
      const result: ToolResult = {
        toolCallId: invocation.toolCallId,
        status: 'failed',
        output: unknown
          ? 'TOOL_OUTCOME_UNKNOWN: physical outcome could not be confirmed during recovery'
          : `${errorCode}: task terminated during recovery (${run.id})`,
        errorCode,
        isTruncated: false,
        durationMs: 0,
      }
      await this.store.saveToolResultAtomic({
        runId: run.id,
        toolCallId: invocation.toolCallId,
        result,
        ...(invocation.parentToolCallId ? {} : { toolMessage: {
          id: `msg_${crypto.randomUUID().slice(0, 8)}`,
          sessionId: run.sessionId,
          runId: run.id,
          recordId: '0',
          role: 'tool',
          content: result.output,
          toolCallId: invocation.toolCallId,
          createdAt: now,
        } }),
        event: {
          runId: run.id,
          seq: 0,
          type: 'tool.finished',
          timestamp: now,
          data: {
            toolCallId: invocation.toolCallId,
            parentToolCallId: invocation.parentToolCallId ?? undefined,
            status: result.status,
            errorCode: result.errorCode,
          },
        },
      })
    }
  }

  /** 启动恢复仅核对本 Run 的提交正文，不装载会话中已压缩的其他轮次。 */
  private async loadRunMessages(runId: string): Promise<Message[]> {
    return [...await this.store.getMessagesByRun(runId)]
  }

}

function channelRouteError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'CHANNEL_ROUTE_INVALID' })
}
