import crypto from 'node:crypto'
import { ExtensionInstance } from './extension-instance.js'
import { ExtensionCordisDomain } from './cordis-domain.js'
import { createExtensionModuleLoader } from './extension-modules.js'
import { extensionSecrets } from './extension-secrets.js'
import { KeikoError, type ExtensionOperationPort, type ExtensionModule } from '@keiko/protocol/extension/host'
import { validateExtensionPackage } from '@keiko/protocol/extension/host'
import type { ExtensionActivationIdentity, ExtensionHostInvocation, ExtensionHostCandidate, JsonValue, ExtensionLogger } from '@keiko/protocol/extension/host'
export { ExtensionIpcChannel, extensionBounded } from './ipc.js'
export { ExtensionInstance } from './extension-instance.js'
export { createExtensionModuleLoader, extensionCreateRequire } from './extension-modules.js'

interface Instance {
  identity: ExtensionActivationIdentity
  instance: ExtensionInstance
  loader: ReturnType<typeof createExtensionModuleLoader>
  cordis?: ReturnType<ExtensionCordisDomain['scope']>
}
/** 共享子进程只装配实例门面；业务操作及授权由父进程再次核验。 */
export class ExtensionRuntime {
  private readonly domain = new ExtensionCordisDomain()
  private readonly instances = new Map<string, Instance>()
  private readonly configurationCalls = new Set<Promise<void>>()
  private readonly configurationController = new AbortController()
  private closing = false
  constructor(private readonly keikoVersion: string, private readonly logger: (identity: ExtensionActivationIdentity) => ExtensionLogger,
    private readonly operations: (identity: ExtensionActivationIdentity, lifetime: AbortSignal) => ExtensionOperationPort) {}

  private create(candidate: ExtensionHostCandidate, identity: ExtensionActivationIdentity, configure = false): Instance {
    validateExtensionPackage(candidate.package, { keikoVersion: this.keikoVersion })
    if (!candidate.entryPath) throw failure('EXTENSION_CONTRIBUTION_INVALID')
    const controller = new AbortController()
    const cordis = configure ? undefined : this.domain.scope(identity.extensionId, candidate.package.keiko.services?.host)
    const instance: ExtensionInstance = new ExtensionInstance({ runtime: 'host', services: cordis?.services, extension: { name: candidate.package.name, version: candidate.package.version,
      api: candidate.package.keiko.api, activationId: identity.activationId }, manifest: candidate.package.keiko, approvedPermissions: candidate.approvedPermissions,
      configuration: candidate.configuration.values, logger: this.logger(identity),
      extensionDirectory: candidate.extensionDirectory,
      dataDirectory: candidate.dataDirectory, secrets: extensionSecrets(candidate.dataDirectory),
      operations: this.operations(identity, controller.signal),
      call: (localId, input, options) => instance.invoke(localId, input, { callId: crypto.randomUUID(), signal: options?.signal ?? instance.context.signal }),
    })
    instance.context.subscriptions.push({ dispose: () => controller.abort('extension-closed') })
    return { identity, instance, loader: createExtensionModuleLoader(), cordis }
  }
  /** 配置使用独立模块和局部作用域，结束后失效，不执行 activate。 */
  async configure(candidate: ExtensionHostCandidate, input: Record<string, JsonValue>, signal: AbortSignal): Promise<JsonValue> {
    if (this.closing) throw failure('EXTENSION_ACTIVATION_STALE')
    const record = this.create(candidate, { extensionId: candidate.package.name, activationId: crypto.randomUUID(), generation: 0 }, true)
    const combined = AbortSignal.any([signal, this.configurationController.signal])
    const abort = () => { void record.instance.close().catch(() => undefined) }
    combined.addEventListener('abort', abort, { once: true })
    const work = (async () => {
      combined.throwIfAborted()
      const module = await record.loader.load(candidate.entryPath!)
      combined.throwIfAborted()
      await record.instance.configure(module, input)
    })()
    this.configurationCalls.add(work)
    try { await work; return null }
    finally {
      combined.removeEventListener('abort', abort)
      try { await record.instance.close() }
      finally { record.loader.dispose(); this.configurationCalls.delete(work) }
    }
  }
  /** 每个共享宿主内，同一扩展只激活一次，失败后也不能重跑模块顶层副作用。 */
  async activate(candidate: ExtensionHostCandidate, identity: ExtensionActivationIdentity, signal: AbortSignal): Promise<JsonValue> {
    if (this.closing || this.instances.has(identity.extensionId) || candidate.package.name !== identity.extensionId) throw failure('EXTENSION_CONTRIBUTION_INVALID')
    const record = this.create(candidate, identity)
    this.instances.set(identity.extensionId, record)
    const abort = () => { void record.instance.close().catch(() => undefined) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      const module: ExtensionModule = await record.loader.load(candidate.entryPath!)
      signal.throwIfAborted()
      await record.instance.activate(module, (activate) => record.cordis!.activate(activate, candidate.configuration.values))
      signal.throwIfAborted()
      return record.instance.inventory() as unknown as JsonValue
    } catch (error) {
      await this.dispose(record).catch((cause: unknown) => this.logger(identity).error('extension.disposal.failed', { code: (cause as { code?: string }).code ?? 'EXTENSION_DISPOSAL_FAILED' }))
      throw error
    }
    finally { signal.removeEventListener('abort', abort) }
  }
  /** 身份来自专用 IPC 通道；调用方无法以公开参数选择另一激活。 */
  async invoke(identity: ExtensionActivationIdentity, invocation: ExtensionHostInvocation, signal: AbortSignal): Promise<JsonValue> {
    const record = this.instances.get(identity.extensionId)
    if (this.closing || !record || record.identity.activationId !== identity.activationId || record.identity.generation !== identity.generation) throw failure('EXTENSION_ACTIVATION_STALE')
    const { localId, input, callId } = invocation
    if (invocation.kind === 'commands') return record.instance.invoke(localId, input, { callId, signal })
    const { agentId, sessionId, runId, toolCallId } = invocation
    return record.instance.invokeTool(localId, invocation.input, { callId, agentId, sessionId, runId, toolCallId, signal })
  }
  /** 撤回未被 Gateway 接受的激活。保留加载记录，阻止在本代重复运行入口。 */
  async disposeActivation(identity: ExtensionActivationIdentity): Promise<void> {
    const record = this.instances.get(identity.extensionId)
    if (!record || record.identity.activationId !== identity.activationId || record.identity.generation !== identity.generation) {
      throw failure('EXTENSION_ACTIVATION_STALE')
    }
    await this.dispose(record)
  }

  private async dispose(record: Instance): Promise<void> {
    try { await record.instance.close() }
    finally { try { await record.cordis?.dispose() } finally { record.loader.dispose() } }
  }

  /** 所有调用先失效，再逆序释放依赖方、服务与模块映射。 */
  async close(): Promise<void> {
    this.closing = true; this.configurationController.abort('shutdown')
    const records = [...this.instances.values()].reverse()
    for (const record of records) record.instance.invalidate()
    for (const record of records) {
      try { await this.dispose(record) }
      catch { this.logger(record.identity).error('extension.disposal.failed', { code: 'EXTENSION_DISPOSAL_FAILED' }) }
    }
    await Promise.allSettled(this.configurationCalls)
  }
}
function failure(code: string): KeikoError { return new KeikoError({ code, message: code, outcome: 'not-dispatched' }) }
