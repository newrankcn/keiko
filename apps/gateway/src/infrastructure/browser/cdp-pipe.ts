import type { Readable, Writable } from 'node:stream'

const MAX_REPLY_BYTES = 8 * 1024 * 1024
const MAX_PENDING = 32
const MAX_WRITE_BYTES = 128 * 1024
const COMMAND_TIMEOUT_MS = 8_000
const DIALOG_BLOCKED_COMMANDS = new Set(['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Page.navigate'])

interface PendingCommand {
  readonly sessionId: string | undefined
  readonly canOpenDialog: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

/** Chrome 私有管道发来的事件；通过 sessionId 区分扁平化页面目标。 */
export interface BrowserCdpEvent {
  readonly method: string
  readonly sessionId: string | undefined
  readonly params: Readonly<Record<string, unknown>> | undefined
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 连接仅由 Gateway 持有的 Chrome 调试管道。读写为 NUL 分隔的 UTF-8 JSON，不开放 TCP 监听。 */
export class BrowserCdpPipe {
  private readonly pending = new Map<number, PendingCommand>()
  private readonly listeners = new Set<(event: BrowserCdpEvent) => void>()
  private scratch = Buffer.alloc(0)
  private scratchLength = 0
  private nextId = 0
  private failure: Error | undefined
  private readonly transportClosed = new AbortController()
  private readonly writePipe: Writable
  private readonly readPipe: Readable

  constructor(writePipe: Writable, readPipe: Readable) {
    this.writePipe = writePipe
    this.readPipe = readPipe
    readPipe.on('data', (chunk: unknown) => this.receive(chunk))
    for (const stream of [readPipe, writePipe]) {
      stream.on('error', () => this.fail('Chrome 调试管道读写失败'))
      stream.once('close', () => this.close())
    }
    readPipe.once('end', () => this.close())
  }

  /** 管道失效或关闭时触发，用于立即撤销该浏览器的画面与控制入口。 */
  get signal(): AbortSignal { return this.transportClosed.signal }

  /** 发送内部 CDP 命令。真正阻塞于网页对话框的输入暂缓超时，其他命令超时后整条管道失效。 */
  async send<T = unknown>(method: string, params?: Readonly<Record<string, unknown>>, sessionId?: string): Promise<T> {
    if (this.failure) throw this.failure
    const id = ++this.nextId
    const payload = Buffer.from(JSON.stringify({ id, method, params, sessionId }) + '\0')
    if (this.pending.size >= MAX_PENDING || this.writePipe.writableLength + payload.length > MAX_WRITE_BYTES) {
      throw new Error('Chrome 调试命令积压或超出大小上限')
    }
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { sessionId, canOpenDialog: DIALOG_BLOCKED_COMMANDS.has(method), timer: this.commandTimer(), resolve, reject })
      try {
        this.writePipe.write(payload, (error) => {
          if (error) this.fail('Chrome 调试管道写入失败')
        })
      } catch {
        this.fail('Chrome 调试管道写入失败')
      }
    }) as Promise<T>
  }

  /** 订阅 CDP 事件并返回取消订阅函数；响应始终交给对应的命令。 */
  subscribe(listener: (event: BrowserCdpEvent) => void): () => void {
    if (this.failure) throw this.failure
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 接管解除后等待已发送的输入。仅取消仍阻塞命令的网页对话框，超时关闭管道。 */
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
    const deadline = this.commandTimer()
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

  /** 关闭两端并拒绝未完成命令。可在浏览器退出后重复调用。 */
  close(): void {
    this.fail('Chrome 调试管道已关闭')
  }

  private commandTimer(): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.fail('Chrome 调试命令超时'), COMMAND_TIMEOUT_MS)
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
        command.timer ??= this.commandTimer()
      }
    }
  }

  private fail(message: string): void {
    if (this.failure) return
    const error = this.failure = new Error(message)
    for (const command of this.pending.values()) {
      clearTimeout(command.timer)
      command.reject(error)
    }
    this.pending.clear()
    this.listeners.clear()
    this.scratch = Buffer.alloc(0)
    this.scratchLength = 0
    this.writePipe.destroy()
    this.readPipe.destroy()
    this.transportClosed.abort(error)
  }

  /** 完整记录直接解析；跨块记录按倍数扩容，避免小块重组产生无界积压或平方级拷贝。 */
  private receive(chunk: unknown): void {
    if (this.failure) return
    if (!Buffer.isBuffer(chunk)) return this.fail('Chrome 调试管道格式无效')
    let offset = 0
    try {
      while (offset < chunk.length && !this.failure) {
        const delimiter = chunk.indexOf(0, offset)
        const part = chunk.subarray(offset, delimiter === -1 ? chunk.length : delimiter)
        const length = this.scratchLength + part.length
        if (length > MAX_REPLY_BYTES) throw new Error()
        if (delimiter !== -1 && this.scratchLength === 0) {
          this.dispatch(JSON.parse(part.toString('utf8')) as unknown)
        } else {
          if (length > this.scratch.length) {
            const next = Buffer.allocUnsafe(Math.min(MAX_REPLY_BYTES, Math.max(length, this.scratch.length * 2)))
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
    } catch {
      this.fail('Chrome 调试管道消息无效')
    }
  }

  private dispatch(message: unknown): void {
    if (!object(message)) throw new Error()
    const { id, error, result, method, sessionId, params } = message
    if (sessionId !== undefined && typeof sessionId !== 'string') throw new Error()
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && method === undefined) {
      const command = this.pending.get(id)
      if (!command || command.sessionId !== sessionId ||
          (error === undefined ? !object(result) : !object(error) || result !== undefined)) throw new Error()
      this.pending.delete(id)
      clearTimeout(command.timer)
      // 不传播 Chrome 的诊断原文，避免错误日志包含页面地址或用户输入。
      if (error !== undefined) command.reject(new Error('Chrome 拒绝了调试命令'))
      else command.resolve(result)
      return
    }
    if (id !== undefined || typeof method !== 'string' || (params !== undefined && !object(params))) throw new Error()
    const event = { method, sessionId, params }
    this.updateDialogTimeouts(event)
    for (const listener of [...this.listeners]) listener(event)
  }
}
