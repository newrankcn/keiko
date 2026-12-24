import { EXTENSION_API_VERSION, EXTENSION_ENFORCE_PERMISSIONS, EXTENSION_OPERATIONS, satisfiesExtensionVersion, KeikoError, isKeikoError,
  isExtensionPermission, hasExtensionOperationPermission,
  type ExtensionHostEnvironment, type ExtensionBusinessApi, type ExtensionContext, type ExtensionHandler,
  type ExtensionModule, type Disposable, type JsonValue,
  type ExtensionOperationId, type ExtensionOperationArguments, type ExtensionOperationPermission, type ExtensionPermission, type RequestOptions,
  type ExtensionCallContext, type ExtensionCallableOptions, type ExtensionCommandDeclaration,
  type HostToolDescriptor, type ExtensionServiceRegistry, type ExtensionToolCallContext, type ExtensionToolRegistration, type JsonObject,
  assertJsonValue, canonicalJsonValue, describeExtensionTool, validateExtensionValue, isExtensionLocalId,
} from '@keiko/protocol/extension/host'
import { ExtensionResourceScope } from './extension-scope.js'

type Callable = { declaration: ExtensionCommandDeclaration; handler: ExtensionHandler }
const unsupported = (): never => { throw failure('FEATURE_UNSUPPORTED') }
const unavailableServices: ExtensionServiceRegistry = Object.freeze({ get: unsupported, require: unsupported, provide: unsupported })

/** 持有单次激活的上下文、注册和资源，退出时统一使门面失效。 */
export class ExtensionInstance {
  readonly context: ExtensionContext
  private readonly scope = new ExtensionResourceScope()
  private state: 'loading' | 'configuring' | 'activating' | 'active' | 'closed' = 'loading'
  private readonly commands = new Map<string, Callable>()
  private readonly tools = new Map<string, { descriptor: HostToolDescriptor; execute: ExtensionToolRegistration['execute'] }>()
  private readonly registeredToolIds = new Set<string>()
  private invalidToolRegistration = false
  private readonly work = new Set<Promise<unknown>>()
  private readonly iterators = new Set<AsyncIterator<unknown>>()
  private module?: ExtensionModule
  private disposal?: Promise<void>
  private readonly enforcePermissions: boolean

  constructor(private readonly environment: ExtensionHostEnvironment) {
    if (!satisfiesExtensionVersion(EXTENSION_API_VERSION, environment.manifest.api)) throw failure('API_VERSION_UNSUPPORTED')
    this.enforcePermissions = environment.enforcePermissions ?? EXTENSION_ENFORCE_PERMISSIONS
    const subscriptions = new Proxy<Disposable[]>([], { set: (target, key, value, receiver) => {
      if (/^\d+$/.test(String(key))) {
        this.assertValid()
        if (!value || typeof value.dispose !== 'function') throw failure('INVALID_ARGUMENTS')
        this.scope.add(() => value.dispose())
      }
      return Reflect.set(target, key, value, receiver)
    } })
    const services = environment.services ?? unavailableServices
    const scopedServices: ExtensionServiceRegistry = Object.freeze({
      get: <T>(id: string) => { this.assertValid(); return services.get<T>(id) },
      require: <T>(id: string) => { this.assertValid(); return services.require<T>(id) },
      provide: <T>(id: string, service: T) => { this.assertValid(); services.provide(id, service) },
    })
    const common = { extension: freeze({ ...environment.extension }), configuration: freeze(structuredClone(environment.configuration)),
      signal: this.scope.controller.signal, logger: environment.logger, subscriptions, services: scopedServices,
      permissions: Object.freeze({ has: (permission: ExtensionPermission) => this.granted(permission) }) }
    const execute = (id: string, input: JsonValue, options?: RequestOptions) => this.call(id, input, options)
    if (environment.runtime === 'host') {
      if (!environment.extensionDirectory || !environment.dataDirectory || !environment.secrets) throw failure('INVALID_ARGUMENTS')
      const secrets = environment.secrets
      this.context = Object.freeze({ ...common, runtime: 'host', extensionDirectory: environment.extensionDirectory,
        commands: Object.freeze({ execute, register: (id: string, handler: ExtensionHandler, options?: ExtensionCallableOptions) => this.register(id, handler, options) }),
        tools: Object.freeze({ register: (tool: ExtensionToolRegistration) => this.registerTool(tool) }),
        api: this.createBusinessApi(), dataDirectory: environment.dataDirectory,
        secrets: Object.freeze({
          get: (key: string) => { this.assertValid(); return this.track(secrets.get(key)) },
          store: (key: string, value: string) => { if (this.state !== 'configuring') this.assertActive(); return this.track(secrets.store(key, value)) },
          delete: (key: string) => { if (this.state !== 'configuring') this.assertActive(); return this.track(secrets.delete(key)) },
        }) })
    } else {
      if (!environment.ui) throw failure('INVALID_ARGUMENTS')
      this.context = Object.freeze({ ...common, runtime: 'client', ui: environment.ui,
        commands: Object.freeze({ execute }) })
    }
  }

  /** 贡献和分域服务通过校验后才进入活动状态。部分初始化只释放已登记的资源。 */
  async activate(module: ExtensionModule, install: (activate: () => Promise<void>) => Promise<void>): Promise<void> {
    if (this.state !== 'loading' || typeof module.activate !== 'function') throw failure('EXTENSION_CONTRIBUTION_INVALID')
    this.state = 'activating'
    try {
      await this.track(install(async () => {
        this.assertValid()
        await module.activate(this.context)
        this.assertValid()
        if (this.context.runtime === 'host') {
          if (this.environment.manifest.contributes?.commands?.some(({ id }) => !this.commands.has(id))) throw failure('EXTENSION_REGISTRATION_INVALID')
        }
      }))
      this.assertValid()
      if (this.context.runtime === 'host' && (this.invalidToolRegistration ||
        this.environment.manifest.contributes?.tools?.some(({ id }) => !this.tools.has(id)))) throw failure('EXTENSION_REGISTRATION_INVALID')
      this.module = module
      this.state = 'active'
    } catch (error) {
      await this.close().catch(() => undefined)
      throw error
    }
  }

  /** 只写输入独立执行；配置作用域不激活业务、不开放注册，也不调用 deactivate。 */
  async configure(module: ExtensionModule, input: Readonly<import('@keiko/protocol/extension').JsonObject>): Promise<void> {
    if (this.state !== 'loading' || this.context.runtime !== 'host' || typeof module.configure !== 'function') throw failure('FEATURE_UNSUPPORTED')
    const declaration = this.environment.manifest.contributes?.configuration?.inputSchema
    checkJson(input, 256 * 1024)
    if (!declaration || !validateExtensionValue(declaration, input)) throw failure('INVALID_ARGUMENTS')
    this.state = 'configuring'
    const { extension, dataDirectory, secrets, signal, logger, subscriptions } = this.context
    try {
      await this.track(Promise.resolve().then(() => module.configure!(freeze(structuredClone(input)),
        Object.freeze({ extension, dataDirectory, secrets, signal, logger, subscriptions }))))
    } finally { await this.close() }
  }

  /** 实际值在调用时校验；激活成功并不证明将来的 handler 返回值合法。 */
  invoke(localId: string, input: JsonValue,
    call: ExtensionCallContext): Promise<JsonValue> {
    this.assertActive()
    this.assertEnvironment('host')
    const registered = this.commands.get(localId)
    if (!registered) throw failure('EXTENSION_METHOD_NOT_FOUND')
    const { handler } = registered
    checkJson(input, 256 * 1024)
    if (call.signal.aborted) throw failure('CALL_CANCELLED')
    const signal = AbortSignal.any([call.signal, this.scope.controller.signal])
    return this.track(Promise.resolve().then(async () => {
      this.assertActive()
      if (signal.aborted) throw failure('CALL_CANCELLED')
      let result: JsonValue
      try {
        result = await handler(input, Object.freeze({ callId: call.callId, signal }))
      } catch (cause) {
        if (isKeikoError(cause)) throw cause
        const message = cause instanceof Error && cause.message ? cause.message.slice(0, 2048) : '扩展处理器执行失败'
        throw new KeikoError({ code: 'EXTENSION_CALL_FAILED', message, operationId: call.callId, outcome: 'known' })
      }
      try {
        checkJson(result, 32 * 1024 * 1024)
      } catch {
        throw new KeikoError({ code: 'EXTENSION_RESULT_INVALID', message: '扩展处理器结果不是合法的有界 JSON', operationId: call.callId, outcome: 'known' })
      }
      return result
    }))
  }

  /** 交付已激活的纯数据注册快照，处理器留在所属子进程。 */
  inventory(): { commands: ExtensionCommandDeclaration[]; tools: HostToolDescriptor[] } {
    this.assertActive()
    const inventory = { commands: [...this.commands.values()].map(({ declaration }) => declaration),
      tools: [...this.tools.values()].map(({ descriptor }) => descriptor) }
    // 在实例边界拒绝超出单帧预算的动态贡献，不让发送异常终止整个共享宿主。
    assertJsonValue(inventory)
    return inventory
  }

  /** 只分发给本代已登记的处理器。身份不从 input 取值，也不向作者暴露 IPC 载荷。 */
  invokeTool(localId: string, input: JsonObject, call: ExtensionToolCallContext): Promise<JsonValue> {
    this.assertActive(); this.assertEnvironment('host')
    const registered = this.tools.get(localId)
    if (!registered) throw failure('EXTENSION_METHOD_NOT_FOUND')
    assertJsonValue(input)
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.hasOwn(input, 'secretBindings') ||
        !validateExtensionValue(registered.descriptor.parameters, input)) throw failure('TOOL_ARGUMENT_INVALID')
    const { callId, agentId, sessionId, runId, toolCallId } = call
    const signal = AbortSignal.any([call.signal, this.scope.controller.signal])
    const { execute } = registered
    return this.track(Promise.resolve().then(async () => {
      this.assertActive()
      if (signal.aborted) throw failure('CALL_CANCELLED')
      let result: JsonValue
      try { result = await execute(input, Object.freeze({ callId, agentId, sessionId, runId, toolCallId, signal })) }
      catch {
        throw new KeikoError({ code: 'EXTENSION_CALL_FAILED', message: '扩展工具执行失败', operationId: callId,
          outcome: registered.descriptor.effect === 'read' ? 'known' : 'unknown' })
      }
      try { assertJsonValue(result); return structuredClone(result) }
      catch { throw new KeikoError({ code: 'EXTENSION_RESULT_INVALID', message: '扩展工具必须返回有界 JSON', operationId: callId, outcome: 'unknown' }) }
    }))
  }

  /** Client 动作受当前激活约束。退场会等待已开始的动作和资源清理。 */
  async runClientAction(handler: () => void | Promise<void>): Promise<void> {
    this.assertActive()
    this.assertEnvironment('client')
    await this.track(Promise.resolve().then(() => {
      this.assertActive()
      return handler()
    }))
  }

  /** 同步关闭门面和信号，宿主随后等待实际工作和清理。 */
  invalidate(): void { this.state = 'closed'; this.scope.invalidate() }

  /** 先封闭门面，再等待物理工作，最后运行 deactivate 与逆序资源清理。 */
  close(): Promise<void> {
    if (this.disposal) return this.disposal
    this.invalidate()
    this.disposal = Promise.resolve().then(async () => {
      await Promise.allSettled([...this.work, ...[...this.iterators].map(async (iterator) => { await iterator.return?.() })])
      this.iterators.clear()
      const failures: unknown[] = []
      try { await this.module?.deactivate?.() } catch (error) { failures.push(error) }
      try { await this.scope.dispose() } catch (error) { failures.push(error) }
      this.commands.clear()
      this.tools.clear()
      this.registeredToolIds.clear()
      if (failures.length) throw new AggregateError(failures, 'Extension 资源未完整释放')
    })
    return this.disposal
  }

  private assertValid(): void { if (this.state === 'closed') throw failure('EXTENSION_ACTIVATION_STALE') }
  private assertActive(): void { this.assertValid(); if (this.state !== 'active') throw failure(this.state === 'configuring' ? 'FEATURE_UNSUPPORTED' : 'EXTENSION_NOT_READY') }
  private assertEnvironment(runtime: 'host' | 'client'): void { if (this.environment.runtime !== runtime) throw failure('FEATURE_UNSUPPORTED') }
  private granted(permission: ExtensionPermission): boolean {
    this.assertValid()
    if (this.state === 'configuring' || this.environment.runtime !== 'host' || !isExtensionPermission(permission)) return false
    if (!this.enforcePermissions) return true
    return hasExtensionOperationPermission(this.environment.manifest.permissions, this.environment.approvedPermissions, permission)
  }
  private grantedOperation(permission: ExtensionOperationPermission): boolean {
    this.assertValid()
    if (this.state === 'configuring' || this.environment.runtime !== 'host') return false
    if (permission === null) return true
    if (!this.enforcePermissions) return true
    return hasExtensionOperationPermission(this.environment.manifest.permissions, this.environment.approvedPermissions, permission)
  }
  private track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work)
    return work.finally(() => this.work.delete(work))
  }
  /** Host 贡献随本次激活整批公布，已公布的目录在退场前保持固定。 */
  private registration(remove: () => void): Disposable {
    const dispose = this.scope.add(remove)
    return Object.freeze({ dispose: () => {
      if (this.state === 'active') throw failure('EXTENSION_REGISTRATION_INVALID')
      return dispose()
    } })
  }
  private register(localId: string, handler: ExtensionHandler, options?: ExtensionCallableOptions): Disposable {
    this.assertEnvironment('host')
    if (this.state !== 'activating' || !isExtensionLocalId(localId) || typeof handler !== 'function' ||
      this.commands.has(localId) || this.commands.size >= 256) throw failure('EXTENSION_REGISTRATION_INVALID')
    const declared = this.environment.manifest.contributes?.commands?.find(({ id }) => id === localId)
    const title = declared?.title ?? options?.title
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 1024)) throw failure('EXTENSION_REGISTRATION_INVALID')
    const declaration = freeze(structuredClone({ id: localId, ...(title !== undefined ? { title } : {}) }))
    this.commands.set(localId, { declaration, handler })
    return this.registration(() => { this.commands.delete(localId) })
  }

  /** 只绑定清单内的函数，即使作者捕获注册错误也不能发布不完整或矛盾的目录。 */
  private registerTool(tool: ExtensionToolRegistration): Disposable {
    this.assertEnvironment('host')
    if (this.state !== 'activating') throw failure('EXTENSION_REGISTRATION_INVALID')
    try {
      const { id, execute, ...metadata } = tool
      const declared = this.environment.manifest.contributes?.tools?.find((item) => item.id === id)
      if (!declared || this.registeredToolIds.has(id) || typeof execute !== 'function' ||
        canonicalJsonValue({ ...declared, ...metadata }) !== canonicalJsonValue(declared)) throw failure('EXTENSION_REGISTRATION_INVALID')
      const descriptor = freeze(describeExtensionTool(this.environment.extension, declared))
      this.registeredToolIds.add(id)
      this.tools.set(id, { descriptor, execute })
      return this.registration(() => { this.tools.delete(id) })
    } catch {
      this.invalidToolRegistration = true
      throw failure('EXTENSION_REGISTRATION_INVALID')
    }
  }

  /** Host 业务闭包直接绑定本次激活，激活期间只准入登记为 read 的普通操作。 */
  private createBusinessApi(): Readonly<ExtensionBusinessApi> {
    const api: Record<string, unknown> = {}
    for (const [operation, definition] of Object.entries(EXTENSION_OPERATIONS)) {
      const parts = operation.split('.'), name = parts.pop()!
      let namespace = api
      for (const part of parts) namespace = (namespace[part] ??= {}) as Record<string, unknown>
      namespace[name] = (...args: unknown[]) => {
        this.assertValid()
        if (this.state !== 'activating' || definition.effect !== 'read') this.assertActive()
        if (!this.grantedOperation(definition.permission)) throw failure('PERMISSION_DENIED')
        if (args.length < definition.arguments || args.length > definition.arguments + 1) throw failure('INVALID_ARGUMENTS')
        const options = args[definition.arguments] as RequestOptions | undefined
        checkOptions(options, definition.idempotent === true)
        const callOptions = { ...options, signal: AbortSignal.any([this.scope.controller.signal, ...(options?.signal ? [options.signal] : [])]) }
        return this.track(this.environment.operations.invoke(operation as ExtensionOperationId,
          args as ExtensionOperationArguments<ExtensionOperationId>, callOptions))
      }
    }
    ;(api.runs as Record<string, unknown>).watch = (id: string, input: import('@keiko/protocol/extension').RunWatchInput, options?: RequestOptions) => this.watch(null,
      (signal) => this.environment.operations.watchRun(id, input, { signal }), options)
    ;((api.sessions as Record<string, unknown>).inputs as Record<string, unknown>).watch = (id: string, options?: RequestOptions) => this.watch(null,
      (signal) => this.environment.operations.watchInputs(id, { signal }), options)
    return freeze(api) as unknown as Readonly<ExtensionBusinessApi>
  }

  private call(id: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue> {
    this.assertActive()
    checkOptions(options, false); checkJson(input, 256 * 1024)
    if (!isExtensionLocalId(id)) throw failure('INVALID_ARGUMENTS')
    const signal = AbortSignal.any([this.scope.controller.signal, ...(options?.signal ? [options.signal] : [])])
    if (signal.aborted) throw failure('CALL_CANCELLED')
    return this.track(this.environment.call(id, input, { signal }))
  }

  private watch<T>(permission: ExtensionOperationPermission, open: (signal: AbortSignal) => AsyncIterable<T>, options?: RequestOptions): AsyncIterable<T> {
    this.assertValid(); this.assertEnvironment('host'); this.assertActive()
    if (!this.grantedOperation(permission)) throw failure('PERMISSION_DENIED')
    checkOptions(options, false)
    return { [Symbol.asyncIterator]: () => {
      this.assertActive()
      const controller = new AbortController()
      const signal = AbortSignal.any([this.scope.controller.signal, controller.signal, ...(options?.signal ? [options.signal] : [])])
      const subscription: AsyncIterator<T> = {
        next: (...args) => iterator.next(...args),
        return: async () => { controller.abort('iterator-closed'); try { return await iterator.return() } finally { this.iterators.delete(subscription) } },
        throw: async (cause) => { controller.abort('iterator-closed'); try { return await iterator.throw(cause) } finally { this.iterators.delete(subscription) } },
      }
      const iterator: AsyncGenerator<T, void, unknown> = (async function* (owner: ExtensionInstance) {
        try { for await (const item of open(signal)) { owner.assertActive(); signal.throwIfAborted(); yield item } }
        finally { controller.abort('iterator-closed'); owner.iterators.delete(subscription) }
      })(this)
      this.iterators.add(subscription)
      return subscription
    } }
  }
}

function failure(code: string, outcome: 'not-dispatched' | 'known' = 'not-dispatched'): KeikoError {
  return new KeikoError({ code, message: code, outcome })
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
function checkJson(value: unknown, bytes: number): void {
  try { assertJsonValue(value, bytes, 128) }
  catch (error) { throw failure((error as { code?: string }).code === 'EXTENSION_PAYLOAD_TOO_LARGE' ? 'MESSAGE_TOO_LARGE' : 'INVALID_ARGUMENTS') }
}
function checkOptions(value: unknown, idempotent: boolean): void {
  if (value === undefined && !idempotent) return
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some((key) => !['signal', ...(idempotent ? ['idempotencyKey'] : [])].includes(key))) throw failure('INVALID_ARGUMENTS')
  const options = value as { signal?: AbortSignal; idempotencyKey?: string }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) throw failure('INVALID_ARGUMENTS')
  if (idempotent && (typeof options.idempotencyKey !== 'string' || !options.idempotencyKey || options.idempotencyKey.length > 256 ||
    options.idempotencyKey.trim() !== options.idempotencyKey || /[\u0000-\u001f\u007f]/.test(options.idempotencyKey))) throw failure('INVALID_ARGUMENTS')
}
