import { describe, expect, it } from 'vitest'
import {
  BROWSER_FRAME_MAX_VIDEO_BYTES, decodeBrowserStreamFrame, encodeBrowserVideoFrame, isBrowserCursorStyle,
} from '../src/gateway/browser.js'
import { GATEWAY_HTTP_ERRORS, getGatewayHttpErrorName } from '../src/gateway/response.js'

const header = { pageEpoch: 7, sequence: 11, width: 1280, height: 800 }
const payload = Uint8Array.of(0, 0, 0, 1, 0x65, 0x88, 0x84)

describe('Browser protocol', () => {
  it('encodes v2 big-endian headers and reads an offset H.264 packet without copying the payload', () => {
    const packet = encodeBrowserVideoFrame(header, payload, true)!
    expect([...packet.slice(0, 14)]).toEqual([2, 1, 0, 0, 0, 7, 0, 0, 0, 11, 5, 0, 3, 32])
    const buffer = new Uint8Array(packet.length + 8)
    buffer.set(packet, 5)
    const decoded = decodeBrowserStreamFrame(buffer.subarray(5, 5 + packet.length))!
    expect(decoded).toEqual({ ...header, codec: 'h264', keyFrame: true, data: payload })
    expect(decoded.data.buffer).toBe(buffer.buffer)
    const delta = encodeBrowserVideoFrame(header, payload, false)!
    expect(decodeBrowserStreamFrame(delta)).toMatchObject({ codec: 'h264', keyFrame: false })
  })

  it('rejects old versions, invalid flags, truncated packets and out-of-range metadata and payloads', () => {
    const valid = encodeBrowserVideoFrame(header, payload, true)!
    for (const version of [1, 3]) {
      const wrongVersion = valid.slice()
      wrongVersion[0] = version
      expect(decodeBrowserStreamFrame(wrongVersion)).toBeNull()
    }
    const badFlags = valid.slice()
    badFlags[1] = 2
    expect(decodeBrowserStreamFrame(badFlags)).toBeNull()
    expect(decodeBrowserStreamFrame(valid.slice().fill(0, 10, 12))).toBeNull()
    expect(decodeBrowserStreamFrame(valid.slice(0, 13))).toBeNull()
    expect(decodeBrowserStreamFrame(valid.slice(0, 14))).toBeNull()
    const oversized = new Uint8Array(14 + BROWSER_FRAME_MAX_VIDEO_BYTES + 1)
    oversized.set(valid)
    expect(decodeBrowserStreamFrame(oversized)).toBeNull()
    expect(encodeBrowserVideoFrame({ ...header, pageEpoch: 0 }, payload, true)).toBeNull()
    expect(encodeBrowserVideoFrame({ ...header, sequence: 0x100000000 }, payload, true)).toBeNull()
    expect(encodeBrowserVideoFrame({ ...header, width: 0.5 }, payload, true)).toBeNull()
    expect(encodeBrowserVideoFrame(header, new Uint8Array(0), true)).toBeNull()
    expect(encodeBrowserVideoFrame(header, oversized.subarray(14), true)).toBeNull()
  })

  it('validates the cursor allowlist', () => {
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
