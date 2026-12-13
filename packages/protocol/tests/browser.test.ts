import { describe, expect, it } from 'vitest'
import {
  BROWSER_FRAME_MAX_JPEG_BYTES, decodeBrowserFrame, decodeBrowserStreamFrame,
  encodeBrowserFrame, encodeBrowserVideoFrame, isBrowserCursorStyle,
} from '../src/gateway/browser.js'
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

  it('encodes and decodes v2 H.264 video frames without copying payloads and validates flags and cursor allowlist', () => {
    const payload = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84)
    const keyPacket = encodeBrowserVideoFrame(header, payload, true)!
    expect([...keyPacket.slice(0, 14)]).toEqual([2, 1, 0, 0, 0, 7, 0, 0, 0, 11, 5, 0, 3, 32])
    const decodedKey = decodeBrowserStreamFrame(keyPacket)!
    expect(decodedKey).toEqual({ ...header, codec: 'h264', keyFrame: true, data: payload })
    if (decodedKey.codec === 'h264') expect(decodedKey.data.buffer).toBe(keyPacket.buffer)

    const deltaPacket = encodeBrowserVideoFrame(header, payload, false)!
    expect(decodeBrowserStreamFrame(deltaPacket)).toMatchObject({ codec: 'h264', keyFrame: false })

    const badFlags = deltaPacket.slice()
    badFlags[1] = 2
    expect(decodeBrowserStreamFrame(badFlags)).toBeNull()
    expect(encodeBrowserVideoFrame(header, new Uint8Array(0), true)).toBeNull()
    expect(decodeBrowserStreamFrame(encodeBrowserFrame(header, jpeg)!)).toEqual({ ...header, codec: 'jpeg', jpeg })

    expect(isBrowserCursorStyle('pointer')).toBe(true)
    expect(isBrowserCursorStyle('ew-resize')).toBe(true)
    expect(isBrowserCursorStyle('url(https://evil.example/c.cur), auto')).toBe(false)
  })

  it('assigns stable numeric codes for lease conflicts, stale pages, rejected tickets and install failures', () => {
    expect(GATEWAY_HTTP_ERRORS.BROWSER_BUSY).toMatchObject({ code: 52403, status: 409 })
    expect(GATEWAY_HTTP_ERRORS.BROWSER_STREAM_TICKET_INVALID).toMatchObject({ code: 52405, status: 401 })
    expect(getGatewayHttpErrorName(52406)).toBe('BROWSER_PAGE_CHANGED')
    expect(GATEWAY_HTTP_ERRORS.BROWSER_INSTALL_FAILED).toMatchObject({ code: 52409, status: 500 })
    expect(getGatewayHttpErrorName(52409)).toBe('BROWSER_INSTALL_FAILED')
  })
})
