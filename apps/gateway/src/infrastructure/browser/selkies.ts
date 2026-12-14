import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserEnvironmentIssue, BrowserServerSignal } from '@keiko/protocol/gateway'
import { checkSelkiesPort, type SelkiesTarget } from './environment.js'
import { groupExists, terminateProcessGroup, type PrivateBrowserDisplay } from './process.js'
import { SelkiesSignaling, type BrowserMedia, type MediaPeer } from './selkies-signaling.js'

/** 2.3.0 的 UDP 复用与采集设置。仅绑定私有 Unix socket，不启用额外 TCP 服务。 */
export function selkiesArgs(target: SelkiesTarget, socketPath: string, display: PrivateBrowserDisplay): string[] {
  return [
    '--mode=webrtc', '--enable-dual-mode=false', '--unix-socket=' + socketPath, '--enable-basic-auth=false',
    '--webrtc-udp-mux-port=' + target.udpPort, '--webrtc-public-ip=' + target.publicIp,
    '--webrtc-ice-lite=true', '--webrtc-pacer=true', '--turn-host=', '--turn-shared-secret=', '--stun-host=',
    '--encoder=h264enc', '--framerate=30-30', '--video-bitrate=6000,500-6000', '--rate-control-mode=cbr',
    '--congestion-control=true', '--use-paint-over-quality=true', '--video-paintover-crf=18',
    '--wayland=false', '--wm=false', '--desktop=false', '--session-switch=false', '--enable-resize=false|locked',
    '--manual-width=' + display.width, '--manual-height=' + display.height, '--second-screen=false|locked',
    '--enable-cursors=false|locked', '--enable-clipboard=false', '--enable-binary-clipboard=false|locked',
    '--file-transfers=none', '--gamepad-enabled=false|locked', '--command-enabled=false|locked', '--printing-enabled=false|locked',
    '--enable-sharing=true', '--enable-shared=true', '--enable-collab=false|locked',
    '--audio-enabled=false|locked', '--microphone-enabled=false|locked', '--webcam-enabled=false|locked',
  ]
}

/** 一代私有显示只配一个进程。启动失败、授权故障或异常退出都由浏览器所有者统一回收。 */
export class SelkiesMedia implements BrowserMedia {
  private directory?: string
  private child?: ChildProcess
  private signaling?: SelkiesSignaling
  private exited = false
  private stopping = false
  private ready = false

  constructor(
    private readonly target: SelkiesTarget,
    private readonly display: PrivateBrowserDisplay,
    private readonly failed: (issue: BrowserEnvironmentIssue) => void,
  ) {}

  async start(): Promise<void> {
    // Linux 的 Unix socket 路径长度有限。独立 0700 目录也隔离应用配置和运行文件。
    const directory = this.directory = await mkdtemp('/tmp/keiko-rtc-')
    const socketPath = directory + '/media.sock'
    const master = randomBytes(32).toString('base64url')
    const child = this.child = spawn(this.target.executable, selkiesArgs(this.target, socketPath, this.display), {
      cwd: directory, shell: false, detached: true, stdio: 'ignore',
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: directory, XDG_RUNTIME_DIR: directory,
        DISPLAY: this.display.display, XAUTHORITY: this.display.xauthPath, SELKIES_MASTER_TOKEN: master,
      },
    })
    const exit = () => {
      if (this.exited) return
      this.exited = true
      if (this.ready && !this.stopping) this.failed('video-capture-failed')
    }
    child.once('exit', exit)
    child.once('error', () => { if (!child.pid) exit() })
    const signaling = this.signaling = new SelkiesSignaling(socketPath, master, this.target, () => {
      // 无法确认撤权时直接终结媒体，不能只断开信令后让已有 UDP 会话继续。
      if (!this.exited) child.kill('SIGKILL')
      this.failed('video-capture-failed')
    })
    const deadline = performance.now() + 12_000
    let initialized = false
    while (!this.exited && performance.now() < deadline) {
      try {
        if (!initialized) {
          await signaling.initialize()
          initialized = true
        }
        if (await signaling.ready() && !this.exited) {
          this.ready = true
          return
        }
      } catch { /* 等待本机 socket 建立和 ICE 复用端口绑定。 */ }
      await delay(100)
    }
    // 区分探测后端口被抢占和一般启动故障；先释放自己的绑定再检查。
    await this.close()
    this.failed(await checkSelkiesPort(this.target.udpPort) ?? 'selkies-start-failed')
    throw new Error('Selkies failed to start')
  }

  connect(send: (message: BrowserServerSignal) => void, end: () => void): MediaPeer {
    if (!this.signaling || !this.ready || this.stopping || this.exited) throw new Error('Selkies unavailable')
    return this.signaling.connect(send, end)
  }

  async close(): Promise<void> {
    this.stopping = true
    this.signaling?.close()
    const child = this.child
    if (child?.pid) {
      const pid = child.pid
      const stopped = await terminateProcessGroup(child, () => this.exited, () => this.exited && !groupExists(pid), 1500, 2500)
      if (!stopped) throw new Error('Selkies shutdown unconfirmed')
      this.child = undefined
    }
    if (this.directory) await rm(this.directory, { recursive: true, force: true })
  }
}
