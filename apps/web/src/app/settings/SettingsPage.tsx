import { useEffect, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { ShieldAlert } from 'lucide-react'
import { useStore } from 'zustand'
import { GlobalHeader } from './GlobalHeader.js'
import { SettingsShell, SETTINGS_NAV_ITEMS, canAccessSettingsNavItem } from './SettingsShell.js'
import { useAuth } from '../../features/auth/usePermission.js'
import { Button } from '../../ui/button.js'
import { EmptyState } from '../../ui/empty-state.js'
import { Toaster } from '../../ui/sonner.js'
import { TooltipProvider } from '../../ui/tooltip.js'
import { getGatewayStatus, isGatewayAuthenticationError, listAgents, prepareGatewayConnection } from '../../models/gateway/api.js'
import { appStore } from '../../models/workspace/app-store.js'

// 设置页存在全局顶栏（48px）与子栏顶栏（48px），提醒下移至双顶栏下方，避免遮挡操作按钮。
const SETTINGS_TOAST_OFFSET = { top: 104 }

/** 独立设置页面；选项卡由 URL 控制，仅在进入页面或主动刷新时拉取智能体摘要。 */
export function SettingsPage({ onAuthenticationRequired, onDisconnect }: {
  onAuthenticationRequired: () => void
  onDisconnect: (options?: { revokeAll?: boolean }) => void
}) {
  const { tab } = useParams<{ tab?: string }>()
  const location = useLocation()
  const navigate = useNavigate()
  const { hasPermission } = useAuth()
  const agents = useStore(appStore, (state) => state.agents)
  const defaultAgentId = useStore(appStore, (state) => state.defaultAgentId)
  const isGatewayHealthy = useStore(appStore, (state) => state.isGatewayHealthy)
  const [retry, setRetry] = useState(0)
  const [agentsLoading, setAgentsLoading] = useState(true)
  const [agentsError, setAgentsError] = useState('')
  const agentRevision = useRef(0)
  const mounted = useRef(false)
  const allowedNavItems = SETTINGS_NAV_ITEMS.filter((item) => canAccessSettingsNavItem(item, hasPermission))
  const activeTab = allowedNavItems.find((item) => item.id === tab)?.id
  const hasValidTab = Boolean(activeTab)
  const previousPath: unknown = location.state?.returnTo
  const returnTo = typeof previousPath === 'string' && /^\/sessions\/[^/?#]+$/.test(previousPath)
    ? previousPath : '/'
  const close = () => navigate(returnTo)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; agentRevision.current += 1 }
  }, [])

  useEffect(() => {
    // 路由参数缺失或无效时立即重定向至默认选项卡，避免重定向前发出无意义的拉取请求。
    if (!hasValidTab) return
    let disposed = false
    const refresh = async () => {
      const revision = agentRevision.current
      if (appStore.getState().agents.length === 0) setAgentsLoading(true)
      try {
        // 首次进入已由 App 完成建连和状态校验，仅在显式重试或手动刷新时重新探测。
        if (retry > 0) {
          await prepareGatewayConnection()
          await getGatewayStatus()
          if (disposed) return
        }
        const result = await listAgents()
        if (disposed) return
        // 保存结果优先于已发出的查询，避免旧摘要覆盖刚保存的字段。
        if (revision === agentRevision.current) {
          appStore.getState().setAgents(result.agents, result.defaultAgentId)
        }
        setAgentsError('')
        appStore.getState().setGatewayHealthy(true)
      } catch (error) {
        if (disposed) return
        setAgentsError((error as Error).message)
        appStore.getState().setGatewayHealthy(false)
        if (isGatewayAuthenticationError(error)) onAuthenticationRequired()
      } finally {
        if (!disposed) setAgentsLoading(false)
      }
    }
    void refresh()
    return () => { disposed = true }
  }, [hasValidTab, onAuthenticationRequired, retry])

  if (allowedNavItems.length === 0) {
    return (
      <TooltipProvider delayDuration={200}>
        <div className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground font-sans antialiased">
          <GlobalHeader
            isGatewayHealthy={isGatewayHealthy}
            onRetryHealthCheck={() => setRetry((value) => value + 1)}
            onDisconnect={onDisconnect}
            onOpenSettings={close}
            isSettingsView
          />
          <main className="flex flex-1 items-center justify-center p-6">
            <div className="flex flex-col items-center gap-4">
              <EmptyState
                icon={ShieldAlert}
                title="暂无可访问的设置"
                description="如需访问其他设置，请联系管理员确认当前实例提供的功能和账号权限。"
              />
              <Button variant="outline" onClick={close}>返回任务台</Button>
            </div>
          </main>
        </div>
      </TooltipProvider>
    )
  }

  if (!activeTab) return <Navigate to={`/settings/${allowedNavItems[0]!.id}`} replace state={location.state} />

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground font-sans antialiased">
        <GlobalHeader
          isGatewayHealthy={isGatewayHealthy}
          onRetryHealthCheck={() => setRetry((value) => value + 1)}
          onDisconnect={onDisconnect}
          onOpenSettings={close}
          isSettingsView
        />
        <div className="min-h-0 flex-1">
          <SettingsShell
            activeTab={activeTab}
            onTabChange={(next) => navigate(`/settings/${next}`, { state: { returnTo } })}
            agents={agents}
            defaultAgentId={defaultAgentId}
            agentsLoading={agentsLoading}
            agentsError={agentsError}
            onRefreshAgents={() => setRetry((value) => value + 1)}
            onAgentUpdated={(agent) => {
              if (!mounted.current) return
              agentRevision.current += 1
              const state = appStore.getState()
              state.setAgents(state.agents.some((item) => item.id === agent.id)
                ? state.agents.map((item) => item.id === agent.id ? agent : item)
                : [...state.agents, agent], state.defaultAgentId)
            }}
            onAgentDeleted={(agentId) => {
              if (!mounted.current) return
              agentRevision.current += 1
              const state = appStore.getState()
              state.setAgents(state.agents.filter((item) => item.id !== agentId), state.defaultAgentId)
            }}
            onClose={close}
            onAuthenticationRequired={onAuthenticationRequired}
            onAgentBindingsChanged={async () => {
              const revision = ++agentRevision.current
              const result = await listAgents()
              if (mounted.current && revision === agentRevision.current) {
                appStore.getState().setAgents(result.agents, result.defaultAgentId)
              }
            }}
          />
        </div>
        <Toaster offset={SETTINGS_TOAST_OFFSET} mobileOffset={SETTINGS_TOAST_OFFSET} />
      </div>
    </TooltipProvider>
  )
}
