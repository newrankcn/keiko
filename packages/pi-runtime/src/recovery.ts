import crypto from 'node:crypto'
import {
  assertRunExecutionSessionBinding,
  AUTOMATION_RUN_BLOCKED,
  AUTOMATION_RUN_TIMEOUT,
  isRunTerminalStatus,
  matchesChannelExecutionSnapshot,
  isRunCancelPending,
  getRunCancelReason,
  QUESTION_TOOL_NAME,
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
import { formatErrorDetails, reportRunFailure } from './diagnostics.js'
import { CODEMODE_TOOL_NAME } from './codemode.js'
import { ApprovalExpiryScheduler } from './approval-expiry-scheduler.js'
import { committedAutomationBlock } from './automation-run.js'

/** 启动扫描结果；各数组记录本次实际执行的恢复决策。 */
export interface PiRecoveryReport {
  recoveredCount: number
  /** 已纳入自动接续队列的普通 Run；后台执行结果仍以 Run 终态为准。 */
  resumedRuns: string[]
  /** 重启后保持 waiting_approval（未过期且当前为 Auto 模式）的 Run。 */
  preservedWaitingApprovalRuns: string[]
  /** 重启后保持 waiting_input（仍有待答提问）的 Run。 */
  preservedWaitingInputRuns: string[]
  failedUnknownRuns: string[]
  expiredApprovals: string[]
  resumedApprovalRuns: string[]
  /** 保守中止的未完成脚本；已完成子调用仍保留审计，不重放代码。 */
  interruptedCodemodeRuns: string[]
  /** 单条恢复发生未预期异常被隔离的 Run，不阻断其他会话恢复。 */
  failedRecoveryRuns: Array<{ readonly runId: string; readonly errorCode: string }>
}

/** 同步对账阶段的产出：含本次恢复报告与待业务就绪后异步派发的 Run 列表。 */
export interface PreparedStartupRecovery {
  readonly report: PiRecoveryReport
  readonly resumeQueue: readonly string[]
}

/** 恢复优先级：先接续原执行中与人工决策后的任务，再接续其余中断/排队任务。 */
function recoveryPriority(status: Run['status']): number {
  if (status === 'running') return 0
  if (status === 'waiting_approval' || status === 'waiting_input') return 1
  if (status === 'interrupted') return 2
  return 3
}

/** 启动时按当前访问模式接续安全检查点；仍需审批或提问时零损耗保留等待态，未知副作用禁止重放。 */
export class PiRecoveryService {
  private stopped = false
  private startupSignal?: AbortSignal
  private readonly approvalExpiry: ApprovalExpiryScheduler
  private readonly dispatchTasks = new Set<Promise<void>>()

  constructor(
    private readonly store: SessionStore,
    private readonly runtime: TaskRuntime,
    private readonly agents: AgentCatalog,
    private readonly tools: PiToolRuntime,
    private readonly channelMessages?: ChannelMessageStore,
    /** 启动恢复也报告已提交的失败事实；回调只用于宿主诊断，不参与状态决策。 */
    private readonly onDiagnostic?: (diagnostic: RunFailureDiagnostic) => void,
    private readonly now: () => number = () => Date.now(),
    /** 启动恢复遇到自动化 Run 前由宿主复核规则状态与授权；返回拒绝时阻断自动接续。 */
    private readonly automationRecoveryGuard?: (run: Run) => Promise<{ allowResume: boolean; errorReason?: string; errorDetails?: string }>,
  ) {
    this.approvalExpiry = new ApprovalExpiryScheduler(
      ({ runId, approvalId }) => this.handleScheduledApprovalExpiry(runId, approvalId),
      this.now,
    )
  }

  /**
   * 一步式启动恢复（先轻量对账，再等待全部待恢复 Run 完成接管交接）。
   * 适合单元测试或嵌入式宿主；Gateway 启动优先分两阶段调用，避免恢复阻塞 businessReady。
   */
  async performStartupRecovery(signal?: AbortSignal): Promise<PiRecoveryReport> {
    const prepared = await this.prepareStartupRecovery(signal)
    await this.dispatchStartupResumes(prepared.resumeQueue, signal)
    return prepared.report
  }

  /**
   * 阶段一（同步轻量对账）：在业务入口开放前快速完成终态收口、过期审批处理、等待态保留与状态归一化。
   * 单条 Run 发生非取消异常会被隔离记录，绝不中断后续会话恢复。
   */
  async prepareStartupRecovery(signal?: AbortSignal): Promise<PreparedStartupRecovery> {
    this.startupSignal = signal
    const report: PiRecoveryReport = {
      recoveredCount: 0,
      resumedRuns: [],
      preservedWaitingApprovalRuns: [],
      preservedWaitingInputRuns: [],
      failedUnknownRuns: [],
      expiredApprovals: [],
      resumedApprovalRuns: [],
      interruptedCodemodeRuns: [],
      failedRecoveryRuns: [],
    }
    const resumeQueue: string[] = []
    const activeRuns = [...await this.store.listActiveRuns()].sort((a, b) => {
      const priorityDiff = recoveryPriority(a.status) - recoveryPriority(b.status)
      if (priorityDiff !== 0) return priorityDiff
      return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id)
    })
    await this.reconcileRuns(activeRuns, report, resumeQueue)
    return { report, resumeQueue }
  }

  /**
   * 阶段二（受控派发接续）：在业务就绪后逐条唤起待恢复 Run（实际并发仍由 RunConcurrencyGate 限流）。
   * 单条接续失败独立上报诊断，不影响其余排队 Run。
   */
  async dispatchStartupResumes(resumeQueue: readonly string[], signal?: AbortSignal): Promise<void> {
    this.startupSignal = signal ?? this.startupSignal
    const task = (async () => {
      for (const runId of resumeQueue) {
        if (this.stopped || this.startupSignal?.aborted) return
        try {
          await this.runtime.resume(runId)
        } catch (error: unknown) {
          if (this.stopped || this.startupSignal?.aborted) return
          const code = (error as { code?: string } | null)?.code ?? 'RECOVERY_RESUME_FAILED'
          if (code === 'RUN_TERMINAL' || code === 'RUNTIME_STOPPED') continue
          const run = await this.store.getRun(runId).catch(() => null)
          reportRunFailure(this.onDiagnostic, {
            type: 'run.error',
            runId,
            sessionId: run?.sessionId ?? '',
            agentId: run?.agentId,
            modelTurns: run?.modelTurns,
            errorReason: code,
            errorDetails: formatErrorDetails(error),
          })
        }
      }
    })()
    this.dispatchTasks.add(task)
    try {
      await task
    } finally {
      this.dispatchTasks.delete(task)
    }
  }

  /** 允许在未退出的进程中重置恢复服务（例如在线更新下载失败回退后原地恢复挂起会话）。 */
  reset(): void {
    this.stopped = false
    this.startupSignal = undefined
    this.approvalExpiry.reset()
  }

  /** 取消指定审批的到期定时器（审批被提前决策或取消时可调用）。 */
  cancelScheduledApprovalExpiry(approvalId: string): void {
    this.approvalExpiry.cancel(approvalId)
  }

  /** 当前已登记的审批到期定时器数量（供确定性测试核验）。 */
  get scheduledApprovalExpiryCount(): number {
    return this.approvalExpiry.size
  }

  /** 关闭后不再发起新的启动恢复并清理审批到期定时器；正在执行的派发由 stop 等待。 */
  beginDrain(): void {
    this.stopped = true
    this.approvalExpiry.stop()
  }

  /** 停止恢复准入、清理审批定时器并等待在途派发任务收口。 */
  async stop(): Promise<void> {
    this.beginDrain()
    await Promise.allSettled([...this.dispatchTasks])
  }

  private async reconcileRuns(
    runs: readonly Run[],
    report: PiRecoveryReport,
    resumeQueue: string[],
  ): Promise<void> {
    for (const run of runs) {
      if (this.stopped || this.startupSignal?.aborted) return
      report.recoveredCount++
      try {
        await this.reconcileSingleRun(run, report, resumeQueue)
      } catch (error: unknown) {
        if (this.stopped || this.startupSignal?.aborted) return
        const errorCode = (error as { code?: string } | null)?.code ?? 'RECOVERY_FAILED'
        report.failedRecoveryRuns.push({ runId: run.id, errorCode })
        reportRunFailure(this.onDiagnostic, {
          type: 'run.error',
          runId: run.id,
          sessionId: run.sessionId,
          agentId: run.agentId,
          modelTurns: run.modelTurns,
          errorReason: errorCode,
          errorDetails: formatErrorDetails(error),
        })
      }
    }
  }

  private async reconcileSingleRun(
    run: Run,
    report: PiRecoveryReport,
    resumeQueue: string[],
  ): Promise<void> {
    try {
      await this.store.assertSessionUsable(run.sessionId)
    } catch (error) {
      if ((error as { code?: string }).code !== 'SESSION_EXPIRED') throw error
      const latest = await this.store.getRun(run.id)
      if (latest) await this.cancel(latest)
      return
    }
    if (isRunCancelPending(run)) {
      await this.cancel(run)
      return
    }
    const reopened = await this.store.getRunReopen(run.id)
    const toolInvocations = await this.store.listToolInvocationsByRun(run.id, reopened?.seq)
    const currentCallIds = new Set(toolInvocations.map((tool) => tool.toolCallId))
    const currentApprovals = (await this.store.listApprovalsByRun(run.id))
      .filter((approval) => currentCallIds.has(approval.toolCallId))
    const dangerous = toolInvocations.find((tool) =>
      tool.result?.errorCode === 'TOOL_OUTCOME_UNKNOWN' || (tool.name !== CODEMODE_TOOL_NAME && tool.name !== QUESTION_TOOL_NAME && (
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
      return
    }
    const automation = run.execution.origin.kind === 'automation'
    const pendingApproval = currentApprovals.find((approval) => approval.status === 'pending')
    if (automation) {
      const blocker = committedAutomationBlock(toolInvocations)
      if (blocker !== undefined || pendingApproval || run.status === 'waiting_approval' || run.status === 'waiting_input') {
        await this.fail(run, AUTOMATION_RUN_BLOCKED, blocker || '旧执行正在等待人工操作，请更新规则后重新运行。')
        return
      }
    }
    // 先确认同库已知结果；父调用未完成整树收口时仍不能重跑脚本。
    if (toolInvocations.some((tool) => tool.name === CODEMODE_TOOL_NAME &&
        (!tool.result || tool.finishedAt === null || tool.result.errorCode === 'CODEMODE_INTERRUPTED'))) {
      await this.fail(run, 'CODEMODE_INTERRUPTED')
      report.interruptedCodemodeRuns.push(run.id)
      return
    }
    if (pendingApproval && this.now() >= Date.parse(pendingApproval.expiresAt)) {
      await this.store.expireApprovalAtomic(pendingApproval.id, new Date(this.now()).toISOString())
      await this.fail(run, 'APPROVAL_TIMEOUT')
      report.expiredApprovals.push(run.id)
      return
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
    const unboundExtensionCall = toolInvocations.some((tool) => !tool.result &&
      (tool.extensionProvider || tool.name.startsWith('extension/') || tool.name.startsWith('ext/')))
    if (!session || !agent || !executionMatches || unboundExtensionCall) {
      await this.fail(run, 'RUN_DEPENDENCY_CHANGED')
      report.failedUnknownRuns.push(run.id)
      return
    }
    if ((session.executionMode ?? 'host') !== (agent.executionMode ?? 'host')) {
      await this.fail(run, 'SANDBOX_EXECUTION_MODE_MISMATCH', '会话执行模式与智能体当前配置不一致，无法自动恢复。')
      report.failedRecoveryRuns.push({ runId: run.id, errorCode: 'SANDBOX_EXECUTION_MODE_MISMATCH' })
      return
    }
    const deadline = automation ? await this.store.getAutomationRunDeadline?.(run.id, run.agentId) ?? null : null
    const messages = await this.loadRunMessages(run.id)
    const lastMessage = messages.at(-1)
    if (
      lastMessage?.runId === run.id &&
      (!reopened || lastMessage.createdAt >= reopened.timestamp) &&
      lastMessage.role === 'assistant' &&
      (!lastMessage.toolCalls || lastMessage.toolCalls.length === 0) &&
      (deadline === null || Date.parse(lastMessage.createdAt) < deadline)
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
      return
    }

    if (automation) {
      const verdict = await this.automationRecoveryGuard?.(run)
      if (verdict && !verdict.allowResume) {
        await this.fail(run, verdict.errorReason ?? 'RUN_DEPENDENCY_CHANGED', verdict.errorDetails)
        report.failedUnknownRuns.push(run.id)
        return
      }
      if (deadline !== null && this.now() >= deadline) {
        await this.fail(run, AUTOMATION_RUN_TIMEOUT, '本次自动化执行已达到 30 分钟上限。')
        return
      }
      if (deadline === null && (run.status !== 'pending' || run.modelTurns > 0 || toolInvocations.length > 0)) {
        await this.fail(run, 'RUN_DEPENDENCY_CHANGED', '无法确认原自动化实际启动时间，未重新发放执行预算。')
        return
      }
    }

    if (run.status === 'waiting_input') {
      const pendingQuestion = await this.store.getPendingQuestionByRun(run.id)
      if (pendingQuestion) {
        // 问题仍待用户答复：零损耗保持 waiting_input，不拉起空 Pi Session，回答后由接口唤醒。
        report.preservedWaitingInputRuns.push(run.id)
        return
      }
      const questionCall = toolInvocations.findLast((tool) => tool.name === QUESTION_TOOL_NAME && !tool.parentToolCallId && !tool.result)
      const question = questionCall ? await this.store.getQuestionByToolCall(run.id, questionCall.toolCallId) : null
      if (question?.status === 'cancelled') {
        await this.cancel(run)
        return
      }
      // 问题已回答/跳过但进程尚未完成结果投影：排入接续队列补齐工具结果继续推理。
      resumeQueue.push(run.id)
      report.resumedRuns.push(run.id)
      return
    }

    if (run.status === 'waiting_approval') {
      const approvals = currentApprovals
      const pending = approvals.find((approval) => approval.status === 'pending')
      const approved = approvals.find((approval) => approval.status === 'approved')
      const rejected = approvals.find((approval) => approval.status === 'rejected')
      const cancelled = approvals.find((approval) => approval.status === 'cancelled')
      const expired = approvals.find((approval) => approval.status === 'expired')
      const superseded = approvals.find((approval) => approval.status === 'superseded' &&
        !requiresVaultApproval(approval.toolName, approval.argumentsSummary))
      const invalidVaultApproval = approvals.find((approval) => approval.status === 'superseded' &&
        requiresVaultApproval(approval.toolName, approval.argumentsSummary))
      if (pending && this.now() >= Date.parse(pending.expiresAt)) {
        await this.store.expireApprovalAtomic(pending.id, new Date(this.now()).toISOString())
        await this.fail(run, 'APPROVAL_TIMEOUT')
        report.expiredApprovals.push(run.id)
      } else if (((approved || rejected || superseded) && !pending) ||
          (pending && accessPolicy?.mode === 'full' &&
            !requiresVaultApproval(pending.toolName, pending.argumentsSummary))) {
        resumeQueue.push(run.id)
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
      } else if (expired && !pending) {
        await this.fail(run, 'APPROVAL_TIMEOUT')
        report.expiredApprovals.push(run.id)
      } else if (pending) {
        // 审批仍待决且未过期：保持 waiting_approval，挂接轻量到期定时器自动收口。
        this.approvalExpiry.schedule(run.id, pending.id, pending.expiresAt)
        report.preservedWaitingApprovalRuns.push(run.id)
      }
      return
    }

    // 检查是否存在未收口的待答提问（例如旧进程在写入 question 后异常停机被标为 interrupted）。
    const danglingPendingQuestion = await this.store.getPendingQuestionByRun(run.id)
    if (danglingPendingQuestion) {
      const restored = await this.store.transitionRunStatus({
        runId: run.id,
        fromStatuses: [run.status],
        toStatus: 'waiting_input',
      })
      if (restored) {
        report.preservedWaitingInputRuns.push(run.id)
        return
      }
    }

    // 检查是否存在未过期的待审批记录（兼容旧版本停机时曾将 waiting_approval 误标为 interrupted）。
    if (pendingApproval) {
      if (accessPolicy?.mode === 'full' && !requiresVaultApproval(pendingApproval.toolName, pendingApproval.argumentsSummary)) {
        resumeQueue.push(run.id)
        report.resumedApprovalRuns.push(run.id)
        return
      }
      const restored = await this.store.transitionRunStatus({
        runId: run.id,
        fromStatuses: [run.status],
        toStatus: 'waiting_approval',
      })
      if (restored) {
        this.approvalExpiry.schedule(run.id, pendingApproval.id, pendingApproval.expiresAt)
        report.preservedWaitingApprovalRuns.push(run.id)
        return
      }
    }

    // 归一化旧进程状态为 pending 后立即排入接续队列；不发布要求人工恢复的临时中断事件，
    // 并发槽满载排队期间前端也自然展示排队恢复态，而非误导性的“已中断”。
    const normalized = run.status === 'pending'
      ? true
      : await this.store.transitionRunStatus({
          runId: run.id,
          fromStatuses: [run.status],
          toStatus: 'pending',
        })
    if (!normalized) return
    resumeQueue.push(run.id)
    report.resumedRuns.push(run.id)
  }

  /** 重启后保持在 waiting_approval 的审批自然到期时，原子收口审批与对应 Run。 */
  private async handleScheduledApprovalExpiry(runId: string, approvalId: string): Promise<void> {
    if (this.stopped) return
    const approval = await this.store.getApproval(approvalId)
    if (!approval) return
    if (approval.status === 'pending') {
      if (this.now() < Date.parse(approval.expiresAt)) {
        this.approvalExpiry.schedule(runId, approvalId, approval.expiresAt)
        return
      }
      const expired = await this.store.expireApprovalAtomic(approvalId, new Date(this.now()).toISOString())
      if (expired?.status !== 'expired') return
    } else if (approval.status !== 'expired') {
      return
    }
    const run = await this.store.getRun(runId)
    if (!run || isRunTerminalStatus(run.status) || isRunCancelPending(run)) return
    if (run.status !== 'waiting_approval') return
    await this.fail(run, 'APPROVAL_TIMEOUT')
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
        invocation.name !== QUESTION_TOOL_NAME &&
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
