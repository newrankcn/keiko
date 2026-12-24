import type { WebSocket } from '@fastify/websocket'
import {
  getGatewayHttpError, TERMINAL_DETACHED_TTL_MS, TERMINAL_INPUT_BYTES, TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS,
  type TerminalControl, type TerminalErrorCode, type TerminalEvent, type TerminalResumeInput,
} from '@keiko/protocol/gateway'
import { startTerminal } from '../../infrastructure/terminal.js'

export const TERMINAL_HEARTBEAT_MS = 10_000
const MAX_MISSED_PONGS = 3
const OUTPUT_BUFFER_BYTES = 256 * 1024
const OUTPUT_BUFFER_CHUNKS = 1024
const OUTPUT_CHUNK_UNITS = 8192
const HIGH_WATER_BYTES = 128 * 1024
const HIGH_WATER_CHUNKS = 256
const MAX_SOCKET_QUEUE = 2 * 1024 * 1024

type AuthorizationFailure = Extract<TerminalErrorCode, 'GATEWAY_AUTH_INVALID' | 'GATEWAY_NOT_READY' | 'PERMISSION_DENIED'>
type ExitEvent = Extract<TerminalEvent, { type: 'exit' }>
type OutputEvent = Extract<TerminalEvent, { type: 'output' }>
interface OutputChunk { event: OutputEvent; bytes: number }
type ConnectionEnd = 'peer_closed' | 'transport_error' | 'heartbeat_timeout' | 'output_backpressure' | 'protocol_error' |
  'replaced' | 'shell_exit' | 'start_failed' | 'pty_error' | 'expired' | 'closed' | 'shutdown' | 'logout' | 'authorization' | 'maintenance'
interface Connection {
  socket: WebSocket
  id: string
  startedAt: number
  missedPongs: number
  pendingBytes: number
  pending: OutputChunk[]
  sentSeq: number
  ackSeq: number
  replayThrough: number
  ready: boolean
}
interface TerminalSessionHooks {
  /** 在线、脱连与候连记录使用同一授权，失效时收回整个会话。 */
  checkAuthorization(): AuthorizationFailure | undefined
  onExit(): void
  onClose(): void
  log(reason: ConnectionEnd, connectionId?: string, durationMs?: number): void
}

/** 所有连接共用同一网格边界。 */
export function validTerminalSize(cols: number, rows: number): boolean {
  return Number.isInteger(cols) && cols >= 2 && cols <= TERMINAL_MAX_COLS &&
    Number.isInteger(rows) && rows >= 1 && rows <= TERMINAL_MAX_ROWS
}

/** Gateway 进程内的独占终端。连接可替换，PTY 与有界输出只由此记录持有。 */
export class WorkspaceTerminalSession {
  private pty: ReturnType<typeof startTerminal> | undefined
  private subscriptions: Array<{ dispose(): void }> = []
  private cols = 0
  private rows = 0
  private paused = false
  private connection: Connection | undefined
  private readonly output = new Map<number, OutputChunk>()
  private firstSeq = 1
  private outputBytes = 0
  private deadline: number | undefined
  private exit: ExitEvent | undefined
  private closed = false
  private seq = 0

  constructor(private readonly directory: string, private readonly hooks: TerminalSessionHooks, firstAttachBy: number) {
    this.deadline = firstAttachBy
  }

  get lastSeq(): number { return this.seq }

  /** 访问时也检查截止时间，防止定时器延迟导致过期会话可恢复。 */
  available(now = Date.now()): boolean {
    if (this.deadline !== undefined && this.deadline <= now) this.close('expired', 'TERMINAL_SESSION_ENDED')
    return !this.closed
  }

  /** 复核权限后再检测链路存活，允许连续丢失多个 Pong。 */
  tick(now: number): void {
    if (!this.available(now) || !this.authorized()) return
    const connection = this.connection
    if (!connection) return
    if (connection.missedPongs >= MAX_MISSED_PONGS) {
      this.detach(connection, 'heartbeat_timeout')
      return
    }
    connection.missedPongs++
    try {
      connection.socket.ping(undefined, undefined, error => {
        if (error) this.detach(connection, 'transport_error')
      })
    } catch {
      this.detach(connection, 'transport_error')
    }
  }

  /** 每张票据只附着一次。切换连接时，旧输入和关闭事件只会命中旧连接对象。 */
  attach(socket: WebSocket, id: string, { cols, rows, afterSeq }: Pick<TerminalResumeInput, 'cols' | 'rows' | 'afterSeq'>): void {
    if (!this.available() || !this.authorized()) { socket.terminate(); return }
    const previous = this.connection
    if (previous) this.detach(previous, 'replaced')
    const connection: Connection = {
      socket, id, startedAt: Date.now(), missedPongs: 0, pendingBytes: 0, pending: [],
      sentSeq: afterSeq, ackSeq: afterSeq, replayThrough: this.lastSeq, ready: false,
    }
    this.connection = connection
    socket.on('pong', () => { connection.missedPongs = 0 })
    socket.once('close', () => this.detach(connection, 'peer_closed'))
    socket.once('error', () => this.detach(connection, 'transport_error'))
    socket.on('message', (data, binary) => this.receive(connection, data, binary))
    if (!this.pty && !this.exit) {
      try {
        const pty = this.pty = startTerminal(this.directory, cols, rows)
        this.deadline = undefined
        this.cols = cols
        this.rows = rows
        this.subscriptions.push(pty.onData(data => this.record(data)))
        this.subscriptions.push(pty.onExit(({ exitCode, signal }) => {
          this.onExit({ type: 'exit', code: exitCode, signal })
        }))
      } catch {
        this.close('start_failed', 'TERMINAL_START_FAILED', '无法启动终端，请检查默认 Shell、工作目录和平台依赖')
        return
      }
    }
    this.flush(connection)
  }

  /** 回收候连、在线和脱连记录，迟到的 PTY 与连接事件不可重复结束会话。 */
  close(reason: ConnectionEnd, code?: TerminalErrorCode, message?: string): void {
    if (this.closed) return
    this.closed = true
    const connection = this.connection
    this.connection = undefined
    this.stopPty(true)
    this.output.clear()
    this.hooks.onClose()
    this.log(reason, connection)
    if (connection) {
      if (reason === 'shutdown') connection.socket.terminate()
      else this.endSocket(connection.socket, code, message)
    }
  }

  private authorized(): boolean {
    const code = this.hooks.checkAuthorization()
    if (!code) return true
    this.close(code === 'GATEWAY_NOT_READY' ? 'maintenance' : 'authorization', code)
    return false
  }

  private detach(connection: Connection, reason: ConnectionEnd, code?: TerminalErrorCode): void {
    if (this.connection !== connection) return
    this.connection = undefined
    this.deadline ??= Date.now() + TERMINAL_DETACHED_TTL_MS
    this.log(reason, connection)
    if (code) this.endSocket(connection.socket, code, '终端收到了无效的控制消息')
    else if (reason !== 'peer_closed') connection.socket.terminate()
    // 替换连接时由新连接的输出额度决定何时恢复读取。
    if (reason !== 'replaced') this.setPaused(false)
  }

  private log(reason: ConnectionEnd, connection?: Connection): void {
    this.hooks.log(reason, connection?.id, connection && Math.max(0, Date.now() - connection.startedAt))
  }

  private endSocket(socket: WebSocket, code?: TerminalErrorCode, message?: string): void {
    if (socket.readyState !== socket.OPEN) { socket.terminate(); return }
    try {
      if (code) socket.send(JSON.stringify({ type: 'error', code, message: message ?? getGatewayHttpError(code).message } satisfies TerminalEvent))
      socket.close(code ? 1008 : 1000)
    } catch { socket.terminate() }
  }

  private stopPty(kill: boolean): void {
    const pty = this.pty
    this.pty = undefined
    for (const subscription of this.subscriptions.splice(0)) subscription.dispose()
    if (kill && pty) {
      if (this.paused) {
        try { pty.resume() } catch { /* PTY 可能已退出。 */ }
      }
      try { pty.kill() } catch { /* PTY 可能已退出。 */ }
    }
    this.paused = false
  }

  private onExit(event: ExitEvent): void {
    if (this.closed || this.exit) return
    this.exit = event
    this.deadline ??= Date.now() + TERMINAL_DETACHED_TTL_MS
    this.stopPty(false)
    const connection = this.connection
    this.log('shell_exit', connection)
    this.hooks.onExit()
    if (connection) this.flush(connection)
  }

  /** 脱连时也持续读取。每块独立编码 UTF-8，切分时保留代理对。 */
  private record(data: string): void {
    if (this.closed || this.exit) return
    for (let start = 0; !this.closed && start < data.length;) {
      let end = Math.min(start + OUTPUT_CHUNK_UNITS, data.length)
      const last = data.charCodeAt(end - 1)
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--
      const text = data.slice(start, end)
      start = end
      const seq = ++this.seq
      const bytes = Buffer.byteLength(text)
      this.output.set(seq, { event: { type: 'output', seq, data: text }, bytes })
      this.outputBytes += bytes
      while (this.outputBytes > OUTPUT_BUFFER_BYTES || this.output.size > OUTPUT_BUFFER_CHUNKS) {
        const oldest = this.firstSeq++
        this.outputBytes -= this.output.get(oldest)!.bytes
        this.output.delete(oldest)
      }
      if (this.connection) this.flush(this.connection)
    }
  }

  private send(connection: Connection, event: TerminalEvent): boolean {
    if (connection.socket.readyState !== connection.socket.OPEN) {
      this.detach(connection, 'transport_error')
      return false
    }
    if (connection.socket.bufferedAmount > MAX_SOCKET_QUEUE) {
      this.detach(connection, 'output_backpressure')
      return false
    }
    try {
      connection.socket.send(JSON.stringify(event), error => {
        if (error) this.detach(connection, 'transport_error')
      })
      return this.connection === connection
    } catch {
      this.detach(connection, 'transport_error')
      return false
    }
  }

  /** 按客户端渲染进度限制在途输出，补发帧与实时帧使用同一顺序和额度。 */
  private flush(connection: Connection): void {
    if (this.connection !== connection) return
    if (connection.sentSeq + 1 < this.firstSeq) {
      // 初次附着可报告缓冲缺口。在线发送或补发途中超限则脱连，等待下一次附着。
      if (connection.pending.length || connection.ready) { this.detach(connection, 'output_backpressure'); return }
      connection.sentSeq = connection.ackSeq = this.firstSeq - 1
      if (!this.send(connection, { type: 'gap', afterSeq: connection.sentSeq })) return
    }
    for (;;) {
      if (!this.exit && !connection.ready && connection.sentSeq >= connection.replayThrough) {
        if (!this.send(connection, { type: 'ready' })) return
        connection.ready = true
      }
      const chunk = this.output.get(connection.sentSeq + 1)
      if (!chunk || connection.pendingBytes >= HIGH_WATER_BYTES || connection.pending.length >= HIGH_WATER_CHUNKS) break
      connection.sentSeq = chunk.event.seq
      connection.pending.push(chunk)
      connection.pendingBytes += chunk.bytes
      if (!this.send(connection, chunk.event)) return
    }
    if (this.exit && connection.sentSeq === this.lastSeq) {
      if (this.send(connection, this.exit)) {
        this.connection = undefined
        this.endSocket(connection.socket)
      }
      return
    }
    const atHighWater = connection.pendingBytes >= HIGH_WATER_BYTES || connection.pending.length >= HIGH_WATER_CHUNKS
    const atLowWater = connection.pendingBytes < HIGH_WATER_BYTES / 2 && connection.pending.length < HIGH_WATER_CHUNKS / 2
    if (atHighWater) this.setPaused(true)
    else if (atLowWater) this.setPaused(false)
  }

  private setPaused(paused: boolean): void {
    if (!this.pty || paused === this.paused) return
    this.paused = paused
    try {
      if (paused) this.pty.pause()
      else this.pty.resume()
    } catch { this.close('pty_error', 'TERMINAL_SESSION_ENDED') }
  }

  private acknowledge(connection: Connection, seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > connection.sentSeq) {
      this.detach(connection, 'protocol_error', 'TERMINAL_PROTOCOL_ERROR')
      return
    }
    if (seq <= connection.ackSeq) return
    connection.ackSeq = seq
    while (connection.pending[0] && connection.pending[0].event.seq <= seq) {
      connection.pendingBytes -= connection.pending.shift()!.bytes
    }
    this.flush(connection)
  }

  private receive(connection: Connection, data: unknown, binary: boolean): void {
    if (this.connection !== connection || connection.socket.readyState !== connection.socket.OPEN || !this.available()) return
    const malformed = () => this.detach(connection, 'protocol_error', 'TERMINAL_PROTOCOL_ERROR')
    if (!Buffer.isBuffer(data)) { malformed(); return }
    if (binary) {
      if (!connection.ready || !data.length || data.length > TERMINAL_INPUT_BYTES) { malformed(); return }
      if (!this.pty || !this.authorized()) return
      try { this.pty.write(data) } catch { this.close('pty_error', 'TERMINAL_SESSION_ENDED') }
      return
    }
    if (data.length > 256) { malformed(); return }
    let control: TerminalControl | null
    try { control = JSON.parse(data.toString()) as TerminalControl | null } catch { malformed(); return }
    if (control?.type === 'ack') this.acknowledge(connection, control.seq)
    else if (control?.type === 'attached' && connection.ready && !this.exit) {
      // 只有对端收到 ready 后才结束本轮保留窗口。
      if (this.authorized()) this.deadline = undefined
    } else if (control?.type === 'probe' && Number.isSafeInteger(control.id) && control.id > 0) {
      if (this.authorized()) this.send(connection, { type: 'pong', id: control.id })
    } else if (control?.type === 'resize' && validTerminalSize(control.cols, control.rows)) {
      if (!this.pty || !this.authorized() || (control.cols === this.cols && control.rows === this.rows)) return
      try {
        this.pty.resize(control.cols, control.rows)
        this.cols = control.cols
        this.rows = control.rows
      } catch { this.close('pty_error', 'TERMINAL_SESSION_ENDED') }
    } else malformed()
  }
}
