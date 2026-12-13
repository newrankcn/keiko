import { describe, expect, it } from 'vitest'
import { buildLinuxXvfbFfmpegArgs, H264AnnexBParser, type ParsedH264AccessUnit } from '../src/infrastructure/browser/video-stream.js'

const SC4 = [0x00, 0x00, 0x00, 0x01]
const SC3 = [0x00, 0x00, 0x01]

describe('H264AnnexBParser & ffmpeg args', () => {
  it('aggregates SPS + PPS + multi-slice IDR into one keyframe and splits subsequent P-frames across arbitrary chunks', () => {
    const units: ParsedH264AccessUnit[] = []
    const parser = new H264AnnexBParser(unit => units.push(unit))

    // 构造流：AUD + SPS + PPS + 双条带 IDR (首条带 first_mb=0 -> 0x88, 次条带 first_mb>0 -> 0x20) + AUD + P帧 + P帧(first_mb=0)
    const stream = Uint8Array.of(
      ...SC4, 0x09, 0x10,
      ...SC4, 0x67, 0x42, 0xe0, 0x28,
      ...SC3, 0x68, 0xce, 0x38, 0x80,
      ...SC4, 0x65, 0x88, 0x01,
      ...SC3, 0x65, 0x20, 0x02,
      ...SC4, 0x09, 0x30,
      ...SC4, 0x41, 0x9a, 0x11,
      ...SC4, 0x41, 0x9a, 0x22,
    )

    // 按每片 3 字节切分喂入，验证跨块起始码识别与聚合。
    for (let offset = 0; offset < stream.length; offset += 3) {
      parser.push(stream.subarray(offset, Math.min(stream.length, offset + 3)))
    }
    parser.flush()

    expect(units).toHaveLength(3)
    expect(units[0]!.keyFrame).toBe(true)
    expect([...units[0]!.data]).toEqual([
      ...SC4, 0x67, 0x42, 0xe0, 0x28,
      ...SC4, 0x68, 0xce, 0x38, 0x80,
      ...SC4, 0x65, 0x88, 0x01,
      ...SC4, 0x65, 0x20, 0x02,
    ])
    expect(units[1]).toEqual({ keyFrame: false, data: Uint8Array.of(...SC4, 0x41, 0x9a, 0x11) })
    expect(units[2]).toEqual({ keyFrame: false, data: Uint8Array.of(...SC4, 0x41, 0x9a, 0x22) })
  })

  it('drops IDR keyframes when SPS/PPS have not arrived yet', () => {
    const units: ParsedH264AccessUnit[] = []
    const parser = new H264AnnexBParser(unit => units.push(unit))
    parser.push(Uint8Array.of(...SC4, 0x65, 0x88, 0xaa, ...SC4, 0x09, 0x10))
    expect(units).toHaveLength(0)
  })

  it('bounds raw frame buffering and selects CPU-adaptive encoding with a one-second GOP', () => {
    const source = {
      display: ':99',
      xauthPath: '/tmp/xvfb.auth',
      width: 1280,
      height: 800,
      ffmpegExecutable: '/usr/bin/ffmpeg',
    }
    const lowCoreArgs = buildLinuxXvfbFfmpegArgs(source, { cpuCount: 2 })
    expect(lowCoreArgs[lowCoreArgs.indexOf('-threads') + 1]).toBe('1')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-framerate') + 1]).toBe('25')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-g') + 1]).toBe('25')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-thread_queue_size') + 1]).toBe('1')
    expect(lowCoreArgs.indexOf('-thread_queue_size')).toBeLessThan(lowCoreArgs.indexOf('-i'))
    expect(lowCoreArgs[lowCoreArgs.indexOf('-level') + 1]).toBe('4.0')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-maxrate') + 1]).toBe('1800k')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-bufsize') + 1]).toBe('1800k')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-flush_packets') + 1]).toBe('1')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-x264-params') + 1]).toBe('aud=1:repeat-headers=1')
    expect(lowCoreArgs[lowCoreArgs.indexOf('-i') + 1]).toBe(':99+0,0')
    expect(lowCoreArgs.indexOf('-fflags')).toBeLessThan(lowCoreArgs.indexOf('-i'))

    const multiCoreArgs = buildLinuxXvfbFfmpegArgs(source, { cpuCount: 4 })
    expect(multiCoreArgs[multiCoreArgs.indexOf('-threads') + 1]).toBe('2')
    expect(multiCoreArgs[multiCoreArgs.indexOf('-framerate') + 1]).toBe('30')
    expect(multiCoreArgs[multiCoreArgs.indexOf('-g') + 1]).toBe('30')
  })
})
