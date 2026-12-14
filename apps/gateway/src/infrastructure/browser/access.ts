import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type {
  BrowserControlOwner, BrowserReleaseInput, BrowserStreamMode,
  BrowserStreamTicket, BrowserStreamTicketInput, BrowserTakeoverInput, BrowserTakeoverResult,
  GatewayHttpErrorName,
} from '@keiko/protocol/gateway'

const TICKET_TTL_MS = 30_000
const RECONNECT_GRACE_MS = 10_000
const MAX_TICKETS = 64
const MAX_STREAMS = 8
const MAX_QUEUED_INPUTS = 24

/** 从受信认证入口构造；authenticationId 绑定当前凭据，permits 必须重新校验权限与有效期。 */
export interface BrowserAccessActor {
  readonly userId: string
  readonly label: string
  readonly authenticationId: string
  readonly permits: (mode: BrowserStreamMode) => boolean
}

/** 已接入的流身份；模式和连接 ID 由服务端决定，不接受客户端自报。 */
export interface BrowserStreamHandle {
  readonly id: string
  readonly mode: BrowserStreamMode
}

/** 媒体信令连接句柄；mode 由服务端从归属流推导，用于决定是否允许通过 WebRTC input 通道同步视口。 */
export interface BrowserSignalingHandle {
  readonly mode: BrowserStreamMode
  readonly release: () => void
}

/** 可合并高频输入描述符；用于队尾合并连续 wheel 累加或 pointer(move) 覆盖。 */
export interface BrowserInputCoalesce<P = unknown> {
  /** 同键且相邻的队尾待执行项才允许合并（应含 pageEpoch 与修饰键等边界）。 */
  readonly key: string
  /** 队列满时允许被离散事件淘汰（仅用于 pointer move，防止阻塞 down/up/key）。 */
  readonly droppable?: boolean
  readonly payload: P
  readonly merge: (previous: P, next: P) => P
  readonly run: (payload: P) => Promise<void>
}

interface QueuedInput {
  readonly streamId: string
  execute: () => Promise<unknown>
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  readonly promise: Promise<unknown>
  readonly droppable: boolean
  coalesce?: {
    readonly key: string
    payload: unknown
    readonly merge: (previous: unknown, next: unknown) => unknown
    readonly run: (payload: unknown) => Promise<void>
  }
}

interface Lease {
  readonly actor: BrowserAccessActor
  readonly clientId: string
  readonly epoch: number
  readonly acquiredAt: string
  streamId: string | null
}

interface Ticket {
  readonly streamId?: string
  readonly actor: BrowserAccessActor
  readonly input: BrowserStreamTicketInput
  readonly origin: string
  readonly expiresAt: number
}

interface Stream extends BrowserStreamHandle {
  readonly clientId: string
  readonly origin: string
  closeMedia?: () => void
  readonly actor: BrowserAccessActor
  readonly close: () => void
}

/** 以当前 Bearer 凭据定位该登录持有的画面连接与租约。 */
export function browserAuthenticationId(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function hasAccess(actor: BrowserAccessActor, mode: BrowserStreamMode): boolean {
  try { return actor.permits(mode) } catch { return false }
}

/** 固定业务错误不携带凭据、页面地址或输入内容。 */
export class BrowserAccessError extends Error {
  readonly code: GatewayHttpErrorName

  constructor(code: GatewayHttpErrorName) {
    super(code)
    this.code = code
  }
}

/** 实例内的租约、一次性票据和写入屏障；调试命令、Origin 白名单与传输由调用方负责。 */
export class BrowserAccess {
  private readonly tickets = new Map<string, Ticket>()
  private readonly streams = new Map<string, Stream>()
  private generation = 0
  private running = false
  private epoch: number
  private lease: Lease | undefined
  private leaseTimer: ReturnType<typeof setTimeout> | undefined
  private transfer?: { readonly actor: BrowserAccessActor; revoked: boolean }
  private readonly pendingInputs: QueuedInput[] = []
  private inputWorker: Promise<void> | undefined
  private activeInputCount = 0
  private dialogInput: Promise<void> | undefined
  private inputDrain: Promise<void> | undefined
  private readonly onChange: () => void
  private readonly settleInput: (pending: Promise<void>) => Promise<void>

  constructor(onChange: () => void, settleInput: (pending: Promise<void>) => Promise<void> = pending => pending, previousEpoch = 0) {
    this.onChange = onChange
    this.settleInput = settleInput
    this.epoch = previousEpoch
  }

  /** 新进程准备就绪后启用；调用方须在上一代 deactivate 已收口后调用。 */
  activate(): void {
    if (this.running) return
    this.generation++
    this.running = true
  }

  /** 立即关闭准入、票据和连接；等在途命令收口后才允许调用方启动下一代。 */
  async deactivate(): Promise<void> {
    this.running = false
    this.tickets.clear()
    this.revokeLease()
    for (const id of this.streams.keys()) this.dropStream(id)
    this.onChange()
    await this.drainInput()
  }

  get owner(): BrowserControlOwner {
    const lease = this.lease
    return lease
      ? { kind: 'user', epoch: lease.epoch, userId: lease.actor.userId, label: lease.actor.label, acquiredAt: lease.acquiredAt }
      : { kind: 'idle', epoch: this.epoch }
  }

  get viewerCount(): number { return this.streams.size }

  /** 同一登录凭据和页面幂等接管；抢占先关闭旧写连接，再等已分发命令收口。 */
  async takeover(actor: BrowserAccessActor, input: BrowserTakeoverInput): Promise<BrowserTakeoverResult> {
    this.requireAccess(actor, 'control')
    const generation = this.generation
    this.sweep()
    if (this.transfer) throw new BrowserAccessError('BROWSER_BUSY')
    if (this.lease && this.ownsLease(actor, input.clientId)) return { leaseEpoch: this.lease.epoch }
    if (this.lease && input.force !== true) throw new BrowserAccessError('BROWSER_BUSY')
    const transfer = { actor, revoked: false }
    this.transfer = transfer
    try {
      this.revokeLease()
      await this.drainInput()
      if (generation !== this.generation) throw new BrowserAccessError('BROWSER_NOT_RUNNING')
      if (transfer.revoked) throw new BrowserAccessError('PERMISSION_DENIED')
      this.requireAccess(actor, 'control')
      this.lease = { actor, clientId: input.clientId, epoch: ++this.epoch, acquiredAt: new Date().toISOString(), streamId: null }
      this.setLeaseTimer()
      this.onChange()
      return { leaseEpoch: this.epoch }
    } finally {
      this.transfer = undefined
    }
  }

  /** 迟到的释放只能作用于持有者及其原始租约代际。 */
  release(actor: BrowserAccessActor, input: BrowserReleaseInput): void {
    this.requireAccess(actor, 'control')
    if (!this.ownsLease(actor, input.clientId, input.leaseEpoch)) throw new BrowserAccessError('BROWSER_TAKEOVER_REQUIRED')
    this.revokeLease()
  }

  /** Origin 必须由认证传输按白名单判定；票据只存内存，不携带长期凭据。 */
  issue(actor: BrowserAccessActor, input: BrowserStreamTicketInput, origin: string): BrowserStreamTicket {
    this.requireAccess(actor, input.mode)
    if (!origin) throw new BrowserAccessError('FORBIDDEN_CORS')
    if (input.mode === 'control' && !this.ownsLease(actor, input.clientId, input.leaseEpoch)) {
      throw new BrowserAccessError('BROWSER_TAKEOVER_REQUIRED')
    }
    // 信令不另占观看名额，票据绑定签发当时的原连接，不能复用于重连后的同名页面。
    let streamId: string | undefined
    if (input.purpose === 'signaling') {
      const owner = [...this.streams.values()].reverse().find(stream =>
        stream.clientId === input.clientId && stream.origin === origin &&
        stream.actor.authenticationId === actor.authenticationId && stream.actor.userId === actor.userId)
      if (!owner || !hasAccess(owner.actor, owner.mode)) throw new BrowserAccessError('BROWSER_STREAM_TICKET_INVALID')
      streamId = owner.id
    }
    const now = Date.now()
    for (const [value, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(value)
    if (this.tickets.size >= MAX_TICKETS) throw new BrowserAccessError('BROWSER_STREAM_LIMIT')
    const ticket = randomBytes(32).toString('base64url')
    const expiresAt = now + TICKET_TTL_MS
    this.tickets.set(ticket, { streamId, actor, input: { ...input }, origin, expiresAt })
    return { ticket, purpose: input.purpose, mode: input.mode, codec: 'h264', expiresAt: new Date(expiresAt).toISOString() }
  }

  private consume(value: string, origin: string): Ticket {
    const ticket = this.tickets.get(value)
    this.tickets.delete(value)
    if (!this.running || !ticket || ticket.expiresAt <= Date.now() || ticket.origin !== origin || !hasAccess(ticket.actor, ticket.input.mode)) {
      throw new BrowserAccessError('BROWSER_STREAM_TICKET_INVALID')
    }
    return ticket
  }

  /** 两种升级入口只消费对应票据，失败后同样不可重放。 */
  connect(value: string, origin: string, close: () => void): BrowserStreamHandle {
    const ticket = this.consume(value, origin)
    if (ticket.input.purpose !== 'stream') throw new BrowserAccessError('BROWSER_STREAM_TICKET_INVALID')
    const mode = ticket.input.mode
    if (mode === 'control') {
      if (ticket.input.mode !== 'control' || !this.ownsLease(ticket.actor, ticket.input.clientId, ticket.input.leaseEpoch)) {
        throw new BrowserAccessError('BROWSER_STREAM_TICKET_INVALID')
      }
      if (this.lease?.streamId) throw new BrowserAccessError('BROWSER_BUSY')
    }
    if (this.streams.size >= MAX_STREAMS) throw new BrowserAccessError('BROWSER_STREAM_LIMIT')
    const id = randomUUID()
    this.streams.set(id, { id, mode, actor: ticket.actor, close, origin, clientId: ticket.input.clientId })
    if (mode === 'control' && this.lease) {
      this.lease.streamId = id
      this.clearLeaseTimer()
    }
    this.onChange()
    return { id, mode }
  }

  /** 观看和接管均只附加一个媒体连接，返回由归属流推导的模式与清理回调；迟到的断开回调不能清理新连接。 */
  connectSignaling(value: string, origin: string, close: () => void): BrowserSignalingHandle {
    const ticket = this.consume(value, origin)
    const stream = ticket.streamId && this.streams.get(ticket.streamId)
    if (!stream || !hasAccess(stream.actor, stream.mode)) throw new BrowserAccessError('BROWSER_STREAM_TICKET_INVALID')
    if (stream.closeMedia) throw new BrowserAccessError('BROWSER_BUSY')
    stream.closeMedia = close
    return {
      mode: stream.mode,
      release: () => { if (stream.closeMedia === close) delete stream.closeMedia },
    }
  }

  /** 不可展示页面时单独回收媒体授权，保留 Keiko 的页面操作和对话框回复。 */
  suspendMedia(): void {
    for (const stream of this.streams.values()) this.closeMedia(stream)
  }

  private closeMedia(stream: Stream): void {
    for (const [value, ticket] of this.tickets) if (ticket.streamId === stream.id) this.tickets.delete(value)
    const close = stream.closeMedia
    delete stream.closeMedia
    try { close?.() } catch { /* 继续回收其他连接。 */ }
  }

  /** 断线后给原页面短暂重连时间；只有仍持有该连接的租约会受影响。 */
  disconnect(id: string): void {
    const stream = this.streams.get(id)
    if (!stream || !this.streams.delete(id)) return
    this.closeMedia(stream)
    if (this.lease?.streamId === id) {
      this.lease.streamId = null
      this.setLeaseTimer()
    }
    this.onChange()
  }

  /** 退出登录时撤销该凭据已签发的票据、画面连接和在途接管。 */
  disconnectAuthentication(authenticationId: string): void {
    if (this.transfer?.actor.authenticationId === authenticationId) this.transfer.revoked = true
    for (const [value, ticket] of this.tickets) {
      if (ticket.actor.authenticationId === authenticationId) this.tickets.delete(value)
    }
    if (this.lease?.actor.authenticationId === authenticationId) this.revokeLease()
    let changed = false
    for (const [id, stream] of this.streams) {
      if (stream.actor.authenticationId !== authenticationId) continue
      this.dropStream(id)
      changed = true
    }
    if (changed) this.onChange()
  }

  /** 由流心跳及状态广播定期触发，清理权限失效的观察者和控制者。 */
  sweep(): void {
    if (this.lease && !hasAccess(this.lease.actor, 'control')) this.revokeLease()
    for (const [id, stream] of this.streams) {
      if (!hasAccess(stream.actor, stream.mode)) {
        if (this.lease?.streamId === id) this.revokeLease()
        else { this.dropStream(id); this.onChange() }
      }
    }
  }

  /** 输入有界、串行；真正分发前再次检查连接和权限。动作内须同步校验页面代际再发送命令。 */
  async dispatch<T>(streamId: string, execute: () => Promise<T>): Promise<T> {
    this.requireWriter(streamId)
    this.ensureInputCapacity(false)
    return this.enqueueInput(streamId, execute, false) as Promise<T>
  }

  /**
   * 投递可与队尾合并的高频输入（如连续 wheel 累加或 pointer move 覆盖），避免串行队列积压并保护离散事件。
   */
  async dispatchCoalesced<P>(streamId: string, spec: BrowserInputCoalesce<P>): Promise<void> {
    this.requireWriter(streamId)
    const tail = this.pendingInputs.at(-1)
    if (tail?.coalesce && tail.streamId === streamId && tail.coalesce.key === spec.key) {
      const merged = tail.coalesce.merge(tail.coalesce.payload, spec.payload)
      tail.coalesce.payload = merged
      tail.execute = () => tail.coalesce!.run(tail.coalesce!.payload)
      await tail.promise
      return
    }
    const droppable = Boolean(spec.droppable)
    this.ensureInputCapacity(droppable)
    const coalesce = {
      key: spec.key,
      payload: spec.payload as unknown,
      merge: spec.merge as (previous: unknown, next: unknown) => unknown,
      run: spec.run as (payload: unknown) => Promise<void>,
    }
    await this.enqueueInput(streamId, () => coalesce.run(coalesce.payload), droppable, coalesce)
  }

  /** 对话框会阻塞触发它的输入命令。保留一个同样受租约校验的回复位置，由调用方限定在当前对话框。 */
  async respondToDialog<T>(streamId: string, execute: () => Promise<T>): Promise<T> {
    this.requireWriter(streamId)
    if (this.dialogInput) throw new BrowserAccessError('BROWSER_BUSY')
    const result = Promise.resolve().then(() => {
      this.requireWriter(streamId)
      return execute()
    })
    const done = () => { this.dialogInput = undefined }
    this.dialogInput = result.then(done, done)
    return result
  }

  private ensureInputCapacity(incomingDroppable: boolean): void {
    if (this.activeInputCount + this.pendingInputs.length < MAX_QUEUED_INPUTS) return
    if (!incomingDroppable) {
      const droppableIndex = this.pendingInputs.findIndex(item => item.droppable)
      if (droppableIndex >= 0) {
        const [evicted] = this.pendingInputs.splice(droppableIndex, 1)
        // 被离散事件挤出的旧 pointer(move) 静默完成，避免向客户端回发误导性错误。
        evicted?.resolve(undefined)
        return
      }
    }
    throw new BrowserAccessError('BROWSER_BUSY')
  }

  private enqueueInput(
    streamId: string,
    execute: () => Promise<unknown>,
    droppable: boolean,
    coalesce?: QueuedInput['coalesce'],
  ): Promise<unknown> {
    let resolve!: (value: unknown) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res
      reject = rej
    })
    const entry: QueuedInput = {
      streamId,
      execute,
      resolve,
      reject,
      promise,
      droppable,
      coalesce,
    }
    this.pendingInputs.push(entry)
    this.startInputWorker()
    return promise
  }

  private startInputWorker(): void {
    if (this.inputWorker) return
    this.inputWorker = Promise.resolve().then(async () => {
      try {
        while (this.pendingInputs.length > 0) {
          const entry = this.pendingInputs.shift()!
          this.activeInputCount++
          try {
            this.requireWriter(entry.streamId)
            const value = await entry.execute()
            entry.resolve(value)
          } catch (error) {
            entry.reject(error)
          } finally {
            this.activeInputCount--
          }
        }
      } finally {
        this.inputWorker = undefined
        if (this.pendingInputs.length > 0) this.startInputWorker()
      }
    })
  }

  private drainInput(): Promise<void> {
    return this.inputDrain ??= this.settleDispatchedInput().finally(() => { this.inputDrain = undefined })
  }

  private async settleDispatchedInput(): Promise<void> {
    await this.dialogInput
    while (this.inputWorker) {
      await this.settleInput(this.inputWorker)
    }
  }

  private requireAccess(actor: BrowserAccessActor, mode: BrowserStreamMode): void {
    if (!hasAccess(actor, mode)) throw new BrowserAccessError('PERMISSION_DENIED')
    if (!this.running) throw new BrowserAccessError('BROWSER_NOT_RUNNING')
  }

  private requireWriter(streamId: string): void {
    const stream = this.streams.get(streamId)
    if (!this.running || this.transfer || stream?.mode !== 'control' || this.lease?.streamId !== streamId) {
      throw new BrowserAccessError('BROWSER_TAKEOVER_REQUIRED')
    }
    if (!hasAccess(stream.actor, 'control')) {
      this.revokeLease()
      throw new BrowserAccessError('PERMISSION_DENIED')
    }
  }

  private ownsLease(actor: BrowserAccessActor, clientId: string, epoch?: number): boolean {
    const lease = this.lease
    return lease !== undefined && lease.clientId === clientId && lease.actor.userId === actor.userId &&
      lease.actor.authenticationId === actor.authenticationId && (epoch === undefined || lease.epoch === epoch)
  }

  private clearLeaseTimer(): void {
    clearTimeout(this.leaseTimer)
    this.leaseTimer = undefined
  }

  private setLeaseTimer(): void {
    this.clearLeaseTimer()
    this.leaseTimer = setTimeout(() => this.revokeLease(), RECONNECT_GRACE_MS)
    this.leaseTimer.unref()
  }

  private revokeLease(): void {
    const lease = this.lease
    if (!lease) return
    this.lease = undefined
    this.epoch++
    this.clearLeaseTimer()
    for (const [value, ticket] of this.tickets) if (ticket.input.mode === 'control') this.tickets.delete(value)
    if (lease.streamId) this.dropStream(lease.streamId)
    this.onChange()
  }

  private dropStream(id: string): void {
    const stream = this.streams.get(id)
    if (!stream) return
    this.streams.delete(id)
    this.closeMedia(stream)
    try { stream.close() } catch { /* 传输收尾错误不阻塞撤权或其他连接回收。 */ }
  }
}
