import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EXECUTION_CAPACITY_FULL_CODE,
  type AgentCatalog,
  type AgentConfig,
  type Run,
  type RunHandle,
  type Session,
  type SessionStore,
  type StartRunInput,
  type TaskRuntime,
} from '@keiko/protocol'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { RbacStore } from '../src/infrastructure/rbac/rbac-store.js'
import { AuthService, type AuthPrincipal } from '../src/infrastructure/rbac/auth-service.js'
import { AutomationStore } from '../src/infrastructure/automations/automation-store.js'
import { AutomationService } from '../src/infrastructure/automations/automation-service.js'
import { AutomationSchedulerWorker } from '../src/infrastructure/automations/automation-scheduler-worker.js'

const dbs: Database.Database[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

interface ControlledFixture {
  nowMs: number
  setNow: (iso: string) => void
  store: AutomationStore
  service: AutomationService
  worker: AutomationSchedulerWorker
  principal: AuthPrincipal
  sessionStore: SessionStore
  runs: Map<string, Run>
  sessions: Map<string, Session>
  activeExecutors: Set<string>
  saturatedAgents: Set<string>
  finishRun: (runId: string, status: 'completed' | 'failed' | 'cancelled', errorReason?: string | null, releaseExecutor?: boolean) => void
  releaseExecutor: (sessionId: string) => void
}

async function createControlledFixture(initialIso: string): Promise<ControlledFixture> {
  let nowMs = Date.parse(initialIso)
  const db = new Database(':memory:')
  dbs.push(db)
  migrateStorage(db, 'global')

  const rbacStore = new RbacStore(db)
  const authService = new AuthService({
    store: rbacStore,
    instanceId: 'inst-scheduler-test',
    gatewayToken: 'test-token-1234567890',
  })
  const boot = await authService.bootstrapAdmin({
    username: 'owner',
    nickname: 'Owner',
    password: 'Password123!',
  })
  const principal = authService.authenticateBearerToken(boot.token)!

  const agentsMap = new Map<string, AgentConfig>([
    ['main', {
      id: 'main',
      name: 'Main Agent',
      modelId: 'openai/gpt-5',
      workspace: '/tmp/main',
      accessMode: 'auto',
    }],
    ['second', {
      id: 'second',
      name: 'Second Agent',
      modelId: 'openai/gpt-5',
      workspace: '/tmp/second',
      accessMode: 'auto',
    }],
  ])
  const agents: AgentCatalog = {
    get: (id) => agentsMap.get(id),
    has: (id) => agentsMap.has(id),
    values: () => agentsMap.values(),
  }

  const sessions = new Map<string, Session>()
  const runs = new Map<string, Run>()
  const activeExecutors = new Set<string>()
  const saturatedAgents = new Set<string>()

  const sessionStore = {
    getSession: async (id: string) => sessions.get(id) ?? null,
    getSessionByKey: async (key: string) => [...sessions.values()].find((s) => s.sessionKey === key) ?? null,
    getOrCreateSessionByKey: async (input: { session: Session }) => {
      const existing = [...sessions.values()].find((s) => s.sessionKey === input.session.sessionKey)
      if (existing) return { session: existing, created: false }
      sessions.set(input.session.id, input.session)
      return { session: input.session, created: true }
    },
    getRun: async (id: string) => runs.get(id) ?? null,
    listToolInvocationsByRun: async () => [],
    getRunState: async (id: string) => {
      const r = runs.get(id)
      return r ? { id: r.id, sessionId: r.sessionId, status: r.status, updatedAt: r.updatedAt, errorReason: r.errorReason } : null
    },
    getProject: async () => null,
    deleteSession: async (id: string) => sessions.delete(id),
  } as unknown as SessionStore

  const runtime = {
    start: async (input: StartRunInput): Promise<RunHandle> => {
      const session = sessions.get(input.sessionId)
      if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
      if (saturatedAgents.has(session.agentId)) {
        throw Object.assign(new Error('Execution capacity full'), { code: EXECUTION_CAPACITY_FULL_CODE })
      }
      const runId = input.runId ?? `run_${runs.size + 1}`
      const existing = runs.get(runId)
      if (existing) {
        return { runId: existing.id, sessionId: existing.sessionId, status: existing.status, createdAt: existing.createdAt }
      }
      const iso = new Date(nowMs).toISOString()
      const run: Run = {
        id: runId,
        sessionId: session.id,
        agentId: session.agentId,
        status: 'running',
        input: input.input,
        execution: input.execution,
        modelTurns: 0,
        createdAt: iso,
        updatedAt: iso,
        result: null,
        errorReason: null,
      }
      runs.set(runId, run)
      activeExecutors.add(session.id)
      return { runId: run.id, sessionId: run.sessionId, status: run.status, createdAt: run.createdAt }
    },
    cancel: async (runId: string): Promise<RunHandle> => {
      const run = runs.get(runId)
      if (!run) throw Object.assign(new Error('Run not found'), { code: 'RUN_NOT_FOUND' })
      run.status = 'cancelled'
      run.errorReason = 'USER_CANCELLED'
      run.updatedAt = new Date(nowMs).toISOString()
      activeExecutors.delete(run.sessionId)
      return { runId: run.id, sessionId: run.sessionId, status: run.status, createdAt: run.createdAt }
    },
  } as unknown as TaskRuntime

  const automationStore = new AutomationStore(db)
  const service = new AutomationService({
    store: automationStore,
    rbacStore,
    sessionStore,
    agents,
    defaultAgentId: 'main',
    runtime,
    readOriginalRun: (_session, runId) => runs.get(runId) ?? null,
    assertSessionsDeletable: async () => undefined,
    isModelAvailable: () => true,
    now: () => nowMs,
  })
  const worker = new AutomationSchedulerWorker({
    store: automationStore,
    service,
    sessionStore,
    runtime,
    isSessionExecutorActive: async (sessionId) => activeExecutors.has(sessionId),
    now: () => nowMs,
  })

  return {
    get nowMs() { return nowMs },
    setNow: (iso: string) => { nowMs = Date.parse(iso) },
    store: automationStore,
    service,
    worker,
    principal,
    sessionStore,
    runs,
    sessions,
    activeExecutors,
    saturatedAgents,
    finishRun: (runId, status, errorReason = null, releaseExec = true) => {
      const run = runs.get(runId)
      if (!run) return
      run.status = status
      run.errorReason = errorReason
      run.updatedAt = new Date(nowMs).toISOString()
      if (releaseExec) activeExecutors.delete(run.sessionId)
    },
    releaseExecutor: (sessionId) => {
      activeExecutors.delete(sessionId)
    },
  }
}

describe('AutomationSchedulerWorker controlled clock invariants', () => {
  it('enforces 10:00 run -> 10:01/10:02 skip -> 10:02:20 exit -> 10:02:30 late scan skip -> 10:03 next run and executor-exit gating', async () => {
    const fx = await createControlledFixture('2026-05-01T09:59:30.000Z')
    // 建立调度器就绪基线在 09:59:30
    await fx.worker.tick()

    const { automation } = await fx.service.create(fx.principal, {
      title: '每分钟巡检',
      description: '检查每分钟状态',
      agentId: 'main',
      sessionMode: 'reuse',
      schedule: { kind: 'cron', expression: '* * * * *' },
      timeZone: 'UTC',
      initialStatus: 'enabled',
      confirmHighFrequency: true,
    })
    expect(automation.nextRunAt).toBe('2026-05-01T10:00:00.000Z')

    // 10:00:05 扫描受理并派发第 1 轮
    fx.setNow('2026-05-01T10:00:05.000Z')
    await fx.worker.tick()
    let logs = fx.store.listLogsPage(automation.id).logs
    expect(logs).toHaveLength(1)
    expect(logs[0]!.status).toBe('running')
    expect(logs[0]!.scheduledAt).toBe('2026-05-01T10:00:00.000Z')
    const firstRunId = logs[0]!.runId!
    const sessionId = logs[0]!.sessionId!

    // 10:01:05 上一轮仍在运行 -> 记 skipped（不创建新 Run）
    fx.setNow('2026-05-01T10:01:05.000Z')
    await fx.worker.tick()
    logs = fx.store.listLogsPage(automation.id).logs
    expect(logs).toHaveLength(2)
    expect(logs[0]!.status).toBe('skipped')
    expect(logs[0]!.scheduledAt).toBe('2026-05-01T10:01:00.000Z')
    expect(fx.runs.size).toBe(1)

    // 10:01:50 Run 进入终态，但物理执行器尚未退出 -> 执行位仍占用！
    fx.setNow('2026-05-01T10:01:50.000Z')
    fx.finishRun(firstRunId, 'completed', null, false)
    await fx.worker.tick()
    expect(fx.store.getActiveLog(automation.id)?.id).toBe(logs[1]!.id)

    // 10:02:20 执行器真正退出 -> 先对账收口第 1 轮（finished_at = 10:02:20）
    fx.setNow('2026-05-01T10:02:20.000Z')
    fx.releaseExecutor(sessionId)
    // 迟到扫描在 10:02:30 扫到 10:02（在 60s 宽限内，但上一轮在 10:02:20 才释放 -> 占用 10:02 分钟，记 skipped！）
    fx.setNow('2026-05-01T10:02:30.000Z')
    await fx.worker.tick()

    logs = fx.store.listLogsPage(automation.id).logs
    expect(logs).toHaveLength(3)
    expect(logs[0]!.status).toBe('skipped')
    expect(logs[0]!.scheduledAt).toBe('2026-05-01T10:02:00.000Z')
    expect(logs[0]!.reasonCode).toBe('MINUTE_OCCUPIED')
    expect(logs[2]!.status).toBe('completed')
    expect(fx.runs.size).toBe(1)

    // 10:03:02 新分钟到达 -> 受理并派发第 2 轮，复用同一 sessionId、新 runId
    fx.setNow('2026-05-01T10:03:02.000Z')
    await fx.worker.tick()
    logs = fx.store.listLogsPage(automation.id).logs
    expect(logs).toHaveLength(4)
    expect(logs[0]!.status).toBe('running')
    expect(logs[0]!.scheduledAt).toBe('2026-05-01T10:03:00.000Z')
    expect(logs[0]!.sessionId).toBe(sessionId)
    expect(logs[0]!.runId).not.toBe(firstRunId)
    expect(fx.runs.size).toBe(2)
  })

  it.each(['TOOL_TIMEOUT', 'MODEL_ERROR'])('retries an unreadable Run and dispatches the next occurrence after %s', async (errorReason) => {
    const fx = await createControlledFixture('2026-05-01T10:00:00.000Z')
    await fx.worker.tick()
    const { automation } = await fx.service.create(fx.principal, {
      title: '周期失败恢复测试',
      description: '检查系统状态',
      agentId: 'main',
      sessionMode: 'reuse',
      schedule: { kind: 'interval', every: 5, unit: 'minute' },
      timeZone: 'UTC',
      initialStatus: 'enabled',
    })

    fx.setNow('2026-05-01T10:01:05.000Z')
    await fx.worker.tick()
    const first = fx.store.getActiveLog(automation.id)!

    fx.setNow('2026-05-01T10:02:00.000Z')
    fx.finishRun(first.runId!, 'failed', errorReason)
    vi.spyOn(fx.sessionStore, 'getRun').mockRejectedValueOnce(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))
    await fx.worker.tick()
    expect(fx.store.get(automation.id)).toMatchObject({
      status: 'enabled', statusReason: null, nextRunAt: '2026-05-01T10:06:00.000Z',
    })
    expect(fx.store.getActiveLog(automation.id)).toMatchObject({ id: first.id, status: 'running' })

    fx.setNow('2026-05-01T10:02:05.000Z')
    await fx.worker.tick()
    expect(fx.store.getLog(first.id)).toMatchObject({ status: 'failed', reasonCode: errorReason })
    expect(fx.store.getActiveLog(automation.id)).toBeNull()
    expect(fx.runs.size).toBe(1)

    fx.setNow('2026-05-01T10:06:05.000Z')
    await fx.worker.tick()
    const next = fx.store.getActiveLog(automation.id)
    expect(next).toMatchObject({ status: 'running', sessionId: first.sessionId, scheduledAt: '2026-05-01T10:06:00.000Z' })
    expect(next?.runId).not.toBe(first.runId)
    expect(fx.runs.size).toBe(2)
  })

  it('still pauses for review when reconciliation confirms the linked Run is missing', async () => {
    const fx = await createControlledFixture('2026-05-01T10:00:00.000Z')
    await fx.worker.tick()
    const { automation } = await fx.service.create(fx.principal, {
      title: '运行记录缺失测试',
      description: '检查系统状态',
      agentId: 'main',
      schedule: { kind: 'interval', every: 5, unit: 'minute' },
      timeZone: 'UTC',
      initialStatus: 'enabled',
    })

    fx.setNow('2026-05-01T10:01:05.000Z')
    await fx.worker.tick()
    const log = fx.store.getActiveLog(automation.id)!
    fx.runs.delete(log.runId!)
    fx.releaseExecutor(log.sessionId!)

    await fx.worker.tick()
    expect(fx.store.get(automation.id)).toMatchObject({ status: 'paused', statusReason: 'RECONCILE_CONFLICT', nextRunAt: null })
    expect(fx.store.getLog(log.id)).toMatchObject({ status: 'needs_review', reasonCode: 'RECONCILE_CONFLICT' })
  })

  it('queues saturated agent without blocking other available agents and deduplicates busy manual run-now', async () => {
    const fx = await createControlledFixture('2026-05-01T10:00:00.000Z')
    await fx.worker.tick()

    const { automation: autoA } = await fx.service.create(fx.principal, {
      title: '满载 Agent 规则',
      description: 'Agent A 任务',
      agentId: 'main',
      schedule: { kind: 'interval', every: 5, unit: 'minute' },
      timeZone: 'UTC',
      initialStatus: 'enabled',
    })
    const { automation: autoB } = await fx.service.create(fx.principal, {
      title: '空闲 Agent 规则',
      description: 'Agent B 任务',
      agentId: 'second',
      schedule: { kind: 'interval', every: 5, unit: 'minute' },
      timeZone: 'UTC',
      initialStatus: 'enabled',
    })

    // 仅 main 满载，second 有容量；interval 锚点对齐至下一整分 10:01:00
    fx.saturatedAgents.add('main')
    fx.setNow('2026-05-01T10:01:05.000Z')
    await fx.worker.tick()

    const logA = fx.store.getLatestLog(autoA.id)!
    const logB = fx.store.getLatestLog(autoB.id)!
    expect(logA.status).toBe('queued')
    expect(logB.status).toBe('running')

    // 忙时再次手动 run-now 指向已有排队日志，不追加第 2 条
    const manualBusy = await fx.service.runNow(fx.principal, autoA.id)
    expect(manualBusy.alreadyRunning).toBe(true)
    expect(manualBusy.log.id).toBe(logA.id)

    // 释放 main 容量后下次唤醒立即派发原排队日志
    fx.saturatedAgents.delete('main')
    await fx.worker.tick()
    expect(fx.store.getLog(logA.id)!.status).toBe('running')
  })

  it('records only 1 missed log after 1-year offline gap, never accumulates missed while paused, and handles once & TOOL_OUTCOME_UNKNOWN', async () => {
    const fx = await createControlledFixture('2026-05-01T10:00:00.000Z')
    await fx.worker.tick()

    // 1. 1 年离线场景：创建每分钟规则，再以 1 年后的新调度器启动对账
    const { automation: yearly } = await fx.service.create(fx.principal, {
      title: '离线一年测试',
      description: '验证仅记一条 missed',
      agentId: 'main',
      schedule: { kind: 'cron', expression: '* * * * *' },
      timeZone: 'UTC',
      initialStatus: 'enabled',
      confirmHighFrequency: true,
    })

    // 模拟停机 1 年后重新创建调度器并扫描
    fx.setNow('2027-05-01T10:00:15.000Z')
    const restartedWorker = new AutomationSchedulerWorker({
      store: fx.store,
      service: fx.service,
      sessionStore: {
        getSession: async (id: string) => fx.sessions.get(id) ?? null,
        getSessionByKey: async () => null,
        getOrCreateSessionByKey: async (input: { session: Session }) => ({ session: input.session, created: true }),
        getRun: async (id: string) => fx.runs.get(id) ?? null,
        getRunState: async () => null,
      } as unknown as SessionStore,
      runtime: { start: async () => { throw new Error('should not dispatch missed') } } as unknown as TaskRuntime,
      isSessionExecutorActive: async () => false,
      now: () => fx.nowMs,
    })
    await restartedWorker.tick()

    const missedLogs = fx.store.listLogsPage(yearly.id).logs
    expect(missedLogs).toHaveLength(1)
    expect(missedLogs[0]!.status).toBe('missed')
    expect(missedLogs[0]!.reasonCode).toBe('OFFLINE_MISSED')
    expect(fx.store.get(yearly.id)!.nextRunAt).toBe('2027-05-01T10:01:00.000Z')

    // 2. 暂停期间不累计错过，重新启用直接从下一个未来时点开始
    const paused = await fx.service.pause(fx.principal, yearly.id)
    expect(paused.status).toBe('paused')
    fx.setNow('2027-05-01T12:00:15.000Z')
    await restartedWorker.tick()
    expect(fx.store.listLogsPage(yearly.id).logs).toHaveLength(1)
    const resumed = await fx.service.enable(fx.principal, yearly.id, { confirmHighFrequency: true })
    expect(resumed.nextRunAt).toBe('2027-05-01T12:01:00.000Z')

    // 3. 一次性规则：手动试跑不消耗计划，到期消费一次后立即变为 completed
    const fx2 = await createControlledFixture('2026-06-01T08:00:00.000Z')
    await fx2.worker.tick()
    const { automation: onceAuto } = await fx2.service.create(fx2.principal, {
      title: '一次性发布检查',
      description: '检查发布状态',
      agentId: 'main',
      schedule: { kind: 'once', dateTime: '2026-06-01T09:00' },
      timeZone: 'UTC',
      initialStatus: 'enabled',
    })
    // 手动试跑不改变 nextRunAt 与 enabled 状态
    const trial = await fx2.service.runNow(fx2.principal, onceAuto.id)
    expect(trial.alreadyRunning).toBe(false)
    await fx2.worker.tick()
    const trialRunId = fx2.store.getLog(trial.log.id)!.runId!
    fx2.finishRun(trialRunId, 'completed')
    await fx2.worker.tick()
    expect(fx2.store.get(onceAuto.id)!.status).toBe('enabled')
    expect(fx2.store.get(onceAuto.id)!.nextRunAt).toBe('2026-06-01T09:00:00.000Z')

    // 到 09:00:05 定时触发后自动消费，状态变为 completed + ONE_SHOT_COMPLETED
    fx2.setNow('2026-06-01T09:00:05.000Z')
    await fx2.worker.tick()
    const afterOnce = fx2.store.get(onceAuto.id)!
    expect(afterOnce.status).toBe('completed')
    expect(afterOnce.statusReason).toBe('ONE_SHOT_COMPLETED')
    expect(afterOnce.nextRunAt).toBeNull()

    // 4. TOOL_OUTCOME_UNKNOWN 自动暂停规则并标记 needs_review，阻止手动绕过
    const activeOnceLog = fx2.store.getActiveLog(onceAuto.id)!
    fx2.finishRun(activeOnceLog.runId!, 'failed', 'TOOL_OUTCOME_UNKNOWN')
    await fx2.worker.tick()
    const blocked = fx2.store.get(onceAuto.id)!
    expect(blocked.status).toBe('paused')
    expect(blocked.statusReason).toBe('TOOL_OUTCOME_UNKNOWN')
    expect(fx2.store.getLog(activeOnceLog.id)!.status).toBe('needs_review')
    await expect(fx2.service.runNow(fx2.principal, onceAuto.id)).rejects.toThrow()
  })
})
