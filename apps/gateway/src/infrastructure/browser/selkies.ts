import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserEnvironmentIssue, BrowserViewport } from '@keiko/protocol/gateway'
import type { SelkiesTarget } from './environment.js'
import {
  groupExists, terminateProcessGroup,
  type BrowserDiagnosticLogger,
} from './process.js'
import {
  computeSelkiesPerViewerBitrateKbps, MIN_VIDEO_BITRATE_KBPS, SelkiesStreamBridge,
  type BrowserMedia, type MediaControlEventCallbacks, type MediaViewer, type MediaViewerCallbacks,
  type WaylandBrowserDisplay,
} from './selkies-stream.js'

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

/** 启动时即启用内置 Wayland 窗口管理器（单应用最大化锁定）、原生光标与纯文本剪贴板，并限制初始码率范围。 */
export function selkiesArgs(socketPath: string): string[] {
  const maxKbps = computeSelkiesPerViewerBitrateKbps(1)
  return [
    '--mode=websockets', '--enable-dual-mode=false', '--unix-socket=' + socketPath, '--enable-basic-auth=false',
    // 在固定 2 Mbps 单路预算下锁定 30 FPS 采集，提高单帧码率余量并降低编码负载与突发抖动。
    '--encoder=h264enc', '--framerate=30-30', `--video-bitrate=${maxKbps},${MIN_VIDEO_BITRATE_KBPS}-${maxKbps}`, '--rate-control-mode=cbr',
    '--congestion-control=true', '--use-paint-over-quality=true', '--video-paintover-crf=18',
    '--wayland=true', '--wayland-socket-index=0',
    // 启用 Selkies 内置 Wayland 窗口管理器，将原生 Chrome 锁定为最大化单应用，关闭桌面外壳、WM 边框、菜单与快捷键。
    '--wm=true', '--desktop=false|locked', '--session-switch=false',
    '--wm-maximize=true|locked', '--wm-decorations=false', '--wm-menus=false', '--wm-keybinds=false',
    '--enable-resize=true', '--second-screen=false|locked',
    // 开启原生 Wayland 光标与纯文本剪贴板（由 Gateway 按活跃租约门控），禁用二进制/图片剪贴板。
    '--enable-cursors=true', '--enable-clipboard=true', '--enable-binary-clipboard=false|locked',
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

/** 一代托管浏览器独享一个 Selkies 原生 Wayland + WebSockets 媒体进程，由浏览器所有者在 Chrome 之前启动并在之后回收。 */
export class SelkiesMedia implements BrowserMedia {
  private directory?: string
  private child?: ChildProcess
  private outputCapture?: BoundedOutputCapture
  private bridge?: SelkiesStreamBridge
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
    const directory = this.directory = await mkdtemp('/tmp/keiko-ws-')
    if (this.target.stateHome) {
      await mkdir(this.target.stateHome, { recursive: true, mode: 0o700 })
    }
    const socketPath = path.join(directory, 'media.sock')
    const waylandSocketPath = path.join(directory, WAYLAND_SOCKET_NAME)
    const master = randomBytes(32).toString('base64url')
    const child = this.child = spawn(this.target.executable, selkiesArgs(socketPath), {
      cwd: directory, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: directory, XDG_RUNTIME_DIR: directory,
        ...(this.target.stateHome ? { XDG_STATE_HOME: this.target.stateHome } : {}),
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
    const bridge = this.bridge = new SelkiesStreamBridge(
      socketPath,
      master,
      this.viewport,
      () => {
        if (!this.exited) child.kill('SIGKILL')
        this.failed('video-capture-failed')
      },
    )
    const deadline = performance.now() + 12_000
    let initialized = false
    let waylandSocketReady = false
    let lastHealthStatus: number | undefined
    let lastError: string | undefined
    while (!this.exited && performance.now() < deadline) {
      try {
        if (!initialized) {
          await bridge.initialize()
          initialized = true
          lastError = undefined
        }
        const status = await bridge.healthStatus()
        lastHealthStatus = status
        lastError = undefined
        waylandSocketReady = await isUnixSocket(waylandSocketPath)
        if (status === 200 && waylandSocketReady && !this.exited) {
          // 未收到合成器的尺寸回报时继续等待，不能把目标尺寸当作实际视口交给浏览器。
          this.viewport = await bridge.resize(this.viewport)
          if (this.exited) break
          this.ready = true
          return {
            runtimeDir: directory,
            waylandDisplay: WAYLAND_SOCKET_NAME,
            width: this.viewport.width,
            height: this.viewport.height,
          }
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await delay(100)
    }
    if (this.exited) await outputCapture.waitForEnd(50)
    const output = outputCapture.read()
    await this.close()
    this.logger?.log('error', 'ManagedBrowser', 'Selkies 媒体进程启动超时或失败', {
      pid: child.pid,
      exited: this.exited,
      exitCode,
      signal: signalCode,
      initialized,
      waylandSocketReady,
      ...(lastHealthStatus !== undefined ? { lastHealthStatus } : {}),
      ...(spawnError ? { spawnError: spawnError.message } : {}),
      ...(lastError ? { lastError } : {}),
      ...(output ? { output } : {}),
    })
    this.failed('selkies-start-failed')
    throw new Error('Selkies failed to start')
  }

  attachViewer(callbacks: MediaViewerCallbacks): MediaViewer {
    if (!this.bridge || !this.ready || this.stopping || this.exited) throw new Error('Selkies unavailable')
    return this.bridge.attachViewer(callbacks)
  }

  setControlEventCallbacks(callbacks?: MediaControlEventCallbacks): void {
    this.bridge?.setControlEventCallbacks(callbacks)
  }

  async sendInput(commands: readonly string[]): Promise<void> {
    if (!this.bridge || !this.ready || this.stopping || this.exited) throw new Error('Selkies unavailable')
    await this.bridge.sendInput(commands)
  }

  async resize(viewport: BrowserViewport): Promise<BrowserViewport> {
    if (!this.bridge || !this.ready || this.stopping || this.exited) throw new Error('Selkies unavailable')
    this.viewport = await this.bridge.resize(viewport)
    return this.viewport
  }

  async close(): Promise<void> {
    this.stopping = true
    this.bridge?.close()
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
