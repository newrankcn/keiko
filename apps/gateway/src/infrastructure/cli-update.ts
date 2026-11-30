import path from 'node:path'
import { isSea } from 'node:sea'
import { getGatewayBaseUrl, type GatewayInstalledConfiguration, type KeikoDirectInstallation, type KeikoUpdateResult } from '@keiko/protocol/gateway'
import { GatewayCredentialStore } from './gateway-credentials.js'
import { resolveStoragePaths } from './storage-path.js'
import { changeUpdatePreferences, readUpdatePreferences } from './update-preferences.js'
import { GatewayServiceManager } from './service-manager/index.js'
import type { GatewayLinuxServiceScope, GatewaySystemdServiceUser } from './service-manager/types.js'
import { discoverGatewayService, ensureGatewayServiceReadable } from './service-manager/discovery.js'
import { runGatewayCommand } from './gateway-command.js'
import { GatewayRuntimeMetadataStore } from './gateway-runtime/index.js'
import { currentNativeArtifactRoot, NativeArtifactStore, readNativeArtifact } from './service-manager/native-artifact.js'
import { assertNoDowngrade, compareVersions } from './semver.js'
import { saveUpdateLauncher } from './web-update-launcher.js'
import { reportUpdateStage } from './web-update-state.js'
import { UpdateCommandRunner, updateError } from './update-support.js'
import {
  assertDirectCommandAvailable, assertMutableBin, configureDirectPath, directArtifactRoot, directCommandPath,
  directInstallDefaults, lockDirectInstallation, publishDirectInstallation, readDirectInstallation,
  resolveDirectInstallation, saveDirectPreferences, stageDirectArtifact,
} from './direct-installation.js'
import {
  directRegistry, downloadDirectArtifact,
  normalizeDirectChannel, resolveDirectVersion,
} from './registry-download.js'

/** 历史 SEA 安装与更新不再内置私有默认源；须显式传入 `--registry` 或设置 `KEIKO_REGISTRY`。 */
function requireLegacyDirectRegistry(explicit?: string): string {
  const candidate = explicit ?? process.env.KEIKO_REGISTRY
  if (!candidate?.trim()) {
    throw updateError(
      'KEIKO_UPDATE_REGISTRY_INVALID',
      '历史 SEA 安装源未配置默认地址；请显式传入 --registry 或设置 KEIKO_REGISTRY，或改用新版完整服务包安装器。',
    )
  }
  return directRegistry(candidate)
}

interface UpdateOptions {
  /** 页面确认的精确目标；未提供时仍按通道解析，禁止降级规则继续生效。 */
  targetVersion?: string
  channel?: string
  registry?: string
  dataRoot?: string
  scope?: GatewayLinuxServiceScope
  json: boolean
}

/** 复用 CLI 的 NSS 查询与有效身份切换，Linux root 仅以原服务用户写入更新偏好。 */
interface UpdateIdentityOperations {
  lookupUser(username: string): GatewaySystemdServiceUser
  asUser<T>(user: GatewaySystemdServiceUser | undefined, operation: () => T): T
}

/** 历史 SEA 只更新归属明确的直接安装；普通 npm 保持由用户显式管理，不自动转换来源。 */
export async function runKeikoUpdate(argv: readonly string[], identity: UpdateIdentityOperations): Promise<number> {
  reportUpdateStage('preparing')
  const options = parseUpdateOptions(argv)
  const direct = resolveDirectInstallation(currentNativeArtifactRoot())
  if (!direct) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION',
    '当前不是受管完整包安装。普通 npm 安装请先显式停止服务，再使用原 npm 仓库升级；如需切换 OSS 完整包，请先按原方式卸载程序及服务注册，保留业务数据后手动重装。')
  return runDirectOperation(options, { record: direct }, identity)
}

/** 脚本交接默认安装 CLI 和 Gateway；cli-only 可保留仅安装命令的行为。 */
export async function runDirectInstall(argv: readonly string[], identity: UpdateIdentityOperations): Promise<number> {
  if (!isSea()) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', 'Direct installation requires the native executable')
  if (process.platform === 'linux' && process.geteuid?.() === 0 && process.env.SUDO_UID && process.env.SUDO_UID !== '0') {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '请以原账号运行安装脚本，不要整体使用 sudo；新版脚本会自动回到原账号，只在服务管理时提权。')
  }
  const defaults = directInstallDefaults()
  let installDir = defaults.installDir
  let binDir: string | undefined
  let channel = 'stable'
  let registry = process.env.KEIKO_REGISTRY
  let modifyPath = true
  let cliOnly = false
  let dataRoot: string | undefined
  let runAsUser: string | undefined
  for (let index = 1; index < argv.length; index++) {
    const option = argv[index]
    if (option === '--no-modify-path') { modifyPath = false; continue }
    if (option === '--cli-only') { cliOnly = true; continue }
    if (option === '--json') continue
    const value = argv[++index]
    if (!value || value.startsWith('--')) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `${option} requires a value`)
    if (option === '--install-dir') installDir = path.resolve(value)
    else if (option === '--bin-dir') binDir = path.resolve(value)
    else if (option === '--channel') channel = normalizeDirectChannel(value)
    else if (option === '--registry') registry = directRegistry(value)
    else if (option === '--data-root') dataRoot = value
    else if (option === '--run-as-user') runAsUser = value
    else throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `Unknown direct installation option: ${option}`)
  }
  binDir ??= process.platform === 'win32' ? path.join(installDir, 'bin') : defaults.binDir
  if (!cliOnly && process.platform === 'linux' && process.getuid?.() === 0) {
    runAsUser ??= process.env.SUDO_USER !== 'root' ? process.env.SUDO_USER : undefined
    if (runAsUser && !dataRoot && !process.env.KEIKO_HOME) dataRoot = path.join(identity.lookupUser(runAsUser).homeDir, '.keiko')
  }
  return runDirectOperation({ channel, registry: requireLegacyDirectRegistry(registry), dataRoot, json: true }, {
    installDir, binDir, candidate: currentNativeArtifactRoot()!, modifyPath, installService: !cliOnly,
    skipGateway: cliOnly, runAsUser,
  }, identity)
}

/** 直接安装的更新事务；不可变版本目录与固定服务副本分开，CLI 成功不掩盖 Gateway 失败。 */
async function runDirectOperation(
  options: UpdateOptions,
  request: { record?: KeikoDirectInstallation; installDir?: string; binDir?: string; candidate?: string; modifyPath?: boolean;
    installService?: boolean; skipGateway?: boolean; runAsUser?: string },
  identity?: UpdateIdentityOperations,
): Promise<number> {
  const runner = new UpdateCommandRunner()
  const installDir = request.record?.installDir ?? request.installDir!
  let unlock: (() => void) | undefined
  let downloaded: Awaited<ReturnType<typeof downloadDirectArtifact>> | undefined
  let result: KeikoUpdateResult | undefined
  let original: GatewayInstalledConfiguration | null = null
  let manager: GatewayServiceManager | undefined
  let published: KeikoDirectInstallation | undefined
  let previous: KeikoDirectInstallation | undefined
  try {
    unlock = lockDirectInstallation(installDir)
    previous = readDirectInstallation(installDir)
    if (request.record && (!previous || directArtifactRoot(previous) !== currentNativeArtifactRoot())) {
      throw updateError('KEIKO_UPDATE_BUSY', 'The current direct CLI changed; run its managed keiko command again')
    }
    if (previous) readNativeArtifact(directArtifactRoot(previous))
    const binDir = request.binDir ?? previous!.binDir
    assertMutableBin(installDir, binDir)
    assertDirectCommandAvailable(binDir, previous)
    let channel = normalizeDirectChannel(options.channel ?? previous?.channel ?? 'stable')
    let registry = requireLegacyDirectRegistry(options.registry)
    result = {
      channel, registry, previousVersion: previous?.current.version ?? readNativeArtifact(request.candidate!, false).version,
      cliVersion: previous?.current.version ?? null, cliUpdated: false,
      gateway: { installed: null, version: null, running: null, runningVersion: null, updated: false, state: 'unknown' },
    }
    const requestedRoot = resolveStoragePaths({ dataRoot: options.dataRoot }).dataRoot
    if (!request.skipGateway) await ensureGatewayServiceReadable(options.scope, runner)
    const discovered = request.skipGateway ? { dataRoot: requestedRoot, scope: options.scope }
      : discoverGatewayService(requestedRoot, { scope: options.scope,
        explicitDataRoot: Boolean(options.dataRoot || process.env.KEIKO_HOME) })
    manager = request.skipGateway ? undefined : discoveryManager(discovered.dataRoot, discovered.scope)
    original = await manager?.readInstalledConfiguration() ?? null
    if (original) updateGatewayResult(result, original)
    else Object.assign(result.gateway, { installed: request.skipGateway ? null : false,
      running: request.skipGateway ? null : false, state: request.skipGateway ? 'not_checked' : 'not_installed' })
    const dataRoot = original?.dataRoot ?? requestedRoot
    if (options.dataRoot && original && requestedRoot !== dataRoot) {
      throw updateError('GATEWAY_SERVICE_CONFLICT', '--data-root does not match the installed Gateway service')
    }
    const username = original?.runAsUser ?? request.runAsUser
    const user = username ? identity?.lookupUser(username) : undefined
    const asServiceUser = <T>(operation: () => T): T => identity ? identity.asUser(user, operation) : operation()
    const preferencesFile = path.join(dataRoot, 'config/update.json')
    // 常规更新读取已保存通道；安装脚本的显式通道优先，完整成功后再同步偏好。
    const preferences = request.record ? asServiceUser(() => readUpdatePreferences(preferencesFile)) : undefined
    channel = normalizeDirectChannel(options.channel ?? preferences?.channel ?? previous?.channel ?? 'stable')
    registry = requireLegacyDirectRegistry(options.registry)
    result.channel = channel
    result.registry = registry
    if (original && !new GatewayCredentialStore(original.gatewayTokenFile).read()) {
      throw updateError('GATEWAY_CREDENTIALS_UNAVAILABLE', 'The installed Gateway credential file is missing')
    }
    console.error(`Keiko: registry ${registry}; channel ${channel}`)
    reportUpdateStage('checking')
    const target = request.candidate ? readNativeArtifact(request.candidate).version :
      options.targetVersion ?? await resolveDirectVersion(registry, channel, runner.signal)
    result.targetVersion = target
    assertNoDowngrade(target, ...(previous ? [previous.current.version] : []), ...serviceVersions(original))
    let source = request.candidate
    if (!source && previous?.current.version === target) source = directArtifactRoot(previous)
    if (!source) {
      reportUpdateStage('installing')
      downloaded = await downloadDirectArtifact(registry, target, runner.signal)
      source = downloaded.root
    }
    runner.assertActive()
    reportUpdateStage('staging')
    const root = stageDirectArtifact(installDir, source)
    const manifest = readNativeArtifact(root)
    const next: KeikoDirectInstallation = {
      schemaVersion: 1, managedBy: 'keiko-direct-install-v1', installDir, binDir,
      platform: manifest.platform, arch: manifest.arch, current: { version: target, digest: manifest.digest },
      // 已有安装先保留原偏好，完整操作成功后再保存本次选择。
      channel: previous?.channel ?? channel, registry: previous?.registry ?? registry,
    }
    runner.assertActive()
    if (!previous || JSON.stringify(next) !== JSON.stringify(previous)) publishDirectInstallation(next, previous)
    result.cliVersion = target
    result.cliUpdated = !previous || previous.current.version !== target || previous.current.digest !== manifest.digest
    // 安装器在原用户下完成 CLI 落盘，仅全局入口和系统服务切换会请求管理员权限。
    let commandOnPath = (process.env.PATH ?? '').split(path.delimiter).includes(binDir)
    if (request.modifyPath && process.platform === 'linux' && !commandOnPath) {
      await runGatewayCommand(path.join(root, manifest.executable), ['__link-command'], process.geteuid?.() !== 0, runner)
      commandOnPath = (process.env.PATH ?? '').split(path.delimiter).includes('/usr/local/bin')
    }
    if (!request.skipGateway) {
      if (!original && request.installService) {
        const output = await runGatewayCommand(path.join(root, manifest.executable), [
          'gateway', 'install', '--data-root', dataRoot, '--json',
          ...(request.runAsUser ? ['--run-as-user', request.runAsUser] : []),
        ], false, runner)
        const status = JSON.parse(output) as { ok?: boolean; state?: string }
        if (status.ok !== true || status.state !== 'running') throw updateError('GATEWAY_NOT_READY', 'Gateway installation did not become ready')
      }
      await updateGatewayFromArtifact(runner, root, dataRoot, original, result)
      const scope = options.scope ?? (process.platform === 'linux' && original ? original.runAsUser ? 'system' : 'user' : undefined)
      const current = await discoveryManager(dataRoot, scope).readInstalledConfiguration()
      if (current) {
        if (current.version !== target || (current.running && current.runningVersion !== target)) {
          throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Gateway version could not be confirmed after installation')
        }
        updateGatewayResult(result, current)
      }
    }
    const version = await runner.run(path.join(root, manifest.executable), ['--version'])
    if (version !== target) throw updateError('KEIKO_UPDATE_INVALID_VERSION', 'Installed native CLI version could not be confirmed')
    if (request.modifyPath && !commandOnPath && !configureDirectPath(binDir)) {
      console.error(`Keiko: add ${binDir} to PATH for your shell`)
    }
    runner.assertActive()
    published = saveDirectPreferences(next, channel, registry)
    if (request.record || (request.installService && !request.skipGateway)) asServiceUser(() => changeUpdatePreferences(preferencesFile, (current) => ({
      version: 1, channel: options.channel ?? current?.channel ?? channel, registry,
    })))
    if (original && !original.runAsUser) saveUpdateLauncher(dataRoot, { version: 1, kind: 'direct', installDir })
    if (options.json) console.log(JSON.stringify({ ok: true, ...result, installDir, binDir, command: directCommandPath(published) }))
    else console.log(`CLI: ${result.previousVersion} → ${target}; channel: ${channel}\nGateway: ${result.gateway.version ?? 'not_installed'}; running: ${result.gateway.runningVersion ?? 'none'}; state: ${result.gateway.state ?? 'not_installed'}`)
    return 0
  } catch (error) {
    if (result) {
      try {
        const current = readDirectInstallation(installDir)
        result.cliVersion = current?.current.version ?? null
        result.cliUpdated = Boolean(current && (!previous || current.current.version !== previous.current.version ||
          current.current.digest !== previous.current.digest))
      } catch { result.cliVersion = null }
      try {
        const current = await manager?.readInstalledConfiguration()
        if (current) {
          updateGatewayResult(result, current)
          result.gateway.updated ||= Boolean(original && current.definitionHash !== original.definitionHash)
          result.gateway.state = (await configuredManager(current).status()).state
        } else if (manager) Object.assign(result.gateway, { installed: false, version: null, running: false, runningVersion: null, state: 'not_installed' })
      } catch { Object.assign(result.gateway, { installed: null, version: null, running: null, runningVersion: null, state: 'unknown' }) }
    }
    const message = error instanceof Error ? error.message : 'Direct installation failed'
    if (options.json) console.log(JSON.stringify({ ok: false, ...result, error: { code: (error as { code?: string }).code ?? 'KEIKO_UPDATE_FAILED', message } }))
    else {
      console.error(`Keiko: ${message}`)
      if (result) console.error(`CLI: ${result.cliVersion ?? 'unknown'}; Gateway configured: ${result.gateway.version ?? 'unknown'}; running: ${result.gateway.runningVersion ?? 'none/unknown'}`)
    }
    return 1
  } finally {
    runner.dispose()
    for (const cleanup of [downloaded?.dispose, unlock]) {
      try { cleanup?.() }
      catch (error) { console.error(`Keiko: update cleanup failed: ${String(error)}`) }
    }
  }
}

/** 两种安装入口共用服务升级交接、实际版本核对及停止状态保留。 */
async function updateGatewayFromArtifact(
  runner: UpdateCommandRunner, root: string, dataRoot: string,
  configuration: GatewayInstalledConfiguration | null, result: KeikoUpdateResult,
): Promise<void> {
  if (!configuration) { reportUpdateStage('verifying'); return }
  const manifest = readNativeArtifact(root, false)
  if (configuration.version !== manifest.version || configuration.nativeDigest !== manifest.digest ||
    configuration.launchCommand.executable !== new NativeArtifactStore(dataRoot).serviceExecutable() ||
    (configuration.running && (configuration.runningVersion !== manifest.version || configuration.runningExecutable !== configuration.launchCommand.executable))) {
    reportUpdateStage('restarting')
    const output = await runGatewayCommand(path.join(root, manifest.executable), [
      '__update-gateway', '--data-root', dataRoot, '--definition-hash', configuration.definitionHash, '--json',
      ...(process.platform === 'linux' ? ['--scope', configuration.runAsUser ? 'system' : 'user'] : []),
    ], Boolean(configuration.runAsUser && process.platform === 'linux' && process.geteuid?.() !== 0), runner)
    const status = JSON.parse(output) as { ok?: boolean; state?: string }
    if (status.ok !== true || typeof status.state !== 'string') throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Updated Gateway returned an invalid result')
    result.gateway.updated = true
    result.gateway.state = status.state
  }
  reportUpdateStage('verifying')
  const updated = await discoveryManager(dataRoot,
    process.platform === 'linux' ? configuration.runAsUser ? 'system' : 'user' : undefined).readInstalledConfiguration()
  if (!updated || updated.version !== manifest.version || (updated.running && updated.runningVersion !== manifest.version)) {
    throw updateError('KEIKO_UPDATE_INVALID_RESULT', 'Gateway version could not be confirmed after the update')
  }
  updateGatewayResult(result, updated)
  result.gateway.state = (await configuredManager(updated).status()).state
  if (configuration.running && result.gateway.state !== 'running') {
    throw updateError('GATEWAY_NOT_READY', 'Updated Gateway did not pass its health check')
  }
}

/** 新版本原生进程的内部交接入口；重新读取定义并校验摘要、版本与凭据后才替换服务。 */
export async function applyGatewayUpdate(argv: readonly string[], identity: UpdateIdentityOperations): Promise<number> {
  if (!isSea()) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', 'Gateway update requires the native program')
  let dataRoot: string | undefined
  let hash: string | undefined
  let scope: GatewayLinuxServiceScope | undefined
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') continue
    const value = argv[++index]
    if (!value || value.startsWith('--')) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `${argument} requires a value`)
    if (argument === '--data-root') dataRoot = value
    else if (argument === '--definition-hash') hash = value
    else if (argument === '--scope' && (value === 'system' || value === 'user')) scope = value
    else throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `Unknown update handoff option: ${argument}`)
  }
  if (!dataRoot || !path.isAbsolute(dataRoot) || !hash || !/^[a-f0-9]{64}$/.test(hash)) {
    throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', 'Gateway update handoff is incomplete')
  }
  const configuration = await discoveryManager(dataRoot, scope).readInstalledConfiguration()
  if (!configuration || configuration.definitionHash !== hash || path.resolve(configuration.dataRoot) !== path.resolve(dataRoot)) {
    throw updateError('GATEWAY_SERVICE_CONFLICT', 'Gateway service configuration changed during the update')
  }
  const nativeArtifactRoot = currentNativeArtifactRoot()!
  assertNoDowngrade(readNativeArtifact(nativeArtifactRoot).version, ...serviceVersions(configuration))
  const token = new GatewayCredentialStore(configuration.gatewayTokenFile).read()
  if (!token) throw updateError('GATEWAY_CREDENTIALS_UNAVAILABLE', 'The installed Gateway credential file is missing')
  const user = configuration.runAsUser ? identity.lookupUser(configuration.runAsUser) : undefined
  const manager = new GatewayServiceManager({
    dataRoot: configuration.dataRoot, host: configuration.host, port: configuration.port,
    environment: configuration.environment, gatewayTokenFile: configuration.gatewayTokenFile,
    gatewayToken: token, nativeArtifactRoot, systemdServiceUser: user,
    linuxServiceScope: scope,
    launchCommand: { executable: process.execPath, args: ['gateway', 'run'] },
  })
  const status = await manager.install({ force: true, start: configuration.running, preserveEnabled: true })
  const ok = !configuration.running || status.state === 'running'
  console.log(JSON.stringify({ ok, ...status }))
  return ok ? 0 : 1
}

function discoveryManager(dataRoot: string, scope?: GatewayLinuxServiceScope): GatewayServiceManager {
  const target = discoverGatewayService(dataRoot, { scope, explicitDataRoot: true })
  return new GatewayServiceManager({ dataRoot: target.dataRoot, linuxServiceScope: target.scope,
    launchCommand: { executable: process.execPath, args: ['gateway', 'run'] } })
}

function configuredManager(configuration: GatewayInstalledConfiguration): GatewayServiceManager {
  return new GatewayServiceManager({
    dataRoot: configuration.dataRoot, environment: configuration.environment,
    host: configuration.host, port: configuration.port, launchCommand: configuration.launchCommand,
    gatewayToken: new GatewayCredentialStore(configuration.gatewayTokenFile).read(),
    gatewayTokenFile: configuration.gatewayTokenFile,
    linuxServiceScope: process.platform === 'linux' ? configuration.runAsUser ? 'system' : 'user' : undefined,
  })
}

function parseUpdateOptions(argv: readonly string[]): UpdateOptions {
  const options: UpdateOptions = { json: false }
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') options.json = true
    else if (argument === '--channel' || argument === '--registry' || argument === '--data-root' || argument === '--target-version' || argument === '--scope') {
      const value = argv[++index]
      if (!value || value.startsWith('-')) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `${argument} requires a value`)
      if (argument === '--channel') options.channel = normalizeDirectChannel(value)
      else if (argument === '--target-version') {
        try { compareVersions(value, value) }
        catch { throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '--target-version requires a complete SemVer version') }
        options.targetVersion = value
      }
      else if (argument === '--registry') options.registry = directRegistry(value)
      else if (argument === '--scope') {
        if (process.platform !== 'linux' || (value !== 'system' && value !== 'user')) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '--scope must be user or system on Linux')
        options.scope = value
      }
      else options.dataRoot = value
    } else throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `Unknown update option: ${argument}`)
  }
  return options
}

function serviceVersions(configuration: GatewayInstalledConfiguration | null): string[] {
  return configuration ? [configuration.version, ...(configuration.runningVersion ? [configuration.runningVersion] : [])] : []
}

function updateGatewayResult(result: KeikoUpdateResult, configuration: GatewayInstalledConfiguration): void {
  result.gateway.installed = true
  result.gateway.version = configuration.version
  result.gateway.running = configuration.running
  result.gateway.runningVersion = configuration.runningVersion ?? null
  result.gateway.state = configuration.running ? 'running' : 'installed_stopped'
  const runtime = configuration.running ? new GatewayRuntimeMetadataStore(path.join(configuration.dataRoot, 'runtime')).read() : null
  if (runtime) {
    result.gateway.url = getGatewayBaseUrl(runtime)
  } else delete result.gateway.url
}
