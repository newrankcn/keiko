import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { BROWSER_FRAME_MAX_JPEG_BYTES } from '@keiko/protocol/gateway'
import type { BrowserDiagnosticLogger } from './process.js'

const START_CODE_4 = Uint8Array.of(0x00, 0x00, 0x00, 0x01)
const MAX_PARSER_BUFFER_BYTES = BROWSER_FRAME_MAX_JPEG_BYTES * 2
const IDLE_STOP_GRACE_MS = 3_000
const MAX_FFMPEG_STDERR_CHARS = 2048

/** 构造 Linux 私有 Xvfb ffmpeg 参数时的可选调优参数。 */
export interface LinuxXvfbFfmpegOptions {
  readonly fps?: number
  readonly cpuCount?: number
}

/** 从 Linux 私有 Xvfb 采集 H.264 视频流所需的内部只读参数，不经 HTTP 暴露。 */
export interface BrowserVideoSource {
  readonly display: string
  readonly xauthPath: string
  readonly width: number
  readonly height: number
  readonly ffmpegExecutable: string
}

/** 已解析完成的单个 Annex-B H.264 Access Unit（可直接交给 WebCodecs VideoDecoder）。 */
export interface ParsedH264AccessUnit {
  readonly keyFrame: boolean
  readonly data: Uint8Array
}

/** 抽象视频采集会话，便于页面会话在生产接真实 ffmpeg 并在单测接入确定性替身。 */
export interface BrowserVideoCapture {
  setActive(active: boolean): void
  close(): void
}

function findStartCode(buffer: Uint8Array, from: number): { readonly index: number; readonly length: number } | null {
  const limit = buffer.length - 3
  for (let i = from; i <= limit; i++) {
    if (buffer[i] === 0 && buffer[i + 1] === 0) {
      if (buffer[i + 2] === 1) return { index: i, length: 3 }
      if (i + 3 < buffer.length && buffer[i + 2] === 0 && buffer[i + 3] === 1) return { index: i, length: 4 }
    }
  }
  return null
}

function concatNalus(nalus: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const nalu of nalus) total += START_CODE_4.length + nalu.length
  const output = new Uint8Array(total)
  let offset = 0
  for (const nalu of nalus) {
    output.set(START_CODE_4, offset)
    offset += START_CODE_4.length
    output.set(nalu, offset)
    offset += nalu.length
  }
  return output
}

/**
 * 增量式 H.264 Annex-B Access Unit 解析器：
 * - 兼容 3/4 字节起始码与跨块切分；
 * - 缓存最新 SPS/PPS 并自动拼装到每个 IDR 关键帧前；
 * - 按 AUD (type 9) 与 slice header 首宏块标记 (first_mb_in_slice === 0) 聚合多条带帧。
 */
export class H264AnnexBParser {
  private readonly onAccessUnit: (unit: ParsedH264AccessUnit) => void
  private buffer: Buffer = Buffer.alloc(0)
  private sps?: Uint8Array
  private pps?: Uint8Array
  private currentSlices: Uint8Array[] = []
  private currentSliceBytes = 0
  private currentIsKey = false

  constructor(onAccessUnit: (unit: ParsedH264AccessUnit) => void) {
    this.onAccessUnit = onAccessUnit
  }

  /** 喂入一段原始 Annex-B 字节流，立即回调所有已闭合的 Access Unit。 */
  push(chunk: Uint8Array): void {
    if (!chunk.length) return
    const nextLength = this.buffer.length + chunk.length
    if (nextLength > MAX_PARSER_BUFFER_BYTES) {
      this.reset()
      return
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk], nextLength) : Buffer.from(chunk)

    let start = findStartCode(this.buffer, 0)
    if (!start) {
      // 保留尾部最多 3 字节，避免起始码恰好被跨 chunk 截断。
      if (this.buffer.length > 3) this.buffer = this.buffer.subarray(this.buffer.length - 3)
      return
    }

    for (;;) {
      const next = findStartCode(this.buffer, start.index + start.length)
      if (!next) {
        this.buffer = Buffer.from(this.buffer.subarray(start.index))
        return
      }
      const nalu = this.buffer.subarray(start.index + start.length, next.index)
      if (nalu.length > 0) this.handleNalUnit(nalu)
      start = next
    }
  }

  /** 流结束时冲刷尾部残留的最后一个 NALU 与未输出帧。 */
  flush(): void {
    const start = findStartCode(this.buffer, 0)
    if (start) {
      const tail = this.buffer.subarray(start.index + start.length)
      if (tail.length > 0) this.handleNalUnit(tail)
    }
    this.buffer = Buffer.alloc(0)
    this.flushAccessUnit()
  }

  /** 清空所有缓存（异常流或重新采集时调用）。 */
  reset(): void {
    this.buffer = Buffer.alloc(0)
    this.sps = undefined
    this.pps = undefined
    this.currentSlices = []
    this.currentSliceBytes = 0
    this.currentIsKey = false
  }

  private handleNalUnit(nalu: Uint8Array): void {
    const nalType = nalu[0]! & 0x1f
    if (nalType === 9) {
      this.flushAccessUnit()
      return
    }
    if (nalType === 7) {
      this.flushAccessUnit()
      this.sps = Uint8Array.from(nalu)
      return
    }
    if (nalType === 8) {
      this.flushAccessUnit()
      this.pps = Uint8Array.from(nalu)
      return
    }
    if (nalType !== 5 && nalType !== 1) return

    const isKey = nalType === 5
    // H.264 规范 7.3.3：slice header 首字段 first_mb_in_slice 为 ue(v)，值为 0 时首 bit 为 1。
    const isFirstSlice = nalu.length >= 2 && (nalu[1]! & 0x80) !== 0
    if (this.currentSlices.length > 0 && (isFirstSlice || isKey !== this.currentIsKey)) {
      this.flushAccessUnit()
    }
    if (this.currentSlices.length === 0) this.currentIsKey = isKey
    if (this.currentSliceBytes + START_CODE_4.length + nalu.length > BROWSER_FRAME_MAX_JPEG_BYTES) {
      this.currentSlices = []
      this.currentSliceBytes = 0
      return
    }
    this.currentSlices.push(Uint8Array.from(nalu))
    this.currentSliceBytes += START_CODE_4.length + nalu.length
  }

  private flushAccessUnit(): void {
    if (!this.currentSlices.length) return
    const slices = this.currentSlices
    const keyFrame = this.currentIsKey
    this.currentSlices = []
    this.currentSliceBytes = 0

    let parts: Uint8Array[]
    if (keyFrame) {
      if (!this.sps || !this.pps) return
      parts = [this.sps, this.pps, ...slices]
    } else {
      parts = slices
    }
    const data = concatNalus(parts)
    if (data.length === 0 || data.length > BROWSER_FRAME_MAX_JPEG_BYTES) return
    this.onAccessUnit({ keyFrame, data })
  }
}

/**
 * 构造 Linux 私有 Xvfb 零延迟 H.264 编码的 ffmpeg 参数：
 * - 按宿主核数自适应线程与帧率（<=2 核限制单线程与 25 FPS，避免与 Chrome 软渲染争抢 CPU）；
 * - 输入侧禁用探测缓冲，输出侧强制 `-flush_packets 1`，防止小 P 帧滞留在 32 KiB AVIO 缓冲中造成突发丢帧。
 */
export function buildLinuxXvfbFfmpegArgs(
  source: BrowserVideoSource,
  options: LinuxXvfbFfmpegOptions = {},
): string[] {
  const cpuCount = options.cpuCount ?? availableParallelism()
  const lowCore = cpuCount <= 2
  const fps = options.fps ?? (lowCore ? 25 : 30)
  const threads = lowCore ? 1 : 2
  const gop = fps * 2
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-probesize', '32',
    '-analyzeduration', '0',
    '-fflags', 'nobuffer',
    '-thread_queue_size', '64',
    '-f', 'x11grab',
    '-draw_mouse', '0',
    '-framerate', String(fps),
    '-video_size', `${source.width}x${source.height}`,
    '-i', `${source.display}+0,0`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-threads', String(threads),
    '-profile:v', 'baseline',
    '-level', '4.0',
    '-pix_fmt', 'yuv420p',
    '-bf', '0',
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',
    '-x264-params', 'aud=1:repeat-headers=1',
    '-crf', '25',
    '-maxrate', '1800k',
    '-bufsize', '1800k',
    '-flush_packets', '1',
    '-flags', 'low_delay',
    '-f', 'h264',
    'pipe:1',
  ]
}

/**
 * Linux 私有 Xvfb 的按需 ffmpeg H.264 采集器：
 * - 仅在有 H.264 订阅者时拉起子进程，无订阅持续 3 秒后自动终止，保持零空闲 CPU；
 * - 独立进程组启动，不继承 Gateway 敏感环境变量，异常退出时只停视频轨而不影响浏览器。
 */
export class LinuxXvfbVideoCapture implements BrowserVideoCapture {
  private readonly source: BrowserVideoSource
  private readonly onFrame: (unit: ParsedH264AccessUnit) => void
  private readonly onFailure?: () => void
  private readonly logger?: BrowserDiagnosticLogger
  private readonly parser: H264AnnexBParser
  private child?: ChildProcess
  private idleTimer?: ReturnType<typeof setTimeout>
  private active = false
  private closed = false

  constructor(
    source: BrowserVideoSource,
    onFrame: (unit: ParsedH264AccessUnit) => void,
    onFailure?: () => void,
    logger?: BrowserDiagnosticLogger,
  ) {
    this.source = source
    this.onFrame = onFrame
    this.onFailure = onFailure
    this.logger = logger
    this.parser = new H264AnnexBParser(unit => {
      if (!this.closed && this.active) this.onFrame(unit)
    })
  }

  /** 按活跃订阅状态按需启动或延迟停机。 */
  setActive(active: boolean): void {
    if (this.closed || this.active === active) return
    this.active = active
    this.clearIdleTimer()
    if (active) {
      if (!this.child) this.startProcess()
    } else if (this.child) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined
        if (!this.active) this.stopProcess()
      }, IDLE_STOP_GRACE_MS)
      this.idleTimer.unref()
    }
  }

  /** 立即终止采集进程组与空闲定时器。 */
  close(): void {
    this.closed = true
    this.active = false
    this.clearIdleTimer()
    this.stopProcess()
  }

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private startProcess(): void {
    this.parser.reset()
    let child: ChildProcess
    try {
      child = spawn(this.source.ffmpegExecutable, buildLinuxXvfbFfmpegArgs(this.source), {
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          DISPLAY: this.source.display,
          XAUTHORITY: this.source.xauthPath,
          HOME: homedir(),
          TMPDIR: tmpdir(),
          PATH: '/usr/local/bin:/usr/bin:/bin',
        },
      })
    } catch (error) {
      this.logger?.log('warn', 'ManagedBrowser', '启动 ffmpeg H.264 采集失败，已降级为 JPEG', { error })
      this.onFailure?.()
      return
    }
    this.child = child
    let stderrTail = ''
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return
      stderrTail += text
      if (stderrTail.length > MAX_FFMPEG_STDERR_CHARS) {
        stderrTail = stderrTail.slice(-MAX_FFMPEG_STDERR_CHARS)
      }
    })
    child.stderr?.on('error', () => undefined)
    const stdout = child.stdout
    stdout?.on('data', (chunk: Buffer) => {
      if (this.child === child && !this.closed) this.parser.push(chunk)
    })
    const onStop = (codeOrError?: number | Error | null, signal?: NodeJS.Signals | null) => {
      if (this.child !== child) return
      this.child = undefined
      child.stderr?.destroy()
      this.parser.reset()
      if (!this.closed && this.active) {
        const stderr = stderrTail.trim()
        this.logger?.log('warn', 'ManagedBrowser', 'ffmpeg H.264 采集进程异常退出，已降级为 JPEG', {
          exitCode: typeof codeOrError === 'number' ? codeOrError : null,
          signal: signal ?? null,
          ...(codeOrError instanceof Error ? { error: codeOrError.message } : {}),
          ...(stderr ? { stderr } : {}),
        })
        this.onFailure?.()
      }
    }
    child.once('close', (code, signal) => onStop(code, signal))
    child.once('error', error => onStop(error))
  }

  private stopProcess(): void {
    const child = this.child
    this.child = undefined
    this.parser.reset()
    if (!child) return
    child.stdout?.destroy()
    child.stderr?.destroy()
    const pid = child.pid
    if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-pid, 'SIGTERM') } catch { /* 进程组可能已退出。 */ }
      const forceKill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(-pid, 'SIGKILL') } catch { /* 进程组已退出。 */ }
        }
      }, 1000)
      forceKill.unref()
    }
  }
}
