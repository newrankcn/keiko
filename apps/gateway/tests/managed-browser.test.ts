import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  resolveManagedBrowserCatalogTarget, resolveManagedBrowserDownloadUrl, resolveSelkiesDownloadUrl,
  STANDARD_CHROME_CANDIDATE_ID, STANDARD_CHROME_EXECUTABLE,
} from '../src/infrastructure/browser/catalog.js'
import { chromeRestrictionVerifier } from '../src/infrastructure/browser/chrome-restrictions.js'
import type { BrowserDiscovery } from '../src/infrastructure/browser/environment.js'
import { ManagedBrowser } from '../src/infrastructure/browser/managed-browser.js'
import { resolveStoragePaths } from '../src/infrastructure/storage-path.js'
import { createManagedBrowserFixture, createMockBrowserMedia, fixtureExecutable, mockRestrictionVerifier } from './fixtures/managed-browser.js'

const actor = { userId: 'test', label: '测试用户', authenticationId: 'auth', permits: () => true }
const origin = 'https://example.com'
const defaultSelkies = { selkies: {} } as const
const fixtureStandardInstaller = {
  sudoPath: '/usr/bin/sudo',
  aptGetPath: '/usr/bin/apt-get',
  installPath: '/usr/bin/install',
  mvPath: '/usr/bin/mv',
  rmPath: '/usr/bin/rm',
  envPath: '/usr/bin/env',
} as const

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
  it.skipIf(process.platform === 'win32')('Gateway 重启遇到另一产品的未完成占用记录时，不改写记录或启动实例', async () => {
    const first = fixture(defaultSelkies)
    await first.browser.start()
    first.browser.beginDrain()
    await first.browser.stop()
    const paths = resolveStoragePaths({ dataRoot: first.dataRoot })
    mkdirSync(paths.browserRuntimePath, { recursive: true, mode: 0o700 })
    const marker = path.join(paths.browserRuntimePath, 'edge.json')
    writeFileSync(marker, '{}\n', { mode: 0o600 })
    const restarted = fixture(defaultSelkies, { dataRoot: first.dataRoot })
    expect(await restarted.browser.detect()).toMatchObject({
      status: 'unavailable', lifecycle: { reason: 'profile-blocked', cleanup: 'unconfirmed', canRestart: false },
    })
    await expect(restarted.browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(restarted.launch).not.toHaveBeenCalled()
    expect(readFileSync(marker, 'utf8')).toBe('{}\n')
    expect(JSON.stringify(restarted.browser.state)).not.toContain(paths.browserRuntimePath)
  })

  it('重启后保存的候选缺失时不自动切换到另一个产品，明确选择后可重新验证', async () => {
    const first = fixture(defaultSelkies)
    await first.browser.select({ browserId: 'chrome' })
    const edge = { ...first.environment.browsers[0]!, id: 'edge', name: 'Edge', product: 'edge' as const }
    const next = fixture(defaultSelkies, {
      dataRoot: first.dataRoot,
      discovery: {
        environment: { ...first.environment, browsers: [edge] },
        candidates: [{ executable: '/example/Edge', view: edge }],
        interactive: true, baseIssues: [], selkies: { executable: '/example/selkies' },
      },
    })
    await expect(next.browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(next.launch).not.toHaveBeenCalled()
    expect(next.browser.state.selection.browserId).toBeNull()
    expect(next.browser.state.environment?.issues).toContain('browser-selection-unavailable')
    await next.browser.select({ browserId: edge.id })
    await expect(next.browser.start()).resolves.toMatchObject({ runtime: { product: 'edge' } })
  })

  it('未验证的宿主即使选中锁定版本也不能启动或自动切换候选', async () => {
    const base = fixture(defaultSelkies)
    const standard = { ...base.environment.browsers[0]!, id: STANDARD_CHROME_CANDIDATE_ID, managed: true, version: '159.0.8154.58' }
    const edge = { ...base.environment.browsers[0]!, id: 'edge', name: 'Edge', product: 'edge' as const, isSystemDefault: false }
    const browser = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), defaultSelkies, {
      discover: async () => ({
        environment: { ...base.environment, browsers: [standard, edge] }, candidates: [
          { view: standard, executable: STANDARD_CHROME_EXECUTABLE },
          { view: edge, executable: '/usr/bin/microsoft-edge' },
        ],
        interactive: true, baseIssues: [], selkies: { executable: '/example/selkies' },
      }),
      launch: base.launch,
    })
    fixtures.add({ browser, dispose: () => undefined })
    expect(await browser.detect()).toMatchObject({ status: 'unavailable', restrictions: 'unconfirmed', selection: { browserId: standard.id } })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect((await browser.select({ browserId: 'edge' })).restrictions).toBe('unsupported')
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(base.launch).not.toHaveBeenCalled()
  })

  it.each(['timeout', 'stop', 'drain'] as const)('策略验证未完成时 %s 收回实例，迟到结果不能签发权限', async mode => {
    vi.useFakeTimers()
    const entered = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<AbortSignal>()
    const { browser, cleanup } = fixture(defaultSelkies, {
      restrictionVerifier: () => () => { entered.resolve(); return pending.promise },
    })
    const changes = vi.fn()
    browser.subscribe(changes, vi.fn())
    const start = expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    await entered.promise
    expect(browser.state.status).toBe('starting')
    expect(() => browser.requireSession()).toThrow('BROWSER_NOT_RUNNING')
    if (mode === 'stop') await browser.stop()
    else if (mode === 'drain') browser.beginDrain()
    else await vi.advanceTimersByTimeAsync(5001)
    await start
    pending.resolve(new AbortController().signal)
    await pending.promise
    expect(cleanup).toHaveBeenCalledOnce()
    expect(browser.state.runtime).toBeUndefined()
    expect(changes.mock.calls.some(([state]) => state.restrictions === 'verified')).toBe(false)
    expect(browser.state.status).toBe(mode === 'timeout' ? 'unavailable' : 'stopped')
    if (mode === 'drain') {
      expect((await browser.stop()).lifecycle).toMatchObject({ reason: 'gateway', cleanup: 'complete', canRestart: false })
    }
  })

  it('正常重开后撤销上一代的策略信号不会影响当前控制者', async () => {
    const previous = new AbortController()
    const current = new AbortController()
    const verify = vi.fn().mockResolvedValueOnce(previous.signal).mockResolvedValueOnce(current.signal)
    const { browser } = fixture(defaultSelkies, { restrictionVerifier: () => verify })
    await browser.start()
    await browser.stop()
    await browser.start()
    const { access } = browser.requireSession()
    const { leaseEpoch } = await access.takeover(actor, { clientId: 'next' })
    previous.abort()
    expect(browser.state).toMatchObject({ status: 'running', restrictions: 'verified', owner: { kind: 'user', epoch: leaseEpoch } })
  })

  it.each(['browser-policy-isolation-unavailable', 'browser-policy-conflict'] as const)(
    '宿主报告 %s 时，锁定版标准候选也不能创建显示服务或进程', async issue => {
      const base = fixture(defaultSelkies)
      const view = {
        ...base.environment.browsers[0]!, id: STANDARD_CHROME_CANDIDATE_ID, managed: true,
        version: resolveManagedBrowserCatalogTarget('linux', 'x64')!.version,
      }
      const createMedia = vi.fn()
      const browser = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), defaultSelkies, {
        discover: async () => ({
          environment: { ...base.environment, browser: view, browsers: [view], issues: [issue] },
          baseIssues: [issue], candidates: [{ view, executable: STANDARD_CHROME_EXECUTABLE }],
          interactive: true, selkies: { executable: '/example/selkies' },
        }),
        createMedia, launch: base.launch, restrictionVerifier: chromeRestrictionVerifier,
      })
      fixtures.add({ browser, dispose: () => undefined })
      expect(await browser.detect()).toMatchObject({
        status: 'unavailable', restrictions: 'unconfirmed', environment: { issues: [issue] },
      })
      await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
      expect(createMedia).not.toHaveBeenCalled()
      expect(base.launch).not.toHaveBeenCalled()
    },
  )

  it('系统浏览器版本不匹配或不支持核验时，安装计划提供标准 Chrome 安装', async () => {
    const base = fixture(defaultSelkies)
    const browser = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), defaultSelkies, {
      discover: async () => ({ ...(await base.discover()), standardInstaller: fixtureStandardInstaller }),
      launch: base.launch, restrictionVerifier: chromeRestrictionVerifier,
      resolveCatalogTarget: () => resolveManagedBrowserCatalogTarget('linux', 'x64'),
    })
    fixtures.add({ browser, dispose: () => undefined })
    expect(await browser.detect()).toMatchObject({
      status: 'unavailable', restrictions: 'unsupported', install: { pending: ['chrome'] },
    })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(base.launch).not.toHaveBeenCalled()
  })

  it('进程验证失败和策略撤销都收回准入', async () => {
    const controller = new AbortController()
    const verify = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(controller.signal)
      .mockImplementation(async () => new AbortController().signal)
    const { browser, cleanup, launch } = fixture(defaultSelkies, { restrictionVerifier: () => verify })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(browser.state.runtime).toBeUndefined()
    expect(browser.state.restrictions).toBe('unconfirmed')
    expect(browser.state.environment?.issues).toContain('browser-policy-verification-failed')
    expect(cleanup).toHaveBeenCalledOnce()
    expect((await browser.start()).restrictions).toBe('verified')
    expect(browser.state.environment?.issues).not.toContain('browser-policy-verification-failed')
    const { access } = browser.requireSession()
    const lease = await access.takeover(actor, { clientId: 'first' })
    const { ticket } = access.issue(actor, { purpose: 'stream', clientId: 'first', mode: 'control', ...lease }, origin)
    const close = vi.fn()
    access.connect(ticket, origin, close)
    controller.abort()
    expect(close).toHaveBeenCalledOnce()
    expect(browser.state.runtime).toBeUndefined()
    expect(() => browser.requireSession()).toThrow('BROWSER_NOT_RUNNING')
    await expect(browser.stop()).resolves.toMatchObject({ lifecycle: { reason: 'policy-lost', cleanup: 'complete' } })
    expect(launch).toHaveBeenCalledTimes(2)
    await browser.start()
    expect(browser.state.owner.kind).toBe('idle')
    expect(verify).toHaveBeenCalledTimes(3)
    expect(() => browser.requireSession().access.connect(ticket, origin, close)).toThrow('BROWSER_STREAM_TICKET_INVALID')
  })

  it('运行摘要使用握手版本，丢弃迟到合成诊断；订阅和快照一致且不含内部信息', async () => {
    const { browser, verify, readCompositing } = fixture(defaultSelkies)
    const change = vi.fn()
    browser.subscribe(change, () => undefined)
    const pending = Promise.withResolvers<'hardware'>()
    readCompositing.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('sensitive renderer'))
    verify.mockResolvedValueOnce({ version: '159.0.8154.58', profile: 'created', language: 'C.UTF-8', sandbox: 'disabled' })
    expect((await browser.detect()).runtime).toBeUndefined()
    const started = await browser.start()
    expect(started.environment?.browser?.version).toBe('158.0.0.0')
    expect(started.runtime).toMatchObject({ version: '159.0.8154.58', profile: 'created', sandbox: 'disabled', wayland: 'ready', video: 'waiting' })
    expect(change).toHaveBeenLastCalledWith(started)
    await browser.stop()
    expect(browser.state.runtime).toBeUndefined()
    expect(browser.state.lifecycle).toMatchObject({ reason: 'manual', cleanup: 'complete' })
    await browser.start()
    pending.resolve('hardware')
    await pending.promise
    expect(browser.state.runtime).toMatchObject({ version: '158.0.0.0', profile: 'reused', compositing: 'unknown' })
    expect(JSON.stringify(change.mock.calls)).not.toMatch(/sensitive renderer|example\/Chrome|keiko-ws-fixture|wayland-0/)
    browser.beginDrain()
    expect(browser.state.runtime).toBeUndefined()
    await expect(browser.stop()).resolves.toMatchObject({ lifecycle: { reason: 'gateway', canRestart: false } })
  })

  it('首帧只在订阅后计时，迟到的视频包可修正超时，后续不逐帧发布', async () => {
    vi.useFakeTimers()
    let callbacks: Parameters<ReturnType<typeof createMockBrowserMedia>['attachViewer']>[0] | undefined
    const { browser } = fixture(defaultSelkies, {
      createMedia: (_, viewport) => ({
        ...createMockBrowserMedia(viewport),
        attachViewer: cb => {
          callbacks = cb
          return { ackFrame: vi.fn(), close: vi.fn() }
        },
      }),
    })
    await browser.start()
    await vi.advanceTimersByTimeAsync(11_000)
    expect(browser.state.runtime?.video).toBe('waiting')
    browser.requireSession().attachVideoStream({ onVideoFrame: vi.fn(), onClose: vi.fn() })
    await vi.advanceTimersByTimeAsync(10_001)
    expect(browser.state.runtime?.video).toBe('failed')
    const change = vi.fn()
    browser.subscribe(change, vi.fn())
    const frame = { keyFrame: true, width: 640, height: 480, stripeY: 0, frameId: 1, payload: Buffer.from([1]) }
    callbacks!.onFrame(frame)
    callbacks!.onFrame(frame)
    expect(change).toHaveBeenCalledOnce()
    expect(browser.state.runtime?.video).toBe('first-frame')
  })

  it('合成器启动失败并回收失败时保留所有权，显式清理后才允许重试', async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error('uncertain')).mockResolvedValue(undefined)
    const { browser, launch } = fixture(defaultSelkies, {
      createMedia: (_, viewport) => ({ ...createMockBrowserMedia(viewport), close, start: async () => { throw new Error('failed') } }),
    })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    expect(browser.state.lifecycle).toMatchObject({ cleanup: 'failed', canRestart: false })
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
    await expect(browser.stop()).resolves.toMatchObject({ status: 'stopped', lifecycle: { cleanup: 'complete', canRestart: true } })
    expect(close).toHaveBeenCalledTimes(2)
    expect(launch).not.toHaveBeenCalled()
  })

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
    expect(discover).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(String), { stateHome: expect.any(String), settings })
    expect(createMedia).not.toHaveBeenCalled()

    const state = await browser.start({ viewport: { width: 961, height: 721 } })
    expect(state.videoBackend).toBe('selkies')
    expect(state.supportsTextReplacement).toBe(true)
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
    expect(browser.state.lifecycle).toMatchObject({ reason: 'selkies-interrupted', cleanup: 'complete', canRestart: true })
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
    expect(discover).toHaveBeenCalledWith(fixtureExecutable, undefined, { stateHome: expect.any(String), settings: defaultSelkies.selkies })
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
    await expect(browser.stop()).resolves.toMatchObject({ status: 'error', lifecycle: { reason: 'browser-interrupted', canRestart: true } })
    expect(cleanup).toHaveBeenCalledTimes(1)
    browser.beginDrain()
    expect(closeListener).toHaveBeenCalledTimes(1)
    await expect(browser.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
  })

  it('shuts down after 10 minutes without effective interaction even with active viewers or leases, ignoring hover, release and status taps', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { browser } = fixture({ ...defaultSelkies })
    await browser.start()
    const session = browser.requireSession()
    const { access } = session
    browser.subscribe(() => undefined, () => undefined)

    // 仅存在只读观看连接与未使用票据时，不会阻止 10 分钟空闲关闭。
    const { ticket: viewTicket } = access.issue(actor, { purpose: 'stream', mode: 'view', clientId: 'viewer' }, origin)
    access.connect(viewTicket, origin, () => undefined)
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(browser.state.status).toBe('running')

    // 新取得控制租约重置 10 分钟计时；幂等重复接管与纯鼠标悬停不重置计时。
    const lease = await access.takeover(actor, { clientId: 'operator' })
    const { ticket: controlTicket } = access.issue(actor, { purpose: 'stream', mode: 'control', clientId: 'operator', ...lease }, origin)
    const controlStream = access.connect(controlTicket, origin, () => undefined)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(browser.state.status).toBe('running')
    await access.takeover(actor, { clientId: 'operator' })
    await session.control(controlStream.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'move', x: 100, y: 120, buttons: 0, modifiers: 0 },
    })
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 59_000)
    expect(browser.state.status).toBe('running')

    // 释放控制与签发票据均不顺延计时；再过 1 秒满 10 分钟静默关闭并保留 Profile。
    access.release(actor, { clientId: 'operator', ...lease })
    access.issue(actor, { purpose: 'stream', mode: 'view', clientId: 'viewer-2' }, origin)
    await vi.advanceTimersByTimeAsync(1000)
    expect(browser.state.status).toBe('stopped')
    expect(browser.state.lifecycle).toMatchObject({ reason: 'idle', cleanup: 'complete', profile: 'retained' })
  })

  it('defers 10-minute idle shutdown on effective control operations and shuts down even while lease stays held', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { browser } = fixture({ ...defaultSelkies })
    await browser.start()
    const session = browser.requireSession()
    const { access } = session
    const lease = await access.takeover(actor, { clientId: 'operator' })
    const { ticket } = access.issue(actor, { purpose: 'stream', mode: 'control', clientId: 'operator', ...lease }, origin)
    const stream = access.connect(ticket, origin, () => undefined)

    // 第 8 分钟发生滚轮操作，计时顺延至第 18 分钟。
    await vi.advanceTimersByTimeAsync(8 * 60_000)
    await session.control(stream.id, {
      pageEpoch: 1,
      action: { kind: 'wheel', x: 20, y: 30, deltaX: 0, deltaY: 120, modifiers: 0 },
    })
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect(browser.state.status).toBe('running')

    // 第 14 分钟发生按住拖动操作，计时顺延至第 24 分钟；随后保持控制租约不操作满 10 分钟仍自动关闭。
    await session.control(stream.id, {
      pageEpoch: 1,
      action: { kind: 'pointer', phase: 'move', x: 50, y: 60, buttons: 1, modifiers: 0 },
    })
    await vi.advanceTimersByTimeAsync(9 * 60_000 + 59_000)
    expect(browser.state.status).toBe('running')
    expect(browser.state.owner.kind).toBe('user')
    await vi.advanceTimersByTimeAsync(1000)
    expect(browser.state.status).toBe('stopped')
    expect(browser.state.owner.kind).toBe('idle')
    expect(browser.state.lifecycle).toMatchObject({ reason: 'idle', cleanup: 'complete', profile: 'retained' })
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
      restrictionVerifier: mockRestrictionVerifier,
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
    const candidate = { id: STANDARD_CHROME_CANDIDATE_ID, product: 'chrome' as const, name: 'Google Chrome',
      version: artifact.version, isSystemDefault: false, managed: true }
    const chromeRecord = { browserVersion: artifact.version, sha256: artifact.sha256, installedAt: '2026-12-16T00:00:00.000Z' }
    const selkiesRecord = { version: '2.3.0', sha256: '85fa03b4a5002ce2d03c5abde7e10577289ac3318d9fbde3750cd3d3b6dd396f', installedAt: '2026-12-16T00:00:00.000Z' }
    let chromeReady = false
    let displayReady = false
    const currentRecord = () => chromeReady || displayReady
      ? { version: 2 as const, ...(chromeReady ? { chrome: chromeRecord } : {}), ...(displayReady ? { selkies: selkiesRecord } : {}) }
      : null
    const install = vi.fn(async () => { chromeReady = true; return currentRecord()! })
    const installSelkies = vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => { displayReady = true; return currentRecord()! })
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), {}, {
      resolveCatalogTarget: () => artifact, launch: base.launch, install, installSelkies,
      readStandardRecord: currentRecord,
      hasLegacyManagedFiles: () => false,
      discover: async () => ({
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6', browser: chromeReady ? candidate : null,
          browsers: chromeReady ? [candidate] : [], videoCodecs: displayReady ? ['h264'] : [],
          issues: displayReady ? [] : ['selkies-not-found'],
        },
        interactive: true, baseIssues: displayReady ? [] : ['selkies-not-found'],
        candidates: chromeReady ? [{ view: candidate, executable: STANDARD_CHROME_EXECUTABLE }] : [],
        standardInstaller: fixtureStandardInstaller,
        ...(displayReady ? { selkies: { executable: '/usr/local/bin/selkies' } } : {}),
      }),
    })
    fixtures.add({ browser: managed, dispose: () => undefined })
    const progress: number[] = []
    managed.subscribe(state => {
      if (state.install.downloadedBytes !== null) progress.push(state.install.downloadedBytes)
    }, () => undefined)
    const start = await managed.install()
    expect(start.install).toMatchObject({ pending: ['chrome', 'selkies'], totalBytes: artifact.size + 93572319 })
    expect(start.environment?.issues).toContain('browser-restriction-verifier-unavailable')
    await vi.waitFor(() => expect(managed.state.install.status).toBe('failed'))
    expect(progress).toContain(artifact.size)
    expect(managed.state.install).toMatchObject({ component: 'selkies', pending: ['selkies'], targetBytes: 93572319 })
    expect(installSelkies).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://niop-github-obj.newrank.cn/keiko/mirror/selkies/selkies-2.3.0-x86_64' }))
    await managed.install({ source: 'global' })
    await vi.waitFor(() => expect(managed.state.install.status).toBe('idle'))
    expect(managed.state.install.pending).toEqual([])
    expect(managed.state.status).toBe('unavailable')
    expect(managed.state.restrictions).not.toBe('verified')
    await managed.install()
    expect(install).toHaveBeenCalledOnce()
    expect(installSelkies).toHaveBeenCalledTimes(2)
    expect(managed.state.environment?.issues).toContain('browser-restriction-verifier-unavailable')
    await expect(managed.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
    expect(base.launch).not.toHaveBeenCalled()
    expect(installSelkies).toHaveBeenLastCalledWith(expect.objectContaining({ url: 'https://github.com/selkies-project/selkies/releases/download/2.3.0/selkies-2.3.0-x86_64' }))
  })

  it.each(['selkies-not-found', 'selkies-probe-failed'] as const)('reuses the explicit browser path and only fetches the missing display runtime (%s)', async issue => {
    const base = fixture(defaultSelkies)
    const paths = resolveStoragePaths({ dataRoot: base.dataRoot })
    const done = Promise.withResolvers<void>()
    let ready = false
    const selkiesRecord = { version: '2.3.0', sha256: '85fa03b4a5002ce2d03c5abde7e10577289ac3318d9fbde3750cd3d3b6dd396f', installedAt: '2026-12-16T00:00:00.000Z' }
    const installSelkies = vi.fn(async () => { await done.promise; ready = true; return { version: 2 as const, selkies: selkiesRecord } })
    const managed = new ManagedBrowser(paths, { executablePath: fixtureExecutable }, {
      resolveCatalogTarget: () => resolveManagedBrowserCatalogTarget('linux', 'x64'),
      readStandardRecord: () => ready ? { version: 2 as const, selkies: selkiesRecord } : null,
      hasLegacyManagedFiles: () => false,
      launch: base.launch,
      installSelkies,
      discover: async (_executable, _install, probe) => {
        expect(probe.stateHome).toBe(path.join(paths.cachePath, 'selkies'))
        const view = { id: 'custom', name: 'Chrome', product: 'chrome' as const, version: '159.0.8154.58', isSystemDefault: false }
        return {
          environment: {
            platform: 'linux', arch: 'x64', osVersion: '6', browser: view, browsers: [view],
            videoCodecs: ready ? ['h264'] : [], issues: ready ? [] : [issue],
          },
          candidates: [{ view, executable: fixtureExecutable }], interactive: true,
          baseIssues: ready ? [] : [issue],
          standardInstaller: fixtureStandardInstaller,
          ...(ready ? { selkies: { executable: '/usr/local/bin/selkies' } } : {}),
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
    expect(managed.state.status).toBe('unavailable')
    expect(managed.state.restrictions).not.toBe('verified')
    expect(managed.state.selection).toEqual(before.selection)
  })

  it('supports standard Chrome installation with SSE progress, cancellation, mirror source selection and uninstall', async () => {
    const artifact = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    expect(artifact).toMatchObject({
      version: '159.0.8154.58', size: 151925020, relativeExecutable: 'opt/google/chrome/chrome',
      sha256: '5ab9d93f3a84a2b1d9b5f40ef0561a5f67a242c073988054654f97ba2fa98e9a',
    })
    expect(resolveSelkiesDownloadUrl('china', 'https://example.com/custom/'))
      .toBe('https://example.com/custom/selkies-2.3.0-x86_64')
    expect(resolveManagedBrowserDownloadUrl(artifact, 'china', 'https://example.com/custom/'))
      .toBe('https://example.com/custom/google-chrome-stable_159.0.8154.58-1_amd64.deb')
    const standardCandidate = {
      id: STANDARD_CHROME_CANDIDATE_ID, product: 'chrome' as const, name: 'Google Chrome',
      version: artifact.version, isSystemDefault: false, managed: true,
    }
    let installedOnDisk = false
    const requestedUrls: string[] = []
    let installGate = Promise.withResolvers<void>()

    const base = fixture(defaultSelkies)
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), defaultSelkies, {
      discover: async () => ({
        selkies: { executable: '/usr/local/bin/selkies' },
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6.8.0',
          distribution: { id: 'ubuntu', versionId: '24.04' },
          selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
          browser: installedOnDisk ? { product: 'chrome', version: artifact.version } : null,
          browsers: installedOnDisk ? [standardCandidate] : [],
          videoCodecs: ['h264'],
          issues: installedOnDisk ? [] : ['browser-not-found'],
        },
        candidates: installedOnDisk
          ? [{ view: standardCandidate, executable: STANDARD_CHROME_EXECUTABLE }]
          : [],
        baseIssues: installedOnDisk ? [] : ['browser-not-found'],
        interactive: true,
        standardInstaller: fixtureStandardInstaller,
      }),
      createMedia: (_target, initialViewport) => createMockBrowserMedia(initialViewport),
      launch: base.launch,
      resolveCatalogTarget: () => artifact,
      readStandardRecord: () => installedOnDisk
        ? {
            version: 2 as const,
            chrome: { browserVersion: artifact.version, sha256: artifact.sha256, installedAt: '2026-12-16T00:00:00.000Z' },
          }
        : null,
      hasLegacyManagedFiles: () => false,
      install: async (options) => {
        requestedUrls.push(options.url)
        options.onProgress?.({ status: 'downloading', downloadedBytes: artifact.size / 2, totalBytes: artifact.size, progress: 50 })
        options.signal?.addEventListener('abort', () => installGate.resolve(), { once: true })
        await installGate.promise
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        options.onProgress?.({ status: 'verifying', downloadedBytes: artifact.size, totalBytes: artifact.size, progress: 100 })
        options.onProgress?.({ status: 'installing', downloadedBytes: null, totalBytes: null, progress: null })
        installedOnDisk = true
        return {
          version: 2 as const,
          chrome: { browserVersion: artifact.version, sha256: artifact.sha256, installedAt: '2026-12-16T00:00:00.000Z' },
        }
      },
      uninstall: async () => { installedOnDisk = false },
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

    // 重新发起官方源（global）安装并完成，自动选中标准 chrome。
    installedOnDisk = false
    installGate = Promise.withResolvers<void>()
    await managed.install({ source: 'global' })
    expect(requestedUrls[1]).toBe('https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_159.0.8154.58-1_amd64.deb')
    installGate.resolve()
    await vi.waitFor(() => {
      expect(managed.state.install?.status).toBe('idle')
      expect(managed.state.install?.installedVersion).toBe(artifact.version)
      expect(managed.state.status).toBe('unavailable')
      expect(managed.state.restrictions).not.toBe('verified')
    })
    expect(managed.state.selection).toEqual({ browserId: STANDARD_CHROME_CANDIDATE_ID })
    expect(snapshots.some(item => item.installStatus === 'downloading' && item.progress === 50)).toBe(true)
    expect(snapshots.some(item => item.installStatus === 'installing')).toBe(true)

    // 卸载后自动重新探测并回到 unavailable。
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
        restrictionVerifier: mockRestrictionVerifier,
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
        restrictionVerifier: mockRestrictionVerifier,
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

  it('repairs missing Linux APT system dependencies when standard Chrome is already installed at target version', async () => {
    const base = fixture(defaultSelkies)
    const artifact = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    const candidate = {
      id: STANDARD_CHROME_CANDIDATE_ID, product: 'chrome' as const, name: 'Google Chrome',
      version: artifact.version, isSystemDefault: false, managed: true, libraries: 'checked' as const,
    }
    const standardRecord = {
      version: 2 as const,
      chrome: { browserVersion: artifact.version, sha256: artifact.sha256, installedAt: '2026-12-16T00:00:00.000Z' },
    }
    const depTarget = {
      sudoPath: '/usr/bin/sudo',
      aptGetPath: '/usr/bin/apt-get',
      envPath: '/usr/bin/env',
      packages: ['bubblewrap', 'fonts-noto-cjk'],
    }
    let depsInstalled = false
    const order: string[] = []
    const installSystemDependencies = vi.fn(async (target) => {
      expect(target).toEqual(depTarget)
      order.push('dependencies')
      depsInstalled = true
    })
    const install = vi.fn(async () => { order.push('chrome'); return standardRecord })

    // 模拟标准 Chrome 已存在且版本一致，但缺少 bubblewrap/字体等宿主机依赖。
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), {}, {
      resolveCatalogTarget: () => artifact,
      restrictionVerifier: mockRestrictionVerifier,
      launch: base.launch,
      install,
      installSystemDependencies,
      readStandardRecord: () => standardRecord,
      hasLegacyManagedFiles: () => false,
      discover: async () => ({
        selkies: { executable: '/usr/local/bin/selkies' },
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6.8.0',
          distribution: { id: 'ubuntu', versionId: '24.04' },
          selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
          browser: { product: 'chrome', version: artifact.version },
          browsers: [candidate],
          videoCodecs: ['h264'],
          issues: depsInstalled ? [] : ['browser-policy-isolation-unavailable'],
        },
        candidates: [{ view: candidate, executable: STANDARD_CHROME_EXECUTABLE }],
        baseIssues: depsInstalled ? [] : ['browser-policy-isolation-unavailable'],
        interactive: true,
        standardInstaller: fixtureStandardInstaller,
        ...(depsInstalled ? {} : { systemDependencies: depTarget }),
      }),
    })
    fixtures.add({ browser: managed, dispose: () => undefined })

    const before = await managed.detect()
    expect(before.status).toBe('unavailable')
    expect(before.install).toMatchObject({
      supported: true,
      pending: ['dependencies'],
      targetBytes: null,
      installedVersion: artifact.version,
    })

    const started = await managed.install()
    expect(started.install).toMatchObject({
      status: 'installing',
      component: 'dependencies',
      progress: null,
      downloadedBytes: null,
      totalBytes: null,
    })
    await vi.waitFor(() => expect(managed.state.install.status).toBe('idle'))
    expect(order).toEqual(['dependencies'])
    expect(installSystemDependencies).toHaveBeenCalledOnce()
    expect(install).not.toHaveBeenCalled()
    expect(managed.state.status).toBe('stopped')
    expect(managed.state.selection).toEqual({ browserId: STANDARD_CHROME_CANDIDATE_ID })
    expect(managed.state.install.pending).toEqual([])
  })

  it('marks dependencies installation failed when shared libraries remain missing after apt-get', async () => {
    const base = fixture(defaultSelkies)
    const artifact = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    const candidate = {
      id: STANDARD_CHROME_CANDIDATE_ID, product: 'chrome' as const, name: 'Google Chrome',
      version: artifact.version, isSystemDefault: false, managed: true, libraries: 'missing' as const,
    }
    const standardRecord = {
      version: 2 as const,
      chrome: { browserVersion: artifact.version, sha256: artifact.sha256, installedAt: '2026-12-16T00:00:00.000Z' },
    }
    const depTarget = {
      sudoPath: '/usr/bin/sudo',
      aptGetPath: '/usr/bin/apt-get',
      packages: ['libgbm1'],
    }
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), {}, {
      resolveCatalogTarget: () => artifact,
      launch: base.launch,
      installSystemDependencies: vi.fn(async () => undefined),
      readStandardRecord: () => standardRecord,
      hasLegacyManagedFiles: () => false,
      discover: async () => ({
        selkies: { executable: '/usr/local/bin/selkies' },
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6.8.0',
          distribution: { id: 'ubuntu', versionId: '24.04' },
          selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
          browser: { product: 'chrome', version: artifact.version },
          browsers: [candidate],
          videoCodecs: ['h264'],
          missingLibraries: ['libcustom-unknown.so.1'],
          issues: ['missing-shared-libraries'],
        },
        candidates: [{ view: candidate, executable: STANDARD_CHROME_EXECUTABLE, missingLibraries: ['libcustom-unknown.so.1'] }],
        baseIssues: ['missing-shared-libraries'],
        interactive: true,
        standardInstaller: fixtureStandardInstaller,
        systemDependencies: depTarget,
      }),
    })
    fixtures.add({ browser: managed, dispose: () => undefined })

    await managed.install()
    await vi.waitFor(() => expect(managed.state.install.status).toBe('failed'))
    expect(managed.state.install).toMatchObject({
      status: 'failed',
      component: 'dependencies',
      errorCode: 'BROWSER_INSTALL_FAILED',
    })
  })

  it('logs diagnostic errors when post-install probe does not match standard Chrome executable', async () => {
    const base = fixture(defaultSelkies)
    const artifact = resolveManagedBrowserCatalogTarget('linux', 'x64')!
    const candidate = {
      id: STANDARD_CHROME_CANDIDATE_ID, product: 'chrome' as const, name: 'Google Chrome',
      version: artifact.version, isSystemDefault: false,
    }
    const standardRecord = {
      version: 2 as const,
      chrome: { browserVersion: artifact.version, sha256: artifact.sha256, installedAt: '2026-12-16T00:00:00.000Z' },
    }
    const entries: Array<{ level: string; component: string; message: string; extra?: unknown }> = []
    const logger = {
      log: (level: 'debug' | 'info' | 'warn' | 'error', component: string, message: string, extra?: unknown) => {
        entries.push({ level, component, message, extra })
      },
    }
    let installed = false
    const managed = new ManagedBrowser(resolveStoragePaths({ dataRoot: base.dataRoot }), {}, {
      resolveCatalogTarget: () => artifact,
      launch: base.launch,
      install: vi.fn(async () => {
        installed = true
        return standardRecord
      }),
      readStandardRecord: () => (installed ? standardRecord : null),
      hasLegacyManagedFiles: () => false,
      discover: async () => ({
        selkies: { executable: '/usr/local/bin/selkies' },
        environment: {
          platform: 'linux', arch: 'x64', osVersion: '6.8.0',
          distribution: { id: 'ubuntu', versionId: '24.04' },
          selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
          browser: installed ? { product: 'chrome', version: artifact.version } : null,
          browsers: installed ? [candidate] : [],
          videoCodecs: ['h264'],
          issues: installed ? [] : ['browser-not-found'],
        },
        candidates: installed ? [{ view: candidate, executable: '/opt/google/chrome/google-chrome' }] : [],
        baseIssues: installed ? [] : ['browser-not-found'],
        interactive: true,
        standardInstaller: fixtureStandardInstaller,
      }),
    }, logger)
    fixtures.add({ browser: managed, dispose: () => undefined })

    await managed.install()
    await vi.waitFor(() => expect(managed.state.install.status).toBe('failed'))
    expect(managed.state.install).toMatchObject({
      status: 'failed',
      component: 'chrome',
      errorCode: 'BROWSER_INSTALL_FAILED',
    })
    expect(entries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器安装后未检测到预期版本标准 Chrome',
      extra: expect.objectContaining({
        expectedExecutable: STANDARD_CHROME_EXECUTABLE,
        candidates: [expect.objectContaining({ executable: '/opt/google/chrome/google-chrome' })],
      }),
    }))
    expect(entries).toContainEqual(expect.objectContaining({
      level: 'error',
      component: 'ManagedBrowser',
      message: '托管浏览器安装失败',
      extra: expect.objectContaining({
        component: 'chrome',
        errorCode: 'BROWSER_INSTALL_FAILED',
      }),
    }))
  })
})
