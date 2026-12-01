import { isExtensionLocalId, KeikoError, type ExtensionActionRegistration, type ExtensionUiApi,
  type ExtensionViewRegistration, type SidebarProjectActionContext, type ResolvedSidebarProjectAction } from '@keiko/protocol/extension/host'
import type { ComponentType } from 'react'

export const UI_SLOTS = Object.freeze({
  'sidebar.left.project': { kind: 'single', contractVersion: 1 },
  'sidebar.left.project.action': { kind: 'list', contractVersion: 1 },
  'sidebar.right.tab': { kind: 'list', contractVersion: 1 },
  'settings.section': { kind: 'list', contractVersion: 1 },
} as const)

export type InternalSlot = 'root' | 'sidebar.left' | 'main' | 'sidebar.right' | 'overlay' |
  'sidebar.left.pinned' | 'sidebar.left.project' | 'sidebar.left.conversation' | 'sidebar.right.tab'
type InternalRegion = ComponentType<never>
type Contribution = ExtensionViewRegistration | ExtensionActionRegistration
/** 同一贡献 ID 可以跨插件复用，激活 ID 区分同一插件的多次装配。 */
export type OwnedContribution<T extends Contribution = Contribution> = {
  extensionId: string
  activationId: string
  contribution: T
  runAction: (handler: () => void | Promise<void>) => Promise<void>
}

/** 宿主拥有的插槽表。贡献在成功激活后整批公布，退出时整批撤回。 */
export class SlotRegistry {
  private readonly listeners = new Set<() => void>()
  private readonly active = new Map<string, OwnedContribution[]>()
  private readonly internal = new Map<InternalSlot, Map<string, InternalRegion>>()
  private readonly errors = new Map<string, string>()
  private extensionOrder = new Map<string, number>()
  private revision = 0
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  readonly getSnapshot = () => this.revision
  readonly report = (id: string, code?: string) => {
    if (this.errors.get(id) === code) return
    if (code) this.errors.set(id, code)
    else this.errors.delete(id)
    this.publish()
  }
  diagnostics(): ReadonlyMap<string, string> { return this.errors }
  private publish(): void { this.revision++; for (const listener of this.listeners) listener() }

  /** 同步最近一次 Client 依赖规划顺序，保证单值项目视图热加载与刷新后的覆盖结果一致。 */
  setExtensionOrder(order: readonly string[]): void {
    const before = this.projectView()
    this.extensionOrder = new Map(order.map((id, index) => [id, index]))
    if (this.projectView() !== before) this.publish()
  }

  /** 按 Client 加载顺序返回当前生效的单值项目视图（后者覆盖前者），无贡献时返回 undefined。 */
  projectView(): OwnedContribution<ExtensionViewRegistration & { slot: 'sidebar.left.project' }> | undefined {
    let active: OwnedContribution<ExtensionViewRegistration & { slot: 'sidebar.left.project' }> | undefined
    let activeRank = -1
    for (const [extensionId, contributions] of this.active) {
      const rank = this.extensionOrder.get(extensionId) ?? Number.MAX_SAFE_INTEGER
      if (rank < activeRank) continue
      for (const entry of contributions) {
        if (entry.contribution.slot !== 'sidebar.left.project' || !('component' in entry.contribution)) continue
        active = entry as OwnedContribution<ExtensionViewRegistration & { slot: 'sidebar.left.project' }>
        activeRank = rank
      }
    }
    return active
  }

  views<S extends ExtensionViewRegistration['slot']>(slot: S): OwnedContribution<ExtensionViewRegistration & { slot: S }>[] {
    return this.list(slot).filter((item): item is OwnedContribution<ExtensionViewRegistration & { slot: S }> =>
      item.contribution.slot === slot && 'component' in item.contribution)
  }
  private list(slot: Contribution['slot']): OwnedContribution[] {
    return [...this.active.values()].flat().filter((item) => item.contribution.slot === slot).sort((a, b) =>
      (a.contribution.order ?? 0) - (b.contribution.order ?? 0) || a.extensionId.localeCompare(b.extensionId) || a.contribution.id.localeCompare(b.contribution.id))
  }
  /** 渲染出口和已解析动作都通过同一份归属表核对当前激活。 */
  isActive(entry: OwnedContribution): boolean {
    return this.active.get(entry.extensionId)?.includes(entry) ?? false
  }

  projectActions(context: SidebarProjectActionContext): ResolvedSidebarProjectAction[] {
    return this.list('sidebar.left.project.action').flatMap((entry) => {
      const action = entry.contribution
      if (!('handler' in action)) return []
      try { if (action.when && !action.when(context)) return [] }
      catch { return [] }
      return [{ extensionId: entry.extensionId, contributionId: action.id, title: action.title, run: async () => {
        if (!this.isActive(entry)) throw failure('EXTENSION_ACTIVATION_STALE')
        try { await entry.runAction(() => action.handler(context)) }
        catch (cause) {
          if (this.isActive(entry)) this.report(entry.extensionId, '项目动作执行失败')
          throw cause
        }
      } }]
    })
  }

  /** 每个挂载持有独立注册事务，避免失败插件留下半份视图或动作。 */
  stage(extensionId: string, activationId: string, runAction: OwnedContribution['runAction']) {
    const registrations = new Map<string, OwnedContribution>()
    let state: 'registering' | 'active' | 'closed' = 'registering'
    const register = (value: Contribution, kind: 'view' | 'action') => {
      if (state !== 'registering' || !value || !Object.hasOwn(UI_SLOTS, value.slot) || value.contractVersion !== 1 ||
        !isExtensionLocalId(value.id) || registrations.has(value.id) || registrations.size >= 128 ||
        value.order !== undefined && !Number.isFinite(value.order) ||
        value.title !== undefined && (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 256) ||
        kind === 'view' && (value.slot === 'sidebar.left.project.action' || !('component' in value) || typeof value.component !== 'function') ||
        kind === 'action' && (value.slot !== 'sidebar.left.project.action' || typeof value.title !== 'string' || typeof value.handler !== 'function' ||
          value.when !== undefined && typeof value.when !== 'function')) throw failure('EXTENSION_UI_CONTRACT_INVALID')
      registrations.set(value.id, { extensionId, activationId, contribution: Object.freeze({ ...value }), runAction })
      return Object.freeze({ dispose: () => { if (registrations.delete(value.id) && state === 'active') commit() } })
    }
    const commit = () => { this.active.set(extensionId, [...registrations.values()]); this.publish() }
    const ui: ExtensionUiApi = Object.freeze({ registerView: (view: ExtensionViewRegistration) => register(view, 'view'),
      registerAction: (action: ExtensionActionRegistration) => register(action, 'action') })
    return { ui, activate: () => { if (state === 'registering') { state = 'active'; commit() } }, close: () => {
      if (state === 'closed') return
      if (state === 'active' && this.active.delete(extensionId)) this.publish()
      state = 'closed'; registrations.clear()
    } }
  }

  /** 只有内置组件可以装配工作台根、布局区与浮层。 */
  registerInternal<Props extends object>(slot: InternalSlot, id: string, component: ComponentType<Props>): () => void {
    const entries = this.internal.get(slot) ?? new Map<string, InternalRegion>()
    if (entries.has(id) || slot !== 'overlay' && slot !== 'sidebar.right.tab' && entries.size) throw failure('INTERNAL_SLOT_CONFLICT')
    // 内置区域的 Props 由装配根和渲染出口配对，注册表只保留组件引用。
    entries.set(id, component as InternalRegion)
    this.internal.set(slot, entries)
    this.publish()
    return () => { if (entries.delete(id)) this.publish() }
  }
  regions(slot: InternalSlot): readonly [string, InternalRegion][] { return [...(this.internal.get(slot) ?? [])] }
}
function failure(code: string): KeikoError { return new KeikoError({ code, message: code, outcome: 'not-dispatched' }) }
