import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSea } from 'node:sea'
import { getGatewayBaseUrl, isGatewayResponse } from '@keiko/protocol/gateway'
import type { GatewayLaunchCommand, GatewayRestartIdentity, GatewayRestartInput, GatewayRestartOperation,
  GatewayRestartStatus, GatewayRuntimeMetadata, GatewayStatusResponse, KeikoUpdateActiveWorkSummary,
  KeikoUpdateProcess } from '@keiko/protocol/gateway'
import { keikoFetch } from '@keiko/protocol/http'
import { PENDING_RESTORE_FILE, readPendingBackupRestore } from './backup/backup-apply.js'
import { redactSensitiveText } from './file-logger.js'
import { assertGatewayCommandPermission } from './gateway-command.js'
import { GatewayCredentialStore } from './gateway-credentials.js'
import { GatewayRuntimeMetadataStore } from './gateway-runtime/index.js'
import { currentServiceBundle } from './service-bundle.js'
import { currentServiceInstallation, hasPendingServiceMaintenance } from './service-installation.js'
import { GatewayServiceManager, type GatewayLinuxServiceScope } from './service-manager/index.js'
import { discoverGatewayService } from './service-manager/discovery.js'
import { acquireServiceOperationLock } from './service-operation-lock.js'
import { isServiceOperationOwner } from './service-operation-processes.js'
import { assertUpdatePath, isUpdateProcessAlive, readUpdateJson, updateProcessIdentity, writeUpdateJson } from './web-update-state.js'
import { WebUpdateTask } from './web-update-task.js'

const LAUNCH_WINDOW_MS = 60_000
const TERMINAL_RESTART = '请在服务所在设备执行 keiko gateway restart。'
const CHECK_SERVICE = '请在服务所在设备执行 keiko gateway status 查看状态和地址。'
const UNSUPPORTED = '请按原启动方式重启服务。'
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const DIGEST = /^[a-f0-9]{64}$/
const KEY = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/

interface RestartRequest {
  version: 1
  operation: GatewayRestartOperation
  previousProcess: KeikoUpdateProcess
  definitionHash: string
  scope: GatewayLinuxServiceScope | null
  installDir?: string
  systemTask: boolean
  restoreRevision: string | null
  previousOperationId: string | null
  fullRestore: boolean
}

interface RestartWorkerState {
  process: KeikoUpdateProcess
  phase: 'running' | 'stopping' | 'succeeded' | 'failed'
  replacement?: GatewayRestartIdentity
  message?: string
}

interface RestartHooks {
  gateway: () => GatewayStatusResponse
  maintenanceBusy: () => boolean
  assertIdle: () => Promise<void>
  activeWork: () => Promise<KeikoUpdateActiveWorkSummary>
  beginDrain: () => void
  revertDrain: () => Promise<void>
  stopWindows?: () => Promise<void>
  log: (message: string) => void
}

function error(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function unsupported(message = UNSUPPORTED): Error { return error('GATEWAY_RESTART_UNAVAILABLE', message) }
function changed(): Error { return error('GATEWAY_RESTART_CHANGED', '服务或待恢复的备份已变化，请重新确认。') }
function busy(message = '已有维护操作，请稍后再试。'): Error { return error('GATEWAY_RESTART_BUSY', message) }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value))
}

function isIdentity(value: unknown): value is GatewayRestartIdentity {
  return isRecord(value) && typeof value.instanceId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.instanceId) &&
    typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0 && isDate(value.startedAt)
}

function isId(value: unknown): value is string { return typeof value === 'string' && UUID.test(value) }
function isDigest(value: unknown): value is string { return typeof value === 'string' && DIGEST.test(value) }
function isKey(value: unknown): value is string { return typeof value === 'string' && KEY.test(value) }

/** 确认信息只作并发条件，不允许请求方指定服务、路径或命令。 */
export function parseRestartRequest(key: unknown, body: unknown): { key: string; input: GatewayRestartInput } {
  if (!isKey(key) || !isRecord(body) || Object.keys(body).length !== 3 || !isIdentity(body.source) ||
      Object.keys(body.source).length !== 3 || body.restoreRevision !== null && !isDigest(body.restoreRevision) ||
      body.previousOperationId !== null && !isId(body.previousOperationId)) {
    throw error('INVALID_ARGUMENTS', '重启需要有效的 Idempotency-Key 和确认快照。')
  }
  return { key, input: { source: body.source, restoreRevision: body.restoreRevision, previousOperationId: body.previousOperationId } }
}

function identity({ instanceId, pid, startedAt }: GatewayRuntimeMetadata): GatewayRestartIdentity {
  return { instanceId, pid, startedAt }
}

function sameIdentity(a: GatewayRestartIdentity, b: GatewayRestartIdentity): boolean {
  return a.instanceId === b.instanceId && a.pid === b.pid && a.startedAt === b.startedAt
}

function requestFile(dataRoot: string): string { return path.join(dataRoot, 'runtime', 'restart.json') }
function readRequest(dataRoot: string): RestartRequest | undefined {
  const request = readUpdateJson(requestFile(dataRoot)) as RestartRequest | undefined
  if (request === undefined) return undefined
  const op = request?.operation
  if (request?.version !== 1 || !op || !isId(op.id) || !isKey(op.idempotencyKey) ||
      op.state !== 'running' || !isDate(op.startedAt) || !isIdentity(op.source) ||
      !isServiceOperationOwner(request.previousProcess) || request.previousProcess.pid !== op.source.pid ||
      !isDigest(request.definitionHash) || request.scope !== null && !['user', 'system'].includes(request.scope) ||
      request.installDir !== undefined && (typeof request.installDir !== 'string' || !path.isAbsolute(request.installDir)) ||
      typeof request.systemTask !== 'boolean' || typeof request.fullRestore !== 'boolean' ||
      request.restoreRevision !== null && !isDigest(request.restoreRevision) ||
      request.previousOperationId !== null && !isId(request.previousOperationId)) {
    throw unsupported('无法读取重启记录。' + CHECK_SERVICE)
  }
  return request
}

function workerFile(task: WebUpdateTask): string { return path.join(task.directory, 'worker.json') }
function readWorker(task: WebUpdateTask): RestartWorkerState | undefined {
  const state = readUpdateJson(workerFile(task)) as RestartWorkerState | undefined
  if (state === undefined) return undefined
  if (!state || !isServiceOperationOwner(state.process) || !['running', 'stopping', 'succeeded', 'failed'].includes(state.phase) ||
      state.phase === 'succeeded' && !isIdentity(state.replacement) ||
      state.phase === 'failed' && (typeof state.message !== 'string' || state.message.length > 600)) {
    throw unsupported('无法读取重启结果。' + CHECK_SERVICE)
  }
  return state
}

function pendingRestore(dataRoot: string) {
  const runtime = path.join(dataRoot, 'runtime')
  const value = readUpdateJson(path.join(runtime, PENDING_RESTORE_FILE))
  if (value === undefined) return null
  const pending = readPendingBackupRestore(runtime)
  if (!pending) throw unsupported('无法确认待恢复的备份，请先检查备份状态。')
  return {
    revision: crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    full: !pending.scopes, preserveGatewayToken: pending.preserveGatewayToken,
  }
}

function samePath(a: string, b: string): boolean {
  const left = fs.realpathSync(a), right = fs.realpathSync(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

async function resolveTarget(dataRoot: string, runtime: GatewayRuntimeMetadata, expectedScope?: GatewayLinuxServiceScope) {
  if (runtime.runtimeMode === 'desktop') throw unsupported('请退出并重新打开应用。')
  if (isSea() || process.geteuid?.() === 0) throw unsupported()
  const { scope } = discoverGatewayService(dataRoot, { explicitDataRoot: true, scope: expectedScope })
  const discovery = new GatewayServiceManager({ dataRoot, linuxServiceScope: scope,
    launchCommand: { executable: process.execPath, args: [] } })
  const configuration = await discovery.readInstalledConfiguration()
  const entrypoint = configuration?.launchCommand.args.find((arg) => path.isAbsolute(arg) && /[/\\](?:cli|index)\.js$/.test(arg))
  if (!configuration?.running || !entrypoint || !samePath(configuration.dataRoot, dataRoot) ||
      !samePath(configuration.launchCommand.executable, process.execPath) || !samePath(entrypoint, runtime.executable) ||
      configuration.version !== runtime.version || configuration.runAsUser !== (scope === 'system' ? os.userInfo().username : undefined)) {
    throw unsupported()
  }
  const manager = new GatewayServiceManager({ ...configuration, linuxServiceScope: scope })
  await manager.assertOwnsRunningGateway(runtime, configuration)
  const bundle = currentServiceBundle()
  const installation = currentServiceInstallation()
  const installDir = installation?.installDir
  if (bundle && path.basename(path.dirname(bundle.root)) === 'releases' &&
      (!installation?.dataRoot || !samePath(installation.dataRoot, dataRoot))) throw unsupported(TERMINAL_RESTART)
  if (installDir && hasPendingServiceMaintenance(installDir)) throw busy()
  if (!new GatewayCredentialStore(configuration.gatewayTokenFile).read()) throw unsupported(TERMINAL_RESTART)
  const systemctl = scope === 'system' ? ['/usr/bin/systemctl', '/bin/systemctl'].find((file) => fs.existsSync(file)) : undefined
  if (scope === 'system' && !systemctl) throw unsupported(TERMINAL_RESTART)
  const windowsLauncher = bundle?.manifest.windowsServiceLauncher && path.join(bundle.root, bundle.manifest.windowsServiceLauncher)
  return { manager, configuration, scope: scope ?? null, installDir, systemctl, windowsLauncher }
}

function workerCommand(dataRoot: string, id: string): GatewayLaunchCommand {
  return { executable: process.execPath, args: [fs.realpathSync(fileURLToPath(new URL('../cli.js', import.meta.url))), '__gateway-restart', dataRoot, id] }
}

function log(task: WebUpdateTask, message: string): void {
  try { fs.appendFileSync(task.logFile, `${new Date().toISOString()} ${redactSensitiveText(message).slice(0, 2000)}\n`, { mode: 0o600 }) }
  catch { /* 诊断文件不可写不改变重启结果。 */ }
}

function conciseFailure(failure: unknown): string {
  const code = (failure as { code?: string } | null)?.code
  return failure instanceof Error && (code === 'GATEWAY_RESTART_BUSY' || code === 'GATEWAY_RESTART_CHANGED' ||
      code === 'GATEWAY_RESTART_UNAVAILABLE' || code === 'GATEWAY_SERVICE_PERMISSION_REQUIRED')
    ? redactSensitiveText(failure.message).slice(0, 600) : '未能完成重启。' + CHECK_SERVICE
}

/** 在旧服务登记一次重启操作；独立系统任务负责停启，后来连接的进程也能查询结果。 */
export class GatewayRestartService {
  private readonly dataRoot: string
  private preparing = false
  private reserving = false
  private active = false
  private localId?: string
  private windowsStopRequested = false
  private timer?: ReturnType<typeof setInterval>
  private refreshing?: Promise<GatewayRestartOperation | null>
  private reverting = false
  private settled?: GatewayRestartOperation
  private stopped = false

  constructor(dataRoot: string, private readonly hooks: RestartHooks) { this.dataRoot = fs.realpathSync(dataRoot) }

  /** 预检预留只与更新互斥；通过宿主检查后再关闭业务写入。 */
  isReserving(): boolean { return this.reserving || this.reverting || this.isBlocked() }
  isBlocked(): boolean { return this.preparing || this.active }

  /** 新进程在业务就绪前恢复门禁；健康与认证状态仍可供重启任务核验。 */
  async start(): Promise<void> {
    await this.operation().catch((failure: unknown) => this.hooks.log(conciseFailure(failure)))
    this.timer = setInterval(() => {
      if (this.active) void this.operation().catch((failure: unknown) => this.hooks.log(conciseFailure(failure)))
    }, 2000)
    this.timer.unref()
  }

  /** 关闭只停止观察，已受理操作不随旧 HTTP 进程取消。 */
  stop(): void { this.stopped = true; clearInterval(this.timer) }

  /** 无需每次轮询都重新检查平台设施；key 仅用于查回丢失应答的同一操作。 */
  async operation(key?: string): Promise<GatewayRestartOperation | null> {
    if (key !== undefined && !isKey(key)) throw error('INVALID_ARGUMENTS', '重启查询键无效。')
    const request = this.refreshing ??= this.refreshOperation().finally(() => { this.refreshing = undefined })
    const operation = await request
    return key === undefined || operation?.idempotencyKey === key ? operation : null
  }

  /** 展示可用性、额外影响及有效的确认快照；GET 不登记操作。 */
  async status(): Promise<GatewayRestartStatus> {
    const operation = await this.operation()
    try {
      const gateway = this.hooks.gateway()
      if (gateway.runtimeMode === 'desktop' || process.platform === 'win32' && !this.hooks.stopWindows) throw unsupported(
        gateway.runtimeMode === 'desktop' ? '请退出并重新打开应用。' : UNSUPPORTED)
      if (this.isReserving() || this.hooks.maintenanceBusy() || gateway.state !== 'ready') {
        return { supported: true, blockedReason: operation?.state === 'running' ? '正在重启…' : '已有维护操作，请稍后再试。', operation }
      }
      const task = new WebUpdateTask(this.dataRoot, crypto.randomUUID(), 'restart')
      await this.preflight(gateway, task)
      const pending = pendingRestore(this.dataRoot)
      const activeWork = await this.hooks.activeWork()
      return { supported: true, operation, activeWork,
        ...(activeWork.blockingJobs ? {} : { confirmation: { source: identity(gateway), restoreRevision: pending?.revision ?? null,
          previousOperationId: operation?.id ?? null } }),
        ...(pending ? { pendingRestore: { full: pending.full, preserveGatewayToken: pending.preserveGatewayToken } } : {}),
        ...(activeWork.blockingJobs ? { blockedReason: '请等删除任务完成后再重启。' } : {}),
      }
    } catch (failure) {
      if ((failure as { code?: string } | null)?.code === 'GATEWAY_RESTART_BUSY') {
        return { supported: true, operation, blockedReason: conciseFailure(failure) }
      }
      return { supported: false, operation, reason: failure instanceof Error &&
        ['GATEWAY_RESTART_UNAVAILABLE', 'GATEWAY_SERVICE_PERMISSION_REQUIRED'].includes((failure as { code?: string }).code ?? '')
        ? conciseFailure(failure) : UNSUPPORTED }
    }
  }

  /** 先登记再回 202；仅首次提交获得回包后的启动回调，重复键只查原结果。 */
  async submit(key: string, input: GatewayRestartInput): Promise<{ operation: GatewayRestartOperation; launch?: () => void }> {
    const existing = readRequest(this.dataRoot)
    if (existing?.operation.idempotencyKey === key) {
      if (!sameIdentity(input.source, existing.operation.source) || input.restoreRevision !== existing.restoreRevision ||
          input.previousOperationId !== existing.previousOperationId) throw changed()
      return { operation: (await this.operation(key)) ?? existing.operation }
    }
    if (this.isReserving() || this.hooks.maintenanceBusy()) throw busy()
    if (input.previousOperationId !== (existing?.operation.id ?? null)) throw changed()
    this.reserving = true
    try {
      await this.operation()
      if (this.isBlocked() || this.hooks.maintenanceBusy()) throw busy()
      const gateway = this.hooks.gateway()
      if (gateway.state !== 'ready' || !sameIdentity(gateway, input.source)) throw changed()
      if (process.platform === 'win32' && !this.hooks.stopWindows) throw unsupported()
      const id = crypto.randomUUID()
      const task = new WebUpdateTask(this.dataRoot, id, 'restart')
      let preflight: Awaited<ReturnType<GatewayRestartService['preflight']>>
      try { preflight = await this.preflight(gateway, task) }
      catch (failure) {
        if (['GATEWAY_RESTART_BUSY', 'GATEWAY_RESTART_UNAVAILABLE'].includes((failure as { code?: string } | null)?.code ?? '')) throw failure
        this.hooks.log(redactSensitiveText(String(failure)).slice(0, 600))
        throw unsupported(TERMINAL_RESTART)
      }
      this.preparing = true
      await this.hooks.assertIdle()
      const pending = pendingRestore(this.dataRoot)
      if ((pending?.revision ?? null) !== input.restoreRevision || this.stopped || this.hooks.gateway().state !== 'ready') throw changed()
      const previousProcess = updateProcessIdentity(gateway.pid)
      if (!previousProcess) throw changed()
      const operation: GatewayRestartOperation = { id, idempotencyKey: key, source: identity(gateway), state: 'running', startedAt: new Date().toISOString() }
      const { target, command, systemTask } = preflight
      const record: RestartRequest = { version: 1, operation, previousProcess, scope: target.scope, installDir: target.installDir,
        definitionHash: target.configuration.definitionHash, systemTask, restoreRevision: input.restoreRevision,
        previousOperationId: input.previousOperationId, fullRestore: pending?.full ?? false }
      assertUpdatePath(task.directory, true)
      fs.mkdirSync(path.dirname(task.directory), { recursive: true, mode: 0o700 })
      fs.mkdirSync(task.directory, { mode: 0o700 })
      try {
        fs.writeFileSync(task.logFile, '', { flag: 'wx', mode: 0o600 })
        writeUpdateJson(requestFile(this.dataRoot), record)
      } catch (failure) { fs.rmSync(task.directory, { recursive: true, force: true }); throw failure }
      this.active = true
      this.localId = id
      this.windowsStopRequested = false
      this.hooks.beginDrain()
      if (existing && this.settled?.id === existing.operation.id) {
        const previous = new WebUpdateTask(this.dataRoot, existing.operation.id, 'restart')
        try { fs.rmSync(previous.directory, { recursive: true, force: true }) }
        catch { this.hooks.log('无法清理上一次重启的诊断目录。') }
      }
      let launching = false
      return { operation, launch: () => {
        if (launching) return
        launching = true
        // 已受理的请求即使客户端断开也只启动一次；提交命令失败未必代表系统任务未创建。
        void task.startRestart(command, target.windowsLauncher, systemTask).catch((failure: unknown) => {
          log(task, '未确认独立任务启动：' + String(failure))
        })
      } }
    } finally { this.reserving = false; this.preparing = false }
  }

  private async preflight(gateway: GatewayStatusResponse, task: WebUpdateTask) {
    const target = await resolveTarget(this.dataRoot, gateway)
    if (target.installDir && ['.service-operation.lock', '.service-operation-reclaim.lock'].some((name) =>
      fs.existsSync(path.join(target.installDir!, name)))) throw busy()
    await verifyReady(this.dataRoot, gateway, target.configuration.gatewayTokenFile)
    if (target.systemctl) await assertGatewayCommandPermission(target.systemctl, ['restart', 'keiko-gateway.service'], TERMINAL_RESTART)
    const systemTask = await WebUpdateTask.needsSystemTask()
    const command = workerCommand(this.dataRoot, task.operationId)
    await task.assertRestartPermission(command, systemTask)
    return { target, command, systemTask }
  }

  private async refreshOperation(): Promise<GatewayRestartOperation | null> {
    const request = readRequest(this.dataRoot)
    if (!request) return null
    const { operation } = request
    if (this.settled?.id === operation.id) return this.settled
    const task = new WebUpdateTask(this.dataRoot, operation.id, 'restart')
    this.active = true
    const worker = readWorker(task)
    const alive = worker && isUpdateProcessAlive(worker.process)
    if (alive && worker.phase === 'stopping' && this.localId === operation.id && !this.windowsStopRequested &&
        this.hooks.stopWindows && !this.stopped && sameIdentity(this.hooks.gateway(), operation.source)) {
      this.windowsStopRequested = true
      void this.hooks.stopWindows().catch((failure: unknown) => log(task, '优雅停机失败：' + String(failure)))
    }
    if (alive || (!worker && Date.now() - Date.parse(operation.startedAt) < LAUNCH_WINDOW_MS) || await task.isActive(request.systemTask)) {
      return operation
    }
    // 系统查询期间可能正好完成最后一次写入；收尾以前重读结果，不把未知当作成功。
    let result = readWorker(task)
    if (result?.phase === 'succeeded') {
      const exitCode = await task.completedExitCode()
      if (exitCode === 0x41301) return operation // Windows 任务仍在更新最终退出码。
      if (exitCode !== undefined && exitCode !== 0) {
        log(task, `重启系统任务异常退出：${exitCode}。`)
        result = { process: result.process, phase: 'failed', message: '重启任务异常退出。' + CHECK_SERVICE }
        writeUpdateJson(workerFile(task), result)
      }
    }
    const settled: GatewayRestartOperation = result?.phase === 'succeeded' ? { ...operation, state: 'succeeded', replacement: result.replacement }
      : result?.phase === 'failed' ? { ...operation, state: 'failed', message: result.message }
      : { ...operation, state: 'unconfirmed', message: '无法确认重启结果。' + CHECK_SERVICE }
    try { await task.cleanup() }
    catch (failure) { this.hooks.log(redactSensitiveText(String(failure)).slice(0, 600)) }
    this.settled = settled
    this.active = false
    if (this.localId === operation.id && !this.stopped) {
      this.localId = undefined
      this.reverting = true
      try { await this.hooks.revertDrain() }
      catch (failure) { this.hooks.log(redactSensitiveText(String(failure)).slice(0, 600)) }
      finally { this.reverting = false }
    }
    return settled
  }
}

/** 仅独立系统任务执行；claim 保证即使任务被重复唤醒也不可能再停一次服务。 */
export async function runGatewayRestartWorker(dataRoot: string, id: string): Promise<number> {
  if (!path.isAbsolute(dataRoot) || fs.realpathSync(dataRoot) !== dataRoot || !UUID.test(id)) throw unsupported()
  const task = new WebUpdateTask(dataRoot, id, 'restart')
  const request = readRequest(dataRoot)
  if (!request || request.operation.id !== id || Date.now() - Date.parse(request.operation.startedAt) >= LAUNCH_WINDOW_MS) throw changed()
  const processIdentity = updateProcessIdentity(process.pid)
  if (!processIdentity) throw unsupported(TERMINAL_RESTART)
  const claim = path.join(task.directory, 'claim')
  assertUpdatePath(claim)
  fs.writeFileSync(claim, '', { flag: 'wx', mode: 0o600 })
  const recordWorker = (state: Omit<RestartWorkerState, 'process'>) => writeUpdateJson(workerFile(task), { ...state, process: processIdentity })
  recordWorker({ phase: 'running' })
  const metadata = new GatewayRuntimeMetadataStore(path.join(dataRoot, 'runtime'))
  let release: (() => void) | undefined
  const inheritedOperationRoot = process.env.KEIKO_SERVICE_OPERATION_ROOT
  delete process.env.KEIKO_SERVICE_OPERATION_ROOT
  let state: Omit<RestartWorkerState, 'process'>
  try {
    if (request.installDir) {
      const current = currentServiceInstallation()
      if (current?.installDir !== request.installDir) throw changed()
      release = acquireServiceOperationLock(request.installDir)
      process.env.KEIKO_SERVICE_OPERATION_ROOT = request.installDir
    }
    const verify = async () => {
      const original = metadata.read()
      if (!original || !sameIdentity(original, request.operation.source) || !isUpdateProcessAlive(request.previousProcess)) throw changed()
      const target = await resolveTarget(dataRoot, original, request.scope ?? undefined)
      if (target.installDir !== request.installDir || target.scope !== request.scope ||
          target.configuration.definitionHash !== request.definitionHash || readRequest(dataRoot)?.operation.id !== id ||
          (pendingRestore(dataRoot)?.revision ?? null) !== request.restoreRevision || !isUpdateProcessAlive(request.previousProcess)) throw changed()
      return target
    }
    const { manager, systemctl } = await verify()
    if (systemctl) await assertGatewayCommandPermission(systemctl, ['restart', 'keiko-gateway.service'], TERMINAL_RESTART)
    log(task, '开始重启已核验的服务。')
    const result = await manager.restart({ pid: request.operation.source.pid, systemctl,
      verify: async () => (await verify()).configuration,
      stopWindows: async () => {
        recordWorker({ phase: 'stopping' })
        await manager.waitForRestartTaskExit()
        if (isUpdateProcessAlive(request.previousProcess) || metadata.read()?.startedAt === request.operation.source.startedAt) {
          throw error('GATEWAY_SERVICE_COMMAND_FAILED', '原服务未完成正常停机，未尝试强制停止。')
        }
        recordWorker({ phase: 'running' })
      },
    })
    if (result.state !== 'running') throw error('GATEWAY_SERVICE_COMMAND_FAILED', result.detail ?? '服务未就绪。')
    const next = metadata.read()
    if (!next || isUpdateProcessAlive(request.previousProcess) || sameIdentity(next, request.operation.source) ||
        Date.parse(next.startedAt) <= Date.parse(request.operation.source.startedAt) ||
        !request.fullRestore && next.instanceId !== request.operation.source.instanceId) throw changed()
    const target = await resolveTarget(dataRoot, next, request.scope ?? undefined)
    if (target.configuration.definitionHash !== request.definitionHash || target.installDir !== request.installDir || target.scope !== request.scope) throw changed()
    await verifyReady(dataRoot, next, target.configuration.gatewayTokenFile)
    state = { phase: 'succeeded', replacement: identity(next) }
  } catch (failure) {
    log(task, String(failure))
    state = { phase: 'failed', message: conciseFailure(failure) }
  } finally {
    try { release?.() }
    catch (failure) { log(task, String(failure)); state = { phase: 'failed', message: '重启收尾未完成。' + CHECK_SERVICE } }
    if (inheritedOperationRoot === undefined) delete process.env.KEIKO_SERVICE_OPERATION_ROOT
    else process.env.KEIKO_SERVICE_OPERATION_ROOT = inheritedOperationRoot
  }
  recordWorker(state)
  log(task, state.phase === 'succeeded' ? '新服务已就绪。' : state.message ?? '重启未完成。')
  return state.phase === 'succeeded' ? 0 : 1
}

async function verifyReady(dataRoot: string, runtime: GatewayRuntimeMetadata, tokenFile: string): Promise<void> {
  const token = new GatewayCredentialStore(tokenFile).read()
  const host = runtime.host === '0.0.0.0' ? '127.0.0.1' : runtime.host
  if (!token || !['127.0.0.1', '::1', 'localhost'].includes(host) || !Number.isInteger(runtime.port) || runtime.port < 1 || runtime.port > 65535) throw changed()
  const response = await keikoFetch(getGatewayBaseUrl({ host, port: runtime.port, basePath: runtime.basePath }) + '/v1/gateway/status', {
    headers: { Authorization: `Bearer ${token}`, 'X-Keiko-Client': 'cli' }, redirect: 'error', signal: AbortSignal.timeout(5_000),
  })
  const body: unknown = await response.json()
  const status = isGatewayResponse(body) && body.code === 0 ? body.data : undefined
  if (!response.ok || !isRecord(status) || status.state !== 'ready' || typeof status.dataRoot !== 'string' ||
      !samePath(status.dataRoot, dataRoot) || !isIdentity(status) || !sameIdentity(runtime, status)) {
    throw error('GATEWAY_SERVICE_COMMAND_FAILED', '新进程未通过已认证的服务状态核验。')
  }
}
