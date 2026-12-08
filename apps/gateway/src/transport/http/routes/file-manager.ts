import type { IncomingMessage } from 'node:http'
import { performance } from 'node:perf_hooks'
import { errorCodes, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import {
  FILE_MANAGER_UPLOAD_MAX_BYTES,
  GATEWAY_ERROR_CODES,
  type DeleteFileEntryResult,
  type DirectoryListing,
  type FileDocument,
  type FileEntry,
  type FileSearchResult,
  type FileSearchRootError,
  type FileUploadInput,
  type FileUploadResult,
  type FileWriteResult,
  type RenameFileEntryResult,
} from '@keiko/protocol/gateway'
import {
  createDirectoryEntry,
  deleteFileEntry,
  listDirectory,
  readFileDocument,
  renameFileEntry,
  resolveFileManagerRoot,
  searchFiles,
  uploadFile,
  writeFileDocument,
} from '../../../infrastructure/file-manager.js'
import { principalHasPermission } from '../../../infrastructure/rbac/auth-service.js'
import { parseIfMatch, resolveDocumentPrecondition, setEntityTag } from '../concurrency.js'

const MAX_SEARCH_ROOTS = 32
const READ_PERMISSION = { requiredPermission: ['file_manager:read', 'file_manager:write'] as const }
const WRITE_PERMISSION = { requiredPermission: 'file_manager:write' as const }
const MAX_IN_FLIGHT_UPLOADS = 3
const UPLOAD_BODY_TIMEOUT_MS = 10 * 60 * 1000

/**
 * 注册通用文件管理器 HTTP 路由（`/v1/file-manager/*`），独立于 Agent、Session 与工作区策略。
 * 读写边界分别由 `file_manager:read` / `file_manager:write` 控制，支持 `~` 展开且不设特权或排除目录。
 */
export async function registerFileManagerRoutes(app: FastifyInstance): Promise<void> {
  app.get('/v1/file-manager/tree', { config: READ_PERMISSION }, async (request: FastifyRequest, reply: FastifyReply): Promise<DirectoryListing> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, ['root', 'path'])
    if (query.path !== undefined && typeof query.path !== 'string') {
      throw invalid('path 必须为字符串。')
    }
    const root = await resolveFileManagerRoot(query.root)
    return listDirectory(root, typeof query.path === 'string' ? query.path : '')
  })

  app.post('/v1/file-manager/search', { config: READ_PERMISSION }, async (request: FastifyRequest, reply: FastifyReply): Promise<FileSearchResult> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, ['roots', 'query', 'limit'])
    if (
      !Array.isArray(body.roots) ||
      body.roots.length === 0 ||
      body.roots.length > MAX_SEARCH_ROOTS ||
      body.roots.some((item) => typeof item !== 'string' || !item.trim() || item.length > 8192 || item.includes('\0'))
    ) {
      throw invalid(`roots 必须为 1 至 ${MAX_SEARCH_ROOTS} 个有效目录路径。`)
    }
    if (typeof body.query !== 'string' || !body.query.trim() || body.query.trim().length > 256) {
      throw invalid('query 必须为 1 至 256 个字符的非空字符串。')
    }
    if (body.limit !== undefined && (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 200)) {
      throw invalid('limit 必须为 1 至 200 之间的整数。')
    }

    const seenRoots = new Set<string>()
    const resolvedTargets: string[] = []
    const rootErrors: FileSearchRootError[] = []

    for (const rawRoot of body.roots as string[]) {
      try {
        const resolved = await resolveFileManagerRoot(rawRoot)
        if (!seenRoots.has(resolved)) {
          seenRoots.add(resolved)
          resolvedTargets.push(resolved)
        }
      } catch (cause) {
        const err = cause as Error & { code?: string }
        rootErrors.push({ root: rawRoot, code: err.code ?? 'INVALID_PATH', message: err.message })
      }
    }

    return withAbort(request, reply, (signal) =>
      searchFiles(resolvedTargets, rootErrors, body.query as string, body.limit as number | undefined, signal),
    )
  })

  app.get('/v1/file-manager/content', { config: READ_PERMISSION }, async (request: FastifyRequest, reply: FastifyReply): Promise<FileDocument> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, ['root', 'path'])
    if (typeof query.path !== 'string' || !query.path.trim()) {
      throw invalid('path 必须为非空文件路径。')
    }
    const root = await resolveFileManagerRoot(query.root)
    const document = await readFileDocument(root, query.path)
    setEntityTag(reply, document.revision)
    return document
  })

  app.put(
    '/v1/file-manager/content',
    { bodyLimit: 2 * 1024 * 1024, config: WRITE_PERMISSION },
    async (request: FastifyRequest, reply: FastifyReply): Promise<FileWriteResult> => {
      reply.header('Cache-Control', 'no-store')
      const body = fields(request.body, ['root', 'path', 'content', 'createParents'])
      if (typeof body.path !== 'string' || !body.path.trim()) {
        throw invalid('path 必须为非空相对文件路径。')
      }
      if (typeof body.content !== 'string') {
        throw invalid('content 必须为字符串。')
      }
      if (body.createParents !== undefined && typeof body.createParents !== 'boolean') {
        throw invalid('createParents 必须为布尔值。')
      }
      const expectedRevision = resolveDocumentPrecondition(request)
      const root = await resolveFileManagerRoot(body.root)
      const { result, created } = await writeFileDocument(root, body.path, body.content, expectedRevision, {
        createParents: body.createParents === true,
      })
      setEntityTag(reply, result.revision)
      return reply.status(created ? 201 : 200).send(result)
    },
  )

  app.post('/v1/file-manager/directories', { config: WRITE_PERMISSION }, async (request: FastifyRequest, reply: FastifyReply): Promise<FileEntry> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, ['root', 'path'])
    if (typeof body.path !== 'string' || !body.path.trim()) {
      throw invalid('path 必须为非空相对目录路径。')
    }
    const root = await resolveFileManagerRoot(body.root)
    const created = await createDirectoryEntry(root, body.path)
    return reply.status(201).send(created)
  })

  app.post('/v1/file-manager/rename', { config: WRITE_PERMISSION }, async (request: FastifyRequest, reply: FastifyReply): Promise<RenameFileEntryResult> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, ['root', 'path', 'newPath'])
    if (typeof body.path !== 'string' || typeof body.newPath !== 'string' || !body.newPath.trim()) {
      throw invalid('path 必须为字符串（空字符串表示根目录本身），newPath 必须为非空字符串。')
    }
    const root = await resolveFileManagerRoot(body.root)
    return renameFileEntry(root, body.path, body.newPath)
  })

  app.delete('/v1/file-manager/entry', { config: WRITE_PERMISSION }, async (request: FastifyRequest, reply: FastifyReply): Promise<DeleteFileEntryResult> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, ['root', 'path', 'recursive'])
    if (typeof query.path !== 'string') {
      throw invalid('path 必须为字符串（空字符串表示根目录本身）。')
    }
    if (query.recursive !== undefined && query.recursive !== 'true' && query.recursive !== 'false') {
      throw invalid('recursive 参数仅支持 true 或 false。')
    }
    const expectedRevision = parseIfMatch(request, false)
    const root = await resolveFileManagerRoot(query.root)
    return deleteFileEntry(root, query.path, {
      recursive: query.recursive === 'true',
      expectedRevision,
    })
  })
  await registerUploadRoute(app)
}

/** 上传名额覆盖正文接收、写盘与清理；断连只取消操作，不提前释放正在写盘的名额。 */
interface AdmittedUpload {
  input: FileUploadInput
  deadline: number
  controller: AbortController
  writing: boolean
  release: () => void
}

async function registerUploadRoute(app: FastifyInstance): Promise<void> {
  await app.register(async (scope) => {
    const uploads = new WeakMap<FastifyRequest, AdmittedUpload>()
    let active = 0

    scope.addContentTypeParser('application/octet-stream', { bodyLimit: FILE_MANAGER_UPLOAD_MAX_BYTES }, (request, payload, done) => {
      const upload = uploads.get(request)
      if (!upload) return done(uploadHttpError(400, '未完整接收上传文件。'))
      collectUploadBody(payload, request.routeOptions.bodyLimit, upload, done)
    })
    scope.addHook('onError', async (request) => {
      const upload = uploads.get(request)
      if (upload && !upload.writing) upload.release()
    })
    scope.addHook('onSend', async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      if (reply.statusCode >= 400 && !request.raw.complete) reply.header('Connection', 'close')
    })
    scope.post('/v1/file-manager/uploads', {
      bodyLimit: FILE_MANAGER_UPLOAD_MAX_BYTES,
      config: WRITE_PERMISSION,
      onRequest: async (request, reply) => {
        // 外层已校验身份、来源和就绪状态；在二进制解析之前复用同一写权限与条件头约束。
        if (!request.authPrincipal) {
          throw Object.assign(new Error('缺少上传文件所需的身份凭据。'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED })
        }
        if (!principalHasPermission(request.authPrincipal, WRITE_PERMISSION.requiredPermission)) {
          throw Object.assign(new Error('当前账号没有上传文件的权限。'), { code: GATEWAY_ERROR_CODES.PERMISSION_DENIED })
        }
        if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
          throw new errorCodes.FST_ERR_CTP_INVALID_MEDIA_TYPE()
        }
        const input = parseUploadInput(request)
        if (active >= MAX_IN_FLIGHT_UPLOADS) {
          throw Object.assign(new Error('上传繁忙，本次未写入。'), { code: GATEWAY_ERROR_CODES.UPLOAD_BUSY })
        }
        const controller = new AbortController()
        const onClose = () => {
          if (!reply.raw.writableFinished) controller.abort(uploadHttpError(400, '上传连接已断开。'))
          if (!upload.writing) upload.release()
        }
        const upload: AdmittedUpload = {
          input, controller, writing: false, deadline: performance.now() + UPLOAD_BODY_TIMEOUT_MS,
          release: () => {
            if (!uploads.delete(request)) return
            active -= 1
            request.body = undefined
            reply.raw.removeListener('close', onClose)
          },
        }
        active += 1
        uploads.set(request, upload)
        reply.raw.once('close', onClose)
        if (reply.raw.destroyed) onClose()
      },
    }, async (request, reply): Promise<FileUploadResult> => {
      const upload = uploads.get(request)
      if (!upload) throw uploadHttpError(400, '上传连接已断开。')
      upload.writing = true
      try {
        if (!Buffer.isBuffer(request.body)) throw invalid('缺少上传文件正文。')
        const result = await uploadFile(upload.input, request.body, upload.controller.signal)
        reply.status(result.overwritten ? 200 : 201)
        return result
      } finally {
        upload.release()
      }
    })
  })
}

function parseUploadInput(request: FastifyRequest): FileUploadInput {
  const query = fields(request.query, ['root', 'directory', 'path'])
  if (typeof query.root !== 'string' || !query.root.trim() || query.root.length > 8192) {
    throw invalid('root 必须为有效的宿主机目录路径。')
  }
  if (query.directory !== undefined && (typeof query.directory !== 'string' || query.directory.length > 4096)) {
    throw invalid('directory 必须为根目录内的相对目录路径。')
  }
  if (typeof query.path !== 'string' || !query.path || query.path.length > 4096) {
    throw invalid('path 必须为目标目录内的相对文件路径。')
  }
  return { root: query.root, directory: query.directory, path: query.path, expectedRevision: resolveDocumentPrecondition(request) }
}

function uploadHttpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { code: 'HTTP_REQUEST_ERROR', statusCode })
}

/** 有界收齐原始字节才交给路由；自管 Buffer 避免分块拼接的峰值，并能独立终止正文接收。 */
function collectUploadBody(
  payload: IncomingMessage,
  limit: number,
  { deadline, controller: { signal } }: AdmittedUpload,
  done: (error: Error | null, body?: Buffer) => void,
): void {
  const declared = payload.headers['content-length']
  const length = declared === undefined ? undefined : Number(declared)
  if (length !== undefined && length > limit) return done(new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE())
  if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
    return done(new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH())
  }
  if (signal.aborted || payload.destroyed) return done(uploadHttpError(400, '未完整接收上传文件。'))
  const timeout = () => finish(uploadHttpError(408, '接收上传文件超时，文件未保存。'))
  if (performance.now() >= deadline) return done(uploadHttpError(408, '接收上传文件超时，文件未保存。'))

  const bytes = Buffer.allocUnsafe(length ?? limit)
  let offset = 0
  let finished = false
  const finish = (error: Error | null) => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    signal.removeEventListener('abort', onInterrupted)
    payload.removeListener('close', onInterrupted)
    payload.removeListener('error', onInterrupted)
    payload.removeListener('end', onEnd)
    payload.removeListener('data', onData)
    if (error) {
      payload.pause()
      done(error)
    } else {
      done(null, bytes.subarray(0, offset))
    }
  }
  const onInterrupted = () => finish(uploadHttpError(400, '未完整接收上传文件。'))
  const onEnd = () => {
    if (performance.now() >= deadline) return timeout()
    finish(length !== undefined && length !== offset ? new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH() : null)
  }
  const onData = (chunk: Buffer) => {
    if (performance.now() >= deadline) return timeout()
    if (!Buffer.isBuffer(chunk)) return finish(invalid('上传正文不是原始二进制。'))
    if (offset + chunk.length > limit) return finish(new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE())
    if (offset + chunk.length > bytes.length) return finish(new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH())
    offset += chunk.copy(bytes, offset)
  }
  const timer = setTimeout(timeout, Math.ceil(deadline - performance.now()))
  timer.unref()
  signal.addEventListener('abort', onInterrupted, { once: true })
  payload.once('close', onInterrupted)
  payload.once('error', onInterrupted)
  payload.once('end', onEnd)
  payload.on('data', onData)
}

async function withAbort<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const onAborted = () => controller.abort()
  const onClosed = () => { if (!reply.raw.writableFinished) controller.abort() }
  request.raw.once('aborted', onAborted)
  reply.raw.once('close', onClosed)
  try {
    return await action(controller.signal)
  } finally {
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

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
