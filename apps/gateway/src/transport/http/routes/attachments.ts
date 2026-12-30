import { CHAT_ATTACHMENT_LIMITS, CHAT_DOCUMENT_ATTACHMENT_LIMITS, CHAT_IMAGE_LIMITS, FILE_ATTACHMENT_LIMITS, isFileAttachmentId } from '@keiko/protocol'
import type { FastifyInstance } from 'fastify'
import type { ChatAttachmentService } from '../../../infrastructure/chat-attachment-service.js'
import type { SandboxFileStore } from '../../../infrastructure/sandbox/sandbox-file-store.js'

/** 对话附件与通用/沙盒会话文件路由使用独立二进制解析作用域；沿用外层身份、Origin 与就绪门禁。 */
export async function registerAttachmentRoutes(
  app: FastifyInstance,
  service?: ChatAttachmentService,
  sandboxFiles?: SandboxFileStore,
): Promise<void> {
  if (service) {
    await app.register(async (scope) => {
      scope.removeAllContentTypeParsers()
      const bodyLimit = CHAT_ATTACHMENT_LIMITS.maxFileBytes
      const attachmentLimits = service.supportsDocuments ? CHAT_DOCUMENT_ATTACHMENT_LIMITS : CHAT_ATTACHMENT_LIMITS
      scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit }, (_request, body, done) => done(null, body))
      scope.get('/v1/attachments/limits', { config: { authenticatedOnly: true } }, async () => ({
        limits: CHAT_IMAGE_LIMITS, attachmentLimits,
        ...(sandboxFiles ? { sandboxAttachmentLimits: attachmentLimits } : {}),
      }))
      scope.post<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/attachments', { bodyLimit, config: { requiredPermission: 'chat:write' } }, async (request, reply) => {
        if (!Buffer.isBuffer(request.body)) throw Object.assign(new Error('请以二进制请求体上传附件'), { code: 'ATTACHMENT_INVALID' })
        const mime = request.headers['content-type']?.split(';')[0]?.trim() ?? ''
        let fileName = '附件'
        try { fileName = decodeURIComponent(String(request.headers['x-keiko-file-name'] ?? '附件')) } catch { /* 文件名不影响附件内容验证。 */ }
        const attachment = await service.uploadFromWeb(request.params.sessionId, request.body, mime, fileName,
          typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined)
        return reply.status(201).send({ attachment })
      })
    })
  }

  app.get<{ Params: { sessionId: string; attachmentId: string } }>(
    '/v1/sessions/:sessionId/attachments/:attachmentId/content',
    { config: { authenticatedOnly: true } },
    async (request, reply) => {
      const { sessionId, attachmentId } = request.params
      if (isFileAttachmentId(attachmentId)) {
        if (!service && !sandboxFiles) {
          throw Object.assign(new Error('文件存储服务不可用'), { code: 'ATTACHMENT_NOT_FOUND' })
        }
        const { bytes, attachment } = service ? await service.content(sessionId, attachmentId)
          : await sandboxFiles!.readFileContent(sessionId, attachmentId)
        return reply
          .header('Cache-Control', 'no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Security-Policy', 'sandbox')
          .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(attachment.fileName)}`)
          .type(attachment.mimeType)
          .send(bytes)
      }
      if (!service) {
        throw Object.assign(new Error('图片附件服务不可用'), { code: 'ATTACHMENT_NOT_FOUND' })
      }
      const { bytes, attachment } = await service.content(sessionId, attachmentId)
      return reply
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .type(attachment.mimeType)
        .send(bytes)
    },
  )

  if (sandboxFiles) {
    app.get<{ Params: { sessionId: string }; Querystring: { cursor?: string; limit?: string; search?: string } }>(
      '/v1/sessions/:sessionId/files',
      { config: { authenticatedOnly: true } },
      async (request) => {
        const { cursor, limit, search } = request.query
        if (cursor === undefined && limit === undefined && search === undefined) return { files: await sandboxFiles.listFiles(request.params.sessionId) }
        const page = await sandboxFiles.listFilePage(request.params.sessionId, { cursor, limit: limit === undefined ? 30 : Number(limit),
          ...(search === undefined ? {} : { search }) })
        return { files: page.items, nextCursor: page.nextCursor }
      },
    )

    await app.register(async (fileScope) => {
      fileScope.removeAllContentTypeParsers()
      fileScope.addContentTypeParser(
        '*',
        { parseAs: 'buffer', bodyLimit: FILE_ATTACHMENT_LIMITS.maxFileBytes },
        (_request, body, done) => done(null, body),
      )
      fileScope.post<{ Params: { sessionId: string } }>(
        '/v1/sessions/:sessionId/files',
        { bodyLimit: FILE_ATTACHMENT_LIMITS.maxFileBytes, config: { requiredPermission: 'chat:write' } },
        async (request, reply) => {
          if (!Buffer.isBuffer(request.body)) {
            throw Object.assign(new Error('请以二进制请求体上传文件内容'), { code: 'ATTACHMENT_INVALID' })
          }
          const mimeType = request.headers['content-type']?.split(';')[0]?.trim() || 'application/octet-stream'
          let fileName = 'upload.bin'
          const rawHeader = request.headers['x-keiko-file-name']
          if (typeof rawHeader === 'string' && rawHeader.trim()) {
            try { fileName = decodeURIComponent(rawHeader.trim()) } catch { fileName = rawHeader.trim() }
          }
          const idempotencyKey = typeof request.headers['idempotency-key'] === 'string'
            ? request.headers['idempotency-key']
            : undefined
          const file = await sandboxFiles.uploadFile({
            sessionId: request.params.sessionId,
            fileName,
            mimeType,
            bytes: request.body,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          })
          return reply.status(201).send({ file })
        },
      )
    })
  }
}
