import type { FastifyInstance } from 'fastify'
import type {
  ChannelAccountListResponse,
  UpdateWecomChannelConfigurationInput,
  UpdateWecomChannelCredentialInput,
} from '@keiko/protocol/gateway'
import type { ChannelManager } from '../../../channels/channel-manager.js'
import type { ChannelConfigurationService } from '../../../infrastructure/channel-configuration-service.js'
import { resolveIfMatch, setEntityTag } from '../concurrency.js'

/** 注册消息渠道配置与账号状态端点。 */
export function registerChannelRoutes(
  app: FastifyInstance,
  manager: ChannelManager,
  configuration?: ChannelConfigurationService,
): void {
  if (configuration) {
    app.get('/v1/channels/wecom/config', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const snapshot = await configuration.getWecomConfiguration()
      setEntityTag(reply, snapshot.settingsRevision)
      return snapshot
    })
    app.put('/v1/channels/wecom/config', async (request, reply) => {
      const raw = request.body as Partial<UpdateWecomChannelConfigurationInput> | undefined
      const legacy = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.expectedRevision === 'string'
        ? raw.expectedRevision : undefined
      const expectedRevision = resolveIfMatch(request, legacy, true) ?? ''
      const payload = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...raw, expectedRevision } as UpdateWecomChannelConfigurationInput
        : raw as UpdateWecomChannelConfigurationInput
      const updated = await configuration.updateWecomConfiguration(payload)
      setEntityTag(reply, updated.settingsRevision)
      return updated
    })
    app.put('/v1/channels/wecom/accounts/:accountId/credentials', async (request, _reply) => {
      const { accountId } = request.params as { accountId: string }
      const raw = request.body as Partial<UpdateWecomChannelCredentialInput> | undefined
      const legacy = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.expectedRevision === 'string'
        ? raw.expectedRevision : undefined
      const expectedRevision = resolveIfMatch(request, legacy, true) ?? ''
      const payload = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...raw, expectedRevision } as UpdateWecomChannelCredentialInput
        : raw as UpdateWecomChannelCredentialInput
      return configuration.updateWecomCredential(accountId, payload)
    })
  }
  app.get('/v1/channels', async (): Promise<ChannelAccountListResponse> => ({
    accounts: [...await manager.listAccounts()],
  }))
}
