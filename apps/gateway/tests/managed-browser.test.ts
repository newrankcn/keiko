import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserDiscovery } from '../src/infrastructure/browser/environment.js'
import type { ManagedBrowser } from '../src/infrastructure/browser/managed-browser.js'
import { createManagedBrowserFixture, fixtureExecutable } from './fixtures/managed-browser.js'

const actor = { userId: 'test', label: '测试用户', authenticationId: 'auth', permits: () => true }
const origin = 'https://example.com'

function fixture(settings?: ConstructorParameters<typeof ManagedBrowser>[1]) {
  const result = createManagedBrowserFixture(settings)
  fixtures.add(result.browser)
  return result
}

const fixtures = new Set<ManagedBrowser>()
afterEach(async () => {
  try {
    for (const browser of fixtures) {
      browser.beginDrain()
      await browser.stop()
    }
  } finally {
    fixtures.clear()
    vi.useRealTimers()
  }
})

describe('ManagedBrowser lifecycle', () => {
  it('does not probe or start when explicitly disabled', async () => {
    const { browser, discover, launch } = fixture({ enabled: false })
    expect(await browser.detect()).toMatchObject({ status: 'unavailable', environment: null })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(discover).not.toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
  })

  it('keeps discovery independent of startup and passes the explicit override without fallback', async () => {
    const { browser, discover, launch, environment } = fixture({ executablePath: fixtureExecutable })
    discover.mockResolvedValueOnce({ environment: { ...environment, browser: null, issues: ['executable-invalid'] } })
    expect(discover).not.toHaveBeenCalled()
    expect(await browser.detect()).toMatchObject({ status: 'unavailable', environment: { issues: ['executable-invalid'] } })
    expect(discover).toHaveBeenCalledWith(fixtureExecutable)
    expect(launch).not.toHaveBeenCalled()
    await expect(browser.detect()).resolves.toMatchObject({ status: 'stopped' })
    expect(launch).not.toHaveBeenCalled()
  })

  it('shares a single startup, revokes tickets on stop and never reuses the previous lease epoch', async () => {
    const { browser, launch } = fixture()
    await Promise.all([browser.start(), browser.start()])
    expect(launch).toHaveBeenCalledTimes(1)
    const old = browser.requireSession()
    const previousPageEpoch = old.page.epoch
    const { leaseEpoch } = await old.access.takeover(actor, { clientId: 'test' })
    const { ticket } = old.access.issue(actor, { mode: 'control', clientId: 'test', leaseEpoch }, origin)
    expect(await browser.stop()).toMatchObject({ status: 'stopped', page: { tabs: [] } })
    await browser.start()
    const next = browser.requireSession()
    expect(next.page.epoch).toBeGreaterThan(previousPageEpoch)
    const newLease = await next.access.takeover(actor, { clientId: 'test' })
    expect(newLease.leaseEpoch).toBeGreaterThan(leaseEpoch)
    expect(() => next.access.connect(ticket, origin, () => undefined)).toThrow('BROWSER_STREAM_TICKET_INVALID')
    expect(() => next.access.release(actor, { clientId: 'test', leaseEpoch })).toThrow('BROWSER_TAKEOVER_REQUIRED')
  })

  it('does not admit a browser when stop overtakes an in-progress probe', async () => {
    const { browser, launch, discover, environment } = fixture()
    const discovered = Promise.withResolvers<BrowserDiscovery>()
    discover.mockReturnValueOnce(discovered.promise)
    const rejected = expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    await Promise.resolve()
    const stopped = browser.stop()
    discovered.resolve({ environment, executable: fixtureExecutable })
    await rejected
    await expect(stopped).resolves.toMatchObject({ status: 'stopped' })
    expect(launch).not.toHaveBeenCalled()
  })

  it('cleans up partial startup, retaining ownership and blocking restart if cleanup is not confirmed', async () => {
    const { browser, launch, cleanup, verify } = fixture()
    verify.mockRejectedValueOnce(new Error('内部路径不返回给客户端'))
    cleanup.mockRejectedValueOnce(new Error('仍然存活'))
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED', message: 'BROWSER_PROCESS_FAILED' })
    expect(browser.state.status).toBe('error')
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    expect(launch).toHaveBeenCalledTimes(1)
    await expect(browser.stop()).resolves.toMatchObject({ status: 'stopped' })
    await expect(browser.start()).resolves.toMatchObject({ status: 'running' })
  })

  it('withdraws streams immediately on transport loss, and closes status listeners on app drain', async () => {
    const { browser, cleanup, launch } = fixture()
    const closeListener = vi.fn()
    browser.subscribe(() => undefined, closeListener)
    await browser.start()
    const { access } = browser.requireSession()
    const { ticket } = access.issue(actor, { mode: 'view', clientId: 'test' }, origin)
    const closeStream = vi.fn()
    access.connect(ticket, origin, closeStream)
    launch.mock.results[0]!.value.cdp.close()
    expect(browser.state.status).toBe('stopping')
    expect(closeStream).toHaveBeenCalledTimes(1)
    await expect(browser.stop()).resolves.toMatchObject({ status: 'error' })
    expect(cleanup).toHaveBeenCalledTimes(1)
    browser.beginDrain()
    expect(closeListener).toHaveBeenCalledTimes(1)
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
  })

  it('counts only a stream or lease as activity, not status taps and unused tickets', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { browser } = fixture({ idleShutdownMinutes: 1 })
    await browser.start()
    const { access } = browser.requireSession()
    browser.subscribe(() => undefined, () => undefined)
    const { ticket } = access.issue(actor, { mode: 'view', clientId: 'test' }, origin)
    const stream = access.connect(ticket, origin, () => undefined)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(browser.state.status).toBe('running')
    const lease = await access.takeover(actor, { clientId: 'test' })
    access.disconnect(stream.id)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(browser.state.owner.kind).toBe('user')
    access.release(actor, { clientId: 'test', ...lease })
    await vi.advanceTimersByTimeAsync(59_000)
    access.issue(actor, { mode: 'view', clientId: 'test' }, origin)
    await vi.advanceTimersByTimeAsync(1000)
    expect(browser.state.status).toBe('stopped')
  })

  it('honors zero as no idle timeout without affecting explicit stop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { browser } = fixture({ idleShutdownMinutes: 0 })
    await browser.start()
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(browser.state.status).toBe('running')
    expect(await browser.stop()).toMatchObject({ status: 'stopped' })
  })
})
