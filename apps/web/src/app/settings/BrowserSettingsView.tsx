import { useEffect, useState } from 'react'
import type { BrowserStateView, InstallManagedBrowserInput, UpdateBrowserSelectionInput } from '@keiko/protocol/gateway'
import { Globe } from 'lucide-react'
import { useAuth } from '../../features/auth/usePermission.js'
import { BrowserEnvironmentDetails, browserProcessLabels, isBrowserHostUnsupported } from '../../features/managed-browser/BrowserDiagnostics.js'
import { BrowserInstallCard } from '../../features/managed-browser/BrowserInstallCard.js'
import { BrowserSelector } from '../../features/managed-browser/BrowserSelector.js'
import { gatewayClient, isGatewayAuthenticationError } from '../../models/gateway/api.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'

/** 浏览器设置按需读取 Gateway 诊断并订阅状态流，支持管理内置托管浏览器与默认浏览器选择。 */
export function BrowserSettingsView({ onAuthenticationRequired, onOpenRoleSettings }: {
  onAuthenticationRequired: () => void
  onOpenRoleSettings?: () => void
}) {
  const { hasPermission } = useAuth()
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
  const captureUnsupported = isBrowserHostUnsupported(state?.environment)
  const canDetect = Boolean(state && !disabledByConfig && !installing && !['starting', 'running', 'stopping'].includes(state.status))
  const statusLabel = state ? (disabledByConfig ? '已停用' : browserProcessLabels[captureUnsupported ? 'unsupported' : state.status])
    : busy ? '正在读取状态…' : '状态读取失败'
  const canView = hasPermission('browser:view')
  const canOperate = canView && hasPermission('browser:operate')

  return <div className="min-w-0 flex-1 overflow-y-auto">
    <div className="mx-auto w-full max-w-3xl space-y-8 px-4 py-6 sm:px-8 sm:py-10">
      <header>
        <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">浏览器</h1>
        <p className="mt-2 text-sm text-muted-foreground">查看共享浏览器的运行状态，管理内置托管浏览器与默认浏览器选择。</p>
      </header>

      <section aria-label="状态与诊断" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
          <div className="flex min-w-0 flex-1 basis-48 items-start gap-3">
            <Globe className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 space-y-1.5">
              <h2 className="text-sm font-semibold">状态与诊断</h2>
              <p className="text-xs text-muted-foreground">主机探测与实际运行结果分开显示。所有观看者都能看到当前网页、登录状态和二维码。</p>
              <div role="status" className="space-y-2 text-xs text-muted-foreground">
                <Badge className="w-fit" variant={state?.status === 'running' ? 'success' : 'secondary'}>{statusLabel}</Badge>
                {state && <BrowserEnvironmentDetails state={state} />}
              </div>
            </div>
          </div>
          {canOperate && state?.lifecycle?.cleanup === 'failed' && <Button type="button" variant="outline" size="sm" disabled={busy}
            onClick={() => void runMutation(() => gatewayClient.stopManagedBrowser(), '无法回收浏览器，请检查进程状态。')}>重试回收</Button>}
          <Button type="button" variant="outline" size="sm" disabled={busy || installing} onClick={() => refresh(canDetect)}>
            {busy ? (query.detect ? '正在检测…' : '正在读取…') : canDetect ? '重新检测' : '刷新状态'}
          </Button>
        </div>
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      </section>

      {state && (state.install.managed || state.install.installedVersion || installing
        || (state.install.supported && state.environment && !captureUnsupported && state.install.pending?.length !== 0)) && (
        <section aria-label="内置托管浏览器" className="space-y-3">
          <div className="border-b border-border pb-3">
            <h2 className="text-sm font-semibold">内置托管浏览器</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {captureUnsupported ? '可卸载旧版安装的浏览器，登录数据将保留。' : '一次安装浏览器所需组件，自动复用主机上已有的兼容程序。'}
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
              所有用户共享同一份浏览器数据。当前仅支持启动指定版本的内置 Chrome，启动时会检查扩展和管理页限制。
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
