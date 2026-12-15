import { useEffect, useState } from 'react'
import type { BrowserStreamStats } from '@keiko/protocol/gateway'

/** 解码按输出计，绘制按画布提交批次计；接收到绘制的耗时不含网络与屏幕扫描。 */
export interface BrowserVideoCounters {
  readonly timestamp: number
  readonly framesDecoded: number
  readonly framesPainted: number
  readonly totalHeldMs: number
  readonly bytesReceived: number
  readonly totalDecodeMs: number
  readonly framesDropped: number
  readonly decodeQueue?: number
  readonly keyframeWaits?: number
  readonly inputFailures?: number
  readonly serverStats?: BrowserStreamStats
}

/** 对累计计数做区间差分，静止时显示零帧率，不沿用上一段滚动的速度。 */
export function computeBrowserVideoMetrics(current: BrowserVideoCounters, previous?: BrowserVideoCounters) {
  const duration = previous ? current.timestamp - previous.timestamp : 0
  const delta = (next: number, prev?: number) => duration > 0 && prev !== undefined ? Math.max(0, next - prev) : undefined
  const frames = delta(current.framesDecoded, previous?.framesDecoded)
  const paints = delta(current.framesPainted, previous?.framesPainted)
  const heldMs = delta(current.totalHeldMs, previous?.totalHeldMs)
  const bytes = delta(current.bytesReceived, previous?.bytesReceived)
  const decodeMs = delta(current.totalDecodeMs, previous?.totalDecodeMs)
  const dropped = delta(current.framesDropped, previous?.framesDropped)
  return {
    fps: frames !== undefined ? Math.round(frames * 1000 / duration) : undefined,
    paintFps: paints !== undefined ? Math.round(paints * 1000 / duration) : undefined,
    heldMs: paints && heldMs !== undefined ? (heldMs / paints).toFixed(1) : undefined,
    mbps: bytes !== undefined ? (bytes * 8 / duration / 1000).toFixed(2) : undefined,
    decodeMs: frames && decodeMs !== undefined ? (decodeMs / frames).toFixed(1) : undefined,
    dropped,
    diagnostics: current.serverStats?.diagnostics,
    decodeQueue: current.decodeQueue,
    keyframeWaits: current.keyframeWaits,
    inputFailures: current.inputFailures,
    targetMbps: current.serverStats ? (current.serverStats.targetBitrateKbps / 1000).toFixed(2) : undefined,
    maxMbps: current.serverStats ? (current.serverStats.maxBitrateKbps / 1000).toFixed(1) : undefined,
    viewerCount: current.serverStats?.viewerCount,
  }
}

/** 折叠时停止采样，避免诊断面板影响日常滚动。 */
export function BrowserVideoStats({ connected, readCounters }: {
  connected: boolean
  readCounters: () => BrowserVideoCounters
}) {
  const [expanded, setExpanded] = useState(false)
  const [metrics, setMetrics] = useState<ReturnType<typeof computeBrowserVideoMetrics>>()

  useEffect(() => {
    setMetrics(undefined)
    if (!expanded || !connected) return
    let previous = readCounters()
    const timer = setInterval(() => {
      const current = readCounters()
      setMetrics(computeBrowserVideoMetrics(current, previous))
      previous = current
    }, 1000)
    return () => clearInterval(timer)
  }, [connected, expanded, readCounters])

  const diagnostics = metrics?.diagnostics

  return <details className="shrink-0" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground" title="视频流实时性能诊断">
      视频流
    </summary>
    <div className="absolute right-2 top-full z-30 mt-1 max-h-[70vh] w-64 max-w-[calc(100%-1rem)] overflow-y-auto rounded-lg border border-border bg-popover p-3 text-xs text-popover-foreground shadow-md">
      <p className="font-medium">H.264 · WebSocket · {connected ? '已连接' : '等待连接'}</p>
      <dl className="mt-2 grid grid-cols-2 gap-y-1 tabular-nums">
        <dt>解码帧率</dt><dd>{metrics?.fps ?? '—'} FPS</dd>
        <dt>画布绘制帧率</dt><dd>{metrics?.paintFps ?? '—'} FPS</dd>
        <dt>接收至绘制</dt><dd>{metrics?.heldMs ?? '—'} ms</dd>
        <dt>接收码率</dt><dd>{metrics?.mbps ?? '—'} Mbps</dd>
        <dt>单路码率上限</dt><dd>{metrics?.targetMbps ? `${metrics.targetMbps} Mbps` : '—'}</dd>
        <dt>总出口预算</dt><dd>{metrics?.maxMbps ? `${metrics.maxMbps} Mbps` : '—'}</dd>
        <dt>每帧解码</dt><dd>{metrics?.decodeMs ?? '—'} ms</dd>
        <dt>解码排队</dt><dd>{metrics?.decodeQueue ?? '—'} 帧</dd>
        <dt>本次采样丢帧</dt><dd>{metrics?.dropped ?? '—'}</dd>
        <dt>解码等关键帧</dt><dd>{metrics?.keyframeWaits ?? '—'} 次</dd>
        <dt>输入失败</dt><dd>{metrics?.inputFailures ?? '—'} 次</dd>
      </dl>
      <dl className="mt-2 grid grid-cols-2 gap-y-1 border-t border-border pt-2 tabular-nums">
        <dt>帧确认往返</dt><dd>{diagnostics?.frameAckMs ?? '—'} ms</dd>
        <dt title="帧确认往返扣除客户端持帧时间，含代理及排队开销">估算传输往返</dt><dd>{diagnostics?.transportMs ?? '—'} ms</dd>
        <dt>待确认帧</dt><dd>{diagnostics?.pendingFrames ?? '—'}</dd>
        <dt>发送缓冲峰值</dt><dd>{diagnostics ? (diagnostics.bufferedBytes / 1024).toFixed(1) : '—'} KiB</dd>
        <dt title="从输入入队到出队复核通过，包含出队时的写权限检查">输入排队峰值</dt><dd>{diagnostics?.inputQueueMs ?? '—'} ms</dd>
        {diagnostics?.writerCheckMs !== undefined && <>
          <dt title="单次复核凭据、权限和维护状态的最长耗时，不与排队时间相加">写权限检查峰值</dt><dd>{diagnostics.writerCheckMs ?? '—'} ms</dd>
        </>}
        {diagnostics?.eventLoopLagMs !== undefined && <>
          <dt title="Gateway 事件循环相对采样周期的最大延迟，包含其他任务造成的阻塞">网关事件循环延迟</dt><dd>{diagnostics.eventLoopLagMs ?? '—'} ms</dd>
        </>}
        <dt>网关累计丢帧</dt><dd>{diagnostics?.droppedFrames ?? '—'}</dd>
        <dt>网关等关键帧</dt><dd>{diagnostics?.keyframeWaits ?? '—'} 次</dd>
      </dl>
    </div>
  </details>
}
