import {
  NOOP_TELEMETRY, assertRunExecutionSessionBinding, isRunTerminalStatus, matchesChannelExecutionSnapshot,
  type ChannelDeliveryRecord, type ChannelDeliveryVersion, type ChannelInboundRecord,
  type ChannelMessageStore, type ChannelOutboundMessage, type ChannelDeliveryReceipt,
  type CompleteChannelDeliveryInput, type MessageCommittedEventData, type RunEvent, type SessionStore, type TelemetryPort,
} from '@keiko/protocol'
import type { ChannelManager } from './channel-manager.js'
import { channelImageFailureText, noRunMessage } from './channel-message-text.js'

const EVENT_BATCH_LIMIT = 100
export const DEFAULT_CHANNEL_DELIVERY_MAX_CONCURRENT = 8
export const DEFAULT_CHANNEL_DELIVERY_MAX_PER_ACCOUNT = 4

interface PreviewState {
  through: number
  text: string[]
  reasoning: string[]
  draft: string
  reasoningDraft: string
  compaction?: string
  sent?: string
  lastAttemptAt?: number
}

/** 渠道投递并发、扫描和内存预览节流参数。 */
export interface ChannelMessageDeliveryOptions {
  telemetry?: TelemetryPort
  pollIntervalMs?: number
  streamUpdateIntervalMs?: number
  now?: () => Date
  onDiagnostic?: (code: string) => void
  concurrency?: { maxGlobal?: number; maxPerAccount?: number }
}

/** 正式发件按持久尝试发送；预览只消费进程内的事件水位。 */
export class ChannelMessageDelivery {
  private timer?: NodeJS.Timeout
  private currentTick?: Promise<void>
  private wakeAgain = false
  private stopping = false
  private readonly activeSessions = new Map<string, number>()
  private readonly inFlightSources = new Map<string, Promise<void>>()
  private readonly activePeers = new Set<string>()
  private readonly activeAccounts = new Map<string, number>()
  private readonly previews = new Map<string, PreviewState>()
  private readonly now: () => Date
  private readonly onDiagnostic: (code: string) => void
  private readonly maxConcurrent: number
  private readonly maxPerAccount: number
  private nextAccountIndex = 0

  constructor(
    private readonly messageStore: ChannelMessageStore,
    private readonly sessionStore: SessionStore,
    private readonly manager: ChannelManager,
    private readonly options: ChannelMessageDeliveryOptions = {},
  ) {
    this.now = options.now ?? (() => new Date())
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined)
    this.maxConcurrent = concurrencyLimit(options.concurrency?.maxGlobal, DEFAULT_CHANNEL_DELIVERY_MAX_CONCURRENT)
    this.maxPerAccount = concurrencyLimit(options.concurrency?.maxPerAccount, DEFAULT_CHANNEL_DELIVERY_MAX_PER_ACCOUNT)
  }

  isSessionActive(sessionId: string): boolean { return this.activeSessions.has(sessionId) }

  start(): void {
    if (this.timer || this.stopping) return
    this.timer = setInterval(() => this.wake(), this.options.pollIntervalMs ?? 300)
    this.timer.unref()
    this.wake()
  }

  /** 提交和重连信号只唤醒扫描，避免在事务或 ACK 中递归调度。 */
  wake(): void {
    if (!this.timer || this.stopping) return
    if (this.currentTick) { this.wakeAgain = true; return }
    void this.runOnce().catch((error) => this.onDiagnostic(stableErrorCode(error)))
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.currentTick?.catch(() => undefined)
    await Promise.allSettled([...this.inFlightSources.values()])
    this.previews.clear()
  }

  /** 扫描只派发工作；一个 Peer 的慢 ACK 不阻塞其他 Peer。 */
  runOnce(): Promise<void> {
    if (this.stopping) return Promise.resolve()
    if (this.currentTick) return this.currentTick
    const task = this.tick().finally(() => {
      this.currentTick = undefined
      if (this.wakeAgain) { this.wakeAgain = false; this.wake() }
    })
    this.currentTick = task
    return task
  }

  private async tick(): Promise<void> {
    const sources = await this.messageStore.listDeliverySources()
    if (this.stopping) return
    const visible = new Set(sources.map(sourceKey))
    for (const key of this.previews.keys()) if (!visible.has(key) && !this.inFlightSources.has(key)) this.previews.delete(key)
    const accounts = new Map<string, ChannelInboundRecord[]>()
    for (const source of sources) {
      const key = accountKey(source)
      const bucket = accounts.get(key) ?? []
      bucket.push(source)
      accounts.set(key, bucket)
    }
    const keys = [...accounts.keys()]
    if (!keys.length) return
    const start = this.nextAccountIndex % keys.length
    const ordered = [...keys.slice(start), ...keys.slice(0, start)]
    this.nextAccountIndex = (start + 1) % keys.length
    let scheduled: boolean
    do {
      scheduled = false
      for (const account of ordered) {
        if (this.stopping || this.inFlightSources.size >= this.maxConcurrent || (this.activeAccounts.get(account) ?? 0) >= this.maxPerAccount) continue
        const bucket = accounts.get(account)!
        const index = bucket.findIndex((source) => !this.inFlightSources.has(sourceKey(source)) && !this.activePeers.has(peerKey(source)))
        if (index < 0) continue
        const [source] = bucket.splice(index, 1)
        this.launchSource(source!, account)
        scheduled = true
      }
    } while (scheduled)
  }

  private launchSource(source: ChannelInboundRecord, account: string): void {
    const key = sourceKey(source)
    const peer = peerKey(source)
    if (source.sessionId) increment(this.activeSessions, source.sessionId)
    this.activePeers.add(peer)
    increment(this.activeAccounts, account)
    const task = this.manager.executeDeliveryTask(source.channelType, source.accountId, async () => {
      // Web 可回复历史收件，每发一条都交回调度器按对端重新选队首。
      const [delivery] = await this.messageStore.listPendingOutputs(source.agentId, source.id, 1)
      if (this.stopping) return
      if (delivery) await this.send(delivery)
      else if (source.runId) await this.sendPreview(source)
    }).catch((error: unknown) => this.onDiagnostic(stableErrorCode(error))).then(() => undefined).finally(() => {
      this.inFlightSources.delete(key)
      this.activePeers.delete(peer)
      decrement(this.activeAccounts, account)
      if (source.sessionId) decrement(this.activeSessions, source.sessionId)
    })
    this.inFlightSources.set(key, task)
  }

  /** 仅处理尚未尝试的正式发件；会话过期和授权变化收口，断线则留待连接恢复。 */
  private async send({ source, message, webReply }: ChannelDeliveryRecord): Promise<void> {
    const version: ChannelDeliveryVersion = { agentId: source.agentId, inboxId: source.id, messageId: message.id, contentVersion: message.contentVersion }
    const close = (status: CompleteChannelDeliveryInput['status'], resultCode?: string, attemptId: string | null = null, platformReceipt?: string) =>
      this.messageStore.completeDeliveryAttempt({ ...version, status, attemptId, resultCode, platformReceipt, updatedAt: this.now().toISOString() })
    const unavailable = await this.sessionIsUnavailable(source)
    if (unavailable) { await close('cancelled', unavailable); return }
    const denied = this.manager.deliveryBlockCode(source)
    if (denied) { await close('cancelled', denied); return }
    const main = message.contentKind === 'final_text'
    const fromWeb = message.contentKind === 'web_final_text'
    const webTargetCurrent = () => !fromWeb || Boolean(webReply && source.id === message.inboxId && source.sessionId && this.messageStore.webReplyTargets(
      source.agentId, source.sessionId, webReply.operatorId, message.inboxId).length)
    const requiresRun = main || message.contentKind === 'approval_prompt' || message.contentKind === 'interruption_notice'
    const snapshot = requiresRun && source.runId ? await this.messageStore.getRunSnapshot(source.agentId, source.runId).catch((error: unknown) => {
      if (stableErrorCode(error) === 'CHANNEL_ROUTE_INVALID') return null
      throw error
    }) : null
    const run = snapshot?.run
    if (requiresRun && (!snapshot || !run || snapshot.session.agentId !== source.agentId || run.sessionId !== source.sessionId ||
        !matchesChannelExecutionSnapshot(run.execution, source))) {
      await close('failed', 'CHANNEL_ROUTE_INVALID')
      return
    }
    const base = { channelType: source.channelType, accountId: source.accountId, externalMessageId: source.messageId,
      peer: source.peer, messageId: main ? streamId(source) : message.id, replyContext: main || !requiresRun,
      deliveryPolicy: 'active_allowed' as const, finish: true as const }
    let outbound: ChannelOutboundMessage
    let terminalEvent: RunEvent | null = null
    if (fromWeb) {
      if (!this.manager.isAccountAdmissionOpen(source.channelType, source.accountId)) return
      if (!webReply || !webTargetCurrent()) { await close('cancelled', 'CHANNEL_ROUTE_INVALID'); return }
      // 目标收件只提供地址，主动发送本次 Web 的最终回答，不能占用原收件的被动回复上下文。
      outbound = { ...base, kind: 'terminal', externalMessageId: message.id, replyContext: false,
        content: `[Agent: ${source.agentId}]
${webReply.result}` }
    } else if (main && run) {
      terminalEvent = message.contentRef ? await this.messageStore.getRunDeliveryEvent(source.agentId, run.sessionId, run.id, message.contentRef) : null
      if (!terminalEvent || !isRunTerminalStatus(run.status) || terminalEvent.type !== `run.${run.status}`) {
        await close('failed', 'CHANNEL_ROUTE_INVALID')
        return
      }
      outbound = { ...base, kind: 'terminal', content: `[Agent: ${source.agentId}]
${terminalText(terminalEvent)}` }
    } else if (message.contentKind === 'approval_prompt' && run) {
      const current = await this.sessionStore.getPendingApprovalByRun(run.id, source.agentId)
      if (!current || current.id !== message.contentRef || Date.parse(current.expiresAt) <= this.now().getTime()) {
        await close('cancelled', 'CHANNEL_NOTIFICATION_EXPIRED')
        return
      }
      const { id, toolName, argumentsSummary, expiresAt } = current
      outbound = { ...base, kind: 'status', content: `[Agent: ${source.agentId}]
任务正在等待控制台审批。Run: ${run.id}`,
        approval: { id, toolName, argumentsSummary, expiresAt } }
    } else if (message.contentKind === 'interruption_notice' && run) {
      const event = run.status === 'interrupted' && message.contentRef
        ? await this.messageStore.getRunDeliveryEvent(source.agentId, run.sessionId, run.id, message.contentRef) : null
      if (event?.type !== 'run.status_changed' || eventString(event, 'to') !== 'interrupted') {
        await close('cancelled', 'CHANNEL_NOTIFICATION_EXPIRED')
        return
      }
      outbound = { ...base, kind: 'status', content: `[Agent: ${source.agentId}]
任务已中断，请在控制台恢复或取消。Run: ${run.id}` }
    } else {
      outbound = { ...base, kind: 'status', content: noRunMessage(source, message.contentCode) }
    }

    // 同一 Peer 的预览和正式发件共享发送槽；写入尝试身份后才跨网络边界。
    const adapter = await this.manager.resolveDeliveryAdapter(source)
    if (this.stopping || !adapter) return
    if (terminalEvent && this.manager.getReasoningDisplay(source.channelType, source.accountId, source.peer) === 'summary') {
      // 连通后才补读，正式回复只附带已提交的摘要。摘要读取异常时仍交付已核验的终态正文。
      try {
        const state = await this.readOutputThrough(source, terminalEvent.runId, terminalEvent.seq)
        const reasoning = state.reasoning.join('\n\n').trim()
        if (reasoning) outbound.reasoning = reasoning
      } catch (error) { this.onDiagnostic(stableErrorCode(error)) }
    }
    const attemptId = await this.messageStore.beginSending(version, this.now().toISOString(), () =>
      !this.stopping && this.manager.isAccountAdmissionOpen(source.channelType, source.accountId) &&
      adapter.getStatus().status === 'connected' && webTargetCurrent())
    if (!attemptId) return
    if (main) this.previews.delete(sourceKey(source))
    const span = (this.options.telemetry ?? NOOP_TELEMETRY).startSpan('keiko.channel.deliver', { scope: 'keiko.channels', kind: 'CLIENT', parent: null,
      attributes: { 'keiko.channel.type': source.channelType, 'keiko.channel.account_id': source.accountId, 'keiko.channel.message_id': message.id } })
    let receipt: ChannelDeliveryReceipt
    try {
      receipt = await span.run(() => adapter.deliver(outbound))
    } catch (error) {
      receipt = { success: false, mode: 'skipped', errorCode: stableErrorCode(error) }
    } finally {
      span.end()
    }
    if (receipt.success && receipt.mode !== 'skipped') await close('sent', undefined, attemptId, receipt.externalReceiptId)
    else if (receipt.success || receipt.errorCode === 'CHANNEL_REPLY_REJECTED' || receipt.errorCode === 'CHANNEL_CONNECTION_FAILED') {
      await close('failed', receipt.errorCode ?? 'CHANNEL_REPLY_CONTEXT_UNAVAILABLE', attemptId, receipt.externalReceiptId)
    } else await close('unknown', receipt.errorCode ?? 'CHANNEL_REPLY_OUTCOME_UNKNOWN', attemptId, receipt.externalReceiptId)
  }

  /** 预览和正式回复沿同一水位分页读取；无缓存时从本 Run 起点重建，丢弃失败轮次的草稿。 */
  private async readOutputThrough(source: ChannelInboundRecord, runId: string, throughEventSeq: number): Promise<PreviewState> {
    const key = sourceKey(source)
    const state: PreviewState = this.previews.get(key) ?? { through: 0, text: [], reasoning: [], draft: '', reasoningDraft: '' }
    while (!this.stopping && state.through < throughEventSeq) {
      const page = await this.sessionStore.getEvents(runId, state.through, EVENT_BATCH_LIMIT, source.agentId)
      const events = page.filter((event) => event.seq > state.through && event.seq <= throughEventSeq)
      if (!events.length) break
      for (const event of events) {
        if (event.type === 'model.text_delta') state.draft += eventString(event, 'delta') ?? ''
        else if (event.type === 'model.reasoning_delta') state.reasoningDraft += eventString(event, 'delta') ?? ''
        else if (event.type === 'model.output_discarded' || event.type === 'model.request_started') {
          // 进程中途退出时可能缺少丢弃事件，下一次请求不能继承未提交的输出。
          state.draft = ''
          state.reasoningDraft = ''
        } else if (event.type === 'message.committed') {
          const data = event.data as MessageCommittedEventData | null
          if ((data?.messageCommit?.role ?? data?.message?.role) === 'assistant') {
            if (data?.message) state.text.push(data.message.content)
            if (state.reasoningDraft) state.reasoning.push(state.reasoningDraft)
            state.draft = ''
            state.reasoningDraft = ''
          }
        } else if (event.type === 'context.compacting') state.compaction = eventString(event, 'modelAttemptId')
        else if (['context.compacted', 'context.compaction_failed'].includes(event.type) &&
          eventString(event, 'modelAttemptId') === state.compaction) state.compaction = undefined
        state.through = event.seq
      }
    }
    this.previews.set(key, state)
    return state
  }

  /** 预览正文、水位及节流快照仅保留在内存中。 */
  private async sendPreview(source: ChannelInboundRecord): Promise<void> {
    if (!source.runId || await this.sessionIsUnavailable(source) || this.manager.deliveryBlockCode(source)) return
    const adapter = await this.manager.resolveDeliveryAdapter(source)
    if (!adapter) return
    const lastAttemptAt = this.previews.get(sourceKey(source))?.lastAttemptAt
    const now = this.now().getTime()
    if (lastAttemptAt !== undefined && now - lastAttemptAt < Math.max(300, this.options.streamUpdateIntervalMs ?? 300)) return
    const snapshot = await this.messageStore.getRunSnapshot(source.agentId, source.runId)
    if (!snapshot || isRunTerminalStatus(snapshot.run.status) || snapshot.run.sessionId !== source.sessionId) return
    assertRunExecutionSessionBinding(snapshot.run.execution, snapshot.session)
    if (!matchesChannelExecutionSnapshot(snapshot.run.execution, source)) return
    const state = await this.readOutputThrough(source, snapshot.run.id, snapshot.throughEventSeq)
    const text = [...state.text, state.draft].filter(Boolean).join('\n\n')
    const content = state.compaction ? `上下文压缩中${text ? `

${text}` : ''}` : text
    const reasoning = this.manager.getReasoningDisplay(source.channelType, source.accountId, source.peer) === 'summary'
      ? [...state.reasoning, state.reasoningDraft].filter(Boolean).join('\n\n').trim() : ''
    const serialized = JSON.stringify([content, reasoning])
    if ((!content && !reasoning) || serialized === state.sent || this.stopping) return
    const current = (await this.messageStore.getRunSnapshot(source.agentId, source.runId))?.run
    if (!current || isRunTerminalStatus(current.status)) return
    state.lastAttemptAt = this.now().getTime()
    try {
      const receipt = await adapter.deliver({ channelType: source.channelType, accountId: source.accountId, externalMessageId: source.messageId,
        peer: source.peer, messageId: streamId(source), replyContext: true, content: `[Agent: ${source.agentId}]
${content}`,
        ...(reasoning ? { reasoning } : {}), kind: 'stream_update', deliveryPolicy: 'passive_only', finish: false })
      if (receipt.success) state.sent = serialized
      else this.onDiagnostic(receipt.errorCode ?? 'CHANNEL_REPLY_OUTCOME_UNKNOWN')
    } catch (error) { this.onDiagnostic(stableErrorCode(error)) }
  }

  private async sessionIsUnavailable(source: ChannelInboundRecord): Promise<string | null> {
    if (!source.sessionId) return null
    try { await this.sessionStore.assertSessionUsable(source.sessionId, source.agentId); return null }
    catch (error) {
      const code = stableErrorCode(error)
      if (['SESSION_NOT_FOUND', 'SESSION_EXPIRED', 'AGENT_NOT_FOUND'].includes(code)) return code
      throw error
    }
  }
}

function increment(map: Map<string, number>, key: string): void { map.set(key, (map.get(key) ?? 0) + 1) }
function decrement(map: Map<string, number>, key: string): void {
  const count = (map.get(key) ?? 1) - 1
  if (count <= 0) map.delete(key)
  else map.set(key, count)
}
function concurrencyLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Channel delivery concurrency limits must be positive safe integers')
  return value
}
function sourceKey(source: ChannelInboundRecord): string { return JSON.stringify([source.agentId, source.id]) }
function accountKey(source: ChannelInboundRecord): string { return JSON.stringify([source.channelType, source.accountId]) }
function peerKey(source: ChannelInboundRecord): string { return JSON.stringify([source.channelType, source.accountId, source.peer.kind, source.peer.id]) }
function streamId(source: ChannelInboundRecord): string { return `channel_preview_${source.id}` }
function eventString(event: RunEvent, key: string): string | undefined {
  if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return undefined
  const value = (event.data as Record<string,unknown>)[key]
  return typeof value === 'string' ? value : undefined
}
function terminalText(event: RunEvent): string {
  if (event.type === 'run.completed') return eventString(event, 'result') || '任务已完成。'
  if (event.type === 'run.cancelled') return '任务已取消。'
  const reason = eventString(event, 'errorReason')
  const imageFailure = channelImageFailureText(reason)
  if (imageFailure) return imageFailure
  if (reason === 'MODEL_NOT_FOUND') return '当前智能体未配置可用模型，请在控制台启用并分配模型后重试。'
  if (reason === 'MAX_TURNS_EXCEEDED') return '本次任务已达到模型调用轮数上限。可在当前聊天发送消息继续任务。'
  if (reason === 'TOOL_TIMEOUT') return '工具执行超时，任务已停止。请缩小单次操作范围后重试，详情可在控制台查看。'
  if (reason === 'TOOL_OUTCOME_UNKNOWN') return '工具执行结果无法确认，请先在控制台核对执行结果。'
  return '任务执行失败，请在控制台查看详情。'
}
function stableErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'CHANNEL_REPLY_OUTCOME_UNKNOWN'
}
