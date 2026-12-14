import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserDiscovery } from '../src/infrastructure/browser/environment.js'
import { ManagedBrowser } from '../src/infrastructure/browser/managed-browser.js'
import { resolveStoragePaths } from '../src/infrastructure/storage-path.js'
import { createManagedBrowserFixture, fixtureExecutable } from './fixtures/managed-browser.js'

const actor = { userId: 'test', label: '测试用户', authenticationId: 'auth', permits: () => true }
const origin = 'https://example.com'
const ffmpeg = { videoBackend: 'ffmpeg' } as const
const ffmpegLaunch = { ...ffmpeg, ffmpegExecutable: '/example/ffmpeg' }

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
  it('省略后端时使用 Selkies，在探测时读取实际监听端口，合并并发探测，沿用私有显示并先于浏览器回收', async () => {
    let port = 0
    const media = { start: vi.fn(async () => undefined), close: vi.fn(async () => undefined), connect: vi.fn() }
    const createMedia = vi.fn(() => media)
    const settings = { publicIp: '203.0.113.10' }
    const { browser, discover, cleanup, launch } = fixture({ selkies: settings }, {
      createMedia, listeningPort: () => port,
    })
    port = 20000
    await Promise.all([browser.detect(), browser.detect()])
    expect(discover).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(String), { videoBackend: 'selkies', settings, gatewayPort: 20000 })
    expect(createMedia).not.toHaveBeenCalled()
    const state = await browser.start()
    expect(state.videoBackend).toBe('selkies')
    expect(state.page.viewport).toEqual({ width: 1280, height: 800 })
    expect(launch).toHaveBeenCalledWith(expect.anything(), fixtureExecutable, 'chrome', { videoBackend: 'selkies' })
    expect(createMedia).toHaveBeenCalledWith(expect.objectContaining({ udpPort: 21000 }),
      { display: ':99', xauthPath: '/example/x.auth', width: 1280, height: 800 }, expect.any(Function))
    expect(media.start).toHaveBeenCalledOnce()
    expect(browser.requireSession().media).toBe(media)
    await browser.stop()
    expect(media.close).toHaveBeenCalledBefore(cleanup)
  })

  it('媒体异常退出后立即封闭准入，并回收对应的浏览器代际', async () => {
    let fail: (() => void) | undefined
    const close = vi.fn(async () => undefined)
    const { browser, cleanup } = fixture({ videoBackend: 'selkies', selkies: { publicIp: '203.0.113.10' } }, {
      createMedia(_target, _display, failed) {
        fail = () => failed('video-capture-failed')
        return { start: async () => undefined, close, connect: vi.fn() }
      },
    })
    await browser.start()
    const access = browser.requireSession().access
    const ticket = access.issue(actor, { purpose: 'stream', mode: 'view', clientId: 'viewer' }, origin)
    const disconnect = vi.fn()
    access.connect(ticket.ticket, origin, disconnect)
    fail!()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(() => browser.requireSession()).toThrow('BROWSER_NOT_RUNNING')
    await vi.waitFor(() => expect(browser.state.status).toBe('error'))
    expect(browser.state.environment?.issues).toContain('video-capture-failed')
    expect(close).toHaveBeenCalledBefore(cleanup)
  })

  it('Selkies 启动出错时保留诊断并回收浏览器，不启用其他后端', async () => {
    const media = { start: vi.fn(async () => { throw new Error('startup') }), close: vi.fn(async () => undefined), connect: vi.fn() }
    const { browser, cleanup } = fixture({ videoBackend: 'selkies', selkies: { publicIp: '203.0.113.10' } }, { createMedia: () => media })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    expect(browser.state).toMatchObject({ status: 'error', environment: { videoCodecs: [], issues: ['selkies-start-failed'] } })
    expect(media.close).toHaveBeenCalledBefore(cleanup)
  })

  it('does not probe or start when explicitly disabled', async () => {
    const { browser, discover, launch } = fixture({ enabled: false })
    expect(browser.state.videoBackend).toBe('selkies')
    expect(await browser.detect()).toMatchObject({ status: 'unavailable', environment: null })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(discover).not.toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
  })

  it('keeps discovery independent of startup and passes the explicit override without fallback', async () => {
    const { browser, discover, launch, environment } = fixture({ ...ffmpeg, executablePath: fixtureExecutable })
    discover.mockResolvedValueOnce({
      environment: { ...environment, browser: null, browsers: [], issues: ['executable-invalid'] },
      candidates: [],
      baseIssues: ['executable-invalid'],
      interactive: true,
    })
    expect(discover).not.toHaveBeenCalled()
    expect(await browser.detect()).toMatchObject({ status: 'unavailable', environment: { issues: ['executable-invalid'] } })
    expect(discover).toHaveBeenCalledWith(fixtureExecutable, undefined, ffmpeg)
    expect(launch).not.toHaveBeenCalled()
    await expect(browser.detect()).resolves.toMatchObject({ status: 'stopped' })
    expect(launch).not.toHaveBeenCalled()
  })

  it('只有显式回滚才探测 FFmpeg，缺少对应编码器时不启动其他后端', async () => {
    const { browser, discover, launch } = fixture(ffmpeg)
    expect((await browser.start()).videoBackend).toBe('ffmpeg')
    expect(discover).toHaveBeenCalledWith(undefined, expect.any(String), ffmpeg)
    expect(launch).toHaveBeenCalledWith(expect.anything(), fixtureExecutable, 'chrome', ffmpegLaunch)
    await browser.stop()
    const missing = fixture({ selkies: { publicIp: '203.0.113.10' } })
    missing.discover.mockResolvedValue({
      environment: { ...missing.environment, videoCodecs: [], issues: ['selkies-not-found'] },
      candidates: [{ view: missing.environment.browsers[0]!, executable: fixtureExecutable }],
      ffmpegExecutable: '/example/ffmpeg', baseIssues: ['selkies-not-found'], interactive: true,
    })
    await expect(missing.browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(missing.browser.state.videoBackend).toBe('selkies')
    expect(missing.launch).not.toHaveBeenCalled()
  })

  it('shares a single startup, revokes tickets on stop and never reuses the previous lease epoch', async () => {
    const { browser, launch } = fixture(ffmpeg)
    await Promise.all([browser.start(), browser.start()])
    expect(launch).toHaveBeenCalledTimes(1)
    const old = browser.requireSession()
    const previousPageEpoch = old.page.epoch
    const { leaseEpoch } = await old.access.takeover(actor, { clientId: 'test' })
    const { ticket } = old.access.issue(actor, { purpose: 'stream', mode: 'control', clientId: 'test', leaseEpoch }, origin)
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
    const { browser, launch, discover, environment } = fixture(ffmpeg)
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
    const { browser, launch, cleanup, verify } = fixture(ffmpeg)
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
    const { browser, cleanup, launch } = fixture(ffmpeg)
    const closeListener = vi.fn()
    browser.subscribe(() => undefined, closeListener)
    await browser.start()
    const { access } = browser.requireSession()
    const { ticket } = access.issue(actor, { purpose: 'stream', mode: 'view', clientId: 'test' }, origin)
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
    const { browser } = fixture({ ...ffmpeg, idleShutdownMinutes: 1 })
    await browser.start()
    const { access } = browser.requireSession()
    browser.subscribe(() => undefined, () => undefined)
    const { ticket } = access.issue(actor, { purpose: 'stream', mode: 'view', clientId: 'test' }, origin)
    const stream = access.connect(ticket, origin, () => undefined)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(browser.state.status).toBe('running')
    const lease = await access.takeover(actor, { clientId: 'test' })
    access.disconnect(stream.id)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(browser.state.owner.kind).toBe('user')
    access.release(actor, { clientId: 'test', ...lease })
    await vi.advanceTimersByTimeAsync(59_000)
    access.issue(actor, { purpose: 'stream', mode: 'view', clientId: 'test' }, origin)
    await vi.advanceTimersByTimeAsync(1000)
    expect(browser.state.status).toBe('stopped')
  })

  it('honors zero as no idle timeout without affecting explicit stop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { browser } = fixture({ ...ffmpeg, idleShutdownMinutes: 0 })
    await browser.start()
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(browser.state.status).toBe('running')
    expect(await browser.stop()).toMatchObject({ status: 'stopped' })
  })

  it('supports selecting among multiple browsers and persisting preferences across restarts', async () => {
    const edgeView = {
      id: 'edge', product: 'edge' as const, name: 'Microsoft Edge', version: '158.0.4370.61',
      isSystemDefault: true,
    }
    const chromeView = {
      id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '158.0.8127.108',
      isSystemDefault: false,
    }
    const multiDiscovery: BrowserDiscovery = {
      ffmpegExecutable: '/example/ffmpeg',
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8.0',
        browser: { product: 'edge', version: edgeView.version },
        browsers: [edgeView, chromeView],
        videoCodecs: ['h264'],
        issues: [],
      },
      candidates: [
        { view: edgeView, executable: '/example/Edge' },
        { view: chromeView, executable: '/example/Chrome' },
      ],
      baseIssues: [],
      interactive: true,
    }

    const first = fixture(ffmpeg, { discovery: multiDiscovery })
    const detected = await first.browser.detect()
    expect(detected.status).toBe('stopped')
    expect(detected.selection).toEqual({ browserId: 'edge' })

    // 默认按系统默认浏览器启动受管实例；运行中禁止在线切换默认浏览器。
    await first.browser.start()
    expect(first.launch).toHaveBeenCalledWith(expect.anything(), '/example/Edge', 'edge', ffmpegLaunch)
    await expect(first.browser.select({ browserId: 'chrome' })).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    await first.browser.stop()

    // 切换为 Chrome 后持久化，同 dataRoot 重新装配仍沿用已保存选择。
    const chromeSelected = await first.browser.select({ browserId: 'chrome' })
    expect(chromeSelected.status).toBe('stopped')
    expect(chromeSelected.selection).toEqual({ browserId: 'chrome' })
    const restarted = fixture(ffmpeg, { dataRoot: first.dataRoot, discovery: multiDiscovery })
    const reloaded = await restarted.browser.detect()
    expect(reloaded.selection).toEqual({ browserId: 'chrome' })
    await restarted.browser.start()
    expect(restarted.launch).toHaveBeenCalledWith(expect.anything(), '/example/Chrome', 'chrome', ffmpegLaunch)
  })

  it('launches managed persistent profile on Linux and cleans up async launch overtaken by stop', async () => {
    const linuxChrome = {
      id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '136.0.7103.92',
      isSystemDefault: false,
    }
    const linuxDiscovery: BrowserDiscovery = {
      ffmpegExecutable: '/example/ffmpeg',
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8.0',
        distribution: { id: 'ubuntu', versionId: '24.04' },
        browser: { product: 'chrome', version: linuxChrome.version },
        browsers: [linuxChrome],
        videoCodecs: ['h264'],
        issues: [],
      },
      candidates: [{ view: linuxChrome, executable: '/usr/bin/google-chrome-stable' }],
      baseIssues: [],
      interactive: true,
    }

    const base = fixture(ffmpeg, { discovery: linuxDiscovery })
    const closeAsync = vi.fn(async () => undefined)
    const launchEntered = Promise.withResolvers<void>()
    const pendingLaunch = Promise.withResolvers<Awaited<ReturnType<typeof base.launch>>>()
    const linuxBrowser = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), ffmpeg, {
      discover: async () => linuxDiscovery,
      launch: () => {
        launchEntered.resolve()
        return pendingLaunch.promise
      },
    })
    fixtures.add({ browser: linuxBrowser, dispose: () => undefined })

    // Linux 探测通过后直接就绪，启动独立持久 Profile 实例。
    const detected = await linuxBrowser.detect()
    expect(detected.status).toBe('stopped')
    expect(detected.selection).toEqual({ browserId: 'chrome' })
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

  it('supports managed Chrome installation with SSE progress, cancellation, mirror source selection and uninstall', async () => {
    const artifact = {
      version: '159.0.8154.59',
      platform: 'linux64' as const,
      archiveName: 'chrome-linux64.zip',
      relativeExecutable: 'chrome-linux64/chrome',
      size: 1000,
      sha256: 'a'.repeat(64),
    }
    const managedCandidate = {
      id: 'managed-chrome', product: 'chrome' as const, name: '内置 Chrome（托管）',
      version: artifact.version, isSystemDefault: false, managed: true,
    }
    let installedOnDisk = false
    const requestedUrls: string[] = []
    let installGate = Promise.withResolvers<void>()

    const base = fixture(ffmpeg)
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), ffmpeg, {
      discover: async () => ({
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6.8.0',
          distribution: { id: 'ubuntu', versionId: '24.04' },
          browser: installedOnDisk ? { product: 'chrome', version: artifact.version } : null,
          browsers: installedOnDisk ? [managedCandidate] : [],
          videoCodecs: ['h264'],
          issues: installedOnDisk ? [] : ['browser-not-found'],
        },
        candidates: installedOnDisk
          ? [{ view: managedCandidate, executable: '/data/browser/installed/chrome/159.0.8154.59/chrome-linux64/chrome' }]
          : [],
        baseIssues: installedOnDisk ? [] : ['browser-not-found'],
        interactive: true,
      }),
      launch: base.launch,
      resolveCatalogTarget: () => artifact,
      readInstalled: () => installedOnDisk
        ? {
            record: {
              version: 1, product: 'chrome', browserVersion: artifact.version,
              platform: 'linux64', relativeExecutable: artifact.relativeExecutable,
              sha256: artifact.sha256, installedAt: '2026-12-13T00:00:00.000Z',
            },
            executable: '/data/browser/installed/chrome/159.0.8154.59/chrome-linux64/chrome',
          }
        : null,
      install: async (options) => {
        requestedUrls.push(options.url)
        options.onProgress?.({ status: 'downloading', downloadedBytes: 500, totalBytes: 1000, progress: 50 })
        options.signal?.addEventListener('abort', () => installGate.resolve(), { once: true })
        await installGate.promise
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        options.onProgress?.({ status: 'verifying', downloadedBytes: 1000, totalBytes: 1000, progress: 100 })
        options.onProgress?.({ status: 'extracting', downloadedBytes: null, totalBytes: null, progress: null })
        installedOnDisk = true
        return {
          version: 1, product: 'chrome', browserVersion: artifact.version,
          platform: 'linux64', relativeExecutable: artifact.relativeExecutable,
          sha256: artifact.sha256, installedAt: '2026-12-13T00:00:00.000Z',
        }
      },
      uninstall: () => { installedOnDisk = false },
    })
    fixtures.add({ browser: managed, dispose: () => undefined })

    const snapshots: Array<{ status: string; installStatus?: string; progress?: number | null }> = []
    managed.subscribe(next => {
      snapshots.push({ status: next.status, installStatus: next.install?.status, progress: next.install?.progress })
    }, () => undefined)

    // 初始无浏览器不可用，默认国内镜像源。
    const initial = await managed.detect()
    expect(initial.status).toBe('unavailable')
    expect(initial.install).toMatchObject({
      status: 'idle', source: 'china', supported: true, targetVersion: artifact.version, installedVersion: null,
    })

    // 启动安装后立即返回 downloading，并互斥 start/select/uninstall/二次 install。
    const started = await managed.install({ source: 'china' })
    expect(started.install).toMatchObject({ status: 'downloading', source: 'china' })
    expect(requestedUrls[0]).toContain('cdn.npmmirror.com/binaries/chrome-for-testing/159.0.8154.59/linux64/chrome-linux64.zip')
    await expect(managed.start()).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    await expect(managed.install()).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    await expect(managed.uninstall()).rejects.toMatchObject({ code: 'BROWSER_BUSY' })

    // 取消安装立即回退到 idle 且未落盘。
    const cancelled = await managed.cancelInstall()
    expect(cancelled.install?.status).toBe('idle')
    expect(cancelled.install?.installedVersion).toBeNull()

    // 重新发起官方源（global）安装并完成，自动选中 managed-chrome 并转为可启动 stopped。
    installedOnDisk = false
    installGate = Promise.withResolvers<void>()
    await managed.install({ source: 'global' })
    expect(requestedUrls[1]).toContain('storage.googleapis.com/chrome-for-testing-public/159.0.8154.59/linux64/chrome-linux64.zip')
    installGate.resolve()
    await vi.waitFor(() => {
      expect(managed.state.install?.status).toBe('idle')
      expect(managed.state.install?.installedVersion).toBe(artifact.version)
      expect(managed.state.status).toBe('stopped')
    })
    expect(managed.state.selection).toEqual({ browserId: 'managed-chrome' })
    expect(snapshots.some(item => item.installStatus === 'downloading' && item.progress === 50)).toBe(true)
    expect(snapshots.some(item => item.installStatus === 'extracting')).toBe(true)

    // 卸载内置浏览器后自动重新探测并回到 unavailable。
    const uninstalled = await managed.uninstall()
    expect(uninstalled.status).toBe('unavailable')
    expect(uninstalled.install?.installedVersion).toBeNull()
    expect(uninstalled.selection).toEqual({ browserId: null })
  })

  it('forwards diagnostic logger to launcher and logs startup failures without leaking details to callers', async () => {
    const base = fixture(ffmpeg)
    const logEntries: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
    const logger = {
      log: (level: 'debug' | 'info' | 'warn' | 'error', component: string, message: string, extra?: unknown) => {
        logEntries.push({ level, component, message, extra })
      },
    }
    const launch = vi.fn((...args: Parameters<typeof base.launch>) => {
      const owned = base.launch(...args)
      return {
        ...owned,
        verify: async () => { throw new Error('No usable sandbox!') },
      }
    })
    const loggedBrowser = new ManagedBrowser(
      resolveStoragePaths({ dataRoot: base.dataRoot }),
      ffmpeg,
      { discover: base.discover, launch },
      logger,
    )
    fixtures.add({ browser: loggedBrowser, dispose: () => undefined })

    await expect(loggedBrowser.start()).rejects.toMatchObject({
      code: 'BROWSER_PROCESS_FAILED',
      message: 'BROWSER_PROCESS_FAILED',
    })
    expect(launch).toHaveBeenCalledWith(expect.anything(), fixtureExecutable, 'chrome', { ...ffmpegLaunch, logger })
    expect(logEntries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器启动失败',
    }))
  })

  it('logs diagnostic context when the CDP transport aborts while running, but stays silent on explicit stop', async () => {
    const base = fixture(ffmpeg)
    const logEntries: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
    const logger = {
      log: (level: 'debug' | 'info' | 'warn' | 'error', component: string, message: string, extra?: unknown) => {
        logEntries.push({ level, component, message, extra })
      },
    }
    const loggedBrowser = new ManagedBrowser(
      resolveStoragePaths({ dataRoot: base.dataRoot }),
      ffmpeg,
      { discover: base.discover, launch: base.launch },
      logger,
    )
    fixtures.add({ browser: loggedBrowser, dispose: () => undefined })

    await loggedBrowser.start()
    base.launch.mock.results[0]!.value.cdp.close()
    await vi.waitFor(() => expect(loggedBrowser.state.status).toBe('error'))
    expect(logEntries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器调试通道运行中断开，正在回收实例',
      extra: expect.objectContaining({
        reason: 'Chrome 调试管道已关闭',
        detail: { stage: 'closed' },
      }),
    }))

    logEntries.length = 0
    await loggedBrowser.start()
    await loggedBrowser.stop()
    expect(logEntries).toEqual([])
  })
})
