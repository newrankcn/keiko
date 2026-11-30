import type Database from 'better-sqlite3'
import { agentDeleteArgs } from '../job-arguments.js'

/** 从已校验的全局库恢复删除隔离，再允许发现和打开其他 Agent 库。 */
export function unresolvedAgentDeletions(db: Database.Database): Set<string> {
  const rows = db.prepare("SELECT args FROM jobs WHERE type = 'agent.delete' AND status NOT IN ('succeeded', 'cancelled')").all() as { args: string }[]
  return new Set(rows.map((row) => agentDeleteArgs({ args: JSON.parse(row.args) }).agentId))
}
