import { Component, createContext, useContext, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { KeikoError, type SidebarProjectViewProps, type ExtensionViewPropsBySlot } from '@keiko/protocol/extension'
import type { ClientCordisHost } from './cordis-host.js'
import type { InternalSlot } from './slot-registry.js'

export const ClientHostContext = createContext<ClientCordisHost | undefined>(undefined)
const empty = () => 0
const noopSubscribe = (_listener: () => void) => () => undefined

/** 仅订阅插槽修订，避免视图变更影响会话订阅与草稿。 */
export function useClientHost() {
  const host = useContext(ClientHostContext)
  useSyncExternalStore(host?.slots.subscribe ?? noopSubscribe, host?.slots.getSnapshot ?? empty)
  return host
}

/** 内置区域及浮层的固定渲染出口。可传入根布局的默认实现用于装配期间。 */
export function InternalRegion<Props extends object>({ slot, id, props, fallback }: {
  slot: InternalSlot; id?: string; props: Props; fallback: ComponentType<Props>
}) {
  const regions = useClientHost()?.slots.regions(slot) ?? []
  const View = (regions.find(([key]) => id === undefined || id === key)?.[1] as ComponentType<Props> | undefined) ?? fallback
  return <View {...props} />
}

class ViewBoundary extends Component<{ children: ReactNode; fallback?: ReactNode; onError: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch() { this.props.onError() }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

/** 按 Client 加载顺序渲染最后生效的项目视图，无贡献或渲染失败时回退内置项目树。 */
export function ProjectSlot({ fallback: renderFallback, snapshot, actions }: Pick<SidebarProjectViewProps, 'snapshot' | 'actions'> & {
  fallback: (props: SidebarProjectViewProps) => ReactNode
}) {
  const host = useClientHost()
  const props: SidebarProjectViewProps = { snapshot, actions, getProjectActions: (candidate) => {
    const project = snapshot.projects.find((item) => item.id === candidate.id)
    return project && host ? host.slots.projectActions(Object.freeze({ project,
      sessions: Object.freeze(snapshot.sessions.filter((item) => item.projectId === project.id)),
    })) : []
  } }
  const fallback = renderFallback(props)
  const item = host?.slots.projectView()
  if (!host || !item) return fallback
  const View = item.contribution.component as ComponentType<SidebarProjectViewProps>
  // 退出或被后加载扩展覆盖后，旧组件保存的宿主回调也必须失效。
  const guard = <Args extends unknown[], Result,>(work: (...args: Args) => Result) => (...args: Args): Result => {
    if (!host.slots.isActive(item) || host.slots.projectView() !== item) {
      throw new KeikoError({ code: 'EXTENSION_ACTIVATION_STALE', message: '项目视图已失效', outcome: 'not-dispatched' })
    }
    return work(...args)
  }
  const extensionActions: SidebarProjectViewProps['actions'] = Object.freeze({
    selectSession: guard(actions.selectSession), startNewSession: guard(actions.startNewSession),
    openCreateProject: guard(actions.openCreateProject), openEditProject: guard(actions.openEditProject),
    openDeleteProject: guard(actions.openDeleteProject), renameSession: guard(actions.renameSession),
    deleteSession: guard(async (id: string) => {
      if (window.confirm('删除此对话？')) await actions.deleteSession(id)
    }),
    updateProjectPreferences: guard(actions.updateProjectPreferences),
    updateConversationPreferences: guard(actions.updateConversationPreferences),
  })
  const failed = <>{fallback}<p className="px-2 text-xs text-muted-foreground">项目视图渲染失败，已切回内置项目树</p></>
  return <ViewBoundary key={JSON.stringify([item.extensionId, item.activationId, item.contribution.id])} fallback={failed}
    onError={() => host.slots.report(item.extensionId, '项目视图渲染失败，已切回内置视图')}>
    <View snapshot={snapshot} actions={extensionActions} getProjectActions={guard(props.getProjectActions)} />
  </ViewBoundary>
}

/** 多值贡献各自隔离错误。调用方持有标签、设置页等外层控件。 */
export function ContributionView<S extends 'sidebar.right.tab' | 'settings.section'>({ slot, extensionId, contributionId, props }: {
  slot: S; extensionId: string; contributionId: string; props: ExtensionViewPropsBySlot[S]
}) {
  const host = useClientHost()
  const item = host?.slots.views(slot).find((item) => item.extensionId === extensionId && item.contribution.id === contributionId)
  if (!host || !item) return null
  const View = item.contribution.component as ComponentType<ExtensionViewPropsBySlot[S]>
  return <ViewBoundary key={JSON.stringify([item.activationId, item.contribution.id])} onError={() => host.slots.report(extensionId, '扩展视图渲染失败')}
    fallback={<p role="status" className="p-3 text-sm text-muted-foreground">扩展视图暂不可用</p>}><View {...props} /></ViewBoundary>
}
