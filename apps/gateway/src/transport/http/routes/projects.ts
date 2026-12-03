import { parseCreateProjectInput, parseProjectUpdate, optionalProjectString } from '../../../infrastructure/project-input.js'
import { gatewaySuccess } from '@keiko/protocol/gateway'
import crypto from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  AgentConfig,
  AgentCatalog,
  Project,
  SessionStore,
} from '@keiko/protocol'
import { normalizeAgentId } from '@keiko/protocol'
import type { WorkspaceService } from '@keiko/workspace'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 项目管理统一维护资料和引用保护；文件夹沿用资源策略，不创建物理目录。 */
export function registerProjectRoutes(
  app: FastifyInstance,
  dependencies: {
    store: SessionStore
    workspaceService: WorkspaceService
    agentConfig: AgentConfig
    agents?: AgentCatalog
  },
): void {
  const { store, workspaceService, agentConfig, agents } = dependencies

  const assertAgentExists = (agentId: string | undefined) => {
    if (!agentId) return
    if (agents ? !agents.has(agentId) : agentId !== agentConfig.id) {
      throw Object.assign(new Error(`Agent not found: ${agentId}`), {
        code: 'AGENT_NOT_FOUND',
      })
    }
  }

  app.get('/v1/projects', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
    const query = request.query as { agentId?: unknown }
    const agentId = optionalProjectString(query.agentId, 'agentId', 128)
    const normalized = agentId ? normalizeAgentId(agentId) : undefined
    assertAgentExists(normalized)
    return { projects: await store.listProjects(normalized) }
  })

  app.get('/v1/projects/:projectId', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { projectId } = request.params as { projectId: string }
    const project = await store.getProject(projectId)
    if (!project) throw notFound(projectId)
    setEntityTag(reply, project.revision)
    return { project }
  })

  app.post('/v1/projects', { config: { requiredPermission: 'projects:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const input = parseCreateProjectInput(request.body)
    const agentId = input.agentId ? normalizeAgentId(input.agentId) : undefined
    assertAgentExists(agentId)
    const now = new Date().toISOString()
    const project: Project = {
      ...input, agentId,
      id: `project_${crypto.randomUUID()}`,
      directory: workspaceService.resolveWorkingDirectory(input.directory),
      additionalDirectories: input.additionalDirectories?.map((directory) => workspaceService.resolveWorkingDirectory(directory)) ?? [],
      createdAt: now, updatedAt: now,
    }
    const created = await store.createProject(project)
    setEntityTag(reply, created.revision)
    return reply.status(201).send({ project: created })
  })

  app.post('/v1/projects/:projectId', { config: { requiredPermission: 'projects:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { projectId } = request.params as { projectId: string }
    const expectedRevision = parseIfMatch(request)
    const input = parseProjectUpdate(request.body)
    if (input.agentId) input.agentId = normalizeAgentId(input.agentId)
    assertAgentExists(input.agentId ?? undefined)
    if (input.directory !== undefined) input.directory = workspaceService.resolveWorkingDirectory(input.directory)
    if (input.additionalDirectories !== undefined) input.additionalDirectories = input.additionalDirectories.map((directory) => workspaceService.resolveWorkingDirectory(directory))
    const project = await store.updateProject(projectId, input, expectedRevision)
    if (!project) throw notFound(projectId)
    setEntityTag(reply, project.revision)
    return { project }
  })

  app.delete('/v1/projects/:projectId', { config: { requiredPermission: 'projects:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { projectId } = request.params as { projectId: string }
    const expectedRevision = parseIfMatch(request)
    if (!await store.deleteProject(projectId, expectedRevision)) throw notFound(projectId)
    return reply.status(200).send(gatewaySuccess(null))
  })


}


function notFound(id: string): Error {
  return Object.assign(new Error(`Project not found: ${id}`), {
    code: 'PROJECT_NOT_FOUND',
  })
}
