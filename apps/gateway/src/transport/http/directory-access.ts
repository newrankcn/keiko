import { isAccessMode, resolveSessionPermissionMode, type AccessMode, type AgentConfig, type SessionStore } from '@keiko/protocol'
import type { DirectoryAccessContext } from '@keiko/protocol/gateway'

/** 预览沿用所属会话的权限偏好；草稿尚无会话时使用显式选择或 Agent 默认值。 */
export async function resolveDirectoryAccessMode(
  agent: AgentConfig,
  store: SessionStore,
  context: Partial<Record<keyof DirectoryAccessContext, unknown>>,
): Promise<AccessMode> {
  if (context.permissionMode != null && !isAccessMode(context.permissionMode)) {
    throw Object.assign(new Error('permissionMode must be auto, full or null'), { code: 'INVALID_ARGUMENTS' })
  }
  if (context.sessionId !== undefined) {
    if (typeof context.sessionId !== 'string' || !context.sessionId.trim()) {
      throw Object.assign(new Error('sessionId must be a non-empty string'), { code: 'INVALID_ARGUMENTS' })
    }
    const session = await store.getSession(context.sessionId)
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    if (session.agentId !== agent.id) {
      throw Object.assign(new Error('Session belongs to another Agent'), { code: 'INVALID_ARGUMENTS' })
    }
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
      throw Object.assign(new Error('Session history has expired'), { code: 'SESSION_EXPIRED' })
    }
    return resolveSessionPermissionMode(session, agent)
  }
  return context.permissionMode ?? agent.accessMode ?? 'auto'
}
