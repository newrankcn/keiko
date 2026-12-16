import { EXTENSION_ENFORCE_PERMISSIONS, EXTENSION_OPERATIONS, KeikoError, isKeikoError, hasExtensionOperationPermission,
  type ExtensionOperationPermission, type ExtensionOperationRequest } from '@keiko/protocol/extension/host'
import { getGatewayHttpError } from '@keiko/protocol/gateway'
import type { SystemTelemetry } from './telemetry/service.js'
import type { ExtensionOperationExecutionContext } from './extension-application.js'
import { principalHasPermission, type AuthPrincipal } from './rbac/auth-service.js'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { assertJsonValue, canonicalJsonValue, validateExtensionValue, EXTENSION_HOST_LIMITS,
  type ExtensionActivationIdentity, type ExtensionCandidate, type ExtensionClientCallRequest, type JsonValue,
  type ExtensionLogger, type ExtensionStatus, type ExtensionHostBlocker, type ExtensionHostActivationInventory,
  activatesAtStartup, parseExtensionToolName,
  type HostToolDescriptor, type ExtensionToolPort, type ExtensionToolSnapshot, validateExtensionPackage, planExtensionServices,
} from '@keiko/protocol/extension/host'
import { ExtensionHostProcess, type GatewayRequestMethod } from './extension-host-process.js'
import { describeLogError, redactSensitiveText } from './file-logger.js'

interface Entry extends ExtensionActivationIdentity {
  candidate: ExtensionCandidate
  status: ExtensionStatus
  reason?: string
  references: number
  calls: Set<string>
  inventory?: ExtensionHostActivationInventory
  activation?: { ready: Promise<void>; work: Promise<void>; controller: AbortController; cutoff?: number }
  runs: Map<string, string>
}
/** 父进程维护扩展状态与在途调用；普通 Run 不持有扩展生命周期引用。 */
export class ExtensionHostRuntime implements ExtensionToolPort {
  readonly process: ExtensionHostProcess
  private readonly entries = new Map<string, Entry>()
  private readonly generations = new Map<string, number>()
  private readonly attempted = new Set<string>()
  readonly initializationFailures = new Set<string>()
  private draining = false
  private closing = false
  private operations?: (input: ExtensionOperationRequest, signal: AbortSignal, execution?: ExtensionOperationExecutionContext) => Promise<JsonValue>
  private readonly activeCommands = new Map<string, { extensionId: string; activationId: string; principal?: AuthPrincipal }>()
  private readonly bypassedPermissionWarnings = new Set<string>()
  private readonly gatewayWork = new Set<Promise<void>>()
  private readonly configurationWork = new Set<Promise<JsonValue>>()
  private readonly loading = new Set<Promise<void>>()
  private dependencies?: ReadonlyMap<string, readonly string[]>
  private accepting = false
  startupComplete = false
  constructor(runtimeDirectory: string, private readonly logger: ExtensionLogger, onFault: (ids: string[], code: string) => void, telemetry?: SystemTelemetry,
    private readonly enforcePermissions = EXTENSION_ENFORCE_PERMISSIONS) {
    this.process = new ExtensionHostProcess(runtimeDirectory, logger, (code) => {
      const ids = [...this.entries.values()].filter((entry) => entry.candidate.entryPath).map((entry) => entry.extensionId)
      for (const id of ids) { const entry = this.entries.get(id)!; if (entry.status === 'activating' && this.attempted.has(id)) this.initializationFailures.add(id); entry.status = 'failed'; entry.reason = code }
      onFault(ids, code)
    }, (scope) => { const entry = this.entries.get(scope.extensionId); return Boolean(entry && entry.activationId === scope.activationId && entry.generation === scope.generation) },
    (scope, method, input, signal, requestId, responseFinished) => this.requestGateway(scope, method, input, signal, requestId, responseFinished), telemetry)
  }
  /** 只绑定类型化操作；不再装配六类 URL 白名单或向扩展交付 Token。 */
  bindOperations(request: (input: ExtensionOperationRequest, signal: AbortSignal, execution?: ExtensionOperationExecutionContext) => Promise<JsonValue>): void { this.operations = request }
  /**
   * 反向调用持有引用直到业务与响应发送均退出；宿主退出本身不释放仍执行的父进程工作。
   * 当调用由 Client 命令桥发起时，按父进程持有的在途主体严格核验用户 RBAC 权限；
   * 扩展侧权限默认按清单声明与已批准记录严格校验，未授权时返回 PERMISSION_DENIED。
   */
  private requestGateway(scope: ExtensionActivationIdentity, method: GatewayRequestMethod, input: ExtensionOperationRequest, signal: AbortSignal, requestId: string, responseFinished: Promise<void>): Promise<JsonValue> {
    const entry = this.entries.get(scope.extensionId)
    if (!entry || entry.activationId !== scope.activationId || entry.generation !== scope.generation) throw error('EXTENSION_ACTIVATION_STALE')
    const definition = input && Object.hasOwn(EXTENSION_OPERATIONS, input.operation) ? EXTENSION_OPERATIONS[input.operation] : undefined
    if (!definition || !this.operations) throw new KeikoError({ code: 'FEATURE_UNSUPPORTED', message: '未知或未装配的操作', outcome: 'not-dispatched' })
    // 激活阶段只交付普通只读操作，沿用活动实例的归属、完整性和权限校验。
    const activation = entry.activation
    const initializingRead = definition.effect === 'read' && this.attempted.has(scope.extensionId) &&
      activation?.cutoff !== undefined && Date.now() < activation.cutoff && !activation.controller.signal.aborted
    this.ready(scope.extensionId, initializingRead)
    let principal: AuthPrincipal | undefined
    if (input.originCallId !== undefined) {
      if (typeof input.originCallId !== 'string') {
        throw new KeikoError({ code: 'PERMISSION_DENIED', message: '命令调用上下文无效或已结束', outcome: 'not-dispatched' })
      }
      const record = this.activeCommands.get(input.originCallId)
      if (!record || record.extensionId !== scope.extensionId || record.activationId !== scope.activationId) {
        throw new KeikoError({ code: 'PERMISSION_DENIED', message: '命令调用上下文无效、已结束或归属不匹配', outcome: 'not-dispatched' })
      }
      principal = record.principal
    }
    if (principal && definition.permission !== null && !principalHasPermission(principal, definition.permission)) {
      throw new KeikoError({ code: 'PERMISSION_DENIED', message: '当前账号缺少执行此操作的权限', outcome: 'not-dispatched' })
    }
    const assertExtensionPermission = (required: ExtensionOperationPermission): void => {
      if (required === null) return
      if (hasExtensionOperationPermission(entry.candidate.package.keiko.permissions, entry.candidate.approvedPermissions, required)) return
      if (this.enforcePermissions) {
        throw new KeikoError({ code: 'PERMISSION_DENIED', message: '未授权此操作', outcome: 'not-dispatched' })
      }
      const label = typeof required === 'string' ? required : required.join(' | ')
      const warningKey = `${scope.extensionId}:${scope.activationId}:${input.operation}:${label}`
      if (!this.bypassedPermissionWarnings.has(warningKey)) {
        this.bypassedPermissionWarnings.add(warningKey)
        this.logger.warn('extension.permission.bypassed', {
          extensionId: scope.extensionId,
          operation: input.operation,
          requiredPermission: label,
        })
      }
    }
    assertExtensionPermission(definition.permission)
    if (signal.aborted) throw error('EXTENSION_CALL_TIMEOUT')
    const { originCallId: _originCallId, ...cleanInput } = input
    const execution: ExtensionOperationExecutionContext = {
      ...(principal ? { principal } : {}),
      assertExtensionPermission: (permission) => assertExtensionPermission(permission),
    }
    entry.calls.add(requestId); entry.references++
    const work = (async () => {
      // 受管业务写入分发前记录意图，由本次调用核实结果后确认。
      if (definition.effect === 'write') entry.candidate.clientWrite?.(requestId, false)
      try {
        const output = await this.operations!(cleanInput, signal, execution)
        if (definition.effect === 'write') entry.candidate.clientWrite?.(requestId, true)
        return output
      } catch (cause) {
        if (definition.effect === 'write' && isKeikoError(cause) && cause.outcome !== 'unknown') entry.candidate.clientWrite?.(requestId, true)
        throw cause
      }
    })()
    // 业务完成后还可能发送多个历史块；计划排空须等待交付退出，故障时仍等待业务实际退出。
    const physical = Promise.allSettled([work, responseFinished]).then(() => {
      entry.calls.delete(requestId); entry.references--
      this.gatewayWork.delete(physical)
    })
    this.gatewayWork.add(physical)
    return work
  }
  state(id: string): ExtensionStatus | undefined { return this.entries.get(id)?.status }
  candidate(id: string): ExtensionCandidate | undefined { return this.entries.get(id)?.candidate }
  inspect(id: string): { status: ExtensionStatus; activationId: string; generation: number; diagnostic?: { code: string; message: string } } | undefined {
    const entry = this.entries.get(id)
    return entry && { status: entry.status, activationId: entry.activationId, generation: entry.generation,
      ...(entry.reason ? { diagnostic: { code: entry.reason, message: entry.reason } } : {}) }
  }
  /** 模型工具已对外封口，仅保留内部底座查询接口（当前活动目录不暴露任何外部工具）。 */
  describeTools(id: string): readonly HostToolDescriptor[] | undefined {
    const entry = this.entries.get(id)
    if (!entry || entry.status === 'disabled') return undefined
    return entry.status === 'active' ? entry.inventory?.tools : undefined
  }

  /** 为选中的已应用工具激活 Host，随后捕获活动目录中同一代际的定义（外部工具封口后保持空快照兼容）。 */
  async prepareTools(names: readonly string[], signal: AbortSignal): Promise<readonly ExtensionToolSnapshot[]> {
    // 启动恢复先于扩展启动，沿用当时可用的空快照。
    if (!this.dependencies && !this.closing) return []
    const targets = new Map<Entry, Set<string>>()
    for (const name of names) {
      const tool = parseExtensionToolName(name)
      const entry = tool && this.entries.get(tool.extensionId)
      if (!entry || !tool) continue
      if (!entry.inventory?.tools.some((item) => item.name === name)) continue
      const selected = targets.get(entry) ?? new Set<string>()
      selected.add(name)
      targets.set(entry, selected)
    }
    if (!targets.size) return []
    signal.throwIfAborted()
    const activations = [...targets.keys()].map(async (entry) => {
      try { await this.ensureActive(entry) }
      catch (cause) {
        const code = (cause as { code?: string } | null)?.code ?? 'EXTENSION_ACTIVATION_FAILED'
        throw Object.assign(new Error(`扩展 ${entry.extensionId} 暂不可用（${code}）`, { cause }), { code: 'RUN_DEPENDENCY_CHANGED' })
      }
    })
    await waitFor(Promise.all(activations), signal)
    signal.throwIfAborted()
    return [...targets].flatMap(([entry, selected]) => {
      this.assertCurrent(entry)
      this.ready(entry.extensionId)
      return (entry.inventory?.tools ?? []).filter((tool) => selected.has(tool.name)).map((tool) => ({
        ...tool, digest: entry.candidate.artifact.digest, activationId: entry.activationId, generation: entry.generation,
      }))
    })
  }

  private toolEntry(tool: ExtensionToolSnapshot): Entry {
    const entry = this.entries.get(tool.extensionId)
    if (this.closing || !entry || entry.status !== 'active' || entry.activationId !== tool.activationId ||
      entry.generation !== tool.generation || entry.candidate.artifact.digest !== tool.digest ||
      !entry.inventory?.tools.some((item) => item.name === tool.name && item.version === tool.version && item.effect === tool.effect)) {
      throw error('RUN_DEPENDENCY_CHANGED')
    }
    return entry
  }

  /** 原子核对全部候选后登记 Run 引用，批准或取消也会保留引用至物理退出。 */
  holdTools(tools: readonly ExtensionToolSnapshot[], owner: { agentId: string; runId: string }): () => void {
    if (tools.length && this.draining) throw error('RUN_DEPENDENCY_CHANGED')
    const entries = new Set(tools.map((tool) => this.toolEntry(tool)))
    for (const entry of entries) { entry.runs.set(owner.runId, owner.agentId); entry.references++ }
    let released = false
    return () => {
      if (released) return
      released = true
      for (const entry of entries) { entry.runs.delete(owner.runId); entry.references-- }
    }
  }

  /** 在 Pi 意图已落盘后才分发。提交身份固定，已派发副作用的故障按未知结果处理。 */
  async invokeTool(tool: ExtensionToolSnapshot, input: import('@keiko/protocol/extension').JsonObject,
    call: { runId: string; toolCallId: string; deadline: number; signal: AbortSignal }): Promise<JsonValue> {
    const entry = this.toolEntry(tool)
    const callId = `${call.runId}:${call.toolCallId}`
    if (!entry.runs.has(call.runId)) throw error('RUN_DEPENDENCY_CHANGED')
    if (entry.calls.has(callId)) throw error('TOOL_CALL_CONFLICT')
    if (call.signal.aborted || Date.now() >= call.deadline) throw error('TOOL_TIMEOUT')
    const definition = entry.inventory!.tools.find((item) => item.name === tool.name)!
    assertJsonValue(input)
    if (!validateExtensionValue(definition.parameters, input)) throw error('TOOL_ARGUMENT_INVALID')
    entry.calls.add(callId); entry.references++
    let dispatched = false
    try {
      return await this.process.request('invoke', { kind: 'tools', localId: tool.toolId, input, callId }, this.identity(entry), () => {
        this.toolEntry(tool)
        if (call.signal.aborted || Date.now() >= call.deadline) throw error('TOOL_TIMEOUT')
        entry.candidate.assertArtifact()
        dispatched = true
      }, call.deadline, call.signal)
    } catch (cause) {
      if (dispatched && tool.effect !== 'read') throw error('TOOL_OUTCOME_UNKNOWN')
      throw cause
    } finally { entry.calls.delete(callId); entry.references-- }
  }

  /** 未激活或停用的扩展同样可保存只写输入；仅共享宿主执行扩展函数，管理锁持有到物理退出。 */
  async configure(candidate: ExtensionCandidate, input: Record<string, JsonValue>, signal: AbortSignal): Promise<void> {
    if (this.closing || this.draining || signal.aborted) throw error('EXTENSION_UNAVAILABLE')
    candidate.assertArtifact()
    const directory = candidate.dataDirectory
    if (fs.existsSync(directory) && (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink())) throw error('EXTENSION_PACKAGE_INVALID')
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    await this.process.start()
    const { assertArtifact: _assert, clientWrite: _write, ...descriptor } = candidate
    const work = this.process.request('extension.configure', { candidate: descriptor as unknown as JsonValue, input },
      { extensionId: candidate.package.name, activationId: crypto.randomUUID(), generation: 0 }, () => {
        if (this.closing || this.draining || signal.aborted) throw error('EXTENSION_UNAVAILABLE')
        candidate.assertArtifact()
      }, Date.now() + EXTENSION_HOST_LIMITS.callMs, signal)
    this.configurationWork.add(work)
    try { await work } finally { this.configurationWork.delete(work) }
  }
  hasReferences(id: string): boolean {
    const entry = this.entries.get(id)
    return Boolean(entry?.references || entry?.activation)
  }
  /** 只返回尚未完成的扩展调用；后台业务及响应交付实际退出后才解除占用。 */
  referenceBlockers(id: string): ExtensionHostBlocker[] {
    const entry = this.entries.get(id)
    if (!entry) return []
    const blockers: ExtensionHostBlocker[] = []
    for (const callId of entry.calls) blockers.push({ extensionId: id, reason: 'EXTENSION_IN_USE', kind: 'pending_call', callId,
      message: '调用或响应交付尚未退出，超时和取消不会提前释放引用' })
    for (const [runId, agentId] of entry.runs) blockers.push({ extensionId: id, reason: 'EXTENSION_IN_USE',
      kind: 'tool_call', runId, agentId, message: 'Run 持有本次激活的工具快照' })
    return blockers
  }
  inUse(id: string): boolean { return this.hasReferences(id) || this.attempted.has(id) || ['active', 'activating', 'draining'].includes(this.state(id) ?? '') }
  /** 登记新候选只公布静态状态，不导入后台模块。 */
  enqueue(candidate: ExtensionCandidate): void {
    const id = candidate.package.name
    if (this.entries.has(id) || this.closing) throw error('EXTENSION_IN_USE')
    const generation = (this.generations.get(id) ?? 0) + 1
    this.generations.set(id, generation)
    this.entries.set(id, { candidate, extensionId: id, activationId: crypto.randomUUID(), generation,
      status: 'registered', references: 0, calls: new Set(), runs: new Map() })
  }
  /** 预检同域服务，再触发启动项。已应用的按需候选保留在 registered 状态。 */
  async start(): Promise<void> {
    if (this.closing) return
    const { order, blocked, dependencies } = planExtensionServices([...this.entries.values()].map(({ candidate }) => candidate.package), 'host')
    this.dependencies = dependencies
    this.accepting = true
    for (const [id, problem] of blocked) {
      const entry = this.entries.get(id)!
      entry.status = 'blocked'
      entry.reason = problem.code
      this.logger.warn('extension.preflight.failed', { extensionId: id, ...problem })
    }
    const deadline = Date.now() + EXTENSION_HOST_LIMITS.roundMs
    const startup = order.map((id) => this.entries.get(id)!).filter((entry) => activatesAtStartup(entry.candidate.package.keiko, 'host'))
    await Promise.allSettled(startup.map((entry) => this.ensureActive(entry, deadline)))
    this.startupComplete = true
  }

  /** 同代共享一次激活。逻辑失败后仍持有物理工作，直到宿主回收或退出。 */
  private async ensureActive(entry: Entry, deadline = Date.now() + EXTENSION_HOST_LIMITS.roundMs): Promise<void> {
    this.assertAdmission(entry)
    if (entry.status === 'active') return
    if (entry.status !== 'registered' && entry.status !== 'activating') throw error(entry.reason ?? 'EXTENSION_UNAVAILABLE')
    if (entry.activation) return entry.activation.ready

    const controller = new AbortController()
    entry.status = 'activating'
    const timer = setTimeout(() => controller.abort(error('EXTENSION_ACTIVATION_TIMEOUT')), Math.max(0, deadline - Date.now()))
    const work = Promise.resolve().then(() => this.activateWhenReady(entry, deadline, controller)).finally(() => { entry.activation = undefined })
    const ready = waitFor(work, controller.signal).catch((cause: unknown) => {
      if (entry.status !== 'activating') throw error(entry.reason ?? 'EXTENSION_ACTIVATION_STALE')
      const code = (cause as { code?: string } | null)?.code ?? 'EXTENSION_ACTIVATION_FAILED'
      if (code === 'EXTENSION_DRAINING' && !this.attempted.has(entry.extensionId)) {
        entry.status = 'registered'
      } else {
        entry.status = code === 'EXTENSION_SERVICE_UNAVAILABLE' ? 'blocked' : 'failed'
        entry.reason = code
        if (this.attempted.has(entry.extensionId)) this.initializationFailures.add(entry.extensionId)
        this.logger.error('extension.activation.failed', { ...this.identity(entry), code, error: describeLogError(cause) })
      }
      throw error(code)
    }).finally(() => clearTimeout(timer))
    entry.activation = { ready, work, controller }
    return ready
  }

  private async activateWhenReady(entry: Entry, deadline: number, controller: AbortController): Promise<void> {
    const { signal } = controller
    const providers = this.dependencies?.get(entry.extensionId) ?? []
    signal.throwIfAborted()
    try {
      await waitFor(Promise.all(providers.map((id) => this.ensureActive(this.entries.get(id)!, deadline))), signal)
    } catch (cause) {
      signal.throwIfAborted()
      this.assertAdmission(entry)
      throw Object.assign(error('EXTENSION_SERVICE_UNAVAILABLE'), { cause })
    }
    while (this.loading.size >= EXTENSION_HOST_LIMITS.concurrency) await waitFor(Promise.race(this.loading), signal)
    this.assertAdmission(entry)
    signal.throwIfAborted()
    const work = this.activate(entry, deadline, controller)
    const settled = work.then(() => undefined, () => undefined)
    this.loading.add(settled)
    try { await work } finally { this.loading.delete(settled) }
  }

  private async activate(entry: Entry, deadline: number, controller: AbortController): Promise<void> {
    const { signal } = controller
    entry.candidate.assertArtifact()
    const directory = entry.candidate.dataDirectory
    if (fs.existsSync(directory) && (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink())) throw error('EXTENSION_PACKAGE_INVALID')
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    await this.process.start()
    this.assertAdmission(entry)
    signal.throwIfAborted()
    const cutoff = Math.min(deadline, Date.now() + EXTENSION_HOST_LIMITS.activationMs)
    entry.activation!.cutoff = cutoff
    const timer = setTimeout(() => controller.abort(error('EXTENSION_ACTIVATION_TIMEOUT')), Math.max(0, cutoff - Date.now()))
    const { assertArtifact, clientWrite: _write, ...candidate } = entry.candidate
    const identity = this.identity(entry)
    try {
      const inventory = await this.process.request('extension.activate', candidate as unknown as JsonValue, identity, () => {
        this.assertAdmission(entry)
        signal.throwIfAborted()
        if (Date.now() >= cutoff) throw error('EXTENSION_ACTIVATION_TIMEOUT')
        assertArtifact()
        this.attempted.add(entry.extensionId)
      }, cutoff, signal)
      try {
        signal.throwIfAborted()
        this.assertCurrent(entry)
        if (Date.now() >= cutoff) throw error('EXTENSION_ACTIVATION_TIMEOUT')
        if (this.closing || entry.status !== 'activating') throw error('EXTENSION_ACTIVATION_STALE')
        const verified = verifyInventory(candidate.package, inventory as unknown as ExtensionHostActivationInventory)
        if (Date.now() >= cutoff) throw error('EXTENSION_ACTIVATION_TIMEOUT')
        entry.inventory = verified
        entry.status = 'active'
      } catch (cause) {
        // IPC 可能在逻辑截止后才交付成功。撤回已完成但未发布的子进程实例。
        await this.process.request('extension.dispose', null, identity).catch((failure: unknown) => {
          this.logger.error('extension.disposal.failed', { ...identity, error: describeLogError(failure) })
        })
        throw cause
      }
    } finally { clearTimeout(timer) }
  }

  private assertCurrent(entry: Entry): void {
    if (this.entries.get(entry.extensionId) !== entry) throw error('EXTENSION_ACTIVATION_STALE')
  }
  private assertAdmission(entry: Entry): void {
    this.assertCurrent(entry)
    if (this.draining || this.closing) throw error('EXTENSION_DRAINING')
    if (!this.accepting) throw error('EXTENSION_STARTING')
  }
  private identity(entry: Entry): ExtensionActivationIdentity { return { extensionId: entry.extensionId, activationId: entry.activationId, generation: entry.generation } }
  private ready(id: string, allowInitializingRead = false): Entry {
    const entry = this.entries.get(id)
    if (this.closing || this.draining || !entry) throw error(this.draining ? 'EXTENSION_DRAINING' : 'EXTENSION_UNAVAILABLE')
    if (entry.status !== 'active' && !(allowInitializingRead && entry.status === 'activating')) {
      throw error(['registered', 'activating'].includes(entry.status) ? 'EXTENSION_STARTING' : 'EXTENSION_UNAVAILABLE')
    }
    try { entry.candidate.assertArtifact() }
    catch (cause) { this.invalidateArtifact(id); throw cause }
    return entry
  }
  /** 全宿主计划操作先同步关闭新引用；前置失败可以恢复原活动状态。 */
  beginDrain(): void { this.draining = true }
  cancelDrain(): void { if (!this.closing) { this.draining = false } }
  async drainCalls(ids: readonly string[]): Promise<void> {
    if (ids.some((id) => this.entries.get(id)?.runs.size)) throw error('EXTENSION_IN_USE')
    const deadline = performance.now() + EXTENSION_HOST_LIMITS.disposalMs
    while (ids.some((id) => this.entries.get(id)?.calls.size)) {
      if (performance.now() >= deadline) throw error('EXTENSION_IN_USE')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  /** 关闭新激活，等旧进程和已占用的激活槽位实际退出。 */
  async stopHost(): Promise<void> {
    this.accepting = false
    const pending: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      entry.status = 'disabled'
      entry.reason = undefined
      if (entry.activation) {
        pending.push(entry.activation.work)
        entry.activation.controller.abort(error('EXTENSION_ACTIVATION_STALE'))
      }
    }
    await this.process.stop()
    await Promise.allSettled(pending)
    this.attempted.clear()
    this.activeCommands.clear()
    this.bypassedPermissionWarnings.clear()
  }
  remove(id: string): void { if (this.hasReferences(id) || this.attempted.has(id)) throw error('EXTENSION_IN_USE'); this.entries.delete(id) }
  block(id: string, reason: string): void { const entry = this.entries.get(id); if (entry) { entry.status = 'blocked'; entry.reason = reason } }
  invalidateArtifact(id: string): void { const entry = this.entries.get(id); if (entry) { entry.status = 'failed'; entry.reason = 'EXTENSION_INTEGRITY_MISMATCH' } }
  /** 固定同代候选和请求预算，目录确认后分发原 callId；调用者主体留在父进程核验。 */
  async call(id: string, local: string, request: ExtensionClientCallRequest, clientId: string, signal: AbortSignal,
    receivedAt = performance.now(), principal?: AuthPrincipal): Promise<JsonValue> {
    const remaining = receivedAt + EXTENSION_HOST_LIMITS.callMs - performance.now()
    const deadline = Date.now() + remaining
    const combined = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(remaining)))])
    let dispatched = false
    try {
      if (combined.aborted || remaining <= 0) throw error('EXTENSION_CALL_TIMEOUT')
      const entry = this.entries.get(id)
      if (!entry) throw error('EXTENSION_UNAVAILABLE')
      if (entry.activationId !== request.expectedActivationId) throw error('EXTENSION_ACTIVATION_STALE')
      this.assertAdmission(entry)
      if (entry.status !== 'active') {
        if (entry.status !== 'registered' && entry.status !== 'activating') throw error(entry.reason ?? 'EXTENSION_UNAVAILABLE')
        const declared = entry.candidate.package.keiko.contributes?.commands?.find((item) => item.id === local)
        if (!declared) throw error(entry.status === 'activating' ? 'EXTENSION_STARTING' : 'EXTENSION_METHOD_NOT_FOUND')
        assertJsonValue(request.input, EXTENSION_HOST_LIMITS.gatewayRequestBytes, EXTENSION_HOST_LIMITS.gatewayResponseDepth)
        await waitFor(this.ensureActive(entry), combined)
      }
      this.assertCurrent(entry)
      this.ready(id)
      if (combined.aborted || Date.now() >= deadline) throw error('EXTENSION_CALL_TIMEOUT')
      return await waitFor(this.invoke(entry, local, request.input, request.callId, { clientId, principal }, combined, deadline,
        () => { dispatched = true }), combined)
    } catch (cause) {
      if (isKeikoError(cause)) {
        throw new KeikoError({ code: cause.code, message: redactSensitiveText(cause.message).slice(0, 2048),
          operationId: cause.operationId ?? request.callId, outcome: cause.outcome, details: cause.details })
      }
      const code = combined.aborted ? 'EXTENSION_CALL_TIMEOUT' : (cause as { code?: string } | null)?.code ?? 'EXTENSION_CALL_FAILED'
      const { message } = getGatewayHttpError(code)
      throw new KeikoError({ code, message: dispatched ? `${message}，结果未确认` : message,
        operationId: request.callId, outcome: dispatched ? 'unknown' : 'not-dispatched' })
    }
  }
  private async invoke(entry: Entry, local: string, input: JsonValue, callId: string,
    owner: { clientId: string; principal?: AuthPrincipal }, signal: AbortSignal, deadline: number, onDispatch: () => void): Promise<JsonValue> {
    assertJsonValue(input, EXTENSION_HOST_LIMITS.gatewayRequestBytes, EXTENSION_HOST_LIMITS.gatewayResponseDepth)
    const declaration = entry.inventory?.commands.find((item) => item.id === local)
    if (!declaration) throw error('EXTENSION_METHOD_NOT_FOUND')
    if (entry.calls.has(callId)) throw error('EXTENSION_CALL_CONFLICT')
    entry.calls.add(callId); entry.references++
    this.activeCommands.set(callId, { extensionId: entry.extensionId, activationId: entry.activationId, principal: owner.principal })
    try {
      const output = await this.process.request('invoke', { kind: 'commands', localId: local, input, callId, clientId: owner.clientId }, this.identity(entry), () => {
        this.assertAdmission(entry)
        this.ready(entry.extensionId)
        if (signal.aborted || Date.now() >= deadline) throw error('EXTENSION_CALL_TIMEOUT')
        onDispatch()
      }, deadline, signal)
      try {
        assertJsonValue(output)
      } catch {
        throw new KeikoError({ code: 'EXTENSION_CALL_RESULT_INVALID', message: '扩展返回结果不是合法的有界 JSON', outcome: 'known' })
      }
      if (!['active', 'draining'].includes(entry.status)) throw new KeikoError({ code: 'EXTENSION_ACTIVATION_STALE', message: '扩展激活身份已失效', outcome: 'known' })
      return output
    } finally { this.activeCommands.delete(callId); entry.calls.delete(callId); entry.references-- }
  }
  beginClose(): void { this.closing = true; this.draining = true }
  async close(): Promise<void> { this.beginClose(); await this.stopHost(); await Promise.allSettled([...this.gatewayWork, ...this.configurationWork]) }
}
/** 父进程核对已注册的命令贡献和静态声明；模型工具已对外封口，禁止非空上报。 */
function verifyInventory(pkg: ExtensionCandidate['package'], inventory: ExtensionHostActivationInventory): ExtensionHostActivationInventory {
  if (!inventory || !Array.isArray(inventory.commands) || !Array.isArray(inventory.tools) || inventory.tools.length > 0) throw error('EXTENSION_REGISTRATION_INVALID')
  const contributes = { ...pkg.keiko.contributes, commands: inventory.commands }
  validateExtensionPackage({ ...pkg, keiko: { ...pkg.keiko, contributes } })
  for (const declared of pkg.keiko.contributes?.commands ?? []) {
    const actual = contributes.commands.find((entry) => entry.id === declared.id)
    if (!actual || canonicalJsonValue(actual) !== canonicalJsonValue(declared)) throw error('EXTENSION_REGISTRATION_INVALID')
  }
  return inventory
}

/** 取消当前等待，物理工作继续由其所有者跟踪。 */
async function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })])
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
}

function error(code: string): Error { return Object.assign(new Error(code), { code }) }
