import type { AcceptChannelInboundInput, AcceptChannelInboundResult, ChannelInboundAcceptance } from '@keiko/protocol'
import type { AgentStoreManager } from '../infrastructure/database/agent-store-manager.js'
import type { StorageCoordinator } from '../infrastructure/database/storage-coordinator.js'
import type { StorageFacade } from '../infrastructure/database/storage-facade.js'
import { AgentChannelStore } from './agent-channel-store.js'

/** 排重先于新路由；接收、指令、路由与队列只在目标 Agent 库提交一次。 */
export class ChannelIngressCoordinator {
  constructor(private readonly manager: AgentStoreManager,
    private readonly storage: StorageFacade, private readonly admission: StorageCoordinator) {}

  accept(input: AcceptChannelInboundInput): Promise<AcceptChannelInboundResult> {
    return this.admission.withAdmission(async () => {
      this.admission.assertAdmissionHealthy()
      const existing = await this.findExternal(input.message.channelType, input.message.accountId, input.message.externalMessageId)
      if (existing) {
        if (existing.record.peer.kind !== input.message.peer.kind || existing.record.peer.id !== input.message.peer.id || existing.record.senderId !== input.message.senderId) {
          throw channelError('CHANNEL_MESSAGE_ID_CONFLICT','External message ID belongs to another sender or Peer')
        }
        return { kind: 'persisted', record: existing.record, created: false,
          ...(existing.commandRunId ? { commandRunId: existing.commandRunId } : {}) }
      }
      this.storage.assertAgentAvailable(input.route.agentId)
      const target = new AgentChannelStore(this.manager, input.route.agentId, (id) => Boolean(this.storage.getSessionDeletion(id)))
      const currentSessionId = await target.getCurrentRouteSessionId(input.route.baseSessionKey)
      const totals = { queuedGlobal: 0, queuedSession: 0, noRunGlobal: 0, noRunAccount: 0 }
      for (const database of this.manager.listDatabases()) {
        const counts = await new AgentChannelStore(this.manager, database.agentId).countCapacity(
          input.message.channelType, input.message.accountId, database.agentId === input.route.agentId ? currentSessionId : null)
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += counts[key]
      }
      const queues = input.message.kind === 'input'
      const queueFull = queues && (totals.queuedGlobal >= input.limits.maxQueuedGlobal || totals.queuedSession >= input.limits.maxQueuedPerSession)
      if ((!queues || queueFull) && (totals.noRunGlobal >= input.limits.maxNoRunTerminalGlobal || totals.noRunAccount >= input.limits.maxNoRunTerminalPerAccount)) {
        return { kind: 'dropped', reason: 'CHANNEL_INGRESS_RECORD_LIMIT' }
      }
      const resets = input.message.kind === 'command' && ['new', 'clear'].includes(input.message.command)
      const targetSessionId = resets || queues && !queueFull && !currentSessionId ? input.newSession.id : currentSessionId
      if (targetSessionId && !resets && this.storage.getSessionDeletion(targetSessionId)) {
        throw channelError('SESSION_EXPIRED', 'Session deletion is already requested')
      }
      if (targetSessionId === input.newSession.id) await this.storage.assertSessionIdUnusedWithinAdmission(input.newSession.id)
      const result = await target.applyInbound({ ...input,
        queueLimit: input.limits.maxQueuedPerSession,
        admission: queueFull ? 'queue_full' : 'accepted', expectedCurrentSessionId: currentSessionId, targetSessionId })
      return { kind: 'persisted', record: result.record, created: true,
        ...(result.commandRunId ? { commandRunId: result.commandRunId } : {}) }
    })
  }

  /** 跨已发现库先查原消息；同一外部身份跨库重复时拒绝猜测目标。 */
  async findExternal(channelType: string, accountId: string, externalMessageId: string): Promise<ChannelInboundAcceptance | null> {
    let found: ChannelInboundAcceptance | null = null
    for (const database of this.manager.listDatabases()) {
      const candidate = await new AgentChannelStore(this.manager, database.agentId).findAcceptance(channelType, accountId, externalMessageId)
      if (!candidate) continue
      if (found) throw channelError('STORAGE_CONSISTENCY_ERROR', 'External message is duplicated across Agent databases')
      found = candidate
    }
    return found
  }
}

function channelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
