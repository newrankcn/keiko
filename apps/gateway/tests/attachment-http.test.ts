import { statfs } from 'node:fs/promises'
import { CHAT_ATTACHMENT_LIMITS, CHAT_DOCUMENT_ATTACHMENT_LIMITS, CHAT_IMAGE_LIMITS } from '@keiko/protocol'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { attachmentStorageError, checkAttachmentSpace } from '../src/infrastructure/attachment-space.js'
import { registerGatewayResponses } from '../src/transport/http/response.js'
import { registerAttachmentRoutes } from '../src/transport/http/routes/attachments.js'

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>(), statfs: vi.fn() }))

describe('附件 HTTP 与磁盘边界', () => {
  it('目标卷按可用块计算，临界值放行，实际磁盘、系统配额和提交失败使用同一错误', async () => {
    vi.mocked(statfs).mockResolvedValue({ bsize: 4096n, bavail: 1n } as never)
    await expect(checkAttachmentSpace('/target', 4096)).resolves.toBeUndefined()
    await expect(checkAttachmentSpace('/target', 4097)).rejects.toMatchObject({ code: 'ATTACHMENT_STORAGE_FULL' })
    expect(statfs).toHaveBeenCalledWith('/target', { bigint: true })
    for (const code of ['ENOSPC', 'EDQUOT', 'SQLITE_FULL']) {
      expect(attachmentStorageError({ code })).toMatchObject({ code: 'ATTACHMENT_STORAGE_FULL' })
    }
    expect(attachmentStorageError(new Error('commit', { cause: { code: 'SQLITE_FULL' } }))).toMatchObject({ code: 'ATTACHMENT_STORAGE_FULL' })
    const other = { code: 'ENOENT' }
    expect(attachmentStorageError(other)).toBe(other)
  })

  it('解析器未就绪时，两种消息均不声明可上传文档', async () => {
    const app = Fastify()
    registerGatewayResponses(app)
    await registerAttachmentRoutes(app, { supportsDocuments: false } as never, {} as never)
    try {
      expect((await app.inject('/v1/attachments/limits')).json().data).toEqual({ limits: CHAT_IMAGE_LIMITS,
        attachmentLimits: CHAT_ATTACHMENT_LIMITS, sandboxAttachmentLimits: CHAT_ATTACHMENT_LIMITS })
    } finally { await app.close() }
  })

  it('隔离 JSON 和原始字节，下载强制附件，兼容字段与完整列表不被新版覆盖', async () => {
    const app = Fastify()
    registerGatewayResponses(app)
    const file = { id: 'fil_' + crypto.randomUUID(), kind: 'file', fileName: '配置.json', mimeType: 'text/plain' }
    const bytes = Buffer.from('\ufeff{"a": 1}\n')
    const uploadFromWeb = vi.fn().mockResolvedValue(file).mockRejectedValueOnce(attachmentStorageError({ code: 'EDQUOT' }))
    const listFilePage = vi.fn().mockResolvedValue({ items: [file], nextCursor: file.id })
    const listFiles = vi.fn().mockResolvedValue([file, file])
    await registerAttachmentRoutes(app, { supportsDocuments: true, uploadFromWeb, content: async () => ({ bytes, attachment: file }) } as never,
      { listFilePage, listFiles } as never)
    try {
      const url = '/v1/sessions/s/attachments'
      const post = () => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'idempotency-key': 'retry',
        'x-keiko-file-name': encodeURIComponent(file.fileName) }, payload: bytes })
      expect((await app.inject('/v1/attachments/limits')).json().data).toEqual({ limits: CHAT_IMAGE_LIMITS,
        attachmentLimits: CHAT_DOCUMENT_ATTACHMENT_LIMITS, sandboxAttachmentLimits: CHAT_DOCUMENT_ATTACHMENT_LIMITS })
      const full = await post()
      expect(full.statusCode).toBe(507)
      expect(full.json().code).toBe(51307)
      expect((await post()).json().data).toEqual({ attachment: file })
      expect(uploadFromWeb).toHaveBeenCalledWith('s', bytes, 'application/json', file.fileName, 'retry')
      const download = await app.inject(url + '/' + file.id + '/content')
      expect(download.rawPayload).toEqual(bytes)
      expect(download.headers['content-disposition']).toContain('attachment;')
      expect(download.headers['x-content-type-options']).toBe('nosniff')
      expect(download.headers['content-security-policy']).toBe('sandbox')
      expect((await app.inject('/v1/sessions/s/files?limit=1')).json().data).toEqual({ files: [file], nextCursor: file.id })
      expect(listFilePage).toHaveBeenCalledWith('s', { limit: 1, cursor: undefined })
      expect((await app.inject('/v1/sessions/s/files?search=' + encodeURIComponent(file.fileName))).json().data).toEqual({ files: [file], nextCursor: file.id })
      expect(listFilePage).toHaveBeenCalledWith('s', { limit: 30, cursor: undefined, search: file.fileName })
      expect((await app.inject('/v1/sessions/s/files')).json().data).toEqual({ files: [file, file] })
      expect(listFiles).toHaveBeenCalledTimes(1)
    } finally { await app.close() }
  })
})
