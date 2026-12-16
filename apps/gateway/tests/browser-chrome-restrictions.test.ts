import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { MANAGED_BROWSER_VERSION, STANDARD_CHROME_CANDIDATE_ID, STANDARD_CHROME_EXECUTABLE } from '../src/infrastructure/browser/catalog.js'
import { BrowserCdpCommandError, BrowserCdpContextUnavailableError, type BrowserCdpTransport } from '../src/infrastructure/browser/cdp-pipe.js'
import {
  CHROME_POLICY, chromeRestrictionVerifier, isolatedChromeArgs, verifyChromePolicy,
} from '../src/infrastructure/browser/chrome-restrictions.js'
import type { OwnedBrowserProcess } from '../src/infrastructure/browser/process.js'

const standardChrome = { id: STANDARD_CHROME_CANDIDATE_ID, name: 'Google Chrome', product: 'chrome' as const, managed: true,
  isSystemDefault: false, version: MANAGED_BROWSER_VERSION }
const pages = ['chrome://extensions', 'chrome://settings', 'chrome://policy', 'chrome://flags']
const stores = ['chromewebstore.google.com', 'chrome.google.com/webstore', 'chrome.google.com/extensions']
const blocked = 'net::ERR_BLOCKED_BY_ADMINISTRATOR'

/** 只提供模拟 Chrome 的固定字段，在隔离的 JS 上下文执行实际谓词，避免用硬编码 true 绕过验证。 */
function probe() {
  const controller = new AbortController()
  const entry = <T>(value: T) => ({ metadata: ['managed'], value })
  const prefs = {
    extensions: {
      management: entry<Record<string, { installation_mode: string }>>({ '*': { installation_mode: 'blocked' } }),
      ui: { developer_mode: entry(false) },
      install: { allowlist: entry<string[]>([]), forcelist: entry<Record<string, string>>({}) },
    },
    policy: {
      url_blocklist: entry([...pages, ...stores]), url_allowlist: entry<string[]>([]),
      incognito_mode_url_allowlist: entry<string[]>([]),
    },
  }
  const registry = [{ location: 'COMPONENT', registry_status: 'ENABLED' }, { location: 'INTERNAL', registry_status: 'DISABLED' }]
  const options = {
    close: true, failAt: '', errorText: '', exception: false, contextPending: 0,
    commitPending: 0, missingLoader: false, rejectAt: '',
  }
  let url = ''
  const navigations: string[] = []
  let blockedNetwork = false
  const send = vi.fn(async (method: string, params: Readonly<Record<string, unknown>> = {}, sessionId?: string) => {
    if (method === 'Target.createTarget') {
      expect(params).toMatchObject({ background: true, url: 'about:blank' })
      return { targetId: 'check' }
    }
    if (method === 'Target.attachToTarget') {
      expect(params.targetId).toBe('check')
      return { sessionId: 'check-session' }
    }
    if (method === 'Target.closeTarget') {
      expect(params.targetId).toBe('check')
      return { success: options.close }
    }
    expect(sessionId).toBe('check-session')
    if (method === 'Page.navigate') {
      url = String(params.url)
      if (url.startsWith('http')) expect(blockedNetwork).toBe(true)
      navigations.push(url)
      if (url === options.rejectAt || (url === 'chrome://settings' && options.commitPending > 0)) {
        throw new BrowserCdpCommandError(-32000)
      }
      if (url === options.failAt) return { errorText: options.errorText }
      if (['chrome://prefs-internals/', 'chrome://extensions-internals/', 'about:blank'].includes(url)) return {}
      return { errorText: blocked, loaderId: options.missingLoader ? undefined : 'loader-' + navigations.length }
    }
    if (method === 'Page.getFrameTree') {
      const stale = options.commitPending > 0
      if (stale) options.commitPending--
      const loaderId = 'loader-' + (stale ? navigations.length - 1 : navigations.length)
      return { frameTree: { frame: { loaderId } } }
    }
    if (method === 'Runtime.evaluate') {
      if (url === 'chrome://prefs-internals/' && options.contextPending > 0) {
        options.contextPending--
        throw new BrowserCdpContextUnavailableError()
      }
      if (options.exception) return { exceptionDetails: {}, result: { value: true } }
      const json = url === 'chrome://prefs-internals/' ? prefs : registry
      const document = { readyState: 'complete', querySelector: () => ({ textContent: JSON.stringify(json) }) }
      const value: unknown = runInNewContext(String(params.expression), { location: { href: url }, document }, { timeout: 500 })
      expect(typeof value).toBe('boolean')
      return { result: { value } }
    }
    if (method === 'Page.resetNavigationHistory') {
      expect(url).toBe('about:blank')
      return {}
    }
    if (method === 'Network.enable') return {}
    if (method === 'Network.setBlockedURLs') {
      expect(params.urls).toEqual(expect.arrayContaining(['http://*', 'https://*']))
      blockedNetwork = true
      return {}
    }
    throw new Error('Unexpected CDP method ' + method)
  })
  const cdp = { signal: controller.signal, send: send as BrowserCdpTransport['send'] }
  return { cdp, controller, prefs, registry, options, navigations, send }
}

describe('内置 Chrome 的共享限制', () => {
  it('只读挂载先于 Chrome，策略只覆盖管理目标且不移除已有用户扩展', () => {
    const args = isolatedChromeArgs('/private/Chrome', ['--remote-debugging-pipe', '--disable-extensions'])
    expect(args.indexOf('--unshare-user')).toBeGreaterThanOrEqual(0)
    expect(args.indexOf('--tmpfs')).toBeLessThan(args.indexOf('--file'))
    expect(args.indexOf('--file')).toBeLessThan(args.indexOf('--remount-ro'))
    expect(args.indexOf('--remount-ro')).toBeLessThan(args.indexOf('/private/Chrome'))
    expect(args).not.toContain('--unshare-user-try')
    expect(JSON.parse(CHROME_POLICY)).toMatchObject({
      ExtensionSettings: { '*': { installation_mode: 'blocked' } }, ExtensionDeveloperModeSettings: 1,
      URLBlocklist: [...pages, ...stores],
    })
  })

  it('只允许标准安装路径的锁定版 Chrome 进入验证，拒绝自定义路径、非标准路径和握手版本漂移', async () => {
    const candidate = { executable: STANDARD_CHROME_EXECUTABLE, view: standardChrome }
    for (const item of [
      { ...candidate, view: { ...standardChrome, id: 'custom' } },
      { ...candidate, view: { ...standardChrome, id: 'managed-chrome' } },
      { ...candidate, executable: '/example/Chrome' },
      { ...candidate, view: { ...standardChrome, product: 'edge' as const } },
      { ...candidate, view: { ...standardChrome, version: '158.0.0.0' } },
    ]) expect(chromeRestrictionVerifier(item)).toBeUndefined()
    const verify = chromeRestrictionVerifier(candidate)!
    const { cdp } = probe()
    const verifyChrome = vi.fn(() => verifyChromePolicy(cdp))
    const instance: OwnedBrowserProcess = {
      signal: cdp.signal, verify: vi.fn(), verifyChromePolicy: verifyChrome, close: vi.fn(),
    }
    expect(await verify(instance, '158.0.0.0')).toBeUndefined()
    expect(verifyChrome).not.toHaveBeenCalled()
    expect(await verify(instance, standardChrome.version)).toBe(cdp.signal)
  })

  it('核对全部页面、子页和商店，只有本次进程存活且检查标签已关闭才返回凭据', async () => {
    const { cdp, controller, navigations, send } = probe()
    const signal = await verifyChromePolicy(cdp)
    expect(signal).toBe(controller.signal)
    expect(navigations).toEqual(expect.arrayContaining([
      ...pages, 'chrome://settings/privacy', 'chrome://extensions/shortcuts', ...stores.map(host => 'https://' + host + '/'),
    ]))
    expect(navigations.at(-1)).toBe('about:blank')
    expect(send.mock.calls.at(-2)).toEqual(['Page.resetNavigationHistory', {}, 'check-session'])
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
    controller.abort()
    expect(signal?.aborted).toBe(true)
  })

  it('扩展拦截页延迟提交时等待主框架切换，再检查设置页且不重复导航', async () => {
    const { cdp, options, navigations } = probe()
    options.commitPending = 2
    const logger = { log: vi.fn() }
    expect(await verifyChromePolicy(cdp, logger)).toBe(cdp.signal)
    expect(navigations).toEqual([
      'chrome://prefs-internals/', 'chrome://extensions-internals/', ...pages,
      'chrome://settings/privacy', 'chrome://extensions/shortcuts', ...stores.map(host => 'https://' + host + '/'), 'about:blank',
    ])
    expect(logger.log).not.toHaveBeenCalled()
  })

  it.each(['missing-loader', 'commit-timeout'])('无法确认拦截页提交（%s）时停止探测并清理标签', async reason => {
    const { cdp, options, navigations, send } = probe()
    if (reason === 'missing-loader') options.missingLoader = true
    else options.commitPending = 100
    const logger = { log: vi.fn() }
    expect(await verifyChromePolicy(cdp, logger)).toBeUndefined()
    expect(navigations.slice(2)).toEqual(['chrome://extensions', 'about:blank'])
    expect(logger.log).toHaveBeenCalledExactlyOnceWith('warn', 'ManagedBrowser', '托管 Chrome 策略核验失败', {
      stage: 'extensions', reason,
    })
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
  })

  it('设置页导航被 CDP 拒绝时不重发，记录方法和错误码并关闭检查标签', async () => {
    const { cdp, options, navigations, send } = probe()
    options.rejectAt = 'chrome://settings'
    const logger = { log: vi.fn() }
    await expect(verifyChromePolicy(cdp, logger)).rejects.toThrow('Chrome 拒绝了调试命令')
    expect(navigations.slice(2)).toEqual(['chrome://extensions', 'chrome://settings', 'about:blank'])
    expect(logger.log).toHaveBeenCalledExactlyOnceWith('warn', 'ManagedBrowser', '托管 Chrome 策略核验失败', {
      stage: 'settings', reason: 'cdp-error', method: 'Page.navigate', cdpCode: -32000,
    })
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
  })

  it('检查页切换上下文时只重试读取，仍需验证扩展和所有入口', async () => {
    const { options, cdp, navigations } = probe()
    const logger = { log: vi.fn() }
    options.contextPending = 1
    expect(await verifyChromePolicy(cdp, logger)).toBe(cdp.signal)
    expect(navigations.filter(url => url === 'chrome://prefs-internals/')).toHaveLength(1)
    expect(navigations).toContain('chrome://extensions-internals/')
    expect(navigations).toContain('https://chromewebstore.google.com/')
    expect(logger.log).not.toHaveBeenCalled()
  })

  it('上下文恢复后策略不符仍拒绝，日志只保留首次失败阶段和固定原因', async () => {
    const { options, cdp, prefs, send } = probe()
    const logger = { log: vi.fn() }
    options.contextPending = 1
    prefs.policy.url_allowlist.value.push('private.example.test')
    options.close = false
    expect(await verifyChromePolicy(cdp, logger)).toBeUndefined()
    expect(logger.log).toHaveBeenCalledExactlyOnceWith('warn', 'ManagedBrowser', '托管 Chrome 策略核验失败', {
      stage: 'preferences', reason: 'mismatch',
    })
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
  })

  it('执行上下文持续不可用时有界退出，仍清理检查页', async () => {
    const { options, cdp, navigations, send } = probe()
    options.contextPending = 100
    const logger = { log: vi.fn() }
    expect(await verifyChromePolicy(cdp, logger)).toBeUndefined()
    expect(logger.log).toHaveBeenCalledWith('warn', 'ManagedBrowser', '托管 Chrome 策略核验失败', {
      stage: 'preferences', reason: 'not-ready',
    })
    expect(navigations).toEqual(['chrome://prefs-internals/', 'about:blank'])
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
  })

  it('无法移除检查页的历史时，仍然关闭检查标签并拒绝准入', async () => {
    const { options, cdp, send } = probe()
    options.failAt = 'about:blank'
    options.errorText = 'net::ERR_ABORTED'
    expect(await verifyChromePolicy(cdp)).toBeUndefined()
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
  })

  it.each(['recommended', 'exception', 'forced', 'allowed', 'developer', 'missing', 'site', 'incognito', 'enabled', 'unknown', 'script', 'close'])('%s 不产生准入证明并尝试关闭检查标签', async kind => {
    const { prefs, registry, options, cdp, send } = probe()
    if (kind === 'recommended') prefs.extensions.management.metadata = ['recommended']
    if (kind === 'exception') prefs.extensions.management.value.example = { installation_mode: 'allowed' }
    if (kind === 'forced') prefs.extensions.install.forcelist.value.example = 'test'
    if (kind === 'allowed') prefs.extensions.install.allowlist.value.push('test')
    if (kind === 'developer') prefs.extensions.ui.developer_mode.value = true
    if (kind === 'missing') prefs.policy.url_blocklist.value.pop()
    if (kind === 'site') prefs.policy.url_allowlist.value.push('example.test')
    if (kind === 'incognito') prefs.policy.incognito_mode_url_allowlist.value.push('*')
    if (kind === 'enabled') registry[1]!.registry_status = 'ENABLED'
    if (kind === 'unknown') registry[1]!.registry_status = 'UNKNOWN'
    if (kind === 'script') options.exception = true
    if (kind === 'close') options.close = false
    expect(await verifyChromePolicy(cdp)).toBeUndefined()
    if (kind === 'enabled') expect(send.mock.calls.at(-2)).toEqual(['Page.resetNavigationHistory', {}, 'check-session'])
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
  })

  it.each([
    ['', 'not-blocked'], ['net::ERR_BLOCKED_BY_CLIENT', 'client-blocked'],
    ['net::ERR_FAILED', 'navigation-error'], ['net::ERR_NAME_NOT_RESOLVED', 'navigation-error'],
  ])('商店实际放行或请求失败（%s）都不算管理员策略拦截', async (errorText, reason) => {
    const { options, cdp, send } = probe()
    options.failAt = 'https://chromewebstore.google.com/'
    options.errorText = errorText
    const logger = { log: vi.fn() }
    expect(await verifyChromePolicy(cdp, logger)).toBeUndefined()
    expect(logger.log).toHaveBeenCalledWith('warn', 'ManagedBrowser', '托管 Chrome 策略核验失败', {
      stage: 'web-store', reason,
    })
    expect(send).toHaveBeenLastCalledWith('Target.closeTarget', { targetId: 'check' })
  })
})
