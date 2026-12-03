import { isAbsolute } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { gatewaySuccess } from '@keiko/protocol/gateway'
import { worktreeError } from '@keiko/workspace'
import type { ProjectWorktreeService } from '../../../infrastructure/project-worktree-service.js'

/** 工作树管理仅由已认证的显式 HTTP 请求触发；删除必须携带当前预览的修订。 */
export function registerWorktreeRoutes(app: FastifyInstance, worktrees: ProjectWorktreeService): void {
  app.get<{ Params: { projectId: string } }>('/v1/projects/:projectId/worktrees', { config: { authenticatedOnly: true } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return worktrees.list(request.params.projectId)
  })
  app.post<{ Params: { projectId: string } }>('/v1/projects/:projectId/worktrees', { config: { requiredPermission: 'projects:write' } }, async (request, reply) => {
    const body = object(request.body, ['branch', 'startPoint', 'targetPath', 'worktreePath'])
    const worktree = await worktrees.create(request.params.projectId, {
      branch: string(body.branch, 'branch', 256),
      ...(body.startPoint !== undefined ? { startPoint: string(body.startPoint, 'startPoint', 256) } : {}),
      ...(body.targetPath !== undefined ? { targetPath: path(body.targetPath) } : {}),
      ...(body.worktreePath !== undefined ? { worktreePath: path(body.worktreePath) } : {}),
    })
    return reply.status(201).send({ worktree })
  })
  app.post<{ Params: { projectId: string } }>('/v1/projects/:projectId/worktrees/removal-preview', { config: { requiredPermission: 'projects:write' } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const body = object(request.body, ['path'])
    return { preview: await worktrees.preview(request.params.projectId, path(body.path)) }
  })
  app.delete<{ Params: { projectId: string } }>('/v1/projects/:projectId/worktrees', { config: { requiredPermission: 'projects:write' } }, async (request) => {
    const body = object(request.body, ['path', 'revision', 'confirmIgnoredFiles'])
    if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision) ||
        body.confirmIgnoredFiles !== undefined && typeof body.confirmIgnoredFiles !== 'boolean') throw worktreeError('删除需要有效的 revision 和可选的 confirmIgnoredFiles。')
    await worktrees.remove(request.params.projectId, {
      path: path(body.path), revision: body.revision,
      confirmIgnoredFiles: body.confirmIgnoredFiles as boolean | undefined,
    })
    return gatewaySuccess(null)
  })
}

function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) throw worktreeError('请求包含不支持的字段。')
  return value as Record<string, unknown>
}

function string(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw worktreeError(`${field} 无效。`)
  return value.trim()
}

function path(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || !isAbsolute(value)) throw worktreeError('工作树目录必须是完整的绝对路径。')
  return value
}
