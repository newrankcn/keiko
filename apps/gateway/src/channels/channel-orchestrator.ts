import { createSessionId } from '@keiko/pi-runtime'
import { NOOP_TELEMETRY, type TelemetryPort } from '@keiko/protocol'
import crypto from 'node:crypto'
import {
  buildChannelRunIdempotencyKey,
  isRunTerminalStatus,
  type ChannelAccountIdentity,
  type ChannelInboundRecord,
  type ChannelInboundImageReader,
  type ChannelInboundMessage,
  type ChannelInboundReceipt,
  type ChannelIngressLimits,
  type ChannelMessageStore,
  type ChannelRouter,
  type WebReplyTarget,
  type Session,
  type SessionStore,
  type TaskRuntime,
  type RunExecutionSnapshot,
} from '@keiko/protocol'
import type { SessionDriveResult } from '../infrastructure/session-input-service.js'
import type { ChannelAccessPolicy } from './channel-access-policy.js'

export const DEFAULT_CHANNEL_INGRESS_LIMITS: ChannelIngressLimits = {
  maxQueuedPerSession: 20,
  maxQueuedGlobal: 1_000,
  maxNoRunTerminalPerAccount: 1_000,
  maxNoRunTerminalGlobal: 10_000,
}

/** 单账号入站执行门禁；身份必须已经由适配器认证并完成持久登记。 */
export interface ChannelIngressAccount {
  identity: ChannelAccountIdentity
  accessPolicy: ChannelAccessPolicy
  /** 新入站还要求当前默认路由完整；既有队列沿用固化路由，不受其影响。 */
  ingressAllowed: boolean
}

export interface ChannelOrchestratorOptions {
  telemetry?: TelemetryPort
  limits?: Partial<ChannelIngressLimits>
  now?: () => string
  createId?: (prefix: string) => string
  onDiagnostic?: (code: string) => void
  /** 输出已校验发送者 ID 与入站决策，不包含消息正文、Peer ID 或原始帧。 */
  onIngressLogEvent?: (event: ChannelIngressLogEvent) => void
}

/** 单条规范化消息的入站决策诊断；reason 使用固定类别或稳定错误码。 */
export interface ChannelIngressLogEvent {
  channelType: string
  accountId: string
  senderId: string
  peerKind: ChannelInboundMessage['peer']['kind']
  outcome: 'accepted' | 'blocked' | 'ignored' | 'failed'
  reason: string
}

/** 将已授权渠道消息原子入队，并按 Session FIFO 驱动现有 TaskRuntime。 */
export class ChannelOrchestrator {
  private readonly limits: ChannelIngressLimits
  private readonly now: () => string
  private readonly createId: (prefix: string) => string
  private readonly onDiagnostic: (code: string) => void
  private readonly onIngressLogEvent: (event: ChannelIngressLogEvent) => void
  private readonly activeAccountTasks = new Map<string, Set<Promise<SessionDriveResult>>>()
  private readonly activeIngressTasks = new Map<string, Set<Promise<ChannelInboundReceipt>>>()
  private readonly stopDispatches = new Map<string, Promise<void>>()
  private readonly queuedNoticeAt = new Map<string, number>()
  private readonly progressNoticeAt = new Map<string, number>()
  private readonly pausedAccounts = new Set<string>()
  private draining = false
  private updateBlocked: () => boolean = () => false

  /** 维护门禁不销毁渠道连接；在途入站和调度仍作为更新占用。 */
  installUpdateAdmission(blocked: () => boolean): void { this.updateBlocked = blocked }
  /** 接收事务和队列驱动都纳入维护占用，避免停止服务时丢失在途来源。 */
  hasPendingOperations(): boolean { return this.activeIngressTasks.size > 0 || this.activeAccountTasks.size > 0 || this.stopDispatches.size > 0 }
  private accountAllowsWork: (channelType: string, accountId: string) => boolean = () => true
  private sourceBlockCode: (source: ChannelInboundRecord) => string | null = () => null
  private scheduler?: { wake(agentId: string, sessionId: string): Promise<void>; available(): void }

  constructor(
    private readonly sessionStore: SessionStore,
    private readonly messageStore: ChannelMessageStore,
    private readonly runtime: TaskRuntime,
    private router: ChannelRouter,
    private readonly accounts: ReadonlyMap<string, ChannelIngressAccount>,
    private readonly options: ChannelOrchestratorOptions = {},
  ) {
    this.limits = { ...DEFAULT_CHANNEL_INGRESS_LIMITS, ...options.limits }
    this.now = options.now ?? (() => new Date().toISOString())
    this.createId = options.createId ?? ((prefix) => prefix === 'sess' ? createSessionId() : `${prefix}_${crypto.randomUUID()}`)
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined)
    this.onIngressLogEvent = options.onIngressLogEvent ?? (() => undefined)
  }

  /** 受影响账号的入站和队列已暂停后替换路由；已接收记录继续使用固化路由。 */
  updateRouter(router: ChannelRouter): void {
    this.router = router
  }

  /** Web 主动同步只允许仍解析到原 Agent 和原会话键的地址。 */
  matchesReplyRoute(session: Session, target: WebReplyTarget): boolean {
    try {
      const route = this.router.resolve(target.channelType, target.accountId, target.peer)
      return route.agentId === session.agentId && route.baseSessionKey === session.sessionKey
    } catch (error) {
      if (stableErrorCode(error) === 'CHANNEL_ROUTE_INVALID') return false
      throw error
    }
  }

  /** Gateway 统一调度时只由该入口按来源推进队首；账号门禁仍由渠道层持有。 */
  attachScheduler(scheduler: { wake(agentId: string, sessionId: string): Promise<void>; available(): void }): void {
    this.scheduler = scheduler
  }

  /** 按来源推进队首；启动失败回队时通知统一调度器延后重试。 */
  driveSession(session: Session): Promise<SessionDriveResult> { return this.driveNext(session) }

  /** 账号配置已提交但仍待应用时，调度不再认领其后续输入。 */
  installAccountAdmission(allows: (channelType: string, accountId: string) => boolean, blockCode: (source: ChannelInboundRecord) => string | null): void {
    this.accountAllowsWork = allows
    this.sourceBlockCode = blockCode
  }

  /**
   * 执行访问控制、固化路由并提交原子接收事务。
   * 未授权、重复、存储背压或无需回复的结果不会保留本次供应商回调。
   */
  async acceptInbound(message: ChannelInboundMessage, isCurrent?: () => boolean, readImage?: ChannelInboundImageReader): Promise<ChannelInboundReceipt> {
    if (this.updateBlocked()) throw channelError('KEIKO_UPDATE_BUSY', 'Gateway 正在更新，请稍后重试。')
    const key = accountKey(message.channelType, message.accountId)
    if (this.pausedAccounts.has(key)) {
      throw channelError('CHANNEL_ACCOUNT_BUSY', 'Channel account is being coordinated')
    }
    const span = (this.options.telemetry ?? NOOP_TELEMETRY).startSpan('keiko.channel.receive', { scope: 'keiko.channels', kind: 'CONSUMER', parent: null,
      attributes: { 'keiko.channel.type': message.channelType, 'keiko.channel.account_id': message.accountId } })
    const task = span.run(() => this.acceptInboundWithinAccount(message, isCurrent, readImage)).then((receipt) => { span.end(); return receipt },
      (error: unknown) => { span.end('ERROR', stableErrorCode(error)); throw error })
    const active = this.activeIngressTasks.get(key) ?? new Set<Promise<ChannelInboundReceipt>>()
    active.add(task)
    this.activeIngressTasks.set(key, active)
    try {
      return await task
    } finally {
      active.delete(task)
      if (active.size === 0) this.activeIngressTasks.delete(key)
    }
  }

  private async acceptInboundWithinAccount(message: ChannelInboundMessage, isCurrent?: () => boolean,
    readImage?: ChannelInboundImageReader): Promise<ChannelInboundReceipt> {
    if (this.draining) {
      this.logIngress(message, 'blocked', 'gateway_draining')
      return { retainReplyContext: false }
    }
    const key = accountKey(message.channelType, message.accountId)
    const account = this.accounts.get(key)
    if (!account) {
      this.logIngress(message, 'blocked', 'account_unavailable')
      return { retainReplyContext: false }
    }
    if (!account.accessPolicy.allows(message.peer, message.senderId)) {
      this.logIngress(message, 'blocked', 'access_denied')
      return { retainReplyContext: false }
    }

    try {
      const accepted = await this.messageStore.acceptInboundAtomic({
        message,
        ...(readImage ? { readImage } : {}),
        isCurrent: () => !this.draining && !this.pausedAccounts.has(key) && !this.updateBlocked() &&
          this.accountAllowsWork(message.channelType, message.accountId) &&
          this.accounts.get(key)?.accessPolicy.allows(message.peer, message.senderId) === true && (isCurrent?.() ?? true),
        resolveRoute: () => account.ingressAllowed ? this.router.resolve(message.channelType, message.accountId, message.peer) : null,
        newSessionId: this.createId('sess'),
        recordId: this.createId('channel_message'),
        receivedAt: this.now(),
        limits: this.limits,
      })
      if (accepted.kind === 'dropped') {
        this.logIngress(message, 'blocked', accepted.reason)
        return { retainReplyContext: false }
      }
      if (message.kind === 'command' && message.command === 'stop' &&
          accepted.commandRunId) {
        this.dispatchStop(accepted.record.agentId, accepted.commandRunId)
      }
      if (!accepted.created) {
        this.logIngress(message, 'ignored', 'duplicate')
        return { retainReplyContext: false }
      }
      this.logIngress(
        message,
        'accepted',
        accepted.record.resultCode ?? accepted.record.status,
      )
      const passiveNotice = accepted.record.status === 'queued' && accepted.record.sessionId
        ? await this.queueNoticeIfWaiting(message, accepted.record)
        : undefined
      const { sessionId, eventId, status } = accepted.record
      if (sessionId && (status === 'queued' || eventId && message.kind === 'input' && message.imageCount)) {
        // 只唤醒实际入过队的图片；能力拒收不触碰执行队列。
        void this.wakeSession(accepted.record.agentId, sessionId).catch(() => undefined)
      }
      return {
        retainReplyContext: accepted.record.status === 'queued' || accepted.record.resultCode !== 'CHANNEL_INPUT_EMPTY',
        ...(passiveNotice ? { passiveNotice } : {}),
      }
    } catch (error) {
      this.logIngress(message, 'failed', stableErrorCode(error))
      throw error
    }
  }

  /** 从原取消事件解析的目标续做取消；重复回调不触及后续 Run。 */
  private dispatchStop(agentId: string, runId: string): void {
    if (this.stopDispatches.has(runId)) return
    const task = (async () => {
      const run = await this.sessionStore.getRun(runId, agentId)
      if (!run || isRunTerminalStatus(run.status)) return
      const cancelled = await this.runtime.cancel(runId)
      await this.wakeSession(run.agentId, cancelled.sessionId)
    })().catch((error: unknown) => {
      this.onDiagnostic(stableErrorCode(error))
    }).finally(() => {
      this.stopDispatches.delete(runId)
    })
    this.stopDispatches.set(runId, task)
  }

  /** 仅对确实在 Session 队列中等待的消息发送临时提示；重复来源在到达此处前已排重。 */
  private async queueNoticeIfWaiting(message: ChannelInboundMessage, record: ChannelInboundRecord): Promise<string | undefined> {
    if (message.kind !== 'input' || !record.sessionId) return undefined
    const active = await this.sessionStore.getActiveRunBySession(record.sessionId, record.agentId)
    const head = await this.messageStore.peekNextQueued(record.agentId, record.sessionId)
    if (active && active.execution.origin.kind === 'channel') {
      const origin = active.execution.origin
      const sameSource = origin.channelType === record.channelType && origin.accountId === record.accountId &&
        origin.peer.kind === record.peer.kind && origin.peer.id === record.peer.id && origin.senderId === record.senderId
      const blockedByOther = Boolean(head && head.id !== record.id && head.senderId !== record.senderId)
      if (sameSource && active.status === 'running' && !blockedByOther) {
        const activity = this.runtime.getActiveRunActivity?.(active.id)
        if (!activity?.hasActiveTools) return undefined
        const now = Date.parse(this.now())
        const lastProgress = this.progressNoticeAt.get(active.id)
        if (lastProgress !== undefined && now - lastProgress < 5_000) return undefined
        this.progressNoticeAt.set(active.id, now)
        for (const [runId, timestamp] of this.progressNoticeAt) if (now - timestamp > 60_000) this.progressNoticeAt.delete(runId)
        return '正在处理你的消息，请稍候。'
      }
    }
    if (!active && (!head || head.id === record.id)) return undefined
    const key = JSON.stringify([record.sessionId, record.senderId])
    const now = Date.parse(this.now())
    const previous = this.queuedNoticeAt.get(key)
    if (previous !== undefined && now - previous < 3_000) return undefined
    this.queuedNoticeAt.set(key, now)
    for (const [identity, timestamp] of this.queuedNoticeAt) if (now - timestamp > 60_000) this.queuedNoticeAt.delete(identity)
    return '已收到，你的消息已排队。'
  }

  private logIngress(
    message: ChannelInboundMessage,
    outcome: ChannelIngressLogEvent['outcome'],
    reason: string,
  ): void {
    this.onIngressLogEvent({
      channelType: message.channelType,
      accountId: message.accountId,
      senderId: message.senderId,
      peerKind: message.peer.kind,
      outcome,
      reason,
    })
  }

  /** 渠道提交只通知统一调度器，不维护第二套 Session 工作队列。 */
  private wakeSession(agentId: string, sessionId: string): Promise<void> {
    if (this.draining || this.updateBlocked()) return Promise.resolve()
    return this.scheduler?.wake(agentId, sessionId) ?? Promise.resolve()
  }

  /** 启动前检查遗留 starting 来源；Run 与入站绑定同事务，未绑定即尚未创建。 */
  async recoverAssociations(): Promise<void> {
    for (const record of await this.messageStore.listStarting()) {
      if (!record.sessionId || record.input === null) {
        await this.failInvalidStarting(record)
        continue
      }
      if (!await this.validateStartingSource(record)) {
        await this.failInvalidStarting(record)
        continue
      }
      await this.messageStore.requeueStarting(record.agentId, record.id, this.now())
    }
  }

  /** 同步关闭入站与队列认领，供启动尚未收口时先记录停机意图。 */
  closeAdmission(): void {
    this.draining = true
  }

  /** 停止新接收与认领，等待入站、Run 创建及入站触发的取消调用退出。 */
  async beginDrain(): Promise<void> {
    this.closeAdmission()
    await Promise.allSettled([
      ...[...this.activeIngressTasks.values()].flatMap((tasks) => [...tasks]),
      ...[...this.activeAccountTasks.values()].flatMap((tasks) => [...tasks]),
    ])
    // 已开始的入站可能在提交后派发 /stop，必须在入站退出后再等待。
    await Promise.allSettled([...this.stopDispatches.values()])
  }

  /**
   * 暂停单账号新的队列认领，等待其已开始工作退出后执行控制面操作。
   * 操作完成后唤醒全部排队 Session，避免共享队首收口后遗漏其他账号。
   */
  async coordinateAccount<T>(
    channelType: string,
    accountId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = accountKey(channelType, accountId)
    if (this.pausedAccounts.has(key)) {
      throw channelError('CHANNEL_ACCOUNT_BUSY', 'Channel account is already being coordinated')
    }
    this.pausedAccounts.add(key)
    try {
      await Promise.allSettled([
        ...(this.activeAccountTasks.get(key) ?? []),
        ...(this.activeIngressTasks.get(key) ?? []),
      ])
      return await operation()
    } finally {
      this.pausedAccounts.delete(key)
      if (!this.draining) this.scheduler?.available()
    }
  }

  /** 账号门禁内重置尚未创建 Run 的 starting；已创建的消息已原子进入 started。 */
  async reconcileStartingForAccount(
    channelType: string,
    accountId: string,
  ): Promise<void> {
    for (const record of await this.messageStore.listStarting()) {
      if (record.channelType !== channelType || record.accountId !== accountId) continue
      if (!record.sessionId || record.input === null) {
        await this.failInvalidStarting(record)
        continue
      }
      if (!await this.validateStartingSource(record)) {
        await this.failInvalidStarting(record)
        continue
      }
      await this.messageStore.requeueStarting(record.agentId, record.id, this.now())
    }
  }

  private async driveNext(session: Session): Promise<SessionDriveResult> {
    if (this.draining || this.updateBlocked()) return
    try {
      await this.sessionStore.assertSessionUsable(session.id, session.agentId)
    } catch (error) {
      if (['SESSION_EXPIRED', 'SESSION_NOT_FOUND'].includes((error as { code: string }).code)) return
      throw error
    }
    const next = await this.messageStore.peekNextQueued(session.agentId, session.id)
    if (!next || next.channelImagesPending || this.draining || this.updateBlocked()) return
    const key = accountKey(next.channelType, next.accountId)
    if (this.pausedAccounts.has(key) || !this.accountAllowsWork(next.channelType, next.accountId)) return
    const denied = this.sourceBlockCode(next)
    const account = this.accounts.get(key)
    if (!denied && (!account || !account.accessPolicy.allows(next.peer, next.senderId))) return
    const work = denied
      ? this.messageStore.failBeforeRun({ agentId: next.agentId, messageId: next.id, outcomeCode: denied,
          updatedAt: this.now(), suppressDelivery: true }).then((closed) => {
            if (closed) void this.wakeSession(session.agentId, session.id).catch(() => undefined)
          })
      : this.driveAccountNext(session, account!)
    const active = this.activeAccountTasks.get(key) ?? new Set<Promise<SessionDriveResult>>()
    active.add(work)
    this.activeAccountTasks.set(key, active)
    try {
      return await work
    } finally {
      active.delete(work)
      if (active.size === 0) this.activeAccountTasks.delete(key)
    }
  }

  /** 运行中复用引导，空闲时创建 Run；状态变化或来源不匹配时保留原队列位置。 */
  private async driveAccountNext(
    session: Session,
    account: ChannelIngressAccount,
  ): Promise<SessionDriveResult> {
    const { id: sessionId, agentId } = session
    const active = await this.sessionStore.getActiveRunBySession(sessionId, agentId)
    if (active) {
      const next = await this.messageStore.peekNextQueued(agentId, sessionId)
      if (active.status !== 'running' || active.execution.origin.kind !== 'channel' || !next?.eventId || next.inputRevision === null || next.channelImagesPending) return
      const origin = active.execution.origin
      if (next.channelType !== account.identity.channelType || next.accountId !== account.identity.accountId ||
          next.channelType !== origin.channelType || next.accountId !== origin.accountId || next.senderId !== origin.senderId ||
          next.peer.kind !== origin.peer.kind || next.peer.id !== origin.peer.id ||
          !this.accountAllowsWork(next.channelType, next.accountId) ||
          !account.accessPolicy.allows(next.peer, next.senderId)) return
      try {
        await this.runtime.steer(active.id, next.eventId, next.inputRevision)
      } catch (error) {
        const code = stableErrorCode(error)
        if (code !== 'WORKSPACE_BUSY' && code !== 'IDEMPOTENCY_CONFLICT') this.onDiagnostic(code)
      }
      return
    }
    if (!this.accountAllowsWork(account.identity.channelType, account.identity.accountId)) return
    if (this.runtime.hasExecutionCapacity && !this.runtime.hasExecutionCapacity(agentId, sessionId)) return
    const claimed = await this.messageStore.claimNextQueued({
      agentId, sessionId,
      channelType: account.identity.channelType, accountId: account.identity.accountId,
      updatedAt: this.now(),
    })
    if (!claimed || claimed.input === null || !claimed.sessionId) return
    const sessionIdForRun = claimed.sessionId, inputForRun = claimed.input
    const idempotencyKey = idempotencyKeyFor(claimed)
    const span = (this.options.telemetry ?? NOOP_TELEMETRY).startSpan('keiko.channel.dispatch', { scope: 'keiko.channels', kind: 'CONSUMER', parent: null,
      attributes: { 'keiko.channel.type': claimed.channelType, 'keiko.channel.account_id': claimed.accountId,
        'keiko.channel.inbound_id': claimed.id, 'keiko.session.id': claimed.sessionId } })

    try {
      const handle = await span.run(() => this.runtime.start({
        sessionId: sessionIdForRun,
        input: inputForRun,
        ...(claimed.attachmentIds?.length ? { attachmentIds: claimed.attachmentIds } : {}),
        inputRef: claimed.eventId!,
        inputRevision: claimed.inputRevision!,
        idempotencyKey,
        requireImmediateCapacity: true,
        execution: executionFor(claimed),
      }))
      span.setAttributes({ 'keiko.run.id': handle.runId })
      const bound = await this.messageStore.bindRunAtomic({
        agentId: claimed.agentId, messageId: claimed.id,
        sessionId: claimed.sessionId,
        runId: handle.runId,
        expectedInput: claimed.input,
        updatedAt: this.now(),
      })
      if (!bound) await this.reconcileStartResult(claimed)
    } catch (error: unknown) {
      const reconciled = await this.reconcileStartResult(claimed)
      if (reconciled) return
      const code = stableErrorCode(error)
      span.end('ERROR', code)
      if (!isTerminalStartFailure(code)) {
        await this.messageStore.requeueStarting(claimed.agentId, claimed.id, this.now())
        if (code !== 'EXECUTION_CAPACITY_FULL') this.onDiagnostic(code)
        return 'retry_later'
      }
      await this.messageStore.failBeforeRun({
        agentId: claimed.agentId, messageId: claimed.id,
        outcomeCode: code,
        updatedAt: this.now(),
      })
    } finally { span.end() }
  }

  /** 创建结果未知时读取同事务保存的入站绑定，进程内提交缓存不参与恢复。 */
  private async reconcileStartResult(record: ChannelInboundRecord): Promise<boolean> {
    if (!record.sessionId || record.input === null) return false
    const current = await this.messageStore.getInboundById(record.agentId, record.id)
    if (!current || current.id !== record.id || current.status !== 'processed' || !current.runId) return false
    try {
      const bound = await this.messageStore.bindRunAtomic({
        agentId: record.agentId, messageId: record.id,
        sessionId: record.sessionId,
        runId: current.runId,
        expectedInput: record.input,
        updatedAt: this.now(),
      })
      return Boolean(bound)
    } catch (error: unknown) {
      if (isChannelAssociationFailure(error)) return false
      throw error
    }
  }

  /** 仅把已知的单条来源冲突收口；数据库和未分类读取错误继续上抛。 */
  private async validateStartingSource(record: ChannelInboundRecord): Promise<boolean> {
    if (!record.sessionId || record.input === null) return false
    const session = await this.sessionStore.getSession(record.sessionId, record.agentId)
    if (!session) return false
    try {
      await this.messageStore.validateRunStartSource({
        session,
        runInput: record.input,
        execution: executionFor(record),
        inputRef: record.eventId ?? undefined,
        inputRevision: record.inputRevision ?? undefined,
        attachmentIds: record.attachmentIds ?? [],
      })
      return true
    } catch (error: unknown) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'INVALID_ARGUMENTS' || isChannelAssociationFailure(error)) return false
      throw error
    }
  }

  private async failInvalidStarting(record: ChannelInboundRecord): Promise<void> {
    await this.messageStore.failBeforeRun({
      agentId: record.agentId, messageId: record.id,
      outcomeCode: 'CHANNEL_ROUTE_INVALID',
      updatedAt: this.now(),
      suppressDelivery: true,
    })
  }
}

function executionFor(record: ChannelInboundRecord): Extract<RunExecutionSnapshot, { origin: { kind: 'channel' } }> {
  return {
    version: 1,
    runtimeKey: record.runtimeKey,
    baseSessionKey: record.baseSessionKey,
    ...(record.dmScope ? { dmScope: record.dmScope } : {}),
    origin: {
      kind: 'channel',
      channelType: record.channelType,
      accountId: record.accountId,
      peer: record.peer,
      senderId: record.senderId,
      inboundMessageId: record.id,
    },
  }
}

function idempotencyKeyFor(record: {
  channelType: string
  accountId: string
  messageId: string
}): string {
  return buildChannelRunIdempotencyKey(
    record.channelType,
    record.accountId,
    record.messageId,
  )
}

function accountKey(channelType: string, accountId: string): string {
  return `${channelType}\u0000${accountId}`
}

function stableErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'INTERNAL_ERROR'
}

function isTerminalStartFailure(code: string): boolean {
  return code === 'AGENT_NOT_FOUND' ||
    code === 'MODEL_NOT_FOUND' || code === 'MODEL_IMAGE_UNSUPPORTED' ||
    code === 'ATTACHMENT_INVALID' || code === 'ATTACHMENT_NOT_FOUND' || code === 'ATTACHMENT_TOO_LARGE' || code === 'ATTACHMENT_LIMIT_EXCEEDED' ||
    code === 'SESSION_NOT_FOUND' ||
    code === 'IDEMPOTENCY_CONFLICT' ||
    code === 'INVALID_PATH' ||
    code === 'DIRECTORY_NOT_FOUND' ||
    code === 'PATH_ESCAPE' ||
    code === 'INVALID_ARGUMENTS' ||
    code === 'SKILL_NOT_FOUND' ||
    code === 'SKILL_INVALID' ||
    code === 'SKILL_NAME_CONFLICT' ||
    code === 'SKILL_SOURCE_CHANGED' ||
    code === 'SKILL_CATALOG_TOO_LARGE' ||
    code === 'CHANNEL_ROUTE_INVALID'
}

function isChannelAssociationFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'CHANNEL_ROUTE_INVALID' || code === 'IDEMPOTENCY_CONFLICT'
}

function channelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
