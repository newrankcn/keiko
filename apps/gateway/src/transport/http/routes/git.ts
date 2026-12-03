import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AccessMode, AgentCatalog, AgentConfig, SessionStore } from '@keiko/protocol'
import { normalizeAgentId } from '@keiko/protocol'
import type { GitChanges, GitChangesBatchItem, GitChangesBatchResult, GitCommitMessageResult, GitCommitResult, GitFileDiff, GitPushResult } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import type { GitCommitService } from '../../../infrastructure/git-commit-service.js'
import type { AuthPrincipal } from '../../../infrastructure/rbac/auth-service.js'
import { resolveDirectoryAccessMode } from '../directory-access.js'

const LOCATION_FIELDS = ['agentId', 'path', 'sessionId', 'permissionMode']
const BATCH_LOCATION_FIELDS = ['agentId', 'paths', 'sessionId', 'permissionMode']
const MAX_BATCH_DIRECTORIES = 32
const BATCH_CONCURRENCY = 4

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

  /** 按会话或草稿权限解析真实目录；会话归属、到期与主体 full 权限边界与目录预览一致。 */
  const target = async (
    input: Record<string, unknown>,
    principal?: AuthPrincipal | null,
  ): Promise<{ agent: AgentConfig; directory: string; mode: AccessMode }> => {
    if (typeof input.agentId !== 'string' || !input.agentId.trim() || typeof input.path !== 'string' || !input.path.trim() ||
        input.path.length > 8192 || input.path.includes('\0')) {
      throw invalid('agentId 和 path 必须为非空字符串，path 为宿主绝对目录。')
    }
    const agentId = normalizeAgentId(input.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    const mode = await resolveDirectoryAccessMode(agent, store, input, {
      principal,
      enforcePrincipal: true,
    })
    return { agent, directory: workspaceService.resolveWorkingDirectory(input.path, mode), mode }
  }

  app.get('/v1/system/git-changes', { config: { authenticatedOnly: true } }, async (request, reply): Promise<GitChanges> => {
    reply.header('Cache-Control', 'no-store')
    const { directory } = await target(fields(request.query, LOCATION_FIELDS), request.authPrincipal)
    return gitCommits.changes(directory)
  })

  /** 批量读取多个已授权目录的只读改动摘要；受控并发执行，单目录失败不影响其他目录返回。 */
  app.post('/v1/system/git-changes/batch', { config: { authenticatedOnly: true } }, async (request, reply): Promise<GitChangesBatchResult> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, BATCH_LOCATION_FIELDS)
    if (typeof body.agentId !== 'string' || !body.agentId.trim()) {
      throw invalid('agentId 必须为非空字符串。')
    }
    const paths = parseBatchPaths(body.paths)
    const agentId = normalizeAgentId(body.agentId)
    const agent = dependencies.agents?.get(agentId) ??
      (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)
    if (!agent) throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
    const mode = await resolveDirectoryAccessMode(agent, store, body, {
      principal: request.authPrincipal,
      enforcePrincipal: true,
    })

    const items = await mapWithConcurrency(paths, BATCH_CONCURRENCY, async (path): Promise<GitChangesBatchItem> => {
      try {
        const directory = workspaceService.resolveWorkingDirectory(path, mode)
        return { path, changes: await gitCommits.changes(directory), error: null }
      } catch (cause) {
        const error = cause as { code?: unknown; message?: unknown } | null
        return {
          path,
          changes: null,
          error: {
            code: typeof error?.code === 'string' && error.code ? error.code : 'GIT_UNAVAILABLE',
            message: typeof error?.message === 'string' && error.message ? error.message : '无法读取 Git 改动。',
          },
        }
      }
    })
    return { items }
  })

  app.get('/v1/system/git-diff', { config: { authenticatedOnly: true } }, async (request, reply): Promise<GitFileDiff> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, [...LOCATION_FIELDS, 'file'])
    const file = query.file
    if (typeof file !== 'string' || !file || file.length > 4096 || file.includes('\0') || file.startsWith('/') ||
        /^[a-zA-Z]:[\\/]/.test(file) || file.split(/[\\/]/).includes('..')) {
      throw invalid('file 必须为改动列表返回的仓库相对路径。')
    }
    const { directory, mode } = await target(query, request.authPrincipal)
    const excludedRoots = mode === 'full' ? [] : workspaceService.getResourceAccessScope(directory).excludedRoots
    return gitCommits.diff(directory, file, excludedRoots)
  })

  app.post('/v1/system/git-commit', { config: { requiredPermission: 'workspace:write' } }, async (request): Promise<GitCommitResult> => {
    const body = fields(request.body, [...LOCATION_FIELDS, 'message', 'includeUnstaged'])
    if (typeof body.message !== 'string' || typeof body.includeUnstaged !== 'boolean') {
      throw invalid('message 必须为字符串，includeUnstaged 必须为布尔值。')
    }
    const message = body.message.trim()
    if (!message || message.length > 10_000 || message.includes('\0')) throw invalid('提交信息不能为空，最多 10000 字符。')
    const includeUnstaged = body.includeUnstaged
    const { directory } = await target(body, request.authPrincipal)
    return gitCommits.commit(directory, { message, includeUnstaged })
  })

  app.post('/v1/system/git-push', { config: { requiredPermission: 'workspace:write' } }, async (request): Promise<GitPushResult> => {
    const body = fields(request.body, [...LOCATION_FIELDS, 'remote'])
    const remote = body.remote
    if (remote !== null && (typeof remote !== 'string' || !remote || remote.length > 256 || remote.startsWith('-') ||
        /[\u0000-\u001f\u007f]/.test(remote))) {
      throw invalid('remote 必须为已有远端名称或 null。')
    }
    const { directory } = await target(body, request.authPrincipal)
    return gitCommits.push(directory, remote)
  })

  app.post('/v1/system/git-commit-message', { config: { requiredPermission: 'workspace:write' } }, async (request, reply): Promise<GitCommitMessageResult> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, [...LOCATION_FIELDS, 'includeUnstaged', 'modelId'])
    if (typeof body.includeUnstaged !== 'boolean') throw invalid('includeUnstaged 必须为布尔值。')
    if (body.modelId !== undefined && (typeof body.modelId !== 'string' || !body.modelId.trim() || body.modelId.length > 512)) {
      throw invalid('modelId 必须为非空字符串。')
    }
    const includeUnstaged = body.includeUnstaged
    const { agent, directory, mode } = await target(body, request.authPrincipal)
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

function parseBatchPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BATCH_DIRECTORIES) {
    throw invalid(`paths 必须为包含 1 到 ${MAX_BATCH_DIRECTORIES} 个宿主绝对目录的数组。`)
  }
  const unique: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 8192 || item.includes('\0')) {
      throw invalid('paths 中每项必须为非空宿主绝对目录。')
    }
    if (!seen.has(item)) {
      seen.add(item)
      unique.push(item)
    }
  }
  return unique
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await worker(items[index]!)
    }
  }))
  return results
}

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
