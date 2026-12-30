import { createSessionId } from '@keiko/pi-runtime'
import type { CreateSessionOptions } from '@keiko/protocol/gateway'
import type { RequestOptions } from '@keiko/protocol/extension'
import crypto from 'node:crypto'
import {
  buildKeikoSessionKey,
  buildSessionKey,
  normalizeAgentId,
  normalizeSessionTitle,
  parseSessionExecutionSettings,
  isSessionMode,
  isAccessMode,
  parseSessionKey,
  type AgentConfig,
  type AgentCatalog,
  type AgentExecutionMode,
  type SandboxCapabilityPort,
  type SessionStore,
  type Session,
} from '@keiko/protocol'

/** HTTP 与 Extension 共用创建事务，幂等、来源、执行模式继承和项目绑定规则只有这一份实现。 */
export async function createLocalSession(
  dependencies: {
    store: SessionStore
    agentConfig: AgentConfig
    agents?: AgentCatalog
    sandboxCapabilities?: SandboxCapabilityPort
  },
  input: CreateSessionOptions,
  options?: RequestOptions & { idempotencyKey?: string },
): Promise<{ session: Session; created: boolean }> {
  const { store, agentConfig, agents, sandboxCapabilities } = dependencies
  const body = (input ?? {}) as {
    sessionKey?: unknown
    agentId?: unknown
    projectId?: unknown
    workDirectory?: unknown
    modelId?: unknown
    thinkingLevel?: unknown
    title?: unknown
    mode?: unknown
    permissionMode?: unknown
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      body.projectId !== undefined && body.projectId !== null && (typeof body.projectId !== 'string' || !body.projectId.trim())) {
    throw Object.assign(new Error('projectId must be a non-empty string or null'), { code: 'INVALID_ARGUMENTS' })
  }
  if (body.mode !== undefined && !isSessionMode(body.mode)) {
    throw Object.assign(new Error('mode must be normal or plan'), { code: 'INVALID_ARGUMENTS' })
  }
  if (body.permissionMode != null && !isAccessMode(body.permissionMode)) {
    throw Object.assign(new Error('permissionMode must be auto, full or null'), { code: 'INVALID_ARGUMENTS' })
  }
  if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') {
    throw Object.assign(new Error('title must be a string or null'), { code: 'INVALID_ARGUMENTS' })
  }
  if (body.workDirectory !== undefined && body.workDirectory !== null &&
      (typeof body.workDirectory !== 'string' || !body.workDirectory || body.workDirectory.length > 4096 || body.workDirectory.includes('\0'))) {
    throw Object.assign(new Error('workDirectory must be an absolute path or null'), { code: 'INVALID_ARGUMENTS' })
  }
  if (Object.hasOwn(body, 'workingDirectory')) {
    throw Object.assign(new Error('workingDirectory was removed; use workDirectory'), { code: 'INVALID_ARGUMENTS' })
  }
  if (Object.hasOwn(body, 'executionMode') || Object.hasOwn(body, 'executionEnvironment')) {
    throw Object.assign(new Error('Session executionMode is inherited from the target Agent and cannot be overridden'), { code: 'INVALID_ARGUMENTS' })
  }
  const settings = parseSessionExecutionSettings(body)
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : null
  const title = typeof body.title === 'string' ? normalizeSessionTitle(body.title, 120) : null
  if (
    body.sessionKey !== undefined &&
    (typeof body.sessionKey !== 'string' || !body.sessionKey.trim())
  ) {
    throw Object.assign(new Error('sessionKey must be a non-empty string when provided'), {
      code: 'INVALID_ARGUMENTS',
    })
  }
  if (body.agentId !== undefined && (typeof body.agentId !== 'string' || !body.agentId.trim())) {
    throw Object.assign(new Error('agentId must be a non-empty string when provided'), {
      code: 'INVALID_ARGUMENTS',
    })
  }

  const idempotencyKey = options?.idempotencyKey
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.length ||
      idempotencyKey.length > 256 || idempotencyKey.trim() !== idempotencyKey || /[\u0000-\u001f\u007f]/.test(idempotencyKey))) {
    throw Object.assign(new Error('Idempotency-Key must be a stable ID of 1–256 characters'), { code: 'INVALID_ARGUMENTS' })
  }
  const requestDigest = typeof idempotencyKey === 'string'
    ? crypto.createHash('sha256').update(`session.create:${idempotencyKey}`).digest('hex') : undefined
  const prior = requestDigest ? await store.getSessionByCreationKey(requestDigest) : null
  const keyParts = typeof body.sessionKey === 'string'
    ? parseSessionKey(body.sessionKey)
    : prior ? parseSessionKey(prior.sessionKey) : undefined
  const requestedSessionKey = keyParts ? buildSessionKey(keyParts) : undefined
  if (prior && requestedSessionKey !== prior.sessionKey) {
    throw Object.assign(new Error('Idempotency key is already bound to another SessionKey'), { code: 'IDEMPOTENCY_CONFLICT' })
  }
  const explicitAgentId = typeof body.agentId === 'string'
    ? normalizeAgentId(body.agentId.trim())
    : undefined
  if (keyParts && keyParts.kind !== 'local') {
    throw Object.assign(new Error('HTTP clients cannot create external channel Sessions'), {
      code: 'SESSION_CHANNEL_MISMATCH',
    })
  }
  const sessionId = prior?.id ?? createSessionId()
  const keyAgentId = keyParts?.agentId
  if (explicitAgentId && keyAgentId && explicitAgentId !== keyAgentId) {
    throw Object.assign(new Error('agentId does not match the SessionKey Agent prefix'), {
      code: 'INVALID_ARGUMENTS',
    })
  }
  const existing = prior ?? (requestedSessionKey ? await store.getSessionByKey(requestedSessionKey) : undefined)

  if (existing) {
    const existingMode: AgentExecutionMode = existing.executionMode ?? 'host'
    for (const key of ['modelId', 'thinkingLevel', 'workDirectory'] as const) {
      if (settings[key] !== undefined && JSON.stringify(settings[key] ?? null) !== JSON.stringify(existing[key] ?? null)) {
        throw Object.assign(new Error('SessionKey is already using different execution preferences'), { code: 'IDEMPOTENCY_CONFLICT' })
      }
    }
    if (body.permissionMode !== undefined && (body.permissionMode ?? null) !== (existing.permissionMode ?? null)) {
      throw Object.assign(new Error('SessionKey is already using another permission mode'), { code: 'IDEMPOTENCY_CONFLICT' })
    }
    if (body.workDirectory !== undefined && (body.workDirectory ?? null) !== (existing.workDirectory ?? null)) {
      throw Object.assign(new Error('SessionKey is already using another directory'), { code: 'IDEMPOTENCY_CONFLICT' })
    }
    if (body.projectId !== undefined && existing.projectId !== projectId) {
      throw Object.assign(new Error('SessionKey belongs to another project'), { code: 'SESSION_PROJECT_CONFLICT' })
    }
    if (explicitAgentId && existing.agentId !== explicitAgentId) {
      throw Object.assign(new Error('SessionKey is already bound to another Agent'), {
        code: 'SESSION_KEY_CONFLICT',
      })
    }
    const targetAgent = agents ? agents.get(existing.agentId) : (existing.agentId === agentConfig.id ? agentConfig : undefined)
    if (targetAgent && existingMode !== (targetAgent.executionMode ?? 'host')) {
      throw Object.assign(new Error('会话执行模式与智能体当前配置不一致，请新建会话'), {
        code: 'SANDBOX_EXECUTION_MODE_MISMATCH',
      })
    }
    await store.getOrCreateSessionByKey({ sessionKey: existing.sessionKey, session: existing,
      projectSpecified: body.projectId !== undefined, creationKeyHash: requestDigest })
    return { session: existing, created: false }
  }

  const agentId = explicitAgentId ?? keyAgentId ?? agentConfig.id
  const targetAgent = agents ? agents.get(agentId) : (agentId === agentConfig.id ? agentConfig : undefined)
  if (!targetAgent) {
    throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
  }
  const executionMode: AgentExecutionMode = targetAgent.executionMode ?? 'host'
  if (executionMode === 'sandbox') {
    if (!sandboxCapabilities) {
      throw Object.assign(new Error('沙盒执行环境当前不可用'), { code: 'SANDBOX_UNAVAILABLE' })
    }
    sandboxCapabilities.assertAvailable()
    if (projectId !== null) {
      throw Object.assign(new Error('沙盒模式会话不支持关联项目'), { code: 'INVALID_ARGUMENTS' })
    }
    if (body.workDirectory !== undefined && body.workDirectory !== null) {
      throw Object.assign(new Error('沙盒模式会话不支持指定宿主工作目录'), { code: 'INVALID_ARGUMENTS' })
    }
    if (body.sessionKey !== undefined) {
      throw Object.assign(new Error('沙盒模式会话不支持自定义会话路由键'), { code: 'INVALID_ARGUMENTS' })
    }
    if (body.mode !== undefined && body.mode !== 'normal') {
      throw Object.assign(new Error('沙盒模式会话仅支持 normal 工作模式'), { code: 'INVALID_ARGUMENTS' })
    }
  }

  const sessionKey = requestedSessionKey ?? buildKeikoSessionKey(agentId, requestDigest ? `request_${requestDigest}` : `local_${crypto.randomUUID()}`)
  const result = await store.getOrCreateSessionByKey({
    sessionKey,
    creationKeyHash: requestDigest,
    projectSpecified: body.projectId !== undefined,
    session: {
      id: sessionId,
      sessionKey,
      agentId,
      executionMode,
      title,
      ...settings,
      mode: (body.mode ?? 'normal') as Session['mode'],
      permissionMode: body.permissionMode as Session['permissionMode'],
      createdAt: new Date().toISOString(),
      projectId,
      workDirectory: executionMode === 'sandbox' ? null : (body.workDirectory as string | null | undefined),
      status: 'active',
    },
  })
  if (result.session.agentId !== agentId) {
    throw Object.assign(new Error('SessionKey is already bound to another Agent'), {
      code: 'SESSION_KEY_CONFLICT',
    })
  }
  return result
}
