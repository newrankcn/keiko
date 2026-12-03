import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  DeleteFileEntryResult,
  DirectoryListing,
  FileDocument,
  FileEntry,
  FileSearchResult,
  FileSearchRootError,
  FileWriteResult,
  RenameFileEntryResult,
} from '@keiko/protocol/gateway'
import {
  createDirectoryEntry,
  deleteFileEntry,
  listDirectory,
  readFileDocument,
  renameFileEntry,
  resolveFileManagerRoot,
  searchFiles,
  writeFileDocument,
} from '../../../infrastructure/file-manager.js'
import { parseIfMatch, resolveDocumentPrecondition, setEntityTag } from '../concurrency.js'

const MAX_SEARCH_ROOTS = 32
const READ_PERMISSION = { requiredPermission: ['file_manager:read', 'file_manager:write'] as const }
const WRITE_PERMISSION = { requiredPermission: 'file_manager:write' as const }

/**
 * 注册通用文件管理器 HTTP 路由（`/v1/file-manager/*`），独立于 Agent、Session 与工作区策略。
 * 读写边界分别由 `file_manager:read` / `file_manager:write` 控制，支持 `~` 展开且不设特权或排除目录。
 */
export function registerFileManagerRoutes(app: FastifyInstance): void {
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
