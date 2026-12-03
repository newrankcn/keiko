import type { FastifyInstance } from 'fastify'
import { gatewayRoutePath } from '../request-path.js'
import type { AgentMemoryPort, MemoryRecallPort, HistorySearchInput, HistoryGetInput, MemoryExplainInput, WriteMemoryDocumentInput, SessionStore, HistoryStoragePort } from '@keiko/protocol'
import { managementMemoryGuard } from '../../../infrastructure/agent-history-service.js'
import { readMemoryRecallAudit } from '../../../infrastructure/memory-recall-audit.js'
import { normalizeAgentId } from '@keiko/protocol'
import { parseIfMatch, resolveDocumentPrecondition, setEntityTag } from '../concurrency.js'

/** Agent 记忆管理仅访问固定 Markdown 来源，不提供任意路径浏览或档案配置写入。 */
export function registerMemoryRoutes(app: FastifyInstance, memory: AgentMemoryPort, recall?: MemoryRecallPort, facts?: SessionStore & HistoryStoragePort): void {
  const memoryManage = { config: { requiredPermission: 'memory:manage' as const } }
  app.addHook('onSend', async (request, reply) => { if (gatewayRoutePath(request)?.includes('/memory')) reply.header('Cache-Control', 'no-store') })
  if (facts) app.get<{ Params: { agentId: string }; Querystring: { runId: string } }>('/v1/agents/:agentId/memory/recall-audit', memoryManage, (request) => {
    if (typeof request.query.runId !== 'string' || !request.query.runId) throw invalid('runId 必填')
    return readMemoryRecallAudit(facts, normalizeAgentId(request.params.agentId), request.query.runId)
  })
  if (recall) {
    app.post<{ Params: { agentId: string } }>('/v1/agents/:agentId/memory/search', memoryManage, async (request) => {
      const input = requireBody<import('@keiko/protocol').RecallSearchInput>(request.body, ['query', 'sources', 'scope', 'sessionId', 'from', 'to', 'currentWorkspaceOnly', 'type', 'entity', 'cursor'])
      return recall.search({ agentId: normalizeAgentId(request.params.agentId), runtimeKey: null, workingDirectory: null }, input, managementMemoryGuard())
    })
    const prefix = '/v1/agents/:agentId/memory'
    app.post(`${prefix}/get`, memoryManage, (request) => recall.get({ agentId: normalizeAgentId((request.params as { agentId: string }).agentId), runtimeKey: null, workingDirectory: null },
      requireBody<import('@keiko/protocol').RecallGetInput>(request.body, ['path', 'sourceRef', 'expectedRevision', 'cursor', 'startLine', 'lines']), managementMemoryGuard()))
    app.post(`${prefix}/history/search`, memoryManage, async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const agentId = normalizeAgentId((request.params as { agentId: string }).agentId)
      const input = requireBody<HistorySearchInput>(request.body, ['query', 'sessionId', 'from', 'to', 'currentWorkspaceOnly', 'type', 'entity', 'cursor'])
      return recall.searchHistory({ agentId, runtimeKey: null, workingDirectory: null }, input, managementMemoryGuard())
    })
    app.post(`${prefix}/history/get`, memoryManage, async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const agentId = normalizeAgentId((request.params as { agentId: string }).agentId)
      const input = requireBody<HistoryGetInput>(request.body, ['sourceRef', 'cursor', 'startLine', 'lines', 'expectedRevision'])
      return recall.getHistory({ agentId, runtimeKey: null, workingDirectory: null }, input, managementMemoryGuard())
    })
    app.post(`${prefix}/explain`, memoryManage, async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const agentId = normalizeAgentId((request.params as { agentId: string }).agentId)
      const input = requireBody<MemoryExplainInput>(request.body, ['path', 'sourceRef', 'expectedRevision', 'startLine', 'lines'])
      return recall.explain({ agentId, runtimeKey: null, workingDirectory: null }, input, managementMemoryGuard())
    })
  }
  app.get('/v1/agents/:agentId/memory/info', memoryManage, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return memory.getInfo((request.params as { agentId: string }).agentId)
  })
  app.get('/v1/agents/:agentId/memory/documents', memoryManage, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const agentId = normalizeAgentId((request.params as { agentId: string }).agentId)
    return { agentId, documents: await memory.listDocuments(agentId) }
  })
  app.get('/v1/agents/:agentId/memory/document', memoryManage, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { path } = request.query as { path?: string }
    if (typeof path !== 'string') throw invalid('path 参数必填')
    const document = await memory.getDocument((request.params as { agentId: string }).agentId, path)
    setEntityTag(reply, document.revision)
    return document
  })
  app.put('/v1/agents/:agentId/memory/document', memoryManage, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { path } = request.query as { path?: string }
    if (typeof path !== 'string') throw invalid('path 参数必填')
    const input = requireBody<Pick<WriteMemoryDocumentInput, 'content'>>(request.body, ['content'])
    const expectedRevision = resolveDocumentPrecondition(request)
    if (typeof input.content !== 'string') throw invalid('content 参数必填')
    const result = await memory.write((request.params as { agentId: string }).agentId, {
      content: input.content,
      expectedRevision,
      path,
    })
    setEntityTag(reply, result.revision)
    return result
  })
  app.delete('/v1/agents/:agentId/memory/document', memoryManage, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const query = request.query as { path?: string; expectedRevision?: unknown }
    if (typeof query.path !== 'string') throw invalid('path 参数必填')
    if (query.expectedRevision !== undefined) throw invalid('expectedRevision 查询参数已移除，请通过 If-Match 请求头传递版本')
    const expectedRevision = parseIfMatch(request)
    return memory.delete((request.params as { agentId: string }).agentId, { path: query.path, expectedRevision })
  })
}

function requireBody<T>(value: unknown, fields: readonly string[]): T {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) {
    throw invalid('请求体必须是仅含约定字段的 JSON 对象')
  }
  return value as T
}

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
