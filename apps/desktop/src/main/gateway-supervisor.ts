import { spawn, type ChildProcessByStdio } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { Agent, request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type {
  GatewayRuntimeMetadata,
  GatewayStatusResponse,
  KeikoDesktopCommand,
  KeikoDesktopEvent,
} from '@keiko/protocol/gateway'
import { getGatewayBaseUrl, isGatewayResponse } from '@keiko/protocol/gateway'
import { DEFAULT_USER_AGENT } from '@keiko/protocol/http'
import type { DesktopRuntimeEnvironment } from './env.js'
import { encodeJsonLineFrame, JsonLineFrameParser } from './protocol-frames.js'
import { buildGatewayChildEnvironment } from './settings.js'

/** 桌面运行时对外广播的生命周期状态快照。 */
export type GatewaySupervisorSnapshot =
  | { phase: 'idle' }
  | { phase: 'starting'; message: string }
  | { phase: 'external-detected'; external: ExternalGatewayInstance }
  | { phase: 'ready'; mode: 'managed' | 'external'; url: string; origin: string; gateway: GatewayStatusResponse }
  | { phase: 'stopping'; message: string }
  | { phase: 'error'; title: string; message: string; canRetryStop: boolean; recentLogs: string[] }

/** 在同一标准数据目录发现的已鉴权外部本地 Gateway。 */
export interface ExternalGatewayInstance {
  url: string
  origin: string
  gateway: GatewayStatusResponse
}

interface PendingStop {
  requestId: string
  acknowledged: boolean
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const MAX_RECENT_LOGS = 80

/**
 * 标准 2 进程 Gateway 监督器：
 * - 优先探测标准数据目录（~/.keiko 或 ~/.keiko-dev）是否已有外部健康实例，避免抢锁；
 * - 受管模式下直接拉起随附/开发态 Node 运行 `cli.js __desktop-gateway`，经私有 stdio 管道交互；
 * - 正常停机走 GatewayLifecycle 优雅收口，失败保留进程并允许重试；主进程异常退出时子进程由 stdin EOF 自动收口。
 */
export class GatewaySupervisor {
  private snapshot: GatewaySupervisorSnapshot = { phase: 'idle' }
  private readonly listeners = new Set<(state: GatewaySupervisorSnapshot) => void>()
  private child: ChildProcessByStdio<Writable, Readable, Readable> | undefined
  private attachedExternal: ExternalGatewayInstance | undefined
  private readonly recentLogs: string[] = []
  private pendingStop: PendingStop | undefined
  private stopInFlight: Promise<void> | undefined
  private startPromise: Promise<void> | undefined
  private childGeneration = 0
  private managedStopConfirmed = true

  constructor(
    private readonly runtimeEnv: DesktopRuntimeEnvironment,
    private readonly getProxyUrl: () => string,
  ) {}

  getSnapshot(): GatewaySupervisorSnapshot {
    return this.snapshot
  }

  getAllowedOrigin(): string | null {
    return this.snapshot.phase === 'ready' ? this.snapshot.origin : null
  }

  subscribe(listener: (state: GatewaySupervisorSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 启动或探测本机 Gateway；若已有外部健康实例则停在 external-detected 等待用户确认。 */
  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise
    if (this.stopInFlight || this.child || this.snapshot.phase === 'ready') return
    const run = this.startOrDetectGateway()
    this.startPromise = run
    try {
      await run
    } finally {
      if (this.startPromise === run) this.startPromise = undefined
    }
  }

  private async startOrDetectGateway(): Promise<void> {
    this.attachedExternal = undefined
    this.setSnapshot({ phase: 'starting', message: '正在检查本机 Keiko 服务状态…' })
    const external = await probeExternalLocalGateway(this.runtimeEnv.dataRoot)
    if (external) {
      this.setSnapshot({ phase: 'external-detected', external })
      return
    }
    await this.spawnManagedGateway()
  }

  /** 用户明确选择连接同数据目录的外部服务；桌面不接管其生命周期，退出桌面也不会停止它。 */
  attachExternal(): void {
    if (this.snapshot.phase !== 'external-detected') return
    const external = this.snapshot.external
    this.attachedExternal = external
    this.setSnapshot({
      phase: 'ready',
      mode: 'external',
      url: external.url,
      origin: external.origin,
      gateway: external.gateway,
    })
  }

  /** 幂等优雅停机：须核对本次回执和实际退出；更新不能把上一次异常退出当作正常停机。 */
  async stop({ forUpdate = false } = {}): Promise<void> {
    // 启动探测尚未完成时，不能把「尚未生成 child」当作已停机。
    if (this.startPromise && !this.child) await this.startPromise
    if (this.stopInFlight) return this.stopInFlight
    if (forUpdate && !this.child && !this.managedStopConfirmed) {
      throw new Error('上次受管 Gateway 未确认正常退出。请恢复服务后重试，或手动安装。')
    }
    if (forUpdate && (this.attachedExternal || this.snapshot.phase === 'external-detected')) return
    this.attachedExternal = undefined
    if (!this.child) {
      this.setSnapshot({ phase: 'idle' })
      return
    }

    this.setSnapshot({ phase: 'stopping', message: '正在等待活跃任务与本地服务安全退出…' })
    const promise = new Promise<void>((resolve, reject) => {
      const requestId = crypto.randomUUID()
      const timer = setTimeout(() => {
        this.pendingStop = undefined
        const error = new Error('等待 Gateway 优雅停机超时，可能仍有长任务未结束；可重试退出或查看日志。')
        this.setSnapshot({
          phase: 'error',
          title: 'Keiko 服务未能及时停机',
          message: error.message,
          canRetryStop: true,
          recentLogs: [...this.recentLogs],
        })
        reject(error)
      }, 30_000)
      this.pendingStop = { requestId, acknowledged: false, resolve, reject, timer }
      this.sendCommand({ version: 1, type: 'stop', requestId })
    }).finally(() => {
      this.stopInFlight = undefined
    })

    this.stopInFlight = promise
    return promise
  }

  /** 仅在用户于停机失败对话框中显式选择“强制退出”时兜底终止受管子进程。 */
  forceTerminateManaged(): void {
    const child = this.child
    if (!child || child.exitCode !== null) return
    try {
      child.kill('SIGKILL')
    } catch {
      // 进程已退出时忽略。
    }
  }

  private async spawnManagedGateway(): Promise<void> {
    const { executable, cliPath, ripgrepPath } = this.runtimeEnv.gatewayCommand
    if (!fs.existsSync(cliPath)) {
      this.setSnapshot({
        phase: 'error',
        title: '缺少 Gateway 入口产物',
        message: this.runtimeEnv.isPackaged
          ? '应用随附服务资源不完整，请重新安装 Keiko。'
          : `未找到构建产物 ${cliPath}，请先运行 pnpm build:source。`,
        canRetryStop: false,
        recentLogs: [...this.recentLogs],
      })
      return
    }

    this.recentLogs.length = 0
    this.setSnapshot({ phase: 'starting', message: '正在启动本地 Keiko Gateway…' })

    const nodeBinDir = path.isAbsolute(executable) ? path.dirname(executable) : undefined
    const childEnv = buildGatewayChildEnvironment(process.env, {
      environment: this.runtimeEnv.environment,
      dataRoot: this.runtimeEnv.dataRoot,
      ripgrepPath,
      proxyUrl: this.getProxyUrl(),
      nodeBinDir,
    })

    const child = spawn(executable, [cliPath, '__desktop-gateway'], {
      cwd: os.homedir(),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.managedStopConfirmed = false
    const generation = ++this.childGeneration

    const parser = new JsonLineFrameParser<KeikoDesktopEvent>()
    let stderrRemainder = ''
    let settledStart = false

    const flushStderrRemainder = () => {
      if (stderrRemainder.trim()) {
        this.pushLog(stderrRemainder.trim())
        stderrRemainder = ''
      }
    }

    await new Promise<void>((resolve) => {
      const finishStart = () => {
        if (!settledStart) {
          settledStart = true
          resolve()
        }
      }

      child.stderr.on('data', (chunk: Buffer) => {
        if (this.childGeneration !== generation) return
        stderrRemainder += chunk.toString('utf8')
        let newline: number
        while ((newline = stderrRemainder.indexOf('\n')) !== -1) {
          const line = stderrRemainder.slice(0, newline).trimEnd()
          stderrRemainder = stderrRemainder.slice(newline + 1)
          if (!line) continue
          this.pushLog(line)
        }
      })

      child.stdin.on('error', () => { /* 退出／超时状态由实际子进程事件收口。 */ })
      child.stdout.on('data', (chunk: Buffer) => {
        if (this.childGeneration !== generation) return
        try {
          parser.consume(chunk, (event) => {
            this.handleGatewayEvent(event, finishStart)
          })
        } catch (error) {
          this.pushLog(`[desktop] 协议解析失败: ${error instanceof Error ? error.message : String(error)}`)
        }
      })

      child.once('error', (error) => {
        if (this.childGeneration !== generation) {
          finishStart()
          return
        }
        if (this.child === child) {
          this.child = undefined
        }
        this.setSnapshot({
          phase: 'error',
          title: '无法启动 Keiko Gateway',
          message: error.message,
          canRetryStop: false,
          recentLogs: [...this.recentLogs],
        })
        finishStart()
      })

      // close 晚于进程 exit 和 stdio 数据；回执和实际退出无论谁先到都能核对。
      child.once('close', (code, signal) => {
        if (this.childGeneration !== generation) {
          finishStart()
          return
        }
        flushStderrRemainder()
        if (this.child === child) this.child = undefined
        const pending = this.pendingStop
        if (pending) {
          clearTimeout(pending.timer)
          this.pendingStop = undefined
          if (pending.acknowledged && code === 0 && signal === null) {
            this.managedStopConfirmed = true
            this.setSnapshot({ phase: 'idle' })
            pending.resolve()
          } else {
            const error = new Error('未确认 Gateway 正常停机，已取消安装或退出。')
            this.setSnapshot({ phase: 'error', title: 'Keiko 服务停机失败', message: error.message,
              canRetryStop: false, recentLogs: [...this.recentLogs] })
            pending.reject(error)
          }
        } else if (this.snapshot.phase === 'error') {
          this.refreshErrorLogs()
        } else if (this.snapshot.phase !== 'idle') {
          this.setSnapshot({
            phase: 'error',
            title: 'Keiko Gateway 意外退出',
            message: `服务进程已结束（退出码 ${code ?? 'null'}${signal ? `，信号 ${signal}` : ''}）。可查看日志后重新启动。`,
            canRetryStop: false,
            recentLogs: [...this.recentLogs],
          })
        }
        finishStart()
      })

      this.sendCommand({
        version: 1,
        type: 'start',
        env: this.runtimeEnv.environment,
        dataRoot: this.runtimeEnv.dataRoot,
      })
    })
  }

  /**
   * 处理子进程上报的控制帧事件：
   * - 主动停机完成或零退出码正常停机时回到 idle；
   * - 启动失败后子进程清理收尾发出的 stopped 事件不得覆盖既有的 error 快照，避免壳层页退回转圈状态。
   */
  private handleGatewayEvent(event: KeikoDesktopEvent, finishStart: () => void): void {
    if (!event || event.version !== 1) return
    if (event.type === 'ready') {
      if (this.pendingStop) return
      const origin = new URL(event.url).origin
      this.setSnapshot({
        phase: 'ready',
        mode: 'managed',
        url: event.url,
        origin,
        gateway: event.gateway,
      })
      finishStart()
      return
    }
    if (event.type === 'stopped') {
      if (this.pendingStop) {
        if (event.requestId === this.pendingStop.requestId) this.pendingStop.acknowledged = event.exitCode === 0
        return
      }
      if (this.snapshot.phase === 'error') {
        this.refreshErrorLogs()
        finishStart()
        return
      }
      if (event.exitCode !== 0) {
        this.setSnapshot({
          phase: 'error',
          title: 'Keiko Gateway 启动失败',
          message: `服务进程异常结束（退出码 ${event.exitCode}）。可查看日志后重新启动。`,
          canRetryStop: false,
          recentLogs: [...this.recentLogs],
        })
        finishStart()
        return
      }
      this.setSnapshot({ phase: 'idle' })
      finishStart()
      return
    }
    if (event.type === 'failure') {
      if (event.stage === 'stopping') {
        if (this.pendingStop && event.requestId !== this.pendingStop.requestId) return
        if (this.pendingStop) {
          clearTimeout(this.pendingStop.timer)
          const pending = this.pendingStop
          this.pendingStop = undefined
          pending.reject(new Error(event.message))
        }
        this.setSnapshot({
          phase: 'error',
          title: 'Keiko 服务停机失败',
          message: event.message,
          canRetryStop: true,
          recentLogs: [...this.recentLogs],
        })
        return
      }
      this.setSnapshot({
        phase: 'error',
        title: 'Keiko Gateway 启动失败',
        message: event.message,
        canRetryStop: false,
        recentLogs: [...this.recentLogs],
      })
      finishStart()
    }
  }

  /** 将 `failure` 之后异步冲刷出的 stderr 补充同步到当前错误快照。 */
  private refreshErrorLogs(): void {
    if (this.snapshot.phase !== 'error') return
    const prev = this.snapshot.recentLogs
    if (prev.length === this.recentLogs.length && prev.at(-1) === this.recentLogs.at(-1)) return
    this.setSnapshot({ ...this.snapshot, recentLogs: [...this.recentLogs] })
  }

  private sendCommand(command: KeikoDesktopCommand): void {
    const child = this.child
    if (!child || child.stdin.destroyed) return
    child.stdin.write(encodeJsonLineFrame(command), (error) => {
      if (error && !child.stdin.destroyed) child.stdin.destroy()
    })
  }

  private pushLog(line: string): void {
    this.recentLogs.push(line)
    if (this.recentLogs.length > MAX_RECENT_LOGS) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_RECENT_LOGS)
    }
    console.error(`[gateway] ${line}`)
  }

  private setSnapshot(next: GatewaySupervisorSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) {
      try { listener(next) } catch { /* 单个订阅方异常不影响状态流转 */ }
    }
  }
}

/** 探测同一标准数据目录是否已有已鉴权的外部本地 Gateway（如 CLI 或服务模式）。 */
export async function probeExternalLocalGateway(dataRoot: string): Promise<ExternalGatewayInstance | null> {
  const runtimePath = path.join(dataRoot, 'runtime', 'gateway.json')
  const tokenPath = path.join(dataRoot, 'config', 'gateway-token')
  if (!fs.existsSync(runtimePath) || !fs.existsSync(tokenPath)) return null

  let runtime: GatewayRuntimeMetadata
  let token: string
  try {
    runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as GatewayRuntimeMetadata
    token = fs.readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return null
  }
  if (!runtime || typeof runtime.pid !== 'number' || !token) return null
  try { process.kill(runtime.pid, 0) } catch { return null }

  const host = runtime.host === '::' ? '::1' : ['0.0.0.0', 'localhost'].includes(runtime.host) ? '127.0.0.1' : runtime.host
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) return null
  const url = getGatewayBaseUrl({ ...runtime, host })
  try {
    const body = await loopbackGetJson(url, '/v1/gateway/status', token)
    if (!isGatewayResponse(body) || body.code !== 0) return null
    const gateway = body.data as GatewayStatusResponse
    if (!gateway || gateway.instanceId !== runtime.instanceId || gateway.pid !== runtime.pid || gateway.state !== 'ready') {
      return null
    }
    return { url, origin: new URL(url).origin, gateway }
  } catch {
    return null
  }
}

async function loopbackGetJson(baseUrl: string, requestPath: string, token: string): Promise<unknown> {
  const agent = new Agent({ proxyEnv: {}, keepAlive: false })
  try {
    return await new Promise((resolve, reject) => {
      const call = request(`${baseUrl}${requestPath}`, {
        agent,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': DEFAULT_USER_AGENT },
      })
      const timer = setTimeout(() => call.destroy(new Error('本机 Gateway 请求超时。')), 4_000)
      call.once('close', () => clearTimeout(timer))
      call.once('error', () => reject(new Error('无法直连本机 Gateway。')))
      call.once('response', (response) => {
        if (response.statusCode !== 200) {
          response.resume()
          reject(new Error(`本机 Gateway 返回 HTTP ${response.statusCode ?? 0}。`))
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 512 * 1024) call.destroy(new Error('响应过大。'))
          else chunks.push(chunk)
        })
        response.once('error', () => reject(new Error('响应读取中断。')))
        response.once('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) }
          catch { reject(new Error('响应不是有效 JSON。')) }
        })
      })
      call.end()
    })
  } finally {
    agent.destroy()
  }
}
