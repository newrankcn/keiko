import type { FastifyInstance } from 'fastify'
import { normalizeGatewayBasePath, parseGatewayAccessSettings } from '@keiko/protocol/gateway'
import type { GatewayAccessView, GatewayRuntimeMetadata } from '@keiko/protocol/gateway'
import type { SettingsManager } from '../../../infrastructure/settings-manager.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 网络访问只修改文件中的 publicUrl；当前监听、来源和路由保持启动快照，重启后才重新装配。 */
export function registerGatewayAccessRoutes(app: FastifyInstance, options: {
  settings: SettingsManager
  managed: boolean
  publicUrl?: string
  getStatus: () => Pick<GatewayRuntimeMetadata, 'host' | 'port' | 'basePath'>
}): void {
  const route = '/v1/system/gateway-access'
  const config = { requiredPermission: 'system:manage' as const }
  const view = ({ settings, revision }: ReturnType<SettingsManager['readGatewayAccessSettings']>): GatewayAccessView => {
    const saved = parseGatewayAccessSettings(settings)
    const { host, port, basePath = '/' } = options.getStatus()
    return {
      revision,
      managed: options.managed,
      restartRequired: !options.managed && (options.publicUrl !== saved.publicUrl || basePath !== (saved.basePath ?? '/')),
      saved: {
        publicUrl: saved.publicUrl ?? null,
        basePath: saved.basePath ?? '/',
        explicitBasePath: settings?.basePath === undefined ? null : normalizeGatewayBasePath(settings.basePath),
      },
      effective: { publicUrl: options.publicUrl ?? null, basePath, host, port },
    }
  }

  app.get(route, { config }, async (_request, reply) => {
    const current = view(options.settings.readGatewayAccessSettings())
    reply.header('Cache-Control', 'no-store')
    setEntityTag(reply, current.revision)
    return current
  })

  app.put(route, { config, bodyLimit: 8192 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!request.authPrincipal?.isAdmin || options.managed) {
      throw Object.assign(new Error(options.managed ? 'Gateway 网络访问由宿主管理，不能在线修改。' : '仅管理员可以修改 Gateway 对外地址。'), { code: 'PERMISSION_DENIED' })
    }
    const input = request.body
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
        !Object.hasOwn(input, 'publicUrl') || !('publicUrl' in input) || (input.publicUrl !== null && typeof input.publicUrl !== 'string')) {
      throw Object.assign(new Error('请求体只能包含 publicUrl（HTTP(S) 地址或 null）。'), { code: 'INVALID_ARGUMENTS' })
    }
    const updated = view(options.settings.saveGatewayPublicUrl(input.publicUrl, parseIfMatch(request)))
    setEntityTag(reply, updated.revision)
    return updated
  })
}
