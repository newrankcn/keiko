import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { resolveGatewayDistPath } from '../../infrastructure/app-root.js'

// Web 构建产物随 Gateway dist 一起分发，源码包和原生产物使用同一路径。
const webRoot = resolveGatewayDistPath('web')
const assetTypes: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

/** 浏览器可直接访问的页面路由；仅这些模板公开 HTML，不对未知 API 做通配回退。 */
const pageRoutes = ['/', '/index.html', '/connect', '/setup', '/sessions/:sessionId', '/automations', '/automations/new', '/automations/:automationId', '/settings', '/settings/:tab'] as const

/** 按 Fastify 已匹配的路由模板公开 GET/HEAD 页面资源，避免路径前缀误放行业务 API。 */
export function isWebUiRequest(method: string, routePath: string | undefined): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  return pageRoutes.some((route) => route === routePath) || routePath === '/assets/*'
}

/** 按已校验的挂载路径注册任务台；HTML 注入公开前缀，文件访问不得越出 assets。 */
export function registerWebUiRoutes(app: FastifyInstance, basePath: string): void {
  const prefix = basePath === '/' ? '' : basePath
  const sendIndex = async (request: FastifyRequest, reply: FastifyReply) => {
    if (prefix && request.url.split('?')[0] === prefix) {
      const queryIndex = request.url.indexOf('?')
      return reply.redirect(`${prefix}/${queryIndex < 0 ? '' : request.url.slice(queryIndex)}`, 308)
    }
    try {
      const source = await readFile(path.join(webRoot, 'index.html'), 'utf8')
      // Vite 以相对路径构建，入口资源改为固定前缀，深链接刷新也不随页面层级改变；动态分包仍相对模块加载。
      const html = source.replace('<head>', `<head>\n    <meta name="keiko-base-path" content="${basePath}" />`)
        .replace(/((?:src|href)=["'])(?:\.\/|\/)assets\//g, `$1${prefix}/assets/`)
      return reply.header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .type('text/html; charset=utf-8').send(html)
    } catch (error) {
      if (!isMissingFile(error)) throw error
      return reply.status(503).type('text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send('<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>Keiko</title><p>Keiko 页面资源尚未构建，请在源码仓库执行 pnpm build:source 后重新访问。</p></html>')
    }
  }
  for (const route of pageRoutes) app.get(route, sendIndex)
  app.get<{ Params: { '*': string } }>('/assets/*', async (request, reply) => {
    const assetsRoot = path.join(webRoot, 'assets')
    const file = path.resolve(assetsRoot, request.params['*'])
    const relative = path.relative(assetsRoot, file)
    const contentType = assetTypes[path.extname(file)]
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !contentType) {
      throw Object.assign(new Error('Web asset not found'), { code: 'FILE_NOT_FOUND' })
    }
    try {
      // 除路径穿越外也阻断符号链接逃逸，绝不公开 Gateway 代码或配置文件。
      const [actualRoot, actualFile] = await Promise.all([realpath(assetsRoot), realpath(file)])
      const actualRelative = path.relative(actualRoot, actualFile)
      if (actualRelative.startsWith('..') || path.isAbsolute(actualRelative)) {
        throw Object.assign(new Error('Web asset not found'), { code: 'FILE_NOT_FOUND' })
      }
      const content = await readFile(actualFile)
      return reply.header('Cache-Control', 'public, max-age=31536000, immutable')
        .header('X-Content-Type-Options', 'nosniff')
        .type(contentType).send(content)
    } catch (error) {
      if (!isMissingFile(error)) throw error
      throw Object.assign(new Error('Web asset not found'), { code: 'FILE_NOT_FOUND' })
    }
  })
}

function isMissingFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}
