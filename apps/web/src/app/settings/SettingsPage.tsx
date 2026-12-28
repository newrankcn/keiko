import { useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { useStore } from 'zustand'
import { SystemUpdateButton } from '../SystemUpdateButton.js'
import { GlobalHeader } from './GlobalHeader.js'
import { SettingsShell, resolveSettingsTab } from './SettingsShell.js'
import { useAuth } from '../../features/auth/usePermission.js'
import { Toaster } from '../../ui/sonner.js'
import { TooltipProvider } from '../../ui/tooltip.js'
import { getGatewayStatus, isGatewayAuthenticationError, listAgents, prepareGatewayConnection } from '../../models/gateway/api.js'
import { appStore } from '../../models/workspace/app-store.js'

// 设置页存在全局顶栏（48px）与子栏顶栏（48px），提醒下移至双顶栏下方，避免遮挡操作按钮。
const SETTINGS_TOAST_OFFSET = { top: 104 }

/** 独立设置页面；URL 受设置权限约束，本地外观页不拉取智能体摘要。 */
export function SettingsPage({ onAuthenticationRequired, onDisconnect }: {
  onAuthenticationRequired: () => void | Promise<unknown>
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
  const refreshAgents = useCallback(() => setRetry((value) => value + 1), [])
  const [agentsLoading, setAgentsLoading] = useState(true)
  const [agentsError, setAgentsError] = useState('')
  const agentRevision = useRef(0)
  const mounted = useRef(false)
  const activeTab = resolveSettingsTab(tab, hasPermission)
  const loadAgents = tab === activeTab && activeTab !== 'appearance' && activeTab !== 'notifications'
  const previousPath: unknown = location.state?.returnTo
  const returnTo = typeof previousPath === 'string' && /^\/(?:sessions\/[^/?#]+|automations(?:\/(?:new|[^/?#]+(?:\/edit)?))?)$/.test(previousPath)
    ? previousPath : '/'
  const close = () => navigate(returnTo)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; agentRevision.current += 1 }
  }, [])

  useEffect(() => {
    // 本地偏好和待重定向的路由不启动 Gateway 查询。
    if (!loadAgents) return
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
        if (isGatewayAuthenticationError(error)) {
          const recovery = onAuthenticationRequired()
          if (recovery && typeof (recovery as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(recovery).then((outcome) => {
              if (disposed) return
              const status = outcome && typeof outcome === 'object' ? (outcome as { status?: unknown }).status : undefined
              if (status === 'recovered' || status === 'ignored') setRetry((value) => value + 1)
            })
          }
          return
        }
        setAgentsError((error as Error).message)
        appStore.getState().setGatewayHealthy(false)
      } finally {
        if (!disposed) setAgentsLoading(false)
      }
    }
    void refresh()
    return () => { disposed = true }
  }, [loadAgents, onAuthenticationRequired, retry])

  if (tab !== activeTab) return <Navigate to={`/settings/${activeTab}`} replace state={location.state} />

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground font-sans antialiased">
        <GlobalHeader
          isGatewayHealthy={isGatewayHealthy}
          onRetryHealthCheck={loadAgents ? refreshAgents : undefined}
          onDisconnect={onDisconnect}
          updateAction={activeTab !== 'system' && <SystemUpdateButton returnTo={returnTo} tooltipSide="bottom" />}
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
            onRefreshAgents={refreshAgents}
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
