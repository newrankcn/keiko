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
  activatesAtStartup, describeExtensionTool, type ExtensionHostInvocation, type ExtensionToolOwner, type JsonObject,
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
  tools: HostToolDescriptor[]
  inventory?: ExtensionHostActivationInventory
  activation?: { ready: Promise<void>; work: Promise<void>; controller: AbortController; cutoff?: number }
  runs: Map<string, string>
}
/** 父进程维护扩展状态与在途调用；Run 仅在实际使用工具时取得扩展引用。 */
export class ExtensionHostRuntime implements ExtensionToolPort {
  readonly process: ExtensionHostProcess
  private readonly entries = new Map<string, Entry>()
  private readonly generations = new Map<string, number>()
  private readonly attempted = new Set<string>()
  readonly initializationFailures = new Set<string>()
  private draining = false
  private closing = false
  private operations?: (input: ExtensionOperationRequest, signal: AbortSignal, execution?: ExtensionOperationExecutionContext) => Promise<JsonValue>
  private readonly activeCalls = new Map<string, ExtensionActivationIdentity & {
    kind: 'commands' | 'tools'; signal: AbortSignal; principal?: AuthPrincipal
  }>()
  private readonly runs = new Map<string, {
    owner: ExtensionToolOwner; visible: Map<string, string>; held: Set<Entry>; dispatched: Set<string>
  }>()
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
    const origin = input.originCallId === undefined ? undefined : this.activeCalls.get(input.originCallId)
    if (input.originCallId !== undefined && (!origin || origin.signal.aborted || origin.extensionId !== scope.extensionId ||
      origin.activationId !== scope.activationId || origin.generation !== scope.generation)) {
      throw new KeikoError({ code: 'PERMISSION_DENIED', message: '调用上下文无效、已结束或归属不匹配', outcome: 'not-dispatched' })
    }
    // 模型工具不携带可验证的用户主体。Full 只豁免工具审批，不能授予业务权限。
    const principal = origin?.principal
    if (origin?.kind === 'tools' && (definition.effect !== 'read' || definition.permission !== null)) {
      throw new KeikoError({ code: 'PERMISSION_DENIED', message: '工具调用仅允许免权限点的基础只读操作', outcome: 'not-dispatched' })
    }
    if (principal && definition.permission !== null && !principalHasPermission(principal, definition.permission)) {
      throw new KeikoError({ code: 'PERMISSION_DENIED', message: '当前账号缺少执行此操作的权限', outcome: 'not-dispatched' })
    }
    const assertExtensionPermission = (required: ExtensionOperationPermission): void => {
      if (required === null) return
      if (origin?.kind === 'tools') throw new KeikoError({ code: 'PERMISSION_DENIED', message: '工具调用没有用户授权', outcome: 'not-dispatched' })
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
  /** 静态贡献可在激活前审阅；只读目录不触发导入，也不取得生命周期引用。 */
  describeTools(id: string): readonly HostToolDescriptor[] | undefined {
    const entry = this.entries.get(id)
    if (!entry?.candidate.entryPath || !['registered', 'activating', 'active'].includes(entry.status)) return undefined
    return structuredClone(entry.tools)
  }

  /** 枚举本轮已应用的候选；排空、启动恢复和故障期间不为新 Run 发布不可用目录。 */
  async prepareTools(signal: AbortSignal): Promise<readonly ExtensionToolSnapshot[]> {
    signal.throwIfAborted()
    if (!this.accepting || this.draining || this.closing) return []
    return [...this.entries.values()].flatMap((entry) => (this.describeTools(entry.extensionId) ?? []).map((tool) => ({
      ...tool, digest: entry.candidate.artifact.digest, activationId: entry.activationId, generation: entry.generation,
    })))
  }

  /** Run 接管只登记可信归属与可见范围，原实例随后退场不会打断无关对话。 */
  holdTools(tools: readonly ExtensionToolSnapshot[], owner: ExtensionToolOwner): () => void {
    const { runId, agentId, sessionId } = owner
    if (this.runs.has(runId)) throw error('RUN_DEPENDENCY_CHANGED')
    const held = new Set<Entry>()
    const visible = new Map(tools.map((tool) => [tool.name, tool.activationId]))
    this.runs.set(runId, { owner: { runId, agentId, sessionId }, visible, held, dispatched: new Set() })
    return () => {
      if (this.runs.get(runId)?.held !== held) return
      this.runs.delete(runId)
      for (const entry of held) { entry.runs.delete(runId); entry.references-- }
    }
  }

  /** 同时核对本轮可见身份和当前目录；不按包名将失效调用转交给新代。 */
  private toolEntry(tool: ExtensionToolSnapshot, runId: string, acquire = false): Entry {
    const entry = this.entries.get(tool.extensionId), run = this.runs.get(runId)
    const { digest, activationId, generation, ...descriptor } = tool
    const expected = entry?.tools.find((item) => item.name === tool.name)
    if (!run || !entry || !expected || this.closing || !this.accepting || !entry.candidate.entryPath ||
      !['registered', 'activating', 'active'].includes(entry.status) || run.visible.get(tool.name) !== activationId ||
      entry.activationId !== activationId || entry.generation !== generation || entry.candidate.artifact.digest !== digest ||
      canonicalJsonValue(expected) !== canonicalJsonValue(descriptor)) throw error('RUN_DEPENDENCY_CHANGED')
    if (!run.held.has(entry)) {
      if (!acquire || this.draining) throw error('RUN_DEPENDENCY_CHANGED')
      run.held.add(entry)
      entry.runs.set(runId, run.owner.agentId)
      entry.references++
    }
    return entry
  }

  /** 参数核验后、审批前同步占用目标实例；并发调用及审批恢复共用同一引用。 */
  retainTool(tool: ExtensionToolSnapshot, runId: string): void { this.toolEntry(tool, runId, true) }

  /** 仅取消当前调用的等待，不取消同代其他调用共享的激活。 */
  async activateTool(tool: ExtensionToolSnapshot, runId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const entry = this.toolEntry(tool, runId)
    try {
      await waitFor(this.ensureActive(entry), signal)
      signal.throwIfAborted()
      this.toolEntry(tool, runId)
      this.ready(entry.extensionId)
    } catch (cause) {
      signal.throwIfAborted()
      throw Object.assign(error('RUN_DEPENDENCY_CHANGED'), { cause })
    }
  }

  /** 只在 running 意图落盘后分发；发送队列出队时再核验实例、产物、取消及截止时间。 */
  async invokeTool(tool: ExtensionToolSnapshot, input: JsonObject,
    call: { runId: string; toolCallId: string; deadline: number; signal: AbortSignal }): Promise<JsonValue> {
    const entry = this.toolEntry(tool, call.runId)
    const run = this.runs.get(call.runId)!
    if (entry.status !== 'active' || !entry.inventory) throw error('RUN_DEPENDENCY_CHANGED')
    if (run.dispatched.has(call.toolCallId)) throw error('TOOL_CALL_CONFLICT')
    if (call.signal.aborted || !Number.isFinite(call.deadline) || Date.now() >= call.deadline) throw error('TOOL_TIMEOUT')
    assertJsonValue(input)
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'secretBindings') ||
        !validateExtensionValue(tool.parameters, input)) throw error('TOOL_ARGUMENT_INVALID')
    const callId = crypto.randomUUID()
    const invocation = { kind: 'tools', localId: tool.toolId, input: structuredClone(input), callId,
      ...run.owner, toolCallId: call.toolCallId } satisfies ExtensionHostInvocation
    run.dispatched.add(call.toolCallId)
    entry.calls.add(callId); entry.references++
    let dispatched = false
    try {
      const output = await this.process.request('invoke', invocation, this.identity(entry), () => {
        this.toolEntry(tool, call.runId)
        this.ready(entry.extensionId)
        if (call.signal.aborted || Date.now() >= call.deadline) throw error('TOOL_TIMEOUT')
        this.activeCalls.set(callId, { ...this.identity(entry), kind: 'tools', signal: call.signal })
        dispatched = true
      }, call.deadline, call.signal)
      this.toolEntry(tool, call.runId)
      if (call.signal.aborted || Date.now() >= call.deadline) throw error('TOOL_TIMEOUT')
      assertJsonValue(output)
      return output
    } catch (cause) {
      const failure = cause as { code?: string; outcome?: string; dispatched?: boolean } | null
      if (dispatched && tool.effect !== 'read' && failure?.dispatched !== false && failure?.outcome !== 'not-dispatched') throw error('TOOL_OUTCOME_UNKNOWN')
      if (failure?.code === 'EXTENSION_ACTIVATION_STALE' || failure?.code === 'EXTENSION_METHOD_NOT_FOUND') throw error('RUN_DEPENDENCY_CHANGED')
      throw cause
    } finally { this.activeCalls.delete(callId); entry.calls.delete(callId); entry.references-- }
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
      tools: (candidate.package.keiko.contributes?.tools ?? []).map((tool) => describeExtensionTool(candidate.package, tool)),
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
    this.activeCalls.clear()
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
    if (entry.calls.has(callId) || this.activeCalls.has(callId)) throw error('EXTENSION_CALL_CONFLICT')
    entry.calls.add(callId); entry.references++
    this.activeCalls.set(callId, { ...this.identity(entry), kind: 'commands', signal, principal: owner.principal })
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
    } finally { this.activeCalls.delete(callId); entry.calls.delete(callId); entry.references-- }
  }
  beginClose(): void { this.closing = true; this.draining = true }
  async close(): Promise<void> { this.beginClose(); await this.stopHost(); await Promise.allSettled([...this.gatewayWork, ...this.configurationWork]) }
}
/** 命令允许动态贡献；工具必须恰好覆盖清单，由父进程重新派生全部归属和元数据。 */
function verifyInventory(pkg: ExtensionCandidate['package'], inventory: ExtensionHostActivationInventory): ExtensionHostActivationInventory {
  if (!inventory || !Array.isArray(inventory.commands) || !Array.isArray(inventory.tools)) throw error('EXTENSION_REGISTRATION_INVALID')
  const tools = (pkg.keiko.contributes?.tools ?? []).map((tool) => describeExtensionTool(pkg, tool))
  const pending = new Map(tools.map((tool) => [tool.toolId, tool]))
  for (const actual of inventory.tools) {
    const expected = pending.get(actual?.toolId)
    if (!expected || canonicalJsonValue(expected) !== canonicalJsonValue(actual)) throw error('EXTENSION_REGISTRATION_INVALID')
    pending.delete(actual.toolId)
  }
  if (pending.size) throw error('EXTENSION_REGISTRATION_INVALID')
  const contributes = { ...pkg.keiko.contributes, commands: inventory.commands }
  validateExtensionPackage({ ...pkg, keiko: { ...pkg.keiko, contributes } })
  for (const declared of pkg.keiko.contributes?.commands ?? []) {
    const actual = contributes.commands.find((entry) => entry.id === declared.id)
    if (!actual || canonicalJsonValue(actual) !== canonicalJsonValue(declared)) throw error('EXTENSION_REGISTRATION_INVALID')
  }
  return { commands: inventory.commands, tools }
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
