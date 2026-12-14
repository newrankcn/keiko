import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserEnvironmentIssue, BrowserServerSignal, BrowserViewport } from '@keiko/protocol/gateway'
import { checkSelkiesPort, type SelkiesTarget } from './environment.js'
import {
  groupExists, terminateProcessGroup,
  type BrowserDiagnosticLogger,
} from './process.js'
import {
  SelkiesSignaling, type BrowserMedia, type MediaConnectOptions, type MediaPeer, type WaylandBrowserDisplay,
} from './selkies-signaling.js'

const MAX_OUTPUT_DIAGNOSTIC_CHARS = 4096
const WAYLAND_SOCKET_NAME = 'wayland-0'

interface BoundedOutputCapture {
  readonly read: () => string
  readonly waitForEnd: (timeoutMs: number) => Promise<void>
  readonly close: () => void
}

/** 持续消费 Selkies stdout/stderr 并仅保留脱敏后的尾部有界摘要，既避免管道阻塞又保留启动与运行故障诊断。 */
function attachBoundedOutput(
  streams: readonly (Readable | null | undefined)[],
  secret: string,
): BoundedOutputCapture {
  let collected = ''
  let pending = 0
  const waiters = new Set<() => void>()
  const finishAll = () => {
    for (const resolve of waiters) resolve()
    waiters.clear()
  }
  const active: Array<{ readonly stream: Readable; readonly onData: (chunk: Buffer | string) => void; readonly onDone: () => void }> = []
  for (const stream of streams) {
    if (!stream) continue
    pending += 1
    let done = false
    const onDone = () => {
      if (done) return
      done = true
      pending -= 1
      if (pending <= 0) finishAll()
    }
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return
      collected += text
      if (collected.length > MAX_OUTPUT_DIAGNOSTIC_CHARS) {
        collected = collected.slice(-MAX_OUTPUT_DIAGNOSTIC_CHARS)
      }
    }
    stream.on('data', onData)
    stream.once('end', onDone)
    stream.once('close', onDone)
    stream.on('error', onDone)
    active.push({ stream, onData, onDone })
  }
  return {
    read: () => (secret ? collected.replaceAll(secret, '[REDACTED]') : collected).trim(),
    waitForEnd: async (timeoutMs: number) => {
      if (pending <= 0) return
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          waiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, timeoutMs)
        timer.unref()
        waiters.add(done)
      })
    },
    close: () => {
      for (const { stream, onData, onDone } of active) {
        stream.off('data', onData)
        stream.off('end', onDone)
        stream.off('close', onDone)
        stream.off('error', onDone)
        stream.destroy()
      }
      active.length = 0
      pending = 0
      finishAll()
    },
  }
}

/** 2.3.0 的原生 Wayland 合成器、UDP 复用与动态分辨率设置；仅绑定私有 Unix socket，不启用额外 TCP 服务。 */
export function selkiesArgs(target: SelkiesTarget, socketPath: string): string[] {
  return [
    '--mode=webrtc', '--enable-dual-mode=false', '--unix-socket=' + socketPath, '--enable-basic-auth=false',
    '--webrtc-udp-mux-port=' + target.udpPort, '--webrtc-public-ip=' + target.publicIp,
    '--webrtc-ice-lite=true', '--webrtc-pacer=true', '--turn-host=', '--turn-shared-secret=', '--stun-host=',
    '--encoder=h264enc', '--framerate=30-30', '--video-bitrate=6000,500-6000', '--rate-control-mode=cbr',
    '--congestion-control=true', '--use-paint-over-quality=true', '--video-paintover-crf=18',
    '--wayland=true', '--wayland-socket-index=0', '--wm=false', '--desktop=false', '--session-switch=false',
    '--enable-resize=true', '--second-screen=false|locked',
    '--enable-cursors=false|locked', '--enable-clipboard=false', '--enable-binary-clipboard=false|locked',
    '--file-transfers=none', '--gamepad-enabled=false|locked', '--command-enabled=false|locked', '--printing-enabled=false|locked',
    '--enable-sharing=true', '--enable-shared=true', '--enable-collab=false|locked',
    '--audio-enabled=false|locked', '--microphone-enabled=false|locked', '--webcam-enabled=false|locked',
  ]
}

async function isUnixSocket(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isSocket()
  } catch {
    return false
  }
}

/** 一代托管浏览器独享一个 Selkies 原生 Wayland 媒体进程，由浏览器所有者在 Chrome 之前启动并在之后回收。 */
export class SelkiesMedia implements BrowserMedia {
  private directory?: string
  private child?: ChildProcess
  private outputCapture?: BoundedOutputCapture
  private signaling?: SelkiesSignaling
  private viewport: BrowserViewport
  private exited = false
  private stopping = false
  private ready = false

  constructor(
    private readonly target: SelkiesTarget,
    initialViewport: BrowserViewport,
    private readonly failed: (issue: BrowserEnvironmentIssue) => void,
    private readonly logger?: BrowserDiagnosticLogger,
  ) {
    this.viewport = { width: initialViewport.width, height: initialViewport.height }
  }

  async start(): Promise<WaylandBrowserDisplay> {
    // Linux 的 Unix socket 路径长度有限；独立 0700 目录同时用作 XDG_RUNTIME_DIR 承载私有 wayland-0 套接字。
    const directory = this.directory = await mkdtemp('/tmp/keiko-rtc-')
    const socketPath = path.join(directory, 'media.sock')
    const waylandSocketPath = path.join(directory, WAYLAND_SOCKET_NAME)
    const master = randomBytes(32).toString('base64url')
    const child = this.child = spawn(this.target.executable, selkiesArgs(this.target, socketPath), {
      cwd: directory, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: directory, XDG_RUNTIME_DIR: directory,
        SELKIES_MASTER_TOKEN: master,
      },
    })
    const outputCapture = this.outputCapture = attachBoundedOutput([child.stdout, child.stderr], master)
    let exitCode: number | null = null
    let signalCode: NodeJS.Signals | null = null
    let spawnError: Error | undefined
    const exit = (code: number | null = null, signal: NodeJS.Signals | null = null) => {
      if (this.exited) return
      exitCode = code
      signalCode = signal
      this.exited = true
      if (this.ready && !this.stopping) {
        void outputCapture.waitForEnd(50).then(() => {
          if (this.stopping) return
          const output = outputCapture.read()
          this.logger?.log('error', 'ManagedBrowser', 'Selkies 媒体进程运行中异常退出', {
            pid: child.pid,
            udpPort: this.target.udpPort,
            exitCode,
            signal: signalCode,
            ...(output ? { output } : {}),
          })
          this.failed('video-capture-failed')
        })
      }
    }
    child.once('exit', (code, signal) => exit(code, signal))
    child.once('error', (error) => {
      spawnError = error
      if (!child.pid) exit()
    })
    const signaling = this.signaling = new SelkiesSignaling(socketPath, master, this.target, () => {
      // 无法确认撤权时直接终结媒体，不能只断开信令后让已有 UDP 会话继续。
      if (!this.exited) child.kill('SIGKILL')
      this.failed('video-capture-failed')
    })
    const deadline = performance.now() + 12_000
    let initialized = false
    let waylandSocketReady = false
    let lastReadyStatus: number | undefined
    let lastError: string | undefined
    while (!this.exited && performance.now() < deadline) {
      try {
        if (!initialized) {
          await signaling.initialize()
          initialized = true
          lastError = undefined
        }
        const status = await signaling.readyStatus()
        lastReadyStatus = status
        lastError = undefined
        waylandSocketReady = await isUnixSocket(waylandSocketPath)
        if (status === 204 && waylandSocketReady && !this.exited) {
          this.ready = true
          try {
            this.viewport = await signaling.primeInitialViewport(this.viewport)
          } catch (primeError) {
            this.logger?.log('warn', 'ManagedBrowser', 'Selkies 初始视口信令预热失败，保留目标视口继续启动', {
              viewport: this.viewport,
              error: primeError instanceof Error ? primeError.message : String(primeError),
            })
          }
          if (this.exited) break
          return {
            runtimeDir: directory,
            waylandDisplay: WAYLAND_SOCKET_NAME,
            width: this.viewport.width,
            height: this.viewport.height,
          }
        }
      } catch (error) {
        // 等待本机 socket 建立、Wayland 合成器就绪与 ICE 复用端口绑定，同时保留最后一次探测错误用于诊断。
        lastError = error instanceof Error ? error.message : String(error)
      }
      await delay(100)
    }
    if (this.exited) await outputCapture.waitForEnd(50)
    const output = outputCapture.read()
    // 区分探测后端口被抢占和一般启动故障；先释放自己的绑定再检查。
    await this.close()
    const portIssue = await checkSelkiesPort(this.target.udpPort)
    this.logger?.log('error', 'ManagedBrowser', 'Selkies 媒体进程启动超时或失败', {
      pid: child.pid,
      udpPort: this.target.udpPort,
      exited: this.exited,
      exitCode,
      signal: signalCode,
      initialized,
      waylandSocketReady,
      ...(lastReadyStatus !== undefined ? { lastReadyStatus } : {}),
      ...(spawnError ? { spawnError: spawnError.message } : {}),
      ...(lastError ? { lastError } : {}),
      ...(portIssue ? { portIssue } : {}),
      ...(output ? { output } : {}),
    })
    this.failed(portIssue ?? 'selkies-start-failed')
    throw new Error('Selkies failed to start')
  }

  connect(send: (message: BrowserServerSignal) => void, end: () => void, options?: MediaConnectOptions): MediaPeer {
    if (!this.signaling || !this.ready || this.stopping || this.exited) throw new Error('Selkies unavailable')
    return this.signaling.connect(send, end, options)
  }

  /**
   * 同步目标视口：尚无在线控制端时通过 WebRTC 信令握手预热主屏几何；
   * 已有在线控制端时直接返回规范化视口，由该控制端的 WebRTC `input` 通道下发 `r,<W>x<H>` 完成实时缩放。
   */
  async resize(viewport: BrowserViewport): Promise<BrowserViewport> {
    if (!this.signaling || !this.ready || this.stopping || this.exited) throw new Error('Selkies unavailable')
    const target = { width: viewport.width, height: viewport.height }
    if (!this.signaling.hasControllerPeer()) {
      try {
        this.viewport = await this.signaling.primeInitialViewport(target)
        return this.viewport
      } catch (primeError) {
        this.logger?.log('warn', 'ManagedBrowser', 'Selkies 预热视口同步失败，将在控制端接入后继续对齐', {
          viewport: target,
          error: primeError instanceof Error ? primeError.message : String(primeError),
        })
      }
    }
    this.viewport = target
    return this.viewport
  }

  async close(): Promise<void> {
    this.stopping = true
    this.signaling?.close()
    const child = this.child
    try {
      if (child?.pid) {
        const pid = child.pid
        const stopped = await terminateProcessGroup(child, () => this.exited, () => this.exited && !groupExists(pid), 1500, 2500)
        if (!stopped) throw new Error('Selkies shutdown unconfirmed')
        this.child = undefined
      }
    } finally {
      this.outputCapture?.close()
      this.outputCapture = undefined
    }
    if (this.directory) await rm(this.directory, { recursive: true, force: true })
  }
}
