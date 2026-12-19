import { NOOP_TELEMETRY, assertRunExecutionSessionBinding, isRunTerminalStatus, isChannelRunSource, matchesChannelExecutionSnapshot,
  type ChannelInboundRecord, type ChannelDeliveryRecord, type ChannelMessageStore, type ChannelOutboundMessage,
  type ChannelMessageContent, type Message, type Run, type RunEvent, type SessionStore, type TelemetryPort,
} from '@keiko/protocol'
import type { ChannelManager } from './channel-manager.js'
import type { ChannelOrchestrator } from './channel-orchestrator.js'
import { noRunMessage } from './channel-message-text.js'

const EVENT_BATCH_LIMIT = 100
export const DEFAULT_CHANNEL_DELIVERY_MAX_CONCURRENT = 8
export const DEFAULT_CHANNEL_DELIVERY_MAX_PER_ACCOUNT = 4

/** 本轮捕获水位对应的临时发送文案，版本不匹配的输出留给下一次投影。 */
interface ChannelOutputProjection {
  run: Run | null
  notices: Set<string>
  contents: Map<string, { eventId: string | null; content: ChannelMessageContent | null }>
}

export interface ChannelDeliveryWorkerOptions {
  telemetry?: TelemetryPort
  pollIntervalMs?: number
  streamUpdateIntervalMs?: number
  now?: () => Date
  onDiagnostic?: (code: string) => void
  /** 代码内固定并发限制；不新增用户配置。 */
  concurrency?: { maxGlobal?: number; maxPerAccount?: number }
}

/** 唯一发送 Worker；进度在内存节流，发送失败终结该输出，重启仅接续未终结消息。 */
export class ChannelDeliveryWorker {
  private timer?: NodeJS.Timeout
  private currentTick?: Promise<void>
  private stopping = false
  private readonly activeSessions = new Map<string, number>()
  private readonly inFlightSources = new Map<string, Promise<void>>()
  private readonly activePeers = new Set<string>()
  private readonly activeAccounts = new Map<string, number>()
  private readonly projections = new Map<string,{
    through:number; content:ChannelMessageContent | null; reasoningDisplay:string
    interruption:{ eventId:string; seq:number } | null
    approval:{ eventId:string; id:string } | null
  }>()
  private readonly sentDrafts = new Map<string, { content: string; at: number; sourceId: string }>()
  private readonly now: () => Date
  private readonly onDiagnostic: (code: string) => void
  private readonly maxConcurrent: number
  private readonly maxPerAccount: number
  private nextAccountIndex = 0

  constructor(
    _instanceId: string,
    private readonly messageStore: ChannelMessageStore,
    private readonly sessionStore: SessionStore,
    private readonly manager: ChannelManager,
    private readonly orchestrator: ChannelOrchestrator,
    private readonly options: ChannelDeliveryWorkerOptions = {},
  ) {
    this.now = options.now ?? (() => new Date())
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined)
    this.maxConcurrent = concurrencyLimit(options.concurrency?.maxGlobal, DEFAULT_CHANNEL_DELIVERY_MAX_CONCURRENT)
    this.maxPerAccount = concurrencyLimit(options.concurrency?.maxPerAccount, DEFAULT_CHANNEL_DELIVERY_MAX_PER_ACCOUNT)
  }
  isSessionActive(sessionId: string): boolean { return (this.activeSessions.get(sessionId) ?? 0) > 0 }
  start(): void {
    if (this.timer || this.stopping) return
    this.timer = setInterval(() => this.trigger(),this.options.pollIntervalMs ?? 300)
    this.timer.unref()
    this.trigger()
  }
  async stop(): Promise<void> {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.currentTick?.catch(() => undefined)
    await Promise.allSettled([...this.inFlightSources.values()])
    this.sentDrafts.clear()
    this.projections.clear()
  }
  /** 公开轮询同样不重入，发送及回执事务退出后才释放占用。 */
  runOnce(): Promise<void> {
    if (this.stopping) return Promise.resolve()
    if (this.currentTick) return this.currentTick
    const task = this.tick().finally(() => { if (this.currentTick === task) this.currentTick = undefined })
    this.currentTick = task
    return task
  }
  private trigger(): void { void this.runOnce().catch((error) => this.onDiagnostic(stableErrorCode(error))) }
  private async tick(): Promise<void> {
    await this.orchestrator.reconcileStrandedStarting()
    for (const id of await this.messageStore.listQueuedSessionIds()) void this.orchestrator.wakeSession(id).catch(() => undefined)
    const sources = await this.messageStore.listDeliverySources()
    if (this.stopping) return
    this.scheduleSources(sources)
    const sourceIds = new Set(sources.map((source) => source.id))
    for (const id of this.projections.keys()) if (!sourceIds.has(id)) this.projections.delete(id)
    for (const [id, draft] of this.sentDrafts) if (!sourceIds.has(draft.sourceId)) this.sentDrafts.delete(id)
  }

  /** 多账号轮转获取槽位；同 Peer 串行，同账号和全局并发均有界。 */
  private scheduleSources(sources: readonly ChannelInboundRecord[]): void {
    const accounts = new Map<string, ChannelInboundRecord[]>()
    for (const source of sources) {
      const key = accountKey(source.channelType, source.accountId)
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
      for (const key of ordered) {
        if (this.stopping || this.inFlightSources.size >= this.maxConcurrent || (this.activeAccounts.get(key) ?? 0) >= this.maxPerAccount) continue
        const bucket = accounts.get(key)!
        const index = bucket.findIndex((source) => !this.inFlightSources.has(source.id) && !this.activePeers.has(peerKey(source)))
        if (index < 0) continue
        const [source] = bucket.splice(index, 1)
        if (!source) continue
        this.launchSource(source, key)
        scheduled = true
      }
    } while (scheduled)
  }

  private launchSource(source: ChannelInboundRecord, account: string): void {
    const peer = peerKey(source)
    if (source.sessionId) this.activeSessions.set(source.sessionId, (this.activeSessions.get(source.sessionId) ?? 0) + 1)
    this.activePeers.add(peer)
    this.activeAccounts.set(account, (this.activeAccounts.get(account) ?? 0) + 1)
    const task = this.manager.executeDeliveryTask(source.channelType, source.accountId, async () => {
      const current = await this.messageStore.getInboundMessage(source.channelType, source.accountId, source.messageId)
      if (!current) return
      const projection = await this.project(current)
      for (const delivery of await this.messageStore.listPendingOutputs(current.id)) {
        if (this.stopping) break
        await this.send(delivery, projection)
      }
    }).catch(async (error: unknown) => {
      const code = stableErrorCode(error)
      if (['CHANNEL_ROUTE_INVALID','RUN_NOT_FOUND'].includes(code)) for (const { message } of await this.messageStore.listPendingOutputs(source.id)) {
        await this.messageStore.completeDeliveryAttempt({ sourceId:source.id,messageId:message.id,expectedEventId:message.eventId,status:'failed',resultCode:code,updatedAt:this.now().toISOString() })
      }
      this.onDiagnostic(code)
    }).then(() => undefined).finally(() => {
      this.inFlightSources.delete(source.id)
      this.activePeers.delete(peer)
      const count = (this.activeAccounts.get(account) ?? 1) - 1
      if (count <= 0) this.activeAccounts.delete(account)
      else this.activeAccounts.set(account, count)
      if (source.sessionId) {
        const sessions = (this.activeSessions.get(source.sessionId) ?? 1) - 1
        if (sessions <= 0) this.activeSessions.delete(source.sessionId)
        else this.activeSessions.set(source.sessionId, sessions)
      }
    })
    this.inFlightSources.set(source.id, task)
  }

  /** 仅持久化事件水位，文案由本轮一致快照临时生成；每个审批和中断事件各有稳定身份。 */
  private async project(source: ChannelInboundRecord): Promise<ChannelOutputProjection> {
    const notices = new Set<string>()
    const contents: ChannelOutputProjection['contents'] = new Map()
    if (!isChannelRunSource(source)) {
      const output = await this.messageStore.saveOutput({ sourceId:source.id,kind:'text',key:'reply',eventId:null,updatedAt:this.now().toISOString() })
      if (output) contents.set(output.id, { eventId:null,content:{ text:noRunMessage(source) } })
      return { run:null,notices,contents }
    }
    const reasoningDisplay = this.manager.getReasoningDisplay(source.channelType,source.accountId,source.peer)
    const previous = this.projections.get(source.id)
    const cached = previous?.reasoningDisplay === reasoningDisplay ? previous : undefined
    const snapshot = await this.messageStore.getRunSnapshot(source.id,cached?.through)
    if (!snapshot || snapshot.run.sessionId !== source.sessionId) throw channelError('CHANNEL_ROUTE_INVALID')
    const { run,session } = snapshot
    assertRunExecutionSessionBinding(run.execution,session)
    if (!matchesChannelExecutionSnapshot(run.execution,source) || source.status !== 'processed') throw channelError('CHANNEL_ROUTE_INVALID')
    // 先捕获已提交事件的有限水位；正文按该水位重建，后来的事件留给下一轮。
    const changed = !cached || cached.through !== snapshot.throughEventSeq
    const events = changed ? await this.readEventsThrough(run.id,snapshot.throughEventSeq) : []
    const through = snapshot.throughEventSeq
    let content = cached?.content ?? null
    const interrupted = changed ? events.findLast((item) => item.type === 'run.status_changed' && eventString(item,'to') === 'interrupted') : undefined
    const interruption = changed ? interrupted ? { eventId:eventRecordId(interrupted),seq:interrupted.seq } : null : cached!.interruption
    const main = await this.messageStore.getMainReply(source.id)
    if (!main) throw channelError('STORAGE_CONSISTENCY_ERROR')
    if (['pending','sending'].includes(main.status)) {
      if (changed) {
        const visible = this.rebuildVisibleOutput(events,snapshot.messages)
        const reasoning = reasoningDisplay === 'summary' ? visible.reasoning.trim() : ''
        const compacting = events.findLast((event) => event.type === 'context.compacting')
        const attempt = compacting ? eventString(compacting,'modelAttemptId') : undefined
        const stillCompacting = compacting && attempt && !events.some((event) => event.seq > compacting.seq && ['context.compacted','context.compaction_failed'].includes(event.type) && eventString(event,'modelAttemptId') === attempt)
        const text = stillCompacting ? `上下文压缩中${visible.text ? `\n\n${visible.text}` : ''}` : visible.text
        content = text || reasoning ? { text:`[Agent: ${source.agentId}]\n${text}`, ...(reasoning ? { reasoning } : {}) } : null
      }
      if (isRunTerminalStatus(run.status)) content = { text:`[Agent: ${source.agentId}]\n${terminalText(run)}`, ...(content?.reasoning ? { reasoning:content.reasoning } : {}) }
      await this.messageStore.saveOutput({ sourceId:source.id,kind:'text',key:'reply',eventId:snapshot.throughEventId,updatedAt:this.now().toISOString() })
      contents.set(main.id, { eventId:snapshot.throughEventId,content })
    }
    const approval = await this.sessionStore.getPendingApprovalByRun(run.id)
    const requested = changed && approval ? events.findLast((event) => event.type === 'approval.requested' && eventString(event,'approvalId') === approval.id) : undefined
    const approvalEvent = requested ? { eventId:eventRecordId(requested),id:approval!.id }
      : !changed && cached?.approval?.id === approval?.id ? cached?.approval ?? null : null
    if (approval && approvalEvent && !isRunTerminalStatus(run.status) && Date.parse(approval.expiresAt) > this.now().getTime()) {
      const output = await this.messageStore.saveOutput({ sourceId:source.id,kind:'approval',key:approval.id,
        eventId:approvalEvent.eventId,updatedAt:this.now().toISOString() })
      if (output) {
        notices.add(output.id)
        contents.set(output.id, { eventId:approvalEvent.eventId,
          content:{ text:`[Agent: ${source.agentId}]\n任务正在等待控制台审批。Run: ${run.id}`,approvalId:approval.id } })
      }
    }
    if (run.status === 'interrupted' && interruption) {
      const output = await this.messageStore.saveOutput({ sourceId:source.id,kind:'status',key:String(interruption.seq),
        eventId:interruption.eventId,updatedAt:this.now().toISOString() })
      if (output) {
        notices.add(output.id)
        contents.set(output.id, { eventId:interruption.eventId,
          content:{ text:`[Agent: ${source.agentId}]\n任务已中断，请在控制台恢复或取消。Run: ${run.id}` } })
      }
    }
    this.projections.set(source.id,{ through,content,interruption,approval:approvalEvent,reasoningDisplay })
    return { run,notices,contents }
  }

  private async send(delivery: ChannelDeliveryRecord, projection: ChannelOutputProjection): Promise<void> {
    const { source,message } = delivery
    const finish = message.kind !== 'text' || !projection.run || isRunTerminalStatus(projection.run.status)
    const close = (status:'sent'|'failed'|'skipped'|'cancelled',resultCode?:string) => this.messageStore.completeDeliveryAttempt({
      sourceId:source.id,messageId:message.id,expectedEventId:message.eventId,status,...(resultCode ? { resultCode } : {}),updatedAt:this.now().toISOString(),
    })
    if (message.kind !== 'text' && !projection.notices.has(message.id)) { await close('cancelled','CHANNEL_NOTIFICATION_EXPIRED'); return }
    const rendered = projection.contents.get(message.id)
    if (!rendered || rendered.eventId !== message.eventId || !rendered.content?.text) return
    const content = rendered.content
    if (source.sessionId) {
      try { await this.sessionStore.assertSessionUsable(source.sessionId) }
      catch (error) {
        if (['SESSION_NOT_FOUND','SESSION_EXPIRED'].includes(stableErrorCode(error))) { await close('cancelled','SESSION_DELETED'); return }
        throw error
      }
    }
    const adapter = await this.manager.resolveDeliveryAdapter(source)
    if (!adapter) return // 尚未尝试网络发送，等当前账号恢复认证连接。
    let approval: import('@keiko/protocol').ChannelApprovalPrompt | undefined
    if (message.kind === 'approval') {
      const current = projection.run ? await this.sessionStore.getPendingApprovalByRun(projection.run.id) : null
      if (!current || current.id !== content.approvalId || Date.parse(current.expiresAt) <= this.now().getTime()) {
        await close('cancelled','CHANNEL_NOTIFICATION_EXPIRED'); return
      }
      approval = { id:current.id,toolName:current.toolName,argumentsSummary:current.argumentsSummary,expiresAt:current.expiresAt }
    }
    if (message.kind === 'status' && projection.run) {
      const current = await this.sessionStore.getRun(projection.run.id)
      if (!current || current.status !== 'interrupted' || current.updatedAt !== projection.run.updatedAt) {
        await close('cancelled','CHANNEL_NOTIFICATION_EXPIRED'); return
      }
    }
    const previous = this.sentDrafts.get(message.id)
    const serialized = JSON.stringify(content)
    if (!finish && previous && (previous.content === serialized || this.now().getTime()-previous.at < (this.options.streamUpdateIntervalMs ?? 300))) return
    const base = { channelType:source.channelType,accountId:source.accountId,externalMessageId:source.messageId,
      peer:source.peer,messageId:message.messageId,replyContext:message.kind === 'text',content:content.text,
      ...(content.reasoning ? { reasoning:content.reasoning } : {}) }
    const outbound: ChannelOutboundMessage = !finish
      ? { ...base,kind:'stream_update',deliveryPolicy:'passive_only',finish:false }
      : message.kind === 'text' && projection.run
        ? { ...base,kind:'terminal',deliveryPolicy:'active_allowed',finish:true }
        : { ...base,kind:'status',deliveryPolicy:projection.run ? 'active_allowed':'passive_only',finish:true,...(approval ? { approval } : {}) }
    if (!await this.messageStore.beginSending(source.id,message.id,message.eventId,this.now().toISOString())) return
    const span = (this.options.telemetry ?? NOOP_TELEMETRY).startSpan('keiko.channel.deliver',{ scope:'keiko.channels',kind:'CLIENT',parent:null,
      attributes:{ 'keiko.channel.type':source.channelType,'keiko.channel.account_id':source.accountId,'keiko.channel.message_id':message.id } })
    try {
      const receipt = await span.run(() => adapter.deliver(outbound))
      if (!receipt.success) { await close('failed',receipt.errorCode ?? 'CHANNEL_REPLY_OUTCOME_UNKNOWN'); return }
      if (receipt.mode === 'skipped') {
        if (finish) await close(outbound.deliveryPolicy === 'passive_only' ? 'skipped':'failed','CHANNEL_REPLY_CONTEXT_UNAVAILABLE')
        return
      }
      if (finish) await close('sent')
      else this.sentDrafts.set(message.id,{ content:serialized,at:this.now().getTime(),sourceId:source.id })
    } catch (error) { await close('failed',stableErrorCode(error)) }
    finally { span.end() }
  }

  /** 重建当前 Run 已提交和未提交的正文、思考摘要，并撤销失败轮次的草稿。 */
  private rebuildVisibleOutput(
    events: readonly RunEvent[],
    messages: readonly Message[],
  ): { text: string; reasoning: string } {
    const messagesById = new Map(messages.map((message) => [message.id, message]))
    const committed: string[] = []
    const committedReasoning: string[] = []
    const committedIds = new Set<string>()
    let draft = ''
    let reasoningDraft = ''
    for (const event of events) {
      if (event.type === 'model.reasoning_delta') {
        reasoningDraft += eventString(event, 'delta') ?? ''
      } else if (event.type === 'model.text_delta') {
        draft += eventString(event, 'delta') ?? ''
      } else if (event.type === 'model.output_discarded') {
        draft = ''
        reasoningDraft = ''
      } else if (event.type === 'message.committed') {
        const messageId = eventString(event, 'messageId')
        const message = messageId ? messagesById.get(messageId) : undefined
        if (message?.role === 'assistant' && !committedIds.has(message.id)) {
          committed.push(message.content)
          committedIds.add(message.id)
        }
        if (reasoningDraft) committedReasoning.push(reasoningDraft)
        draft = ''
        reasoningDraft = ''
      }
    }
    return {
      text: [...committed, ...(draft ? [draft] : [])].join('\n\n'),
      reasoning: [
        ...committedReasoning,
        ...(reasoningDraft ? [reasoningDraft] : []),
      ].join('\n\n'),
    }
  }

  private async readEventsThrough(runId: string, throughSeq: number): Promise<RunEvent[]> {
    const events: RunEvent[] = []
    let cursor = 0
    while (cursor < throughSeq) {
      const page = await this.sessionStore.getEvents(runId, cursor, EVENT_BATCH_LIMIT)
      if (page.length === 0) break
      for (const event of page) {
        if (event.seq > throughSeq) return events
        events.push(event)
        cursor = event.seq
      }
      if (page.length < EVENT_BATCH_LIMIT) break
    }
    return events
  }


}

/** 持久化出站水位必须使用已提交记录 ID，不接受尚未入库的构造事件。 */
function concurrencyLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Channel delivery concurrency limits must be positive safe integers')
  return value
}
function accountKey(channelType: string, accountId: string): string { return JSON.stringify([channelType, accountId]) }
function peerKey(source: ChannelInboundRecord): string {
  return JSON.stringify([source.channelType, source.accountId, source.peer.kind, source.peer.id])
}
function eventRecordId(event: RunEvent): string {
  if (!event.recordId) throw channelError('STORAGE_CONSISTENCY_ERROR')
  return event.recordId
}

function eventString(event: RunEvent, key: string): string | undefined {
  if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return undefined
  const value = (event.data as Record<string,unknown>)[key]
  return typeof value === 'string' ? value : undefined
}
function terminalText(run: Run): string {
  if (run.status === 'completed') return run.result || '任务已完成。'
  if (run.status === 'cancelled') return '任务已取消。'
  if (run.errorReason === 'MODEL_NOT_FOUND') {
    return '当前智能体未配置可用模型（尚未分配默认模型，或所选模型不存在、未启用）。请在控制台“设置 → 智能体管理”检查模型配置后重试。'
  }
  if (run.errorReason === 'MAX_TURNS_EXCEEDED') return '本次任务已达到模型调用轮数上限。可在当前聊天发送消息继续任务。'
  if (run.errorReason === 'TOOL_TIMEOUT') return '工具执行超时，任务已停止。请缩小单次操作范围后重试，详情可在控制台查看。'
  if (run.errorReason === 'TOOL_OUTCOME_UNKNOWN') return '工具执行结果无法确认，请先在控制台核对执行结果。'
  return '任务执行失败，请在控制台查看详情。'
}
function stableErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'CHANNEL_REPLY_OUTCOME_UNKNOWN'
}
function channelError(code: string): Error & { code: string } { return Object.assign(new Error(code),{ code }) }
