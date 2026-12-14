import { useEffect, useId, useState } from 'react'
import type { BrowserStateView, InstallManagedBrowserInput, UpdateBrowserSelectionInput } from '@keiko/protocol/gateway'
import { Globe } from 'lucide-react'
import { useAuth } from '../../features/auth/usePermission.js'
import { BrowserEnvironmentDetails, browserProcessLabels } from '../../features/managed-browser/BrowserDiagnostics.js'
import { BrowserInstallCard } from '../../features/managed-browser/BrowserInstallCard.js'
import { BrowserSelector } from '../../features/managed-browser/BrowserSelector.js'
import { setBrowserTabShowFullUrl, useBrowserTabShowFullUrl } from '../../features/managed-browser/useBrowserTabUrlPreference.js'
import { gatewayClient, isGatewayAuthenticationError } from '../../models/gateway/api.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'

/** 浏览器设置按需读取 Gateway 诊断并订阅状态流，支持管理内置托管浏览器与标签显示偏好。 */
export function BrowserSettingsView({ onAuthenticationRequired, onOpenRoleSettings }: {
  onAuthenticationRequired: () => void
  onOpenRoleSettings?: () => void
}) {
  const { hasPermission } = useAuth()
  const showFullUrl = useBrowserTabShowFullUrl()
  const preferenceId = useId()
  const [preferenceError, setPreferenceError] = useState(false)
  const [state, setState] = useState<BrowserStateView>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState({ detect: false })

  useEffect(() => {
    const controller = new AbortController()
    const request = query.detect
      ? gatewayClient.detectManagedBrowser(controller.signal)
      : gatewayClient.getManagedBrowser(controller.signal)
    void request.then(snapshot => {
      if (controller.signal.aborted) return
      setState(snapshot)
      if (!query.detect && snapshot.status === 'stopped' && snapshot.environment === null) {
        setBusy(true)
        setQuery({ detect: true })
      }
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return
      setError(cause instanceof Error ? cause.message : '无法读取浏览器状态。')
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(false)
    })
    return () => controller.abort()
  }, [onAuthenticationRequired, query])

  // 订阅状态 SSE，保证设置页中内置浏览器的下载进度与最终诊断自动实时刷新。
  useEffect(() => {
    const controller = new AbortController()
    void gatewayClient.consumeManagedBrowser((next) => {
      if (!controller.signal.aborted) setState(next)
    }, controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted && isGatewayAuthenticationError(cause)) onAuthenticationRequired()
    })
    return () => controller.abort()
  }, [onAuthenticationRequired])

  const refresh = (detect: boolean) => {
    setBusy(true)
    setError('')
    setQuery({ detect })
  }
  const runMutation = async (action: () => Promise<BrowserStateView>, fallbackMessage: string) => {
    setBusy(true)
    setError('')
    try {
      const next = await action()
      setState(next)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : fallbackMessage)
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
    } finally {
      setBusy(false)
    }
  }
  const updateSelection = (input: UpdateBrowserSelectionInput) =>
    void runMutation(() => gatewayClient.updateManagedBrowserSelection(input), '无法保存浏览器选择。')
  const installBrowser = (input: InstallManagedBrowserInput) =>
    void runMutation(() => gatewayClient.installManagedBrowser(input), '无法启动内置浏览器安装。')
  const cancelInstall = () =>
    void runMutation(() => gatewayClient.cancelManagedBrowserInstall(), '无法取消内置浏览器安装。')
  const uninstallBrowser = () =>
    void runMutation(() => gatewayClient.uninstallManagedBrowser(), '无法卸载内置浏览器。')

  const disabledByConfig = state?.status === 'unavailable' && !state.environment
  const installing = Boolean(state && ['downloading', 'verifying', 'extracting'].includes(state.install.status))
  const captureUnsupported = state?.environment?.issues.includes('video-capture-unavailable')
  const canDetect = Boolean(state && !disabledByConfig && !installing && !['starting', 'running', 'stopping'].includes(state.status))
  const statusLabel = state ? (disabledByConfig ? '已停用' : browserProcessLabels[state.status])
    : busy ? '正在读取状态…' : '状态读取失败'
  const canView = hasPermission('browser:view')
  const canOperate = canView && hasPermission('browser:operate')

  return <div className="min-w-0 flex-1 overflow-y-auto">
    <div className="mx-auto w-full max-w-3xl space-y-8 px-4 py-6 sm:px-8 sm:py-10">
      <header>
        <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">浏览器</h1>
        <p className="mt-2 text-sm text-muted-foreground">查看共享浏览器的运行状态，管理内置托管浏览器与网页标签显示偏好。</p>
      </header>

      <section aria-label="状态与诊断" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
          <div className="flex min-w-0 flex-1 basis-48 items-start gap-3">
            <Globe className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 space-y-1.5">
              <h2 className="text-sm font-semibold">状态与诊断</h2>
              <p className="text-xs text-muted-foreground">结果来自运行 Keiko Gateway 的主机。</p>
              <div role="status" className="space-y-2 text-xs text-muted-foreground">
                <Badge className="w-fit" variant={state?.status === 'running' ? 'success' : 'secondary'}>{statusLabel}</Badge>
                {state && <BrowserEnvironmentDetails state={state} />}
              </div>
            </div>
          </div>
          <Button type="button" variant="outline" size="sm" disabled={busy || installing} onClick={() => refresh(canDetect)}>
            {busy ? (query.detect ? '正在检测…' : '正在读取…') : canDetect ? '重新检测' : '刷新状态'}
          </Button>
        </div>
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      </section>

      {state?.install.supported && (installing || state.install.installedVersion || state.environment && !captureUnsupported) && (
        <section aria-label="内置托管浏览器" className="space-y-3">
          <div className="border-b border-border pb-3">
            <h2 className="text-sm font-semibold">内置托管浏览器</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {captureUnsupported ? '此 Gateway 无法采集画面，卸载已安装的 Chrome 会保留登录态。' : '可在线安装独立的 Chrome 稳定版，也可使用国内镜像下载。'}
            </p>
          </div>
          <BrowserInstallCard
            state={state}
            canOperate={canOperate}
            busy={busy}
            onInstall={installBrowser}
            onCancelInstall={cancelInstall}
            onUninstall={uninstallBrowser}
          />
        </section>
      )}

      {state?.environment && !captureUnsupported && state.environment.browsers.length > 0 && (
        <section aria-label="默认浏览器" className="space-y-3">
          <div className="border-b border-border pb-3">
            <h2 className="text-sm font-semibold">默认浏览器</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              选择 Gateway 宿主机已安装或内置托管的默认浏览器，启动时使用独立持久 Profile，修改后即时生效。
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <BrowserSelector
              state={state}
              canOperate={canOperate}
              busy={busy}
              onSelect={updateSelection}
            />
          </div>
        </section>
      )}

      <section>
        <h2 className="border-b border-border pb-3 text-sm font-semibold">网页标签</h2>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-4">
          <div className="min-w-0 flex-1 basis-48">
            <p id={preferenceId} className="text-sm font-medium">在标签提示中显示完整网址</p>
            <p id={`${preferenceId}-description`} className="mt-1 text-xs text-muted-foreground">
              关闭后，鼠标悬停时显示站点和非默认端口。地址栏始终显示当前标签的完整网址。
            </p>
          </div>
          <button type="button" role="switch" aria-checked={showFullUrl} aria-labelledby={preferenceId}
            aria-describedby={`${preferenceId}-description`}
            className="inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-muted-foreground/40 px-0.5 transition-colors aria-checked:bg-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none"
            onClick={() => setPreferenceError(!setBrowserTabShowFullUrl(!showFullUrl))}>
            <span aria-hidden="true" className={`size-4 rounded-full bg-background shadow-sm transition-transform motion-reduce:transition-none ${showFullUrl ? 'translate-x-4' : ''}`} />
          </button>
        </div>
        {preferenceError && <p role="alert" className="mt-2 text-xs text-destructive">无法保存偏好，请检查浏览器的本地存储设置。</p>}
      </section>

      <section>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <h2 className="text-sm font-semibold">访问权限</h2>
          {onOpenRoleSettings && <Button type="button" variant="outline" size="sm" onClick={onOpenRoleSettings}>管理角色权限</Button>}
        </div>
        <dl className="divide-y divide-border border-b border-border text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 py-3">
            <dt>观看共享网页</dt><dd className="text-muted-foreground">{canView ? '允许' : '未授权'}</dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-3">
            <dt>接管操作</dt><dd className="text-muted-foreground">{canOperate ? '允许' : '未授权'}</dd>
          </div>
        </dl>
      </section>
    </div>
  </div>
}
