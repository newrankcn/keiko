import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AccessMode, AgentCatalog, AgentConfig, SessionStore } from '@keiko/protocol'
import { normalizeAgentId } from '@keiko/protocol'
import type { GitChanges, GitCommitMessageResult, GitCommitResult, GitFileDiff, GitPushResult } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import type { GitCommitService } from '../../../infrastructure/git-commit-service.js'
import { resolveDirectoryAccessMode } from '../directory-access.js'

const LOCATION_FIELDS = ['agentId', 'path', 'sessionId', 'permissionMode']

/**
 * 注册用户显式发起的 Git 改动查询、提交、推送与提交信息生成接口。
 * 目录沿用 git-status 的授权解析；写操作只接受仓库根目录，不接收任意 Git 参数。
 */
export function registerGitRoutes(app: FastifyInstance, dependencies: {
  gitCommits: GitCommitService
  workspaceService: WorkspaceService
  agentConfig: AgentConfig
  store: SessionStore
  agents?: AgentCatalog
}): void {
  const { gitCommits, workspaceService, store } = dependencies

  /** 按会话或草稿权限解析真实目录；会话归属和到期规则与目录预览一致。 */
  const target = async (input: Record<string, unknown>): Promise<{ agent: AgentConfig; directory: string; mode: AccessMode }> => {
    if (typeof input.agentId !== 'string' || !input.agentId.trim() || typeof input.path !== 'string' || !input.path.trim() ||
        input.path.length > 8192 || input.path.includes('\0')) {
      throw invalid('agentId 和 path 必须为非空字符串，path 为宿主绝对目录。')
    }
    const agentId = normalizeAgentId(input.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    const mode = await resolveDirectoryAccessMode(agent, store, input)
    return { agent, directory: workspaceService.resolveWorkingDirectory(input.path, mode), mode }
  }

  app.get('/v1/system/git-changes', async (request, reply): Promise<GitChanges> => {
    reply.header('Cache-Control', 'no-store')
    const { directory } = await target(fields(request.query, LOCATION_FIELDS))
    return gitCommits.changes(directory)
  })

  app.get('/v1/system/git-diff', async (request, reply): Promise<GitFileDiff> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, [...LOCATION_FIELDS, 'file'])
    const file = query.file
    if (typeof file !== 'string' || !file || file.length > 4096 || file.includes('\0') || file.startsWith('/') ||
        /^[a-zA-Z]:[\\/]/.test(file) || file.split(/[\\/]/).includes('..')) {
      throw invalid('file 必须为改动列表返回的仓库相对路径。')
    }
    const { directory, mode } = await target(query)
    const excludedRoots = mode === 'full' ? [] : workspaceService.getResourceAccessScope(directory).excludedRoots
    return gitCommits.diff(directory, file, excludedRoots)
  })

  app.post('/v1/system/git-commit', async (request): Promise<GitCommitResult> => {
    const body = fields(request.body, [...LOCATION_FIELDS, 'message', 'includeUnstaged'])
    if (typeof body.message !== 'string' || typeof body.includeUnstaged !== 'boolean') {
      throw invalid('message 必须为字符串，includeUnstaged 必须为布尔值。')
    }
    const message = body.message.trim()
    if (!message || message.length > 10_000 || message.includes('\0')) throw invalid('提交信息不能为空，最多 10000 字符。')
    const includeUnstaged = body.includeUnstaged
    const { directory } = await target(body)
    return gitCommits.commit(directory, { message, includeUnstaged })
  })

  app.post('/v1/system/git-push', async (request): Promise<GitPushResult> => {
    const body = fields(request.body, [...LOCATION_FIELDS, 'remote'])
    const remote = body.remote
    if (remote !== null && (typeof remote !== 'string' || !remote || remote.length > 256 || remote.startsWith('-') ||
        /[\u0000-\u001f\u007f]/.test(remote))) {
      throw invalid('remote 必须为已有远端名称或 null。')
    }
    const { directory } = await target(body)
    return gitCommits.push(directory, remote)
  })

  app.post('/v1/system/git-commit-message', async (request, reply): Promise<GitCommitMessageResult> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, [...LOCATION_FIELDS, 'includeUnstaged', 'modelId'])
    if (typeof body.includeUnstaged !== 'boolean') throw invalid('includeUnstaged 必须为布尔值。')
    if (body.modelId !== undefined && (typeof body.modelId !== 'string' || !body.modelId.trim() || body.modelId.length > 512)) {
      throw invalid('modelId 必须为非空字符串。')
    }
    const includeUnstaged = body.includeUnstaged
    const { agent, directory, mode } = await target(body)
    // 有会话时使用会话模型（未设置则继承 Agent），忽略请求中的 modelId；草稿使用显式模型或 Agent 默认值。
    const session = typeof body.sessionId === 'string' ? await store.getSession(body.sessionId) : null
    const modelId = session ? session.modelId ?? agent.modelId : (body.modelId as string | undefined) ?? agent.modelId
    if (!modelId) throw Object.assign(new Error('当前会话和 Agent 均未配置模型，请先选择模型。'), { code: 'MODEL_NOT_FOUND' })
    const excludedRoots = mode === 'full' ? [] : workspaceService.getResourceAccessScope(directory).excludedRoots
    return { message: await withAbort(request, reply, (signal) => gitCommits.generateMessage(directory, { modelId, includeUnstaged, excludedRoots }, signal)) }
  })
}

/** 客户端断开时取消模型调用；响应已写完的关闭不视为取消。 */
async function withAbort<T>(request: FastifyRequest, reply: FastifyReply, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const onAborted = () => controller.abort()
  const onClosed = () => { if (!reply.raw.writableFinished) controller.abort() }
  request.raw.once('aborted', onAborted)
  reply.raw.once('close', onClosed)
  try { return await action(controller.signal) } finally {
    request.raw.removeListener('aborted', onAborted)
    reply.raw.removeListener('close', onClosed)
  }
}

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw invalid('请求包含不支持的字段。')
  }
  return value as Record<string, unknown>
}

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
