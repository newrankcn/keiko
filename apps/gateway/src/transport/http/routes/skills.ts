import type { FastifyInstance } from 'fastify'
import {
  SKILL_UPLOAD_LIMITS,
  gatewaySuccess,
  type SkillInstallCommitInput,
  type SkillInstallTarget,
  type SkillManagementPort,
  type SkillSource,
} from '@keiko/protocol'
import { gatewayRoutePath } from '../request-path.js'

const DIRECT_UPLOAD_MIME_TYPES = [
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/octet-stream',
  'text/markdown',
  'text/plain',
]

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}

function requireJsonObject<T>(value: unknown, allowedKeys: readonly string[]): T {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowedKeys.includes(key))) {
    throw invalid('请求体必须是仅含约定字段的 JSON 对象')
  }
  return value as T
}

function parseTarget(value: unknown): SkillInstallTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('target 参数不合法')
  const record = value as Record<string, unknown>
  if (record.scope === 'global' && Object.keys(record).length === 1) {
    return { scope: 'global' }
  }
  if (record.scope === 'agent' && typeof record.agentId === 'string' && record.agentId.trim() && Object.keys(record).length === 2) {
    return { scope: 'agent', agentId: record.agentId.trim() }
  }
  throw invalid('target 仅支持 global 或带 agentId 的 agent')
}

function decodeHeaderFileName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return 'skill.zip'
  try {
    return decodeURIComponent(raw.trim())
  } catch {
    return raw.trim()
  }
}

/** 注册技能管理与 npx skills 风格安装流路由；所有管理接口均禁用缓存并沿用外层 Bearer 鉴权。 */
export async function registerSkillRoutes(app: FastifyInstance, skills: SkillManagementPort): Promise<void> {
  app.addHook('onSend', async (request, reply) => {
    if (gatewayRoutePath(request)?.startsWith('/v1/skills')) {
      reply.header('Cache-Control', 'no-store')
    }
  })

  app.get('/v1/skills/global', { config: { authenticatedOnly: true } }, () => skills.listGlobal())

  app.get<{ Params: { agentId: string } }>('/v1/skills/agents/:agentId', { config: { authenticatedOnly: true } }, (request) =>
    skills.listAgentLocal(request.params.agentId),
  )

  app.get('/v1/skills/detail', { config: { authenticatedOnly: true } }, (request) => {
    const query = request.query as { scope?: unknown; name?: unknown; agentId?: unknown; source?: unknown }
    if (typeof query.name !== 'string' || !query.name.trim()) throw invalid('name 参数必填')
    const target: SkillInstallTarget = query.scope === 'global'
      ? { scope: 'global' }
      : query.scope === 'agent' && typeof query.agentId === 'string' && query.agentId.trim()
        ? { scope: 'agent', agentId: query.agentId.trim() }
        : (() => { throw invalid('scope 参数须为 global 或 agent（并附带 agentId）') })()
    const source = query.source === 'agent' || query.source === 'user' || query.source === 'builtin'
      ? (query.source as Extract<SkillSource, 'agent' | 'user' | 'builtin'>)
      : undefined
    return skills.getDetail(target, query.name, source)
  })

  app.delete('/v1/skills', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    const body = requireJsonObject<{ target: unknown; name: unknown }>(request.body, ['target', 'name'])
    if (typeof body.name !== 'string' || !body.name.trim()) throw invalid('name 必填')
    await skills.remove(parseTarget(body.target), body.name)
    return reply.status(200).send(gatewaySuccess(null))
  })

  // 小文件单次二进制直传预检（≤ 1 MiB）
  await app.register(async (directScope) => {
    directScope.addContentTypeParser(
      DIRECT_UPLOAD_MIME_TYPES,
      { parseAs: 'buffer', bodyLimit: SKILL_UPLOAD_LIMITS.maxDirectUploadBytes },
      (_request, body, done) => done(null, body),
    )
    directScope.post(
      '/v1/skills/install/stage/upload',
      { bodyLimit: SKILL_UPLOAD_LIMITS.maxDirectUploadBytes, config: { requiredPermission: 'agents:manage' } },
      async (request, reply) => {
        if (!Buffer.isBuffer(request.body)) {
          throw Object.assign(new Error('请上传 .zip、.tar.gz、.tgz 或 SKILL.md 原始文件'), { code: 'SKILL_ARCHIVE_INVALID' })
        }
        const controller = new AbortController()
        const onClose = () => { if (!reply.raw.writableFinished) controller.abort() }
        reply.raw.once('close', onClose)
        try {
          const fileName = decodeHeaderFileName(request.headers['x-keiko-file-name'])
          const staged = await skills.stageUploadedFile(fileName, request.body, controller.signal)
          return reply.status(201).send(staged)
        } finally {
          reply.raw.removeListener('close', onClose)
        }
      },
    )
  })

  // 大文件分片上传会话（单片 ≤ 768 KiB，天然适配默认 1 MiB Nginx 反向代理）
  app.post('/v1/skills/install/uploads', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    const body = requireJsonObject<{ fileName: unknown; totalBytes: unknown }>(request.body, ['fileName', 'totalBytes'])
    if (typeof body.fileName !== 'string' || !body.fileName.trim() || typeof body.totalBytes !== 'number') {
      throw invalid('fileName 与 totalBytes 参数必填')
    }
    const created = await skills.initChunkedUpload(body.fileName, body.totalBytes)
    return reply.status(201).send(created)
  })

  await app.register(async (chunkScope) => {
    chunkScope.addContentTypeParser(
      ['application/octet-stream'],
      { parseAs: 'buffer', bodyLimit: SKILL_UPLOAD_LIMITS.maxChunkRequestBytes },
      (_request, body, done) => done(null, body),
    )
    chunkScope.put<{ Params: { uploadId: string; index: string } }>(
      '/v1/skills/install/uploads/:uploadId/chunks/:index',
      { bodyLimit: SKILL_UPLOAD_LIMITS.maxChunkRequestBytes, config: { requiredPermission: 'agents:manage' } },
      async (request) => {
        if (!Buffer.isBuffer(request.body)) throw invalid('分片内容必须为 application/octet-stream 二进制')
        if (!/^\d+$/.test(request.params.index)) throw invalid('分片序号必须为非负整数')
        return skills.appendUploadChunk(request.params.uploadId, Number(request.params.index), request.body)
      },
    )
  })

  app.post<{ Params: { uploadId: string } }>('/v1/skills/install/uploads/:uploadId/complete', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    const controller = new AbortController()
    const onClose = () => { if (!reply.raw.writableFinished) controller.abort() }
    reply.raw.once('close', onClose)
    try {
      const staged = await skills.completeChunkedUpload(request.params.uploadId, controller.signal)
      return reply.status(201).send(staged)
    } finally {
      reply.raw.removeListener('close', onClose)
    }
  })

  app.delete<{ Params: { uploadId: string } }>('/v1/skills/install/uploads/:uploadId', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    await skills.abortChunkedUpload(request.params.uploadId)
    return reply.status(200).send(gatewaySuccess(null))
  })

  // 公网 HTTP(S) 来源拉取并预检
  app.post('/v1/skills/install/stage/http', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    const body = requireJsonObject<{ url: unknown }>(request.body, ['url'])
    if (typeof body.url !== 'string' || !body.url.trim()) throw invalid('url 参数必填')
    const controller = new AbortController()
    const onClose = () => { if (!reply.raw.writableFinished) controller.abort() }
    reply.raw.once('close', onClose)
    try {
      const staged = await skills.stageFromHttp(body.url, controller.signal)
      return reply.status(201).send(staged)
    } finally {
      reply.raw.removeListener('close', onClose)
    }
  })

  // 提交确认安装（--copy 原子落盘）
  app.post('/v1/skills/install/commit', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    const body = requireJsonObject<{
      stageId: unknown
      skillNames: unknown
      targets: unknown
      overwrite?: unknown
    }>(request.body, ['stageId', 'skillNames', 'targets', 'overwrite'])
    if (typeof body.stageId !== 'string' || !body.stageId.trim()) throw invalid('stageId 必填')
    if (!Array.isArray(body.skillNames) || !body.skillNames.every((item) => typeof item === 'string' && item.trim())) {
      throw invalid('skillNames 必须为非空字符串数组')
    }
    if (!Array.isArray(body.targets) || body.targets.length === 0) {
      throw invalid('targets 必须为非空目标数组')
    }
    if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean') {
      throw invalid('overwrite 必须为布尔值')
    }
    const input: SkillInstallCommitInput = {
      stageId: body.stageId.trim(),
      skillNames: body.skillNames.map((item) => item.trim()),
      targets: body.targets.map(parseTarget),
      overwrite: body.overwrite,
    }
    const controller = new AbortController()
    const onClose = () => { if (!reply.raw.writableFinished) controller.abort() }
    reply.raw.once('close', onClose)
    try {
      return await skills.commitStage(input, controller.signal)
    } finally {
      reply.raw.removeListener('close', onClose)
    }
  })

  app.delete<{ Params: { stageId: string } }>('/v1/skills/install/stages/:stageId', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    await skills.discardStage(request.params.stageId)
    return reply.status(200).send(gatewaySuccess(null))
  })
}
