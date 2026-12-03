import type { FastifyInstance } from 'fastify'
import type {
  ChannelAccountListResponse,
  UpdateWecomChannelConfigurationInput,
  UpdateWecomChannelCredentialInput,
} from '@keiko/protocol/gateway'
import type { ChannelManager } from '../../../channels/channel-manager.js'
import type { ChannelConfigurationService } from '../../../infrastructure/channel-configuration-service.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 注册消息渠道配置与账号状态端点。 */
export function registerChannelRoutes(
  app: FastifyInstance,
  manager: ChannelManager,
  configuration?: ChannelConfigurationService,
): void {
  const manage = { config: { requiredPermission: 'channels:manage' as const } }
  if (configuration) {
    app.get('/v1/channels/wecom/config', manage, async (_request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const snapshot = await configuration.getWecomConfiguration()
      setEntityTag(reply, snapshot.settingsRevision)
      return snapshot
    })
    app.put('/v1/channels/wecom/config', manage, async (request, reply) => {
      const raw = request.body as Record<string, unknown> | undefined
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'expectedRevision' in raw) {
        throw Object.assign(new Error('expectedRevision 请求体字段已移除，请通过 If-Match 请求头传递版本'), { code: 'INVALID_ARGUMENTS' })
      }
      const expectedRevision = parseIfMatch(request)
      const payload = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...raw, expectedRevision } as UpdateWecomChannelConfigurationInput
        : raw as unknown as UpdateWecomChannelConfigurationInput
      const updated = await configuration.updateWecomConfiguration(payload)
      setEntityTag(reply, updated.settingsRevision)
      return updated
    })
    app.put('/v1/channels/wecom/accounts/:accountId/credentials', manage, async (request, _reply) => {
      const { accountId } = request.params as { accountId: string }
      const raw = request.body as Record<string, unknown> | undefined
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'expectedRevision' in raw) {
        throw Object.assign(new Error('expectedRevision 请求体字段已移除，请通过 If-Match 请求头传递版本'), { code: 'INVALID_ARGUMENTS' })
      }
      const expectedRevision = parseIfMatch(request)
      const payload = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...raw, expectedRevision } as UpdateWecomChannelCredentialInput
        : raw as unknown as UpdateWecomChannelCredentialInput
      return configuration.updateWecomCredential(accountId, payload)
    })
  }
  app.get('/v1/channels', manage, async (): Promise<ChannelAccountListResponse> => ({
    accounts: [...await manager.listAccounts()],
  }))
}
