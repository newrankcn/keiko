import { CHAT_IMAGE_LIMITS } from '@keiko/protocol'
import type { FastifyInstance } from 'fastify'
import type { ImageAttachmentService } from '../../../infrastructure/image-attachment-service.js'

/** 图片路由使用独立二进制解析作用域；沿用外层身份、Origin 与就绪门禁。 */
export async function registerAttachmentRoutes(app: FastifyInstance, service: ImageAttachmentService): Promise<void> {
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
    scope.get<{ Params: { sessionId: string; attachmentId: string } }>('/v1/sessions/:sessionId/attachments/:attachmentId/content', { config: { authenticatedOnly: true } }, async (request, reply) => {
      const { bytes, attachment } = await service.content(request.params.sessionId, request.params.attachmentId)
      return reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').type(attachment.mimeType).send(bytes)
    })
  })
}
