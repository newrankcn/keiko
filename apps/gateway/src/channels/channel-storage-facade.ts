import {
  type AcceptChannelInboundInput,
  type AcceptChannelInboundResult,
  type AbandonChannelPendingStoreInput,
  type BindChannelRunInput,
  type ChannelAccountStatistics,
  type ChannelDeliveryAccountKey,
  type ChannelDeliveryVersion,
  type ChannelInboundRecord,
  type ChannelAccount,
  type SyncChannelAccountRegistryInput,
  type ChannelMessageStore,
  type ClaimChannelQueuedInput,
  type CompleteChannelDeliveryInput,
  type FailChannelInboundInput,
  type FailChannelQueuedInput,
  type RevokeChannelAccessInput,
  type ValidateChannelRunStartInput,
  type RunEvent,
  type Session,
  type ChannelDeliveryRecord,
  type WebReplyTarget,
} from '@keiko/protocol'
import type { AgentStoreManager } from '../infrastructure/database/agent-store-manager.js'
import type { StorageCoordinator } from '../infrastructure/database/storage-coordinator.js'
import type { StorageFacade } from '../infrastructure/database/storage-facade.js'
import type { SqliteGlobalStore } from '../infrastructure/database/sqlite-global-store.js'
import { AgentChannelStore } from './agent-channel-store.js'
import type { ChannelIngressCoordinator } from './channel-ingress-coordinator.js'

/** 入站归属由各 Agent 库中的原始接收记录确定，排重先于新路由。 */
export class ChannelStorageFacade implements ChannelMessageStore {
  private deliveryAvailable: () => void = () => undefined
  private sourceAllowed: (source: ChannelInboundRecord) => boolean = () => true
  private accountAllowsWork: (channelType: string, accountId: string) => boolean = () => true
  private operatorMayReply: (operatorId: string) => boolean = () => false
  private targetAllowed: (session: Session, target: WebReplyTarget, senderId: string) => boolean = () => false

  constructor(
    private readonly manager: AgentStoreManager,
    private readonly storage: StorageFacade,
    private readonly admission: StorageCoordinator,
    private readonly ingress: ChannelIngressCoordinator,
    private readonly global: SqliteGlobalStore,
  ) {
    this.storage.installChannelRunAdmission(async (params, session) => {
      const origin = params.run.execution.origin
      const runId = await this.validateRunStartSource({
        session,
        runInput: params.run.input,
        execution: params.run.execution,
        attachmentIds: params.run.attachments?.map((attachment) => attachment.id) ?? [],
      })
      if (origin.kind === 'channel' && !this.accountAllowsWork(origin.channelType, origin.accountId)) {
        throw channelError('CHANNEL_ACCOUNT_BUSY', 'Channel account is not accepting new Runs')
      }
      if (runId) throw channelError('CHANNEL_ROUTE_INVALID', 'Inbound source already has a Run')
    })
  }

  /** 读取全局账号生命周期记录，已退役身份仍供配置校验与历史审计使用。 */
  listChannelAccounts(): Promise<readonly ChannelAccount[]> { return this.global.listChannelAccounts() }

  /** 在全局事务中对齐当前配置与已记录来源，不改写 Agent 收件历史。 */
  syncChannelAccountRegistry(input: SyncChannelAccountRegistryInput): Promise<void> {
    return this.admission.withAdmission(async () => this.global.syncChannelAccountRegistry(input))
  }

  /** 配置入口可复用尚未退役的 ID；已退役身份必须创建新的本地账号 ID。 */
  assertChannelAccountAvailable(channelType: string, accountId: string): void {
    this.global.assertChannelAccountAvailable(channelType, accountId)
  }

  /** 受理或前置失败提交后唤醒正式发送侧。 */
  installDeliveryWake(wake: () => void): void { this.deliveryAvailable = wake }

  /** 恢复、审批等运行入口只能沿仍有效的原账号身份继续。 */
  installSourceAdmission(allows: (source: ChannelInboundRecord) => boolean): void { this.sourceAllowed = allows }

  /** 和账号切换共享运行门禁；提交 Run 和认领前在存储准入内再次核验。 */
  installAccountAdmission(allows: (channelType: string, accountId: string) => boolean): void { this.accountAllowsWork = allows }

  async acceptInboundAtomic(input: AcceptChannelInboundInput): Promise<AcceptChannelInboundResult> {
    const result = await this.ingress.accept(input)
    if (result.kind === 'persisted' && result.created) {
      if (result.record.messageKind === 'session_reset') this.storage.notifyEventsCommitted(result.record.agentId)
      this.deliveryAvailable()
    }
    return result
  }

  /** 已删除会话的有限期排重记录也参与账号发现。 */
  async listRecordedAccounts(): Promise<readonly ChannelDeliveryAccountKey[]> {
    const accounts = new Map<string, ChannelDeliveryAccountKey>()
    for (const database of this.manager.listDatabases()) {
      for (const account of await this.agent(database.agentId).listRecordedAccounts()) accounts.set(JSON.stringify(account), account)
    }
    return [...accounts.values()]
  }

  async getInboundById(agentId: string, id: string): Promise<ChannelInboundRecord | null> {
    return this.agentIfAvailable(agentId)?.getInboundById(id) ?? null
  }

  /** 原发起人只能来自 Run 所属 Agent 库的持久接收记录。 */
  async getInboundByRunId(runId: string): Promise<ChannelInboundRecord | null> {
    const run = await this.storage.getRun(runId)
    if (!run) return null
    const store = this.agent(run.agentId)
    const record = await store.getInboundByRunId(runId)
    if (record) await store.getAcceptanceById(record.id)
    return record && this.sourceAllowed(record) ? record : null
  }

  /** 调用方可在存储门禁内再次执行此校验，防止接收后来源被替换。 */
  async validateRunStartSource(input: ValidateChannelRunStartInput): Promise<string | null> {
    if (input.execution.origin.kind !== 'channel') {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run source is not a channel inbound message')
    }
    const store = this.agent(input.session.agentId)
    const source = await store.getAcceptanceById(input.execution.origin.inboundMessageId)
    if (!source || !this.sourceAllowed(source.record) || source.record.agentId !== input.session.agentId || source.record.sessionId !== input.session.id) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Channel source does not belong to this Session')
    }
    return store.validateRunStartSource(input)
  }

  async peekNextQueued(agentId: string, sessionId: string): Promise<ChannelInboundRecord | null> {
    return this.agentIfAvailable(agentId)?.peekNextQueued(sessionId) ?? null
  }

  /** 同一存储准入内核对 FIFO 队首的原供应商身份，配置切换不能认领旧来源消息。 */
  claimNextQueued(input: ClaimChannelQueuedInput): Promise<ChannelInboundRecord | null> {
    return this.admission.withAdmission(async () => {
      let session: Session
      try {
        session = await this.storage.assertSessionUsableWithinAdmission(input.sessionId, input.agentId)
      } catch (error) {
        if (['SESSION_EXPIRED', 'SESSION_NOT_FOUND'].includes((error as { code: string }).code)) return null
        throw error
      }
      const store = this.agent(session.agentId)
      const next = await store.peekNextQueued(input.sessionId)
      if (!next || !this.accountAllowsWork(next.channelType, next.accountId) || !this.sourceAllowed(next)) return null
      return store.claimNextQueued(input)
    })
  }

  async bindRunAtomic(input: BindChannelRunInput): Promise<ChannelInboundRecord | null> {
    const store = this.agentIfAvailable(input.agentId)
    if (!store) return null
    const source = await store.getAcceptanceById(input.messageId)
    const run = await this.storage.getRun(input.runId, input.agentId)
    if (!source || !run || run.agentId !== source.record.agentId || run.input !== input.expectedInput) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run differs from inbound Agent or original input')
    }
    return store.bindRunAtomic(input)
  }

  requeueStarting(agentId: string, messageId: string, updatedAt: string): Promise<boolean> {
    return this.admission.withAdmission(async () => this.agentIfAvailable(agentId)?.requeueStarting(messageId, updatedAt) ?? false)
  }

  async failBeforeRun(input: FailChannelInboundInput): Promise<ChannelInboundRecord | null> {
    const result = await this.admission.withAdmission(async () => this.agentIfAvailable(input.agentId)?.failBeforeRun(input) ?? null)
    if (result) this.deliveryAvailable()
    return result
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
        this.storage.notifyEventsCommitted(agentId)
      }
    })
  }

  /** 撤权消息仅在所属库更新，已提交状态使重复处理不再产生变化。 */
  revokeAccessAtomic(input: RevokeChannelAccessInput): Promise<void> {
    return this.admission.withAdmission(async () => {
      for (const { agentId } of this.manager.listDatabases()) {
        await this.agent(agentId).revokeAccessAtomic(input)
        this.storage.notifyEventsCommitted(agentId)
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

  /** 候选、提交和网络尝试共用实时的 Web 身份、机器人权限和路由校验。 */
  installWebReplyAdmission(operatorAllowed: (operatorId: string) => boolean,
    targetAllowed: (session: Session, target: WebReplyTarget, senderId: string) => boolean): void {
    this.operatorMayReply = operatorAllowed
    this.targetAllowed = targetAllowed
  }

  webReplyTargets(agentId: string, sessionId: string, operatorId: string, inboxId?: string): readonly WebReplyTarget[] {
    if (!this.operatorMayReply(operatorId)) return []
    return this.agentIfAvailable(agentId)?.webReplyTargets(sessionId, this.targetAllowed, inboxId) ?? []
  }

  async listDeliverySources(): Promise<readonly ChannelInboundRecord[]> {
    const rows = await Promise.allSettled(this.manager.listDatabases().map(async ({ agentId }) => this.agent(agentId).listDeliverySources()))
    return rows.flatMap((row) => row.status === 'fulfilled' ? row.value : [])
  }

  async getRunSnapshot(agentId: string, runId: string): Promise<import('@keiko/protocol').ChannelRunSnapshot | null> {
    return this.storage.getChannelRunSnapshot(agentId, runId)
  }

  /** 将条数限制下推到归属库，投递器每次只取该收件最早的待办。 */
  async listPendingOutputs(agentId: string, inboxId: string, limit?: number): Promise<readonly ChannelDeliveryRecord[]> {
    return this.agentIfAvailable(agentId)?.listPendingOutputs(inboxId, limit) ?? []
  }

  /** 发件只查询已知归属，避免跨库同值事件被误投递。 */
  async getRunDeliveryEvent(agentId: string, sessionId: string, runId: string, eventRef: string): Promise<RunEvent | null> {
    return this.agentIfAvailable(agentId)?.getRunDeliveryEvent(sessionId, runId, eventRef) ?? null
  }

  /** 等待存储准入期间断线或账号切换时，不抢占尚未发送的记录。 */
  async beginSending(input: ChannelDeliveryVersion, updatedAt: string, isCurrent?: () => boolean): Promise<string | null> {
    const attempt = await this.admission.withAdmission(async () => {
      if (isCurrent?.() === false) return null
      return this.agentIfAvailable(input.agentId)?.beginSending(input, updatedAt) ?? null
    })
    if (attempt) this.storage.notifyEventsCommitted(input.agentId)
    return attempt
  }

  async completeDeliveryAttempt(input: CompleteChannelDeliveryInput): Promise<boolean> {
    // 正在排空的账号仍可以写回原尝试；Agent 删除在途门禁会等发送侧退出。
    if (!this.manager.isOpen(input.agentId)) return false
    const changed = await this.agent(input.agentId).completeDeliveryAttempt(input)
    if (changed) this.storage.notifyEventsCommitted(input.agentId)
    return changed
  }

  async recoverDeliveryAttempts(updatedAt: string): Promise<void> {
    for (const { agentId } of this.manager.listDatabases()) await this.agent(agentId).recoverDeliveryAttempts(updatedAt)
  }

  /** 始终使用管理器当前连接；删除后同 ID 重建时不会拿到已关闭的库。 */
  private agent(agentId: string): AgentChannelStore {
    return new AgentChannelStore(this.manager, agentId, (id) => Boolean(this.storage.getSessionDeletion(id)))
  }

  private agentIfAvailable(agentId: string): AgentChannelStore | null {
    return this.manager.isOpen(agentId) && !this.manager.isBlocked(agentId) ? this.agent(agentId) : null
  }

}

function channelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
