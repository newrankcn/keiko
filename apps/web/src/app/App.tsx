import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { Loader2 } from 'lucide-react'
import { ConnectionPage } from './connect/ConnectionPage.js'
import { SetupPage } from './setup/SetupPage.js'
import { SystemUpdateNotice } from './SystemUpdateNotice.js'
import { startSystemUpdateMonitoring } from '../models/gateway/system-updates.js'
import { promptDraftStore } from '../models/conversation/prompt-draft-store.js'
import { appStore } from '../models/workspace/app-store.js'
import { loadDesktopPreferences } from '../models/gateway/desktop-preferences.js'
import { LEFT_SIDEBAR_DEFAULT_WIDTH } from '../models/layout/sidebar-width.js'
import { subscribeGatewayTokenWebLoginDisabled } from '../models/auth/auth-policy-sync.js'
import { authStore } from '../models/auth/auth-store.js'
import { useAuth, usePermission } from '../features/auth/usePermission.js'
import {
  clearGatewayToken,
  getAuthMode,
  getCurrentUser,
  getGatewayAddress,
  getGatewayHomeDirectory,
  getGatewayInstanceId,
  getGatewayStatus,
  getGatewayToken,
  isGatewayAuthenticationError,
  logoutSession,
  prepareGatewayConnection,
  restoreDesktopGatewayConnection,
  gatewayClient, gatewayBaseUrl, markExtensionDocumentUsed,
} from '../models/gateway/api.js'
import { ClientCordisHost } from '../runtime/cordis-host.js'
import { ClientHostContext } from '../runtime/slot-renderer.js'

const WorkbenchHost = lazy(() => import('./workbench/WorkbenchHost.js')
  .then((module) => ({ default: module.WorkbenchHost })))
const SettingsPage = lazy(() => import('./settings/SettingsPage.js')
  .then((module) => ({ default: module.SettingsPage })))

/** 只允许返回应用内业务页面，避免凭据验证后跳到外部或形成连接页循环。 */
function getReturnPath(value: unknown): string {
  if (typeof value !== 'string') return '/'
  return /^\/(?:sessions\/[^/?#]+|settings(?:\/(?:agents|providers|mcp|channels|memory|skills|extensions|vault|backup|system|users|roles))?)$/.test(value)
    ? value : '/'
}

/** 装配页面路由和连接边界；凭据失效时卸载所有业务页面，未初始化的新实例默认引导至 `/setup`。 */
export function App() {
  const location = useLocation()
  const navigate = useNavigate()
  const { authMode, principal } = useAuth()
  const [connected, setConnected] = useState(false)
  const [setupSkipped, setSetupSkipped] = useState(false)
  const [checking, setChecking] = useState(true)
  const [connectionError, setConnectionError] = useState('')
  const [clientHost, setClientHost] = useState<ClientCordisHost>()
  const canManageSystem = usePermission('system:manage')

  // 认证并固定实例 ID 后同步主体权限并恢复本地偏好，避免业务页重复前置状态探测。
  const finishConnection = useCallback(async (): Promise<boolean> => {
    try {
      const [currentPrincipal, mode] = await Promise.all([
        getCurrentUser(),
        getAuthMode().catch(() => authStore.getState().authMode),
      ])
      authStore.getState().setPrincipal(currentPrincipal)
      if (mode) authStore.getState().setAuthMode(mode)
    } catch (error) {
      if (isGatewayAuthenticationError(error)) {
        clearGatewayToken()
        authStore.getState().clearAuth()
        setConnected(false)
        setSetupSkipped(false)
        setConnectionError('登录凭据已失效，请重新登录。')
        return false
      }
    }
    const preferences = loadDesktopPreferences()
    setSetupSkipped(Boolean(preferences.setupSkipped))
    appStore.setState({
      isGatewayHealthy: true,
      homeDirectory: getGatewayHomeDirectory(),
      lastModelId: preferences.lastModelId,
      thinkingSelections: preferences.thinkingSelections,
      railPreferences: preferences.rail,
      leftSidebarWidth: preferences.leftSidebarWidth ?? LEFT_SIDEBAR_DEFAULT_WIDTH,
    })
    setConnected(true)
    return true
  }, [])

  const disconnect = useCallback((options?: { revokeAll?: boolean }) => {
    const currentPrincipal = authStore.getState().principal
    if (currentPrincipal?.kind === 'user') {
      void logoutSession({ revokeAll: options?.revokeAll }).catch(() => undefined)
    }
    promptDraftStore.getState().clearDrafts()
    appStore.getState().setGatewayHealthy(false)
    authStore.getState().clearAuth()
    setSetupSkipped(false)
    if (clearGatewayToken()) return
    setConnected(false)
    setConnectionError('')
  }, [])

  const requireAuthentication = useCallback(() => {
    promptDraftStore.getState().clearDrafts()
    appStore.getState().setGatewayHealthy(false)
    authStore.getState().clearAuth()
    setSetupSkipped(false)
    if (clearGatewayToken()) return
    setConnected(false)
    setConnectionError('登录凭据已失效，请重新登录。')
  }, [])

  const handleSetupAlreadyInitialized = useCallback((message: string) => {
    promptDraftStore.getState().clearDrafts()
    appStore.getState().setGatewayHealthy(false)
    authStore.getState().clearAuth()
    clearGatewayToken()
    setConnected(false)
    setSetupSkipped(false)
    setConnectionError(message)
    navigate('/connect', { replace: true })
  }, [navigate])

  const isUninitialized = Boolean(authMode && !authMode.initialized)
  const needsSetup = Boolean(
    connected && isUninitialized && principal?.kind === 'gateway-token' && !setupSkipped,
  )

  useEffect(() => {
    if (!connected || needsSetup) return
    let disposed = false
    const host = new ClientCordisHost(gatewayClient, gatewayBaseUrl, async (signal) => {
      try { await getGatewayStatus(signal) }
      catch (cause) {
        if (!signal.aborted && isGatewayAuthenticationError(cause)) requireAuthentication()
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

  // 同一实例在其他标签页关闭 Web 端 Token 登录时，立即同步状态并仅清理 gateway-token 会话，不影响 JWT 登录或其他实例。
  useEffect(() => {
    if (!connected) return
    return subscribeGatewayTokenWebLoginDisabled(
      () => ({
        gatewayAddress: getGatewayAddress(),
        instanceId: getGatewayInstanceId(),
      }),
      () => {
        authStore.getState().setAuthMode({
          initialized: true,
          allowGatewayTokenWebLogin: false,
        })
        if (authStore.getState().principal?.kind === 'gateway-token') {
          requireAuthentication()
        }
      },
    )
  }, [connected, requireAuthentication])

  useEffect(() => {
    let disposed = false
    const restore = async () => {
      try {
        await prepareGatewayConnection()
        try { await restoreDesktopGatewayConnection() }
        catch {
          if (disposed) return
          clearGatewayToken()
          authStore.getState().clearAuth()
          setConnectionError('自动连接已失效或暂不可用，请从桌面菜单重新打开控制台，或使用账号/Token 登录。')
          return
        }
        if (!getGatewayToken()) {
          try {
            const mode = await getAuthMode()
            if (!disposed) authStore.getState().setAuthMode(mode)
          } catch {
            // 服务暂不可达时退回连接页，由连接页展示明确错误提示。
          }
          return
        }
        if (disposed) return
        await getGatewayStatus()
        if (!disposed) await finishConnection()
      } catch (error) {
        if (disposed) return
        if (isGatewayAuthenticationError(error)) requireAuthentication()
        else setConnectionError('无法连接 Gateway，请确认服务已启动后重试。')
      } finally {
        if (!disposed) setChecking(false)
      }
    }
    void restore()
    return () => { disposed = true }
  }, [requireAuthentication, finishConnection])

  if (checking) return <PageLoading />

  if (!connected && location.pathname !== '/connect' && location.pathname !== '/setup') {
    return (
      <Navigate
        to={isUninitialized ? '/setup' : '/connect'}
        replace
        state={{ from: location.pathname }}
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
      {connected && !needsSetup && canManageSystem && <SystemUpdateNotice />}
      <Routes>
        <Route path="/connect" element={connected
          ? <Navigate to={needsSetup ? '/setup' : returnPath} replace />
          : <ConnectionPage connectionError={connectionError} onConnected={() => { void finishConnection() }} />} />
        <Route path="/setup" element={authMode?.initialized
          ? <Navigate to={connected ? returnPath : '/connect'} replace />
          : (
            <SetupPage
              connected={connected}
              previouslySkipped={setupSkipped}
              onCompleted={async () => {
                setSetupSkipped(false)
                if (await finishConnection()) {
                  navigate(returnPath, { replace: true })
                }
              }}
              onSkipped={async () => {
                setSetupSkipped(true)
                if (!connected) {
                  if (!(await finishConnection())) return
                }
                navigate(returnPath, { replace: true })
              }}
              onAlreadyInitialized={handleSetupAlreadyInitialized}
            />
          )} />
        <Route path="/" element={<WorkbenchHost {...pageProps} />} />
        <Route path="/sessions/:sessionId" element={<WorkbenchHost {...pageProps} />} />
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
    <main className="flex h-dvh items-center justify-center gap-2 bg-background text-sm text-muted-foreground" role="status">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />正在加载 Keiko…
    </main>
  )
}
