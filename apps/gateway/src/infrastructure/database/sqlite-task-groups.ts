import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  TASK_GROUP_PAGE_SIZE,
  TASK_GROUP_STATE_RECORD_TYPE,
  isTaskGroupId,
  parseTaskGroupStateRecord,
  parseTodoItems,
  parseWriteTaskGroupInput,
  type SessionTaskGroup,
  type SessionTaskGroupPage,
  type SessionTaskGroupSummary,
  type TaskGroupChangeReason,
  type TaskGroupStateRecord,
  type TaskGroupStatus,
  type WriteTaskGroupInput,
} from '@keiko/protocol'
import { insertStoredRecord } from './sqlite-record-validation.js'
import { stringifyStorageJson } from './sqlite-value-validation.js'

interface TaskGroupRow {
  groupId: string
  sessionId: string
  title: string
  status: TaskGroupStatus
  todos: string
  lastRunId: string | null
  revision: number
  createdAt: string
  updatedAt: string
}

interface TaskGroupSummaryRow {
  groupId: string
  sessionId: string
  title: string
  status: TaskGroupStatus
  lastRunId: string | null
  revision: number
  createdAt: string
  updatedAt: string
}

interface CursorPayload {
  sessionId: string
  watermark: string | null
  updatedAt: string
  groupId: string
}

export interface TaskGroupMutationOutcome {
  group: SessionTaskGroup
  currentTaskGroup: SessionTaskGroup | null
  reason: TaskGroupChangeReason
  switchedGroup?: SessionTaskGroup
}

const COLUMNS = 'group_id AS groupId, session_id AS sessionId, title, status, todos, last_run_id AS lastRunId, revision, created_at AS createdAt, updated_at AS updatedAt'
const SUMMARY_COLUMNS = 'group_id AS groupId, session_id AS sessionId, title, status, last_run_id AS lastRunId, revision, created_at AS createdAt, updated_at AS updatedAt'

/**
 * 会话任务组的 SQLite 同步存储边界；所有写入均须处于调用方的 Agent 库事务内。
 * 每次变更同步写入 session_task_groups 投影与 session.task_group.state 历史记录，
 * 以便 edit 重开精确回滚以及分页游标水位核验。
 */
export class SqliteTaskGroups {
  constructor(private readonly db: Database.Database) {}

  /** 按会话与业务 groupId 读取完整任务组；不存在返回 null。 */
  get(sessionId: string, groupId: string): SessionTaskGroup | null {
    if (!isTaskGroupId(groupId)) return null
    const row = this.db.prepare(
      `SELECT ${COLUMNS} FROM session_task_groups WHERE session_id = ? AND group_id = ?`,
    ).get(sessionId, groupId) as TaskGroupRow | undefined
    return row ? mapRow(row) : null
  }

  /** 读取当前会话优先任务组：active 优先，否则按更新时间倒序取最近一条 paused，否则 null。 */
  current(sessionId: string): SessionTaskGroup | null {
    const active = this.db.prepare(
      `SELECT ${COLUMNS} FROM session_task_groups WHERE session_id = ? AND status = 'active'`,
    ).get(sessionId) as TaskGroupRow | undefined
    if (active) return mapRow(active)
    const paused = this.db.prepare(
      `SELECT ${COLUMNS} FROM session_task_groups WHERE session_id = ? AND status = 'paused' ORDER BY updated_at DESC, group_id DESC LIMIT 1`,
    ).get(sessionId) as TaskGroupRow | undefined
    return paused ? mapRow(paused) : null
  }

  /**
   * 按更新时间倒序有界分页读取任务组摘要，不含步骤正文。
   * 游标绑定 sessionId 与任务组变更水位，任一变化抛出 TASK_GROUP_CURSOR_INVALID。
   */
  page(sessionId: string, cursor?: string): SessionTaskGroupPage {
    const read = (): SessionTaskGroupPage => {
      const latest = this.db.prepare(
        `SELECT CAST(run_events.id AS TEXT) AS watermark FROM run_events WHERE session_id = ? AND type = ? ORDER BY run_events.id DESC LIMIT 1`,
      ).get(sessionId, TASK_GROUP_STATE_RECORD_TYPE) as { watermark: string } | undefined
      const watermark = latest?.watermark ?? null

      let after: CursorPayload | null = null
      if (cursor !== undefined) {
        after = parseCursor(cursor)
        if (after.sessionId !== sessionId || after.watermark !== watermark) {
          throw taskGroupError('TASK_GROUP_CURSOR_INVALID', '任务列表已变化，请重新读取第一页。')
        }
      }

      const rows = (after
        ? this.db.prepare(
            `SELECT ${SUMMARY_COLUMNS} FROM session_task_groups
             WHERE session_id = ? AND (updated_at < ? OR (updated_at = ? AND group_id < ?))
             ORDER BY updated_at DESC, group_id DESC LIMIT ?`,
          ).all(sessionId, after.updatedAt, after.updatedAt, after.groupId, TASK_GROUP_PAGE_SIZE + 1)
        : this.db.prepare(
            `SELECT ${SUMMARY_COLUMNS} FROM session_task_groups
             WHERE session_id = ?
             ORDER BY updated_at DESC, group_id DESC LIMIT ?`,
          ).all(sessionId, TASK_GROUP_PAGE_SIZE + 1)) as TaskGroupSummaryRow[]

      const taskGroups = rows.slice(0, TASK_GROUP_PAGE_SIZE).map(mapSummaryRow)
      const last = taskGroups.at(-1)
      return {
        sessionId,
        taskGroups,
        nextCursor: rows.length > TASK_GROUP_PAGE_SIZE && last
          ? Buffer.from(JSON.stringify({
              sessionId,
              watermark,
              updatedAt: last.updatedAt,
              groupId: last.groupId,
            } satisfies CursorPayload)).toString('base64url')
          : null,
      }
    }
    return this.db.inTransaction ? read() : this.db.transaction(read).deferred()
  }

  /**
   * 同事务创建或更新任务组：
   * - 新建时固定 title，分配 tg_<uuid> 与 revision=1；
   * - 更新时保持原 title 不变，拒绝修改已结束（completed/cancelled）任务组；
   * - 全部步骤完结时自动推导为 completed/cancelled；
   * - 激活另一组时，同事务先暂停原 active 组以满足单 active 约束。
   */
  applyWrite(params: {
    sessionId: string
    runId: string
    input: WriteTaskGroupInput
    now: string
  }): TaskGroupMutationOutcome {
    this.assertTransaction()
    const { sessionId, runId, now } = params
    const request = parseWriteTaskGroupInput(params.input)
    const existing = request.groupId === null ? null : this.get(sessionId, request.groupId)
    if (request.groupId !== null && !existing) {
      throw taskGroupError('TASK_GROUP_NOT_FOUND', '当前会话中不存在该任务组。')
    }
    if (existing && (existing.status === 'completed' || existing.status === 'cancelled')) {
      throw taskGroupError('TASK_GROUP_CONFLICT', '已结束的任务组不能继续修改，请为新目标创建新的任务组。')
    }

    const unfinished = request.todos.some((todo) => todo.status === 'pending' || todo.status === 'in_progress')
    const status: TaskGroupStatus = request.status === 'cancelled'
      ? 'cancelled'
      : unfinished
        ? request.status
        : request.todos.every((todo) => todo.status === 'cancelled')
          ? 'cancelled'
          : 'completed'

    let switchedGroup: SessionTaskGroup | undefined
    const active = this.getActive(sessionId)
    if (status === 'active' && active && active.groupId !== existing?.groupId) {
      switchedGroup = {
        ...active,
        status: 'paused',
        revision: active.revision + 1,
        updatedAt: now,
      }
      this.upsertAndRecord(switchedGroup, runId, 'switched', now)
    }

    const group: SessionTaskGroup = existing
      ? {
          ...existing,
          status,
          todos: request.todos,
          lastRunId: runId,
          revision: existing.revision + 1,
          updatedAt: now,
        }
      : {
          groupId: `tg_${randomUUID()}`,
          sessionId,
          title: request.title!,
          status,
          todos: request.todos,
          lastRunId: runId,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        }

    this.upsertAndRecord(group, runId, 'write', now)
    return {
      group,
      currentTaskGroup: this.current(sessionId),
      reason: 'write',
      switchedGroup,
    }
  }

  /**
   * Run 结束、停止、失败或重启恢复时，暂停当前仍由该 Run 接管的 active 任务组。
   * 无关 Run（lastRunId 不匹配）或已结束/已暂停组保持不变。
   */
  pauseForRun(params: {
    sessionId: string
    runId: string
    reason: Extract<TaskGroupChangeReason, 'run_ended' | 'stopped' | 'failed' | 'restarted'>
    now: string
  }): TaskGroupMutationOutcome | null {
    this.assertTransaction()
    const { sessionId, runId, reason, now } = params
    const active = this.getActive(sessionId)
    if (!active || active.lastRunId !== runId) return null
    const paused: SessionTaskGroup = {
      ...active,
      status: 'paused',
      revision: active.revision + 1,
      updatedAt: now,
    }
    this.upsertAndRecord(paused, runId, reason, now)
    return {
      group: paused,
      currentTaskGroup: this.current(sessionId),
      reason,
    }
  }

  /**
   * 从 run_events 中残留的 session.task_group.state 历史精确重建某会话的任务组投影。
   * 用于 edit 重开丢弃最后一轮 Run 变更后的事务回滚。
   */
  rebuildForSession(sessionId: string): void {
    this.assertTransaction()
    this.db.prepare('DELETE FROM session_task_groups WHERE session_id = ?').run(sessionId)
    const rows = this.db.prepare(
      `SELECT data FROM run_events WHERE session_id = ? AND type = ? ORDER BY id ASC`,
    ).all(sessionId, TASK_GROUP_STATE_RECORD_TYPE) as Array<{ data: string }>
    const latest = new Map<string, TaskGroupStateRecord>()
    for (const row of rows) {
      const record = parseTaskGroupStateRecord(JSON.parse(row.data))
      latest.set(record.group.groupId, record)
    }
    // 非 active 组先写入，避免满足单 active 部分唯一索引前发生短暂冲突。
    const ordered = [...latest.values()].sort(
      (a, b) => Number(a.group.status === 'active') - Number(b.group.status === 'active'),
    )
    for (const record of ordered) {
      this.upsertProjection({ ...record.group, sessionId })
    }
  }

  private getActive(sessionId: string): SessionTaskGroup | null {
    const row = this.db.prepare(
      `SELECT ${COLUMNS} FROM session_task_groups WHERE session_id = ? AND status = 'active'`,
    ).get(sessionId) as TaskGroupRow | undefined
    return row ? mapRow(row) : null
  }

  private upsertAndRecord(
    group: SessionTaskGroup,
    runId: string,
    reason: TaskGroupChangeReason,
    timestamp: string,
  ): void {
    this.upsertProjection(group)
    const { sessionId, ...withoutSession } = group
    const stateRecord: TaskGroupStateRecord = {
      version: 1,
      reason,
      group: withoutSession,
    }
    insertStoredRecord(this.db, {
      sessionId,
      runId,
      seq: null,
      type: TASK_GROUP_STATE_RECORD_TYPE,
      timestamp,
      data: stateRecord,
    })
  }

  private upsertProjection(group: SessionTaskGroup): void {
    this.db.prepare(`
      INSERT INTO session_task_groups (
        group_id, session_id, title, status, todos, last_run_id, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, group_id) DO UPDATE SET
        status = excluded.status,
        todos = excluded.todos,
        last_run_id = excluded.last_run_id,
        revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(
      group.groupId,
      group.sessionId,
      group.title,
      group.status,
      stringifyStorageJson(group.todos),
      group.lastRunId,
      group.revision,
      group.createdAt,
      group.updatedAt,
    )
  }

  private assertTransaction(): void {
    if (!this.db.inTransaction) {
      throw Object.assign(new Error('Task group mutations require a business transaction'), {
        code: 'STORAGE_CONSISTENCY_ERROR',
      })
    }
  }
}

function mapRow(row: TaskGroupRow): SessionTaskGroup {
  return {
    ...mapSummaryRow(row),
    todos: parseTodoItems(JSON.parse(row.todos), { allowEmpty: false }),
  }
}

function mapSummaryRow(row: TaskGroupSummaryRow): SessionTaskGroupSummary {
  return {
    groupId: row.groupId,
    sessionId: row.sessionId,
    title: row.title,
    status: row.status,
    lastRunId: row.lastRunId,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function parseCursor(cursor: string): CursorPayload {
  try {
    if (!cursor || cursor.length > 2048) throw new Error('cursor too long')
    const raw: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('cursor not object')
    const record = raw as Record<string, unknown>
    if (
      typeof record.sessionId !== 'string' || !record.sessionId ||
      !(record.watermark === null || (typeof record.watermark === 'string' && record.watermark.length > 0)) ||
      typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt)) ||
      !isTaskGroupId(record.groupId)
    ) {
      throw new Error('cursor fields invalid')
    }
    return {
      sessionId: record.sessionId,
      watermark: record.watermark,
      updatedAt: record.updatedAt,
      groupId: record.groupId,
    }
  } catch {
    throw taskGroupError('TASK_GROUP_CURSOR_INVALID', '任务列表已变化，请重新读取第一页。')
  }
}

function taskGroupError(code: 'TASK_GROUP_NOT_FOUND' | 'TASK_GROUP_CONFLICT' | 'TASK_GROUP_CURSOR_INVALID', message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
