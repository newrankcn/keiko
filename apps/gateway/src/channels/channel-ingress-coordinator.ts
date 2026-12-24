import { randomUUID } from 'node:crypto'
import { CHAT_IMAGE_LIMITS, isStandaloneSessionControlInput, type AcceptChannelInboundInput, type AcceptChannelInboundResult,
  type ChannelInboundAcceptance, type ChannelInboundRecord, type ChannelInboundRejectionReason, type ImageInputModelError } from '@keiko/protocol'
import type { AgentStoreManager } from '../infrastructure/database/agent-store-manager.js'
import type { StorageCoordinator } from '../infrastructure/database/storage-coordinator.js'
import type { StorageFacade } from '../infrastructure/database/storage-facade.js'
import type { ImageAttachmentService } from '../infrastructure/image-attachment-service.js'
import { AgentChannelStore } from './agent-channel-store.js'

const MAX_CONCURRENT_CHANNEL_IMAGE_BATCHES = 2

/** 排重先于新路由；在目标 Agent 库固定原收件和队列位置，媒体准备不占用存储准入。 */
export class ChannelIngressCoordinator {
  private preparingImages = 0

  constructor(private readonly manager: AgentStoreManager, private readonly storage: StorageFacade,
    private readonly admission: StorageCoordinator, private readonly images?: {
      attachments: Pick<ImageAttachmentService, 'prepareChannelImages'>
      modelError(agentId: string, sessionModelId?: string | null): ImageInputModelError | undefined
    }) {}

  /** 首次受理才准备媒体；排重、路由、容量或能力拒绝均不会读取图片。 */
  async accept(input: AcceptChannelInboundInput): Promise<AcceptChannelInboundResult> {
    const result = await this.reserve(input)
    if (result.kind !== 'persisted' || !result.created || !result.record.channelImagesPending) return result
    try {
      const record = await this.prepareImages(input, result.record)
      return record ? { ...result, record } : { kind: 'dropped', reason: 'CHANNEL_ROUTE_INVALID' }
    } finally { this.preparingImages-- }
  }

  /** 启动时先收口失去回调凭据的预占输入，避免队首因半成品停滞。 */
  recoverImagePreparations(now: string): Promise<void> {
    return this.admission.withAdmission(async () => {
      for (const { agentId } of this.manager.listDatabases()) await this.agent(agentId).recoverImagePreparations(now)
    })
  }

  private reserve(input: AcceptChannelInboundInput): Promise<AcceptChannelInboundResult> {
    return this.admission.withAdmission(async () => {
      this.admission.assertAdmissionHealthy()
      this.assertCurrent(input)
      let message = input.message
      const existing = await this.findExternal(message.channelType, message.accountId, message.externalMessageId)
      this.assertCurrent(input)
      if (existing) {
        if (existing.record.peer.kind !== message.peer.kind || existing.record.peer.id !== message.peer.id || existing.record.senderId !== message.senderId) {
          throw channelError('CHANNEL_MESSAGE_ID_CONFLICT', 'External message ID belongs to another sender or Peer')
        }
        return { kind: 'persisted', record: existing.record, created: false,
          ...(existing.commandRunId ? { commandRunId: existing.commandRunId } : {}) }
      }
      const route = input.resolveRoute()
      if (!route) return { kind: 'dropped', reason: 'CHANNEL_ROUTE_INVALID' }
      this.storage.assertAgentAvailable(route.agentId)
      const target = this.agent(route.agentId)
      const currentSessionId = await target.getCurrentRouteSessionId(route.baseSessionKey)
      if (message.kind === 'input' && message.imageCount !== undefined) {
        const reason = await this.imageRejection(input, message.input, message.imageCount, route.agentId, currentSessionId)
        if (reason) {
          const { kind: _, input: _text, imageCount: _count, ...source } = message
          message = { ...source, kind: 'rejected', reason }
        }
      }
      const totals = { queuedGlobal: 0, queuedSession: 0, noRunGlobal: 0, noRunAccount: 0 }
      for (const database of this.manager.listDatabases()) {
        const counts = await new AgentChannelStore(this.manager, database.agentId).countCapacity(
          message.channelType, message.accountId, database.agentId === route.agentId ? currentSessionId : null)
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += counts[key]
      }
      const queues = message.kind === 'input'
      const queueFull = queues && (totals.queuedGlobal >= input.limits.maxQueuedGlobal || totals.queuedSession >= input.limits.maxQueuedPerSession)
      if ((!queues || queueFull) && (totals.noRunGlobal >= input.limits.maxNoRunTerminalGlobal || totals.noRunAccount >= input.limits.maxNoRunTerminalPerAccount)) {
        return { kind: 'dropped', reason: 'CHANNEL_INGRESS_RECORD_LIMIT' }
      }
      const resets = message.kind === 'command' && ['new', 'clear'].includes(message.command)
      const targetSessionId = resets || queues && !queueFull && !currentSessionId ? input.newSessionId : currentSessionId
      if (targetSessionId && !resets && this.storage.getSessionDeletion(targetSessionId)) {
        throw channelError('SESSION_EXPIRED', 'Session deletion is already requested')
      }
      if (targetSessionId === input.newSessionId) await this.storage.assertSessionIdUnusedWithinAdmission(input.newSessionId)
      this.assertCurrent(input)
      const pendingImageIds = message.kind === 'input' && message.imageCount && !queueFull
        ? Array.from({ length: message.imageCount }, () => `img_${randomUUID()}`) : undefined
      const result = target.applyInbound({ message, recordId: input.recordId, receivedAt: input.receivedAt, route,
        newSession: { id: input.newSessionId, agentId: route.agentId, sessionKey: route.baseSessionKey, createdAt: input.receivedAt,
          projectId: null, status: 'active', permissionMode: null, mode: 'normal' },
        queueLimit: input.limits.maxQueuedPerSession, pendingImageIds,
        admission: queueFull ? 'queue_full' : 'accepted', expectedCurrentSessionId: currentSessionId, targetSessionId })
      if (result.record.channelImagesPending) this.preparingImages++
      return { kind: 'persisted', record: result.record, created: true,
        ...(result.commandRunId ? { commandRunId: result.commandRunId } : {}) }
    })
  }

  private async imageRejection(input: AcceptChannelInboundInput, text: string, count: number, agentId: string,
    sessionId: string | null): Promise<ChannelInboundRejectionReason | undefined> {
    if (!Number.isSafeInteger(count) || count < 1 || !input.readImage || !this.images) return 'ATTACHMENT_INVALID'
    if (count > CHAT_IMAGE_LIMITS.maxCount) return 'ATTACHMENT_LIMIT_EXCEEDED'
    if (isStandaloneSessionControlInput(text)) return 'CHANNEL_IMAGE_CONTROL_UNSUPPORTED'
    const session = sessionId ? await this.storage.assertSessionUsableWithinAdmission(sessionId, agentId) : null
    return this.images.modelError(agentId, session?.modelId) ??
      (this.preparingImages >= MAX_CONCURRENT_CHANNEL_IMAGE_BATCHES ? 'CHANNEL_IMAGE_BUSY' : undefined)
  }

  private async prepareImages(input: AcceptChannelInboundInput, record: ChannelInboundRecord): Promise<ChannelInboundRecord | null> {
    const { agentId, sessionId, attachmentIds } = record
    const isCurrent = () => input.isCurrent?.() !== false && (!sessionId || !this.storage.getSessionDeletion(sessionId))
    let ready: ChannelInboundRecord | undefined
    try {
      if (!sessionId || !attachmentIds?.length || !this.images || !input.readImage) {
        throw channelError('STORAGE_CONSISTENCY_ERROR', 'Channel image preparation has no source or attachment list')
      }
      await this.images.attachments.prepareChannelImages({ id: sessionId, agentId }, attachmentIds, input.readImage, isCurrent,
        (publish) => this.admission.withAdmission(async () => {
          this.admission.assertAdmissionHealthy()
          this.assertCurrent(input)
          const session = await this.storage.assertSessionUsableWithinAdmission(sessionId, agentId)
          const modelError = this.images!.modelError(agentId, session.modelId)
          if (modelError) throw channelError(modelError, 'Current model cannot accept channel images')
          this.assertCurrent(input)
          ready = this.agent(agentId).finishImagePreparation(record, publish, new Date().toISOString())
        }))
      if (!ready) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Channel images were not published')
      return ready
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      const outcomeCode = !isCurrent() || code === 'SESSION_NOT_FOUND' || code === 'SESSION_EXPIRED'
        ? 'CHANNEL_IMAGE_PREPARATION_INTERRUPTED'
        : code && ['MODEL_NOT_FOUND', 'MODEL_IMAGE_UNSUPPORTED', 'ATTACHMENT_INVALID', 'ATTACHMENT_TOO_LARGE',
            'ATTACHMENT_LIMIT_EXCEEDED', 'CHANNEL_IMAGE_DOWNLOAD_FAILED', 'CHANNEL_IMAGE_PREPARATION_INTERRUPTED'].includes(code)
          ? code : 'CHANNEL_IMAGE_PREPARATION_FAILED'
      return this.admission.withAdmission(() => this.agent(agentId).failBeforeRun({ agentId, messageId: record.id, outcomeCode,
        updatedAt: new Date().toISOString() }))
    }
  }

  /** 有效连接与数据库准入均成立才提交新的外部收件。 */
  private assertCurrent(input: AcceptChannelInboundInput): void {
    if (input.isCurrent && !input.isCurrent()) throw channelError('CHANNEL_AUTH_FAILED', 'Inbound connection is no longer current')
  }

  private agent(agentId: string): AgentChannelStore {
    return new AgentChannelStore(this.manager, agentId, (id) => Boolean(this.storage.getSessionDeletion(id)))
  }

  /** 跨已发现库先查原消息；同一外部身份跨库重复时拒绝猜测目标。 */
  private async findExternal(channelType: string, accountId: string, externalMessageId: string): Promise<ChannelInboundAcceptance | null> {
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
