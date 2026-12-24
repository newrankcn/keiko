import { GatewayConnectionError, type KeikoGatewayClient, type TerminalConnection, type TerminalStreamEvent } from '@keiko/gateway-client'
import { TERMINAL_DETACHED_TTL_MS, type TerminalSessionAccess } from '@keiko/protocol/gateway'
import type { TerminalStatus, TerminalTarget } from './workspace.js'

const TICKET_REQUEST_TIMEOUT_MS = 12_000
const PROBE_TIMEOUT_MS = 6_000
const MAX_RETRY_DELAY_MS = 15_000

type Grid = { cols: number; rows: number }
interface TerminalLinkOptions {
  client: Pick<KeikoGatewayClient, 'issueTerminalTicket' | 'connectTerminal' | 'closeTerminal'>
  target: TerminalTarget
  grid(): Grid
  render(data: string, onRendered: () => void): void
  reset(): void
  report(status: TerminalStatus): void
  onAuthenticationRequired?: () => void | Promise<unknown>
}
interface Attempt {
  abort: AbortController
  stream?: TerminalConnection
  received: number
  acknowledged: number
  readyThrough?: number
  requestTimeout?: ReturnType<typeof setTimeout>
}

/** 一张标签拥有一个 Shell 身份。连接重试、输出去重和授权失败不改变该身份。 */
export function startTerminalLink(options: TerminalLinkOptions) {
  let access: TerminalSessionAccess | undefined
  let attempt: Attempt | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let probeTimer: ReturnType<typeof setTimeout> | undefined
  let retryUntil = 0
  let failures = 0
  let probeId = 0
  let rendered = 0
  let queued = 0
  let outputGap = false
  let disposed = false
  let view: TerminalStatus = { phase: 'connecting' }

  function report(phase: TerminalStatus['phase'], message?: string, canReconnect = false) {
    if (disposed) return
    view = { phase, message, canReconnect, outputGap }
    options.report(view)
  }

  function stopAttempt() {
    clearTimeout(probeTimer)
    probeTimer = undefined
    const previous = attempt
    attempt = undefined
    clearTimeout(previous?.requestTimeout)
    previous?.abort.abort()
  }

  function release({ terminalId, resumeToken }: TerminalSessionAccess) {
    void options.client.closeTerminal({ terminalId, resumeToken }).catch(() => undefined)
  }

  function stopAs(phase: 'waiting' | 'ended', message: string) {
    stopAttempt()
    clearTimeout(retryTimer)
    retryTimer = undefined
    if (phase === 'ended') {
      if (access) release(access)
      access = undefined
    }
    report(phase, message, true)
  }

  function failed(message: string) {
    stopAttempt()
    if (!access) { stopAs('waiting', message); return }
    retryUntil ||= Date.now() + TERMINAL_DETACHED_TTL_MS
    const remaining = retryUntil - Date.now()
    if (remaining <= 0) { stopAs('waiting', '自动重新连接已暂停，请手动重试'); return }
    const delay = Math.min(MAX_RETRY_DELAY_MS, 500 * 2 ** Math.min(failures++, 5) * (0.8 + Math.random() * 0.4))
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      tryResume()
    }, Math.min(delay, remaining))
    report('reconnecting', message, true)
  }

  function tryResume() {
    if (Date.now() >= retryUntil) { stopAs('waiting', '自动重新连接已暂停，请手动重试'); return }
    void connect()
  }

  function authenticationFailed() {
    stopAs('waiting', '终端登录凭据已失效，请检查登录状态')
    void Promise.resolve().then(() => { if (!disposed) return options.onAuthenticationRequired?.() }).catch(() => undefined)
  }

  function onError(code: string, message: string, status?: number) {
    if (code === 'TERMINAL_SESSION_ENDED') {
      stopAs('ended', '原终端会话已结束')
    } else if (code === 'TERMINAL_START_FAILED') {
      stopAs('ended', message)
    } else if (code === 'GATEWAY_AUTH_REQUIRED' || code === 'GATEWAY_AUTH_INVALID') {
      authenticationFailed()
    } else if (code === 'GATEWAY_CONNECTION_FAILED' || code === 'GATEWAY_NOT_READY' || code === 'KEIKO_UPDATE_BUSY' ||
        (status !== undefined && status >= 500)) {
      failed('暂时无法连接 Gateway')
    } else {
      stopAs('waiting', message)
    }
  }

  /** 只确认当前连接已送过的帧。旧连接已排进渲染队列的帧仍可推进同一 Shell 的游标。 */
  function acknowledgeRendered() {
    const current = attempt
    if (!current?.stream) return
    const seq = Math.min(rendered, current.received)
    if (seq > current.acknowledged) {
      current.acknowledged = seq
      current.stream.acknowledge(seq)
    }
    if (attempt === current && current.readyThrough !== undefined && rendered >= current.readyThrough && view.phase !== 'ready') {
      failures = 0
      retryUntil = 0
      const { cols, rows } = options.grid()
      current.stream.resize(cols, rows)
      if (attempt === current) report('ready')
    }
  }

  function queueOutput(data: string, seq: number) {
    const session = access
    queued = seq
    options.render(data, () => {
      if (disposed || access !== session) return
      rendered = Math.max(rendered, seq)
      acknowledgeRendered()
    })
  }

  function receive(current: Attempt, event: TerminalStreamEvent) {
    if (attempt !== current) return
    switch (event.type) {
      case 'output': {
        if (event.seq !== current.received + 1) {
          stopAs('waiting', '终端输出顺序异常，请重新连接')
          return
        }
        current.received = event.seq
        if (event.seq > queued) queueOutput(event.data, event.seq)
        else acknowledgeRendered()
        return
      }
      case 'gap':
        if (event.afterSeq <= current.received) return
        current.received = event.afterSeq
        current.acknowledged = event.afterSeq
        if (event.afterSeq > queued) {
          outputGap = true
          report(view.phase, view.message, view.canReconnect)
          // 缺口也按渲染队列提交，避免越过上条连接仍待渲染的输出。
          queueOutput('', event.afterSeq)
        }
        return
      case 'ready':
        current.readyThrough = current.received
        acknowledgeRendered()
        return
      case 'pong':
        if (event.id === probeId) {
          clearTimeout(probeTimer)
          probeTimer = undefined
        }
        return
      case 'exit':
        stopAs('ended', event.signal ? `原终端会话已退出（信号 ${event.signal}）` : `原终端会话已退出（退出码 ${event.code}）`)
        return
      case 'error':
        onError(event.code, event.message)
        return
      case 'disconnected':
        failed(event.reason === 'timeout' ? '终端连接超时' : '终端连接已断开')
    }
  }

  async function connect() {
    if (disposed || attempt) return
    clearTimeout(retryTimer)
    retryTimer = undefined
    const previous = access
    const afterSeq = rendered
    const current: Attempt = { abort: new AbortController(), received: afterSeq, acknowledged: afterSeq }
    attempt = current
    report(previous ? 'reconnecting' : 'connecting')
    try {
      const size = options.grid()
      current.requestTimeout = setTimeout(() => {
        if (attempt === current) failed('申请终端连接票据超时')
      }, TICKET_REQUEST_TIMEOUT_MS)
      const ticket = await options.client.issueTerminalTicket(previous ? { ...previous, ...size, afterSeq } : { ...options.target, ...size }, current.abort.signal)
      if (attempt !== current) {
        // 取消时可能已签出首次票据；迟到的恢复票据则不能误关当前 Shell。
        if (!previous) release(ticket)
        return
      }
      clearTimeout(current.requestTimeout)
      access ??= { terminalId: ticket.terminalId, resumeToken: ticket.resumeToken }
      current.stream = options.client.connectTerminal(ticket, event => receive(current, event), current.abort.signal)
      acknowledgeRendered()
    } catch (error) {
      if (attempt !== current) return
      if (error instanceof GatewayConnectionError) onError(error.code, error.message, error.status)
      else stopAs('waiting', '无法建立终端连接，请检查 Gateway 和 WebSocket 代理')
    }
  }

  void connect()
  return {
    /** 只发送此刻的输入，从不把断线期间的按键排队到下一条连接。 */
    write: (data: Uint8Array) => view.phase === 'ready' && (attempt?.stream?.write(data) ?? false),
    resize: (cols: number, rows: number) => { if (view.phase === 'ready') attempt?.stream?.resize(cols, rows) },
    /** 网络和页面唤醒只接回已有 Shell；对仍在线的连接先发协议探测。 */
    wake() {
      if (disposed) return
      if (retryTimer !== undefined) { tryResume(); return }
      const current = attempt
      if (view.phase !== 'ready' || !current?.stream || probeTimer !== undefined) return
      probeTimer = setTimeout(() => {
        if (attempt === current) failed('终端连接无响应')
      }, PROBE_TIMEOUT_MS)
      current.stream.probe(++probeId)
    },
    /** 手动重新连接；确认原会话已结束后才在当前标签启动新 Shell。 */
    reconnect() {
      if (disposed || attempt || !view.canReconnect) return
      if (view.phase === 'ended') {
        rendered = queued = 0
        outputGap = false
        options.reset()
      }
      failures = 0
      retryUntil = 0
      void connect()
    },
    dispose() {
      if (disposed) return
      disposed = true
      stopAttempt()
      clearTimeout(retryTimer)
      if (access) release(access)
      access = undefined
    },
  }
}
