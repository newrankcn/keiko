import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, readdir, realpath } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { BrowserEnvironmentIssue } from '@keiko/protocol/gateway'
import { MANAGED_BROWSER_VERSION, STANDARD_CHROME_CANDIDATE_ID, STANDARD_CHROME_EXECUTABLE } from './catalog.js'
import { BrowserCdpCommandError, BrowserCdpContextUnavailableError, type BrowserCdpTransport } from './cdp-pipe.js'
import type { DiscoveredBrowserCandidate } from './environment.js'
import type { BrowserDiagnosticLogger, OwnedBrowserProcess } from './process.js'

const run = promisify(execFile)
export const BWRAP = '/usr/bin/bwrap'
const PRIVATE_ROOT = '/etc/opt'
const MANAGED = PRIVATE_ROOT + '/chrome/policies/managed'
const INTERNAL = ['chrome://extensions', 'chrome://settings', 'chrome://policy', 'chrome://flags']
const STORES = ['chromewebstore.google.com', 'chrome.google.com/webstore', 'chrome.google.com/extensions']

/** 策略随进程通过单独的文件描述符传入，不写主机策略目录，不删除已有扩展。 */
export const CHROME_POLICY = JSON.stringify({
  ExtensionSettings: { '*': { installation_mode: 'blocked' } },
  ExtensionDeveloperModeSettings: 1,
  URLBlocklist: [...INTERNAL, ...STORES],
})

// 先在子进程挂载命名空间覆盖已存在的目录，随后所有 mkdir、写入和只读重挂载都只作用于 tmpfs。
const PRIVATE_MOUNT = ['--unshare-user', '--die-with-parent', '--dev-bind', '/', '/', '--tmpfs', PRIVATE_ROOT, '--dir', MANAGED]
const READ_ONLY = ['--remount-ro', PRIVATE_ROOT, '--']

/** 只接受系统的非特权程序。挂载目标必须已经存在且不可由非特权用户替换。 */
async function trustedPath(file: string, directory: boolean): Promise<boolean> {
  const stat = await lstat(file)
  if (stat.uid !== 0 || (stat.mode & 0o6022) !== 0 || (await realpath(file)) !== file) return false
  if (directory ? !stat.isDirectory() : !stat.isFile()) return false
  await access(file, constants.X_OK)
  return true
}

/** 不覆盖既有机器策略或注册信息；允许发行版预建的空策略目录。 */
async function hasMachineConfiguration(): Promise<boolean> {
  const chrome = PRIVATE_ROOT + '/chrome'
  if (!(await readdir(PRIVATE_ROOT)).includes('chrome')) return false
  if (!await trustedPath(chrome, true)) return true
  for (const entry of await readdir(chrome)) {
    const root = chrome + '/' + entry
    if (entry !== 'policies' || !await trustedPath(root, true)) return true
    for (const kind of await readdir(root)) {
      const subdir = root + '/' + kind
      if (!['managed', 'recommended'].includes(kind) || !await trustedPath(subdir, true) || (await readdir(subdir)).length) return true
    }
  }
  return false
}

/** 探测与启动使用同样的非 root 隔离条件；只运行 true，不打开窗口、不改 Profile。 */
export async function checkChromeIsolation(): Promise<BrowserEnvironmentIssue | undefined> {
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid?.()
      || !await trustedPath(PRIVATE_ROOT, true) || !await trustedPath(BWRAP, false)) return 'browser-policy-isolation-unavailable'
    if (await hasMachineConfiguration()) return 'browser-policy-conflict'
    await run(BWRAP, [...PRIVATE_MOUNT, ...READ_ONLY, '/usr/bin/true'], {
      cwd: '/', env: { LANG: 'C', PATH: '/usr/bin:/bin' }, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 4096,
    })
    return undefined
  } catch { return 'browser-policy-isolation-unavailable' }
}

/** FD 3/4 保留给 Chrome 私有调试管道；FD 5 在执行 Chrome 前由 bwrap 消费。 */
export function isolatedChromeArgs(executable: string, browserArgs: readonly string[]): string[] {
  return [...PRIVATE_MOUNT, '--file', '5', MANAGED + '/keiko.json', ...READ_ONLY, executable, ...browserArgs]
}

/** 仅接受标准安装路径的锁定版 Google Chrome，其他产品和自定义路径不可复用这一套核验。 */
export function chromeRestrictionVerifier(candidate: DiscoveredBrowserCandidate) {
  const { view, executable } = candidate
  if (view.id !== STANDARD_CHROME_CANDIDATE_ID || view.product !== 'chrome'
    || view.version !== MANAGED_BROWSER_VERSION || executable !== STANDARD_CHROME_EXECUTABLE) return undefined
  return async (instance: OwnedBrowserProcess, version: string) => {
    if (version !== MANAGED_BROWSER_VERSION || !instance.verifyChromePolicy) return undefined
    return instance.verifyChromePolicy()
  }
}

// Chrome 159 内部页只在渲染进程内投影布尔值。不得通过管道取回偏好、扩展清单或页面文本。
const PREFS = `(() => {
  const prefs = JSON.parse(document.querySelector('pre').textContent)
  const managed = entry => entry?.metadata?.length === 1 && entry.metadata[0] === 'managed'
  const rules = prefs.extensions.management
  const dev = prefs.extensions.ui.developer_mode
  const blocked = prefs.policy.url_blocklist
  const install = prefs.extensions.install
  const urls = ${JSON.stringify([...INTERNAL, ...STORES])}
  return managed(rules) && Object.keys(rules.value).length === 1
    && rules.value['*']?.installation_mode === 'blocked'
    && managed(dev) && dev.value === false
    && Object.keys(install.allowlist.value).length === 0 && Object.keys(install.forcelist.value).length === 0
    && managed(blocked) && Array.isArray(blocked.value) && blocked.value.length === urls.length
    && urls.every(url => blocked.value.includes(url)) && prefs.policy.url_allowlist.value.length === 0
    && !prefs.policy.incognito_mode_url_allowlist?.value?.length
})()`
const REGISTRY = `(() => {
  const entries = JSON.parse(document.querySelector('pre#json').textContent)
  return Array.isArray(entries) && entries.every(item =>
    ['COMPONENT', 'EXTERNAL_COMPONENT'].includes(item.location) ||
    ['DISABLED', 'BLOCKLISTED', 'BLOCKED'].includes(item.registry_status))
})()`

/** 在本代唯一的后台检查标签内验证强制来源、有效值、扩展状态和管理员拦截。异常一律不准入。 */
export async function verifyChromePolicy(
  cdp: Pick<BrowserCdpTransport, 'send' | 'signal'>,
  logger?: BrowserDiagnosticLogger,
): Promise<AbortSignal | undefined> {
  // 仅记首个失败点。后续清理失败不覆盖原始原因，不记录页面内容、CDP 错误原文或用户数据。
  let reported = false
  const reject = (stage: string, reason: string, detail?: { method: string; cdpCode?: number }) => {
    if (!reported) logger?.log('warn', 'ManagedBrowser', '托管 Chrome 策略核验失败', { stage, reason, ...detail })
    reported = true
    return undefined
  }
  const send = async <T>(stage: string, ...args: Parameters<BrowserCdpTransport['send']>) => {
    try { return await cdp.send<T>(...args) }
    catch (error) {
      if (!(error instanceof BrowserCdpContextUnavailableError)) {
        const code = error instanceof BrowserCdpCommandError ? error.cdpCode : undefined
        reject(stage, 'cdp-error', { method: args[0], ...(code !== undefined ? { cdpCode: code } : {}) })
      }
      throw error
    }
  }
  const { targetId } = await send<{ targetId: string }>('create', 'Target.createTarget', { url: 'about:blank', background: true })
  if (!targetId) return reject('create', 'missing-target')
  let cleared = false
  let closed = false
  try {
    const { sessionId } = await send<{ sessionId: string }>('attach', 'Target.attachToTarget', { targetId, flatten: true })
    if (!sessionId) return reject('attach', 'missing-session')
    const navigate = (stage: string, url: string) =>
      send<{ errorText?: string; loaderId?: string }>(stage, 'Page.navigate', { url }, sessionId)
    // Page.navigate 可在拦截页提交前返回。仅轮询检查标签的主框架，避免在切换文档时发起下一次导航。
    const waitForCommit = async (stage: string, loaderId: string | undefined) => {
      if (!loaderId) return reject(stage, 'missing-loader')
      for (let attempt = 0; attempt < 20; attempt++) {
        const { frameTree } = await send<{ frameTree: { frame: { loaderId: string } } }>(
          stage, 'Page.getFrameTree', {}, sessionId,
        )
        if (frameTree.frame.loaderId === loaderId) return true
        await sleep(40, undefined, { signal: cdp.signal })
      }
      return reject(stage, 'commit-timeout')
    }
    const check = async (stage: string, url: string, predicate: string) => {
      if ((await navigate(stage, url)).errorText) return reject(stage, 'navigation-error')
      const expression = 'location.href === ' + JSON.stringify(url) + ' && document.readyState === "complete" ? (' + predicate + ') : null'
      for (let attempt = 0; attempt < 20; attempt++) {
        // 跨文档导航的响应可能早于新上下文就绪。只重试只读求值，不重发导航或重试否定结果。
        const reply = await send<{ result: { value?: unknown }; exceptionDetails?: unknown }>(
          stage, 'Runtime.evaluate', { expression, returnByValue: true }, sessionId,
        ).catch((error: unknown) => {
          if (error instanceof BrowserCdpContextUnavailableError && !cdp.signal.aborted) return undefined
          throw error
        })
        if (reply?.exceptionDetails) return reject(stage, 'script-error')
        if (reply && reply.result.value !== null) return reply.result.value === true || reject(stage, 'mismatch')
        await sleep(40, undefined, { signal: cdp.signal })
      }
      return reject(stage, 'not-ready')
    }
    // Ctrl+Shift+T 和崩溃恢复不应带回包含 Profile 诊断的历史。仅清理刚创建的检查标签。
    try {
      if (!await check('preferences', 'chrome://prefs-internals/', PREFS)
        || !await check('registry', 'chrome://extensions-internals/', REGISTRY)) return undefined
      // 仅对检查标签断开外部 HTTP(S) 请求。网络错误、DevTools 拦截或超时均不能代替浏览器策略错误。
      await send('network-enable', 'Network.enable', {}, sessionId)
      await send('network-block', 'Network.setBlockedURLs', { urls: ['http://*', 'https://*'] }, sessionId)
      for (const url of [...INTERNAL, 'chrome://settings/privacy', 'chrome://extensions/shortcuts', ...STORES.map(host => 'https://' + host + '/')]) {
        const stage = url.startsWith('chrome://') ? url.slice('chrome://'.length) : 'web-store'
        const { errorText, loaderId } = await navigate(stage, url)
        if (errorText !== 'net::ERR_BLOCKED_BY_ADMINISTRATOR') {
          if (!errorText) return reject(stage, 'not-blocked')
          return reject(stage, errorText === 'net::ERR_BLOCKED_BY_CLIENT' ? 'client-blocked' : 'navigation-error')
        }
        if (!await waitForCommit(stage, loaderId)) return undefined
      }
    } finally {
      if (!cdp.signal.aborted && await check('clear', 'about:blank', 'true')) {
        await send('reset-history', 'Page.resetNavigationHistory', {}, sessionId)
        cleared = true
      }
    }
  } finally {
    const result = await send<{ success: boolean }>('close', 'Target.closeTarget', { targetId })
    closed = result.success === true
    if (!closed) reject('close', 'close-failed')
  }
  // 私有只读挂载和禁用用户扩展的开关与进程同寿命，不跨代缓存证明。
  return cleared && closed && !cdp.signal.aborted ? cdp.signal : undefined
}
