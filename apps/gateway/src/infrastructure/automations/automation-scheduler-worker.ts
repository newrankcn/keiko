import crypto from 'node:crypto'
import { createSessionId } from '@keiko/pi-runtime'
import {
  AUTOMATION_RUN_BLOCKED,
  buildAutomationSessionKey,
  EXECUTION_CAPACITY_FULL_CODE,
  isRunTerminalStatus,
  matchesAutomationRun,
  type AutomationLog,
  type Run,
  type RunExecutionSnapshot,
  type SessionStore,
  type TaskRuntime,
} from '@keiko/protocol'
import type { FileLogger } from '../file-logger.js'
import type { AutomationService } from './automation-service.js'
import type { AutomationStore } from './automation-store.js'

const SCAN_INTERVAL_MS = 1_000
const RECONCILE_INTERVAL_MS = 5_000
const DUE_BATCH_LIMIT = 32
const DISPATCH_BATCH_LIMIT = 16

export interface AutomationSchedulerWorkerOptions {
  readonly store: AutomationStore
  readonly service: AutomationService
  readonly sessionStore: SessionStore
  readonly runtime: TaskRuntime
  readonly isSessionExecutorActive: (sessionId: string) => Promise<boolean>
  readonly logger?: Pick<FileLogger, 'log'>
  readonly now?: () => number
  readonly scanIntervalMs?: number
  readonly reconcileIntervalMs?: number
}

/**
 * 自动化后台调度、有界派发与退出对账 Worker。
 * - 先受理后派发，所有数据库操作均为短事务；
 * - 通过预分配 session_id/run_id 与 Agent 库主键实现零新表跨库防重；
 * - 复用 RunConcurrencyGate，不让单个满载 Agent 阻塞其他有容量的 Agent。
 */
export class AutomationSchedulerWorker {
  private readonly now: () => number
  private readonly scanIntervalMs: number
  private readonly reconcileIntervalMs: number
  private schedulerReadyAtMs: number | null = null
  private draining = false
  private started = false
  private scanTimer?: NodeJS.Timeout
  private reconcileTimer?: NodeJS.Timeout
  private wakePending = false
  private activeCycle: Promise<void> | null = null

  constructor(private readonly options: AutomationSchedulerWorkerOptions) {
    this.now = options.now ?? (() => Date.now())
    this.scanIntervalMs = options.scanIntervalMs ?? SCAN_INTERVAL_MS
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS
  }

  /**
   * 启动恢复前接入对账门禁：
   * - 遇到历史全量备份恢复时，先将所有启用规则暂停并标记在途日志为 needs_review；
   * - 普通重启时逐条核对未收口日志，按预分配的 session_id/run_id 查 Agent 库主键防重与保守收口。
   */
  async reconcileOnStartup(fullBackupRestored = false): Promise<void> {
    const nowIso = new Date(this.now()).toISOString()
    if (fullBackupRestored) {
      const summary = this.options.store.pauseAllAfterFullBackupRestore(nowIso)
      this.options.logger?.log('info', 'Automation', 'Paused restored automations after full backup restore', summary)
      return
    }

    const activeLogs = this.options.store.listActiveLogs(undefined, 200)
    for (const log of activeLogs) {
      const auto = this.options.store.get(log.automationId)
      if (!auto) {
        this.options.store.settleLog(log.id, {
          status: 'needs_review',
          reasonCode: 'AUTOMATION_NOT_FOUND',
          finishedAt: nowIso,
        })
        continue
      }

      if (log.runId) {
        let persistedRun
        try {
          persistedRun = await this.options.sessionStore.getRun(log.runId, log.agentId)
        } catch {
          this.markNeedsReview(auto.id, log.id, 'RECONCILE_CONFLICT', '启动对账时所属智能体存储不可用，已暂停等待核对', nowIso)
          continue
        }
        if (persistedRun) {
          if (!matchesAutomationRun(log, persistedRun)) {
            this.markNeedsReview(auto.id, log.id, 'RECONCILE_CONFLICT', '启动对账发现日志与原 Run 不匹配', nowIso)
            continue
          }
          const sessionId = persistedRun.sessionId
          if (log.status === 'queued') {
            this.options.store.markLogRunning(log.id, sessionId, persistedRun.id, persistedRun.createdAt)
          }
          if (isRunTerminalStatus(persistedRun.status)) {
            // 旧进程已退出，确认 Agent Run 终态后可直接保守收口并释放执行位。
            await this.settleFromTerminalRun(log, persistedRun, persistedRun.updatedAt || nowIso)
          }
          continue
        }
        if (log.status === 'running') {
          this.markNeedsReview(auto.id, log.id, 'RECONCILE_CONFLICT', '启动对账未找到关联 Run 事实，已暂停等待核对', nowIso)
          continue
        }
      } else if (log.status === 'running') {
        this.markNeedsReview(auto.id, log.id, 'RECONCILE_CONFLICT', '运行中日志缺少 Run 引用，已暂停等待核对', nowIso)
      }
    }
  }

  /** 业务就绪后开放定时认领与后台派发。 */
  start(): void {
    if (this.started || this.draining) return
    this.started = true
    this.schedulerReadyAtMs = this.now()
    this.scanTimer = setInterval(() => { void this.runCycle(true, false) }, this.scanIntervalMs)
    this.scanTimer.unref?.()
    this.reconcileTimer = setInterval(() => { void this.runCycle(false, true) }, this.reconcileIntervalMs)
    this.reconcileTimer.unref?.()
    this.wake()
  }

  /** 外部事件唤醒（新建/启用/立即运行/执行器退出/并发槽释放）。 */
  wake(): void {
    if (this.draining || !this.started) return
    this.wakePending = true
    void this.runCycle(false, true)
  }

  /** 显式驱动一次完整扫描、派发与退出对账（便于可控时钟确定性测试）。 */
  async tick(): Promise<void> {
    if (this.schedulerReadyAtMs === null) {
      this.schedulerReadyAtMs = this.now()
    }
    await this.runCycle(true, true)
  }

  /** 停机或在线更新排空时第一时间封住新认领与新派发。 */
  beginDrain(): void {
    this.draining = true
    this.wakePending = false
    if (this.scanTimer) {
      clearInterval(this.scanTimer)
      this.scanTimer = undefined
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = undefined
    }
  }

  /** 在线维护/重启回滚后恢复定时认领与后台派发。 */
  resumeFromMaintenance(): void {
    this.draining = false
    this.started = false
    this.start()
  }

  /** 等待当前已启动的扫描/派发循环自然退出。 */
  async stop(): Promise<void> {
    this.beginDrain()
    if (this.activeCycle) {
      await this.activeCycle.catch(() => undefined)
    }
  }

  private async runCycle(scanDue: boolean, reconcileRunning: boolean): Promise<void> {
    if (this.draining) return
    if (this.activeCycle) {
      this.wakePending = true
      return this.activeCycle
    }
    const task = (async () => {
      try {
        if (reconcileRunning) {
          await this.reconcileRunningLogs()
        }
        if (scanDue && !this.draining && this.schedulerReadyAtMs !== null) {
          const claimed = this.options.store.claimDueSchedulesBatch(
            this.now(),
            this.schedulerReadyAtMs,
            DUE_BATCH_LIMIT,
          )
          if (claimed.queuedLogs.length > 0 || claimed.missedCount > 0 || claimed.skippedCount > 0) {
            this.options.service.emitChange({ reason: 'log_updated' })
          }
        }
        if (!this.draining) {
          await this.dispatchQueuedLogs()
        }
      } catch (error) {
        this.options.logger?.log('error', 'Automation', 'Automation scheduler cycle failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
    this.activeCycle = task
    try {
      await task
    } finally {
      if (this.activeCycle === task) this.activeCycle = null
      if (this.wakePending && !this.draining && this.started) {
        this.wakePending = false
        void this.runCycle(false, true)
      }
    }
  }

  private async dispatchQueuedLogs(): Promise<void> {
    const queuedLogs = this.options.store.listActiveLogs('queued', DISPATCH_BATCH_LIMIT)
    if (queuedLogs.length === 0) return

    const saturatedAgents = new Set<string>()
    for (const log of queuedLogs) {
      if (this.draining) return
      if (saturatedAgents.has(log.agentId)) continue
      const outcome = await this.dispatchSingleLog(log)
      if (outcome === 'capacity_full') {
        saturatedAgents.add(log.agentId)
      }
    }
  }

  private async dispatchSingleLog(log: AutomationLog): Promise<'dispatched' | 'capacity_full' | 'settled'> {
    const nowIso = new Date(this.now()).toISOString()
    const auto = this.options.store.get(log.automationId)
    if (!auto || auto.status === 'archived') {
      this.options.store.settleLog(log.id, {
        status: 'blocked',
        reasonCode: 'AUTOMATION_STATE_CONFLICT',
        finishedAt: nowIso,
      })
      this.options.service.emitChange({ automationId: log.automationId, logId: log.id, reason: 'log_updated', logStatus: 'blocked' })
      return 'settled'
    }

    // 实时复核创建者状态、权限（含 full Agent 的 chat:full_access）与 Agent/项目可用性。
    const verdict = await this.options.service.verifyCreatorEligibility(auto.createdBy, auto.agentId, auto.projectId)
    if (!verdict.eligible) {
      this.options.store.pauseBySystem(
        auto.id,
        verdict.statusReason ?? 'AUTH_REVOKED',
        verdict.statusMessage ?? null,
        nowIso,
      )
      this.options.store.settleLog(log.id, {
        status: 'blocked',
        reasonCode: verdict.reasonCode ?? 'AUTH_REVOKED',
        finishedAt: nowIso,
      })
      this.options.service.emitChange({ automationId: auto.id, logId: log.id, reason: 'status_changed', status: 'paused', statusReason: verdict.statusReason })
      return 'settled'
    }

    // reuse 模式下若原绑定会话已被删除，严禁自动补建新会话。
    if (auto.sessionMode === 'reuse' && (auto.statusReason === 'SESSION_DELETED' || auto.sessionId !== null)) {
      if (auto.statusReason === 'SESSION_DELETED') {
        this.options.store.settleLog(log.id, { status: 'blocked', reasonCode: 'SESSION_DELETED', finishedAt: nowIso })
        this.options.service.emitChange({ automationId: auto.id, logId: log.id, reason: 'log_updated', logStatus: 'blocked' })
        return 'settled'
      }
      if (auto.sessionId) {
        const existingSession = await this.options.sessionStore.getSession(auto.sessionId, auto.agentId).catch(() => null)
        if (!existingSession) {
          this.options.store.pauseBySystem(auto.id, 'SESSION_DELETED', '专属会话已被删除，请新建规则', nowIso)
          this.options.store.settleLog(log.id, { status: 'blocked', reasonCode: 'SESSION_DELETED', finishedAt: nowIso })
          this.options.service.emitChange({ automationId: auto.id, logId: log.id, reason: 'status_changed', status: 'paused', statusReason: 'SESSION_DELETED' })
          return 'settled'
        }
      }
    }

    // 若上次崩溃前已预分配 runId 且 Agent 库已创建，直接回填并转入对账，不重复建 Run。
    if (log.runId) {
      const existingRun = await this.options.sessionStore.getRun(log.runId, auto.agentId)
      if (existingRun) {
        if (!matchesAutomationRun(log, existingRun)) {
          this.markNeedsReview(auto.id, log.id, 'RECONCILE_CONFLICT', '派发对账发现日志与原 Run 不匹配', nowIso)
          return 'settled'
        }
        this.options.store.markLogRunning(log.id, existingRun.sessionId, existingRun.id, existingRun.createdAt)
        this.options.service.emitChange({ automationId: auto.id, logId: log.id, reason: 'log_updated', logStatus: 'running' })
        return 'dispatched'
      }
    }

    // 容量预检：满载时保持 queued，不消耗单次执行也不阻塞其他有容量的 Agent。
    const precheckSessionId = auto.sessionMode === 'reuse' ? (auto.sessionId ?? log.sessionId ?? undefined) : (log.sessionId ?? undefined)
    if (this.options.runtime.hasExecutionCapacity && !this.options.runtime.hasExecutionCapacity(auto.agentId, precheckSessionId)) {
      return 'capacity_full'
    }

    // 派发前先在全局日志固化预分配的 sessionId 和 runId 作为跨库崩溃防重锚点。
    const candidateSessionId = precheckSessionId ?? createSessionId()
    const candidateRunId = log.runId ?? `run_${crypto.randomUUID()}`
    const preparedLog = this.options.store.preallocateLogTargets(log.id, candidateSessionId, candidateRunId)
    if (!preparedLog || preparedLog.status !== 'queued') return 'settled'
    const targetSessionId = preparedLog.sessionId ?? candidateSessionId
    const targetRunId = preparedLog.runId ?? candidateRunId

    const routeId = auto.sessionMode === 'reuse' ? auto.id : log.id
    const sessionKey = buildAutomationSessionKey(auto.agentId, routeId)
    let session
    try {
      const created = await this.options.sessionStore.getOrCreateSessionByKey({
        sessionKey,
        projectSpecified: auto.projectId !== null,
        session: {
          id: targetSessionId,
          sessionKey,
          agentId: auto.agentId,
          projectId: auto.projectId,
          workDirectory: null,
          modelId: null,
          thinkingLevel: null,
          mode: 'normal',
          permissionMode: null,
          title: auto.title,
          createdAt: nowIso,
          status: 'active',
        },
      })
      session = created.session
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'STORAGE_OPEN_FAILED'
      this.options.store.settleLog(log.id, { status: 'blocked', reasonCode: code, finishedAt: nowIso })
      this.options.service.emitChange({ automationId: auto.id, logId: log.id, reason: 'log_updated', logStatus: 'blocked' })
      return 'settled'
    }

    if (auto.sessionMode === 'reuse') {
      this.options.store.bindReuseSession(auto.id, session.id)
    }

    const execution: RunExecutionSnapshot = {
      version: 1,
      runtimeKey: session.sessionKey,
      baseSessionKey: session.sessionKey,
      origin: {
        kind: 'automation',
        automationId: auto.id,
        triggerId: log.id,
        source: log.source,
      },
    }

    try {
      const handle = await this.options.runtime.start({
        sessionId: session.id,
        runId: targetRunId,
        input: auto.description,
        idempotencyKey: `automation:${log.id}`,
        requireImmediateCapacity: true,
        allowFullAccess: verdict.allowFullAccess,
        execution,
      })
      this.options.store.markLogRunning(log.id, session.id, handle.runId, new Date(this.now()).toISOString())
      this.options.service.emitChange({ automationId: auto.id, logId: log.id, reason: 'log_updated', logStatus: 'running' })
      return 'dispatched'
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'INTERNAL_ERROR'
      if (code === EXECUTION_CAPACITY_FULL_CODE || code === 'SESSION_BUSY' || code === 'WORKSPACE_BUSY') {
        return 'capacity_full'
      }
      if (code === 'RUNTIME_STOPPED') {
        return 'capacity_full'
      }
      if (code === 'PERMISSION_DENIED') {
        this.options.store.pauseBySystem(auto.id, 'AUTH_REVOKED', '权限复核未通过，已自动暂停', nowIso)
      }
      this.options.store.settleLog(log.id, {
        status: 'blocked',
        reasonCode: code,
        sessionId: session.id,
        finishedAt: nowIso,
      })
      this.options.service.emitChange({ automationId: auto.id, logId: log.id, reason: 'log_updated', logStatus: 'blocked' })
      return 'settled'
    }
  }

  /** 定期及退出唤醒对账：仅在 Agent Run 终态且进程内执行器已物理退出时收口全局日志。 */
  private async reconcileRunningLogs(): Promise<void> {
    const runningLogs = this.options.store.listActiveLogs('running', 64)
    if (runningLogs.length === 0) return

    const nowIso = new Date(this.now()).toISOString()
    for (const log of runningLogs) {
      if (log.sessionId && await this.options.isSessionExecutorActive(log.sessionId)) continue
      if (!log.runId || !log.sessionId) {
        this.markNeedsReview(log.automationId, log.id, 'RECONCILE_CONFLICT', '运行中日志缺少会话或 Run 关联', nowIso)
        continue
      }
      let run
      try {
        run = await this.options.sessionStore.getRun(log.runId, log.agentId)
      } catch (error) {
        // 读取失败不能证明 Run 缺失；保留执行位，等下次对账确认终态。
        this.options.logger?.log('warn', 'Automation', 'Could not read Run for reconciliation; will retry', {
          automationId: log.automationId,
          logId: log.id,
          runId: log.runId,
          errorCode: (error as { code?: string } | null)?.code,
        })
        continue
      }
      // 读取期间可能接管同一会话；包括关联异常，也不得在物理执行器尚未退出时释放执行位。
      if (await this.options.isSessionExecutorActive(log.sessionId)) continue
      if (!run || !matchesAutomationRun(log, run)) {
        this.markNeedsReview(log.automationId, log.id, 'RECONCILE_CONFLICT', '原 Run 缺失或与日志不匹配，已暂停等待核对', nowIso)
        continue
      }
      if (!isRunTerminalStatus(run.status)) continue
      await this.settleFromTerminalRun(log, run, nowIso)
    }
  }

  /** 用户停止保留 Run 的取消原因，但不允许未知副作用被取消原因覆盖。 */
  private async settleFromTerminalRun(log: AutomationLog, run: Run, finishedAt: string): Promise<void> {
    const { automationId, id: logId } = log
    const { sessionId, id: runId, status: runStatus, errorReason } = run
    let unknown = errorReason === 'TOOL_OUTCOME_UNKNOWN'
    if (!unknown && runStatus === 'cancelled') {
      try {
        const calls = await this.options.sessionStore.listToolInvocationsByRun(runId)
        unknown = calls.some((call) => call.result?.errorCode === 'TOOL_OUTCOME_UNKNOWN')
      } catch (error) {
        this.options.logger?.log('warn', 'Automation', 'Could not verify tool outcomes of cancelled automation; will retry', {
          automationId, logId, runId, errorCode: (error as { code?: string } | null)?.code,
        })
        return
      }
    }
    if (unknown) {
      this.options.store.pauseBySystem(
        automationId,
        'TOOL_OUTCOME_UNKNOWN',
        '工具副作用结果无法确认，已自动暂停并等待人工核对',
        finishedAt,
      )
      this.options.store.settleLog(logId, {
        status: 'needs_review',
        reasonCode: 'TOOL_OUTCOME_UNKNOWN',
        sessionId,
        runId,
        finishedAt,
      })
      this.options.service.emitChange({
        automationId,
        logId,
        reason: 'status_changed',
        status: 'paused',
        statusReason: 'TOOL_OUTCOME_UNKNOWN',
        logStatus: 'needs_review',
      })
      return
    }
    const terminalStatus = errorReason === AUTOMATION_RUN_BLOCKED ? 'blocked'
      : runStatus === 'completed' || runStatus === 'cancelled' ? runStatus : 'failed'
    this.options.store.settleLog(logId, {
      status: terminalStatus,
      reasonCode: errorReason ?? null,
      sessionId,
      runId,
      finishedAt,
    })
    this.options.service.emitChange({
      automationId,
      logId,
      reason: 'log_updated',
      logStatus: terminalStatus,
    })
  }

  private markNeedsReview(
    automationId: string,
    logId: string,
    reasonCode: string,
    message: string,
    nowIso: string,
  ): void {
    this.options.store.pauseBySystem(automationId, 'RECONCILE_CONFLICT', message, nowIso)
    this.options.store.settleLog(logId, {
      status: 'needs_review',
      reasonCode,
      finishedAt: nowIso,
    })
    this.options.service.emitChange({
      automationId,
      logId,
      reason: 'reconciled',
      status: 'paused',
      statusReason: 'RECONCILE_CONFLICT',
      logStatus: 'needs_review',
    })
  }
}
