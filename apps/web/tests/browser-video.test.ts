import { describe, expect, it } from 'vitest'
import { computeBrowserVideoMetrics } from '../src/features/managed-browser/BrowserVideoStats.js'
import { extractAvcCodecString, webCodecsPlaybackError } from '../src/features/managed-browser/useBrowserVideo.js'

describe('WebCodecs H.264 画面解码与诊断采样', () => {
  it('校验安全上下文与 WebCodecs 解码能力', () => {
    expect(webCodecsPlaybackError({ isSecureContext: false })).toMatch(/HTTPS|localhost/)
    expect(webCodecsPlaybackError({ isSecureContext: true })).toMatch(/WebCodecs/)
    expect(webCodecsPlaybackError({
      isSecureContext: true,
      VideoDecoder: class {} as unknown as typeof VideoDecoder,
      EncodedVideoChunk: class {} as unknown as typeof EncodedVideoChunk,
    })).toBeNull()
  })

  it('从 Annex-B SPS NALU 提取精确 avc1 编码串，缺失时回退 Baseline L4.0', () => {
    const sps4Byte = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0xac])
    expect(extractAvcCodecString(sps4Byte)).toBe('avc1.640028')

    const sps3Byte = new Uint8Array([0, 0, 1, 0x27, 0x42, 0xe0, 0x1f])
    expect(extractAvcCodecString(sps3Byte)).toBe('avc1.42e01f')

    const deltaOnly = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x01, 0x02])
    expect(extractAvcCodecString(deltaOnly)).toBe('avc1.42e028')
  })

  it('按采样区间差分计算解码帧率、接收码率与每帧解码耗时，静止时归零', () => {
    const first = {
      timestamp: 1000,
      framesDecoded: 10,
      bytesReceived: 100_000,
      totalDecodeMs: 25,
      framesDropped: 0,
      serverStats: { type: 'stats' as const, targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 2 },
    }
    const second = {
      timestamp: 2000,
      framesDecoded: 40,
      bytesReceived: 350_000,
      totalDecodeMs: 85,
      framesDropped: 1,
      serverStats: first.serverStats,
    }
    expect(computeBrowserVideoMetrics(second, first)).toEqual({
      fps: 30,
      mbps: '2.00',
      decodeMs: '2.0',
      dropped: 1,
      targetMbps: '2.00',
      maxMbps: '5.0',
      viewerCount: 2,
    })
    const idle = { ...second, timestamp: 3000 }
    expect(computeBrowserVideoMetrics(idle, second)).toMatchObject({
      fps: 0,
      mbps: '0.00',
      decodeMs: undefined,
      dropped: 0,
    })
  })
})
