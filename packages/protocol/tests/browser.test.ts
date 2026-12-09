import { describe, expect, it } from 'vitest'
import { BROWSER_FRAME_MAX_JPEG_BYTES, decodeBrowserFrame, encodeBrowserFrame } from '../src/gateway/browser.js'
import { GATEWAY_HTTP_ERRORS, getGatewayHttpErrorName } from '../src/gateway/response.js'

const header = { pageEpoch: 7, sequence: 11, width: 1280, height: 800 }
const jpeg = Uint8Array.of(0xff, 0xd8, 0x12, 0x34, 0xff, 0xd9)

describe('Browser protocol', () => {
  it('encodes big-endian metadata and reads an offset packet without copying its JPEG', () => {
    const packet = encodeBrowserFrame(header, jpeg)!
    expect([...packet.slice(0, 13)]).toEqual([1, 0, 0, 0, 7, 0, 0, 0, 11, 5, 0, 3, 32])
    const buffer = new Uint8Array(packet.length + 8)
    buffer.set(packet, 5)
    const decoded = decodeBrowserFrame(buffer.subarray(5, 5 + packet.length))!
    expect(decoded).toEqual({ ...header, jpeg })
    expect(decoded.jpeg.buffer).toBe(buffer.buffer)
  })

  it('rejects unknown versions, short packets, incorrect JPEG delimiters and out-of-range fields', () => {
    const valid = encodeBrowserFrame(header, jpeg)!
    const wrongVersion = valid.slice()
    wrongVersion[0] = 2
    const wrongWidth = valid.slice()
    wrongWidth.fill(0, 9, 11)
    expect(decodeBrowserFrame(wrongVersion)).toBeNull()
    expect(decodeBrowserFrame(wrongWidth)).toBeNull()
    expect(decodeBrowserFrame(valid.slice(0, 12))).toBeNull()
    expect(decodeBrowserFrame(valid.slice(0, -1))).toBeNull()
    expect(encodeBrowserFrame({ ...header, pageEpoch: 0 }, jpeg)).toBeNull()
    expect(encodeBrowserFrame({ ...header, sequence: 0x100000000 }, jpeg)).toBeNull()
    expect(encodeBrowserFrame({ ...header, width: 0.5 }, jpeg)).toBeNull()
    expect(encodeBrowserFrame(header, new Uint8Array(BROWSER_FRAME_MAX_JPEG_BYTES + 1))).toBeNull()
  })

  it('assigns stable numeric codes for lease conflicts, stale pages and rejected tickets', () => {
    expect(GATEWAY_HTTP_ERRORS.BROWSER_BUSY).toMatchObject({ code: 52403, status: 409 })
    expect(GATEWAY_HTTP_ERRORS.BROWSER_STREAM_TICKET_INVALID).toMatchObject({ code: 52405, status: 401 })
    expect(getGatewayHttpErrorName(52406)).toBe('BROWSER_PAGE_CHANGED')
  })
})
