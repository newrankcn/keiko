import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Agent, request } from 'node:http'
import type { GatewayBrowserAuthorization, GatewayStatusResponse, KeikoDesktopConfiguration, KeikoDesktopConsoleConnection, KeikoDesktopLaunchContext, KeikoDesktopOwner } from '@keiko/protocol/gateway'
import { getGatewayBaseUrl, isGatewayResponse } from '@keiko/protocol/gateway'
import { DEFAULT_USER_AGENT } from '@keiko/protocol/http'
import { currentDesktopBundle } from './desktop-bundle.js'
import { currentServiceBundle, verifyServiceBundleDirectory } from './service-bundle.js'
import { GatewayCredentialStore, GATEWAY_TOKEN_FILE_NAME } from './gateway-credentials.js'
import { GatewayRuntimeMetadataStore, isGatewayProcessAlive } from './gateway-runtime/index.js'
import { SettingsManager } from './settings-manager.js'
import { assertUpdatePath, updateProcessIdentity } from './web-update-state.js'
import { assertDesktopUpdateStartupAllowed, desktopStateDirectory } from './desktop-update-state.js'

const PROXIES = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'] as const
const OMIT = /^(?:NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|NODE_EXTRA_CA_CERTS|ELECTRON_RUN_AS_NODE|DYLD_.*|LD_.*|KEIKO_.*|DB_PATH|HOST|PORT)$/i

/**
 * 原生宿主的只读启动准备：不执行 shell profile、不创建业务库、不注册或启动服务。
 * 只从固定私有配置与 GUI 实际环境解析，输出须经私有管道消费，不能写入普通日志。
 */
export async function desktopLaunchContext(options: { dataRoot?: string; hostPid?: number; guardianPid?: number } = {}): Promise<KeikoDesktopLaunchContext> {
  const bundle = currentDesktopBundle()
  const service = currentServiceBundle()
  if (!bundle || !service) throw new Error('桌面启动准备只允许使用完整应用的随附 Node/CLI。')
  verifyServiceBundleDirectory(service.root)
  const home = os.homedir()
  const stateDirectory = desktopStateDirectory()
  const config = readDesktopConfiguration(path.join(stateDirectory, 'desktop.json'))
  const dataRoot = canonicalDesktopPath(options.dataRoot ?? config.dataRoot ?? process.env.KEIKO_HOME ?? path.join(home, '.keiko'))
  assertDesktopUpdateStartupAllowed(dataRoot, bundle)
  const settings = new SettingsManager(path.join(dataRoot, 'keiko.json')).loadSettings({ createIfMissing: false })
  const environment: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
    value === undefined || OMIT.test(key) || key.toUpperCase() === 'PATH' ? [] : [[key, value]]))
  for (const key of Object.keys(environment)) if (PROXIES.includes(key as typeof PROXIES[number])) delete environment[key]
  for (const upper of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const) {
    const lower = upper.toLowerCase() as 'http_proxy' | 'https_proxy' | 'no_proxy'
    const overrides = config.environment
    const explicit = overrides && (Object.hasOwn(overrides, upper) || Object.hasOwn(overrides, lower))
    const value = explicit ? overrides[upper] ?? overrides[lower] : process.env[upper] ?? process.env[lower]
    if (!explicit && process.env[upper] !== undefined && process.env[lower] !== undefined && process.env[upper] !== process.env[lower]) {
      throw new Error(`GUI 环境中的 ${upper} 大小写别名冲突。`)
    }
    if (value) {
      environment[upper] = value
      if (process.platform !== 'win32') environment[lower] = value
    }
  }
  const node = path.join(service.root, service.manifest.node.path)
  const windows = process.platform === 'win32'
  const base = windows ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), process.env.SystemRoot ?? 'C:\\Windows']
    : ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
  const directories = [path.dirname(node), path.join(service.root, 'bin'), path.dirname(path.join(service.root, service.manifest.ripgrep.path)),
    ...(config.executableSearchPaths ?? []), ...(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter), ...base]
  const seen = new Set<string>()
  environment.PATH = directories.filter((directory) => {
    if (!directory || !path.isAbsolute(directory)) return false
    const key = windows ? path.normalize(directory).toLowerCase() : path.normalize(directory)
    if (seen.has(key)) return false
    seen.add(key); return true
  }).join(path.delimiter)
  environment.KEIKO_ENV = 'production'
  environment.KEIKO_HOME = dataRoot
  environment.KEIKO_RG_PATH = path.join(service.root, service.manifest.ripgrep.path)
  const context: KeikoDesktopLaunchContext = { version: 1, bundle, dataRoot, stateDirectory,
    leaseName: crypto.createHash('sha256').update(windows ? dataRoot.toLowerCase() : dataRoot).digest('hex'),
    contextSha256: crypto.createHash('sha256').update(JSON.stringify({ bundle, dataRoot, cwd: home,
      environment: Object.fromEntries(Object.entries(environment).sort(([left], [right]) => left.localeCompare(right))) })).digest('hex'),
    node, cli: path.join(service.root, service.manifest.cli), cwd: home, environment }
  if (options.hostPid !== undefined || options.guardianPid !== undefined) {
    const host = updateProcessIdentity(options.hostPid!)
    const guardian = updateProcessIdentity(options.guardianPid!)
    if (!host || !guardian || host.pid === guardian.pid) throw new Error('桌面宿主或 guardian 的启动身份不可确认。')
    context.owner = { version: 1, launchId: crypto.randomBytes(32).toString('hex'), appVersion: bundle.appVersion, host, guardian }
    verifyDesktopNativeOwner(context.owner)
  }
  context.existing = await readAuthenticatedExternal(dataRoot)
  if (!context.existing && settings.gateway?.bind === '0.0.0.0') throw new Error('桌面模式只允许本机回环监听；请调整 gateway.bind 或改用服务模式。')
  return context
}

/** 宿主/guardian 须来自同一固定原生入口；协调器可传已核验候选路径，前后重核进程指纹。 */
export function verifyDesktopNativeOwner(owner: KeikoDesktopOwner, native?: string): void {
  if (!native) {
    const service = currentServiceBundle()
    if (!service || !currentDesktopBundle()) throw new Error('桌面进程归属缺少完整应用声明。')
    native = path.resolve(path.dirname(service.root), process.platform === 'darwin' ? '../MacOS/Keiko' : '../Keiko.exe')
  }
  const expected = fs.realpathSync(native)
  for (const identity of [owner.host, owner.guardian]) {
    let executable: string
    if (process.platform === 'darwin') executable = execFileSync('/bin/ps', ['-ww', '-p', String(identity.pid), '-o', 'comm='],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    else executable = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=New-Object System.Text.UTF8Encoding; " +
      `(Get-Process -Id ${identity.pid} -ErrorAction Stop).Path`], { encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    if (!path.isAbsolute(executable) || (process.platform === 'win32' ? fs.realpathSync(executable).toLowerCase() !== expected.toLowerCase()
      : fs.realpathSync(executable) !== expected) || updateProcessIdentity(identity.pid)?.fingerprint !== identity.fingerprint) {
      throw new Error('桌面宿主或 guardian 不属于当前完整应用，或进程启动身份已变化。')
    }
  }
}

/** 私有配置缺失使用默认值；已有文件及父目录须为当前用户私有，损坏时不回退数据根。 */
function readDesktopConfiguration(file: string): KeikoDesktopConfiguration {
  assertUpdatePath(file)
  if (!fs.existsSync(file)) return { version: 1 }
  const stat = fs.lstatSync(file)
  const directory = fs.statSync(path.dirname(file))
  if (stat.size > 65_536 || process.platform !== 'win32' && (stat.uid !== process.geteuid?.() || (stat.mode & 0o777) !== 0o600 ||
      directory.uid !== process.geteuid?.() || (directory.mode & 0o777) !== 0o700)) throw new Error('desktop.json 须位于当前账号的私有目录，文件权限为 0600、目录为 0700。')
  if (process.platform === 'win32') {
    const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'"
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; " +
      'foreach($p in @(' + quote(file) + ',' + quote(path.dirname(file)) + ')) {' +
      '$a=Get-Acl -LiteralPath $p; if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value){throw \'Private configuration owner mismatch\'}; ' +
      'foreach($r in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {' +
      "if($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -ne $sid.Value -and $r.IdentityReference.Value -ne 'S-1-5-18'){throw 'Private configuration ACL is not restricted'}}}",
    ], { windowsHide: true, timeout: 15_000, stdio: 'pipe' })
  }
  let config: KeikoDesktopConfiguration
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')) as KeikoDesktopConfiguration }
  catch { throw new Error('desktop.json 不是有效 JSON；请检查字段格式，现有配置未被忽略。') }
  if (!config || Array.isArray(config) || config.version !== 1 || Object.keys(config).some((key) =>
    !['version', 'dataRoot', 'executableSearchPaths', 'environment'].includes(key))) throw new Error('desktop.json 格式或字段无效。')
  if (config.dataRoot !== undefined) canonicalDesktopPath(config.dataRoot)
  if (config.executableSearchPaths !== undefined && (!Array.isArray(config.executableSearchPaths) || config.executableSearchPaths.some((value) =>
    typeof value !== 'string' || !path.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)))) throw new Error('executableSearchPaths 必须为非空绝对目录列表。')
  if (config.environment !== undefined) {
    if (!config.environment || typeof config.environment !== 'object' || Array.isArray(config.environment) || Object.entries(config.environment).some(([key, value]) =>
      !PROXIES.includes(key as typeof PROXIES[number]) || typeof value !== 'string' || /[\u0000\r\n]/.test(value))) throw new Error('desktop.json environment 只接受代理字符串白名单。')
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
      const values = config.environment as Record<string, string | undefined>
      if (Object.hasOwn(values, key) && Object.hasOwn(values, key.toLowerCase())) throw new Error('desktop.json 代理大小写别名不能同时设置。')
    }
  }
  return config
}

/** 规范化实际路径及尚不存在的末级目录；不创建目录，不让符号链接别名绕过单实例键。 */
export function canonicalDesktopPath(value: string): string {
  if (typeof value !== 'string' || !value || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('桌面数据根必须是有效绝对路径或 ~/ 路径。')
  const expanded = value.startsWith('~/') || value.startsWith('~\\') ? path.join(os.homedir(), value.slice(2)) : value
  if (!path.isAbsolute(expanded)) throw new Error('桌面数据根不能使用相对路径。')
  const missing: string[] = []
  let current = path.resolve(expanded)
  while (!fs.existsSync(current)) { missing.unshift(path.basename(current)); current = path.dirname(current) }
  if (!fs.statSync(current).isDirectory()) throw new Error('桌面数据根父路径不是目录。')
  return path.join(fs.realpathSync(current), ...missing)
}

/** 已有运行记录只在进程及 Bearer 鉴权状态全部一致后作为可连接外部服务，不接管它的生命周期。 */
export async function readAuthenticatedExternal(dataRoot: string): Promise<KeikoDesktopLaunchContext['existing']> {
  const store = new GatewayRuntimeMetadataStore(path.join(dataRoot, 'runtime'))
  const runtime = store.read()
  if (!runtime) {
    if (fs.existsSync(store.filePath)) throw new Error('已有 Gateway 运行记录损坏或身份不明，拒绝启动桌面实例。')
    return undefined
  }
  if (!isGatewayProcessAlive(runtime)) return undefined
  const identity = updateProcessIdentity(runtime.pid)
  const token = new GatewayCredentialStore(path.join(dataRoot, 'config', GATEWAY_TOKEN_FILE_NAME)).read()
  if (!identity || !token) throw new Error('数据根已有实例，无法核验进程及连接凭据。')
  const host = runtime.host === '::' ? '::1' : ['0.0.0.0', 'localhost'].includes(runtime.host) ? '127.0.0.1' : runtime.host
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error('已有实例地址不是可核验的本机回环地址。')
  const url = getGatewayBaseUrl({ ...runtime, host })
  const body = await localGatewayRequest(url, token)
  if (!isGatewayResponse(body) || body.code !== 0) throw new Error('数据根已有实例，但鉴权状态不可确认。')
  const gateway = body.data as GatewayStatusResponse
  if (!gateway || gateway.instanceId !== runtime.instanceId || gateway.pid !== runtime.pid || gateway.version !== runtime.version ||
      gateway.state !== 'ready' || gateway.port !== runtime.port || gateway.protocolVersion !== runtime.protocolVersion ||
      (gateway.basePath ?? '/') !== (runtime.basePath ?? '/') ||
      gateway.executable !== runtime.executable || gateway.startedAt !== runtime.startedAt ||
      canonicalDesktopPath(gateway.dataRoot) !== dataRoot || updateProcessIdentity(runtime.pid)?.fingerprint !== identity.fingerprint) {
    throw new Error('已有实例的进程、状态或数据根与运行记录不一致。')
  }
  return { gateway, process: identity, url }
}

/** 为已核验的运行实例创建一次性控制台地址；长期 Token 仅在本机直连 HTTP 请求头中使用。 */
export async function desktopConsoleConnection(context: KeikoDesktopLaunchContext): Promise<KeikoDesktopConsoleConnection> {
  const existing = context.existing
  const token = new GatewayCredentialStore(path.join(context.dataRoot, 'config', GATEWAY_TOKEN_FILE_NAME)).read()
  if (!existing || !token) throw new Error('运行实例或连接凭据不可核验。')
  const response = await localGatewayRequest(existing.url, token, '/v1/gateway/browser-authorizations', 'POST')
  if (!isGatewayResponse(response) || response.code !== 0) throw new Error('当前实例不支持浏览器自动连接，请更新服务或手动连接。')
  const authorization = response.data as GatewayBrowserAuthorization
  if (!authorization || typeof authorization.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(authorization.code) ||
      authorization.instanceId !== existing.gateway.instanceId || !Number.isFinite(Date.parse(authorization.expiresAt)) ||
      Date.parse(authorization.expiresAt) <= Date.now() ||
      updateProcessIdentity(existing.gateway.pid)?.fingerprint !== existing.process.fingerprint) {
    throw new Error('自动连接授权或原实例的进程身份已失效。')
  }
  return { url: `${existing.url}#keiko_pair=${authorization.code}`, instanceId: existing.gateway.instanceId, pid: existing.gateway.pid,
    startedAt: existing.gateway.startedAt, processFingerprint: existing.process.fingerprint }
}

/** 本机凭据只发给固定回环地址，独立禁用环境代理并拒绝重定向，避免代理获得 Gateway Token。 */
async function localGatewayRequest(url: string, token: string, requestPath = '/v1/gateway/status', method = 'GET'): Promise<unknown> {
  const agent = new Agent({ proxyEnv: {}, keepAlive: false })
  try {
    return await new Promise((resolve, reject) => {
      const call = request(`${url}${requestPath}`, { agent, method, headers: { Authorization: `Bearer ${token}`, 'User-Agent': DEFAULT_USER_AGENT } })
      const deadline = setTimeout(() => call.destroy(new Error('本机 Gateway 请求超时。')), 5000)
      call.once('close', () => clearTimeout(deadline))
      call.once('error', () => reject(new Error('无法直连并核验本机 Gateway，请检查实例状态。')))
      call.once('response', (response) => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error('本机 Gateway 状态或鉴权失败；未转发到其他地址。')); return }
        let bytes = 0
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 1024 * 1024) call.destroy(new Error('本机实例状态响应过大。'))
          else chunks.push(chunk)
        })
        response.once('error', () => reject(new Error('本机实例状态响应中断。')))
        response.once('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) }
          catch { reject(new Error('本机实例状态不是有效 JSON。')) }
        })
      })
      call.end()
    })
  } finally { agent.destroy() }
}
