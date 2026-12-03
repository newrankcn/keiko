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
import type { WorkspaceService } from '@keiko/workspace'
import {
  createDirectoryEntry,
  deleteFileEntry,
  listDirectory,
  readFileDocument,
  renameFileEntry,
  searchFiles,
  writeFileDocument,
} from '../../../infrastructure/file-manager.js'
import { parseIfMatch, resolveDocumentPrecondition, setEntityTag } from '../concurrency.js'

const MAX_SEARCH_ROOTS = 32

/**
 * 注册通用文件管理器 HTTP 路由（`/v1/file-manager/*`），与 Agent、Session 及工作区完全解耦。
 * 统一受 Gateway Bearer Token 鉴权保护，并始终强制校验真实根目录、排除宿主敏感目录与拒绝符号链接逃逸。
 */
export function registerFileManagerRoutes(
  app: FastifyInstance,
  dependencies: { workspaceService: WorkspaceService },
): void {
  const { workspaceService } = dependencies

  const resolveRootContext = (rawRoot: unknown): { root: string; excludedRoots: readonly string[] } => {
    if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.length > 8192 || rawRoot.includes('\0')) {
      throw invalid('root 必须为有效的宿主绝对目录路径。')
    }
    const root = workspaceService.resolveWorkingDirectory(rawRoot, 'auto')
    const excludedRoots = workspaceService.getResourceAccessScope(root).excludedRoots
    return { root, excludedRoots }
  }

  app.get('/v1/file-manager/tree', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply): Promise<DirectoryListing> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, ['root', 'path'])
    if (query.path !== undefined && typeof query.path !== 'string') {
      throw invalid('path 必须为字符串。')
    }
    const { root, excludedRoots } = resolveRootContext(query.root)
    return listDirectory(root, typeof query.path === 'string' ? query.path : '', excludedRoots)
  })

  app.post('/v1/file-manager/search', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply): Promise<FileSearchResult> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, ['roots', 'query', 'limit'])
    if (
      !Array.isArray(body.roots) ||
      body.roots.length === 0 ||
      body.roots.length > MAX_SEARCH_ROOTS ||
      body.roots.some((item) => typeof item !== 'string' || !item.trim() || item.length > 8192 || item.includes('\0'))
    ) {
      throw invalid(`roots 必须为 1 至 ${MAX_SEARCH_ROOTS} 个有效绝对目录路径。`)
    }
    if (typeof body.query !== 'string' || !body.query.trim() || body.query.trim().length > 256) {
      throw invalid('query 必须为 1 至 256 个字符的非空字符串。')
    }
    if (body.limit !== undefined && (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 200)) {
      throw invalid('limit 必须为 1 至 200 之间的整数。')
    }

    const seenRoots = new Set<string>()
    const resolvedTargets: { root: string; excludedRoots: readonly string[] }[] = []
    const rootErrors: FileSearchRootError[] = []
    let allPathEscape = true

    for (const rawRoot of body.roots as string[]) {
      try {
        const resolved = resolveRootContext(rawRoot)
        allPathEscape = false
        if (!seenRoots.has(resolved.root)) {
          seenRoots.add(resolved.root)
          resolvedTargets.push(resolved)
        }
      } catch (cause) {
        const err = cause as Error & { code?: string }
        if (err.code !== 'PATH_ESCAPE') allPathEscape = false
        rootErrors.push({ root: rawRoot, code: err.code ?? 'INVALID_PATH', message: err.message })
      }
    }

    if (resolvedTargets.length === 0 && allPathEscape && rootErrors.length > 0) {
      throw Object.assign(new Error(rootErrors[0]!.message), { code: 'PATH_ESCAPE' })
    }

    return withAbort(request, reply, (signal) =>
      searchFiles(resolvedTargets, rootErrors, body.query as string, body.limit as number | undefined, signal),
    )
  })

  app.get('/v1/file-manager/content', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply): Promise<FileDocument> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, ['root', 'path'])
    if (typeof query.path !== 'string' || !query.path.trim()) {
      throw invalid('path 必须为非空文件路径。')
    }
    const { root, excludedRoots } = resolveRootContext(query.root)
    const document = await readFileDocument(root, query.path, excludedRoots)
    setEntityTag(reply, document.revision)
    return document
  })

  app.put(
    '/v1/file-manager/content',
    { bodyLimit: 2 * 1024 * 1024, config: { requiredPermission: 'workspace:write' } },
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
      const { root, excludedRoots } = resolveRootContext(body.root)
      const { result, created } = await writeFileDocument(root, body.path, body.content, expectedRevision, excludedRoots, {
        createParents: body.createParents === true,
      })
      setEntityTag(reply, result.revision)
      return reply.status(created ? 201 : 200).send(result)
    },
  )

  app.post('/v1/file-manager/directories', { config: { requiredPermission: 'workspace:write' } }, async (request: FastifyRequest, reply: FastifyReply): Promise<FileEntry> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, ['root', 'path'])
    if (typeof body.path !== 'string' || !body.path.trim()) {
      throw invalid('path 必须为非空相对目录路径。')
    }
    const { root, excludedRoots } = resolveRootContext(body.root)
    const created = await createDirectoryEntry(root, body.path, excludedRoots)
    return reply.status(201).send(created)
  })

  app.post('/v1/file-manager/rename', { config: { requiredPermission: 'workspace:write' } }, async (request: FastifyRequest, reply: FastifyReply): Promise<RenameFileEntryResult> => {
    reply.header('Cache-Control', 'no-store')
    const body = fields(request.body, ['root', 'path', 'newPath'])
    if (typeof body.path !== 'string' || !body.path.trim() || typeof body.newPath !== 'string' || !body.newPath.trim()) {
      throw invalid('path 与 newPath 必须为非空相对路径。')
    }
    const { root, excludedRoots } = resolveRootContext(body.root)
    return renameFileEntry(root, body.path, body.newPath, excludedRoots)
  })

  app.delete('/v1/file-manager/entry', { config: { requiredPermission: 'workspace:write' } }, async (request: FastifyRequest, reply: FastifyReply): Promise<DeleteFileEntryResult> => {
    reply.header('Cache-Control', 'no-store')
    const query = fields(request.query, ['root', 'path', 'recursive'])
    if (typeof query.path !== 'string' || !query.path.trim()) {
      throw invalid('path 必须为非空相对路径。')
    }
    if (query.recursive !== undefined && query.recursive !== 'true' && query.recursive !== 'false') {
      throw invalid('recursive 参数仅支持 true 或 false。')
    }
    const expectedRevision = parseIfMatch(request, false)
    const { root, excludedRoots } = resolveRootContext(query.root)
    return deleteFileEntry(root, query.path, excludedRoots, {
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
