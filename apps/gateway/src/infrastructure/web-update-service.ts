import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { isSea } from 'node:sea'
import type { ApplyKeikoUpdateInput, KeikoDesktopInstallation, KeikoUpdateActiveWorkSummary, KeikoUpdateStatus } from '@keiko/protocol/gateway'
import type { SystemSettingsService } from './system-settings-service.js'
import { GatewayServiceManager } from './service-manager/index.js'
import { discoverGatewayService } from './service-manager/discovery.js'
import { assertUpdatePath, changeUpdateOperation, isUpdateProcessAlive, readUpdateOperation, writeUpdateJson } from './web-update-state.js'
import { WebUpdateTask } from './web-update-task.js'
import { DISTRIBUTION_ENVIRONMENT_KEYS } from './web-update-worker.js'
import { updateError } from './update-error.js'
import { createServiceInstallationMaintenanceCheck, currentServiceInstallation, serviceReleaseDirectory } from './service-installation.js'
import { currentServiceBundle, verifyServiceBundleDirectory } from './service-bundle.js'
import { stageUpdateWorkerArtifact } from './update-worker-artifact.js'
import { currentDesktopBundle } from './desktop-bundle.js'
import { captureDesktopInstallation, desktopUpdateMaintenanceActive } from './desktop-update-state.js'
import { assertGatewayCommandPermission } from './gateway-command.js'

/** 在线更新与宿主执行生命周期的协同钩子；均由 KeikoApp 显式注入。 */
export interface WebUpdateLifecycleHooks {
  /** 采集当前进行中的会话、在途副作用工具、排队输入与阻断更新的后台 Job 摘要。 */
  inspectActiveWork?: () => Promise<KeikoUpdateActiveWorkSummary>
  /** 更新已通过硬阻断检查并关闭准入后触发，利用下载窗口执行安全检查点软排空。 */
  onDrainStart?: () => void
  /** 更新未触发停机即失败或回退并解除门禁时触发，原地恢复被软排空挂起的会话。 */
  onDrainRevert?: () => Promise<void> | void
  /** 重启预检预留与更新提交互斥，检查后须在同一同步段登记提交。 */
  isRestarting?: () => boolean
}

/** 宿主一次性更新协调；状态文件跨 Gateway 重启，实际安装继续由现有 CLI 承担。 */
export class WebUpdateService {
  private blocked = false
  private drainedForUpdate = false
  private timer?: ReturnType<typeof setInterval>
  private refreshing?: Promise<KeikoUpdateStatus>
  private submitting = false
  private readonly cleaned = new Set<string>()
  private readonly serviceMaintenanceActive = createServiceInstallationMaintenanceCheck()
  private supported = false

  constructor(private readonly dataRoot: string, private readonly currentVersion: string,
    private readonly settings: SystemSettingsService, private readonly assertIdle: () => Promise<void>,
    private readonly hooks?: WebUpdateLifecycleHooks) {
    try {
      const operation = readUpdateOperation(dataRoot)
      this.blocked = Boolean(operation && (operation.state === 'running' || operation.pendingSpawns.length ||
        operation.processes.some(isUpdateProcessAlive)))
    } catch { this.blocked = true }
  }

  /** 所有新任务和 HTTP 写入口共享本门禁；读取和收尾继续开放。 */
  isBlocked(): boolean { return this.blocked || this.serviceMaintenanceActive() || desktopUpdateMaintenanceActive(this.dataRoot) }

  /** 提交预检也占用维护入口，避免在关业务门禁前同时受理重启。 */
  isApplying(): boolean { return this.submitting || this.isBlocked() }

  /** ready 前恢复门禁，定时确认执行器收尾；关闭 Gateway 只停观察，不取消更新。 */
  async start(): Promise<void> {
    await this.status()
    this.timer = setInterval(() => { if (this.blocked) void this.status().catch(() => { this.blocked = true }) }, 2000)
    this.timer.unref()
  }

  /** Gateway 停机只停止观察，已经启动的独立系统任务继续运行。 */
  stop(): void { clearInterval(this.timer) }

  /** 同时核验操作记录、进程与系统临时任务；查询异常保持关闭准入。 */
  status(): Promise<KeikoUpdateStatus> {
    if (this.refreshing) return this.refreshing
    const request = this.readStatus().catch((error: unknown) => { this.blocked = true; throw error })
    this.refreshing = request
    void request.finally(() => { if (this.refreshing === request) this.refreshing = undefined }).catch(() => {})
    return request
  }

  /** 关闭准入后核对页面快照并固定目标；幂等重试返回原操作，不重新解析或改变已接受版本。 */
  async apply(idempotencyKey: string, input: ApplyKeikoUpdateInput): Promise<KeikoUpdateStatus> {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(idempotencyKey)) throw updateError('INVALID_ARGUMENTS', '必须提供有效的 Idempotency-Key。')
    if (this.hooks?.isRestarting?.()) throw updateError('GATEWAY_RESTART_BUSY', '服务正在重启，请稍后再试。')
    if (this.submitting) throw updateError('KEIKO_UPDATE_BUSY', '更新请求正在提交。')
    this.submitting = true
    try {
      const status = await this.status()
      if (status.operation?.idempotencyKey === idempotencyKey) return status
      if (status.active || this.blocked) throw updateError('KEIKO_UPDATE_BUSY', '上一次更新进程尚未完全退出。')
      if (!status.supported) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', status.reason ?? '请使用终端更新。')
      const { systemTask, desktopInstallation } = await this.assertSupported()
      this.blocked = true
      let stagedTask: WebUpdateTask | undefined
      try {
        await this.assertIdle()
        const settings = await this.settings.checkForUpdates()
        const currentSettings = this.settings.getSettings()
        if (settings.channel !== currentSettings.channel || settings.registry !== currentSettings.registry ||
            (input.targetVersion !== settings.latestVersion || input.channel !== settings.channel || input.registry !== settings.registry)) {
          throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '更新源、通道或版本已变化，请重新检查更新。')
        }
        // 只把服务端重新取得的候选传入执行器；页面副本只用于证明用户查看过相同身份。
        if (settings.status !== 'update_available' || !settings.candidate || JSON.stringify(input.candidate) !== JSON.stringify(settings.candidate)) {
          throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '可安装候选身份已变化或不是升级，请重新查看更新。')
        }
        const id = crypto.randomUUID()
        const task = new WebUpdateTask(this.dataRoot, id)
        stagedTask = task
        assertUpdatePath(task.directory, true)
        fs.mkdirSync(task.directory, { recursive: true, mode: 0o700 })
        fs.writeFileSync(path.join(task.directory, 'update.log'), '', { flag: 'wx', mode: 0o600 })
        const artifact = path.join(task.directory, 'artifact')
        const bundle = currentServiceBundle()
        if (!bundle) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '页面更新仅接受完整包安装。')
        if (desktopInstallation) {
          if (settings.candidate.manifest.kind !== 'desktop') throw updateError('KEIKO_UPDATE_TARGET_CHANGED', '桌面运行只能接受完整应用候选。')
          writeUpdateJson(path.join(task.directory, 'desktop-installation.json'), desktopInstallation)
        } else {
          const installation = currentServiceInstallation()
          if (!installation || !settings.candidate) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '完整服务安装归属不可确认。')
          verifyServiceBundleDirectory(bundle.root, installation.current.manifest)
          writeUpdateJson(path.join(task.directory, 'installation.json'), installation)
        }
        const { command, windowsLauncher } = await stageUpdateWorkerArtifact(bundle, artifact, desktopInstallation?.bundle.appVersion)
        // 系统任务具有独立环境；只传递 registry 所需的私有临时上下文，执行器读后立即删除。
        writeUpdateJson(path.join(task.directory, 'context.json'), Object.fromEntries(
          DISTRIBUTION_ENVIRONMENT_KEYS.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]),
        ))
        const startedAt = new Date().toISOString()
        changeUpdateOperation(this.dataRoot, () => ({
          version: 1, id, idempotencyKey, channel: settings.channel, registry: settings.registry,
          previousGatewayVersion: this.currentVersion, startedAt,
          targetVersion: settings.latestVersion,
          ...(settings.candidate ? { candidate: settings.candidate } : {}),
          state: 'running', processes: [], pendingSpawns: [], progress: [{ stage: 'preparing', startedAt }],
        }))
        // 更新操作已登记：在独立更新器下载与校验新包期间同步进入安全检查点软排空，最大化会话无缝恢复率。
        this.drainedForUpdate = true
        this.hooks?.onDrainStart?.()
        try {
          await task.start(command, windowsLauncher, systemTask)
        } catch (error) {
          // 启动命令超时也可能已经提交任务，保留操作供任务/进程状态核验，禁止盲目重试。
          changeUpdateOperation(this.dataRoot, (operation) => ({ ...operation!, error: {
            code: 'KEIKO_UPDATE_COMMAND_FAILED', message: '独立更新任务启动未确认：' + (error as Error).message.slice(-1500),
          } }))
        }
        return await this.readStatus()
      } catch (error) {
        // 尚未登记操作时可直接恢复；登记后由状态观察确认相关进程全部退出再放行。
        if (readUpdateOperation(this.dataRoot)?.idempotencyKey !== idempotencyKey) {
          this.blocked = false
          if (stagedTask) fs.rmSync(stagedTask.directory, { recursive: true, force: true })
          if (this.drainedForUpdate) {
            this.drainedForUpdate = false
            await Promise.resolve(this.hooks?.onDrainRevert?.()).catch(() => undefined)
          }
        }
        throw error
      }
    } finally { this.submitting = false }
  }

  private async readStatus(): Promise<KeikoUpdateStatus> {
    let operation = readUpdateOperation(this.dataRoot)
    if (operation) {
      const task = new WebUpdateTask(this.dataRoot, operation.id)
      const processesAlive = operation.processes.some(isUpdateProcessAlive)
      const taskAlive = await task.isActive()
      const starting = operation.state === 'running' && !operation.processes.length && Date.now() - Date.parse(operation.startedAt) < 30_000
      this.blocked = (this.submitting && this.blocked) || processesAlive || taskAlive || starting || operation.pendingSpawns.length > 0
      if (!this.blocked && operation.state === 'running') {
        const operationId = operation.id
        operation = changeUpdateOperation(this.dataRoot, (current) => {
          if (!current || current.id !== operationId) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
          if (current.state !== 'running') return current
          if (current.pendingSpawns.length || current.processes.some(isUpdateProcessAlive)) return current
          return { ...current, state: 'interrupted', finishedAt: new Date().toISOString(),
            error: { code: 'KEIKO_UPDATE_INTERRUPTED', message: current.error?.message ?? '更新进程已退出但没有最终结果，请检查实际版本和更新日志。' } }
        })
      }
      this.blocked ||= operation.processes.some(isUpdateProcessAlive) || operation.pendingSpawns.length > 0
      if (!this.blocked && operation.state === 'succeeded' && !this.cleaned.has(operation.id)) {
        const code = await task.completedExitCode()
        if (code !== undefined && code !== 0) {
          const id = operation.id
          operation = changeUpdateOperation(this.dataRoot, (current) => {
            if (!current || current.id !== id) throw updateError('KEIKO_UPDATE_STATE_INVALID', '更新操作已变化。')
            return { ...current, state: 'failed', error: { code: 'KEIKO_UPDATE_COMMAND_FAILED',
              message: `更新系统任务退出码为 ${code}；启动器未确认正常完成，请核对实际应用和进程树诊断。` } }
          })
        }
      }
      const desktopNeedsRecovery = operation.candidate?.manifest.kind === 'desktop' && operation.state !== 'succeeded'
      if (!this.blocked && !desktopNeedsRecovery && !this.cleaned.has(operation.id)) {
        try { await task.cleanup(); this.cleaned.add(operation.id) } catch { /* 任务不自动重试，保留定义及日志供后续清理。 */ }
      }
    } else this.blocked = this.submitting && this.blocked
    // 若更新在停机切换前失败或中断且本进程仍然存活，门禁解除后自动退出软排空并原地恢复被挂起会话。
    if (!this.isBlocked() && this.drainedForUpdate) {
      this.drainedForUpdate = false
      void Promise.resolve(this.hooks?.onDrainRevert?.()).catch(() => undefined)
    }
    let activeWork: KeikoUpdateActiveWorkSummary | undefined
    if (this.hooks?.inspectActiveWork) {
      try { activeWork = await this.hooks.inspectActiveWork() }
      catch { /* 活跃摘要采集失败不阻断更新状态查询。 */ }
    }
    try {
      if (!this.supported) { await this.assertSupported(); this.supported = true }
      return { supported: true, active: this.isBlocked(), operation, ...(activeWork ? { activeWork } : {}) }
    } catch (error) {
      const code = (error as { code?: string }).code
      return { supported: false, reason: code?.startsWith('KEIKO_') || code === 'GATEWAY_SERVICE_PERMISSION_REQUIRED'
        ? (error as Error).message : '无法确认安装权限或独立任务环境，请使用终端更新。', active: this.isBlocked(), operation,
        ...(activeWork ? { activeWork } : {}) }
    }
  }

  private async assertSupported(): Promise<{ systemTask: boolean; desktopInstallation?: KeikoDesktopInstallation }> {
    if (currentDesktopBundle()) {
      const desktopInstallation = await captureDesktopInstallation(this.dataRoot)
      await WebUpdateTask.assertAvailable()
      return { systemTask: false, desktopInstallation }
    }
    const bundle = currentServiceBundle()
    if (bundle) {
      const installation = currentServiceInstallation()
      if (!installation || path.resolve(installation.dataRoot ?? '') !== path.resolve(this.dataRoot) ||
          process.platform !== 'win32' && process.geteuid?.() === 0) {
        throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '页面更新需要原账号管理、数据根一致的完整服务安装。')
      }
      const root = serviceReleaseDirectory(installation.installDir, installation.current)
      const service = discoverGatewayService(this.dataRoot, { explicitDataRoot: true })
      const manager = new GatewayServiceManager({ dataRoot: this.dataRoot,
        linuxServiceScope: service.scope,
        launchCommand: { executable: process.execPath, args: [path.join(root, bundle.manifest.cli), 'gateway', 'run'] } })
      const configuration = await manager.readInstalledConfiguration()
      if (!configuration || (service.scope === 'system' ? configuration.runAsUser !== os.userInfo().username : Boolean(configuration.runAsUser)) ||
          !configuration.running || configuration.launchCommand.executable !== process.execPath ||
          configuration.launchCommand.args[0] !== path.join(root, bundle.manifest.cli) || path.resolve(configuration.dataRoot) !== path.resolve(this.dataRoot)) {
        throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '当前进程不是由原安装账号运行且归属一致的 Gateway 服务。')
      }
      if (service.scope === 'system') {
        await assertGatewayCommandPermission(process.execPath, [path.join(root, bundle.manifest.cli),
          'gateway', 'stop', '--data-root', this.dataRoot, '--scope', 'system'])
      }
      return { systemTask: await WebUpdateTask.needsSystemTask() }
    }
    // 旧 SEA 只读取新版发行信息；完整包不能交给旧原生安装器自动转换。
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', isSea()
      ? '旧版安装仅支持查询 OSS 新版信息；请按原方式停止并卸载旧程序及服务注册，再手动安装新版完整包。'
      : '普通 npm 或源码安装由用户显式停机并升级；页面不执行 npm 更新或转换安装来源。')
  }
}

