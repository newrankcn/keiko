import { isAccessMode, resolveSessionPermissionMode, type AccessMode, type AgentConfig, type Session, type SessionStore } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES, type DirectoryAccessContext } from '@keiko/protocol/gateway'
import { principalHasPermission, type AuthPrincipal } from '../../infrastructure/rbac/auth-service.js'

/** 目录权限解析附加选项；HTTP 路由统一开启主体权限收口，防止绕过敏感目录排除。 */
export interface DirectoryAccessResolveOptions {
  principal?: AuthPrincipal | null
  enforcePrincipal?: boolean
}

/** 预览沿用所属会话的权限偏好；草稿尚无会话时使用显式选择或 Agent 默认值，并按主体权限收口 full 模式。 */
export async function resolveDirectoryAccessMode(
  agent: AgentConfig,
  store: SessionStore,
  context: Partial<Record<keyof DirectoryAccessContext, unknown>>,
  options?: DirectoryAccessResolveOptions,
): Promise<AccessMode> {
  return (await resolveDirectoryAccess(agent, store, context, options)).mode
}

/** 返回同一次校验使用的会话快照，避免目录和权限分别读取到不同的会话版本。 */
export async function resolveDirectoryAccess(
  agent: AgentConfig,
  store: SessionStore,
  context: Partial<Record<keyof DirectoryAccessContext, unknown>>,
  options?: DirectoryAccessResolveOptions,
): Promise<{ mode: AccessMode; session?: Session }> {
  if (agent.executionMode === 'sandbox') {
    throw Object.assign(new Error('沙盒模式智能体不支持访问宿主机目录、Git 或终端'), {
      code: 'PATH_FORBIDDEN',
    })
  }
  if (context.permissionMode != null && !isAccessMode(context.permissionMode)) {
    throw Object.assign(new Error('permissionMode must be auto, full or null'), { code: 'INVALID_ARGUMENTS' })
  }
  const canFullAccess = !options?.enforcePrincipal
    || Boolean(options.principal && principalHasPermission(options.principal, 'chat:full_access'))
  if (context.permissionMode === 'full' && !canFullAccess) {
    throw Object.assign(new Error('当前账号缺少以完全访问模式浏览目录的权限（chat:full_access）'), {
      code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
    })
  }
  let resolved: AccessMode
  let session: Session | undefined
  if (context.sessionId !== undefined) {
    if (typeof context.sessionId !== 'string' || !context.sessionId.trim()) {
      throw Object.assign(new Error('sessionId must be a non-empty string'), { code: 'INVALID_ARGUMENTS' })
    }
    session = await store.getSession(context.sessionId) ?? undefined
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    if (session.executionMode === 'sandbox') {
      throw Object.assign(new Error('沙盒会话不支持访问宿主机目录、Git 或终端'), {
        code: 'PATH_FORBIDDEN',
      })
    }
    if (session.agentId !== agent.id) {
      throw Object.assign(new Error('Session belongs to another Agent'), { code: 'INVALID_ARGUMENTS' })
    }
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
      throw Object.assign(new Error('Session history has expired'), { code: 'SESSION_EXPIRED' })
    }
    resolved = resolveSessionPermissionMode(session, agent)
  } else {
    resolved = context.permissionMode ?? agent.accessMode ?? 'auto'
  }
  // 无 chat:full_access 主体浏览已有 full 会话或 full 智能体目录时降级为 auto，强制保留 excludedRoots。
  if (resolved === 'full' && !canFullAccess) {
    resolved = 'auto'
  }
  return { mode: resolved, session }
}
