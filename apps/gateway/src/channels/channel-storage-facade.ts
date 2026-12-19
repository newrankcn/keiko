import {
  type AcceptChannelInboundInput,
  type AcceptChannelInboundResult,
  type AbandonChannelPendingStoreInput,
  type BindChannelRunInput,
  type ChannelAccountStatistics,
  type ChannelDeliveryAccountKey,
  type ChannelInboundRecord,
  type ChannelMessageStore,
  type ClaimChannelQueuedInput,
  type CompleteChannelDeliveryInput,
  type FailChannelInboundInput,
  type FailChannelQueuedInput,
  type RevokeChannelAccessInput,
  type RunExecutionSnapshot,
  type Session,
  type ChannelSentMessage,
  type ChannelDeliveryRecord,
  type SaveChannelOutputInput,
} from '@keiko/protocol'
import type { AgentStoreManager } from '../infrastructure/database/agent-store-manager.js'
import type { StorageCoordinator } from '../infrastructure/database/storage-coordinator.js'
import type { StorageFacade } from '../infrastructure/database/storage-facade.js'
import { AgentChannelStore } from './agent-channel-store.js'
import type { ChannelIngressCoordinator } from './channel-ingress-coordinator.js'

/** 入站归属由各 Agent 库中的原始接收记录确定，排重先于新路由。 */
export class ChannelStorageFacade implements ChannelMessageStore {
  private readonly agents = new Map<string, AgentChannelStore>()
  private nextQueuedAgentIndex = 0

  constructor(
    private readonly manager: AgentStoreManager,
    private readonly storage: StorageFacade,
    private readonly admission: StorageCoordinator,
    private readonly ingress: ChannelIngressCoordinator,
  ) {
    this.storage.installChannelRunAdmission(async (params, session) => {
      const runId = await this.validateRunStartSource({
        session,
        runInput: params.run.input,
        execution: params.run.execution,
      })
      if (runId) throw channelError('CHANNEL_ROUTE_INVALID', 'Inbound source already has a Run')
    })
  }

  acceptInboundAtomic(input: AcceptChannelInboundInput): Promise<AcceptChannelInboundResult> {
    return this.ingress.accept(input)
  }

  /** 已删除会话的有限期排重记录也参与账号发现。 */
  async listRecordedAccounts(): Promise<readonly ChannelDeliveryAccountKey[]> {
    const accounts = new Map<string, ChannelDeliveryAccountKey>()
    for (const database of this.manager.listDatabases()) {
      for (const account of await this.agent(database.agentId).listRecordedAccounts()) accounts.set(JSON.stringify(account), account)
    }
    return [...accounts.values()]
  }

  async getInboundMessage(channelType: string, accountId: string, externalMessageId: string): Promise<ChannelInboundRecord | null> {
    return (await this.ingress.findExternal(channelType, accountId, externalMessageId))?.record ?? null
  }

  /** 原发起人只能来自 Run 所属 Agent 库的持久接收记录。 */
  async getInboundByRunId(runId: string): Promise<ChannelInboundRecord | null> {
    const run = await this.storage.getRun(runId)
    if (!run) return null
    const store = this.agent(run.agentId)
    const record = await store.getInboundByRunId(runId)
    if (record) await store.getAcceptanceById(record.id)
    return record
  }

  /** 调用方可在存储门禁内再次执行此校验，防止接收后来源被替换。 */
  async validateRunStartSource(input: {
    session: Session
    runInput: string
    execution: RunExecutionSnapshot
  }): Promise<string | null> {
    if (input.execution.origin.kind !== 'channel') {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run source is not a channel inbound message')
    }
    const store = this.agent(input.session.agentId)
    const source = await store.getAcceptanceById(input.execution.origin.inboundMessageId)
    if (!source || source.record.agentId !== input.session.agentId || source.record.sessionId !== input.session.id) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Channel source does not belong to this Session')
    }
    return store.validateRunStartSource(input)
  }

  async peekNextQueued(sessionId: string): Promise<ChannelInboundRecord | null> {
    const session = await this.storage.getSession(sessionId)
    return session ? this.agent(session.agentId).peekNextQueued(sessionId) : null
  }

  /** 保留各 Agent 库内的队首顺序，并在多 Agent 间轮转交错，避免单 Agent 持续抢占。 */
  async listQueuedSessionIds(): Promise<readonly string[]> {
    const databases = this.manager.listDatabases()
    if (!databases.length) return []
    const batches = await Promise.all(databases.map((identity) =>
      this.agent(identity.agentId!).listQueuedSessionIds()))
    const nonEmpty = batches.filter((batch) => batch.length > 0)
    if (!nonEmpty.length) return []
    const start = this.nextQueuedAgentIndex % nonEmpty.length
    this.nextQueuedAgentIndex = (start + 1) % nonEmpty.length
    const ordered = [...nonEmpty.slice(start), ...nonEmpty.slice(0, start)]
    const result: string[] = []
    const seen = new Set<string>()
    const maxLen = Math.max(...ordered.map((batch) => batch.length))
    for (let index = 0; index < maxLen; index++) {
      for (const batch of ordered) {
        const sessionId = batch[index]
        if (!sessionId || seen.has(sessionId)) continue
        seen.add(sessionId)
        result.push(sessionId)
      }
    }
    return result
  }

  async listQueuedSessionIdsForAccount(
    channelType: string,
    accountId: string,
  ): Promise<readonly string[]> {
    const batches = await Promise.all(this.manager.listDatabases().map((identity) =>
      this.agent(identity.agentId!).listQueuedSessionIdsForAccount(channelType, accountId)))
    return [...new Set(batches.flat())]
  }

  /** 同一存储准入内核对 FIFO 队首的原供应商身份，配置切换不能认领旧来源消息。 */
  claimNextQueued(input: ClaimChannelQueuedInput): Promise<ChannelInboundRecord | null> {
    return this.admission.withAdmission(async () => {
      let session: Session
      try {
        session = await this.storage.assertSessionUsableWithinAdmission(input.sessionId)
      } catch (error) {
        if (['SESSION_EXPIRED', 'SESSION_NOT_FOUND'].includes((error as { code: string }).code)) return null
        throw error
      }
      const store = this.agent(session.agentId)
      const next = await store.peekNextQueued(input.sessionId)
      if (!next) return null
      return store.claimNextQueued(input)
    })
  }

  async bindRunAtomic(input: BindChannelRunInput): Promise<ChannelInboundRecord | null> {
    const store = await this.findMessageStore(input.messageId)
    if (!store) return null
    const source = await store.getAcceptanceById(input.messageId)
    const run = await this.storage.getRun(input.runId)
    if (!source || !run || run.agentId !== source.record.agentId || run.input !== input.expectedInput) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run differs from inbound Agent or original input')
    }
    return store.bindRunAtomic(input)
  }

  requeueStarting(messageId: string, updatedAt: string): Promise<boolean> {
    return this.withMessage(messageId, (store) => store.requeueStarting(messageId, updatedAt), false)
  }

  failBeforeRun(input: FailChannelInboundInput): Promise<ChannelInboundRecord | null> {
    return this.withMessage(input.messageId,
      (store) => store.failBeforeRun(input), null)
  }

  async listStarting(): Promise<readonly ChannelInboundRecord[]> {
    const batches = await Promise.all(this.manager.listDatabases().map((identity) =>
      this.agent(identity.agentId!).listStarting()))
    return batches.flat()
  }

  async listPendingAccountMessages(
    channelType: string,
    accountId: string,
  ): Promise<readonly ChannelInboundRecord[]> {
    const batches = await Promise.all(this.manager.listDatabases().map((identity) =>
      this.agent(identity.agentId!).listPendingAccountMessages(channelType, accountId)))
    return batches.flat()
  }

  /** 账号暂停并修复 starting 后逐库事务提交；中断后按当前配置重新筛选。 */
  abandonPendingAtomic(input: AbandonChannelPendingStoreInput): Promise<void> {
    return this.admission.withAdmission(async () => {
      for (const { agentId } of this.manager.listDatabases()) {
        await this.agent(agentId).abandonPendingAtomic(input)
      }
    })
  }

  /** 撤权消息仅在所属库更新，已提交状态使重复处理不再产生变化。 */
  revokeAccessAtomic(input: RevokeChannelAccessInput): Promise<void> {
    return this.admission.withAdmission(async () => {
      for (const { agentId } of this.manager.listDatabases()) {
        await this.agent(agentId).revokeAccessAtomic(input)
      }
    })
  }

  /** 按当前 Agent 配置关闭失去路由目标的 queued 消息，不持久化批次进度。 */
  failQueuedAtomic(input: FailChannelQueuedInput): Promise<void> {
    return this.admission.withAdmission(async () => {
      for (const { agentId } of this.manager.listDatabases()) {
        await this.agent(agentId).failQueuedAtomic(input)
      }
    })
  }

  /** 汇总各 Agent 库的账号状态数量，不生成跨库接收水位。 */
  async getAccountStatistics(
    channelType: string,
    accountId: string,
  ): Promise<ChannelAccountStatistics> {
    const batches = await Promise.all(this.manager.listDatabases().map((identity) =>
      this.agent(identity.agentId!).getAccountStatistics(channelType, accountId)))
    const total: ChannelAccountStatistics = {
      queuedCount: 0, startingCount: 0, activeRunCount: 0,
      noRunTerminalCount: 0, pendingDeliveryCount: 0, failedDeliveryCount: 0,
      abandonedDeliveryCount: 0, interruptedRunCount: 0,
      waitingApprovalRunCount: 0,
    }
    for (const row of batches) {
      for (const key of Object.keys(total) as Array<keyof ChannelAccountStatistics>) {
        total[key] += row[key]
      }
    }
    return total
  }

  async getGlobalNoRunTerminalCount(): Promise<number> {
    const counts = await Promise.all(this.manager.listDatabases().map((identity) =>
      this.agent(identity.agentId!).countCapacity('', '', null)))
    return counts.reduce((total, row) => total + row.noRunGlobal, 0)
  }

  async listDeliverySources(): Promise<readonly ChannelInboundRecord[]> {
    const rows = await Promise.all(this.manager.listDatabases().map(({ agentId }) => this.agent(agentId).listDeliverySources()))
    return rows.flat()
  }
  async getRunSnapshot(sourceId: string, knownEventSeq?: number): Promise<import('@keiko/protocol').ChannelRunSnapshot | null> {
    const store = await this.findMessageStore(sourceId)
    const source = store ? await store.getInboundById(sourceId) : null
    return source?.runId ? this.storage.getChannelRunSnapshot(source.runId,knownEventSeq) : null
  }
  getMainReply(sourceId: string): Promise<ChannelSentMessage | null> {
    return this.withMessage(sourceId,(store) => store.getMainReply(sourceId),null)
  }
  saveOutput(input: SaveChannelOutputInput): Promise<ChannelSentMessage | null> {
    return this.withMessage(input.sourceId,(store) => store.saveOutput(input),null)
  }
  listPendingOutputs(sourceId: string): Promise<readonly ChannelDeliveryRecord[]> {
    return this.withMessage(sourceId,(store) => store.listPendingOutputs(sourceId),[])
  }
  beginSending(sourceId: string, messageId: string, expectedEventId: string | null, updatedAt: string): Promise<boolean> {
    return this.admission.withAdmission(() => this.withMessage(sourceId,
      (store) => store.beginSending(sourceId,messageId,expectedEventId,updatedAt),false))
  }
  completeDeliveryAttempt(input: CompleteChannelDeliveryInput): Promise<boolean> {
    return this.withMessage(input.sourceId,(store) => store.completeDeliveryAttempt(input),false)
  }

  private async withMessage<T>(
    messageId: string,
    operation: (store: AgentChannelStore) => Promise<T>,
    missing: T,
  ): Promise<T> {
    const store = await this.findMessageStore(messageId)
    return store ? operation(store) : missing
  }

  /** 任一已发现库不可读或同一消息 ID 跨库重复时拒绝分发。 */
  private async findMessageStore(messageId: string): Promise<AgentChannelStore | null> {
    let found: AgentChannelStore | null = null
    for (const database of this.manager.listDatabases()) {
      const store = this.agent(database.agentId)
      if (!await store.getInboundById(messageId)) continue
      if (found) throw consistencyError('Inbound message ID is duplicated across Agent databases')
      found = store
    }
    return found
  }

  private agent(agentId: string): AgentChannelStore {
    let store = this.agents.get(agentId)
    if (!store) {
      store = new AgentChannelStore(this.manager, agentId, (id) => Boolean(this.storage.getSessionDeletion(id)))
      this.agents.set(agentId, store)
    }
    return store
  }
}

function channelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function consistencyError(message: string): Error & { code: string } {
  return channelError('STORAGE_CONSISTENCY_ERROR', message)
}
