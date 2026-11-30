import { ExtensionCordisDomain, ExtensionResourceScope, type ExtensionInstance } from '@keiko/extension-runtime/extension'
import { EXTENSION_MODULE_LIMIT, activatesAtStartup, planExtensionServices, validateExtensionPackage,
  type ExtensionClientCatalogEntry, type ExtensionClientViewEvent } from '@keiko/protocol/extension/host'
import type { KeikoGatewayClient } from '@keiko/gateway-client'
import { SlotRegistry } from './slot-registry.js'
import { createUuid } from '../ui/uuid.js'
import { bindClientModule, clientModuleAddress, importClientModule } from './module-loader.js'
import { createClientExtension } from './context-adapter.js'

interface Mount {
  entry: ExtensionClientCatalogEntry
  instance: ExtensionInstance
  closeSlots: () => void
  release: () => Promise<void>
}

/** 当前认证文档的 Cordis 根及 UI 插槽。目录更新和清理在同一队列内串行。 */
export class ClientCordisHost {
  readonly slots = new SlotRegistry()
  private readonly domain = new ExtensionCordisDomain()
  private readonly lifetime = new AbortController()
  private readonly mounted = new Map<string, Mount>()
  private readonly quarantine = new Set<string>()
  private readonly failedActivations = new Map<string, string>()
  private readonly visitedViews = new Set<ExtensionClientViewEvent>()
  private readonly builtin = new ExtensionResourceScope()
  private entries = new Map<string, ExtensionClientCatalogEntry>()
  private tail: Promise<void> = Promise.resolve()
  private pending?: Promise<void>
  private closeWork?: Promise<void>
  private started = false
  private imported = 0

  constructor(private readonly gateway: KeikoGatewayClient, private readonly baseUrl: string,
    private readonly confirmGateway: (signal: AbortSignal) => Promise<void>, private readonly markModuleUsed: () => void) {}

  /** App 装配内置插件，开放插槽的上下文和第三方插件共享同一个 Cordis 根。 */
  async useBuiltin(id: string, apply: (slots: SlotRegistry) => () => void): Promise<void> {
    const scope = this.domain.scope(id)
    this.builtin.add(scope.dispose)
    await scope.activate(() => {
      this.lifetime.signal.throwIfAborted()
      this.builtin.add(apply(this.slots))
    })
  }

  /**
   * 仅在首次认证及显式扩展管理操作后同步目录，不再后台自动轮询或切屏重拉。
   * 当调用方刚完成 Gateway 鉴权与实例绑定时，可通过 `skipInitialConfirm` 跳过首轮重复状态确认；
   * 后续 `refresh()` / `refreshLatest()` 仍会重新执行 `confirmGateway`。
   */
  start(options?: { skipInitialConfirm?: boolean }): void {
    if (this.started || this.lifetime.signal.aborted) return
    this.started = true
    void this.refreshInternal(!options?.skipInitialConfirm).catch(() => undefined)
  }

  refresh(): Promise<void> {
    return this.refreshInternal(true)
  }

  private refreshInternal(confirmGateway: boolean): Promise<void> {
    if (!this.started || this.lifetime.signal.aborted) return Promise.resolve()
    if (this.pending) return this.pending
    return this.pending = this.schedule(() => this.sync(confirmGateway)).catch((cause: unknown) => {
      if (!this.lifetime.signal.aborted) this.slots.report('catalog', cause instanceof Error ? cause.message : '扩展目录同步失败')
      throw cause
    }).finally(() => { this.pending = undefined })
  }

  /** 管理写入后等前一次读取退出，再读取已保存的目录。 */
  async refreshLatest(): Promise<void> {
    await this.pending?.catch(() => undefined)
    await this.refresh()
  }

  /** 记住本认证文档已打开的插槽。目录晚到时仍可匹配首次访问。 */
  visitView(event: ExtensionClientViewEvent): void {
    if (this.lifetime.signal.aborted || this.visitedViews.has(event)) return
    this.visitedViews.add(event)
    if (!this.started) return
    void this.schedule(() => this.activateRequested()).catch(() => undefined)
  }

  /** 目录切换、按需激活和退场共用一条队列，同一代际只导入一次。 */
  private schedule(work: () => Promise<void>): Promise<void> {
    const task = this.tail.then(() => {
      if (!this.lifetime.signal.aborted) return work()
    })
    this.tail = task.catch(() => undefined)
    return task
  }

  private async sync(confirmGateway: boolean): Promise<void> {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5000)])
    if (confirmGateway) await this.confirmGateway(signal)
    const catalog = await this.gateway.extensionCatalog(signal)
    this.lifetime.signal.throwIfAborted()
    if (catalog.viewProtocolVersion !== 'extension-client/3' || catalog.keikoVersion !== __KEIKO_VERSION__) {
      await this.retire([...this.mounted.keys()])
      this.slots.setExtensionOrder([])
      this.entries.clear()
      throw new Error('Client 扩展协议不兼容，请刷新页面并核对 Gateway 版本')
    }
    const next = new Map<string, ExtensionClientCatalogEntry>()
    for (const entry of catalog.extensions) {
      try { validateExtensionPackage(entry.package, { keikoVersion: __KEIKO_VERSION__ }); next.set(entry.package.name, entry) }
      catch { this.slots.report(entry.package.name, 'EXTENSION_CLIENT_INCOMPATIBLE') }
    }
    const plan = planExtensionServices([...next.values()].map((entry) => entry.package), 'client')
    this.entries = next
    for (const [id, activationId] of this.failedActivations) {
      if (next.get(id)?.resource.activationId !== activationId) this.failedActivations.delete(id)
    }
    const retire = new Set([...this.mounted].filter(([id, mount]) => plan.blocked.has(id) || next.get(id)?.resource.activationId !== mount.entry.resource.activationId).map(([id]) => id))
    // 同代际的必需服务消费者随提供方逆序退出，之后按依赖顺序恢复。
    for (const id of plan.order) if (plan.dependencies.get(id)?.some((dependency) => retire.has(dependency))) retire.add(id)
    await this.retire([...retire])
    this.slots.setExtensionOrder(plan.order)
    for (const [id, diagnostic] of plan.blocked) this.slots.report(id, diagnostic.message)
    await this.activateRequested(plan)
    this.slots.report('catalog')
  }

  /** 扩展触发后先装配必需服务，保留原插槽覆盖顺序。 */
  private async activateRequested(plan = planExtensionServices([...this.entries.values()].map((entry) => entry.package), 'client')): Promise<void> {
    const requested = new Set(plan.order.filter((id) => {
      const manifest = this.entries.get(id)!.package.keiko
      return activatesAtStartup(manifest, 'client') || manifest.activationEvents?.client?.some((event) =>
        event !== 'onStartupFinished' && this.visitedViews.has(event))
    }))
    for (const id of [...plan.order].reverse()) {
      if (requested.has(id)) for (const dependency of plan.dependencies.get(id) ?? []) requested.add(dependency)
    }
    for (const id of plan.order) {
      this.lifetime.signal.throwIfAborted()
      if (!requested.has(id)) continue
      const entry = this.entries.get(id)!
      if (this.mounted.has(id) || this.quarantine.has(id) || this.failedActivations.get(id) === entry.resource.activationId) continue
      if (plan.dependencies.get(id)?.some((dependency) => !this.mounted.has(dependency))) {
        this.slots.report(id, '必需的 Client 服务提供方未激活')
        continue
      }
      await this.mount(entry)
    }
  }

  private async mount(entry: ExtensionClientCatalogEntry): Promise<void> {
    const id = entry.package.name
    if (this.imported >= EXTENSION_MODULE_LIMIT) { this.slots.report(id, '扩展模块缓存已满，请刷新页面'); return }
    const activationId = createUuid()
    const services = this.domain.scope(id, entry.package.keiko.services?.client)
    const registration = this.slots.stage(id, activationId, (handler) => instance.runClientAction(handler))
    const instance: ExtensionInstance = createClientExtension(activationId, entry, () => this.entries.get(id), this.gateway,
      () => { void this.refresh().catch(() => undefined) }, services.services, registration.ui)
    let binding: ReturnType<typeof bindClientModule> | undefined
    let work: Promise<void> | undefined
    let releaseWork: Promise<void> | undefined
    const release = () => releaseWork ??= (async () => {
      try { await instance.close() }
      finally { try { await services.dispose() } finally { binding?.dispose() } }
    })()
    const closeSlots = () => { registration.close(); instance.invalidate() }
    try {
      const { root, url } = clientModuleAddress(entry, this.baseUrl, activationId)
      binding = bindClientModule(root, activationId)
      this.markModuleUsed()
      this.imported++
      work = (async () => {
        const module = await importClientModule(url)
        this.lifetime.signal.throwIfAborted()
        await instance.activate(module, (activate) => services.activate(activate, entry.configuration.values))
      })()
      await bounded(work, 2000, this.lifetime.signal)
      this.lifetime.signal.throwIfAborted()
      this.mounted.set(id, { entry, instance, closeSlots, release })
      registration.activate()
      this.failedActivations.delete(id)
      this.slots.report(id)
    } catch (cause) {
      closeSlots()
      await this.cleanup(id, async () => {
        try { await work?.catch(() => undefined) } finally { await release() }
      })
      if (!this.quarantine.has(id)) {
        this.slots.report(id, cause instanceof Error ? cause.message : 'Client 扩展激活失败')
        // 同一目录激活失败时保留诊断，管理员切换产物或配置后可以重新激活。
        this.failedActivations.set(id, entry.resource.activationId)
      }
    }
  }

  private async cleanup(id: string, work: () => Promise<void>): Promise<void> {
    try { await bounded(work(), 5000) }
    catch { this.quarantine.add(id); this.slots.report(id, '扩展资源尚未完整退出，请刷新页面') }
  }
  private async retire(ids: readonly string[]): Promise<void> {
    const mounts = [...this.mounted].reverse().filter(([id]) => ids.includes(id))
    for (const [id, mount] of mounts) { mount.closeSlots(); this.mounted.delete(id) }
    for (const [id, mount] of mounts) await this.cleanup(id, mount.release)
  }

  /** 认证退出立即关闭准入，等待当前同步与所有实际资源收口。 */
  close(): Promise<void> {
    this.lifetime.abort('logout')
    return this.closeWork ??= (async () => {
      for (const mount of this.mounted.values()) mount.closeSlots()
      await this.tail
      await this.retire([...this.mounted.keys()])
      await this.builtin.dispose()
    })()
  }
}

async function bounded<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  const limit = AbortSignal.timeout(ms)
  const combined = signal ? AbortSignal.any([limit, signal]) : limit
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('扩展操作超时或已失效'))
      if (combined.aborted) onAbort()
      else combined.addEventListener('abort', onAbort, { once: true })
    })])
  } finally { if (onAbort) combined.removeEventListener('abort', onAbort) }
}
