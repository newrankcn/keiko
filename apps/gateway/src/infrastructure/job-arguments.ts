import { normalizeAgentId, parseSessionKey, type AgentDeleteArgs, type BusinessJob, type ChannelMessagesCleanupArgs, type SessionDeleteArgs } from '@keiko/protocol'

/** 仅接受本版本固定参数；未知参数不得释放门禁或触发文件操作。 */
export function agentDeleteArgs(job: Pick<BusinessJob, 'args'>): AgentDeleteArgs {
  const args = job.args as unknown as AgentDeleteArgs
  if (!args || args.version !== 1 || normalizeAgentId(args.agentId) !== args.agentId ||
      typeof args.requestKey !== 'string' || !/^[a-f0-9]{64}$/.test(args.requestKey) ||
      ![args.impactRevision, args.definitionDigest, args.routingDigest, args.routingAfterDigest].every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
      !Array.isArray(args.accounts) || !args.accounts.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256) ||
      !Array.isArray(args.projects) || !args.projects.every((item) => typeof item.id === 'string' && /^[a-f0-9]{64}$/.test(item.digest)) ||
      !identity(args.agentDirectory) || args.workspace !== null && !identity(args.workspace)) throw factsConflict()
  return args
}
/** 删除参数固定原实体及创建键范围；未知来源、跨 Agent 身份和重复键都拒绝执行。 */
export function sessionDeleteArgs(job: Pick<BusinessJob, 'args'>): SessionDeleteArgs {
  const args = job.args as unknown as SessionDeleteArgs
  if (!args || args.version !== 1 || normalizeAgentId(args.agentId) !== args.agentId ||
      typeof args.operationId !== 'string' || !args.operationId || typeof args.sessionId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(args.sessionId) ||
      typeof args.deletedAt !== 'string' || !Number.isFinite(Date.parse(args.deletedAt)) ||
      args.directory !== null && !identity(args.directory) ||
      !['manual', 'history', 'project'].includes(args.source) ||
      !Array.isArray(args.creationKeyHashes) || !args.creationKeyHashes.every((key) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) ||
      new Set(args.creationKeyHashes).size !== args.creationKeyHashes.length ||
      !args.session || typeof args.session.sessionKey !== 'string' || typeof args.session.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(args.session.createdAt))) throw factsConflict()
  try { if (parseSessionKey(args.session.sessionKey).agentId !== args.agentId) throw factsConflict() }
  catch { throw factsConflict() }
  return args
}

function identity(value: unknown): boolean {
  const entry = value as { dev?: unknown; ino?: unknown } | null
  return Boolean(entry && typeof entry.dev === 'string' && /^\d+$/.test(entry.dev) &&
    typeof entry.ino === 'string' && /^\d+$/.test(entry.ino))
}
export function factsConflict(): Error & { code: string } {
  return Object.assign(new Error('已确认操作范围与当前事实不一致，清理已阻断'), { code: 'JOB_FACTS_CONFLICT' })
}

/** 清理 Job 仅接受固定范围；会话 ID 与删除时刻不能由动态进度改写。 */
export function channelCleanupArgs(job: Pick<BusinessJob, 'args'>): ChannelMessagesCleanupArgs {
  const args = job.args as unknown as ChannelMessagesCleanupArgs
  if (!args || args.version !== 1 || normalizeAgentId(args.agentId) !== args.agentId || !['session','terminal'].includes(args.scope)) throw factsConflict()
  if (args.scope === 'session' && (!args.operationId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(args.sessionId) || !Number.isFinite(Date.parse(args.deletedAt)))) throw factsConflict()
  return args
}
