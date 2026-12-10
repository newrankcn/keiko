import type { Readable, Writable } from 'node:stream'

export const CDP_MAX_REPLY_BYTES = 8 * 1024 * 1024
export const CDP_MAX_PENDING = 32
export const CDP_MAX_WRITE_BYTES = 128 * 1024
export const CDP_COMMAND_TIMEOUT_MS = 8_000

const DIALOG_BLOCKED_COMMANDS = new Set([
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText',
  'Page.navigate', 'Page.navigateToHistoryEntry', 'Page.reload',
])

/** Chrome/Edge 调试通道发来的事件；通过 sessionId 区分扁平化页面目标。 */
export interface BrowserCdpEvent {
  readonly method: string
  readonly sessionId: string | undefined
  readonly params: Readonly<Record<string, unknown>> | undefined
}

export interface BrowserCdpSendOptions {
  readonly timeoutMs?: number
}

/** 管道与回环 WebSocket 共用的 CDP 传输契约；上层页面会话不关心底层承载方式。 */
export interface BrowserCdpTransport {
  readonly signal: AbortSignal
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
  readonly sessionId: string | undefined
  readonly canOpenDialog: boolean
  readonly timeoutMs: number
  timer: ReturnType<typeof setTimeout> | undefined
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 共享 CDP JSON-RPC 状态机（置于 cdp-pipe.ts 内保持单机探针可直接运行 .ts 源码）：
 * 统一处理命令并发上限、网页对话框阻塞超时暂停、-32001 解绑会话容错、错误脱敏与熔断关闭。
 */
export class BrowserCdpClient implements BrowserCdpTransport {
  private readonly writer: {
    readonly write: (payload: string) => boolean
    readonly destroy: () => void
  }
  private readonly closeMessage: string
  private readonly pending = new Map<number, PendingCommand>()
  private readonly listeners = new Set<(event: BrowserCdpEvent) => void>()
  private nextId = 0
  private failure: Error | undefined
  private readonly transportClosed = new AbortController()

  constructor(
    writer: {
      readonly write: (payload: string) => boolean
      readonly destroy: () => void
    },
    closeMessage = 'Chrome 调试管道已关闭',
  ) {
    this.writer = writer
    this.closeMessage = closeMessage
  }

  get signal(): AbortSignal { return this.transportClosed.signal }

  get failed(): boolean { return this.failure !== undefined }

  /** 发送内部 CDP 命令；阻塞于网页对话框的输入暂缓超时，其他命令超时后熔断整条传输。 */
  async send<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
    options?: BrowserCdpSendOptions,
  ): Promise<T> {
    if (this.failure) throw this.failure
    if (this.pending.size >= CDP_MAX_PENDING) {
      throw new Error('Chrome 调试命令积压或超出大小上限')
    }
    const id = ++this.nextId
    const payload = JSON.stringify({ id, method, params, sessionId })
    if (Buffer.byteLength(payload) > CDP_MAX_WRITE_BYTES) {
      throw new Error('Chrome 调试命令积压或超出大小上限')
    }
    const timeoutMs = options?.timeoutMs ?? CDP_COMMAND_TIMEOUT_MS
    return new Promise<unknown>((resolve, reject) => {
      const command: PendingCommand = {
        sessionId,
        canOpenDialog: DIALOG_BLOCKED_COMMANDS.has(method),
        timeoutMs,
        timer: this.commandTimer(timeoutMs),
        resolve,
        reject,
      }
      this.pending.set(id, command)
      if (!this.writer.write(payload)) {
        this.pending.delete(id)
        clearTimeout(command.timer)
        reject(new Error('Chrome 调试命令积压或超出大小上限'))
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
        if (this.isWaitingForDialog(sessionId)) this.fail('无法取消阻塞输入的网页对话框')
      })
      responses.add(response)
      void response.then(() => { responses.delete(response) })
    }
    const unsubscribe = this.subscribe(({ method, sessionId }) => {
      if (!sessionId) return
      if (method === 'Page.javascriptDialogOpening') dismiss(sessionId)
      if (method === 'Page.javascriptDialogClosed') dismissing.delete(sessionId)
    })
    const deadline = this.commandTimer(CDP_COMMAND_TIMEOUT_MS)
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

  /** 校验并分发一条已解析的 JSON 消息；协议违背时抛出异常供传输层熔断。 */
  dispatch(message: unknown): void {
    if (!object(message)) throw new Error()
    const { id, error, result, method, sessionId, params } = message
    if (sessionId !== undefined && typeof sessionId !== 'string') throw new Error()
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && method === undefined) {
      const command = this.pending.get(id)
      const isDetachedSessionError = command?.sessionId !== undefined && sessionId === undefined &&
        object(error) && result === undefined && error.code === -32001
      if (!command || (command.sessionId !== sessionId && !isDetachedSessionError) ||
          (error === undefined ? !object(result) : !object(error) || result !== undefined)) throw new Error()
      this.pending.delete(id)
      clearTimeout(command.timer)
      // 不传播浏览器诊断原文，避免错误日志包含页面地址或用户输入。
      if (error !== undefined) command.reject(new Error('Chrome 拒绝了调试命令'))
      else command.resolve(result)
      return
    }
    if (id !== undefined || typeof method !== 'string' || (params !== undefined && !object(params))) throw new Error()
    const event = { method, sessionId, params }
    this.updateDialogTimeouts(event)
    for (const listener of [...this.listeners]) listener(event)
  }

  /** 熔断关闭传输并拒绝所有未完成命令；幂等安全。 */
  fail(message: string): void {
    if (this.failure) return
    const error = this.failure = new Error(message)
    for (const command of this.pending.values()) {
      clearTimeout(command.timer)
      command.reject(error)
    }
    this.pending.clear()
    this.listeners.clear()
    this.writer.destroy()
    this.transportClosed.abort(error)
  }

  /** 主动关闭传输并拒绝未完成命令。可在浏览器退出或断开后重复调用。 */
  close(): void {
    this.fail(this.closeMessage)
  }

  private commandTimer(timeoutMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.fail('Chrome 调试命令超时'), timeoutMs)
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
    for (const command of this.pending.values()) {
      if (command.sessionId !== sessionId || !command.canOpenDialog) continue
      if (opening) {
        clearTimeout(command.timer)
        command.timer = undefined
      } else {
        command.timer ??= this.commandTimer(command.timeoutMs)
      }
    }
  }
}

/** 连接仅由 Gateway 持有的浏览器私有调试管道。读写为 NUL 分隔的 UTF-8 JSON，不开放 TCP 监听。 */
export class BrowserCdpPipe implements BrowserCdpTransport {
  private readonly client: BrowserCdpClient
  private scratch = Buffer.alloc(0)
  private scratchLength = 0
  private readonly writePipe: Writable
  private readonly readPipe: Readable

  constructor(writePipe: Writable, readPipe: Readable) {
    this.writePipe = writePipe
    this.readPipe = readPipe
    this.client = new BrowserCdpClient({
      write: (payload) => {
        const buffer = Buffer.from(payload + '\0')
        if (this.writePipe.writableLength + buffer.length > CDP_MAX_WRITE_BYTES) return false
        try {
          this.writePipe.write(buffer, (error) => {
            if (error) this.client.fail('Chrome 调试管道写入失败')
          })
          return true
        } catch {
          this.client.fail('Chrome 调试管道写入失败')
          return true
        }
      },
      destroy: () => {
        this.scratch = Buffer.alloc(0)
        this.scratchLength = 0
        this.writePipe.destroy()
        this.readPipe.destroy()
      },
    })
    readPipe.on('data', (chunk: unknown) => this.receive(chunk))
    for (const stream of [readPipe, writePipe]) {
      stream.on('error', () => this.client.fail('Chrome 调试管道读写失败'))
      stream.once('close', () => this.close())
    }
    readPipe.once('end', () => this.close())
  }

  /** 管道失效或关闭时触发，用于立即撤销该浏览器的画面与控制入口。 */
  get signal(): AbortSignal { return this.client.signal }

  send<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
    options?: BrowserCdpSendOptions,
  ): Promise<T> {
    return this.client.send(method, params, sessionId, options)
  }

  subscribe(listener: (event: BrowserCdpEvent) => void): () => void {
    return this.client.subscribe(listener)
  }

  settlePageInput(pendingInput: Promise<void>): Promise<void> {
    return this.client.settlePageInput(pendingInput)
  }

  close(): void {
    this.client.close()
  }

  /** 完整记录直接解析；跨块记录按倍数扩容，避免小块重组产生无界积压或平方级拷贝。 */
  private receive(chunk: unknown): void {
    if (this.client.failed) return
    if (!Buffer.isBuffer(chunk)) return this.client.fail('Chrome 调试管道格式无效')
    let offset = 0
    try {
      while (offset < chunk.length && !this.client.failed) {
        const delimiter = chunk.indexOf(0, offset)
        const part = chunk.subarray(offset, delimiter === -1 ? chunk.length : delimiter)
        const length = this.scratchLength + part.length
        if (length > CDP_MAX_REPLY_BYTES) throw new Error()
        if (delimiter !== -1 && this.scratchLength === 0) {
          this.client.dispatch(JSON.parse(part.toString('utf8')) as unknown)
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
          this.client.dispatch(message)
        }
        offset = delimiter + 1
      }
    } catch {
      this.client.fail('Chrome 调试管道消息无效')
    }
  }
}
