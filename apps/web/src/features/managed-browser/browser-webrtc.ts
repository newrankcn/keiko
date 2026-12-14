import type { BrowserSignalingConnection, BrowserSignalingOptions } from '@keiko/gateway-client'
import type { BrowserIceCandidate, BrowserServerSignal } from '@keiko/protocol/gateway'

/** 接收端只要求原生 H.264 WebRTC，完全独立于 WebCodecs。 */
export function webRtcPlaybackError(environment: {
  readonly isSecureContext?: boolean
  readonly RTCPeerConnection?: typeof RTCPeerConnection
  readonly RTCRtpReceiver?: typeof RTCRtpReceiver
} = globalThis): string | null {
  if (!environment.isSecureContext) return '请通过 HTTPS 或 localhost 访问工作台，以播放托管浏览器画面。'
  if (!environment.RTCPeerConnection) return '当前浏览器不支持 WebRTC，请更换浏览器。'
  const capabilities = environment.RTCRtpReceiver?.getCapabilities?.('video')
  return capabilities && !capabilities.codecs.some(codec => codec.mimeType.toLowerCase() === 'video/h264')
    ? '当前浏览器的 WebRTC 不支持 H.264 解码。' : null
}

/** 控制信令处理顺序，先应用 offer 再添加早到的 ICE，应答始终先于本地候选发送。 */
export function negotiateBrowserVideo(
  peer: RTCPeerConnection, signaling: BrowserSignalingConnection, signal: AbortSignal, failed: () => void,
) {
  const remoteIce: BrowserIceCandidate[] = []
  const localIce: BrowserIceCandidate[] = []
  let answered = false
  let pending = Promise.resolve()
  peer.onicecandidate = ({ candidate }) => {
    if (!candidate || signal.aborted || candidate.protocol === 'tcp') return
    const ice = { ...candidate.toJSON(), candidate: candidate.candidate }
    if (!answered) localIce.push(ice)
    else if (!signaling.send({ type: 'ice', ice })) failed()
  }
  return (message: BrowserServerSignal) => {
    pending = pending.then(async () => {
      if (signal.aborted) return
      if (message.type === 'ice') {
        if (answered) await peer.addIceCandidate(message.ice)
        else remoteIce.push(message.ice)
        return
      }
      if (answered) return failed()
      await peer.setRemoteDescription(message)
      if (signal.aborted) return
      const answer = await peer.createAnswer()
      if (!answer.sdp || signal.aborted) return failed()
      await peer.setLocalDescription(answer)
      if (signal.aborted) return
      if (!signaling.send({ type: 'answer', sdp: answer.sdp })) return failed()
      answered = true
      for (const ice of localIce.splice(0)) if (!signaling.send({ type: 'ice', ice })) return failed()
      for (const ice of remoteIce.splice(0)) await peer.addIceCandidate(ice)
    }).catch(() => { if (!signal.aborted) failed() })
    return pending
  }
}

interface BrowserVideoOptions {
  readonly connect: (options: BrowserSignalingOptions, signal: AbortSignal) => Promise<BrowserSignalingConnection>
  readonly failed: (message: string) => void
  readonly publicPort: number
}

/** 单次观看的资源全部归同一 AbortController，连接、首帧超时和页面切换不会留下旧轨道。 */
export function playBrowserVideo(video: HTMLVideoElement, options: BrowserVideoOptions) {
  const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
  const controller = new AbortController()
  const { signal } = controller
  let signaling: BrowserSignalingConnection | undefined
  let inputChannel: RTCDataChannel | undefined
  let pendingResize: string | undefined
  let disconnect: ReturnType<typeof setTimeout> | undefined
  const flushResize = () => {
    if (signal.aborted || !pendingResize || inputChannel?.readyState !== 'open') return
    const command = pendingResize
    pendingResize = undefined
    try { inputChannel.send(command) } catch { /* 通道瞬断时交由重连或下次视口同步恢复。 */ }
  }
  const close = () => {
    if (signal.aborted) return
    controller.abort()
    clearTimeout(firstFrame)
    clearTimeout(disconnect)
    pendingResize = undefined
    inputChannel = undefined
    signaling?.close()
    peer.close()
    video.srcObject = null
  }
  const fail = (message: string) => {
    if (signal.aborted) return
    close()
    options.failed(message)
  }
  const udpError = 'WebRTC 未收到画面，请检查公网 UDP ' + options.publicPort + '、Nginx 转发和防火墙。当前不支持 TURN。'
  const negotiationError = () => fail('WebRTC 协商失败，请检查 H.264 支持和信令连接。')
  const firstFrame = setTimeout(() => fail(udpError), 12_000)
  peer.oniceconnectionstatechange = () => {
    clearTimeout(disconnect)
    if (peer.iceConnectionState === 'failed') fail(udpError)
    if (peer.iceConnectionState === 'disconnected') disconnect = setTimeout(() => fail(udpError), 2500)
  }
  peer.onconnectionstatechange = () => { if (peer.connectionState === 'failed') fail(udpError) }
  peer.ondatachannel = ({ channel }) => {
    if (signal.aborted || channel.label !== 'input') return
    inputChannel = channel
    channel.onopen = flushResize
    channel.onclose = () => { if (inputChannel === channel) inputChannel = undefined }
    if (channel.readyState === 'open') flushResize()
  }
  peer.ontrack = ({ track, receiver }) => {
    if (signal.aborted || track.kind !== 'video') return
    try {
      // 请求尽快播放，浏览器仍可按实际抖动调整缓冲。
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0
    } catch { /* 可选的低延迟提示不影响播放。 */ }
    track.onended = () => fail('WebRTC 视频轨道已关闭。')
    video.srcObject = new MediaStream([track])
    void video.play().catch(() => fail('浏览器无法播放 WebRTC 视频，请检查自动播放设置。'))
  }
  let handle: ReturnType<typeof negotiateBrowserVideo> | undefined
  void options.connect({
    onClose: () => fail('WebRTC 信令连接已断开。'),
    onSignal: message => { void handle?.(message) },
  }, signal).then(connection => {
    if (signal.aborted) return connection.close()
    signaling = connection
    handle = negotiateBrowserVideo(peer, signaling, signal, negotiationError)
  }).catch(negotiationError)
  return {
    peer, close,
    presented() { clearTimeout(firstFrame) },
    refresh() { fail('网页切换后未收到新画面。') },
    /** 仅控制端调用：通过 Selkies WebRTC `input` 数据通道发送 `r,<W>x<H>` 驱动 Wayland 实时缩放。 */
    resize(width: number, height: number) {
      if (signal.aborted || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return
      pendingResize = `r,${width}x${height}`
      flushResize()
    },
  }
}
