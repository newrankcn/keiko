import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { STORAGE_ERROR_CODES } from '@keiko/protocol'
import { keikoFetch } from '@keiko/protocol/http'
import type { GatewayInstalledConfiguration, GatewayLaunchCommand, GatewayRuntimeMetadata, GatewayState } from '@keiko/protocol/gateway'
import { GATEWAY_ERROR_CODES, getGatewayBaseUrl, isGatewayResponse } from '@keiko/protocol/gateway'
import type {
  GatewayProbe,
  GatewayProbeResponse,
  GatewayServiceCommandResult,
  GatewayServiceCommandRunner,
  GatewayLinuxServiceScope,
  GatewayServiceManagerOptions,
  GatewayServicePlatform,
  GatewayServiceState,
  GatewayServiceStatus,
  GatewaySystemdServiceUser,
} from './types.js'

export type {
  GatewayProbe,
  GatewayProbeResponse,
  GatewayServiceCommandResult,
  GatewayServiceCommandRunner,
  GatewayLinuxServiceScope,
  GatewayServiceManagerOptions,
  GatewayServicePlatform,
  GatewayServiceState,
  GatewayServiceStatus,
  GatewaySystemdServiceUser,
} from './types.js'

import { NativeArtifactStore } from './native-artifact.js'
import type { NativeInstallation } from './native-artifact.js'
import { serviceBundleForCommand } from '../service-bundle.js'
import { GatewayRuntimeMetadataStore, isGatewayProcessAlive } from '../gateway-runtime/index.js'
import { GatewayCredentialStore } from '../gateway-credentials.js'
import { resolveDefaultGatewayPort } from '../gateway-port.js'
import { parseInstalledDefinition, readInstalledVersion } from './installed-config.js'
import { runGatewayCommand } from '../gateway-command.js'
import { compareVersions } from '../semver.js'
import { redactSensitiveText } from '../file-logger.js'
import { SettingsManager } from '../settings-manager.js'

const execFileAsync = promisify(execFile)

const KEIKO_SERVICE_MARKER = 'keiko-gateway-managed-service-v1'
const PROFILE_PATTERN = /^[A-Za-z0-9_-]+$/
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/
const LAUNCHCTL_SERVICE_MISSING_PATTERN = /could not find (?:specified )?service|service .*not found|no such process/i
const LAUNCHCTL_UNLOAD_TIMEOUT_MS = 25_000
const LAUNCHCTL_BOOTSTRAP_RETRY_MS = 5_000
const LAUNCHCTL_POLL_INTERVAL_MS = 100
const GATEWAY_READY_TIMEOUT_MS = 10 * 60_000
const GATEWAY_READY_POLL_INTERVAL_MS = 250
const WINDOWS_STOP_TIMEOUT_MS = 25_000
const WINDOWS_TASK_POLL_INTERVAL_MS = 1_000
const SERVICE_QUERY_TIMEOUT_MS = 15_000

interface ManagedRestart {
  pid: number
  verify: () => Promise<GatewayInstalledConfiguration>
  /** 页面只允许固定服务命令的既有非交互权限。 */
  systemctl?: string
  stopWindows: () => Promise<void>
}

interface ServiceDefinitionBackup {
  content?: string
  windowsLauncher?: string
  windowsTaskXml?: string
  running: boolean
  enabled: boolean
  nativeCurrent?: string
  nativeService?: NativeInstallation
}

/**
 * 安装和管理 Keiko Gateway 服务。
 *
 * Linux root 使用系统级 systemd，其他用户使用用户级服务；系统服务必须显式指定运行身份，
 * 服务定义不写入 Gateway Token；所有外部命令均以参数数组执行，避免把 profile 或路径拼入 shell 命令。
 */
export class GatewayServiceManager {
  readonly platform: GatewayServicePlatform
  /** 跨平台一致的逻辑名称，仅用于公开状态与提示，不作为系统服务标识。 */
  readonly serviceName: string
  readonly definitionPath: string

  private readonly dataRoot: string
  private readonly entrypoint: string
  private readonly nodeExecutable: string
  private readonly host: string
  private readonly port: number
  private readonly environment: 'production' | 'development'
  private readonly gatewayToken?: string
  private readonly gatewayTokenFile?: string
  private readonly homeDir: string
  private readonly commandRunner: GatewayServiceCommandRunner
  private readonly probe: GatewayProbe
  private readonly profile?: string
  /** 系统服务操作及持久化归属使用的标识。 */
  private readonly platformServiceName: string
  private readonly serviceFileStem: string
  private readonly linuxServiceScope: GatewayLinuxServiceScope
  private readonly systemdServiceUser?: GatewaySystemdServiceUser
  private launchCommand: GatewayLaunchCommand
  private readonly nativeArtifactRoot?: string
  private readonly windowsServiceLauncher?: string
  private readonly ripgrepPath?: string
  private readonly nativeStore: NativeArtifactStore
  private readonly directWindowsCommand: boolean
  private nativeInstallation?: NativeInstallation
  private installing = false

  constructor(options: GatewayServiceManagerOptions) {
    this.platform = options.platform ?? detectServicePlatform()
    this.dataRoot = path.resolve(options.dataRoot)
    this.entrypoint = options.entrypoint ? resolveExecutablePath(options.entrypoint, this.platform) : ''
    this.nodeExecutable = resolveExecutablePath(options.nodeExecutable ?? process.execPath, this.platform)
    this.host = options.host ?? '127.0.0.1'
    this.environment = options.environment ?? 'production'
    this.port = options.port ?? resolveDefaultGatewayPort(this.environment)
    this.profile = options.profile
    this.homeDir = path.resolve(options.homeDir ?? os.homedir())
    this.gatewayToken = options.gatewayToken
    this.gatewayTokenFile = options.gatewayTokenFile
    this.commandRunner = options.commandRunner ?? defaultCommandRunner
    this.probe = options.probe ?? defaultGatewayProbe
    this.linuxServiceScope = resolveLinuxServiceScope(this.platform, options.linuxServiceScope)
    this.systemdServiceUser = options.systemdServiceUser
    this.nativeArtifactRoot = options.nativeArtifactRoot
    const serviceBundle = options.launchCommand ? serviceBundleForCommand(options.launchCommand) : undefined
    const serviceLauncher = options.windowsServiceLauncher ?? (serviceBundle?.manifest.windowsServiceLauncher
      ? path.join(serviceBundle.root, serviceBundle.manifest.windowsServiceLauncher) : undefined)
    this.windowsServiceLauncher = serviceLauncher ? resolveExecutablePath(serviceLauncher, this.platform) : undefined
    this.ripgrepPath = options.ripgrepPath ? resolveExecutablePath(options.ripgrepPath, this.platform) : undefined
    this.nativeStore = new NativeArtifactStore(this.dataRoot, this.profile, this.systemdServiceUser)
    this.directWindowsCommand = !!(options.launchCommand || options.nativeArtifactRoot)
    this.launchCommand = options.launchCommand ?? {
      executable: this.nodeExecutable, args: ['--title=keiko', this.entrypoint],
    }
    validateLaunchCommand(this.launchCommand)
    if (!options.launchCommand && !this.entrypoint) {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'A launch command or Gateway entrypoint is required')
    }

    validateServiceOptions({
      platform: this.platform,
      dataRoot: this.dataRoot,
      entrypoint: this.entrypoint,
      nodeExecutable: this.nodeExecutable,
      host: this.host,
      port: this.port,
      environment: this.environment,
      profile: this.profile,
      gatewayTokenFile: this.gatewayTokenFile,
      systemdServiceUser: this.systemdServiceUser,
    })

    const names = resolveServiceNames(this.platform, this.profile)
    this.serviceName = names.serviceName
    this.platformServiceName = names.platformServiceName
    this.serviceFileStem = names.fileStem
    this.definitionPath = resolveDefinitionPath(
      this.platform,
      this.homeDir,
      this.dataRoot,
      names,
      this.linuxServiceScope,
      options.systemdUnitDir,
    )
  }

  /** 安装前只读校验宿主配置；force 只允许更新 Keiko 的定义，preserveEnabled 保留 Linux 自启状态。 */
  async install(options: { force?: boolean; start?: boolean; preserveEnabled?: boolean } = {}): Promise<GatewayServiceStatus> {
    this.assertNoDesktopInstance()
    this.requireSystemdServiceUser()
    const existing = await this.inspectExistingDefinition()
    if (existing.exists) {
      if (!existing.owned) {
        throw serviceError(
          GATEWAY_ERROR_CODES.GATEWAY_SERVICE_CONFLICT,
          `Refusing to overwrite a non-Keiko service definition: ${this.serviceName}`,
        )
      }
      if (!options.force) {
        throw serviceError(
          GATEWAY_ERROR_CODES.GATEWAY_SERVICE_ALREADY_INSTALLED,
          `Keiko Gateway service is already installed: ${this.serviceName}`,
        )
      }
    }

    const settingsFailure = this.readSettingsFailure()
    if (settingsFailure) throw settingsFailure
    const backup = await this.captureDefinition(existing.exists)
    this.installing = true
    let definitionChanged = false
    let processChanged = false
    let nativeServiceChanged = false
    let windowsTaskPrepared = false
    let windowsTaskChanged = false
    try {
      if (this.nativeArtifactRoot) {
        this.nativeInstallation = this.nativeStore.prepare(this.nativeArtifactRoot)
        this.launchCommand = {
          executable: this.nativeStore.serviceExecutable(),
          args: ['gateway', 'run', '--data-root', this.dataRoot, '--env', this.environment,
            '--host', this.host, '--port', String(this.port),
            ...(this.gatewayTokenFile ? ['--token-file', this.gatewayTokenFile] : [])],
        }
        if (this.platform === 'win32') {
          // 固定路径升级复用等效任务；必须修改时先确认注册成功，再停止旧服务或替换文件。
          windowsTaskChanged = await this.registerWindowsTask(this.renderWindowsTask())
          windowsTaskPrepared = true
        }
        // 已运行的固定目录不能在 --no-start 时替换；首次安装或当前服务尚无固定副本时可以先准备。
        if ((options.start ?? true) || !backup.running || !backup.nativeService) {
          if ((options.start ?? true) && existing.exists) {
            processChanged = true
            await this.stop()
          }
          nativeServiceChanged = true
          if (this.nativeStore.activateService(this.nativeInstallation) && this.platform === 'darwin') {
            await this.registerMacOSApplication()
          }
        }
      }
      // 记录写入尝试，Windows 注册失败时也恢复旧 sidecar 和任务定义。
      definitionChanged = true
      await this.writeDefinition(windowsTaskPrepared)
      await this.refreshServiceManager()
      if (this.platform === 'linux') {
        const action = options.preserveEnabled && existing.exists && !backup.enabled ? 'disable' : 'enable'
        await this.runOrThrow('systemctl', this.systemctlArgs(action, this.platformServiceName))
      }
      if (options.start ?? true) {
        processChanged = true
        const status = await this.startService(Boolean(existing.exists && options.force), this.nativeInstallation)
        if (status.state !== 'running') {
          throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_NOT_READY, status.detail ?? 'Installed Gateway did not become ready')
        }
      }
      const installedStatus = await this.status()
      if (this.nativeInstallation) {
        this.nativeStore.commit(this.nativeInstallation)
        // 旧资源清理不影响已提交的新服务；锁定或修改的文件留待后续处理。
        if (options.start ?? true) this.cleanupNativeArtifacts()
      }
      if (this.platform === 'win32' && this.nativeInstallation && backup.windowsLauncher !== undefined &&
        backup.content && JSON.parse(backup.content).launcherPath === this.windowsLauncherPath()) {
        try { this.removeWindowsLauncher(backup.windowsLauncher) }
        catch { /* 安装已提交，无法移除的旧启动器保留。 */ }
      }
      return installedStatus
    } catch (error) {
      if (definitionChanged || processChanged || nativeServiceChanged || windowsTaskChanged) {
        try { await this.restoreDefinition(backup, processChanged, nativeServiceChanged, definitionChanged || windowsTaskChanged) }
        catch (rollbackError) {
          throw serviceRollbackError('installation', error, rollbackError)
        }
      }
      throw error
    } finally {
      this.installing = false
    }
  }

  /** 不抢占同数据根的桌面实例；停止/接管必须先由所属桌面应用完成。 */
  private assertNoDesktopInstance(): void {
    const runtime = new GatewayRuntimeMetadataStore(path.join(this.dataRoot, 'runtime')).read()
    if (runtime?.runtimeMode === 'desktop' && isGatewayProcessAlive(runtime)) {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_CONFLICT, '该数据根由桌面应用托管；请先退出 Keiko 应用，再安装或启动系统服务。')
    }
  }

  /** 启动并等待就绪；明确启动失败抛出原始原因，仍在初始化的服务超时返回实际状态。 */
  async start(): Promise<GatewayServiceStatus> {
    return this.startService()
  }

  /** 仅激活尚未应用的版本；就绪和版本共用一次等待，普通启动不进入无变更的升级回滚。 */
  private async startService(restart = false, expectedInstallation?: NativeInstallation, managed?: ManagedRestart): Promise<GatewayServiceStatus> {
    this.assertNoDesktopInstance()
    await this.requireInstalled()
    if (!this.installing) {
      const configuration = parseInstalledDefinition(this.platform, fs.readFileSync(this.definitionPath, 'utf8'),
        this.linuxServiceScope === 'system', this.platform === 'darwin' ? await this.readLaunchAgentDefinition() : undefined)
      // 生命周期命令以磁盘配置为准，保留未传 --data-root 时的自定义目录与端口。
      if (path.resolve(configuration.dataRoot) !== this.dataRoot || configuration.host !== this.host ||
        configuration.port !== this.port || configuration.environment !== this.environment ||
        configuration.gatewayTokenFile !== this.gatewayTokenFile) {
        if (managed) throw serviceError('GATEWAY_RESTART_CHANGED', '服务配置已变化，请重新确认。')
        const manager = new GatewayServiceManager({
          dataRoot: configuration.dataRoot, host: configuration.host, port: configuration.port,
          environment: configuration.environment, gatewayTokenFile: configuration.gatewayTokenFile,
          gatewayToken: new GatewayCredentialStore(configuration.gatewayTokenFile).read(),
          launchCommand: configuration.launchCommand, platform: this.platform, profile: this.profile,
          homeDir: this.homeDir, commandRunner: this.commandRunner, probe: this.probe,
          linuxServiceScope: this.linuxServiceScope, systemdServiceUser: this.systemdServiceUser,
          systemdUnitDir: path.dirname(this.definitionPath),
        })
        return restart ? manager.restart() : manager.start()
      }
      // 在停止旧进程或切换原生版本前校验配置，避免把确定的配置错误变成就绪超时。
      const settingsFailure = this.readSettingsFailure()
      if (settingsFailure) throw settingsFailure
      const installation = this.nativeStore.configuredInstallation(configuration.launchCommand.executable)
      if (installation) {
        const active = this.nativeStore.serviceInstallation()
        if (active?.manifest.digest !== installation.manifest.digest) {
          if (managed) throw serviceError('GATEWAY_RESTART_CHANGED', '已有其他版本待启用，请在终端处理后重试。')
          return this.startNativeInstallation(installation)
        }
        expectedInstallation = installation
      }
    }
    // 记录本次请求前的运行时间，避免把旧任务退出结果误当作此次启动失败。
    const previousWindowsRunTime = this.platform === 'win32'
      ? (await this.readWindowsTaskResult()).lastRunTime : undefined
    // 搬出旧进程树不会授予协调器接管别的服务的权限；读完定义和配置后、首次变更前再核对。
    const verified = await managed?.verify()
    let startupRequestedAt = Date.now()
    if (this.platform === 'linux') {
      const args = this.systemctlArgs(restart ? 'restart' : 'start', this.platformServiceName)
      if (managed) await runGatewayCommand(managed.systemctl ?? 'systemctl', args, Boolean(managed.systemctl), undefined, true)
      else await this.runOrThrow('systemctl', args)
    } else if (this.platform === 'darwin') {
      // start 与 restart 都重新读取磁盘定义，应用 --no-start 留下的待应用更新。
      await this.bootoutLaunchAgent(managed?.pid)
      if (managed && verified) {
        this.assertRestartDefinition(verified)
        // RunAtLoad=true，不再用 kickstart -k 杀掉刚启动的进程。
        await runGatewayCommand('launchctl', ['bootstrap', `gui/${this.launchctlTarget().uid}`, this.definitionPath])
      } else await this.loadMacOSLaunchAgent()
    } else {
      if (managed && verified) {
        await managed.stopWindows()
        this.assertRestartDefinition(verified)
        await this.assertWindowsRestartTask(verified)
      } else if (restart) await this.stop()
      startupRequestedAt = Date.now()
      const args = ['/Run', '/TN', this.platformServiceName]
      if (managed) await runGatewayCommand('schtasks.exe', args)
      else await this.runOrThrow('schtasks.exe', args)
    }
    const status = await this.waitForStartupStatus(startupRequestedAt, previousWindowsRunTime, expectedInstallation)
    if (!managed && !this.installing && status.state === 'running') {
      // 缺失指针只能在已校验的固定副本启动就绪、运行版本核对成功后补回。
      if (expectedInstallation && !this.nativeStore.currentName()) this.nativeStore.commit(expectedInstallation)
      this.cleanupNativeArtifacts()
    }
    return status
  }

  /** 停止已安装的 Gateway 服务，不删除服务定义。 */
  async stop(): Promise<GatewayServiceStatus> {
    const existing = await this.inspectExistingDefinition()
    if (!existing.exists) return this.statusSnapshot(false, false, 'not_installed')
    if (!existing.owned) {
      throw serviceError(
        GATEWAY_ERROR_CODES.GATEWAY_SERVICE_CONFLICT,
        `Service definition is not owned by Keiko: ${this.serviceName}`,
      )
    }
    if (this.platform === 'linux') {
      const result = await this.run('systemctl', this.systemctlArgs('stop', this.platformServiceName))
      if (result.exitCode !== 0 && !/not loaded|inactive|not found/i.test(result.stderr)) {
        throw commandError('systemctl', result)
      }
    } else if (this.platform === 'darwin') {
      await this.bootoutLaunchAgent()
    } else {
      await this.stopWindowsTask()
    }
    return this.status()
  }

  /** 通过服务管理器重启并等待就绪；页面协调器可附加归属校验及 Windows 优雅交接。 */
  async restart(managed?: ManagedRestart): Promise<GatewayServiceStatus> {
    return this.startService(true, undefined, managed)
  }

  /** 只验证平台管理器确实拥有该 PID；落盘定义、端口和健康探针都不能单独证明归属。 */
  async assertOwnsRunningGateway(runtime: GatewayRuntimeMetadata, configuration: GatewayInstalledConfiguration): Promise<void> {
    if (this.platform === 'win32') return this.assertWindowsRestartTask(configuration, runtime.pid)
    if (this.platform === 'linux') {
      const args = this.systemctlArgs('show', this.platformServiceName, '--property=MainPID,FragmentPath,NeedDaemonReload,ActiveState')
      const result = await this.run('systemctl', args)
      if (result.exitCode !== 0) throw commandError('systemctl', result, args)
      const values = new Map(result.stdout.trim().split(/\r?\n/).map((line) => {
        const i = line.indexOf('=')
        return [line.slice(0, i), line.slice(i + 1)]
      }))
      if (values.get('MainPID') === String(runtime.pid) && values.get('ActiveState') === 'active' &&
          values.get('NeedDaemonReload') === 'no' && this.matchesDefinitionPath(values.get('FragmentPath') ?? undefined)) return
    } else {
      const args = ['print', this.launchctlTarget().serviceTarget]
      const result = await this.run('launchctl', args)
      if (result.exitCode !== 0) throw commandError('launchctl', result, args)
      if (/^\s*pid = (\d+)\s*$/m.exec(result.stdout)?.[1] === String(runtime.pid) &&
          this.matchesDefinitionPath(/^\s*path = (.+)$/m.exec(result.stdout)?.[1]?.trim())) return
    }
    throw serviceError('GATEWAY_RESTART_UNAVAILABLE', '当前进程不属于已登记的服务。')
  }

  private assertRestartDefinition(configuration: GatewayInstalledConfiguration): void {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(this.definitionPath)).digest('hex')
    if (!this.isOwnedDefinition() || hash !== configuration.definitionHash) {
      throw serviceError('GATEWAY_RESTART_CHANGED', '服务定义已变化，未继续启动。')
    }
  }

  private matchesDefinitionPath(value: string | undefined): boolean {
    return Boolean(value && path.isAbsolute(value) && fs.realpathSync(value) === fs.realpathSync(this.definitionPath))
  }

  /** Windows 只等待原进程与任务自然退出；不把关不掉的服务交给 /End 或 Kill。 */
  async waitForRestartTaskExit(): Promise<void> {
    const deadline = Date.now() + 35_000
    while (true) {
      const status = await this.readWindowsTaskResult()
      if (!status.active && status.lastTaskResult === 0) return
      // 任务状态可能先变为非活跃，LastTaskResult 随后才从「运行中」切换为实际退出码。
      if (!status.active && status.lastTaskResult !== 0x41301 || Date.now() >= deadline) {
        throw serviceError('GATEWAY_SERVICE_COMMAND_FAILED', '服务未能正常退出，未尝试强制停止。')
      }
      await new Promise((resolve) => setTimeout(resolve, WINDOWS_TASK_POLL_INTERVAL_MS))
    }
  }

  /** 读取已安装服务的实际配置；未安装返回 null，归属冲突、未知版本或定制覆盖拒绝更新。 */
  async readInstalledConfiguration(): Promise<GatewayInstalledConfiguration | null> {
    const existing = await this.inspectExistingDefinition()
    if (!existing.exists) return null
    await this.requireInstalled()
    const content = fs.readFileSync(this.definitionPath, 'utf8')
    let plist: unknown
    if (this.platform === 'darwin') {
      plist = await this.readLaunchAgentDefinition()
    } else if (this.platform === 'linux') {
      const result = await this.run('systemctl', this.systemctlArgs('show', this.platformServiceName, '--property=DropInPaths', '--value'))
      if (result.exitCode !== 0) throw commandError('systemctl', result)
      if (result.stdout.trim()) {
        throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Gateway systemd drop-ins cannot be preserved automatically')
      }
    }
    const configuration = parseInstalledDefinition(this.platform, content, this.linuxServiceScope === 'system', plist)
    const running = await this.isServiceRunning()
    const runtime = running
      ? new GatewayRuntimeMetadataStore(path.join(configuration.dataRoot, 'runtime')).read() : null
    if (running) {
      if (!runtime) throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Cannot determine the running Gateway version')
      compareVersions(runtime.version, runtime.version)
      if (!isGatewayProcessAlive(runtime)) {
        throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Running Gateway metadata is stale')
      }
    }
    const configuredStore = path.resolve(configuration.dataRoot) === this.dataRoot
      ? this.nativeStore : new NativeArtifactStore(configuration.dataRoot, this.profile, this.systemdServiceUser)
    const configuredNative = configuredStore.configuredInstallation(configuration.launchCommand.executable)
    const installedVersion = configuredNative
      ? { version: configuredNative.manifest.version, nativeDigest: configuredNative.manifest.digest }
      : readInstalledVersion(configuration.launchCommand)
    compareVersions(installedVersion.version, installedVersion.version)
    return {
      ...configuration, ...installedVersion, running,
      runningVersion: runtime?.version, runningExecutable: runtime?.executable,
      // 固定服务定义在版本切换时可能不变；摘要必须同时覆盖暂存版本，防止交接覆盖并发更新。
      definitionHash: crypto.createHash('sha256')
        .update(configuredNative ? `${content}\0${configuredNative.manifest.digest}` : content).digest('hex'),
    }
  }

  /** 查询安装、进程和 ready 状态；应用不可用时附带当前磁盘配置的只读诊断。 */
  async status(): Promise<GatewayServiceStatus> {
    return this.readStatus()
  }

  /** 读取已有服务的真实自启开关；查询失败保持未知，不把错误当作已禁用。 */
  async isEnabled(): Promise<boolean> {
    await this.requireInstalled()
    if (this.platform === 'linux') {
      const result = await this.run('systemctl', this.systemctlArgs('is-enabled', this.platformServiceName))
      if (result.exitCode === 0 && ['enabled', 'enabled-runtime'].includes(result.stdout.trim())) return true
      if (['disabled', 'masked', 'masked-runtime'].includes(result.stdout.trim())) return false
      throw commandError('systemctl', result)
    }
    if (this.platform === 'darwin') {
      const result = await this.run('launchctl', ['print-disabled', `gui/${process.getuid!()}`])
      if (result.exitCode !== 0) throw commandError('launchctl', result)
      const escaped = this.platformServiceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const match = new RegExp(`"${escaped}"\\s*=>\\s*(true|false)`).exec(result.stdout)
      return match?.[1] !== 'true'
    }
    const result = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; (Get-ScheduledTask -TaskPath '\\' -TaskName '${this.platformServiceName.replace(/'/g, "''")}').Settings.Enabled | ConvertTo-Json -Compress`])
    if (result.exitCode !== 0) throw commandError('powershell.exe', result)
    const enabled: unknown = JSON.parse(result.stdout)
    if (typeof enabled !== 'boolean') throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Cannot determine Gateway autostart state')
    return enabled
  }

  /** 只切换已确认归属的服务自启开关，不改变当前运行状态；更新协调器按原状态调用。 */
  async setEnabled(enabled: boolean): Promise<void> {
    await this.requireInstalled()
    if (this.platform === 'linux') await this.runOrThrow('systemctl', this.systemctlArgs(enabled ? 'enable' : 'disable', this.platformServiceName))
    else if (this.platform === 'darwin') await this.runOrThrow('launchctl', [enabled ? 'enable' : 'disable', this.launchctlTarget().serviceTarget])
    else await this.runOrThrow('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; ${enabled ? 'Enable' : 'Disable'}-ScheduledTask -TaskPath '\\' -TaskName '${this.platformServiceName.replace(/'/g, "''")}' | Out-Null`])
  }

  /** 内部轮询可复用同轮任务查询的运行状态，避免重复启动 PowerShell；公开查询始终读取实时状态。 */
  private async readStatus(knownServiceRunning?: boolean): Promise<GatewayServiceStatus> {
    const existing = await this.inspectExistingDefinition()
    if (!existing.exists || !existing.owned) {
      return this.statusSnapshot(false, false, 'not_installed')
    }

    const serviceRunning = this.platform === 'win32'
      ? await this.isServiceRunning(knownServiceRunning)
      : knownServiceRunning ?? await this.isServiceRunning()
    if (!serviceRunning) {
      return this.statusSnapshot(true, false, 'installed_stopped', this.readSettingsFailure()?.message)
    }

    const gateway = await this.probeGateway()
    if (!gateway) {
      return this.statusSnapshot(true, true, 'running_not_ready',
        this.readSettingsFailure()?.message ?? 'Gateway health probe failed')
    }
    return this.statusSnapshot(
      true,
      true,
      gateway.state === 'ready' ? 'running' : 'running_not_ready',
      gateway.detail,
      gateway.state,
    )
  }

  /** 只读校验当前数据根的配置，返回保留错误码的脱敏错误，不创建缺失文件。 */
  private readSettingsFailure(): (Error & { code: string }) | undefined {
    try {
      new SettingsManager(path.join(this.dataRoot, 'keiko.json')).loadSettings({ createIfMissing: false })
      return undefined
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = (error as { code?: string } | null)?.code ?? STORAGE_ERROR_CODES.SETTINGS_INVALID
      return serviceError(code, redactSensitiveText(message))
    }
  }

  /** 卸载服务定义；仅删除由当前实例写入的定义，不触碰数据库和业务数据。 */
  async uninstall(): Promise<GatewayServiceStatus> {
    const existing = await this.inspectExistingDefinition()
    if (!existing.exists) {
      throw serviceError(
        GATEWAY_ERROR_CODES.GATEWAY_SERVICE_NOT_INSTALLED,
        `Keiko Gateway service is not installed: ${this.serviceName}`,
      )
    }
    if (!existing.owned) {
      throw serviceError(
        GATEWAY_ERROR_CODES.GATEWAY_SERVICE_CONFLICT,
        `Refusing to remove a non-Keiko service definition: ${this.serviceName}`,
      )
    }

    const current = await this.status()
    if (current.serviceRunning) {
      await this.stop()
    }

    if (this.platform === 'win32') {
      const result = await this.run('schtasks.exe', ['/Delete', '/TN', this.platformServiceName, '/F'])
      if (result.exitCode !== 0 && !/cannot find|not found/i.test(result.stderr)) {
        throw commandError('schtasks.exe', result)
      }
      this.removeWindowsLauncher()
      this.removeDefinition()
    } else {
      if (this.platform === 'linux') {
        const disable = await this.run('systemctl', this.systemctlArgs('disable', this.platformServiceName))
        if (disable.exitCode !== 0 && !/not found|not loaded|disabled/i.test(disable.stderr)) {
          throw commandError('systemctl', disable)
        }
      }
      this.removeDefinition()
      await this.refreshServiceManager()
    }
    this.nativeStore.removeAll()
    return this.status()
  }

  private async inspectExistingDefinition(): Promise<{ exists: boolean; owned: boolean }> {
    const exists = fs.existsSync(this.definitionPath)
    if (exists) {
      return { exists: true, owned: this.isOwnedDefinition() }
    }

    // Task Scheduler 没有可移植的定义文件；无 sidecar 时查询同名任务，避免覆盖他人任务。
    if (this.platform === 'win32') {
      const result = await this.run('schtasks.exe', ['/Query', '/TN', this.platformServiceName])
      if (result.exitCode === 0) return { exists: true, owned: false }
    }
    return { exists: false, owned: false }
  }

  private async requireInstalled(): Promise<void> {
    const existing = await this.inspectExistingDefinition()
    if (!existing.exists) {
      throw serviceError(
        GATEWAY_ERROR_CODES.GATEWAY_SERVICE_NOT_INSTALLED,
        `Keiko Gateway service is not installed: ${this.serviceName}`,
      )
    }
    if (!existing.owned) {
      throw serviceError(
        GATEWAY_ERROR_CODES.GATEWAY_SERVICE_CONFLICT,
        `Service definition is not owned by Keiko: ${this.serviceName}`,
      )
    }
  }

  private isOwnedDefinition(): boolean {
    try {
      const stat = fs.lstatSync(this.definitionPath)
      if (!stat.isFile() || stat.isSymbolicLink()) return false
      const content = fs.readFileSync(this.definitionPath, 'utf8')
      if (this.platform === 'win32') {
        const parsed = JSON.parse(content) as Record<string, unknown>
        return parsed.managedBy === KEIKO_SERVICE_MARKER && parsed.serviceName === this.platformServiceName
      }
      if (this.platform === 'linux') {
        return content.includes(KEIKO_SERVICE_MARKER) && content.includes(`# ServiceName=${this.platformServiceName}`)
      }
      const label = resolveServiceNames(this.platform, this.profile).label
      return content.includes(KEIKO_SERVICE_MARKER) && content.includes(`<string>${xmlEscape(label)}</string>`)
    } catch {
      return false
    }
  }

  /** 写入宿主定义；原生 Windows 安装已提前校验或注册任务时，只提交 sidecar。 */
  private async writeDefinition(windowsTaskPrepared = false): Promise<void> {
    if (this.platform === 'win32') {
      if (!this.directWindowsCommand) this.writeWindowsLauncher()
      this.writeAtomic(
        JSON.stringify(
          {
            managedBy: KEIKO_SERVICE_MARKER,
            serviceName: this.platformServiceName,
            platform: this.platform,
            dataRoot: this.dataRoot,
            entrypoint: this.entrypoint,
            nodeExecutable: this.nodeExecutable,
            launcherPath: this.directWindowsCommand ? undefined : this.windowsLauncherPath(),
            launchCommand: this.launchCommand,
            nativeArtifactRoot: this.nativeInstallation ? path.dirname(this.launchCommand.executable) : undefined,
            host: this.host,
            port: this.port,
            environment: this.environment,
            gatewayTokenFile: this.gatewayTokenFile,
            ripgrepPath: this.ripgrepPath,
          },
          null,
          2,
        ) + '\n',
      )
      if (windowsTaskPrepared) return
      if (this.directWindowsCommand) {
        await this.registerWindowsTask(this.renderWindowsTask())
      } else {
        await this.runOrThrow('schtasks.exe', ['/Create', '/TN', this.platformServiceName,
          '/TR', `cmd.exe /d /s /c ${windowsQuote(this.windowsLauncherPath())}`,
          '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'])
      }
      return
    }

    const content = this.platform === 'linux' ? this.renderSystemdUnit() : this.renderLaunchAgent()
    this.writeAtomic(content)
  }

  /** 捕获实际服务定义，用于强制重装失败时恢复；不接触 Gateway 业务数据。 */
  private async captureDefinition(exists: boolean): Promise<ServiceDefinitionBackup> {
    const backup: ServiceDefinitionBackup = {
      content: exists ? fs.readFileSync(this.definitionPath, 'utf8') : undefined,
      running: exists && await this.isServiceRunning(),
      enabled: false,
      nativeCurrent: this.nativeStore.currentName(),
      nativeService: this.nativeStore.serviceInstallation(),
    }
    if (this.platform === 'linux' && exists) {
      backup.enabled = (await this.run('systemctl', this.systemctlArgs('is-enabled', '--quiet', this.platformServiceName))).exitCode === 0
    }
    if (this.platform === 'win32' && exists) {
      const task = await this.run('schtasks.exe', ['/Query', '/TN', this.platformServiceName, '/XML'])
      if (task.exitCode !== 0) throw commandError('schtasks.exe', task, ['/Query', '/TN', this.platformServiceName, '/XML'])
      backup.windowsTaskXml = task.stdout
      const launcher = this.windowsLauncherPath()
      if (fs.existsSync(launcher)) {
        if (fs.lstatSync(launcher).isSymbolicLink()) throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_CONFLICT, 'Source service launcher must not be a symlink')
        backup.windowsLauncher = fs.readFileSync(launcher, 'utf8')
      }
    }
    return backup
  }

  /** 仅恢复尝试修改的定义和资源；旧服务停止失败时不重复停止或注册未变更的服务。 */
  private async restoreDefinition(
    backup: ServiceDefinitionBackup,
    processChanged: boolean,
    nativeServiceChanged: boolean,
    definitionChanged: boolean,
  ): Promise<void> {
    if (processChanged && (definitionChanged || nativeServiceChanged)) {
      if (this.platform === 'darwin') await this.bootoutLaunchAgent()
      else if (this.platform === 'linux') {
        if (await this.isServiceRunning()) await this.runOrThrow('systemctl', this.systemctlArgs('stop', this.platformServiceName))
      } else {
        await this.stopWindowsTask()
      }
    }
    if (nativeServiceChanged && this.nativeStore.restoreService(backup.nativeService) &&
      backup.nativeService && this.platform === 'darwin') {
      await this.registerMacOSApplication()
    }
    if (definitionChanged) {
      if (this.platform === 'linux' && backup.content === undefined) {
        const disable = await this.run('systemctl', this.systemctlArgs('disable', this.platformServiceName))
        if (disable.exitCode !== 0 && !/not found|does not exist|not loaded/i.test(disable.stderr)) {
          throw commandError('systemctl', disable)
        }
      }
      if (backup.content !== undefined) this.writeAtomic(backup.content)
      else this.removeDefinition()
      if (this.platform === 'win32') {
        // 先恢复旧 launcher，再注册任务，避免登录触发器引用尚未恢复的文件。
        if (backup.windowsLauncher !== undefined) this.writeAtomic(backup.windowsLauncher, this.windowsLauncherPath())
        if (backup.windowsTaskXml) await this.registerWindowsTask(backup.windowsTaskXml)
        else await this.run('schtasks.exe', ['/Delete', '/TN', this.platformServiceName, '/F'])
      } else {
        await this.refreshServiceManager()
      }
      if (this.platform === 'linux' && backup.content !== undefined) {
        await this.runOrThrow('systemctl', this.systemctlArgs(backup.enabled ? 'enable' : 'disable', this.platformServiceName))
      }
    }
    this.nativeStore.restoreCurrent(backup.nativeCurrent)
    if (processChanged && backup.running && !await this.isServiceRunning()) {
      const status = await this.start()
      if (status.state !== 'running') {
        throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_NOT_READY, status.detail ?? 'Previous Gateway did not become ready')
      }
    }
  }

  /** 共用一次就绪与版本核对期限；各平台本次启动明确报错时立即返回，Windows 另核对任务退出。 */
  private async waitForStartupStatus(
    startupRequestedAt: number,
    previousWindowsRunTime?: number,
    expectedInstallation?: NativeInstallation,
  ): Promise<GatewayServiceStatus> {
    const deadline = startupRequestedAt + GATEWAY_READY_TIMEOUT_MS
    const metadata = new GatewayRuntimeMetadataStore(path.join(this.dataRoot, 'runtime'))
    let observedRunning = false
    while (true) {
      const failure = this.readStartupFailure(startupRequestedAt)
      if (failure) throw failure
      const windowsTask = this.platform === 'win32' ? await this.readWindowsTaskResult() : undefined
      let status = await this.readStatus(windowsTask?.running)
      const runtime = expectedInstallation ? metadata.read() : null
      if (status.state === 'running' && expectedInstallation &&
        !(runtime && runtime.version === expectedInstallation.manifest.version &&
          path.resolve(runtime.executable) === this.nativeStore.serviceExecutable())) {
        status = {
          ...status, state: 'running_not_ready',
          detail: `Gateway runtime does not match the expected native version and executable (expected version: ${expectedInstallation.manifest.version})`,
        }
      }
      if (status.state === 'running' || !status.installed) return status
      observedRunning ||= status.serviceRunning
      if (windowsTask && !status.serviceRunning) {
        // 0x41301 / 0x41303 表示运行中 / 尚未运行，不是已完成的本次退出结果。
        if (!windowsTask.active && (observedRunning || windowsTask.lastRunTime !== previousWindowsRunTime) &&
          windowsTask.lastTaskResult !== 0x41301 && windowsTask.lastTaskResult !== 0x41303) {
          // 任务结束与输出落盘可能在同次查询期间完成，退出后再读取一次诊断。
          const failure = this.readStartupFailure(startupRequestedAt)
          if (failure) throw failure
          const exitCode = `0x${windowsTask.lastTaskResult.toString(16).padStart(8, '0')}`
          throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_NOT_READY,
            `Windows Gateway task exited before becoming ready (LastTaskResult: ${exitCode}); ` +
            `check ${path.join(this.dataRoot, 'logs', 'gateway-console.log')} and ${path.join(this.dataRoot, 'logs', 'keiko.log')}`)
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        return {
          ...status,
          detail: `Gateway did not become ready within ${GATEWAY_READY_TIMEOUT_MS / 60_000} minutes` +
            (status.detail ? `: ${status.detail}` : ''),
        }
      }
      const pollInterval = this.platform === 'win32' ? WINDOWS_TASK_POLL_INTERVAL_MS : GATEWAY_READY_POLL_INTERVAL_MS
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollInterval, remaining)))
    }
  }

  /** 应用 --no-start 暂存版本；切换失败恢复固定目录与原运行状态，不重复应用失败版本。 */
  private async startNativeInstallation(installation: NativeInstallation): Promise<GatewayServiceStatus> {
    const backup = await this.captureDefinition(true)
    // 延后激活失败时回到旧固定副本的版本指针，避免下次启动再次应用失败版本。
    if (backup.nativeService) {
      backup.nativeCurrent = `${backup.nativeService.manifest.version}-${backup.nativeService.manifest.digest}`
    }
    this.installing = true
    let processChanged = false
    let serviceChanged = false
    try {
      processChanged = true
      await this.stop()
      serviceChanged = true
      if (this.nativeStore.activateService(installation) && this.platform === 'darwin') await this.registerMacOSApplication()
      const status = await this.startService(false, installation)
      if (status.state !== 'running') {
        throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_NOT_READY, status.detail ?? 'Installed Gateway did not become ready')
      }
      this.cleanupNativeArtifacts()
      return status
    } catch (error) {
      if (processChanged) {
        try { await this.restoreDefinition(backup, true, serviceChanged, false) }
        catch (rollbackError) {
          throw serviceRollbackError('startup', error, rollbackError)
        }
      }
      throw error
    } finally {
      this.installing = false
    }
  }

  /** 只对已切换的固定应用更新 Launch Services 元数据，同摘要重装或重启无需重复登记。 */
  private async registerMacOSApplication(): Promise<void> {
    const installation = this.nativeStore.serviceInstallation()
    if (!installation) throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Fixed macOS service artifact is missing')
    const { root, manifest } = installation
    await this.runOrThrow(path.join(root, manifest.macosRegisterExecutable!), [path.join(root, manifest.macosApp!)])
  }

  /** 只读解析当前 plist；平台或 JSON 解析失败时不继续启动或覆盖定义。 */
  private async readLaunchAgentDefinition(): Promise<unknown> {
    const result = await this.run('plutil', ['-convert', 'json', '-o', '-', '--', this.definitionPath])
    if (result.exitCode !== 0) throw commandError('plutil', result)
    return JSON.parse(result.stdout)
  }

  /** 加载磁盘定义并请求启动；命令失败交由安装或启动事务恢复。 */
  private async loadMacOSLaunchAgent(): Promise<void> {
    await this.bootstrapLaunchAgent()
    await this.runOrThrow('launchctl', ['kickstart', '-k', this.launchctlTarget().serviceTarget])
  }

  /** 等待旧注册和进程都退出后才返回，避免固定目录替换时破坏仍在读取资源的旧 Gateway。 */
  private async bootoutLaunchAgent(expectedPid?: number): Promise<void> {
    const target = this.launchctlTarget()
    const before = await this.run('launchctl', ['print', target.serviceTarget])
    if (before.exitCode !== 0) {
      if (expectedPid === undefined && LAUNCHCTL_SERVICE_MISSING_PATTERN.test(before.stderr)) return
      throw commandError('launchctl', before)
    }
    const pid = /^\s*pid = (\d+)\s*$/m.exec(before.stdout)?.[1]
    if (expectedPid !== undefined && pid !== String(expectedPid)) {
      throw serviceError('GATEWAY_RESTART_CHANGED', '服务进程已变化，请重新确认。')
    }
    const args = ['bootout', target.serviceTarget]
    if (expectedPid !== undefined) await runGatewayCommand('launchctl', args)
    else {
      const result = await this.run('launchctl', args)
      if (result.exitCode !== 0 && !LAUNCHCTL_SERVICE_MISSING_PATTERN.test(result.stderr)) throw commandError('launchctl', result)
    }
    const deadline = Date.now() + LAUNCHCTL_UNLOAD_TIMEOUT_MS
    while (await this.isLaunchAgentLoaded(target.serviceTarget) || (pid && isProcessAlive(Number(pid)))) {
      if (Date.now() >= deadline) {
        throw serviceError(
          GATEWAY_ERROR_CODES.GATEWAY_SERVICE_COMMAND_FAILED,
          `Timed out waiting for launchd to stop service: ${target.serviceTarget}`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, LAUNCHCTL_POLL_INTERVAL_MS))
    }
  }

  /** 注册不存在时短暂重试 exit 5/37，覆盖卸载收尾窗口；其他失败立即抛出，超时保留加载错误。 */
  private async bootstrapLaunchAgent(): Promise<void> {
    const target = this.launchctlTarget()
    const deadline = Date.now() + LAUNCHCTL_BOOTSTRAP_RETRY_MS
    while (true) {
      const result = await this.run('launchctl', ['bootstrap', `gui/${target.uid}`, this.definitionPath])
      if (result.exitCode === 0) return
      // launchctl 会把 launchd 的 Operation already in progress (37) 包装成通用 I/O 错误 (5)。
      if ((result.exitCode !== 5 && result.exitCode !== 37) || Date.now() >= deadline ||
        await this.isLaunchAgentLoaded(target.serviceTarget)) {
        throw commandError('launchctl', result)
      }
      await new Promise((resolve) => setTimeout(resolve, LAUNCHCTL_POLL_INTERVAL_MS))
    }
  }

  /** 仅明确的注册不存在返回 false；权限或域查询失败仍抛出，避免误判为卸载完成。 */
  private async isLaunchAgentLoaded(serviceTarget: string): Promise<boolean> {
    const result = await this.run('launchctl', ['print', serviceTarget])
    if (result.exitCode === 0) return true
    if (LAUNCHCTL_SERVICE_MISSING_PATTERN.test(result.stderr)) return false
    throw commandError('launchctl', result)
  }

  /** 原生安装通过 GUI 启动器运行，sidecar 仍记录真实 Gateway 命令供版本识别和升级使用。 */
  private renderWindowsTask(): string {
    let command = this.launchCommand
    if (this.nativeInstallation || this.windowsServiceLauncher) {
      const launcher = this.windowsServiceLauncher ?? (this.nativeInstallation?.manifest.windowsServiceExecutable
        ? path.join(path.dirname(this.launchCommand.executable), this.nativeInstallation.manifest.windowsServiceExecutable) : undefined)
      if (!launcher) {
        throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID,
          'Windows native artifact is missing its service launcher; rebuild the native package')
      }
      const logs = path.join(this.dataRoot, 'logs')
      fs.mkdirSync(logs, { recursive: true })
      command = {
        executable: launcher,
        args: [path.join(logs, 'gateway-console.log'), this.launchCommand.executable, ...this.launchCommand.args],
      }
    }
    const user = process.env.USERDOMAIN && process.env.USERNAME
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : os.userInfo().username
    return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>${KEIKO_SERVICE_MARKER}</Description></RegistrationInfo>
<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlEscape(user)}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="Author"><UserId>${xmlEscape(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Enabled>true</Enabled></Settings>
<Actions Context="Author"><Exec><Command>${xmlEscape(command.executable)}</Command><Arguments>${xmlEscape(command.args.map(windowsQuote).join(' '))}</Arguments></Exec></Actions>
</Task>\n`
  }

  /** 注册前按任务语义比较，复用固定入口的等效定义；返回是否注册，不更改现有任务 ACL。 */
  private async registerWindowsTask(xml: string): Promise<boolean> {
    const temporary = path.join(path.dirname(this.definitionPath), `.keiko-task-${crypto.randomUUID()}.xml`)
    try {
      fs.mkdirSync(path.dirname(temporary), { recursive: true })
      fs.writeFileSync(temporary, '\ufeff' + xml.replace(/encoding="[^"]+"/i, 'encoding="UTF-16"'), { encoding: 'utf16le', flag: 'wx' })
      if (await this.isWindowsTaskEquivalent(temporary)) return false
      const args = ['/Create', '/TN', this.platformServiceName, '/XML', temporary, '/F']
      const result = await this.run('schtasks.exe', args)
      if (result.exitCode !== 0) {
        const error = commandError('schtasks.exe', result, args)
        if (/access is denied|拒绝访问|0x80070005/i.test(error.message)) {
          error.message += '\nWindows denied permission to register the Gateway task; use the original installation account in an administrator terminal and run keiko update again. Keiko will not elevate automatically.'
        }
        throw error
      }
      return true
    } finally { fs.rmSync(temporary, { force: true }) }
  }

  /**
   * 借助 Task Scheduler 的属性默认值比较动作、身份、触发器和设置；忽略注册时间及 URI 等元数据。
   * 账号统一为 SID，显式和省略的默认值视为等效；查询失败抛出，避免以覆盖任务代替确认归属。
   */
  private async isWindowsTaskEquivalent(xmlPath: string): Promise<boolean> {
    const script = `$ErrorActionPreference = 'Stop'; ` +
      `$scheduler = New-Object -ComObject Schedule.Service; $scheduler.Connect(); ` +
      `$folder = $scheduler.GetFolder('\\'); $existing = $null; ` +
      `try { $existing = $folder.GetTask('${this.platformServiceName.replace(/'/g, "''")}') } ` +
      `catch { $failure = $_.Exception; while ($failure.InnerException) { $failure = $failure.InnerException }; ` +
      `if ($failure.HResult -ne -2147024894 -and $failure.HResult -ne -2147024893) { throw } }; ` +
      `if (-not $existing) { $false | ConvertTo-Json -Compress; exit }; ` +
      `$expected = $scheduler.NewTask(0); ` +
      `$expected.XmlText = [IO.File]::ReadAllText('${xmlPath.replace(/'/g, "''")}'); ` +
      `function UserSid($user) { if (-not $user) { return '' }; ` +
      `if ($user -match '^S-1-') { return $user }; ` +
      `return (New-Object Security.Principal.NTAccount($user)).Translate([Security.Principal.SecurityIdentifier]).Value }; ` +
      `function Signature($definition) { ` +
      `if ($definition.Actions.Count -ne 1 -or $definition.Triggers.Count -ne 1) { return $null }; ` +
      `$action = $definition.Actions.Item(1); $trigger = $definition.Triggers.Item(1); ` +
      `if ($action.Type -ne 0 -or $trigger.Type -ne 9) { return $null }; ` +
      `$settings = $definition.Settings; $principal = $definition.Principal; ` +
      `return [ordered]@{ description = $definition.RegistrationInfo.Description; ` +
      `command = $action.Path.ToLowerInvariant(); arguments = $action.Arguments; workingDirectory = $action.WorkingDirectory; ` +
      `user = (UserSid $principal.UserId); group = $principal.GroupId; logonType = $principal.LogonType; runLevel = $principal.RunLevel; ` +
      `triggerUser = (UserSid $trigger.UserId); triggerEnabled = $trigger.Enabled; delay = $trigger.Delay; ` +
      `startBoundary = $trigger.StartBoundary; endBoundary = $trigger.EndBoundary; triggerLimit = $trigger.ExecutionTimeLimit; ` +
      `repeatInterval = $trigger.Repetition.Interval; repeatDuration = $trigger.Repetition.Duration; repeatStop = $trigger.Repetition.StopAtDurationEnd; ` +
      `allowDemandStart = $settings.AllowDemandStart; allowHardTerminate = $settings.AllowHardTerminate; ` +
      `disallowBatteries = $settings.DisallowStartIfOnBatteries; stopOnBatteries = $settings.StopIfGoingOnBatteries; ` +
      `executionTimeLimit = $settings.ExecutionTimeLimit; multipleInstances = $settings.MultipleInstances; enabled = $settings.Enabled; ` +
      `hidden = $settings.Hidden; priority = $settings.Priority; compatibility = $settings.Compatibility; ` +
      `startWhenAvailable = $settings.StartWhenAvailable; runOnlyIfIdle = $settings.RunOnlyIfIdle; wakeToRun = $settings.WakeToRun; ` +
      `runOnlyIfNetworkAvailable = $settings.RunOnlyIfNetworkAvailable; networkId = $settings.NetworkSettings.Id; networkName = $settings.NetworkSettings.Name; ` +
      `restartCount = $settings.RestartCount; restartInterval = $settings.RestartInterval; deleteExpiredAfter = $settings.DeleteExpiredTaskAfter; ` +
      `idleDuration = $settings.IdleSettings.IdleDuration; idleWait = $settings.IdleSettings.WaitTimeout; ` +
      `idleStop = $settings.IdleSettings.StopOnIdleEnd; idleRestart = $settings.IdleSettings.RestartOnIdle ` +
      `} | ConvertTo-Json -Compress }; ` +
      `$actualSignature = Signature $existing.Definition; $expectedSignature = Signature $expected; ` +
      `($null -ne $actualSignature -and $null -ne $expectedSignature -and $actualSignature -ceq $expectedSignature) | ConvertTo-Json -Compress`
    const result = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
    if (result.exitCode !== 0) throw commandError('powershell.exe', result)
    const equivalent: unknown = JSON.parse(result.stdout)
    if (typeof equivalent !== 'boolean') {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Task Scheduler returned an invalid Gateway task comparison')
    }
    return equivalent
  }

  private renderSystemdUnit(): string {
    const systemIdentity = this.linuxServiceScope === 'system' && this.systemdServiceUser
      ? [
          `User=${this.systemdServiceUser.username}`,
          // 此字段不解析单词引号；~ 由 systemd 按 User= 解析为主目录，避免被引号误判为相对路径。
          'WorkingDirectory=~',
          `Environment=HOME=${systemdQuote(this.systemdServiceUser.homeDir)}`,
          `Environment=USER=${systemdQuote(this.systemdServiceUser.username)}`,
          `Environment=LOGNAME=${systemdQuote(this.systemdServiceUser.username)}`,
        ]
      : []
    return [
      `# ${KEIKO_SERVICE_MARKER}`,
      `# ServiceName=${this.platformServiceName}`,
      '[Unit]',
      'Description=Keiko Gateway',
      'After=default.target',
      '',
      '[Service]',
      'Type=simple',
      ...systemIdentity,
      `ExecStart=${[this.launchCommand.executable, ...this.launchCommand.args].map((value) => systemdQuote(value.replace(/\$/g, '$$$$'))).join(' ')}`,
      `Environment=KEIKO_HOME=${systemdQuote(this.dataRoot)}`,
      `Environment=KEIKO_ENV=${systemdQuote(this.environment)}`,
      `Environment=HOST=${systemdQuote(this.host)}`,
      `Environment=PORT=${systemdQuote(String(this.port))}`,
      ...(this.ripgrepPath ? [`Environment=KEIKO_RG_PATH=${systemdQuote(this.ripgrepPath)}`] : []),
      ...(this.gatewayTokenFile
        ? [`Environment=KEIKO_GATEWAY_TOKEN_FILE=${systemdQuote(this.gatewayTokenFile)}`]
        : []),
      // 不显式写入 TimeoutStopSec：systemd 默认 90s 已远大于两阶段停机宽限（12s+5s），
      // 保持字段集与 <= 0.3.3 协调器白名单一致，避免跨版本原地升级被旧解析器拒绝。
      'Restart=on-failure',
      'RestartSec=3',
      '',
      '[Install]',
      `WantedBy=${this.linuxServiceScope === 'system' ? 'multi-user.target' : 'default.target'}`,
      '',
    ].join('\n')
  }

  private renderLaunchAgent(): string {
    const names = resolveServiceNames(this.platform, this.profile)
    const environment = [
      ['KEIKO_HOME', this.dataRoot],
      ['KEIKO_ENV', this.environment],
      ['HOST', this.host],
      ['PORT', String(this.port)],
      ...(this.ripgrepPath ? [['KEIKO_RG_PATH', this.ripgrepPath] as const] : []),
      ...(this.gatewayTokenFile ? [['KEIKO_GATEWAY_TOKEN_FILE', this.gatewayTokenFile] as const] : []),
    ] as const
    const environmentXml = environment
      .map(([key, value]) => `<key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`)
      .join('')
    const argumentsXml = [this.launchCommand.executable, ...this.launchCommand.args]
      .map((value) => `<string>${xmlEscape(value)}</string>`)
      .join('')
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      `<key>KeikoManaged</key><string>${KEIKO_SERVICE_MARKER}</string>`,
      `<key>Label</key><string>${xmlEscape(names.label)}</string>`,
      ...(this.nativeInstallation || this.nativeArtifactRoot
        ? ['<key>AssociatedBundleIdentifiers</key><array><string>ai.keiko.gateway</string></array>'] : []),
      `<key>ProgramArguments</key><array>${argumentsXml}</array>`,
      `<key>EnvironmentVariables</key><dict>${environmentXml}</dict>`,
      // 不显式写入 ExitTimeOut：launchd 默认 20s 覆盖两阶段停机宽限（12s+5s），
      // 保持键集与 <= 0.3.3 协调器白名单一致，避免跨版本原地升级被旧解析器拒绝。
      '<key>RunAtLoad</key><true/>',
      '<key>KeepAlive</key><true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n')
  }

  /** 对照同账号任务的真实动作和运行实例；源码服务需匹配 cmd 包装器，完整包需匹配原生启动器。 */
  private async assertWindowsRestartTask(configuration: GatewayInstalledConfiguration, gatewayPid?: number): Promise<void> {
    const command = configuration.launchCommand
    const launcherPath = this.windowsLauncherPath()
    const bundle = serviceBundleForCommand(command)
    const nativeLauncher = bundle?.manifest.windowsServiceLauncher && path.join(bundle.root, bundle.manifest.windowsServiceLauncher)
    if (!nativeLauncher && (!fs.lstatSync(launcherPath).isFile() ||
        fs.readFileSync(launcherPath, 'utf8') !== renderWindowsLauncher(configuration))) {
      throw serviceError('GATEWAY_RESTART_UNAVAILABLE', 'Windows 服务启动器无法确认。')
    }
    const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'"
    const actionArguments = nativeLauncher
      ? [path.join(configuration.dataRoot, 'logs', 'gateway-console.log'), command.executable, ...command.args].map(windowsQuote).join(' ')
      : `/d /s /c ${windowsQuote(launcherPath)}`
    const script = `$ErrorActionPreference='Stop'; $s=New-Object -ComObject Schedule.Service; $s.Connect(); ` +
      `$t=$s.GetFolder('\\').GetTask(${quote(this.platformServiceName)}); $d=$t.Definition; ` +
      `$user=$d.Principal.UserId; if ($user -notmatch '^S-1-') { ` +
      `$user=(New-Object Security.Principal.NTAccount($user)).Translate([Security.Principal.SecurityIdentifier]).Value }; ` +
      `if ($user -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -or $d.Principal.RunLevel -ne 0 -or $d.Actions.Count -ne 1) { return 'false' }; ` +
      `$a=$d.Actions.Item(1); $cmd=Join-Path $env:SystemRoot 'System32\\cmd.exe'; ` +
      `if ($a.Type -ne 0 -or $a.WorkingDirectory -or $a.Arguments -ine ${quote(actionArguments)} -or ` +
      (nativeLauncher ? `$a.Path -ine ${quote(nativeLauncher)}` : `($a.Path -ine 'cmd.exe' -and $a.Path -ine $cmd)`) +
      `) { return 'false' }; $runs=$t.GetInstances(0); ` +
      (gatewayPid === undefined
        ? `($runs.Count -eq 0 -and $t.State -ne 2 -and $t.State -ne 4) | ConvertTo-Json -Compress`
        : `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${gatewayPid}'; ` +
          `if (!$p -or $p.ExecutablePath -ine ${quote(command.executable)}) { return 'false' }; ` +
          `$parent=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ParentProcessId); ` +
          `if (!$parent -or $parent.ExecutablePath -ine ${nativeLauncher ? quote(nativeLauncher) : '$cmd'} -or ` +
          `$parent.CreationDate -gt $p.CreationDate) { return 'false' }; ` +
          `for ($i=1; $i -le $runs.Count; $i++) { $engine=$runs.Item($i).EnginePID; $n=$parent; ` +
          `for ($j=0; $n -and $j -lt 8; $j++) { if ($engine -gt 0 -and $n.ProcessId -eq $engine) { return 'true' }; ` +
          `$up=Get-CimInstance Win32_Process -Filter ('ProcessId='+$n.ParentProcessId); ` +
          `if (!$up -or $up.CreationDate -gt $n.CreationDate) { break }; $n=$up } }; 'false'`)
    const result = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
    if (result.exitCode !== 0 || result.stdout.trim() !== 'true') {
      throw serviceError('GATEWAY_RESTART_UNAVAILABLE', '无法确认 Windows 计划任务的归属或其退出状态。')
    }
  }

  private writeWindowsLauncher(): void {
    this.writeAtomic(renderWindowsLauncher({
      dataRoot: this.dataRoot, environment: this.environment, host: this.host, port: this.port,
      ripgrepPath: this.ripgrepPath, gatewayTokenFile: this.gatewayTokenFile, launchCommand: this.launchCommand,
    }), this.windowsLauncherPath())
  }

  private writeAtomic(content: string, targetPath = this.definitionPath): void {
    // 固定入口的普通升级不改变 plist 内容，保留原文件以减少后台项目重复发现。
    if (this.platform === 'darwin' && targetPath === this.definitionPath &&
      fs.existsSync(targetPath) && fs.readFileSync(targetPath, 'utf8') === content) return
    // 系统 unit 只保存非敏感参数和 Token 文件路径，须允许运行账号读取以发现和查询服务。
    const systemUnit = this.platform === 'linux' && this.linuxServiceScope === 'system' && targetPath === this.definitionPath
    const mode = systemUnit ? 0o644 : 0o600
    const directory = path.dirname(targetPath)
    fs.mkdirSync(directory, { recursive: true, mode: systemUnit ? 0o755 : 0o700 })
    const temporaryPath = `${targetPath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`
    try {
      fs.writeFileSync(temporaryPath, content, { encoding: 'utf8', mode })
      if (process.platform !== 'win32') fs.chmodSync(temporaryPath, mode)
      if (process.platform === 'win32' && fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { force: true })
      }
      fs.renameSync(temporaryPath, targetPath)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }

  private removeDefinition(): void {
    if (this.isOwnedDefinition()) fs.rmSync(this.definitionPath, { force: true })
  }

  private removeWindowsLauncher(expectedContent?: string): void {
    const launcherPath = this.windowsLauncherPath()
    if (expectedContent === undefined) {
      if (!this.isOwnedDefinition()) return
      const definition = JSON.parse(fs.readFileSync(this.definitionPath, 'utf8')) as { launcherPath?: string }
      if (definition.launcherPath !== launcherPath) return
    }
    if (fs.existsSync(launcherPath) && fs.lstatSync(launcherPath).isFile() && !fs.lstatSync(launcherPath).isSymbolicLink()) {
      const content = fs.readFileSync(launcherPath, 'utf8')
      if ((expectedContent === undefined || content === expectedContent) &&
        content.startsWith('@echo off') && content.includes('set "KEIKO_HOME=')) fs.rmSync(launcherPath, { force: true })
    }
  }

  private windowsLauncherPath(): string {
    return path.join(path.dirname(this.definitionPath), `${this.serviceFileStem}.cmd`)
  }

  private async refreshServiceManager(): Promise<void> {
    if (this.platform === 'linux') {
      await this.runOrThrow('systemctl', this.systemctlArgs('daemon-reload'))
    }
  }

  /** 结束计划任务并清理已核对归属的原生启动器；任务状态丢失时仍等待真实 Gateway 退出。 */
  private async stopWindowsTask(): Promise<void> {
    const running = (await this.readWindowsTaskResult()).running
    const nativeRuntime = await this.readWindowsNativeServiceRuntime()
    // 只有任务运行或原生启动器父子关系匹配时才等待，不干预同目录下的前台 Gateway。
    const runtime = nativeRuntime ?? (running ? new GatewayRuntimeMetadataStore(path.join(this.dataRoot, 'runtime')).read() : null)
    const result = await this.run('schtasks.exe', ['/End', '/TN', this.platformServiceName])
    if (result.exitCode !== 0 && (await this.readWindowsTaskResult()).running) {
      throw commandError('schtasks.exe', result, ['/End', '/TN', this.platformServiceName])
    }
    // /End 可能认为任务已停止，但其启动器和 Job 子进程仍在；重新核对身份后关闭启动器。
    if (nativeRuntime) await this.readWindowsNativeServiceRuntime(true)
    const deadline = Date.now() + WINDOWS_STOP_TIMEOUT_MS
    while (await this.isServiceRunning() || (runtime && isGatewayProcessAlive(runtime))) {
      if (Date.now() >= deadline) {
        throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_COMMAND_FAILED,
          `Timed out waiting for Task Scheduler to stop service: ${this.platformServiceName}`)
      }
      await new Promise((resolve) => setTimeout(resolve, WINDOWS_TASK_POLL_INTERVAL_MS))
    }
  }

  /** Windows 同时识别任务状态与受托管启动器的真实进程，避免把残留 Gateway 当作已停止。 */
  private async isServiceRunning(knownWindowsTaskRunning?: boolean): Promise<boolean> {
    if (this.platform === 'linux') {
      const result = await this.run(
        'systemctl',
        this.systemctlArgs('is-active', '--quiet', this.platformServiceName),
      )
      return result.exitCode === 0
    }
    if (this.platform === 'darwin') {
      const result = await this.run('launchctl', ['print', this.launchctlTarget().serviceTarget])
      return result.exitCode === 0
    }
    return (knownWindowsTaskRunning ?? (await this.readWindowsTaskResult()).running) ||
      (await this.readWindowsNativeServiceRuntime()) !== null
  }

  /**
   * 从已安装定义、运行元数据与父子进程关系确认原生服务；前台运行或过期 PID 返回 null。
   * terminateLauncher 仅结束路径及启动时间匹配的启动器，由其 Job 关闭子进程；查询失败不猜测归属。
   */
  private async readWindowsNativeServiceRuntime(terminateLauncher = false): Promise<GatewayRuntimeMetadata | null> {
    const configuration = parseInstalledDefinition('win32', fs.readFileSync(this.definitionPath, 'utf8'), false)
    const runtime = new GatewayRuntimeMetadataStore(path.join(configuration.dataRoot, 'runtime')).read()
    const bundle = serviceBundleForCommand(configuration.launchCommand)
    const expectedEntrypoint = bundle ? path.join(bundle.root, bundle.manifest.cli) : configuration.launchCommand.executable
    if (!runtime || (!bundle && configuration.launchCommand.args[0] !== 'gateway') ||
      path.resolve(runtime.executable).toLowerCase() !== path.resolve(expectedEntrypoint).toLowerCase() ||
      !isGatewayProcessAlive(runtime)) return null

    const executable = configuration.launchCommand.executable.replace(/'/g, "''")
    const launcher = (bundle ? path.join(bundle.root, bundle.manifest.windowsServiceLauncher!)
      : path.join(path.dirname(runtime.executable), 'keiko-service.exe')).replace(/'/g, "''")
    const recordedStart = Date.parse(runtime.startedAt)
    // 在结束启动器的同一次查询内重新核对子进程，避免两次查询之间 PID 被复用。
    const script = `$ErrorActionPreference = 'Stop'; ` +
      `$gatewayInfo = Get-CimInstance Win32_Process -Filter 'ProcessId = ${runtime.pid}'; ` +
      `$gatewayProcess = Get-Process | Where-Object { $_.Id -eq ${runtime.pid} }; ` +
      `$managed = $false; ` +
      `if ($gatewayInfo -and $gatewayProcess -and $gatewayProcess.Path -eq '${executable}' -and ` +
      `([DateTimeOffset]$gatewayProcess.StartTime).ToUnixTimeMilliseconds() -le ${recordedStart}) { ` +
      `$launcherProcess = Get-Process | Where-Object { $_.Id -eq $gatewayInfo.ParentProcessId }; ` +
      `if ($launcherProcess -and $launcherProcess.Path -eq '${launcher}' -and ` +
      `([DateTimeOffset]$launcherProcess.StartTime).ToUnixTimeMilliseconds() -le ${recordedStart}) { ` +
      (terminateLauncher
        ? `$launcherProcess.Kill(); if (-not $launcherProcess.WaitForExit(${WINDOWS_STOP_TIMEOUT_MS})) { ` +
          `throw 'Timed out waiting for the native Gateway launcher to exit' }; `
        : '') +
      `$managed = $true } }; $managed | ConvertTo-Json -Compress`
    const args = ['-NoProfile', '-NonInteractive', '-Command', script]
    const result = await this.run('powershell.exe', args)
    if (result.exitCode !== 0) {
      if (!isGatewayProcessAlive(runtime)) return null
      throw commandError('powershell.exe', result, args)
    }
    const managed: unknown = JSON.parse(result.stdout)
    if (typeof managed !== 'boolean') {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Cannot determine the native Gateway launcher ownership')
    }
    return managed ? runtime : null
  }

  /** 一次只读查询获取任务状态和退出结果；脚本保持可读，查询失败明确上报，不伪装成仍在启动。 */
  private async readWindowsTaskResult(): Promise<{ running: boolean; active: boolean; lastRunTime: number; lastTaskResult: number }> {
    const script = `$ErrorActionPreference = 'Stop'; ` +
      `$task = Get-ScheduledTask -TaskPath '\\' -TaskName '${this.platformServiceName.replace(/'/g, "''")}'; ` +
      `$info = Get-ScheduledTaskInfo -InputObject $task; ` +
      `@{ running = ($task.State -eq 'Running'); ` +
      `active = ($task.State -eq 'Running' -or $task.State -eq 'Queued'); ` +
      `lastRunTime = ([DateTimeOffset]$info.LastRunTime).ToUnixTimeMilliseconds(); ` +
      `lastTaskResult = [long]$info.LastTaskResult } | ConvertTo-Json -Compress`
    // 编码命令容易触发杀毒软件的脚本攻击规则；通过参数数组直接传递可读的只读脚本。
    const args = ['-NoProfile', '-NonInteractive', '-Command', script]
    const result = await this.run('powershell.exe', args)
    if (result.exitCode !== 0) throw commandError('powershell.exe', result)
    const task = JSON.parse(result.stdout) as { running?: unknown; active?: unknown; lastRunTime?: unknown; lastTaskResult?: unknown }
    if (typeof task.running !== 'boolean' || typeof task.active !== 'boolean' || typeof task.lastRunTime !== 'number' ||
      !Number.isFinite(task.lastRunTime) || typeof task.lastTaskResult !== 'number' ||
      !Number.isInteger(task.lastTaskResult)) {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_COMMAND_FAILED, 'Task Scheduler returned an invalid Gateway task result')
    }
    return { running: task.running, active: task.active, lastRunTime: task.lastRunTime, lastTaskResult: task.lastTaskResult }
  }

  /** 只读取本次启动后的明确失败日志；保留业务错误码，旧记录与普通诊断不触发失败。 */
  private readStartupFailure(startupRequestedAt: number): Error | undefined {
    const logs = path.join(this.dataRoot, 'logs')
    const businessLog = readStartupLogTail(path.join(logs, 'keiko.log'), startupRequestedAt)
    for (const line of businessLog.split(/\r?\n/).reverse()) {
      const failure = /^\[([^\]]+)\] \[ERROR\] \[KeikoApp\] Gateway startup failed at [^:\r\n]+?(?: \(([A-Z0-9_]+)\))?: (.+)$/.exec(line)
      if (failure && Date.parse(failure[1]!) >= startupRequestedAt) {
        return serviceError(failure[2] ?? GATEWAY_ERROR_CODES.GATEWAY_NOT_READY, redactSensitiveText(failure[3]!))
      }
    }
    // Linux 控制台输出交给 journald，macOS stdout/stderr 分文件；不能套用 Windows 的覆盖日志。
    if (this.platform !== 'win32') return undefined
    // 当前 CLI 与原生启动器可能在业务日志初始化前失败；控制台日志每次启动覆盖。
    const consoleLog = readStartupLogTail(path.join(logs, 'gateway-console.log'), startupRequestedAt)
    for (const line of consoleLog.split(/\r?\n/).reverse()) {
      const message = /^Keiko:\s*(.+)$/.exec(line)?.[1] ??
        (line.startsWith('Keiko service launcher failed, Win32 error:') ? line : undefined)
      if (message) return serviceError(GATEWAY_ERROR_CODES.GATEWAY_NOT_READY, redactSensitiveText(message))
    }
    return undefined
  }

  /** 按进程实际监听地址探测，支持配置文件覆盖旧服务参数；通配监听通过回环地址连接。 */
  private async probeGateway(): Promise<{ state: GatewayState; detail?: string } | null> {
    try {
      const runtime = new GatewayRuntimeMetadataStore(path.join(this.dataRoot, 'runtime')).read()
      const host = runtime?.host ?? this.host
      const probeHost = host === '0.0.0.0' ? '127.0.0.1' : host
      const port = runtime?.port ?? this.port
      const baseUrl = getGatewayBaseUrl({ host: probeHost, port, basePath: runtime?.basePath })
      const healthResponse = await this.probe(`${baseUrl}/health`)
      if (!healthResponse.ok) return null
      const healthEnvelope: unknown = await healthResponse.json()
      if (!isGatewayResponse(healthEnvelope) || healthEnvelope.code !== 0) return null
      const health = healthEnvelope.data as { service?: unknown; ready?: unknown } | null
      if (health?.service !== 'keiko-gateway') return null
      if (health.ready !== true) {
        return { state: 'starting', detail: 'Gateway process is running but not ready' }
      }

      if (this.gatewayToken) {
        const statusResponse = await this.probe(`${baseUrl}/v1/gateway/status`, {
          headers: { Authorization: `Bearer ${this.gatewayToken}` },
        })
        if (statusResponse.ok) {
          const statusEnvelope: unknown = await statusResponse.json()
          if (isGatewayResponse(statusEnvelope) && statusEnvelope.code === 0) {
            const status = statusEnvelope.data as { state?: unknown } | null
            if (isGatewayState(status?.state)) return { state: status.state }
          }
        }
      }
      return { state: 'ready' }
    } catch {
      return null
    }
  }

  private statusSnapshot(
    installed: boolean,
    serviceRunning: boolean,
    state: GatewayServiceState,
    detail?: string,
    gatewayState?: GatewayState,
  ): GatewayServiceStatus {
    return {
      platform: this.platform,
      serviceName: this.serviceName,
      definitionPath: this.definitionPath,
      installed,
      serviceRunning,
      state,
      gatewayState,
      detail,
    }
  }

  private async run(command: string, args: readonly string[]): Promise<GatewayServiceCommandResult> {
    return this.commandRunner(command, args)
  }

  private cleanupNativeArtifacts(): void {
    try { this.nativeStore.cleanupOld() }
    catch { /* 清理索引失败时保留资源，不回滚已经正常运行的服务。 */ }
  }

  private async runOrThrow(command: string, args: readonly string[]): Promise<void> {
    const result = await this.run(command, args)
    if (result.exitCode !== 0) throw commandError(command, result, args)
  }

  /** 为 Linux systemctl 命令注入用户级作用域；系统级命令不带 --user。 */
  private systemctlArgs(...args: string[]): string[] {
    return this.linuxServiceScope === 'user' ? ['--user', ...args] : args
  }

  /** 系统级安装必须声明服务身份，避免安装进程的 root 身份隐式泄漏给 Gateway。 */
  private requireSystemdServiceUser(): void {
    if (this.platform === 'linux' && this.linuxServiceScope === 'system' && !this.systemdServiceUser) {
      throw serviceError(
        GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID,
        'System Gateway installation requires --run-as-user <user>',
      )
    }
  }

  private launchctlTarget(): { uid: string; serviceTarget: string } {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '0'
    return { uid, serviceTarget: `gui/${uid}/${this.platformServiceName}` }
  }
}

function detectServicePlatform(): GatewayServicePlatform {
  if (process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32') {
    return process.platform
  }
  throw serviceError(
    GATEWAY_ERROR_CODES.GATEWAY_SERVICE_UNSUPPORTED,
    `Unsupported service platform: ${process.platform}`,
  )
}

function resolveLinuxServiceScope(
  platform: GatewayServicePlatform,
  configured?: GatewayLinuxServiceScope,
): GatewayLinuxServiceScope {
  if (configured) return configured
  return platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0
    ? 'system'
    : 'user'
}

function validateServiceOptions(options: {
  platform: GatewayServicePlatform
  dataRoot: string
  entrypoint: string
  nodeExecutable: string
  host: string
  port: number
  environment: string
  profile?: string
  gatewayTokenFile?: string
  systemdServiceUser?: GatewaySystemdServiceUser
}): void {
  if (!options.dataRoot || !options.nodeExecutable) {
    throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Service paths must be non-empty')
  }
  for (const [name, value] of [
    ['dataRoot', options.dataRoot],
    ['entrypoint', options.entrypoint],
    ['nodeExecutable', options.nodeExecutable],
    ['host', options.host],
    ...(options.gatewayTokenFile ? [['gatewayTokenFile', options.gatewayTokenFile] as const] : []),
  ] as const) {
    if (CONTROL_CHARACTER_PATTERN.test(value)) {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, `${name} contains control characters`)
    }
  }
  if (!isLoopbackHost(options.host) && options.host !== '0.0.0.0') {
    throw serviceError(
      GATEWAY_ERROR_CODES.GATEWAY_HOST_FORBIDDEN,
      `Gateway service host must be loopback or 0.0.0.0: ${options.host}`,
    )
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Service port must be an integer from 1 to 65535')
  }
  if (options.environment !== 'production' && options.environment !== 'development') {
    throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Service environment is invalid')
  }
  if (options.profile !== undefined && (!options.profile || !PROFILE_PATTERN.test(options.profile))) {
    throw serviceError(
      GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID,
      'Service profile may contain only letters, numbers, underscore and hyphen',
    )
  }
  if (options.systemdServiceUser) {
    const { username, uid, gid, homeDir } = options.systemdServiceUser
    if (!/^[A-Za-z_][A-Za-z0-9_-]*\$?$/.test(username)) {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Systemd service username is invalid')
    }
    if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Systemd service UID/GID is invalid')
    }
    if (!path.isAbsolute(homeDir) || CONTROL_CHARACTER_PATTERN.test(homeDir)) {
      throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Systemd service home directory is invalid')
    }
  }
  if (!['darwin', 'linux', 'win32'].includes(options.platform)) {
    throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_UNSUPPORTED, 'Unsupported service platform')
  }
}

/** 统一公开逻辑名称，系统标识与文件名保持各平台原有规则，避免迁移已有服务。 */
function resolveServiceNames(
  platform: GatewayServicePlatform,
  profile?: string,
): { serviceName: string; platformServiceName: string; label: string; fileStem: string } {
  const serviceName = `keiko-gateway${profile ? `-${profile}` : ''}`
  const label = `ai.keiko.gateway${profile ? `.${profile}` : ''}`
  return {
    serviceName,
    platformServiceName: platform === 'darwin'
      ? label
      : platform === 'win32'
        ? `Keiko Gateway${profile ? ` (${profile})` : ''}`
        : `${serviceName}.service`,
    label,
    fileStem: serviceName,
  }
}

function resolveDefinitionPath(
  platform: GatewayServicePlatform,
  homeDir: string,
  dataRoot: string,
  names: { platformServiceName: string; label: string; fileStem: string },
  linuxServiceScope: GatewayLinuxServiceScope,
  systemdUnitDir?: string,
): string {
  if (platform === 'linux') {
    return linuxServiceScope === 'system'
      ? path.join(path.resolve(systemdUnitDir ?? '/etc/systemd/system'), names.platformServiceName)
      : path.join(homeDir, '.config', 'systemd', 'user', names.platformServiceName)
  }
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'LaunchAgents', `${names.label}.plist`)
  return path.join(dataRoot, 'runtime', `${names.fileStem}.json`)
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1'
}

function resolveExecutablePath(value: string, platform: GatewayServicePlatform): string {
  // 跨平台确定性测试可能在非 Windows 主机上渲染 Windows 路径；保留其盘符语义。
  if (platform === 'win32' && /^[A-Za-z]:[\\/]/.test(value)) return path.win32.normalize(value)
  return path.resolve(value)
}

function isGatewayState(value: unknown): value is GatewayState {
  return value === 'starting' || value === 'ready' || value === 'draining' || value === 'stopped' || value === 'failed'
}

async function defaultCommandRunner(command: string, args: readonly string[]): Promise<GatewayServiceCommandResult> {
  // 单次平台状态查询有界；不对系统自身负责计时的停启命令套用查询超时。
  const query = command === 'powershell.exe' || command === 'plutil' || command === 'launchctl' && args[0] === 'print' ||
    command === 'systemctl' && ['show', 'is-active'].includes(args[args[0] === '--user' ? 1 : 0] ?? '')
  try {
    const result = await execFileAsync(command, [...args], {
      encoding: 'buffer', windowsHide: true, timeout: query ? SERVICE_QUERY_TIMEOUT_MS : undefined,
    })
    const [stdout, stderr] = await Promise.all([decodeCommandOutput(result.stdout), decodeCommandOutput(result.stderr)])
    return { exitCode: 0, stdout, stderr }
  } catch (error: any) {
    return {
      exitCode: typeof error?.code === 'number' ? error.code : 1,
      stdout: await decodeCommandOutput(error?.stdout),
      stderr: query && error?.killed
        ? `Gateway service query timed out after ${SERVICE_QUERY_TIMEOUT_MS / 1_000} seconds`
        : await decodeCommandOutput(error?.stderr) || String(error?.message ?? ''),
    }
  }
}

/** 保留 UTF-16LE 任务 XML 和 UTF-8；Windows 本地化输出按 PowerShell 的当前控制台代码页转码。 */
async function decodeCommandOutput(output: Buffer | string | undefined): Promise<string> {
  if (!Buffer.isBuffer(output)) return output ?? ''
  const utf16 = (output[0] === 0xff && output[1] === 0xfe) || (output[0] === 0x3c && output[1] === 0)
  if (utf16) return output.toString('utf16le').replace(/^\ufeff/, '')
  try { return new TextDecoder('utf-8', { fatal: true }).decode(output) }
  catch { /* 本地化 schtasks 文本可能使用 OEM 代码页，不能直接按 UTF-8 丢失原文。 */ }
  if (process.platform === 'win32') {
    const script = `$ErrorActionPreference = 'Stop'; $codePage = [Console]::OutputEncoding.CodePage; ` +
      `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; ` +
      `[Console]::Out.Write([Text.Encoding]::GetEncoding($codePage).GetString(` +
      `[Convert]::FromBase64String('${output.toString('base64')}')))`
    try {
      const decoded = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: SERVICE_QUERY_TIMEOUT_MS,
      })
      return decoded.stdout
    } catch { /* 转码失败保留命令输出，不覆盖原始操作错误。 */ }
  }
  return output.toString('utf8')
}

async function defaultGatewayProbe(
  url: string,
  init?: { headers?: Record<string, string> },
): Promise<GatewayProbeResponse> {
  return keikoFetch(url, { ...init, signal: AbortSignal.timeout(2_000) })
}

function serviceError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

/** 有界读取启动日志末尾；只读取本次请求后修改的普通文件，轮转、截断或缺失留待下一次查询。 */
function readStartupLogTail(filePath: string, startupRequestedAt: number): string {
  let descriptor: number | undefined
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs < startupRequestedAt) return ''
    descriptor = fs.openSync(filePath, 'r')
    const buffer = Buffer.alloc(Math.min(stat.size, 8_192))
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, stat.size - buffer.length)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return ''
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
  }
}

/** 将原操作和回滚的原因写入 message，确保文本及 JSON CLI 输出都保留具体失败信息。 */
function serviceRollbackError(action: 'installation' | 'startup', error: unknown, rollbackError: unknown): Error & { code: string } {
  const message = (value: unknown) => value instanceof Error ? value.message : String(value)
  return Object.assign(new AggregateError([error, rollbackError],
    `Gateway ${action} failed; restoring the previous service also failed\n` +
    `${action === 'installation' ? 'Installation' : 'Startup'} error: ${message(error)}\n` +
    `Rollback error: ${message(rollbackError)}`, { cause: error }), {
    code: GATEWAY_ERROR_CODES.GATEWAY_SERVICE_COMMAND_FAILED,
  })
}

/** 保留失败操作、参数与平台输出，区分任务注册、停止和启动失败；调用方不得传入凭据明文。 */
function commandError(command: string, result: GatewayServiceCommandResult, args: readonly string[] = []): Error & { code: string } {
  return serviceError(
    GATEWAY_ERROR_CODES.GATEWAY_SERVICE_COMMAND_FAILED,
    `${[command, ...args].join(' ')} failed with exit code ${result.exitCode}: ${result.stderr || result.stdout}`.trim(),
  )
}

/** PID 探测只把明确不存在视为退出；权限受限时仍视为存活，阻止过早替换资源。 */
function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw error
  }
}

/** launchCommand 可直接启动宿主程序，拒绝相对路径、控制字符与凭据明文参数。 */
function validateLaunchCommand(command: GatewayLaunchCommand): void {
  if (!command.executable ||
    (!path.isAbsolute(command.executable) && !path.win32.isAbsolute(command.executable)) ||
    CONTROL_CHARACTER_PATTERN.test(command.executable) || !Array.isArray(command.args) ||
    command.args.some((argument) => typeof argument !== 'string' || CONTROL_CHARACTER_PATTERN.test(argument) || argument === '--token' || argument.startsWith('--token='))) {
    throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Launch command must use an absolute executable path and safe arguments; use a token file')
  }
}

function systemdQuote(value: string): string {
  return `"${value.replace(/%/g, '%%').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}` + '"'
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function windowsQuote(value: string): string {
  if (!value || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw serviceError(GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID, 'Windows command argument is invalid')
  }
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`
}

function renderWindowsLauncher(options: Pick<GatewayInstalledConfiguration, 'dataRoot' | 'environment' | 'host' | 'port' |
  'ripgrepPath' | 'launchCommand'> & { gatewayTokenFile?: string }): string {
  return [
    '@echo off',
    `set "KEIKO_HOME=${windowsBatchValue(options.dataRoot)}"`,
    `set "KEIKO_ENV=${windowsBatchValue(options.environment)}"`,
    `set "HOST=${windowsBatchValue(options.host)}"`,
    `set "PORT=${windowsBatchValue(String(options.port))}"`,
    ...(options.ripgrepPath ? [`set "KEIKO_RG_PATH=${windowsBatchValue(options.ripgrepPath)}"`] : []),
    ...(options.gatewayTokenFile ? [`set "KEIKO_GATEWAY_TOKEN_FILE=${windowsBatchValue(options.gatewayTokenFile)}"`] : []),
    [options.launchCommand.executable, ...options.launchCommand.args].map(windowsQuote).join(' '),
    '',
  ].join('\r\n')
}

function windowsBatchValue(value: string): string {
  // set "NAME=value" safely keeps metacharacters inside the quoted assignment.
  return value.replace(/"/g, '""').replace(/%/g, '%%')
}
