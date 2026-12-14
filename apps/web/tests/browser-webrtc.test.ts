import { afterEach, describe, expect, it, vi } from 'vitest'
import { negotiateBrowserVideo, playBrowserVideo, webRtcPlaybackError } from '../src/features/managed-browser/browser-webrtc.js'
import { browserVideoMetrics, browserVideoSample } from '../src/features/managed-browser/BrowserVideoStats.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('WebRTC 观看', () => {
  it('支持原生 H.264 时不依赖 WebCodecs，不接受没有 H.264 的客户端', () => {
    const supported = { isSecureContext: true, RTCPeerConnection: vi.fn() as unknown as typeof RTCPeerConnection }
    expect(webRtcPlaybackError(supported)).toBeNull()
    expect(webRtcPlaybackError({ ...supported, isSecureContext: false })).toContain('HTTPS')
    expect(webRtcPlaybackError({ isSecureContext: true })).toContain('WebRTC')
    expect(webRtcPlaybackError({ ...supported, RTCRtpReceiver: {
      getCapabilities: () => ({ codecs: [{ mimeType: 'video/VP8' }] }),
    } as unknown as typeof RTCRtpReceiver })).toContain('H.264')
  })

  it('先收 offer 再按顺序处理提前到达的 ICE，本地应答先于候选，销毁后不继续发送', async () => {
    const controller = new AbortController()
    const local = { candidate: 'candidate:local', sdpMid: '0' }
    const remote = { candidate: 'candidate:remote', sdpMid: '0' }
    const peer = {
      setRemoteDescription: vi.fn(async () => undefined),
      createAnswer: vi.fn(async () => ({ type: 'answer', sdp: 'v=0\r\n' })),
      setLocalDescription: vi.fn(async () => {
        peer.onicecandidate?.({ candidate: { ...local, toJSON: () => local } } as RTCPeerConnectionIceEvent)
      }),
      addIceCandidate: vi.fn(async () => undefined),
    } as unknown as RTCPeerConnection
    const send = vi.fn(() => true)
    const failed = vi.fn()
    const negotiate = negotiateBrowserVideo(peer, { send, close: vi.fn() }, controller.signal, failed)
    await negotiate({ type: 'ice', ice: remote })
    expect(peer.addIceCandidate).not.toHaveBeenCalled()
    await negotiate({ type: 'offer', sdp: 'v=0\r\n' })
    expect(peer.setRemoteDescription).toHaveBeenCalledBefore(peer.addIceCandidate)
    expect(peer.addIceCandidate).toHaveBeenCalledWith(remote)
    expect(send.mock.calls).toEqual([[{ type: 'answer', sdp: 'v=0\r\n' }], [{ type: 'ice', ice: local }]])
    controller.abort()
    await negotiate({ type: 'ice', ice: remote })
    expect(peer.addIceCandidate).toHaveBeenCalledOnce()
    expect(failed).not.toHaveBeenCalled()
  })

  it('首帧超时提示公网 UDP，手动关闭后不会再次回调或保留连接', async () => {
    vi.useFakeTimers()
    const peerClose = vi.fn()
    const signalingClose = vi.fn()
    const failed = vi.fn()
    vi.stubGlobal('RTCPeerConnection', class {
      close = peerClose
      constructor(settings: RTCConfiguration) { expect(settings.iceServers).toEqual([]) }
    })
    const video = { srcObject: {} } as HTMLVideoElement
    const options = {
      publicPort: 7443, failed,
      connect: async () => ({ send: () => true, close: signalingClose }),
    }
    const first = playBrowserVideo(video, options)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('UDP 7443'))
    expect(video.srcObject).toBeNull()
    first.close()
    expect(peerClose).toHaveBeenCalledOnce()
    const second = playBrowserVideo(video, options)
    second.presented()
    await vi.advanceTimersByTimeAsync(30_000)
    second.close()
    expect(failed).toHaveBeenCalledOnce()
    expect(signalingClose).toHaveBeenCalledTimes(2)
    expect(peerClose).toHaveBeenCalledTimes(2)
  })

  it('根据实际 ICE 路径和两次采样差值报告帧率、网络和解码指标', () => {
    const report = new Map<string, unknown>([
      ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', { type: 'candidate-pair', currentRoundTripTime: 0.038, remoteCandidateId: 'remote' }],
      ['remote', { type: 'remote-candidate', port: 443 }],
      ['video', {
        id: 'video', kind: 'video', type: 'inbound-rtp', timestamp: 1000, bytesReceived: 0, framesDecoded: 0,
        totalDecodeTime: 0, packetsReceived: 0, packetsLost: 0, framesDropped: 0,
      }],
    ]) as unknown as RTCStatsReport
    const previous = browserVideoSample(report)
    const sample = {
      ...report.get('video'), timestamp: 2000, bytesReceived: 500000, framesDecoded: 30, totalDecodeTime: 0.09,
      packetsReceived: 99, packetsLost: 1, framesDropped: 2,
    }
    expect(browserVideoMetrics({ ...previous!, inbound: sample }, previous)).toEqual({
      port: 443, fps: 30, mbps: '4.00', decodeMs: '3.0', rttMs: 38, loss: '1.0', dropped: 2,
    })
  })
})
