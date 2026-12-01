import path from 'node:path'
import { keikoFetch as fetch } from '@keiko/protocol/http'
import { getGatewayBaseUrl, getGatewayHttpErrorName, isGatewayResponse, type GatewayErrorData } from '@keiko/protocol/gateway'
import readline from 'node:readline/promises'
import { EXTENSION_TRUST_NOTICE, type ExtensionInstallRequest, type ExtensionListResponse, type ExtensionHostOperation, type ExtensionHostOperationResponse, type ExtensionHostStatus } from '@keiko/protocol/extension/host'
import { GatewayCredentialStore } from './infrastructure/gateway-credentials.js'
import { GatewayRuntimeMetadataStore } from './infrastructure/gateway-runtime/index.js'
import { resolveStoragePaths } from './infrastructure/storage-path.js'
import { extensionError } from './infrastructure/extension-artifacts.js'
import type { ExtensionManager } from './infrastructure/extension-manager.js'
import { GatewayInitializationError } from './infrastructure/gateway-initialization-error.js'

/** 在线命令复用认证端口并等待共享宿主操作终态；离线取得实例锁，仅保存期望配置而不激活扩展。 */
export async function runExtensionCli(argv: readonly string[]): Promise<number> {
  const command = argv[0], positionals: string[] = [], flags = new Map<string, string | true>()
  for (let index = 1; index < argv.length; index++) {
    const item = argv[index]!
    if (!item.startsWith('--')) { positionals.push(item); continue }
    if (['--json', '--yes', '--dry-run'].includes(item)) flags.set(item, true)
    else if (['--env', '--data-root', '--expected-digest', '--version'].includes(item)) {
      const value = argv[++index]; if (!value || value.startsWith('--')) throw extensionError('INVALID_ARGUMENTS', `缺少 ${item} 参数`)
      flags.set(item, value)
    } else throw extensionError('EXTENSION_FEATURE_UNSUPPORTED', `不支持选项 ${item}`)
  }
  const print = (value: unknown) => console.log(JSON.stringify(value, null, flags.has('--json') ? undefined : 2))
  if (!['install', 'update', 'list', 'enable', 'disable', 'uninstall', 'restart', 'host'].includes(command ?? '')) throw extensionError('INVALID_ARGUMENTS', 'Usage: keiko extension <install|update|list|enable|disable|uninstall|restart|host status>')
  if (flags.has('--version') && command !== 'enable') throw extensionError('INVALID_ARGUMENTS', '--version 仅用于选择启用版本')
  if (command === 'host' && positionals[0] !== 'status') throw extensionError('INVALID_ARGUMENTS', 'Usage: keiko extension host status')
  if (positionals.length !== (['list', 'restart'].includes(command!) ? 0 : 1)) throw extensionError('INVALID_ARGUMENTS', '扩展命令位置参数数量错误')
  const environment = flags.get('--env') as string | undefined
  const paths = resolveStoragePaths({ dataRoot: flags.get('--data-root') as string | undefined, env: environment })
  const metadata = new GatewayRuntimeMetadataStore(paths.runtimePath).read()
  let offline: { extensions: ExtensionManager; reconcileOfflineExtensions(): Promise<void>; stop(): Promise<void> } | undefined
  let base: string | undefined, token: string | undefined
  if (metadata) {
    base = getGatewayBaseUrl(metadata)
    token = process.env.KEIKO_GATEWAY_TOKEN?.trim() || new GatewayCredentialStore(path.join(paths.configPath, 'gateway-token')).read()
    if (!token) throw extensionError('GATEWAY_CREDENTIALS_UNAVAILABLE')
  } else {
    if (command === 'host') { print({ state: 'offline' }); return 0 }
    if (command === 'restart') throw extensionError('EXTENSION_RESTART_REQUIRED', '重启扩展需要运行中的 Gateway')
    const { KeikoApp } = await import('./app.js')
    try { offline = new KeikoApp({ dataRoot: paths.dataRoot, env: environment }) }
    catch (error) {
      if (error instanceof GatewayInitializationError) await error.cleanup()
      throw error
    }
    try { await offline.reconcileOfflineExtensions() } catch (error) { await offline.stop(); throw error }
  }
  const api = async <T>(method: string, route: string, body?: unknown, ifMatch?: string): Promise<T> => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(ifMatch === undefined ? {} : { 'If-Match': `"${ifMatch}"` }),
        'X-Keiko-Client': 'cli',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(route === '/v1/extensions/install' ? 120_000 : 30_000),
    })
    const result: unknown = await response.json().catch(() => null)
    if (!isGatewayResponse(result)) throw extensionError('GATEWAY_PROTOCOL_MISMATCH', 'Gateway 响应包络不兼容')
    if (!response.ok || result.code !== 0) {
      const data = result.data as GatewayErrorData | null
      throw Object.assign(extensionError(getGatewayHttpErrorName(result.code) ?? 'GATEWAY_HTTP_ERROR', result.msg), {
        responseCode: result.code, status: response.status, settingsRevision: data?.settingsRevision,
      })
    }
    return (result.data === null ? undefined : result.data) as T
  }
  const list = async () => offline ? offline.extensions.list() : api<ExtensionListResponse>('GET', '/v1/extensions')
  try {
    if (command === 'list') { print(await list()); return 0 }
    if (command === 'host' || command === 'restart') {
      const status = await api<ExtensionHostStatus>('GET', '/v1/extension-host')
      if (command === 'host') { print(status); return 0 }
      const accepted = await api<ExtensionHostOperationResponse>('POST', '/v1/extension-host/restart', {
        expectedTargetFingerprint: status.targetFingerprint,
      }, status.settingsRevision)
      let operation = accepted.operation
      const deadline = Date.now() + 30000
      while (!['committed', 'blocked', 'failed'].includes(operation.phase)) {
        if (Date.now() >= deadline) { print(operation); return 3 }
        await new Promise((resolve) => setTimeout(resolve, 250))
        operation = await api<ExtensionHostOperation>('GET', `/v1/extension-host/operations/${encodeURIComponent(operation.operationId)}`)
      }
      print(operation)
      return operation.phase === 'committed' ? 0 : operation.phase === 'blocked' ? 2 : 1
    }
    const id = positionals[0]!, route = `/v1/extensions/${encodeURIComponent(id)}`
    const state = await list(), current = state.extensions.find((extension) => extension.extensionId === id)
    if (command === 'install' || command === 'update') {
      if (command === 'update' && !current) throw extensionError('EXTENSION_NOT_FOUND')
      const local = command === 'install' && (id.endsWith('.tgz') || path.isAbsolute(id) || /^\.\.?(?:[/\\]|$)/.test(id))
      const source = /^https?:\/\//i.test(id) ? { kind: 'url' as const, url: id } :
        local ? { kind: 'local' as const, path: path.resolve(id) } : { kind: 'registry' as const, spec: id }
      const payload = { ...(command === 'update' ? { extensionId: id } : {}), source, dryRun: true as const }
      const request: ExtensionInstallRequest = { ...payload, expectedRevision: state.settingsRevision }
      const preview = offline
        ? await offline.extensions.install(request)
        : await api<Awaited<ReturnType<ExtensionManager['install']>>>('POST', '/v1/extensions/install', payload, state.settingsRevision)
      print({ current, preview, affectsActiveExtension: current?.status === 'active' })
      if (flags.has('--dry-run')) return 0
      const expectedDigest = flags.get('--expected-digest') as string | undefined
      if (expectedDigest && expectedDigest !== preview.candidate.digest) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
      console.log(EXTENSION_TRUST_NOTICE)
      console.log('安装保留同名扩展的配置与数据目录。启用 Host 后执行 keiko extension restart，Client 设置保存后同步。')
      if (!flags.has('--yes') && !await confirm('信任此扩展代码并安装已预检的版本和摘要？')) return 0
      const commitPayload = { ...payload, extensionId: preview.extensionId, dryRun: false as const, expectedDigest: preview.candidate.digest }
      const commit: ExtensionInstallRequest = { ...commitPayload, expectedRevision: state.settingsRevision }
      print(offline ? await offline.extensions.install(commit) : await api('POST', '/v1/extensions/install', commitPayload, state.settingsRevision))
    } else if (command === 'enable' || command === 'disable') {
      const requestedVersion = flags.has('--version') ? String(flags.get('--version')) : current?.settings?.version
      const installed = requestedVersion ? current?.installed.find((item) => item.version === requestedVersion) : current?.installed.at(-1)
      if (!installed) throw extensionError('EXTENSION_VERSION_NOT_INSTALLED')
      const schemaVersion = installed.package.keiko.contributes?.configuration?.schemaVersion
      const setting = current?.settings ?? { version: installed.version, ...(schemaVersion === undefined ? {} : { configVersion: schemaVersion }) }
      const enabled = command === 'enable'
      // CLI 启停针对整包。开启时恢复包内各入口的默认启用值。
      const settings = { ...setting, version: installed.version, enabled, ...(enabled ? { host: undefined, client: undefined } : {}) }
      print({
        result: offline
          ? await offline.extensions.patch(id, { expectedRevision: state.settingsRevision, settings })
          : await api('POST', `${route}/settings`, { settings }, state.settingsRevision),
        message: '设置已保存。Client 将同步，Host 变更通过 keiko extension restart 生效。',
      })
    } else {
      if (!flags.has('--yes') && !await confirm('卸载扩展并移除安装产物与启用设置？私有数据和密钥将保留。')) return 0
      if (offline) await offline.extensions.remove(id, { expectedRevision: state.settingsRevision })
      else await api('DELETE', route, undefined, state.settingsRevision)
      print({ removed: id })
    }
    return 0
  } catch (cause) {
    if (['EXTENSION_IN_USE', 'CONFIG_REVISION_CONFLICT', 'EXTENSION_HOST_OWNERSHIP_UNVERIFIED'].includes((cause as { code?: string }).code ?? '')) { print({ phase: 'blocked', reason: (cause as { code?: string }).code }); return 2 }
    throw cause
  } finally { await offline?.stop() }
}
async function confirm(message: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw extensionError('EXTENSION_CONFIRMATION_REQUIRED', `${message} 请使用交互终端或显式参数`)
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout })
  try { return /^(?:y|yes)$/i.test((await prompt.question(`${message} [y/N] `)).trim()) } finally { prompt.close() }
}
