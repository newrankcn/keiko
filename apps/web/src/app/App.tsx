import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { Loader2, LogOut, RefreshCw, WifiOff } from 'lucide-react'
import type { AuthModeResponse } from '@keiko/protocol/gateway'
import { ConnectionPage } from './connect/ConnectionPage.js'
import { SetupPage } from './setup/SetupPage.js'
import { getDesktopBridge } from '../models/desktop/bridge.js'
import { startSystemUpdateMonitoring } from '../models/gateway/system-updates.js'
import {
  clearClientNotificationSession,
  extractSessionIdFromPath,
  startNotificationRuntime,
  type NotificationRuntimeHandle,
} from '../models/notifications/notification-service.js'
import { promptDraftStore } from '../models/conversation/prompt-draft-store.js'
import { appStore } from '../models/workspace/app-store.js'
import { loadDesktopPreferences } from '../models/gateway/desktop-preferences.js'
import { LEFT_SIDEBAR_DEFAULT_WIDTH } from '../models/layout/sidebar-width.js'
import {
  subscribeAuthSync,
  subscribeGatewayTokenWebLoginDisabled,
} from '../models/auth/auth-policy-sync.js'
import { startSessionRenewal } from '../models/auth/session-renewal.js'
import { authStore } from '../models/auth/auth-store.js'
import { useAuth, usePermission } from '../features/auth/usePermission.js'
import { disposeWorkspaceTerminals } from '../features/terminal/workspace.js'
import {
  activateStoredAuth,
  clearDisabledGatewayTokenAuth,
  clearGatewayToken,
  gatewayBaseUrl,
  gatewayClient,
  getAuthMode,
  getCurrentUser,
  getGatewayAddress,
  getGatewayHomeDirectory,
  getGatewayInstanceId,
  getGatewayStatus,
  getGatewayToken,
  hasPersistentAuth,
  isGatewayAuthenticationError,
  logoutSession,
  markExtensionDocumentUsed,
  prepareGatewayConnection,
  recoverAuthentication,
  rememberAuthenticatedPrincipal,
  syncUserAuthFromStorage,
  type AuthRecoveryResult,
} from '../models/gateway/api.js'
import { ClientCordisHost } from '../runtime/cordis-host.js'
import { ClientHostContext } from '../runtime/slot-renderer.js'
import { Button } from '../ui/button.js'
import { KeikoLogo } from '../ui/KeikoLogo.js'
import { ThemeToggleButton } from '../ui/ThemeToggle.js'
import { TooltipProvider } from '../ui/tooltip.js'

const WorkbenchHost = lazy(() => import('./workbench/WorkbenchHost.js')
  .then((module) => ({ default: module.WorkbenchHost })))
const SettingsPage = lazy(() => import('./settings/SettingsPage.js')
  .then((module) => ({ default: module.SettingsPage })))

const RECONNECT_BACKOFF_MS = [1000, 2000, 3000, 5000] as const

/** 只允许返回应用内业务页面，避免凭据验证后跳到外部或形成连接页循环。 */
function getReturnPath(value: unknown): string {
  if (typeof value !== 'string') return '/'
  return /^\/(?:sessions\/[^/?#]+(?:\?runId=[^&#]+)?|automations(?:\/(?:new|[^/?#]+(?:\/edit)?))?|settings(?:\/(?:agents|providers|mcp|channels|memory|skills|extensions|vault|backup|system|users|roles|appearance|notifications))?)$/.test(value)
    ? value : '/'
}

/** 装配页面路由和连接边界；凭据失效时卸载所有业务页面，未初始化的新实例默认引导至 `/setup`。 */
export function App() {
  const location = useLocation()
  const navigate = useNavigate()
  const { authMode, principal } = useAuth()
  const [connected, setConnected] = useState(false)
  const [checking, setChecking] = useState(true)
  const [reconnectPending, setReconnectPending] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [clientHost, setClientHost] = useState<ClientCordisHost>()
  const canManageSystem = usePermission('system:manage')
  const mountedRef = useRef(true)
  const restoreInFlightRef = useRef(false)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const reconnectAttemptRef = useRef(0)
  const notificationRuntimeRef = useRef<NotificationRuntimeHandle | null>(null)
  const activeRouteSessionId = extractSessionIdFromPath(location.pathname)
  const activeRouteSessionIdRef = useRef<string | null>(activeRouteSessionId)
  activeRouteSessionIdRef.current = activeRouteSessionId

  useEffect(() => {
    mountedRef.current = true
    const desktopBridge = getDesktopBridge()
    if (desktopBridge) {
      document.documentElement.dataset.keikoDesktopPlatform = desktopBridge.platform
      const unsubscribeNotification = desktopBridge.notifications.onNotificationClick(({ sessionId }) => {
        if (sessionId) {
          navigate(`/sessions/${encodeURIComponent(sessionId)}`)
        }
      })
      return () => {
        mountedRef.current = false
        clearTimeout(reconnectTimerRef.current)
        unsubscribeNotification()
        delete document.documentElement.dataset.keikoDesktopPlatform
      }
    }
    return () => {
      mountedRef.current = false
      clearTimeout(reconnectTimerRef.current)
    }
  }, [navigate])

  /** 统一认证失败恢复：先同步/验证最新凭据，确认失效才走 CAS 清理并回到登录页。 */
  const requireAuthentication = useCallback((failedToken?: string): Promise<AuthRecoveryResult> => {
    const principal = authStore.getState().principal
    const expectedUserId = principal?.kind === 'user' ? principal.userId : undefined
    return recoverAuthentication({ failedToken, expectedUserId }).then((result) => {
      if (!mountedRef.current) return result
      if (result.status === 'ignored') return result
      if (result.status === 'recovered') {
        if (result.principal) {
          rememberAuthenticatedPrincipal(result.principal)
          authStore.getState().setPrincipal(result.principal)
        }
        setConnectionError('')
        setReconnectPending(false)
        return result
      }
      if (result.status === 'logged-out') {
        clearTimeout(reconnectTimerRef.current)
        clearClientNotificationSession()
        promptDraftStore.getState().clearDrafts()
        appStore.getState().setGatewayHealthy(false)
        authStore.getState().clearAuth()
        setReconnectPending(false)
        setConnected(false)
        setConnectionError('登录凭据已失效，请重新登录。')
      }
      return result
    })
  }, [])

  // 认证并固定实例 ID 后同步主体权限并恢复本地偏好，避免业务页重复前置状态探测。
  const finishConnection = useCallback(async (
    options: { readonly propagateNetworkError?: boolean } = {},
  ): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const attemptedToken = getGatewayToken()
      try {
        const [currentPrincipal, mode] = await Promise.all([
          getCurrentUser(),
          getAuthMode().catch(() => authStore.getState().authMode),
        ])
        rememberAuthenticatedPrincipal(currentPrincipal)
        authStore.getState().setPrincipal(currentPrincipal)
        if (mode) authStore.getState().setAuthMode(mode)
      } catch (error) {
        if (isGatewayAuthenticationError(error)) {
          const recovery = await requireAuthentication(attemptedToken)
          if (attempt === 0 && (recovery.status === 'recovered' || recovery.status === 'ignored')) continue
          if (recovery.status === 'unreachable') {
            setReconnectPending(true)
            setConnectionError('Gateway 暂不可达或正在重启，服务恢复后将自动重新连接。')
          }
          return false
        }
        if (options.propagateNetworkError) throw error
        setConnectionError('无法连接 Gateway，请确认服务已启动后重试。')
        return false
      }
      const preferences = loadDesktopPreferences()
      appStore.setState({
        isGatewayHealthy: true,
        homeDirectory: getGatewayHomeDirectory(),
        lastModelId: preferences.lastModelId,
        thinkingSelections: preferences.thinkingSelections,
        railPreferences: preferences.rail,
        leftSidebarWidth: preferences.leftSidebarWidth ?? LEFT_SIDEBAR_DEFAULT_WIDTH,
      })
      setReconnectPending(false)
      setConnectionError('')
      setConnected(true)
      return true
    }
    return false
  }, [requireAuthentication])

  const disconnect = useCallback((options?: { revokeAll?: boolean }) => {
    clearTimeout(reconnectTimerRef.current)
    disposeWorkspaceTerminals()
    clearClientNotificationSession()
    const currentPrincipal = authStore.getState().principal
    if (currentPrincipal?.kind === 'user') {
      void logoutSession({ revokeAll: options?.revokeAll }).catch(() => undefined)
    }
    promptDraftStore.getState().clearDrafts()
    appStore.getState().setGatewayHealthy(false)
    authStore.getState().clearAuth()
    setReconnectPending(false)
    if (clearGatewayToken({ broadcastClear: true })) return
    setConnected(false)
    setConnectionError('')
  }, [])

  const handleSetupAlreadyInitialized = useCallback((message: string) => {
    clearTimeout(reconnectTimerRef.current)
    clearClientNotificationSession()
    promptDraftStore.getState().clearDrafts()
    appStore.getState().setGatewayHealthy(false)
    authStore.getState().clearAuth()
    clearGatewayToken()
    setConnected(false)
    setReconnectPending(false)
    setConnectionError(message)
    navigate('/connect', { replace: true })
  }, [navigate])

  const attemptRestore = useCallback(async (
    isDisposed: () => boolean,
  ): Promise<'connected' | 'need-login' | 'retry' | 'stopped'> => {
    if (restoreInFlightRef.current) return 'stopped'
    restoreInFlightRef.current = true
    setReconnecting(true)
    try {
      await prepareGatewayConnection()

      if (!getGatewayToken()) {
        let mode: AuthModeResponse
        try {
          mode = await getAuthMode()
        } catch {
          if (isDisposed()) return 'stopped'
          if (hasPersistentAuth()) {
            setReconnectPending(true)
            setConnectionError('Gateway 暂不可达或正在重启，服务恢复后将自动重新连接。')
            return 'retry'
          }
          setReconnectPending(false)
          return 'need-login'
        }
        if (isDisposed()) return 'stopped'
        authStore.getState().setAuthMode(mode)
        if (!activateStoredAuth(mode.instanceId, mode)) {
          setReconnectPending(false)
          return 'need-login'
        }
      }

      const attemptedToken = getGatewayToken()
      try {
        await getGatewayStatus()
        if (isDisposed()) return 'stopped'
        const ok = await finishConnection({ propagateNetworkError: true })
        if (ok) return 'connected'
        // 恢复期间网关不可达时保留凭据并进入退避重连；仅确认凭据已清理才回到登录页。
        return getGatewayToken() || hasPersistentAuth() ? 'retry' : 'need-login'
      } catch (error) {
        if (isDisposed()) return 'stopped'
        if (isGatewayAuthenticationError(error)) {
          const recovery = await requireAuthentication(attemptedToken)
          if (isDisposed()) return 'stopped'
          if (recovery.status === 'logged-out') return 'need-login'
          if (recovery.status === 'recovered' || recovery.status === 'ignored') return 'retry'
          setReconnectPending(true)
          setConnectionError('Gateway 暂不可达或正在重启，服务恢复后将自动重新连接。')
          return 'retry'
        }
        // 非 401 错误（网络中断 / Gateway 正在重启 / 503）：保留本地凭据并进入自动退避重连等待。
        setReconnectPending(true)
        setConnectionError('Gateway 暂不可达或正在重启，服务恢复后将自动重新连接。')
        return 'retry'
      }
    } catch {
      if (isDisposed()) return 'stopped'
      if (getGatewayToken() || hasPersistentAuth()) {
        setReconnectPending(true)
        setConnectionError('Gateway 暂不可达或正在重启，服务恢复后将自动重新连接。')
        return 'retry'
      }
      setReconnectPending(false)
      setConnectionError('无法连接 Gateway，请确认服务已启动后重试。')
      return 'need-login'
    } finally {
      restoreInFlightRef.current = false
      if (!isDisposed()) setReconnecting(false)
    }
  }, [finishConnection, requireAuthentication])

  const isUninitialized = Boolean(authMode && !authMode.initialized)
  const needsSetup = Boolean(
    connected && isUninitialized && principal?.kind === 'gateway-token',
  )

  useEffect(() => {
    if (!connected || needsSetup) return
    let disposed = false
    const host = new ClientCordisHost(gatewayClient, gatewayBaseUrl, async (signal) => {
      const attemptedToken = getGatewayToken()
      try { await getGatewayStatus(signal) }
      catch (cause) {
        if (!signal.aborted && isGatewayAuthenticationError(cause)) requireAuthentication(attemptedToken)
        throw cause
      }
    }, markExtensionDocumentUsed)
    setClientHost(host)
    void import('./workbench/builtins.js').then(async ({ registerWorkbenchBuiltins }) => {
      if (disposed) return
      await registerWorkbenchBuiltins(host)
      if (!disposed) host.start({ skipInitialConfirm: true })
    }).catch(() => { if (!disposed) host.slots.report('catalog', '内置工作台装配失败') })
    return () => { disposed = true; void host.close().catch(() => undefined) }
  }, [connected, needsSetup, requireAuthentication])

  useEffect(() => {
    if (connected && !needsSetup && canManageSystem) return startSystemUpdateMonitoring(requireAuthentication)
  }, [connected, needsSetup, canManageSystem, requireAuthentication])

  // 全局多端消息通知运行时：工作台与设置页全程在线，复用控制面单条 WebSocket。
  useEffect(() => {
    if (!connected || needsSetup) return
    const runtime = startNotificationRuntime({
      initialSessionId: activeRouteSessionIdRef.current,
      navigateToSession: (targetSessionId, targetRunId) => {
        const suffix = targetRunId ? `?runId=${encodeURIComponent(targetRunId)}` : ''
        navigate(`/sessions/${encodeURIComponent(targetSessionId)}${suffix}`)
      },
      onAuthError: () => { void requireAuthentication() },
    })
    notificationRuntimeRef.current = runtime
    return () => {
      notificationRuntimeRef.current = null
      runtime.dispose()
    }
  }, [connected, needsSetup, navigate, requireAuthentication])

  useEffect(() => {
    notificationRuntimeRef.current?.setActiveSessionId(activeRouteSessionId)
  }, [activeRouteSessionId])

  // 活跃账号会话在到期前自动续签；Gateway Token 不参与排程，认证失败统一交由恢复入口处理。
  useEffect(() => {
    if (!connected || needsSetup || principal?.kind !== 'user') return
    return startSessionRenewal({ onAuthError: () => requireAuthentication() })
  }, [connected, needsSetup, principal?.kind, requireAuthentication])

  // 同一实例在其他标签页关闭 Web 端 Token 登录、改密续签或退出登录时，精准按实例同步状态，不影响其他 Keiko 实例。
  useEffect(() => {
    if (!connected) return
    const unsubscribePolicy = subscribeGatewayTokenWebLoginDisabled(
      () => ({
        gatewayAddress: getGatewayAddress(),
        instanceId: getGatewayInstanceId(),
      }),
      () => {
        const instanceId = getGatewayInstanceId() ?? authStore.getState().authMode?.instanceId
        authStore.getState().setAuthMode({
          initialized: true,
          allowGatewayTokenWebLogin: false,
          ...(instanceId ? { instanceId } : {}),
        })
        clearDisabledGatewayTokenAuth(instanceId)
        if (authStore.getState().principal?.kind === 'gateway-token') {
          requireAuthentication()
        }
      },
    )
    const unsubscribeAuth = subscribeAuthSync(
      () => getGatewayInstanceId(),
      {
        onAuthUpdated: (event) => {
          const currentPrincipal = authStore.getState().principal
          if (currentPrincipal?.kind === 'user' && currentPrincipal.userId === event.userId) {
            if (syncUserAuthFromStorage(event.userId)) setConnectionError('')
          }
        },
        onAuthCleared: () => {
          clearTimeout(reconnectTimerRef.current)
          disposeWorkspaceTerminals()
          clearClientNotificationSession()
          promptDraftStore.getState().clearDrafts()
          appStore.getState().setGatewayHealthy(false)
          authStore.getState().clearAuth()
          setReconnectPending(false)
          if (clearGatewayToken({ clearStorage: false })) return
          setConnected(false)
          setConnectionError('')
        },
      },
    )
    return () => {
      unsubscribePolicy()
      unsubscribeAuth()
    }
  }, [connected, requireAuthentication])

  const runRestoreLoop = useCallback(async (options: { readonly resetBackoff?: boolean } = {}) => {
    if (!mountedRef.current || restoreInFlightRef.current) return
    clearTimeout(reconnectTimerRef.current)
    if (options.resetBackoff) reconnectAttemptRef.current = 0

    const outcome = await attemptRestore(() => !mountedRef.current)
    if (!mountedRef.current) return
    setChecking(false)
    if (outcome === 'retry') {
      const delayIndex = Math.min(reconnectAttemptRef.current, RECONNECT_BACKOFF_MS.length - 1)
      const delayMs = RECONNECT_BACKOFF_MS[delayIndex] ?? 5000
      reconnectAttemptRef.current += 1
      reconnectTimerRef.current = setTimeout(() => {
        void runRestoreLoop()
      }, delayMs)
    } else {
      reconnectAttemptRef.current = 0
      clearTimeout(reconnectTimerRef.current)
    }
  }, [attemptRestore])

  useEffect(() => {
    void runRestoreLoop({ resetBackoff: true })
  }, [runRestoreLoop])

  useEffect(() => {
    if (!reconnectPending || connected) return
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void runRestoreLoop({ resetBackoff: true })
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [reconnectPending, connected, runRestoreLoop])

  const handleManualReconnect = useCallback(() => {
    void runRestoreLoop({ resetBackoff: true })
  }, [runRestoreLoop])

  const handleLeaveReconnectToLogin = useCallback(() => {
    clearTimeout(reconnectTimerRef.current)
    reconnectAttemptRef.current = 0
    setReconnectPending(false)
    clearClientNotificationSession()
    clearGatewayToken({ clearStorage: Boolean(getGatewayToken()) })
    authStore.getState().clearAuth()
    setConnectionError('')
    navigate('/connect', { replace: true })
  }, [navigate])

  if (checking) return <PageLoading />

  if (!connected && reconnectPending) {
    return (
      <GatewayReconnectView
        message={connectionError}
        reconnecting={reconnecting}
        onRetry={handleManualReconnect}
        onGoLogin={handleLeaveReconnectToLogin}
      />
    )
  }

  if (!connected && location.pathname !== '/connect' && location.pathname !== '/setup') {
    return (
      <Navigate
        to={isUninitialized ? '/setup' : '/connect'}
        replace
        state={{ from: `${location.pathname}${location.search}` }}
      />
    )
  }

  if (connected && needsSetup && location.pathname !== '/setup') {
    return <Navigate to="/setup" replace state={{ from: location.pathname }} />
  }

  const returnPath = getReturnPath(location.state?.from)
  const pageProps = { onAuthenticationRequired: requireAuthentication, onDisconnect: disconnect }
  return (
    <ClientHostContext.Provider value={connected && !needsSetup ? clientHost : undefined}>
    <Suspense fallback={<PageLoading />}>
      <Routes>
        <Route path="/connect" element={connected
          ? <Navigate to={needsSetup ? '/setup' : returnPath} replace />
          : isUninitialized
            ? <Navigate to="/setup" replace state={location.state} />
            : <ConnectionPage connectionError={connectionError} onConnected={() => { void finishConnection() }} />} />
        <Route path="/setup" element={authMode?.initialized
          ? <Navigate to={connected ? returnPath : '/connect'} replace />
          : (
            <SetupPage
              onCompleted={async () => {
                if (await finishConnection()) {
                  navigate(returnPath, { replace: true })
                }
              }}
              onAlreadyInitialized={handleSetupAlreadyInitialized}
            />
          )} />
        <Route path="/" element={<WorkbenchHost {...pageProps} />} />
        <Route path="/sessions/:sessionId" element={<WorkbenchHost {...pageProps} />} />
        <Route path="/automations" element={<WorkbenchHost {...pageProps} automationView="list" />} />
        <Route path="/automations/new" element={<WorkbenchHost {...pageProps} automationView="create" />} />
        <Route path="/automations/:automationId" element={<WorkbenchHost {...pageProps} automationView="detail" />} />
        <Route path="/automations/:automationId/edit" element={<WorkbenchHost {...pageProps} automationView="edit" />} />
        <Route path="/settings/:tab?" element={<SettingsPage {...pageProps} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
    </ClientHostContext.Provider>
  )
}

/** 页面切换与首次连接校验共用的加载反馈。 */
function PageLoading() {
  return (
    <main className="relative flex h-dvh items-center justify-center gap-2 bg-background text-sm text-muted-foreground" role="status">
      <div className="desktop-window-drag-strip" aria-hidden="true" />
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />正在加载 Keiko…
    </main>
  )
}

/** 本地已有登录凭据但 Gateway 重启或短暂不可达时的自动重连等待页，避免误退回登录表单。 */
function GatewayReconnectView({
  message,
  reconnecting,
  onRetry,
  onGoLogin,
}: {
  readonly message: string
  readonly reconnecting: boolean
  readonly onRetry: () => void
  readonly onGoLogin: () => void
}) {
  const address = new URL(gatewayBaseUrl || '/', window.location.href).toString()
  return (
    <TooltipProvider delayDuration={200}>
      <main className="desktop-standalone-page relative flex h-dvh items-start justify-center overflow-y-auto bg-background px-5 py-6 text-foreground">
        <div className="desktop-window-drag-strip" aria-hidden="true" />
        <div className="desktop-no-drag desktop-standalone-theme-toggle fixed right-4 top-4 z-20">
          <ThemeToggleButton tooltipSide="left" className="h-9 w-9 border border-border bg-card/85 backdrop-blur-md shadow-[var(--shadow-keiko-sm)]" />
        </div>
        <section className="my-auto w-full max-w-[420px] rounded-3xl border border-border bg-card p-7 shadow-[var(--shadow-keiko-md)] sm:p-9" aria-labelledby="reconnect-title">
          <div className="mb-8 flex items-center gap-2.5">
            <KeikoLogo size={32} className="rounded-[9px] shadow-[var(--shadow-keiko-sm)]" />
            <span className="text-sm font-bold tracking-widest">KEIKO</span>
          </div>
          <WifiOff className="mb-4 h-6 w-6 text-primary" aria-hidden="true" />
          <h1 id="reconnect-title" className="text-xl font-semibold">正在重新连接 Gateway</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            {message || 'Gateway 暂不可达或正在重启，服务恢复后将自动进入工作台，无需重新登录。'}
          </p>
          <div className="mt-5 rounded-xl bg-secondary px-3.5 py-2.5 text-xs text-muted-foreground">
            <span className="mb-1 block">服务地址</span>
            <span className="break-all font-mono text-foreground">{address}</span>
          </div>
          <div className="mt-6 space-y-2.5">
            <Button type="button" size="lg" className="w-full gap-2" disabled={reconnecting} onClick={onRetry}>
              {reconnecting
                ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                : <RefreshCw className="h-4 w-4" aria-hidden="true" />}
              {reconnecting ? '正在重新连接…' : '立即重试'}
            </Button>
            <Button type="button" variant="ghost" size="lg" className="w-full gap-2 text-muted-foreground" onClick={onGoLogin}>
              <LogOut className="h-4 w-4" aria-hidden="true" />
              返回登录页
            </Button>
          </div>
        </section>
      </main>
    </TooltipProvider>
  )
}
