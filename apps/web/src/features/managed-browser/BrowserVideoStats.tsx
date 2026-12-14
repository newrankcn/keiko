import { useEffect, useState } from 'react'

const connectionLabels: Record<RTCPeerConnectionState, string> = {
  new: '准备中', connecting: '连接中', connected: '已连接', disconnected: '已断开', failed: '连接失败', closed: '已关闭',
}

interface VideoSample {
  readonly inbound: RTCInboundRtpStreamStats
  readonly rtt?: number
  readonly port?: number
}

/** 使用被选中的 ICE 路径统计网络往返时间，不能将其当作操作到显示的延迟。 */
export function browserVideoSample(report: RTCStatsReport): VideoSample | undefined {
  let inbound: RTCInboundRtpStreamStats | undefined
  let selected: RTCIceCandidatePairStats | undefined
  report.forEach(row => {
    if (row.type === 'inbound-rtp' && (row.kind === 'video' || row.mediaType === 'video')) inbound = row
    if (row.type === 'transport' && row.selectedCandidatePairId) selected = report.get(row.selectedCandidatePairId)
    if (!selected && row.type === 'candidate-pair' && row.nominated && row.state === 'succeeded') selected = row
  })
  if (!inbound) return
  const port = selected?.remoteCandidateId ? report.get(selected.remoteCandidateId)?.port : undefined
  return { inbound, rtt: selected?.currentRoundTripTime, port }
}

/** 对累计计数做区间差分，静止时显示零帧率，不沿用上一段滚动的速度。 */
export function browserVideoMetrics(current: VideoSample, previous?: VideoSample) {
  const input = current.inbound
  const last = previous?.inbound
  const duration = last && input.id === last.id ? input.timestamp - last.timestamp : 0
  const difference = (a?: number, b?: number) => duration > 0 && a !== undefined && b !== undefined ? Math.max(0, a - b) : undefined
  const frames = difference(input.framesDecoded, last?.framesDecoded)
  const bytes = difference(input.bytesReceived, last?.bytesReceived)
  const decode = difference(input.totalDecodeTime, last?.totalDecodeTime)
  const lost = difference(input.packetsLost, last?.packetsLost)
  const received = difference(input.packetsReceived, last?.packetsReceived)
  return {
    fps: frames !== undefined ? Math.round(frames * 1000 / duration) : input.framesPerSecond,
    mbps: bytes !== undefined ? (bytes * 8 / duration / 1000).toFixed(2) : undefined,
    decodeMs: frames && decode !== undefined ? (decode * 1000 / frames).toFixed(1) : undefined,
    rttMs: current.rtt !== undefined ? Math.round(current.rtt * 1000) : undefined,
    loss: lost !== undefined && received !== undefined && lost + received > 0 ? (lost * 100 / (received + lost)).toFixed(1) : undefined,
    dropped: difference(input.framesDropped, last?.framesDropped),
    port: current.port,
  }
}

/** 折叠时停止采样，避免诊断面板影响日常滚动。 */
export function BrowserVideoStats({ peer }: { peer?: RTCPeerConnection }) {
  const [expanded, setExpanded] = useState(false)
  const [metrics, setMetrics] = useState<ReturnType<typeof browserVideoMetrics>>()
  const [state, setState] = useState<RTCPeerConnectionState>()
  useEffect(() => {
    setMetrics(undefined)
    setState(peer?.connectionState)
    if (!expanded || !peer) return
    let disposed = false
    let previous: VideoSample | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const collect = async () => {
      setState(peer.connectionState)
      try {
        const sample = browserVideoSample(await peer.getStats())
        if (disposed || !sample) return
        setMetrics(browserVideoMetrics(sample, previous))
        previous = sample
      } catch { /* 连接关闭时浏览器可能拒绝统计。 */ }
      finally { if (!disposed) timer = setTimeout(collect, 1000) }
    }
    void collect()
    return () => { disposed = true; clearTimeout(timer) }
  }, [peer, expanded])

  return <details className="shrink-0" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground" title="WebRTC 实时性能诊断">
      WebRTC
    </summary>
    <div className="absolute right-2 top-full z-30 mt-1 w-56 rounded-lg border border-border bg-popover p-3 text-xs text-popover-foreground shadow-md">
      <p className="font-medium">H.264 · {state ? connectionLabels[state] : '等待连接'} · UDP {metrics?.port ?? '—'}</p>
      <dl className="mt-2 grid grid-cols-2 gap-y-1 tabular-nums">
        <dt>解码帧率</dt><dd>{metrics?.fps ?? '—'} FPS</dd>
        <dt>接收码率</dt><dd>{metrics?.mbps ?? '—'} Mbps</dd>
        <dt>网络往返</dt><dd>{metrics?.rttMs ?? '—'} ms</dd>
        <dt>每帧解码</dt><dd>{metrics?.decodeMs ?? '—'} ms</dd>
        <dt>丢包率</dt><dd>{metrics?.loss ?? '—'} %</dd>
        <dt>上次采样后丢帧</dt><dd>{metrics?.dropped ?? '—'}</dd>
      </dl>
    </div>
  </details>
}
