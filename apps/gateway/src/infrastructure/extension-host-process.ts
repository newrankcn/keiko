import { isKeikoError, type ExtensionOperationRequest } from '@keiko/protocol/extension/host'
import type { SystemTelemetry } from './telemetry/service.js'
import { carrierContext } from './telemetry/snapshot.js'
import type { TelemetrySpanHandle } from '@keiko/protocol'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fork, spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isSea } from 'node:sea'
import { performance } from 'node:perf_hooks'
import { ExtensionIpcChannel, extensionBounded } from '@keiko/extension-runtime'
import { extensionGatewayCallBudget, EXTENSION_HOST_LIMITS, type ExtensionActivationIdentity, type ExtensionHostMethod, type JsonValue, type ExtensionLogger } from '@keiko/protocol/extension/host'
import { getGatewayHttpError, getGatewayHttpErrorName } from '@keiko/protocol/gateway'
import { resolveGatewayDistPath } from './app-root.js'
import { readKeikoVersion } from './keiko-version.js'
import { windowsExtensionGuardian } from './extension-host-windows.js'
import { describeLogError, redactSensitiveText } from './file-logger.js'

interface Ownership { format: 1; hostId: string; parentPid: number; pid: number; identity: string }
/** 子进程可主动发起的反向业务通道；各方法共用排队、预算与结果确认，只有父进程分辨路由白名单。 */
export type GatewayRequestMethod = 'extension.invoke'
function isGatewayRequestMethod(method: ExtensionHostMethod): method is GatewayRequestMethod {
  return method === 'extension.invoke'
}
/** Gateway 独占的共享宿主监督器；旧进程确认退出前不创建新进程，断连不充当退出确认。 */
export class ExtensionHostProcess {
  private starting?: Promise<void>
  private child?: ChildProcess
  private channel?: ExtensionIpcChannel
  private ownership?: Ownership
  private exited?: Promise<void>
  private heartbeat?: ReturnType<typeof setInterval>
  private stopping = false
  private stopWork?: Promise<void>
  private faulted = false
  private guardian?: ChildProcess
  private readonly recordPath: string
  hostId?: string
  constructor(runtimeDirectory: string, private readonly logger: ExtensionLogger,
    private readonly onFault: (code: string) => void, private readonly validScope: (scope: ExtensionActivationIdentity) => boolean,
    private readonly onGatewayRequest: (scope: ExtensionActivationIdentity, method: GatewayRequestMethod, input: ExtensionOperationRequest, signal: AbortSignal, requestId: string, responseFinished: Promise<void>) => Promise<JsonValue>, private readonly telemetry?: SystemTelemetry) {
    this.recordPath = path.join(runtimeDirectory, 'extension-host.json')
  }
  get alive(): boolean { return Boolean(this.child?.pid && this.child.exitCode === null && this.child.signalCode === null) }

  /** 启动和离线清理前先回收已核验的遗留进程；身份不符时 fail closed，不仅凭 PID 杀进程。 */
  async reconcile(): Promise<void> {
    try { await this.reconcileOwnedProcess() }
    catch (cause) { throw Object.assign(hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED'), { cause }) }
  }
  private async reconcileOwnedProcess(): Promise<void> {
    if (!fs.existsSync(this.recordPath)) return
    let record: Ownership
    try { record = JSON.parse(fs.readFileSync(this.recordPath, 'utf8')) as Ownership } catch { throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED') }
    if (record.format !== 1 || !Number.isSafeInteger(record.pid) || record.pid <= 0 || !/^[\da-f-]{36}$/i.test(record.hostId) || typeof record.identity !== 'string') throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
    if (live(record.pid)) {
      if (processIdentity(record.pid, record.hostId) !== record.identity) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
      process.kill(record.pid, 'SIGTERM')
      await pollExit(record, 1000)
      if (live(record.pid)) {
        if (processIdentity(record.pid, record.hostId) !== record.identity) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
        process.kill(record.pid, 'SIGKILL'); await pollExit(record, 1000)
      }
      if (live(record.pid)) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
    }
    fs.rmSync(this.recordPath)
  }

  /** 空白环境启动且先登记 OS 身份；所有权、Windows Job 和版本握手均完成后才能激活扩展。 */
  start(): Promise<void> {
    return this.starting ??= this.startProcess().finally(() => { this.starting = undefined })
  }
  private async startProcess(): Promise<void> {
    if (this.child) { if (this.faulted || this.stopping) throw hostError('EXTENSION_UNAVAILABLE'); return }
    this.stopping = false; this.faulted = false
    await this.reconcile()
    if (this.stopping) throw hostError('EXTENSION_DRAINING')
    const hostId = crypto.randomUUID()
    const environment: NodeJS.ProcessEnv = {}
    for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ']) if (process.env[name]) environment[name] = process.env[name]
    // NODE_OPTIONS 和 Gateway 认证变量不继承；源码入口与 SEA 内部模式都只加载扩展宿主。
    const localEntry = fileURLToPath(new URL('../extension-host-entry.js', import.meta.url))
    const entry = fs.existsSync(localEntry) ? localEntry : resolveGatewayDistPath('extension-host-entry.js')
    const child = fork(entry, isSea() ? [] : [hostId], { execPath: process.execPath, execArgv: [], env: environment,
      ...(isSea() ? { execArgv: ['--keiko-extension-host', hostId] } : {}), serialization: 'json', stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
    this.child = child; this.hostId = hostId
    let bootstrapping = true, bootstrapStderr = Buffer.alloc(0)
    // 握手前尚未加载扩展，仅保留启动诊断前 16 KiB；握手后继续排空 stderr，扩展诊断走有界 IPC。
    child.stderr?.on('data', (chunk: Buffer) => {
      if (bootstrapping && bootstrapStderr.length < 16_384) bootstrapStderr = Buffer.concat([bootstrapStderr, chunk.subarray(0, 16_384 - bootstrapStderr.length)])
    })
    child.once('close', () => {
      // exit 早于 stdio 完全关闭，最终启动诊断在 close 后记录，避免丢失最后一段错误。
      if (bootstrapStderr.length) this.logger.error('extension.host.start.stderr', { hostId, startupStderr: redactSensitiveText(bootstrapStderr.toString('utf8')) })
    })
    let lastTelemetryDiagnosticAt = 0
    const observed = new Map<string, { scope: ExtensionActivationIdentity; method: ExtensionHostMethod; at: number }>()
    const channel = new ExtensionIpcChannel(hostId, (frame, done) => { child.send(frame, undefined, undefined, done) }, () => { if (this.child === child) this.fault('EXTENSION_HOST_DISCONNECTED') }, this.telemetry, (request, outbound) => {
      // 父进程发出的配置请求可使用临时 generation=0；身份以实际分发记录为准。
      if (!request.scope || !outbound && !this.validScope(request.scope) ||
          typeof request.scope.extensionId !== 'string' || request.scope.extensionId.length > 256 ||
          typeof request.scope.activationId !== 'string' || request.scope.activationId.length > 128 || !Number.isSafeInteger(request.scope.generation) || !/^[a-f0-9-]{36}$/.test(request.requestId) ||
          !['extension.activate', 'extension.configure', 'invoke', 'extension.invoke'].includes(request.method)) return
      const now = Date.now()
      if (observed.has(request.requestId)) return
      observed.set(request.requestId, { scope: { extensionId: request.scope.extensionId, activationId: request.scope.activationId, generation: request.scope.generation }, method: request.method, at: now })
      for (const [id, item] of observed) {
        if (observed.size <= 2048 && now - item.at <= 60_000) break
        observed.delete(id)
      }
    })
    this.channel = channel
    const inbound = new Map<string, { controller: AbortController; scope: ExtensionActivationIdentity }>()
    this.exited = new Promise<void>((resolve) => child.once('exit', (code, signal) => {
      for (const request of inbound.values()) request.controller.abort('host-exited')
      channel.close()
      this.logger.warn('扩展宿主退出', { hostId, exitCode: code, signal: signal ?? null })
      if (this.child === child) {
        if (this.heartbeat) clearInterval(this.heartbeat)
        if (!this.stopping) this.fault('EXTENSION_HOST_EXITED')
      }
      resolve()
    }))
    child.on('error', (cause) => {
      this.logger.error('extension.host.process.failed', { hostId, error: describeLogError(cause) })
      if (this.child === child) this.fault('EXTENSION_HOST_EXITED')
    })
    child.on('disconnect', () => { if (this.child === child && !this.stopping) this.fault('EXTENSION_HOST_DISCONNECTED') })
    child.on('message', (raw: unknown) => {
      if (this.child !== child) return
      // 观察载荷单独丢弃；观察格式错误不能关闭业务 RPC 通道。
      if (raw && typeof raw === 'object' && (raw as { event?: unknown }).event === 'telemetry') {
        try {
          const message = channel.receive(raw)
        if (!message) return
          if (!('method' in message) && message.event === 'telemetry') {
            this.telemetry?.importSpans(message.spans, hostId,
              (requestId) => { const record = observed.get(requestId); return record && Date.now() - record.at <= 60_000 ? record : undefined })
            if (message.diagnostic && Date.now() - lastTelemetryDiagnosticAt >= 10_000) {
              lastTelemetryDiagnosticAt = Date.now()
              this.logger.warn('扩展观察丢失', { hostId, ...message.diagnostic })
            }
          }
        } catch { /* 有界观察帧无效时直接忽略。 */ }
        return
      }
      try {
        const message = channel.receive(raw)
        if (!message) return
        if ('method' in message) {
          if (message.method === 'cancel') {
            const pending = inbound.get((message.params as { requestId?: string } | null)?.requestId ?? '')
            if (pending && message.scope?.extensionId === pending.scope.extensionId && message.scope.activationId === pending.scope.activationId && message.scope.generation === pending.scope.generation) pending.controller.abort('cancelled')
            void channel.respond(message, null).catch(() => { if (this.child === child && !this.stopping) this.fault('EXTENSION_HOST_DISCONNECTED') })
            return
          }
          const gatewayMethod = message.method
          if (!isGatewayRequestMethod(gatewayMethod)) throw hostError('EXTENSION_HOST_PROTOCOL_MISMATCH')
          if (inbound.has(message.requestId)) throw hostError('EXTENSION_HOST_PROTOCOL_MISMATCH')
          const work = async () => {
            let timer: ReturnType<typeof setTimeout> | undefined
            let span: TelemetrySpanHandle | undefined
            let finishResponse!: () => void
            const responseFinished = new Promise<void>((resolve) => { finishResponse = resolve })
            try {
              if (this.stopping || this.faulted) throw hostError('EXTENSION_UNAVAILABLE')
              if (!message.scope || !this.validScope(message.scope)) throw hostError('EXTENSION_ACTIVATION_STALE')
              if (inbound.size >= EXTENSION_HOST_LIMITS.requests) throw hostError('EXTENSION_HOST_BUSY')
              if (!Number.isFinite(message.deadline)) throw hostError('EXTENSION_HOST_PROTOCOL_MISMATCH')
              const controller = new AbortController(), remaining = Math.min(message.deadline! - Date.now(), extensionGatewayCallBudget(gatewayMethod, message.params as unknown as ExtensionOperationRequest))
              if (remaining <= 0) throw hostError('EXTENSION_CALL_TIMEOUT')
              inbound.set(message.requestId, { controller, scope: message.scope })
              timer = setTimeout(() => controller.abort('timeout'), remaining)
              span = this.telemetry?.startSpan('keiko.extension.call', { scope: '@keiko/extension-runtime', kind: 'SERVER', parent: carrierContext(message.observation) ?? null,
                attributes: { 'keiko.extension.id': message.scope.extensionId, 'keiko.extension.activation_id': message.scope.activationId,
                  'keiko.extension.generation': message.scope.generation, 'keiko.extension.method': gatewayMethod, 'keiko.extension.request_id': message.requestId } })
              const scope = message.scope
              const invoke = () => this.onGatewayRequest(scope, gatewayMethod, message.params as unknown as ExtensionOperationRequest, controller.signal, message.requestId, responseFinished)
              const output = await (span ? span.run(invoke) : invoke())
              await channel.respond(message, output)
            } catch (cause) {
              span?.end('ERROR', (cause as { code?: string })?.code ?? 'EXTENSION_CALL_FAILED')
              if (isKeikoError(cause)) {
                await channel.respond(message, null, cause.code, { message: cause.message, outcome: cause.outcome,
                  operationId: cause.operationId ?? message.requestId, ...(cause.details !== undefined ? { data: cause.details } : {}) })
                return
              }
              const failure = cause as { code?: string; message?: string; status?: number; responseCode?: number; data?: import('@keiko/protocol/extension').JsonValue }
              const definition = getGatewayHttpError(failure?.code ?? 'INTERNAL_ERROR')
              const code = getGatewayHttpErrorName(definition.code) ?? 'INTERNAL_ERROR'
              const publicFailure = Number.isSafeInteger(failure?.responseCode) && failure.responseCode! > 0 &&
                Number.isSafeInteger(failure.status) && failure.status! >= 400 && failure.status! <= 599
              await channel.respond(message, null, code, { status: publicFailure ? failure.status : definition.status,
                responseCode: publicFailure ? failure.responseCode : definition.code, message: publicFailure ? failure.message : definition.message,
                ...(publicFailure && failure.data !== undefined ? { data: failure.data } : {}) })
            } finally { span?.end(); if (timer) clearTimeout(timer); inbound.delete(message.requestId); finishResponse() }
          }
          void work().catch(() => { if (this.child === child && !this.stopping) this.fault('EXTENSION_HOST_DISCONNECTED') })
          return
        }
        if (message.event === 'log' && message.scope && this.validScope(message.scope)) this.logger[message.level]('扩展诊断', { ...message.fields, ...message.scope, hostId })
      } catch { this.fault('EXTENSION_HOST_PROTOCOL_MISMATCH') }
    })
    try {
      if (!child.pid) throw hostError('EXTENSION_HOST_EXITED')
      const record: Ownership = { format: 1, hostId, parentPid: process.pid, pid: child.pid, identity: processIdentity(child.pid, hostId) }
      if (!record.identity) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
      this.ownership = record; saveRecord(this.recordPath, record)
      if (process.platform === 'win32') await this.guardWindows(child.pid)
      const hello = await extensionBounded(channel.request('hello', { keikoVersion: readKeikoVersion(), telemetryEnabled: this.telemetry?.status().enabled ?? false }), EXTENSION_HOST_LIMITS.handshakeMs, 'EXTENSION_HOST_PROTOCOL_MISMATCH') as { keikoVersion?: string; pid?: number } | null
      if (hello?.keikoVersion !== readKeikoVersion() || hello.pid !== child.pid) throw hostError('EXTENSION_HOST_PROTOCOL_MISMATCH')
      if (this.faulted || !this.alive) throw hostError('EXTENSION_HOST_EXITED')
      bootstrapping = false; bootstrapStderr = Buffer.alloc(0)
      let lastResponse = performance.now(), pingPending = false
      this.heartbeat = setInterval(() => {
        if (this.stopping || this.faulted) return
        if (performance.now() - lastResponse >= EXTENSION_HOST_LIMITS.unresponsiveMs) { this.fault('EXTENSION_HOST_UNRESPONSIVE'); return }
        if (!pingPending) {
          pingPending = true
          void channel.request('ping').then(() => { lastResponse = performance.now() }, () => { if (this.child === child) this.fault('EXTENSION_HOST_DISCONNECTED') }).finally(() => { pingPending = false })
        }
      }, EXTENSION_HOST_LIMITS.heartbeatMs)
      this.heartbeat.unref()
    } catch (cause) {
      this.logger.error('extension.host.start.failed', { hostId, error: describeLogError(cause) })
      this.fault((cause as { code?: string }).code ?? 'EXTENSION_HOST_EXITED')
      await this.stop(); throw cause
    }
  }
  /** 物理 Promise 不因取消提前拒绝；取消只通知对端，请求实际退出才释放调用引用。 */
  request(method: ExtensionHostMethod, params: JsonValue, scope?: ExtensionActivationIdentity, beforeSend?: () => void, deadline?: number, signal?: AbortSignal): Promise<JsonValue> {
    if (!this.channel || this.stopping || this.faulted) return Promise.reject(Object.assign(hostError('EXTENSION_UNAVAILABLE'), { dispatched: false }))
    return this.channel.request(method, params, scope, beforeSend, deadline, signal)
  }
  private fault(code: string): void {
    if (this.faulted || this.stopping) return
    this.faulted = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.onFault(code)
  }
  /** 先请求清理，再受管终止；仅确认物理退出后关闭 RPC、删除所有权并允许新宿主。 */
  stop(): Promise<void> {
    this.stopping = true
    return this.stopWork ??= this.stopProcess().finally(() => { this.stopWork = undefined })
  }
  private async stopProcess(): Promise<void> {
    this.stopping = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    const child = this.child
    if (!child) return
    if (this.alive) {
      void this.channel?.request('host.shutdown').catch(() => undefined)
      try { await extensionBounded(this.exited!, EXTENSION_HOST_LIMITS.disposalMs, 'EXTENSION_DISPOSAL_TIMEOUT') }
      catch {
        child.kill('SIGTERM')
        try { await extensionBounded(this.exited!, 1000, 'EXTENSION_DISPOSAL_TIMEOUT') }
        catch { child.kill('SIGKILL'); await extensionBounded(this.exited!, 1000, 'EXTENSION_HOST_OWNERSHIP_UNVERIFIED') }
      }
    } else if (child.pid) await this.exited
    this.channel?.close()
    if (this.ownership && fs.existsSync(this.recordPath)) {
      const record = JSON.parse(fs.readFileSync(this.recordPath, 'utf8')) as Ownership
      if (record.hostId !== this.ownership.hostId) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
      fs.rmSync(this.recordPath)
    }
    this.guardian?.kill(); this.guardian = undefined
    this.child = undefined; this.channel = undefined; this.ownership = undefined; this.hostId = undefined
  }
  private async guardWindows(pid: number): Promise<void> {
    const script = Buffer.from(windowsExtensionGuardian(process.pid, pid), 'utf16le').toString('base64')
    const guard = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    this.guardian = guard
    await extensionBounded(new Promise<void>((resolve, reject) => {
      let output = ''
      guard.stdout.on('data', (data: Buffer) => { output += data.toString(); if (output.includes('ready')) resolve(); if (output.length > 1024) reject(hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')) })
      guard.once('error', () => reject(hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')))
      guard.once('exit', () => { reject(hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')); if (this.guardian === guard && !this.stopping) this.fault('EXTENSION_HOST_OWNERSHIP_UNVERIFIED') })
    }), EXTENSION_HOST_LIMITS.handshakeMs, 'EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
  }
}
function hostError(code: string): Error { return Object.assign(new Error(code), { code }) }
function live(pid: number): boolean { try { process.kill(pid, 0); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED') } }
/** 创建身份同时绑定随机启动参数，防止秒级创建时间或 PID 复用导致误杀。 */
function processIdentity(pid: number, hostId: string): string {
  try {
    if (process.platform === 'linux') {
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(hostId)) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      return `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`
    }
    if (process.platform === 'darwin') {
      const output = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command='], { encoding: 'utf8', timeout: 2000 }).trim()
      if (!output.split(/\s+/).includes(hostId)) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
      return output
    }
    if (process.platform === 'win32') {
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if (!$p) {exit 1}; [Console]::Write($p.CreationDate.ToUniversalTime().ToString('o')+'|'+$p.CommandLine)`], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim()
      if (!output.includes(hostId)) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
      return output
    }
  } catch { throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED') }
  throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
}
async function pollExit(record: Ownership, ms: number): Promise<void> {
  const deadline = performance.now() + ms
  while (live(record.pid) && performance.now() < deadline) {
    if (processIdentity(record.pid, record.hostId) !== record.identity) throw hostError('EXTENSION_HOST_OWNERSHIP_UNVERIFIED')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
function saveRecord(file: string, record: Ownership): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${record.hostId}.tmp`
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(temporary, file)
  if (process.platform !== 'win32') {
    const directory = fs.openSync(path.dirname(file), 'r')
    try { fs.fsyncSync(directory) } finally { fs.closeSync(directory) }
  }
}
