import type { FastifyInstance } from 'fastify'
import {
  BACKUP_LIMITS,
  gatewaySuccess,
  type BackupExportInput,
  type BackupRestoreApplyInput,
  type BackupRestoreInspectInput,
} from '@keiko/protocol/gateway'
import type { BackupService } from '../../../infrastructure/backup/backup-service.js'
import { gatewayRoutePath } from '../request-path.js'

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}

function requireJsonObject<T>(value: unknown, allowedKeys: readonly string[]): T {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowedKeys.includes(key))
  ) {
    throw invalid('请求体必须是仅含约定字段的 JSON 对象')
  }
  return value as T
}

/** 注册备份导出与分片上传恢复路由。全部响应禁用缓存，权限由外层守卫校验。 */
export async function registerBackupRoutes(app: FastifyInstance, backups: BackupService, assertRestoreWritable: () => void): Promise<void> {
  app.addHook('onSend', async (request, reply) => {
    if (gatewayRoutePath(request)?.startsWith('/v1/system/backups')) {
      reply.header('Cache-Control', 'no-store')
    }
  })

  const manage = { config: { requiredPermission: 'system:manage' as const } }

  app.get('/v1/system/backups/status', manage, () => backups.getStatus())

  // 在线尽力导出：单接口流式返回 .keiko-backup 归档（加密可选），不留服务端成品副本。
  app.post('/v1/system/backups/export', manage, async (request, reply) => {
    const rawBody = request.body === undefined || request.body === null ? {} : request.body
    const body = requireJsonObject<BackupExportInput>(rawBody, ['passphrase', 'scopes'])
    const controller = new AbortController()
    const onClose = () => {
      if (!reply.raw.writableFinished) controller.abort()
    }
    reply.raw.once('close', onClose)
    try {
      const exported = await backups.createExportStream(body.passphrase, controller.signal, body.scopes)
      reply
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Disposition', `attachment; filename="${exported.fileName}"`)
        .header('X-Content-Type-Options', 'nosniff')
      return reply.send(exported.stream)
    } catch (error) {
      reply.raw.removeListener('close', onClose)
      throw error
    }
  })

  // 分片上传（单片 ≤ 768 KiB，适配默认 1 MiB Nginx 反向代理）
  app.post('/v1/system/backups/restore/uploads', manage, async (request, reply) => {
    const body = requireJsonObject<{ fileName?: unknown; totalBytes?: unknown }>(request.body, ['fileName', 'totalBytes'])
    if (typeof body.fileName !== 'string' || !body.fileName.trim() || typeof body.totalBytes !== 'number') {
      throw invalid('fileName 与 totalBytes 参数必填')
    }
    return reply.status(201).send(backups.initUpload(body.fileName.trim(), body.totalBytes))
  })

  await app.register(async (chunkScope) => {
    chunkScope.addContentTypeParser(
      ['application/octet-stream'],
      { parseAs: 'buffer', bodyLimit: BACKUP_LIMITS.maxChunkRequestBytes },
      (_request, body, done) => done(null, body),
    )
    chunkScope.put<{ Params: { uploadId: string; index: string } }>(
      '/v1/system/backups/restore/uploads/:uploadId/chunks/:index',
      { bodyLimit: BACKUP_LIMITS.maxChunkRequestBytes, config: { requiredPermission: 'system:manage' } },
      async (request) => {
        if (!Buffer.isBuffer(request.body)) throw invalid('分片内容必须为 application/octet-stream 二进制')
        if (!/^\d+$/.test(request.params.index)) throw invalid('分片序号必须为非负整数')
        return backups.appendUploadChunk(request.params.uploadId, Number(request.params.index), request.body)
      },
    )
  })

  app.delete<{ Params: { uploadId: string } }>('/v1/system/backups/restore/uploads/:uploadId', manage, async (request, reply) => {
    backups.abortUpload(request.params.uploadId)
    return reply.status(200).send(gatewaySuccess(null))
  })

  // 解密解包与 3 项底线预检
  app.post('/v1/system/backups/restore/inspect', manage, async (request, reply) => {
    const body = requireJsonObject<Partial<BackupRestoreInspectInput>>(request.body, ['uploadId', 'passphrase'])
    if (typeof body.uploadId !== 'string' || !body.uploadId.trim()) {
      throw invalid('uploadId 参数必填')
    }
    const controller = new AbortController()
    const onClose = () => {
      if (!reply.raw.writableFinished) controller.abort()
    }
    reply.raw.once('close', onClose)
    try {
      return await backups.inspectRestore(body.uploadId.trim(), body.passphrase, controller.signal)
    } finally {
      reply.raw.removeListener('close', onClose)
    }
  })

  // 提交待重启恢复标记
  app.post<{ Params: { restoreId: string } }>('/v1/system/backups/restore/:restoreId/apply', manage, async (request, reply) => {
    const rawBody = request.body === undefined || request.body === null ? {} : request.body
    const body = requireJsonObject<Partial<BackupRestoreApplyInput>>(rawBody, ['preserveGatewayToken'])
    if (body.preserveGatewayToken !== undefined && typeof body.preserveGatewayToken !== 'boolean') {
      throw invalid('preserveGatewayToken 必须为布尔值')
    }
    const key = request.headers['idempotency-key']
    if (typeof key !== 'string') {
      throw Object.assign(new Error('必须提供 Idempotency-Key'), { code: 'MISSING_IDEMPOTENCY_KEY' })
    }
    assertRestoreWritable()
    const status = backups.applyRestore(request.params.restoreId, body, key)
    return reply.status(202).send(status)
  })

  // 重启前撤销待生效的恢复标记（方案 A）
  app.delete('/v1/system/backups/restore/pending', manage, () => {
    assertRestoreWritable()
    return backups.cancelPendingRestore()
  })
}
