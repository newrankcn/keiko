import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveManagedBrowserCatalogTarget, resolveManagedBrowserDownloadUrl, resolveSelkiesDownloadUrl } from '../src/infrastructure/browser/catalog.js'
import type { BrowserDiscovery } from '../src/infrastructure/browser/environment.js'
import { ManagedBrowser } from '../src/infrastructure/browser/managed-browser.js'
import { resolveStoragePaths } from '../src/infrastructure/storage-path.js'
import { createManagedBrowserFixture, createMockBrowserMedia, fixtureExecutable } from './fixtures/managed-browser.js'

const actor = { userId: 'test', label: '测试用户', authenticationId: 'auth', permits: () => true }
const origin = 'https://example.com'
const defaultSelkies = { selkies: {} } as const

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
  it('不支持的 Gateway 不下发安装目标，并在探测和下载前拒绝安装', async () => {
    const base = fixture(defaultSelkies)
    const install = vi.fn()
    const browser = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), {}, {
      discover: base.discover, launch: base.launch, install,
      resolveCatalogTarget: () => resolveManagedBrowserCatalogTarget('darwin', 'arm64'),
    })
    fixtures.add({ browser, dispose: () => undefined })
    expect(browser.state.install).toMatchObject({ supported: false, pending: [], targetVersion: null, targetBytes: null })
    await expect(browser.install()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(base.discover).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
  })

  it('使用 Selkies 原生 Wayland：零端口配置探测，先启合成器再启浏览器，回收先关浏览器再停合成器', async () => {
    const waylandDisplay = { runtimeDir: '/tmp/keiko-ws-1', waylandDisplay: 'wayland-0', width: 960, height: 720 }
    const media = {
      start: vi.fn(async () => waylandDisplay),
      close: vi.fn(async () => undefined),
      attachViewer: vi.fn(),
      setControlEventCallbacks: vi.fn(),
      sendInput: vi.fn(async () => undefined),
      resize: vi.fn(async (viewport: { width: number; height: number }) => viewport),
    }
    const createMedia = vi.fn(() => media)
    const settings = { executablePath: '/example/selkies' }
    const { browser, discover, cleanup, launch } = fixture({ selkies: settings }, {
      createMedia,
    })
    await Promise.all([browser.detect(), browser.detect()])
    expect(discover).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(String), { settings })
    expect(createMedia).not.toHaveBeenCalled()

    const state = await browser.start({ viewport: { width: 961, height: 721 } })
    expect(state.videoBackend).toBe('selkies')
    expect(state.page.viewport).toEqual({ width: 960, height: 720 })
    expect(createMedia).toHaveBeenCalledWith(
      { executable: '/example/selkies' },
      { width: 960, height: 720 },
      expect.any(Function),
    )
    expect(media.start).toHaveBeenCalledOnce()
    expect(media.start).toHaveBeenCalledBefore(launch)
    expect(launch).toHaveBeenCalledWith(expect.anything(), fixtureExecutable, 'chrome', {
      waylandDisplay,
      logger: undefined,
    })
    expect(browser.requireSession().media).toBe(media)

    await browser.stop()
    expect(cleanup).toHaveBeenCalledBefore(media.close)
  })

  it('启动时拒绝非法视口参数且不触发探测或进程拉起', async () => {
    const { browser, discover, launch } = fixture(defaultSelkies)
    await expect(browser.start({ viewport: { width: 0, height: 800 } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    await expect(browser.start({ viewport: { width: Number.NaN, height: 800 } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    expect(discover).not.toHaveBeenCalled()
    expect(launch).not.toHaveBeenCalled()
  })

  it('媒体异常退出后立即封闭准入，并按先浏览器后合成器顺序回收对应代际', async () => {
    let fail: (() => void) | undefined
    const close = vi.fn(async () => undefined)
    const { browser, cleanup } = fixture(defaultSelkies, {
      createMedia(_target, initialViewport, failed) {
        fail = () => failed('video-capture-failed')
        return {
          start: async () => ({ runtimeDir: '/tmp/keiko-ws-fail', waylandDisplay: 'wayland-0', ...initialViewport }),
          close,
          attachViewer: vi.fn(),
          setControlEventCallbacks: vi.fn(),
          sendInput: vi.fn(async () => undefined),
          resize: vi.fn(async v => v),
        }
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
    expect(cleanup).toHaveBeenCalledBefore(close)
  })

  it('Selkies 启动出错时保留诊断并回收媒体，不拉起浏览器进程', async () => {
    const media = {
      start: vi.fn(async () => { throw new Error('startup') }),
      close: vi.fn(async () => undefined),
      attachViewer: vi.fn(),
      setControlEventCallbacks: vi.fn(),
      sendInput: vi.fn(async () => undefined),
      resize: vi.fn(async (v: { width: number; height: number }) => v),
    }
    const { browser, launch } = fixture(defaultSelkies, { createMedia: () => media })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    expect(browser.state).toMatchObject({ status: 'error', environment: { videoCodecs: [], issues: ['selkies-start-failed'] } })
    expect(media.close).toHaveBeenCalledOnce()
    expect(launch).not.toHaveBeenCalled()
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
    const { browser, discover, launch, environment } = fixture({ ...defaultSelkies, executablePath: fixtureExecutable })
    discover.mockResolvedValueOnce({
      environment: { ...environment, browser: null, browsers: [], issues: ['executable-invalid'] },
      candidates: [],
      baseIssues: ['executable-invalid'],
      interactive: true,
    })
    expect(discover).not.toHaveBeenCalled()
    expect(await browser.detect()).toMatchObject({ status: 'unavailable', environment: { issues: ['executable-invalid'] } })
    expect(discover).toHaveBeenCalledWith(fixtureExecutable, undefined, { installPath: expect.any(String), settings: defaultSelkies.selkies })
    expect(launch).not.toHaveBeenCalled()
    await expect(browser.detect()).resolves.toMatchObject({ status: 'stopped' })
    expect(launch).not.toHaveBeenCalled()
  })

  it('缺少 Selkies 时阻止启动，不回退其他后端', async () => {
    const missing = fixture(defaultSelkies)
    missing.discover.mockResolvedValue({
      environment: { ...missing.environment, videoCodecs: [], issues: ['selkies-not-found'] },
      candidates: [{ view: missing.environment.browsers[0]!, executable: fixtureExecutable }],
      baseIssues: ['selkies-not-found'],
      interactive: true,
    })
    await expect(missing.browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(missing.browser.state.videoBackend).toBe('selkies')
    expect(missing.launch).not.toHaveBeenCalled()
  })

  it('shares a single startup, revokes tickets on stop and never reuses the previous lease epoch', async () => {
    const { browser, launch } = fixture(defaultSelkies)
    await Promise.all([browser.start(), browser.start()])
    expect(launch).toHaveBeenCalledTimes(1)
    const old = browser.requireSession()
    const previousPageEpoch = old.page.epoch
    const { leaseEpoch } = await old.access.takeover(actor, { clientId: 'test' })
    const { ticket } = old.access.issue(actor, { purpose: 'stream', mode: 'control', clientId: 'test', leaseEpoch }, origin)
    expect(await browser.stop()).toMatchObject({ status: 'stopped', page: { epoch: 0, viewport: null } })
    await browser.start()
    const next = browser.requireSession()
    expect(next.page.epoch).toBeGreaterThan(previousPageEpoch)
    const newLease = await next.access.takeover(actor, { clientId: 'test' })
    expect(newLease.leaseEpoch).toBeGreaterThan(leaseEpoch)
    expect(() => next.access.connect(ticket, origin, () => undefined)).toThrow('BROWSER_STREAM_TICKET_INVALID')
    expect(() => next.access.release(actor, { clientId: 'test', leaseEpoch })).toThrow('BROWSER_TAKEOVER_REQUIRED')
  })

  it('does not admit a browser when stop overtakes an in-progress probe', async () => {
    const { browser, launch, discover, environment } = fixture(defaultSelkies)
    const discovered = Promise.withResolvers<BrowserDiscovery>()
    discover.mockReturnValueOnce(discovered.promise)
    const rejected = expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    await Promise.resolve()
    const stopped = browser.stop()
    discovered.resolve({
      environment,
      selkies: { executable: '/example/selkies' },
      candidates: [{ view: environment.browsers[0]!, executable: fixtureExecutable }],
      baseIssues: [],
      interactive: true,
    })
    await rejected
    await expect(stopped).resolves.toMatchObject({ status: 'stopped' })
    expect(launch).not.toHaveBeenCalled()
  })

  it('cleans up partial startup, retaining ownership and blocking restart if cleanup is not confirmed', async () => {
    const { browser, launch, cleanup, verify } = fixture(defaultSelkies)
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
    const { browser, cleanup, launch } = fixture(defaultSelkies)
    const closeListener = vi.fn()
    browser.subscribe(() => undefined, closeListener)
    await browser.start()
    const { access } = browser.requireSession()
    const { ticket } = access.issue(actor, { purpose: 'stream', mode: 'view', clientId: 'test' }, origin)
    const closeStream = vi.fn()
    access.connect(ticket, origin, closeStream)
    launch.mock.results[0]!.value.abort()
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
    const { browser } = fixture({ ...defaultSelkies, idleShutdownMinutes: 1 })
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
    const { browser } = fixture({ ...defaultSelkies, idleShutdownMinutes: 0 })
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
      selkies: { executable: '/example/selkies' },
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8.0',
        selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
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

    const first = fixture(defaultSelkies, { discovery: multiDiscovery })
    const detected = await first.browser.detect()
    expect(detected.status).toBe('stopped')
    expect(detected.selection).toEqual({ browserId: 'edge' })

    // 默认按系统默认浏览器启动受管实例；运行中禁止在线切换默认浏览器。
    await first.browser.start()
    expect(first.launch).toHaveBeenCalledWith(expect.anything(), '/example/Edge', 'edge', expect.objectContaining({
      waylandDisplay: expect.objectContaining({ waylandDisplay: 'wayland-0', width: 1280, height: 800 }),
    }))
    await expect(first.browser.select({ browserId: 'chrome' })).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    await first.browser.stop()

    // 切换为 Chrome 后持久化，同 dataRoot 重新装配仍沿用已保存选择。
    const chromeSelected = await first.browser.select({ browserId: 'chrome' })
    expect(chromeSelected.status).toBe('stopped')
    expect(chromeSelected.selection).toEqual({ browserId: 'chrome' })
    const restarted = fixture(defaultSelkies, { dataRoot: first.dataRoot, discovery: multiDiscovery })
    const reloaded = await restarted.browser.detect()
    expect(reloaded.selection).toEqual({ browserId: 'chrome' })
    await restarted.browser.start()
    expect(restarted.launch).toHaveBeenCalledWith(expect.anything(), '/example/Chrome', 'chrome', expect.objectContaining({
      waylandDisplay: expect.objectContaining({ waylandDisplay: 'wayland-0', width: 1280, height: 800 }),
    }))
  })

  it('launches managed persistent profile on Linux and cleans up async launch overtaken by stop', async () => {
    const linuxChrome = {
      id: 'chrome', product: 'chrome' as const, name: 'Google Chrome', version: '136.0.7103.92',
      isSystemDefault: false,
    }
    const linuxDiscovery: BrowserDiscovery = {
      selkies: { executable: '/example/selkies' },
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8.0',
        distribution: { id: 'ubuntu', versionId: '24.04' },
        selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
        browser: { product: 'chrome', version: linuxChrome.version },
        browsers: [linuxChrome],
        videoCodecs: ['h264'],
        issues: [],
      },
      candidates: [{ view: linuxChrome, executable: '/usr/bin/google-chrome-stable' }],
      baseIssues: [],
      interactive: true,
    }

    const base = fixture(defaultSelkies, { discovery: linuxDiscovery })
    const closeAsync = vi.fn(async () => undefined)
    const closeMedia = vi.fn(async () => undefined)
    const launchEntered = Promise.withResolvers<void>()
    const pendingLaunch = Promise.withResolvers<Awaited<ReturnType<typeof base.launch>>>()
    const linuxBrowser = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), defaultSelkies, {
      discover: async () => linuxDiscovery,
      createMedia: (_target, initialViewport) => ({
        ...createMockBrowserMedia(initialViewport),
        close: closeMedia,
      }),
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

    // 异步 launch 被 stop 抢先中断时，必须确认按先浏览器后合成器顺序回收已生成的句柄。
    const started = expect(linuxBrowser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    await launchEntered.promise
    const stopped = linuxBrowser.stop()
    const launched = base.launch(resolveStoragePaths({ dataRoot: base.dataRoot }), '/usr/bin/google-chrome-stable', 'chrome')
    pendingLaunch.resolve({ ...launched, close: async () => { await launched.close(); await closeAsync() } })
    await started
    await expect(stopped).resolves.toMatchObject({ status: 'stopped' })
    expect(closeAsync).toHaveBeenCalledTimes(1)
    expect(closeMedia).toHaveBeenCalledTimes(1)
    expect(closeAsync).toHaveBeenCalledBefore(closeMedia)
  })

  it('installs both components as one job and reuses Chrome when retrying a failed display download', async () => {
    const base = fixture(defaultSelkies)
    const artifact = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    const candidate = { id: 'managed-chrome', product: 'chrome' as const, name: 'Chrome',
      version: artifact.version, isSystemDefault: false, managed: true }
    const record = { version: 1 as const, product: 'chrome' as const, browserVersion: artifact.version,
      platform: artifact.platform, relativeExecutable: artifact.relativeExecutable, sha256: artifact.sha256,
      installedAt: '2026-12-15T00:00:00.000Z' }
    let chromeReady = false
    let displayReady = false
    const install = vi.fn(async () => { chromeReady = true; return record })
    const installSelkies = vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => { displayReady = true })
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), {}, {
      resolveCatalogTarget: () => artifact, launch: base.launch, install, installSelkies,
      readInstalled: () => chromeReady ? { record, executable: fixtureExecutable } : null,
      discover: async () => ({
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6', browser: chromeReady ? candidate : null,
          browsers: chromeReady ? [candidate] : [], videoCodecs: displayReady ? ['h264'] : [],
          issues: displayReady ? [] : ['selkies-not-found'],
        },
        interactive: true, baseIssues: displayReady ? [] : ['selkies-not-found'],
        candidates: chromeReady ? [{ view: candidate, executable: fixtureExecutable }] : [],
        ...(displayReady ? { selkies: { executable: '/example/selkies' } } : {}),
      }),
    })
    fixtures.add({ browser: managed, dispose: () => undefined })
    const progress: number[] = []
    managed.subscribe(state => {
      if (state.install.downloadedBytes !== null) progress.push(state.install.downloadedBytes)
    }, () => undefined)
    const start = await managed.install()
    expect(start.install).toMatchObject({ pending: ['chrome', 'selkies'], totalBytes: artifact.size + 93572319 })
    await vi.waitFor(() => expect(managed.state.install.status).toBe('failed'))
    expect(progress).toContain(artifact.size)
    expect(managed.state.install).toMatchObject({ component: 'selkies', pending: ['selkies'], targetBytes: 93572319 })
    expect(installSelkies).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://niop-github-obj.newrank.cn/keiko/mirror/selkies/selkies-2.3.0-x86_64' }))
    await managed.install({ source: 'global' })
    await vi.waitFor(() => expect(managed.state.install.status).toBe('idle'))
    expect(managed.state.install.pending).toEqual([])
    expect(managed.state.status).toBe('stopped')
    await managed.install()
    expect(install).toHaveBeenCalledOnce()
    expect(installSelkies).toHaveBeenCalledTimes(2)
    expect(installSelkies).toHaveBeenLastCalledWith(expect.objectContaining({ url: 'https://github.com/selkies-project/selkies/releases/download/2.3.0/selkies-2.3.0-x86_64' }))
  })

  it('reuses the explicit browser path and only fetches the missing display runtime', async () => {
    const base = fixture(defaultSelkies)
    const paths = resolveStoragePaths({ dataRoot: base.dataRoot })
    const done = Promise.withResolvers<void>()
    let ready = false
    const installSelkies = vi.fn(async () => { await done.promise; ready = true })
    const managed = new ManagedBrowser(paths, { executablePath: fixtureExecutable }, {
      resolveCatalogTarget: () => resolveManagedBrowserCatalogTarget('linux', 'x64'),
      launch: base.launch,
      installSelkies,
      discover: async (_executable, _install, probe) => {
        expect(probe.installPath).toBe(paths.browserInstallPath)
        const view = { id: 'custom', name: 'Chrome', product: 'chrome' as const, version: '159.0.8154.58', isSystemDefault: false }
        return {
          environment: {
            platform: 'linux', arch: 'x64', osVersion: '6', browser: view, browsers: [view],
            videoCodecs: ready ? ['h264'] : [], issues: ready ? [] : ['selkies-not-found'],
          },
          candidates: [{ view, executable: fixtureExecutable }], interactive: true,
          baseIssues: ready ? [] : ['selkies-not-found'],
          ...(ready ? { selkies: { executable: '/example/selkies' } } : {}),
        }
      },
    })
    fixtures.add({ browser: managed, dispose: () => undefined })
    const before = await managed.detect()
    expect(before.install).toMatchObject({ supported: true, pending: ['selkies'], targetBytes: 93572319 })
    const start = await managed.install()
    expect(start.install).toMatchObject({ component: 'selkies', status: 'downloading', totalBytes: 93572319 })
    expect(installSelkies).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://niop-github-obj.newrank.cn/keiko/mirror/selkies/selkies-2.3.0-x86_64',
    }))
    await expect(managed.start()).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    done.resolve()
    await vi.waitFor(() => expect(managed.state.install.status).toBe('idle'))
    expect(managed.state.install.pending).toEqual([])
    expect(managed.state.status).toBe('stopped')
    expect(managed.state.selection).toEqual(before.selection)
  })

  it('supports managed Chrome installation with SSE progress, cancellation, mirror source selection and uninstall', async () => {
    const artifact = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    expect(artifact).toMatchObject({
      version: '159.0.8154.58', size: 151925020, relativeExecutable: 'opt/google/chrome/chrome',
      sha256: '5ab9d93f3a84a2b1d9b5f40ef0561a5f67a242c073988054654f97ba2fa98e9a',
    })
    const executable = '/data/browser/installed/chrome/' + artifact.version + '/' + artifact.relativeExecutable
    expect(resolveSelkiesDownloadUrl('china', 'https://example.com/custom/'))
      .toBe('https://example.com/custom/selkies-2.3.0-x86_64')
    expect(resolveManagedBrowserDownloadUrl(artifact, 'china', 'https://example.com/custom/'))
      .toBe('https://example.com/custom/google-chrome-stable_159.0.8154.58-1_amd64.deb')
    const managedCandidate = {
      id: 'managed-chrome', product: 'chrome' as const, name: '内置 Chrome（托管）',
      version: artifact.version, isSystemDefault: false, managed: true,
    }
    let installedOnDisk = false
    const requestedUrls: string[] = []
    let installGate = Promise.withResolvers<void>()

    const base = fixture(defaultSelkies)
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), defaultSelkies, {
      discover: async () => ({
        selkies: { executable: '/example/selkies' },
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6.8.0',
          distribution: { id: 'ubuntu', versionId: '24.04' },
          selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
          browser: installedOnDisk ? { product: 'chrome', version: artifact.version } : null,
          browsers: installedOnDisk ? [managedCandidate] : [],
          videoCodecs: ['h264'],
          issues: installedOnDisk ? [] : ['browser-not-found'],
        },
        candidates: installedOnDisk
          ? [{ view: managedCandidate, executable }]
          : [],
        baseIssues: installedOnDisk ? [] : ['browser-not-found'],
        interactive: true,
      }),
      createMedia: (_target, initialViewport) => createMockBrowserMedia(initialViewport),
      launch: base.launch,
      resolveCatalogTarget: () => artifact,
      readInstalled: () => installedOnDisk
        ? {
            record: {
              version: 1, product: 'chrome', browserVersion: artifact.version,
              platform: 'linux64', relativeExecutable: artifact.relativeExecutable,
              sha256: artifact.sha256, installedAt: '2026-12-13T00:00:00.000Z',
            },
            executable,
          }
        : null,
      install: async (options) => {
        requestedUrls.push(options.url)
        options.onProgress?.({ status: 'downloading', downloadedBytes: artifact.size / 2, totalBytes: artifact.size, progress: 50 })
        options.signal?.addEventListener('abort', () => installGate.resolve(), { once: true })
        await installGate.promise
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        options.onProgress?.({ status: 'verifying', downloadedBytes: artifact.size, totalBytes: artifact.size, progress: 100 })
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
    expect(requestedUrls[0]).toBe('https://niop-github-obj.newrank.cn/keiko/mirror/chrome/google-chrome-stable_159.0.8154.58-1_amd64.deb')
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
    expect(requestedUrls[1]).toBe('https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_159.0.8154.58-1_amd64.deb')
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
    const base = fixture(defaultSelkies)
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
      defaultSelkies,
      {
        discover: base.discover,
        createMedia: (_target, initialViewport) => createMockBrowserMedia(initialViewport),
        launch,
      },
      logger,
    )
    fixtures.add({ browser: loggedBrowser, dispose: () => undefined })

    await expect(loggedBrowser.start()).rejects.toMatchObject({
      code: 'BROWSER_PROCESS_FAILED',
      message: 'BROWSER_PROCESS_FAILED',
    })
    expect(launch).toHaveBeenCalledWith(expect.anything(), fixtureExecutable, 'chrome', expect.objectContaining({
      waylandDisplay: expect.objectContaining({ waylandDisplay: 'wayland-0', width: 1280, height: 800 }),
      logger,
    }))
    expect(logEntries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器启动失败',
    }))
  })

  it('logs diagnostic context when the CDP transport aborts while running, but stays silent on explicit stop', async () => {
    const base = fixture(defaultSelkies)
    const logEntries: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
    const logger = {
      log: (level: 'debug' | 'info' | 'warn' | 'error', component: string, message: string, extra?: unknown) => {
        logEntries.push({ level, component, message, extra })
      },
    }
    const loggedBrowser = new ManagedBrowser(
      resolveStoragePaths({ dataRoot: base.dataRoot }),
      defaultSelkies,
      {
        discover: base.discover,
        createMedia: (_target, initialViewport) => createMockBrowserMedia(initialViewport),
        launch: base.launch,
      },
      logger,
    )
    fixtures.add({ browser: loggedBrowser, dispose: () => undefined })

    await loggedBrowser.start()
    base.launch.mock.results[0]!.value.abort()
    await vi.waitFor(() => expect(loggedBrowser.state.status).toBe('error'))
    expect(logEntries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器进程运行中异常退出，正在回收实例',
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
