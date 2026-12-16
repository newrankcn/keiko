import type { Readable, Writable } from 'node:stream'

// 单条接收 JSON 正文的 UTF-8 字节上限，不含 NUL 分隔符。
const CDP_MAX_REPLY_BYTES = 32 * 1024 * 1024
const CDP_MAX_ENVELOPE_BYTES = 16 * 1024
const CDP_MAX_PENDING = 32
const CDP_MAX_EXPIRED_SOFT_PER_SESSION = 4
const CDP_MAX_EXPIRED_SOFT_TOTAL = 64
const CDP_MAX_EXPIRED_SESSION_PER_SESSION = 16
const CDP_MAX_EXPIRED_SESSION_TOTAL = 64
const CDP_EXPIRED_DETACHED_GRACE_MS = 30_000
// 单条发送正文与待写总量分别限额，待写量包含 NUL 分隔符。
const CDP_MAX_WRITE_BYTES = 256 * 1024
const CDP_MAX_QUEUED_WRITE_BYTES = 1024 * 1024
const CDP_COMMAND_TIMEOUT_MS = 8_000
const CDP_HEALTH_PROBE_TIMEOUT_MS = 3_000

const DISPATCH_FAILURE_STAGES = new Set([
  'invalid-message', 'invalid-session-id', 'unknown-command-id',
  'invalid-expired-reply', 'invalid-reply', 'invalid-event',
])

const DIALOG_BLOCKED_COMMANDS = new Set([
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText',
  'Page.navigate', 'Page.navigateToHistoryEntry', 'Page.reload',
])

// 只识别切换文档时已知的求值错误；不把 Chrome 的原始诊断内容带出管道。
const UNAVAILABLE_CONTEXT_ERRORS = new Set([
  'Cannot find default execution context', 'Cannot find context with specified id',
  'Execution context was destroyed.', 'Inspected target navigated or closed',
])

/** Chrome 拒绝命令时只保留协议错误编号，丢弃可能包含页面数据的原文。 */
export class BrowserCdpCommandError extends Error {
  readonly cdpCode: number | undefined

  constructor(code: unknown) {
    super('Chrome 拒绝了调试命令')
    this.cdpCode = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined
  }
}

/** 当前文档尚无可用执行上下文。仅由调用方决定能否重试无副作用的读取。 */
export class BrowserCdpContextUnavailableError extends BrowserCdpCommandError {
  constructor() { super(-32000) }
}

/** Chrome/Edge 调试通道发来的事件；通过 sessionId 区分扁平化页面目标。 */
export interface BrowserCdpEvent {
  readonly method: string
  readonly sessionId: string | undefined
  readonly params: Readonly<Record<string, unknown>> | undefined
}

export interface BrowserCdpSendOptions {
  readonly timeoutMs?: number
  /**
   * 仅用于无副作用的旁路只读探测（如光标样式、选区读取与后台导航元数据同步）。
   * 为 true 时，单次超时仅拒绝本次调用并静默吸收迟到响应，不熔断整条调试管道。
   */
  readonly softTimeout?: boolean
}

/** 私有管道的 CDP 传输契约；上层页面会话不关心底层 I/O 细节。 */
export interface BrowserCdpTransport {
  readonly signal: AbortSignal
  /** 仅包含安全的结构化断连诊断（阶段、方法名、超时或系统错误码），不含页面地址或用户输入。 */
  readonly failureDetail?: Readonly<Record<string, unknown>>
  send<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
    options?: BrowserCdpSendOptions,
  ): Promise<T>
  subscribe(listener: (event: BrowserCdpEvent) => void): () => void
  settlePageInput(pendingInput: Promise<void>): Promise<void>
  close(): void
}

interface PendingCommand {
  readonly method: string
  readonly sessionId: string | undefined
  readonly canOpenDialog: boolean
  readonly softTimeout: boolean
  readonly timeoutMs: number
  timer: ReturnType<typeof setTimeout> | undefined
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

interface ExpiredSessionCommand {
  readonly sessionId: string
  detachedAt: number | undefined
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 超大记录将顶层对象与数组字段的正文压缩为空容器，保留路由信息。
 * 按字节维护字符串转义与嵌套深度，支持任意分块及字段顺序。正文不解析、不分发，信封仍受独立大小上限约束。
 */
class CdpMessageEnvelope {
  private readonly buffer = Buffer.allocUnsafe(CDP_MAX_ENVELOPE_BYTES)
  private length = 0
  private depth = 0
  private quoted = false
  private escaped = false

  /** 追加不含 NUL 的记录片段。信封超限时抛出异常，由传输关闭管道。 */
  append(chunk: Buffer): void {
    for (const byte of chunk) {
      if (this.quoted) {
        if (this.depth <= 1) this.copy(byte)
        if (this.escaped) this.escaped = false
        else if (byte === 0x5c) this.escaped = true
        else if (byte === 0x22) this.quoted = false
        continue
      }
      if (byte === 0x22) this.quoted = true
      if (byte === 0x7b || byte === 0x5b) {
        if (this.depth <= 1) this.copy(byte)
        this.depth++
        continue
      }
      if (byte === 0x7d || byte === 0x5d) this.depth--
      if (this.depth <= 1) this.copy(byte)
    }
  }

  /** 完整记录结束后解析信封，路由结构不完整时抛出异常。 */
  parse(): unknown {
    if (this.quoted || this.depth !== 0) throw new Error('invalid-message')
    return JSON.parse(this.buffer.toString('utf8', 0, this.length)) as unknown
  }

  private copy(byte: number): void {
    if (this.length >= this.buffer.length) throw new Error('invalid-message')
    this.buffer[this.length++] = byte
  }
}

/**
 * 连接仅由 Gateway 持有的浏览器私有调试管道。
 * 读写为 NUL 分隔的 UTF-8 JSON，不开放 TCP 监听；统一处理并发上限、网页对话框阻塞超时暂停、单页命令超时探活隔离、-32001 解绑容错与熔断关闭。
 * 超大响应仅拒绝对应命令，超大事件丢弃。持续读取至记录边界，保持后续消息可用。
 */
export class BrowserCdpPipe implements BrowserCdpTransport {
  private readonly writePipe: Writable
  private readonly readPipe: Readable
  private readonly pending = new Map<number, PendingCommand>()
  private readonly expiredSoftCommands = new Map<number, string | undefined>()
  private readonly expiredSessionCommands = new Map<number, ExpiredSessionCommand>()
  private readonly listeners = new Set<(event: BrowserCdpEvent) => void>()
  private readonly transportClosed = new AbortController()
  private healthProbe: Promise<void> | undefined
  private scratch = Buffer.alloc(0)
  private scratchLength = 0
  private oversizedEnvelope: CdpMessageEnvelope | undefined
  private nextId = 0
  private failure: Error | undefined
  private failureContext: Readonly<Record<string, unknown>> | undefined

  constructor(writePipe: Writable, readPipe: Readable) {
    this.writePipe = writePipe
    this.readPipe = readPipe
    readPipe.on('data', (chunk: unknown) => this.receive(chunk))
    for (const [streamName, stream] of [['read', readPipe], ['write', writePipe]] as const) {
      stream.on('error', (error: Error) => {
        const code = (error as NodeJS.ErrnoException).code
        this.fail('Chrome 调试管道读写失败', {
          stage: 'stream-error',
          stream: streamName,
          ...(code ? { code } : {}),
        })
      })
      stream.once('close', () => this.fail('Chrome 调试管道已关闭', { stage: 'stream-close', stream: streamName }))
    }
    readPipe.once('end', () => this.fail('Chrome 调试管道已关闭', { stage: 'stream-end', stream: 'read' }))
  }

  /** 管道失效或关闭时触发，用于立即撤销该浏览器的画面与控制入口。 */
  get signal(): AbortSignal { return this.transportClosed.signal }

  /** 返回首次触发熔断或关闭时的脱敏结构化上下文，供宿主记录排查日志。 */
  get failureDetail(): Readonly<Record<string, unknown>> | undefined { return this.failureContext }

  /**
   * 发送内部 CDP 命令，发送正文与待写字节分别限额，超限仅拒绝本次调用。
   * - 阻塞于网页对话框的输入暂缓超时；
   * - 旁路只读探测启用软超时；
   * - 带 `sessionId` 的页面级命令超时后仅拒绝本次调用并异步探活 Browser 进程，确认进程失联时才熔断；
   * - 无 `sessionId` 的 Browser 进程级命令超时后直接熔断整条传输。
   */
  async send<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
    options?: BrowserCdpSendOptions,
  ): Promise<T> {
    if (this.failure) throw this.failure
    const softTimeout = options?.softTimeout === true
    if (softTimeout && this.isSoftBacklogged(sessionId)) {
      throw new Error('Chrome 旁路调试命令积压')
    }
    if (!softTimeout && sessionId !== undefined && this.isSessionBacklogged(sessionId)) {
      throw new Error('Chrome 页面调试命令积压')
    }
    const timeoutMs = options?.timeoutMs ?? CDP_COMMAND_TIMEOUT_MS
    return this.dispatchCommand<T>(method, params, sessionId, { timeoutMs, softTimeout })
  }

  private dispatchCommand<T = unknown>(
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
    sessionId: string | undefined,
    options: {
      readonly timeoutMs: number
      readonly softTimeout: boolean
      readonly reserveSlot?: boolean
      readonly failureDetail?: Readonly<Record<string, unknown>>
    },
  ): Promise<T> {
    if (this.failure) return Promise.reject(this.failure)
    if (!options.reserveSlot && this.pending.size >= CDP_MAX_PENDING) {
      return Promise.reject(new Error('Chrome 调试命令积压或超出大小上限'))
    }
    const id = ++this.nextId
    const payload = JSON.stringify({ id, method, params, sessionId })
    const buffer = Buffer.from(payload + '\0')
    if (Buffer.byteLength(payload) > CDP_MAX_WRITE_BYTES || this.writePipe.writableLength + buffer.length > CDP_MAX_QUEUED_WRITE_BYTES) {
      return Promise.reject(new Error('Chrome 调试命令积压或超出大小上限'))
    }
    const { timeoutMs, softTimeout } = options
    return new Promise<unknown>((resolve, reject) => {
      const command: PendingCommand = {
        method,
        sessionId,
        canOpenDialog: !softTimeout && DIALOG_BLOCKED_COMMANDS.has(method),
        softTimeout,
        timeoutMs,
        timer: softTimeout
          ? this.softCommandTimer(id, timeoutMs)
          : sessionId !== undefined
            ? this.sessionCommandTimer(id, timeoutMs)
            : this.commandTimer(timeoutMs, method, options.failureDetail),
        resolve,
        reject,
      }
      this.pending.set(id, command)
      try {
        this.writePipe.write(buffer, (error) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code
            this.fail('Chrome 调试管道写入失败', { stage: 'write-error', ...(code ? { code } : {}) })
          }
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        this.fail('Chrome 调试管道写入失败', { stage: 'write-throw', ...(code ? { code } : {}) })
      }
    }) as Promise<T>
  }

  /** 订阅 CDP 事件并返回取消订阅函数；命令响应始终按 id 路由给对应调用方。 */
  subscribe(listener: (event: BrowserCdpEvent) => void): () => void {
    if (this.failure) throw this.failure
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 接管解除后等待已发送的输入。仅取消仍阻塞命令的网页对话框，超时关闭传输。 */
  async settlePageInput(pendingInput: Promise<void>): Promise<void> {
    if (this.failure) {
      await pendingInput
      throw this.failure
    }
    const dismissing = new Set<string>()
    const responses = new Set<Promise<void>>()
    const dismiss = (sessionId: string) => {
      if (dismissing.has(sessionId) || !this.isWaitingForDialog(sessionId)) return
      dismissing.add(sessionId)
      const response = this.send('Page.handleJavaScriptDialog', { accept: false }, sessionId).then(() => undefined, () => {
        if (this.isWaitingForDialog(sessionId)) {
          this.fail('无法取消阻塞输入的网页对话框', { stage: 'dialog-dismiss-failed' })
        }
      })
      responses.add(response)
      void response.then(() => { responses.delete(response) })
    }
    const unsubscribe = this.subscribe(({ method, sessionId }) => {
      if (!sessionId) return
      if (method === 'Page.javascriptDialogOpening') dismiss(sessionId)
      if (method === 'Page.javascriptDialogClosed') dismissing.delete(sessionId)
    })
    const deadline = this.commandTimer(CDP_COMMAND_TIMEOUT_MS, 'settlePageInput')
    try {
      for (const command of this.pending.values()) if (command.sessionId) dismiss(command.sessionId)
      await pendingInput
      await Promise.all(responses)
    } finally {
      clearTimeout(deadline)
      unsubscribe()
    }
    if (this.failure) throw this.failure
  }

  /** 主动关闭传输并拒绝未完成命令。可在浏览器退出或断开后重复调用。 */
  close(): void {
    this.fail('Chrome 调试管道已关闭', { stage: 'closed' })
  }

  /** 跨块记录按倍数扩容。超出正文上限后仅收集有界信封，直到 NUL 边界再隔离该消息。 */
  private receive(chunk: unknown): void {
    if (this.failure) return
    if (!Buffer.isBuffer(chunk)) return this.fail('Chrome 调试管道格式无效', { stage: 'non-buffer-chunk' })
    let offset = 0
    try {
      while (offset < chunk.length && !this.failure) {
        const delimiter = chunk.indexOf(0, offset)
        const part = chunk.subarray(offset, delimiter === -1 ? chunk.length : delimiter)
        const length = this.scratchLength + part.length
        if (this.oversizedEnvelope || length > CDP_MAX_REPLY_BYTES) {
          if (!this.oversizedEnvelope) {
            this.oversizedEnvelope = new CdpMessageEnvelope()
            this.oversizedEnvelope.append(this.scratch.subarray(0, this.scratchLength))
            this.scratch = Buffer.alloc(0)
            this.scratchLength = 0
          }
          this.oversizedEnvelope.append(part)
          if (delimiter === -1) return
          const envelope = this.oversizedEnvelope.parse()
          this.oversizedEnvelope = undefined
          this.dispatch(envelope, true)
        } else if (delimiter !== -1 && this.scratchLength === 0) {
          this.dispatch(JSON.parse(part.toString('utf8')) as unknown)
        } else {
          if (length > this.scratch.length) {
            const next = Buffer.allocUnsafe(Math.min(CDP_MAX_REPLY_BYTES, Math.max(length, this.scratch.length * 2)))
            this.scratch.copy(next, 0, 0, this.scratchLength)
            this.scratch = next
          }
          part.copy(this.scratch, this.scratchLength)
          this.scratchLength = length
          if (delimiter === -1) return
          const message: unknown = JSON.parse(this.scratch.toString('utf8', 0, length))
          this.scratchLength = 0
          this.dispatch(message)
        }
        offset = delimiter + 1
      }
    } catch (error) {
      const stage = error instanceof Error && DISPATCH_FAILURE_STAGES.has(error.message)
        ? error.message
        : error instanceof SyntaxError
          ? 'json-parse'
          : 'listener-error'
      this.fail('Chrome 调试管道消息无效', { stage })
    }
  }

  private dispatch(message: unknown, oversized = false): void {
    if (!object(message)) throw new Error('invalid-message')
    const { id, error, result, method, sessionId, params } = message
    if (sessionId !== undefined && typeof sessionId !== 'string') throw new Error('invalid-session-id')
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && method === undefined) {
      const command = this.pending.get(id)
      if (!command) {
        let expectedSessionId: string | undefined
        let fromSoft = false
        if (this.expiredSoftCommands.has(id)) {
          expectedSessionId = this.expiredSoftCommands.get(id)
          fromSoft = true
        } else {
          const expiredSession = this.expiredSessionCommands.get(id)
          if (!expiredSession) throw new Error('unknown-command-id')
          expectedSessionId = expiredSession.sessionId
        }
        // 超大错误的正文已丢弃。缺失 sessionId 时仅按已知 id 吸收，不分发错误内容。
        const isDetachedSessionError = expectedSessionId !== undefined && sessionId === undefined &&
          object(error) && result === undefined && (error.code === -32001 || oversized)
        if ((expectedSessionId !== sessionId && !isDetachedSessionError) ||
            (error === undefined ? !object(result) : !object(error) || result !== undefined)) {
          throw new Error('invalid-expired-reply')
        }
        if (fromSoft) this.expiredSoftCommands.delete(id)
        else this.expiredSessionCommands.delete(id)
        return
      }
      // 超大错误缺失 sessionId 时仍只拒绝已知命令，任何错误正文均不交给调用方。
      const isDetachedSessionError = command.sessionId !== undefined && sessionId === undefined &&
        object(error) && result === undefined && (error.code === -32001 || oversized)
      if ((command.sessionId !== sessionId && !isDetachedSessionError) ||
          (error === undefined ? !object(result) : !object(error) || result !== undefined)) {
        throw new Error('invalid-reply')
      }
      this.pending.delete(id)
      clearTimeout(command.timer)
      // 不传播浏览器诊断原文，避免错误日志包含页面地址或用户输入。
      if (oversized) command.reject(new Error('Chrome 调试命令响应超出大小上限'))
      else if (command.method === 'Runtime.evaluate' && object(error) && error.code === -32000
        && typeof error.message === 'string' && UNAVAILABLE_CONTEXT_ERRORS.has(error.message)) {
        command.reject(new BrowserCdpContextUnavailableError())
      } else if (object(error)) command.reject(new BrowserCdpCommandError(error.code))
      else command.resolve(result)
      return
    }
    if (id !== undefined || typeof method !== 'string' || (params !== undefined && !object(params))) {
      throw new Error('invalid-event')
    }
    if (oversized) return
    const event = { method, sessionId, params }
    this.markDetachedExpiredSessions(event)
    this.updateDialogTimeouts(event)
    for (const listener of [...this.listeners]) listener(event)
  }

  private fail(message: string, detail?: Readonly<Record<string, unknown>>): void {
    if (this.failure) return
    const error = this.failure = new Error(message)
    this.failureContext = detail
    for (const command of this.pending.values()) {
      clearTimeout(command.timer)
      command.reject(error)
    }
    this.pending.clear()
    this.expiredSoftCommands.clear()
    this.expiredSessionCommands.clear()
    this.healthProbe = undefined
    this.listeners.clear()
    this.scratch = Buffer.alloc(0)
    this.scratchLength = 0
    this.oversizedEnvelope = undefined
    this.writePipe.destroy()
    this.readPipe.destroy()
    this.transportClosed.abort(error)
  }

  private isSoftBacklogged(sessionId: string | undefined): boolean {
    if (this.expiredSoftCommands.size >= CDP_MAX_EXPIRED_SOFT_TOTAL) return true
    let forSession = 0
    for (const targetSession of this.expiredSoftCommands.values()) {
      if (targetSession === sessionId && ++forSession >= CDP_MAX_EXPIRED_SOFT_PER_SESSION) return true
    }
    return false
  }

  private isSessionBacklogged(sessionId: string): boolean {
    this.pruneDetachedExpiredSessions()
    let forSession = 0
    for (const entry of this.expiredSessionCommands.values()) {
      if (entry.sessionId === sessionId && ++forSession >= CDP_MAX_EXPIRED_SESSION_PER_SESSION) return true
    }
    return false
  }

  private pruneDetachedExpiredSessions(): void {
    if (this.expiredSessionCommands.size === 0) return
    const now = performance.now()
    for (const [id, entry] of this.expiredSessionCommands) {
      if (entry.detachedAt !== undefined && now - entry.detachedAt >= CDP_EXPIRED_DETACHED_GRACE_MS) {
        this.expiredSessionCommands.delete(id)
      }
    }
  }

  private markDetachedExpiredSessions(event: BrowserCdpEvent): void {
    if (event.method !== 'Target.detachedFromTarget') return
    const sessionId = event.params?.sessionId
    if (typeof sessionId !== 'string') return
    const now = performance.now()
    for (const entry of this.expiredSessionCommands.values()) {
      if (entry.sessionId === sessionId && entry.detachedAt === undefined) {
        entry.detachedAt = now
      }
    }
  }

  private softCommandTimer(id: number, timeoutMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const command = this.pending.get(id)
      if (!command || !command.softTimeout) return
      this.pending.delete(id)
      clearTimeout(command.timer)
      this.expiredSoftCommands.set(id, command.sessionId)
      command.reject(new Error('Chrome 旁路调试命令超时'))
    }, timeoutMs)
    timer.unref()
    return timer
  }

  /**
   * 页面级命令超时后仅拒绝本次调用并登记迟到吸收，再向 Browser 进程发起去重探活；
   * 仅当全局未回收超时命令溢出或探活失败时才熔断整条管道。
   */
  private sessionCommandTimer(id: number, timeoutMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const command = this.pending.get(id)
      if (!command || command.softTimeout || command.sessionId === undefined) return
      this.pruneDetachedExpiredSessions()
      if (this.expiredSessionCommands.size >= CDP_MAX_EXPIRED_SESSION_TOTAL) {
        this.fail('Chrome 调试命令超时', {
          stage: 'command-timeout',
          method: command.method,
          timeoutMs,
          pendingCount: this.pending.size,
          expiredSessionCount: this.expiredSessionCommands.size,
        })
        return
      }
      this.pending.delete(id)
      clearTimeout(command.timer)
      this.expiredSessionCommands.set(id, { sessionId: command.sessionId, detachedAt: undefined })
      command.reject(new Error('Chrome 页面调试命令超时'))
      this.probeBrowserHealth(command.method, timeoutMs)
    }, timeoutMs)
    timer.unref()
    return timer
  }

  /** 向 Browser 进程发送轻量级探活命令，区分单页 Renderer 卡顿与整条调试管道/浏览器死锁。 */
  private probeBrowserHealth(triggerMethod: string, triggerTimeoutMs: number): void {
    if (this.failure || this.healthProbe) return
    const probe = this.dispatchCommand('Browser.getVersion', undefined, undefined, {
      timeoutMs: CDP_HEALTH_PROBE_TIMEOUT_MS,
      softTimeout: false,
      reserveSlot: true,
      failureDetail: {
        stage: 'command-timeout',
        method: triggerMethod,
        timeoutMs: triggerTimeoutMs,
        probeMethod: 'Browser.getVersion',
        probeTimeoutMs: CDP_HEALTH_PROBE_TIMEOUT_MS,
      },
    }).then(
      () => undefined,
      () => {
        if (!this.failure) {
          this.fail('Chrome 调试通道探活失败', {
            stage: 'health-probe-failed',
            method: triggerMethod,
            timeoutMs: triggerTimeoutMs,
            probeMethod: 'Browser.getVersion',
          })
        }
      },
    ).finally(() => {
      if (this.healthProbe === probe) this.healthProbe = undefined
    })
    this.healthProbe = probe
  }

  private commandTimer(
    timeoutMs: number,
    method: string,
    extraDetail?: Readonly<Record<string, unknown>>,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(
      () => this.fail('Chrome 调试命令超时', {
        stage: 'command-timeout',
        method,
        timeoutMs,
        ...extraDetail,
        pendingCount: this.pending.size,
      }),
      timeoutMs,
    )
    timer.unref()
    return timer
  }

  private isWaitingForDialog(sessionId: string): boolean {
    return [...this.pending.values()].some(command =>
      command.sessionId === sessionId && command.canOpenDialog && command.timer === undefined)
  }

  private updateDialogTimeouts(event: BrowserCdpEvent): void {
    const { method, params } = event
    const sessionId = method === 'Target.detachedFromTarget' ? params?.sessionId : event.sessionId
    if (typeof sessionId !== 'string') return
    const opening = method === 'Page.javascriptDialogOpening'
    if (!opening && method !== 'Page.javascriptDialogClosed' && method !== 'Target.detachedFromTarget') return
    for (const [id, command] of this.pending) {
      if (command.sessionId !== sessionId || !command.canOpenDialog) continue
      if (opening) {
        clearTimeout(command.timer)
        command.timer = undefined
      } else {
        command.timer ??= this.sessionCommandTimer(id, command.timeoutMs)
      }
    }
  }
}
