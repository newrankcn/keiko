import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { GatewayInstalledConfiguration, KeikoSelectedDistribution, KeikoServiceInstallation, KeikoServiceInstallTransaction } from '@keiko/protocol/gateway'
import { compareKeikoVersions, identifyKeikoDistributionSource } from '@keiko/protocol/gateway'
import { prepareServiceDistribution, assertSelectedDistribution } from './distribution-client.js'
import { prepareServiceInstallDirectory, prepareServiceCommandDirectory, assertServiceInstallation, assertServiceNotUninstalling, commitServiceRelease,
  readServiceInstallation, saveServiceInstallation, serviceCommandPath, serviceCommandText, serviceReleaseDirectory, switchServiceCommand } from './service-installation.js'
import { verifyServiceBundleDirectory, verifyServiceBundleLayout } from './service-bundle.js'
import { GatewayServiceManager } from './service-manager/index.js'
import { discoverGatewayService } from './service-manager/discovery.js'
import { GatewayRuntimeMetadataStore, isGatewayProcessAlive } from './gateway-runtime/index.js'
import { assertGatewayCommandPermission, runGatewayCommand } from './gateway-command.js'
import { updateProcessIdentity, isUpdateProcessAlive, readUpdateJson, writeUpdateJson, assertUpdatePath, reportUpdateStage } from './web-update-state.js'
import { changeUpdatePreferences } from './update-preferences.js'
import { acquireServiceOperationLock } from './service-operation-lock.js'
import { updateError } from './update-error.js'

/**
 * 新完整服务包的可恢复安装/更新事务；运行在 CLI/独立协调器中，不依赖待停止 Gateway 的内存。
 * 候选完全核验后才停旧服务；保留原运行和自启状态。运行候选后失败不猜测数据库可降级。
 * 旧候选未开库且服务、入口和安装记录仍为原状态时，允许重新选择候选。
 */
export async function applyServiceDistribution(candidate: KeikoSelectedDistribution, options: {
  installDir: string; binDir: string; dataRoot?: string; scope?: 'user' | 'system'; registerService?: boolean
  candidateRoot?: string; signal?: AbortSignal
}): Promise<KeikoServiceInstallation> {
  assertSelectedDistribution(candidate)
  if (candidate.manifest.kind !== 'service') throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '只能安装完整服务候选。')
  const installDir = path.resolve(options.installDir)
  const binDir = path.resolve(options.binDir)
  prepareServiceCommandDirectory(binDir)
  prepareServiceInstallDirectory(installDir)
  const journal = path.join(installDir, 'service-operation.json')
  const identity = updateProcessIdentity(process.pid)
  if (!identity) throw updateError('KEIKO_UPDATE_STATE_INVALID', '无法确定安装协调器的进程身份。')
  const release = acquireServiceOperationLock(installDir)
  const inheritedOperationRoot = process.env.KEIKO_SERVICE_OPERATION_ROOT
  process.env.KEIKO_SERVICE_OPERATION_ROOT = installDir
  let downloaded: Awaited<ReturnType<typeof prepareServiceDistribution>> | undefined
  let transaction: KeikoServiceInstallTransaction | undefined
  try {
    assertServiceNotUninstalling(installDir)
    let pending = readUpdateJson(journal) as KeikoServiceInstallTransaction | undefined
    if (pending && !['succeeded'].includes(pending.stage)) {
      assertTransaction(pending, installDir)
      if (isUpdateProcessAlive(pending.coordinator)) throw updateError('KEIKO_UPDATE_BUSY', '原安装协调器仍在运行。')
      if (pending.candidate.manifestSha256 !== candidate.manifestSha256 || pending.candidate.source !== candidate.source) {
        await assertPendingCanBeReplaced(pending)
        pending = undefined
      }
    }
    if (pending && pending.stage !== 'succeeded') {
      transaction = { ...pending, coordinator: identity }
    } else {
      const previous = readServiceInstallation(installDir)
      if (previous && compareKeikoVersions(candidate.manifest.serviceVersion, previous.current.manifest.serviceVersion) < 0) {
        throw updateError('KEIKO_UPDATE_INVALID_VERSION', '拒绝降级当前完整服务安装。')
      }
      const dataRoot = previous?.dataRoot ?? options.dataRoot
      if (previous?.dataRoot && options.dataRoot && previous.dataRoot !== path.resolve(options.dataRoot)) {
        throw updateError('GATEWAY_SERVICE_CONFLICT', '请求的数据根与当前安装登记不一致。')
      }
      const service = dataRoot ? await snapshotService(path.resolve(dataRoot), options.scope) : undefined
      if (service) {
        if (!previous || !commandBelongsTo(service, serviceReleaseDirectory(installDir, previous.current))) {
          throw updateError('GATEWAY_SERVICE_CONFLICT', '已有服务属于其他安装；请先按旧方式停用并解除注册。')
        }
      }
      const next: KeikoServiceInstallation = { schemaVersion: 1, managedBy: 'keiko-service-install-v1', sourceType: 'oss-distribution',
        installDir, binDir, current: candidate, installedAt: new Date().toISOString(),
        ...(dataRoot ? { dataRoot: path.resolve(dataRoot) } : {}), runtimeVerified: false }
      assertServiceInstallation(next)
      assertStableCommand(next, previous)
      transaction = { schemaVersion: 1, id: crypto.randomUUID(), installDir, startedAt: new Date().toISOString(), stage: 'preparing',
        candidate, previous, next, service, coordinator: identity, candidateMayHaveOpenedData: false,
        registerService: !previous && Boolean(options.registerService), requestedDataRoot: next.dataRoot, requestedScope: options.scope }
    }
    writeUpdateJson(journal, transaction)
    const ownership = path.join(installDir, '.keiko-service-install-v1')
    if (!fs.existsSync(ownership)) fs.mkdirSync(ownership, { mode: 0o700 })
    const record = transaction.next
    const root = serviceReleaseDirectory(installDir, candidate)
    const verifiedRoots = new Set<string>()
    reportUpdateStage('installing')
    if (!fs.existsSync(root)) {
      if (options.candidateRoot) commitServiceRelease(options.candidateRoot, record)
      else {
        downloaded = await prepareServiceDistribution(candidate, installDir, transaction.previous ? 'update' : 'install', options.signal)
        commitServiceRelease(downloaded.root, record, { move: true })
      }
      verifiedRoots.add(root)
    } else {
      verifyServiceBundleLayout(root, verifyServiceBundleDirectory(root, candidate.manifest))
      verifiedRoots.add(root)
    }
    reportUpdateStage('staging')
    const stage = (value: KeikoServiceInstallTransaction['stage']) => {
      transaction!.stage = value
      transaction!.error = undefined
      writeUpdateJson(journal, transaction)
      const message = {
        preparing: '正在准备完整服务包', prepared: '服务包已核验', stopping: '正在停止原服务',
        switching: '正在切换服务定义与命令入口', starting: '正在启动 Gateway 并核验健康状态',
        committing: '正在提交安装记录', succeeded: '安装事务已提交，Gateway 可继续恢复历史任务', failed: '安装事务失败，恢复记录已保留',
      }[value]
      console.error(`Keiko: ${message}`)
    }
    const original = transaction.service
    const current = record.dataRoot
      ? await snapshotServiceForCandidate(record.dataRoot, transaction.requestedScope, root, verifiedRoots, false)
      : undefined
    if (current && !commandBelongsTo(current, root) && (!original || current.definitionHash !== original.definitionHash)) {
      throw updateError('GATEWAY_SERVICE_CONFLICT', '服务定义已被外部修改，保留事务等待人工核对。')
    }
    const desiredRunning = original?.running ?? transaction.registerService
    if (!['stopping', 'switching', 'starting', 'committing'].includes(transaction.stage) && !transaction.candidateMayHaveOpenedData) {
      if (original && Boolean(current?.running) !== original.running) throw updateError('GATEWAY_SERVICE_CONFLICT', '准备期间服务运行状态发生变化。')
      if (original && current && current.enabled !== original.enabled) throw updateError('GATEWAY_SERVICE_CONFLICT', '准备期间服务自启状态发生变化。')
    }
    const installArgs = ['gateway', 'install', '--force', '--no-start', '--data-root', record.dataRoot ?? '',
      ...(original ? ['--env', original.environment, '--host', original.host, '--port', String(original.port), '--token-file', original.gatewayTokenFile] : []),
      ...(original?.scope ?? transaction.requestedScope ? ['--scope', (original?.scope ?? transaction.requestedScope)!] : [])]
    // 页面任务没有认证终端；在停机前核对本次切换及可能恢复所需的全部固定命令策略。
    if (process.platform === 'linux' && process.geteuid?.() !== 0 && process.env.KEIKO_WEB_UPDATE_ID &&
        (original?.scope === 'system' || transaction.requestedScope === 'system')) {
      await invokeBundle(root, installArgs, true, true, verifiedRoots)
      if (original?.running) await invokeBundle(root, ['gateway', 'stop', '--data-root', original.dataRoot, '--scope', 'system'], true, true, verifiedRoots)
      if (desiredRunning && record.dataRoot) await invokeBundle(root, ['gateway', 'start', '--data-root', record.dataRoot, '--scope', 'system'], true, true, verifiedRoots)
      if (original) {
        await assertGatewayCommandPermission('/usr/bin/systemctl', [original.enabled ? 'enable' : 'disable', 'keiko-gateway.service'])
        if (transaction.previous) {
          const previousRoot = serviceReleaseDirectory(installDir, transaction.previous.current)
          await invokeBundle(previousRoot, installArgs, true, true, verifiedRoots)
          if (original.running) await invokeBundle(previousRoot, ['gateway', 'start', '--data-root', original.dataRoot, '--scope', 'system'], true, true, verifiedRoots)
        }
      }
    }
    if (['preparing', 'prepared', 'failed'].includes(transaction.stage)) stage('prepared')
    options.signal?.throwIfAborted()
    if (current?.running && !commandBelongsTo(current, root)) {
      reportUpdateStage('restarting')
      stage('stopping')
      const runtime = new GatewayRuntimeMetadataStore(path.join(current.dataRoot, 'runtime')).read()
      await serviceCommand(current, 'stop', root, verifiedRoots)
      if (runtime && isGatewayProcessAlive(runtime)) throw updateError('GATEWAY_SERVICE_CONFLICT', '原服务进程尚未确认退出，保留原定义。')
    }
    if (record.dataRoot) assertNoOtherRuntime(record.dataRoot, root, Boolean(current?.running && commandBelongsTo(current, root)))
    // 此后进入跨文件交接；用户中断保留意图，下次同候选调用按真实定义恢复。
    stage('switching')
    if (original || transaction.registerService) {
      if (!record.dataRoot) throw updateError('KEIKO_UPDATE_STATE_INVALID', '服务注册缺少明确数据根。')
      await invokeBundle(root, installArgs, original?.scope === 'system' || transaction.requestedScope === 'system', false, verifiedRoots)
      if (original) await setAutostart(record.dataRoot, original.scope, original.enabled, root)
    }
    switchServiceCommand(record, transaction.previous)
    if (desiredRunning && record.dataRoot) {
      transaction.candidateMayHaveOpenedData = true
      stage('starting')
      await invokeBundle(root, ['gateway', 'start', '--data-root', record.dataRoot,
        ...(original?.scope ?? transaction.requestedScope ? ['--scope', (original?.scope ?? transaction.requestedScope)!] : [])],
      original?.scope === 'system' || transaction.requestedScope === 'system', false, verifiedRoots)
      reportUpdateStage('verifying')
      // 切换与启动后由已核验候选包解析其自身生成的服务定义，避免旧协调器白名单误拒新版本托管字段。
      const after = await snapshotServiceForCandidate(record.dataRoot, original?.scope ?? transaction.requestedScope, root, verifiedRoots, true)
      const runtime = new GatewayRuntimeMetadataStore(path.join(record.dataRoot, 'runtime')).read()
      if (!after?.running || !commandBelongsTo(after, root) || !runtime || runtime.version !== candidate.manifest.serviceVersion ||
        !isGatewayProcessAlive(runtime)) throw updateError('GATEWAY_NOT_READY', '候选服务未确认健康、版本或归属。')
      record.runtimeVerified = true
    }
    if (original && !original.running && record.dataRoot &&
        (await snapshotServiceForCandidate(record.dataRoot, original.scope, root, verifiedRoots, true))?.running) {
      throw updateError('GATEWAY_SERVICE_CONFLICT', '原本停止的服务被启动，事务保持未完成。')
    }
    stage('committing')
    assertStableCommand(record, transaction.previous)
    saveServiceInstallation(record)
    const presetSource = identifyKeikoDistributionSource(candidate.source)
    if (record.dataRoot) changeUpdatePreferences(path.join(record.dataRoot, 'config/update.json'), (preferences) => ({
      version: 1,
      channel: preferences?.channel ?? candidate.channel,
      registry: candidate.source,
      ...(presetSource ? { source: presetSource } : {}),
      sourceType: 'oss-distribution',
    }))
    stage('succeeded')
    return record
  } catch (error) {
    if (transaction) {
      if (!transaction.candidateMayHaveOpenedData && ['stopping', 'switching'].includes(transaction.stage)) {
        try { await restoreBeforeCandidateStart(transaction) }
        catch (restoreError) {
          transaction.error = { code: 'KEIKO_UPDATE_COMMAND_FAILED', message: '安装失败且原状态恢复未完成；保留事务和版本目录，请先核对实际服务。' }
          writeUpdateJson(journal, transaction)
          throw new AggregateError([error, restoreError], transaction.error.message)
        }
      }
      // 候选可能执行过迁移时不自动启动旧版本；保留旧目录及完整恢复事实。
      transaction.error = { code: (error as { code?: string }).code ?? 'KEIKO_UPDATE_COMMAND_FAILED',
        message: transaction.candidateMayHaveOpenedData ? '候选运行后未完整提交；请恢复同一候选，回退旧程序前必须核对数据兼容性。' : '安装事务未完成；原版本及数据保留，可恢复同一固定候选。' }
      writeUpdateJson(journal, transaction)
    }
    throw error
  } finally {
    try { downloaded?.dispose(); release() }
    finally {
      if (inheritedOperationRoot === undefined) delete process.env.KEIKO_SERVICE_OPERATION_ROOT
      else process.env.KEIKO_SERVICE_OPERATION_ROOT = inheritedOperationRoot
    }
  }
}

/** 只放弃未开库且没有遗留切换结果的旧事务；调用方须已持有安装锁并确认旧协调器退出。 */
async function assertPendingCanBeReplaced(transaction: KeikoServiceInstallTransaction): Promise<void> {
  if (transaction.candidateMayHaveOpenedData !== false || !['preparing', 'prepared', 'failed'].includes(transaction.stage)) {
    throw updateError('KEIKO_UPDATE_BUSY', '原候选已进入切换或可能打开业务数据，请先恢复原候选；准备阶段失败且原状态完整时才允许更换版本。')
  }
  const installed = readServiceInstallation(transaction.installDir)
  if (JSON.stringify(installed) !== JSON.stringify(transaction.previous)) {
    throw updateError('GATEWAY_SERVICE_CONFLICT', '原事务的安装记录已变化，不能直接更换候选，请先恢复原事务。')
  }
  if (transaction.previous) assertStableCommand(transaction.previous)
  else {
    const command = serviceCommandPath(transaction.next)
    assertUpdatePath(command)
    if (fs.existsSync(command)) throw updateError('GATEWAY_SERVICE_CONFLICT', '原事务仍有命令入口，不能直接更换候选，请先恢复原事务。')
  }
  const original = transaction.service
  const current = transaction.next.dataRoot
    ? await snapshotService(transaction.next.dataRoot, original?.scope ?? transaction.requestedScope) : undefined
  if (Boolean(current) !== Boolean(original) || current &&
      (current.definitionHash !== original?.definitionHash || current.running !== original?.running || current.enabled !== original?.enabled)) {
    throw updateError('GATEWAY_SERVICE_CONFLICT', '原事务的服务定义或运行状态未恢复，不能直接更换候选，请先恢复原事务。')
  }
}

/** 候选尚未运行时只恢复已确认归属的原定义；不覆盖外部修改，不启动原本停止的服务。 */
async function restoreBeforeCandidateStart(transaction: KeikoServiceInstallTransaction): Promise<void> {
  const original = transaction.service
  const candidateRoot = serviceReleaseDirectory(transaction.installDir, transaction.candidate)
  if (original && transaction.previous) {
    const previousRoot = serviceReleaseDirectory(transaction.installDir, transaction.previous.current)
    verifyServiceBundleDirectory(previousRoot, transaction.previous.current.manifest)
    const current = await snapshotServiceForCandidate(original.dataRoot, original.scope, candidateRoot, undefined, false)
    if (current && current.definitionHash !== original.definitionHash && !commandBelongsTo(current, candidateRoot)) {
      throw updateError('GATEWAY_SERVICE_CONFLICT', '服务已被其他操作改写，拒绝回退覆盖。')
    }
    if (current?.running && commandBelongsTo(current, candidateRoot)) throw updateError('GATEWAY_SERVICE_CONFLICT', '候选进程仍在运行，无法证明可回退。')
    await invokeBundle(previousRoot, ['gateway', 'install', '--force', '--no-start', '--data-root', original.dataRoot,
      '--env', original.environment, '--host', original.host, '--port', String(original.port), '--token-file', original.gatewayTokenFile,
      ...(original.scope ? ['--scope', original.scope] : [])], original.scope === 'system')
    await setAutostart(original.dataRoot, original.scope, original.enabled, previousRoot)
    switchServiceCommand(transaction.previous, transaction.next)
    if (original.running) await invokeBundle(previousRoot, ['gateway', 'start', '--data-root', original.dataRoot,
      ...(original.scope ? ['--scope', original.scope] : [])], original.scope === 'system')
  } else if (!transaction.previous && transaction.registerService && transaction.next.dataRoot) {
    const current = await snapshotServiceForCandidate(transaction.next.dataRoot, transaction.requestedScope, candidateRoot, undefined, false)
    if (current) {
      if (!commandBelongsTo(current, candidateRoot) || current.running) throw updateError('GATEWAY_SERVICE_CONFLICT', '首次安装产生未知或存活服务，拒绝自动移除。')
      await invokeBundle(candidateRoot, ['gateway', 'uninstall', '--data-root', current.dataRoot,
        ...(current.scope ? ['--scope', current.scope] : [])], current.scope === 'system')
    }
    const command = serviceCommandPath(transaction.next)
    if (fs.existsSync(command)) { assertStableCommand(transaction.next); fs.unlinkSync(command) }
  }
  transaction.stage = 'failed'
}

function assertTransaction(value: KeikoServiceInstallTransaction, installDir: string): void {
  if (!value || value.schemaVersion !== 1 || value.installDir !== installDir || !/^[a-f0-9-]{36}$/.test(value.id) ||
    !['preparing', 'prepared', 'stopping', 'switching', 'starting', 'committing', 'succeeded', 'failed'].includes(value.stage) ||
    !value.coordinator || !Number.isSafeInteger(value.coordinator.pid) || !/^[a-f0-9]{64}$/.test(value.coordinator.fingerprint) ||
    typeof value.candidateMayHaveOpenedData !== 'boolean') {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '安装恢复记录无效。')
  }
  assertSelectedDistribution(value.candidate)
  assertServiceInstallation(value.next, installDir)
  if (value.previous) assertServiceInstallation(value.previous, installDir)
  if (value.next.current.manifestSha256 !== value.candidate.manifestSha256) throw updateError('KEIKO_UPDATE_STATE_INVALID', '恢复记录的候选身份不一致。')
}

function assertStableCommand(next: KeikoServiceInstallation, previous?: KeikoServiceInstallation): void {
  const file = serviceCommandPath(next)
  assertUpdatePath(file)
  if (!fs.existsSync(file)) {
    if (previous) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '稳定命令入口缺失。')
    return
  }
  const text = fs.readFileSync(file, 'utf8')
  if (text !== serviceCommandText(next) && (!previous || text !== serviceCommandText(previous))) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '稳定命令入口已被外部修改。')
  }
}

async function snapshotService(dataRoot: string, scope?: 'user' | 'system'): Promise<KeikoServiceInstallTransaction['service']> {
  const found = discoverGatewayService(dataRoot, { scope, explicitDataRoot: true })
  const manager = new GatewayServiceManager({ dataRoot, linuxServiceScope: found.scope,
    launchCommand: { executable: process.execPath, args: ['gateway', 'run'] } })
  const configuration = await manager.readInstalledConfiguration()
  return configuration ? { ...configuration, scope: found.scope, enabled: await manager.isEnabled() } : undefined
}

/**
 * 只读检查当前数据根对应的托管服务配置、自启与运行状态，供跨版本升级协调器委托候选包解析自身定义。
 * 不请求管理员权限，不修改磁盘或服务状态；仅接受 `--data-root`、Linux 可选 `--scope` 与 `--json`。
 */
export async function runServiceInspect(argv: readonly string[]): Promise<number> {
  let dataRoot: string | undefined
  let scope: 'user' | 'system' | undefined
  let json = false
  for (let index = 1; index < argv.length; index += 1) {
    const option = argv[index]
    if (option === '--json') {
      json = true
      continue
    }
    const value = argv[++index]
    if (!value || value.startsWith('--')) throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `Option ${option} requires a value`)
    if (option === '--data-root') {
      dataRoot = value
    } else if (option === '--scope' && process.platform === 'linux' && (value === 'user' || value === 'system')) {
      scope = value
    } else {
      throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', `Unknown or invalid __inspect-service option: ${option}`)
    }
  }
  if (!json || !dataRoot || !path.isAbsolute(dataRoot) || /[\u0000-\u001f\u007f]/.test(dataRoot)) {
    throw updateError('KEIKO_CLI_INVALID_ARGUMENTS', '__inspect-service requires --json and an absolute --data-root path')
  }
  const service = await snapshotService(path.resolve(dataRoot), scope)
  console.log(JSON.stringify({ ok: true, service: service ?? null }))
  return 0
}

/**
 * 读取服务定义与运行快照，解耦旧版协调器与新版本服务定义格式。
 * - `preferCandidate=true`（切换/启动后核验）：优先委托已核验候选包的 `__inspect-service` 解析，
 *   仅在候选包不支持该子命令时回退本地解析；候选包报告真实配置或归属错误时直接上抛。
 * - `preferCandidate=false`（恢复或回滚阶段）：先本地解析，若遇到新版本引入的未知托管字段（`GATEWAY_SERVICE_INVALID`），
 *   再委托已核验候选包复核；若候选包不支持该子命令则保留本地原始错误。
 */
export async function snapshotServiceForCandidate(
  dataRoot: string,
  scope: 'user' | 'system' | undefined,
  candidateRoot: string,
  verifiedRoots?: Set<string>,
  preferCandidate = false,
  dependencies?: {
    readLocal?: (dataRoot: string, scope?: 'user' | 'system') => Promise<KeikoServiceInstallTransaction['service']>
    readWithCandidate?: (
      root: string,
      dataRoot: string,
      scope: 'user' | 'system' | undefined,
      verifiedRoots?: Set<string>,
    ) => Promise<KeikoServiceInstallTransaction['service']>
  },
): Promise<KeikoServiceInstallTransaction['service']> {
  const readLocal = dependencies?.readLocal ?? snapshotService
  const readWithCandidate = dependencies?.readWithCandidate ?? inspectServiceWithBundle
  if (preferCandidate) {
    try {
      return await readWithCandidate(candidateRoot, dataRoot, scope, verifiedRoots)
    } catch (error) {
      if (isInspectCommandUnsupported(error)) return await readLocal(dataRoot, scope)
      throw error
    }
  }
  try {
    return await readLocal(dataRoot, scope)
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'GATEWAY_SERVICE_INVALID') throw error
    try {
      return await readWithCandidate(candidateRoot, dataRoot, scope, verifiedRoots)
    } catch (candidateError) {
      if (isInspectCommandUnsupported(candidateError)) throw error
      throw candidateError
    }
  }
}

/** 委托已核验候选包以非提权只读方式解析其自身支持的服务定义格式。 */
async function inspectServiceWithBundle(
  root: string,
  dataRoot: string,
  scope: 'user' | 'system' | undefined,
  verifiedRoots?: Set<string>,
): Promise<KeikoServiceInstallTransaction['service']> {
  const output = await invokeBundle(
    root,
    ['__inspect-service', '--data-root', dataRoot, ...(scope ? ['--scope', scope] : []), '--json'],
    false,
    false,
    verifiedRoots,
  )
  return parseInspectServiceResponse(output, dataRoot)
}

/** 严格校验候选包 `__inspect-service --json` 的输出结构与数据根归属，拒绝缺字段或跨目录响应。 */
export function parseInspectServiceResponse(
  output: string,
  expectedDataRoot: string,
): KeikoServiceInstallTransaction['service'] {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    throw updateError('GATEWAY_SERVICE_INVALID', '候选包返回的服务状态快照不是有效 JSON。')
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { ok?: unknown }).ok !== true || !('service' in parsed)) {
    throw updateError('GATEWAY_SERVICE_INVALID', '候选包返回的服务状态快照无效。')
  }
  const raw = (parsed as { service: unknown }).service
  if (raw === null) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw updateError('GATEWAY_SERVICE_INVALID', '候选包返回的服务状态快照结构无效。')
  }
  const value = raw as Record<string, unknown>
  const command = value.launchCommand as Record<string, unknown> | undefined
  const validScope = value.scope === undefined || value.scope === 'user' || value.scope === 'system'
  const optionalStrings = ['ripgrepPath', 'nativeDigest', 'runningVersion', 'runningExecutable', 'runAsUser'] as const
  if (
    typeof value.dataRoot !== 'string' ||
    !path.isAbsolute(value.dataRoot) ||
    path.resolve(value.dataRoot) !== path.resolve(expectedDataRoot) ||
    (value.environment !== 'production' && value.environment !== 'development') ||
    typeof value.host !== 'string' ||
    typeof value.port !== 'number' ||
    !Number.isInteger(value.port) ||
    value.port < 1 ||
    value.port > 65535 ||
    typeof value.gatewayTokenFile !== 'string' ||
    !path.isAbsolute(value.gatewayTokenFile) ||
    !command ||
    typeof command !== 'object' ||
    typeof command.executable !== 'string' ||
    !path.isAbsolute(command.executable) ||
    !Array.isArray(command.args) ||
    command.args.some((arg) => typeof arg !== 'string') ||
    typeof value.version !== 'string' ||
    typeof value.running !== 'boolean' ||
    typeof value.definitionHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.definitionHash) ||
    typeof value.enabled !== 'boolean' ||
    !validScope ||
    optionalStrings.some((key) => value[key] !== undefined && typeof value[key] !== 'string')
  ) {
    throw updateError('GATEWAY_SERVICE_INVALID', '候选包返回的服务状态快照字段不完整或数据根不匹配。')
  }
  return value as unknown as NonNullable<KeikoServiceInstallTransaction['service']>
}

function isInspectCommandUnsupported(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'KEIKO_CLI_INVALID_ARGUMENTS' &&
    error instanceof Error &&
    error.message.startsWith('Usage: keiko gateway')
}

function commandBelongsTo(configuration: GatewayInstalledConfiguration, root: string): boolean {
  return path.resolve(configuration.launchCommand.executable) === path.join(root, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node') &&
    configuration.launchCommand.args[0] === path.join(root, 'app/dist/cli.js')
}

function assertNoOtherRuntime(dataRoot: string, root: string, allowCandidate: boolean): void {
  const runtime = new GatewayRuntimeMetadataStore(path.join(dataRoot, 'runtime')).read()
  if (runtime && isGatewayProcessAlive(runtime) && (!allowCandidate || path.resolve(runtime.executable) !== path.join(root, 'app/dist/cli.js'))) {
    throw updateError('GATEWAY_SERVICE_CONFLICT', '业务数据根仍有存活实例，禁止切换安装。')
  }
}

async function invokeBundle(root: string, args: string[], privileged: boolean, permissionOnly = false, verifiedRoots?: Set<string>): Promise<string> {
  if (!permissionOnly && !verifiedRoots?.has(root)) {
    verifyServiceBundleDirectory(root)
    verifiedRoots?.add(root)
  }
  const node = path.join(root, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node')
  const command = [path.join(root, 'app/dist/cli.js'), ...args]
  if (permissionOnly) {
    await assertGatewayCommandPermission(node, command)
    return ''
  }
  return await runGatewayCommand(node, command, privileged && process.platform === 'linux' && process.geteuid?.() !== 0)
}

async function serviceCommand(configuration: NonNullable<KeikoServiceInstallTransaction['service']>, action: 'stop', root: string, verifiedRoots?: Set<string>): Promise<void> {
  await invokeBundle(root, ['gateway', action, '--data-root', configuration.dataRoot, ...(configuration.scope ? ['--scope', configuration.scope] : [])], configuration.scope === 'system', false, verifiedRoots)
}

async function setAutostart(dataRoot: string, scope: 'user' | 'system' | undefined, enabled: boolean, root: string): Promise<void> {
  if (process.platform === 'linux' && scope === 'system' && process.geteuid?.() !== 0) {
    await runGatewayCommand('/usr/bin/systemctl', [enabled ? 'enable' : 'disable', 'keiko-gateway.service'], true)
    return
  }
  const manager = new GatewayServiceManager({ dataRoot, linuxServiceScope: scope,
    launchCommand: { executable: path.join(root, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node'), args: [path.join(root, 'app/dist/cli.js'), 'gateway', 'run'] } })
  await manager.setEnabled(enabled)
}
