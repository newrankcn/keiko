import type Database from 'better-sqlite3'
import type { BusinessJob, JobJson, JobListInput, JobStatus, JobStore, JobSummary } from '@keiko/protocol'
import { assertStorageEnum, stringifyStorageJson } from './sqlite-value-validation.js'

const JOB_STATUSES = ['queued', 'running', 'retry_wait', 'blocked', 'succeeded', 'failed', 'cancelled'] as const satisfies readonly JobStatus[]

/** 全局 Job 存储不参与业务去重；args 仅在 INSERT 中写入。 */
export class SqliteJobStore implements JobStore {
  constructor(private readonly db: Database.Database) {}

  /** 新任务在单条 INSERT 前核验状态并序列化参数和可空结果，非法值不落盘。 */
  create(job: BusinessJob): void {
    assertStorageEnum(job.status, JOB_STATUSES, 'Job status')
    this.db.prepare(`INSERT INTO jobs (id, type, status, args, result, execute_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(job.id, job.type, job.status, stringifyStorageJson(job.args),
      job.result === null ? null : stringifyStorageJson(job.result), job.executeAt, job.createdAt, job.updatedAt)
  }
  get(id: string): BusinessJob | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Row | undefined
    return row ? mapJob(row) : null
  }
  list(input: JobListInput = {}): readonly BusinessJob[] {
    const limit = Math.max(1, Math.min(100, input.limit ?? 50))
    return (this.db.prepare(`SELECT * FROM jobs WHERE (? IS NULL OR type = ?) AND (? IS NULL OR status = ?)
      AND (? IS NULL OR (created_at, id) < (SELECT created_at, id FROM jobs WHERE id = ?)) ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(input.type ?? null, input.type ?? null, input.status ?? null, input.status ?? null,
        input.before ?? null, input.before ?? null, limit) as Row[]).map(mapJob)
  }
  byType(type: string): readonly BusinessJob[] {
    return (this.db.prepare('SELECT * FROM jobs WHERE type = ? ORDER BY created_at, id').all(type) as Row[]).map(mapJob)
  }
  due(now: string, limit: number, after?: Pick<JobSummary, 'executeAt' | 'createdAt' | 'id'>): readonly BusinessJob[] {
    return (this.db.prepare(`SELECT * FROM jobs WHERE status IN ('queued', 'retry_wait') AND execute_at <= ?
      AND (? IS NULL OR (execute_at, created_at, id) > (?, ?, ?))
      ORDER BY execute_at, created_at, id LIMIT ?`).all(now, after?.id ?? null, after?.executeAt ?? null,
        after?.createdAt ?? null, after?.id ?? null, limit) as Row[]).map(mapJob)
  }
  /** 仅转换匹配原状态的任务；状态和结果在写入前校验，返回是否命中一行。 */
  transition(id: string, expected: JobStatus, status: JobStatus, result: JobJson, executeAt?: string): boolean {
    assertStorageEnum(expected, JOB_STATUSES, 'expected Job status')
    assertStorageEnum(status, JOB_STATUSES, 'Job status')
    return this.db.prepare(`UPDATE jobs SET status = ?, result = ?, execute_at = COALESCE(?, execute_at), updated_at = ?
      WHERE id = ? AND status = ?`).run(status, result === null ? null : stringifyStorageJson(result), executeAt ?? null,
        new Date().toISOString(), id, expected).changes === 1
  }
  prune(before: string): void {
    this.db.prepare("DELETE FROM jobs WHERE status IN ('succeeded', 'cancelled') AND updated_at < ?").run(before)
  }
}

type Row = { id: string; type: string; status: JobStatus; args: string; result: string | null;
  execute_at: string; created_at: string; updated_at: string }
function mapJob(row: Row): BusinessJob {
  assertStorageEnum(row.status, JOB_STATUSES, 'Job status')
  return { id: row.id, type: row.type, status: row.status, args: JSON.parse(row.args) as JobJson,
    result: row.result === null ? null : JSON.parse(row.result) as JobJson,
    executeAt: row.execute_at, createdAt: row.created_at, updatedAt: row.updated_at }
}
