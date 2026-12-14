import { describe, expect, it } from 'vitest'
import {
  BROWSER_VIEWPORT_DEFAULT, isBrowserCursorStyle, normalizeBrowserViewport,
} from '../src/gateway/browser.js'
import { GATEWAY_HTTP_ERRORS, getGatewayHttpErrorName } from '../src/gateway/response.js'

describe('Browser protocol', () => {
  it('normalizes adaptive browser viewports to even bounds while preserving aspect ratio above limits', () => {
    expect(BROWSER_VIEWPORT_DEFAULT).toEqual({ width: 1280, height: 800 })
    expect(normalizeBrowserViewport({ width: 561, height: 821 })).toEqual({ width: 560, height: 820 })
    expect(normalizeBrowserViewport({ width: 2560, height: 1440 })).toEqual({ width: 1920, height: 1080 })
    expect(normalizeBrowserViewport({ width: 2400, height: 1600 })).toEqual({ width: 1800, height: 1200 })
    expect(normalizeBrowserViewport({ width: 120, height: 100 })).toEqual({ width: 320, height: 240 })
    expect(normalizeBrowserViewport({ width: 0, height: 800 })).toBeNull()
    expect(normalizeBrowserViewport({ width: Number.NaN, height: 800 })).toBeNull()
    expect(normalizeBrowserViewport({ width: 1280, height: -10 })).toBeNull()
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
