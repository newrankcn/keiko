import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router'
import { Loader2 } from 'lucide-react'
import { ConnectionPage } from './connect/ConnectionPage.js'
import { SystemUpdateNotice } from './SystemUpdateNotice.js'
import { startSystemUpdateMonitoring } from '../models/gateway/system-updates.js'
import { promptDraftStore } from '../models/conversation/prompt-draft-store.js'
import { appStore } from '../models/workspace/app-store.js'
import { loadDesktopPreferences } from '../models/gateway/desktop-preferences.js'
import { LEFT_SIDEBAR_DEFAULT_WIDTH } from '../models/layout/sidebar-width.js'
import {
  clearGatewayToken,
  getGatewayStatus,
  getGatewayToken,
  isGatewayAuthenticationError,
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
  return /^\/(?:sessions\/[^/?#]+|settings(?:\/(?:agents|providers|mcp|channels|memory|skills|extensions|vault|system))?)$/.test(value)
    ? value : '/'
}

/** 装配页面路由和连接边界；凭据失效时卸载所有业务页面，保留原目标路径。 */
export function App() {
  const location = useLocation()
  const [connected, setConnected] = useState(false)
  const [checking, setChecking] = useState(true)
  const [connectionError, setConnectionError] = useState('')
  const [clientHost, setClientHost] = useState<ClientCordisHost>()

  // 认证并固定实例 ID 后才恢复偏好并标记连接就绪，避免业务页重复前置状态探测。
  const finishConnection = useCallback(() => {
    const preferences = loadDesktopPreferences()
    appStore.setState({
      isGatewayHealthy: true,
      lastModelId: preferences.lastModelId,
      thinkingSelections: preferences.thinkingSelections,
      railPreferences: preferences.rail,
      leftSidebarWidth: preferences.leftSidebarWidth ?? LEFT_SIDEBAR_DEFAULT_WIDTH,
    })
    setConnected(true)
  }, [])

  const disconnect = useCallback(() => {
    promptDraftStore.getState().clearDrafts()
    appStore.getState().setGatewayHealthy(false)
    if (clearGatewayToken()) return
    setConnected(false)
    setConnectionError('')
  }, [])

  const requireAuthentication = useCallback(() => {
    disconnect()
    setConnectionError('Token 已失效，请重新输入。')
  }, [disconnect])

  useEffect(() => {
    if (!connected) return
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
  }, [connected, requireAuthentication])

  useEffect(() => {
    if (connected) return startSystemUpdateMonitoring(requireAuthentication)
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
          setConnectionError('自动连接已失效或暂不可用，请从桌面菜单重新打开控制台，或粘贴连接凭据。')
          return
        }
        if (!getGatewayToken() || disposed) return
        await getGatewayStatus()
        if (!disposed) finishConnection()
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
  if (!connected && location.pathname !== '/connect') {
    return <Navigate to="/connect" replace state={{ from: location.pathname }} />
  }

  const pageProps = { onAuthenticationRequired: requireAuthentication, onDisconnect: disconnect }
  return (
    <ClientHostContext.Provider value={connected ? clientHost : undefined}>
    <Suspense fallback={<PageLoading />}>
      {connected && <SystemUpdateNotice />}
      <Routes>
        <Route path="/connect" element={connected
          ? <Navigate to={getReturnPath(location.state?.from)} replace />
          : <ConnectionPage connectionError={connectionError} onConnected={finishConnection} />} />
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
