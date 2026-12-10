import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserDiscovery } from '../src/infrastructure/browser/environment.js'
import { defaultBrowserConnectionMode, ManagedBrowser } from '../src/infrastructure/browser/managed-browser.js'
import { resolveStoragePaths } from '../src/infrastructure/storage-path.js'
import { createManagedBrowserFixture, fixtureExecutable } from './fixtures/managed-browser.js'

const actor = { userId: 'test', label: '测试用户', authenticationId: 'auth', permits: () => true }
const origin = 'https://example.com'

const fixtures = new Set<{ browser: ManagedBrowser; dispose: () => void }>()
function fixture(
  settings?: ConstructorParameters<typeof ManagedBrowser>[1],
  options?: Parameters<typeof createManagedBrowserFixture>[1],
) {
  const result = createManagedBrowserFixture(settings, options)
  fixtures.add({ browser: result.browser, dispose: result.dispose })
  return result
}

afterEach(async () => {
  try {
    for (const item of fixtures) {
      item.browser.beginDrain()
      await item.browser.stop()
      item.dispose()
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
    discover.mockResolvedValueOnce({
      environment: { ...environment, browser: null, browsers: [], issues: ['executable-invalid'] },
      candidates: [],
      baseIssues: ['executable-invalid'],
      interactive: true,
    })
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
    discovered.resolve({
      environment,
      candidates: [{ view: environment.browsers[0]!, executable: fixtureExecutable }],
      baseIssues: [],
      interactive: true,
    })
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

  it('supports selecting among multiple browsers, zero-copy attach mode and persisting preferences across restarts', async () => {
    const edgeView = {
      id: 'edge', product: 'edge' as const, name: 'Microsoft Edge', version: '158.0.4370.61',
      isSystemDefault: true, attachReady: true, managedReady: true,
    }
    const chromeView = {
      id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '158.0.8127.108',
      isSystemDefault: false, attachReady: false, managedReady: true,
    }
    const multiDiscovery: BrowserDiscovery = {
      environment: {
        platform: 'darwin', arch: 'arm64', osVersion: '27.0',
        browser: { product: 'edge', version: edgeView.version },
        browsers: [edgeView, chromeView],
        issues: [],
      },
      candidates: [
        { view: edgeView, executable: '/example/Edge', attachEndpoint: { product: 'edge', port: 54321, wsPath: '/devtools/browser/abc' } },
        { view: chromeView, executable: '/example/Chrome' },
      ],
      baseIssues: [],
      interactive: true,
    }

    const first = fixture({ mode: 'attach' }, { discovery: multiDiscovery })
    const detected = await first.browser.detect()
    expect(detected.status).toBe('stopped')
    expect(detected.selection).toEqual({ browserId: 'edge', mode: 'attach' })

    // 直连模式启动走 attach，不调用 launch；停止仅关闭连接，绝不发 Browser.close。
    const started = await first.browser.start()
    expect(started.activeMode).toBe('attach')
    expect(first.attach).toHaveBeenCalledTimes(1)
    expect(first.launch).not.toHaveBeenCalled()
    await expect(first.browser.select({ browserId: 'chrome' })).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    await first.browser.stop()
    expect(first.attachCleanup).toHaveBeenCalledTimes(1)
    expect(first.commands.some(command => command.method === 'Browser.close')).toBe(false)

    // 切换到 Chrome + attach（未开启远程调试）时状态变为 unavailable 并提示 remote-debugging-not-enabled。
    const chromeAttach = await first.browser.select({ browserId: 'chrome', mode: 'attach' })
    expect(chromeAttach.status).toBe('unavailable')
    expect(chromeAttach.selection).toEqual({ browserId: 'chrome', mode: 'attach' })
    expect(chromeAttach.environment?.issues).toContain('remote-debugging-not-enabled')

    // 切换为 Chrome + managed 后持久化，同 dataRoot 重新装配仍沿用已保存选择。
    const chromeManaged = await first.browser.select({ mode: 'managed' })
    expect(chromeManaged.status).toBe('stopped')
    expect(chromeManaged.selection).toEqual({ browserId: 'chrome', mode: 'managed' })
    const restarted = fixture({ mode: 'attach' }, { dataRoot: first.dataRoot, discovery: multiDiscovery })
    const reloaded = await restarted.browser.detect()
    expect(reloaded.selection).toEqual({ browserId: 'chrome', mode: 'managed' })
    await restarted.browser.start()
    expect(restarted.launch).toHaveBeenCalledWith(expect.anything(), '/example/Chrome', 'chrome')
  })

  it('defaults to managed persistent profile mode on Linux and cleans up async launch overtaken by stop', async () => {
    expect(defaultBrowserConnectionMode('linux')).toBe('managed')
    expect(defaultBrowserConnectionMode('darwin')).toBe('attach')

    const linuxChrome = {
      id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '136.0.7103.92',
      isSystemDefault: false, attachReady: false, attachIssue: 'not-enabled' as const, managedReady: true,
    }
    const linuxDiscovery: BrowserDiscovery = {
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8.0',
        distribution: { id: 'ubuntu', versionId: '24.04' },
        browser: { product: 'chrome', version: linuxChrome.version },
        browsers: [linuxChrome],
        issues: [],
      },
      candidates: [{ view: linuxChrome, executable: '/usr/bin/google-chrome-stable' }],
      baseIssues: [],
      interactive: true,
    }

    const base = fixture(undefined, { discovery: linuxDiscovery })
    const closeAsync = vi.fn(async () => undefined)
    const launchEntered = Promise.withResolvers<void>()
    const pendingLaunch = Promise.withResolvers<Awaited<ReturnType<typeof base.launch>>>()
    const linuxBrowser = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), {}, {
      discover: async () => linuxDiscovery,
      launch: () => {
        launchEntered.resolve()
        return pendingLaunch.promise
      },
      attach: base.attach,
    })
    fixtures.add({ browser: linuxBrowser, dispose: () => undefined })

    // 未显式配置 browser.mode 时，Linux 自动选择 managed 默认持久 Profile 模式且立即就绪。
    const detected = await linuxBrowser.detect()
    expect(detected.status).toBe('stopped')
    expect(detected.selection).toEqual({ browserId: 'chrome', mode: 'managed' })
    expect(detected.environment?.distribution).toEqual({ id: 'ubuntu', versionId: '24.04' })

    // 异步 launch（如私有 Xvfb 启动阶段）被 stop 抢先中断时，必须确认回收已生成的进程句柄。
    const started = expect(linuxBrowser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    await launchEntered.promise
    const stopped = linuxBrowser.stop()
    const launched = base.launch(resolveStoragePaths({ dataRoot: base.dataRoot }), '/usr/bin/google-chrome-stable', 'chrome')
    pendingLaunch.resolve({ ...launched, close: async () => { await launched.close(); await closeAsync() } })
    await started
    await expect(stopped).resolves.toMatchObject({ status: 'stopped' })
    expect(closeAsync).toHaveBeenCalledTimes(1)
  })
})
