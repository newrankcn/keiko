import type { SystemTelemetry } from './telemetry/service.js'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { assertToolSchemaSupported } from '@keiko/pi-runtime'
import { extensionBounded } from '@keiko/extension-runtime'
import { EXTENSION_TRUST_NOTICE, EXTENSION_HOST_LIMITS, activatesAtStartup, assertJsonValue, validateExtensionValue, canonicalJsonValue, isExtensionId, normalizeExtensionConfig, validateExtensionPackage, resolveExtensionEntry, validateExtensionSetting, validateExtensionSource, isClientExtensionEnabled, isHostExtensionEnabled, planExtensionServices,
  type ExtensionRecord, type ExtensionClientCatalog, type ExtensionClientCatalogEntry, type ExtensionInstallPreview, type ExtensionInstallRequest,
  type ExtensionListResponse, type ExtensionLogger, type ExtensionRemoveRequest, type ExtensionSetting, type ExtensionSettingsPatch, type ExtensionSettingsPatchResponse,
  type ExtensionCandidate, type ExtensionHostRestartRequest, type ExtensionHostOperation, type ExtensionHostOperationResponse, type ExtensionHostStatus,
} from '@keiko/protocol/extension/host'
import type { SqliteGlobalStore } from './database/sqlite-global-store.js'
import type { SettingsManager } from './settings-manager.js'
import type { StoragePaths } from './storage-path.js'
import { expandTilde } from './storage-path.js'
import { extensionError, extensionRelativePath, readExtensionArtifact } from './extension-artifacts.js'
import { ExtensionHostRuntime } from './extension-host-runtime.js'
import { prepareExtensionPackage } from './extension-package-tools.js'
import { readKeikoVersion } from './keiko-version.js'
import { describeLogError } from './file-logger.js'

/** 0.2.x 旧扩展目录兼容迁移遗留的完成标记文件名；0.3.x 不再写入并在启动或离线整理阶段自动清理。 */
export const LEGACY_EXTENSIONS_MIGRATION_MARKER = '.legacy-migrated-v1.json'

/** 在安装预检与候选应用时验证模型适配器能编译参数，不在每次发现时执行包代码。 */
function checkToolSchemas(pkg: ExtensionCandidate['package']): void {
  try { for (const tool of pkg.keiko.contributes?.tools ?? []) assertToolSchemaSupported(tool.parameters) }
  catch { throw extensionError('EXTENSION_MANIFEST_INVALID', '工具参数 Schema 无法编译') }
}

/** 安装控制事实和目标配置只在 Gateway；后台模块仅由共享宿主加载。 */
export class ExtensionManager {
  readonly runtime: ExtensionHostRuntime
  private readonly diagnostics = new Map<string, { code: string; message: string }>()
  private readonly activeSettings = new Map<string, ExtensionSetting>()
  private accepted = new Map<string, { setting: ExtensionSetting; candidate?: ExtensionCandidate }>()
  private closing = false
  private managementTail: Promise<unknown> = Promise.resolve()
  private hostState: ExtensionHostStatus['state'] = 'idle'
  private operation?: ExtensionHostOperation
  private readonly crashes: number[] = []
  private recoveryTimer?: ReturnType<typeof setTimeout>
  private faultWork?: Promise<void>
  private ownershipBlocked = false
  private legacyMarkerCleaned = false
  private blockers: ExtensionHostStatus['blockers'] = []
  constructor(private readonly paths: StoragePaths, private readonly settings: SettingsManager, private readonly facts: SqliteGlobalStore,
    private readonly logger: ExtensionLogger, telemetry?: SystemTelemetry) {
    this.runtime = new ExtensionHostRuntime(paths.runtimePath, logger, (ids, code) => this.hostFault(ids, code), telemetry)
  }
  private lock<T>(work: () => Promise<T> | T): Promise<T> {
    const operation = this.managementTail.then(work)
    this.managementTail = operation.catch(() => undefined)
    return operation
  }
  private records(): ExtensionRecord[] { return this.facts.listExtensions() }
  private record(id: string): ExtensionRecord | undefined { this.assertId(id); return this.records().find((record) => record.extensionId === id) }
  private assertId(id: string): void { if (!isExtensionId(id)) throw extensionError('INVALID_ARGUMENTS', '扩展 ID 无效') }
  private packageDirectory(id: string, version: string, digest: string): string { return path.join(this.paths.extensionsPath, encodeURIComponent(id), 'packages', version, digest) }
  private dataDirectory(id: string): string { return path.join(this.paths.extensionsPath, encodeURIComponent(id), 'data') }
  /** 预检和提交固定同一内容摘要；安装只登记产物，同 ID 保留配置和数据。 */
  install(request: ExtensionInstallRequest): Promise<ExtensionInstallPreview> {
    return this.lock(async () => {
      this.assertManagementAvailable()
      if (request.extensionId !== undefined) this.assertId(request.extensionId)
      validateExtensionSource(request.source)
      if (request.dryRun !== undefined && typeof request.dryRun !== 'boolean' || request.expectedDigest !== undefined && typeof request.expectedDigest !== 'string' || request.expectedRevision !== undefined && typeof request.expectedRevision !== 'string') throw extensionError('INVALID_ARGUMENTS')
      if (request.expectedRevision !== undefined) this.assertRevision(request.expectedRevision)
      const prepared = await prepareExtensionPackage(request.source.kind === 'local' ? { ...request.source, path: expandTilde(request.source.path) } : request.source, this.paths.cachePath)
      try {
      const snapshot = prepared.snapshot
      checkToolSchemas(snapshot.package)
      const id = snapshot.packageName
      if (request.extensionId !== undefined && request.extensionId !== id) throw extensionError('EXTENSION_MANIFEST_INVALID')
      const current = this.record(id)
      if (current?.operation) throw extensionError('EXTENSION_IN_USE')
      const dataDirectory = this.dataDirectory(id)
      if (fs.existsSync(dataDirectory)) {
        const stat = fs.lstatSync(dataDirectory)
        if (!stat.isDirectory() || stat.isSymbolicLink() || (!current && fs.readdirSync(dataDirectory).length)) {
          throw extensionError('STORAGE_CONSISTENCY_ERROR', '扩展数据目录类型或归属无法确认')
        }
      }
      const preview: ExtensionInstallPreview = { extensionId: id, candidate: { packageName: snapshot.packageName, digest: snapshot.digest, package: snapshot.package },
        installed: Boolean(current?.installed.length), installation: snapshot.installation }
      if (request.expectedDigest !== undefined && request.expectedDigest !== snapshot.digest) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
      const previousVersion = current?.installed.find((item) => item.version === snapshot.package.version && item.installation.source.kind === 'registry')
      if (snapshot.installation.source.kind === 'registry' && previousVersion && previousVersion.installation.packageIntegrity !== snapshot.installation.packageIntegrity) throw extensionError('EXTENSION_INTEGRITY_MISMATCH', 'registry 已发布版本内容发生变化')
      if (request.dryRun) return preview
      if (!request.expectedDigest) throw extensionError('INVALID_ARGUMENTS', '提交安装必须携带预检摘要 expectedDigest')
      const record: ExtensionRecord = current ?? { extensionId: id, version: null, approvedDigests: [], installed: [] }
      const destination = this.packageDirectory(id, snapshot.package.version, snapshot.digest)
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
      if (fs.existsSync(destination)) {
        if (readExtensionArtifact(destination, id, undefined, { installed: true }).digest !== snapshot.digest) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
      } else {
        const temporary = `${destination}.tmp.${crypto.randomUUID()}`
        try {
          fs.mkdirSync(temporary, { recursive: true, mode: 0o700 })
          for (const [name, file] of snapshot.files) {
            const target = path.join(temporary, name)
            fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
            const fd = fs.openSync(target, 'wx', file.executable ? 0o700 : 0o600)
            try { fs.writeFileSync(fd, file.content); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
          }
          if (process.platform !== 'win32') {
            const directories = new Set([temporary, ...[...snapshot.files.keys()].map((name) => path.dirname(path.join(temporary, name)))])
            for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
              const fd = fs.openSync(directory, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
            }
          }
          fs.renameSync(temporary, destination)
          if (process.platform !== 'win32') { const fd = fs.openSync(path.dirname(destination), 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
        } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
      }
      // 同版本使用最后一次确认安装的摘要；旧产物继续服务原活动实例和已固定的资源地址。
      record.installed = record.installed.filter((item) => item.digest !== snapshot.digest)
      record.installed.push({ version: snapshot.package.version, digest: snapshot.digest, packageName: snapshot.packageName, package: snapshot.package, publicFiles: snapshot.publicFiles, installation: snapshot.installation })
      record.version = snapshot.package.version
      if (!record.approvedDigests.includes(snapshot.digest)) record.approvedDigests.push(snapshot.digest)
      this.facts.saveExtension(record)
      // 安装只登记版本，不自动写配置、启用或切换活动实例。
      return preview
      } finally { prepared.dispose() }
    })
  }

  /** 离线入口同样先核验遗留宿主，不因 Gateway 已退出就删除仍被旧进程使用的来源。 */
  async reconcileManagement(): Promise<void> {
    await this.runtime.process.reconcile()
    if (!this.legacyMarkerCleaned) {
      this.cleanupLegacyMigrationMarker()
      this.legacyMarkerCleaned = true
    }
    for (const record of this.records()) {
      if (record.operation) this.finishRemoval(record)
    }
  }

  /** 清理 0.2.x 遗留的迁移完成标记文件；仅删除常规文件，避免误删符号链接或异常目录。 */
  private cleanupLegacyMigrationMarker(): void {
    const markerPath = path.join(this.paths.extensionsPath, LEGACY_EXTENSIONS_MIGRATION_MARKER)
    try {
      const stat = fs.lstatSync(markerPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        this.logger.warn('extension.storage.legacy_marker.skipped', { path: markerPath, reason: 'not_regular_file' })
        return
      }
      fs.unlinkSync(markerPath)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return
      this.logger.warn('extension.storage.legacy_marker.cleanup_failed', { path: markerPath, error: describeLogError(cause) })
    }
  }
  /** 先静态预检并接受启动快照，后台加载由 start 触发；单扩展失败不阻止普通服务启动。 */
  async prepare(): Promise<void> {
    try { await this.reconcileManagement() }
    catch (cause) {
      if ((cause as { code?: string }).code !== 'EXTENSION_HOST_OWNERSHIP_UNVERIFIED') throw cause
      // 无法确认遗留宿主时只封闭扩展能力，HTTP 和无扩展任务仍可启动。
      this.logger.error('extension.host.ownership.failed', { error: describeLogError(cause) })
      this.ownershipBlocked = true
      this.blockers = [{ reason: 'EXTENSION_HOST_OWNERSHIP_UNVERIFIED' }]
    }
    this.accepted = this.capture(false)
    for (const [id, target] of this.accepted) if (isHostExtensionEnabled(target.setting) && target.candidate?.entryPath) {
      if (this.ownershipBlocked && target.candidate.entryPath) { this.diagnostics.set(id, { code: 'EXTENSION_HOST_OWNERSHIP_UNVERIFIED', message: '遗留扩展宿主身份无法核验' }); continue }
      this.runtime.enqueue(target.candidate)
      this.activeSettings.set(id, structuredClone(target.setting))
    }
    this.hostState = this.ownershipBlocked ? 'blocked' : this.activeSettings.size ? 'starting' : 'idle'
  }
  /** 目标一经预检应用便可等待事件，启动激活的结果单独反映在运行状态。 */
  async start(): Promise<void> {
    await this.runtime.start()
    if (this.hostState === 'starting') this.hostState = this.runtime.process.alive ? 'running' : 'idle'
  }
  /** 核验完整摘要并生成父进程候选；不创建业务连接，也不执行扩展代码。 */
  private resolve(id: string, setting: ExtensionSetting, digest?: string): ExtensionCandidate {
    validateExtensionSetting(setting)
    const record = this.record(id)
    if (!record) throw extensionError('EXTENSION_NOT_FOUND')
    if (record.operation) throw extensionError('EXTENSION_IN_USE')
    const installed = digest ? record.installed.find((item) => item.version === setting.version && item.digest === digest) : record.installed.findLast((item) => item.version === setting.version)
    if (!installed) throw extensionError('EXTENSION_VERSION_NOT_INSTALLED')
    if (!record.approvedDigests.includes(installed.digest)) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
    const directory = this.packageDirectory(id, installed.version, installed.digest)
    const snapshot = readExtensionArtifact(directory, id, undefined, { installed: true })
    if (snapshot.digest !== installed.digest) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
    checkToolSchemas(snapshot.package)
    const extensionDirectory = path.join(directory, 'node_modules', snapshot.package.name)
    const host = resolveExtensionEntry(snapshot.package, 'host')
    let values: ExtensionCandidate['configuration']['values']
    try { values = normalizeExtensionConfig(snapshot.package.keiko, setting.config, setting.configVersion) }
    catch (cause) {
      if ((cause as { code?: string })?.code === 'EXTENSION_CONFIG_INCOMPATIBLE' && cause instanceof Error) {
        throw extensionError('EXTENSION_CONFIG_INCOMPATIBLE', `${id}@${setting.version}：${cause.message}`)
      }
      throw cause
    }
    return { package: snapshot.package, extensionDirectory, approvedPermissions: installed.installation.approvedPermissions, dataDirectory: this.dataDirectory(id),
      ...(host ? { entryPath: path.join(extensionDirectory, extensionRelativePath(host)) } : {}),
      artifact: { kind: 'installed', digest: snapshot.digest },
      configuration: { schemaVersion: snapshot.package.keiko.contributes?.configuration?.schemaVersion ?? null, values },
      configFingerprint: setting.configurationRevision ? hash({ values, configurationRevision: setting.configurationRevision }) : hash(values),
      assertArtifact: () => { if (readExtensionArtifact(directory, id, undefined, { installed: true }).digest !== snapshot.digest) throw extensionError('EXTENSION_INTEGRITY_MISMATCH') },
      clientWrite: (callId, confirmed) => {
        const latest = this.record(id)
        if (!latest || latest.operation) throw extensionError('EXTENSION_IN_USE')
        if (!confirmed && latest.unknownClientWrites?.includes(callId)) throw extensionError('EXTENSION_CALL_CONFLICT')
        latest.unknownClientWrites = confirmed ? (latest.unknownClientWrites ?? []).filter((value) => value !== callId) : [...new Set([...(latest.unknownClientWrites ?? []), callId])]
        this.facts.saveExtension(latest)
      },
    }
  }
  /** 静态预检记录具体目标；严格检查失败仍保留阻塞插件和原始异常，不能在操作日志前丢失。 */
  private capture(strict: boolean, operation?: ExtensionHostOperation): Map<string, { setting: ExtensionSetting; candidate?: ExtensionCandidate }> {
    const targets = new Map<string, { setting: ExtensionSetting; candidate?: ExtensionCandidate }>()
    for (const [id, setting] of Object.entries(this.settings.loadSettings().extensions ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      if (!this.hostTarget(this.record(id), setting)) continue
      try {
        targets.set(id, { setting: structuredClone(setting), candidate: this.resolve(id, setting) })
      } catch (cause) {
        if (isHostExtensionEnabled(setting)) {
          const problem = diagnostic(cause)
          this.diagnostics.set(id, problem)
          this.logger.error('extension.preflight.failed', { extensionId: id, extensionVersion: setting.version,
            operationId: operation?.operationId ?? null, code: problem.code, error: describeLogError(cause) })
          if (strict) {
            this.blockers = [{ extensionId: id, reason: problem.code, message: problem.message }]
            throw Object.assign(cause instanceof Error ? cause : extensionError(problem.code), { operationId: operation?.operationId })
          }
        }
        targets.set(id, { setting: structuredClone(setting) })
      }
    }
    if (strict) {
      const packages = [...targets.values()].flatMap(({ candidate }) => candidate?.entryPath ? [candidate.package] : [])
      const { blocked } = planExtensionServices(packages, 'host')
      if (blocked.size) {
        // 先拒绝无法装配的目标，保留正在使用的宿主和工具引用。
        this.blockers = [...blocked].map(([extensionId, problem]) => ({ extensionId, reason: problem.code, message: problem.message }))
        const first = this.blockers[0]!
        throw extensionError('EXTENSION_CONFIG_INCOMPATIBLE', `${first.extensionId}：${first.message}`)
      }
    }
    return targets
  }
  /** Host 目标忽略纯 Client 包，避免客户端错误阻塞共享子进程。 */
  private hostTarget(record: ExtensionRecord | undefined, setting: ExtensionSetting | undefined): boolean {
    if (!setting || !isHostExtensionEnabled(setting)) return false
    const installed = record?.installed.findLast((item) => item.version === setting.version)
    return !installed || Boolean(resolveExtensionEntry(installed.package, 'host'))
  }

  /** 管理目录汇总已安装产物、目标设置与活动状态；运行前核验当前 Manifest 契约。 */
  list(): ExtensionListResponse {
    const settings = this.settings.loadSettings()
    const desired = settings.extensions ?? {}
    const records = new Map(this.records().map((record) => [record.extensionId, record]))
    const ids = [...new Set([...Object.keys(desired), ...[...records.values()].filter((record) => record.installed.length).map((record) => record.extensionId)])].sort()
    return { settingsRevision: this.settings.revision(), trustNotice: EXTENSION_TRUST_NOTICE, extensions: ids.map((id) => {
      const record = records.get(id), active = this.runtime.inspect(id), candidate = this.runtime.candidate(id)
      const setting = Object.hasOwn(desired, id) ? desired[id] : undefined
      const selected = record?.installed.findLast((item) => item.version === setting?.version)
      const installed = record?.installed.filter((item, index, items) => items.findLastIndex((other) => other.version === item.version) === index) ?? []
      const pkg = candidate?.package ?? (selected ?? installed.at(-1))?.package
      let problem = active?.diagnostic ?? this.diagnostics.get(id)
      if (!problem && pkg) { try { validateExtensionPackage(pkg, { keikoVersion: readKeikoVersion() }) } catch (cause) { problem = diagnostic(cause) } }
      const client = this.clientTarget(id, record, setting)
      const hostTarget = this.hostTarget(record, setting)
      const pendingChanges = hostTarget && setting
        ? !candidate || active?.status === 'disabled' || selected?.digest !== candidate.artifact.digest ||
          hash(hostConfigurationSetting(this.activeSettings.get(id))) !== hash(hostConfigurationSetting(setting))
        : Boolean(candidate)
      const hostStatus = active?.status ?? (hostTarget && problem ? 'blocked' : 'disabled')
      return { extensionId: id, version: record?.version ?? null, settings: setting, activeSettings: this.activeSettings.get(id), package: pkg,
        status: hostStatus, diagnostic: problem ?? client.diagnostic,
        hostStatus, hostDiagnostic: problem, hostTools: this.runtime.describeTools(id), clientStatus: client.status, clientDiagnostic: client.diagnostic,
        activationId: active?.activationId, generation: active?.generation,
        installed: installed.map(({ version, digest, packageName, package: pkg }) => ({ version, digest, packageName, package: pkg })),
        pendingChanges }
    }) }
  }
  /**
   * 普通配置和只写输入在一次提交中保存，不激活扩展；Host 变更须重启扩展生效。
   * 先保存无正文修订，再调用扩展保存函数；输入失败不回滚普通配置，取消后仍持锁等待物理退出。
   */
  patch(id: string, request: ExtensionSettingsPatch, signal?: AbortSignal): Promise<ExtensionSettingsPatchResponse> {
    const controller = new AbortController()
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
    const timer = setTimeout(() => controller.abort('timeout'), EXTENSION_HOST_LIMITS.callMs)
    const work = this.lock(async () => {
      if (combined.aborted) throw extensionError('EXTENSION_CALL_TIMEOUT')
      this.assertManagementAvailable(); this.assertRevision(request.expectedRevision)
      validateExtensionSetting(request.settings)
      const settings = { ...request.settings }
      delete settings.configurationRevision
      const previous = this.settings.loadSettings().extensions?.[id]?.configurationRevision
      if (previous) settings.configurationRevision = previous
      const record = this.record(id)
      const selected = record?.installed.findLast((item) => item.version === settings.version)
      if (!selected || record?.operation) throw extensionError(record?.operation ? 'EXTENSION_IN_USE' : 'EXTENSION_VERSION_NOT_INSTALLED')
      const inputs = request.inputs
      if (inputs !== undefined) {
        assertJsonValue(inputs)
        if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw extensionError('EXTENSION_CALL_INPUT_INVALID')
      }
      const hasInputs = inputs !== undefined && Object.keys(inputs).length > 0
      // 允许关闭已不兼容的历史安装；有启用目标或只写输入时仍核验完整产物。
      const candidate = isHostExtensionEnabled(settings) || isClientExtensionEnabled(settings) || hasInputs ? this.resolve(id, settings) : undefined
      if (candidate && isClientExtensionEnabled(settings) && resolveExtensionEntry(candidate.package, 'client')) {
        settings.client = { ...settings.client, artifactDigest: candidate.artifact.digest }
      } else if (settings.client) {
        settings.client = { enabled: settings.client.enabled }
        if (settings.client.enabled === undefined) delete settings.client
      }
      if (hasInputs) {
        const schema = candidate?.package.keiko.contributes?.configuration?.inputSchema
        if (!schema || !validateExtensionValue(schema, inputs)) throw extensionError('EXTENSION_CALL_INPUT_INVALID')
        settings.configurationRevision = crypto.randomUUID()
      }
      // 修订先落盘：即使文件写入结果未知，也保留待应用标记，不把旧连接误报为已使用新值。
      const settingsRevision = this.settings.replaceExtension(id, settings, request.expectedRevision)
      this.diagnostics.delete(id)
      if (hasInputs && candidate) {
        try { await this.runtime.configure(candidate, inputs, combined) }
        catch { throw extensionError('EXTENSION_CALL_OUTCOME_UNKNOWN', '普通配置已保存，凭据保存未确认；请重新载入配置后填写并保存') }
        finally { if (this.hostState === 'idle' && this.runtime.process.alive) this.hostState = 'running' }
      }
      const view = this.list().extensions.find((item) => item.extensionId === id)!
      return { settingsRevision, pendingChanges: view.pendingChanges }
    })
    return extensionBounded(work, EXTENSION_HOST_LIMITS.callMs, 'EXTENSION_CALL_OUTCOME_UNKNOWN')
      .finally(() => { clearTimeout(timer); controller.abort('finished') })
  }
  private desiredFingerprint(): string {
    const records = new Map(this.records().map((record) => [record.extensionId, record]))
    const extensions = Object.entries(this.settings.loadSettings().extensions ?? {}).sort(([a], [b]) => a.localeCompare(b)).flatMap(([extensionId, setting]) => {
      const record = records.get(extensionId)
      if (!this.hostTarget(record, setting)) return []
      const installed = record?.installed.findLast((item) => item.version === setting.version)
      let config = setting.config ?? {}
      try { if (installed) config = normalizeExtensionConfig(installed.package.keiko, config, setting.configVersion) } catch { /* 无效目标仍有稳定指纹，重启阶段会拒绝。 */ }
      return { extensionId, version: setting.version, digest: installed?.digest ?? null, config,
        ...(setting.configurationRevision ? { configurationRevision: setting.configurationRevision } : {}) }
    })
    return hash({ kind: 'restart', extensions })
  }
  private recoveryFingerprint(): string {
    return hash({ kind: 'recover', extensions: [...this.accepted].map(([extensionId, target]) => ({ extensionId, version: target.setting.version,
      digest: target.candidate?.artifact.digest ?? null, config: target.candidate?.configuration.values ?? target.setting.config ?? {},
      ...(target.setting.configurationRevision ? { configurationRevision: target.setting.configurationRevision } : {}) })) })
  }
  hostStatus(): ExtensionHostStatus {
    const list = this.list()
    // 按需启动后以监督器的实际进程状态显示宿主。管理操作仍保留自己的阶段。
    const state = (this.hostState === 'starting' && this.runtime.startupComplete) || this.hostState === 'idle' || this.hostState === 'running'
      ? this.runtime.process.alive ? 'running' : list.extensions.some((entry) => entry.hostStatus === 'activating') ? 'starting' : 'idle'
      : this.hostState
    return { state,
      ...(this.runtime.process.hostId ? { hostId: this.runtime.process.hostId } : {}), settingsRevision: list.settingsRevision,
      targetFingerprint: this.desiredFingerprint(), pendingChanges: list.extensions.some((entry) => entry.pendingChanges),
      recoveryCount: this.recentCrashes(), blockers: structuredClone(this.blockers), ...(this.operation ? { operation: structuredClone(this.operation) } : {}) }
  }
  /** 受理即记录来源和时间；新检查清除旧阻塞快照，状态轮询不产生重复日志。 */
  private beginOperation(kind: ExtensionHostOperation['kind'], fingerprint: string, extensions: string[], source: ExtensionHostOperation['source']): ExtensionHostOperation {
    const operation: ExtensionHostOperation = { operationId: crypto.randomUUID(), kind, source, startedAt: new Date().toISOString(),
      targetFingerprint: fingerprint, phase: 'preflight', extensions, results: [] }
    this.blockers = []
    this.operation = operation
    this.logger.info('extension.host.operation.accepted', { operationId: operation.operationId, kind, source, startedAt: operation.startedAt,
      hostId: this.runtime.process.hostId ?? null, extensions })
    return operation
  }
  /** 每次操作只记录一次结果；保留失败阶段和脱敏异常链，不枚举配置与调用正文。 */
  private logOperationResult(operation: ExtensionHostOperation, cause?: unknown): void {
    if (operation.finishedAt) return
    operation.finishedAt = new Date().toISOString()
    const level = operation.phase === 'committed' ? 'info' : operation.phase === 'blocked' ? 'warn' : 'error'
    this.logger[level]('extension.host.operation.finished', { operationId: operation.operationId, kind: operation.kind, source: operation.source,
      startedAt: operation.startedAt, finishedAt: operation.finishedAt, durationMs: Math.max(0, Date.parse(operation.finishedAt) - Date.parse(operation.startedAt)),
      hostId: this.runtime.process.hostId ?? null, phase: operation.phase, failedPhase: operation.failedPhase ?? null, reason: operation.reason ?? null, extensions: operation.extensions,
      ...(cause !== undefined ? { error: describeLogError(cause) } : {}),
      blockerCount: this.blockers.length, blockers: this.blockers.slice(0, 16).map((blocker) => ({
        extensionId: blocker.extensionId ?? null, reason: blocker.reason, kind: blocker.kind ?? null, message: blocker.message ?? null,
        agentId: blocker.agentId ?? null, runId: blocker.runId ?? null, callId: blocker.callId ?? null, references: blocker.references ?? null,
      })), results: operation.results.map((result) => ({ ...result, reason: result.reason ?? null })) })
  }
  /** 统一重启共享宿主并按最新已保存配置重建全部 Host 扩展；202 只表示受理，运行中其他管理写入排队。 */
  restart(request: ExtensionHostRestartRequest, source: ExtensionHostOperation['source'] = 'api'): Promise<ExtensionHostOperationResponse> {
    return this.lock(() => {
      this.assertManagementAvailable(); this.assertRevision(request.expectedRevision)
      if (!this.runtime.startupComplete) throw extensionError('EXTENSION_STARTING')
      const expected = this.desiredFingerprint()
      if (request.expectedTargetFingerprint !== expected) throw extensionError('CONFIG_REVISION_CONFLICT', '扩展目标已变化，请重新读取宿主状态')
      if (this.recoveryTimer) { clearTimeout(this.recoveryTimer); this.recoveryTimer = undefined }
      const operation = this.beginOperation('restart', expected, Object.keys(this.settings.loadSettings().extensions ?? {}), source)
      let targets: typeof this.accepted
      try { targets = this.capture(true, operation) }
      catch (cause) {
        operation.failedPhase = operation.phase; operation.phase = 'blocked'; operation.reason = diagnostic(cause).code
        this.logOperationResult(operation, cause)
        throw Object.assign(cause instanceof Error ? cause : extensionError(operation.reason), { operationId: operation.operationId })
      }
      const work = this.lock(() => this.execute(targets, operation, request.expectedRevision))
      void work.catch((cause: unknown) => { operation.failedPhase = operation.phase; operation.phase = 'failed'; operation.reason = diagnostic(cause).code; this.logOperationResult(operation, cause) })
      return { operation: structuredClone(operation) }
    })
  }
  hostOperation(operationId: string): ExtensionHostOperation {
    if (!this.operation || this.operation.operationId !== operationId) throw extensionError('EXTENSION_NOT_FOUND')
    return structuredClone(this.operation)
  }
  private async execute(targets: Map<string, { setting: ExtensionSetting; candidate?: ExtensionCandidate }>, operation: ExtensionHostOperation, revision: string): Promise<void> {
    const views = this.list().extensions
    const changed = views.filter((view) => view.pendingChanges).map((view) => view.extensionId)
    const affected = [...new Set([...views.filter((view) => this.runtime.candidate(view.extensionId)?.entryPath).map((view) => view.extensionId), ...changed])]
    operation.extensions = affected
    this.runtime.beginDrain()
    let stopping = false
    let failure: unknown
    try {
      this.assertOpen()
      await this.reconcileOwnership()
      operation.phase = 'draining'; await this.runtime.drainCalls(affected)
      this.assertRevision(revision); this.assertOpen()
      for (const target of targets.values()) if (isHostExtensionEnabled(target.setting)) target.candidate?.assertArtifact()
      this.accepted = targets
      this.blockers = []
      stopping = true; operation.phase = 'stopping'; this.hostState = 'stopping'; await this.runtime.stopHost()
      this.runtime.initializationFailures.clear()
      operation.phase = 'activating'
      await this.activateTargets(targets)
      this.finishOperation(operation)
    } catch (cause) {
      failure = cause; operation.failedPhase = operation.phase
      operation.phase = stopping ? 'failed' : 'blocked'; operation.reason = diagnostic(cause).code
      if (operation.reason === 'EXTENSION_IN_USE' && !this.blockers.length) this.blockers = affected.flatMap((id) => this.runtime.referenceBlockers(id))
      if (!this.blockers.length) this.blockers = [{ reason: operation.reason }]
      if (stopping) this.hostState = 'failed'
    } finally { this.runtime.cancelDrain(); this.logOperationResult(operation, failure) }
  }
  private async activateTargets(targets: Map<string, { setting: ExtensionSetting; candidate?: ExtensionCandidate }>, excluded = new Set<string>()): Promise<void> {
    for (const id of new Set([...this.activeSettings.keys(), ...targets.keys(), ...this.records().map((record) => record.extensionId)])) {
      const target = targets.get(id)
      if (this.runtime.hasReferences(id)) { excluded.add(id); this.blockers.push(...this.runtime.referenceBlockers(id)); this.runtime.block(id, 'EXTENSION_IN_USE'); continue }
      this.runtime.remove(id)
      this.activeSettings.delete(id)
      if (target && isHostExtensionEnabled(target.setting) && target.candidate?.entryPath && !excluded.has(id)) {
        this.runtime.enqueue(target.candidate)
        this.activeSettings.set(id, structuredClone(target.setting))
        this.diagnostics.delete(id)
      } else if (excluded.has(id)) {
        this.diagnostics.set(id, { code: 'EXTENSION_UNAVAILABLE', message: '本轮自动恢复已跳过该扩展' })
      }
    }
    this.runtime.cancelDrain()
    await this.runtime.start()
    this.hostState = this.runtime.process.alive ? 'running' : 'idle'
  }
  private finishOperation(operation: ExtensionHostOperation): void {
    operation.results = this.list().extensions.map((view) => ({ extensionId: view.extensionId, status: view.status, ...(view.diagnostic ? { reason: view.diagnostic.code } : {}) }))
    const failed = [...this.accepted].some(([id, target]) => {
      if (!isHostExtensionEnabled(target.setting)) return false
      const status = this.runtime.state(id)
      if (!status || ['disabled', 'blocked', 'failed'].includes(status) || !target.candidate) return true
      return activatesAtStartup(target.candidate.package.keiko, 'host') && status !== 'active'
    })
    if (failed) operation.failedPhase = operation.phase
    operation.phase = failed ? 'failed' : 'committed'
    if (failed) operation.reason = 'EXTENSION_ACTIVATION_FAILED'
  }
  private hostFault(ids: string[], code: string): void {
    if (this.closing) return
    this.logger.error('extension.host.fault', { hostId: this.runtime.process.hostId ?? null, reason: code, extensions: ids })
    this.hostState = 'failed'
    const recoverable = ['EXTENSION_HOST_EXITED', 'EXTENSION_HOST_DISCONNECTED', 'EXTENSION_HOST_UNRESPONSIVE'].includes(code)
    if (recoverable) this.crashes.push(Date.now())
    this.faultWork = this.lock(async () => {
      try {
        await this.runtime.stopHost()
        if (this.closing) return
        if (!recoverable || this.recentCrashes() >= 3) { this.hostState = recoverable ? 'failed' : 'blocked'; this.blockers = [{ reason: recoverable ? 'EXTENSION_HOST_CRASH_LIMIT' : code }]; return }
        this.hostState = 'recovering'
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = undefined
          if (this.closing) return
          const operation = this.beginOperation('recover', this.recoveryFingerprint(), [...this.accepted.keys()], 'automatic')
          void this.lock(() => this.recover(operation)).catch((cause: unknown) => {
            this.hostState = 'blocked'; operation.failedPhase = operation.phase; operation.phase = 'blocked'; operation.reason = diagnostic(cause).code; this.logOperationResult(operation, cause)
          })
        }, 1000)
        this.recoveryTimer.unref()
      } catch (cause) {
        this.hostState = 'blocked'; this.blockers = [{ reason: diagnostic(cause).code }]
        this.logger.error('extension.host.recovery.failed', { error: describeLogError(cause) })
      }
    })
    void this.faultWork.catch((cause: unknown) => { this.hostState = 'blocked'; this.logger.error('extension.host.recovery.failed', { error: describeLogError(cause) }) })
  }
  private async recover(operation: ExtensionHostOperation): Promise<void> {
    let failure: unknown
    try {
      this.assertOpen(); await this.reconcileOwnership(); await this.runtime.stopHost()
      const excluded = new Set<string>(), targets = new Map(this.accepted)
      for (const [id, target] of targets) if (isHostExtensionEnabled(target.setting) && target.candidate?.entryPath) {
        if (this.runtime.hasReferences(id) || this.runtime.initializationFailures.has(id)) {
          excluded.add(id)
          continue
        }
        try { targets.set(id, { setting: target.setting, candidate: this.resolve(id, target.setting, target.candidate.artifact.digest) }) }
        catch (cause) {
          excluded.add(id); this.diagnostics.set(id, diagnostic(cause))
          this.logger.error('extension.preflight.failed', { operationId: operation.operationId, extensionId: id,
            extensionVersion: target.setting.version, error: describeLogError(cause) })
        }
      }
      operation.phase = 'activating'; await this.activateTargets(targets, excluded)
      this.finishOperation(operation)
    } catch (cause) { failure = cause; operation.failedPhase = operation.phase; operation.phase = 'blocked'; operation.reason = diagnostic(cause).code; this.hostState = 'blocked'; this.blockers = [{ reason: operation.reason }] }
    finally { this.logOperationResult(operation, failure) }
  }
  private recentCrashes(): number { while (this.crashes[0] !== undefined && this.crashes[0] < Date.now() - 300000) this.crashes.shift(); return this.crashes.length }
  /** 已加载扩展先应用停用目标并确认旧进程退出；删除阶段仍持久化意图，失败可前进续做。 */
  remove(id: string, request: ExtensionRemoveRequest): Promise<void> {
    return this.lock(async () => {
      this.logger.info('extension.remove.started', { extensionId: id })
      this.assertManagementAvailable(); this.assertRevision(request.expectedRevision)
      const record = this.record(id)
      if (!record?.installed.length) throw extensionError('EXTENSION_NOT_FOUND')
      await this.reconcileOwnership()
      if (this.runtime.candidate(id)) {
        const setting = this.settings.loadSettings().extensions?.[id]
        if (setting) this.settings.replaceExtension(id, { ...setting, enabled: false }, request.expectedRevision)
        const operation = this.beginOperation('restart', this.desiredFingerprint(), [id], 'uninstall')
        try { await this.execute(this.capture(true, operation), operation, this.settings.revision()) }
        catch (cause) { operation.failedPhase = operation.phase; operation.phase = 'failed'; operation.reason = diagnostic(cause).code; this.logOperationResult(operation, cause); throw Object.assign(cause instanceof Error ? cause : extensionError(operation.reason), { operationId: operation.operationId }) }
        if (operation.phase !== 'committed') throw Object.assign(extensionError(operation.reason ?? 'EXTENSION_IN_USE'), { operationId: operation.operationId })
      }
      if (this.runtime.inUse(id)) throw extensionError('EXTENSION_IN_USE')
      const latest = this.record(id)!
      latest.operation = 'uninstall'; this.facts.saveExtension(latest); this.finishRemoval(latest)
      this.logger.info('extension.remove.finished', { extensionId: id })
    }).catch((cause: unknown) => {
      this.logger.error('extension.remove.failed', { extensionId: id, error: describeLogError(cause) })
      throw cause
    })
  }
  private finishRemoval(record: ExtensionRecord): void {
    this.settings.replaceExtension(record.extensionId, undefined, this.settings.revision())
    fs.rmSync(path.join(this.paths.extensionsPath, encodeURIComponent(record.extensionId), 'packages'), { recursive: true, force: true })
    // 空安装记录保留私有目录、密钥归属和未确认的受管业务写入事实。
    this.facts.saveExtension({ extensionId: record.extensionId, version: null, installed: [], approvedDigests: [],
      ...(record.unknownClientWrites?.length ? { unknownClientWrites: record.unknownClientWrites } : {}) })
    this.runtime.remove(record.extensionId)
    this.activeSettings.delete(record.extensionId); this.accepted.delete(record.extensionId); this.diagnostics.delete(record.extensionId)
  }
  private assertRevision(revision: string): void { if (revision !== this.settings.revision()) throw Object.assign(extensionError('CONFIG_REVISION_CONFLICT'), { settingsRevision: this.settings.revision() }) }
  /** 启动时隔离的所有权须重新核验；失败保留记录，不允许应用或删除绕过。 */
  private async reconcileOwnership(): Promise<void> {
    if (!this.ownershipBlocked) return
    await this.reconcileManagement()
    this.ownershipBlocked = false
    this.blockers = []
  }
  private assertManagementAvailable(): void {
    this.assertOpen()
    if (this.operation && !['committed', 'blocked', 'failed'].includes(this.operation.phase)) throw extensionError('EXTENSION_HOST_OPERATION_PENDING')
  }
  private assertOpen(): void { if (this.closing) throw extensionError('EXTENSION_DRAINING') }

  /** Client 目录只读取当前已确认产物与普通配置；Host 活动身份只用于同产物的调用桥。 */
  catalog(): ExtensionClientCatalog {
    const settings = this.settings.loadSettings()
    const records = new Map(this.records().map((record) => [record.extensionId, record]))
    return { keikoVersion: readKeikoVersion(), viewProtocolVersion: 'extension-client/3', settingsRevision: this.settings.revision(),
      extensions: Object.entries(settings.extensions ?? {}).flatMap(([id, setting]) => {
        const target = this.clientTarget(id, records.get(id), setting)
        return target.entry ? [target.entry] : []
      }) }
  }

  private clientTarget(id: string, record: ExtensionRecord | undefined, setting: ExtensionSetting | undefined): {
    status: 'disabled' | 'active' | 'blocked'
    diagnostic?: ReturnType<typeof diagnostic>
    entry?: ExtensionClientCatalogEntry
  } {
    if (!setting || !isClientExtensionEnabled(setting)) return { status: 'disabled' }
    try {
      const installed = record?.installed.find((item) => item.version === setting.version &&
        (!setting.client?.artifactDigest || item.digest === setting.client.artifactDigest))
      if (!record || !installed) throw extensionError('EXTENSION_VERSION_NOT_INSTALLED')
      if (record.operation) throw extensionError('EXTENSION_IN_USE')
      const pkg = installed.package
      validateExtensionPackage(pkg, { keikoVersion: readKeikoVersion() })
      const client = resolveExtensionEntry(pkg, 'client')
      if (!client) return { status: 'disabled' }
      const entryPath = `node_modules/${pkg.name}/${extensionRelativePath(client)}`
      if (!record.approvedDigests.includes(installed.digest) || !installed.publicFiles.includes(entryPath)) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
      const values = normalizeExtensionConfig(pkg.keiko, setting.config, setting.configVersion)
      const activationId = hash({ digest: installed.digest, values }).slice(0, 32)
      const host = this.runtime.inspect(id)
      const hostActivationId = host && ['registered', 'activating', 'active'].includes(host.status) &&
        this.runtime.candidate(id)?.artifact.digest === installed.digest ? host.activationId : undefined
      return { status: 'active', entry: { package: pkg, configuration: { schemaVersion: pkg.keiko.contributes?.configuration?.schemaVersion ?? null, values },
        hostActive: Boolean(hostActivationId && host?.status === 'active'), hostActivationId, resource: { access: 'public-static-v1', extensionId: id,
          activationId, generation: 0, artifact: { kind: 'installed', digest: installed.digest }, entryPath, publicFiles: installed.publicFiles,
          resourceBasePath: `v1/extension-assets/${encodeURIComponent(id)}/${installed.digest}/${activationId}/` } } }
    } catch (cause) { return { status: 'blocked', diagnostic: diagnostic(cause) } }
  }
  /** 静态资源只读不可变安装白名单，不交付后台入口或业务目录。 */
  asset(id: string, digest: string, relative: string): Buffer {
    const name = extensionRelativePath(relative), record = this.record(id)
    if (!record || record.operation) throw extensionError('EXTENSION_NOT_FOUND')
    const installed = record.installed.find((item) => item.digest === digest)
    if (!installed?.publicFiles.includes(name)) throw extensionError('EXTENSION_NOT_FOUND')
    const snapshot = readExtensionArtifact(this.packageDirectory(id, installed.version, digest), id, undefined, { installed: true })
    if (snapshot.digest !== digest) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
    const file = snapshot.files.get(name)
    if (!file || !snapshot.publicFiles.includes(name)) throw extensionError('EXTENSION_NOT_FOUND')
    return file.content
  }
  /** 同步禁止恢复和新工作，再与 Runtime 停机并行回收宿主，不能等待 Run 引用归零才杀进程。 */
  beginClose(): void {
    this.closing = true; this.runtime.beginClose()
    if (this.recoveryTimer) { clearTimeout(this.recoveryTimer); this.recoveryTimer = undefined }
  }
  async close(): Promise<void> {
    this.beginClose()
    await this.runtime.close()
    await this.managementTail
    await this.faultWork
  }
}
function hostConfigurationSetting(setting: ExtensionSetting | undefined): unknown {
  return setting ? { config: setting.config ?? {}, configVersion: setting.configVersion ?? null,
    configurationRevision: setting.configurationRevision ?? null } : null
}

function hash(value: unknown): string { return crypto.createHash('sha256').update(canonicalJsonValue(value)).digest('hex') }
/** 配置与版本校验仅保留可公开的规则诊断，其他异常仍只交付稳定错误码。 */
function diagnostic(cause: unknown): { code: string; message: string } {
  const code = (cause as { code?: string })?.code ?? 'EXTENSION_ACTIVATION_FAILED'
  return { code, message: ['EXTENSION_CONFIG_INCOMPATIBLE', 'API_VERSION_UNSUPPORTED', 'EXTENSION_MANIFEST_INVALID'].includes(code) && cause instanceof Error ? cause.message.slice(0, 8000) : code }
}
