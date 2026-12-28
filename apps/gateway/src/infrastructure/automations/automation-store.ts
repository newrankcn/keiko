import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  canManualRunAutomation,
  type Automation,
  type AutomationLog,
  type AutomationLogStatus,
  type AutomationScheduleConfig,
  type AutomationScheduleKind,
  type AutomationSessionMode,
  type AutomationStatus,
  type AutomationStatusReason,
  type AutomationTriggerSource,
} from '@keiko/protocol'
import type { ListAutomationsQuery } from '@keiko/protocol/gateway'
import { parsePositiveVersion, resourceVersionConflict } from '../../transport/http/concurrency.js'
import { computeNextRunAt } from './schedule-calculator.js'

const SCHEDULE_GRACE_MS = 60_000

interface AutomationRow {
  id: string
  title: string
  description: string
  agentId: string
  projectId: string | null
  sessionMode: AutomationSessionMode
  scheduleKind: AutomationScheduleKind
  scheduleConfig: string
  timeZone: string
  status: AutomationStatus
  statusReason: AutomationStatusReason | null
  statusMessage: string | null
  sessionId: string | null
  nextRunAt: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
  version: number
}

interface AutomationLogRow {
  id: string
  automationId: string
  source: AutomationTriggerSource
  status: AutomationLogStatus
  scheduledAt: string | null
  agentId: string
  sessionId: string | null
  runId: string | null
  reasonCode: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export interface CreateAutomationRecordInput {
  id: string
  title: string
  description: string
  agentId: string
  projectId: string | null
  sessionMode: AutomationSessionMode
  scheduleKind: AutomationScheduleKind
  scheduleConfig: AutomationScheduleConfig
  timeZone: string
  status: AutomationStatus
  statusReason: AutomationStatusReason | null
  statusMessage: string | null
  nextRunAt: string | null
  createdBy: string
  now: string
}

export interface UpdateAutomationRecordInput {
  title?: string
  description?: string
  agentId?: string
  projectId?: string | null
  sessionMode?: AutomationSessionMode
  scheduleKind?: AutomationScheduleKind
  scheduleConfig?: AutomationScheduleConfig
  timeZone?: string
  nextRunAt?: string | null
  status?: AutomationStatus
  statusReason?: AutomationStatusReason | null
  statusMessage?: string | null
  now: string
}

export interface ClaimedDueScheduleResult {
  readonly queuedLogs: readonly AutomationLog[]
  readonly missedCount: number
  readonly skippedCount: number
}

/**
 * 全局业务库中的自动化规则与独立日志存储。
 * 所有写方法仅持有短事务，不跨事务执行模型、工具或 Agent 库写入；调度游标推进不递增管理乐观锁 version。
 */
export class AutomationStore {
  constructor(private readonly db: Database.Database) {}

  create(input: CreateAutomationRecordInput): Automation {
    return this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO automations (
          id, title, description, agent_id, project_id, session_mode,
          schedule_kind, schedule_config, time_zone, status, status_reason, status_message,
          session_id, next_run_at, created_by, created_at, updated_at, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1)
      `).run(
        input.id,
        input.title,
        input.description,
        input.agentId,
        input.projectId,
        input.sessionMode,
        input.scheduleKind,
        JSON.stringify(input.scheduleConfig),
        input.timeZone,
        input.status,
        input.statusReason,
        input.statusMessage,
        input.nextRunAt,
        input.createdBy,
        input.now,
        input.now,
      )
      return this.get(input.id)!
    }).immediate()
  }

  get(id: string): Automation | null {
    const row = this.db.prepare(`
      SELECT
        id, title, description, agent_id AS agentId, project_id AS projectId,
        session_mode AS sessionMode, schedule_kind AS scheduleKind, schedule_config AS scheduleConfig,
        time_zone AS timeZone, status, status_reason AS statusReason, status_message AS statusMessage,
        session_id AS sessionId, next_run_at AS nextRunAt, created_by AS createdBy,
        created_at AS createdAt, updated_at AS updatedAt, version
      FROM automations
      WHERE id = ?
    `).get(id) as AutomationRow | undefined
    return row ? mapAutomation(row) : null
  }

  list(query: ListAutomationsQuery = {}): readonly Automation[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (query.status) {
      clauses.push('status = ?')
      params.push(query.status)
    }
    if (query.agentId) {
      clauses.push('agent_id = ?')
      params.push(query.agentId)
    }
    if (query.projectId) {
      clauses.push('project_id = ?')
      params.push(query.projectId)
    }
    if (query.createdBy) {
      clauses.push('created_by = ?')
      params.push(query.createdBy)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`
      SELECT
        id, title, description, agent_id AS agentId, project_id AS projectId,
        session_mode AS sessionMode, schedule_kind AS scheduleKind, schedule_config AS scheduleConfig,
        time_zone AS timeZone, status, status_reason AS statusReason, status_message AS statusMessage,
        session_id AS sessionId, next_run_at AS nextRunAt, created_by AS createdBy,
        created_at AS createdAt, updated_at AS updatedAt, version
      FROM automations
      ${where}
      ORDER BY updated_at DESC, id DESC
    `).all(...params) as AutomationRow[]
    return rows.map(mapAutomation)
  }

  /** 按 Agent ID 统计或列出关联规则（用于删除 Agent 门禁，覆盖全部状态）。 */
  listByAgent(agentId: string): readonly Automation[] {
    return this.list({ agentId })
  }

  /** 按项目 ID 列出关联规则（用于删除项目门禁，覆盖全部状态）。 */
  listByProject(projectId: string): readonly Automation[] {
    return this.list({ projectId })
  }

  /** 按 Run ID 反查关联自动化日志（用于审批、提问与恢复入口复核权限）。 */
  findLogByRunId(runId: string): AutomationLog | null {
    const row = this.db.prepare(`
      SELECT
        id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
        agent_id AS agentId, session_id AS sessionId, run_id AS runId,
        reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
      FROM automation_logs
      WHERE run_id = ?
      LIMIT 1
    `).get(runId) as AutomationLogRow | undefined
    return row ? mapLog(row) : null
  }

  /** 按专属 Session ID 查找所属自动化规则（支持 reuse 主表投影与 isolated 日志表反查）。 */
  findBySessionId(sessionId: string): Automation | null {
    const direct = this.db.prepare(`
      SELECT id FROM automations WHERE session_id = ? LIMIT 1
    `).get(sessionId) as { id: string } | undefined
    if (direct) return this.get(direct.id)
    const fromLog = this.db.prepare(`
      SELECT automation_id AS automationId FROM automation_logs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1
    `).get(sessionId) as { automationId: string } | undefined
    return fromLog ? this.get(fromLog.automationId) : null
  }

  /** 列出该规则曾预分配或绑定过的全部不重复 Session ID（含 reuse 与 isolated）。 */
  listSessionIdsForAutomation(automationId: string): readonly string[] {
    const ids = new Set<string>()
    const auto = this.get(automationId)
    if (auto?.sessionId) ids.add(auto.sessionId)
    const rows = this.db.prepare(`
      SELECT DISTINCT session_id AS sessionId
      FROM automation_logs
      WHERE automation_id = ? AND session_id IS NOT NULL
    `).all(automationId) as Array<{ sessionId: string }>
    for (const row of rows) ids.add(row.sessionId)
    return [...ids]
  }

  /** 更新规则配置并递增管理乐观锁 version；reuse 已绑定会话后拒绝改绑目标。 */
  update(id: string, input: UpdateAutomationRecordInput, expectedRevision?: string): Automation | null {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) return null
      assertExpectedVersion(existing, expectedRevision)
      if (existing.status === 'archived') {
        throw storeError('AUTOMATION_STATE_CONFLICT', '已归档的自动化规则不支持编辑')
      }
      const locked = existing.sessionMode === 'reuse' && existing.sessionId !== null
      if (locked) {
        if (input.agentId !== undefined && input.agentId !== existing.agentId) {
          throw storeError('AUTOMATION_TARGET_LOCKED', '已创建专属会话后不可更换执行智能体，请新建规则')
        }
        if (input.projectId !== undefined && input.projectId !== existing.projectId) {
          throw storeError('AUTOMATION_TARGET_LOCKED', '已创建专属会话后不可更换所属项目，请新建规则')
        }
        if (input.sessionMode !== undefined && input.sessionMode !== existing.sessionMode) {
          throw storeError('AUTOMATION_TARGET_LOCKED', '已创建专属会话后不可切换会话输出模式，请新建规则')
        }
      }
      const activeLog = this.getActiveLog(id)
      if (activeLog && (
        (input.agentId !== undefined && input.agentId !== existing.agentId) ||
        (input.projectId !== undefined && input.projectId !== existing.projectId) ||
        (input.sessionMode !== undefined && input.sessionMode !== existing.sessionMode)
      )) {
        throw storeError('AUTOMATION_BUSY', '存在在途执行时不可修改执行归属或会话模式')
      }

      const nextTitle = input.title ?? existing.title
      const nextDescription = input.description ?? existing.description
      const nextAgentId = input.agentId ?? existing.agentId
      const nextProjectId = input.projectId !== undefined ? input.projectId : existing.projectId
      const nextSessionMode = input.sessionMode ?? existing.sessionMode
      const nextScheduleKind = input.scheduleKind ?? existing.scheduleKind
      const nextScheduleConfig = input.scheduleConfig ?? existing.scheduleConfig
      const nextTimeZone = input.timeZone ?? existing.timeZone
      const nextStatus = input.status ?? existing.status
      const nextStatusReason = input.statusReason !== undefined ? input.statusReason : existing.statusReason
      const nextStatusMessage = input.statusMessage !== undefined ? input.statusMessage : existing.statusMessage
      const nextRunAt = input.nextRunAt !== undefined ? input.nextRunAt : existing.nextRunAt

      const currentVersion = Number(existing.revision)
      const result = this.db.prepare(`
        UPDATE automations
        SET title = ?, description = ?, agent_id = ?, project_id = ?, session_mode = ?,
            schedule_kind = ?, schedule_config = ?, time_zone = ?,
            status = ?, status_reason = ?, status_message = ?,
            next_run_at = ?, updated_at = ?, version = ?
        WHERE id = ? AND version = ?
      `).run(
        nextTitle,
        nextDescription,
        nextAgentId,
        nextProjectId,
        nextSessionMode,
        nextScheduleKind,
        JSON.stringify(nextScheduleConfig),
        nextTimeZone,
        nextStatus,
        nextStatusReason,
        nextStatusMessage,
        nextRunAt,
        input.now,
        currentVersion + 1,
        id,
        currentVersion,
      )
      if (result.changes === 0) {
        const latest = this.get(id)
        if (latest) throw resourceVersionConflict('自动化规则已被其他操作修改，请刷新后重试', latest.revision)
        return null
      }
      return this.get(id)!
    }).immediate()
  }

  /** 管理面显式切换状态（启用、暂停、归档）；校验乐观锁与归档在途限制。 */
  transitionStatus(
    id: string,
    params: {
      status: AutomationStatus
      statusReason: AutomationStatusReason | null
      statusMessage: string | null
      nextRunAt: string | null
      now: string
      requireIdle?: boolean
    },
    expectedRevision?: string,
  ): Automation | null {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) return null
      assertExpectedVersion(existing, expectedRevision)
      if (params.requireIdle && this.getActiveLog(id)) {
        throw storeError('AUTOMATION_BUSY', '自动化规则仍有未结束的执行任务，请等待结束或先停止')
      }
      const currentVersion = Number(existing.revision)
      this.db.prepare(`
        UPDATE automations
        SET status = ?, status_reason = ?, status_message = ?, next_run_at = ?, updated_at = ?, version = ?
        WHERE id = ? AND version = ?
      `).run(
        params.status,
        params.statusReason,
        params.statusMessage,
        params.nextRunAt,
        params.now,
        currentVersion + 1,
        id,
        currentVersion,
      )
      return this.get(id)!
    }).immediate()
  }

  /**
   * 后台系统原因自动暂停规则（如撤权、TOOL_OUTCOME_UNKNOWN、删会话、备份恢复），
   * 不要求外部 If-Match，但仍记录 status_reason 与 status_message 并清空 next_run_at。
   */
  pauseBySystem(
    id: string,
    reason: AutomationStatusReason,
    message: string | null,
    now: string,
  ): Automation | null {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing || existing.status === 'archived') return existing
      this.db.prepare(`
        UPDATE automations
        SET status = 'paused', status_reason = ?, status_message = ?, next_run_at = NULL, updated_at = ?
        WHERE id = ?
      `).run(reason, message, now, id)
      return this.get(id)
    }).immediate()
  }

  /** 首次绑定 reuse 专属会话时回填 automations.session_id（不递增表单乐观锁 version）。 */
  bindReuseSession(id: string, sessionId: string): void {
    this.db.prepare(`
      UPDATE automations
      SET session_id = ?
      WHERE id = ? AND session_mode = 'reuse' AND session_id IS NULL
    `).run(sessionId, id)
  }

  /** 全量备份恢复后暂停所有恢复出的 enabled 规则，并把在途日志标为 needs_review。 */
  pauseAllAfterFullBackupRestore(now: string): { pausedAutomations: number; flaggedLogs: number } {
    return this.db.transaction(() => {
      const paused = this.db.prepare(`
        UPDATE automations
        SET status = 'paused',
            status_reason = 'BACKUP_RESTORED',
            status_message = '从历史全量备份恢复后已自动暂停，请核对配置与历史执行后再重新启用',
            next_run_at = NULL,
            updated_at = ?
        WHERE status = 'enabled'
      `).run(now)
      const flagged = this.db.prepare(`
        UPDATE automation_logs
        SET status = 'needs_review',
            reason_code = 'BACKUP_RESTORED',
            finished_at = ?
        WHERE status IN ('queued', 'running')
      `).run(now)
      return {
        pausedAutomations: paused.changes,
        flaggedLogs: flagged.changes,
      }
    }).immediate()
  }

  /** 永久删除规则及级联清理其全部日志；强校验非启用且无在途日志。 */
  delete(id: string, expectedRevision?: string): boolean {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) return false
      assertExpectedVersion(existing, expectedRevision)
      if (existing.status === 'enabled') {
        throw storeError('AUTOMATION_STATE_CONFLICT', '请先暂停或归档该自动化规则后再删除')
      }
      if (this.getActiveLog(id)) {
        throw storeError('AUTOMATION_BUSY', '自动化规则仍有未结束的执行任务，无法删除')
      }
      const deleted = this.db.prepare('DELETE FROM automations WHERE id = ?').run(id)
      return deleted.changes > 0
    }).immediate()
  }

  /**
   * 定时扫描短事务：有界拉取已到期 enabled 规则，逐条裁决 missed / skipped / queued 并推进 next_run_at。
   * - 离线过期（< schedulerReadyAt）或超 60 秒宽限：仅记 1 条 missed 日志并一步推进游标至未来（不补跑、不循环补日志）；
   * - 宽限内但已有活跃执行位，或上一轮结束时间覆盖计划分钟：记 1 条 skipped 日志并推进游标；
   * - 宽限内且空闲：记 1 条 queued 日志并推进游标（一次性同时置 completed）。
   */
  claimDueSchedulesBatch(
    nowMs: number,
    schedulerReadyAtMs: number,
    batchLimit = 32,
  ): ClaimedDueScheduleResult {
    const nowIso = new Date(nowMs).toISOString()
    return this.db.transaction(() => {
      const dueRows = this.db.prepare(`
        SELECT
          id, title, description, agent_id AS agentId, project_id AS projectId,
          session_mode AS sessionMode, schedule_kind AS scheduleKind, schedule_config AS scheduleConfig,
          time_zone AS timeZone, status, status_reason AS statusReason, status_message AS statusMessage,
          session_id AS sessionId, next_run_at AS nextRunAt, created_by AS createdBy,
          created_at AS createdAt, updated_at AS updatedAt, version
        FROM automations
        WHERE status = 'enabled' AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC, id ASC
        LIMIT ?
      `).all(nowIso, batchLimit) as AutomationRow[]

      const queuedLogs: AutomationLog[] = []
      let missedCount = 0
      let skippedCount = 0

      for (const raw of dueRows) {
        const auto = mapAutomation(raw)
        if (!auto.nextRunAt) continue
        const scheduledMs = Date.parse(auto.nextRunAt)
        const isOfflineMissed = scheduledMs < schedulerReadyAtMs
        const isGraceExpired = nowMs - scheduledMs >= SCHEDULE_GRACE_MS

        if (isOfflineMissed || isGraceExpired) {
          const reasonCode = isOfflineMissed ? 'OFFLINE_MISSED' : 'GRACE_EXPIRED'
          this.insertLog({
            id: createLogId(),
            automationId: auto.id,
            source: 'schedule',
            status: 'missed',
            scheduledAt: auto.nextRunAt,
            agentId: auto.agentId,
            sessionId: null,
            runId: null,
            reasonCode,
            createdAt: nowIso,
            startedAt: null,
            finishedAt: nowIso,
          })
          this.advanceScheduleCursor(auto, nowMs, nowIso)
          missedCount++
          continue
        }

        // 在 60 秒宽限期内：先查当前活跃占位，再查最近一条已收口执行是否占用了本计划分钟。
        const active = this.getActiveLog(auto.id)
        if (active) {
          this.insertLog({
            id: createLogId(),
            automationId: auto.id,
            source: 'schedule',
            status: 'skipped',
            scheduledAt: auto.nextRunAt,
            agentId: auto.agentId,
            sessionId: null,
            runId: null,
            reasonCode: active.status === 'queued' ? 'CAPACITY_QUEUED_BUSY' : 'ACTIVE_SLOT_BUSY',
            createdAt: nowIso,
            startedAt: null,
            finishedAt: nowIso,
          })
          this.advanceScheduleCursor(auto, scheduledMs, nowIso)
          skippedCount++
          continue
        }

        if (this.hasOverlappingFinishedLog(auto.id, scheduledMs)) {
          this.insertLog({
            id: createLogId(),
            automationId: auto.id,
            source: 'schedule',
            status: 'skipped',
            scheduledAt: auto.nextRunAt,
            agentId: auto.agentId,
            sessionId: null,
            runId: null,
            reasonCode: 'MINUTE_OCCUPIED',
            createdAt: nowIso,
            startedAt: null,
            finishedAt: nowIso,
          })
          this.advanceScheduleCursor(auto, scheduledMs, nowIso)
          skippedCount++
          continue
        }

        const createdLog: AutomationLog = {
          id: createLogId(),
          automationId: auto.id,
          source: 'schedule',
          status: 'queued',
          scheduledAt: auto.nextRunAt,
          agentId: auto.agentId,
          sessionId: null,
          runId: null,
          reasonCode: null,
          createdAt: nowIso,
          startedAt: null,
          finishedAt: null,
        }
        this.insertLog(createdLog)
        this.advanceScheduleCursor(auto, scheduledMs, nowIso)
        queuedLogs.push(createdLog)
      }

      return { queuedLogs, missedCount, skippedCount }
    }).immediate()
  }

  /**
   * 手动「立即运行」：不读写 next_run_at，不消耗一次性预约。
   * 若已有在途执行位，返回原在途日志并标记 alreadyRunning=true；否则登记新 queued 日志。
   */
  triggerManualRun(
    automationId: string,
    nowIso: string,
  ): { automation: Automation; log: AutomationLog; alreadyRunning: boolean } {
    return this.db.transaction(() => {
      const auto = this.get(automationId)
      if (!auto) throw storeError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
      if (!canManualRunAutomation(auto)) {
        throw storeError(
          'AUTOMATION_STATE_CONFLICT',
          auto.status === 'archived'
            ? '已归档的自动化规则不可运行'
            : `自动化规则因 ${auto.statusReason ?? '异常状态'} 已暂停，请先解决异常后再启用`,
        )
      }
      const active = this.getActiveLog(automationId)
      if (active) {
        return { automation: auto, log: active, alreadyRunning: true }
      }
      const log: AutomationLog = {
        id: createLogId(),
        automationId: auto.id,
        source: 'manual',
        status: 'queued',
        scheduledAt: null,
        agentId: auto.agentId,
        sessionId: null,
        runId: null,
        reasonCode: null,
        createdAt: nowIso,
        startedAt: null,
        finishedAt: null,
      }
      this.insertLog(log)
      return { automation: auto, log, alreadyRunning: false }
    }).immediate()
  }

  /** 派发建 Session/Run 前在全局日志固化预分配 ID，确保跨库崩溃重启可直接查主键防重。 */
  preallocateLogTargets(logId: string, sessionId: string, runId: string): AutomationLog | null {
    return this.db.transaction(() => {
      const existing = this.getLog(logId)
      if (!existing || existing.status !== 'queued') return existing
      const finalSessionId = existing.sessionId ?? sessionId
      const finalRunId = existing.runId ?? runId
      this.db.prepare(`
        UPDATE automation_logs
        SET session_id = ?, run_id = ?
        WHERE id = ? AND status = 'queued'
      `).run(finalSessionId, finalRunId, logId)
      return this.getLog(logId)
    }).immediate()
  }

  /** Agent 库 Run 提交成功后将日志推进为 running，并在 reuse 模式下同步回填规则 session_id。 */
  markLogRunning(logId: string, sessionId: string, runId: string, startedAt: string): AutomationLog | null {
    return this.db.transaction(() => {
      const existing = this.getLog(logId)
      if (!existing || (existing.status !== 'queued' && existing.status !== 'running')) return existing
      this.db.prepare(`
        UPDATE automation_logs
        SET status = 'running', session_id = ?, run_id = ?, started_at = COALESCE(started_at, ?)
        WHERE id = ? AND status IN ('queued', 'running')
      `).run(sessionId, runId, startedAt, logId)
      this.bindReuseSession(existing.automationId, sessionId)
      return this.getLog(logId)
    }).immediate()
  }

  /** 将在途日志收口为终态并写入 finished_at，释放单执行位。 */
  settleLog(
    logId: string,
    params: {
      status: Exclude<AutomationLogStatus, 'queued' | 'running' | 'skipped' | 'missed'>
      reasonCode?: string | null
      finishedAt: string
      sessionId?: string | null
      runId?: string | null
    },
  ): AutomationLog | null {
    return this.db.transaction(() => {
      const existing = this.getLog(logId)
      if (!existing || (existing.status !== 'queued' && existing.status !== 'running')) return existing
      this.db.prepare(`
        UPDATE automation_logs
        SET status = ?,
            reason_code = ?,
            session_id = COALESCE(?, session_id),
            run_id = COALESCE(?, run_id),
            finished_at = ?
        WHERE id = ? AND status IN ('queued', 'running')
      `).run(
        params.status,
        params.reasonCode ?? null,
        params.sessionId ?? null,
        params.runId ?? null,
        params.finishedAt,
        logId,
      )
      return this.getLog(logId)
    }).immediate()
  }

  getLog(logId: string): AutomationLog | null {
    const row = this.db.prepare(`
      SELECT
        id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
        agent_id AS agentId, session_id AS sessionId, run_id AS runId,
        reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
      FROM automation_logs
      WHERE id = ?
    `).get(logId) as AutomationLogRow | undefined
    return row ? mapLog(row) : null
  }

  getActiveLog(automationId: string): AutomationLog | null {
    const row = this.db.prepare(`
      SELECT
        id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
        agent_id AS agentId, session_id AS sessionId, run_id AS runId,
        reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
      FROM automation_logs
      WHERE automation_id = ? AND status IN ('queued', 'running')
      LIMIT 1
    `).get(automationId) as AutomationLogRow | undefined
    return row ? mapLog(row) : null
  }

  /** 查询最近一条日志（供列表页展示上次执行状态）。 */
  getLatestLog(automationId: string): AutomationLog | null {
    const row = this.db.prepare(`
      SELECT
        id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
        agent_id AS agentId, session_id AS sessionId, run_id AS runId,
        reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
      FROM automation_logs
      WHERE automation_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `).get(automationId) as AutomationLogRow | undefined
    return row ? mapLog(row) : null
  }

  /** 按受理时间和稳定 ID 有界列出处于 queued 或 running 的活跃日志。 */
  listActiveLogs(status?: 'queued' | 'running', limit = 64): readonly AutomationLog[] {
    const rows = status
      ? (this.db.prepare(`
          SELECT
            id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
            agent_id AS agentId, session_id AS sessionId, run_id AS runId,
            reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
          FROM automation_logs
          WHERE status = ?
          ORDER BY created_at ASC, id ASC
          LIMIT ?
        `).all(status, limit) as AutomationLogRow[])
      : (this.db.prepare(`
          SELECT
            id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
            agent_id AS agentId, session_id AS sessionId, run_id AS runId,
            reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
          FROM automation_logs
          WHERE status IN ('queued', 'running')
          ORDER BY created_at ASC, id ASC
          LIMIT ?
        `).all(limit) as AutomationLogRow[])
    return rows.map(mapLog)
  }

  /** 单表按 `(created_at DESC, id DESC)` 稳定游标分页读取规则执行日志。 */
  listLogsPage(
    automationId: string,
    cursor?: string,
    limit = 20,
  ): { logs: readonly AutomationLog[]; nextCursor: string | null } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw storeError('INVALID_ARGUMENTS', '分页大小必须为 1 到 100 的整数')
    }
    let boundary: { createdAt: string; id: string } | undefined
    if (cursor !== undefined) {
      boundary = decodeLogCursor(cursor, automationId)
    }
    const rows = boundary
      ? (this.db.prepare(`
          SELECT
            id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
            agent_id AS agentId, session_id AS sessionId, run_id AS runId,
            reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
          FROM automation_logs
          WHERE automation_id = ?
            AND (created_at < ? OR (created_at = ? AND id < ?))
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `).all(automationId, boundary.createdAt, boundary.createdAt, boundary.id, limit + 1) as AutomationLogRow[])
      : (this.db.prepare(`
          SELECT
            id, automation_id AS automationId, source, status, scheduled_at AS scheduledAt,
            agent_id AS agentId, session_id AS sessionId, run_id AS runId,
            reason_code AS reasonCode, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
          FROM automation_logs
          WHERE automation_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `).all(automationId, limit + 1) as AutomationLogRow[])
    const hasMore = rows.length > limit
    const selected = rows.slice(0, limit).map(mapLog)
    const last = selected.at(-1)
    return {
      logs: selected,
      nextCursor: hasMore && last ? encodeLogCursor(automationId, last.createdAt, last.id) : null,
    }
  }

  /**
   * 迟到扫描重叠判定：复用 idx_automation_logs_history 索引读取最近几条记录，
   * 检查最近收口的一轮执行是否在计划分钟内仍占用了执行位（如 10:02:20 退出 → 10:02:30 扫 10:02 仍跳过）。
   */
  private hasOverlappingFinishedLog(automationId: string, scheduledMs: number): boolean {
    const recentRows = this.db.prepare(`
      SELECT status, scheduled_at AS scheduledAt, created_at AS createdAt, finished_at AS finishedAt
      FROM automation_logs
      WHERE automation_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 10
    `).all(automationId) as Array<{
      status: AutomationLogStatus
      scheduledAt: string | null
      createdAt: string
      finishedAt: string | null
    }>
    for (const row of recentRows) {
      if (row.status === 'skipped' || row.status === 'missed' || !row.finishedAt) continue
      const finishedMs = Date.parse(row.finishedAt)
      const createdMs = Date.parse(row.createdAt)
      const startMs = row.scheduledAt ? Math.min(Date.parse(row.scheduledAt), createdMs) : createdMs
      if (finishedMs > scheduledMs && startMs < scheduledMs + SCHEDULE_GRACE_MS) {
        return true
      }
      if (finishedMs <= scheduledMs) return false
    }
    return false
  }

  private advanceScheduleCursor(auto: Automation, afterMs: number, nowIso: string): void {
    if (auto.scheduleKind === 'once') {
      // 一次性计划消费即结束，不随成功或失败重新启用。
      this.db.prepare(`
        UPDATE automations
        SET status = 'completed', status_reason = 'ONE_SHOT_COMPLETED', status_message = NULL,
            next_run_at = NULL, updated_at = ?
        WHERE id = ?
      `).run(nowIso, auto.id)
      return
    }
    const nextRunAt = computeNextRunAt(auto.scheduleKind, auto.scheduleConfig, auto.timeZone, afterMs)
    this.db.prepare(`
      UPDATE automations
      SET next_run_at = ?
      WHERE id = ?
    `).run(nextRunAt, auto.id)
  }

  private insertLog(log: AutomationLog): void {
    this.db.prepare(`
      INSERT INTO automation_logs (
        id, automation_id, source, status, scheduled_at,
        agent_id, session_id, run_id, reason_code,
        created_at, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      log.id,
      log.automationId,
      log.source,
      log.status,
      log.scheduledAt,
      log.agentId,
      log.sessionId,
      log.runId,
      log.reasonCode,
      log.createdAt,
      log.startedAt,
      log.finishedAt,
    )
  }
}

export function createAutomationId(): string {
  return `auto_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`
}

export function createLogId(): string {
  return `alog_${crypto.randomUUID()}`
}

function mapAutomation(row: AutomationRow): Automation {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    agentId: row.agentId,
    projectId: row.projectId,
    sessionMode: row.sessionMode,
    scheduleKind: row.scheduleKind,
    scheduleConfig: JSON.parse(row.scheduleConfig) as AutomationScheduleConfig,
    timeZone: row.timeZone,
    status: row.status,
    statusReason: row.statusReason,
    statusMessage: row.statusMessage,
    sessionId: row.sessionId,
    nextRunAt: row.nextRunAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: String(row.version),
  }
}

function mapLog(row: AutomationLogRow): AutomationLog {
  return {
    id: row.id,
    automationId: row.automationId,
    source: row.source,
    status: row.status,
    scheduledAt: row.scheduledAt,
    agentId: row.agentId,
    sessionId: row.sessionId,
    runId: row.runId,
    reasonCode: row.reasonCode,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  }
}

function assertExpectedVersion(existing: Automation, expectedRevision?: string): void {
  if (expectedRevision === undefined) return
  const expectedVersion = parsePositiveVersion(expectedRevision)
  if (expectedVersion === null || String(expectedVersion) !== existing.revision) {
    throw resourceVersionConflict('自动化规则已被其他操作修改，请刷新后重试', existing.revision)
  }
}

function encodeLogCursor(automationId: string, createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([automationId, createdAt, id])).toString('base64url')
}

function decodeLogCursor(cursor: string, automationId: string): { createdAt: string; id: string } {
  try {
    if (cursor.length > 4096) throw new Error('cursor too long')
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      parsed[0] !== automationId ||
      typeof parsed[1] !== 'string' ||
      typeof parsed[2] !== 'string'
    ) {
      throw new Error('invalid cursor')
    }
    return { createdAt: parsed[1], id: parsed[2] }
  } catch {
    throw storeError('INVALID_ARGUMENTS', '日志分页游标无效')
  }
}

function storeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
