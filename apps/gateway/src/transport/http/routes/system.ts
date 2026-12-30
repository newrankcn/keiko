import { homedir } from 'node:os'
import type { FastifyInstance, FastifyRequest, RouteShorthandOptions } from 'fastify'
import type { AccessMode, AgentCatalog, AgentConfig, SandboxCapabilityPort, SessionStore } from '@keiko/protocol'
import { normalizeAgentId } from '@keiko/protocol'
import type { WorkspaceService } from '@keiko/workspace'
import type { ApplyKeikoUpdateInput, GitStatusBatchItem, GitStatusBatchResult, UpdateSystemSettingsInput } from '@keiko/protocol/gateway'
import { compareKeikoVersions, gatewaySuccess } from '@keiko/protocol/gateway'
import type { SystemSettingsService } from '../../../infrastructure/system-settings-service.js'
import type { WebUpdateService } from '../../../infrastructure/web-update-service.js'
import { parseRestartRequest, type GatewayRestartService } from '../../../infrastructure/gateway-restart.js'
import { readGitStatus } from '../../../infrastructure/git-status.js'
import { pickDirectoryNative } from '../../../infrastructure/native-directory-picker.js'
import { createSystemDirectory, listSystemDirectories } from '../../../infrastructure/system-directories.js'
import { listFileMentions } from '../../../infrastructure/file-mentions.js'
import { readFilePreview } from '../../../infrastructure/file-preview.js'
import { resolveDirectoryAccessMode } from '../directory-access.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 注册由 Gateway 宿主提供的跨平台系统能力。 */
export function registerSystemRoutes(app: FastifyInstance, dependencies: {
  workspaceService: WorkspaceService
  agentConfig: AgentConfig
  store: SessionStore
  agents?: AgentCatalog
  systemSettings?: SystemSettingsService
  systemUpdates?: WebUpdateService
  systemRestart?: Pick<GatewayRestartService, 'status' | 'operation' | 'submit'>
  sandboxCapabilities?: SandboxCapabilityPort
}): void {
  const settings = () => {
    if (!dependencies.systemSettings) {
      throw Object.assign(new Error('当前 Gateway 未提供系统设置。'), { code: 'SYSTEM_SETTINGS_UNAVAILABLE' })
    }
    return dependencies.systemSettings
  }

  const restartRoute: RouteShorthandOptions = { config: { requiredPermission: 'system:manage' },
    onSend: async (_request, reply, payload) => { reply.header('Cache-Control', 'no-store'); return payload },
  }
  app.get('/v1/system/restart', restartRoute, async (request) => {
    const query = request.query as { key?: unknown }
    if (Object.keys(query).some((key) => key !== 'key') || query.key !== undefined && typeof query.key !== 'string') {
      throw Object.assign(new Error('重启查询只接受操作键。'), { code: 'INVALID_ARGUMENTS' })
    }
    const service = dependencies.systemRestart
    if (typeof query.key === 'string') return gatewaySuccess(await service?.operation(query.key) ?? null)
    return service?.status() ?? { supported: false, reason: '请按原启动方式重启服务。', operation: null }
  })
  app.post('/v1/system/restart', restartRoute, async (request, reply) => {
    const { key, input } = parseRestartRequest(request.headers['idempotency-key'], request.body)
    const service = dependencies.systemRestart
    if (!service) throw Object.assign(new Error('请按原启动方式重启服务。'), { code: 'GATEWAY_RESTART_UNAVAILABLE' })
    const { operation, launch } = await service.submit(key, input)
    if (launch) {
      const afterResponse = () => {
        reply.raw.off('finish', afterResponse).off('close', afterResponse)
        setImmediate(launch)
      }
      if (reply.raw.destroyed || reply.raw.writableFinished) afterResponse()
      else reply.raw.once('finish', afterResponse).once('close', afterResponse)
    }
    return reply.status(202).send(operation)
  })

  app.get('/v1/system/updates/status', { config: { requiredPermission: 'system:manage' } }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!dependencies.systemUpdates) return { supported: false, active: false, operation: null, reason: '当前服务不支持页面更新。' }
    return dependencies.systemUpdates.status()
  })
  app.post('/v1/system/updates/apply', { config: { requiredPermission: 'system:manage' } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const input = request.body as ApplyKeikoUpdateInput
    if (!input || Array.isArray(input) || typeof input !== 'object' || ![3, 4].includes(Object.keys(input).length) ||
        Object.keys(input).some((key) => !['targetVersion', 'channel', 'registry', 'candidate'].includes(key)) ||
        typeof input.targetVersion !== 'string' || typeof input.channel !== 'string' || !input.channel || input.channel.length > 128 ||
        typeof input.registry !== 'string' || !input.registry || input.registry.length > 2048) {
      throw Object.assign(new Error('更新请求必须包含完整的目标版本、通道和检查源快照。'), { code: 'INVALID_ARGUMENTS' })
    }
    try { compareKeikoVersions(input.targetVersion, input.targetVersion) }
    catch { throw Object.assign(new Error('目标版本必须为完整 SemVer。'), { code: 'INVALID_ARGUMENTS' }) }
    if (!dependencies.systemUpdates) throw Object.assign(new Error('当前安装不支持页面更新。'), { code: 'KEIKO_UPDATE_UNSUPPORTED_INSTALLATION' })
    const key = request.headers['idempotency-key']
    if (typeof key !== 'string') throw Object.assign(new Error('必须提供 Idempotency-Key。'), { code: 'INVALID_ARGUMENTS' })
    return reply.status(202).send(await dependencies.systemUpdates.apply(key, input))
  })

  app.post('/v1/system/sandbox/probe', { config: { requiredPermission: 'system:manage' } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const raw = request.body
    if (
      raw !== undefined &&
      raw !== null &&
      (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw as Record<string, unknown>).length > 0)
    ) {
      throw Object.assign(new Error('沙盒自检接口不接受额外请求参数。'), { code: 'INVALID_ARGUMENTS' })
    }
    if (!dependencies.sandboxCapabilities) {
      throw Object.assign(new Error('当前 Gateway 未装配本地沙盒能力服务。'), { code: 'SANDBOX_UNAVAILABLE' })
    }
    const sandbox = dependencies.sandboxCapabilities.reprobe
      ? await dependencies.sandboxCapabilities.reprobe()
      : dependencies.sandboxCapabilities.getSummary()
    return { sandbox }
  })

  app.get('/v1/system/settings', { config: { requiredPermission: 'system:manage' } }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const current = settings().getSettings()
    setEntityTag(reply, current.revision)
    return current
  })
  app.put('/v1/system/settings', { config: { requiredPermission: 'system:manage' } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const updated = settings().updateSettings(request.body as UpdateSystemSettingsInput, parseIfMatch(request))
    setEntityTag(reply, updated.revision)
    return updated
  })
  app.post('/v1/system/updates/check', { config: { requiredPermission: 'system:manage' } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const service = settings()
    const controller = new AbortController()
    const onAborted = () => controller.abort()
    const onClosed = () => { if (!reply.raw.writableFinished) controller.abort() }
    request.raw.once('aborted', onAborted)
    reply.raw.once('close', onClosed)
    try { return await service.checkForUpdates(controller.signal) }
    finally {
      request.raw.removeListener('aborted', onAborted)
      reply.raw.removeListener('close', onClosed)
    }
  })

  /** 目录浏览与新建共用同一权限上下文；省略 agentId 时固定按 Auto access 校验。 */
  const resolveSystemDirectoryMode = async (
    request: FastifyRequest,
    context: { agentId?: unknown; sessionId?: unknown; permissionMode?: unknown },
  ): Promise<AccessMode> => {
    if (typeof context.agentId !== 'string') return 'auto'
    const agentId = normalizeAgentId(context.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    return resolveDirectoryAccessMode(agent, dependencies.store, context, {
      principal: request.authPrincipal,
      enforcePrincipal: true,
    })
  }

  // Web 目录选择直接浏览宿主文件夹，无需服务器具备图形桌面。
  app.get('/v1/system/directories', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply) => {
    reply.header('Cache-Control', 'no-store')
    const query = request.query as { path?: unknown; agentId?: unknown; sessionId?: unknown; permissionMode?: unknown }
    if (
      (query.path !== undefined && (typeof query.path !== 'string' || !query.path.trim() || query.path.length > 8192 || query.path.includes('\0'))) ||
      (query.agentId !== undefined && (typeof query.agentId !== 'string' || !query.agentId.trim())) ||
      (query.agentId === undefined && (query.sessionId !== undefined || query.permissionMode !== undefined))
    ) {
      throw Object.assign(new Error('path 必须为有效绝对路径，权限上下文须同时提供 agentId。'), { code: 'INVALID_ARGUMENTS' })
    }
    const mode = await resolveSystemDirectoryMode(request, query)
    return listSystemDirectories(dependencies.workspaceService, typeof query.path === 'string' ? query.path : homedir(), mode)
  })

  // 在已存在的宿主目录内新建单个直属文件夹；写入需要写权限，只读账号仅可浏览。
  app.post('/v1/system/directories', { config: { requiredPermission: ['chat:write', 'project:write', 'agent:manage'] } }, async (request: FastifyRequest, reply) => {
    reply.header('Cache-Control', 'no-store')
    const raw = request.body
    const body = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
    const { path: parent, name, agentId, sessionId, permissionMode } = body
    if (
      Object.keys(body).some((key) => !['path', 'name', 'agentId', 'sessionId', 'permissionMode'].includes(key)) ||
      typeof parent !== 'string' || !parent.trim() || parent.length > 8192 || parent.includes('\0') ||
      typeof name !== 'string' || !name || name.length > 255 ||
      (agentId !== undefined && (typeof agentId !== 'string' || !agentId.trim())) ||
      (agentId === undefined && (sessionId !== undefined || permissionMode !== undefined))
    ) {
      throw Object.assign(new Error('path 与 name 必须有效，权限上下文须同时提供 agentId。'), { code: 'INVALID_ARGUMENTS' })
    }
    const mode = await resolveSystemDirectoryMode(request, { agentId, sessionId, permissionMode })
    const created = await createSystemDirectory(dependencies.workspaceService, parent, name, mode)
    return reply.status(201).send(created)
  })

  app.post('/v1/system/pick-directory', { config: { requiredPermission: ['chat:write', 'project:write', 'agent:manage'] } }, async (request: FastifyRequest) => {
    const body = (request.body || {}) as { prompt?: string }
    return pickDirectoryNative(body.prompt)
  })

  app.get('/v1/system/file-mentions', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply) => {
    const query = request.query as { agentId?: unknown; path?: unknown; query?: unknown; sessionId?: unknown; permissionMode?: unknown }
    if (
      typeof query.agentId !== 'string' || !query.agentId.trim() ||
      typeof query.path !== 'string' || !query.path.trim() ||
      (query.query !== undefined && (typeof query.query !== 'string' || query.query.length > 256))
    ) {
      throw Object.assign(new Error('agentId/path must be non-empty strings and query at most 256 characters'), { code: 'INVALID_ARGUMENTS' })
    }
    const agentId = normalizeAgentId(query.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    const mode = await resolveDirectoryAccessMode(agent, dependencies.store, query, {
      principal: request.authPrincipal,
      enforcePrincipal: true,
    })
    const directory = dependencies.workspaceService.resolveWorkingDirectory(query.path, mode)
    const excludedRoots = mode === 'full' ? [] : dependencies.workspaceService.getResourceAccessScope(directory).excludedRoots
    reply.header('Cache-Control', 'no-store')
    return listFileMentions(directory, typeof query.query === 'string' ? query.query : '', excludedRoots)
  })

  app.get('/v1/system/file-preview', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply) => {
    reply.header('Cache-Control', 'no-store')
    const query = request.query as { agentId?: unknown; directory?: unknown; path?: unknown; sessionId?: unknown; permissionMode?: unknown }
    if (
      typeof query.agentId !== 'string' || !query.agentId.trim() ||
      typeof query.directory !== 'string' || !query.directory.trim() ||
      typeof query.path !== 'string' || !query.path.trim() || query.path.length > 8192 || query.path.includes('\0')
    ) {
      throw Object.assign(new Error('agentId/directory/path must be non-empty strings with a valid file path'), { code: 'INVALID_ARGUMENTS' })
    }
    const agentId = normalizeAgentId(query.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    const mode = await resolveDirectoryAccessMode(agent, dependencies.store, query, {
      principal: request.authPrincipal,
      enforcePrincipal: true,
    })
    const directory = dependencies.workspaceService.resolveWorkingDirectory(query.directory, mode)
    const excludedRoots = mode === 'full' ? [] : dependencies.workspaceService.getResourceAccessScope(directory).excludedRoots
    return readFilePreview(directory, query.path, excludedRoots)
  })

  app.get('/v1/system/git-status', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply) => {
    const query = request.query as { agentId?: unknown; path?: unknown; sessionId?: unknown; permissionMode?: unknown }
    if (
      typeof query.agentId !== 'string' || !query.agentId.trim() ||
      typeof query.path !== 'string' || !query.path.trim()
    ) {
      throw Object.assign(new Error('agentId and path must be non-empty strings'), { code: 'INVALID_ARGUMENTS' })
    }
    const agentId = normalizeAgentId(query.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) {
      throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    }
    const mode = await resolveDirectoryAccessMode(agent, dependencies.store, query, {
      principal: request.authPrincipal,
      enforcePrincipal: true,
    })
    const directory = dependencies.workspaceService.resolveWorkingDirectory(query.path, mode)
    reply.header('Cache-Control', 'no-store')
    return readGitStatus(directory)
  })

  /** 批量查询多个目录的只读 Git 分支状态；受控并发执行，单目录不可访问时返回 unavailable。 */
  app.post('/v1/system/git-status/batch', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply): Promise<GitStatusBatchResult> => {
    const raw = request.body
    const allowed = ['agentId', 'paths', 'sessionId', 'permissionMode']
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => !allowed.includes(key))) {
      throw Object.assign(new Error('请求包含不支持的字段。'), { code: 'INVALID_ARGUMENTS' })
    }
    const body = raw as { agentId?: unknown; paths?: unknown; sessionId?: unknown; permissionMode?: unknown }
    if (typeof body.agentId !== 'string' || !body.agentId.trim()) {
      throw Object.assign(new Error('agentId must be a non-empty string'), { code: 'INVALID_ARGUMENTS' })
    }
    if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > 32) {
      throw Object.assign(new Error('paths must contain 1 to 32 directory paths'), { code: 'INVALID_ARGUMENTS' })
    }
    const uniquePaths: string[] = []
    const seen = new Set<string>()
    for (const item of body.paths) {
      if (typeof item !== 'string' || !item.trim() || item.length > 8192 || item.includes('\0')) {
        throw Object.assign(new Error('paths entries must be non-empty directory strings'), { code: 'INVALID_ARGUMENTS' })
      }
      if (!seen.has(item)) {
        seen.add(item)
        uniquePaths.push(item)
      }
    }
    const agentId = normalizeAgentId(body.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) {
      throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    }
    const mode = await resolveDirectoryAccessMode(agent, dependencies.store, body, {
      principal: request.authPrincipal,
      enforcePrincipal: true,
    })
    reply.header('Cache-Control', 'no-store')

    const items = new Array<GitStatusBatchItem>(uniquePaths.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, uniquePaths.length) }, async () => {
      for (let index = next++; index < uniquePaths.length; index = next++) {
        const path = uniquePaths[index]!
        try {
          const directory = dependencies.workspaceService.resolveWorkingDirectory(path, mode)
          items[index] = { path, status: await readGitStatus(directory) }
        } catch {
          items[index] = { path, status: { status: 'unavailable' } }
        }
      }
    }))
    return { items }
  })
}
