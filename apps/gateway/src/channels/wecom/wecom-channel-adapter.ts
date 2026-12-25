import { randomUUID } from 'node:crypto'
import { DEFAULT_USER_AGENT } from '@keiko/protocol/http'
import { requiresVaultApproval } from '@keiko/protocol'
import type {
  ChannelAdapter,
  ChannelAdapterStatus,
  ChannelApprovalConsumer,
  ChannelApprovalPrompt,
  ChannelApprovalRequest,
  ChannelApprovalResult,
  ChannelDeliveryReceipt,
  ChannelInboundConsumer,
  ChannelIdentityVerifier,
  ChannelOutboundMessage,
  ChannelPeer,
  SystemTimeZone,
} from '@keiko/protocol'
import {
  WSClient,
  type Logger,
  type SendMsgBody,
  type TemplateCard,
  type WelcomeReplyBody,
  type WsFrameHeaders,
} from '@wecom/aibot-node-sdk'
import { mapWecomMessage, DEFAULT_CHANNEL_INPUT_MAX_BYTES } from './wecom-message-mapper.js'
import { downloadWecomImage } from './wecom-image-download.js'

const DEFAULT_CALLBACK_LIMIT = 1_000
const DEFAULT_CALLBACK_BYTES = 8 * 1024 * 1024
const DEFAULT_CALLBACK_TTL_MS = 5 * 60 * 1_000
const DEFAULT_ACK_TIMEOUT_MS = 4_800
const CANDIDATE_AUTH_TIMEOUT_MS = 12_000
const PASSIVE_MAX_BYTES = 20_000
const ACTIVE_MAX_BYTES = 4_000
const REASONING_TRUNCATION_NOTICE = '\n\n（思考内容已截断）'
const REASONING_MARKDOWN_TRUNCATION_NOTICE = '\n\n> （思考内容已截断）'
const TRUNCATION_NOTICE = '\n\n[内容已截断，完整结果请在控制台查看]'
const VAULT_APPROVAL_CONSOLE_NOTICE = '本次调用涉及保险库秘密，请在 Keiko Web 控制台查看完整参数后批准。'
const MAX_ERROR_DETAIL_LENGTH = 240
const NETWORK_ERROR_LABELS: Readonly<Record<string, string>> = {
  ENOTFOUND: '无法解析企业微信服务器地址',
  EAI_AGAIN: '企业微信服务器域名解析临时失败',
  ECONNREFUSED: '连接被企业微信服务器拒绝',
  ETIMEDOUT: '连接企业微信服务器超时',
  ECONNRESET: '与企业微信服务器的连接被对端重置',
  EHOSTUNREACH: '无法访问企业微信服务器主机',
  ENETUNREACH: '当前网络不可达企业微信服务器',
  EPIPE: '与企业微信服务器的连接已断开',
  CERT_HAS_EXPIRED: '企业微信服务器 TLS 证书已过期',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '无法校验企业微信服务器 TLS 证书',
  DEPTH_ZERO_SELF_SIGNED_CERT: '企业微信服务器 TLS 证书校验失败',
  ERR_TLS_CERT_ALTNAME_INVALID: '企业微信服务器 TLS 证书域名不匹配',
}

type WecomEventListener = (...args: unknown[]) => void

/** 企业微信 SDK 的最小边界，避免供应商类型泄漏到通用渠道契约。 */
export interface WecomSdkClient {
  readonly isConnected: boolean
  on(event: string, listener: WecomEventListener): unknown
  off?(event: string, listener: WecomEventListener): unknown
  removeListener?(event: string, listener: WecomEventListener): unknown
  connect(): void | Promise<void>
  disconnect(): void | Promise<void>
  replyStream(
    frame: unknown,
    streamId: string,
    content: string,
    finish: boolean,
  ): Promise<unknown>
  /** 必须透传卡片事件帧，在供应商五秒窗口内更新原卡片。 */
  updateTemplateCard(frame: unknown, card: TemplateCard): Promise<unknown>
  replyWelcome(frame: unknown, message: {
    msgtype: 'text'
    text: { content: string }
  }): Promise<unknown>
  sendMessage(chatId: string, message: SendMsgBody): Promise<unknown>
}

export interface WecomSdkClientOptions {
  botId: string
  secret: string
  wsUrl: string
  logger: {
    debug(...args: unknown[]): void
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
}

export type WecomSdkClientFactory = (
  options: WecomSdkClientOptions,
) => WecomSdkClient | Promise<WecomSdkClient>

/** 可安全写入宿主日志的企业微信连接生命周期事件。 */
export type WecomConnectionEvent =
  | 'connecting'
  | 'transport_connected'
  | 'authenticated'
  | 'reconnecting'
  | 'disconnected'
  | 'stopped'

/** 企业微信 SDK 与适配器边界上的脱敏入站诊断事件。 */
export type WecomIngressLogEvent =
  | 'inbound_message_frame'
  | 'inbound_event_frame'
  | 'adapter_frame_received'
  | 'adapter_message_mapped'
  | 'frame_parse_failed'
  | 'message_format_invalid'
  | 'message_dispatch_failed'
  | 'unknown_frame_ignored'

export interface WecomChannelAdapterOptions {
  accountId: string
  botId: string
  secret: string
  endpoint: string
  clientFactory?: WecomSdkClientFactory
  /** 默认按受限 HTTPS 拉取和解密，可在确定性测试中替换。 */
  downloadImage?: typeof downloadWecomImage
  maxInputBytes?: number
  callbackLimit?: number
  callbackBytes?: number
  callbackTtlMs?: number
  ackTimeoutMs?: number
  identityRetryBaseMs?: number
  welcomeMessage?: string
  isPeerAllowed?: (peer: ChannelPeer, senderId: string) => boolean
  /** 由宿主核验原始任务发起人并持久化审批；缺省时保留控制台审批提示。 */
  onApproval?: ChannelApprovalConsumer
  /** Gateway 生成卡片时间时使用的时区；默认跟随系统。 */
  timeZone?: SystemTimeZone
  now?: () => Date
  /** 上报脱敏后的诊断码与可选安全摘要，不含凭据或消息原文。 */
  onDiagnostic?: (code: string, detail?: string) => void
  /** 仅输出脱敏连接状态，不透传 SDK 日志参数、身份或消息载荷。 */
  onConnectionEvent?: (event: WecomConnectionEvent) => void
  /** 仅输出固定 SDK 事件码，不透传请求 ID、身份、正文或原始帧。 */
  onIngressLogEvent?: (event: WecomIngressLogEvent) => void
}

interface ReplyContext {
  kind: 'message' | 'approval'
  frame: unknown
  peer: ChannelPeer
  bytes: number
  expiresAt: number
  generation: number
  released: boolean
  imageDownload?: AbortController
}

/** 企业微信长连接适配器；原始回调帧只存在于当前账号的有界内存中。 */
export class WecomChannelAdapter implements ChannelAdapter {
  readonly channelType = 'wecom'
  readonly accountId: string
  private readonly botId: string
  private readonly secret: string
  private readonly endpoint: string
  private readonly clientFactory: WecomSdkClientFactory
  private readonly downloadImage: typeof downloadWecomImage
  private readonly maxInputBytes: number
  private readonly callbackLimit: number
  private readonly callbackBytesLimit: number
  private readonly callbackTtlMs: number
  private readonly ackTimeoutMs: number
  private readonly identityRetryBaseMs: number
  private readonly welcomeMessage?: string
  private readonly isPeerAllowed: (peer: ChannelPeer, senderId: string) => boolean
  private readonly onApproval?: ChannelApprovalConsumer
  private readonly timeZone: SystemTimeZone
  private readonly now: () => Date
  private readonly onDiagnostic: (code: string, detail?: string) => void
  private readonly onConnectionEvent: (event: WecomConnectionEvent) => void
  private readonly onIngressLogEvent: (event: WecomIngressLogEvent) => void
  private readonly contexts = new Map<string, ReplyContext>()
  private readonly pendingFrames = new Set<ReplyContext>()
  private readonly inboundTasks = new Map<string, Promise<void>>()
  private readonly inboundOperations = new Set<Promise<void>>()
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly deliveryChains = new Map<string, Promise<void>>()
  private readonly lastDiagnosticAt = new Map<string, number>()
  private listeners: Array<[string, WecomEventListener]> = []
  private client?: WecomSdkClient
  private consumer?: ChannelInboundConsumer
  private verifyIdentity?: ChannelIdentityVerifier
  private candidateAuth?: { resolve: () => void; reject: (error: Error) => void }
  private cleanupTimer?: NodeJS.Timeout
  private identityRetryTimer?: NodeJS.Timeout
  private identityRetryAttempt = 0
  private callbackBytes = 0
  private generation = 0
  private listenerVersion = 0
  private accepting = false
  private started = false
  private stopped = false
  private identityState: 'unverified' | 'verifying' | 'verified' = 'unverified'
  private hasUnrecoveredError = false
  private lastAuthErrorDetail?: string
  private lastTransportErrorDetail?: string
  private status: ChannelAdapterStatus = { status: 'stopped' }

  constructor(options: WecomChannelAdapterOptions) {
    this.accountId = options.accountId
    this.botId = options.botId
    this.secret = options.secret
    this.endpoint = options.endpoint
    this.clientFactory = options.clientFactory ?? createOfficialWecomClient
    this.downloadImage = options.downloadImage ?? downloadWecomImage
    this.maxInputBytes = options.maxInputBytes ?? DEFAULT_CHANNEL_INPUT_MAX_BYTES
    this.callbackLimit = options.callbackLimit ?? DEFAULT_CALLBACK_LIMIT
    this.callbackBytesLimit = options.callbackBytes ?? DEFAULT_CALLBACK_BYTES
    this.callbackTtlMs = options.callbackTtlMs ?? DEFAULT_CALLBACK_TTL_MS
    this.ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS
    this.identityRetryBaseMs = options.identityRetryBaseMs ?? 1_000
    this.welcomeMessage = options.welcomeMessage
    this.isPeerAllowed = options.isPeerAllowed ?? (() => false)
    this.onApproval = options.onApproval
    this.timeZone = options.timeZone ?? 'system'
    this.now = options.now ?? (() => new Date())
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined)
    this.onConnectionEvent = options.onConnectionEvent ?? (() => undefined)
    this.onIngressLogEvent = options.onIngressLogEvent ?? (() => undefined)
  }

  /** 注册 SDK 事件并发起连接；认证身份校验完成前不分发消息。 */
  async start(
    consumer: ChannelInboundConsumer,
    verifyIdentity: ChannelIdentityVerifier,
  ): Promise<void> {
    await this.connect(consumer, verifyIdentity)
  }

  /** 单独认证新的 Bot；等待期间忽略入站、欢迎语和审批回调。 */
  async prepare(verifyIdentity: ChannelIdentityVerifier): Promise<void> {
    if (this.started) throw Object.assign(new Error('Candidate is already started'), { code: 'CHANNEL_ACCOUNT_BUSY' })
    const authenticated = new Promise<void>((resolve, reject) => { this.candidateAuth = { resolve, reject } })
    try {
      await withTimeout(Promise.all([this.connect(undefined, verifyIdentity), authenticated]), CANDIDATE_AUTH_TIMEOUT_MS)
      if (this.status.status !== 'connected') throw new Error('Candidate disconnected')
    } catch {
      await this.stop()
      throw Object.assign(new Error('新机器人未通过企业微信认证，原账号配置未切换'), { code: 'CHANNEL_AUTH_FAILED' })
    } finally { this.candidateAuth = undefined }
  }

  /** 复用已认证连接；候选阶段的消息没有被缓存或受理。 */
  activate(consumer: ChannelInboundConsumer): void {
    if (!this.started || this.stopped) throw Object.assign(new Error('Candidate is not running'), { code: 'CHANNEL_CONNECTION_FAILED' })
    this.consumer = consumer
    this.accepting = true
  }

  private async connect(consumer: ChannelInboundConsumer | undefined, verifyIdentity: ChannelIdentityVerifier): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopped = false
    this.accepting = Boolean(consumer)
    this.identityRetryAttempt = 0
    this.hasUnrecoveredError = false
    this.lastAuthErrorDetail = undefined
    this.lastTransportErrorDetail = undefined
    this.lastDiagnosticAt.clear()
    this.consumer = consumer
    this.verifyIdentity = verifyIdentity
    this.status = { status: 'connecting' }
    this.onConnectionEvent('connecting')
    try {
      const generation = this.generation
      const client = await this.clientFactory({
        botId: this.botId,
        secret: this.secret,
        wsUrl: this.endpoint,
        logger: createRedactedSdkLogger(this.onIngressLogEvent),
      })
      if (this.stopped || generation !== this.generation) { await client.disconnect(); return }
      this.client = client
      this.bindEvents(this.client)
      this.cleanupTimer = setInterval(
        () => this.pruneExpiredContexts(),
        Math.min(this.callbackTtlMs, 30_000),
      )
      this.cleanupTimer.unref?.()
      this.track(Promise.resolve(this.client.connect()).catch((error) => {
        if (this.client !== client || this.stopped) return
        const classified = this.classifySdkError(error)
        this.candidateAuth?.reject(Object.assign(new Error(classified.code), { code: classified.code }))
        this.recordError(classified.code, 'degraded', classified.detail)
      }))
    } catch (error) {
      const classified = this.classifySdkError(error)
      this.candidateAuth?.reject(Object.assign(new Error(classified.code), { code: classified.code }))
      this.recordError(classified.code, 'degraded', classified.detail)
      await this.disconnectClient()
    }
  }

  /** 停止接收新入站，保留已安装回调供关闭阶段尽力完成回复。 */
  async beginDrain(): Promise<void> {
    this.accepting = false
    this.clearIdentityRetry()
    for (const context of this.pendingFrames) context.imageDownload?.abort()
    await Promise.allSettled([...this.inboundOperations])
    this.clearPendingFrames()
  }

  /** 按输出消息串行发送；审批和状态不占用主回复的被动流。 */
  async deliver(message: ChannelOutboundMessage): Promise<ChannelDeliveryReceipt> {
    const task = this.performDelivery(message)
    this.track(task)
    return task
  }

  private async performDelivery(
    message: ChannelOutboundMessage,
  ): Promise<ChannelDeliveryReceipt> {
    if (
      this.stopped ||
      message.channelType !== this.channelType ||
      message.accountId !== this.accountId
    ) {
      return failedReceipt('skipped', 'CHANNEL_CONNECTION_FAILED')
    }
    const previous = this.deliveryChains.get(message.messageId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const chain = previous.then(() => current)
    this.deliveryChains.set(message.messageId, chain)
    await previous
    try {
      await this.inboundTasks.get(message.externalMessageId)?.catch(() => undefined)
      this.pruneExpiredContexts()
      const card = this.approvalCard(message)
      const context = message.replyContext ? this.contexts.get(message.externalMessageId) : undefined
      if (context && samePeer(context.peer, message.peer) && this.isUsableContext(context)) {
        const receipt = await this.deliverPassive(message, context)
        if (!card) return receipt
        // 组合流回复可能 ACK 成功但不展示卡片；文字收尾失败也不能吞掉独立审批卡片。
        if (!receipt.success) this.emitDiagnostic(receipt.errorCode ?? 'CHANNEL_REPLY_OUTCOME_UNKNOWN')
      }
      if (context) this.removeContext(message.externalMessageId)
      if (message.deliveryPolicy === 'passive_only') {
        return { success: true, mode: 'skipped' }
      }
      if (this.identityState !== 'verified' || !this.client?.isConnected) {
        return failedReceipt('active', 'CHANNEL_CONNECTION_FAILED')
      }
      try {
        const response = await withTimeout(
          this.client.sendMessage(message.peer.id, card
            ? { msgtype: 'template_card', template_card: card }
            : {
                msgtype: 'markdown',
                markdown: { content: formatActiveOutboundContent(message, ACTIVE_MAX_BYTES) },
              }),
          this.ackTimeoutMs,
        )
        if (isRejectedAck(response)) {
          return failedReceipt('active', 'CHANNEL_REPLY_REJECTED')
        }
        return {
          success: true,
          mode: 'active',
          ...externalReceipt(response),
        }
      } catch (error) {
        return failedReceipt(
          'active',
          isRejectedAck(error) ? 'CHANNEL_REPLY_REJECTED' : 'CHANNEL_REPLY_OUTCOME_UNKNOWN',
        )
      }
    } finally {
      release()
      if (this.deliveryChains.get(message.messageId) === chain) {
        this.deliveryChains.delete(message.messageId)
      }
    }
  }

  /** 移除监听、停止清理任务并等待本适配器已开始的异步工作退出。 */
  async stop(): Promise<void> {
    if (this.stopped && !this.started) return
    this.stopped = true
    this.generation += 1
    this.accepting = false
    this.identityState = 'unverified'
    this.hasUnrecoveredError = false
    this.lastAuthErrorDetail = undefined
    this.lastTransportErrorDetail = undefined
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
    this.cleanupTimer = undefined
    this.clearIdentityRetry()
    this.unbindEvents()
    this.clearAllContexts()
    await this.disconnectClient(true)
    await Promise.allSettled([...this.tasks])
    this.status = { status: 'stopped' }
    this.started = false
    this.onConnectionEvent('stopped')
  }

  getStatus(): ChannelAdapterStatus {
    return { ...this.status }
  }

  private bindEvents(client: WecomSdkClient): void {
    this.listen('authenticated', () => this.track(this.handleAuthenticated()))
    this.listen('connected', () => {
      if (this.identityState !== 'verified') this.status = { ...this.status, status: 'connecting' }
      this.onConnectionEvent('transport_connected')
    })
    this.listen('reconnecting', () => {
      this.onConnectionEvent('reconnecting')
      this.invalidateConnection('reconnecting', 'CHANNEL_CONNECTION_FAILED', undefined, true)
    })
    this.listen('disconnected', (reason) => {
      this.onConnectionEvent('disconnected')
      const detail = typeof reason === 'string' && reason.trim() && reason !== 'Connection manually closed'
        ? this.sanitizeDetail(`长连接已断开：${reason}`)
        : undefined
      this.invalidateConnection('reconnecting', 'CHANNEL_CONNECTION_FAILED', detail, true)
    })
    this.listen('error', (error) => {
      const classified = this.classifySdkError(error)
      this.invalidateConnection('degraded', classified.code, classified.detail)
      if (classified.code === 'CHANNEL_AUTH_FAILED') this.candidateAuth?.reject(new Error(classified.code))
    })
    this.listen('message', (frame) => this.handleFrame(frame))
    this.listen('event', (frame) => this.handleGenericEvent(frame))
    this.listen('event.enter_chat', (frame) => this.track(this.handleWelcome(frame)))
    this.listen('event.template_card_event', (frame) => this.handleApproval(frame))
    this.listen('event.feedback_event', () => this.emitDiagnostic('CHANNEL_EVENT_IGNORED'))
    this.listen('event.disconnected_event', () => {
      this.clearIdentityRetry()
      this.invalidateConnection(
        'degraded',
        'CHANNEL_CONNECTION_REPLACED',
        '企业微信机器人长连接已在其他实例建立，当前连接被服务端断开',
      )
      this.unbindEvents()
      this.track(this.disconnectClient())
    })
    for (const [event, listener] of this.listeners) client.on(event, listener)
  }

  private listen(event: string, listener: WecomEventListener): void {
    const client = this.client
    const version = this.listenerVersion
    this.listeners.push([event, (...args) => {
      // SDK 每次 WebSocket 重连先移除旧 socket 监听器；这里另隔离旧 SDK 客户端及重装前的回调。
      if (this.client === client && !this.stopped && this.listenerVersion === version) listener(...args)
    }])
  }

  private unbindEvents(): void {
    this.listenerVersion += 1
    const client = this.client
    if (!client) return
    for (const [event, listener] of this.listeners) {
      if (client.off) client.off(event, listener)
      else client.removeListener?.(event, listener)
    }
    this.listeners = []
  }

  /** 同一连接只核验一次，核验成功后按到达顺序分发等待中的有效消息帧。 */
  private async handleAuthenticated(): Promise<void> {
    if (this.identityState !== 'unverified') return
    const generation = this.generation
    this.identityState = 'verifying'
    try {
      await this.verifyIdentity?.({
        channelType: this.channelType,
        accountId: this.accountId,
        providerAccountId: this.botId,
      })
      if (this.stopped || generation !== this.generation) return
      const buffered = [...this.pendingFrames]
      this.identityState = 'verified'
      this.identityRetryAttempt = 0
      this.hasUnrecoveredError = false
      this.lastAuthErrorDetail = undefined
      this.lastTransportErrorDetail = undefined
      this.status = {
        ...this.status,
        status: 'connected',
        lastConnectedAt: this.now().toISOString(),
      }
      this.candidateAuth?.resolve()
      this.onConnectionEvent('authenticated')
      for (const context of buffered) {
        if (context.kind === 'approval') continue
        if (!this.accepting || !this.isUsableContext(context)) {
          this.pendingFrames.delete(context)
          this.releaseContextBytes(context)
          continue
        }
        this.dispatchFrame(context)
      }
    } catch (error) {
      if (generation !== this.generation) return
      this.identityState = 'unverified'
      const code = stableCode(error, 'CHANNEL_CONNECTION_FAILED')
      this.candidateAuth?.reject(Object.assign(new Error(code), { code }))
      const permanent = code === 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH'
      const detail = permanent
        ? '当前认证身份与已保存的机器人配置不一致，请检查账号配置'
        : this.classifySdkError(error).detail
      this.recordError(code, permanent ? 'misconfigured' : 'degraded', detail)
      this.clearAllContexts()
      this.unbindEvents()
      await this.disconnectClient()
      if (!permanent) this.scheduleIdentityRetry()
    }
  }

  /** 仅普通连接在 SDK 认证后等待宿主核验时暂存消息，候选连接尚未开放接收。 */
  private handleFrame(frame: unknown): void {
    if (!this.accepting || this.stopped || this.identityState === 'unverified') return
    this.onIngressLogEvent('adapter_frame_received')
    const context = this.reserveFrame(frame)
    if (!context) {
      this.emitDiagnostic('CHANNEL_CALLBACK_CACHE_FULL')
      return
    }
    if (this.identityState === 'verified') this.dispatchFrame(context)
  }

  private dispatchFrame(context: ReplyContext): void {
    let mapped: ReturnType<typeof mapWecomMessage>
    try {
      mapped = mapWecomMessage(extractBody(context.frame), {
        accountId: this.accountId,
        authenticatedBotId: this.botId,
        maxInputBytes: this.maxInputBytes,
      })
      context.peer = mapped.message.peer
      // 等待回复时只保留 SDK 所需的请求标识；不把回调正文和媒体凭据留在回复缓存中。
      const headers = isPlainObject(context.frame) ? context.frame.headers : undefined
      const reqId = isPlainObject(headers) && isStableProviderId(headers.req_id) ? headers.req_id : ''
      context.frame = { headers: { req_id: reqId } }
      this.onIngressLogEvent('adapter_message_mapped')
    } catch {
      this.pendingFrames.delete(context)
      this.releaseContextBytes(context)
      this.emitDiagnostic('CHANNEL_MESSAGE_INVALID')
      return
    }
    const { message, images } = mapped
    const messageId = message.externalMessageId
    const isCurrent = () => this.accepting && !this.stopped && this.isUsableContext(context)
    const imageDownload = images ? new AbortController() : undefined
    context.imageDownload = imageDownload
    const task = (async () => {
      try {
        const receipt = images && imageDownload
          ? await this.consumer!(message, isCurrent, (index, maxBytes, signal) => {
              const source = images[index]
              if (!source || !isCurrent() || imageDownload.signal.aborted) {
                throw Object.assign(new Error('企业微信图片回调已失效'), { code: 'CHANNEL_IMAGE_PREPARATION_INTERRUPTED' })
              }
              return this.downloadImage(source, maxBytes, AbortSignal.any([signal, imageDownload.signal]))
            })
          : await this.consumer!(message, isCurrent)
        if (receipt.passiveNotice && receipt.retainReplyContext && this.accepting && this.isUsableContext(context)) {
          const notice: ChannelOutboundMessage = {
            kind: 'status', channelType: this.channelType, accountId: this.accountId,
            externalMessageId: message.externalMessageId, peer: message.peer,
            messageId: `notice_${message.externalMessageId}`, replyContext: true, content: receipt.passiveNotice,
            deliveryPolicy: 'passive_only', finish: true,
          }
          try { await this.deliverPassive(notice, context) }
          finally {
            this.pendingFrames.delete(context)
            this.releaseContextBytes(context)
          }
          return
        }
        if (
          receipt.retainReplyContext &&
          !this.stopped &&
          this.identityState === 'verified' &&
          context.generation === this.generation &&
          context.expiresAt > this.now().getTime() &&
          !this.contexts.has(messageId)
        ) {
          this.pendingFrames.delete(context)
          this.contexts.set(messageId, context)
          return
        }
      } catch (error) {
        this.emitDiagnostic(stableCode(error, 'CHANNEL_INGRESS_FAILED'))
      } finally {
        imageDownload?.abort()
        context.imageDownload = undefined
      }
      this.pendingFrames.delete(context)
      this.releaseContextBytes(context)
    })()
    if (!this.inboundTasks.has(messageId)) this.inboundTasks.set(messageId, task)
    this.inboundOperations.add(task)
    this.track(task.finally(() => {
      this.inboundOperations.delete(task)
      if (this.inboundTasks.get(messageId) === task) this.inboundTasks.delete(messageId)
    }))
  }

  private async deliverPassive(
    message: ChannelOutboundMessage,
    context: ReplyContext,
  ): Promise<ChannelDeliveryReceipt> {
    try {
      const response = await withTimeout(
        this.client!.replyStream(
          context.frame,
          message.messageId,
          formatStreamOutboundContent(message, PASSIVE_MAX_BYTES),
          message.finish,
        ),
        this.ackTimeoutMs,
      )
      if (isRejectedAck(response)) {
        if (message.kind === 'stream_update') this.removeContext(message.externalMessageId, context)
        return failedReceipt('passive', 'CHANNEL_REPLY_REJECTED')
      }
      if (message.finish) this.removeContext(message.externalMessageId, context)
      return { success: true, mode: 'passive', ...externalReceipt(response) }
    } catch (error) {
      if (isRejectedAck(error)) {
        if (message.kind === 'stream_update') this.removeContext(message.externalMessageId, context)
        return failedReceipt('passive', 'CHANNEL_REPLY_REJECTED')
      }
      this.removeContext(message.externalMessageId, context)
      return failedReceipt(
        'passive',
        error === ACK_TIMEOUT ? 'CHANNEL_REPLY_ACK_TIMEOUT' : 'CHANNEL_REPLY_OUTCOME_UNKNOWN',
      )
    }
  }

  /** 卡片只承载最小审批信息；无宿主决策处理器时继续使用控制台提示。 */
  private approvalCard(message: ChannelOutboundMessage): TemplateCard | undefined {
    return this.onApproval && message.kind === 'status' &&
      message.deliveryPolicy === 'active_allowed' && message.finish && message.approval
      ? createApprovalCard(message.approval)
      : undefined
  }

  /** 不将卡片事件送入普通消息队列；有界保留回调直到审批及卡片更新结束。 */
  private handleApproval(frame: unknown): void {
    if (!this.onApproval) {
      this.emitDiagnostic('CHANNEL_EVENT_IGNORED')
      return
    }
    if (!this.accepting || this.identityState !== 'verified' || !this.client?.isConnected) return
    let callback: ReturnType<typeof parseApprovalCallback>
    try {
      callback = parseApprovalCallback(frame, this.botId, this.accountId)
    } catch {
      this.emitDiagnostic('CHANNEL_MESSAGE_INVALID')
      return
    }
    const context = this.reserveFrame(frame, 'approval')
    if (!context) {
      this.emitDiagnostic('CHANNEL_CALLBACK_CACHE_FULL')
      return
    }
    context.expiresAt = Math.min(
      context.expiresAt,
      this.now().getTime() + Math.min(this.ackTimeoutMs, DEFAULT_ACK_TIMEOUT_MS),
    )
    const isCurrent = () => this.accepting && !this.stopped && this.isUsableContext(context)
    const task = (async () => {
      try {
        const result = await this.onApproval!(callback.request, isCurrent)
        // 未授权点击不改动共享卡片，保留原始发起人的可操作按钮。
        if (result.status === 'forbidden' || !isCurrent()) return
        const response = await withTimeout(
          this.client!.updateTemplateCard(
            frame,
            createApprovalResultCard(
              callback.taskId,
              result,
              callback.request.senderId,
              this.timeZone,
            ),
          ),
          Math.max(1, context.expiresAt - this.now().getTime()),
        )
        if (isRejectedAck(response)) this.emitDiagnostic('CHANNEL_REPLY_REJECTED')
      } catch (error) {
        this.emitDiagnostic(
          error === ACK_TIMEOUT
            ? 'CHANNEL_REPLY_ACK_TIMEOUT'
            : isRejectedAck(error)
              ? 'CHANNEL_REPLY_REJECTED'
              : 'CHANNEL_APPROVAL_CALLBACK_FAILED',
        )
      } finally {
        this.pendingFrames.delete(context)
        this.releaseContextBytes(context)
      }
    })()
    this.inboundOperations.add(task)
    this.track(task.finally(() => this.inboundOperations.delete(task)))
  }

  private async handleWelcome(frame: unknown): Promise<void> {
    if (!this.accepting || this.identityState !== 'verified' || !this.welcomeMessage) return
    let identity: { peer: ChannelPeer; senderId: string }
    try {
      identity = parseWecomEnterChatPeer(extractBody(frame), this.botId)
    } catch {
      this.emitDiagnostic('CHANNEL_MESSAGE_INVALID')
      return
    }
    if (!this.isPeerAllowed(identity.peer, identity.senderId)) return
    try {
      const response = await withTimeout(
        this.client!.replyWelcome(frame, {
          msgtype: 'text',
          text: { content: this.welcomeMessage },
        }),
        this.ackTimeoutMs,
      )
      if (isRejectedAck(response)) this.emitDiagnostic('CHANNEL_REPLY_REJECTED')
    } catch (error) {
      this.emitDiagnostic(
        error === ACK_TIMEOUT
          ? 'CHANNEL_REPLY_ACK_TIMEOUT'
          : isRejectedAck(error)
            ? 'CHANNEL_REPLY_REJECTED'
            : 'CHANNEL_REPLY_OUTCOME_UNKNOWN',
      )
    }
  }

  /** SDK 只发出通用事件时，将未知事件收敛为固定诊断，不记录原始帧。 */
  private handleGenericEvent(frame: unknown): void {
    const body = extractBody(frame)
    const eventType = isPlainObject(body) && isPlainObject(body.event)
      ? body.event.eventtype
      : undefined
    if (
      eventType !== 'enter_chat' &&
      eventType !== 'template_card_event' &&
      eventType !== 'feedback_event' &&
      eventType !== 'disconnected_event'
    ) {
      this.emitDiagnostic('CHANNEL_EVENT_IGNORED')
    }
  }

  private reserveFrame(frame: unknown, kind: ReplyContext['kind'] = 'message'): ReplyContext | null {
    this.pruneExpiredContexts()
    const bytes = estimateFrameBytes(frame)
    if (
      this.contexts.size + this.pendingFrames.size >= this.callbackLimit ||
      bytes > this.callbackBytesLimit - this.callbackBytes
    ) return null
    const context: ReplyContext = {
      kind,
      frame,
      peer: { kind: 'direct', id: '' },
      bytes,
      expiresAt: this.now().getTime() + this.callbackTtlMs,
      generation: this.generation,
      released: false,
    }
    this.callbackBytes += bytes
    this.pendingFrames.add(context)
    return context
  }

  private isUsableContext(context: ReplyContext): boolean {
    return Boolean(
      !context.released && this.identityState === 'verified' &&
      this.client?.isConnected &&
      context.generation === this.generation &&
      context.expiresAt > this.now().getTime(),
    )
  }

  private pruneExpiredContexts(): void {
    const now = this.now().getTime()
    for (const [messageId, context] of this.contexts) {
      if (context.expiresAt <= now) this.removeContext(messageId)
    }
    for (const context of [...this.pendingFrames]) {
      if (context.expiresAt <= now) {
        this.pendingFrames.delete(context)
        this.releaseContextBytes(context)
      }
    }
  }

  private removeContext(messageId: string, expected?: ReplyContext): void {
    const context = this.contexts.get(messageId)
    if (!context || (expected && expected !== context)) return
    this.contexts.delete(messageId)
    this.releaseContextBytes(context)
  }

  private clearPendingFrames(): void {
    for (const context of this.pendingFrames) this.releaseContextBytes(context)
    this.pendingFrames.clear()
  }

  private clearAllContexts(): void {
    this.clearPendingFrames()
    for (const context of this.contexts.values()) this.releaseContextBytes(context)
    this.contexts.clear()
  }

  private releaseContextBytes(context: ReplyContext): void {
    if (context.released) return
    context.released = true
    context.imageDownload?.abort()
    this.callbackBytes = Math.max(0, this.callbackBytes - context.bytes)
  }

  private invalidateConnection(
    status: 'reconnecting' | 'degraded',
    errorCode = 'CHANNEL_CONNECTION_FAILED',
    detail?: string,
    preserveExistingError = false,
  ): void {
    this.generation += 1
    this.identityState = 'unverified'
    this.clearAllContexts()
    if (preserveExistingError && this.hasUnrecoveredError && this.status.lastErrorCode) {
      const nextDetail = this.status.lastErrorMessage ?? detail
      this.status = {
        status,
        lastConnectedAt: this.status.lastConnectedAt,
        lastErrorCode: this.status.lastErrorCode,
        ...(nextDetail ? { lastErrorMessage: nextDetail } : {}),
        lastErrorAt: this.status.lastErrorAt ?? this.now().toISOString(),
      }
      return
    }
    this.recordError(errorCode, status, detail)
  }

  private recordError(
    code: string,
    status: 'reconnecting' | 'degraded' | 'misconfigured',
    detail?: string,
  ): void {
    this.hasUnrecoveredError = true
    this.status = {
      status,
      lastConnectedAt: this.status.lastConnectedAt,
      lastErrorCode: code,
      ...(detail ? { lastErrorMessage: detail } : {}),
      lastErrorAt: this.now().toISOString(),
    }
    this.emitDiagnostic(code, detail)
  }

  private emitDiagnostic(code: string, detail?: string): void {
    const now = this.now().getTime()
    const key = detail ? `${code}\u0000${detail}` : code
    const previous = this.lastDiagnosticAt.get(key)
    if (previous !== undefined && now - previous < 1_000) return
    if (this.lastDiagnosticAt.size >= 64) this.lastDiagnosticAt.clear()
    this.lastDiagnosticAt.set(key, now)
    this.onDiagnostic(code, detail)
  }

  /** 对企业微信 SDK 错误进行分类并提取脱敏后的安全摘要，不泄露凭据或消息原文。 */
  private classifySdkError(error: unknown): { code: string; detail?: string } {
    const rawCode = typeof (error as { code?: unknown } | null)?.code === 'string'
      ? (error as { code: string }).code
      : undefined
    const rawMessage = error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof (error as { message?: unknown } | null)?.message === 'string'
          ? (error as { message: string }).message
          : ''

    if (rawCode === 'WS_AUTH_FAILURE_EXHAUSTED') {
      const detail = this.lastAuthErrorDetail
        ? `${this.lastAuthErrorDetail}（认证连续失败次数已达上限，已停止自动重连，请检查 Bot ID 和 Secret）`
        : '企业微信认证连续失败次数已达上限，已停止自动重连，请检查 Bot ID 和 Secret'
      return { code: 'CHANNEL_AUTH_FAILED', detail: this.sanitizeDetail(detail) }
    }

    const authMatch = /^Authentication failed:\s*(.+?)\s*\(code:\s*(-?\d+)\)$/i.exec(rawMessage.trim())
    if (authMatch) {
      const errmsg = this.sanitizeDetail(authMatch[1] ?? '')
      const errcode = authMatch[2]
      const detail = errmsg
        ? `企业微信认证失败：${errmsg} (errcode: ${errcode})`
        : `企业微信认证失败 (errcode: ${errcode})`
      this.lastAuthErrorDetail = detail
      return { code: 'CHANNEL_AUTH_FAILED', detail }
    }

    if (rawCode === 'WS_RECONNECT_EXHAUSTED') {
      const detail = this.lastTransportErrorDetail
        ? `${this.lastTransportErrorDetail}（重连次数已达上限，已停止自动重连）`
        : '企业微信长连接重连次数已达上限，已停止自动重连，请检查网络后重新连接'
      return { code: 'CHANNEL_CONNECTION_FAILED', detail: this.sanitizeDetail(detail) }
    }

    const networkLabel = rawCode && Object.hasOwn(NETWORK_ERROR_LABELS, rawCode)
      ? NETWORK_ERROR_LABELS[rawCode]
      : undefined
    if (networkLabel && rawCode) {
      const detail = `${networkLabel}（${rawCode}）`
      this.lastTransportErrorDetail = detail
      return { code: 'CHANNEL_CONNECTION_FAILED', detail }
    }

    const sanitized = this.sanitizeDetail(rawMessage)
    const safeCode = rawCode && /^[A-Z0-9_]+$/.test(rawCode) ? rawCode : undefined
    const detail = sanitized
      ? safeCode && !sanitized.includes(safeCode) ? `${safeCode}: ${sanitized}` : sanitized
      : safeCode
    if (detail) this.lastTransportErrorDetail = detail
    return { code: 'CHANNEL_CONNECTION_FAILED', detail }
  }

  private sanitizeDetail(raw: string): string | undefined {
    return sanitizeWecomErrorDetail(raw, [this.secret, this.botId])
  }

  private track<T>(task: Promise<T>): void {
    this.tasks.add(task)
    void task.finally(() => this.tasks.delete(task)).catch(() => undefined)
  }

  private scheduleIdentityRetry(): void {
    if (this.stopped || !this.accepting || this.identityRetryTimer || !this.client) return
    const delay = Math.min(
      this.identityRetryBaseMs * 2 ** Math.min(this.identityRetryAttempt, 5),
      30_000,
    )
    this.identityRetryAttempt += 1
    this.identityRetryTimer = setTimeout(() => {
      this.identityRetryTimer = undefined
      if (this.stopped || !this.accepting || !this.client) return
      this.status = { ...this.status, status: 'reconnecting' }
      this.bindEvents(this.client)
      try {
        this.track(Promise.resolve(this.client.connect()).catch((error) => {
          const classified = this.classifySdkError(error)
          this.recordError(classified.code, 'degraded', classified.detail)
        }))
      } catch (error) {
        const classified = this.classifySdkError(error)
        this.recordError(classified.code, 'degraded', classified.detail)
      }
    }, delay)
    this.identityRetryTimer.unref?.()
  }

  private clearIdentityRetry(): void {
    if (this.identityRetryTimer) clearTimeout(this.identityRetryTimer)
    this.identityRetryTimer = undefined
  }

  /** 重建连接时必须确认旧客户端退出；失败保留资源供重试，不泄露 SDK 原始错误。 */
  private async disconnectClient(requireClosed = false): Promise<void> {
    try {
      await this.client?.disconnect()
    } catch {
      if (requireClosed) {
        throw Object.assign(new Error('Channel client did not disconnect'), { code: 'CHANNEL_CONNECTION_FAILED' })
      }
      // 普通断线诊断仍由调用方的脱敏状态表达。
    }
  }
}

/** 将可能包含完整消息的 SDK 日志收敛为固定事件码。 */
function createRedactedSdkLogger(
  onEvent: (event: WecomIngressLogEvent) => void,
): WecomSdkClientOptions['logger'] {
  return {
    debug: (message: unknown, ..._args: unknown[]) => {
      if (typeof message !== 'string') return
      if (message.startsWith('[server -> extension] cmd=aibot_msg_callback')) {
        onEvent('inbound_message_frame')
      } else if (message.startsWith('[server -> extension] cmd=aibot_event_callback')) {
        onEvent('inbound_event_frame')
      }
    },
    info: (..._args: unknown[]) => undefined,
    warn: (message: unknown, ..._args: unknown[]) => {
      if (typeof message !== 'string') return
      if (message.startsWith('Received invalid message format:')) {
        onEvent('message_format_invalid')
      } else if (message.startsWith('Received unknown frame (ignored):')) {
        onEvent('unknown_frame_ignored')
      }
    },
    error: (message: unknown, ..._args: unknown[]) => {
      if (typeof message !== 'string') return
      if (message.startsWith('Failed to parse WebSocket message:')) {
        onEvent('frame_parse_failed')
      } else if (message.startsWith('Failed to handle message:')) {
        onEvent('message_dispatch_failed')
      }
    },
  }
}

async function createOfficialWecomClient(
  options: WecomSdkClientOptions,
): Promise<WecomSdkClient> {
  const client = new WSClient({
    botId: options.botId,
    secret: options.secret,
    wsUrl: options.wsUrl,
    wsOptions: { headers: { 'User-Agent': DEFAULT_USER_AGENT } },
    logger: options.logger as Logger,
  })
  return {
    get isConnected() { return client.isConnected },
    on: (event, listener) => {
      client.on(event as never, listener as never)
      return client
    },
    off: (event, listener) => {
      client.off(event as never, listener as never)
      return client
    },
    connect: () => { client.connect() },
    disconnect: () => client.disconnect(),
    replyStream: (frame, streamId, content, finish) =>
      client.replyStream(frame as WsFrameHeaders, streamId, content, finish),
    updateTemplateCard: (frame, card) =>
      client.updateTemplateCard(frame as WsFrameHeaders, card),
    replyWelcome: (frame, message) =>
      client.replyWelcome(frame as WsFrameHeaders, message as WelcomeReplyBody),
    sendMessage: (chatId, message) =>
      client.sendMessage(chatId, message as SendMsgBody),
  }
}

/** 每次投递使用唯一 task_id；秘密调用仅展示控制台引导与拒绝按钮，回调仍由宿主核验。 */
function createApprovalCard(approval: ChannelApprovalPrompt): TemplateCard {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(approval.id)) throw new Error('Invalid approval ID')
  const requiresConsole = requiresVaultApproval(approval.toolName, approval.argumentsSummary)
  return {
    card_type: 'button_interaction',
    task_id: `keiko_approval@${approval.id}@${randomUUID()}`,
    main_title: { title: '工具执行审批', desc: `工具：${approval.toolName.slice(0, 80)}` },
    sub_title_text: requiresConsole ? '请在 Keiko Web 控制台批准，或由任务发起人在此拒绝。' : '仅任务发起人可审批本次调用。',
    quote_area: {
      type: 0,
      title: '执行内容',
      quote_text: requiresConsole ? VAULT_APPROVAL_CONSOLE_NOTICE : formatApprovalArguments(approval.argumentsSummary),
    },
    horizontal_content_list: [{ keyname: '截止时间', value: approval.expiresAt }],
    button_list: requiresConsole
      ? [{ text: '拒绝', key: 'reject', style: 2 }]
      : [
          { text: '允许本次', key: 'approve', style: 1 },
          { text: '拒绝', key: 'reject', style: 2 },
        ],
  }
}

/** 将持久化 JSON 摘要转换成适合卡片阅读的文本，并保持 UTF-8 限长。 */
function formatApprovalArguments(summary: string): string {
  let display = summary
  try {
    const value = JSON.parse(summary) as unknown
    if (isPlainObject(value)) {
      const preferred = ['command', 'path', 'query', 'pattern']
        .flatMap((key) => typeof value[key] === 'string' && value[key]
          ? [`${key}: ${value[key]}`]
          : [])
      display = preferred.length > 0 ? preferred.join('\n') : JSON.stringify(value, null, 2)
    }
  } catch {
    // 旧审批可能保存非 JSON 摘要，直接展示即可。
  }
  return truncateUtf8(display || '(无参数)', 1_000)
}

/** 严格识别当前机器人发出的审批卡片事件，拒绝普通消息及未知按钮。 */
function parseApprovalCallback(
  frame: unknown,
  botId: string,
  accountId: string,
): { request: ChannelApprovalRequest; taskId: string } {
  if (!isPlainObject(frame) || !isPlainObject(frame.headers) || !isStableProviderId(frame.headers.req_id)) {
    throw new Error('Invalid approval frame')
  }
  const body = frame.body
  if (
    !isPlainObject(body) || body.msgtype !== 'event' || body.aibotid !== botId ||
    !isStableProviderId(body.msgid) || !isPlainObject(body.from) ||
    !isStableProviderId(body.from.userid) || !isPlainObject(body.event) ||
    body.event.eventtype !== 'template_card_event' ||
    (body.chattype !== undefined && body.chattype !== 'single' && body.chattype !== 'group')
  ) throw new Error('Invalid approval event')
  // 真实回调将按钮字段放在同名嵌套对象；兼容 SDK 1.0.7 声明中的扁平形状。
  const cardEvent = body.event.template_card_event === undefined ? body.event : body.event.template_card_event
  if (!isPlainObject(cardEvent)) throw new Error('Invalid approval callback')
  const { task_id: taskId, event_key: decision } = cardEvent
  const match = typeof taskId === 'string'
    ? /^keiko_approval@([A-Za-z0-9_-]{1,64})@[0-9a-f-]{36}$/.exec(taskId)
    : null
  if (!match || (decision !== 'approve' && decision !== 'reject')) throw new Error('Invalid approval action')
  const group = body.chattype === 'group' || (body.chattype === undefined && body.chatid !== undefined)
  if (group && !isStableProviderId(body.chatid)) throw new Error('Invalid approval peer')
  return {
    taskId: taskId as string,
    request: {
      channelType: 'wecom', accountId, approvalId: match[1], decision,
      senderId: body.from.userid as string,
      peer: group
        ? { kind: 'group', id: body.chatid as string }
        : { kind: 'direct', id: body.from.userid as string },
    },
  }
}

/** 生成可从消息历史回溯工具、参数、决策人和时间的无按钮结果卡片。 */
function createApprovalResultCard(
  taskId: string,
  result: ChannelApprovalResult,
  senderId: string,
  timeZone: SystemTimeZone,
): TemplateCard {
  const requiresConsole = result.status === 'unavailable' && result.approval !== undefined &&
    requiresVaultApproval(result.approval.toolName, result.approval.argumentsSummary)
  const card: TemplateCard = {
    card_type: 'text_notice',
    task_id: taskId,
    main_title: {
      title: requiresConsole ? '请前往 Keiko Web 控制台审批' : approvalResultTitle(result.status),
      ...(result.approval ? { desc: `工具：${result.approval.toolName.slice(0, 30)}` } : {}),
    },
    sub_title_text: requiresConsole ? '本次渠道批准未生效，审批仍等待控制台处理。' : approvalResultDescription(result.status),
    horizontal_content_list: [
      { keyname: '审批人', value: senderId.slice(0, 26) },
      ...(result.resolvedAt
        ? [{ keyname: '处理时间', value: formatApprovalTime(result.resolvedAt, timeZone) }]
        : []),
    ],
    // 企业微信实际会拒绝 type=0 的 text_notice 更新；可点击 URL 结构已实测可用。
    card_action: { type: 1, url: 'https://work.weixin.qq.com' },
  }
  if (result.approval) {
    card.quote_area = {
      type: 0,
      title: '执行内容',
      quote_text: requiresConsole ? VAULT_APPROVAL_CONSOLE_NOTICE : formatApprovalArguments(result.approval.argumentsSummary),
    }
  }
  return card
}

function approvalResultTitle(result: ChannelApprovalResult['status']): string {
  switch (result) {
    case 'approved': return '已允许本次工具执行'
    case 'rejected': return '已拒绝本次工具执行'
    case 'expired': return '审批已过期'
    case 'cancelled': return '审批已取消'
    case 'superseded': return '当前权限无需审批'
    case 'forbidden': return '无权处理此审批'
    case 'unavailable': return '审批已失效，请在控制台查看'
  }
}

function approvalResultDescription(result: ChannelApprovalResult['status']): string {
  switch (result) {
    case 'approved': return '任务发起人已允许本次调用。'
    case 'rejected': return '任务发起人已拒绝本次调用。'
    case 'expired': return '审批等待已超过截止时间。'
    case 'cancelled': return '任务取消后，本次审批同时取消。'
    case 'superseded': return '访问模式已切换为 Full access，本次未决审批已失效。'
    case 'forbidden': return '当前用户无权处理此审批。'
    case 'unavailable': return '该任务当前已无法通过渠道审批。'
  }
}

function formatApprovalTime(value: string, configuredTimeZone: SystemTimeZone): string {
  const timeZone = configuredTimeZone === 'UTC'
    ? 'UTC'
    : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  if (timeZone === 'UTC') {
    return value.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC').slice(0, 26)
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  }).formatToParts(new Date(value))
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((item) => item.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')} ${part('timeZoneName')}`
}

function extractBody(frame: unknown): unknown {
  if (isPlainObject(frame) && 'body' in frame) return frame.body
  return frame
}

function parseWecomEnterChatPeer(
  body: unknown,
  authenticatedBotId: string,
): { peer: ChannelPeer; senderId: string } {
  if (
    !isPlainObject(body) ||
    !isPlainObject(body.from) ||
    !isPlainObject(body.event) ||
    body.msgtype !== 'event' ||
    body.event.eventtype !== 'enter_chat'
  ) throw new Error('invalid')
  const senderId = body.from.userid
  if (
    body.aibotid !== authenticatedBotId ||
    typeof senderId !== 'string' ||
    !isStableProviderId(senderId) ||
    (body.chattype !== undefined && body.chattype !== 'single' && body.chattype !== 'group')
  ) throw new Error('invalid')
  if (body.chattype !== 'group') {
    return { peer: { kind: 'direct', id: senderId }, senderId }
  }
  if (!isStableProviderId(body.chatid)) throw new Error('invalid')
  return { peer: { kind: 'group', id: body.chatid as string }, senderId }
}

function estimateFrameBytes(frame: unknown): number {
  try {
    const serialized = JSON.stringify(frame)
    return typeof serialized === 'string'
      ? Buffer.byteLength(serialized, 'utf8')
      : Number.MAX_SAFE_INTEGER
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

function samePeer(left: ChannelPeer, right: ChannelPeer): boolean {
  return left.kind === right.kind && left.id === right.id
}

function failedReceipt(
  mode: 'passive' | 'active' | 'skipped',
  errorCode: string,
): ChannelDeliveryReceipt {
  return { success: false, mode, errorCode }
}

function externalReceipt(response: unknown): { externalReceiptId?: string } {
  if (!isPlainObject(response)) return {}
  const id = (isPlainObject(response.headers) ? response.headers.req_id : undefined) ??
    response.req_id ?? response.msgid ?? response.messageId
  return typeof id === 'string' ? { externalReceiptId: id } : {}
}

function isRejectedAck(response: unknown): boolean {
  return isPlainObject(response) &&
    typeof response.errcode === 'number' &&
    response.errcode !== 0
}

function truncateUtf8(
  content: string,
  limit: number,
  notice: string = TRUNCATION_NOTICE,
): string {
  if (Buffer.byteLength(content, 'utf8') <= limit) return content
  const noticeBytes = Buffer.byteLength(notice, 'utf8')
  const contentLimit = Math.max(0, limit - noticeBytes)
  let result = ''
  let bytes = 0
  for (const character of content) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (bytes + characterBytes > contentLimit) break
    result += character
    bytes += characterBytes
  }
  return result + notice
}

/** 使用企微流式消息的原生 think 标签展示思考过程，并优先保留正式回答。 */
function formatStreamOutboundContent(message: ChannelOutboundMessage, limit: number): string {
  if (!message.reasoning?.trim()) return truncateUtf8(message.content, limit)

  const reasoning = message.reasoning.trim()
  const { label, answer } = splitOutboundContent(message.content)
  const answerBlock = answer ? `\n\n${answer}` : ''
  const fixed = `${label}<think></think>${answerBlock}`
  const reasoningBudget = limit - Buffer.byteLength(fixed, 'utf8')
  const reasoningNoticeBytes = Buffer.byteLength(REASONING_TRUNCATION_NOTICE, 'utf8')

  if (!message.finish && reasoningBudget <= reasoningNoticeBytes) {
    return truncateUtf8(message.content, limit)
  }
  if (message.finish && reasoningBudget <= reasoningNoticeBytes) {
    const displayedReasoning = truncateUtf8(
      reasoning,
      Math.min(1_000, Math.floor(limit / 4)),
      REASONING_TRUNCATION_NOTICE,
    )
    const prefix = `${label}<think>${displayedReasoning}</think>\n\n`
    return prefix + truncateUtf8(answer, Math.max(0, limit - Buffer.byteLength(prefix, 'utf8')))
  }
  const displayedReasoning = truncateUtf8(
    reasoning,
    reasoningBudget,
    REASONING_TRUNCATION_NOTICE,
  )
  return `${label}<think>${displayedReasoning}</think>${answerBlock}`
}

/** 主动 Markdown 不支持原生 think 标签，使用引用块作为可读降级。 */
function formatActiveOutboundContent(message: ChannelOutboundMessage, limit: number): string {
  if (!message.reasoning?.trim()) return truncateUtf8(message.content, limit)

  const reasoning = message.reasoning.trim()
  const { label, answer } = splitOutboundContent(message.content)
  const reasoningHeading = answer ? '已完成思考 ›' : '思考中…'
  const reasoningMarkdown = reasoning
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
  const bodyHeading = message.kind === 'status' ? '状态' : '回答'
  const answerBlock = answer ? `\n\n${bodyHeading}\n${answer}` : ''
  const fixed = `${label}**${reasoningHeading}**\n\n${answerBlock}`
  const reasoningBudget = limit - Buffer.byteLength(fixed, 'utf8')
  const reasoningNoticeBytes = Buffer.byteLength(REASONING_MARKDOWN_TRUNCATION_NOTICE, 'utf8')

  if (message.kind !== 'terminal' && reasoningBudget <= reasoningNoticeBytes) {
    return truncateUtf8(message.content, limit)
  }
  if (message.kind === 'terminal' && reasoningBudget <= reasoningNoticeBytes) {
    const displayedReasoning = truncateUtf8(
      reasoningMarkdown,
      Math.min(1_000, Math.floor(limit / 4)),
      REASONING_MARKDOWN_TRUNCATION_NOTICE,
    )
    const prefix = `${label}**${reasoningHeading}**\n\n${displayedReasoning}\n\n回答\n`
    return prefix + truncateUtf8(answer, Math.max(0, limit - Buffer.byteLength(prefix, 'utf8')))
  }
  const displayedReasoning = truncateUtf8(
    reasoningMarkdown,
    reasoningBudget,
    REASONING_MARKDOWN_TRUNCATION_NOTICE,
  )
  return `${label}**${reasoningHeading}**\n\n${displayedReasoning}${answerBlock}`
}

function splitOutboundContent(content: string): { label: string; answer: string } {
  const firstLineEnd = content.indexOf('\n')
  return firstLineEnd >= 0
    ? { label: content.slice(0, firstLineEnd + 1), answer: content.slice(firstLineEnd + 1) }
    : { label: '', answer: content }
}

const ACK_TIMEOUT = Symbol('wecom-ack-timeout')

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(ACK_TIMEOUT), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isStableProviderId(value: unknown): value is string {
  return typeof value === 'string' &&
    Boolean(value) &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    Buffer.byteLength(value, 'utf8') <= 512
}

function stableCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : fallback
}

/** 清理错误文本中的控制字符、凭据与敏感参数，并截断至有界长度。 */
function sanitizeWecomErrorDetail(raw: string, secrets: readonly string[]): string | undefined {
  let text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  for (const secret of secrets) {
    if (secret && secret.length >= 3) {
      text = text.split(secret).join('[REDACTED]')
    }
  }
  text = text
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/(\b(?:secret|token|password|authorization|access_token|aeskey)\s*[=:]\s*)([^\s,;)'"&]+)/gi, '$1[REDACTED]')
  if (text.length > MAX_ERROR_DETAIL_LENGTH) {
    text = `${text.slice(0, MAX_ERROR_DETAIL_LENGTH - 1)}…`
  }
  return text || undefined
}
