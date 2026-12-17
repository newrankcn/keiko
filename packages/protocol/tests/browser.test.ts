import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  BROWSER_IDLE_SHUTDOWN_MINUTES, BROWSER_IDLE_SHUTDOWN_MS, BROWSER_INPUT_MAX_DELETE_BEFORE,
  BROWSER_VIEWPORT_DEFAULT, isBrowserCursorImage, normalizeBrowserViewport, resolveLinuxBrowserAptPackages,
  type BrowserControlAction, type BrowserStateView,
} from '../src/gateway/browser.js'
import { GATEWAY_HTTP_ERRORS, getGatewayHttpErrorName } from '../src/gateway/response.js'

describe('Browser protocol', () => {
  it('normalizes adaptive browser viewports to even bounds while preserving aspect ratio above limits', () => {
    expect(BROWSER_IDLE_SHUTDOWN_MINUTES).toBe(10)
    expect(BROWSER_IDLE_SHUTDOWN_MS).toBe(600_000)
    expect(BROWSER_VIEWPORT_DEFAULT).toEqual({ width: 1280, height: 800 })
    expect(normalizeBrowserViewport({ width: 561, height: 821 })).toEqual({ width: 560, height: 820 })
    expect(normalizeBrowserViewport({ width: 2560, height: 1440 })).toEqual({ width: 1920, height: 1080 })
    expect(normalizeBrowserViewport({ width: 2400, height: 1600 })).toEqual({ width: 1800, height: 1200 })
    expect(normalizeBrowserViewport({ width: 120, height: 100 })).toEqual({ width: 320, height: 240 })
    expect(normalizeBrowserViewport({ width: 0, height: 800 })).toBeNull()
    expect(normalizeBrowserViewport({ width: Number.NaN, height: 800 })).toBeNull()
    expect(normalizeBrowserViewport({ width: 1280, height: -10 })).toBeNull()
  })

  it('仅 text 动作支持可选的有界回删，旧快照可以省略能力标志', () => {
    type Text = Extract<BrowserControlAction, { kind: 'text' }>
    expectTypeOf<Text>().toEqualTypeOf<{ readonly kind: 'text'; readonly text: string; readonly deleteBefore?: number }>()
    expectTypeOf<Extract<BrowserControlAction, { kind: 'clipboard-write' }>>().not.toHaveProperty('deleteBefore')
    expectTypeOf<BrowserStateView['supportsTextReplacement']>().toEqualTypeOf<boolean | undefined>()
    expect(BROWSER_INPUT_MAX_DELETE_BEFORE).toBe(64)
  })

  it('validates Selkies native cursor image payloads', () => {
    expect(isBrowserCursorImage({
      pngBase64: 'iVBORw0KGgo=', width: 24, height: 24, hotX: 4, hotY: 2, handle: 12345,
    })).toBe(true)
    expect(isBrowserCursorImage({
      pngBase64: '', width: 0, height: 0, hotX: 0, hotY: 0, handle: 0,
    })).toBe(true)
    expect(isBrowserCursorImage({
      pngBase64: 'not base64!', width: 24, height: 24, hotX: 0, hotY: 0, handle: 1,
    })).toBe(false)
    expect(isBrowserCursorImage({
      pngBase64: 'iVBORw0KGgo=', width: 256, height: 24, hotX: 0, hotY: 0, handle: 1,
    })).toBe(false)
  })

  it('assigns stable numeric codes for lease conflicts, stale pages, rejected tickets and install failures', () => {
    expect(GATEWAY_HTTP_ERRORS.BROWSER_BUSY).toMatchObject({ code: 52403, status: 409 })
    expect(GATEWAY_HTTP_ERRORS.BROWSER_STREAM_TICKET_INVALID).toMatchObject({ code: 52405, status: 401 })
    expect(getGatewayHttpErrorName(52406)).toBe('BROWSER_PAGE_CHANGED')
    expect(GATEWAY_HTTP_ERRORS.BROWSER_INSTALL_FAILED).toMatchObject({ code: 52409, status: 500 })
    expect(getGatewayHttpErrorName(52409)).toBe('BROWSER_INSTALL_FAILED')
  })

  it('resolves canonical APT browser dependency packages across Ubuntu 24+ t64 and older Debian/Ubuntu', () => {
    const ubuntu24 = resolveLinuxBrowserAptPackages({ id: 'ubuntu', versionId: '24.04' })
    expect(ubuntu24).toContain('libasound2t64')
    expect(ubuntu24).toContain('libatk1.0-0t64')
    expect(ubuntu24).toContain('libatk-bridge2.0-0t64')
    expect(ubuntu24).toContain('libatspi2.0-0t64')
    expect(ubuntu24).toContain('libcups2t64')
    expect(ubuntu24).toContain('bubblewrap')
    expect(ubuntu24).toContain('xz-utils')
    expect(ubuntu24).toContain('fonts-noto-cjk')

    const debian12 = resolveLinuxBrowserAptPackages({ id: 'debian', versionId: '12' })
    expect(debian12).toContain('libasound2')
    expect(debian12).toContain('libatk1.0-0')
    expect(debian12).toContain('libatk-bridge2.0-0')
    expect(debian12).toContain('libatspi2.0-0')
    expect(debian12).toContain('libcups2')
    expect(debian12).not.toContain('libasound2t64')
  })
})
