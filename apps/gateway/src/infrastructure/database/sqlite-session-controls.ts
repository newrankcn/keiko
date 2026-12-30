import type Database from 'better-sqlite3'
import { isRunTerminalStatus, parseQuestionItems, parseSessionKey, type RunCancelReason, type RunQuestion, type RunStatus, type Session, type TaskGroupUpdatedEventData } from '@keiko/protocol'
import { assertStoredRecord } from './sqlite-record-validation.js'
import { stringifyStorageJson } from './sqlite-value-validation.js'
import { SqliteSessionInputs } from './sqlite-session-inputs.js'
import { SqliteTaskGroups } from './sqlite-task-groups.js'

/** Web 与渠道共用的会话切换；必须和接收/排重处于同一事务，旧指针不匹配时拒绝覆盖。 */
export function replaceSessionRoute(db: Database.Database, expectedSessionId: string | null, session: Session): void {
  assertTransaction(db)
  const route = db.prepare('SELECT current_session_id AS id FROM session_routes WHERE session_key = ?')
    .get(session.sessionKey) as { id: string | null } | undefined
  if ((route?.id ?? null) !== expectedSessionId) throw Object.assign(new Error('Session route has changed'), { code: 'SESSION_ROUTE_CHANGED' })
  if (expectedSessionId) {
    db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ? AND status = 'active'").run(expectedSessionId)
    // 已入队的 Web 任务可在历史会话运行，尚未开始的主动投递随旧路由关闭。
    db.prepare(`UPDATE channel_outbox_messages SET status = 'cancelled', result_code = 'CHANNEL_ROUTE_INVALID', updated_at = ?
      WHERE content_kind = 'web_final_text' AND status = 'pending'
        AND inbox_id IN (SELECT id FROM channel_inbox_messages WHERE session_id = ?)`).run(session.createdAt, expectedSessionId)
  }
  db.prepare('INSERT INTO sessions (id, session_key, agent_id, created_at) VALUES (?, ?, ?, ?)')
    .run(session.id, session.sessionKey, session.agentId, session.createdAt)
  db.prepare(`INSERT INTO session_routes (session_key, current_session_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(session_key) DO UPDATE SET current_session_id = excluded.current_session_id, updated_at = excluded.updated_at`)
    .run(session.sessionKey, session.id, session.createdAt)
}

/** 统一登记取消意图及问题关闭；重复调用保留首次事实，执行器通过 Runtime.cancel 完成中断收口。 */
export function requestRunCancellation(db: Database.Database, runId: string, timestamp: string, reason: RunCancelReason,
  fromStatuses?: readonly RunStatus[]): boolean {
  assertTransaction(db)
  const run = db.prepare('SELECT r.session_id AS sessionId, r.status, s.session_key AS sessionKey FROM runs r JOIN sessions s ON s.id = r.session_id WHERE r.id = ?')
    .get(runId) as { sessionId: string; status: RunStatus; sessionKey: string } | undefined
  if (!run || isRunTerminalStatus(run.status) || run.status === 'cancelling' || fromStatuses && !fromStatuses.includes(run.status)) return false
  db.prepare("UPDATE runs SET status = 'cancelling', result_code = ?, updated_at = ? WHERE id = ?").run(reason, timestamp, runId)
  const inputs = new SqliteSessionInputs(db)
  if (parseSessionKey(run.sessionKey).kind !== 'automation' && !isSharedChannelSession(run.sessionKey) && inputs.queue(run.sessionId)) {
    inputs.pause(run.sessionId, 'USER_CANCELLED')
  }
  let seq = (db.prepare('SELECT coalesce(max(seq),0) AS seq FROM run_events WHERE session_id = ? AND run_id = ? AND seq IS NOT NULL')
    .get(run.sessionId, runId) as { seq: number }).seq
  const append = (type: 'question.resolved' | 'task_group.updated' | 'run.cancel_requested', data: unknown) => {
    const record = { sessionId: run.sessionId, runId, seq: ++seq, type, timestamp, data }
    assertStoredRecord(db, record)
    db.prepare('INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(run.sessionId, runId, seq, type, timestamp, stringifyStorageJson(data))
  }
  const questions = db.prepare("SELECT id, tool_call_id AS toolCallId, questions, created_at AS createdAt FROM run_questions WHERE run_id = ? AND status = 'pending'")
    .all(runId) as { id: string; toolCallId: string; questions: string; createdAt: string }[]
  for (const row of questions) {
    const question: RunQuestion = { id: row.id, runId, toolCallId: row.toolCallId, questions: parseQuestionItems({ questions: JSON.parse(row.questions) }),
      status: 'cancelled', answers: null, createdAt: row.createdAt, resolvedAt: timestamp }
    db.prepare("UPDATE run_questions SET status = 'cancelled', resolved_at = ? WHERE id = ?").run(timestamp, row.id)
    append('question.resolved', { question })
  }
  const paused = new SqliteTaskGroups(db).pauseForRun({ sessionId: run.sessionId, runId, reason: 'stopped', now: timestamp })
  if (paused) {
    append('task_group.updated', {
      reason: paused.reason, group: paused.group, currentTaskGroup: paused.currentTaskGroup,
    } satisfies TaskGroupUpdatedEventData)
  }
  append('run.cancel_requested', { reason })
  return true
}

/** 群组、频道和共享私聊中的一方失败或取消时，其他来源仍可继续。 */
export function isSharedChannelSession(sessionKey: string): boolean {
  try {
    const parts = parseSessionKey(sessionKey)
    return parts.kind === 'group' || parts.kind === 'channel' || parts.kind === 'direct' && parts.dmScope === 'main'
  } catch { return false }
}

function assertTransaction(db: Database.Database): void {
  if (!db.inTransaction) throw Object.assign(new Error('Session controls require a business transaction'), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
