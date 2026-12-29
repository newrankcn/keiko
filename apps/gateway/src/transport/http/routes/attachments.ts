import { CHAT_IMAGE_LIMITS, FILE_ATTACHMENT_LIMITS, isFileAttachmentId } from '@keiko/protocol'
import type { FastifyInstance } from 'fastify'
import type { ImageAttachmentService } from '../../../infrastructure/image-attachment-service.js'
import type { SandboxFileStore } from '../../../infrastructure/sandbox/sandbox-file-store.js'

/** 图片与通用/沙盒会话文件路由使用独立二进制解析作用域；沿用外层身份、Origin 与就绪门禁。 */
export async function registerAttachmentRoutes(
  app: FastifyInstance,
  service?: ImageAttachmentService,
  sandboxFiles?: SandboxFileStore,
): Promise<void> {
  if (service) {
    await app.register(async (scope) => {
      scope.addContentTypeParser(['image/png', 'image/jpeg', 'image/webp'], { parseAs: 'buffer', bodyLimit: CHAT_IMAGE_LIMITS.maxFileBytes }, (_request, body, done) => done(null, body))
      scope.get('/v1/attachments/limits', { config: { authenticatedOnly: true } }, async () => ({ limits: CHAT_IMAGE_LIMITS }))
      scope.post<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/attachments', { bodyLimit: CHAT_IMAGE_LIMITS.maxFileBytes, config: { requiredPermission: 'chat:write' } }, async (request, reply) => {
        if (!Buffer.isBuffer(request.body)) throw Object.assign(new Error('请上传 PNG、JPEG 或 WebP 图片二进制'), { code: 'ATTACHMENT_INVALID' })
        const mime = request.headers['content-type']?.split(';')[0]?.trim() ?? ''
        let fileName = '图片'
        try { fileName = decodeURIComponent(String(request.headers['x-keiko-file-name'] ?? '图片')) } catch { /* 文件名不影响图片内容验证。 */ }
        const attachment = await service.uploadFromWeb(request.params.sessionId, request.body, mime, fileName)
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
        if (!sandboxFiles) {
          throw Object.assign(new Error('文件存储服务不可用'), { code: 'ATTACHMENT_NOT_FOUND' })
        }
        const { bytes, attachment } = await sandboxFiles.readFileContent(sessionId, attachmentId)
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
    app.get<{ Params: { sessionId: string } }>(
      '/v1/sessions/:sessionId/files',
      { config: { authenticatedOnly: true } },
      async (request) => {
        const files = await sandboxFiles.listFiles(request.params.sessionId)
        return { files }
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
