import { describe, expect, it } from 'vitest'
import { encodeJsonLineFrame, JsonLineFrameParser } from '../src/main/protocol-frames.js'

describe('JsonLineFrameParser', () => {
  it('parses split chunks, multiple frames per chunk, and UTF-8 characters', () => {
    const parser = new JsonLineFrameParser<{ type: string; text?: string }>()
    const received: { type: string; text?: string }[] = []

    const combined = encodeJsonLineFrame({ type: 'ready', text: '虎鲸桌面' }) +
      encodeJsonLineFrame({ type: 'stopped' })
    const raw = Buffer.from(combined, 'utf8')

    // 故意在多字节 UTF-8 字符中间切分
    parser.consume(raw.subarray(0, 18), (frame) => received.push(frame))
    parser.consume(raw.subarray(18, 35), (frame) => received.push(frame))
    parser.consume(raw.subarray(35), (frame) => received.push(frame))

    expect(received).toEqual([
      { type: 'ready', text: '虎鲸桌面' },
      { type: 'stopped' },
    ])
  })

  it('rejects oversized frames and malformed JSON', () => {
    const parser = new JsonLineFrameParser(64)
    expect(() => parser.consume('a'.repeat(100), () => undefined)).toThrow(/超过大小上限/)
    expect(() => parser.consume('{not-json}\n', () => undefined)).toThrow(/非有效 JSON/)
  })
})
